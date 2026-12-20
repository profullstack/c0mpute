//! Continuous WAL archive and point-in-time restore for streaming databases
//! (DIP 0047 phase 2, #782 step 2).
//!
//! With `C0MPUTE_WAL_ARCHIVE=1` (and streaming on, for the control mounts)
//! the primary's Postgres archives every finished WAL segment, and takes a
//! base backup on a schedule, into `/run/c0mpute/arch` ([`super::sock::CtlDir::arch`]).
//! The primary's node moves each file into c0mpute storage: an encrypted
//! volume ([`crate::sealed_store::Volume`], three self-healing copies of
//! ciphertext through the hosting layer) whose storage secret is derived from
//! the app key ([`archive_secret`]). Only the owner (who made the app key) and
//! the app's holders (it is sealed to them) can open it; the network sees
//! unrelated objects with random names.
//!
//! Paths carry the time the node archived them, so picking what a restore
//! needs is a pure function of the listing ([`plan_restore`]):
//!
//! * `wal/<unix>-<24 hex segment>.gz` and `wal/<unix>-<8 hex>.history.gz`
//! * `base/<unix>-<24 hex start segment>.tar.gz` (pg_basebackup, WAL included)
//!
//! Retention ([`expired`]): every base older than the window except the newest
//! of those (a restore to the start of the window needs it), and every WAL
//! segment older than the oldest kept base's start.

use std::path::Path;
use std::sync::Arc;

use anyhow::{Context, Result, bail};
use c0mpute_sealed::StorageSecret;

use crate::sealed_store::{BlobStore, Volume};

/// Public env that turns the archive on (`1`).
pub const ARCHIVE_ENV: &str = "C0MPUTE_WAL_ARCHIVE";
/// Public env: days of history kept (default [`DEFAULT_DAYS`], at most [`MAX_DAYS`]).
pub const DAYS_ENV: &str = "C0MPUTE_ARCHIVE_DAYS";
pub const DEFAULT_DAYS: u64 = 7;
pub const MAX_DAYS: u64 = 35;
/// Most files moved per pass (the rest wait for the next one).
pub const PER_PASS: usize = 32;

/// The volume an app's archive lives in.
pub fn label(app_id: &str) -> String {
    format!("c0mpute-db-archive:{app_id}")
}

/// The storage secret of an app's archive: derived from its app key, so the
/// owner and the holders (and nobody else) can open it, across failovers.
pub fn archive_secret(app_key: &[u8; 32]) -> StorageSecret {
    let mut h = blake3::Hasher::new_keyed(app_key);
    h.update(b"c0mpute-db-archive-v1");
    StorageSecret::from_seed(h.finalize().as_bytes())
}

/// Days of history an app keeps.
pub fn days(env: &std::collections::BTreeMap<String, String>) -> u64 {
    env.get(DAYS_ENV).and_then(|v| v.parse().ok()).unwrap_or(DEFAULT_DAYS).clamp(1, MAX_DAYS)
}

fn is_seg(s: &str) -> bool {
    s.len() == 24 && s.bytes().all(|b| b.is_ascii_digit() || (b'A'..=b'F').contains(&b))
}

/// What the container left in the arch directory, and where it goes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Pending {
    Wal(String),
    History(String),
    /// `base-<unix>-<start segment>.tar`
    Base { taken_at: u64, start: String },
}

impl Pending {
    pub fn parse(name: &str) -> Option<Pending> {
        if is_seg(name) {
            return Some(Pending::Wal(name.into()));
        }
        if let Some(tli) = name.strip_suffix(".history")
            && tli.len() == 8
            && tli.bytes().all(|b| b.is_ascii_hexdigit())
        {
            return Some(Pending::History(name.into()));
        }
        let rest = name.strip_prefix("base-")?.strip_suffix(".tar")?;
        let (at, start) = rest.split_once('-')?;
        (is_seg(start) && at.parse::<u64>().is_ok()).then(|| Pending::Base { taken_at: at.parse().unwrap(), start: start.into() })
    }

    /// The path in the archive volume, stamped with `now` (unix seconds).
    pub fn path(&self, now: u64) -> String {
        match self {
            Pending::Wal(n) | Pending::History(n) => format!("wal/{now}-{n}.gz"),
            Pending::Base { taken_at, start } => format!("base/{taken_at}-{start}.tar.gz"),
        }
    }
}

