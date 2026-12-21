//! Private storage on the network: the DIP-0012 `private` tier.
//!
//! An object is sealed on the client ([`c0mpute_sealed`]) and the resulting
//! ciphertext blob is published as a hosting site with exactly one file,
//! [`OBJECT_PATH`]. From there the hosting layer does what it does for every
//! site, unchanged: three self-healing copies, any gateway serves it, holders
//! are challenged with random chunk fetches. All of that runs over
//! ciphertext. No node, gateway or log ever sees a key or a plaintext byte:
//! encryption and decryption happen only in this process, on the user's
//! machine.
//!
//! The site record is signed by a per-object key derived from the owner's
//! secret and a random object name, so the network sees an unrelated owner
//! key and a random name per object: it cannot group objects by owner.
//!
//! References:
//!
//! * `c0p1:<site_id>`: readable by the owner and anyone it was shared with
//!   (their storage key unwraps a slot).
//! * `c0p1:<site_id>#k=<key>`: a capability link carrying the object's data
//!   key. Anyone holding it can read. The fragment is never sent anywhere.
//! * `https://<gateway>/p/<site_id>/#k=<key>`: the same, opened in a browser;
//!   the gateway serves a static loader page and the ciphertext, and the
//!   browser decrypts. The fragment never leaves the browser.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use c0mpute_proto::Hash;
use c0mpute_sealed::{DataKey, Kind, Opened, PartRef, SealParams, SiteFile, StoragePublic, StorageSecret};
use tokio::sync::Mutex;
use zeroize::Zeroizing;

use crate::hosting::site::{self, BuiltSite, FILE_CHUNK_BYTES, FileEntry, SiteManifest, SiteRecord};
use crate::hosting::{self, Hosting};

/// Reference scheme for private objects.
pub const REF_PREFIX: &str = "c0p1:";
/// The single file a sealed object's hosting site carries.
pub const OBJECT_PATH: &str = "o";
/// Content larger than this is split into separately sealed parts, so every
/// part stays well under the hosting layer's per-site limit after padding.
pub const PART_BYTES: usize = 192 * 1024 * 1024;
/// Where `get` fetches ciphertext from when this machine holds no copy.
pub const DEFAULT_GATEWAY: &str = "https://gateway.c0mpute.com";
/// HKDF label that turns the c0mpute identity seed into the storage root.
pub const STORAGE_LABEL: &[u8] = b"c0mpute-private-storage-root-v1";

/// The storage secret for a c0mpute identity (`c0mpute dm keygen`).
pub fn secret_for(key: &c0mpute_secure_chat::ChatKey) -> StorageSecret {
    StorageSecret::from_seed(&key.derive_subkey(STORAGE_LABEL))
}

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn now_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn valid_site_id(s: &str) -> bool {
    s.len() == 20 && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

// ───────────────────────────────────────────────────────────── references

/// A parsed private-object reference.
#[derive(Debug)]
pub struct ObjectRef {
    pub site_id: String,
    /// The data key, when the reference was a capability link.
    pub key: Option<DataKey>,
    /// A path inside a private site (`#path=` on browser links).
    pub path: Option<String>,
}

impl ObjectRef {
    /// Accepts `c0p1:<id>`, `c0p1:<id>#k=<key>`, a bare 20-hex site id, or a
    /// browser link `http(s)://host/p/<id>/...#k=<key>`.
    pub fn parse(raw: &str) -> Result<Self> {
        let raw = raw.trim();
        let (body, frag) = match raw.split_once('#') {
            Some((b, f)) => (b, Some(f)),
            None => (raw, None),
        };
        let site_id = if let Some(id) = body.strip_prefix(REF_PREFIX) {
            id.to_string()
        } else if body.starts_with("http://") || body.starts_with("https://") {
            let after = body.split_once("/p/").map(|(_, a)| a).context("a private link looks like https://<gateway>/p/<id>/#k=...")?;
            after.split('/').next().unwrap_or("").to_string()
        } else {
            body.to_string()
        };
        if !valid_site_id(&site_id) {
            // Do not echo the input: it may carry a #k= key.
            bail!("not a private object reference (expected c0p1:<20 hex>, or a /p/<id>/#k=... link)");
        }
        let mut key = None;
        let mut path = None;
        if let Some(frag) = frag {
            for kv in frag.split('&') {
                match kv.split_once('=') {
                    Some(("k", v)) => key = Some(DataKey::from_link_secret(v).map_err(|_| anyhow::anyhow!("the #k= key in the link is malformed"))?),
                    Some(("path", v)) if !v.is_empty() => path = Some(v.to_string()),
                    _ => {}
                }
            }
        }
        Ok(Self { site_id, key, path })
    }
}

/// `c0p1:<id>`.
pub fn plain_ref(site_id: &str) -> String {
    format!("{REF_PREFIX}{site_id}")
}

/// `c0p1:<id>#k=<key>`: a capability. Treat it like a password.
pub fn capability_ref(site_id: &str, dek: &DataKey) -> Zeroizing<String> {
    Zeroizing::new(format!("{REF_PREFIX}{site_id}#k={}", dek.to_link_secret().as_str()))
}

/// `https://<gateway>/p/<id>/#k=<key>`: opens in a browser, decrypted there.
pub fn browser_link(gateway: &str, site_id: &str, dek: &DataKey) -> Zeroizing<String> {
    Zeroizing::new(format!(
        "{}/p/{site_id}/#k={}",
        gateway.trim_end_matches('/'),
        dek.to_link_secret().as_str()
    ))
}

// ──────────────────────────────────────────────────── hosting adaptation

/// The hosting site that carries a sealed blob: one opaque file.
pub fn built_site(name: &str, blob: &[u8]) -> BuiltSite {
    let mut chunks = Vec::new();
    let mut hashes = Vec::new();
    for piece in blob.chunks(FILE_CHUNK_BYTES) {
        hashes.push(Hash::of(piece).to_hex());
        chunks.push(piece.to_vec());
    }
    let mut files = BTreeMap::new();
    files.insert(
        OBJECT_PATH.to_string(),
        FileEntry {
            size: blob.len() as u64,
            content_type: "application/octet-stream".to_string(),
            chunks: hashes,
            sha256: None,
            sha256_mid: None,
        },
    );
    BuiltSite {
        manifest: SiteManifest {
            v: 1,
            name: name.to_string(),
            files,
        },
        chunks,
    }
}

/// Sign the hosting record for object `name` with its per-object key.
pub fn sign_record(owner: &StorageSecret, name: &str, built: &BuiltSite, seq: u64) -> Result<SiteRecord> {
    sign_record_with_seed(owner.object_signing_seed(name), name, built, seq)
}

/// Sign the hosting record for object `name` with the per-object key whose
/// 32-byte seed is `seed` (derived, or unwrapped from custody).
pub fn sign_record_with_seed(mut seed: Zeroizing<[u8; 32]>, name: &str, built: &BuiltSite, seq: u64) -> Result<SiteRecord> {
    // ed25519_from_bytes zeroizes the buffer it is given.
    let keypair = c0mpute_net::libp2p::identity::Keypair::ed25519_from_bytes(seed.as_mut())
        .map_err(|e| anyhow::anyhow!("object key: {e}"))?;
    SiteRecord::sign(
        &keypair,
        name,
        &Hash::of(&built.manifest.to_bytes()),
        seq,
        built.manifest.total_bytes(),
        vec![],
    )
}

// ──────────────────────────────────────────────────────────── blob stores

/// The store has no object by this id (as opposed to failing to reach it).
/// A caller that knows the object should exist can wait and ask again.
#[derive(Debug)]
pub struct ObjectMissing(pub String);

impl std::fmt::Display for ObjectMissing {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "no object {} on the network", self.0)
    }
}

impl std::error::Error for ObjectMissing {}

/// Where sealed blobs live. Everything passed in is already ciphertext.
#[async_trait::async_trait]
pub trait BlobStore: Send + Sync {
    /// Publish `blob` as object `name` (a new version if it exists), signed
    /// by the per-object key derived from `owner` and `name`.
    async fn put(&self, owner: &StorageSecret, name: &str, blob: Vec<u8>) -> Result<String> {
        self.put_signed(owner.object_signing_seed(name), name, blob).await
    }
    /// Publish `blob` as object `name`, signed by the per-object key with
    /// this seed (objects an app sealed for the owner: see [`object_seed`]).
    async fn put_signed(&self, seed: Zeroizing<[u8; 32]>, name: &str, blob: Vec<u8>) -> Result<String>;
    /// Fetch the current blob of a site; `Ok(None)` when it does not exist
    /// (as opposed to an error reaching it).
    async fn try_get(&self, site_id: &str) -> Result<Option<Vec<u8>>>;

    /// Fetch the current blob of a site.
    async fn get(&self, site_id: &str) -> Result<Vec<u8>> {
        self.try_get(site_id).await?.ok_or_else(|| ObjectMissing(site_id.to_string()).into())
    }
}

/// Blobs as files in a directory. Offline use and tests.
pub struct DirStore(pub PathBuf);

#[async_trait::async_trait]
impl BlobStore for DirStore {
    async fn put_signed(&self, seed: Zeroizing<[u8; 32]>, name: &str, blob: Vec<u8>) -> Result<String> {
        let site_id = site::site_id_for(&c0mpute_sealed::object_owner_hex(&seed), name);
        tokio::fs::create_dir_all(&self.0).await?;
        let tmp = self.0.join(format!("{site_id}.tmp"));
        tokio::fs::write(&tmp, &blob).await?;
        tokio::fs::rename(&tmp, self.0.join(&site_id)).await?;
        Ok(site_id)
    }

    async fn try_get(&self, site_id: &str) -> Result<Option<Vec<u8>>> {
        if !valid_site_id(site_id) {
            bail!("bad site id");
        }
        match tokio::fs::read(self.0.join(site_id)).await {
            Ok(b) => Ok(Some(b)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e.into()),
        }
    }
}

/// Blobs on the c0mpute network, through the hosting layer.
pub struct NetworkStore {
    hosting: Hosting,
    gateway: String,
    http: reqwest::Client,
    published: Mutex<BTreeMap<String, SiteRecord>>,
    // Keeps the libp2p node alive when this store booted its own.
    _supervisor: Option<crate::Supervisor>,
    // Throwaway identity directory, removed on drop.
    ephemeral_dir: Option<PathBuf>,
}

impl Drop for NetworkStore {
    fn drop(&mut self) {
        if let Some(d) = &self.ephemeral_dir {
            let _ = std::fs::remove_dir_all(d);
        }
    }
}

impl NetworkStore {
    /// Join the network as a short-lived client with a fresh, throwaway
    /// libp2p identity, so the peer that announces these objects is not this
    /// machine's usual one (records are signed per object anyway). The
    /// session's objects still share one source address and arrive together.
    pub async fn start(gateway: &str) -> Result<Self> {
        let mut rnd = [0u8; 8];
        rand::RngCore::fill_bytes(&mut rand::rngs::OsRng, &mut rnd);
        let dir = crate::config::data_dir()
            .unwrap_or_else(|| PathBuf::from("."))
            .join("private-client")
            .join(hex::encode(rnd));
        std::fs::create_dir_all(&dir)?;
        let supervisor = match crate::Supervisor::boot_with_identity(crate::Config::default(), dir.clone()).await {
            Ok(s) => s,
            Err(e) => {
                let _ = std::fs::remove_dir_all(&dir);
                return Err(e);
            }
        };
        let hosting = Hosting::start(supervisor.libp2p.clone(), supervisor.store.clone(), hosting::Options::default()).await?;
        // Let the swarm reach peers before the first gossip.
        tokio::time::sleep(Duration::from_secs(5)).await;
        let mut s = Self::with_hosting(hosting, gateway);
        s._supervisor = Some(supervisor);
        s.ephemeral_dir = Some(dir);
        Ok(s)
    }

    /// Use an existing hosting service (tests, a running node).
    pub fn with_hosting(hosting: Hosting, gateway: &str) -> Self {
        Self {
            hosting,
            gateway: gateway.trim_end_matches('/').to_string(),
            http: reqwest::Client::builder()
                .timeout(Duration::from_secs(300))
                .build()
                .expect("http client"),
            published: Mutex::new(BTreeMap::new()),
            _supervisor: None,
            ephemeral_dir: None,
        }
    }

    pub fn hosting(&self) -> &Hosting {
        &self.hosting
    }

