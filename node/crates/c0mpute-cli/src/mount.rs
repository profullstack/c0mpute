//! `c0mpute storage mount DIR`: an encrypted volume as a FUSE filesystem
//! (Linux). Apps and backup tools read and write plain files in DIR; each
//! file is stored on the network as a private object, sealed on this
//! machine when it is closed, and the directory tree is one more private
//! object. Nodes hold only ciphertext and cannot tell the objects belong
//! together.
//!
//! Whole-file semantics: a file is fetched and decrypted into memory when
//! opened and sealed and published when closed (or fsynced). Good for
//! documents, photos and backup archives; not a database volume.
//!
//! Shared mounts (experimental, `--shared` / `--read-only`): one volume
//! mounted in several places. One mount writes, holding the volume's write
//! lease and renewing it in the background; any number of read-only mounts
//! follow it, picking up each new directory a few seconds after it is
//! written. A writer that loses the lease stops writing (`EROFS`) and keeps
//! what could not be stored in a local rescue directory. Without either
//! flag a mount behaves as it always has: it assumes it is the only one.

use std::collections::HashMap;
use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result};
use c0mpute_core::sealed_store::{BlobStore, LeaseHandle, LeaseOptions, LeaseStatus, NetworkStore, SharedMode, Volume, VolumeError, VolumeFollower, VolumeIndex};
use c0mpute_sealed::StorageSecret;
use fuser::{
    BsdFileFlags, Config, Errno, FileAttr, FileHandle, FileType, Filesystem, FopenFlags, Generation, INodeNo, LockOwner,
    MountOption, OpenFlags, RenameFlags, ReplyAttr, ReplyCreate, ReplyData, ReplyDirectory, ReplyEmpty, ReplyEntry,
    ReplyOpen, ReplyWrite, Request, TimeOrNow, WriteFlags,
};
use tokio::runtime::Handle;
use zeroize::Zeroizing;

const TTL: Duration = Duration::from_secs(1);
const ROOT: u64 = 1;

struct Open {
    path: String,
    data: Zeroizing<Vec<u8>>,
    dirty: bool,
    /// The unsaved content is already in the rescue directory.
    rescued: bool,
}

/// `EROFS` for a write a shared mount may not make (read-only, lease lost),
/// `EIO` for everything else.
fn errno_for(e: &anyhow::Error) -> Errno {
    if e.downcast_ref::<VolumeError>().is_some() { Errno::EROFS } else { Errno::EIO }
}

fn private_dir(dir: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    std::fs::DirBuilder::new().recursive(true).mode(0o700).create(dir)
}

fn write_private(path: &Path, data: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let mut f = std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(path)?;
    f.write_all(data)?;
    f.sync_all()
}

/// State behind the FUSE callbacks (fuser 0.18 calls `&self`).
struct Inner {
    rt: Handle,
    vol: Volume,
    inodes: HashMap<u64, String>,
    paths: HashMap<String, u64>,
    next_ino: u64,
    handles: HashMap<u64, Open>,
    next_fh: u64,
    uid: u32,
    gid: u32,
    /// Where a shared writer keeps what it could not store after losing
    /// its lease. `None`: nothing is kept (a mount that holds no lease).
    rescue_dir: Option<PathBuf>,
}

fn join(parent: &str, name: &OsStr) -> Option<String> {
    let name = name.to_str()?;
    if name.is_empty() || name == "." || name == ".." || name.contains('/') {
        return None;
    }
    Some(if parent.is_empty() { name.to_string() } else { format!("{parent}/{name}") })
}

fn secs(t: u64) -> SystemTime {
    UNIX_EPOCH + Duration::from_secs(t)
}

impl Inner {
    fn new(rt: Handle, vol: Volume) -> Self {
        let mut fs = Self {
            rt,
            vol,
            inodes: HashMap::new(),
            paths: HashMap::new(),
            next_ino: ROOT + 1,
            handles: HashMap::new(),
            next_fh: 1,
            uid: unsafe { libc::getuid() },
            gid: unsafe { libc::getgid() },
            rescue_dir: None,
        };
        fs.inodes.insert(ROOT, String::new());
        fs.paths.insert(String::new(), ROOT);
        fs
    }

    fn ino(&mut self, path: &str) -> u64 {
        if let Some(i) = self.paths.get(path) {
            return *i;
        }
        let i = self.next_ino;
        self.next_ino += 1;
        self.inodes.insert(i, path.to_string());
        self.paths.insert(path.to_string(), i);
        i
    }

    fn path(&self, ino: u64) -> Option<String> {
        self.inodes.get(&ino).cloned()
    }

    /// Size of a file, counting unsaved writes in open handles.
    fn pending(&self, path: &str) -> Option<&Open> {
        self.handles.values().find(|h| h.path == path)
    }

    fn attr(&mut self, path: &str) -> Option<FileAttr> {
        let ino = self.ino(path);
        let (kind, size, mtime, perm) = if let Some(h) = self.pending(path) {
            (FileType::RegularFile, h.data.len() as u64, SystemTime::now(), 0o600)
        } else if let Some(f) = self.vol.index.files.get(path) {
            (FileType::RegularFile, f.size, secs(f.mtime), 0o600)
        } else if self.vol.is_dir(path) {
            (FileType::Directory, 0, SystemTime::now(), 0o700)
        } else {
            return None;
        };
        Some(FileAttr {
            ino: INodeNo(ino),
            size,
            blocks: size.div_ceil(512),
            atime: mtime,
            mtime,
            ctime: mtime,
            crtime: mtime,
            kind,
            perm,
            nlink: if kind == FileType::Directory { 2 } else { 1 },
            uid: self.uid,
            gid: self.gid,
            rdev: 0,
            blksize: 4096,
            flags: 0,
        })
    }

