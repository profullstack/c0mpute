//! End-to-end `c0mpute ci` on loopback libp2p with a real docker: a `[ci]`
//! table with a passing job (tag image, steps, an output), a failing job, a
//! job behind the failing one and a Dockerfile build behind the passing one
//! runs on a local `containers` worker, two jobs at a time. The reports say
//! passed / failed (with the exit code and the transcript) / skipped.
//!
//! Needs docker with buildx (`C0MPUTE_DOCKER` may name a wrapper such as
//! `sudo docker`); where it is missing the test says so and passes.

use std::sync::Arc;
use std::time::Duration;

use c0mpute_core::ci::{self, RunOptions, Status};
use c0mpute_core::container_run::{self, BuyerPolicy, ContainersConfig};
use c0mpute_core::dispatch;
use c0mpute_core::pricing::PricingConfig;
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

async fn node(
    dir: &std::path::Path,
    bootstrap: Vec<libp2p::Multiaddr>,
) -> (Arc<Libp2pNetwork>, ChunkStore) {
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

async fn wait_for_listen(net: &Libp2pNetwork) -> libp2p::Multiaddr {
    for _ in 0..50 {
        if let Ok(addrs) = net.listen_addrs().await
            && let Some(a) = addrs.into_iter().next()
        {
            return a;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("no listen addr after 2.5s");
}

const MANIFEST: &str = r#"
[ci]
image = "busybox:1.36"
env = { GREETING = "hello" }
timeout_secs = 600
memory_mb = 256
cpus = 1

[ci.jobs.unit]
run = [
  "test -f hello.txt",
  "test \"$CI\" = true && test \"$C0MPUTE_CI_JOB\" = unit && test \"$C0MPUTE_SHA\" = abc123",
  "mkdir -p out && echo \"$GREETING $(cat hello.txt)\" > out/r.txt",
  "echo unit-ok",
]
outputs = ["out"]

[ci.jobs.broken]
run = ["echo before-the-failure", "exit 3", "echo never-printed"]

[ci.jobs.after-broken]
run = "true"
needs = ["broken"]

[ci.jobs.image]
dockerfile = "Dockerfile"
needs = ["unit"]
"#;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_ci_table_runs_on_a_builder() {
    // Run only against this test's loopback worker, not workers found by mDNS.
    unsafe { std::env::set_var("C0MPUTE_DISABLE_MDNS", "1") };
    let rt = tokio::task::spawn_blocking(|| container_run::runtime().clone())
        .await
        .unwrap();
    if !rt.ready() {
        eprintln!("skipping: {}", rt.reason.unwrap_or_default());
        return;
    }
    let _ = tracing_subscriber::fmt()
        .with_env_filter("c0mpute_core=info,c0mpute_net=warn")
        .with_test_writer()
        .try_init();
    let tmp = tempdir().unwrap();
    let cfg = ContainersConfig {
        work_dir: Some(tmp.path().join("work")),
        max_jobs: 2,
        min_free_gb: 1,
        egress_guard: false,
        ..Default::default()
    };
    std::fs::create_dir_all(cfg.work_dir()).unwrap();

    let (wnet, wstore) = node(&tmp.path().join("w"), vec![]).await;
    let waddr = wait_for_listen(&wnet)
        .await
        .with(Protocol::P2p(wnet.peer_id()));
    let load = container_run::worker_load(&cfg);
    let runner =
        container_run::spawn_container_runner(wnet.clone(), wstore, cfg.clone(), load.clone());
    dispatch::run_worker_subscriber_with_load(
        wnet.clone(),
        container_run::WORKLOAD.to_string(),
        vec![
            container_run::ROLE_TAG.to_string(),
            "c0mpute:cpu".to_string(),
        ],
        Some(runner),
        Some(container_run::offer_filter(cfg.clone())),
        Some(PricingConfig::default()),
        Some(load),
    );
    let (bnet, bstore) = node(&tmp.path().join("b"), vec![waddr]).await;
    let worker_id = wnet.peer_id().to_base58();
    container_run::install_policy(BuyerPolicy {
        open: false,
        trusted: [bnet.peer_id().to_base58()].into(),
    });
    tokio::time::sleep(Duration::from_secs(3)).await;

    // The "commit": a tree with a file the job reads and a Dockerfile.
    let tree = tmp.path().join("tree");
    std::fs::create_dir_all(&tree).unwrap();
    std::fs::write(tree.join("hello.txt"), "from the tree\n").unwrap();
    std::fs::write(
        tree.join("Dockerfile"),
        "FROM busybox:1.36\nCOPY hello.txt /hello.txt\nRUN test -s /hello.txt\n",
    )
    .unwrap();
    std::fs::write(tree.join("c0mpute.toml"), MANIFEST).unwrap();
    let src = tmp.path().join("src.tar.gz");
    container_run::pack_dir(&tree, &src, false).unwrap();

    let ci = ci::parse(MANIFEST).unwrap().unwrap();
    assert_eq!(
        ci::order(&ci, &[]).unwrap(),
        ["broken", "unit", "after-broken", "image"]
    );
    let lines = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let progress: container_run::Progress = {
        let lines = lines.clone();
        Arc::new(move |l: &str| {
            eprintln!("  | {l}");
            lines.lock().unwrap().push(l.to_string());
        })
    };
    let opts = RunOptions {
        builders: vec![worker_id.clone()],
        max_price_usd: 1.0,
        parallel: 2,
        sha: Some("abc123".into()),
        ..Default::default()
    };
    let scratch = tmp.path().join("scratch");
    let reports = ci::run_on(bnet, bstore, &ci, &src, opts, &scratch, progress)
        .await
        .expect("the run starts");
    let by = |n: &str| reports.iter().find(|r| r.name == n).expect(n).clone();
    assert_eq!(reports.len(), 4);

    let unit = by("unit");
    assert_eq!(unit.status, Status::Passed, "{unit:?}");
    assert_eq!(unit.worker, worker_id);
    assert!(
        unit.log_tail.contains("$ test -f hello.txt"),
        "{}",
        unit.log_tail
    );
    assert!(unit.log_tail.contains("unit-ok"), "{}", unit.log_tail);
    let (path, tar) = unit.outputs.first().expect("the output came back");
    assert_eq!(path, "out");
    let unpacked = std::process::Command::new("tar")
        .arg("-xzOf")
        .arg(tar)
        .output()
        .unwrap();
    assert_eq!(
        String::from_utf8_lossy(&unpacked.stdout).trim(),
        "hello from the tree"
    );

    let broken = by("broken");
    assert_eq!(broken.status, Status::Failed, "{broken:?}");
    assert_eq!(broken.exit_code, Some(3));
    assert!(broken.log_tail.contains("before-the-failure"));
    assert!(broken.log_tail.contains("$ exit 3"));
    assert!(
        !broken.log_tail.contains("never-printed"),
        "set -e stops the job"
    );

    let after = by("after-broken");
    assert_eq!(after.status, Status::Skipped);
    assert_eq!(after.error.as_deref(), Some("broken did not pass"));

    let image = by("image");
    assert_eq!(image.status, Status::Passed, "{image:?}");

    assert!(!ci::all_passed(&reports));
    let seen = lines.lock().unwrap().join("\n");
    assert!(seen.contains("[unit] starting") && seen.contains("after-broken skipped"));
    // Only the output tarballs are left in scratch, and discard removes them.
    ci::discard_outputs(&reports);
    assert!(!tar.exists());
}