    /// Re-gossip everything published in this session until each object has
    /// [`hosting::TARGET_REPLICAS`] copies or `wait` runs out. Returns the
    /// copy count per site id. `progress` sees each change.
    pub async fn wait_for_copies(&self, wait: Duration, mut progress: impl FnMut(&str, usize)) -> BTreeMap<String, usize> {
        let started = Instant::now();
        let mut counts: BTreeMap<String, usize> = BTreeMap::new();
        loop {
            let records: Vec<SiteRecord> = self.published.lock().await.values().cloned().collect();
            let mut done = true;
            for rec in &records {
                self.hosting.regossip(rec).await;
                let n = self.hosting.holders(&rec.site_id).await.len();
                if counts.get(&rec.site_id) != Some(&n) {
                    progress(&rec.site_id, n);
                    counts.insert(rec.site_id.clone(), n);
                }
                if n < hosting::TARGET_REPLICAS {
                    done = false;
                }
            }
            if done || started.elapsed() >= wait {
                return counts;
            }
            tokio::time::sleep(Duration::from_secs(3)).await;
        }
    }
}

#[async_trait::async_trait]
impl BlobStore for NetworkStore {
    async fn put_signed(&self, seed: Zeroizing<[u8; 32]>, name: &str, blob: Vec<u8>) -> Result<String> {
        let built = built_site(name, &blob);
        let site_id = site::site_id_for(&c0mpute_sealed::object_owner_hex(&seed), name);
        // Strictly newer than any version this session or the network has.
        let mut seq = now_millis();
        if let Some(prev) = self.hosting.record_for(&site_id).await {
            seq = seq.max(prev.seq + 1);
        }
        if let Some(prev) = self.published.lock().await.get(&site_id) {
            seq = seq.max(prev.seq + 1);
        }
        let record = sign_record_with_seed(seed, name, &built, seq)?;
        self.hosting.publish_site(&built, record.clone()).await?;
        self.published.lock().await.insert(site_id.clone(), record);
        Ok(site_id)
    }

    async fn try_get(&self, site_id: &str) -> Result<Option<Vec<u8>>> {
        if !valid_site_id(site_id) {
            bail!("bad site id");
        }
        // A copy this node knows: read it over libp2p (or locally).
        if let Some(rec) = self.hosting.record_for(site_id).await
            && let Ok(Some((_, body))) = self.hosting.read_file(&rec, OBJECT_PATH).await
        {
            return Ok(Some(body));
        }
        // Otherwise any gateway. It only ever sees and returns ciphertext,
        // and `open` rejects anything it might substitute.
        let url = format!("{}/s/{site_id}/{OBJECT_PATH}", self.gateway);
        fetch_url(&self.http, &url).await
    }
}

/// Blobs fetched read-only from a gateway over HTTP (no libp2p node).
pub struct GatewayStore {
    pub gateway: String,
    http: reqwest::Client,
}

impl GatewayStore {
    pub fn new(gateway: &str) -> Self {
        Self {
            gateway: gateway.trim_end_matches('/').to_string(),
            http: reqwest::Client::builder()
                .timeout(Duration::from_secs(300))
                .build()
                .expect("http client"),
        }
    }
}

#[async_trait::async_trait]
impl BlobStore for GatewayStore {
    async fn put_signed(&self, _seed: Zeroizing<[u8; 32]>, _name: &str, _blob: Vec<u8>) -> Result<String> {
        bail!("a gateway is read-only; publishing needs a network client")
    }

    async fn try_get(&self, site_id: &str) -> Result<Option<Vec<u8>>> {
        if !valid_site_id(site_id) {
            bail!("bad site id");
        }
        fetch_url(&self.http, &format!("{}/s/{site_id}/{OBJECT_PATH}", self.gateway)).await
    }
}

async fn fetch_url(http: &reqwest::Client, url: &str) -> Result<Option<Vec<u8>>> {
    let resp = http.get(url).send().await.with_context(|| format!("GET {url}"))?;
    if resp.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(None);
    }
    if !resp.status().is_success() {
        bail!("GET {url}: HTTP {}", resp.status());
    }
    Ok(Some(resp.bytes().await?.to_vec()))
}

// ─────────────────────────────────────────────────────────── operations

/// What to store.
#[derive(Default)]
pub struct PutOptions {
    pub file_name: Option<String>,
    pub content_type: Option<String>,
    /// Others who can open it with their storage key (the owner always can).
    pub share_with: Vec<StoragePublic>,
}

/// A stored object.
pub struct PutResult {
    pub site_id: String,
    pub dek: DataKey,
    /// Every site id published (the object, plus its parts).
    pub published: Vec<String>,
    pub stored_bytes: u64,
}

fn recipients(owner: &StorageSecret, extra: &[StoragePublic]) -> Vec<StoragePublic> {
    let mut v = vec![owner.public()];
    for r in extra {
        if !v.contains(r) {
            v.push(*r);
        }
    }
    v
}

/// Seal `content` for the owner (and `share_with`) and store it. Content
/// over [`PART_BYTES`] is split into parts, each sealed under its own key;
/// the part keys travel only inside the (sealed) root object.
pub async fn put_bytes(store: &dyn BlobStore, owner: &StorageSecret, content: &[u8], opts: PutOptions) -> Result<PutResult> {
    put_bytes_split(store, owner, content, opts, PART_BYTES).await
}

async fn put_bytes_split(store: &dyn BlobStore, owner: &StorageSecret, content: &[u8], opts: PutOptions, part_bytes: usize) -> Result<PutResult> {
    let rcpts = recipients(owner, &opts.share_with);
    let mut published = Vec::new();
    let mut stored = 0u64;
    let created = now_secs();
    let name = c0mpute_sealed::random_name();
    if content.len() <= part_bytes {
        let sealed = c0mpute_sealed::seal(
            content,
            &SealParams {
                kind: Kind::File,
                name: &name,
                owner,
                file_name: opts.file_name,
                content_type: opts.content_type,
                files: BTreeMap::new(),
                parts: Vec::new(),
                recipients: &rcpts,
                created,
                version: 0,
            },
        )?;
        stored += sealed.blob.len() as u64;
        let id = store.put(owner, &name, sealed.blob).await?;
        published.push(id.clone());
        return Ok(PutResult {
            site_id: id,
            dek: sealed.dek,
            published,
            stored_bytes: stored,
        });
    }
    let parts = put_parts(store, owner, content, part_bytes, created, &mut published, &mut stored).await?;
    let root = c0mpute_sealed::seal(
        &[],
        &SealParams {
            kind: Kind::Multipart,
            name: &name,
            owner,
            file_name: opts.file_name,
            content_type: opts.content_type,
            files: BTreeMap::new(),
            parts,
            recipients: &rcpts,
            created,
            version: 0,
        },
    )?;
    stored += root.blob.len() as u64;
    let id = store.put(owner, &name, root.blob).await?;
    published.push(id.clone());
    Ok(PutResult {
        site_id: id,
        dek: root.dek,
        published,
        stored_bytes: stored,
    })
}

async fn put_parts(
    store: &dyn BlobStore,
    owner: &StorageSecret,
    content: &[u8],
    part_bytes: usize,
    created: u64,
    published: &mut Vec<String>,
    stored: &mut u64,
) -> Result<Vec<PartRef>> {
    let mut parts = Vec::new();
    for piece in content.chunks(part_bytes) {
        let pname = c0mpute_sealed::random_name();
        // No recipient slots: a part opens only with the key in its root.
        let sealed = c0mpute_sealed::seal(
            piece,
            &SealParams {
                kind: Kind::Part,
                name: &pname,
                owner,
                file_name: None,
                content_type: None,
                files: BTreeMap::new(),
                parts: Vec::new(),
                recipients: &[],
                created,
                version: 0,
            },
        )?;
        *stored += sealed.blob.len() as u64;
        let id = store.put(owner, &pname, sealed.blob).await?;
        published.push(id.clone());
        parts.push(PartRef {
            site_id: id,
            key: sealed.dek.to_link_secret().to_string(),
            len: piece.len() as u64,
        });
    }
    Ok(parts)
}

/// A fetched, decrypted object.
pub struct Fetched {
    pub opened: Opened,
    pub dek: DataKey,
}

/// Fetch and decrypt `r`, with its link key or the reader's storage secret.
/// Multipart objects come back reassembled.
pub async fn get(store: &dyn BlobStore, r: &ObjectRef, secret: Option<&StorageSecret>) -> Result<Fetched> {
    let blob = store.get(&r.site_id).await?;
    let (mut opened, dek) = match (&r.key, secret) {
        (Some(k), _) => (c0mpute_sealed::open(&blob, k, Some(&r.site_id))?, k.duplicate()),
        (None, Some(s)) => c0mpute_sealed::open_with_secret(&blob, s, Some(&r.site_id))?,
        (None, None) => bail!("this object needs a key: your storage identity, or a link with #k="),
    };
    check_fresh(&r.site_id, opened.meta.version)?;
    if opened.meta.kind == Kind::Multipart {
        let mut all = Zeroizing::new(Vec::new());
        for p in &opened.meta.parts {
            let pblob = store.get(&p.site_id).await.with_context(|| format!("part {}", p.site_id))?;
            let pkey = DataKey::from_link_secret(&p.key)?;
            let part = c0mpute_sealed::open(&pblob, &pkey, Some(&p.site_id))?;
            if part.meta.kind != Kind::Part || part.content.len() as u64 != p.len {
                bail!("part {} does not match its root", p.site_id);
            }
            all.extend_from_slice(&part.content);
        }
        opened.content = all;
    }
    Ok(Fetched { opened, dek })
}

/// The per-object signing seed of an object `owner` controls: derived from
/// the owner's secret and the object's name when the owner sealed it, or
/// unwrapped from the object's custody blob ([`c0mpute_sealed::Meta::custody`])
/// when an app sealed it into the owner's storage. Either way it must be the
/// key the object is signed with.
pub fn object_seed(owner: &StorageSecret, meta: &c0mpute_sealed::Meta) -> Result<Zeroizing<[u8; 32]>> {
    let derived = owner.object_signing_seed(&meta.name);
    if c0mpute_sealed::object_owner_hex(&derived) == meta.owner {
        return Ok(derived);
    }
    if meta.custody.is_some()
        && let Ok(seed) = c0mpute_sealed::unwrap_custody(meta, owner)
    {
        return Ok(seed);
    }
    bail!("you can read this object but you do not own it, so you cannot change who it is shared with or delete it")
}

/// Who an object is wrapped to, for its owner. Objects an app sealed carry
/// an owner-only roster the app could not write (it has no owner secret):
/// those are wrapped to the owner alone, which is all an app may do.
fn roster_of(blob: &[u8], owner: &StorageSecret, meta: &c0mpute_sealed::Meta) -> Result<Vec<StoragePublic>> {
    match c0mpute_sealed::roster(blob, owner) {
        Ok(r) => Ok(r),
        Err(_) if meta.custody.is_some() => Ok(vec![owner.public()]),
        Err(e) => Err(e.into()),
    }
}

/// Fetch an object the caller owns, checking that it does (see
/// [`object_seed`]). Returns the per-object signing seed with it.
async fn get_owned(store: &dyn BlobStore, owner: &StorageSecret, site_id: &str) -> Result<(Vec<u8>, Opened, DataKey, Zeroizing<[u8; 32]>)> {
    let blob = store.get(site_id).await?;
    let (opened, dek) = c0mpute_sealed::open_with_secret(&blob, owner, Some(site_id))?;
    let seed = object_seed(owner, &opened.meta)?;
    check_fresh(site_id, opened.meta.version)?;
    Ok((blob, opened, dek, seed))
}

/// Add readers. Rewraps the key only; the ciphertext and every part stay
/// as they are, so this republishes one small header change.
pub async fn share(store: &dyn BlobStore, owner: &StorageSecret, site_id: &str, add: &[StoragePublic]) -> Result<Vec<StoragePublic>> {
    let (blob, opened, dek, seed) = get_owned(store, owner, site_id).await?;
    let mut roster = roster_of(&blob, owner, &opened.meta)?;
    for r in add {
        if !roster.contains(r) {
            roster.push(*r);
        }
    }
    let new = c0mpute_sealed::rewrap(&blob, &dek, owner, &roster)?;
    store.put_signed(seed, &opened.meta.name, new).await?;
    Ok(roster)
}

