//! App state snapshots and the sealed secrets that unlock them.
//!
//! A snapshot is a tar of the app's state directory, cut into 1 MiB pieces.
//! Each piece is encrypted with AES-256-GCM under a key derived from the app
//! key, with the nonce derived from the piece itself (keyed blake3). The same
//! plaintext piece always encrypts to the same chunk, so a new snapshot shares
//! every unchanged piece with the last one and a standby fetches only what
//! changed. The cost is that equal pieces are visibly equal; nothing else
//! about the plaintext leaks, and only holders of the app key can read it.
//!
//! The app key and the app's secret environment travel together as
//! [`AppSecrets`], sealed per holder (X25519 → HKDF → AES-GCM). The record
//! carries only the blake3 of the blob, so a holder knows it got the right one.

use std::collections::BTreeMap;

use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use anyhow::{Context, Result, anyhow, bail};
use c0mpute_proto::Hash;
use c0mpute_store::ChunkStore;
use rand::RngCore;
use serde::{Deserialize, Serialize};

/// Plaintext bytes per snapshot piece.
pub const PIECE_BYTES: usize = 1024 * 1024;
/// One index page covers 4 GiB and fits comfortably in a chunk RPC.
/// Each subsequent page links to the previous page by its content hash.
const PAGE_PIECES: usize = 4096;
const PAGE_BYTES: u64 = PAGE_PIECES as u64 * PIECE_BYTES as u64;
const IDLE: std::time::Duration = std::time::Duration::from_secs(300);

#[derive(Debug)]
pub struct OverQuota(pub u64);

impl std::fmt::Display for OverQuota {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "state exceeds operator quota (at least {} bytes)",
            self.0
        )
    }
}

impl std::error::Error for OverQuota {}

/// What the owner hands every holder, sealed.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct AppSecrets {
    /// 32 bytes, hex: encrypts the app's state snapshots.
    pub app_key: String,
    /// Secret environment variables, set on the container only.
    #[serde(default)]
    pub env: BTreeMap<String, String>,
}

impl AppSecrets {
    pub fn generate(env: BTreeMap<String, String>) -> Self {
        let mut k = [0u8; 32];
        rand::rngs::OsRng.fill_bytes(&mut k);
        AppSecrets {
            app_key: hex::encode(k),
            env,
        }
    }

    pub fn to_bytes(&self) -> Vec<u8> {
        serde_json::to_vec(self).unwrap_or_default()
    }

    /// The `secrets_hash` a record names.
    pub fn hash(&self) -> String {
        Hash::of(&self.to_bytes()).to_hex()
    }

    pub fn key(&self) -> Result<[u8; 32]> {
        hex::decode(&self.app_key)?
            .try_into()
            .map_err(|_| anyhow!("app key must be 32 bytes"))
    }
}

/// The session id a sealed-secrets message is bound to.
pub fn seal_session(app_id: &str, secrets_hash: &str) -> String {
    format!("apps:{app_id}:{secrets_hash}")
}

/// A snapshot's table of contents (stored as a chunk; its hash is the
/// [`super::placement::SnapRef::manifest`]).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SnapManifest {
    pub v: u8,
    pub app_id: String,
    pub epoch: u64,
    pub n: u64,
    pub taken_at: u64,
    /// Plaintext tar bytes.
    pub size: u64,
    /// Chunk hashes (hex) of the encrypted pieces, in order.
    pub pieces: Vec<String>,
    /// Absent on v1. Size is cumulative through the end of this page.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous: Option<String>,
}

impl SnapManifest {
    pub fn to_bytes(&self) -> Vec<u8> {
        serde_json::to_vec(self).unwrap_or_default()
    }

    pub fn from_bytes(b: &[u8]) -> Result<Self> {
        if b.len() > PAGE_PIECES * 68 + 1024 {
            bail!("snapshot manifest page too large");
        }
        let m: SnapManifest = serde_json::from_slice(b).context("snapshot manifest")?;
        let prefix = m.size.saturating_sub(1) / PAGE_BYTES * PAGE_BYTES;
        let count = (m.size - prefix).div_ceil(PIECE_BYTES as u64);
        if m.pieces.len() as u64 != count
            || m.v != if prefix == 0 { 1 } else { 2 }
            || m.previous.is_some() != (prefix != 0)
        {
            bail!("snapshot manifest page does not match size");
        }
        if let Some(hash) = &m.previous {
            Hash::from_hex(hash).context("previous snapshot page")?;
        }
        for p in &m.pieces {
            Hash::from_hex(p).context("snapshot piece hash")?;
        }
        Ok(m)
    }
}