    fn save(&mut self, fh: u64) -> Result<(), Errno> {
        let Some(h) = self.handles.get_mut(&fh) else { return Ok(()) };
        if !h.dirty {
            return Ok(());
        }
        let path = h.path.clone();
        let data = h.data.clone();
        let res = self.rt.block_on(self.vol.write(&path, &data));
        match res {
            Ok(()) => {
                if let Some(h) = self.handles.get_mut(&fh) {
                    h.dirty = false;
                }
                Ok(())
            }
            Err(e) => {
                eprintln!("c0mpute mount: could not store {path}: {e:#}");
                if e.downcast_ref::<VolumeError>().is_some() {
                    self.rescue(fh);
                }
                Err(errno_for(&e))
            }
        }
    }

    /// A shared writer that may no longer write keeps the unsaved file on
    /// this machine, so losing the lease never loses work.
    fn rescue(&mut self, fh: u64) {
        let Some(dir) = self.rescue_dir.clone() else { return };
        let Some(h) = self.handles.get_mut(&fh) else { return };
        if h.rescued || h.path.is_empty() {
            return;
        }
        let out = dir.join(&h.path);
        let res = match out.parent() {
            Some(parent) => private_dir(parent),
            None => Ok(()),
        }
        .and_then(|()| write_private(&out, &h.data));
        match res {
            Ok(()) => {
                h.rescued = true;
                eprintln!("c0mpute mount: kept the unsaved {} at {} (plain, on this machine only)", h.path, out.display());
            }
            Err(e) => eprintln!("c0mpute mount: could not keep the unsaved {} at {}: {e}", h.path, out.display()),
        }
    }

    fn open_handle(&mut self, path: String, data: Zeroizing<Vec<u8>>, dirty: bool) -> u64 {
        let fh = self.next_fh;
        self.next_fh += 1;
        self.handles.insert(fh, Open { path, data, dirty, rescued: false });
        fh
    }
}

/// The FUSE side of a [`Volume`].
pub struct VolumeFs(Arc<Mutex<Inner>>);

impl Filesystem for VolumeFs {
    fn lookup(&self, _req: &Request, parent: INodeNo, name: &OsStr, reply: ReplyEntry) {
        let mut g = self.0.lock().unwrap_or_else(|p| p.into_inner());
        let s = &mut *g;
        let parent = parent.0;
        let Some(p) = s.path(parent) else { return reply.error(Errno::ENOENT) };
        let Some(path) = join(&p, name) else { return reply.error(Errno::ENOENT) };
        match s.attr(&path) {
            Some(a) => reply.entry(&TTL, &a, Generation(0)),
            None => reply.error(Errno::ENOENT),
        }
    }

    fn getattr(&self, _req: &Request, ino: INodeNo, _fh: Option<FileHandle>, reply: ReplyAttr) {
        let mut g = self.0.lock().unwrap_or_else(|p| p.into_inner());
        let s = &mut *g;
        let ino = ino.0;
        let Some(p) = s.path(ino) else { return reply.error(Errno::ENOENT) };
        match s.attr(&p) {
            Some(a) => reply.attr(&TTL, &a),
            None => reply.error(Errno::ENOENT),
        }
    }

    fn setattr(
        &self,
        _req: &Request,
        ino: INodeNo,
        _mode: Option<u32>,
        _uid: Option<u32>,
        _gid: Option<u32>,
        size: Option<u64>,
        _atime: Option<TimeOrNow>,
        _mtime: Option<TimeOrNow>,
        _ctime: Option<SystemTime>,
        fh: Option<FileHandle>,
        _crtime: Option<SystemTime>,
        _chgtime: Option<SystemTime>,
        _bkuptime: Option<SystemTime>,
        _flags: Option<BsdFileFlags>,
        reply: ReplyAttr,
    ) {
        let mut g = self.0.lock().unwrap_or_else(|p| p.into_inner());
        let s = &mut *g;
        let ino = ino.0;
        let fh = fh.map(|f| f.0);
        let Some(p) = s.path(ino) else { return reply.error(Errno::ENOENT) };
        if size.is_some() && s.vol.read_only() {
            return reply.error(Errno::EROFS);
        }
        if let Some(size) = size {
            let handle = fh.filter(|f| s.handles.contains_key(f)).or_else(|| s.handles.iter().find(|(_, h)| h.path == p).map(|(k, _)| *k));
            match handle {
                Some(f) => {
                    let h = s.handles.get_mut(&f).expect("present");
                    h.data.resize(size as usize, 0);
                    h.dirty = true;
                    h.rescued = false;
                }
                None => {
                    // Truncate a closed file: load, resize, store.
                    let mut data = if s.vol.index.files.contains_key(&p) {
                        match s.rt.block_on(s.vol.read(&p)) {
                            Ok(d) => d,
                            Err(_) => return reply.error(Errno::EIO),
                        }
                    } else {
                        Zeroizing::new(Vec::new())
                    };
                    data.resize(size as usize, 0);
                    if let Err(e) = s.rt.block_on(s.vol.write(&p, &data)) {
                        return reply.error(errno_for(&e));
                    }
                }
            }
        }
        match s.attr(&p) {
            Some(a) => reply.attr(&TTL, &a),
            None => reply.error(Errno::ENOENT),
        }
    }

