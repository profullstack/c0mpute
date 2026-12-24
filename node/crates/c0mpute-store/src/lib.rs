//! Content-addressed chunk store backed by the local filesystem.
//!
//! Layout: `<root>/shards/<aa>/<bb>/<full-hash>` (sharded two levels deep by
//! the first four hex chars). The hash IS the integrity check — every read
//! re-hashes by default; callers can opt out with `read_unchecked` when they
//! already trust the source (e.g. just-written file).
//!
//! A store can keep its chunks in the slab engine instead ([`slab`],
//! DIP-0059): a few large files under `<root>/slab/` with an index, synced
//! writes and a scrub. `C0MPUTE_STORAGE_ENGINE=slab` turns it on, and a root
//! that already has one keeps using it. Chunks written before the switch stay
//! under `shards/` and are still read from there.
//!
//! Two layers in this crate:
//!
//!   1. `ChunkStore` — opaque byte blobs keyed by blake3 hash.
//!   2. `erasure` module — Reed-Solomon 10/14 encode/decode for the
//!      storage plugin (DIP-0012). Built on top of `ChunkStore`.

pub mod erasure;
pub mod slab;
pub mod storage;
pub mod tier;

pub use storage::{
    BlockEntry, DEFAULT_BLOCK_SIZE, MANIFEST_VERSION, MAX_BLOCK_SIZE, ObjectManifest, ShardEntry,
    Storage, block_size_for,
};
pub use tier::Tier;

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use c0mpute_proto::Hash;
use tokio::fs;
use tracing::{debug, instrument};

/// Free disk a store never writes into unless told otherwise: 20 GiB, or a
/// tenth of the disk when that is smaller (a 32 GB card keeps 3.2 GB).
/// `C0MPUTE_STORAGE_MIN_FREE_GB` sets it exactly (`0` turns the floor off).
///
/// Without a floor a node keeps accepting shards until the disk is full, and
/// on a shared box that takes down everything else on it (dev2, 2026-11-09:
/// four worker containers, each a default disk provider, filled `/` during
/// one large publish; Postgres and Redis on the same disk crashed).
pub const DEFAULT_MIN_FREE_BYTES: u64 = 20 * 1024 * 1024 * 1024;

/// The floor for a job's result: 2 GiB, never more than the store's own floor.
///
/// The 20 GiB floor keeps bulk data (sites, shards) from filling a disk. A
/// result is kilobytes to a few megabytes that a buyer is waiting for, and
/// refusing it threw the finished work away: with 13 GiB free, dev2 failed
/// every job it won and then stopped bidding for hours (2026-12-24).
pub const RESULT_MIN_FREE_BYTES: u64 = 2 * 1024 * 1024 * 1024;

/// The free space a disk of `total` bytes needs to take a job's result.
pub fn result_floor(total: u64) -> u64 {
    RESULT_MIN_FREE_BYTES.min(min_free_floor(total))
}

/// How long a free-space reading is trusted before the disk is asked again.
const FREE_SPACE_TTL: Duration = Duration::from_secs(5);

/// (free, total) bytes of the filesystem holding a path.
type FreeSpaceProbe = Arc<dyn Fn(&Path) -> (u64, u64) + Send + Sync>;

#[derive(Clone)]
pub struct ChunkStore {
    root: PathBuf,
    /// Writes that would leave less than this free are refused. 0 = no
    /// floor; `None` = the default (20 GiB or a tenth of the disk).
    min_free: Option<u64>,
    /// Writes are a job's result (see [`ChunkStore::for_job_results`]).
    result: bool,
    probe: FreeSpaceProbe,
    /// Last reading: when, and bytes free then minus what was written since.
    free_cache: Arc<Mutex<Option<(Instant, u64, u64)>>>,
    /// Chunks whose reads are being watched (see [`ChunkStore::watch_reads`]).
    watches: Arc<Mutex<Vec<(Hash, Arc<AtomicBool>)>>>,
    /// How many watches are open, so a read with none pays one atomic load.
    watching: Arc<AtomicUsize>,
    /// The slab engine, when this root uses it. New chunks go there; chunks
    /// already under `shards/` are still found.
    slab: Option<Arc<slab::SlabStore>>,
}

