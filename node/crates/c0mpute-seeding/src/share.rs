//! Shared folders: the operator's own files, seeded where they are.
//!
//! `[seeding] share_dirs = ["~/Downloads"]` (`c0mpute seeding share <dir>`)
//! makes one torrent per entry at the top of each folder (a file, or a
//! folder and everything in it) and seeds it from where it lies: nothing is
//! copied, so it takes no disk beyond the files themselves and does not
//! count toward `[seeding] max_bytes`. These are plaintext files the
//! operator chose to publish, from their own machine.
//!
//! Torrents are made once and cached under `<seeding dir>/shared/`
//! (`<info_hash>.torrent`, plus `index.json` keyed by path, size and
//! modification time), so a restart only rescans. An entry that changed gets
//! a new torrent; one modified in the last [`SETTLE`] is left for the next
//! round (it may still be downloading), and so are hidden entries and the
//! partial files browsers and clients leave behind.
//!
//! The engine never deletes or writes a shared file: a shared torrent is
//! removed without its files, and is only added after a scan found the
//! entry unchanged since its torrent was made (so every piece checks out
//! and there is nothing to download over it).

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};
use tracing::{info, warn};

use crate::engine::{inspect_torrent, magnet_uri};
use crate::plan::{Candidate, Origin, Skipped};

/// Trackers a shared torrent announces to. There is no DHT on the engine,
/// so these are how other clients find this node.
pub const SHARE_TRACKERS: &[&str] = &[
    "udp://tracker.opentrackr.org:1337/announce",
    "http://tracker.opentrackr.org:1337/announce",
    "udp://open.stealth.si:80/announce",
    "udp://tracker.torrent.eu.org:451/announce",
];

/// An entry modified more recently than this is not shared yet.
pub const SETTLE: Duration = Duration::from_secs(120);

/// Most entries shared from one folder, so a huge folder cannot make the
/// node hash for days before seeding anything.
pub const MAX_ENTRIES_PER_DIR: usize = 500;

/// File name endings of downloads still in progress.
const PARTIAL: &[&str] = &[".part", ".partial", ".crdownload", ".download", ".tmp", ".!qb", ".aria2", ".torrent"];

/// One entry, as indexed.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Shared {
    /// The file or folder seeded.
    pub path: PathBuf,
    pub info_hash: String,
    pub name: String,
    pub bytes: u64,
    /// Newest modification time in it, unix seconds.
    pub mtime: u64,
    pub magnet: String,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct Index {
    #[serde(default)]
    entries: BTreeMap<String, Shared>,
}

/// The cache directory for shared torrents under a seeding dir.
pub fn cache_dir(seeding_dir: &Path) -> PathBuf {
    seeding_dir.join("shared")
}

fn index_path(cache: &Path) -> PathBuf {
    cache.join("index.json")
}

