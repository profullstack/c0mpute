//! App uploads into private storage: the gateway side.
//!
//! An app (PairUX, anything built on `@profullstack/c0mpute-sealed`) seals an
//! object on the user's device, wrapped only to the user's linked storage
//! identity, and signs the object's hosting record with a fresh per-object
//! key whose seed it wraps to the user as custody
//! ([`c0mpute_sealed::Meta::custody`]). It then streams the ciphertext to a
//! gateway that takes uploads, with a ticket c0mpute.com issued for the
//! user's account. The gateway never holds a key. It checks the ticket (who
//! may upload how much), the record signature, the sealed header's shape and
//! the size, then holds the site and gossips its record exactly as a
//! publisher's own node would, so replication, healing, serving and storage
//! proofs run unchanged over the ciphertext.
//!
//! Routes (merged into [`Hosting::router`]; CORS open, bearer tickets only,
//! never cookies):
//!
//! * `PUT  /storage/v1/sealed/{site_id}?offset=N` append ciphertext at `N`
//!   (resumable: a wrong offset answers 409 with what has arrived)
//! * `GET  /storage/v1/sealed/{site_id}` network status (copies), plus upload
//!   progress when a ticket is sent
//! * `POST /storage/v1/sealed/{site_id}/finish` body `{"record": SiteRecord}`:
//!   verify and publish. 200 `"status": "published"`, or 202
//!   `"status": "publishing"` when the publish is still running after
//!   [`FINISH_WAIT`] (it goes on; the GET above shows when it is done)
//! * `POST /storage/v1/sealed/{site_id}/delete` body `{"record": SiteRecord}`:
//!   a tombstone (an empty version of the object, see [`tombstone_ok`])
//!   signed by the object's own key. The signature is the authorization, so
//!   no ticket: only whoever holds the per-object key (the owner through
//!   custody, or the app that made it) can sign one. Holders switch to the
//!   empty version and drop the ciphertext; the answer counts the holders
//!   before (`holders_before`) and those already on the tombstone
//!   (`tombstone_holders`).
//!
//! Off unless the operator names the ticket issuer's ed25519 public key
//! (`[hosting] sealed_ingest_issuer`, or `C0MPUTE_SEALED_INGEST_ISSUER`).

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};
use std::time::Duration;

use axum::Router;
use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, Path as AxPath, Query, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use c0mpute_proto::Hash;
use serde::{Deserialize, Serialize};
use tracing::{info, warn};

use super::site::SiteRecord;
use super::{Hosting, TARGET_REPLICAS};

/// Largest single sealed object an app may upload: a 192 MiB part after
/// Padmé padding, AEAD tags and the header stays under this.
pub const MAX_OBJECT_BYTES: u64 = 200 * 1024 * 1024;
/// Largest body of one PUT.
pub const MAX_PIECE_BYTES: usize = 16 * 1024 * 1024;
/// Domain separation for ticket signatures.
const TICKET_DOMAIN: &str = "c0mpute-sealed-ticket-v1";
/// Staged uploads nobody finished are dropped after this.
const STALE_AFTER: Duration = Duration::from_secs(24 * 3600);
/// How long the gateway keeps re-gossiping a fresh object's record while it
/// has fewer than the target copies (the app is gone by then).
const REGOSSIP_FOR: Duration = Duration::from_secs(30 * 60);

struct Config {
    issuer: c0mpute_net::libp2p::identity::ed25519::PublicKey,
    dir: PathBuf,
}

static CONFIG: RwLock<Option<Arc<Config>>> = RwLock::new(None);
/// Ledger updates are read-modify-write on a small JSON file per upload.
static LEDGER_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
/// At most two objects are hashed and published at once (each up to
/// [`MAX_OBJECT_BYTES`] in memory).
static PUBLISH: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
/// How long `finish` waits for the publish before it answers 202
/// "publishing" (the publish goes on in its own task). Well under what a
/// proxy in front of the gateway allows a request.
const FINISH_WAIT: Duration = Duration::from_secs(if cfg!(test) { 1 } else { 20 });
/// A publish still running after this is given up, so it stops holding one
/// of the [`PUBLISH`] slots; the staged bytes stay for another `finish`.
const PUBLISH_TIMEOUT: Duration = Duration::from_secs(10 * 60);

/// How a publish ended: done, or the response that refuses.
type PublishOutcome = Result<(), (StatusCode, String)>;
/// Publishes under way, by `<upload>/<site id>`.
static PUBLISHING: std::sync::Mutex<BTreeMap<String, tokio::sync::watch::Receiver<Option<PublishOutcome>>>> =
    std::sync::Mutex::new(BTreeMap::new());