/// An open watch on reads of one chunk (see [`ChunkStore::watch_reads`]).
/// Dropping it ends the watch.
pub struct ReadWatch {
    seen: Arc<AtomicBool>,
    watches: Arc<Mutex<Vec<(Hash, Arc<AtomicBool>)>>>,
    watching: Arc<AtomicUsize>,
}

impl ReadWatch {
    /// Whether the chunk was read from this store since the watch opened.
    pub fn seen(&self) -> bool {
        self.seen.load(Ordering::Relaxed)
    }
}

impl Drop for ReadWatch {
    fn drop(&mut self) {
        let mut w = self.watches.lock().unwrap();
        if let Some(i) = w.iter().position(|(_, s)| Arc::ptr_eq(s, &self.seen)) {
            w.swap_remove(i);
            self.watching.fetch_sub(1, Ordering::Relaxed);
        }
    }
}

impl std::fmt::Debug for ChunkStore {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ChunkStore")
            .field("root", &self.root)
            .field("min_free", &self.min_free)
            .field("slab", &self.slab.is_some())
            .finish()
    }
}

/// (free, total) bytes of the filesystem holding `root`. `(u64::MAX,
/// u64::MAX)` when it cannot be read, so that never blocks writes.
///
/// On Unix this asks the kernel about that one path (`statvfs`, on the
/// nearest ancestor that exists). It used to list every disk, which stats
/// every mounted filesystem: when the caller is the thread serving a FUSE
/// mount (`c0mpute storage mount` storing a file) that includes the mount
/// itself, and the thread waited on its own answer forever.
pub fn free_space_at(root: &Path) -> (u64, u64) {
    #[cfg(unix)]
    {
        statvfs_at(root).unwrap_or((u64::MAX, u64::MAX))
    }
    #[cfg(not(unix))]
    {
        let root = std::fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
        let disks = sysinfo::Disks::new_with_refreshed_list();
        let mut best: Option<(usize, u64, u64)> = None;
        for disk in disks.list() {
            let mount = disk.mount_point();
            if root.starts_with(mount) {
                let depth = mount.components().count();
                if best.is_none_or(|(d, _, _)| depth > d) {
                    best = Some((depth, disk.available_space(), disk.total_space()));
                }
            }
        }
        best.map(|(_, free, total)| (free, total))
            .unwrap_or((u64::MAX, u64::MAX))
    }
}

/// `statvfs` of `root`, or of its nearest ancestor that exists (a root that
/// has not been created yet is on its parent's filesystem).
#[cfg(unix)]
fn statvfs_at(root: &Path) -> Option<(u64, u64)> {
    use std::os::unix::ffi::OsStrExt;
    let mut path = root;
    loop {
        let here = if path.as_os_str().is_empty() { Path::new(".") } else { path };
        if let Ok(c) = std::ffi::CString::new(here.as_os_str().as_bytes()) {
            let mut s = std::mem::MaybeUninit::<libc::statvfs>::zeroed();
            // SAFETY: `c` is a NUL-terminated path that outlives the call,
            // and `s` is writable memory of the size statvfs fills in.
            if unsafe { libc::statvfs(c.as_ptr(), s.as_mut_ptr()) } == 0 {
                // SAFETY: statvfs returned 0, so it initialised `s`.
                let s = unsafe { s.assume_init() };
                let unit = if s.f_frsize > 0 { s.f_frsize as u64 } else { s.f_bsize as u64 };
                return Some(((s.f_bavail as u64).saturating_mul(unit), (s.f_blocks as u64).saturating_mul(unit)));
            }
        }
        path = path.parent()?;
    }
}

/// The free-disk floor for a disk of `total` bytes: `C0MPUTE_STORAGE_MIN_FREE_GB`
/// when set (0: none), else [`DEFAULT_MIN_FREE_BYTES`] or a tenth of a small
/// disk. A store refuses writes that would go under it; the hosting role also
/// gives copies back when the disk falls under it for any other reason.
pub fn min_free_floor(total: u64) -> u64 {
    min_free_from_env().unwrap_or_else(|| DEFAULT_MIN_FREE_BYTES.min(total / 10))
}

