//! Streaming a stateful app's state between its holders (DIP 0047 phase 2).
//!
//! An app opts in with `C0MPUTE_REPLICATION=stream` in its record's public
//! environment ([`super::record::AppRecord::streams`]). Its standbys then run
//! the container too, as followers, and the container's own replication
//! protocol (Postgres physical streaming for `c0mpute db`) runs between the
//! primary's container and each follower's, carried over the authenticated
//! c0mpute connection between the two nodes. Nothing listens on a network
//! port: each side sees a Unix socket in a directory the node bind-mounts.
//!
//! Per app, under `<apps dir>/ctl/<app id>/`, four directories, each its own
//! bind mount (so the container cannot swap one for a link):
//!
//! * `pg` (read-write, `/run/c0mpute/pg`): the primary's Postgres puts its
//!   socket here (`unix_socket_directories`). The primary's node connects to
//!   it, never following a link the container may have planted
//!   ([`connect_socket`]).
//! * `up` (read-only, `/run/c0mpute/up`): on a follower, the node listens on
//!   `up/.s.PGSQL.5432`; every connection the follower's Postgres makes there
//!   (`primary_conninfo host=/run/c0mpute/up`) becomes one [`PROTOCOL`]
//!   stream to the current primary's node, which admits it only from a live
//!   holder of the app, for the epoch it runs at ([`admit`]).
//! * `arch` (read-write, `/run/c0mpute/arch`): with the WAL archive on, the
//!   primary's finished WAL segments and base backups, which its node moves
//!   into encrypted c0mpute storage ([`super::archive`]).
//! * `io` (read-write, `/run/c0mpute/io`): the container writes
//!   `status.json` (role, WAL position, standbys and their lag), which the
//!   node reads ([`read_status`]) and gossips ([`super::placement::WalPos`]);
//!   on the primary the node writes `standbys.json` (the tags of the current
//!   holders, for `synchronous_standby_names`).
//!
//! Fencing: a follower only ever streams from the primary its node sees
//! running at the highest epoch; the primary's node refuses a stream for any
//! other epoch, and once a higher-epoch primary appears the old one's
//! container is removed (the usual step-down). An old primary that comes back
//! is a follower with a diverged data directory, which the container throws
//! away for a fresh base backup.

use std::io;
#[cfg(unix)]
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::placement::{AppRole, StandbyLag, WalPos};

/// The libp2p protocol a follower's node opens to the primary's node.
pub const PROTOCOL: &str = "/c0mpute/apps-sock/1.0.0";
/// The socket file name Postgres uses in a socket directory (port 5432).
pub const SOCKET: &str = ".s.PGSQL.5432";
/// Where the control directories appear inside the container.
pub const MOUNT_ROOT: &str = "/run/c0mpute";
/// Largest `status.json` read.
const MAX_STATUS: u64 = 64 * 1024;
/// Longest Unix socket path (`sun_path` is 108 bytes with its NUL).
const MAX_SUN_PATH: usize = 107;
/// Longest hello line.
pub const MAX_HELLO: usize = 1024;

/// The control directories of one app on this node.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CtlDir {
    root: PathBuf,
}

impl CtlDir {
    pub fn new(apps_dir: &Path, app_id: &str) -> Self {
        CtlDir { root: apps_dir.join("ctl").join(app_id) }
    }
    pub fn root(&self) -> &Path {
        &self.root
    }
    pub fn pg(&self) -> PathBuf {
        self.root.join("pg")
    }
    pub fn up(&self) -> PathBuf {
        self.root.join("up")
    }
    pub fn io(&self) -> PathBuf {
        self.root.join("io")
    }
    /// WAL segments and base backups the primary's Postgres archives
    /// (read-write, `/run/c0mpute/arch`; see [`super::archive`]).
    pub fn arch(&self) -> PathBuf {
        self.root.join("arch")
    }
    /// An app's private database sockets: `db/<name>/.s.PGSQL.5432`, mounted
    /// read-only at `/run/c0mpute/db` ([`db_mount_args`](Self::db_mount_args)).
    pub fn db(&self) -> PathBuf {
        self.root.join("db")
    }

    /// Create `db/<name>` for each linked database (only this node writes there).
    pub fn prepare_db(&self, names: &[String]) -> io::Result<()> {
        for dir in std::iter::once(self.db()).chain(names.iter().map(|n| self.db().join(n))) {
            if std::fs::symlink_metadata(&dir).is_ok_and(|m| !m.is_dir()) {
                std::fs::remove_file(&dir)?;
            }
            std::fs::create_dir_all(&dir)?;
            set_mode(&dir, 0o755)?;
        }
        Ok(())
    }

    pub fn db_mount_args(&self) -> Vec<String> {
        vec!["--volume".into(), format!("{}:{MOUNT_ROOT}/db:ro", self.db().display())]
    }

    /// The private database socket paths fit in `sun_path`.
    pub fn db_fits(&self, name: &str) -> bool {
        self.db().join(name).join(SOCKET).as_os_str().len() <= MAX_SUN_PATH
    }