/// Turn app uploads on (a 64-hex ed25519 issuer key) or off (empty). Staged
/// bytes live under `dir`. Returns false when the key is not usable.
pub fn configure(issuer_hex: &str, dir: PathBuf) -> bool {
    let issuer_hex = issuer_hex.trim();
    let mut slot = match CONFIG.write() {
        Ok(s) => s,
        Err(_) => return false,
    };
    if issuer_hex.is_empty() {
        *slot = None;
        return true;
    }
    let Some(issuer) = hex::decode(issuer_hex)
        .ok()
        .and_then(|b| c0mpute_net::libp2p::identity::ed25519::PublicKey::try_from_bytes(&b).ok())
    else {
        *slot = None;
        return false;
    };
    let fresh = slot.is_none();
    *slot = Some(Arc::new(Config { issuer, dir: dir.clone() }));
    drop(slot);
    if fresh && tokio::runtime::Handle::try_current().is_ok() {
        tokio::spawn(async move {
            loop {
                sweep_stale(&dir).await;
                tokio::time::sleep(Duration::from_secs(3600)).await;
            }
        });
    }
    info!("hosting: app uploads into private storage on (/storage/v1/sealed)");
    true
}

fn config() -> Option<Arc<Config>> {
    CONFIG.read().ok().and_then(|c| c.clone())
}

async fn sweep_stale(dir: &Path) {
    let Ok(mut rd) = tokio::fs::read_dir(dir).await else { return };
    while let Ok(Some(e)) = rd.next_entry().await {
        let old = e
            .metadata()
            .await
            .ok()
            .and_then(|m| m.modified().ok())
            .and_then(|t| t.elapsed().ok())
            .is_some_and(|age| age > STALE_AFTER);
        if old {
            let _ = tokio::fs::remove_dir_all(e.path()).await;
        }
    }
}

/// What c0mpute.com signs for one upload session of one account.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Ticket {
    pub v: u8,
    /// Upload session id (also the staging directory name).
    pub upload: String,
    /// Opaque account reference (logs only; never the account id itself).
    #[serde(default)]
    pub sub: String,
    /// Most ciphertext bytes this session may send, all objects together.
    pub max_bytes: u64,
    /// Most objects (sites) this session may create.
    pub max_objects: u32,
    /// Unix seconds.
    pub exp: u64,
}

fn valid_upload_id(s: &str) -> bool {
    (8..=64).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn valid_site_id(s: &str) -> bool {
    s.len() == 20 && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Check a `<payload>.<sig>` ticket (both base64url) against the issuer key.
pub fn verify_ticket(raw: &str, issuer: &c0mpute_net::libp2p::identity::ed25519::PublicKey, now: u64) -> Result<Ticket, &'static str> {
    let (payload, sig) = raw.trim().split_once('.').ok_or("malformed ticket")?;
    let sig = URL_SAFE_NO_PAD.decode(sig).map_err(|_| "malformed ticket")?;
    if !issuer.verify(format!("{TICKET_DOMAIN}\n{payload}").as_bytes(), &sig) {
        return Err("ticket signature does not verify");
    }
    let json = URL_SAFE_NO_PAD.decode(payload).map_err(|_| "malformed ticket")?;
    let t: Ticket = serde_json::from_slice(&json).map_err(|_| "malformed ticket")?;
    if t.v != 1 || !valid_upload_id(&t.upload) {
        return Err("unsupported ticket");
    }
    if t.exp < now {
        return Err("ticket expired: ask the app to start the upload again");
    }
    Ok(t)
}

#[derive(Default, Serialize, Deserialize)]
struct Ledger {
    /// Bytes received, all objects together.
    bytes: u64,
    objects: BTreeSet<String>,
    /// Published objects and their sizes.
    published: BTreeMap<String, u64>,
}

fn ledger_path(dir: &Path, upload: &str) -> PathBuf {
    dir.join(upload).join("ledger.json")
}

fn staged_path(dir: &Path, upload: &str, site_id: &str) -> PathBuf {
    dir.join(upload).join(format!("{site_id}.blob"))
}

async fn load_ledger(dir: &Path, upload: &str) -> Ledger {
    match tokio::fs::read(ledger_path(dir, upload)).await {
        Ok(b) => serde_json::from_slice(&b).unwrap_or_default(),
        Err(_) => Ledger::default(),
    }
}

async fn save_ledger(dir: &Path, upload: &str, l: &Ledger) -> std::io::Result<()> {
    let path = ledger_path(dir, upload);
    if let Some(d) = path.parent() {
        tokio::fs::create_dir_all(d).await?;
    }
    let tmp = path.with_extension("tmp");
    tokio::fs::write(&tmp, serde_json::to_vec(l).unwrap_or_default()).await?;
    tokio::fs::rename(&tmp, &path).await
}

fn cors(mut resp: Response) -> Response {
    let h = resp.headers_mut();
    h.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("*"));
    h.insert(header::ACCESS_CONTROL_ALLOW_METHODS, HeaderValue::from_static("GET, PUT, POST, OPTIONS"));
    h.insert(header::ACCESS_CONTROL_ALLOW_HEADERS, HeaderValue::from_static("authorization, content-type"));
    h.insert(header::ACCESS_CONTROL_MAX_AGE, HeaderValue::from_static("600"));
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    resp
}