/// One file in the archive, from its path.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Archived {
    pub path: String,
    pub at: u64,
    /// The segment or history file name; for a base, its start segment.
    pub name: String,
    pub base: bool,
}

pub fn parse_path(path: &str) -> Option<Archived> {
    let (dir, file) = path.split_once('/')?;
    let (at, rest) = file.split_once('-')?;
    let at: u64 = at.parse().ok()?;
    match dir {
        "wal" => {
            let name = rest.strip_suffix(".gz")?;
            Pending::parse(name).filter(|p| !matches!(p, Pending::Base { .. }))?;
            Some(Archived { path: path.into(), at, name: name.into(), base: false })
        }
        "base" => {
            let start = rest.strip_suffix(".tar.gz")?;
            is_seg(start).then(|| Archived { path: path.into(), at, name: start.into(), base: true })
        }
        _ => None,
    }
}

/// What a restore to `target` (unix seconds) needs.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Plan {
    pub base: Archived,
    /// WAL segments and history files to hand to `restore_command`.
    pub wal: Vec<Archived>,
    /// The archive reaches past the target (the target is covered), or the
    /// newest segment is older than it (the restore stops at the archive's end).
    pub covered: bool,
}

/// The newest base taken at or before `target`, every history file, and
/// every segment from that base's start on (Postgres stops replaying at the
/// target; WAL past it lets it see the first commit after the target, which
/// is how it knows it got there). `covered`: some segment was archived at or
/// after the target. A segment name's lower 16 hex (log and segment number)
/// orders segments across timelines.
pub fn plan_restore(paths: &[String], target: u64) -> Result<Plan> {
    let all: Vec<Archived> = paths.iter().filter_map(|p| parse_path(p)).collect();
    let base = all
        .iter()
        .filter(|a| a.base && a.at <= target)
        .max_by_key(|a| a.at)
        .cloned()
        .with_context(|| match all.iter().filter(|a| a.base).map(|a| a.at).min() {
            Some(first) => format!("no base backup at or before {target}: the archive starts at {first}"),
            None => "the archive has no base backup yet".to_string(),
        })?;
    let pos = |name: &str| name.get(8..).unwrap_or("").to_string();
    let mut segs: Vec<Archived> = all
        .iter()
        .filter(|a| !a.base && is_seg(&a.name) && pos(&a.name) >= pos(&base.name))
        .cloned()
        .collect();
    segs.sort_by(|a, b| (a.at, pos(&a.name), a.name.clone()).cmp(&(b.at, pos(&b.name), b.name.clone())));
    let covered = segs.iter().any(|s| s.at >= target);
    let mut wal = segs;
    wal.extend(all.iter().filter(|a| !a.base && a.name.ends_with(".history")).cloned());
    Ok(Plan { base, wal, covered })
}

/// Paths retention drops at `now`, keeping `days` of history.
pub fn expired(paths: &[String], now: u64, days: u64) -> Vec<String> {
    let all: Vec<Archived> = paths.iter().filter_map(|p| parse_path(p)).collect();
    let cutoff = now.saturating_sub(days * 86_400);
    let mut bases: Vec<&Archived> = all.iter().filter(|a| a.base).collect();
    bases.sort_by_key(|a| a.at);
    // The newest base at or before the cutoff still serves restores to the
    // window's start; everything older goes.
    let keep_from = bases.iter().rposition(|b| b.at <= cutoff).unwrap_or(0);
    let Some(oldest_kept) = bases.get(keep_from) else { return Vec::new() };
    let pos = |name: &str| name.get(8..).unwrap_or("").to_string();
    let mut out: Vec<String> = bases[..keep_from].iter().map(|b| b.path.clone()).collect();
    out.extend(
        all.iter()
            .filter(|a| !a.base && is_seg(&a.name) && pos(&a.name) < pos(&oldest_kept.name) && a.at < oldest_kept.at)
            .map(|a| a.path.clone()),
    );
    out.sort();
    out
}

/// Bytes in the archive (what its storage is billed on).
pub fn total_bytes(vol: &Volume) -> u64 {
    vol.index.files.iter().filter(|(p, _)| parse_path(p).is_some()).map(|(_, f)| f.size).sum()
}

