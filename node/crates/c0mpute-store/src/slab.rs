//! Slab engine: content-addressed chunks packed into a few large files
//! inside one ordinary directory (DIP-0059).
//!
//! Nothing here needs a formatted disk, a partition, a mount, root, or a
//! kernel module. Everything lives under `<root>/slab/` on whatever
//! filesystem the machine already has, and deleting that directory removes
//! it completely.
//!
//! Layout:
//!
//!   - `c<class>-<file>.slab`: slots of one size class, back to back. A file
//!     grows as slots are used and is cut back or removed as they are freed.
//!   - `big/<hash>`: a chunk too large for the biggest class, as its own file.
//!   - `index.log`: an append-only journal of "stored" and "deleted" records.
//!     It is the commit point: a chunk exists once its record is in the
//!     journal, and replaying the journal rebuilds the whole index.
//!   - `LOCK`: held by the one process allowed to write.
//!
//! Crash safety: a chunk's bytes are written (and synced) into a free slot
//! first, then its record is appended (and synced). A crash before the
//! record leaves a slot nobody refers to, which is simply free again. A
//! delete appends its record before the slot is handed out again. Chunks are
//! immutable, so there is never an in-place update to tear.
//!
//! One process writes; others that open the same directory become read-only
//! followers that re-read the journal when it changes (the CLI next to a
//! running worker). Within a process every open of a directory shares one
//! instance.

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufReader, BufWriter, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, OnceLock, RwLock, Weak};
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, bail};
use tracing::warn;

/// A chunk's key: the blake3 hash of its bytes.
pub type Key = [u8; 32];

const MAGIC: &[u8; 16] = b"c0mpute-slab-v1\n";
const REC: usize = 64;
const TAG_PUT: u8 = 1;
const TAG_DEL: u8 = 2;
/// The class of a chunk kept as its own file under `big/`.
const BIG: u8 = 255;
/// A slab file holds about this many bytes of slots.
const FILE_TARGET: u64 = 64 * 1024 * 1024;
/// Open slab files kept for reuse. Small on purpose: a node is a guest and
/// must not use up the process's file descriptors.
const MAX_HANDLES: usize = 64;

/// Slot sizes, ascending: quarter steps between powers of two from 1 KiB to
/// 4 MiB, so a chunk wastes at most a fifth of its slot. 1 MiB and 4 MiB
/// (the sizes c0mpute cuts files into) fit exactly.
fn class_sizes() -> &'static [u64] {
    static SIZES: OnceLock<Vec<u64>> = OnceLock::new();
    SIZES.get_or_init(|| {
        let mut v = Vec::new();
        for n in 10..=21u32 {
            for q in 4..8u64 {
                v.push((q << n) / 4);
            }
        }
        v.push(4 << 20);
        v
    })
}

/// The smallest class that holds `len` bytes, or `None` for a big chunk.
fn class_for(len: u64) -> Option<u8> {
    let sizes = class_sizes();
    let i = sizes.partition_point(|&s| s < len);
    (i < sizes.len()).then_some(i as u8)
}

fn slot_size(class: u8) -> u64 {
    class_sizes()[class as usize]
}

fn slots_per_file(class: u8) -> u32 {
    (FILE_TARGET / slot_size(class)).clamp(16, 65536) as u32
}

#[cfg(unix)]
fn write_at(f: &File, buf: &[u8], off: u64) -> io::Result<()> {
    use std::os::unix::fs::FileExt;
    f.write_all_at(buf, off)
}

#[cfg(unix)]
fn read_at(f: &File, buf: &mut [u8], off: u64) -> io::Result<()> {
    use std::os::unix::fs::FileExt;
    f.read_exact_at(buf, off)
}

#[cfg(windows)]
fn write_at(f: &File, buf: &[u8], off: u64) -> io::Result<()> {
    use std::os::windows::fs::FileExt;
    let mut done = 0;
    while done < buf.len() {
        let n = f.seek_write(&buf[done..], off + done as u64)?;
        if n == 0 {
            return Err(io::Error::new(io::ErrorKind::WriteZero, "slab write"));
        }
        done += n;
    }
    Ok(())
}

#[cfg(windows)]
fn read_at(f: &File, buf: &mut [u8], off: u64) -> io::Result<()> {
    use std::os::windows::fs::FileExt;
    let mut done = 0;
    while done < buf.len() {
        let n = f.seek_read(&mut buf[done..], off + done as u64)?;
        if n == 0 {
            return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "slab read"));
        }
        done += n;
    }
    Ok(())
}