fn load_index(cache: &Path) -> Index {
    std::fs::read(index_path(cache))
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

fn save_index(cache: &Path, idx: &Index) -> Result<()> {
    std::fs::create_dir_all(cache)?;
    let tmp = cache.join("index.json.tmp");
    std::fs::write(&tmp, serde_json::to_vec_pretty(idx)?)?;
    std::fs::rename(&tmp, index_path(cache))?;
    Ok(())
}

/// What the last scan shared (for `c0mpute seeding shared`), without
/// scanning: read from the cache.
pub fn list(seeding_dir: &Path) -> Vec<Shared> {
    load_index(&cache_dir(seeding_dir)).entries.into_values().collect()
}

fn secs(t: SystemTime) -> u64 {
    t.duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// Total size and newest modification time of a file or folder (symlinks
/// are not followed, so nothing outside the folder is shared).
pub fn measure(path: &Path) -> Result<(u64, u64, usize)> {
    let meta = std::fs::symlink_metadata(path)?;
    if meta.is_file() {
        return Ok((meta.len(), secs(meta.modified()?), 1));
    }
    if !meta.is_dir() {
        bail!("not a file or folder");
    }
    let (mut bytes, mut newest, mut files) = (0u64, secs(meta.modified()?), 0usize);
    let mut stack = vec![path.to_path_buf()];
    while let Some(dir) = stack.pop() {
        for e in std::fs::read_dir(&dir)? {
            let e = e?;
            let m = std::fs::symlink_metadata(e.path())?;
            newest = newest.max(m.modified().map(secs).unwrap_or(0));
            if m.is_dir() {
                stack.push(e.path());
            } else if m.is_file() {
                bytes += m.len();
                files += 1;
            }
        }
    }
    Ok((bytes, newest, files))
}

/// Whether a top-level entry is shared at all.
pub fn shareable_name(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    !name.starts_with('.') && !PARTIAL.iter().any(|p| lower.ends_with(p))
}

/// Expand a leading `~/`.
pub fn expand_home(p: &Path) -> PathBuf {
    match (p.strip_prefix("~"), std::env::var_os("HOME")) {
        (Ok(rest), Some(home)) => PathBuf::from(home).join(rest),
        _ => p.to_path_buf(),
    }
}

/// The folder the engine seeds `entry` from: the entry itself for a folder
/// (a multi-file torrent's files sit under it), its parent for a file.
pub fn seed_folder(entry: &Path) -> PathBuf {
    if entry.is_dir() {
        entry.to_path_buf()
    } else {
        entry.parent().map(Path::to_path_buf).unwrap_or_default()
    }
}

/// Scan the shared folders and return what to seed. Makes torrents for new
/// or changed entries (hashing them, which can take a while for big files),
/// reuses cached ones for the rest, and forgets entries that are gone.
pub async fn scan(dirs: &[PathBuf], seeding_dir: &Path) -> (Vec<Candidate>, Vec<Skipped>) {
    let cache = cache_dir(seeding_dir);
    let mut idx = load_index(&cache);
    let mut keep: BTreeMap<String, Shared> = BTreeMap::new();
    let mut out = Vec::new();
    let mut skipped = Vec::new();
    // Index entries of changed files: their torrents go once nothing kept uses them.
    let mut stale: Vec<Shared> = Vec::new();
    let now = secs(SystemTime::now());
    let spawner = librqbit::spawn_utils::BlockingSpawner::new(2);

    for dir in dirs {
        let dir = expand_home(dir);
        let entries = match std::fs::read_dir(&dir) {
            Ok(rd) => rd,
            Err(e) => {
                skipped.push(skip(&dir, format!("cannot read the folder: {e}")));
                continue;
            }
        };
        let mut names: Vec<PathBuf> = entries.filter_map(|e| e.ok()).map(|e| e.path()).collect();
        names.sort();
        for (n, path) in names.into_iter().enumerate() {
            let name = path.file_name().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
            if !shareable_name(&name) {
                continue;
            }
            if n >= MAX_ENTRIES_PER_DIR {
                skipped.push(skip(&path, format!("more than {MAX_ENTRIES_PER_DIR} entries in {}", dir.display())));
                continue;
            }
            let (bytes, mtime, files) = match measure(&path) {
                Ok(m) => m,
                Err(e) => {
                    skipped.push(skip(&path, format!("{e:#}")));
                    continue;
                }
            };
            if files == 0 || bytes == 0 {
                continue;
            }
            if now.saturating_sub(mtime) < SETTLE.as_secs() {
                skipped.push(skip(&path, "changed in the last two minutes; shared on a later round".into()));
                continue;
            }
            let key = path.to_string_lossy().into_owned();
            let (cached, stale_one): (Option<Shared>, Option<Shared>) = match idx.entries.remove(&key) {
                Some(s) if s.bytes == bytes && s.mtime == mtime && cache.join(format!("{}.torrent", s.info_hash)).exists() => (Some(s), None),
                other => (None, other),
            };
            stale.extend(stale_one);
            let shared = match cached {
                Some(s) => s,
                None => match make(&path, &cache, bytes, mtime, &spawner).await {
                    Ok(s) => {
                        info!(path = %path.display(), hash = %s.info_hash, bytes, "seeding: made a torrent for a shared entry");
                        s
                    }
                    Err(e) => {
                        warn!(path = %path.display(), err = %format!("{e:#}"), "seeding: could not make a torrent");
                        skipped.push(skip(&path, format!("{e:#}")));
                        continue;
                    }
                },
            };
            out.push(Candidate {
                info_hash: shared.info_hash.clone(),
                name: shared.name.clone(),
                bytes: shared.bytes,
                license: String::new(),
                source: shared.path.display().to_string(),
                origin: Origin::Shared {
                    torrent: cache.join(format!("{}.torrent", shared.info_hash)),
                    folder: seed_folder(&shared.path),
                },
            });
            keep.insert(key, shared);
        }
    }
    // Torrents of entries that are gone or changed.
    for gone in idx.entries.values().chain(stale.iter()) {
        if !keep.values().any(|s| s.info_hash == gone.info_hash) {
            let _ = std::fs::remove_file(cache.join(format!("{}.torrent", gone.info_hash)));
        }
    }
    if let Err(e) = save_index(&cache, &Index { entries: keep }) {
        warn!(err = %format!("{e:#}"), "seeding: could not save the shared index");
    }
    (out, skipped)
}

fn skip(path: &Path, reason: String) -> Skipped {
    Skipped {
        candidate: Candidate {
            info_hash: String::new(),
            name: path.display().to_string(),
            bytes: 0,
            license: String::new(),
            source: path.display().to_string(),
            origin: Origin::Shared { torrent: PathBuf::new(), folder: PathBuf::new() },
        },
        reason,
    }
}

async fn make(
    path: &Path,
    cache: &Path,
    bytes: u64,
    mtime: u64,
    spawner: &librqbit::spawn_utils::BlockingSpawner,
) -> Result<Shared> {
    let res = librqbit::create_torrent(
        path,
        librqbit::CreateTorrentOptions {
            name: None,
            trackers: SHARE_TRACKERS.iter().map(|t| t.to_string()).collect(),
            piece_length: None,
        },
        spawner,
    )
    .await
    .context("hash the files")?;
    let torrent = res.as_bytes()?;
    let info = inspect_torrent(&torrent)?;
    std::fs::create_dir_all(cache)?;
    std::fs::write(cache.join(format!("{}.torrent", info.info_hash)), &torrent)?;
    let trackers: Vec<String> = SHARE_TRACKERS.iter().map(|t| t.to_string()).collect();
    Ok(Shared {
        path: path.to_path_buf(),
        magnet: format!("{}&dn={}", magnet_uri(&info.info_hash, &trackers), urlencode(&info.name)),
        info_hash: info.info_hash,
        name: info.name,
        bytes,
        mtime,
    })
}

fn urlencode(s: &str) -> String {
    url::form_urlencoded::byte_serialize(s.as_bytes()).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn partial_and_hidden_entries_are_not_shared() {
        assert!(shareable_name("ubuntu.iso"));
        assert!(shareable_name("Album"));
        assert!(!shareable_name(".DS_Store"));
        assert!(!shareable_name("movie.mkv.part"));
        assert!(!shareable_name("setup.exe.crdownload"));
        assert!(!shareable_name("x.!qB"));
        assert!(!shareable_name("thing.torrent"));
    }

    #[test]
    fn a_folder_seeds_from_itself_and_a_file_from_its_parent() {
        let d = tempfile::tempdir().unwrap();
        let sub = d.path().join("Album");
        std::fs::create_dir(&sub).unwrap();
        let f = d.path().join("a.bin");
        std::fs::write(&f, b"x").unwrap();
        assert_eq!(seed_folder(&sub), sub);
        assert_eq!(seed_folder(&f), d.path());
    }

    #[test]
    fn measure_counts_every_file_and_skips_symlinks() {
        let d = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(d.path().join("a/b")).unwrap();
        std::fs::write(d.path().join("a/one"), vec![0u8; 10]).unwrap();
        std::fs::write(d.path().join("a/b/two"), vec![0u8; 5]).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink("/etc/passwd", d.path().join("a/link")).unwrap();
        let (bytes, _, files) = measure(&d.path().join("a")).unwrap();
        assert_eq!((bytes, files), (15, 2));
    }

    fn age(path: &Path) {
        let old = std::fs::FileTimes::new().set_modified(SystemTime::now() - Duration::from_secs(3600));
        std::fs::File::options().write(true).open(path).unwrap().set_times(old).unwrap();
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn scan_makes_torrents_once_and_follows_changes() {
        let share = tempfile::tempdir().unwrap();
        let seeding = tempfile::tempdir().unwrap();
        let f = share.path().join("hello.bin");
        std::fs::write(&f, vec![7u8; 100_000]).unwrap();
        age(&f);
        std::fs::write(share.path().join("fresh.bin"), b"still downloading").unwrap();
        std::fs::write(share.path().join(".hidden"), b"no").unwrap();

        let (c, skipped) = scan(&[share.path().to_path_buf()], seeding.path()).await;
        assert_eq!(c.len(), 1, "{skipped:?}");
        assert_eq!(c[0].name, "hello.bin");
        assert_eq!(c[0].bytes, 100_000);
        assert!(skipped.iter().any(|s| s.reason.contains("two minutes")));
        let Origin::Shared { torrent, folder } = &c[0].origin else { panic!() };
        assert!(torrent.exists());
        assert_eq!(folder, share.path());
        let first = c[0].info_hash.clone();
        assert!(list(seeding.path())[0].magnet.starts_with(&format!("magnet:?xt=urn:btih:{first}")));

        // Unchanged: same torrent, from the cache.
        let (again, _) = scan(&[share.path().to_path_buf()], seeding.path()).await;
        assert_eq!(again[0].info_hash, first);

        // Changed: a new torrent, the old one forgotten.
        std::fs::write(&f, vec![8u8; 100_000]).unwrap();
        age(&f);
        // Same size and mtime would look unchanged; age() sets mtime to now-1h
        // again, so nudge it to differ.
        let t = std::fs::FileTimes::new().set_modified(SystemTime::now() - Duration::from_secs(7200));
        std::fs::File::options().write(true).open(&f).unwrap().set_times(t).unwrap();
        let (changed, _) = scan(&[share.path().to_path_buf()], seeding.path()).await;
        assert_ne!(changed[0].info_hash, first);
        assert!(!cache_dir(seeding.path()).join(format!("{first}.torrent")).exists());

        // Removed: nothing shared.
        std::fs::remove_file(&f).unwrap();
        let (none, _) = scan(&[share.path().to_path_buf()], seeding.path()).await;
        assert!(none.is_empty());
        assert!(list(seeding.path()).is_empty());
    }
}