/// Remove readers for real: re-seal everything (root and parts) under new
/// keys and publish the new version, so the old keys open nothing current.
/// Anyone removed may still have kept a copy of what they could read before.
pub async fn revoke(store: &dyn BlobStore, owner: &StorageSecret, site_id: &str, remove: &[StoragePublic]) -> Result<(Vec<StoragePublic>, PutResult)> {
    let (blob, opened, _old, seed) = get_owned(store, owner, site_id).await?;
    let roster: Vec<StoragePublic> = roster_of(&blob, owner, &opened.meta)?
        .into_iter()
        .filter(|r| !remove.contains(r))
        .collect();
    let meta = opened.meta.clone();
    let mut published = Vec::new();
    let mut stored = 0;
    let (content, parts) = if meta.kind == Kind::Multipart {
        let full = get(store, &ObjectRef { site_id: site_id.to_string(), key: None, path: None }, Some(owner)).await?;
        // New parts under new names and keys. The old part sites are
        // tombstoned only after the new root is published, so a failure
        // half way never leaves the object unreadable.
        let parts = put_parts(store, owner, &full.opened.content, PART_BYTES, meta.created, &mut published, &mut stored).await?;
        (Zeroizing::new(Vec::new()), parts)
    } else {
        (opened.content, Vec::new())
    };
    let params = SealParams {
        kind: meta.kind,
        name: &meta.name,
        owner,
        file_name: meta.file_name.clone(),
        content_type: meta.content_type.clone(),
        files: meta.files.clone(),
        parts,
        recipients: &roster,
        created: meta.created,
        version: next_version(meta.version),
    };
    // An object an app sealed keeps its signing key (and so its site id and
    // its custody blob); one the owner sealed re-derives it.
    let sealed = if meta.custody.is_some() {
        c0mpute_sealed::seal_custodial(&content, &params, &seed, meta.custody.clone(), None)?
    } else {
        c0mpute_sealed::seal(&content, &params)?
    };
    stored += sealed.blob.len() as u64;
    let id = store.put_signed(seed, &meta.name, sealed.blob).await?;
    published.push(id.clone());
    note_version(&id, next_version(meta.version));
    for p in &meta.parts {
        if let Ok(pblob) = store.get(&p.site_id).await
            && let Ok(pkey) = DataKey::from_link_secret(&p.key)
            && let Ok(part) = c0mpute_sealed::open(&pblob, &pkey, Some(&p.site_id))
            && let Ok(pseed) = object_seed(owner, &part.meta)
        {
            let _ = store.put_signed(pseed, &part.meta.name, tombstone()).await;
        }
    }
    Ok((
        roster,
        PutResult {
            site_id: id,
            dek: sealed.dek,
            published,
            stored_bytes: stored,
        },
    ))
}

/// What a deleted object is replaced with: 4 KiB of random bytes, which no
/// key opens. Publishing it makes holders garbage-collect the ciphertext.
/// Whether `blob` is a sealed object at all (a tombstone is random bytes).
fn is_sealed(blob: &[u8]) -> bool {
    blob.starts_with(&c0mpute_sealed::format::MAGIC)
}

fn tombstone() -> Vec<u8> {
    let mut b = vec![0u8; 4096];
    rand::RngCore::fill_bytes(&mut rand::rngs::OsRng, &mut b);
    b
}

/// Delete an object (and its parts): publish a tombstone version.
///
/// Resumable: a part that is already a tombstone (a delete interrupted after
/// some parts, e.g. a timeout on a 1 GiB object) is skipped, so running it
/// again finishes the job instead of failing on the first deleted part with
/// "not a sealed object" (seed.vienna, 2026-12-08).
pub async fn delete(store: &dyn BlobStore, owner: &StorageSecret, site_id: &str) -> Result<Vec<String>> {
    let (_, opened, _, seed) = get_owned(store, owner, site_id).await?;
    let mut done = Vec::new();
    for p in &opened.meta.parts {
        let pblob = store.get(&p.site_id).await?;
        if !is_sealed(&pblob) {
            continue; // already tombstoned
        }
        let pkey = DataKey::from_link_secret(&p.key)?;
        let part = c0mpute_sealed::open(&pblob, &pkey, Some(&p.site_id))?;
        let pseed = object_seed(owner, &part.meta)?;
        done.push(store.put_signed(pseed, &part.meta.name, tombstone()).await?);
    }
    done.push(store.put_signed(seed, &opened.meta.name, tombstone()).await?);
    Ok(done)
}

/// Pack a directory into one private site object's content + file table.
pub fn pack_site(dir: &Path) -> Result<(Vec<u8>, BTreeMap<String, SiteFile>)> {
    let paths = site::list_dir(dir)?;
    if paths.is_empty() {
        bail!("{} has no files to publish", dir.display());
    }
    if paths.len() > site::MAX_FILES {
        bail!("{} has more than {} files", dir.display(), site::MAX_FILES);
    }
    let mut content = Vec::new();
    let mut files = BTreeMap::new();
    for (rel, abs) in paths {
        let bytes = std::fs::read(&abs).with_context(|| format!("read {}", abs.display()))?;
        files.insert(
            rel.clone(),
            SiteFile {
                offset: content.len() as u64,
                len: bytes.len() as u64,
                content_type: site::content_type_for(&rel).to_string(),
            },
        );
        content.extend_from_slice(&bytes);
        if content.len() > PART_BYTES {
            bail!("a private site can be at most {} MiB", PART_BYTES / (1024 * 1024));
        }
    }
    Ok((content, files))
}

/// Publish (or update) the private site `label` from `dir`. The network name
/// is derived from the owner's secret and the label, so republishing updates
/// the same object; the data key is kept across versions (the link stays
/// valid) unless `rekey`, which invalidates every link given out so far.
pub async fn put_site(store: &dyn BlobStore, owner: &StorageSecret, dir: &Path, label: &str, rekey: bool) -> Result<PutResult> {
    let (content, files) = pack_site(dir)?;
    let name = owner.named_object(label);
    let site_id = site::site_id_for(&hex::encode(owner.object_signing_key(&name).verifying_key().as_bytes()), &name);
    // The previous version, fully verified (signature, site id, owner,
    // freshness): its key is reused so links keep working, and its roster
    // so shares survive. Never take a key from an unverified blob, or a
    // gateway could choose it.
    let (previous, roster, prev_version) = match store.try_get(&site_id).await? {
        None => (None, vec![owner.public()], 0),
        Some(blob) => {
            let (opened, dek) = c0mpute_sealed::open_with_secret(&blob, owner, Some(&site_id))
                .with_context(|| format!("private site {label}: the published version does not verify; refusing to update it"))?;
            let mine = hex::encode(owner.object_signing_key(&name).verifying_key().as_bytes());
            if mine != opened.meta.owner || opened.meta.kind != Kind::Site {
                bail!("private site {label}: the published object is not yours");
            }
            check_fresh(&site_id, opened.meta.version)?;
            let roster = c0mpute_sealed::roster(&blob, owner).unwrap_or_else(|_| vec![owner.public()]);
            (if rekey { None } else { Some(dek) }, roster, opened.meta.version)
        }
    };
    let version = next_version(prev_version);
    let params = SealParams {
        kind: Kind::Site,
        name: &name,
        owner,
        file_name: Some(label.to_string()),
        content_type: None,
        files,
        parts: Vec::new(),
        recipients: &roster,
        created: now_secs(),
        version,
    };
    let sealed = match previous {
        Some(dek) => c0mpute_sealed::seal_with_key(&content, &params, dek)?,
        None => c0mpute_sealed::seal(&content, &params)?,
    };
    let stored = sealed.blob.len() as u64;
    let id = store.put(owner, &name, sealed.blob).await?;
    note_version(&id, version);
    Ok(PutResult {
        site_id: id.clone(),
        dek: sealed.dek,
        published: vec![id],
        stored_bytes: stored,
    })
}

/// Write a fetched private site out as a directory tree.
pub fn unpack_site(opened: &Opened, out: &Path) -> Result<usize> {
    let mut n = 0;
    for (path, f) in &opened.meta.files {
        if !site::valid_path(path) {
            bail!("refusing unsafe path {path:?} in private site");
        }
        let dest = out.join(path);
        if let Some(parent) = dest.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let start = f.offset as usize;
        std::fs::write(&dest, &opened.content[start..start + f.len as usize])?;
        n += 1;
    }
    Ok(n)
}

// ──────────────────────────────────────────────────────── encrypted volume

/// One file in a volume.
#[derive(Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct VolFile {
    pub site_id: String,
    /// base64url DEK of the file's object (lives only in the sealed index).
    pub key: String,
    pub size: u64,
    /// Unix seconds.
    pub mtime: u64,
}

impl std::fmt::Debug for VolFile {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("VolFile").field("site_id", &self.site_id).field("key", &"<redacted>").field("size", &self.size).finish()
    }
}

/// A volume's directory: sealed as one [`Kind::Volume`] object.
#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct VolumeIndex {
    pub files: BTreeMap<String, VolFile>,
    pub dirs: std::collections::BTreeSet<String>,
    /// Shared mounts: the lease epoch this directory was written under
    /// (0 when it was written by a mount that holds no lease).
    #[serde(default, skip_serializing_if = "is_zero")]
    pub epoch: u64,
    /// Shared mounts: the mount that wrote this directory.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub writer: String,
}

fn is_zero(n: &u64) -> bool {
    *n == 0
}

/// An encrypted volume (`c0mpute storage mount`): files are private
/// objects, and the directory is one more private object whose network name
/// is derived from the owner's secret and the volume label. Nodes see a set
/// of unrelated objects with random names; they cannot tell which belong to
/// one volume, what the files are called, or how the tree is shaped.
pub struct Volume {
    store: std::sync::Arc<dyn BlobStore>,
    owner: std::sync::Arc<StorageSecret>,
    name: String,
    version: u64,
    pub index: VolumeIndex,
    access: Access,
}

/// How this process holds the volume.
enum Access {
    /// One mount, no coordination: what every mount was before shared
    /// mounts, and still the default.
    Solo,
    /// Read and write, holding the volume's write lease.
    Writer(std::sync::Arc<LeaseHandle>),
    /// Read only, following whoever writes.
    Reader,
}

fn volume_path_ok(p: &str) -> bool {
    p.is_empty() || site::valid_path(p)
}

impl Volume {
    /// Open (or start) the volume `label`. A volume whose directory exists
    /// but cannot be fetched or opened is an error, never silently empty, so
    /// a network blip cannot make the next write overwrite a real volume.
    pub async fn open(store: std::sync::Arc<dyn BlobStore>, owner: std::sync::Arc<StorageSecret>, label: &str) -> Result<Self> {
        Self::load(store, owner, label, Access::Solo).await
    }

    /// Open the volume for a shared mount (experimental, off by default).
    ///
    /// A writer first takes the volume's write lease and fails, naming the
    /// holder, when another mount has it. A reader takes nothing and follows
    /// the writer (see [`Volume::follower`] and [`Volume::adopt`]).
    pub async fn open_shared(
        store: std::sync::Arc<dyn BlobStore>,
        owner: std::sync::Arc<StorageSecret>,
        label: &str,
        mode: SharedMode,
    ) -> Result<Self> {
        match mode {
            SharedMode::Reader => Self::load(store, owner, label, Access::Reader).await,
            SharedMode::Writer(opts) => {
                // A volume that cannot be found is only started on request.
                // "Not found" is also what a volume looks like whose objects
                // the network has not got round to serving yet, and writing
                // a fresh, empty directory over that one would hide every
                // file in it.
                if !opts.create {
                    let name = owner.named_object(&format!("volume:{label}"));
                    let site_id = site::site_id_for(&hex::encode(owner.object_signing_key(&name).verifying_key().as_bytes()), &name);
                    if fetch_index(store.as_ref(), &owner, &site_id).await?.is_none() {
                        return Err(VolumeError::NotFound.into());
                    }
                }
                // The lease comes first, so the directory read below is the
                // one the last writer left.
                let lease = LeaseHandle::acquire(store.clone(), owner.clone(), label, opts).await?;
                match Self::load(store, owner, label, Access::Writer(lease.clone())).await {
                    Ok(v) => Ok(v),
                    Err(e) => {
                        let _ = lease.release().await;
                        Err(e)
                    }
                }
            }
        }
    }

    async fn load(store: std::sync::Arc<dyn BlobStore>, owner: std::sync::Arc<StorageSecret>, label: &str, access: Access) -> Result<Self> {
        let name = owner.named_object(&format!("volume:{label}"));
        let site_id = site::site_id_for(&hex::encode(owner.object_signing_key(&name).verifying_key().as_bytes()), &name);
        let mut version = 0;
        let index = match store.try_get(&site_id).await? {
            None => VolumeIndex::default(),
            Some(blob) => {
                let (opened, _) = c0mpute_sealed::open_with_secret(&blob, &owner, Some(&site_id))
                    .with_context(|| format!("volume {label}: directory does not open with this identity"))?;
                if opened.meta.kind != Kind::Volume {
                    bail!("volume {label}: directory object is a {:?}", opened.meta.kind);
                }
                check_fresh(&site_id, opened.meta.version)?;
                version = opened.meta.version;
                serde_json::from_slice(&opened.content).context("volume directory is malformed")?
            }
        };
        Ok(Self { store, owner, name, version, index, access })
    }

    pub fn site_id(&self) -> String {
        site::site_id_for(&hex::encode(self.owner.object_signing_key(&self.name).verifying_key().as_bytes()), &self.name)
    }