/// Free space the node's own limits always leave on a disk: 20 GiB, whatever
/// its size (`C0MPUTE_STORAGE_MIN_FREE_GB` sets it). By default a node shares
/// everything above it; an operator who wants less sets `[disk] share_bytes`
/// (`c0mpute disk share 500GiB`). The storage cap a node gives itself and the
/// automatic hosting budget both stop here (Anthony 2026-12-07: "just
/// enforce 20gb free disk and share it all by default").
///
/// Up to 0.3.183 it was a fifth of the disk (20 to 200 GiB) and a node took
/// only part of the rest: that grew from a 460 GiB laptop running down to
/// 11 GiB free (2026-12-06, c0mpute#760), when nothing held the line at all.
/// The line is now this reserve, re-read at every start and admission.
pub fn auto_reserve(_total: u64) -> u64 {
    min_free_from_env().unwrap_or(DEFAULT_MIN_FREE_BYTES)
}

/// The storage cap a node gives itself when `[storage] cap_bytes` is not
/// set, from one reading of the disk: the `used` bytes already under
/// `shards/`, plus all the free space above the reserve ([`auto_reserve`]).
///
/// It is worked out once, when the storage API starts. A later start reads
/// the disk again, so however often a node restarts, storage it accepts on
/// its own never takes the disk under the reserve.
///
/// `hosting_max` is `[hosting] max_bytes` when the operator set one (0:
/// automatic). The store is shared, and an operator who said the node may
/// hold that much for the network has said so for this cap too: it is never
/// below it.
///
/// A disk that cannot be read (`total` 0 or `u64::MAX`) gets 10 GiB more.
pub fn default_cap(used: u64, free: u64, total: u64, hosting_max: u64) -> u64 {
    const GIB: u64 = 1024 * 1024 * 1024;
    let headroom = if total == 0 || total == u64::MAX || free == u64::MAX {
        10 * GIB
    } else {
        free.saturating_sub(auto_reserve(total))
    };
    used.saturating_add(headroom).max(hosting_max)
}

fn min_free_from_env() -> Option<u64> {
    std::env::var("C0MPUTE_STORAGE_MIN_FREE_GB")
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .map(|gb| gb.saturating_mul(1024 * 1024 * 1024))
}

impl ChunkStore {
    /// Open the store under `root`. It uses the slab engine when the root
    /// already has one or `C0MPUTE_STORAGE_ENGINE=slab` asks for it
    /// ([`slab::wanted`]); otherwise one file per chunk under `shards/`.
    pub async fn open(root: impl AsRef<Path>) -> Result<Self> {
        let engine = slab::wanted(root.as_ref()).then(slab::options_from_env);
        Self::open_with(root.as_ref(), engine).await
    }

    /// Open the store under `root` with the slab engine, whatever the
    /// environment says.
    pub async fn open_slab(root: impl AsRef<Path>, opts: slab::Options) -> Result<Self> {
        Self::open_with(root.as_ref(), Some(opts)).await
    }

    async fn open_with(root: &Path, engine: Option<slab::Options>) -> Result<Self> {
        let root = root.to_path_buf();
        fs::create_dir_all(root.join("shards"))
            .await
            .with_context(|| format!("create_dir_all {}", root.display()))?;
        let slab = match engine {
            Some(opts) => {
                let dir = root.join("slab");
                let store =
                    tokio::task::spawn_blocking(move || slab::SlabStore::open(&dir, opts))
                        .await
                        .context("slab open task panicked")??;
                Some(store)
            }
            None => None,
        };
        Ok(Self {
            slab,
            root,
            min_free: min_free_from_env(),
            result: false,
            probe: Arc::new(free_space_at),
            free_cache: Arc::new(Mutex::new(None)),
            watches: Arc::new(Mutex::new(Vec::new())),
            watching: Arc::new(AtomicUsize::new(0)),
        })
    }

    /// Watch reads of `hash` through this store (every clone of it) until
    /// the returned watch is dropped. Hosting opens one around a storage
    /// challenge: a peer that answers the challenge by fetching the same
    /// chunk from this node while it is being asked shows up as a read.
    pub fn watch_reads(&self, hash: &Hash) -> ReadWatch {
        let seen = Arc::new(AtomicBool::new(false));
        self.watches.lock().unwrap().push((*hash, seen.clone()));
        self.watching.fetch_add(1, Ordering::Relaxed);
        ReadWatch {
            seen,
            watches: self.watches.clone(),
            watching: self.watching.clone(),
        }
    }

