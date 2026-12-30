//! A git push, the gateway's own content policy, and a version nobody holds
//! (c0mpute#1032), on one hosting node that takes pushes and subscribes to a
//! labeler with `malware = "refuse"`: the gateway of the report.
//!
//! What happened there: 19 public repos were pushed and acknowledged, and
//! seconds later the gateway's periodic policy check let each one go (their
//! `HEAD` file, the same 23 bytes in every repo, carried a label). The first
//! and only copy was gone, reads said "no holders", and every later push was
//! refused with "current version unavailable", so the owner could not repair
//! them.
//!
//! * A push the node's policy refuses is refused, with the file, the label
//!   and the labeler, and nothing of it is stored or becomes the repo's
//!   record. A push it does not refuse is acknowledged and stays held.
//! * A version that was acknowledged and let go later (the label came after
//!   the push) leaves the repo with a record and no holder. A push from the
//!   owner replaces it once that has lasted a few holder TTLs: not at once,
//!   not from another key, not with an older push replayed. Once the repo is
//!   readable again, a push built on nothing is refused as before.
//! * A repo its owner removed (`c0mpute hosting rm`, which leaves an empty
//!   site under the repo's name) takes a push again: it used to be refused
//!   for good as "a non-git site".

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::http::StatusCode;
use base64::Engine as _;
use c0mpute_core::git::{self, PushHeader, RepoDoc};
use c0mpute_core::hosting::git::{LOST_AFTER_TTLS, Refused};
use c0mpute_core::hosting::replicas::RefusalTally;
use c0mpute_core::hosting::site::{BuiltSite, SiteManifest, SiteRecord, owner_hex};
use c0mpute_core::hosting::{Hosting, Options, Timing};
use c0mpute_core::moderation::{Action, Gate, Label, LabelerClient, LabelerSource, ModerationConfig, canonical};
use c0mpute_net::libp2p::identity::ed25519;
use c0mpute_net::{ChunkSource, Libp2pNetwork, NetworkConfig};
use c0mpute_proto::Hash;
use c0mpute_store::ChunkStore;
use futures::future::{BoxFuture, FutureExt};
use sha2::{Digest, Sha256};
use tempfile::tempdir;

const DID: &str = "did:web:labeler.test";
/// What git writes to `HEAD` of a repo whose default branch is `master`: the
/// file the labeler of the report had a `malware` label for.
const HEAD_MASTER: &[u8] = b"ref: refs/heads/master\n";

struct StoreSource(ChunkStore);

#[async_trait::async_trait]
impl ChunkSource for StoreSource {
    async fn read_chunk(&self, hash: &Hash) -> anyhow::Result<Vec<u8>> {
        self.0.get(hash).await
    }
}

async fn node(dir: &std::path::Path) -> (Arc<Libp2pNetwork>, ChunkStore) {
    let store = ChunkStore::open(dir.join("store")).await.unwrap();
    let net = Libp2pNetwork::spawn(
        NetworkConfig::for_dir(dir.join("id"))
            .with_listen(vec!["/ip4/127.0.0.1/tcp/0".parse().unwrap()])
            .with_local_source(Arc::new(StoreSource(store.clone())))
            .with_bootstrap(vec![]),
    )
    .await
    .unwrap();
    (Arc::new(net), store)
}

/// Short enough that a copy let go is deleted, and a version counts as lost,
/// within seconds.
fn fast() -> Timing {
    Timing {
        announce_every: Duration::from_millis(700),
        records_every: Duration::from_millis(1500),
        repair_every: Duration::from_millis(500),
        holder_ttl: Duration::from_secs(2),
        fetch_timeout: Duration::from_secs(2),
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

/// A labeler that answers every question with the labels it has right now.
struct Labeler {
    key: ed25519::Keypair,
    labels: Mutex<Vec<Label>>,
}

impl Labeler {
    fn label(&self, file: &[u8], val: &str) {
        let mut l = Label {
            src: DID.into(),
            uri: format!("sha256:{}", hex::encode(Sha256::digest(file))),
            val: val.into(),
            neg: false,
            cts: "2026-01-01T00:00:00Z".into(),
            exp: "2099-01-01T00:00:00Z".into(),
            evidence: Some("reputation:somewhere.test".into()),
            sig: String::new(),
        };
        let sig = self.key.sign(canonical(&l).unwrap().as_bytes());
        l.sig = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(sig);
        self.labels.lock().unwrap().push(l);
    }

    fn answer(&self) -> BoxFuture<'static, Result<Vec<Label>, String>> {
        let labels = self.labels.lock().unwrap().clone();
        async move { Ok(labels) }.boxed()
    }
}

impl LabelerClient for Labeler {
    fn scan(&self, _: &LabelerSource, _: &str, _: &str, _: &[u8]) -> BoxFuture<'static, Result<Vec<Label>, String>> {
        self.answer()
    }
    fn query(&self, _: &LabelerSource, _: &str) -> BoxFuture<'static, Result<Vec<Label>, String>> {
        self.answer()
    }
    fn query_many(&self, _: &LabelerSource, _: &[String]) -> BoxFuture<'static, Result<Vec<Label>, String>> {
        self.answer()
    }
}