fn reply(status: StatusCode, body: serde_json::Value) -> Response {
    cors((status, axum::Json(body)).into_response())
}

fn refuse(status: StatusCode, msg: impl Into<String>) -> Response {
    reply(status, serde_json::json!({ "error": msg.into() }))
}

fn bearer(headers: &HeaderMap) -> Option<&str> {
    let v = headers.get(header::AUTHORIZATION)?.to_str().ok()?;
    let (scheme, rest) = v.split_once(' ')?;
    scheme.eq_ignore_ascii_case("bearer").then(|| rest.trim())
}

/// The config and a verified ticket, or the response that refuses.
fn authorize(headers: &HeaderMap) -> Result<(Arc<Config>, Ticket), Response> {
    let Some(cfg) = config() else {
        return Err(refuse(StatusCode::NOT_FOUND, "this gateway does not take app uploads"));
    };
    let Some(raw) = bearer(headers) else {
        return Err(refuse(StatusCode::UNAUTHORIZED, "send the upload ticket from c0mpute.com as Authorization: Bearer <ticket>"));
    };
    match verify_ticket(raw, &cfg.issuer, now_secs()) {
        Ok(t) => Ok((cfg, t)),
        Err(e) => Err(refuse(StatusCode::UNAUTHORIZED, e)),
    }
}

/// Routes, merged into the hosting router.
pub fn router() -> Router<Hosting> {
    Router::new()
        .route("/storage/v1/sealed/{site_id}", get(status).put(put_piece).options(preflight))
        .route("/storage/v1/sealed/{site_id}/finish", post(finish).options(preflight))
        .route("/storage/v1/sealed/{site_id}/delete", post(delete).options(preflight))
        .layer(DefaultBodyLimit::max(MAX_PIECE_BYTES + 64 * 1024))
}

async fn preflight() -> Response {
    cors(StatusCode::NO_CONTENT.into_response())
}

#[derive(Deserialize)]
struct PutQuery {
    offset: Option<u64>,
}

async fn put_piece(AxPath(site_id): AxPath<String>, Query(q): Query<PutQuery>, headers: HeaderMap, body: Bytes) -> Response {
    let (cfg, t) = match authorize(&headers) {
        Ok(x) => x,
        Err(r) => return r,
    };
    let site_id = site_id.to_ascii_lowercase();
    if !valid_site_id(&site_id) {
        return refuse(StatusCode::BAD_REQUEST, "expected /storage/v1/sealed/<20-hex site id>");
    }
    let Some(offset) = q.offset else {
        return refuse(StatusCode::BAD_REQUEST, "missing ?offset=<bytes already sent>");
    };
    if body.is_empty() {
        return refuse(StatusCode::BAD_REQUEST, "empty body");
    }
    let _g = LEDGER_LOCK.lock().await;
    let mut l = load_ledger(&cfg.dir, &t.upload).await;
    if l.published.contains_key(&site_id) {
        return refuse(StatusCode::CONFLICT, "this object was already published");
    }
    if !l.objects.contains(&site_id) && l.objects.len() >= t.max_objects as usize {
        return refuse(StatusCode::PAYLOAD_TOO_LARGE, format!("this upload may create at most {} objects", t.max_objects));
    }
    let path = staged_path(&cfg.dir, &t.upload, &site_id);
    let have = tokio::fs::metadata(&path).await.map(|m| m.len()).unwrap_or(0);
    if offset != have {
        return reply(
            StatusCode::CONFLICT,
            serde_json::json!({ "error": "offset does not match what has arrived; resume from `received`", "received": have }),
        );
    }
    if have == 0 && body.len() >= 8 && body[..8] != c0mpute_sealed::format::MAGIC {
        return refuse(StatusCode::BAD_REQUEST, "not a sealed object (c0mpute-private-v1): only ciphertext is accepted");
    }
    if have + body.len() as u64 > MAX_OBJECT_BYTES {
        return refuse(
            StatusCode::PAYLOAD_TOO_LARGE,
            format!("one object may be at most {} MiB; split bigger files into parts", MAX_OBJECT_BYTES >> 20),
        );
    }
    if l.bytes + body.len() as u64 > t.max_bytes {
        return refuse(StatusCode::PAYLOAD_TOO_LARGE, "this upload is over the bytes its ticket allows");
    }
    if let Some(d) = path.parent()
        && let Err(e) = tokio::fs::create_dir_all(d).await
    {
        warn!(err = %e, "sealed ingest: staging dir");
        return refuse(StatusCode::INSUFFICIENT_STORAGE, "staging failed");
    }
    let write = async {
        use tokio::io::AsyncWriteExt;
        let mut f = tokio::fs::OpenOptions::new().create(true).append(true).open(&path).await?;
        f.write_all(&body).await?;
        f.flush().await
    };
    if let Err(e) = write.await {
        warn!(err = %e, "sealed ingest: write");
        return refuse(StatusCode::INSUFFICIENT_STORAGE, "could not stage the bytes");
    }
    l.bytes += body.len() as u64;
    l.objects.insert(site_id);
    if let Err(e) = save_ledger(&cfg.dir, &t.upload, &l).await {
        warn!(err = %e, "sealed ingest: ledger");
    }
    reply(StatusCode::OK, serde_json::json!({ "received": have + body.len() as u64 }))
}