    /// Tell open watches that `hash` is being read (found or not).
    fn note_read(&self, hash: &Hash) {
        if self.watching.load(Ordering::Relaxed) == 0 {
            return;
        }
        for (h, seen) in self.watches.lock().unwrap().iter() {
            if h == hash {
                seen.store(true, Ordering::Relaxed);
            }
        }
    }

    /// Set the free-disk floor in bytes (0 = none).
    pub fn with_min_free_bytes(mut self, bytes: u64) -> Self {
        self.min_free = Some(bytes);
        self
    }

    /// This store as a job's result is written to it: the same chunks, under
    /// the lower floor of [`RESULT_MIN_FREE_BYTES`].
    pub fn for_job_results(&self) -> Self {
        let mut s = self.clone();
        s.result = true;
        s
    }

    /// Replace how free space is measured (tests).
    pub fn with_free_space_probe(
        mut self,
        probe: impl Fn(&Path) -> (u64, u64) + Send + Sync + 'static,
    ) -> Self {
        self.probe = Arc::new(probe);
        *self.free_cache.lock().unwrap() = None;
        self
    }

    /// The floor in force for a disk of `total` bytes.
    fn floor_for(&self, total: u64) -> u64 {
        let floor = self.min_free.unwrap_or_else(|| DEFAULT_MIN_FREE_BYTES.min(total / 10));
        if self.result { floor.min(RESULT_MIN_FREE_BYTES) } else { floor }
    }

    /// Would a write of `incoming` bytes be accepted right now (the same
    /// test as every write makes), without reserving anything? For a caller
    /// that has to say in advance whether it can store what it is offered.
    pub fn has_room(&self, incoming: u64) -> bool {
        if self.min_free == Some(0) {
            return true;
        }
        let mut cache = self.free_cache.lock().unwrap();
        let (at, free, total) = match *cache {
            Some((at, free, total)) if at.elapsed() < FREE_SPACE_TTL => (at, free, total),
            _ => {
                let (free, total) = (self.probe)(&self.root);
                (Instant::now(), free, total)
            }
        };
        *cache = Some((at, free, total));
        free >= self.floor_for(total).saturating_add(incoming)
    }

    /// Refuse a write of `incoming` bytes that would take the disk under the
    /// floor. The reading is cached for a few seconds and decremented by each
    /// accepted write, so a burst of shards cannot slip past a stale number.
    fn reserve(&self, incoming: u64) -> Result<()> {
        if self.min_free == Some(0) {
            return Ok(());
        }
        let mut cache = self.free_cache.lock().unwrap();
        let (at, free, total) = match *cache {
            Some((at, free, total)) if at.elapsed() < FREE_SPACE_TTL => (at, free, total),
            _ => {
                let (free, total) = (self.probe)(&self.root);
                (Instant::now(), free, total)
            }
        };
        let floor = self.floor_for(total);
        if free < floor.saturating_add(incoming) {
            *cache = Some((at, free, total));
            bail!(
                "storage full: {} GiB free under {}, keeping {} GiB free (C0MPUTE_STORAGE_MIN_FREE_GB)",
                free / (1024 * 1024 * 1024),
                self.root.display(),
                floor / (1024 * 1024 * 1024)
            );
        }
        *cache = Some((at, free - incoming, total));
        Ok(())
    }

    fn chunk_path(&self, hash: &Hash) -> PathBuf {
        let hex = hash.to_hex();
        self.root
            .join("shards")
            .join(&hex[0..2])
            .join(&hex[2..4])
            .join(&hex)
    }

    /// Write bytes, reporting whether this call *created* the chunk (`true`)
    /// or found it already present (`false`).
    ///
    /// Callers that may need to undo a partial write must use this rather than
    /// [`ChunkStore::put`]: chunks are content-addressed and therefore shared
    /// between objects, so rolling back a write by deleting every hash it
    /// touched will happily delete chunks a *different, intact* object still
    /// depends on. Deleting only what you created is the difference between
    /// discarding junk and destroying someone else's data.
    pub async fn put_new(&self, bytes: &[u8]) -> Result<(Hash, bool)> {
        let hash = Hash::of(bytes);
        if self.has(&hash).await {
            return Ok((hash, false));
        }
        self.put(bytes).await?;
        Ok((hash, true))
    }

