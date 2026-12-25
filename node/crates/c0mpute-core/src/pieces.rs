//! Moving a file bigger than one network message between peers.
//!
//! A libp2p chunk fetch answers with ONE message, and the fetch codec caps a
//! response at 10 MiB. Chunk bytes travel as a CBOR integer array (about 2x on
//! the wire for incompressible data), and the request itself times out after
//! 10 s, so anything much over 4 MiB cannot move as a single chunk.
//!
//! Instead the holder splits the file into fixed-size pieces, stores and
//! announces each piece, and the spec names the whole-file hash, its size and
//! the piece hashes in order. The receiver fetches the pieces a few at a time,
//! checks every piece, every piece size and the whole hash.
//!
//! `blender.render-frame` moves `.blend` files and frames in
//! [`crate::render::PIECE_BYTES`] (4 MiB) pieces; job inputs (`ocr.extract`
//! documents, `stt.transcribe` audio, `video.img2vid` images) use
//! [`INPUT_PIECE_BYTES`] (1 MiB, like hosting), which stays well inside the
//! codec cap and the request timeout on a slow uplink.

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result, bail};
use c0mpute_net::{Libp2pNetwork, Network, PeerId};
use c0mpute_proto::{ChunkRequest, Hash};
use c0mpute_store::ChunkStore;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

/// Piece size for job inputs a buyer sends a worker.
pub const INPUT_PIECE_BYTES: usize = 1024 * 1024;
/// Largest input that still fits one fetch response (measured on loopback:
/// 5.0 MiB of incompressible bytes arrives, 5.25 MiB does not). Buyers keep a
/// whole copy of inputs up to this size for workers that predate pieces.
pub const LEGACY_WHOLE_MAX_BYTES: usize = 4 * 1024 * 1024;
/// Per-piece fetch deadline.
pub const PIECE_FETCH_TIMEOUT: Duration = Duration::from_secs(60);
/// Pieces in flight at once.
const PIECE_FETCH_CONCURRENCY: usize = 4;

/// How many `piece_bytes` pieces a file of `size` bytes has (at least one).
pub fn piece_count(size: u64, piece_bytes: usize) -> usize {
    (size as usize).div_ceil(piece_bytes).max(1)
}

/// A file split into stored, announced pieces.
#[derive(Debug, Clone)]
pub struct Pieces {
    /// Hex hash of the whole file.
    pub hash: String,
    pub size: u64,
    /// Hex hashes of the pieces, in order.
    pub pieces: Vec<String>,
}

/// Store `path` as `piece_bytes` pieces and announce each. Streams: the file
/// is never in memory whole.
pub async fn put_file_pieces(
    net: &Libp2pNetwork,
    store: &ChunkStore,
    path: &Path,
    max_bytes: u64,
    piece_bytes: usize,
) -> Result<Pieces> {
    let size = tokio::fs::metadata(path)
        .await
        .with_context(|| format!("read {}", path.display()))?
        .len();
    if size == 0 || size > max_bytes {
        bail!(
            "{} is {size} bytes; the limit is {max_bytes}",
            path.display()
        );
    }
    let mut file = tokio::fs::File::open(path).await?;
    let mut hasher = blake3::Hasher::new();
    let mut pieces = Vec::with_capacity(piece_count(size, piece_bytes));
    let mut buf = vec![0u8; piece_bytes];
    let mut total = 0u64;
    loop {
        let mut filled = 0;
        while filled < piece_bytes {
            let n = file.read(&mut buf[filled..]).await?;
            if n == 0 {
                break;
            }
            filled += n;
        }
        if filled == 0 {
            break;
        }
        let piece = &buf[..filled];
        hasher.update(piece);
        total += filled as u64;
        let hash = store.put(piece).await.context("store piece")?;
        net.announce(&hash).await.context("announce piece")?;
        pieces.push(hash.to_hex());
        if filled < piece_bytes {
            break;
        }
    }
    if total != size {
        bail!("{} changed while it was read", path.display());
    }
    Ok(Pieces {
        hash: hasher.finalize().to_hex().to_string(),
        size,
        pieces,
    })
}

/// Store in-memory `bytes` as `piece_bytes` pieces and announce each. A
/// one-piece input stores exactly one chunk whose hash is the whole hash, the
/// same chunk an older buyer stored. A multi-piece input up to
/// [`LEGACY_WHOLE_MAX_BYTES`] is also stored whole, so a worker that predates
/// pieces (and reads only the `_hash` field) can still fetch it in one message.
pub async fn put_bytes_pieces(
    net: &Libp2pNetwork,
    store: &ChunkStore,
    bytes: &[u8],
    piece_bytes: usize,
) -> Result<Pieces> {
    if bytes.is_empty() {
        bail!("cannot store an empty input");
    }
    let mut pieces = Vec::with_capacity(piece_count(bytes.len() as u64, piece_bytes));
    for piece in bytes.chunks(piece_bytes) {
        let hash = store.put(piece).await.context("store piece")?;
        net.announce(&hash).await.context("announce piece")?;
        pieces.push(hash.to_hex());
    }
    if pieces.len() > 1 && bytes.len() <= LEGACY_WHOLE_MAX_BYTES {
        let hash = store.put(bytes).await.context("store whole input")?;
        net.announce(&hash).await.context("announce whole input")?;
    }
    Ok(Pieces {
        hash: Hash::of(bytes).to_hex(),
        size: bytes.len() as u64,
        pieces,
    })
}

/// Seal `bytes` under a fresh key ([`crate::job_e2e`]) and store the
/// ciphertext as pieces. The key belongs in the sealed spec only
/// ([`Pieces::sealed_spec_fields`]): every node that stores, relays or fetches
/// the pieces sees ciphertext.
pub async fn put_bytes_pieces_sealed(
    net: &Libp2pNetwork,
    store: &ChunkStore,
    bytes: &[u8],
    piece_bytes: usize,
) -> Result<(Pieces, c0mpute_net::topics::JobKey)> {
    if bytes.is_empty() {
        bail!("cannot store an empty input");
    }
    let key = crate::job_e2e::random_key();
    let sealed = crate::job_e2e::seal_blob(&key, bytes)?;
    Ok((put_bytes_pieces(net, store, &sealed, piece_bytes).await?, key))
}

/// [`put_bytes_pieces_sealed`] for a file on disk, streamed through a sealed
/// copy next to it (removed afterwards).
pub async fn put_file_pieces_sealed(
    net: &Libp2pNetwork,
    store: &ChunkStore,
    path: &Path,
    max_bytes: u64,
    piece_bytes: usize,
) -> Result<(Pieces, c0mpute_net::topics::JobKey)> {
    let size = tokio::fs::metadata(path).await.with_context(|| format!("read {}", path.display()))?.len();
    if size == 0 || size > max_bytes {
        bail!("{} is {size} bytes; the limit is {max_bytes}", path.display());
    }
    let key = crate::job_e2e::random_key();
    let sealed = path.with_extension(format!("sealed-{}", uuid::Uuid::new_v4()));
    crate::job_e2e::seal_file(&key, path, &sealed).await?;
    let stored = put_file_pieces(net, store, &sealed, crate::job_e2e::sealed_len(max_bytes), piece_bytes).await;
    let _ = tokio::fs::remove_file(&sealed).await;
    Ok((stored?, key))
}