fn snap_key(app_key: &[u8; 32]) -> [u8; 32] {
    blake3::derive_key("c0mpute apps snapshot v1", app_key)
}

/// Encrypt one piece deterministically: nonce = keyed blake3 of the piece.
pub fn seal_piece(app_key: &[u8; 32], plain: &[u8]) -> Result<Vec<u8>> {
    let key = snap_key(app_key);
    let tag = blake3::keyed_hash(&key, plain);
    let nonce = &tag.as_bytes()[..12];
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|_| anyhow!("key"))?;
    let ct = cipher
        .encrypt(Nonce::from_slice(nonce), plain)
        .map_err(|_| anyhow!("encrypt"))?;
    let mut out = nonce.to_vec();
    out.extend(ct);
    Ok(out)
}

pub fn open_piece(app_key: &[u8; 32], sealed: &[u8]) -> Result<Vec<u8>> {
    if sealed.len() < 12 + 16 {
        bail!("snapshot piece too short");
    }
    let key = snap_key(app_key);
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|_| anyhow!("key"))?;
    let plain = cipher
        .decrypt(Nonce::from_slice(&sealed[..12]), &sealed[12..])
        .map_err(|_| anyhow!("snapshot piece does not open (wrong app key or tampered)"))?;
    // The nonce must be the one this plaintext implies, or the piece was not
    // made by a holder of this key.
    if blake3::keyed_hash(&key, &plain).as_bytes()[..12] != sealed[..12] {
        bail!("snapshot piece nonce mismatch");
    }
    Ok(plain)
}

impl SnapManifest {
    pub fn new(app_id: &str, epoch: u64, n: u64, taken_at: u64) -> Self {
        Self {
            v: 1,
            app_id: app_id.into(),
            epoch,
            n,
            taken_at,
            size: 0,
            pieces: vec![],
            previous: None,
        }
    }

    pub fn check_limit(&self, limit: u64) -> Result<()> {
        if limit != 0 && self.size > limit {
            return Err(OverQuota(self.size).into());
        }
        Ok(())
    }
}

/// Read an index backwards. Each link must reduce the remaining size by
/// exactly one page. No allocation is based on a peer's claimed tar size.
pub struct Index {
    pub size: u64,
    pub pages: Vec<String>,
    pub pieces: Vec<String>,
}

impl Index {
    pub async fn resolve<F, Fut>(mut m: SnapManifest, mut fetch: F) -> Result<Self>
    where
        F: FnMut(Hash) -> Fut,
        Fut: std::future::Future<Output = Result<Vec<u8>>>,
    {
        let mut index = Self {
            size: m.size,
            pages: vec![],
            pieces: vec![],
        };
        loop {
            index.pieces.extend(m.pieces.into_iter().rev());
            let Some(prev) = m.previous else { break };
            let hash = Hash::from_hex(&prev)?;
            let bytes = fetch(hash).await?;
            if Hash::of(&bytes) != hash {
                bail!("snapshot index hash mismatch");
            }
            let page = SnapManifest::from_bytes(&bytes)?;
            if page.size != (m.size - 1) / PAGE_BYTES * PAGE_BYTES
                || (page.epoch, page.n, page.taken_at) != (m.epoch, m.n, m.taken_at)
                || page.app_id != m.app_id
            {
                bail!("inconsistent snapshot pages");
            }
            index.pages.push(prev);
            m = page;
        }
        index.pieces.reverse();
        Ok(index)
    }

    pub fn hashes(&self) -> impl Iterator<Item = &String> {
        self.pages.iter().chain(self.pieces.iter())
    }
}

/// Only roll back blocks this attempt actually created. Old snapshots
/// can share practically every data block with the new snapshot.
#[derive(Default)]
pub struct WriteBatch(Vec<Hash>);

impl WriteBatch {
    async fn put(&mut self, store: &ChunkStore, bytes: &[u8]) -> Result<String> {
        let (hash, created) = store.put_new(bytes).await?;
        if created {
            self.0.push(hash);
        }
        Ok(hash.to_hex())
    }

    pub async fn rollback(self, store: &ChunkStore) {
        for h in self.0 {
            let _ = store.delete(&h).await;
        }
    }