/// The container can truncate a file while it is being read. Signal
/// unexpected EOF to the encoder before a short backup can be published.
struct BackupInput<R>(std::io::Take<R>);

impl<R: std::io::Read> std::io::Read for BackupInput<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let n = self.0.read(buf)?;
        if n == 0 && !buf.is_empty() && self.0.limit() != 0 {
            return Err(std::io::ErrorKind::UnexpectedEof.into());
        }
        Ok(n)
    }
}

/// Move what the container left in `arch` into the archive volume, then apply
/// retention. Returns (files moved, archive bytes after).
pub async fn pass(store: Arc<dyn BlobStore>, secret: Arc<StorageSecret>, app_id: &str, arch: &Path, keep_days: u64, now: u64) -> Result<(usize, u64)> {
    let mut names: Vec<(String, Pending)> = std::fs::read_dir(arch)
        .with_context(|| format!("read {}", arch.display()))?
        .filter_map(|e| e.ok())
        .filter_map(|e| e.file_name().into_string().ok())
        .filter_map(|n| Pending::parse(&n).map(|p| (n, p)))
        .collect();
    // History files first (a restore across a promotion needs them), then in order.
    names.sort_by(|a, b| (!matches!(a.1, Pending::History(_)), &a.0).cmp(&(!matches!(b.1, Pending::History(_)), &b.0)));
    names.truncate(PER_PASS);
    let mut vol = Volume::open(store, secret, &label(app_id)).await?;
    let mut moved = 0;
    for (name, p) in &names {
        let file = match super::sock::open_contained(arch, name) {
            Ok(file) => file,
            Err(e) => {
                // Only discard planted links or non-files. Keep real backups for retry.
                if e.kind() == std::io::ErrorKind::InvalidData ||
                    std::fs::symlink_metadata(arch.join(name)).is_ok_and(|m| !m.is_file()) {
                    let _ = std::fs::remove_file(arch.join(name));
                    continue;
                }
                return Err(e).with_context(|| format!("open archive {name}"));
            }
        };
        let gz = flate2::read::GzEncoder::new(BackupInput(file), flate2::Compression::fast());
        vol.write_reader(&p.path(now), gz).await.with_context(|| format!("archive {name}"))?;
        std::fs::remove_file(arch.join(name)).with_context(|| format!("remove {name}"))?;
        moved += 1;
    }
    let paths: Vec<String> = vol.index.files.keys().cloned().collect();
    for p in expired(&paths, now, keep_days) {
        vol.remove(&p).await?;
    }
    Ok((moved, total_bytes(&vol)))
}

/// Open an archive for reading (the owner's restore).
pub async fn open(store: Arc<dyn BlobStore>, app_key: &[u8; 32], app_id: &str) -> Result<Volume> {
    let v = Volume::open(store, Arc::new(archive_secret(app_key)), &label(app_id)).await?;
    if v.index.files.is_empty() {
        bail!("the archive of {app_id} is empty (C0MPUTE_WAL_ARCHIVE on, and the first base backup taken?)");
    }
    Ok(v)
}

/// Fetch to a private, anonymous temporary file. The CLI decompresses
/// into gateway-sized requests without buffering a database in memory.
pub async fn reader(vol: &Volume, path: &str) -> Result<impl std::io::Read + Send + use<>> {
    use std::io::Seek;
    let mut file = tempfile::tempfile()?;
    vol.copy_to(path, &mut file).await?;
    file.rewind()?;
    Ok(flate2::read::GzDecoder::new(file))
}