/// The byte limit to check a stored input against: its plaintext limit, or
/// that limit once sealed when the spec names a key.
pub fn input_limit(max_bytes: usize, sealed: bool) -> usize {
    if sealed { crate::job_e2e::sealed_len(max_bytes as u64) as usize } else { max_bytes }
}

/// The key a spec's `<prefix>_key` field names, if any.
pub fn input_key(hex_key: Option<&str>) -> Result<Option<c0mpute_net::topics::JobKey>> {
    hex_key.map(crate::job_e2e::key_from_hex).transpose()
}

impl Pieces {
    /// [`Self::spec_fields`] plus `<prefix>_key`, the key the stored input
    /// is sealed under. Only ever inside a sealed spec.
    pub fn sealed_spec_fields(&self, prefix: &str, key: &c0mpute_net::topics::JobKey) -> serde_json::Map<String, serde_json::Value> {
        let mut map = self.spec_fields(prefix);
        map.insert(format!("{prefix}_key"), crate::job_e2e::key_to_hex(key).into());
        map
    }

    /// The spec fields that name this input, under `prefix` (`input`,
    /// `audio`, `image`): `<prefix>_hash` always, plus `<prefix>_size` and
    /// `<prefix>_pieces` when there is more than one piece. A one-piece
    /// input therefore looks exactly like an older single-chunk spec, which
    /// every worker version can fetch.
    pub fn spec_fields(&self, prefix: &str) -> serde_json::Map<String, serde_json::Value> {
        let mut map = serde_json::Map::new();
        map.insert(format!("{prefix}_hash"), self.hash.clone().into());
        if self.pieces.len() > 1 {
            map.insert(format!("{prefix}_size"), self.size.into());
            map.insert(format!("{prefix}_pieces"), self.pieces.clone().into());
        }
        map
    }
}

/// Fetch one chunk: from `provider` first when known, else (or on failure)
/// from whoever the DHT says holds it. Checks the hash and `max_bytes`.
pub async fn fetch_chunk(
    net: &Libp2pNetwork,
    provider: Option<PeerId>,
    hash: Hash,
    max_bytes: usize,
    timeout: Duration,
) -> Result<Vec<u8>> {
    if let Some(bytes) = pushed_chunk(&hash).filter(|b| b.len() <= max_bytes) {
        return Ok(bytes);
    }
    let request = ChunkRequest {
        chunk_hash: hash,
        shard_index: None,
    };
    let fetch = async {
        match provider {
            Some(peer) => match (std::time::Instant::now(), net.fetch_from_peer(peer, &request).await) {
                (asked, Ok(bytes)) => {
                    crate::track_record::received(&peer.to_base58(), bytes.len(), asked.elapsed());
                    Ok(bytes)
                }
                (_, Err(_)) => net.fetch(&request).await,
            },
            None => net.fetch(&request).await,
        }
    };
    let bytes = tokio::time::timeout(timeout, fetch)
        .await
        .context("timed out fetching a piece")??;
    if Hash::of(&bytes) != hash || bytes.len() > max_bytes {
        return Err(Mismatch("piece does not match its hash or is too big").into());
    }
    Ok(bytes)
}

/// Where verified pieces go.
enum Sink<'a> {
    File(&'a mut tokio::fs::File),
    Memory(&'a mut Vec<u8>),
}

/// Fetch every piece (a few at a time) and hand each, in order, to `sink`
/// after checking its hash and size. Checks the total size and whole hash.
async fn fetch_pieces_with(
    net: &Arc<Libp2pNetwork>,
    provider: Option<PeerId>,
    pieces: &[Hash],
    size: u64,
    whole: Hash,
    piece_bytes: usize,
    mut sink: Sink<'_>,
) -> Result<()> {
    if pieces.len() != piece_count(size, piece_bytes) {
        return Err(Mismatch("the piece count does not fit the size").into());
    }
    let mut hasher = blake3::Hasher::new();
    let mut written = 0u64;
    for window in pieces.chunks(PIECE_FETCH_CONCURRENCY) {
        let mut set = tokio::task::JoinSet::new();
        for (k, hash) in window.iter().enumerate() {
            let net = net.clone();
            let hash = *hash;
            set.spawn(async move {
                let got =
                    fetch_chunk(&net, provider, hash, piece_bytes, PIECE_FETCH_TIMEOUT).await;
                (k, got)
            });
        }
        let mut got: Vec<Option<Vec<u8>>> = vec![None; window.len()];
        while let Some(joined) = set.join_next().await {
            let (k, bytes) = joined?;
            got[k] = Some(bytes?);
        }
        for bytes in got.into_iter().flatten() {
            written += bytes.len() as u64;
            let last = written >= size;
            if (!last && bytes.len() != piece_bytes) || written > size {
                return Err(Mismatch("pieces do not add up to the size").into());
            }
            hasher.update(&bytes);
            match &mut sink {
                Sink::File(file) => file.write_all(&bytes).await?,
                Sink::Memory(out) => out.extend_from_slice(&bytes),
            }
        }
    }
    if written != size || Hash(*hasher.finalize().as_bytes()) != whole {
        return Err(Mismatch("reassembled file does not match its hash").into());
    }
    Ok(())
}

/// [`fetch_pieces_with`] into a file: written to a temp name next to `dest`
/// and renamed into place only once every check passed.
pub async fn fetch_pieces_to_file(
    net: &Arc<Libp2pNetwork>,
    provider: Option<PeerId>,
    pieces: &[Hash],
    size: u64,
    whole: Hash,
    piece_bytes: usize,
    dest: &Path,
) -> Result<()> {
    let tmp = dest.with_extension(format!("part-{}", uuid::Uuid::new_v4()));
    let result: Result<()> = async {
        let mut file = tokio::fs::File::create(&tmp).await?;
        fetch_pieces_with(
            net,
            provider,
            pieces,
            size,
            whole,
            piece_bytes,
            Sink::File(&mut file),
        )
        .await?;
        file.flush().await?;
        tokio::fs::rename(&tmp, dest).await?;
        Ok(())
    }
    .await;
    if result.is_err() {
        let _ = tokio::fs::remove_file(&tmp).await;
    }
    result
}

/// A job input as a spec names it: either one chunk (every spec before
/// pieces existed, and any one-piece input) or a whole hash with its size
/// and [`INPUT_PIECE_BYTES`] piece hashes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InputRef {
    Single(Hash),
    Pieces {
        whole: Hash,
        size: u64,
        pieces: Vec<Hash>,
    },
}