/// One hosting node that takes pushes, with a `malware = "refuse"` policy.
async fn gateway(dir: &std::path::Path) -> (Hosting, ChunkStore, Arc<Labeler>) {
    let _ = tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "c0mpute_core=info,c0mpute_net=warn".into()),
        )
        .with_test_writer()
        .try_init();
    // The test runs beside live workers: keep it off the LAN.
    unsafe { std::env::set_var("C0MPUTE_DISABLE_MDNS", "1") };
    let labeler = Arc::new(Labeler {
        key: ed25519::Keypair::generate(),
        labels: Mutex::new(Vec::new()),
    });
    let gate = Gate::new(
        ModerationConfig {
            labelers: vec![LabelerSource {
                url: "https://labeler.test".into(),
                did: DID.into(),
                public_key: base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(labeler.key.public().to_bytes()),
                token_env: String::new(),
                appeal: "appeals@labeler.test".into(),
            }],
            actions: BTreeMap::from([("malware".to_string(), Action::Refuse)]),
            // The shortest re-check the gate allows.
            recheck_secs: 30,
            ..Default::default()
        },
        labeler.clone(),
    )
    .expect("a policy with a labeler and a refusing action");
    let (net, store) = node(dir).await;
    let hosting = Hosting::start(
        net,
        store.clone(),
        Options {
            hosts: true,
            disk_override: Some((1 << 40, 2 << 40)),
            catalog_path: Some(dir.join("catalog.json")),
            timing: fast(),
            moderation: Some(gate),
            ..Default::default()
        },
    )
    .await
    .unwrap();
    (hosting, store, labeler)
}

/// A push as the client builds one for a public repo: `HEAD`, `info/refs`,
/// `objects/info/packs`, one pack with its index, and the ref map.
struct Push {
    body: Vec<u8>,
    record: SiteRecord,
    /// The pack's (only) chunk.
    pack_chunk: Hash,
}

fn push(
    owner: &libp2p::identity::Keypair,
    repo: &str,
    branch: &str,
    pack: &[u8],
    seq: u64,
    prev: Option<&str>,
) -> Push {
    let name = format!("pack-{}", &Hash::of(pack).to_hex()[..40]);
    let head = format!("refs/heads/{branch}");
    let doc = RepoDoc {
        v: 1,
        repo: repo.to_string(),
        head: Some(head.clone()),
        refs: BTreeMap::from([(head, "c".repeat(40))]),
        packs: vec![name.clone()],
        prev: prev.map(String::from),
        force: false,
        pushed_at: seq,
        sealed: false,
    };
    let files: Vec<(String, Vec<u8>)> = vec![
        ("HEAD".into(), doc.head_file().into_bytes()),
        ("info/refs".into(), doc.info_refs(&BTreeMap::new()).into_bytes()),
        ("objects/info/packs".into(), doc.packs_file().into_bytes()),
        (git::pack_path(&name), pack.to_vec()),
        (git::idx_path(&name), [pack, &b" index"[..]].concat()),
        (git::DOC_PATH.into(), doc.to_bytes()),
    ];
    let mut entries = BTreeMap::new();
    let mut chunks: Vec<Vec<u8>> = Vec::new();
    for (path, bytes) in &files {
        let (entry, cs) = git::file_entry(path, bytes);
        for c in cs {
            if !chunks.contains(&c) {
                chunks.push(c);
            }
        }
        entries.insert(path.clone(), entry);
    }
    let manifest = SiteManifest {
        v: 1,
        name: git::site_name(repo),
        files: entries,
    };
    let mbytes = manifest.to_bytes();
    let record = SiteRecord::sign(
        owner,
        &git::site_name(repo),
        &Hash::of(&mbytes),
        seq,
        manifest.total_bytes(),
        vec![],
    )
    .unwrap();
    let header = PushHeader {
        record: record.clone(),
        manifest: String::from_utf8(mbytes).unwrap(),
    };
    Push {
        body: git::encode_push(&header, &chunks),
        record,
        pack_chunk: Hash::of(pack),
    }
}

