//! Repos over the single-push limit, end to end: the real client (and git)
//! against hosting nodes and gateways on loopback. The striping threshold and
//! the pack size are lowered for this process, so a repo of a dozen MiB takes
//! the path one over 1 GiB takes.
//!
//! * a large repo is pushed in parts, is a striped site, reaches every node,
//!   and clones through a gateway that holds nothing of it, over the helper's
//!   protocol and plain `git clone`; later pushes carry its packs over, and
//!   many small ones are repacked without sending the big packs again;
//! * the same for a private repo; a small repo still goes in one request;
//! * a gateway takes no byte of a push that is unsigned, over its budget or
//!   not of the manifest; one that is not finished resumes, or is deleted;
//! * a gateway from before says so instead of failing in some other way.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::time::Duration;

use axum::http::StatusCode;
use c0mpute_core::git::client::{self, Gateways, Local, PushOptions, PushReport, PushSpec};
use c0mpute_core::git::{self, RepoDoc, StagedHeader};
use c0mpute_core::hosting::git::Refused;
use c0mpute_core::hosting::site::{SiteManifest, SiteRecord, owner_hex};
use c0mpute_core::hosting::{Hosting, Options, Timing, stripe};
use c0mpute_net::{ChunkSource, Libp2pNetwork, NetworkConfig};
use c0mpute_proto::Hash;
use c0mpute_sealed::StorageSecret;
use c0mpute_store::ChunkStore;
use libp2p::identity::Keypair;
use libp2p::multiaddr::Protocol;

const MIB: usize = 1024 * 1024;

fn small_limits() {
    // The tests run beside live workers: keep them off the LAN.
    unsafe { std::env::set_var("C0MPUTE_DISABLE_MDNS", "1") };
    stripe::set_stripe_above_for_tests(4 * MIB as u64);
    git::set_pack_bytes_for_tests(2 * MIB as u64);
}

struct StoreSource(ChunkStore);

#[async_trait::async_trait]
impl ChunkSource for StoreSource {
    async fn read_chunk(&self, hash: &Hash) -> anyhow::Result<Vec<u8>> {
        self.0.get(hash).await
    }
}

async fn node(dir: &Path, bootstrap: Vec<libp2p::Multiaddr>, hosts: bool, max_bytes: u64) -> (Hosting, Arc<Libp2pNetwork>, ChunkStore) {
    let store = ChunkStore::open(dir.join("store")).await.unwrap();
    let net = Arc::new(
        Libp2pNetwork::spawn(
            NetworkConfig::for_dir(dir.join("id"))
                .with_listen(vec!["/ip4/127.0.0.1/tcp/0".parse().unwrap()])
                .with_local_source(Arc::new(StoreSource(store.clone())))
                .with_bootstrap(bootstrap),
        )
        .await
        .unwrap(),
    );
    let h = Hosting::start(
        net.clone(),
        store.clone(),
        Options {
            hosts,
            max_bytes,
            catalog_path: Some(dir.join("catalog.json")),
            disk_override: Some((1 << 40, 2 << 40)),
            timing: Timing {
                announce_every: Duration::from_millis(700),
                records_every: Duration::from_millis(1500),
                repair_every: Duration::from_millis(500),
                holder_ttl: Duration::from_secs(3),
                fetch_timeout: Duration::from_secs(10),
            },
            ..Default::default()
        },
    )
    .await
    .unwrap();
    (h, net, store)
}