async fn network_status(h: &Hosting, site_id: &str) -> serde_json::Value {
    let rec = h.record_for(site_id).await;
    let copies = h.copies(site_id).await;
    serde_json::json!({
        "site_id": site_id,
        "ref": crate::sealed_store::plain_ref(site_id),
        "published": rec.is_some(),
        "seq": rec.as_ref().map(|r| r.seq),
        "size": rec.as_ref().map(|r| r.size),
        "copies": copies,
        "target": TARGET_REPLICAS,
    })
}

async fn status(State(h): State<Hosting>, AxPath(site_id): AxPath<String>, headers: HeaderMap) -> Response {
    let site_id = site_id.to_ascii_lowercase();
    if !valid_site_id(&site_id) {
        return refuse(StatusCode::BAD_REQUEST, "expected /storage/v1/sealed/<20-hex site id>");
    }
    let mut body = network_status(&h, &site_id).await;
    // Upload progress for the app that is sending it (to resume).
    if bearer(&headers).is_some()
        && let Ok((cfg, t)) = authorize(&headers)
    {
        let l = load_ledger(&cfg.dir, &t.upload).await;
        let received = match l.published.get(&site_id) {
            Some(n) => *n,
            None => tokio::fs::metadata(staged_path(&cfg.dir, &t.upload, &site_id)).await.map(|m| m.len()).unwrap_or(0),
        };
        body["received"] = received.into();
        body["finished"] = l.published.contains_key(&site_id).into();
    }
    reply(StatusCode::OK, body)
}

#[derive(Deserialize)]
struct FinishBody {
    record: SiteRecord,
}

/// The sealed format's fixed shape, without any key: magic, slot count, and
/// a stream of whole AES-GCM chunks ending in a non-empty last one.
pub fn sealed_shape_ok(blob: &[u8]) -> bool {
    const TAG: usize = 16;
    let chunk = c0mpute_sealed::CHUNK_PLAINTEXT + TAG;
    let h = c0mpute_sealed::HEADER_LEN;
    if blob.len() < h + TAG + 1 || blob[..8] != c0mpute_sealed::format::MAGIC {
        return false;
    }
    if u16::from_be_bytes([blob[56], blob[57]]) as usize != c0mpute_sealed::MAX_RECIPIENTS {
        return false;
    }
    let stream = blob.len() - h;
    let n = stream.div_ceil(chunk);
    stream - (n - 1) * chunk > TAG
}

async fn finish(State(h): State<Hosting>, AxPath(site_id): AxPath<String>, headers: HeaderMap, body: Bytes) -> Response {
    let (cfg, t) = match authorize(&headers) {
        Ok(x) => x,
        Err(r) => return r,
    };
    let site_id = site_id.to_ascii_lowercase();
    if !valid_site_id(&site_id) {
        return refuse(StatusCode::BAD_REQUEST, "expected /storage/v1/sealed/<20-hex site id>/finish");
    }
    let Ok(FinishBody { record }) = serde_json::from_slice::<FinishBody>(&body) else {
        return refuse(StatusCode::BAD_REQUEST, "body must be {\"record\": <signed site record>}");
    };
    if record.v != 1 || !record.domains.is_empty() || record.site_id != site_id {
        return refuse(StatusCode::BAD_REQUEST, "record must be a plain v1 record for this site id, without domains");
    }
    if !record.verify() {
        return refuse(StatusCode::FORBIDDEN, "record signature does not verify");
    }
    {
        let _g = LEDGER_LOCK.lock().await;
        let l = load_ledger(&cfg.dir, &t.upload).await;
        if l.published.contains_key(&site_id) {
            return published_reply(&h, &site_id).await;
        }
        if !l.objects.contains(&site_id) {
            return refuse(StatusCode::NOT_FOUND, "nothing was uploaded for this object under this ticket");
        }
    }
    // The publish runs in its own task: it is not cut short when the app's
    // connection goes away halfway, and this request never waits on it for
    // longer than `FINISH_WAIT`. A second `finish` for the same object joins
    // the publish under way.
    let key = format!("{}/{}", t.upload, site_id);
    let mut done = {
        let mut running = PUBLISHING.lock().unwrap_or_else(|e| e.into_inner());
        match running.get(&key) {
            Some(rx) => rx.clone(),
            None => {
                let (tx, rx) = tokio::sync::watch::channel(None);
                running.insert(key.clone(), rx.clone());
                let (h, site_id, upload) = (h.clone(), site_id.clone(), t.upload.clone());
                tokio::spawn(async move {
                    let out = match tokio::time::timeout(PUBLISH_TIMEOUT, publish_staged(&h, &cfg, &upload, &site_id, record)).await {
                        Ok(out) => out,
                        Err(_) => {
                            warn!(
                                site = %site_id,
                                upload = %upload,
                                secs = PUBLISH_TIMEOUT.as_secs(),
                                "sealed ingest: a publish did not finish and was given up; the staged bytes are kept"
                            );
                            Err((StatusCode::SERVICE_UNAVAILABLE, "publishing took too long on this gateway; send finish again".to_string()))
                        }
                    };
                    PUBLISHING.lock().unwrap_or_else(|e| e.into_inner()).remove(&key);
                    let _ = tx.send(Some(out));
                });
                rx
            }
        }
    };
    let outcome = match tokio::time::timeout(FINISH_WAIT, done.wait_for(|o| o.is_some())).await {
        Ok(Ok(out)) => out.clone(),
        // The task ended without an answer (it panicked).
        Ok(Err(_)) => Some(Err((StatusCode::INTERNAL_SERVER_ERROR, "publish failed on this gateway".to_string()))),
        Err(_) => None,
    };
    match outcome {
        Some(Ok(())) => published_reply(&h, &site_id).await,
        Some(Err((status, msg))) => refuse(status, msg),
        // Still publishing: say so instead of holding the request open.
        // `GET /storage/v1/sealed/{site_id}` shows when it is published.
        None => reply(
            StatusCode::ACCEPTED,
            serde_json::json!({
                "site_id": site_id,
                "ref": crate::sealed_store::plain_ref(&site_id),
                "status": "publishing",
                "copies": 0,
                "target": TARGET_REPLICAS,
            }),
        ),
    }
}