    /// Stream docker cp. Short pipe reads must not change the piece boundaries.
    /// The timeout covers lack of progress, not the size of the database.
    pub async fn save<R: tokio::io::AsyncRead + Unpin>(
        &mut self,
        store: &ChunkStore,
        app_key: &[u8; 32],
        mut m: SnapManifest,
        mut reader: R,
        limit: u64,
    ) -> Result<(String, u64)> {
        use tokio::io::AsyncReadExt;
        let mut buf = vec![0u8; PIECE_BYTES];
        loop {
            let mut used = 0;
            while used < buf.len() {
                let n = tokio::time::timeout(IDLE, reader.read(&mut buf[used..]))
                    .await
                    .context("snapshot source stalled")??;
                if n == 0 {
                    break;
                }
                used += n;
                let total = m
                    .size
                    .checked_add(used as u64)
                    .context("snapshot size overflow")?;
                if limit != 0 && total > limit {
                    return Err(OverQuota(total).into());
                }
            }
            if used == 0 {
                break;
            }
            if m.pieces.len() == PAGE_PIECES {
                m.previous = Some(self.put(store, &m.to_bytes()).await?);
                m.v = 2;
                m.pieces.clear();
            }
            let sealed = seal_piece(app_key, &buf[..used])?;
            m.pieces.push(self.put(store, &sealed).await?);
            m.size += used as u64;
            if used < PIECE_BYTES {
                break;
            }
        }
        Ok((self.put(store, &m.to_bytes()).await?, m.size))
    }
}