    fn mkdir(&self, _req: &Request, parent: INodeNo, name: &OsStr, _mode: u32, _umask: u32, reply: ReplyEntry) {
        let mut g = self.0.lock().unwrap_or_else(|p| p.into_inner());
        let s = &mut *g;
        let parent = parent.0;
        let Some(p) = s.path(parent) else { return reply.error(Errno::ENOENT) };
        let Some(path) = join(&p, name) else { return reply.error(Errno::EINVAL) };
        if s.attr(&path).is_some() {
            return reply.error(Errno::EEXIST);
        }
        if let Err(e) = s.rt.block_on(s.vol.mkdir(&path)) {
            return reply.error(errno_for(&e));
        }
        match s.attr(&path) {
            Some(a) => reply.entry(&TTL, &a, Generation(0)),
            None => reply.error(Errno::EIO),
        }
    }

    fn unlink(&self, _req: &Request, parent: INodeNo, name: &OsStr, reply: ReplyEmpty) {
        let mut g = self.0.lock().unwrap_or_else(|p| p.into_inner());
        let s = &mut *g;
        let parent = parent.0;
        let Some(p) = s.path(parent) else { return reply.error(Errno::ENOENT) };
        let Some(path) = join(&p, name) else { return reply.error(Errno::ENOENT) };
        if s.vol.read_only() {
            return reply.error(Errno::EROFS);
        }
        if !s.vol.index.files.contains_key(&path) {
            // Created but never stored (still open): just forget it.
            let pending: Vec<u64> = s.handles.iter().filter(|(_, h)| h.path == path).map(|(k, _)| *k).collect();
            if pending.is_empty() {
                return reply.error(Errno::ENOENT);
            }
            for fh in pending {
                if let Some(h) = s.handles.get_mut(&fh) {
                    h.dirty = false;
                    h.path = String::new();
                }
            }
            return reply.ok();
        }
        match s.rt.block_on(s.vol.remove(&path)) {
            Ok(()) => reply.ok(),
            Err(e) => reply.error(errno_for(&e)),
        }
    }

    fn rmdir(&self, _req: &Request, parent: INodeNo, name: &OsStr, reply: ReplyEmpty) {
        let mut g = self.0.lock().unwrap_or_else(|p| p.into_inner());
        let s = &mut *g;
        let parent = parent.0;
        let Some(p) = s.path(parent) else { return reply.error(Errno::ENOENT) };
        let Some(path) = join(&p, name) else { return reply.error(Errno::ENOENT) };
        if !s.vol.is_dir(&path) {
            return reply.error(Errno::ENOTDIR);
        }
        if s.vol.children(&path).next().is_some() {
            return reply.error(Errno::ENOTEMPTY);
        }
        match s.rt.block_on(s.vol.rmdir(&path)) {
            Ok(()) => reply.ok(),
            Err(e) => reply.error(errno_for(&e)),
        }
    }

    fn rename(&self, _req: &Request, parent: INodeNo, name: &OsStr, newparent: INodeNo, newname: &OsStr, _flags: RenameFlags, reply: ReplyEmpty) {
        let mut g = self.0.lock().unwrap_or_else(|p| p.into_inner());
        let s = &mut *g;
        let (parent, newparent) = (parent.0, newparent.0);
        let (Some(p), Some(np)) = (s.path(parent), s.path(newparent)) else { return reply.error(Errno::ENOENT) };
        let (Some(from), Some(to)) = (join(&p, name), join(&np, newname)) else { return reply.error(Errno::EINVAL) };
        if s.vol.read_only() {
            return reply.error(Errno::EROFS);
        }
        // Flush unsaved writes first so the data moves with the name.
        let open: Vec<u64> = s.handles.iter().filter(|(_, h)| h.path == from).map(|(k, _)| *k).collect();
        for fh in &open {
            if let Err(e) = s.save(*fh) {
                return reply.error(e);
            }
        }
        match s.rt.block_on(s.vol.rename(&from, &to)) {
            Ok(()) => {
                for fh in open {
                    if let Some(h) = s.handles.get_mut(&fh) {
                        h.path = to.clone();
                    }
                }
                if let Some(ino) = s.paths.remove(&from) {
                    s.inodes.insert(ino, to.clone());
                    s.paths.insert(to, ino);
                }
                reply.ok()
            }
            Err(e) => reply.error(errno_for(&e)),
        }
    }

    fn open(&self, _req: &Request, ino: INodeNo, flags: OpenFlags, reply: ReplyOpen) {
        let mut g = self.0.lock().unwrap_or_else(|p| p.into_inner());
        let s = &mut *g;
        let ino = ino.0;
        let flags = flags.0;
        let Some(p) = s.path(ino) else { return reply.error(Errno::ENOENT) };
        if s.vol.is_dir(&p) && !s.vol.index.files.contains_key(&p) {
            return reply.error(Errno::EISDIR);
        }
        let truncate = flags & libc::O_TRUNC != 0;
        if s.vol.read_only() && (truncate || flags & libc::O_ACCMODE != libc::O_RDONLY) {
            return reply.error(Errno::EROFS);
        }
        let data = if truncate || !s.vol.index.files.contains_key(&p) {
            s.pending(&p).map(|h| h.data.clone()).unwrap_or_default()
        } else {
            match s.rt.block_on(s.vol.read(&p)) {
                Ok(d) => d,
                Err(e) => {
                    eprintln!("c0mpute mount: could not fetch {p}: {e:#}");
                    return reply.error(Errno::EIO);
                }
            }
        };
        let fh = s.open_handle(p, data, truncate);
        reply.opened(FileHandle(fh), FopenFlags::empty());
    }