fn refused(res: Result<c0mpute_core::hosting::git::Accepted, Refused>, what: &str) -> (StatusCode, String) {
    match res {
        Ok(a) => panic!("{what}: the push was acknowledged ({a:?})"),
        Err(Refused(code, why)) => (code, why),
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_push_the_gateways_own_policy_refuses_is_not_acknowledged() {
    let tmp = tempdir().unwrap();
    let (g, store, labeler) = gateway(tmp.path()).await;
    let owner = libp2p::identity::Keypair::generate_ed25519();
    let owner_key = owner_hex(&owner).unwrap();
    labeler.label(HEAD_MASTER, "malware");

    // The repo of the report: public, default branch `master`.
    let p = push(&owner, "labelled", "master", b"pack of the labelled repo", 1000, None);
    let (code, why) = refused(
        g.git_push(&owner_key, "labelled", &p.body).await,
        "a push this node would let go on its next policy check",
    );
    assert_eq!(code, StatusCode::FORBIDDEN, "{why}");
    // The pusher is told which file, which label, whose, and where to appeal.
    for part in ["content policy", "HEAD", "malware", DID, "reputation:somewhere.test", "appeals@labeler.test"] {
        assert!(why.contains(part), "the refusal does not say {part:?}: {why}");
    }
    // Nothing of it is here: no record (so nothing was gossiped as a repo
    // with no holder), no chunk.
    assert!(g.record_for(&p.record.site_id).await.is_none(), "a refused push became the repo's record");
    assert!(!store.has(&p.pack_chunk).await, "a refused push was stored");
    assert!(g.holders(&p.record.site_id).await.is_empty());

    // The same repo with an unlabelled HEAD is taken, and is still held and
    // readable after the periodic policy check has had several turns: an
    // acknowledged push has a holder.
    let ok = push(&owner, "clean", "main", b"pack of the clean repo", 1000, None);
    let accepted = g
        .git_push(&owner_key, "clean", &ok.body)
        .await
        .expect("a push the policy does not refuse is accepted");
    assert_eq!(accepted.seq, 1000);
    tokio::time::sleep(Duration::from_secs(3)).await;
    assert_eq!(g.holders(&ok.record.site_id).await, vec![g.peer_id().to_string()]);
    let (_, head) = g.read_file(&ok.record, "HEAD").await.unwrap().expect("HEAD");
    assert_eq!(head, b"ref: refs/heads/main\n");
    assert!(g.refusals(&ok.record.site_id).await.is_empty());
    g.stop();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_owner_can_push_again_over_a_version_nobody_holds_and_nobody_else_can() {
    let tmp = tempdir().unwrap();
    let (g, store, labeler) = gateway(tmp.path()).await;
    let owner = libp2p::identity::Keypair::generate_ed25519();
    let owner_key = owner_hex(&owner).unwrap();

    // Pushed and acknowledged while nothing in it is labelled.
    let v1 = push(&owner, "repo", "master", b"the first pack", 1000, None);
    let site = v1.record.site_id.clone();
    g.git_push(&owner_key, "repo", &v1.body).await.expect("the first push");
    assert_eq!(g.holders(&site).await, vec![g.peer_id().to_string()]);

    // The label arrives afterwards: the node lets its copy go on a later
    // check (that is its operator's policy, DIP-0036) and deletes the chunks
    // one holder TTL on. The repo is now a record with no holder.
    labeler.label(HEAD_MASTER, "malware");
    {
        let (g, store, site, chunk) = (g.clone(), store.clone(), site.clone(), v1.pack_chunk);
        wait_for("the labelled copy being let go and its chunks deleted", 90, move || {
            let (g, store, site) = (g.clone(), store.clone(), site.clone());
            async move {
                g.holders(&site).await.is_empty()
                    && !store.has(&chunk).await
                    && g.refusals(&site).await
                        == vec![RefusalTally {
                            labeler: DID.into(),
                            val: "malware".into(),
                            count: 1,
                        }]
            }
        })
        .await;
    }
    assert_eq!(g.record_for(&site).await.map(|r| r.seq), Some(1000));

    // What the owner's client sends now: it could not read the repo, so it
    // builds a first push (no `prev`) with everything in it. This one has an
    // unlabelled HEAD, so the policy has nothing against it.
    let v2 = push(&owner, "repo", "main", b"the whole repo again", 2000, None);

    // Not at once: a version is lost only after it has had no source for a
    // few holder TTLs (a node that just started, or a holder restarting,
    // must not look like a lost repo). The refusal says why there is no
    // copy and when to push again.
    let (code, why) = refused(g.git_push(&owner_key, "repo", &v2.body).await, "a push the moment the version went");
    assert_eq!(code, StatusCode::BAD_GATEWAY, "{why}");
    for part in ["unavailable", "no node holds it", "push again", "refused this version", "malware", DID] {
        assert!(why.contains(part), "the refusal does not say {part:?}: {why}");
    }

    // Never from another key: a record signed by someone else is not this
    // repo's, whatever state the repo is in.
    let intruder = libp2p::identity::Keypair::generate_ed25519();
    let theirs = push(&intruder, "repo", "main", b"not the owner's", 5000, None);
    let (code, why) = refused(g.git_push(&owner_key, "repo", &theirs.body).await, "another key's push to the owner's repo");
    assert_eq!(code, StatusCode::BAD_REQUEST, "{why}");

    // Once the version has been without a source for long enough...
    tokio::time::sleep(fast().holder_ttl * LOST_AFTER_TTLS + Duration::from_secs(1)).await;
    // ...still not from another key,
    let (code, why) = refused(g.git_push(&owner_key, "repo", &theirs.body).await, "another key's push to a lost repo");
    assert_eq!(code, StatusCode::BAD_REQUEST, "{why}");
    // not with an older push of the owner's replayed,
    let old = push(&owner, "repo", "main", b"an older push", 500, None);
    let (code, why) = refused(g.git_push(&owner_key, "repo", &old.body).await, "an older push replayed over a lost version");
    assert_eq!(code, StatusCode::CONFLICT, "{why}");
    assert!(why.contains("stale push"), "{why}");
    // and not with a push built on some other version.
    let confused = push(&owner, "repo", "main", b"built on something else", 2500, Some(&"f".repeat(64)));
    let (code, why) = refused(g.git_push(&owner_key, "repo", &confused.body).await, "a push built on another version");
    assert_eq!(code, StatusCode::CONFLICT, "{why}");
    assert_eq!(g.record_for(&site).await.map(|r| r.seq), Some(1000), "a refused push replaced the record");

    // The owner's push replaces it, and the repo reads again.
    let accepted = g
        .git_push(&owner_key, "repo", &v2.body)
        .await
        .expect("the owner's push replaces a version nobody holds");
    assert_eq!(accepted.seq, 2000);
    assert_eq!(g.record_for(&site).await, Some(v2.record.clone()));
    assert_eq!(g.holders(&site).await, vec![g.peer_id().to_string()]);
    let (_, head) = g.read_file(&v2.record, "HEAD").await.unwrap().expect("HEAD");
    assert_eq!(head, b"ref: refs/heads/main\n");
    assert!(store.has(&v2.pack_chunk).await);
    assert!(g.refusals(&site).await.is_empty(), "the refusal was of the old version");

    // The repo is healthy again, so the usual rule is back: a push built on
    // nothing (a stale or fresh clone that never read the repo) is refused.
    let blind = push(&owner, "repo", "main", b"a clone that never fetched", 3000, None);
    let (code, why) = refused(g.git_push(&owner_key, "repo", &blind.body).await, "a push built on nothing over a readable repo");
    assert_eq!(code, StatusCode::CONFLICT, "{why}");
    assert!(why.contains("moved on"), "{why}");
    assert_eq!(g.record_for(&site).await, Some(v2.record.clone()));
    // And still held after the policy check has had its turns.
    tokio::time::sleep(Duration::from_secs(3)).await;
    assert_eq!(g.holders(&site).await, vec![g.peer_id().to_string()]);

    // The owner removes the repo: `c0mpute hosting rm --name git-repo`
    // publishes an empty site under its name. Nothing of a repo is left to
    // keep, so a push starts it afresh (from the owner's key only).
    let empty = SiteManifest {
        v: 1,
        name: git::site_name("repo"),
        files: BTreeMap::new(),
    };
    let removed = SiteRecord::sign(&owner, &git::site_name("repo"), &Hash::of(&empty.to_bytes()), 3500, 0, vec![]).unwrap();
    g.publish_site(
        &BuiltSite {
            manifest: empty,
            chunks: Vec::new(),
        },
        removed.clone(),
    )
    .await
    .expect("the owner empties the site");
    assert_eq!(g.record_for(&site).await, Some(removed));
    let (code, why) = refused(g.git_push(&owner_key, "repo", &theirs.body).await, "another key's push to an emptied repo");
    assert_eq!(code, StatusCode::BAD_REQUEST, "{why}");
    let again = push(&owner, "repo", "main", b"the repo, pushed after it was removed", 4000, None);
    let accepted = g
        .git_push(&owner_key, "repo", &again.body)
        .await
        .expect("a push to a repo its owner had removed");
    assert_eq!(accepted.seq, 4000);
    assert_eq!(g.record_for(&site).await, Some(again.record.clone()));
    let (_, head) = g.read_file(&again.record, "HEAD").await.unwrap().expect("HEAD");
    assert_eq!(head, b"ref: refs/heads/main\n");
    g.stop();
}
