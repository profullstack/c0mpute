//! A node that holds many sites stays in its peers' maps while it re-gossips
//! their records (c0mpute#1032).
//!
//! The records round is paced at 100 records a second, and it used to run
//! inside the loop that sends the whole holding list. On a node holding
//! 17,000 sites the round takes three minutes: no holding list went out
//! meanwhile, the gap passed the holder TTL (200 s), and every peer dropped
//! the node, and every copy it holds, from its map until the next list.
//! Gateways then listed each of its sites with a copy fewer than there was.
//!
//! Here: one hosting node with enough sites that a round outlasts the (test)
//! holder TTL twice over, and a second node that must see it as a live host
//! the whole time.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

use c0mpute_core::hosting::site::{BuiltSite, SiteManifest, SiteRecord};
use c0mpute_core::hosting::{Hosting, Options, Timing};
use c0mpute_net::{ChunkSource, Libp2pNetwork, NetworkConfig};
use c0mpute_proto::Hash;
use c0mpute_store::ChunkStore;
use libp2p::multiaddr::Protocol;
use tempfile::tempdir;

/// Sites the hosting node holds: at 100 records a second its records round
/// takes about 8 s, twice [`timing`]'s holder TTL.
const SITES: usize = 800;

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

fn timing() -> Timing {
    Timing {
        announce_every: Duration::from_millis(500),
        records_every: Duration::from_millis(1500),
        repair_every: Duration::from_millis(500),
        holder_ttl: Duration::from_secs(4),
        fetch_timeout: Duration::from_secs(5),
    }
}

fn tiny_site(owner: &libp2p::identity::Keypair, i: usize) -> (BuiltSite, SiteRecord) {
    let name = format!("s-{i}");
    let body = format!("<p>site {i}</p>").into_bytes();
    let (entry, chunks) = c0mpute_core::git::file_entry("index.html", &body);
    let manifest = SiteManifest {
        v: 1,
        name: name.clone(),
        files: BTreeMap::from([("index.html".to_string(), entry)]),
    };
    let rec = SiteRecord::sign(
        owner,
        &name,
        &Hash::of(&manifest.to_bytes()),
        1,
        manifest.total_bytes(),
        vec![],
    )
    .unwrap();
    (BuiltSite { manifest, chunks }, rec)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_node_with_many_sites_stays_a_live_host_while_it_regossips_their_records() {
    let _ = tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "c0mpute_core=warn,c0mpute_net=warn".into()),
        )
        .with_test_writer()
        .try_init();
    // The test runs beside live workers: keep its mesh off the LAN.
    unsafe { std::env::set_var("C0MPUTE_DISABLE_MDNS", "1") };
    let tmp = tempdir().unwrap();

    let da = tmp.path().join("a");
    let (an, astore) = node(&da, vec![]).await;
    let a_addr = listen_addr(&an).await;
    let a = Hosting::start(
        an.clone(),
        astore,
        Options {
            hosts: true,
            disk_override: Some((1 << 40, 2 << 40)),
            catalog_path: Some(da.join("catalog.json")),
            timing: timing(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    // The watcher: it holds nothing, it only listens, as a gateway does.
    let (bn, bstore) = node(&tmp.path().join("b"), vec![a_addr]).await;
    let b = Hosting::start(
        bn.clone(),
        bstore,
        Options {
            hosts: false,
            timing: timing(),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    let a_id = a.peer_id().to_string();
    let seen = |b: Hosting, a_id: String| async move { b.live_hosts().await.contains(&a_id) };
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    while !seen(b.clone(), a_id.clone()).await {
        assert!(tokio::time::Instant::now() < deadline, "the watcher never heard the hosting node");
        tokio::time::sleep(Duration::from_millis(200)).await;
    }

    let owner = libp2p::identity::Keypair::generate_ed25519();
    for i in 0..SITES {
        let (built, rec) = tiny_site(&owner, i);
        a.publish_site(&built, rec).await.unwrap();
    }
    assert_eq!(a.sites().await.len(), SITES);
    // The node is still heard once its list is that long.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    while !seen(b.clone(), a_id.clone()).await {
        assert!(tokio::time::Instant::now() < deadline, "the watcher lost the hosting node while it published");
        tokio::time::sleep(Duration::from_millis(200)).await;
    }

    // Two and a half rounds of records (each about 8 s, one due every
    // 1.5 s): the node must be a live host at every look. `live_hosts`
    // forgets a peer whose last whole holding list is older than the TTL.
    let mut looks = 0;
    let until = tokio::time::Instant::now() + Duration::from_secs(22);
    while tokio::time::Instant::now() < until {
        assert!(
            seen(b.clone(), a_id.clone()).await,
            "the hosting node dropped out of its peer's map after {looks} looks: no whole holding list for a holder TTL"
        );
        looks += 1;
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    a.stop();
    b.stop();
}