    /// Write bytes; the returned hash is computed and is the storage key.
    #[instrument(skip(self, bytes))]
    pub async fn put(&self, bytes: &[u8]) -> Result<Hash> {
        let hash = Hash::of(bytes);
        let path = self.chunk_path(&hash);
        if self.has(&hash).await {
            return Ok(hash);
        }
        self.reserve(bytes.len() as u64)?;
        if let Some(slab) = self.slab_writer() {
            let (key, owned) = (hash.0, bytes.to_vec());
            tokio::task::spawn_blocking(move || slab.put(key, &owned))
                .await
                .context("slab write task panicked")??;
            debug!(hash = %hash, bytes = bytes.len(), "stored chunk in the slab");
            return Ok(hash);
        }
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).await?;
        }
        // Write atomically via temp file in the same dir to keep the rename
        // crossfs-safe.
        let tmp = path.with_extension("tmp");
        fs::write(&tmp, bytes).await?;
        fs::rename(&tmp, &path).await?;
        debug!(hash = %hash, bytes = bytes.len(), "stored chunk");
        Ok(hash)
    }

    /// Move a file into the store without loading it into memory (a
    /// transcode output can be gigabytes). The file is hashed by streaming,
    /// then renamed into place (copied when the store is on another
    /// filesystem); `src` is consumed either way. The key is the same blake3
    /// hash [`ChunkStore::put`] gives the same bytes.
    pub async fn put_file(&self, src: &Path) -> Result<Hash> {
        let to_hash = src.to_path_buf();
        let hash = tokio::task::spawn_blocking(move || -> Result<Hash> {
            let mut file = std::fs::File::open(&to_hash)
                .with_context(|| format!("open {}", to_hash.display()))?;
            let mut hasher = blake3::Hasher::new();
            std::io::copy(&mut file, &mut hasher)
                .with_context(|| format!("hash {}", to_hash.display()))?;
            Ok(Hash(*hasher.finalize().as_bytes()))
        })
        .await
        .context("hash task panicked")??;
        if self.has(&hash).await {
            let _ = fs::remove_file(src).await;
            return Ok(hash);
        }
        let len = fs::metadata(src).await.map(|m| m.len()).unwrap_or(0);
        self.reserve(len)?;
        if let Some(slab) = self.slab_writer() {
            let (key, from) = (hash.0, src.to_path_buf());
            tokio::task::spawn_blocking(move || slab.put_file(key, &from))
                .await
                .context("slab write task panicked")??;
            debug!(hash = %hash, "stored file chunk in the slab");
            return Ok(hash);
        }
        let path = self.chunk_path(&hash);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).await?;
        }
        let tmp = path.with_extension("tmp");
        if fs::rename(src, &tmp).await.is_err() {
            fs::copy(src, &tmp)
                .await
                .with_context(|| format!("copy {} into the store", src.display()))?;
            let _ = fs::remove_file(src).await;
        }
        fs::rename(&tmp, &path).await?;
        debug!(hash = %hash, "stored file chunk");
        Ok(hash)
    }

    /// Read and verify the hash. Returns an error if the on-disk bytes don't
    /// match the requested hash — that means corruption or tampering.
    pub async fn get(&self, hash: &Hash) -> Result<Vec<u8>> {
        let bytes = self.read_unchecked(hash).await?;
        let actual = Hash::of(&bytes);
        if actual != *hash {
            bail!(
                "chunk integrity failure: requested {} but on-disk hashes to {}",
                hash,
                actual
            );
        }
        Ok(bytes)
    }

    pub async fn read_unchecked(&self, hash: &Hash) -> Result<Vec<u8>> {
        self.note_read(hash);
        if let Some(slab) = self.slab.clone() {
            let key = hash.0;
            let found = tokio::task::spawn_blocking(move || slab.get(&key))
                .await
                .context("slab read task panicked")?
                .with_context(|| format!("read chunk {}", hash))?;
            if let Some(bytes) = found {
                return Ok(bytes);
            }
        }
        let path = self.chunk_path(hash);
        fs::read(&path)
            .await
            .with_context(|| format!("read chunk {}", hash))
    }

    pub async fn has(&self, hash: &Hash) -> bool {
        if self.slab.as_ref().is_some_and(|s| s.has(&hash.0)) {
            return true;
        }
        fs::metadata(self.chunk_path(hash)).await.is_ok()
    }

    /// The slab engine when this process may write to it. A second process
    /// on the same root (the CLI beside a running worker) reads the slab but
    /// writes one file per chunk, which the worker reads too.
    fn slab_writer(&self) -> Option<Arc<slab::SlabStore>> {
        self.slab.clone().filter(|s| s.is_writer())
    }

    /// The slab engine this store uses, if any (scrub, usage, listing).
    pub fn slab(&self) -> Option<&Arc<slab::SlabStore>> {
        self.slab.as_ref()
    }

    /// Remove a chunk from a blocking context, wherever it is kept. `true`
    /// when there was one to remove.
    pub fn delete_blocking(&self, hash: &Hash) -> std::io::Result<bool> {
        let mut gone = false;
        if let Some(slab) = &self.slab {
            gone = slab
                .delete(&hash.0)
                .map_err(|e| std::io::Error::other(e.to_string()))?;
        }
        match std::fs::remove_file(self.chunk_path(hash)) {
            Ok(()) => Ok(true),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(gone),
            Err(e) => Err(e),
        }
    }

    pub async fn delete(&self, hash: &Hash) -> Result<()> {
        if let Some(slab) = self.slab.clone() {
            let key = hash.0;
            tokio::task::spawn_blocking(move || slab.delete(&key))
                .await
                .context("slab delete task panicked")??;
        }
        let path = self.chunk_path(hash);
        if fs::metadata(&path).await.is_ok() {
            fs::remove_file(&path).await?;
        }
        Ok(())
    }

    /// Size and age (since it was last written) of a chunk on disk, or
    /// `None` when it is not here. A sweep uses the age to leave alone
    /// anything written recently.
    pub async fn stat(&self, hash: &Hash) -> Option<(u64, Duration)> {
        if let Some((len, written)) = self.slab.as_ref().and_then(|s| s.stat(&hash.0)) {
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(written);
            return Some((len, Duration::from_secs(now.saturating_sub(written))));
        }
        let md = fs::metadata(self.chunk_path(hash)).await.ok()?;
        let age = md
            .modified()
            .ok()
            .and_then(|t| t.elapsed().ok())
            .unwrap_or(Duration::ZERO);
        Some((md.len(), age))
    }

    pub fn root(&self) -> &Path {
        &self.root
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn free_space_is_read_from_the_path_itself() {
        let dir = std::env::temp_dir().join(format!("c0mpute-free-space-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let (free, total) = free_space_at(&dir);
        assert!(total > 0 && total != u64::MAX && free <= total, "free {free} total {total}");
        // A root that does not exist yet is on its parent's filesystem.
        let (_, later) = free_space_at(&dir.join("not/made/yet"));
        assert_eq!(later, total);
        // A relative path that does not exist still answers.
        assert!(free_space_at(Path::new("relative-and-missing")).1 != u64::MAX);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_reserve_is_20_gib_on_every_disk() {
        const G: u64 = 1 << 30;
        assert_eq!(auto_reserve(40 * G), 20 * G);
        assert_eq!(auto_reserve(460 * G), 20 * G);
        assert_eq!(auto_reserve(4000 * G), 20 * G);
    }

    #[test]
    fn a_node_shares_everything_above_the_reserve() {
        const G: u64 = 1 << 30;
        // A 460 GiB laptop with 128 GiB free and nothing held: all but the
        // 20 GiB reserve.
        assert_eq!(default_cap(0, 128 * G, 460 * G, 0), 108 * G);
        // The same laptop two days into c0mpute#760: 117 GiB held, 11 GiB
        // free. Under the reserve: nothing more is taken.
        assert_eq!(default_cap(117 * G, 11 * G, 460 * G, 0), 117 * G);
        // A big disk: what is held plus everything free above 20 GiB.
        assert_eq!(default_cap(50 * G, 7000 * G, 12000 * G, 0), 7030 * G);
        // The operator's hosting budget stands for storage too.
        assert_eq!(default_cap(905 * G, 181 * G, 3700 * G, 2900 * G), 2900 * G);
        // A disk that cannot be read.
        assert_eq!(default_cap(3 * G, u64::MAX, u64::MAX, 0), 13 * G);
        assert_eq!(default_cap(0, 0, 0, 0), 10 * G);
    }

    #[tokio::test]
    async fn a_slab_store_does_everything_a_file_store_does() {
        let dir = tempdir();
        let store = ChunkStore::open_slab(&dir, slab::Options::default())
            .await
            .unwrap();
        let h = store.put(b"hello slab").await.unwrap();
        assert!(store.has(&h).await);
        assert_eq!(store.get(&h).await.unwrap(), b"hello slab");
        assert_eq!(store.put_new(b"hello slab").await.unwrap(), (h, false));
        assert_eq!(store.stat(&h).await.unwrap().0, 10);
        // Nothing was written as a file of its own.
        assert!(!store.chunk_path(&h).exists());
        assert_eq!(store.slab().unwrap().len(), 1);

        let src = dir.join("upload.bin");
        std::fs::write(&src, vec![5u8; 300_000]).unwrap();
        let f = store.put_file(&src).await.unwrap();
        assert!(!src.exists());
        assert_eq!(store.get(&f).await.unwrap(), vec![5u8; 300_000]);

        let watch = store.watch_reads(&h);
        store.clone().get(&h).await.unwrap();
        assert!(watch.seen());

        store.delete(&h).await.unwrap();
        assert!(!store.has(&h).await);
        assert!(store.get(&h).await.is_err());
        assert!(store.delete_blocking(&f).unwrap());
        assert!(!store.delete_blocking(&f).unwrap());
    }

    #[tokio::test]
    async fn switching_to_the_slab_keeps_chunks_written_as_files() {
        let dir = tempdir();
        let old = {
            let store = ChunkStore::open(&dir).await.unwrap();
            assert!(store.slab().is_none());
            store.put(b"written before the switch").await.unwrap()
        };
        let new = {
            let store = ChunkStore::open_slab(&dir, slab::Options::default())
                .await
                .unwrap();
            assert_eq!(store.get(&old).await.unwrap(), b"written before the switch");
            // Already here as a file: not copied into the slab.
            store.put(b"written before the switch").await.unwrap();
            assert_eq!(store.slab().unwrap().len(), 0);
            store.put(b"written after").await.unwrap()
        };
        // A root that has a slab keeps using it, with nothing set.
        let store = ChunkStore::open(&dir).await.unwrap();
        assert!(store.slab().is_some());
        assert_eq!(store.get(&new).await.unwrap(), b"written after");
        assert_eq!(store.get(&old).await.unwrap(), b"written before the switch");
        store.delete(&old).await.unwrap();
        assert!(!store.has(&old).await);
    }

    #[tokio::test]
    async fn the_floor_holds_for_a_slab_store_too() {
        let dir = tempdir();
        let store = ChunkStore::open_slab(&dir, slab::Options::default())
            .await
            .unwrap()
            .with_min_free_bytes(1 << 30)
            .with_free_space_probe(|_| (1 << 20, 100 << 30));
        let err = store.put(b"no room").await.unwrap_err().to_string();
        assert!(err.contains("storage full"), "{err}");
    }

    #[tokio::test]
    async fn a_job_result_is_kept_under_the_bulk_floor_but_not_on_a_full_disk() {
        let dir = tempdir();
        let at = |free_gib: u64| {
            let dir = dir.clone();
            async move { ChunkStore::open(&dir).await.unwrap().with_min_free_bytes(20 << 30).with_free_space_probe(move |_| (free_gib << 30, 1800 << 30)) }
        };
        // 13 GiB free, as dev2 had: no shard, but the result a buyer waits for.
        let store = at(13).await;
        assert!(store.put(b"a shard").await.is_err());
        let h = store.for_job_results().put(b"a result").await.unwrap();
        assert_eq!(store.get(&h).await.unwrap(), b"a result");
        // 1 GiB free: nothing more goes on that disk.
        assert!(at(1).await.for_job_results().put(b"another").await.is_err());
        // An operator's lower floor is not raised.
        assert_eq!(result_floor(8 << 30), (8 << 30) / 10);
        assert_eq!(result_floor(1800 << 30), RESULT_MIN_FREE_BYTES);
    }

    #[tokio::test]
    async fn put_get_roundtrip() {
        let dir = tempdir();
        let store = ChunkStore::open(&dir).await.unwrap();
        let h = store.put(b"hello world").await.unwrap();
        assert!(store.has(&h).await);
        let bytes = store.get(&h).await.unwrap();
        assert_eq!(bytes, b"hello world");
    }

    #[tokio::test]
    async fn a_read_watch_sees_reads_of_its_chunk_through_any_clone() {
        let dir = tempdir();
        let store = ChunkStore::open(&dir).await.unwrap();
        let a = store.put(b"watched").await.unwrap();
        let b = store.put(b"other").await.unwrap();
        let watch = store.watch_reads(&a);
        store.get(&b).await.unwrap();
        assert!(store.has(&a).await);
        assert!(!watch.seen(), "another chunk, or a presence check, is not a read");
        store.clone().get(&a).await.unwrap();
        assert!(watch.seen());
        // A read of a chunk that is not here counts too: the asker wanted it.
        let missing = Hash::of(b"missing");
        let w2 = store.watch_reads(&missing);
        assert!(store.get(&missing).await.is_err());
        assert!(w2.seen());
        drop(watch);
        drop(w2);
        assert_eq!(store.watching.load(Ordering::Relaxed), 0);
        assert!(store.watches.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn refuses_writes_that_would_cross_the_free_disk_floor() {
        let dir = tempdir();
        let store = ChunkStore::open(&dir)
            .await
            .unwrap()
            .with_min_free_bytes(1_000)
            .with_free_space_probe(|_| (1_005, 1_000_000));
        // 5 bytes fit above the floor...
        store.put(b"12345").await.unwrap();
        // ...the next 5 do not: the cached reading was decremented.
        let err = store.put(b"67890").await.unwrap_err();
        assert!(err.to_string().contains("storage full"), "{err}");
        // A chunk already on disk is not a new write and still succeeds.
        store.put(b"12345").await.unwrap();
    }

    #[tokio::test]
    async fn no_floor_when_set_to_zero() {
        let dir = tempdir();
        let store = ChunkStore::open(&dir)
            .await
            .unwrap()
            .with_min_free_bytes(0)
            .with_free_space_probe(|_| (0, 1_000_000));
        store.put(b"hello").await.unwrap();
    }

    #[tokio::test]
    async fn default_floor_is_a_tenth_of_a_small_disk() {
        let dir = tempdir();
        // 32 GB disk: the floor is 3.2 GB, not 20 GiB.
        let store = ChunkStore::open(&dir)
            .await
            .unwrap()
            .with_free_space_probe(|_| (4_000_000_000, 32_000_000_000));
        let store = ChunkStore { min_free: None, ..store };
        store.put(b"fits").await.unwrap();
        let store = store.with_free_space_probe(|_| (3_000_000_000, 32_000_000_000));
        assert!(store.put(b"no room").await.is_err());
    }

    #[tokio::test]
    async fn get_detects_corruption() {
        let dir = tempdir();
        let store = ChunkStore::open(&dir).await.unwrap();
        let h = store.put(b"hello world").await.unwrap();

        // Tamper with the file directly.
        let path = store.chunk_path(&h);
        tokio::fs::write(&path, b"goodbye world").await.unwrap();

        let err = store.get(&h).await.unwrap_err();
        assert!(err.to_string().contains("integrity"));
    }

    #[tokio::test]
    async fn put_file_moves_the_file_under_the_same_key_as_put() {
        let dir = tempdir();
        let store = ChunkStore::open(dir.join("store")).await.unwrap();
        let src = dir.join("output.mp4");
        let body: Vec<u8> = (0..300_000u32).map(|i| (i % 251) as u8).collect();
        tokio::fs::write(&src, &body).await.unwrap();

        let h = store.put_file(&src).await.unwrap();
        assert_eq!(h, Hash::of(&body), "same key as put()");
        assert_eq!(store.get(&h).await.unwrap(), body);
        assert!(!src.exists(), "source consumed");

        // Storing the same bytes again is a no-op that still consumes src.
        tokio::fs::write(&src, &body).await.unwrap();
        assert_eq!(store.put_file(&src).await.unwrap(), h);
        assert!(!src.exists());
    }

    fn tempdir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("c0mpute-store-test-{}", uuid_like_suffix()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn uuid_like_suffix() -> String {
        // Tests don't need real UUIDs; nanos are unique enough and avoid a
        // dev-dependency.
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
            .to_string()
    }
}
