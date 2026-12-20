//! Streaming apps (DIP 0047 phase 2) end to end on loopback libp2p, with a
//! shell script standing in for docker (as in `apps_e2e.rs`) and a Unix
//! socket echo server standing in for the primary's Postgres:
//!
//! * an app whose record says `C0MPUTE_REPLICATION=stream` gets one primary
//!   and two followers; every copy's container is created with its role and
//!   the control directory mounts;
//! * a connection a follower's Postgres makes to its `up` socket reaches the
//!   primary's `pg` socket through a libp2p tunnel between the two nodes;
//! * each copy's WAL position (from the container's `status.json`) is
//!   gossiped, and the primary's report of each standby's lag shows up per
//!   holder;
//! * when the primary goes, the follower holding the most WAL is elected at a
//!   higher epoch and starts on its own volume: no snapshot is restored.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use c0mpute_core::apps::placement::AppRole;
use c0mpute_core::apps::record::{AppRecord, AppSpec, ImageSource, REPLICATION_ENV};
use c0mpute_core::apps::snapshot::AppSecrets;
use c0mpute_core::apps::{Apps, Options, Timing};
use c0mpute_net::{ChunkSource, Libp2pNetwork, NetworkConfig};
use c0mpute_proto::Hash;
use c0mpute_store::ChunkStore;
use libp2p::multiaddr::Protocol;
use tempfile::tempdir;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const FAKE_DOCKER: &str = r#"#!/bin/sh
# Stand-in for the docker CLI (see apps_sock_e2e.rs).
echo "$*" >> "$FAKE_DIR/log"
case "$1" in
  info) echo 27.0 ;;
  image) echo sha256:feed ;;
  port) echo "127.0.0.1:$(cat "$FAKE_DIR/port")" ;;
  inspect)
    case "$3" in
      *State.Paused*) printf '%064d %s\n' 1 "$(test -f "$FAKE_DIR/paused" && echo true || echo false)" ;;
      *) echo true ;;
    esac ;;
  unpause) rm -f "$FAKE_DIR/paused" ;;
  logs) echo "app log line" ;;
  ps) ;;
  cp) cat "$FAKE_DIR/state.tar" ;;
  run) case "$*" in *" tar -x "*) cat > "$FAKE_DIR/restored" ;; esac ;;
  *) ;;
esac
exit 0
"#;

struct StoreSource(ChunkStore);

// This test binary has a single cluster. Make the existing snapshot
// unavailable until both followers have actually started.
static SERVE_SNAPSHOTS: AtomicBool = AtomicBool::new(false);

#[async_trait::async_trait]
impl ChunkSource for StoreSource {
    async fn read_chunk(&self, hash: &Hash) -> anyhow::Result<Vec<u8>> {
        anyhow::ensure!(SERVE_SNAPSHOTS.load(Ordering::Relaxed), "snapshot temporarily unavailable");
        self.0.get(hash).await
    }
}

async fn node(dir: &Path, bootstrap: Vec<libp2p::Multiaddr>) -> (Arc<Libp2pNetwork>, ChunkStore) {
    let store = ChunkStore::open(dir.join("store")).await.unwrap();
    let net = Libp2pNetwork::spawn(
        NetworkConfig::for_dir(dir.join("id"))
            .with_listen(vec!["/ip4/127.0.0.1/tcp/0".parse().unwrap()])
            .with_local_source(Arc::new(StoreSource(store.clone())))
            .with_bootstrap(bootstrap),
    )
    .await
    .unwrap();
    (Arc::new(net), store)
}