    /// The version of the directory this mount has.
    pub fn version(&self) -> u64 {
        self.version
    }

    /// Whether this mount refuses writes (a shared reader).
    pub fn read_only(&self) -> bool {
        matches!(self.access, Access::Reader)
    }

    /// The write lease this mount holds (a shared writer).
    pub fn lease(&self) -> Option<std::sync::Arc<LeaseHandle>> {
        match &self.access {
            Access::Writer(l) => Some(l.clone()),
            _ => None,
        }
    }

    /// A handle that reads the volume's current directory from the store
    /// without borrowing the volume: a shared reader polls it in the
    /// background and passes what it finds to [`Volume::adopt`].
    pub fn follower(&self) -> VolumeFollower {
        VolumeFollower {
            store: self.store.clone(),
            owner: self.owner.clone(),
            site_id: self.site_id(),
        }
    }

    /// Take a newer directory (a shared reader following the writer).
    /// Returns whether anything changed. Never moves backwards, and does
    /// nothing on a mount that writes.
    pub fn adopt(&mut self, version: u64, index: VolumeIndex) -> bool {
        if !self.read_only() || version <= self.version {
            return false;
        }
        note_version(&self.site_id(), version);
        self.version = version;
        self.index = index;
        true
    }

    /// Refuse a change this mount may not make: a shared reader never
    /// writes, and a shared writer only while it holds the lease.
    fn guard_write(&self) -> Result<()> {
        match &self.access {
            Access::Solo => Ok(()),
            Access::Reader => Err(VolumeError::ReadOnly.into()),
            Access::Writer(l) => l.check(),
        }
    }

    async fn save(&mut self) -> Result<()> {
        if let Some(lease) = self.lease() {
            // The fence. The lease says who may write; this is what stops a
            // mount that lost it (asleep, partitioned) from publishing its
            // stale directory over the new writer's: the directory on the
            // network must still be the one this mount last read or wrote.
            lease.check()?;
            let site_id = self.site_id();
            let remote = fetch_index(self.store.as_ref(), &self.owner, &site_id).await?;
            if let Some((version, index)) = remote
                && version > self.version
            {
                let by = if index.writer.is_empty() { "another mount".to_string() } else { format!("mount {}", index.writer) };
                lease.fence(&format!("{by} wrote to the volume"));
                // Show what is really there, not the change that was refused.
                note_version(&site_id, version);
                self.version = version;
                self.index = index;
                return Err(VolumeError::Fenced(lease.fenced_reason()).into());
            }
            self.index.epoch = lease.epoch();
            self.index.writer = lease.holder();
        } else if self.read_only() {
            return Err(VolumeError::ReadOnly.into());
        }
        self.version = next_version(self.version);
        let content = Zeroizing::new(serde_json::to_vec(&self.index)?);
        let sealed = c0mpute_sealed::seal(
            &content,
            &SealParams {
                kind: Kind::Volume,
                name: &self.name,
                owner: &self.owner,
                file_name: None,
                content_type: None,
                files: BTreeMap::new(),
                parts: Vec::new(),
                recipients: &[self.owner.public()],
                created: now_secs(),
                version: self.version,
            },
        )?;
        let id = self.store.put(&self.owner, &self.name, sealed.blob).await?;
        note_version(&id, self.version);
        Ok(())
    }

    /// Read a whole file.
    ///
    /// On a shared mount a file the directory lists but the store cannot
    /// find yet is asked for again a few times: a reader learns of a new
    /// file from the directory seconds after it was written, which can be
    /// before the file's own object is reachable.
    pub async fn read(&self, path: &str) -> Result<Zeroizing<Vec<u8>>> {
        let f = self.index.files.get(path).with_context(|| format!("no file {path}"))?;
        let r = ObjectRef {
            site_id: f.site_id.clone(),
            key: Some(DataKey::from_link_secret(&f.key)?),
            path: None,
        };
        let mut wait = READ_RETRY_FIRST;
        let mut tries = 0;
        loop {
            match get(self.store.as_ref(), &r, None).await {
                Ok(found) => return Ok(found.opened.content),
                Err(e) => {
                    let shared = !matches!(self.access, Access::Solo);
                    if !shared || tries >= READ_RETRIES || e.downcast_ref::<ObjectMissing>().is_none() {
                        return Err(e);
                    }
                    tokio::time::sleep(wait).await;
                    wait *= 2;
                    tries += 1;
                }
            }
        }
    }

    /// Bounded-memory reads for backup files, including the existing multipart format.
    pub async fn copy_to(&self, path: &str, mut out: impl std::io::Write) -> Result<()> {
        let f = self.index.files.get(path).with_context(|| format!("no file {path}"))?;
        let blob = self.store.get(&f.site_id).await?;
        let key = DataKey::from_link_secret(&f.key)?;
        let opened = c0mpute_sealed::open(&blob, &key, Some(&f.site_id))?;
        check_fresh(&f.site_id, opened.meta.version)?;
        let mut len = 0u64;
        if opened.meta.kind == Kind::Multipart {
            for part in &opened.meta.parts {
                let bytes = self.store.get(&part.site_id).await?;
                let key = DataKey::from_link_secret(&part.key)?;
                let piece = c0mpute_sealed::open(&bytes, &key, Some(&part.site_id))?;
                if piece.meta.kind != Kind::Part || piece.content.len() as u64 != part.len {
                    bail!("part {} does not match its root", part.site_id);
                }
                out.write_all(&piece.content)?;
                len = len.checked_add(part.len).context("file size overflow")?;
            }
        } else {
            out.write_all(&opened.content)?;
            len = opened.content.len() as u64;
        }
        if len != f.size { bail!("volume file size mismatch"); }
        Ok(())
    }

    /// Publish a compressed backup in parts using the normal sealed file format.
    /// Only publish the directory entry once all parts are in the store.
    pub async fn write_reader(&mut self, path: &str, mut input: impl std::io::Read) -> Result<()> {
        self.guard_write()?;
        use std::io::Read;
        if !volume_path_ok(path) || path.is_empty() { bail!("invalid volume path"); }
        const BLOCK: usize = 16 * 1024 * 1024;
        let created = now_secs();
        let mut published = Vec::new();
        let mut stored = 0;
        let mut parts = Vec::new();
        let mut size = 0u64;
        let mut buffer = Zeroizing::new(Vec::new());
        loop {
            buffer.clear();
            input.by_ref().take(BLOCK as u64).read_to_end(&mut buffer)?;
            if parts.is_empty() && buffer.len() < BLOCK {
                return self.write(path, &buffer).await;
            }
            if buffer.is_empty() { break; }
            size = size.checked_add(buffer.len() as u64).context("backup size overflow")?;
            parts.extend(put_parts(self.store.as_ref(), &self.owner, &buffer, BLOCK, created,
                &mut published, &mut stored).await?);
        }
        let name = c0mpute_sealed::random_name();
        let root = c0mpute_sealed::seal(&[], &SealParams {
            kind: Kind::Multipart, name: &name, owner: &self.owner, file_name: None,
            content_type: None, files: BTreeMap::new(), parts,
            recipients: &[self.owner.public()], created, version: 0,
        })?;
        let id = self.store.put(&self.owner, &name, root.blob).await?;
        self.commit_file(path, id, root.dek, size).await
    }

    /// Write a whole file: a new object under a fresh key, then the index.
    /// The previous version's object is tombstoned afterwards.
    pub async fn write(&mut self, path: &str, content: &[u8]) -> Result<()> {
        self.guard_write()?;
        if !volume_path_ok(path) || path.is_empty() {
            bail!("invalid path {path:?}");
        }
        let put = put_bytes(self.store.as_ref(), &self.owner, content, PutOptions::default()).await?;
        self.commit_file(path, put.site_id, put.dek, content.len() as u64).await
    }

    async fn commit_file(&mut self, path: &str, site_id: String, dek: DataKey, size: u64) -> Result<()> {
        let old = self.index.files.insert(
            path.to_string(),
            VolFile { site_id, key: dek.to_link_secret().to_string(), size, mtime: now_secs() },
        );
        self.save().await?;
        if let Some(old) = old {
            let _ = delete(self.store.as_ref(), &self.owner, &old.site_id).await;
        }
        Ok(())
    }

    pub async fn remove(&mut self, path: &str) -> Result<()> {
        self.guard_write()?;
        let old = self.index.files.remove(path).with_context(|| format!("no file {path}"))?;
        self.save().await?;
        let _ = delete(self.store.as_ref(), &self.owner, &old.site_id).await;
        Ok(())
    }

    pub async fn mkdir(&mut self, path: &str) -> Result<()> {
        self.guard_write()?;
        if !volume_path_ok(path) || path.is_empty() {
            bail!("invalid path {path:?}");
        }
        self.index.dirs.insert(path.to_string());
        self.save().await
    }

    pub async fn rmdir(&mut self, path: &str) -> Result<()> {
        self.guard_write()?;
        if self.children(path).next().is_some() {
            bail!("directory not empty");
        }
        self.index.dirs.remove(path);
        self.save().await
    }

    /// Rename a file or directory (index only: no data moves).
    pub async fn rename(&mut self, from: &str, to: &str) -> Result<()> {
        self.guard_write()?;
        if !volume_path_ok(to) || to.is_empty() {
            bail!("invalid path {to:?}");
        }
        let replaced = if let Some(f) = self.index.files.remove(from) {
            self.index.files.insert(to.to_string(), f)
        } else if self.is_dir(from) {
            let prefix = format!("{from}/");
            let moved: Vec<String> = self.index.files.keys().filter(|k| k.starts_with(&prefix)).cloned().collect();
            for k in moved {
                let f = self.index.files.remove(&k).expect("listed");
                self.index.files.insert(format!("{to}/{}", &k[prefix.len()..]), f);
            }
            let dirs: Vec<String> = self.index.dirs.iter().filter(|d| *d == from || d.starts_with(&prefix)).cloned().collect();
            for d in dirs {
                self.index.dirs.remove(&d);
                self.index.dirs.insert(format!("{to}{}", &d[from.len()..]));
            }
            None
        } else {
            bail!("no such file {from}");
        };
        self.save().await?;
        if let Some(old) = replaced {
            let _ = delete(self.store.as_ref(), &self.owner, &old.site_id).await;
        }
        Ok(())
    }

    pub fn is_dir(&self, path: &str) -> bool {
        path.is_empty() || self.index.dirs.contains(path) || {
            let prefix = format!("{path}/");
            self.index.files.keys().any(|k| k.starts_with(&prefix)) || self.index.dirs.iter().any(|d| d.starts_with(&prefix))
        }
    }

    /// Direct children of `dir` as (name, is_dir).
    pub fn children<'a>(&'a self, dir: &str) -> impl Iterator<Item = (String, bool)> + 'a {
        let prefix = if dir.is_empty() { String::new() } else { format!("{dir}/") };
        let mut out: BTreeMap<String, bool> = BTreeMap::new();
        for k in self.index.files.keys().chain(self.index.dirs.iter()) {
            if let Some(rest) = k.strip_prefix(&prefix)
                && !rest.is_empty()
            {
                match rest.split_once('/') {
                    Some((first, _)) => {
                        out.insert(first.to_string(), true);
                    }
                    None => {
                        let is_dir = self.index.dirs.contains(k);
                        out.entry(rest.to_string()).or_insert(is_dir);
                    }
                }
            }
        }
        out.into_iter()
    }
}

// ─────────────────────────────────── shared mounts (experimental, opt-in)
//
// One volume mounted in several places: one writer, many readers.
//
// A volume's directory is a single object, and every mount keeps its own
// copy in memory, so two mounts that both write publish their copy over the
// other's and files vanish. Shared mounts stop that with two things:
//
// * A write lease: a small sealed object next to the directory naming the
//   mount that may write and until when. It is renewed while the mount
//   lives, released when it unmounts, and free for the taking once it has
//   expired (a crashed machine).
// * A fence: before every directory write the writer reads the directory
//   back and refuses when it is no longer the one it last saw. A mount that
//   lost its lease without noticing (asleep, partitioned) therefore cannot
//   overwrite the new writer; it stops writing and says so.
//
// There is no central lock service and no compare-and-set: the network
// keeps the newest signed version of an object and that is all. A lease
// taken by two mounts in the same instant is settled by reading it back
// after `settle`: the one whose lease survived keeps it. That and the fence
// make a lost update unlikely, not impossible, which is why this is opt-in
// until it has been proven on real networks.

/// The default lease term. Renewed at a third of it.
pub const LEASE_TERM: Duration = Duration::from_secs(60);
/// How long a new holder waits before reading its lease back.
pub const LEASE_SETTLE: Duration = Duration::from_secs(4);