    /// The socket paths fit in `sun_path` (a long data dir would make every
    /// bind or connect fail later, so streaming is not offered at all).
    pub fn fits(&self) -> bool {
        [self.pg(), self.up()].iter().all(|d| d.join(SOCKET).as_os_str().len() <= MAX_SUN_PATH)
    }

    /// Create the directories: `pg` and `io` writable by the container's
    /// user (whatever uid it runs as), `up` only by this node.
    pub fn prepare(&self) -> io::Result<()> {
        for (dir, mode) in [(self.pg(), 0o777), (self.io(), 0o777), (self.arch(), 0o777), (self.up(), 0o755)] {
            // A link where a directory belongs is not ours: replace it.
            if std::fs::symlink_metadata(&dir).is_ok_and(|m| !m.is_dir()) {
                std::fs::remove_file(&dir)?;
            }
            std::fs::create_dir_all(&dir)?;
            set_mode(&dir, mode)?;
        }
        Ok(())
    }

    /// `docker create` arguments that mount the three directories.
    pub fn mount_args(&self) -> Vec<String> {
        let mut a = Vec::new();
        for (dir, name, ro) in [(self.pg(), "pg", false), (self.up(), "up", true), (self.io(), "io", false), (self.arch(), "arch", false)] {
            a.push("--volume".to_string());
            a.push(format!("{}:{MOUNT_ROOT}/{name}{}", dir.display(), if ro { ":ro" } else { "" }));
        }
        a
    }

    pub fn remove(&self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

/// `0/3000060` -> `0x3000060`.
pub fn parse_lsn(s: &str) -> Option<u64> {
    let (hi, lo) = s.trim().split_once('/')?;
    let hi = u64::from_str_radix(hi, 16).ok()?;
    let lo = u64::from_str_radix(lo, 16).ok()?;
    if hi > u32::MAX as u64 || lo > u32::MAX as u64 {
        return None;
    }
    Some((hi << 32) | lo)
}

/// What the container says about itself in `io/status.json`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
pub struct ContainerStatus {
    #[serde(default)]
    pub role: String,
    /// Written (primary) or replayed (standby) LSN, `X/Y`.
    #[serde(default)]
    pub lsn: String,
    /// A standby: its WAL receiver is streaming.
    #[serde(default)]
    pub streaming: bool,
    /// Unix milliseconds the container wrote this.
    #[serde(default)]
    pub at: u64,
    /// Primary: "off", "on", "strict" or "degraded".
    #[serde(default)]
    pub sync: Option<String>,
    #[serde(default)]
    pub standbys: Vec<StatusStandby>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize)]
pub struct StatusStandby {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub replay_lsn: String,
    #[serde(default)]
    pub replay_lag_ms: Option<u64>,
    #[serde(default)]
    pub sync_state: String,
}

/// A status older than this is not believed (the container hung or exited).
pub const STATUS_MAX_AGE_MS: u64 = 30_000;

/// What a node gossips for its copy, from the container's status and what
/// the node itself saw of the stream. `followed`: the epoch of the primary
/// this follower's tunnel last carried WAL from, and when (unix seconds).
pub fn wal_pos(role: AppRole, epoch: u64, st: Option<&ContainerStatus>, followed: Option<(u64, u64)>, now_ms: u64) -> Option<WalPos> {
    let st = st.filter(|s| s.at + STATUS_MAX_AGE_MS >= now_ms);
    match role {
        AppRole::Primary => {
            let st = st?;
            let lsn = parse_lsn(&st.lsn)?;
            let standbys = st
                .standbys
                .iter()
                .filter(|s| s.name.starts_with("c0_") && s.name.len() <= 32)
                .map(|s| {
                    let at = parse_lsn(&s.replay_lsn).unwrap_or(0);
                    StandbyLag {
                        tag: s.name.clone(),
                        lsn: at,
                        lag_bytes: lsn.saturating_sub(at),
                        lag_ms: s.replay_lag_ms,
                        sync_state: s.sync_state.chars().take(16).collect(),
                    }
                })
                .take(8)
                .collect();
            Some(WalPos {
                epoch,
                lsn,
                streaming: false,
                streamed_at: 0,
                standbys,
                sync: st.sync.as_ref().map(|s| s.chars().take(16).collect()),
            })
        }
        AppRole::Standby => {
            // A follower that never streamed has nothing to offer a failover.
            let (fepoch, fat) = followed?;
            // A former primary's status can still be on disk during bootstrap.
            let st = st.filter(|s| s.role == "standby");
            let lsn = st.and_then(|s| parse_lsn(&s.lsn)).unwrap_or(0);
            Some(WalPos {
                epoch: fepoch,
                lsn,
                streaming: st.is_some_and(|s| s.streaming),
                streamed_at: fat,
                standbys: Vec::new(),
                sync: None,
            })
        }
    }
}

/// chmod on Unix; nothing elsewhere (apps run on Linux, see [`Stream`]).
fn set_mode(path: &Path, mode: u32) -> io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        // Postgres takes `pg` and `io` over when its container starts, and
        // only an owner may change a mode: asking again for the mode they
        // already have failed every later start of the app on a worker that is
        // not root. Two databases stayed down for five days (2026-12-25).
        if std::fs::metadata(path)?.permissions().mode() & 0o7777 == mode {
            return Ok(());
        }
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode))
    }
    #[cfg(not(unix))]
    {
        let _ = (path, mode);
        Ok(())
    }
}