/// Read and gunzip one archived file.
pub async fn read(vol: &Volume, path: &str) -> Result<Vec<u8>> {
    use std::io::Read;
    let gz = vol.read(path).await?;
    let mut out = Vec::new();
    flate2::read::GzDecoder::new(&gz[..]).read_to_end(&mut out)?;
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;
    use tokio::sync::Mutex;

    const S1: &str = "000000010000000000000001";
    const S2: &str = "000000010000000000000002";
    const S3: &str = "000000010000000000000003";
    const S4: &str = "000000020000000000000004";
    const S5: &str = "000000020000000000000005";

    fn paths() -> Vec<String> {
        vec![
            format!("base/100-{S1}.tar.gz"),
            format!("wal/110-{S1}.gz"),
            format!("wal/160-{S2}.gz"),
            format!("base/200-{S3}.tar.gz"),
            format!("wal/210-{S3}.gz"),
            "wal/215-00000002.history.gz".into(),
            format!("wal/260-{S4}.gz"),
            format!("wal/300-{S5}.gz"),
            "wal/999-garbage.gz".into(),
            "notes.txt".into(),
        ]
    }

    #[test]
    fn short_backup_does_not_finish_compression() {
        use std::io::Read;
        let input = BackupInput(b"short".as_slice().take(6));
        let mut gz = flate2::read::GzEncoder::new(input, flate2::Compression::fast());
        assert_eq!(gz.read_to_end(&mut Vec::new()).unwrap_err().kind(), std::io::ErrorKind::UnexpectedEof);
    }

    #[test]
    fn container_files_map_to_stamped_archive_paths() {
        assert_eq!(Pending::parse(S1), Some(Pending::Wal(S1.into())));
        assert_eq!(Pending::parse("00000002.history"), Some(Pending::History("00000002.history".into())));
        assert_eq!(Pending::parse(&format!("base-123-{S3}.tar")), Some(Pending::Base { taken_at: 123, start: S3.into() }));
        for bad in ["", "0000000100000000000000011", "base-x-1.tar", "x.history", &format!("{S1}.part"), "../etc/passwd"] {
            assert_eq!(Pending::parse(bad), None, "{bad}");
        }
        assert_eq!(Pending::Wal(S2.into()).path(77), format!("wal/77-{S2}.gz"));
        assert_eq!(Pending::Base { taken_at: 5, start: S1.into() }.path(77), format!("base/5-{S1}.tar.gz"));
        assert_eq!(parse_path(&format!("wal/77-{S2}.gz")).unwrap().at, 77);
        assert!(parse_path("wal/999-garbage.gz").is_none());
    }

    #[test]
    fn a_restore_takes_the_newest_base_before_the_target_and_wal_up_to_it() {
        let p = plan_restore(&paths(), 250).unwrap();
        assert_eq!(p.base.path, format!("base/200-{S3}.tar.gz"));
        let wal: Vec<&str> = p.wal.iter().map(|a| a.path.as_str()).collect();
        // From the base's start segment on, across the timeline switch, plus the history file.
        assert_eq!(
            wal,
            vec![format!("wal/210-{S3}.gz").as_str(), &format!("wal/260-{S4}.gz"), &format!("wal/300-{S5}.gz"), "wal/215-00000002.history.gz"]
        );
        assert!(p.covered);
        // Before the second base: the first one, from its start segment.
        let p = plan_restore(&paths(), 150).unwrap();
        assert_eq!(p.base.at, 100);
        assert_eq!(p.wal[0].name, S1);
        assert_eq!(p.wal[1].name, S2);
        assert!(p.covered);
        // Past the end of the archive: everything after the base, flagged not covered.
        let p = plan_restore(&paths(), 10_000).unwrap();
        assert!(!p.covered);
        assert_eq!(p.wal.iter().filter(|a| !a.name.ends_with(".history")).count(), 3);
        // Before the first base: nothing to restore from.
        let e = plan_restore(&paths(), 50).unwrap_err().to_string();
        assert!(e.contains("archive starts at 100"), "{e}");
        assert!(plan_restore(&[format!("wal/1-{S1}.gz")], 5).is_err());
    }

    #[test]
    fn retention_keeps_the_window_and_the_base_that_opens_it() {
        let day = 86_400;
        let p = vec![
            format!("base/{}-{S1}.tar.gz", 1 * day),
            format!("wal/{}-{S1}.gz", 1 * day + 5),
            format!("base/{}-{S2}.tar.gz", 3 * day),
            format!("wal/{}-{S2}.gz", 3 * day + 5),
            format!("base/{}-{S3}.tar.gz", 9 * day),
            format!("wal/{}-{S3}.gz", 9 * day + 5),
        ];
        // At day 10 with 5 days kept (cutoff day 5): base 3 opens the window, base 1 goes.
        let gone = expired(&p, 10 * day, 5);
        assert_eq!(gone, vec![format!("base/{}-{S1}.tar.gz", day), format!("wal/{}-{S1}.gz", day + 5)]);
        // Nothing old enough: nothing goes.
        assert!(expired(&p, 4 * day, 5).is_empty());
        assert!(expired(&[format!("wal/1-{S1}.gz")], 100 * day, 5).is_empty(), "no base: keep the WAL");
    }

    #[test]
    fn the_archive_key_is_the_app_keys_and_differs_per_app() {
        let a = archive_secret(&[7u8; 32]).public();
        assert_eq!(a, archive_secret(&[7u8; 32]).public());
        assert_ne!(a, archive_secret(&[8u8; 32]).public());
        let env = BTreeMap::from([(DAYS_ENV.to_string(), "99".to_string())]);
        assert_eq!(days(&env), MAX_DAYS);
        assert_eq!(days(&BTreeMap::new()), DEFAULT_DAYS);
    }

    /// Blobs in memory: the archive's round trip without a network.
    #[derive(Default)]
    struct Mem(Mutex<BTreeMap<String, Vec<u8>>>);

    #[async_trait::async_trait]
    impl BlobStore for Mem {
        async fn put_signed(&self, seed: zeroize::Zeroizing<[u8; 32]>, name: &str, blob: Vec<u8>) -> Result<String> {
            let id = crate::hosting::site::site_id_for(&c0mpute_sealed::object_owner_hex(&seed), name);
            self.0.lock().await.insert(id.clone(), blob);
            Ok(id)
        }
        async fn try_get(&self, site_id: &str) -> Result<Option<Vec<u8>>> {
            Ok(self.0.lock().await.get(site_id).cloned())
        }
    }

    #[tokio::test]
    async fn a_pass_moves_files_encrypted_and_the_owner_reads_them_back() {
        let t = tempfile::tempdir().unwrap();
        let arch = t.path();
        std::fs::write(arch.join(S1), vec![1u8; 4096]).unwrap();
        std::fs::write(arch.join(format!("base-100-{S1}.tar")), b"tarball").unwrap();
        std::fs::write(arch.join(format!("{S2}.part")), b"half written").unwrap();
        std::os::unix::fs::symlink("/etc/hostname", arch.join(S3)).unwrap();
        let mem = Arc::new(Mem::default());
        let store: Arc<dyn BlobStore> = mem.clone();
        let key = [9u8; 32];
        let (moved, bytes) = pass(store.clone(), Arc::new(archive_secret(&key)), "0123456789abcdef0123", arch, 7, 1000).await.unwrap();
        assert_eq!(moved, 2);
        assert!(bytes > 0);
        // The planted link was dropped, never read through.
        assert!(std::fs::symlink_metadata(arch.join(S3)).is_err());
        assert!(!arch.join(S1).exists() && !arch.join(format!("base-100-{S1}.tar")).exists());
        assert!(arch.join(format!("{S2}.part")).exists(), "a file still being written waits");
        // Nothing in the store is plaintext.
        for blob in mem.0.lock().await.values() {
            assert!(!blob.windows(7).any(|w| w == b"tarball"));
        }
        let vol = open(store.clone(), &key, "0123456789abcdef0123").await.unwrap();
        let paths: Vec<String> = vol.index.files.keys().cloned().collect();
        let plan = plan_restore(&paths, 2000).unwrap();
        assert_eq!(read(&vol, &plan.base.path).await.unwrap(), b"tarball");
        assert_eq!(read(&vol, &plan.wal[0].path).await.unwrap(), vec![1u8; 4096]);
        let mut input = reader(&vol, &plan.base.path).await.unwrap();
        let mut restored = Vec::new();
        std::io::Read::read_to_end(&mut input, &mut restored).unwrap();
        assert_eq!(restored, b"tarball");
        let mut vol = vol;
        let len = (16 << 20) + 73;
        vol.write_reader("large", std::io::Read::take(std::io::repeat(23), len)).await.unwrap();
        let mut output = Vec::new();
        vol.copy_to("large", &mut output).await.unwrap();
        assert_eq!(output.len() as u64, len);
        assert!(output.iter().all(|b| *b == 23));
        // Another app key opens nothing.
        assert!(open(store.clone(), &[1u8; 32], "0123456789abcdef0123").await.is_err());
    }
}