/// Make a rename or a new file in `dir` durable. A no-op where directories
/// cannot be synced.
fn sync_dir(dir: &Path) {
    #[cfg(unix)]
    {
        if let Ok(d) = File::open(dir) {
            let _ = d.sync_all();
        }
    }
    #[cfg(not(unix))]
    {
        let _ = dir;
    }
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Where one chunk is.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Entry {
    class: u8,
    file: u32,
    slot: u32,
    len: u64,
    written: u64,
}

fn encode(tag: u8, key: &Key, e: &Entry) -> [u8; REC] {
    let mut r = [0u8; REC];
    r[0] = tag;
    r[1] = e.class;
    r[2..6].copy_from_slice(&e.file.to_le_bytes());
    r[6..10].copy_from_slice(&e.slot.to_le_bytes());
    r[10..18].copy_from_slice(&e.len.to_le_bytes());
    r[18..26].copy_from_slice(&e.written.to_le_bytes());
    r[26..58].copy_from_slice(key);
    let check = blake3::hash(&r[..58]);
    r[58..64].copy_from_slice(&check.as_bytes()[..6]);
    r
}

fn decode(r: &[u8; REC]) -> Option<(u8, Key, Entry)> {
    let check = blake3::hash(&r[..58]);
    if r[58..64] != check.as_bytes()[..6] {
        return None;
    }
    let tag = r[0];
    if tag != TAG_PUT && tag != TAG_DEL {
        return None;
    }
    let mut key = [0u8; 32];
    key.copy_from_slice(&r[26..58]);
    let e = Entry {
        class: r[1],
        file: u32::from_le_bytes(r[2..6].try_into().ok()?),
        slot: u32::from_le_bytes(r[6..10].try_into().ok()?),
        len: u64::from_le_bytes(r[10..18].try_into().ok()?),
        written: u64::from_le_bytes(r[18..26].try_into().ok()?),
    };
    Some((tag, key, e))
}

/// What a journal says is stored, how many records it has, and how many of
/// its bytes are good (a torn last record is not).
fn replay(path: &Path) -> Result<(HashMap<Key, Entry>, u64, u64)> {
    let mut index = HashMap::new();
    let file = match File::open(path) {
        Ok(f) => f,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok((index, 0, 0)),
        Err(e) => return Err(e).with_context(|| format!("open {}", path.display())),
    };
    let total = file.metadata()?.len();
    if total < MAGIC.len() as u64 {
        // Cut off while the header was being written: nothing was stored.
        return Ok((index, 0, 0));
    }
    let mut r = BufReader::with_capacity(1 << 20, file);
    let mut magic = [0u8; 16];
    r.read_exact(&mut magic)?;
    if &magic != MAGIC {
        bail!("{} is not a c0mpute slab index", path.display());
    }
    let mut good = MAGIC.len() as u64;
    let mut records = 0u64;
    let mut rec = [0u8; REC];
    while good + REC as u64 <= total {
        if r.read_exact(&mut rec).is_err() {
            break;
        }
        let Some((tag, key, e)) = decode(&rec) else {
            break;
        };
        if tag == TAG_PUT {
            index.insert(key, e);
        } else {
            index.remove(&key);
        }
        good += REC as u64;
        records += 1;
    }
    Ok((index, records, good))
}

#[derive(Default)]
struct Bitmap {
    bits: Vec<u64>,
    used: u32,
}

impl Bitmap {
    fn get(&self, i: u32) -> bool {
        self.bits
            .get((i / 64) as usize)
            .is_some_and(|w| w & (1 << (i % 64)) != 0)
    }

    /// Mark a slot used. `false` when it already was.
    fn set(&mut self, i: u32) -> bool {
        let w = (i / 64) as usize;
        if self.bits.len() <= w {
            self.bits.resize(w + 1, 0);
        }
        if self.bits[w] & (1 << (i % 64)) != 0 {
            return false;
        }
        self.bits[w] |= 1 << (i % 64);
        self.used += 1;
        true
    }

    fn clear(&mut self, i: u32) {
        let w = (i / 64) as usize;
        if self.get(i) {
            self.bits[w] &= !(1 << (i % 64));
            self.used -= 1;
        }
    }

    fn first_free(&self, limit: u32) -> Option<u32> {
        for (w, word) in self.bits.iter().enumerate() {
            if *word != u64::MAX {
                let i = w as u32 * 64 + word.trailing_ones();
                return (i < limit).then_some(i);
            }
        }
        let i = self.bits.len() as u32 * 64;
        (i < limit).then_some(i)
    }

    fn highest(&self) -> Option<u32> {
        for (w, word) in self.bits.iter().enumerate().rev() {
            if *word != 0 {
                return Some(w as u32 * 64 + 63 - word.leading_zeros());
            }
        }
        None
    }
}

#[derive(Default)]
struct Class {
    files: BTreeMap<u32, Bitmap>,
    /// Files with at least one free slot.
    open: BTreeSet<u32>,
}

struct State {
    index: HashMap<Key, Entry>,
    classes: Vec<Class>,
    handles: HashMap<(u8, u32), Arc<File>>,
    journal: Option<File>,
    /// Good bytes in the journal.
    journal_len: u64,
    records: u64,
    /// Bytes of disk the store has claimed: whole slots plus big chunks.
    used: u64,
    /// Keys being written right now.
    pending: HashSet<Key>,
    /// A follower's last sighting of the journal: (length, modified).
    seen: Option<(u64, Option<SystemTime>)>,
}

impl State {
    fn empty() -> Self {
        Self {
            index: HashMap::new(),
            classes: (0..class_sizes().len()).map(|_| Class::default()).collect(),
            handles: HashMap::new(),
            journal: None,
            journal_len: 0,
            records: 0,
            used: 0,
            pending: HashSet::new(),
            seen: None,
        }
    }

    /// Claim a free slot of `class`: (file, slot).
    fn alloc(&mut self, class: u8) -> (u32, u32) {
        let per = slots_per_file(class);
        let c = &mut self.classes[class as usize];
        while let Some(&file) = c.open.iter().next() {
            let free = c.files.get(&file).and_then(|b| b.first_free(per));
            match free {
                Some(slot) => {
                    let b = c.files.get_mut(&file).expect("open file has a bitmap");
                    b.set(slot);
                    if b.used >= per {
                        c.open.remove(&file);
                    }
                    return (file, slot);
                }
                None => {
                    c.open.remove(&file);
                }
            }
        }
        // Every file is full: the lowest unused number starts a new one.
        let mut file = 0u32;
        for &f in c.files.keys() {
            if f != file {
                break;
            }
            file += 1;
        }
        let mut b = Bitmap::default();
        b.set(0);
        c.files.insert(file, b);
        if per > 1 {
            c.open.insert(file);
        }
        (file, 0)
    }

    /// Give a slot back. Returns the file's new length in slots (0: no slot
    /// is in use and the file can go).
    fn release(&mut self, class: u8, file: u32, slot: u32) -> u32 {
        let c = &mut self.classes[class as usize];
        let Some(b) = c.files.get_mut(&file) else {
            return 0;
        };
        b.clear(slot);
        match b.highest() {
            Some(h) => {
                c.open.insert(file);
                h + 1
            }
            None => {
                c.files.remove(&file);
                c.open.remove(&file);
                0
            }
        }
    }
}

/// How a store is opened.
#[derive(Clone, Copy, Debug)]
pub struct Options {
    /// Refuse writes that would take the store over this many bytes on disk.
    pub cap_bytes: Option<u64>,
    /// Sync a chunk and its journal record before a write returns. Off, a
    /// power cut can lose the last writes (never older data: a chunk whose
    /// bytes did not reach the disk fails its hash check and is dropped).
    pub durable: bool,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            cap_bytes: None,
            durable: true,
        }
    }
}

/// What a scrub found.
#[derive(Debug, Default)]
pub struct ScrubReport {
    pub checked: u64,
    /// Chunks whose bytes no longer match their hash. A writer has already
    /// dropped them, so the next repair fetches them again.
    pub corrupt: Vec<Key>,
}