impl InputRef {
    /// Check a spec's `<prefix>_hash` / `_size` / `_pieces` fields. `size`
    /// and `pieces` come together or not at all; `what` names the field
    /// prefix in errors.
    pub fn parse(
        what: &str,
        hash: &str,
        size: Option<u64>,
        pieces: Option<&[String]>,
        max_bytes: usize,
    ) -> std::result::Result<Self, String> {
        let whole = Hash::from_hex(hash)
            .map_err(|_| format!("{what}_hash must be a hex content hash"))?;
        match (size, pieces) {
            (None, None) => Ok(Self::Single(whole)),
            (Some(size), Some(pieces)) => {
                if size == 0 || size > max_bytes as u64 {
                    return Err(format!(
                        "{what}_size must be between 1 byte and {max_bytes} bytes"
                    ));
                }
                let expected = piece_count(size, INPUT_PIECE_BYTES);
                if pieces.len() != expected {
                    return Err(format!(
                        "{what}_pieces must list {expected} pieces of {INPUT_PIECE_BYTES} bytes for {size} bytes"
                    ));
                }
                let pieces = pieces
                    .iter()
                    .map(|h| Hash::from_hex(h))
                    .collect::<std::result::Result<Vec<_>, _>>()
                    .map_err(|_| format!("{what}_pieces must be hex content hashes"))?;
                Ok(Self::Pieces {
                    whole,
                    size,
                    pieces,
                })
            }
            _ => Err(format!("{what}_size and {what}_pieces go together")),
        }
    }

    /// The ref for stored [`Pieces`] (one piece: a single chunk).
    pub fn of(p: &Pieces) -> Result<Self> {
        let whole = Hash::from_hex(&p.hash).context("piece hash")?;
        if p.pieces.len() <= 1 {
            return Ok(Self::Single(whole));
        }
        Ok(Self::Pieces {
            whole,
            size: p.size,
            pieces: p
                .pieces
                .iter()
                .map(|h| Hash::from_hex(h))
                .collect::<std::result::Result<Vec<_>, _>>()
                .context("piece hash")?,
        })
    }

    /// Fetch and verify the whole input into `dest` (streamed for pieces:
    /// never whole in memory), renamed into place only once every check passed.
    pub async fn fetch_to_file(
        &self,
        net: &Arc<Libp2pNetwork>,
        provider: Option<PeerId>,
        max_bytes: usize,
        dest: &Path,
    ) -> Result<()> {
        match self {
            Self::Single(_) => {
                let bytes = self.fetch(net, provider, max_bytes).await?;
                let tmp = dest.with_extension(format!("part-{}", uuid::Uuid::new_v4()));
                tokio::fs::write(&tmp, &bytes).await?;
                tokio::fs::rename(&tmp, dest).await?;
                Ok(())
            }
            Self::Pieces {
                whole,
                size,
                pieces,
            } => {
                if *size as usize > max_bytes {
                    bail!("the input is over the {max_bytes}-byte limit");
                }
                fetch_pieces_to_file(net, provider, pieces, *size, *whole, INPUT_PIECE_BYTES, dest)
                    .await
                    .context("fetch the input pieces")
            }
        }
    }

    /// [`Self::fetch`], then open with `key` when the input is sealed. The
    /// stored bytes are checked against the sealed size of `max_bytes`, the
    /// opened bytes against `max_bytes`.
    pub async fn fetch_opened(
        &self,
        net: &Arc<Libp2pNetwork>,
        provider: Option<PeerId>,
        max_bytes: usize,
        key: Option<&c0mpute_net::topics::JobKey>,
    ) -> Result<Vec<u8>> {
        let Some(key) = key else {
            return self.fetch(net, provider, max_bytes).await;
        };
        let sealed = self.fetch(net, provider, input_limit(max_bytes, true)).await?;
        let plain = crate::job_e2e::open_blob(key, &sealed).context("the input does not open with its key")?;
        if plain.is_empty() || plain.len() > max_bytes {
            bail!("the input is empty or over the {max_bytes}-byte limit");
        }
        Ok(plain)
    }

    /// [`Self::fetch_to_file`], then open into `dest` with `key` when the
    /// input is sealed (the sealed copy is removed).
    pub async fn fetch_to_file_opened(
        &self,
        net: &Arc<Libp2pNetwork>,
        provider: Option<PeerId>,
        max_bytes: usize,
        key: Option<&c0mpute_net::topics::JobKey>,
        dest: &Path,
    ) -> Result<()> {
        let Some(key) = key else {
            return self.fetch_to_file(net, provider, max_bytes, dest).await;
        };
        let sealed = dest.with_extension(format!("sealed-{}", uuid::Uuid::new_v4()));
        let fetched = self.fetch_to_file(net, provider, input_limit(max_bytes, true), &sealed).await;
        let opened = match fetched {
            Ok(()) => crate::job_e2e::open_file(key, &sealed, dest).await.context("the input does not open with its key"),
            Err(e) => Err(e),
        };
        let _ = tokio::fs::remove_file(&sealed).await;
        let n = opened?;
        if n as usize > max_bytes {
            let _ = tokio::fs::remove_file(dest).await;
            bail!("the input is over the {max_bytes}-byte limit");
        }
        Ok(())
    }

    /// Fetch and verify the whole input into memory.
    pub async fn fetch(
        &self,
        net: &Arc<Libp2pNetwork>,
        provider: Option<PeerId>,
        max_bytes: usize,
    ) -> Result<Vec<u8>> {
        match self {
            Self::Single(hash) => {
                let bytes = fetch_chunk(net, provider, *hash, max_bytes, PIECE_FETCH_TIMEOUT)
                    .await
                    .context("fetch the input")?;
                if bytes.is_empty() {
                    bail!("the input is empty");
                }
                Ok(bytes)
            }
            Self::Pieces {
                whole,
                size,
                pieces,
            } => {
                if *size as usize > max_bytes {
                    bail!("the input is over the {max_bytes}-byte limit");
                }
                let mut out = Vec::with_capacity(*size as usize);
                fetch_pieces_with(
                    net,
                    provider,
                    pieces,
                    *size,
                    *whole,
                    INPUT_PIECE_BYTES,
                    Sink::Memory(&mut out),
                )
                .await
                .context("fetch the input pieces")?;
                Ok(out)
            }
        }
    }
}

/// A piece check failed: the holder sent bytes that are not what was named.
/// Callers downcast to tell bad bytes from an unreachable holder.
#[derive(Debug, Clone, Copy)]
pub struct Mismatch(pub &'static str);

impl std::fmt::Display for Mismatch {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.0)
    }
}

impl std::error::Error for Mismatch {}

// ─── worker results ──────────────────────────────────────────────────────
//
// A worker's result goes back to the buyer by the hash its receipt names.
// Results up to [`RESULT_SINGLE_CHUNK_MAX`] are that one chunk, exactly as
// before pieces existed, so every buyer version can fetch them. A bigger
// result is stored as [`RESULT_PIECE_BYTES`] pieces and the receipt names a
// small manifest chunk instead: [`MANIFEST_MAGIC`] followed by JSON
// `{v, size, hash, piece_bytes, pieces}`. The magic cannot begin a JSON,
// WAV, PNG or MP4 result, so a buyer tells the two apart from the first
// bytes. Buyers that predate this fetch the manifest and reject it as a
// malformed result.