/// How often, and how long after the first miss, a shared mount asks again
/// for a file its directory lists (0.3 s, doubling: about 4.5 s in all).
const READ_RETRIES: u32 = 4;
const READ_RETRY_FIRST: Duration = Duration::from_millis(300);

/// What a shared mount is refused for. Wrapped in the `anyhow` errors the
/// volume returns, so a caller can tell these from a network failure.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum VolumeError {
    /// The mount is read-only.
    ReadOnly,
    /// Another mount holds the write lease.
    Held { host: String, expires_in_secs: u64 },
    /// This mount's lease ran out before it could be renewed. Writes are
    /// refused until a renewal goes through.
    Lapsed,
    /// Another mount took over. This mount will not write again.
    Fenced(String),
    /// The volume is not on the network, and the mount was not asked to
    /// start it.
    NotFound,
}

impl std::fmt::Display for VolumeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            VolumeError::ReadOnly => write!(f, "the volume is mounted read-only here"),
            VolumeError::Held { host, expires_in_secs } => write!(
                f,
                "the volume is mounted read-write by {host} (its lease runs {expires_in_secs}s more, and is renewed while that mount lives); \
                 mount read-only with --read-only, or unmount it there first"
            ),
            VolumeError::Lapsed => write!(f, "this mount's write lease lapsed (the network was unreachable); writes resume when it is renewed"),
            VolumeError::Fenced(why) => write!(f, "this mount lost the volume's write lease: {why}; it is read-only until remounted"),
            VolumeError::NotFound => write!(
                f,
                "the volume was not found on the network. If it is new, mount it with --create. If it exists, the network is not serving it \
                 right now: try again shortly (starting it again would hide the files in it)"
            ),
        }
    }
}

impl std::error::Error for VolumeError {}

/// How to open a volume for a shared mount.
#[derive(Clone, Debug)]
pub enum SharedMode {
    Writer(LeaseOptions),
    Reader,
}

#[derive(Clone, Debug)]
pub struct LeaseOptions {
    /// How long a lease lasts without renewal.
    pub term: Duration,
    /// How long to wait before reading a newly written lease back.
    pub settle: Duration,
    /// Who this is, for the message another mount gets: `host:/mount/point`.
    pub host: String,
    /// Start the volume when the network has none by this name. Off by
    /// default: see [`VolumeError::NotFound`].
    pub create: bool,
}

impl Default for LeaseOptions {
    fn default() -> Self {
        Self { term: LEASE_TERM, settle: LEASE_SETTLE, host: String::new(), create: false }
    }
}

/// A volume's write lease: the content of its lease object.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct VolumeLease {
    pub v: u8,
    /// A random id for the mount (not an identity: every mount of a volume
    /// has the same owner).
    pub holder: String,
    pub host: String,
    /// Goes up by one each time the lease changes hands.
    pub epoch: u64,
    pub acquired_ms: u64,
    pub expires_ms: u64,
    /// Set by a clean unmount, so the next mount need not wait.
    #[serde(default)]
    pub released: bool,
}

impl VolumeLease {
    /// Whether some mount holds this lease at `now_ms`.
    pub fn live(&self, now_ms: u64) -> bool {
        !self.released && self.expires_ms > now_ms
    }
}

fn lease_name(owner: &StorageSecret, label: &str) -> String {
    owner.named_object(&format!("volume-lease:{label}"))
}

fn lease_site_id(owner: &StorageSecret, name: &str) -> String {
    site::site_id_for(&hex::encode(owner.object_signing_key(name).verifying_key().as_bytes()), name)
}

/// The lease object as the store has it now, with its version. `None` when
/// there is none (or it does not parse: a lease nobody can read binds nobody).
async fn read_lease(store: &dyn BlobStore, owner: &StorageSecret, name: &str) -> Result<Option<(VolumeLease, u64)>> {
    let site_id = lease_site_id(owner, name);
    let Some(blob) = store.try_get(&site_id).await? else { return Ok(None) };
    if !is_sealed(&blob) {
        return Ok(None);
    }
    let (opened, _) = c0mpute_sealed::open_with_secret(&blob, owner, Some(&site_id)).context("volume lease does not open with this identity")?;
    match serde_json::from_slice::<VolumeLease>(&opened.content) {
        Ok(lease) => Ok(Some((lease, opened.meta.version))),
        Err(_) => Ok(None),
    }
}

async fn write_lease(store: &dyn BlobStore, owner: &StorageSecret, name: &str, lease: &VolumeLease, prev_version: u64) -> Result<u64> {
    let version = next_version(prev_version);
    let content = serde_json::to_vec(lease)?;
    let sealed = c0mpute_sealed::seal(
        &content,
        &SealParams {
            kind: Kind::File,
            name,
            owner,
            file_name: None,
            content_type: None,
            files: BTreeMap::new(),
            parts: Vec::new(),
            recipients: &[owner.public()],
            created: now_secs(),
            version,
        },
    )?;
    store.put(owner, name, sealed.blob).await?;
    Ok(version)
}

/// The volume directory as the store has it now. Unlike opening a volume
/// this never fails on an older version being served: the caller compares
/// versions itself.
async fn fetch_index(store: &dyn BlobStore, owner: &StorageSecret, site_id: &str) -> Result<Option<(u64, VolumeIndex)>> {
    let Some(blob) = store.try_get(site_id).await? else { return Ok(None) };
    let (opened, _) = c0mpute_sealed::open_with_secret(&blob, owner, Some(site_id)).context("volume directory does not open with this identity")?;
    if opened.meta.kind != Kind::Volume {
        bail!("volume directory object is a {:?}", opened.meta.kind);
    }
    let index = serde_json::from_slice(&opened.content).context("volume directory is malformed")?;
    Ok(Some((opened.meta.version, index)))
}

/// Reads a volume's current directory without borrowing the [`Volume`].
#[derive(Clone)]
pub struct VolumeFollower {
    store: std::sync::Arc<dyn BlobStore>,
    owner: std::sync::Arc<StorageSecret>,
    site_id: String,
}

impl VolumeFollower {
    /// The directory on the network now, with its version.
    pub async fn latest(&self) -> Result<Option<(u64, VolumeIndex)>> {
        fetch_index(self.store.as_ref(), &self.owner, &self.site_id).await
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum LeaseStatus {
    Held,
    Lapsed,
    Fenced(String),
}

struct LeaseState {
    lease: VolumeLease,
    version: u64,
    status: LeaseStatus,
}

/// A write lease this process holds. The mount renews it in the background
/// ([`LeaseHandle::renew`]) and the volume checks it before every write.
pub struct LeaseHandle {
    store: std::sync::Arc<dyn BlobStore>,
    owner: std::sync::Arc<StorageSecret>,
    name: String,
    term: Duration,
    state: std::sync::Mutex<LeaseState>,
}

impl LeaseHandle {
    /// Take the write lease of volume `label`, or fail with
    /// [`VolumeError::Held`] naming the mount that has it.
    pub async fn acquire(
        store: std::sync::Arc<dyn BlobStore>,
        owner: std::sync::Arc<StorageSecret>,
        label: &str,
        opts: LeaseOptions,
    ) -> Result<std::sync::Arc<Self>> {
        let name = lease_name(&owner, label);
        let mut id = [0u8; 8];
        rand::RngCore::fill_bytes(&mut rand::rngs::OsRng, &mut id);
        let holder = hex::encode(id);
        let now = now_millis();
        let current = read_lease(store.as_ref(), &owner, &name).await?;
        let (epoch, prev_version) = match &current {
            Some((cur, _)) if cur.live(now) => {
                return Err(VolumeError::Held {
                    host: cur.host.clone(),
                    expires_in_secs: (cur.expires_ms - now).div_ceil(1000),
                }
                .into());
            }
            Some((cur, version)) => (cur.epoch.saturating_add(1), *version),
            None => (1, 0),
        };
        let term_ms = opts.term.as_millis() as u64;
        let lease = VolumeLease {
            v: 1,
            holder: holder.clone(),
            host: opts.host.clone(),
            epoch,
            acquired_ms: now,
            expires_ms: now.saturating_add(term_ms),
            released: false,
        };
        let version = write_lease(store.as_ref(), &owner, &name, &lease, prev_version).await?;
        // Two mounts can both find the lease free and both write one. The
        // store keeps the newer; wait for that to settle and read it back.
        if !opts.settle.is_zero() {
            tokio::time::sleep(opts.settle).await;
        }
        if let Some((seen, _)) = read_lease(store.as_ref(), &owner, &name).await?
            && seen.holder != holder
        {
            let now = now_millis();
            return Err(VolumeError::Held {
                host: seen.host.clone(),
                expires_in_secs: seen.expires_ms.saturating_sub(now).div_ceil(1000),
            }
            .into());
        }
        Ok(std::sync::Arc::new(Self {
            store,
            owner,
            name,
            term: opts.term,
            state: std::sync::Mutex::new(LeaseState { lease, version, status: LeaseStatus::Held }),
        }))
    }

    fn state(&self) -> std::sync::MutexGuard<'_, LeaseState> {
        self.state.lock().unwrap_or_else(|p| p.into_inner())
    }

    pub fn term(&self) -> Duration {
        self.term
    }

    pub fn epoch(&self) -> u64 {
        self.state().lease.epoch
    }

    pub fn holder(&self) -> String {
        self.state().lease.holder.clone()
    }

    pub fn status(&self) -> LeaseStatus {
        self.state().status.clone()
    }

    fn fenced_reason(&self) -> String {
        match &self.state().status {
            LeaseStatus::Fenced(why) => why.clone(),
            _ => "another mount took over".to_string(),
        }
    }

    /// Stop writing for good: another mount has the volume.
    fn fence(&self, why: &str) {
        let mut st = self.state();
        if !matches!(st.status, LeaseStatus::Fenced(_)) {
            st.status = LeaseStatus::Fenced(why.to_string());
        }
    }

    /// Whether this mount may write right now. Never touches the network.
    pub fn check(&self) -> Result<()> {
        let mut st = self.state();
        match &st.status {
            LeaseStatus::Fenced(why) => return Err(VolumeError::Fenced(why.clone()).into()),
            LeaseStatus::Lapsed => return Err(VolumeError::Lapsed.into()),
            LeaseStatus::Held => {}
        }
        if now_millis() >= st.lease.expires_ms {
            // Not renewed in time: another mount may take it at any moment.
            st.status = LeaseStatus::Lapsed;
            return Err(VolumeError::Lapsed.into());
        }
        Ok(())
    }

    /// Extend the lease by a term. Called on a timer at a third of the term.
    ///
    /// A lease that was taken by another mount in the meantime fences this
    /// one for good. One that merely lapsed (the network was away) and that
    /// nobody took is picked up again.
    pub async fn renew(&self) -> Result<()> {
        let (mine, version) = {
            let st = self.state();
            if let LeaseStatus::Fenced(why) = &st.status {
                return Err(VolumeError::Fenced(why.clone()).into());
            }
            (st.lease.clone(), st.version)
        };
        let lapse = |this: &Self| {
            let mut st = this.state();
            if st.status == LeaseStatus::Held && now_millis() >= st.lease.expires_ms {
                st.status = LeaseStatus::Lapsed;
            }
        };
        match read_lease(self.store.as_ref(), &self.owner, &self.name).await {
            Err(e) => {
                lapse(self);
                return Err(e);
            }
            // An older version than the one this mount wrote is a stale
            // copy being served, not a new holder.
            Ok(Some((cur, v))) if v >= version && (cur.holder != mine.holder || cur.epoch != mine.epoch) => {
                let why = format!("{} took the lease (epoch {})", if cur.host.is_empty() { "another mount" } else { cur.host.as_str() }, cur.epoch);
                self.fence(&why);
                return Err(VolumeError::Fenced(why).into());
            }
            Ok(_) => {}
        }
        let mut next = mine.clone();
        next.expires_ms = now_millis().saturating_add(self.term.as_millis() as u64);
        match write_lease(self.store.as_ref(), &self.owner, &self.name, &next, version).await {
            Ok(v) => {
                let mut st = self.state();
                if !matches!(st.status, LeaseStatus::Fenced(_)) {
                    st.lease = next;
                    st.version = v;
                    st.status = LeaseStatus::Held;
                }
                Ok(())
            }
            Err(e) => {
                lapse(self);
                Err(e)
            }
        }
    }

    /// Give the lease up (a clean unmount), so the next mount need not wait
    /// for it to expire. Does nothing when another mount already has it.
    pub async fn release(&self) -> Result<()> {
        let (mut mine, version) = {
            let mut st = self.state();
            if matches!(st.status, LeaseStatus::Fenced(_)) {
                return Ok(());
            }
            st.status = LeaseStatus::Fenced("this mount released the lease".to_string());
            (st.lease.clone(), st.version)
        };
        if let Some((cur, v)) = read_lease(self.store.as_ref(), &self.owner, &self.name).await?
            && v >= version
            && (cur.holder != mine.holder || cur.epoch != mine.epoch)
        {
            return Ok(());
        }
        mine.released = true;
        mine.expires_ms = now_millis();
        write_lease(self.store.as_ref(), &self.owner, &self.name, &mine, version).await?;
        Ok(())
    }
}

impl Volume {
    /// The write lease on volume `label`, when a shared mount holds one now.
    /// A mount that takes no lease asks this first, so it does not write
    /// under a shared mount that does.
    pub async fn live_lease(store: &dyn BlobStore, owner: &StorageSecret, label: &str) -> Result<Option<VolumeLease>> {
        let name = lease_name(owner, label);
        Ok(read_lease(store, owner, &name).await?.map(|(l, _)| l).filter(|l| l.live(now_millis())))
    }
}

// ─────────────────────────────────────────────────── rollback protection

/// The newest version of each object this machine has seen or published.
/// Every object carries a signed version; a node or gateway can still
/// replay an *older* signed version (say, from before a revocation), and
/// only the reader's memory can catch that. The CLI installs one backed by
/// an encrypted file; without one, nothing is checked.
pub struct Freshness {
    seen: std::sync::Mutex<BTreeMap<String, u64>>,
    save: Box<dyn Fn(&BTreeMap<String, u64>) + Send + Sync>,
}

static FRESHNESS: std::sync::OnceLock<Freshness> = std::sync::OnceLock::new();

impl Freshness {
    /// Install the process-wide tracker (first call wins).
    pub fn install(seen: BTreeMap<String, u64>, save: impl Fn(&BTreeMap<String, u64>) + Send + Sync + 'static) {
        let _ = FRESHNESS.set(Freshness {
            seen: std::sync::Mutex::new(seen),
            save: Box::new(save),
        });
    }