/// The Unix socket types the database tunnels use. Apps run on Linux; on
/// Windows this module still builds (the node binary ships there), the
/// types cannot be constructed and every bind or connect says unsupported.
#[cfg(unix)]
pub use std::os::unix::net::{UnixListener as StdListener, UnixStream as StdStream};
#[cfg(unix)]
pub use tokio::net::{UnixListener as Listener, UnixStream as Stream};
#[cfg(not(unix))]
pub use nounix::{Listener, StdListener, StdStream, Stream};

#[cfg(not(unix))]
fn unsupported() -> io::Error {
    io::Error::new(io::ErrorKind::Unsupported, "unix sockets: apps run on Linux")
}

#[cfg(not(unix))]
mod nounix {
    use std::io;
    use std::pin::Pin;
    use std::task::{Context, Poll};

    pub enum StdListener {}
    pub enum StdStream {}
    pub enum Listener {}
    pub enum Stream {}

    impl StdListener {
        pub fn set_nonblocking(&self, _: bool) -> io::Result<()> {
            match *self {}
        }
    }
    impl StdStream {
        pub fn set_nonblocking(&self, _: bool) -> io::Result<()> {
            match *self {}
        }
    }
    impl Listener {
        pub fn from_std(l: StdListener) -> io::Result<Self> {
            match l {}
        }
        pub async fn accept(&self) -> io::Result<(Stream, ())> {
            match *self {}
        }
    }
    impl Stream {
        pub fn from_std(s: StdStream) -> io::Result<Self> {
            match s {}
        }
    }
    impl tokio::io::AsyncRead for Stream {
        fn poll_read(self: Pin<&mut Self>, _: &mut Context<'_>, _: &mut tokio::io::ReadBuf<'_>) -> Poll<io::Result<()>> {
            match *self.get_mut() {}
        }
    }
    impl tokio::io::AsyncWrite for Stream {
        fn poll_write(self: Pin<&mut Self>, _: &mut Context<'_>, _: &[u8]) -> Poll<io::Result<usize>> {
            match *self.get_mut() {}
        }
        fn poll_flush(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<io::Result<()>> {
            match *self.get_mut() {}
        }
        fn poll_shutdown(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<io::Result<()>> {
            match *self.get_mut() {}
        }
    }
}

// O_PATH is Linux only. Apps run on Linux; elsewhere this module still builds, a
// directory opens with O_RDONLY and a socket cannot be opened (so nothing connects).
#[cfg(target_os = "linux")]
const O_PATH: i32 = libc::O_PATH;
#[cfg(all(unix, not(target_os = "linux")))]
const O_PATH: i32 = libc::O_RDONLY;

#[cfg(unix)]
fn open_dir_nofollow(dir: &Path) -> io::Result<OwnedFd> {
    let c = std::ffi::CString::new(dir.as_os_str().as_encoded_bytes()).map_err(|_| io::Error::from(io::ErrorKind::InvalidInput))?;
    // SAFETY: a valid NUL-terminated path; the fd is owned on success.
    let fd = unsafe { libc::open(c.as_ptr(), O_PATH | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC) };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: fd was just returned by open and is not owned elsewhere.
    Ok(unsafe { OwnedFd::from_raw_fd(fd) })
}

#[cfg(unix)]
fn openat(dir: &OwnedFd, name: &str, flags: i32, mode: libc::c_uint) -> io::Result<OwnedFd> {
    if name.contains('/') || name == ".." || name == "." || name.is_empty() {
        return Err(io::Error::from(io::ErrorKind::InvalidInput));
    }
    let c = std::ffi::CString::new(name).map_err(|_| io::Error::from(io::ErrorKind::InvalidInput))?;
    // SAFETY: dir is an open directory fd, c is NUL-terminated.
    let fd = unsafe { libc::openat(dir.as_raw_fd(), c.as_ptr(), flags | libc::O_NOFOLLOW | libc::O_CLOEXEC, mode) };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: fd was just returned by openat.
    Ok(unsafe { OwnedFd::from_raw_fd(fd) })
}

#[cfg(unix)]
fn fstat(fd: &OwnedFd) -> io::Result<libc::stat> {
    // SAFETY: zeroed stat is a valid out-parameter for fstat.
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    // SAFETY: fd is open; st is a valid pointer.
    if unsafe { libc::fstat(fd.as_raw_fd(), &mut st) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(st)
}

/// Open a regular file in a container-writable directory without following
/// links. Limit reads to the initial size even if the writer keeps appending.
#[cfg(not(unix))]
pub fn open_contained(_dir: &Path, _name: &str) -> io::Result<std::io::Take<std::fs::File>> {
    Err(unsupported())
}

#[cfg(unix)]
pub fn open_contained(dir: &Path, name: &str) -> io::Result<std::io::Take<std::fs::File>> {
    use std::io::Read;
    let d = open_dir_nofollow(dir)?;
    let fd = openat(&d, name, libc::O_RDONLY | libc::O_NONBLOCK, 0)?;
    let st = fstat(&fd)?;
    if st.st_mode & libc::S_IFMT != libc::S_IFREG || st.st_size < 0 {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "not a regular file"));
    }
    Ok(std::fs::File::from(fd).take(st.st_size as u64))
}

pub fn read_contained(dir: &Path, name: &str, max: u64) -> io::Result<Vec<u8>> {
    use std::io::Read;
    let mut file = open_contained(dir, name)?;
    if file.limit() > max {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "file too large"));
    }
    let mut out = Vec::new();
    file.read_to_end(&mut out)?;
    Ok(out)
}