/// The manifest of a deleted object: version 1, its name, no files. Byte for
/// byte what `@profullstack/c0mpute-sealed`'s `tombstoneRecord` signs.
pub fn tombstone_manifest(name: &str) -> super::site::SiteManifest {
    super::site::SiteManifest {
        v: 1,
        name: name.to_string(),
        files: BTreeMap::new(),
    }
}

/// A record is a tombstone for `site_id`: plain v1, this site, no domains, no
/// bytes, pinning the empty manifest, and signed by the object's key.
pub fn tombstone_ok(record: &SiteRecord, site_id: &str) -> Result<(), &'static str> {
    if record.v != 1 || !record.domains.is_empty() || record.site_id != site_id || !record.preferred_hosts.is_empty() {
        return Err("record must be a plain v1 record for this site id, without domains");
    }
    if record.size != 0 || Hash::of(&tombstone_manifest(&record.name).to_bytes()).to_hex() != record.manifest {
        return Err("a delete record pins the empty manifest ({\"v\":1,\"name\":<name>,\"files\":{}}) with size 0");
    }
    if !record.verify() {
        return Err("record signature does not verify");
    }
    Ok(())
}

/// Sign a tombstone for object `name` with its per-object seed.
pub fn sign_tombstone_with_seed(mut seed: zeroize::Zeroizing<[u8; 32]>, name: &str, seq: u64) -> anyhow::Result<SiteRecord> {
    let keypair = c0mpute_net::libp2p::identity::Keypair::ed25519_from_bytes(seed.as_mut()).map_err(|e| anyhow::anyhow!("object key: {e}"))?;
    SiteRecord::sign(&keypair, name, &Hash::of(&tombstone_manifest(name).to_bytes()), seq, 0, vec![])
}