    /// Install one persisted next to the local index, encrypted under the
    /// owner's local key.
    pub fn install_for(owner: &StorageSecret) {
        let path = crate::config::config_dir()
            .unwrap_or_else(|| PathBuf::from("."))
            .join("private-storage-seen.idx");
        let seen = LocalIndex::load(&path, owner).map(|i| i.seen).unwrap_or_default();
        let key = LocalIndex::cipher_key(owner);
        Freshness::install(seen, move |map| {
            let idx = LocalIndex {
                seen: map.clone(),
                ..Default::default()
            };
            let _ = idx.save_with_key(&path, &key);
        });
    }
}

fn check_fresh(site_id: &str, version: u64) -> Result<()> {
    let Some(f) = FRESHNESS.get() else { return Ok(()) };
    let mut seen = f.seen.lock().expect("freshness lock");
    match seen.get(site_id) {
        Some(v) if version < *v => bail!(
            "object {site_id} was served at an older version than this machine has already seen \
             (a node or gateway is replaying it); refusing"
        ),
        Some(v) if version == *v => Ok(()),
        _ => {
            seen.insert(site_id.to_string(), version);
            (f.save)(&seen);
            Ok(())
        }
    }
}

fn note_version(site_id: &str, version: u64) {
    let _ = check_fresh(site_id, version);
}

fn next_version(prev: u64) -> u64 {
    c0mpute_sealed::now_version().max(prev.saturating_add(1))
}

// ────────────────────────────────────────────────────────── local index

/// The owner's list of its objects, on its own disk only, encrypted under
/// a key derived from its storage secret. The network never sees it.
#[derive(Clone, Debug, Default, serde::Serialize, serde::Deserialize)]
pub struct LocalIndex {
    pub objects: BTreeMap<String, IndexEntry>,
    /// Newest version seen per object (rollback protection).
    #[serde(default)]
    pub seen: BTreeMap<String, u64>,
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
pub struct IndexEntry {
    pub file_name: Option<String>,
    pub size: u64,
    pub kind: Kind,
    pub created: u64,
    #[serde(default)]
    pub shared_with: usize,
}

impl LocalIndex {
    fn cipher_key(owner: &StorageSecret) -> Zeroizing<[u8; 32]> {
        let mut k = Zeroizing::new([0u8; 32]);
        hkdf::Hkdf::<sha2::Sha256>::new(None, owner.local_index_key())
            .expand(b"c0mpute-private-local-index-file-v1", k.as_mut())
            .expect("32 bytes");
        k
    }

    fn cipher(owner: &StorageSecret) -> aes_gcm::Aes256Gcm {
        Self::cipher_from(&Self::cipher_key(owner))
    }

    fn cipher_from(key: &[u8; 32]) -> aes_gcm::Aes256Gcm {
        use aes_gcm::KeyInit;
        aes_gcm::Aes256Gcm::new_from_slice(key).expect("32-byte key")
    }

    pub fn load(path: &Path, owner: &StorageSecret) -> Result<Self> {
        use aes_gcm::aead::Aead;
        let Ok(raw) = std::fs::read(path) else {
            return Ok(Self::default());
        };
        if raw.len() < 12 {
            bail!("local index {} is corrupt", path.display());
        }
        let plain = Self::cipher(owner)
            .decrypt(aes_gcm::Nonce::from_slice(&raw[..12]), &raw[12..])
            .map_err(|_| anyhow::anyhow!("local index {} does not open with this identity", path.display()))?;
        Ok(serde_json::from_slice(&plain)?)
    }

    pub fn save(&self, path: &Path, owner: &StorageSecret) -> Result<()> {
        self.save_with_key(path, &Self::cipher_key(owner))
    }

    fn save_with_key(&self, path: &Path, key: &[u8; 32]) -> Result<()> {
        use aes_gcm::aead::Aead;
        let plain = Zeroizing::new(serde_json::to_vec(self)?);
        let mut nonce = [0u8; 12];
        rand::RngCore::fill_bytes(&mut rand::rngs::OsRng, &mut nonce);
        let ct = Self::cipher_from(key)
            .encrypt(aes_gcm::Nonce::from_slice(&nonce), plain.as_slice())
            .map_err(|_| anyhow::anyhow!("encrypt local index"))?;
        if let Some(d) = path.parent() {
            std::fs::create_dir_all(d)?;
        }
        let mut out = nonce.to_vec();
        out.extend_from_slice(&ct);
        let tmp = path.with_extension("tmp");
        std::fs::write(&tmp, out)?;
        std::fs::rename(&tmp, path)?;
        Ok(())
    }