/// Largest result a worker still returns as one chunk.
pub const RESULT_SINGLE_CHUNK_MAX: usize = 1024 * 1024;
/// Piece size for results over [`RESULT_SINGLE_CHUNK_MAX`].
pub const RESULT_PIECE_BYTES: usize = 1024 * 1024;
/// First bytes of a result manifest chunk.
pub const MANIFEST_MAGIC: &[u8] = b"C0MPUTE-PIECES/1\n";
/// Largest manifest a buyer accepts (a 2 GiB transcode output in 1 MiB
/// pieces is about 140 KiB of manifest).
pub const MAX_MANIFEST_BYTES: usize = 512 * 1024;
/// Smallest and largest piece size a manifest may name.
const MIN_MANIFEST_PIECE_BYTES: usize = 64 * 1024;
const MAX_MANIFEST_PIECE_BYTES: usize = 4 * 1024 * 1024;

/// A pieced result, as the manifest chunk describes it.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct ResultManifest {
    pub v: u32,
    /// Bytes in the whole result.
    pub size: u64,
    /// Hex hash of the whole result.
    pub hash: String,
    pub piece_bytes: u64,
    /// Hex piece hashes, in order.
    pub pieces: Vec<String>,
}

/// A manifest after its checks: what to fetch.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CheckedManifest {
    pub whole: Hash,
    pub size: u64,
    pub piece_bytes: usize,
    pub pieces: Vec<Hash>,
}

impl ResultManifest {
    fn of(pieces: &Pieces, piece_bytes: usize) -> Self {
        Self {
            v: 1,
            size: pieces.size,
            hash: pieces.hash.clone(),
            piece_bytes: piece_bytes as u64,
            pieces: pieces.pieces.clone(),
        }
    }

    pub fn encode(&self) -> Vec<u8> {
        let mut out = MANIFEST_MAGIC.to_vec();
        out.extend_from_slice(&serde_json::to_vec(self).expect("manifest serializes"));
        out
    }

    /// `None` when `bytes` is not a manifest at all (a plain single-chunk
    /// result); `Some(Err)` when it claims to be one but is malformed.
    pub fn decode(bytes: &[u8]) -> Option<Result<Self>> {
        let body = bytes.strip_prefix(MANIFEST_MAGIC)?;
        Some(
            serde_json::from_slice::<Self>(body)
                .map_err(|_| anyhow::Error::from(Mismatch("result manifest is not valid JSON"))),
        )
    }

    /// Check every field against the buyer's `max_bytes` cap.
    pub fn check(&self, max_bytes: usize) -> Result<CheckedManifest> {
        let bad = |why: &'static str| -> anyhow::Error { Mismatch(why).into() };
        if self.v != 1 {
            return Err(bad("unknown result manifest version"));
        }
        if self.size == 0 {
            return Err(bad("result manifest names an empty result"));
        }
        if self.size > max_bytes as u64 {
            return Err(bad("result is over the size limit"));
        }
        let piece_bytes = self.piece_bytes as usize;
        if !(MIN_MANIFEST_PIECE_BYTES..=MAX_MANIFEST_PIECE_BYTES).contains(&piece_bytes) {
            return Err(bad("result manifest piece size is out of range"));
        }
        if self.pieces.len() != piece_count(self.size, piece_bytes) {
            return Err(bad("the piece count does not fit the size"));
        }
        let whole =
            Hash::from_hex(&self.hash).map_err(|_| bad("result manifest hash is not hex"))?;
        let pieces = self
            .pieces
            .iter()
            .map(|h| Hash::from_hex(h))
            .collect::<std::result::Result<Vec<_>, _>>()
            .map_err(|_| bad("result manifest piece hashes are not hex"))?;
        Ok(CheckedManifest {
            whole,
            size: self.size,
            piece_bytes,
            pieces,
        })
    }
}

async fn store_manifest(
    net: &Libp2pNetwork,
    store: &ChunkStore,
    pieces: &Pieces,
) -> Result<String> {
    let manifest = ResultManifest::of(pieces, RESULT_PIECE_BYTES).encode();
    let hash = put_or_hold(store, &manifest)
        .await
        .context("store result manifest")?;
    net.announce(&hash)
        .await
        .context("announce result manifest")?;
    Ok(hash.to_hex())
}

/// Store and announce a worker result held in memory; returns the hash the
/// receipt names. Up to [`RESULT_SINGLE_CHUNK_MAX`] it is the result's own
/// hash (one chunk, readable by every buyer); above that it is a manifest
/// over [`RESULT_PIECE_BYTES`] pieces.
///
/// An e2e job's result ([`crate::job_e2e`]) is sealed to the buyer first, so
/// what is stored, announced and named by the receipt is ciphertext.
pub async fn publish_result_bytes(
    net: &Libp2pNetwork,
    store: &ChunkStore,
    accept: &c0mpute_net::topics::JobAccept,
    bytes: &[u8],
) -> Result<String> {
    if bytes.is_empty() {
        bail!("cannot publish an empty result");
    }
    let store = &store.for_job_results();
    let hash = match crate::job_e2e::seal_result(accept, bytes)? {
        Some(sealed) => publish_stored_bytes(net, store, &sealed).await?,
        None => publish_stored_bytes(net, store, bytes).await?,
    };
    push_result_to_buyer(net, store, accept, &hash).await;
    Ok(hash)
}

/// RPC a worker uses to hand its result's chunks straight to the buyer.
///
/// A worker behind NAT with no relay (rented GPUs: Salad, Vast) cannot be
/// dialed, so a buyer pulling the result timed out every time ("timed out
/// fetching the c0mpute result", 2026-11-11) although the job had finished.
/// The worker already dials the buyer to fetch the sealed spec; it now pushes
/// the result over that same direction before it sends the receipt, and the
/// buyer's fetch finds the chunks locally. Content-addressed, so a pushed
/// chunk is only ever used when its hash is the one a receipt names.
pub const RESULT_PUSH_SERVICE: &str = "c0mpute/result-push/2";
/// Results bigger than this are left to the pull path.
const RESULT_PUSH_MAX_TOTAL: usize = 64 * 1024 * 1024;
/// How long a pushed chunk waits for its buyer to read it.
const RESULT_PUSH_TTL: Duration = Duration::from_secs(15 * 60);
/// Memory the pushed-chunk cache may hold.
const RESULT_PUSH_CACHE_BYTES: usize = 512 * 1024 * 1024;

type PushedChunks = std::sync::Mutex<std::collections::HashMap<Hash, (Vec<u8>, std::time::Instant)>>;