    fn create(&self, _req: &Request, parent: INodeNo, name: &OsStr, _mode: u32, _umask: u32, _flags: i32, reply: ReplyCreate) {
        let mut g = self.0.lock().unwrap_or_else(|p| p.into_inner());
        let s = &mut *g;
        let parent = parent.0;
        let Some(p) = s.path(parent) else { return reply.error(Errno::ENOENT) };
        let Some(path) = join(&p, name) else { return reply.error(Errno::EINVAL) };
        if s.vol.read_only() {
            return reply.error(Errno::EROFS);
        }
        let fh = s.open_handle(path.clone(), Zeroizing::new(Vec::new()), true);
        match s.attr(&path) {
            Some(a) => reply.created(&TTL, &a, Generation(0), FileHandle(fh), FopenFlags::empty()),
            None => reply.error(Errno::EIO),
        }
    }

    fn read(&self, _req: &Request, _ino: INodeNo, fh: FileHandle, offset: u64, size: u32, _flags: OpenFlags, _lock: Option<LockOwner>, reply: ReplyData) {
        let g = self.0.lock().unwrap_or_else(|p| p.into_inner());
        let s = &*g;
        let fh = fh.0;
        let Some(h) = s.handles.get(&fh) else { return reply.error(Errno::EIO) };
        let start = (offset as usize).min(h.data.len());
        let end = (start + size as usize).min(h.data.len());
        reply.data(&h.data[start..end]);
    }

    fn write(&self, _req: &Request, _ino: INodeNo, fh: FileHandle, offset: u64, data: &[u8], _wf: WriteFlags, _flags: OpenFlags, _lock: Option<LockOwner>, reply: ReplyWrite) {
        let mut g = self.0.lock().unwrap_or_else(|p| p.into_inner());
        let s = &mut *g;
        let fh = fh.0;
        if s.vol.read_only() {
            return reply.error(Errno::EROFS);
        }
        let Some(h) = s.handles.get_mut(&fh) else { return reply.error(Errno::EIO) };
        let start = offset as usize;
        if h.data.len() < start + data.len() {
            h.data.resize(start + data.len(), 0);
        }
        h.data[start..start + data.len()].copy_from_slice(data);
        h.dirty = true;
        h.rescued = false;
        reply.written(data.len() as u32);
    }

    fn flush(&self, _req: &Request, _ino: INodeNo, fh: FileHandle, _lock: LockOwner, reply: ReplyEmpty) {
        let mut g = self.0.lock().unwrap_or_else(|p| p.into_inner());
        let s = &mut *g;
        let fh = fh.0;
        match s.save(fh) {
            Ok(()) => reply.ok(),
            Err(e) => reply.error(e),
        }
    }

    fn fsync(&self, _req: &Request, _ino: INodeNo, fh: FileHandle, _datasync: bool, reply: ReplyEmpty) {
        let mut g = self.0.lock().unwrap_or_else(|p| p.into_inner());
        let s = &mut *g;
        let fh = fh.0;
        match s.save(fh) {
            Ok(()) => reply.ok(),
            Err(e) => reply.error(e),
        }
    }

    fn release(&self, _req: &Request, _ino: INodeNo, fh: FileHandle, _flags: OpenFlags, _lock: Option<LockOwner>, _flush: bool, reply: ReplyEmpty) {
        let mut g = self.0.lock().unwrap_or_else(|p| p.into_inner());
        let s = &mut *g;
        let fh = fh.0;
        let res = s.save(fh);
        s.handles.remove(&fh);
        match res {
            Ok(()) => reply.ok(),
            Err(e) => reply.error(e),
        }
    }

    fn opendir(&self, _req: &Request, ino: INodeNo, _flags: OpenFlags, reply: ReplyOpen) {
        let g = self.0.lock().unwrap_or_else(|p| p.into_inner());
        let s = &*g;
        let ino = ino.0;
        match s.path(ino) {
            Some(p) if s.vol.is_dir(&p) => reply.opened(FileHandle(0), FopenFlags::empty()),
            Some(_) => reply.error(Errno::ENOTDIR),
            None => reply.error(Errno::ENOENT),
        }
    }

    fn readdir(&self, _req: &Request, ino: INodeNo, _fh: FileHandle, offset: u64, mut reply: ReplyDirectory) {
        let mut g = self.0.lock().unwrap_or_else(|p| p.into_inner());
        let s = &mut *g;
        let ino = ino.0;
        let Some(p) = s.path(ino) else { return reply.error(Errno::ENOENT) };
        let mut entries: Vec<(u64, FileType, String)> = vec![(ino, FileType::Directory, ".".into()), (ROOT, FileType::Directory, "..".into())];
        let mut kids: Vec<(String, bool)> = s.vol.children(&p).collect();
        // Files created but not yet stored show up too.
        let prefix = if p.is_empty() { String::new() } else { format!("{p}/") };
        for h in s.handles.values() {
            if let Some(rest) = h.path.strip_prefix(&prefix)
                && !rest.is_empty()
                && !rest.contains('/')
                && !kids.iter().any(|(n, _)| n == rest)
            {
                kids.push((rest.to_string(), false));
            }
        }
        for (name, is_dir) in kids {
            let child = if p.is_empty() { name.clone() } else { format!("{p}/{name}") };
            let ino = s.ino(&child);
            entries.push((ino, if is_dir { FileType::Directory } else { FileType::RegularFile }, name));
        }
        for (i, (ino, kind, name)) in entries.into_iter().enumerate().skip(offset as usize) {
            if reply.add(INodeNo(ino), (i + 1) as u64, kind, name) {
                break;
            }
        }
        reply.ok();
    }
}