async fn listen_addr(net: &Libp2pNetwork) -> libp2p::Multiaddr {
    for _ in 0..50 {
        if let Ok(addrs) = net.listen_addrs().await
            && let Some(a) = addrs.into_iter().next()
        {
            return a.with(Protocol::P2p(net.peer_id()));
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("no listen addr");
}

fn fast() -> Timing {
    Timing {
        announce_every: Duration::from_millis(400),
        records_every: Duration::from_millis(1000),
        tick: Duration::from_millis(400),
        node_ttl: Duration::from_secs(6),
        warmup: Duration::from_secs(3),
        fetch_timeout: Duration::from_secs(10),
    }
}

async fn wait_for<F, Fut>(what: &str, secs: u64, mut f: F)
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = bool>,
{
    let deadline = tokio::time::Instant::now() + Duration::from_secs(secs);
    while tokio::time::Instant::now() < deadline {
        if f().await {
            return;
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    panic!("timed out waiting for {what}");
}

fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as u64
}

fn ctl(dir: &Path, id: &str) -> PathBuf {
    dir.join("apps").join("ctl").join(id)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_streaming_app_tunnels_its_followers_and_fails_over_to_the_most_wal() {
    let _ = tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "c0mpute_core=info,c0mpute_net=warn".into()),
        )
        .with_test_writer()
        .try_init();
    let tmp = tempdir().unwrap();
    let fake = tmp.path().join("fake");
    std::fs::create_dir_all(&fake).unwrap();
    let bin = fake.join("docker");
    std::fs::write(&bin, FAKE_DOCKER).unwrap();
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    unsafe {
        std::env::set_var("C0MPUTE_DISABLE_MDNS", "1");
        std::env::set_var(c0mpute_core::container::ENV, &bin);
        std::env::set_var("FAKE_DIR", &fake);
    }
    let app = axum::Router::new().route("/health", axum::routing::get(|| async { "ok" }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    std::fs::write(fake.join("port"), listener.local_addr().unwrap().port().to_string()).unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    std::fs::write(fake.join("state.tar"), vec![7u8; 4096]).unwrap();

    let opts = |dir: &Path, hosts: bool| Options {
        hosts,
        dir: Some(dir.join("apps")),
        timing: fast(),
        egress_guard: Some(false),
        require_egress_guard: Some(false),
        max_disk_mb: Some(c0mpute_core::apps::DEFAULT_MAX_DISK_MB),
        isolation: Some("container".into()),
        vm_runtime: Some(String::new()),
        ..Default::default()
    };
    // Short paths: a Unix socket path has to fit in 108 bytes.
    let root = std::env::var("C0MPUTE_TEST_SOCK_DIR").unwrap_or_else(|_| "/tmp".into());
    let base = PathBuf::from(format!("{root}/c0s-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&base);
    std::fs::create_dir_all(&base).unwrap();
    struct Rm(PathBuf);
    impl Drop for Rm {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    let _rm = Rm(base.clone());

    let dirs: Vec<PathBuf> = (0..3).map(|i| base.join(format!("n{i}"))).collect();
    let (hub_net, hub_store) = node(&dirs[0], vec![]).await;
    let hub_addr = listen_addr(&hub_net).await;
    let mut hosts: Vec<Apps> = vec![Apps::start(hub_net, hub_store, opts(&dirs[0], true)).await.unwrap()];
    let (n, s) = node(&dirs[1], vec![hub_addr.clone()]).await;
    hosts.push(Apps::start(n, s, opts(&dirs[1], true)).await.unwrap());
    let od = tmp.path().join("owner");
    let (on, os) = node(&od, vec![hub_addr.clone()]).await;
    let owner_key = c0mpute_net::identity::load_or_create(&od.join("id")).unwrap();
    let owner = Apps::start(on, os, opts(&od, false)).await.unwrap();
    let secrets = AppSecrets::generate(BTreeMap::from([("POSTGRES_PASSWORD".into(), "pw".into())]));
    let rec = AppRecord::sign(
        &owner_key,
        AppSpec {
            name: "db".into(),
            image: ImageSource::Pull { reference: format!("ghcr.io/profullstack/db@sha256:{}", "c".repeat(64)) },
            port: 8080,
            health_path: "/health".into(),
            env: BTreeMap::from([(REPLICATION_ENV.to_string(), "stream".to_string())]),
            secrets_hash: Some(secrets.hash()),
            state_path: Some("/data".into()),
            snapshot_secs: 10,
            memory_mb: 256,
            millicpus: 500,
            replicas: 3,
            domains: vec![],
            hosts: vec![],
        },
        1,
    )
    .unwrap();
    assert!(rec.streams());
    let id = rec.app_id.clone();
    tokio::time::sleep(Duration::from_secs(2)).await;
    owner.own_secrets(&id, secrets.clone()).await;
    owner.publish_record(rec.clone()).await.unwrap();

    // A late joiner must start streaming with a pending snapshot, even
    // when every attempt to retrieve that snapshot fails.
    wait_for("the primary's first snapshot", 60, || {
        let (hosts, id) = (hosts.clone(), id.clone());
        async move {
            for h in hosts {
                if h.held(&id).await.is_some_and(|a| a.snapshot.is_some()) {
                    return true;
                }
            }
            false
        }
    })
    .await;
    let (n, s) = node(&dirs[2], vec![hub_addr.clone()]).await;
    hosts.push(Apps::start(n, s, opts(&dirs[2], true)).await.unwrap());

    let roles = |hosts: Vec<Apps>, id: String| async move {
        let mut v = Vec::new();
        for h in &hosts {
            v.push(h.held(&id).await);
        }
        v
    };
    wait_for("three holders, one healthy primary", 60, || {
        let (hosts, id) = (hosts.clone(), id.clone());
        async move {
            let held = roles(hosts, id).await;
            let all: Vec<_> = held.iter().flatten().collect();
            all.len() == 3 && all.iter().filter(|h| h.role == AppRole::Primary && h.healthy).count() == 1
        }
    })
    .await;
    let mut p = 0;
    for (i, h) in hosts.iter().enumerate() {
        if h.held(&id).await.unwrap().role == AppRole::Primary {
            p = i;
        }
    }
    let standbys: Vec<usize> = (0..3).filter(|i| *i != p).collect();

    // The primary's "Postgres": an echo server on its pg socket.
    let pg = ctl(&dirs[p], &id).join("pg").join(".s.PGSQL.5432");
    wait_for("the primary's control directory", 30, || {
        let d = ctl(&dirs[p], &id).join("pg");
        async move { d.is_dir() }
    })
    .await;
    let echo = tokio::net::UnixListener::bind(&pg).unwrap();
    tokio::spawn(async move {
        while let Ok((mut s, _)) = echo.accept().await {
            tokio::spawn(async move {
                let mut buf = [0u8; 256];
                while let Ok(n) = s.read(&mut buf).await {
                    if n == 0 || s.write_all(&[b"pg:", &buf[..n]].concat()).await.is_err() {
                        break;
                    }
                }
            });
        }
    });

    // Each follower's socket reaches it through the tunnel.
    for &s in &standbys {
        let up = ctl(&dirs[s], &id).join("up").join(".s.PGSQL.5432");
        wait_for("a follower socket", 60, || {
            let up = up.clone();
            async move { up.exists() }
        })
        .await;
        let mut c = tokio::net::UnixStream::connect(&up).await.unwrap();
        c.write_all(b"hello").await.unwrap();
        let mut got = [0u8; 8];
        tokio::time::timeout(Duration::from_secs(20), c.read_exact(&mut got)).await.expect("tunnel answered").unwrap();
        assert_eq!(&got, b"pg:hello");
        // Keep it open: a live replication connection.
        std::mem::forget(c);
    }

    // Private access: an app of the same owner that lists the database reaches
    // the primary's socket from wherever it runs; another owner's app does not.
    let app_spec = |name: &str, db: &str| AppSpec {
        name: name.into(),
        image: ImageSource::Pull { reference: format!("ghcr.io/profullstack/web@sha256:{}", "d".repeat(64)) },
        port: 8080,
        health_path: "/health".into(),
        env: BTreeMap::from([(c0mpute_core::apps::record::DATABASES_ENV.to_string(), format!("main={db}"))]),
        secrets_hash: None,
        state_path: None,
        snapshot_secs: 10,
        memory_mb: 64,
        millicpus: 100,
        replicas: 2,
        domains: vec![],
        hosts: vec![],
    };
    let web = AppRecord::sign(&owner_key, app_spec("web", &id), 1).unwrap();
    let stranger_key = libp2p::identity::Keypair::generate_ed25519();
    let stranger = AppRecord::sign(&stranger_key, app_spec("snoop", &id), 1).unwrap();
    owner.publish_record(web.clone()).await.unwrap();
    owner.publish_record(stranger.clone()).await.unwrap();
    let socket_of = |app: &str| -> Vec<PathBuf> {
        dirs.iter().map(|d| ctl(d, app).join("db").join("main").join(".s.PGSQL.5432")).collect()
    };
    wait_for("the app's private database sockets", 60, || {
        let socks = socket_of(&web.app_id);
        async move { socks.iter().filter(|p| p.exists()).count() >= 1 }
    })
    .await;
    // The database's node admits the app once gossip says the connecting node
    // runs it (within an announcement of the app starting): retry until then.
    for sock in socket_of(&web.app_id).into_iter().filter(|p| p.exists()) {
        wait_for("the database answers the app", 30, || {
            let sock = sock.clone();
            async move {
                let Ok(mut c) = tokio::net::UnixStream::connect(&sock).await else { return false };
                if c.write_all(b"app1").await.is_err() {
                    return false;
                }
                let mut got = [0u8; 7];
                matches!(tokio::time::timeout(Duration::from_secs(10), c.read_exact(&mut got)).await, Ok(Ok(_))) && &got == b"pg:app1"
            }
        })
        .await;
    }
    let log = std::fs::read_to_string(fake.join("log")).unwrap();
    assert!(log.lines().any(|l| l.starts_with("create ") && l.contains("/run/c0mpute/db:ro") && l.contains(&web.app_id)), "the app's container gets the sockets");
    wait_for("the stranger's sockets", 60, || {
        let socks = socket_of(&stranger.app_id);
        async move { socks.iter().any(|p| p.exists()) }
    })
    .await;
    for sock in socket_of(&stranger.app_id).into_iter().filter(|p| p.exists()) {
        let mut c = tokio::net::UnixStream::connect(&sock).await.unwrap();
        let _ = c.write_all(b"let me in").await;
        let mut got = Vec::new();
        let _ = tokio::time::timeout(Duration::from_secs(20), c.read_to_end(&mut got)).await.expect("closed, not hung");
        assert!(got.is_empty(), "another owner's app not on the client list is refused (closed or reset): {got:?}");
    }

    wait_for("both followers started without the snapshot", 60, || async {
        let log = std::fs::read_to_string(fake.join("log")).unwrap_or_default();
        standbys.iter().all(|&s| {
            let mount = ctl(&dirs[s], &id).join("up").display().to_string();
            log.lines().any(|l| l.starts_with("create ") && l.contains(&mount) && l.contains("C0MPUTE_ROLE=standby"))
        })
    })
    .await;
    SERVE_SNAPSHOTS.store(true, Ordering::Relaxed);
    wait_for("late joiner fetches snapshots after startup", 60, || {
        let (h, id) = (hosts[2].clone(), id.clone());
        async move { h.held(&id).await.and_then(|a| a.snapshot).is_some() }
    })
    .await;
    // Containers: the primary's and both followers', with roles and mounts.
    let log = std::fs::read_to_string(fake.join("log")).unwrap();
    let creates: Vec<&str> = log.lines().filter(|l| l.starts_with("create ")).collect();
    for &s in &standbys {
        let mine = ctl(&dirs[s], &id).join("up").display().to_string();
        assert!(
            creates.iter().any(|l| l.contains(&mine) && l.contains("C0MPUTE_ROLE=standby") && l.contains(&format!("{mine}:/run/c0mpute/up:ro"))),
            "follower container on standby {s}: {creates:#?}"
        );
    }
    let pmine = ctl(&dirs[p], &id).join("pg").display().to_string();
    assert!(creates.iter().any(|l| l.contains(&pmine) && l.contains("C0MPUTE_ROLE=primary")), "{creates:#?}");

    // The containers' status files: the first follower replayed more WAL.
    let best = standbys[0];
    let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
    {
        let (dirs, id, stop) = (dirs.clone(), id.clone(), stop.clone());
        let standbys = standbys.clone();
        tokio::spawn(async move {
            while !stop.load(std::sync::atomic::Ordering::Relaxed) {
                for (k, &s) in standbys.iter().enumerate() {
                    let lsn = if k == 0 { "0/5000" } else { "0/4000" };
                    let body = format!(r#"{{"role":"standby","lsn":"{lsn}","streaming":true,"at":{}}}"#, now_ms());
                    let _ = std::fs::write(ctl(&dirs[s], &id).join("io").join("status.json"), body);
                }
                tokio::time::sleep(Duration::from_millis(500)).await;
            }
        });
    }
    let tag0 = c0mpute_core::apps::placement::standby_tag(hosts[standbys[0]].peer_id());
    std::fs::write(
        ctl(&dirs[p], &id).join("io").join("status.json"),
        format!(r#"{{"role":"primary","lsn":"0/6000","sync":"off","at":{},"standbys":[{{"name":"{tag0}","replay_lsn":"0/5000","replay_lag_ms":3,"sync_state":"async"}}]}}"#, now_ms()),
    )
    .unwrap();
    wait_for("every copy's WAL position is gossiped, with the standby's lag", 30, || {
        let (owner, id, rec) = (owner.clone(), id.clone(), rec.clone());
        async move {
            let states = owner.holder_states(&rec).await;
            let _ = id;
            states.len() == 3
                && states.iter().all(|h| h.wal.is_some())
                && states.iter().any(|h| h.lag_bytes == Some(0x1000) && h.lag_ms == Some(3))
        }
    })
    .await;
    // The primary was told who its standbys are.
    let names = std::fs::read_to_string(ctl(&dirs[p], &id).join("io").join("standbys.json")).unwrap();
    for &s in &standbys {
        assert!(names.contains(&c0mpute_core::apps::placement::standby_tag(hosts[s].peer_id())), "{names}");
    }
    // A snapshot exists (so a snapshot-rule failover would restore one).
    wait_for("a snapshot", 40, || {
        let (h, id) = (hosts[p].clone(), id.clone());
        async move { h.held(&id).await.and_then(|a| a.snapshot).is_some() }
    })
    .await;

    // The primary goes. The follower with the most WAL takes over on its own volume.
    let old_epoch = hosts[p].held(&id).await.unwrap().epoch;
    let _ = std::fs::remove_file(fake.join("restored"));
    hosts[p].stop();
    wait_for("the follower with the most WAL is primary at a higher epoch", 60, || {
        let (h, id) = (hosts[best].clone(), id.clone());
        async move { h.held(&id).await.is_some_and(|a| a.role == AppRole::Primary && a.healthy && a.epoch > old_epoch) }
    })
    .await;
    assert!(!fake.join("restored").exists(), "promoted from its own volume, no snapshot restored");
    let log = std::fs::read_to_string(fake.join("log")).unwrap();
    let bmine = ctl(&dirs[best], &id).join("pg").display().to_string();
    assert!(
        log.lines().any(|l| l.starts_with("create ") && l.contains(&bmine) && l.contains("C0MPUTE_ROLE=primary")),
        "the new primary's container is created as primary"
    );
    // The other follower now streams from the new primary.
    let other = standbys[1];
    let up = ctl(&dirs[other], &id).join("up").join(".s.PGSQL.5432");
    let new_pg = ctl(&dirs[best], &id).join("pg").join(".s.PGSQL.5432");
    let _ = std::fs::remove_file(&new_pg);
    let echo2 = tokio::net::UnixListener::bind(&new_pg).unwrap();
    tokio::spawn(async move {
        while let Ok((mut s, _)) = echo2.accept().await {
            let mut buf = [0u8; 64];
            if let Ok(n) = s.read(&mut buf).await {
                let _ = s.write_all(&[b"new:", &buf[..n]].concat()).await;
            }
        }
    });
    wait_for("the remaining follower reaches the new primary", 30, || {
        let up = up.clone();
        async move {
            let Ok(mut c) = tokio::net::UnixStream::connect(&up).await else { return false };
            if c.write_all(b"x").await.is_err() {
                return false;
            }
            let mut got = [0u8; 5];
            matches!(tokio::time::timeout(Duration::from_secs(5), c.read_exact(&mut got)).await, Ok(Ok(_))) && &got == b"new:x"
        }
    })
    .await;
    stop.store(true, std::sync::atomic::Ordering::Relaxed);
}