fn pushed_chunks() -> &'static PushedChunks {
    static PUSHED: std::sync::OnceLock<PushedChunks> = std::sync::OnceLock::new();
    PUSHED.get_or_init(Default::default)
}

/// A chunk a worker pushed to us, if it is still held.
pub fn pushed_chunk(hash: &Hash) -> Option<Vec<u8>> {
    let map = pushed_chunks().lock().ok()?;
    map.get(hash)
        .filter(|(_, at)| at.elapsed() < RESULT_PUSH_TTL)
        .map(|(bytes, _)| bytes.clone())
}

fn hold_pushed_chunk(bytes: Vec<u8>) -> Hash {
    let hash = Hash::of(&bytes);
    if let Ok(mut map) = pushed_chunks().lock() {
        map.retain(|_, (_, at)| at.elapsed() < RESULT_PUSH_TTL);
        let mut total: usize = map.values().map(|(b, _)| b.len()).sum();
        while total + bytes.len() > RESULT_PUSH_CACHE_BYTES {
            let Some(oldest) = map.iter().min_by_key(|(_, (_, at))| *at).map(|(h, _)| *h) else {
                break;
            };
            if let Some((b, _)) = map.remove(&oldest) {
                total -= b.len();
            }
        }
        map.insert(hash, (bytes, std::time::Instant::now()));
    }
    hash
}

/// One chunk being reassembled from pushed fragments.
struct PartialPush {
    buf: Vec<u8>,
    /// Which [`RESULT_PUSH_FRAGMENT`] slots have arrived.
    got: Vec<bool>,
    have: usize,
    at: std::time::Instant,
}

type PartialPushes = std::sync::Mutex<std::collections::HashMap<Hash, PartialPush>>;

fn partial_pushes() -> &'static PartialPushes {
    static PARTIAL: std::sync::OnceLock<PartialPushes> = std::sync::OnceLock::new();
    PARTIAL.get_or_init(Default::default)
}

/// Bytes of a chunk sent per push request (well under the 1 MiB RPC cap).
const RESULT_PUSH_FRAGMENT: usize = 256 * 1024;
/// Memory half-received pushes may hold, and how many of them; the oldest
/// goes first. A push is only taken from an awarded worker, so this bounds
/// what a misbehaving winner can make us hold.
const RESULT_PUSH_PARTIAL_BYTES: usize = 128 * 1024 * 1024;
const RESULT_PUSH_PARTIAL_MAX: usize = 1024;

/// Peers we have awarded a job to and not yet heard the end of: the only
/// ones whose pushes are taken. Counted, since one worker can hold several
/// awards at once.
fn push_senders() -> &'static std::sync::Mutex<std::collections::HashMap<PeerId, usize>> {
    static SENDERS: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<PeerId, usize>>> = std::sync::OnceLock::new();
    SENDERS.get_or_init(Default::default)
}

/// Held while `peer` may push a result to us (award to receipt or timeout).
pub struct PushSender(PeerId);

impl Drop for PushSender {
    fn drop(&mut self) {
        if let Ok(mut m) = push_senders().lock() {
            if let Some(n) = m.get_mut(&self.0) {
                *n = n.saturating_sub(1);
                if *n == 0 {
                    m.remove(&self.0);
                }
            }
        }
    }
}

/// Take result pushes from `peer` until the guard drops.
pub fn expect_result_push(peer: PeerId) -> PushSender {
    if let Ok(mut m) = push_senders().lock() {
        *m.entry(peer).or_insert(0) += 1;
    }
    PushSender(peer)
}

fn is_push_sender(peer: &PeerId) -> bool {
    push_senders().lock().map(|m| m.contains_key(peer)).unwrap_or(false)
}

/// Fold one pushed fragment into `partial`. `Ok(Some(chunk))` once every
/// fragment of a chunk has arrived (its hash is not checked here).
///
/// A fragment: 32-byte chunk hash, total length, offset (u64 BE), data.
/// Fragments keep each request under the RPC's 1 MiB cap, which a whole
/// result chunk plus framing exceeds (2026-11-12: "IO error on outbound
/// stream" on every long line). Every length here is the sender's word, so
/// nothing is added or indexed before it is checked.
fn take_fragment(
    partial: &mut std::collections::HashMap<Hash, PartialPush>,
    body: &[u8],
    max_bytes: usize,
    max_entries: usize,
) -> std::result::Result<Option<Vec<u8>>, String> {
    if body.len() < 48 {
        return Err("pushed fragment is too short".into());
    }
    let hash = Hash(body[..32].try_into().map_err(|_| "bad hash")?);
    let total = usize::try_from(u64::from_be_bytes(body[32..40].try_into().map_err(|_| "bad length")?)).map_err(|_| "bad length")?;
    let offset = usize::try_from(u64::from_be_bytes(body[40..48].try_into().map_err(|_| "bad offset")?)).map_err(|_| "bad offset")?;
    let data = &body[48..];
    if total == 0 || total > RESULT_PIECE_BYTES.max(MAX_MANIFEST_BYTES) + 64 * 1024 {
        return Err("pushed fragment is out of range".into());
    }
    // The sender cuts a chunk into whole RESULT_PUSH_FRAGMENT slots (the last
    // one short), so a fragment names exactly one slot.
    let end = match offset.checked_add(data.len()) {
        Some(end) if !data.is_empty() && end <= total => end,
        _ => return Err("pushed fragment is out of range".into()),
    };
    if offset % RESULT_PUSH_FRAGMENT != 0 || (end != total && data.len() != RESULT_PUSH_FRAGMENT) {
        return Err("pushed fragment is not a whole slot".into());
    }
    let slot = offset / RESULT_PUSH_FRAGMENT;
    partial.retain(|_, p| p.at.elapsed() < RESULT_PUSH_TTL);
    if !partial.contains_key(&hash) {
        let mut held: usize = partial.values().map(|p| p.buf.len()).sum();
        while held + total > max_bytes || partial.len() >= max_entries {
            let Some(oldest) = partial.iter().min_by_key(|(_, p)| p.at).map(|(h, _)| *h) else {
                break;
            };
            if let Some(p) = partial.remove(&oldest) {
                held -= p.buf.len();
            }
        }
        partial.insert(
            hash,
            PartialPush {
                buf: vec![0u8; total],
                got: vec![false; total.div_ceil(RESULT_PUSH_FRAGMENT)],
                have: 0,
                at: std::time::Instant::now(),
            },
        );
    }
    let Some(entry) = partial.get_mut(&hash) else {
        return Err("pushed fragment could not be held".into());
    };
    if entry.buf.len() != total {
        return Err("pushed fragment disagrees on length".into());
    }
    // A fragment sent again (its answer was lost) changes nothing.
    if !entry.got[slot] {
        entry.buf[offset..end].copy_from_slice(data);
        entry.got[slot] = true;
        entry.have += 1;
    }
    if entry.have == entry.got.len() {
        return Ok(partial.remove(&hash).map(|p| p.buf));
    }
    Ok(None)
}

struct ResultPushHandler;

