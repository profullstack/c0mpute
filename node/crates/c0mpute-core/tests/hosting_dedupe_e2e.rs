//! Network-wide dedupe on loopback libp2p: two owners publish the same bytes
//! as two sites. Placement ranks nodes by site id, so the two sites start on
//! different nodes; the nodes holding the lower-id site take copies of the
//! other for free, and the unshared copies are released first, so both sites
//! settle on the same three nodes and the bytes are stored three times, not
//! six.

use std::sync::Arc;
use std::time::Duration;

use c0mpute_core::hosting::site::{SiteRecord, build_from_dir};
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

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_same_bytes_published_twice_settle_on_three_nodes() {
    let _ = tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "c0mpute_core=info,c0mpute_net=warn".into()),
        )
        .with_test_writer()
        .try_init();
    unsafe { std::env::set_var("C0MPUTE_DISABLE_MDNS", "1") };
    let tmp = tempdir().unwrap();
    let opts = |dir: &std::path::Path| Options {
        hosts: true,
        disk_override: Some((1 << 40, 2 << 40)),
        catalog_path: Some(dir.join("catalog.json")),
        timing: fast(),
        volunteer_min_bytes: 1,
        ..Default::default()
    };

    // Six hosting nodes, every one dialling every earlier one.
    let mut addrs: Vec<libp2p::Multiaddr> = Vec::new();
    let mut nets: Vec<Arc<Libp2pNetwork>> = Vec::new();
    let mut hosts: Vec<Hosting> = Vec::new();
    let mut stores: Vec<ChunkStore> = Vec::new();
    for i in 0..6 {
        let d = tmp.path().join(format!("h{i}"));
        let (n, s) = node(&d, addrs.clone()).await;
        addrs.push(listen_addr(&n).await);
        nets.push(n.clone());
        stores.push(s.clone());
        hosts.push(Hosting::start(n, s, opts(&d)).await.unwrap());
    }
    // Two publishers (two owners), seeding only.
    let mut publishers = Vec::new();
    for i in 0..2 {
        let d = tmp.path().join(format!("pub{i}"));
        let (n, s) = node(&d, addrs.clone()).await;
        nets.push(n.clone());
        publishers.push(
            Hosting::start(
                n,
                s,
                Options {
                    hosts: false,
                    timing: fast(),
                    ..Default::default()
                },
            )
            .await
            .unwrap(),
        );
    }
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    loop {
        let mut ok = true;
        for n in &nets {
            ok &= n.connected_peers().await.len() >= nets.len() - 1;
        }
        if ok {
            break;
        }
        assert!(tokio::time::Instant::now() < deadline, "loopback mesh never formed");
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    tokio::time::sleep(Duration::from_secs(3)).await;

    // The same bytes, built twice.
    let big: Vec<u8> = (0..(2 * 1024 * 1024 + 97)).map(|i| (i % 251) as u8).collect();
    let mut sites = Vec::new();
    let mut first_chunk = None;
    for (i, p) in publishers.iter().enumerate() {
        let dir = tmp.path().join(format!("site{i}"));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("index.html"), b"<h1>same bytes</h1>").unwrap();
        std::fs::write(dir.join("big.bin"), &big).unwrap();
        let built = build_from_dir(&dir, "same").unwrap();
        first_chunk = Some(Hash::from_hex(&built.manifest.files["big.bin"].chunks[0]).unwrap());
        let owner = libp2p::identity::Keypair::generate_ed25519();
        let rec = SiteRecord::sign(&owner, "same", &built.manifest_hash(), 1, built.manifest.total_bytes(), vec![]).unwrap();
        p.publish_site(&built, rec.clone()).await.unwrap();
        sites.push(rec);
    }
    assert_ne!(sites[0].site_id, sites[1].site_id, "two owners, two sites");
    let chunk = first_chunk.unwrap();

    // Both sites settle on the same three nodes, every host agreeing, for
    // longer than the trim grace.
    let stable_for = fast().holder_ttl * 2;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(150);
    let mut since: Option<(tokio::time::Instant, Vec<String>)> = None;
    let settled = loop {
        for (p, r) in publishers.iter().zip(&sites) {
            p.regossip(r).await;
        }
        let a = hosts[0].holders(&sites[0].site_id).await;
        let b = hosts[0].holders(&sites[1].site_id).await;
        let mut agree = a.len() == 3 && a == b;
        for h in &hosts[1..] {
            agree &= h.holders(&sites[0].site_id).await == a && h.holders(&sites[1].site_id).await == a;
        }
        since = match since {
            Some((t, v)) if agree && v == a => Some((t, v)),
            _ if agree => Some((tokio::time::Instant::now(), a.clone())),
            _ => None,
        };
        if let Some((t, v)) = &since
            && t.elapsed() >= stable_for
        {
            break v.clone();
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "the two sites never settled on the same three nodes: {a:?} vs {b:?}"
        );
        tokio::time::sleep(Duration::from_millis(500)).await;
    };
    assert_eq!(settled.len(), 3);

    // The released copies' chunks are collected (after one holder TTL):
    // the bytes are on exactly three hosting disks.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    loop {
        let mut on = 0;
        for s in &stores {
            on += s.has(&chunk).await as usize;
        }
        if on == 3 {
            break;
        }
        assert!(tokio::time::Instant::now() < deadline, "the shared chunk is on {on} hosting disks, not 3");
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    for h in hosts.iter().chain(&publishers) {
        h.stop();
    }
}