/// `POST /storage/v1/sealed/{site_id}/delete`: publish a tombstone the
/// object's key signed. Only for objects this gateway knows (it holds them
/// or heard their record), so it never becomes a relay for arbitrary names.
async fn delete(State(h): State<Hosting>, AxPath(site_id): AxPath<String>, body: Bytes) -> Response {
    if config().is_none() {
        return refuse(StatusCode::NOT_FOUND, "this gateway does not take app uploads");
    }
    let site_id = site_id.to_ascii_lowercase();
    if !valid_site_id(&site_id) {
        return refuse(StatusCode::BAD_REQUEST, "expected /storage/v1/sealed/<20-hex site id>/delete");
    }
    let Ok(FinishBody { record }) = serde_json::from_slice::<FinishBody>(&body) else {
        return refuse(StatusCode::BAD_REQUEST, "body must be {\"record\": <signed tombstone record>}");
    };
    if let Err(e) = tombstone_ok(&record, &site_id) {
        let status = if e.contains("signature") { StatusCode::FORBIDDEN } else { StatusCode::BAD_REQUEST };
        return refuse(status, e);
    }
    let Some(cur) = h.record_for(&site_id).await else {
        return refuse(StatusCode::NOT_FOUND, "this gateway does not know that object");
    };
    if cur.owner != record.owner || cur.name != record.name {
        return refuse(StatusCode::FORBIDDEN, "record is not signed by this object's key");
    }
    let holders_before = h.copies(&site_id).await;
    let already = cur == record || (cur.size == 0 && cur.manifest == record.manifest);
    if !already {
        if cur.seq >= record.seq {
            return refuse(StatusCode::CONFLICT, "an equal or newer version of this object is already on the network; sign with a higher seq");
        }
        let scanned = super::site::ScannedSite {
            manifest: tombstone_manifest(&record.name),
            locations: Default::default(),
        };
        if let Err(e) = h.publish_scanned(&scanned, record.clone()).await {
            return refuse(StatusCode::CONFLICT, format!("delete refused: {e:#}"));
        }
        info!(site = %site_id, holders = holders_before, "sealed ingest: an app upload was deleted (tombstone)");
        // Keep telling the network for a while, as for a fresh upload: a
        // holder that missed the gossip would keep the ciphertext.
        let h2 = h.clone();
        let rec = record.clone();
        tokio::spawn(async move {
            let started = std::time::Instant::now();
            while started.elapsed() < REGOSSIP_FOR {
                tokio::time::sleep(Duration::from_secs(5)).await;
                h2.reannounce(&rec).await;
                if h2.copies(&rec.site_id).await >= TARGET_REPLICAS {
                    break;
                }
            }
        });
    }
    let now = h.record_for(&site_id).await;
    reply(
        StatusCode::OK,
        serde_json::json!({
            "site_id": site_id,
            "ref": crate::sealed_store::plain_ref(&site_id),
            "status": "deleted",
            "seq": now.as_ref().map(|r| r.seq),
            // Holders of the version before the delete, as this gateway saw
            // them, and holders already announcing the empty version (they
            // dropped the ciphertext; this gateway counts once it holds it).
            // The second grows as holders catch up: GET
            // /storage/v1/sealed/{site_id} shows it as `copies` with `size` 0.
            "holders_before": holders_before,
            "tombstone_holders": h.copies(&site_id).await,
            "target": TARGET_REPLICAS,
        }),
    )
}

/// The answer for a published object. The copy count is read from the
/// node's map; should that ever be slow, the answer goes out without it.
async fn published_reply(h: &Hosting, site_id: &str) -> Response {
    let mut body = match tokio::time::timeout(Duration::from_secs(5), network_status(h, site_id)).await {
        Ok(b) => b,
        Err(_) => serde_json::json!({
            "site_id": site_id,
            "ref": crate::sealed_store::plain_ref(site_id),
            "published": true,
            "copies": 0,
            "target": TARGET_REPLICAS,
        }),
    };
    body["status"] = "published".into();
    reply(StatusCode::OK, body)
}