/// Write `name` in `dir` (a directory the container can write) without
/// following a link: a new file, renamed over the old name (a rename
/// replaces a link, it never writes through one).
#[cfg(not(unix))]
pub fn write_contained(_dir: &Path, _name: &str, _bytes: &[u8]) -> io::Result<()> {
    Err(unsupported())
}

/// [`write_contained`] (Unix).
#[cfg(unix)]
pub fn write_contained(dir: &Path, name: &str, bytes: &[u8]) -> io::Result<()> {
    use std::io::Write;
    let d = open_dir_nofollow(dir)?;
    let tmp = format!(".{name}.{}.tmp", std::process::id());
    let c_tmp = std::ffi::CString::new(tmp.clone()).map_err(|_| io::Error::from(io::ErrorKind::InvalidInput))?;
    let c_name = std::ffi::CString::new(name).map_err(|_| io::Error::from(io::ErrorKind::InvalidInput))?;
    // A leftover temp (or something planted there) goes first.
    // SAFETY: valid dir fd and NUL-terminated name.
    unsafe { libc::unlinkat(d.as_raw_fd(), c_tmp.as_ptr(), 0) };
    let fd = openat(&d, &tmp, libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL, 0o644)?;
    let mut f = std::fs::File::from(fd);
    f.write_all(bytes)?;
    drop(f);
    // SAFETY: both names are relative to the same open directory.
    if unsafe { libc::renameat(d.as_raw_fd(), c_tmp.as_ptr(), d.as_raw_fd(), c_name.as_ptr()) } != 0 {
        let e = io::Error::last_os_error();
        // SAFETY: as above.
        unsafe { libc::unlinkat(d.as_raw_fd(), c_tmp.as_ptr(), 0) };
        return Err(e);
    }
    Ok(())
}

/// The container's status, if it wrote a believable one.
pub fn read_status(ctl: &CtlDir) -> Option<ContainerStatus> {
    let bytes = read_contained(&ctl.io(), "status.json", MAX_STATUS).ok()?;
    serde_json::from_slice(&bytes).ok()
}

/// Tell the primary's container which standbys may acknowledge commits.
pub fn write_standbys(ctl: &CtlDir, tags: &[String]) -> io::Result<()> {
    let body = serde_json::to_vec(&serde_json::json!({ "names": tags })).unwrap_or_default();
    // Unchanged: leave the file (and its mtime) alone.
    if read_contained(&ctl.io(), "standbys.json", MAX_STATUS).ok().as_deref() == Some(&body[..]) {
        return Ok(());
    }
    write_contained(&ctl.io(), "standbys.json", &body)
}

/// Connect to the socket `name` in `dir`, a directory the container can
/// write, without following a link it may have put there (a link to the
/// host's docker socket would otherwise hand a holder the host). The socket
/// is opened `O_PATH`, checked to be a socket, and connected through
/// `/proc/self/fd`, which reaches exactly that inode.
#[cfg(not(unix))]
pub async fn connect_socket(_dir: &Path, _name: &str) -> io::Result<Stream> {
    Err(unsupported())
}

/// How long [`connect_socket`] waits for the socket to take the connection.
pub const CONNECT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);

