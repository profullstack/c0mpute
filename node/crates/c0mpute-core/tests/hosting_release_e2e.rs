//! c0mpute#760, end to end on loopback libp2p: a hosting node that is asked
//! to hold less (`c0mpute hosting release`) gives its copy back only after
//! two other holders proved theirs, deletes the files a holder TTL later,
//! takes nothing new, and the network puts the third copy on another node.

use std::sync::Arc;
use std::time::Duration;

use c0mpute_core::hosting::site::{SiteRecord, build_from_dir};
use c0mpute_core::hosting::upkeep::{ReleaseRequest, Usage};
use c0mpute_core::hosting::{Hosting, Options, Timing};
use c0mpute_net::{ChunkSource, Libp2pNetwork, NetworkConfig};
use c0mpute_proto::Hash;
use c0mpute_store::ChunkStore;
use libp2p::multiaddr::Protocol;
use tempfile::tempdir;

struct StoreSource(ChunkStore);

#[async_trait::async_trait]
impl ChunkSource for StoreSource {
    async fn read_chunk(&self, hash: &Hash) -> anyhow::Result<Vec<u8>> {
        self.0.get(hash).await
    }
}

async fn node(dir: &std::path::Path, bootstrap: Vec<libp2p::Multiaddr>) -> (Arc<Libp2pNetwork>, ChunkStore) {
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
        announce_every: Duration::from_millis(700),
        records_every: Duration::from_millis(1500),
        repair_every: Duration::from_millis(500),
        holder_ttl: Duration::from_secs(4),
        fetch_timeout: Duration::from_secs(20),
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

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_node_asked_to_hold_less_gives_its_copy_back_and_the_network_keeps_three() {
    let _ = tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "c0mpute_core=info,c0mpute_net=warn".into()),
        )
        .with_test_writer()
        .try_init();
    unsafe { std::env::set_var("C0MPUTE_DISABLE_MDNS", "1") };
    let tmp = tempdir().unwrap();

    // Five hosting nodes, all dialled to each other.
    let mut addrs: Vec<libp2p::Multiaddr> = Vec::new();
    let mut nets = Vec::new();
    let mut hosts: Vec<(Hosting, ChunkStore, std::path::PathBuf)> = Vec::new();
    for i in 0..5 {
        let d = tmp.path().join(format!("h{i}"));
        let (n, s) = node(&d, addrs.clone()).await;
        addrs.push(listen_addr(&n).await);
        nets.push(n.clone());
        let h = Hosting::start(
            n,
            s.clone(),
            Options {
                hosts: true,
                disk_override: Some((1 << 40, 2 << 40)),
                catalog_path: Some(d.join("hosting").join("catalog.json")),
                timing: fast(),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        hosts.push((h, s, d.join("hosting")));
    }
    // The publisher: seeds its own site, does not count as a copy.
    let (pn, ps) = node(&tmp.path().join("pub"), addrs.clone()).await;
    nets.push(pn.clone());
    let publisher = Hosting::start(pn, ps, Options { hosts: false, timing: fast(), ..Default::default() })
        .await
        .unwrap();

    let mesh = nets.clone();
    wait_for("full loopback mesh", 30, || {
        let mesh = mesh.clone();
        async move {
            let expected = mesh.len() - 1;
            let mut connected = true;
            for n in &mesh {
                connected &= n.connected_peers().await.len() >= expected;
            }
            connected
        }
    })
    .await;
    tokio::time::sleep(Duration::from_secs(3)).await;

    let site_dir = tmp.path().join("site");
    std::fs::create_dir_all(&site_dir).unwrap();
    std::fs::write(site_dir.join("index.html"), b"<h1>held by three</h1>").unwrap();
    let big: Vec<u8> = (0..(2 * 1024 * 1024 + 97)).map(|i| (i % 251) as u8).collect();
    std::fs::write(site_dir.join("big.bin"), &big).unwrap();
    let built = build_from_dir(&site_dir, "demo").unwrap();
    let owner = libp2p::identity::Keypair::generate_ed25519();
    let rec = SiteRecord::sign(&owner, "demo", &Hash::of(&built.manifest.to_bytes()), 1, built.manifest.total_bytes(), vec![]).unwrap();
    let site = rec.site_id.clone();
    publisher.publish_site(&built, rec.clone()).await.unwrap();

    let (p, s, r) = (publisher.clone(), site.clone(), rec.clone());
    wait_for("three copies", 60, || {
        let (p, s, r) = (p.clone(), s.clone(), r.clone());
        async move {
            p.regossip(&r).await;
            p.holders(&s).await.len() == 3
        }
    })
    .await;
    // Let the copy count settle at exactly three before anyone is asked to let go.
    tokio::time::sleep(Duration::from_secs(6)).await;
    let holders = publisher.holders(&site).await;
    assert_eq!(holders.len(), 3, "the site settles at three copies");

    // One of the three is asked to hold nothing.
    let (leaver, leaver_store, leaver_dir) = hosts
        .iter()
        .find(|(h, _, _)| holders.contains(&h.peer_id().to_string()))
        .cloned()
        .expect("a holder among the hosts");
    let leaver_id = leaver.peer_id().to_string();
    let chunks: Vec<Hash> = built.manifest.files["big.bin"].chunks.iter().map(|c| Hash::from_hex(c).unwrap()).collect();
    for c in &chunks {
        assert!(leaver_store.has(c).await, "the holder has the site's chunks");
    }
    ReleaseRequest { keep_bytes: 0, at: 1 }.write(&leaver_dir).unwrap();

    // It gives the copy back, and another node takes the third copy.
    let (p, s, id) = (publisher.clone(), site.clone(), leaver_id.clone());
    wait_for("the copy to be given back and replaced", 90, || {
        let (p, s, id) = (p.clone(), s.clone(), id.clone());
        async move {
            let now = p.holders(&s).await;
            now.len() == 3 && !now.contains(&id)
        }
    })
    .await;

    // Its files go a holder TTL after the announcement, not before.
    let (st, cs) = (leaver_store.clone(), chunks.clone());
    wait_for("the released chunks to be deleted", 30, || {
        let (st, cs) = (st.clone(), cs.clone());
        async move {
            for c in &cs {
                if st.has(c).await {
                    return false;
                }
            }
            true
        }
    })
    .await;

    // It says what it did, and takes nothing back while the request stands.
    let dir = leaver_dir.clone();
    wait_for("the usage report", 20, || {
        let dir = dir.clone();
        async move { Usage::read(&dir).is_some_and(|u| u.held_bytes == 0 && u.budget_from == "release") }
    })
    .await;
    let usage = leaver.usage().await;
    assert_eq!((usage.held_bytes, usage.over_bytes, usage.budget_bytes), (0, 0, 0), "{usage:?}");
    assert!(leaver.is_full().await);
    tokio::time::sleep(Duration::from_secs(6)).await;
    let now = publisher.holders(&site).await;
    assert!(!now.contains(&leaver_id), "the node took the copy again while asked to hold nothing: {now:?}");
    assert_eq!(now.len(), 3, "the network keeps three copies: {now:?}");

    // Every copy that is left is whole.
    for (h, st, _) in &hosts {
        if now.contains(&h.peer_id().to_string()) {
            for c in &chunks {
                assert!(st.has(c).await, "a holder is missing a chunk");
            }
        }
    }
}

/// The other side of the same rule: with only two copies on the network, a
/// node asked to hold nothing keeps its copy (one other holder is not
/// enough), and says so.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_node_keeps_a_copy_the_network_has_too_few_others_of() {
    unsafe { std::env::set_var("C0MPUTE_DISABLE_MDNS", "1") };
    let tmp = tempdir().unwrap();
    let mut addrs: Vec<libp2p::Multiaddr> = Vec::new();
    let mut nets = Vec::new();
    let mut hosts: Vec<(Hosting, ChunkStore, std::path::PathBuf)> = Vec::new();
    // Only two hosting nodes: the site can never have more than two copies.
    for i in 0..2 {
        let d = tmp.path().join(format!("h{i}"));
        let (n, s) = node(&d, addrs.clone()).await;
        addrs.push(listen_addr(&n).await);
        nets.push(n.clone());
        let h = Hosting::start(
            n,
            s.clone(),
            Options {
                hosts: true,
                disk_override: Some((1 << 40, 2 << 40)),
                catalog_path: Some(d.join("hosting").join("catalog.json")),
                timing: fast(),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        hosts.push((h, s, d.join("hosting")));
    }
    let (pn, ps) = node(&tmp.path().join("pub"), addrs.clone()).await;
    nets.push(pn.clone());
    let publisher = Hosting::start(pn, ps, Options { hosts: false, timing: fast(), ..Default::default() })
        .await
        .unwrap();
    let mesh = nets.clone();
    wait_for("full loopback mesh", 30, || {
        let mesh = mesh.clone();
        async move {
            let expected = mesh.len() - 1;
            let mut connected = true;
            for n in &mesh {
                connected &= n.connected_peers().await.len() >= expected;
            }
            connected
        }
    })
    .await;
    tokio::time::sleep(Duration::from_secs(3)).await;

    let site_dir = tmp.path().join("site");
    std::fs::create_dir_all(&site_dir).unwrap();
    let big: Vec<u8> = (0..(1024 * 1024 + 11)).map(|i| (i % 241) as u8).collect();
    std::fs::write(site_dir.join("big.bin"), &big).unwrap();
    let built = build_from_dir(&site_dir, "two").unwrap();
    let owner = libp2p::identity::Keypair::generate_ed25519();
    let rec = SiteRecord::sign(&owner, "two", &Hash::of(&built.manifest.to_bytes()), 1, built.manifest.total_bytes(), vec![]).unwrap();
    let site = rec.site_id.clone();
    publisher.publish_site(&built, rec.clone()).await.unwrap();
    let (p, s, r) = (publisher.clone(), site.clone(), rec.clone());
    wait_for("two copies", 60, || {
        let (p, s, r) = (p.clone(), s.clone(), r.clone());
        async move {
            p.regossip(&r).await;
            p.holders(&s).await.len() == 2
        }
    })
    .await;

    let (leaver, leaver_store, leaver_dir) = hosts[0].clone();
    ReleaseRequest { keep_bytes: 0, at: 1 }.write(&leaver_dir).unwrap();
    let dir = leaver_dir.clone();
    wait_for("the node to report that it is over its budget", 30, || {
        let dir = dir.clone();
        async move { Usage::read(&dir).is_some_and(|u| u.over_bytes > 0 && u.shed.is_some()) }
    })
    .await;
    // Several passes later it still holds the copy.
    tokio::time::sleep(Duration::from_secs(20)).await;
    let usage = Usage::read(&leaver_dir).unwrap();
    let shed = usage.shed.clone().unwrap();
    assert_eq!(usage.held_bytes, rec.size, "{usage:?}");
    assert_eq!((shed.released_total_bytes, shed.too_few_bytes), (0, rec.size), "{usage:?}");
    assert!(publisher.holders(&site).await.contains(&leaver.peer_id().to_string()));
    for c in &built.manifest.files["big.bin"].chunks {
        assert!(leaver_store.has(&Hash::from_hex(c).unwrap()).await, "a chunk of a kept copy was deleted");
    }
}