fn options(read_only: bool) -> Vec<MountOption> {
    let mut o = vec![
        MountOption::FSName("c0mpute".into()),
        MountOption::Subtype("c0mpute-private".into()),
        MountOption::NoAtime,
        MountOption::DefaultPermissions,
    ];
    if read_only {
        o.push(MountOption::RO);
    }
    o
}

/// What a shared mount needs besides the volume.
pub struct Extras {
    /// How often a read-only mount looks for a newer directory.
    pub poll: Duration,
    /// Where a writer that lost its lease keeps what it could not store.
    pub rescue_dir: Option<PathBuf>,
}

impl Default for Extras {
    fn default() -> Self {
        Self { poll: Duration::from_secs(5), rescue_dir: None }
    }
}

/// Mount `vol` at `dir` until the returned session is dropped, and run the
/// background work of a shared mount: a writer keeps its lease renewed, a
/// reader keeps following the writer. Both stop when the filesystem is
/// unmounted.
pub fn mount_with(rt: Handle, vol: Volume, dir: &Path, extras: Extras) -> Result<fuser::BackgroundSession> {
    let read_only = vol.read_only();
    let follower = read_only.then(|| vol.follower());
    let lease = vol.lease();
    let mut inner = Inner::new(rt.clone(), vol);
    inner.rescue_dir = extras.rescue_dir;
    let fs = Arc::new(Mutex::new(inner));
    if let Some(follower) = follower {
        rt.spawn(follow(Arc::downgrade(&fs), follower, extras.poll));
    }
    if let Some(lease) = lease {
        rt.spawn(keep_lease(Arc::downgrade(&fs), lease));
    }
    let mut config = Config::default();
    config.mount_options = options(read_only);
    fuser::spawn_mount(VolumeFs(fs), dir, &config)
        .with_context(|| format!("mount at {} (is FUSE installed? `fusermount3` must be on PATH)", dir.display()))
}

/// Hand a newer directory to the mount unless a file operation has it
/// locked right now. Returns whether the mount was reached.
fn try_adopt(fs: &Mutex<Inner>, version: u64, index: &mut Option<VolumeIndex>) -> bool {
    match fs.try_lock() {
        Ok(mut g) => {
            if let Some(index) = index.take() {
                g.vol.adopt(version, index);
            }
            true
        }
        Err(std::sync::TryLockError::Poisoned(_)) => true,
        Err(std::sync::TryLockError::WouldBlock) => false,
    }
}

/// A read-only mount: fetch the writer's directory every `poll` and switch
/// to it whole. Files already open keep the content they were opened with.
async fn follow(fs: Weak<Mutex<Inner>>, follower: VolumeFollower, poll: Duration) {
    loop {
        tokio::time::sleep(poll).await;
        if fs.strong_count() == 0 {
            return;
        }
        let Ok(Some((version, index))) = follower.latest().await else { continue };
        let mut index = Some(index);
        // Never block a runtime thread on the mount's lock: a file
        // operation holding it may be waiting on this same runtime.
        for _ in 0..50 {
            let Some(fs) = fs.upgrade() else { return };
            if try_adopt(&fs, version, &mut index) {
                break;
            }
            drop(fs);
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }
}

/// A writing mount: renew the lease at a third of its term and say so when
/// its state changes.
async fn keep_lease(fs: Weak<Mutex<Inner>>, lease: Arc<LeaseHandle>) {
    let every = (lease.term() / 3).max(Duration::from_millis(50));
    let mut last = LeaseStatus::Held;
    loop {
        tokio::time::sleep(every).await;
        if fs.strong_count() == 0 {
            return;
        }
        let res = lease.renew().await;
        let now = lease.status();
        if now != last {
            match &now {
                LeaseStatus::Held => eprintln!("c0mpute mount: write lease renewed; writes work again"),
                LeaseStatus::Lapsed => eprintln!(
                    "c0mpute mount: write lease lapsed ({}); writes are refused until it is renewed",
                    res.as_ref().err().map(|e| format!("{e:#}")).unwrap_or_else(|| "not renewed in time".into())
                ),
                LeaseStatus::Fenced(why) => eprintln!("c0mpute mount: {why}; this mount is read-only now, unmount and mount again to write"),
            }
            last = now.clone();
        }
        if matches!(now, LeaseStatus::Fenced(_)) {
            return;
        }
    }
}

fn hostname() -> String {
    std::fs::read_to_string("/proc/sys/kernel/hostname")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| std::env::var("HOSTNAME").ok())
        .unwrap_or_else(|| "this machine".to_string())
}

/// How `c0mpute storage mount` was asked to mount.
#[derive(Clone, Copy, Debug, Default)]
pub struct MountOpts {
    /// Take the write lease (one writer across all mounts of the volume).
    pub shared: bool,
    /// Do not write: follow whoever does.
    pub read_only: bool,
    /// With `shared`: start the volume when the network has none by this
    /// name.
    pub create: bool,
}

/// Whether a read-write mount takes the write lease: `--shared`, else
/// `C0MPUTE_SHARED_MOUNTS` (`0`/`false`/`no`/`off` turn it off, anything
/// else on), else `[storage] shared_mounts`.
pub fn shared_enabled(flag: bool, env: Option<&str>, config: bool) -> bool {
    if flag {
        return true;
    }
    match env.map(|v| v.trim().to_ascii_lowercase()) {
        Some(v) if matches!(v.as_str(), "0" | "false" | "no" | "off") => false,
        Some(v) if !v.is_empty() => true,
        _ => config,
    }
}