/// [`connect_socket`] (Unix).
///
/// The connect never blocks the calling thread. It used to be a blocking
/// `connect(2)`, made from async tasks: when the container behind the socket
/// was paused or hung its listen backlog filled, and every further connect
/// slept in the kernel (`unix_wait_for_peer`) on a runtime worker thread
/// with no timeout. Sixteen of them stopped a whole node for good on
/// 2026-12-20 (#896). A full backlog is now an error at once, and anything
/// slower gives up after [`CONNECT_TIMEOUT`].
#[cfg(unix)]
pub async fn connect_socket(dir: &Path, name: &str) -> io::Result<Stream> {
    let d = open_dir_nofollow(dir)?;
    let fd = openat(&d, name, O_PATH, 0)?;
    let st = fstat(&fd)?;
    if st.st_mode & libc::S_IFMT != libc::S_IFSOCK {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "not a socket"));
    }
    // `fd` stays open until the connect is over: the path names that inode.
    let path = format!("/proc/self/fd/{}", fd.as_raw_fd());
    match tokio::time::timeout(CONNECT_TIMEOUT, Stream::connect(&path)).await {
        Ok(r) => r,
        Err(_) => Err(io::Error::new(io::ErrorKind::TimedOut, "the socket did not take the connection in time")),
    }
}

/// Listen on `up/.s.PGSQL.5432` for the follower's Postgres. `up` is mounted
/// read-only into the container, so only this node changes it.
pub fn bind_follower(ctl: &CtlDir) -> io::Result<StdListener> {
    bind_socket(&ctl.up())
}

/// Listen on `<dir>/.s.PGSQL.5432`, reachable by any uid in the container.
#[cfg(not(unix))]
pub fn bind_socket(_dir: &Path) -> io::Result<StdListener> {
    Err(unsupported())
}

/// [`bind_socket`] (Unix).
#[cfg(unix)]
pub fn bind_socket(dir: &Path) -> io::Result<StdListener> {
    let path = dir.join(SOCKET);
    let _ = std::fs::remove_file(&path);
    let l = StdListener::bind(&path)?;
    // Postgres in the container runs as its own uid.
    set_mode(&path, 0o777)?;
    l.set_nonblocking(true)?;
    Ok(l)
}

/// What a follower's node says when it opens [`PROTOCOL`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Hello {
    pub v: u8,
    pub app_id: String,
    /// The epoch of the primary this stream is for.
    pub epoch: u64,
    pub purpose: Purpose,
    /// [`Purpose::App`]: the app whose container is connecting.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_app: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Purpose {
    /// A standby's replication connection (and its base backup).
    Replication,
    /// An app on c0mpute reaching its database without the public gateway.
    App,
}

/// What the primary's node knows when it decides on a [`Hello`].
#[derive(Clone, Debug, Default)]
pub struct AdmitView {
    /// This node holds the app, streaming on, as primary at this epoch, with
    /// its container running.
    pub primary_epoch: Option<u64>,
    /// The remote is a live holder of the app (in this node's view).
    pub peer_holds: bool,
    /// The remote is on the app's host list (or the list is empty).
    pub peer_allowed: bool,
    /// [`Purpose::App`]: the database admits the connecting app (both sides
    /// say so, [`super::record::AppRecord::admits_client`]).
    pub client_admitted: bool,
    /// [`Purpose::App`]: the remote runs that app now (a live holder of it
    /// running its container).
    pub peer_runs_client: bool,
}

/// Admit a replication stream: only from a live, allowed holder of the app,
/// and only for the epoch this node is primary at. A follower that still
/// targets an older primary, or a node that is no longer primary, is refused.
pub fn admit(hello: &Hello, v: &AdmitView) -> Result<(), &'static str> {
    if hello.v != 1 || !super::record::valid_app_id(&hello.app_id) {
        return Err("bad hello");
    }
    let Some(epoch) = v.primary_epoch else {
        return Err("not the primary of this app here");
    };
    if hello.epoch != epoch {
        return Err("wrong epoch: this primary runs another one");
    }
    if hello.purpose == Purpose::App {
        // A database's own holders have no business here, only the client
        // app's: the app on both lists, from a node that runs it now.
        if !hello.from_app.as_deref().is_some_and(super::record::valid_app_id) {
            return Err("bad hello");
        }
        if !v.client_admitted {
            return Err("this database does not admit that app (C0MPUTE_DATABASES on the app, same owner or C0MPUTE_DB_CLIENTS on the database)");
        }
        if !v.peer_runs_client {
            return Err("not running that app");
        }
        return Ok(());
    }
    if hello.from_app.is_some() {
        return Err("bad hello");
    }
    if !v.peer_allowed {
        return Err("not on the app's host list");
    }
    if !v.peer_holds {
        return Err("not a holder of this app");
    }
    Ok(())
}