pub struct SlabStore {
    dir: PathBuf,
    writer: bool,
    opts: Options,
    state: Mutex<State>,
    wrote: Condvar,
    /// Readers hold it shared while they read a slot; a delete takes it
    /// alone before the slot can be handed out again.
    gate: RwLock<()>,
    _lock: Option<File>,
}

impl std::fmt::Debug for SlabStore {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SlabStore")
            .field("dir", &self.dir)
            .field("writer", &self.writer)
            .finish()
    }
}

fn registry() -> &'static Mutex<HashMap<PathBuf, Weak<SlabStore>>> {
    static REG: OnceLock<Mutex<HashMap<PathBuf, Weak<SlabStore>>>> = OnceLock::new();
    REG.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Whether the store under `root` should use the slab engine: it already
/// does, or `C0MPUTE_STORAGE_ENGINE=slab` asks for it.
pub fn wanted(root: &Path) -> bool {
    root.join("slab").join("index.log").exists()
        || std::env::var("C0MPUTE_STORAGE_ENGINE").is_ok_and(|v| v.trim() == "slab")
}

/// Options from the environment: `C0MPUTE_SLAB_CAP_GB` (a size cap) and
/// `C0MPUTE_SLAB_SYNC=0` (do not sync every write).
pub fn options_from_env() -> Options {
    Options {
        cap_bytes: std::env::var("C0MPUTE_SLAB_CAP_GB")
            .ok()
            .and_then(|v| v.trim().parse::<u64>().ok())
            .filter(|gb| *gb > 0)
            .map(|gb| gb.saturating_mul(1 << 30)),
        durable: !std::env::var("C0MPUTE_SLAB_SYNC").is_ok_and(|v| v.trim() == "0"),
    }
}