pub async fn load_into<W: tokio::io::AsyncWrite + Unpin>(
    store: &ChunkStore,
    app_key: &[u8; 32],
    index: &Index,
    mut out: W,
) -> Result<()> {
    use tokio::io::AsyncWriteExt;
    let mut left = index.size;
    for p in &index.pieces {
        let h = Hash::from_hex(p)?;
        let sealed = store.get(&h).await?;
        let len = left.min(PIECE_BYTES as u64) as usize;
        if sealed.len() != len + 28 || Hash::of(&sealed) != h {
            bail!("invalid snapshot piece length or hash");
        }
        let plain = open_piece(app_key, &sealed)?;
        tokio::time::timeout(IDLE, out.write_all(&plain))
            .await
            .context("snapshot restore stalled")??;
        left -= len as u64;
    }
    if left != 0 {
        bail!("truncated snapshot");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn store(
        st: &ChunkStore,
        k: &[u8; 32],
        id: &str,
        epoch: u64,
        n: u64,
        t: u64,
        tar: &[u8],
    ) -> Result<(Hash, SnapManifest)> {
        let (h, _) = WriteBatch::default()
            .save(st, k, SnapManifest::new(id, epoch, n, t), tar, 0)
            .await?;
        let h = Hash::from_hex(&h)?;
        Ok((h, SnapManifest::from_bytes(&st.get(&h).await?)?))
    }

    async fn load(st: &ChunkStore, k: &[u8; 32], m: &SnapManifest) -> Result<Vec<u8>> {
        let index = Index::resolve(m.clone(), |h| async move { st.get(&h).await }).await?;
        let mut out = Vec::new();
        load_into(st, k, &index, &mut out).await?;
        Ok(out)
    }

    #[test]
    fn pieces_are_deterministic_and_bound_to_the_key() {
        let s = AppSecrets::generate(BTreeMap::new());
        let k = s.key().unwrap();
        let a = seal_piece(&k, b"hello state").unwrap();
        let b = seal_piece(&k, b"hello state").unwrap();
        assert_eq!(a, b, "same plaintext, same chunk: snapshots dedupe");
        assert_ne!(a, seal_piece(&k, b"hello statf").unwrap());
        assert_eq!(open_piece(&k, &a).unwrap(), b"hello state");
        let other = AppSecrets::generate(BTreeMap::new()).key().unwrap();
        assert!(open_piece(&other, &a).is_err());
        let mut t = a.clone();
        *t.last_mut().unwrap() ^= 1;
        assert!(open_piece(&k, &t).is_err());
    }

    #[tokio::test]
    async fn store_and_load_share_unchanged_pieces() {
        let dir = std::env::temp_dir().join(format!("c0mpute-snap-{}", rand::random::<u64>()));
        let st = ChunkStore::open(&dir).await.unwrap().with_min_free_bytes(0);
        let k = AppSecrets::generate(BTreeMap::new()).key().unwrap();
        let mut tar = vec![7u8; PIECE_BYTES * 2 + 100];
        let (h1, m1) = store(&st, &k, "app", 1, 1, 0, &tar).await.unwrap();
        tar[PIECE_BYTES * 2 + 5] = 9; // touch only the last piece
        let (h2, m2) = store(&st, &k, "app", 1, 2, 0, &tar).await.unwrap();
        assert_ne!(h1, h2);
        assert_eq!(
            m1.pieces[..2],
            m2.pieces[..2],
            "unchanged pieces are the same chunks"
        );
        assert_ne!(m1.pieces[2], m2.pieces[2]);
        let back = SnapManifest::from_bytes(&st.get(&h2).await.unwrap()).unwrap();
        assert_eq!(load(&st, &k, &back).await.unwrap(), tar);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn linked_pages_are_bounded_and_validate_the_chain() {
        let hash = Hash::of(b"piece").to_hex();
        let mut first = SnapManifest::new("large", 3, 1, 42);
        first.size = PAGE_BYTES;
        first.pieces = vec![hash.clone(); PAGE_PIECES];
        let bytes = first.to_bytes();
        assert!(bytes.len() < PIECE_BYTES);
        assert_eq!(SnapManifest::from_bytes(&bytes).unwrap(), first);
        let mut last = SnapManifest::new("large", 3, 1, 42);
        last.v = 2;
        last.previous = Some(Hash::of(&bytes).to_hex());
        last.size = PAGE_BYTES + 1;
        last.pieces.push(Hash::of(b"end").to_hex());
        let page = SnapManifest::from_bytes(&last.to_bytes()).unwrap();
        let idx = Index::resolve(page, |_| async { Ok(bytes.clone()) })
            .await
            .unwrap();
        assert_eq!(idx.pieces.len(), PAGE_PIECES + 1);
        assert_eq!(idx.pieces[0], hash);
        assert_eq!(idx.pieces[PAGE_PIECES], last.pieces[0]);
        assert_eq!(idx.hashes().count(), PAGE_PIECES + 2);
        assert!(last.check_limit(0).is_ok());
        assert!(last.check_limit(PAGE_BYTES).is_err());
        last.epoch += 1;
        assert!(
            Index::resolve(last.clone(), |_| async { Ok(bytes.clone()) })
                .await
                .is_err()
        );
        last.size = u64::MAX;
        assert!(SnapManifest::from_bytes(&last.to_bytes()).is_err());
        last.size = PAGE_BYTES;
        assert!(SnapManifest::from_bytes(&last.to_bytes()).is_err());
    }

    #[tokio::test]
    async fn explicit_quota_stops_an_endless_stream_and_keeps_shared_pieces() {
        let dir = tempfile::tempdir().unwrap();
        let st = ChunkStore::open(dir.path())
            .await
            .unwrap()
            .with_min_free_bytes(0);
        let k = [4u8; 32];
        let first = vec![8u8; PIECE_BYTES];
        let (_, m) = store(&st, &k, "db", 1, 1, 1, &first).await.unwrap();
        let mut batch = WriteBatch::default();
        let limit = 2 * PIECE_BYTES as u64;
        let mut data = first.clone();
        data.resize(PIECE_BYTES * 2, 9);
        batch
            .save(&st, &k, SnapManifest::new("db", 1, 2, 2), &data[..], limit)
            .await
            .unwrap();
        let err = batch
            .save(
                &st,
                &k,
                SnapManifest::new("db", 1, 3, 3),
                tokio::io::repeat(7),
                limit,
            )
            .await
            .unwrap_err();
        assert!(err.downcast_ref::<OverQuota>().is_some());
        batch.rollback(&st).await;
        assert_eq!(load(&st, &k, &m).await.unwrap(), first);
        assert!(
            !st.has(&Hash::of(&seal_piece(&k, &data[PIECE_BYTES..]).unwrap()))
                .await
        );
    }

    #[tokio::test]
    #[ignore = "explicit multi-gigabyte streaming verification"]
    async fn stream_over_one_gib() {
        use tokio::io::AsyncReadExt;
        let dir = tempfile::tempdir().unwrap();
        let st = ChunkStore::open(dir.path())
            .await
            .unwrap()
            .with_min_free_bytes(0);
        let key = [8u8; 32];
        let len = (1_u64 << 30) + 513;
        let (hash, size) = WriteBatch::default()
            .save(
                &st,
                &key,
                SnapManifest::new("big", 1, 1, 1),
                tokio::io::repeat(9).take(len),
                0,
            )
            .await
            .unwrap();
        assert_eq!(size, len);
        let manifest =
            SnapManifest::from_bytes(&st.get(&Hash::from_hex(&hash).unwrap()).await.unwrap())
                .unwrap();
        let idx = Index::resolve(manifest, |_| async { bail!("unexpected overflow page") })
            .await
            .unwrap();
        assert_eq!(idx.pieces.len(), 1025);
        load_into(&st, &key, &idx, tokio::io::sink()).await.unwrap();
    }

    #[test]
    fn secrets_hash_changes_with_content() {
        let s = AppSecrets::generate(BTreeMap::from([("A".into(), "1".into())]));
        let mut t = s.clone();
        t.env.insert("A".into(), "2".into());
        assert_ne!(s.hash(), t.hash());
        assert_eq!(s.hash(), Hash::of(&s.to_bytes()).to_hex());
    }
}