/// Pipe a libp2p stream and a Unix socket both ways until either side
/// closes. `on_down` is called with the byte count of every chunk that
/// arrives from the libp2p side (the primary, for a follower). Returns the
/// bytes moved each way.
pub async fn pipe<S, F>(s: S, unix: Stream, mut on_down: F) -> (u64, u64)
where
    S: futures::AsyncRead + futures::AsyncWrite + Unpin + Send,
    F: FnMut(usize) + Send,
{
    use futures::{AsyncReadExt, AsyncWriteExt};
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
    let (mut sr, mut sw) = s.split();
    let (mut ur, mut uw) = tokio::io::split(unix);
    let from_stream = async {
        let mut buf = vec![0u8; 64 * 1024];
        let mut total = 0u64;
        loop {
            let n = match sr.read(&mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(n) => n,
            };
            on_down(n);
            if uw.write_all(&buf[..n]).await.is_err() {
                break;
            }
            total += n as u64;
        }
        let _ = uw.shutdown().await;
        total
    };
    let to_stream = async {
        let mut buf = vec![0u8; 64 * 1024];
        let mut total = 0u64;
        loop {
            let n = match ur.read(&mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(n) => n,
            };
            if sw.write_all(&buf[..n]).await.is_err() || sw.flush().await.is_err() {
                break;
            }
            total += n as u64;
        }
        let _ = sw.close().await;
        total
    };
    // The Postgres protocol has no half-close: either side ending ends it.
    tokio::select! {
        a = from_stream => (a, 0),
        b = to_stream => (0, b),
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    fn hello(epoch: u64) -> Hello {
        Hello { v: 1, app_id: "0123456789abcdef0123".into(), epoch, purpose: Purpose::Replication, from_app: None }
    }

    /// A directory with the right mode is left alone, whoever owns it: `/` is
    /// root's, and a test that is not root may not change it.
    #[cfg(unix)]
    #[test]
    fn a_mode_that_is_right_already_needs_no_owner() {
        use std::os::unix::fs::PermissionsExt;
        let root = std::fs::metadata("/").unwrap().permissions().mode() & 0o7777;
        set_mode(Path::new("/"), root).unwrap();
        let tmp = tempfile::tempdir().unwrap();
        set_mode(tmp.path(), 0o755).unwrap();
        assert_eq!(std::fs::metadata(tmp.path()).unwrap().permissions().mode() & 0o7777, 0o755);
    }

    #[test]
    fn lsns_parse_to_their_64_bit_position() {
        assert_eq!(parse_lsn("0/3000060"), Some(0x3000060));
        assert_eq!(parse_lsn("1/0"), Some(1 << 32));
        assert_eq!(parse_lsn("A/FF"), Some((10 << 32) | 0xFF));
        assert!(parse_lsn("0/3000060") < parse_lsn("1/0"));
        for bad in ["", "3000060", "0/xyz", "100000000/0", "0/1/2"] {
            assert_eq!(parse_lsn(bad), None, "{bad}");
        }
    }

    #[test]
    fn replication_streams_are_admitted_only_from_holders_for_the_current_epoch() {
        let ok = AdmitView { primary_epoch: Some(7), peer_holds: true, peer_allowed: true, ..Default::default() };
        assert_eq!(admit(&hello(7), &ok), Ok(()));
        // Fencing: a follower still aimed at an older (or newer) primary is refused.
        assert!(admit(&hello(6), &ok).is_err());
        assert!(admit(&hello(8), &ok).is_err());
        // A node that is not (or no longer) the primary admits nothing.
        assert!(admit(&hello(7), &AdmitView { primary_epoch: None, ..ok.clone() }).is_err());
        // Strangers and peers off the host list get nothing.
        assert!(admit(&hello(7), &AdmitView { peer_holds: false, ..ok.clone() }).is_err());
        assert!(admit(&hello(7), &AdmitView { peer_allowed: false, ..ok.clone() }).is_err());
        let mut bad = hello(7);
        bad.app_id = "../etc".into();
        assert!(admit(&bad, &ok).is_err());
        bad = hello(7);
        bad.v = 2;
        assert!(admit(&bad, &ok).is_err());
    }

    #[test]
    fn app_connections_need_an_admitted_app_run_by_the_connecting_node() {
        let app = Hello { purpose: Purpose::App, from_app: Some("abcdefabcdefabcdef01".into()), ..hello(7) };
        let ok = AdmitView { primary_epoch: Some(7), client_admitted: true, peer_runs_client: true, ..Default::default() };
        assert_eq!(admit(&app, &ok), Ok(()), "no need to hold the database: the app's node connects");
        assert!(admit(&app, &AdmitView { client_admitted: false, ..ok.clone() }).is_err());
        assert!(admit(&app, &AdmitView { peer_runs_client: false, ..ok.clone() }).is_err());
        assert!(admit(&Hello { epoch: 6, ..app.clone() }, &ok).is_err(), "fenced like replication");
        assert!(admit(&app, &AdmitView { primary_epoch: None, ..ok.clone() }).is_err());
        assert!(admit(&Hello { from_app: None, ..app.clone() }, &ok).is_err());
        assert!(admit(&Hello { from_app: Some("nope".into()), ..app.clone() }, &ok).is_err());
        // An admitted client is still not a replication peer.
        let repl = Hello { from_app: Some("abcdefabcdefabcdef01".into()), ..hello(7) };
        assert!(admit(&repl, &AdmitView { peer_holds: true, peer_allowed: true, ..ok }).is_err());
    }

    #[test]
    fn the_hello_round_trips_as_one_json_line() {
        let h = hello(3);
        let line = serde_json::to_string(&h).unwrap();
        assert!(!line.contains('\n') && line.len() < MAX_HELLO);
        assert!(line.contains("\"purpose\":\"replication\""));
        assert_eq!(serde_json::from_str::<Hello>(&line).unwrap(), h);
    }

    fn status(role: &str, lsn: &str, at: u64) -> ContainerStatus {
        ContainerStatus { role: role.into(), lsn: lsn.into(), at, ..Default::default() }
    }

    #[test]
    fn lag_is_reported_per_standby_from_the_primarys_view() {
        let mut st = status("primary", "0/5000000", 1_000_000);
        st.sync = Some("on".into());
        st.standbys = vec![
            StatusStandby { name: "c0_aaaaaaaaaaaa".into(), replay_lsn: "0/4FFF000".into(), replay_lag_ms: Some(12), sync_state: "quorum".into() },
            StatusStandby { name: "c0_bbbbbbbbbbbb".into(), replay_lsn: "0/5000000".into(), replay_lag_ms: None, sync_state: "quorum".into() },
            // Not ours (a name the container made up): not reported.
            StatusStandby { name: "walreceiver".into(), replay_lsn: "0/1".into(), ..Default::default() },
        ];
        let w = wal_pos(AppRole::Primary, 4, Some(&st), None, 1_000_500).unwrap();
        assert_eq!((w.epoch, w.lsn, w.sync.as_deref()), (4, 0x5000000, Some("on")));
        assert_eq!(w.standbys.len(), 2);
        assert_eq!(w.standbys[0].lag_bytes, 0x1000);
        assert_eq!(w.standbys[0].lag_ms, Some(12));
        assert_eq!(w.standbys[1].lag_bytes, 0);
        // A stale status (the container hung) says nothing.
        assert_eq!(wal_pos(AppRole::Primary, 4, Some(&st), None, 1_000_000 + STATUS_MAX_AGE_MS + 1), None);
    }

    #[test]
    fn a_followers_position_carries_the_epoch_its_node_saw_it_stream_from() {
        let mut st = status("standby", "0/4FFF000", 2_000_000);
        st.streaming = true;
        // Never streamed through this node: nothing to offer a failover.
        assert_eq!(wal_pos(AppRole::Standby, 0, Some(&st), None, 2_000_000), None);
        let w = wal_pos(AppRole::Standby, 0, Some(&st), Some((4, 1999)), 2_000_000).unwrap();
        assert_eq!((w.epoch, w.lsn, w.streaming, w.streamed_at), (4, 0x4FFF000, true, 1999));
        let old_primary = status("primary", "5/FFFF", 2_000_000);
        let old = wal_pos(AppRole::Standby, 0, Some(&old_primary), Some((4, 1999)), 2_000_000).unwrap();
        assert_eq!((old.lsn, old.streaming), (0, false));
        // Status gone stale (container down): still the epoch and time it last streamed, LSN unknown.
        let w = wal_pos(AppRole::Standby, 0, Some(&st), Some((4, 1999)), 9_000_000).unwrap();
        assert_eq!((w.lsn, w.streaming), (0, false));
    }

    #[test]
    fn mounts_are_three_separate_dirs_and_up_is_read_only() {
        let c = CtlDir::new(Path::new("/var/lib/c0/apps"), "0123456789abcdef0123");
        let a = c.mount_args();
        assert_eq!(a.len(), 8);
        assert!(a.contains(&"/var/lib/c0/apps/ctl/0123456789abcdef0123/pg:/run/c0mpute/pg".to_string()));
        assert!(a.contains(&"/var/lib/c0/apps/ctl/0123456789abcdef0123/up:/run/c0mpute/up:ro".to_string()));
        assert!(a.contains(&"/var/lib/c0/apps/ctl/0123456789abcdef0123/io:/run/c0mpute/io".to_string()));
        assert!(c.fits());
        let long = CtlDir::new(&Path::new("/x").join("y".repeat(80)), "0123456789abcdef0123");
        assert!(!long.fits(), "a socket path past sun_path is caught up front");
    }

    #[test]
    fn contained_files_never_follow_links_the_container_plants() {
        let t = tempfile::tempdir().unwrap();
        let c = CtlDir::new(t.path(), "0123456789abcdef0123");
        c.prepare().unwrap();
        let secret = t.path().join("host-secret");
        std::fs::write(&secret, b"{\"role\":\"primary\"}").unwrap();
        // status.json as a link to a host file: not read.
        std::os::unix::fs::symlink(&secret, c.io().join("status.json")).unwrap();
        assert!(read_status(&c).is_none());
        // standbys.json as a link to a host file: replaced, the host file untouched.
        std::os::unix::fs::symlink(&secret, c.io().join("standbys.json")).unwrap();
        write_standbys(&c, &["c0_aaaaaaaaaaaa".into()]).unwrap();
        assert_eq!(std::fs::read(&secret).unwrap(), b"{\"role\":\"primary\"}");
        assert!(!std::fs::symlink_metadata(c.io().join("standbys.json")).unwrap().file_type().is_symlink());
        assert_eq!(std::fs::read_to_string(c.io().join("standbys.json")).unwrap(), r#"{"names":["c0_aaaaaaaaaaaa"]}"#);
        // A real status is read.
        std::fs::remove_file(c.io().join("status.json")).unwrap();
        std::fs::write(c.io().join("status.json"), br#"{"role":"standby","lsn":"0/10","streaming":true,"at":5}"#).unwrap();
        let st = read_status(&c).unwrap();
        assert_eq!((st.role.as_str(), st.streaming), ("standby", true));
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn the_primary_socket_is_connected_only_when_it_is_a_real_socket_not_a_link() {
        let t = tempfile::tempdir().unwrap();
        let c = CtlDir::new(t.path(), "0123456789abcdef0123");
        c.prepare().unwrap();
        // Something the container must not reach through us (think /var/run/docker.sock).
        let host_sock = t.path().join("host.sock");
        let _host = std::os::unix::net::UnixListener::bind(&host_sock).unwrap();
        std::os::unix::fs::symlink(&host_sock, c.pg().join(SOCKET)).unwrap();
        assert!(connect_socket(&c.pg(), SOCKET).await.is_err(), "a planted link is refused");
        std::fs::remove_file(c.pg().join(SOCKET)).unwrap();
        // The pg directory itself swapped for a link: refused too.
        let real = c.pg();
        std::fs::remove_dir(&real).unwrap();
        let elsewhere = t.path().join("elsewhere");
        std::fs::create_dir(&elsewhere).unwrap();
        let _l2 = std::os::unix::net::UnixListener::bind(elsewhere.join(SOCKET)).unwrap();
        std::os::unix::fs::symlink(&elsewhere, &real).unwrap();
        assert!(connect_socket(&c.pg(), SOCKET).await.is_err(), "a linked directory is refused");
        std::fs::remove_file(&real).unwrap();
        c.prepare().unwrap();
        // The real thing works, and bytes flow.
        let l = std::os::unix::net::UnixListener::bind(c.pg().join(SOCKET)).unwrap();
        let mut s = connect_socket(&c.pg(), SOCKET).await.unwrap();
        let (mut srv, _) = l.accept().unwrap();
        use std::io::Read;
        use tokio::io::AsyncWriteExt as _;
        s.write_all(b"ping").await.unwrap();
        s.flush().await.unwrap();
        let mut b = [0u8; 4];
        srv.read_exact(&mut b).unwrap();
        assert_eq!(&b, b"ping");
    }

    /// #896: a database container that is paused or hung stops accepting, so
    /// its listen backlog fills. A connect to it must fail, not park the
    /// runtime's worker thread in the kernel for ever.
    #[cfg(target_os = "linux")]
    #[tokio::test(flavor = "current_thread")]
    async fn a_socket_nobody_accepts_on_fails_the_connect_instead_of_blocking_the_runtime() {
        use std::os::fd::AsRawFd as _;
        let t = tempfile::tempdir().unwrap();
        let c = CtlDir::new(t.path(), "0123456789abcdef0123");
        c.prepare().unwrap();
        let l = std::os::unix::net::UnixListener::bind(c.pg().join(SOCKET)).unwrap();
        // SAFETY: a second listen on an open listening socket only changes its backlog.
        assert_eq!(unsafe { libc::listen(l.as_raw_fd(), 1) }, 0);
        // Nobody accepts. On the single runtime thread a blocking connect
        // would hang this test; the timeout below could not even fire.
        let mut held = Vec::new();
        let mut refused = None;
        let tried = tokio::time::timeout(std::time::Duration::from_secs(60), async {
            for _ in 0..16 {
                match connect_socket(&c.pg(), SOCKET).await {
                    Ok(s) => held.push(s),
                    Err(e) => {
                        refused = Some(e);
                        break;
                    }
                }
            }
        })
        .await;
        assert!(tried.is_ok(), "connects to a full backlog must return");
        let e = refused.expect("a full backlog refuses the connect");
        assert!(matches!(e.kind(), io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut), "{e}");
        assert!(held.len() < 16);
    }

    #[tokio::test]
    async fn the_follower_socket_is_reachable_by_any_uid_and_rebinds_over_a_stale_one() {
        let t = tempfile::tempdir().unwrap();
        let c = CtlDir::new(t.path(), "0123456789abcdef0123");
        c.prepare().unwrap();
        let l1 = bind_follower(&c).unwrap();
        drop(l1); // left behind by a previous run
        let l = bind_follower(&c).unwrap();
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(c.up().join(SOCKET)).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o777);
        let l = tokio::net::UnixListener::from_std(l).unwrap();
        let _client = tokio::net::UnixStream::connect(c.up().join(SOCKET)).await.unwrap();
        assert!(l.accept().await.is_ok());
    }
}