#[async_trait::async_trait]
impl c0mpute_net::RpcHandler for ResultPushHandler {
    async fn handle(&self, peer: PeerId, body: Vec<u8>) -> std::result::Result<Vec<u8>, String> {
        // Only a worker we awarded pushes to us (its peer id comes from the
        // noise handshake); anyone else would be filling our memory.
        if !is_push_sender(&peer) {
            return Err("no result expected from this peer".into());
        }
        let done = {
            let mut partial = partial_pushes().lock().map_err(|_| "lock")?;
            take_fragment(&mut partial, &body, RESULT_PUSH_PARTIAL_BYTES, RESULT_PUSH_PARTIAL_MAX)?
        };
        if let Some(buf) = done {
            let hash = Hash(body[..32].try_into().map_err(|_| "bad hash")?);
            if Hash::of(&buf) != hash {
                return Err("pushed chunk does not match its hash".into());
            }
            hold_pushed_chunk(buf);
        }
        Ok(b"ok".to_vec())
    }
}

/// Accept result chunks pushed by workers (a buyer calls this when it awards).
pub fn serve_result_push(net: &Libp2pNetwork) {
    net.register_rpc(RESULT_PUSH_SERVICE, std::sync::Arc::new(ResultPushHandler));
}

/// Best effort: push the stored result `hash` (one chunk, or a manifest and
/// its pieces) to the job's buyer. A buyer that cannot take it still pulls.
async fn push_result_to_buyer(net: &Libp2pNetwork, store: &ChunkStore, accept: &c0mpute_net::topics::JobAccept, hash: &str) {
    let Ok(buyer) = accept.buyer_peer_id.parse::<PeerId>() else { return };
    if buyer == net.peer_id() {
        return;
    }
    let Ok(root) = Hash::from_hex(hash) else { return };
    let Ok(root_bytes) = stored_or_held(store, &root).await else { return };
    let mut chunks = vec![root_bytes];
    if let Some(Ok(manifest)) = ResultManifest::decode(&chunks[0]) {
        for piece in &manifest.pieces {
            match Hash::from_hex(piece) {
                Ok(h) => match stored_or_held(store, &h).await {
                    Ok(b) => chunks.push(b),
                    Err(_) => return,
                },
                Err(_) => return,
            }
        }
    }
    if chunks.iter().map(Vec::len).sum::<usize>() > RESULT_PUSH_MAX_TOTAL {
        return;
    }
    for addr in crate::reachability::dialable_buyer_addrs(&accept.buyer_addrs, &accept.buyer_peer_id) {
        let mut a = addr;
        if matches!(a.iter().last(), Some(c0mpute_net::Protocol::P2p(_))) {
            a.pop();
        }
        net.add_peer_address(buyer, a).await;
    }
    // Dial first, like the sealed-spec fetch: from behind NAT the dial alone
    // can take longer than one RPC's 20 s budget (2026-11-11: every push timed
    // out and the connection came up half a second later).
    if let Err(error) = net.reach(buyer, Duration::from_secs(30)).await {
        tracing::debug!(%buyer, err = %error, "result push: buyer not reachable yet; trying anyway");
    }
    let mut fragments = Vec::new();
    for chunk in &chunks {
        let hash = Hash::of(chunk);
        for (i, data) in chunk.chunks(RESULT_PUSH_FRAGMENT).enumerate() {
            let mut body = Vec::with_capacity(48 + data.len());
            body.extend_from_slice(&hash.0);
            body.extend_from_slice(&(chunk.len() as u64).to_be_bytes());
            body.extend_from_slice(&((i * RESULT_PUSH_FRAGMENT) as u64).to_be_bytes());
            body.extend_from_slice(data);
            fragments.push(body);
        }
    }
    for chunk in fragments {
        let mut pushed = false;
        for attempt in 0..3u32 {
            match net.rpc(buyer, RESULT_PUSH_SERVICE, chunk.clone()).await {
                Ok(_) => {
                    pushed = true;
                    break;
                }
                Err(error) => {
                    tracing::debug!(%buyer, attempt, err = %error, job_id = %accept.job_id, "result push attempt failed");
                    let _ = net.reach(buyer, Duration::from_secs(15)).await;
                }
            }
        }
        if !pushed {
            tracing::warn!(%buyer, job_id = %accept.job_id, "result push failed; the buyer will pull");
            return;
        }
    }
    tracing::debug!(%buyer, job_id = %accept.job_id, "result pushed to the buyer");
}

/// Store a result chunk, or hold it in memory (for [`RESULT_PUSH_TTL`]) when
/// the disk is at its free-space floor. The floor is there to stop shards
/// filling the disk; a finished job's few KB must still reach its buyer. Two
/// nodes under the floor failed every crawl they won and backed off for hours
/// (2026-12-24).
async fn put_or_hold(store: &ChunkStore, bytes: &[u8]) -> Result<Hash> {
    if store.has_room(bytes.len() as u64) || bytes.len() > RESULT_PUSH_CACHE_BYTES {
        return store.put(bytes).await;
    }
    Ok(hold_pushed_chunk(bytes.to_vec()))
}

/// A result chunk from the store, or from memory (see [`put_or_hold`]).
async fn stored_or_held(store: &ChunkStore, hash: &Hash) -> Result<Vec<u8>> {
    match store.get(hash).await {
        Ok(b) => Ok(b),
        Err(e) => pushed_chunk(hash).ok_or(e),
    }
}

/// Store and announce `bytes` exactly as given (no sealing). Runners use
/// [`publish_result_bytes`], which seals e2e results first.
pub async fn publish_stored_bytes(net: &Libp2pNetwork, store: &ChunkStore, bytes: &[u8]) -> Result<String> {
    if bytes.is_empty() {
        bail!("cannot publish an empty result");
    }
    if bytes.len() <= RESULT_SINGLE_CHUNK_MAX {
        let hash = put_or_hold(store, bytes).await.context("store result")?;
        net.announce(&hash).await.context("announce result")?;
        return Ok(hash.to_hex());
    }
    let mut pieces = Vec::with_capacity(piece_count(bytes.len() as u64, RESULT_PIECE_BYTES));
    for piece in bytes.chunks(RESULT_PIECE_BYTES) {
        let hash = put_or_hold(store, piece).await.context("store result piece")?;
        net.announce(&hash).await.context("announce result piece")?;
        pieces.push(hash.to_hex());
    }
    let pieces = Pieces {
        hash: Hash::of(bytes).to_hex(),
        size: bytes.len() as u64,
        pieces,
    };
    store_manifest(net, store, &pieces).await
}