/// Check the staged bytes against the record, hold the object and gossip its
/// record, mark it published in the upload's ledger and drop the staged
/// file. The error is the response that refuses.
async fn publish_staged(h: &Hosting, cfg: &Config, upload: &str, site_id: &str, record: SiteRecord) -> PublishOutcome {
    let refused = |status: StatusCode, msg: &str| Err((status, msg.to_string()));
    let path = staged_path(&cfg.dir, upload, site_id);
    let Ok(_permit) = PUBLISH.acquire().await else {
        return refused(StatusCode::SERVICE_UNAVAILABLE, "shutting down");
    };
    let Ok(blob) = tokio::fs::read(&path).await else {
        return refused(StatusCode::NOT_FOUND, "nothing staged for this object");
    };
    if blob.len() as u64 != record.size {
        return Err((
            StatusCode::BAD_REQUEST,
            format!("record says {} bytes but {} arrived; upload the rest first", record.size, blob.len()),
        ));
    }
    if !sealed_shape_ok(&blob) {
        return refused(StatusCode::BAD_REQUEST, "not a well-formed sealed object (c0mpute-private-v1)");
    }
    let built = crate::sealed_store::built_site(&record.name, &blob);
    drop(blob);
    if Hash::of(&built.manifest.to_bytes()).to_hex() != record.manifest {
        return refused(
            StatusCode::BAD_REQUEST,
            "record does not sign this object's manifest (one file \"o\", application/octet-stream, 1 MiB blake3 chunks)",
        );
    }
    // The very record already known here is a publish that was cut short
    // (a stuck one used to leave exactly that): it is finished now.
    if let Some(cur) = h.record_for(site_id).await
        && cur.seq >= record.seq
        && cur != record
    {
        return refused(StatusCode::CONFLICT, "an equal or newer version of this object is already on the network");
    }
    if let Err(e) = h.publish_site(&built, record.clone()).await {
        return Err((StatusCode::CONFLICT, format!("publish refused: {e:#}")));
    }
    drop(built);
    {
        let _g = LEDGER_LOCK.lock().await;
        let mut l = load_ledger(&cfg.dir, upload).await;
        l.published.insert(site_id.to_string(), record.size);
        let _ = save_ledger(&cfg.dir, upload, &l).await;
    }
    let _ = tokio::fs::remove_file(&path).await;
    info!(site = %site_id, bytes = record.size, upload = %upload, "sealed ingest: published an app upload");
    // The app does not stay around to re-gossip: this gateway does, until
    // the object has its copies.
    let h2 = h.clone();
    tokio::spawn(async move {
        let started = std::time::Instant::now();
        while started.elapsed() < REGOSSIP_FOR {
            tokio::time::sleep(Duration::from_secs(5)).await;
            if h2.copies(&record.site_id).await >= TARGET_REPLICAS {
                break;
            }
            h2.reannounce(&record).await;
        }
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use c0mpute_net::libp2p::identity::Keypair;

    fn ticket(k: &Keypair, t: &Ticket) -> String {
        let payload = URL_SAFE_NO_PAD.encode(serde_json::to_vec(t).unwrap());
        let sig = k.sign(format!("{TICKET_DOMAIN}\n{payload}").as_bytes()).unwrap();
        format!("{payload}.{}", URL_SAFE_NO_PAD.encode(sig))
    }

    fn issuer(k: &Keypair) -> c0mpute_net::libp2p::identity::ed25519::PublicKey {
        k.public().try_into_ed25519().unwrap()
    }

    #[test]
    fn tickets_verify_and_expire() {
        let k = Keypair::generate_ed25519();
        let t = Ticket { v: 1, upload: "up_0123456789".into(), sub: "x".into(), max_bytes: 10, max_objects: 1, exp: 1000 };
        let raw = ticket(&k, &t);
        assert_eq!(verify_ticket(&raw, &issuer(&k), 999).unwrap().upload, "up_0123456789");
        assert!(verify_ticket(&raw, &issuer(&k), 1001).is_err(), "expired");
        let other = Keypair::generate_ed25519();
        assert!(verify_ticket(&raw, &issuer(&other), 999).is_err(), "wrong issuer");
        // A payload swapped under the old signature fails.
        let mut t2 = t.clone();
        t2.max_bytes = 1 << 40;
        let forged = format!("{}.{}", URL_SAFE_NO_PAD.encode(serde_json::to_vec(&t2).unwrap()), raw.split_once('.').unwrap().1);
        assert!(verify_ticket(&forged, &issuer(&k), 999).is_err());
        let bad_id = Ticket { upload: "../../etc".into(), ..t };
        assert!(verify_ticket(&ticket(&k, &bad_id), &issuer(&k), 999).is_err());
    }

    #[test]
    fn tombstones_pin_the_empty_manifest_and_the_object_key() {
        // Byte for byte what the JS library signs (packages/sealed tombstoneRecord).
        assert_eq!(tombstone_manifest("abc").to_bytes(), br#"{"v":1,"name":"abc","files":{}}"#.to_vec());
        let seed = zeroize::Zeroizing::new([7u8; 32]);
        let rec = sign_tombstone_with_seed(seed.clone(), "abc", 5).unwrap();
        assert_eq!(tombstone_ok(&rec, &rec.site_id), Ok(()));
        assert!(tombstone_ok(&rec, "00000000000000000000").is_err(), "another site");
        let mut big = rec.clone();
        big.size = 1;
        assert!(tombstone_ok(&big, &rec.site_id).is_err(), "not empty");
        let mut forged = rec.clone();
        forged.seq = 6;
        assert_eq!(tombstone_ok(&forged, &rec.site_id), Err("record signature does not verify"));
        // A record for real content is not a tombstone.
        let other = crate::sealed_store::sign_record_with_seed(seed, "abc", &crate::sealed_store::built_site("abc", &[1u8; 100]), 7).unwrap();
        assert!(tombstone_ok(&other, &rec.site_id).is_err());
    }

    #[test]
    fn sealed_shape_is_checked_without_a_key() {
        let owner = c0mpute_sealed::StorageSecret::generate();
        let sealed = c0mpute_sealed::seal(
            &vec![5u8; 200_000],
            &c0mpute_sealed::SealParams {
                kind: c0mpute_sealed::Kind::File,
                name: "n",
                owner: &owner,
                file_name: None,
                content_type: None,
                files: Default::default(),
                parts: vec![],
                recipients: &[owner.public()],
                created: 0,
                version: 0,
            },
        )
        .unwrap();
        assert!(sealed_shape_ok(&sealed.blob));
        // Cut so the last chunk is shorter than its tag.
        let cut = c0mpute_sealed::HEADER_LEN + c0mpute_sealed::CHUNK_PLAINTEXT + 16 + 10;
        assert!(!sealed_shape_ok(&sealed.blob[..cut]), "cut inside the tag");
        assert!(!sealed_shape_ok(b"plaintext, not sealed"));
        let mut bad = sealed.blob.clone();
        bad[0] ^= 1;
        assert!(!sealed_shape_ok(&bad));
    }

    async fn json(r: Response) -> serde_json::Value {
        serde_json::from_slice(&axum::body::to_bytes(r.into_body(), usize::MAX).await.unwrap()).unwrap()
    }

    /// c0mpute #739: with the node's catalog held by something else (there, a
    /// copy that never let go of it), `finish` never answered and the upload
    /// was left half published. It must answer, and the publish must go on
    /// by itself once the catalog is free.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn finish_answers_while_the_publish_is_held_up_and_the_publish_goes_on() {
        unsafe { std::env::set_var("C0MPUTE_DISABLE_MDNS", "1") };
        let tmp = tempfile::tempdir().unwrap();
        let store = c0mpute_store::ChunkStore::open(tmp.path().join("store")).await.unwrap().with_min_free_bytes(0);
        let net = Arc::new(
            c0mpute_net::Libp2pNetwork::spawn(
                c0mpute_net::NetworkConfig::for_dir(tmp.path().join("id")).with_listen(vec!["/ip4/127.0.0.1/tcp/0".parse().unwrap()]),
            )
            .await
            .unwrap(),
        );
        let h = Hosting::start(
            net,
            store,
            super::super::Options { hosts: true, disk_override: Some((1 << 40, 2 << 40)), ..Default::default() },
        )
        .await
        .unwrap();
        let k = Keypair::generate_ed25519();
        let ingest = tmp.path().join("ingest");
        assert!(configure(&hex::encode(issuer(&k).to_bytes()), ingest.clone()));

        // Sealed the way an app seals: a fresh per-object key signs the record.
        let owner = c0mpute_sealed::StorageSecret::generate();
        let app = c0mpute_sealed::StorageSecret::generate();
        let mut seed = zeroize::Zeroizing::new([0u8; 32]);
        rand::RngCore::fill_bytes(&mut rand::rngs::OsRng, seed.as_mut());
        let name = c0mpute_sealed::random_name();
        let sealed = c0mpute_sealed::seal_custodial(
            &vec![7u8; 64 * 1024],
            &c0mpute_sealed::SealParams {
                kind: c0mpute_sealed::Kind::File,
                name: &name,
                owner: &app,
                file_name: None,
                content_type: None,
                files: Default::default(),
                parts: vec![],
                recipients: &[owner.public()],
                created: 1,
                version: 0,
            },
            &seed,
            Some(c0mpute_sealed::wrap_custody(&seed, &owner.public()).unwrap()),
            None,
        )
        .unwrap();
        let site = sealed.site_id.clone();
        let built = crate::sealed_store::built_site(&name, &sealed.blob);
        let record = crate::sealed_store::sign_record_with_seed(seed.clone(), &name, &built, 1_000).unwrap();

        let upload = "up_finish00001";
        let t = ticket(&k, &Ticket { v: 1, upload: upload.into(), sub: "x".into(), max_bytes: 1 << 20, max_objects: 1, exp: now_secs() + 600 });
        let mut headers = HeaderMap::new();
        headers.insert(header::AUTHORIZATION, format!("Bearer {t}").parse().unwrap());
        let r = put_piece(AxPath(site.clone()), Query(PutQuery { offset: Some(0) }), headers.clone(), Bytes::from(sealed.blob.clone())).await;
        assert_eq!(r.status(), StatusCode::OK);
        let body = Bytes::from(serde_json::to_vec(&serde_json::json!({ "record": record })).unwrap());
        let ask = || finish(State(h.clone()), AxPath(site.clone()), headers.clone(), body.clone());

        let held = h.0.catalog.write().await;
        let r = tokio::time::timeout(Duration::from_secs(10), ask())
            .await
            .expect("finish must answer while the publish is held up");
        assert_eq!(r.status(), StatusCode::ACCEPTED);
        assert_eq!(json(r).await["status"], "publishing");
        // Asked again, it joins the publish under way instead of starting another.
        let r = tokio::time::timeout(Duration::from_secs(10), ask()).await.expect("a second finish answers too");
        assert_eq!(r.status(), StatusCode::ACCEPTED);
        assert_eq!(PUBLISHING.lock().unwrap().len(), 1);
        assert!(staged_path(&ingest, upload, &site).exists(), "staged bytes stay until it is published");

        drop(held);
        let started = std::time::Instant::now();
        let published = loop {
            let r = ask().await;
            if r.status() == StatusCode::OK {
                break json(r).await;
            }
            assert_eq!(r.status(), StatusCode::ACCEPTED);
            assert!(started.elapsed() < Duration::from_secs(20), "the publish did not go on");
            tokio::time::sleep(Duration::from_millis(50)).await;
        };
        assert_eq!(published["status"], "published", "{published}");
        assert_eq!(published["published"], true);
        assert!(h.0.catalog.read().await.sites.contains_key(&site), "the gateway holds the object");
        assert!(!staged_path(&ingest, upload, &site).exists());
        h.stop();
    }
}