async fn address(net: &Libp2pNetwork) -> libp2p::Multiaddr {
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

async fn serve(app: axum::Router) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    format!("http://{addr}")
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

/// A checkout and the key that pushes it.
struct Work {
    dir: PathBuf,
    local: Local,
}

impl Work {
    fn new(dir: PathBuf) -> Self {
        std::fs::create_dir_all(&dir).unwrap();
        let w = Work { local: Local { git_dir: dir.join(".git") }, dir };
        w.git(&["init", "-q", "-b", "main"]);
        w
    }

    fn git(&self, args: &[&str]) -> String {
        let out = Command::new("git")
            .current_dir(&self.dir)
            .args(["-c", "user.name=t", "-c", "user.email=t@example.org", "-c", "gc.auto=0"])
            .args(args)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_TERMINAL_PROMPT", "0")
            .output()
            .unwrap();
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    /// Commit a file of `len` bytes nothing compresses.
    fn commit(&self, name: &str, len: usize) -> String {
        let bytes: Vec<u8> = (0..len).map(|_| rand::random()).collect();
        std::fs::write(self.dir.join(name), bytes).unwrap();
        self.git(&["add", "."]);
        self.git(&["commit", "-q", "-m", name]);
        self.git(&["rev-parse", "HEAD"])
    }
}

async fn push(w: &Work, gw: &str, key: &Keypair, repo: &str, opts: &PushOptions<'_>) -> anyhow::Result<PushReport> {
    let owner = owner_hex(key).unwrap();
    let r = client::push(
        &w.local,
        &Gateways::new([gw.to_string()]),
        key,
        &owner,
        repo,
        &[PushSpec::parse("refs/heads/main:refs/heads/main").unwrap()],
        opts,
    )
    .await?;
    // A refusal comes back per ref, as git reports it.
    for (name, res) in &r.results {
        if let Err(why) = res {
            anyhow::bail!("{name}: {why}");
        }
    }
    Ok(r)
}

fn public() -> PushOptions<'static> {
    PushOptions { public: Some(true), ..Default::default() }
}

/// Everything of `<owner>/<repo>` from `gw` into a new repository; its tip
/// must be `tip` and git must find the repository sound.
async fn fetch_all(root: &Path, gw: &str, owner: &str, repo: &str, tip: &str, secret: Option<&StorageSecret>) {
    let into = Work::new(root.join(format!("clone-{}", rand::random::<u32>())));
    let gws = Gateways::new([gw.to_string()]);
    let mut st = client::fetch_state(&gws, owner, repo).await.unwrap().expect("the repo");
    if let Some(s) = secret {
        client::unseal(&gws, &mut st, owner, repo, s).await.unwrap();
    }
    assert_eq!(st.0.doc.refs["refs/heads/main"], tip);
    client::fetch_objects(&into.local, &gws, &st, owner, repo, &[tip.to_string()]).await.unwrap();
    into.git(&["update-ref", "refs/heads/main", tip]);
    into.git(&["fsck", "--full", "--strict"]);
    let left: Vec<_> = std::fs::read_dir(&into.local.git_dir)
        .unwrap()
        .filter(|e| e.as_ref().unwrap().file_name().to_string_lossy().starts_with("c0mpute-tmp"))
        .collect();
    assert!(left.is_empty(), "scratch files were left behind");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_large_repo_is_pushed_in_parts_spreads_and_clones() {
    small_limits();
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().to_path_buf();
    let (a, an, _) = node(&root.join("a"), vec![], true, 0).await;
    let hub = address(&an).await;
    let mut others = Vec::new();
    for i in 0..3 {
        others.push(node(&root.join(format!("h{i}")), vec![hub.clone()], true, 0).await);
    }
    let (b, _bn, b_store) = node(&root.join("b"), vec![hub.clone()], false, 0).await;
    let (url_a, url_b) = (serve(a.router()).await, serve(b.router()).await);
    tokio::time::sleep(Duration::from_secs(3)).await; // gossipsub mesh warm-up

    let key = Keypair::generate_ed25519();
    let owner = owner_hex(&key).unwrap();
    let w = Work::new(root.join("work"));
    for i in 0..12 {
        w.commit(&format!("blob{i}"), MIB);
    }
    let tip = w.git(&["rev-parse", "HEAD"]);
    let r = push(&w, &url_a, &key, "big", &public()).await.unwrap();
    assert!(r.holders >= 1);

    let site = git::site_id(&owner, "big");
    let rec = a.record_for(&site).await.unwrap();
    assert!(stripe::is_striped(rec.size), "{} bytes", rec.size);
    let gws = Gateways::new([url_a.clone()]);
    let (first, _) = client::fetch_state(&gws, &owner, "big").await.unwrap().unwrap();
    assert!(first.doc.packs.len() > 3, "packs are cut: {:?}", first.doc.packs);
    for p in &first.doc.packs {
        let e = &first.manifest.files[&git::pack_path(p)];
        assert!(e.declared().is_some(), "a striped repo's pack states no SHA-256");
    }
    wait_for("three copies of every part of the repo", 90, || {
        let (a, rec) = (a.clone(), rec.clone());
        async move { a.health(&rec).await.is_some_and(|h| h.min_copies >= 3) }
    })
    .await;
    wait_for("gateway B to learn the repo", 30, || {
        let (b, site) = (b.clone(), site.clone());
        async move { b.record_for(&site).await.is_some() }
    })
    .await;
    fetch_all(&root, &url_b, &owner, "big", &tip, None).await;
    assert!(!b_store.has(&Hash::from_hex(&rec.manifest).unwrap()).await, "gateway B was to hold nothing");

    // git's own client, over dumb HTTP.
    let plain = root.join("plain");
    let (from, to) = (format!("{url_b}/git/{owner}/big.git"), plain.clone());
    let out = tokio::task::spawn_blocking(move || {
        Command::new("git")
            .args(["clone", "-q", &from, to.to_str().unwrap()])
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .output()
            .unwrap()
    })
    .await
    .unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    assert_eq!(std::fs::read(plain.join("blob7")).unwrap(), std::fs::read(w.dir.join("blob7")).unwrap());

    // A byte range of a pack, and one outside it.
    let pack = git::pack_path(&first.doc.packs[0]);
    let size = first.manifest.files[&pack].size;
    let url = format!("{url_b}/git/{owner}/big.git/{pack}");
    let http = reqwest::Client::new();
    let whole = http.get(&url).send().await.unwrap();
    assert_eq!(whole.status(), 200);
    let whole = whole.bytes().await.unwrap();
    assert_eq!(whole.len() as u64, size);
    let part = http.get(&url).header("range", format!("bytes={}-{}", MIB - 10, MIB + 9)).send().await.unwrap();
    assert_eq!(part.status(), 206);
    assert_eq!(part.headers()["content-range"], format!("bytes {}-{}/{size}", MIB - 10, MIB + 9).as_str());
    assert_eq!(part.bytes().await.unwrap(), whole.slice(MIB - 10..MIB + 10));
    let past = http.get(&url).header("range", format!("bytes={size}-")).send().await.unwrap();
    assert_eq!(past.status(), 416);

    // Later pushes keep the packs, and rewrite only small ones.
    let big: Vec<String> = first
        .doc
        .packs
        .iter()
        .filter(|p| git::is_big_pack(first.manifest.files[&git::pack_path(p)].size))
        .cloned()
        .collect();
    assert!(!big.is_empty());
    let mut tip = tip;
    let mut most = 0;
    let mut fell = false;
    for i in 0..18 {
        tip = w.commit(&format!("small{i}"), 2000);
        push(&w, &url_a, &key, "big", &public()).await.unwrap();
        let (now, _) = client::fetch_state(&gws, &owner, "big").await.unwrap().unwrap();
        assert!(big.iter().all(|p| now.doc.packs.contains(p)), "a big pack was sent again (push {i})");
        fell |= now.doc.packs.len() < most;
        most = most.max(now.doc.packs.len());
    }
    assert!(fell, "the small packs were never repacked (most: {most})");
    fetch_all(&root, &url_a, &owner, "big", &tip, None).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_large_private_repo_and_a_small_one() {
    small_limits();
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().to_path_buf();
    let (g, _n, _s) = node(&root.join("g"), vec![], true, 0).await;
    let url = serve(g.router()).await;
    let key = Keypair::generate_ed25519();
    let owner = owner_hex(&key).unwrap();

    let secret = Arc::new(StorageSecret::generate());
    let load = {
        let s = secret.clone();
        move || Ok(s.clone())
    };
    let opts = PushOptions { secret: Some(&load), ..Default::default() };
    let w = Work::new(root.join("private"));
    for i in 0..7 {
        w.commit(&format!("blob{i}"), MIB);
    }
    let tip = w.git(&["rev-parse", "HEAD"]);
    push(&w, &url, &key, "secret", &opts).await.unwrap();
    let rec = g.record_for(&git::site_id(&owner, "secret")).await.unwrap();
    assert!(stripe::is_striped(rec.size));
    fetch_all(&root, &url, &owner, "secret", &tip, Some(&secret)).await;
    let tip = w.commit("more", 1000);
    push(&w, &url, &key, "secret", &opts).await.unwrap();
    fetch_all(&root, &url, &owner, "secret", &tip, Some(&secret)).await;

    // Small: one request, a one-chunk manifest, held whole. It grows into a
    // striped one, and its old packs are kept.
    let w = Work::new(root.join("small"));
    let tip = w.commit("a", 100_000);
    push(&w, &url, &key, "small", &public()).await.unwrap();
    let rec = g.record_for(&git::site_id(&owner, "small")).await.unwrap();
    assert!(!stripe::is_striped(rec.size));
    let state = g.git_state(&owner, "small").await.unwrap();
    assert!(state.parts.is_empty());
    fetch_all(&root, &url, &owner, "small", &tip, None).await;
    let packs = client::fetch_state(&Gateways::new([url.clone()]), &owner, "small").await.unwrap().unwrap().0.doc.packs;
    w.commit("b", 3 * MIB);
    let tip = w.commit("c", 3 * MIB);
    push(&w, &url, &key, "small", &public()).await.unwrap();
    let state = client::fetch_state(&Gateways::new([url.clone()]), &owner, "small").await.unwrap().unwrap().0;
    assert!(stripe::is_striped(state.record.size));
    assert!(packs.iter().all(|p| state.doc.packs.contains(p)));
    fetch_all(&root, &url, &owner, "small", &tip, None).await;
}

/// A staged push built by hand: its header and its chunks.
fn staged(key: &Keypair, repo: &str, pack: &[u8], seq: u64) -> (StagedHeader, Vec<Vec<u8>>) {
    let name = format!("pack-{}", &Hash::of(pack).to_hex()[..40]);
    let head = "refs/heads/main".to_string();
    let doc = RepoDoc {
        v: 1,
        repo: repo.into(),
        head: Some(head.clone()),
        refs: BTreeMap::from([(head, "c".repeat(40))]),
        packs: vec![name.clone()],
        prev: None,
        force: false,
        pushed_at: seq,
        sealed: false,
    };
    let mut files = BTreeMap::new();
    let mut chunks: Vec<Vec<u8>> = Vec::new();
    for (path, bytes) in [
        (git::pack_path(&name), pack.to_vec()),
        (git::idx_path(&name), b"index".to_vec()),
        (git::DOC_PATH.to_string(), doc.to_bytes()),
    ] {
        let (entry, cs) = git::file_entry(&path, &bytes);
        chunks.extend(cs);
        files.insert(path, entry);
    }
    let m = SiteManifest { v: 1, name: git::site_name(repo), files };
    let stored = m.stored();
    let record = SiteRecord::sign(key, &git::site_name(repo), &stored.hash(), seq, m.total_bytes(), vec![]).unwrap();
    let text = |b: Vec<u8>| String::from_utf8(b).unwrap();
    (
        StagedHeader {
            record,
            manifest: text(stored.root),
            parts: stored.parts.into_iter().map(text).collect(),
            doc: text(doc.to_bytes()),
        },
        chunks,
    )
}

fn code<T: std::fmt::Debug>(r: Result<T, Refused>) -> StatusCode {
    r.expect_err("a refusal").0
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_gateway_takes_only_signed_budgeted_listed_bytes_and_forgets_the_rest() {
    small_limits();
    let tmp = tempfile::tempdir().unwrap();
    let key = Keypair::generate_ed25519();
    let owner = owner_hex(&key).unwrap();
    let pack: Vec<u8> = (0..6 * MIB).map(|_| rand::random()).collect();
    let (header, chunks) = staged(&key, "r", &pack, 1000);
    let body = serde_json::to_vec(&header).unwrap();
    let id = header.record.manifest.clone();

    // Over the budget: refused at the header, nothing written.
    let (tight, _tn, tight_store) = node(&tmp.path().join("tight"), vec![], true, 5 * MIB as u64).await;
    assert_eq!(code(tight.git_stage(&owner, "r", &body).await), StatusCode::INSUFFICIENT_STORAGE);
    assert!(!tight_store.has(&Hash::from_hex(&id).unwrap()).await);
    assert_eq!(
        code(tight.git_stage_part(&owner, "r", &id, &git::encode_chunks(&chunks[..1])).await),
        StatusCode::GONE,
        "chunks without an accepted header"
    );

    let (g, _n, store) = node(&tmp.path().join("g"), vec![], true, 10 * MIB as u64).await;
    // Another key's record, a size it does not have, a manifest that is not
    // the signed one.
    let stranger = owner_hex(&Keypair::generate_ed25519()).unwrap();
    assert_eq!(code(g.git_stage(&stranger, "r", &body).await), StatusCode::BAD_REQUEST);
    let mut forged = header.clone();
    forged.record.size += 1;
    assert_eq!(code(g.git_stage(&owner, "r", &serde_json::to_vec(&forged).unwrap()).await), StatusCode::FORBIDDEN);
    let mut huge = header.clone();
    huge.record.size = git::MAX_REPO_BYTES + 1;
    assert_eq!(code(g.git_stage(&owner, "r", &serde_json::to_vec(&huge).unwrap()).await), StatusCode::PAYLOAD_TOO_LARGE);
    let mut swapped = header.clone();
    swapped.doc.push(' ');
    assert_eq!(code(g.git_stage(&owner, "r", &serde_json::to_vec(&swapped).unwrap()).await), StatusCode::BAD_REQUEST);

    // Opened, half sent; a chunk that is not its own is refused.
    let open = g.git_stage(&owner, "r", &body).await.unwrap();
    assert_eq!(open.id, id);
    assert_eq!(open.missing.len(), chunks.len());
    assert_eq!(
        code(g.git_stage_part(&owner, "r", &id, &git::encode_chunks(&[b"not in the manifest".to_vec()])).await),
        StatusCode::BAD_REQUEST
    );
    g.git_stage_part(&owner, "r", &id, &git::encode_chunks(&chunks[..3])).await.unwrap();
    // Bytes on their way count: a second repo of the same size has no room.
    let other: Vec<u8> = (0..6 * MIB).map(|_| rand::random()).collect();
    let (second, _) = staged(&key, "s", &other, 1000);
    let second = serde_json::to_vec(&second).unwrap();
    assert_eq!(code(g.git_stage(&owner, "s", &second).await), StatusCode::INSUFFICIENT_STORAGE);
    // Interrupted: opening it again asks only for the rest.
    let again = g.git_stage(&owner, "r", &body).await.unwrap();
    assert_eq!(again.missing.len(), chunks.len() - 3);
    // A commit with chunks missing is refused, and the repo does not exist.
    let commit = |h: Hosting, owner: String, id: String| async move {
        for _ in 0..200 {
            match h.git_stage_commit(&owner, "r", &id).await {
                Ok(None) => tokio::time::sleep(Duration::from_millis(50)).await,
                Ok(Some(a)) => return Ok(a),
                Err(e) => return Err(e),
            }
        }
        panic!("the commit never ended");
    };
    assert_eq!(code(commit(g.clone(), owner.clone(), id.clone()).await), StatusCode::BAD_REQUEST);
    assert!(g.record_for(&header.record.site_id).await.is_none());

    // Given up on: its chunks and its place in the budget go.
    let first = Hash::of(&chunks[0]);
    assert!(store.has(&first).await);
    wait_for("an unfinished push to be deleted", 30, || {
        let (store, id) = (store.clone(), Hash::from_hex(&id).unwrap());
        async move { !store.has(&first).await && !store.has(&id).await }
    })
    .await;
    assert_eq!(code(g.git_stage_part(&owner, "r", &id, &git::encode_chunks(&chunks)).await), StatusCode::GONE);
    g.git_stage(&owner, "s", &second).await.expect("its room is free again");

    // Sent whole, it is the repo; its chunks outlive the push's record.
    let (g, _n2, store) = node(&tmp.path().join("g2"), vec![], true, 0).await;
    g.git_stage(&owner, "r", &body).await.unwrap();
    g.git_stage_part(&owner, "r", &id, &git::encode_chunks(&chunks)).await.unwrap();
    let a = commit(g.clone(), owner.clone(), id.clone()).await.unwrap();
    assert_eq!(a.seq, 1000);
    tokio::time::sleep(Duration::from_secs(12)).await;
    assert!(store.has(&first).await, "a committed push was cleaned up as an unfinished one");
    // An older version is refused at the header.
    let (stale, _) = staged(&key, "r", &other, 999);
    assert_eq!(code(g.git_stage(&owner, "r", &serde_json::to_vec(&stale).unwrap()).await), StatusCode::CONFLICT);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_older_gateway_is_named_as_the_reason() {
    small_limits();
    let tmp = tempfile::tempdir().unwrap();
    // It knows no such route, and answers "no such repo" to reads.
    let url = serve(axum::Router::new().fallback(|| async { StatusCode::NOT_FOUND })).await;
    let w = Work::new(tmp.path().join("work"));
    w.commit("a", 3 * MIB);
    w.commit("b", 3 * MIB);
    let e = push(&w, &url, &Keypair::generate_ed25519(), "big", &public()).await.unwrap_err();
    assert!(format!("{e:#}").contains("has to be updated"), "{e:#}");
}