/// [`publish_result_bytes`] for a result on disk, streamed: a multi-GiB
/// transcode output is never in memory whole. Empty or over-`max_bytes`
/// files are refused. The file is left in place.
pub async fn publish_result_file(
    net: &Libp2pNetwork,
    store: &ChunkStore,
    accept: &c0mpute_net::topics::JobAccept,
    path: &Path,
    max_bytes: u64,
) -> Result<String> {
    let size = tokio::fs::metadata(path)
        .await
        .with_context(|| format!("result file {} is missing", path.display()))?
        .len();
    if size == 0 {
        bail!("result {} is empty", path.display());
    }
    if size > max_bytes {
        bail!("result is {size} bytes, over the {max_bytes}-byte result limit");
    }
    let store = &store.for_job_results();
    if accept.e2e.is_none() {
        return publish_stored_file(net, store, path, max_bytes).await;
    }
    let key = accept.result_key.as_ref().context("e2e job without a result key")?;
    let sealed = path.with_extension("sealed");
    crate::job_e2e::seal_file(key, path, &sealed).await?;
    let out = publish_stored_file(net, store, &sealed, crate::job_e2e::sealed_len(max_bytes)).await;
    let _ = tokio::fs::remove_file(&sealed).await;
    out
}

/// [`publish_stored_bytes`] for a file on disk, streamed.
pub async fn publish_stored_file(net: &Libp2pNetwork, store: &ChunkStore, path: &Path, max_bytes: u64) -> Result<String> {
    let size = tokio::fs::metadata(path)
        .await
        .with_context(|| format!("result file {} is missing", path.display()))?
        .len();
    if size == 0 {
        bail!("result {} is empty", path.display());
    }
    if size > max_bytes {
        bail!("result is {size} bytes, over the {max_bytes}-byte result limit");
    }
    if size as usize <= RESULT_SINGLE_CHUNK_MAX {
        let bytes = tokio::fs::read(path).await?;
        return publish_stored_bytes(net, store, &bytes).await;
    }
    let pieces = put_file_pieces(net, store, path, max_bytes, RESULT_PIECE_BYTES).await?;
    store_manifest(net, store, &pieces).await
}

/// Fetch the pieces a checked manifest names into memory.
pub async fn fetch_manifest_pieces(
    net: &Arc<Libp2pNetwork>,
    provider: Option<PeerId>,
    m: &CheckedManifest,
) -> Result<Vec<u8>> {
    let mut out = Vec::with_capacity(m.size as usize);
    fetch_pieces_with(
        net,
        provider,
        &m.pieces,
        m.size,
        m.whole,
        m.piece_bytes,
        Sink::Memory(&mut out),
    )
    .await?;
    Ok(out)
}