    /// `<config_dir>/private-storage.idx`.
    pub fn default_path() -> PathBuf {
        crate::config::config_dir()
            .unwrap_or_else(|| PathBuf::from("."))
            .join("private-storage.idx")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store() -> (tempfile::TempDir, DirStore) {
        let d = tempfile::tempdir().unwrap();
        let s = DirStore(d.path().join("blobs"));
        (d, s)
    }

    #[test]
    fn site_id_derivation_matches_hosting() {
        for (o, n) in [("ab".repeat(32), "x"), ("00".repeat(32), "some-name")] {
            assert_eq!(c0mpute_sealed::site_id_for(&o, n), site::site_id_for(&o, n));
        }
    }

    #[test]
    fn refs_parse() {
        let id = "0123456789abcdef0123";
        assert_eq!(ObjectRef::parse(&format!("c0p1:{id}")).unwrap().site_id, id);
        assert_eq!(ObjectRef::parse(id).unwrap().site_id, id);
        let owner = StorageSecret::generate();
        let sealed = c0mpute_sealed::seal(
            b"x",
            &SealParams {
                kind: Kind::File,
                name: "n",
                owner: &owner,
                file_name: None,
                content_type: None,
                files: BTreeMap::new(),
                parts: vec![],
                recipients: &[],
                created: 0,
                version: 0,
            },
        )
        .unwrap();
        let link = browser_link("https://gw.example/", id, &sealed.dek);
        let r = ObjectRef::parse(&link).unwrap();
        assert_eq!(r.site_id, id);
        assert!(r.key.is_some());
        let r = ObjectRef::parse(&capability_ref(id, &sealed.dek)).unwrap();
        assert!(r.key.is_some());
        assert!(ObjectRef::parse("c0p1:nothex").is_err());
        assert!(ObjectRef::parse("https://gw/s/abc").is_err());
    }

    #[test]
    fn sealed_site_is_a_valid_single_file_hosting_site() {
        let owner = StorageSecret::generate();
        let blob = vec![7u8; 3 * FILE_CHUNK_BYTES + 5];
        let built = built_site("abc", &blob);
        let m = SiteManifest::from_bytes(&built.manifest.to_bytes()).unwrap();
        assert_eq!(m.files.len(), 1);
        assert_eq!(m.files[OBJECT_PATH].chunks.len(), 4);
        let rec = sign_record(&owner, "abc", &built, 1).unwrap();
        assert!(rec.verify());
        let owner_hex = hex::encode(owner.object_signing_key("abc").verifying_key().as_bytes());
        assert_eq!(rec.owner, owner_hex);
        assert_eq!(rec.site_id, site::site_id_for(&owner_hex, "abc"));
    }

    #[tokio::test]
    async fn put_get_share_revoke_delete() {
        let (_d, s) = store();
        let alice = StorageSecret::generate();
        let bob = StorageSecret::generate();
        let data = b"quarterly numbers, do not leak".repeat(100);
        let put = put_bytes(&s, &alice, &data, PutOptions { file_name: Some("q3.txt".into()), ..Default::default() }).await.unwrap();
        let r = ObjectRef::parse(&plain_ref(&put.site_id)).unwrap();
        let got = get(&s, &r, Some(&alice)).await.unwrap();
        assert_eq!(&*got.opened.content, &data);
        assert_eq!(got.opened.meta.file_name.as_deref(), Some("q3.txt"));
        // The stored bytes are ciphertext.
        let raw = s.get(&put.site_id).await.unwrap();
        assert!(!raw.windows(9).any(|w| w == b"quarterly"));
        assert!(get(&s, &r, Some(&bob)).await.is_err());

        // Share with bob; bob cannot reshare (he does not own it).
        let roster = share(&s, &alice, &put.site_id, &[bob.public()]).await.unwrap();
        assert_eq!(roster, vec![alice.public(), bob.public()]);
        let as_bob = get(&s, &r, Some(&bob)).await.unwrap();
        assert_eq!(&*as_bob.opened.content, &data);
        assert!(share(&s, &bob, &put.site_id, &[]).await.is_err());

        // Revoke bob: new keys, bob's old key and slot open nothing.
        let (roster, re) = revoke(&s, &alice, &put.site_id, &[bob.public()]).await.unwrap();
        assert_eq!(roster, vec![alice.public()]);
        assert_eq!(re.site_id, put.site_id);
        assert!(get(&s, &r, Some(&bob)).await.is_err());
        let old_link = ObjectRef { site_id: put.site_id.clone(), key: Some(as_bob.dek.duplicate()), path: None };
        assert!(get(&s, &old_link, None).await.is_err());
        assert_eq!(&*get(&s, &r, Some(&alice)).await.unwrap().opened.content, &data);

        // A capability link works without any identity.
        let cap = ObjectRef::parse(&capability_ref(&put.site_id, &re.dek)).unwrap();
        assert_eq!(&*get(&s, &cap, None).await.unwrap().opened.content, &data);

        delete(&s, &alice, &put.site_id).await.unwrap();
        assert!(get(&s, &r, Some(&alice)).await.is_err());
    }

    #[tokio::test]
    async fn private_sites_keep_their_link_across_versions() {
        let (d, s) = store();
        let alice = StorageSecret::generate();
        let site_dir = d.path().join("site");
        std::fs::create_dir_all(site_dir.join("css")).unwrap();
        std::fs::write(site_dir.join("index.html"), b"<link href=css/a.css><h1>v1</h1>").unwrap();
        std::fs::write(site_dir.join("css/a.css"), b"h1{color:red}").unwrap();
        let v1 = put_site(&s, &alice, &site_dir, "family-photos", false).await.unwrap();
        let link = browser_link("https://gw", &v1.site_id, &v1.dek);
        std::fs::write(site_dir.join("index.html"), b"<h1>v2</h1>").unwrap();
        let v2 = put_site(&s, &alice, &site_dir, "family-photos", false).await.unwrap();
        assert_eq!(v2.site_id, v1.site_id);
        let got = get(&s, &ObjectRef::parse(&link).unwrap(), None).await.unwrap();
        assert_eq!(got.opened.meta.kind, Kind::Site);
        let f = &got.opened.meta.files["index.html"];
        assert_eq!(&got.opened.content[f.offset as usize..(f.offset + f.len) as usize], b"<h1>v2</h1>");
        let out = d.path().join("out");
        assert_eq!(unpack_site(&got.opened, &out).unwrap(), 2);
        assert_eq!(std::fs::read(out.join("css/a.css")).unwrap(), b"h1{color:red}");
        // Rekey: the old link stops working.
        put_site(&s, &alice, &site_dir, "family-photos", true).await.unwrap();
        assert!(get(&s, &ObjectRef::parse(&link).unwrap(), None).await.is_err());
    }

    #[tokio::test]
    async fn multipart_objects_reassemble_and_revoke_fully() {
        let (_d, s) = store();
        let alice = StorageSecret::generate();
        let bob = StorageSecret::generate();
        let data: Vec<u8> = (0..350_000u32).map(|i| (i % 253) as u8).collect();
        let put = put_bytes_split(&s, &alice, &data, PutOptions { share_with: vec![bob.public()], ..Default::default() }, 100_000).await.unwrap();
        assert_eq!(put.published.len(), 5, "4 parts + root");
        let r = ObjectRef { site_id: put.site_id.clone(), key: None, path: None };
        let got = get(&s, &r, Some(&bob)).await.unwrap();
        assert_eq!(got.opened.meta.kind, Kind::Multipart);
        assert_eq!(&*got.opened.content, &data);
        let old_parts = got.opened.meta.parts.clone();
        revoke(&s, &alice, &put.site_id, &[bob.public()]).await.unwrap();
        assert!(get(&s, &r, Some(&bob)).await.is_err());
        assert_eq!(&*get(&s, &r, Some(&alice)).await.unwrap().opened.content, &data);
        // Bob kept the old part keys: the old part objects are tombstones now.
        let pkey = DataKey::from_link_secret(&old_parts[0].key).unwrap();
        let pblob = s.get(&old_parts[0].site_id).await.unwrap();
        assert!(c0mpute_sealed::open(&pblob, &pkey, None).is_err());
    }

    /// Seal like an app does (`@profullstack/c0mpute-sealed`): a fresh
    /// signing key wrapped to the owner as custody, an owner-only roster the
    /// app cannot write (here: sealed under an unrelated secret), and
    /// published under that key.
    async fn app_upload(s: &DirStore, owner: &StoragePublic, kind: Kind, content: &[u8], parts: Vec<PartRef>, recipients: &[StoragePublic]) -> (String, DataKey) {
        let mut seed = Zeroizing::new([0u8; 32]);
        rand::RngCore::fill_bytes(&mut rand::rngs::OsRng, seed.as_mut());
        let name = c0mpute_sealed::random_name();
        let custody = c0mpute_sealed::wrap_custody(&seed, owner).unwrap();
        let stranger = StorageSecret::generate();
        let sealed = c0mpute_sealed::seal_custodial(
            content,
            &SealParams {
                kind,
                name: &name,
                owner: &stranger,
                file_name: Some("clip.mp4".into()),
                content_type: Some("video/mp4".into()),
                files: BTreeMap::new(),
                parts,
                recipients,
                created: 1,
                version: 0,
            },
            &seed,
            Some(custody),
            None,
        )
        .unwrap();
        let id = s.put_signed(seed, &name, sealed.blob).await.unwrap();
        assert_eq!(id, sealed.site_id);
        (id, sealed.dek)
    }

    #[tokio::test]
    async fn app_sealed_objects_stay_manageable_by_their_owner() {
        let (_d, s) = store();
        let alice = StorageSecret::generate();
        let bob = StorageSecret::generate();
        let data = b"a screen recording".repeat(500);
        let (id, _) = app_upload(&s, &alice.public(), Kind::File, &data, vec![], &[alice.public()]).await;
        let r = ObjectRef { site_id: id.clone(), key: None, path: None };
        assert_eq!(&*get(&s, &r, Some(&alice)).await.unwrap().opened.content, &data);
        // Bob cannot read it, and cannot manage it even once shared.
        assert!(get(&s, &r, Some(&bob)).await.is_err());
        let roster = share(&s, &alice, &id, &[bob.public()]).await.unwrap();
        assert_eq!(roster, vec![alice.public(), bob.public()]);
        assert_eq!(&*get(&s, &r, Some(&bob)).await.unwrap().opened.content, &data);
        assert!(delete(&s, &bob, &id).await.is_err());
        // Revoke keeps the site id (same key) and locks bob out.
        let (roster, re) = revoke(&s, &alice, &id, &[bob.public()]).await.unwrap();
        assert_eq!(roster, vec![alice.public()]);
        assert_eq!(re.site_id, id);
        assert!(get(&s, &r, Some(&bob)).await.is_err());
        assert_eq!(&*get(&s, &r, Some(&alice)).await.unwrap().opened.content, &data);
        delete(&s, &alice, &id).await.unwrap();
        assert!(get(&s, &r, Some(&alice)).await.is_err());
    }

    #[tokio::test]
    async fn app_sealed_multipart_deletes_every_part() {
        let (_d, s) = store();
        let alice = StorageSecret::generate();
        let data: Vec<u8> = (0..250_000u32).map(|i| (i % 251) as u8).collect();
        let mut parts = Vec::new();
        for piece in data.chunks(100_000) {
            let (pid, pkey) = app_upload(&s, &alice.public(), Kind::Part, piece, vec![], &[]).await;
            parts.push(PartRef { site_id: pid, key: pkey.to_link_secret().to_string(), len: piece.len() as u64 });
        }
        let (id, _) = app_upload(&s, &alice.public(), Kind::Multipart, &[], parts.clone(), &[alice.public()]).await;
        let r = ObjectRef { site_id: id.clone(), key: None, path: None };
        assert_eq!(&*get(&s, &r, Some(&alice)).await.unwrap().opened.content, &data);
        let gone = delete(&s, &alice, &id).await.unwrap();
        assert_eq!(gone.len(), 4, "3 parts + root");
        let pkey = DataKey::from_link_secret(&parts[0].key).unwrap();
        assert!(c0mpute_sealed::open(&s.get(&parts[0].site_id).await.unwrap(), &pkey, None).is_err());
    }

    /// A delete interrupted after some parts (a timeout) finishes on a retry
    /// instead of failing on the part it already tombstoned.
    #[tokio::test]
    async fn an_interrupted_multipart_delete_finishes_on_retry() {
        let (_d, s) = store();
        let alice = StorageSecret::generate();
        let data: Vec<u8> = (0..250_000u32).map(|i| (i % 241) as u8).collect();
        let mut parts = Vec::new();
        for piece in data.chunks(100_000) {
            let (pid, pkey) = app_upload(&s, &alice.public(), Kind::Part, piece, vec![], &[]).await;
            parts.push(PartRef { site_id: pid, key: pkey.to_link_secret().to_string(), len: piece.len() as u64 });
        }
        let (id, _) = app_upload(&s, &alice.public(), Kind::Multipart, &[], parts.clone(), &[alice.public()]).await;
        // The first part was tombstoned, then the delete stopped.
        let pkey = DataKey::from_link_secret(&parts[0].key).unwrap();
        let part = c0mpute_sealed::open(&s.get(&parts[0].site_id).await.unwrap(), &pkey, Some(&parts[0].site_id)).unwrap();
        s.put_signed(object_seed(&alice, &part.meta).unwrap(), &part.meta.name, tombstone()).await.unwrap();
        // The retry finishes: the two remaining parts and the root.
        let gone = delete(&s, &alice, &id).await.unwrap();
        assert_eq!(gone.len(), 3, "2 parts left + root");
        let r = ObjectRef { site_id: id.clone(), key: None, path: None };
        assert!(get(&s, &r, Some(&alice)).await.is_err(), "the object is gone");
    }

    #[tokio::test]
    async fn volumes_persist_and_hide_names() {
        let (d, s) = store();
        let s: std::sync::Arc<dyn BlobStore> = std::sync::Arc::new(s);
        let alice = std::sync::Arc::new(StorageSecret::generate());
        let mut v = Volume::open(s.clone(), alice.clone(), "backups").await.unwrap();
        v.mkdir("docs").await.unwrap();
        v.write("docs/passwords-2026.txt", b"hunter2 hunter2").await.unwrap();
        v.write("photo.jpg", &[9u8; 70_000]).await.unwrap();
        v.write("docs/passwords-2026.txt", b"rotated: correct horse").await.unwrap();
        v.rename("photo.jpg", "docs/photo.jpg").await.unwrap();
        let kids: Vec<_> = v.children("").collect();
        assert_eq!(kids, vec![("docs".to_string(), true)]);
        // Reopen from the store alone: everything is there.
        let v2 = Volume::open(s.clone(), alice.clone(), "backups").await.unwrap();
        assert_eq!(&*v2.read("docs/passwords-2026.txt").await.unwrap(), b"rotated: correct horse");
        assert_eq!(v2.read("docs/photo.jpg").await.unwrap().len(), 70_000);
        // Another identity cannot open the volume; a fresh label is empty.
        assert!(Volume::open(s.clone(), std::sync::Arc::new(StorageSecret::generate()), "backups").await.unwrap().index.files.is_empty());
        assert!(Volume::open(s.clone(), alice.clone(), "other").await.unwrap().index.files.is_empty());
        // Nothing readable in the stored blobs.
        for e in std::fs::read_dir(d.path().join("blobs")).unwrap() {
            let b = std::fs::read(e.unwrap().path()).unwrap();
            for needle in [&b"hunter2"[..], b"passwords-2026", b"correct horse", b"docs/"] {
                assert!(!b.windows(needle.len()).any(|w| w == needle));
            }
        }
    }

    fn shared(term_ms: u64, host: &str) -> SharedMode {
        SharedMode::Writer(LeaseOptions {
            term: Duration::from_millis(term_ms),
            settle: Duration::ZERO,
            host: host.to_string(),
            create: true,
        })
    }

    fn volume_error(e: &anyhow::Error) -> Option<VolumeError> {
        e.downcast_ref::<VolumeError>().cloned()
    }

    #[tokio::test]
    async fn a_second_writer_is_refused_and_named() {
        let (_d, s) = store();
        let s: std::sync::Arc<dyn BlobStore> = std::sync::Arc::new(s);
        let alice = std::sync::Arc::new(StorageSecret::generate());
        let mut a = Volume::open_shared(s.clone(), alice.clone(), "team", shared(60_000, "laptop:/mnt/a")).await.unwrap();
        a.write("notes.txt", b"from a").await.unwrap();
        let err = Volume::open_shared(s.clone(), alice.clone(), "team", shared(60_000, "server:/mnt/b")).await.err().expect("second writer refused");
        match volume_error(&err) {
            Some(VolumeError::Held { host, expires_in_secs }) => {
                assert_eq!(host, "laptop:/mnt/a");
                assert!(expires_in_secs > 0 && expires_in_secs <= 60);
            }
            other => panic!("expected Held, got {other:?}: {err:#}"),
        }
        // A mount that takes no lease can see that one is held.
        let live = Volume::live_lease(s.as_ref(), &alice, "team").await.unwrap().expect("a live lease");
        assert_eq!(live.host, "laptop:/mnt/a");
        assert!(Volume::live_lease(s.as_ref(), &alice, "other").await.unwrap().is_none());
        // Other volumes of the same owner are not affected.
        Volume::open_shared(s.clone(), alice.clone(), "other", shared(60_000, "server:/mnt/b")).await.unwrap();
        // A clean unmount frees the lease at once, and the epoch goes up.
        let first = a.lease().unwrap();
        assert_eq!(first.epoch(), 1);
        first.release().await.unwrap();
        assert!(Volume::live_lease(s.as_ref(), &alice, "team").await.unwrap().is_none());
        let b = Volume::open_shared(s.clone(), alice.clone(), "team", shared(60_000, "server:/mnt/b")).await.unwrap();
        assert_eq!(b.lease().unwrap().epoch(), 2);
        assert_eq!(&*b.read("notes.txt").await.unwrap(), b"from a");
    }

    #[tokio::test]
    async fn a_writer_that_lost_its_lease_cannot_overwrite_the_new_one() {
        let (_d, s) = store();
        let s: std::sync::Arc<dyn BlobStore> = std::sync::Arc::new(s);
        let alice = std::sync::Arc::new(StorageSecret::generate());
        // A takes a short lease and never renews it: a laptop that went to sleep.
        let mut a = Volume::open_shared(s.clone(), alice.clone(), "team", shared(400, "laptop:/mnt/a")).await.unwrap();
        a.write("a.txt", b"written by a").await.unwrap();
        tokio::time::sleep(Duration::from_millis(700)).await;
        // B finds the lease expired and takes over.
        let mut b = Volume::open_shared(s.clone(), alice.clone(), "team", shared(60_000, "server:/mnt/b")).await.unwrap();
        assert_eq!(b.lease().unwrap().epoch(), 2);
        b.write("b.txt", b"written by b").await.unwrap();
        // A wakes up. Its lease has run out, so it may not write...
        let err = a.write("late.txt", b"stale").await.err().expect("a is refused");
        assert_eq!(volume_error(&err), Some(VolumeError::Lapsed));
        // ...and when it tries to renew it learns B has the volume: fenced for good.
        let err = a.lease().unwrap().renew().await.err().expect("renewal refused");
        assert!(matches!(volume_error(&err), Some(VolumeError::Fenced(_))), "{err:#}");
        assert!(matches!(a.lease().unwrap().status(), LeaseStatus::Fenced(_)));
        let err = a.mkdir("dir").await.err().expect("a stays refused");
        assert!(matches!(volume_error(&err), Some(VolumeError::Fenced(_))));
        // Nothing B wrote was lost, and nothing A tried got in.
        let v = Volume::open_shared(s.clone(), alice.clone(), "team", SharedMode::Reader).await.unwrap();
        assert_eq!(&*v.read("a.txt").await.unwrap(), b"written by a");
        assert_eq!(&*v.read("b.txt").await.unwrap(), b"written by b");
        assert!(!v.index.files.contains_key("late.txt"));
        assert_eq!(v.index.epoch, 2);
    }

    #[tokio::test]
    async fn the_fence_stops_a_writer_whose_clock_says_it_still_holds_the_lease() {
        let (_d, s) = store();
        let s: std::sync::Arc<dyn BlobStore> = std::sync::Arc::new(s);
        let alice = std::sync::Arc::new(StorageSecret::generate());
        let mut a = Volume::open_shared(s.clone(), alice.clone(), "team", shared(60_000, "laptop:/mnt/a")).await.unwrap();
        a.write("a.txt", b"one").await.unwrap();
        // A mount that takes no lease (an older client) writes underneath A.
        let mut old = Volume::open(s.clone(), alice.clone(), "team").await.unwrap();
        old.write("old.txt", b"from an old client").await.unwrap();
        // A's lease is still good by its own clock, but the directory moved:
        // its next write is refused instead of dropping old.txt.
        let err = a.write("a2.txt", b"two").await.err().expect("fenced");
        assert!(matches!(volume_error(&err), Some(VolumeError::Fenced(_))), "{err:#}");
        // A now shows what is really there.
        assert!(a.index.files.contains_key("old.txt") && !a.index.files.contains_key("a2.txt"));
        let v = Volume::open(s.clone(), alice.clone(), "team").await.unwrap();
        assert!(v.index.files.contains_key("old.txt") && v.index.files.contains_key("a.txt"));
    }

    #[tokio::test]
    async fn readers_follow_the_writer_and_never_write() {
        let (_d, s) = store();
        let s: std::sync::Arc<dyn BlobStore> = std::sync::Arc::new(s);
        let alice = std::sync::Arc::new(StorageSecret::generate());
        let mut w = Volume::open_shared(s.clone(), alice.clone(), "team", shared(60_000, "laptop:/mnt/a")).await.unwrap();
        w.write("one.txt", b"1").await.unwrap();
        // Any number of readers, with a writer active, and no lease taken.
        let mut r1 = Volume::open_shared(s.clone(), alice.clone(), "team", SharedMode::Reader).await.unwrap();
        let mut r2 = Volume::open_shared(s.clone(), alice.clone(), "team", SharedMode::Reader).await.unwrap();
        assert!(r1.read_only() && r1.lease().is_none());
        assert_eq!(&*r1.read("one.txt").await.unwrap(), b"1");
        for res in [r1.write("x", b"x").await, r1.mkdir("d").await, r1.remove("one.txt").await, r1.rename("one.txt", "two.txt").await, r1.rmdir("d").await] {
            assert_eq!(volume_error(&res.err().expect("readers do not write")), Some(VolumeError::ReadOnly));
        }
        // Nothing new: nothing to adopt.
        let follower = r1.follower();
        let (version, index) = follower.latest().await.unwrap().unwrap();
        assert!(!r1.adopt(version, index));
        // The writer changes things; the readers see whole new directories.
        w.write("two.txt", b"2").await.unwrap();
        w.remove("one.txt").await.unwrap();
        let (version, index) = follower.latest().await.unwrap().unwrap();
        assert!(r1.adopt(version, index.clone()));
        assert!(!r1.adopt(version, index), "the same version twice changes nothing");
        assert_eq!(&*r1.read("two.txt").await.unwrap(), b"2");
        assert!(!r1.index.files.contains_key("one.txt"));
        let (version, index) = r2.follower().latest().await.unwrap().unwrap();
        assert!(r2.adopt(version, index));
        // A reader never moves backwards.
        assert!(!r2.adopt(version - 1, VolumeIndex::default()));
        assert!(r2.index.files.contains_key("two.txt"));
        // A writer does not adopt: its own directory is the truth.
        let (version, _) = w.follower().latest().await.unwrap().unwrap();
        assert!(!w.adopt(version + 1, VolumeIndex::default()));
        assert!(w.index.files.contains_key("two.txt"));
    }

    #[tokio::test]
    async fn a_lapsed_lease_nobody_took_is_picked_up_again() {
        let (_d, s) = store();
        let s: std::sync::Arc<dyn BlobStore> = std::sync::Arc::new(s);
        let alice = std::sync::Arc::new(StorageSecret::generate());
        let mut a = Volume::open_shared(s.clone(), alice.clone(), "team", shared(600, "laptop:/mnt/a")).await.unwrap();
        a.write("a.txt", b"one").await.unwrap();
        let lease = a.lease().unwrap();
        // Renewals keep it alive past its first term.
        for _ in 0..4 {
            tokio::time::sleep(Duration::from_millis(200)).await;
            lease.renew().await.unwrap();
        }
        a.write("b.txt", b"two").await.unwrap();
        // The network goes away for longer than a term: writes stop...
        tokio::time::sleep(Duration::from_millis(900)).await;
        assert_eq!(volume_error(&a.write("c.txt", b"three").await.err().unwrap()), Some(VolumeError::Lapsed));
        assert_eq!(lease.status(), LeaseStatus::Lapsed);
        // ...and come back with the next renewal, since nobody took the lease.
        lease.renew().await.unwrap();
        assert_eq!(lease.status(), LeaseStatus::Held);
        assert_eq!(lease.epoch(), 1);
        a.write("c.txt", b"three").await.unwrap();
        // A released lease is not renewed back to life.
        lease.release().await.unwrap();
        assert!(lease.renew().await.is_err());
        assert!(a.write("d.txt", b"four").await.is_err());
    }

    #[tokio::test]
    async fn volumes_written_before_shared_mounts_open_unchanged() {
        let (_d, s) = store();
        let s: std::sync::Arc<dyn BlobStore> = std::sync::Arc::new(s);
        let alice = std::sync::Arc::new(StorageSecret::generate());
        // The directory format only gains optional fields.
        let old: VolumeIndex = serde_json::from_str(r#"{"files":{},"dirs":["docs"]}"#).unwrap();
        assert_eq!((old.epoch, old.writer.as_str()), (0, ""));
        assert_eq!(serde_json::to_string(&old).unwrap(), r#"{"files":{},"dirs":["docs"]}"#);
        // A plain mount writes no lease and no epoch.
        let mut v = Volume::open(s.clone(), alice.clone(), "plain").await.unwrap();
        v.write("f.txt", b"x").await.unwrap();
        assert!(Volume::live_lease(s.as_ref(), &alice, "plain").await.unwrap().is_none());
        assert_eq!(v.index.epoch, 0);
        assert!(!v.read_only() && v.lease().is_none());
        // A shared writer can pick the same volume up, and stamps it.
        let mut w = Volume::open_shared(s.clone(), alice.clone(), "plain", shared(60_000, "host:/mnt")).await.unwrap();
        assert_eq!(&*w.read("f.txt").await.unwrap(), b"x");
        w.write("g.txt", b"y").await.unwrap();
        assert_eq!(w.index.epoch, 1);
        assert_eq!(w.index.writer, w.lease().unwrap().holder());
    }

    /// Says "not there" a few times for one object before serving it: an
    /// object the network has not got round to serving yet.
    struct SlowToAppear {
        inner: DirStore,
        misses: std::sync::Mutex<BTreeMap<String, u32>>,
    }

    #[async_trait::async_trait]
    impl BlobStore for SlowToAppear {
        async fn put_signed(&self, seed: Zeroizing<[u8; 32]>, name: &str, blob: Vec<u8>) -> Result<String> {
            self.inner.put_signed(seed, name, blob).await
        }
        async fn try_get(&self, site_id: &str) -> Result<Option<Vec<u8>>> {
            {
                let mut m = self.misses.lock().unwrap();
                if let Some(left) = m.get_mut(site_id)
                    && *left > 0
                {
                    *left -= 1;
                    return Ok(None);
                }
            }
            self.inner.try_get(site_id).await
        }
    }

    #[tokio::test]
    async fn a_shared_writer_does_not_start_a_volume_it_cannot_find() {
        let (d, s) = store();
        let s: std::sync::Arc<dyn BlobStore> = std::sync::Arc::new(s);
        let alice = std::sync::Arc::new(StorageSecret::generate());
        let ask = |create: bool| {
            SharedMode::Writer(LeaseOptions { term: Duration::from_secs(60), settle: Duration::ZERO, host: "h:/m".into(), create })
        };
        // Not found, not asked to create: refused, and nothing is written
        // (no lease, no directory), so a volume that was only slow to
        // appear is not touched.
        let err = Volume::open_shared(s.clone(), alice.clone(), "team", ask(false)).await.err().expect("refused");
        assert_eq!(volume_error(&err), Some(VolumeError::NotFound));
        assert!(!d.path().join("blobs").exists() || std::fs::read_dir(d.path().join("blobs")).unwrap().next().is_none());
        // Asked to create: it starts.
        let mut v = Volume::open_shared(s.clone(), alice.clone(), "team", ask(true)).await.unwrap();
        v.write("a.txt", b"one").await.unwrap();
        v.lease().unwrap().release().await.unwrap();
        // It exists now, so the next writer needs no flag.
        let v = Volume::open_shared(s.clone(), alice.clone(), "team", ask(false)).await.unwrap();
        assert_eq!(&*v.read("a.txt").await.unwrap(), b"one");
        // A reader of a volume that is not there yet is simply empty.
        assert!(Volume::open_shared(s.clone(), alice.clone(), "later", SharedMode::Reader).await.unwrap().index.files.is_empty());
    }

    #[tokio::test]
    async fn a_shared_mount_waits_for_a_file_its_directory_already_lists() {
        let d = tempfile::tempdir().unwrap();
        let slow = std::sync::Arc::new(SlowToAppear { inner: DirStore(d.path().join("blobs")), misses: Default::default() });
        let s: std::sync::Arc<dyn BlobStore> = slow.clone();
        let alice = std::sync::Arc::new(StorageSecret::generate());
        let mut w = Volume::open_shared(s.clone(), alice.clone(), "team", shared(60_000, "w:/m")).await.unwrap();
        w.write("new.txt", b"just written").await.unwrap();
        let file = w.index.files["new.txt"].site_id.clone();
        let r = Volume::open_shared(s.clone(), alice.clone(), "team", SharedMode::Reader).await.unwrap();
        // The file's object is "not there" for the first few asks.
        slow.misses.lock().unwrap().insert(file.clone(), 3);
        assert_eq!(&*r.read("new.txt").await.unwrap(), b"just written");
        // One that never appears is still an error, not a hang.
        slow.misses.lock().unwrap().insert(file.clone(), 1000);
        assert!(r.read("new.txt").await.is_err());
        // A mount that is not shared does not wait: as before.
        slow.misses.lock().unwrap().insert(file.clone(), 0);
        w.lease().unwrap().release().await.unwrap();
        let solo = Volume::open(s.clone(), alice.clone(), "team").await.unwrap();
        slow.misses.lock().unwrap().insert(file, 1);
        assert!(solo.read("new.txt").await.is_err());
    }

    #[test]
    fn local_index_round_trips_and_is_encrypted() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("idx");
        let alice = StorageSecret::generate();
        let mut idx = LocalIndex::default();
        idx.objects.insert(
            "0123456789abcdef0123".into(),
            IndexEntry { file_name: Some("tax-return-2026.pdf".into()), size: 5, kind: Kind::File, created: 1, shared_with: 0 },
        );
        idx.save(&p, &alice).unwrap();
        let raw = std::fs::read(&p).unwrap();
        assert!(!raw.windows(10).any(|w| w == b"tax-return"));
        assert_eq!(LocalIndex::load(&p, &alice).unwrap().objects.len(), 1);
        assert!(LocalIndex::load(&p, &StorageSecret::generate()).is_err());
    }
}