impl SlabStore {
    /// Open (or create) the store in `dir`. The first process to open a
    /// directory writes to it; any other gets a read-only follower. Opening
    /// a directory this process already has open returns the same store.
    pub fn open(dir: &Path, opts: Options) -> Result<Arc<Self>> {
        fs::create_dir_all(dir.join("big"))
            .with_context(|| format!("create {}", dir.display()))?;
        let dir = fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());
        let mut reg = registry().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(open) = reg.get(&dir).and_then(Weak::upgrade) {
            return Ok(open);
        }
        let lock = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(dir.join("LOCK"))
            .with_context(|| format!("open {}", dir.join("LOCK").display()))?;
        let writer = lock.try_lock().is_ok();
        let state = if writer {
            Self::load_writer(&dir, opts)?
        } else {
            let mut st = State::empty();
            Self::reload(&dir, &mut st)?;
            st
        };
        let store = Arc::new(Self {
            dir: dir.clone(),
            writer,
            opts,
            state: Mutex::new(state),
            wrote: Condvar::new(),
            gate: RwLock::new(()),
            _lock: writer.then_some(lock),
        });
        reg.retain(|_, w| w.strong_count() > 0);
        reg.insert(dir, Arc::downgrade(&store));
        Ok(store)
    }

    fn journal_path(dir: &Path) -> PathBuf {
        dir.join("index.log")
    }

    fn slab_path(dir: &Path, class: u8, file: u32) -> PathBuf {
        dir.join(format!("c{class:02}-{file:06}.slab"))
    }

    fn big_path(dir: &Path, key: &Key) -> PathBuf {
        dir.join("big").join(hex::encode(key))
    }

    /// A follower's view: whatever the journal says right now.
    fn reload(dir: &Path, st: &mut State) -> Result<()> {
        let path = Self::journal_path(dir);
        let (index, records, good) = replay(&path)?;
        st.index = index;
        st.records = records;
        st.journal_len = good;
        st.handles.clear();
        st.seen = fs::metadata(&path)
            .ok()
            .map(|m| (m.len(), m.modified().ok()));
        Ok(())
    }

    /// Re-read the journal if the writer has changed it since last time.
    fn refresh(&self, st: &mut State) {
        let now = fs::metadata(Self::journal_path(&self.dir))
            .ok()
            .map(|m| (m.len(), m.modified().ok()));
        if now != st.seen
            && let Err(e) = Self::reload(&self.dir, st)
        {
            warn!(err = %e, "could not re-read the slab index");
        }
    }

    fn load_writer(dir: &Path, opts: Options) -> Result<State> {
        let path = Self::journal_path(dir);
        let _ = fs::remove_file(dir.join("index.log.tmp"));
        let (index, records, good) = replay(&path)?;
        let mut journal = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(&path)
            .with_context(|| format!("open {}", path.display()))?;
        let mut journal_len = good;
        if good == 0 {
            journal.set_len(0)?;
            journal.seek(SeekFrom::Start(0))?;
            journal.write_all(MAGIC)?;
            journal.sync_all()?;
            sync_dir(dir);
            journal_len = MAGIC.len() as u64;
        } else if journal.metadata()?.len() != good {
            // A torn last record from a crash: cut it off.
            journal.set_len(good)?;
            journal.sync_all()?;
        }
        journal.seek(SeekFrom::Start(journal_len))?;

        let mut st = State::empty();
        st.journal = Some(journal);
        st.journal_len = journal_len;
        st.records = records;

        // Keep only records whose bytes can be there: a slab file long
        // enough to hold the slot's chunk, a big file of the right size.
        let mut lens: HashMap<(u8, u32), u64> = HashMap::new();
        let mut dropped = Vec::new();
        let classes = class_sizes().len();
        let mut keys: Vec<Key> = index.keys().copied().collect();
        keys.sort_unstable();
        for key in keys {
            let e = index[&key];
            let ok = if e.class == BIG {
                fs::metadata(Self::big_path(dir, &key)).is_ok_and(|m| m.len() == e.len)
            } else if (e.class as usize) < classes
                && e.slot < slots_per_file(e.class)
                && e.len <= slot_size(e.class)
            {
                let have = *lens.entry((e.class, e.file)).or_insert_with(|| {
                    fs::metadata(Self::slab_path(dir, e.class, e.file))
                        .map(|m| m.len())
                        .unwrap_or(0)
                });
                have >= e.slot as u64 * slot_size(e.class) + e.len
                    && st.classes[e.class as usize]
                        .files
                        .entry(e.file)
                        .or_default()
                        .set(e.slot)
            } else {
                false
            };
            if ok {
                st.used += if e.class == BIG { e.len } else { slot_size(e.class) };
                st.index.insert(key, e);
            } else {
                dropped.push((key, e));
            }
        }
        for (class, c) in st.classes.iter_mut().enumerate() {
            let per = slots_per_file(class as u8);
            c.files.retain(|_, b| b.used > 0);
            c.open = c
                .files
                .iter()
                .filter(|(_, b)| b.used < per)
                .map(|(f, _)| *f)
                .collect();
        }
        if !dropped.is_empty() {
            warn!(
                chunks = dropped.len(),
                "slab index named chunks whose bytes are gone; dropping them"
            );
            for (key, e) in &dropped {
                Self::append(&mut st, &encode(TAG_DEL, key, e), false)?;
            }
            if let Some(j) = st.journal.as_ref() {
                j.sync_data()?;
            }
        }

        // Files nothing refers to are leftovers of an interrupted write.
        if let Ok(rd) = fs::read_dir(dir) {
            for entry in rd.flatten() {
                let name = entry.file_name().to_string_lossy().into_owned();
                let Some(stem) = name.strip_suffix(".slab") else {
                    continue;
                };
                let known = stem
                    .strip_prefix('c')
                    .and_then(|s| s.split_once('-'))
                    .and_then(|(c, f)| Some((c.parse::<u8>().ok()?, f.parse::<u32>().ok()?)))
                    .is_some_and(|(c, f)| {
                        st.classes
                            .get(c as usize)
                            .is_some_and(|cl| cl.files.contains_key(&f))
                    });
                if !known {
                    let _ = fs::remove_file(entry.path());
                }
            }
        }
        if let Ok(rd) = fs::read_dir(dir.join("big")) {
            for entry in rd.flatten() {
                let name = entry.file_name().to_string_lossy().into_owned();
                let mut key = [0u8; 32];
                let known = hex::decode_to_slice(&name, &mut key).is_ok()
                    && st.index.get(&key).is_some_and(|e| e.class == BIG);
                if !known {
                    let _ = fs::remove_file(entry.path());
                }
            }
        }
        let _ = opts;
        Ok(st)
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Append one record. On failure the journal is cut back to its last
    /// good length, so a half-written record never hides later ones.
    fn append(st: &mut State, rec: &[u8; REC], sync: bool) -> Result<()> {
        let len = st.journal_len;
        let Some(j) = st.journal.as_mut() else {
            bail!("slab store is read-only in this process");
        };
        let done = j
            .write_all(rec)
            .and_then(|()| if sync { j.sync_data() } else { Ok(()) });
        if let Err(e) = done {
            let _ = j.set_len(len);
            let _ = j.seek(SeekFrom::Start(len));
            return Err(e).context("append to the slab index");
        }
        st.journal_len += REC as u64;
        st.records += 1;
        Ok(())
    }

    fn handle(&self, st: &mut State, class: u8, file: u32, create: bool) -> io::Result<Arc<File>> {
        if let Some(h) = st.handles.get(&(class, file)) {
            return Ok(h.clone());
        }
        if st.handles.len() >= MAX_HANDLES {
            st.handles.clear();
        }
        let path = Self::slab_path(&self.dir, class, file);
        let existed = path.exists();
        let f = OpenOptions::new()
            .read(true)
            .write(self.writer)
            .create(self.writer && create)
            .truncate(false)
            .open(&path)?;
        if !existed && self.opts.durable {
            sync_dir(&self.dir);
        }
        let h = Arc::new(f);
        st.handles.insert((class, file), h.clone());
        Ok(h)
    }

    /// Whether this process may write to the store.
    pub fn is_writer(&self) -> bool {
        self.writer
    }

    /// Store `bytes` under `key` (their blake3 hash; the caller computes
    /// it). `true` when this call stored them, `false` when they were here.
    pub fn put(&self, key: Key, bytes: &[u8]) -> Result<bool> {
        if !self.writer {
            bail!("slab store is read-only in this process");
        }
        let len = bytes.len() as u64;
        let class = class_for(len);
        let charge = class.map(slot_size).unwrap_or(len);
        let mut st = self.lock();
        loop {
            if st.index.contains_key(&key) {
                return Ok(false);
            }
            if !st.pending.contains(&key) {
                break;
            }
            st = self.wrote.wait(st).unwrap_or_else(|e| e.into_inner());
        }
        if let Some(cap) = self.opts.cap_bytes
            && st.used.saturating_add(charge) > cap
        {
            bail!(
                "storage full: the slab store is capped at {} MiB (C0MPUTE_SLAB_CAP_GB)",
                cap >> 20
            );
        }
        let place = class.map(|c| {
            let (file, slot) = st.alloc(c);
            (c, file, slot)
        });
        st.pending.insert(key);
        st.used += charge;
        drop(st);

        let entry = Entry {
            class: place.map(|p| p.0).unwrap_or(BIG),
            file: place.map(|p| p.1).unwrap_or(0),
            slot: place.map(|p| p.2).unwrap_or(0),
            len,
            written: now_secs(),
        };
        let wrote = self.write_bytes(&key, &entry, bytes);
        let mut st = self.lock();
        let done = wrote.and_then(|()| {
            Self::append(&mut st, &encode(TAG_PUT, &key, &entry), self.opts.durable)
        });
        match &done {
            Ok(()) => {
                st.index.insert(key, entry);
            }
            Err(_) => {
                st.used = st.used.saturating_sub(charge);
                match place {
                    Some((c, file, slot)) => self.give_back(&mut st, c, file, slot),
                    None => {
                        let _ = fs::remove_file(Self::big_path(&self.dir, &key));
                    }
                }
            }
        }
        st.pending.remove(&key);
        drop(st);
        self.wrote.notify_all();
        done.map(|()| true)
    }

    fn write_bytes(&self, key: &Key, e: &Entry, bytes: &[u8]) -> Result<()> {
        if e.class == BIG {
            let path = Self::big_path(&self.dir, key);
            let tmp = path.with_extension("tmp");
            let mut f = File::create(&tmp)?;
            f.write_all(bytes)?;
            if self.opts.durable {
                f.sync_all()?;
            }
            drop(f);
            fs::rename(&tmp, &path)?;
            if self.opts.durable {
                sync_dir(&self.dir.join("big"));
            }
            return Ok(());
        }
        let h = {
            let mut st = self.lock();
            self.handle(&mut st, e.class, e.file, true)?
        };
        write_at(&h, bytes, e.slot as u64 * slot_size(e.class)).context("write a slab slot")?;
        if self.opts.durable {
            h.sync_data().context("sync a slab file")?;
        }
        Ok(())
    }

    /// Free a slot and shrink or remove its file.
    fn give_back(&self, st: &mut State, class: u8, file: u32, slot: u32) {
        let slots = st.release(class, file, slot);
        if slots == 0 {
            st.handles.remove(&(class, file));
            let _ = fs::remove_file(Self::slab_path(&self.dir, class, file));
            return;
        }
        let keep = slots as u64 * slot_size(class);
        if let Ok(h) = self.handle(st, class, file, false)
            && h.metadata().is_ok_and(|m| m.len() > keep)
        {
            let _ = h.set_len(keep);
        }
    }

    /// Move a file into the store under `key` (its blake3 hash). `src` is
    /// consumed. A large file is renamed in, never loaded into memory.
    pub fn put_file(&self, key: Key, src: &Path) -> Result<bool> {
        if !self.writer {
            bail!("slab store is read-only in this process");
        }
        let len = fs::metadata(src)
            .with_context(|| format!("stat {}", src.display()))?
            .len();
        if class_for(len).is_some() {
            let bytes = fs::read(src).with_context(|| format!("read {}", src.display()))?;
            let made = self.put(key, &bytes)?;
            let _ = fs::remove_file(src);
            return Ok(made);
        }
        let mut st = self.lock();
        loop {
            if st.index.contains_key(&key) {
                drop(st);
                let _ = fs::remove_file(src);
                return Ok(false);
            }
            if !st.pending.contains(&key) {
                break;
            }
            st = self.wrote.wait(st).unwrap_or_else(|e| e.into_inner());
        }
        if let Some(cap) = self.opts.cap_bytes
            && st.used.saturating_add(len) > cap
        {
            bail!(
                "storage full: the slab store is capped at {} MiB (C0MPUTE_SLAB_CAP_GB)",
                cap >> 20
            );
        }
        st.pending.insert(key);
        st.used += len;
        drop(st);

        let entry = Entry {
            class: BIG,
            file: 0,
            slot: 0,
            len,
            written: now_secs(),
        };
        let path = Self::big_path(&self.dir, &key);
        let moved = (|| -> Result<()> {
            let tmp = path.with_extension("tmp");
            if fs::rename(src, &tmp).is_err() {
                fs::copy(src, &tmp)
                    .with_context(|| format!("copy {} into the store", src.display()))?;
                let _ = fs::remove_file(src);
            }
            if self.opts.durable {
                File::open(&tmp)?.sync_all()?;
            }
            fs::rename(&tmp, &path)?;
            if self.opts.durable {
                sync_dir(&self.dir.join("big"));
            }
            Ok(())
        })();
        let mut st = self.lock();
        let done = moved.and_then(|()| {
            Self::append(&mut st, &encode(TAG_PUT, &key, &entry), self.opts.durable)
        });
        match &done {
            Ok(()) => {
                st.index.insert(key, entry);
            }
            Err(_) => {
                st.used = st.used.saturating_sub(len);
                let _ = fs::remove_file(&path);
            }
        }
        st.pending.remove(&key);
        drop(st);
        self.wrote.notify_all();
        done.map(|()| true)
    }

    fn find(&self, st: &mut State, key: &Key) -> Option<Entry> {
        if let Some(e) = st.index.get(key) {
            return Some(*e);
        }
        if self.writer {
            return None;
        }
        self.refresh(st);
        st.index.get(key).copied()
    }

    /// The bytes stored under `key`, unverified, or `None` when it is not
    /// here. The caller checks the hash.
    pub fn get(&self, key: &Key) -> Result<Option<Vec<u8>>> {
        let _reading = self.gate.read().unwrap_or_else(|e| e.into_inner());
        let (e, h) = {
            let mut st = self.lock();
            let Some(e) = self.find(&mut st, key) else {
                return Ok(None);
            };
            if e.class == BIG {
                (e, None)
            } else {
                (e, Some(self.handle(&mut st, e.class, e.file, false)?))
            }
        };
        let Some(h) = h else {
            return fs::read(Self::big_path(&self.dir, key))
                .map(Some)
                .context("read a big chunk");
        };
        let mut buf = vec![0u8; e.len as usize];
        read_at(&h, &mut buf, e.slot as u64 * slot_size(e.class)).context("read a slab slot")?;
        Ok(Some(buf))
    }

    pub fn has(&self, key: &Key) -> bool {
        let mut st = self.lock();
        self.find(&mut st, key).is_some()
    }

    /// Length in bytes and time written (Unix seconds).
    pub fn stat(&self, key: &Key) -> Option<(u64, u64)> {
        let mut st = self.lock();
        self.find(&mut st, key).map(|e| (e.len, e.written))
    }

    /// Remove a chunk. `true` when it was here. A follower removes nothing.
    pub fn delete(&self, key: &Key) -> Result<bool> {
        if !self.writer {
            return Ok(false);
        }
        let _alone = self.gate.write().unwrap_or_else(|e| e.into_inner());
        let mut st = self.lock();
        let Some(e) = st.index.get(key).copied() else {
            return Ok(false);
        };
        // The record first: once it is down, the slot may be reused.
        Self::append(&mut st, &encode(TAG_DEL, key, &e), self.opts.durable)?;
        st.index.remove(key);
        if e.class == BIG {
            st.used = st.used.saturating_sub(e.len);
            let _ = fs::remove_file(Self::big_path(&self.dir, key));
        } else {
            st.used = st.used.saturating_sub(slot_size(e.class));
            self.give_back(&mut st, e.class, e.file, e.slot);
        }
        if st.records > 2 * st.index.len() as u64 + 4096
            && let Err(err) = self.rewrite_journal(&mut st)
        {
            warn!(err = %err, "could not compact the slab index");
        }
        Ok(true)
    }

    /// Replace the journal with one record per stored chunk.
    fn rewrite_journal(&self, st: &mut State) -> Result<()> {
        let path = Self::journal_path(&self.dir);
        let tmp = self.dir.join("index.log.tmp");
        let written = (|| -> Result<()> {
            let f = File::create(&tmp)?;
            let mut w = BufWriter::new(&f);
            w.write_all(MAGIC)?;
            for (key, e) in &st.index {
                w.write_all(&encode(TAG_PUT, key, e))?;
            }
            w.flush()?;
            drop(w);
            f.sync_all()?;
            Ok(())
        })();
        if let Err(e) = written {
            let _ = fs::remove_file(&tmp);
            return Err(e);
        }
        // Close the old journal before the rename (Windows needs that).
        st.journal = None;
        let renamed = fs::rename(&tmp, &path);
        sync_dir(&self.dir);
        let mut journal = OpenOptions::new().read(true).write(true).open(&path)?;
        let len = journal.metadata()?.len();
        journal.seek(SeekFrom::Start(len))?;
        st.journal = Some(journal);
        st.journal_len = len;
        st.records = (len.saturating_sub(MAGIC.len() as u64)) / REC as u64;
        renamed.context("replace the slab index")?;
        Ok(())
    }

    /// Every chunk held: (key, length).
    pub fn list(&self) -> Vec<(Key, u64)> {
        let mut st = self.lock();
        if !self.writer {
            self.refresh(&mut st);
        }
        st.index.iter().map(|(k, e)| (*k, e.len)).collect()
    }

    /// How many chunks are held.
    pub fn len(&self) -> usize {
        self.lock().index.len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// Bytes of disk the store has claimed (whole slots plus big chunks).
    pub fn used_bytes(&self) -> u64 {
        self.lock().used
    }

    /// Whether the bytes under `key` still match it. `None`: not here.
    pub fn verify(&self, key: &Key) -> Option<bool> {
        let big = {
            let mut st = self.lock();
            self.find(&mut st, key)?.class == BIG
        };
        if big {
            let _reading = self.gate.read().unwrap_or_else(|e| e.into_inner());
            let mut hasher = blake3::Hasher::new();
            let ok = File::open(Self::big_path(&self.dir, key))
                .and_then(|mut f| io::copy(&mut f, &mut hasher))
                .is_ok();
            return Some(ok && hasher.finalize().as_bytes() == key);
        }
        match self.get(key) {
            Ok(Some(bytes)) => Some(blake3::hash(&bytes).as_bytes() == key),
            Ok(None) => None,
            Err(_) => Some(false),
        }
    }

    /// Re-hash every chunk. A writer drops the ones that fail, so they read
    /// as missing and get repaired instead of being served.
    pub fn scrub(&self) -> ScrubReport {
        let mut report = ScrubReport::default();
        for (key, _) in self.list() {
            match self.verify(&key) {
                Some(true) => report.checked += 1,
                Some(false) => {
                    report.checked += 1;
                    if let Err(e) = self.delete(&key) {
                        warn!(err = %e, "could not drop a corrupt chunk");
                    }
                    report.corrupt.push(key);
                }
                None => {}
            }
        }
        report
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU32, Ordering};

    fn tempdir() -> PathBuf {
        static N: AtomicU32 = AtomicU32::new(0);
        let dir = std::env::temp_dir().join(format!(
            "c0mpute-slab-test-{}-{}",
            std::process::id(),
            N.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    fn key(bytes: &[u8]) -> Key {
        *blake3::hash(bytes).as_bytes()
    }

    fn fast() -> Options {
        Options {
            cap_bytes: None,
            durable: false,
        }
    }

    fn slab_files(dir: &Path) -> Vec<String> {
        let mut v: Vec<String> = fs::read_dir(dir)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|n| n.ends_with(".slab"))
            .collect();
        v.sort();
        v
    }

    #[test]
    fn classes_ascend_and_fit_c0mpute_chunk_sizes_exactly() {
        let sizes = class_sizes();
        assert!(sizes.windows(2).all(|w| w[0] < w[1]));
        assert_eq!(sizes[0], 1024);
        assert_eq!(*sizes.last().unwrap(), 4 << 20);
        assert_eq!(slot_size(class_for(1 << 20).unwrap()), 1 << 20);
        assert_eq!(slot_size(class_for(4 << 20).unwrap()), 4 << 20);
        assert_eq!(class_for(0), Some(0));
        assert_eq!(class_for((4 << 20) + 1), None);
        // Never more than a fifth of a slot wasted above the smallest class.
        for len in [1025u64, 5000, 70_000, 419_431, 1_048_577, 3_000_000] {
            let slot = slot_size(class_for(len).unwrap());
            assert!(slot >= len && (slot - len) * 5 <= slot, "{len} in {slot}");
        }
    }

    #[test]
    fn records_round_trip_and_reject_damage() {
        let e = Entry {
            class: 7,
            file: 3,
            slot: 99,
            len: 12345,
            written: 1_800_000_000,
        };
        let k = key(b"record");
        let mut r = encode(TAG_PUT, &k, &e);
        assert_eq!(decode(&r), Some((TAG_PUT, k, e)));
        r[12] ^= 1;
        assert_eq!(decode(&r), None);
    }

    #[test]
    fn put_get_delete_round_trip() {
        let dir = tempdir();
        let s = SlabStore::open(&dir, Options::default()).unwrap();
        assert!(s.is_writer());
        let a = b"hello slab".to_vec();
        let b = vec![7u8; 1 << 20];
        assert!(s.put(key(&a), &a).unwrap());
        assert!(!s.put(key(&a), &a).unwrap(), "a second put finds it there");
        assert!(s.put(key(&b), &b).unwrap());
        assert_eq!(s.get(&key(&a)).unwrap().unwrap(), a);
        assert_eq!(s.get(&key(&b)).unwrap().unwrap(), b);
        assert!(s.has(&key(&a)));
        assert_eq!(s.stat(&key(&b)).unwrap().0, 1 << 20);
        assert_eq!(s.len(), 2);
        assert_eq!(s.used_bytes(), 1024 + (1 << 20));
        assert!(s.delete(&key(&a)).unwrap());
        assert!(!s.delete(&key(&a)).unwrap());
        assert!(s.get(&key(&a)).unwrap().is_none());
        assert!(!s.has(&key(&a)));
        assert_eq!(s.used_bytes(), 1 << 20);
    }

    #[test]
    fn an_empty_chunk_is_a_chunk() {
        let dir = tempdir();
        let s = SlabStore::open(&dir, fast()).unwrap();
        assert!(s.put(key(b""), b"").unwrap());
        assert_eq!(s.get(&key(b"")).unwrap().unwrap(), b"");
    }

    #[test]
    fn chunks_survive_a_reopen() {
        let dir = tempdir();
        let chunks: Vec<Vec<u8>> = (0..40u32)
            .map(|i| vec![i as u8; 1000 + i as usize * 3000])
            .collect();
        {
            let s = SlabStore::open(&dir, fast()).unwrap();
            for c in &chunks {
                s.put(key(c), c).unwrap();
            }
            s.delete(&key(&chunks[5])).unwrap();
        }
        let s = SlabStore::open(&dir, fast()).unwrap();
        assert_eq!(s.len(), 39);
        for (i, c) in chunks.iter().enumerate() {
            let got = s.get(&key(c)).unwrap();
            if i == 5 {
                assert!(got.is_none());
            } else {
                assert_eq!(&got.unwrap(), c);
            }
        }
        // The freed slot is used again, not a new one.
        let used = s.used_bytes();
        let again = vec![200u8; chunks[5].len()];
        s.put(key(&again), &again).unwrap();
        assert_eq!(s.used_bytes(), used + slot_size(class_for(again.len() as u64).unwrap()));
        assert_eq!(s.get(&key(&again)).unwrap().unwrap(), again);
        assert_eq!(&s.get(&key(&chunks[6])).unwrap().unwrap(), &chunks[6]);
    }

    #[test]
    fn many_small_chunks_share_one_file() {
        let dir = tempdir();
        let s = SlabStore::open(&dir, fast()).unwrap();
        for i in 0..500u32 {
            let c = i.to_le_bytes().repeat(100);
            s.put(key(&c), &c).unwrap();
        }
        assert_eq!(slab_files(&dir).len(), 1);
        assert_eq!(s.len(), 500);
    }

    #[test]
    fn a_full_file_rolls_over_and_empty_files_are_removed() {
        let dir = tempdir();
        let s = SlabStore::open(&dir, fast()).unwrap();
        let class = class_for(4 << 20).unwrap();
        let per = slots_per_file(class) as usize;
        let chunks: Vec<Vec<u8>> = (0..per + 1)
            .map(|i| {
                let mut c = vec![0u8; 4 << 20];
                c[0] = i as u8;
                c[1] = 0xab;
                c
            })
            .collect();
        for c in &chunks {
            s.put(key(c), c).unwrap();
        }
        assert_eq!(slab_files(&dir).len(), 2);
        s.delete(&key(&chunks[per])).unwrap();
        assert_eq!(slab_files(&dir).len(), 1, "the emptied file is removed");
        // Freeing the last slots cuts the file back.
        let path = SlabStore::slab_path(&s.dir, class, 0);
        let full = fs::metadata(&path).unwrap().len();
        s.delete(&key(&chunks[per - 1])).unwrap();
        s.delete(&key(&chunks[per - 2])).unwrap();
        assert_eq!(fs::metadata(&path).unwrap().len(), full - 2 * (4 << 20));
        assert_eq!(&s.get(&key(&chunks[0])).unwrap().unwrap(), &chunks[0]);
    }

    #[test]
    fn a_big_chunk_is_its_own_file() {
        let dir = tempdir();
        let s = SlabStore::open(&dir, fast()).unwrap();
        let big = vec![9u8; (4 << 20) + 17];
        assert!(s.put(key(&big), &big).unwrap());
        assert!(SlabStore::big_path(&s.dir, &key(&big)).exists());
        assert_eq!(s.get(&key(&big)).unwrap().unwrap(), big);
        assert_eq!(s.used_bytes(), big.len() as u64);
        drop(s);
        let s = SlabStore::open(&dir, fast()).unwrap();
        assert_eq!(s.get(&key(&big)).unwrap().unwrap(), big);
        assert!(s.delete(&key(&big)).unwrap());
        assert!(!SlabStore::big_path(&s.dir, &key(&big)).exists());
        assert_eq!(s.used_bytes(), 0);
    }

    #[test]
    fn put_file_moves_small_and_big_files_in() {
        let dir = tempdir();
        let s = SlabStore::open(&dir, fast()).unwrap();
        let src = tempdir();
        fs::create_dir_all(&src).unwrap();
        let small = vec![1u8; 5000];
        let big = vec![2u8; (4 << 20) + 1];
        fs::write(src.join("small"), &small).unwrap();
        fs::write(src.join("big"), &big).unwrap();
        assert!(s.put_file(key(&small), &src.join("small")).unwrap());
        assert!(s.put_file(key(&big), &src.join("big")).unwrap());
        assert!(!src.join("small").exists() && !src.join("big").exists());
        assert_eq!(s.get(&key(&small)).unwrap().unwrap(), small);
        assert_eq!(s.get(&key(&big)).unwrap().unwrap(), big);
        fs::write(src.join("again"), &big).unwrap();
        assert!(!s.put_file(key(&big), &src.join("again")).unwrap());
        assert!(!src.join("again").exists());
    }

    #[test]
    fn the_cap_refuses_writes_and_frees_make_room() {
        let dir = tempdir();
        let s = SlabStore::open(
            &dir,
            Options {
                cap_bytes: Some(3 << 20),
                durable: false,
            },
        )
        .unwrap();
        let mk = |i: u8| vec![i; 1 << 20];
        for i in 0..3 {
            s.put(key(&mk(i)), &mk(i)).unwrap();
        }
        let err = s.put(key(&mk(3)), &mk(3)).unwrap_err().to_string();
        assert!(err.contains("storage full"), "{err}");
        assert!(!s.has(&key(&mk(3))));
        s.delete(&key(&mk(0))).unwrap();
        s.put(key(&mk(3)), &mk(3)).unwrap();
        assert_eq!(s.used_bytes(), 3 << 20);
    }

    #[test]
    fn a_torn_last_record_is_cut_off() {
        let dir = tempdir();
        let (a, b) = (vec![1u8; 3000], vec![2u8; 3000]);
        {
            let s = SlabStore::open(&dir, fast()).unwrap();
            s.put(key(&a), &a).unwrap();
            s.put(key(&b), &b).unwrap();
        }
        let journal = dir.join("index.log");
        let len = fs::metadata(&journal).unwrap().len();
        assert_eq!(len, 16 + 2 * REC as u64);
        // A crash mid-append: half of the last record reached the disk.
        OpenOptions::new()
            .write(true)
            .open(&journal)
            .unwrap()
            .set_len(len - 30)
            .unwrap();
        let s = SlabStore::open(&dir, fast()).unwrap();
        assert_eq!(s.get(&key(&a)).unwrap().unwrap(), a);
        assert!(s.get(&key(&b)).unwrap().is_none());
        assert_eq!(fs::metadata(&journal).unwrap().len(), 16 + REC as u64);
        // The half-written chunk's slot is free again and the store works.
        s.put(key(&b), &b).unwrap();
        assert_eq!(s.used_bytes(), 2 * slot_size(class_for(3000).unwrap()));
        drop(s);
        let s = SlabStore::open(&dir, fast()).unwrap();
        assert_eq!(s.get(&key(&b)).unwrap().unwrap(), b);
    }

    #[test]
    fn a_record_whose_bytes_never_reached_the_disk_is_dropped() {
        let dir = tempdir();
        let (a, b) = (vec![1u8; 2 << 20], vec![2u8; 2 << 20]);
        let class = class_for(2 << 20).unwrap();
        {
            let s = SlabStore::open(&dir, fast()).unwrap();
            s.put(key(&a), &a).unwrap();
            s.put(key(&b), &b).unwrap();
        }
        // Power cut without syncing: the index has both, the file only one.
        let path = dir.join(format!("c{class:02}-000000.slab"));
        OpenOptions::new()
            .write(true)
            .open(&path)
            .unwrap()
            .set_len(2 << 20)
            .unwrap();
        let s = SlabStore::open(&dir, fast()).unwrap();
        assert_eq!(s.get(&key(&a)).unwrap().unwrap(), a);
        assert!(!s.has(&key(&b)));
        assert_eq!(s.len(), 1);
        drop(s);
        let s = SlabStore::open(&dir, fast()).unwrap();
        assert_eq!(s.len(), 1, "the drop was written down");
    }

    #[test]
    fn leftovers_of_an_interrupted_write_are_cleaned_up() {
        let dir = tempdir();
        let a = vec![1u8; 3000];
        {
            let s = SlabStore::open(&dir, fast()).unwrap();
            s.put(key(&a), &a).unwrap();
        }
        fs::write(dir.join("c40-000007.slab"), b"orphan").unwrap();
        fs::write(dir.join("big").join("deadbeef.tmp"), b"half").unwrap();
        fs::write(dir.join("index.log.tmp"), b"half").unwrap();
        let s = SlabStore::open(&dir, fast()).unwrap();
        assert_eq!(slab_files(&dir).len(), 1);
        assert_eq!(fs::read_dir(dir.join("big")).unwrap().count(), 0);
        assert!(!dir.join("index.log.tmp").exists());
        assert_eq!(s.get(&key(&a)).unwrap().unwrap(), a);
    }

    #[test]
    fn a_foreign_file_is_not_taken_for_an_index() {
        let dir = tempdir();
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("index.log"), b"this is someone else's file, hands off").unwrap();
        assert!(SlabStore::open(&dir, fast()).is_err());
    }

    #[test]
    fn scrub_finds_and_drops_a_corrupt_chunk() {
        let dir = tempdir();
        let s = SlabStore::open(&dir, fast()).unwrap();
        let chunks: Vec<Vec<u8>> = (0..10u8).map(|i| vec![i; 5000]).collect();
        for c in &chunks {
            s.put(key(c), c).unwrap();
        }
        let big = vec![3u8; (4 << 20) + 5];
        s.put(key(&big), &big).unwrap();
        assert!(s.scrub().corrupt.is_empty());
        // Flip a byte in the first slot of the slab file.
        let class = class_for(5000).unwrap();
        let path = SlabStore::slab_path(&s.dir, class, 0);
        let f = OpenOptions::new().write(true).open(&path).unwrap();
        write_at(&f, &[0xff], 10).unwrap();
        let report = s.scrub();
        assert_eq!(report.checked, 11);
        assert_eq!(report.corrupt, vec![key(&chunks[0])]);
        assert!(!s.has(&key(&chunks[0])));
        assert_eq!(s.verify(&key(&chunks[1])), Some(true));
        assert_eq!(s.verify(&key(&big)), Some(true));
        assert_eq!(s.verify(&key(b"absent")), None);
    }

    #[test]
    fn the_journal_is_compacted_after_many_deletes() {
        let dir = tempdir();
        let s = SlabStore::open(&dir, fast()).unwrap();
        let keep = vec![42u8; 2000];
        s.put(key(&keep), &keep).unwrap();
        for i in 0..3000u32 {
            let c = i.to_le_bytes().to_vec();
            s.put(key(&c), &c).unwrap();
            s.delete(&key(&c)).unwrap();
        }
        let len = fs::metadata(dir.join("index.log")).unwrap().len();
        assert!(len < 16 + 3000 * REC as u64, "journal is {len} bytes");
        assert_eq!(s.get(&key(&keep)).unwrap().unwrap(), keep);
        let more = vec![43u8; 2000];
        s.put(key(&more), &more).unwrap();
        drop(s);
        let s = SlabStore::open(&dir, fast()).unwrap();
        assert_eq!(s.len(), 2);
        assert_eq!(s.get(&key(&more)).unwrap().unwrap(), more);
    }

    #[test]
    fn opening_twice_in_one_process_shares_the_store() {
        let dir = tempdir();
        let a = SlabStore::open(&dir, fast()).unwrap();
        let b = SlabStore::open(&dir, fast()).unwrap();
        assert!(Arc::ptr_eq(&a, &b));
        a.put(key(b"shared"), b"shared").unwrap();
        assert!(b.has(&key(b"shared")));
    }

    #[test]
    fn writers_on_many_threads_do_not_collide() {
        let dir = tempdir();
        let s = SlabStore::open(&dir, fast()).unwrap();
        let threads: Vec<_> = (0..8u32)
            .map(|t| {
                let s = s.clone();
                std::thread::spawn(move || {
                    for i in 0..200u32 {
                        // Half the chunks are the same on every thread.
                        let seed = if i % 2 == 0 { i } else { t * 1000 + i };
                        let c = seed.to_le_bytes().repeat(300 + (i as usize % 7) * 400);
                        s.put(key(&c), &c).unwrap();
                        assert_eq!(s.get(&key(&c)).unwrap().unwrap(), c);
                        if i % 5 == 4 && i % 2 == 1 {
                            s.delete(&key(&c)).unwrap();
                        }
                    }
                })
            })
            .collect();
        for t in threads {
            t.join().unwrap();
        }
        let report = s.scrub();
        assert!(report.corrupt.is_empty());
        assert_eq!(report.checked as usize, s.len());
        assert_eq!(s.len(), 100 + 8 * 100 - 8 * 20);
    }
}