/// Fetch the pieces a checked manifest names straight to `dest`, a piece at
/// a time (renamed into place only once every check passed).
pub async fn fetch_manifest_pieces_to_file(
    net: &Arc<Libp2pNetwork>,
    provider: Option<PeerId>,
    m: &CheckedManifest,
    dest: &Path,
) -> Result<()> {
    fetch_pieces_to_file(
        net,
        provider,
        &m.pieces,
        m.size,
        m.whole,
        m.piece_bytes,
        dest,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_result_is_held_in_memory_when_the_disk_is_at_its_floor() {
        let tmp = tempfile::tempdir().unwrap();
        let gib = 1024 * 1024 * 1024u64;
        let full = ChunkStore::open(tmp.path()).await.unwrap()
            .with_min_free_bytes(20 * gib)
            .with_free_space_probe(move |_| (12 * gib, 1800 * gib));
        let bytes = b"a crawl result on a full disk".to_vec();
        assert!(full.put(&bytes).await.is_err(), "the floor still holds for everything else");
        let hash = put_or_hold(&full, &bytes).await.unwrap();
        assert_eq!(hash, Hash::of(&bytes));
        assert!(full.get(&hash).await.is_err(), "nothing was written");
        assert_eq!(stored_or_held(&full, &hash).await.unwrap(), bytes);
    }

    #[test]
    fn result_manifests_round_trip_and_check() {
        let p = Pieces {
            hash: hex(b"whole"),
            size: RESULT_PIECE_BYTES as u64 + 1,
            pieces: vec![hex(b"a"), hex(b"b")],
        };
        let m = ResultManifest::of(&p, RESULT_PIECE_BYTES);
        let bytes = m.encode();
        assert!(bytes.starts_with(MANIFEST_MAGIC));
        let back = ResultManifest::decode(&bytes).unwrap().unwrap();
        assert_eq!(back, m);
        let c = back.check(16 * 1024 * 1024).unwrap();
        assert_eq!(c.pieces.len(), 2);
        assert_eq!(c.whole, Hash::of(b"whole"));
        // Over the buyer's cap.
        assert!(back.check(RESULT_PIECE_BYTES).is_err());
        // Plain results are not manifests: JSON, WAV, PNG, MP4.
        for plain in [
            &b"{\"ok\":true}"[..],
            b"RIFF....WAVE",
            b"\x89PNG\r\n\x1a\n",
            b"\0\0\0\x18ftypmp42",
        ] {
            assert!(ResultManifest::decode(plain).is_none());
        }
        // Claims to be one but is not JSON.
        let mut junk = MANIFEST_MAGIC.to_vec();
        junk.extend_from_slice(b"nope");
        assert!(ResultManifest::decode(&junk).unwrap().is_err());
        // Wrong count, bad piece size, bad version, empty, bad hex.
        let mut w = m.clone();
        w.pieces.pop();
        assert!(w.check(usize::MAX).is_err());
        let mut w = m.clone();
        w.piece_bytes = 1;
        assert!(w.check(usize::MAX).is_err());
        let mut w = m.clone();
        w.v = 2;
        assert!(w.check(usize::MAX).is_err());
        let mut w = m.clone();
        w.size = 0;
        assert!(w.check(usize::MAX).is_err());
        let mut w = m.clone();
        w.pieces[0] = "zz".into();
        assert!(w.check(usize::MAX).is_err());
        // A 2 GiB result's manifest fits the manifest cap.
        let big = Pieces {
            hash: hex(b"x"),
            size: 2 * 1024 * 1024 * 1024,
            pieces: vec![hex(b"x"); 2048],
        };
        assert!(ResultManifest::of(&big, RESULT_PIECE_BYTES).encode().len() < MAX_MANIFEST_BYTES);
    }

    fn hex(b: &[u8]) -> String {
        Hash::of(b).to_hex()
    }

    #[test]
    fn counts() {
        assert_eq!(piece_count(0, 4), 1);
        assert_eq!(piece_count(4, 4), 1);
        assert_eq!(piece_count(5, 4), 2);
        assert_eq!(piece_count(32 * 1024 * 1024, INPUT_PIECE_BYTES), 32);
    }

    #[test]
    fn input_refs() {
        let h = hex(b"x");
        assert_eq!(
            InputRef::parse("input", &h, None, None, 10).unwrap(),
            InputRef::Single(Hash::of(b"x"))
        );
        assert!(
            InputRef::parse("input", "zz", None, None, 10)
                .unwrap_err()
                .contains("input_hash")
        );
        let two = vec![h.clone(), h.clone()];
        let size = INPUT_PIECE_BYTES as u64 + 1;
        let max = 32 * 1024 * 1024;
        assert!(matches!(
            InputRef::parse("audio", &h, Some(size), Some(&two), max).unwrap(),
            InputRef::Pieces { size: s, ref pieces, .. } if s == size && pieces.len() == 2
        ));
        // Wrong count for the size.
        assert!(
            InputRef::parse("audio", &h, Some(size), Some(&two[..1]), max)
                .unwrap_err()
                .contains("2 pieces")
        );
        // Over the cap, zero, half-present, bad hex.
        assert!(InputRef::parse("a", &h, Some(max as u64 + 1), Some(&two), max).is_err());
        assert!(InputRef::parse("a", &h, Some(0), Some(&two), max).is_err());
        assert!(
            InputRef::parse("a", &h, Some(size), None, max)
                .unwrap_err()
                .contains("together")
        );
        assert!(InputRef::parse("a", &h, None, Some(&two), max).is_err());
        let bad = vec![h.clone(), "nope".into()];
        assert!(
            InputRef::parse("a", &h, Some(size), Some(&bad), max)
                .unwrap_err()
                .contains("hex")
        );
    }

    #[test]
    fn spec_fields_stay_single_chunk_when_small() {
        let one = Pieces {
            hash: hex(b"a"),
            size: 1,
            pieces: vec![hex(b"a")],
        };
        let f = one.spec_fields("input");
        assert_eq!(f.len(), 1);
        assert_eq!(f["input_hash"], hex(b"a"));
        let two = Pieces {
            hash: hex(b"ab"),
            size: 2,
            pieces: vec![hex(b"a"), hex(b"b")],
        };
        let f = two.spec_fields("audio");
        assert_eq!(f["audio_size"], 2);
        assert_eq!(f["audio_pieces"].as_array().unwrap().len(), 2);
    }

    fn fragment(hash: &Hash, total: u64, offset: u64, data: &[u8]) -> Vec<u8> {
        let mut body = hash.0.to_vec();
        body.extend_from_slice(&total.to_be_bytes());
        body.extend_from_slice(&offset.to_be_bytes());
        body.extend_from_slice(data);
        body
    }

    #[test]
    fn a_pushed_fragment_with_a_wrapping_offset_is_refused() {
        let mut partial = std::collections::HashMap::new();
        let h = Hash::of(b"x");
        // offset + len wraps to a small number: refused, not sliced.
        for offset in [u64::MAX, u64::MAX - 3, u64::MAX - RESULT_PUSH_FRAGMENT as u64 + 1] {
            assert!(take_fragment(&mut partial, &fragment(&h, 8, offset, &[1u8; 8]), 1 << 20, 8).is_err());
        }
        assert!(take_fragment(&mut partial, &fragment(&h, 1, u64::MAX, &[1]), 1 << 20, 8).is_err());
        // No data, past the end, off a slot boundary, a short middle slot.
        assert!(take_fragment(&mut partial, &fragment(&h, 8, 0, &[]), 1 << 20, 8).is_err());
        assert!(take_fragment(&mut partial, &fragment(&h, 8, 4, &[1u8; 8]), 1 << 20, 8).is_err());
        assert!(take_fragment(&mut partial, &fragment(&h, 8, 1, &[1u8; 7]), 1 << 20, 8).is_err());
        let big = (RESULT_PUSH_FRAGMENT * 2) as u64;
        assert!(take_fragment(&mut partial, &fragment(&h, big, 0, &[1u8; 16]), 1 << 20, 8).is_err());
        assert!(take_fragment(&mut partial, &fragment(&h, u64::MAX, 0, &[1u8; 16]), 1 << 20, 8).is_err());
        assert!(partial.is_empty());
    }

    #[test]
    fn a_repeated_fragment_does_not_finish_a_push_early() {
        let chunk: Vec<u8> = (0..RESULT_PUSH_FRAGMENT * 3 + 17).map(|i| (i % 251) as u8).collect();
        let h = Hash::of(&chunk);
        let frags: Vec<Vec<u8>> = chunk
            .chunks(RESULT_PUSH_FRAGMENT)
            .enumerate()
            .map(|(i, d)| fragment(&h, chunk.len() as u64, (i * RESULT_PUSH_FRAGMENT) as u64, d))
            .collect();
        let mut partial = std::collections::HashMap::new();
        let cap = 64 << 20;
        assert_eq!(take_fragment(&mut partial, &frags[0], cap, 8).unwrap(), None);
        assert_eq!(take_fragment(&mut partial, &frags[1], cap, 8).unwrap(), None);
        // The answer to fragment 1 was lost: the worker sends it again, twice.
        assert_eq!(take_fragment(&mut partial, &frags[1], cap, 8).unwrap(), None);
        assert_eq!(take_fragment(&mut partial, &frags[1], cap, 8).unwrap(), None);
        // Out of order is fine too.
        assert_eq!(take_fragment(&mut partial, &frags[3], cap, 8).unwrap(), None);
        let done = take_fragment(&mut partial, &frags[2], cap, 8).unwrap().expect("complete");
        assert_eq!(done, chunk);
        assert!(partial.is_empty());
        // A different length for a chunk in flight is refused.
        assert_eq!(take_fragment(&mut partial, &frags[0], cap, 8).unwrap(), None);
        assert!(take_fragment(&mut partial, &fragment(&h, 5, 0, &[0u8; 5]), cap, 8).is_err());
    }

    #[test]
    fn half_received_pushes_are_capped_oldest_first() {
        let mut partial = std::collections::HashMap::new();
        let total = (RESULT_PUSH_FRAGMENT * 2) as u64;
        let data = vec![7u8; RESULT_PUSH_FRAGMENT];
        let hashes: Vec<Hash> = (0u8..5).map(|i| Hash::of(&[i])).collect();
        // Room for two half-received chunks by bytes.
        let cap = RESULT_PUSH_FRAGMENT * 4;
        for h in &hashes {
            assert_eq!(take_fragment(&mut partial, &fragment(h, total, 0, &data), cap, 64).unwrap(), None);
            std::thread::sleep(std::time::Duration::from_millis(2));
        }
        assert_eq!(partial.len(), 2);
        assert!(partial.contains_key(&hashes[3]) && partial.contains_key(&hashes[4]));
        // And by count.
        let mut partial = std::collections::HashMap::new();
        for h in &hashes {
            take_fragment(&mut partial, &fragment(h, total, 0, &data), usize::MAX / 2, 3).unwrap();
            std::thread::sleep(std::time::Duration::from_millis(2));
        }
        assert_eq!(partial.len(), 3);
        assert!(!partial.contains_key(&hashes[0]));
    }

    #[test]
    fn only_an_awarded_peer_may_push() {
        let peer = PeerId::random();
        assert!(!is_push_sender(&peer));
        let a = expect_result_push(peer);
        let b = expect_result_push(peer);
        assert!(is_push_sender(&peer));
        drop(a);
        assert!(is_push_sender(&peer));
        drop(b);
        assert!(!is_push_sender(&peer));
    }
}