fn rescue_dir(label: &str) -> Option<PathBuf> {
    let safe: String = label.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' }).collect();
    let now = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    c0mpute_core::config::data_dir().map(|d| d.join("volume-rescue").join(format!("{safe}-{now}")))
}

/// `c0mpute storage mount DIR`.
pub async fn run(dir: &Path, label: &str, gateway: &str, opts: MountOpts) -> Result<()> {
    let secret = Arc::new(crate::private_storage::load_identity(true, None)?);
    let net = Arc::new(NetworkStore::start(gateway).await?);
    let store: Arc<dyn BlobStore> = net.clone();
    let mut extras = Extras::default();
    let vol = if opts.read_only {
        Volume::open_shared(store, secret.clone(), label, SharedMode::Reader).await?
    } else if opts.shared {
        eprintln!("volume {label}: taking the write lease (shared mounts are experimental)...");
        let lease = LeaseOptions {
            host: format!("{}:{}", hostname(), dir.display()),
            create: opts.create,
            ..Default::default()
        };
        extras.rescue_dir = rescue_dir(label);
        Volume::open_shared(store, secret.clone(), label, SharedMode::Writer(lease)).await?
    } else {
        // This mount takes no lease, so it must not write under one that does.
        if let Ok(Some(held)) = Volume::live_lease(store.as_ref(), &secret, label).await {
            anyhow::bail!(
                "volume {label} is mounted read-write as a shared mount by {}; mount it here with --read-only, \
                 or unmount it there first (or add --shared here to wait your turn for the write lease)",
                held.host
            );
        }
        Volume::open(store, secret.clone(), label).await?
    };
    let lease = vol.lease();
    eprintln!(
        "volume {label}: {} file(s); mounting at {}{} (Ctrl-C to unmount)",
        vol.index.files.len(),
        dir.display(),
        if opts.read_only { " read-only" } else { "" }
    );
    if opts.read_only {
        eprintln!("  following the volume: changes written elsewhere show up here within a few seconds");
    } else {
        eprintln!("  files are encrypted on this machine when closed; the network holds only ciphertext");
    }
    if lease.is_some() {
        eprintln!("  this mount holds the write lease; other machines can mount with --read-only meanwhile");
        if let Some(d) = &extras.rescue_dir {
            eprintln!("  if the lease is ever lost, unsaved files are kept under {}", d.display());
        }
    }
    let session = mount_with(Handle::current(), vol, dir, extras)?;
    tokio::signal::ctrl_c().await?;
    if let Err(e) = session.umount_and_join() {
        eprintln!("unmount: {e}");
    }
    if let Some(lease) = &lease
        && let Err(e) = lease.release().await
    {
        eprintln!("note: could not release the write lease ({e:#}); it expires by itself in about a minute");
    }
    if opts.read_only {
        return Ok(());
    }
    eprintln!("unmounted; making sure the network has copies of what you wrote...");
    let counts = net
        .wait_for_copies(Duration::from_secs(300), |_, _| {})
        .await;
    let short = counts.values().filter(|n| **n < c0mpute_core::hosting::TARGET_REPLICAS).count();
    if short > 0 {
        eprintln!("note: {short} object(s) have fewer than 3 copies yet; the network keeps replicating");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use c0mpute_core::sealed_store::DirStore;

    fn fuse_available() -> bool {
        std::path::Path::new("/dev/fuse").exists()
            && ["fusermount3", "fusermount"].iter().any(|b| {
                std::env::var_os("PATH")
                    .map(|p| std::env::split_paths(&p).any(|d| d.join(b).is_file()))
                    .unwrap_or(false)
            })
    }

    /// Write and read files through a real FUSE mount, unmount, mount again
    /// from the store alone, and check the store holds only ciphertext.
    #[test]
    fn fuse_write_read_round_trip() {
        if !fuse_available() {
            if std::env::var_os("C0MPUTE_REQUIRE_FUSE").is_some() {
                panic!("C0MPUTE_REQUIRE_FUSE is set but /dev/fuse or fusermount is missing");
            }
            eprintln!("skipping: no /dev/fuse or fusermount on this machine");
            return;
        }
        let rt = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
        let tmp = tempfile::tempdir().unwrap();
        let blobs = tmp.path().join("blobs");
        let mnt = tmp.path().join("mnt");
        std::fs::create_dir_all(&mnt).unwrap();
        let secret = Arc::new(StorageSecret::generate());
        let store: Arc<dyn BlobStore> = Arc::new(DirStore(blobs.clone()));

        let vol = rt.block_on(Volume::open(store.clone(), secret.clone(), "test")).unwrap();
        let session = mount_with(rt.handle().clone(), vol, &mnt, Extras::default()).unwrap();
        std::fs::create_dir(mnt.join("taxes")).unwrap();
        std::fs::write(mnt.join("taxes/return-2026.txt"), b"SECRET-INCOME-4242").unwrap();
        let big: Vec<u8> = (0..300_000u32).map(|i| (i % 241) as u8).collect();
        std::fs::write(mnt.join("archive.bin"), &big).unwrap();
        assert_eq!(std::fs::read(mnt.join("taxes/return-2026.txt")).unwrap(), b"SECRET-INCOME-4242");
        std::fs::rename(mnt.join("archive.bin"), mnt.join("taxes/archive.bin")).unwrap();
        let mut names: Vec<String> = std::fs::read_dir(mnt.join("taxes")).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().to_string()).collect();
        names.sort();
        assert_eq!(names, vec!["archive.bin", "return-2026.txt"]);
        session.umount_and_join().unwrap();

        // Fresh mount, state comes only from the (ciphertext) store.
        let vol = rt.block_on(Volume::open(store.clone(), secret.clone(), "test")).unwrap();
        let session = mount_with(rt.handle().clone(), vol, &mnt, Extras::default()).unwrap();
        assert_eq!(std::fs::read(mnt.join("taxes/return-2026.txt")).unwrap(), b"SECRET-INCOME-4242");
        assert_eq!(std::fs::read(mnt.join("taxes/archive.bin")).unwrap(), big);
        std::fs::remove_file(mnt.join("taxes/archive.bin")).unwrap();
        assert!(!mnt.join("taxes/archive.bin").exists());
        session.umount_and_join().unwrap();

        for e in std::fs::read_dir(&blobs).unwrap() {
            let b = std::fs::read(e.unwrap().path()).unwrap();
            for needle in [&b"SECRET-INCOME"[..], b"return-2026", b"taxes"] {
                assert!(!b.windows(needle.len()).any(|w| w == needle), "plaintext in the store");
            }
        }
    }
    fn require_fuse() -> bool {
        if fuse_available() {
            return true;
        }
        if std::env::var_os("C0MPUTE_REQUIRE_FUSE").is_some() {
            panic!("C0MPUTE_REQUIRE_FUSE is set but /dev/fuse or fusermount is missing");
        }
        eprintln!("skipping: no /dev/fuse or fusermount on this machine");
        false
    }

    fn writer(host: &str) -> SharedMode {
        SharedMode::Writer(LeaseOptions {
            term: Duration::from_secs(60),
            settle: Duration::ZERO,
            host: host.to_string(),
            create: true,
        })
    }

    fn wait_for(what: &str, mut done: impl FnMut() -> bool) {
        for _ in 0..200 {
            if done() {
                return;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        panic!("timed out waiting for {what}");
    }

    #[test]
    fn shared_flag_env_and_config() {
        assert!(!shared_enabled(false, None, false), "off by default");
        assert!(shared_enabled(true, None, false));
        assert!(shared_enabled(false, Some("1"), false));
        assert!(shared_enabled(false, None, true));
        // The environment can turn it off where the config has it on.
        for off in ["0", "false", "No", " off "] {
            assert!(!shared_enabled(false, Some(off), true), "{off:?}");
        }
        assert!(shared_enabled(true, Some("0"), false), "the flag wins");
        assert!(shared_enabled(false, Some(""), true), "an empty variable is no opinion");
    }

    /// One volume, a writing mount and a read-only mount at once: the
    /// reader sees what the writer does without remounting, cannot write,
    /// and a second writer is turned away.
    #[test]
    fn fuse_shared_writer_and_reader() {
        if !require_fuse() {
            return;
        }
        let rt = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
        let tmp = tempfile::tempdir().unwrap();
        let (mnt_w, mnt_r) = (tmp.path().join("w"), tmp.path().join("r"));
        std::fs::create_dir_all(&mnt_w).unwrap();
        std::fs::create_dir_all(&mnt_r).unwrap();
        let secret = Arc::new(StorageSecret::generate());
        let store: Arc<dyn BlobStore> = Arc::new(DirStore(tmp.path().join("blobs")));

        let vol = rt.block_on(Volume::open_shared(store.clone(), secret.clone(), "team", writer("a:/w"))).unwrap();
        let lease = vol.lease().unwrap();
        let w = mount_with(rt.handle().clone(), vol, &mnt_w, Extras::default()).unwrap();
        std::fs::write(mnt_w.join("first.txt"), b"one").unwrap();

        let vol = rt.block_on(Volume::open_shared(store.clone(), secret.clone(), "team", SharedMode::Reader)).unwrap();
        let fast = Extras { poll: Duration::from_millis(100), rescue_dir: None };
        let r = mount_with(rt.handle().clone(), vol, &mnt_r, fast).unwrap();
        assert_eq!(std::fs::read(mnt_r.join("first.txt")).unwrap(), b"one");

        // New files, new directories, renames and deletes all arrive.
        std::fs::create_dir(mnt_w.join("docs")).unwrap();
        std::fs::write(mnt_w.join("docs/second.txt"), b"two").unwrap();
        wait_for("the new file on the reader", || mnt_r.join("docs/second.txt").exists());
        assert_eq!(std::fs::read(mnt_r.join("docs/second.txt")).unwrap(), b"two");
        std::fs::rename(mnt_w.join("first.txt"), mnt_w.join("docs/first.txt")).unwrap();
        std::fs::remove_file(mnt_w.join("docs/second.txt")).unwrap();
        wait_for("the rename and the delete on the reader", || mnt_r.join("docs/first.txt").exists() && !mnt_r.join("docs/second.txt").exists() && !mnt_r.join("first.txt").exists());
        assert_eq!(std::fs::read(mnt_r.join("docs/first.txt")).unwrap(), b"one");

        // The reader cannot change anything.
        for err in [
            std::fs::write(mnt_r.join("nope.txt"), b"x").unwrap_err(),
            std::fs::remove_file(mnt_r.join("docs/first.txt")).unwrap_err(),
            std::fs::create_dir(mnt_r.join("nope")).unwrap_err(),
        ] {
            assert_eq!(err.raw_os_error(), Some(libc::EROFS), "{err}");
        }

        // A second writer is refused while the first is mounted...
        let err = rt.block_on(Volume::open_shared(store.clone(), secret.clone(), "team", writer("b:/w"))).err().expect("refused");
        assert!(matches!(err.downcast_ref::<VolumeError>(), Some(VolumeError::Held { host, .. }) if host == "a:/w"), "{err:#}");
        // ...and welcome once it unmounted and released the lease.
        w.umount_and_join().unwrap();
        rt.block_on(lease.release()).unwrap();
        let vol = rt.block_on(Volume::open_shared(store.clone(), secret.clone(), "team", writer("b:/w"))).unwrap();
        assert_eq!(vol.lease().unwrap().epoch(), 2);
        let w = mount_with(rt.handle().clone(), vol, &mnt_w, Extras::default()).unwrap();
        std::fs::write(mnt_w.join("third.txt"), b"three").unwrap();
        // The reader that was mounted all along follows the new writer too.
        wait_for("the second writer's file on the reader", || mnt_r.join("third.txt").exists());
        w.umount_and_join().unwrap();
        r.umount_and_join().unwrap();
    }

    /// A writer whose volume was taken from under it stops writing and
    /// keeps the file it could not store.
    #[test]
    fn fuse_fenced_writer_keeps_unsaved_files() {
        use std::io::Write;
        if !require_fuse() {
            return;
        }
        let rt = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
        let tmp = tempfile::tempdir().unwrap();
        let mnt = tmp.path().join("mnt");
        let rescue = tmp.path().join("rescue");
        std::fs::create_dir_all(&mnt).unwrap();
        let secret = Arc::new(StorageSecret::generate());
        let store: Arc<dyn BlobStore> = Arc::new(DirStore(tmp.path().join("blobs")));

        let vol = rt.block_on(Volume::open_shared(store.clone(), secret.clone(), "team", writer("a:/mnt"))).unwrap();
        let extras = Extras { poll: Duration::from_secs(5), rescue_dir: Some(rescue.clone()) };
        let session = mount_with(rt.handle().clone(), vol, &mnt, extras).unwrap();
        std::fs::write(mnt.join("kept.txt"), b"stored fine").unwrap();
        assert!(!rescue.exists(), "nothing is kept locally while the lease holds");

        // Another mount writes the volume's directory underneath this one.
        let mut other = rt.block_on(Volume::open(store.clone(), secret.clone(), "team")).unwrap();
        rt.block_on(other.write("theirs.txt", b"from the other mount")).unwrap();

        let mut f = std::fs::File::create(mnt.join("docs.txt")).unwrap();
        f.write_all(b"an hour of work").unwrap();
        let err = f.sync_all().unwrap_err();
        assert_eq!(err.raw_os_error(), Some(libc::EROFS), "{err}");
        drop(f);
        // The work is on this machine, private to the user, and not lost.
        assert_eq!(std::fs::read(rescue.join("docs.txt")).unwrap(), b"an hour of work");
        // The other mount's file is intact and this one's never got in.
        assert_eq!(std::fs::read(mnt.join("theirs.txt")).unwrap(), b"from the other mount");
        assert!(std::fs::create_dir(mnt.join("more")).is_err(), "a fenced mount stays read-only");
        session.umount_and_join().unwrap();
        let v = rt.block_on(Volume::open(store.clone(), secret.clone(), "team")).unwrap();
        let names: Vec<&str> = v.index.files.keys().map(String::as_str).collect();
        assert_eq!(names, vec!["kept.txt", "theirs.txt"]);
    }
    /// A store that checks free disk space before every write, as the
    /// network store's chunk store does.
    struct ProbingStore(DirStore);

    #[async_trait::async_trait]
    impl BlobStore for ProbingStore {
        async fn put_signed(&self, seed: Zeroizing<[u8; 32]>, name: &str, blob: Vec<u8>) -> Result<String> {
            let (_, total) = c0mpute_store::free_space_at(&self.0.0);
            assert!(total > 0);
            self.0.put_signed(seed, name, blob).await
        }
        async fn try_get(&self, site_id: &str) -> Result<Option<Vec<u8>>> {
            self.0.try_get(site_id).await
        }
    }

    /// Storing a file checks free disk space on the thread that serves the
    /// mount. That check used to stat every mounted filesystem, this mount
    /// included, so the thread waited for its own answer and every write
    /// through a real mount hung forever (found live on 2026-12-21; the
    /// other tests here use a store that never checks).
    #[test]
    fn fuse_write_does_not_wait_on_its_own_mount() {
        if !require_fuse() {
            return;
        }
        let rt = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
        let tmp = tempfile::tempdir().unwrap();
        let mnt = tmp.path().join("mnt");
        std::fs::create_dir_all(&mnt).unwrap();
        let secret = Arc::new(StorageSecret::generate());
        let store: Arc<dyn BlobStore> = Arc::new(ProbingStore(DirStore(tmp.path().join("blobs"))));
        let vol = rt.block_on(Volume::open(store.clone(), secret.clone(), "test")).unwrap();
        let session = mount_with(rt.handle().clone(), vol, &mnt, Extras::default()).unwrap();

        let (tx, rx) = std::sync::mpsc::channel();
        let file = mnt.join("report.txt");
        std::thread::spawn(move || {
            let _ = tx.send(std::fs::write(&file, b"stored").and_then(|()| std::fs::read(&file)));
        });
        match rx.recv_timeout(Duration::from_secs(30)) {
            Ok(res) => assert_eq!(res.unwrap(), b"stored"),
            Err(_) => {
                // Let the test process end instead of hanging on the mount.
                let _ = std::process::Command::new("fusermount3").args(["-u", "-z"]).arg(&mnt).status();
                panic!("a write through the mount did not finish in 30 s: the mount is waiting on itself");
            }
        }
        session.umount_and_join().unwrap();
    }
}
