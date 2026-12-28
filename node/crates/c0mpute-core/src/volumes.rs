//! Attached volumes: a node with a large extra disk mounted keeps what it
//! stores for the network there, without the operator wiring it up.
//!
//! Servers often have a small system disk and a big data volume
//! (`/mnt/vdb`, `/data`, a second NVMe). Left alone, a node stored on the
//! data dir under `$HOME`, on the system disk, and the big volume sat
//! unused until someone symlinked the data dir or set `[storage] root` by
//! hand (both Vienna boxes were done that way).
//!
//! How it works:
//!   - [`attached`] picks the mounted filesystems that count: a real
//!     filesystem of at least [`MIN_VOLUME_BYTES`], on another device than
//!     the data dir, not a system mount, not removable.
//!   - When a worker starts with the default storage root and holds nothing
//!     yet, [`adopt`] takes the volume with the most free space, if that is
//!     more than the data dir's disk has, creates `<mount>/c0mpute` and
//!     writes the choice to `<data dir>/storage-volume.json`.
//!   - Every config load reads that file ([`chosen`]), so the worker and the
//!     CLI agree on the storage root, and the choice does not move when free
//!     space later shifts between disks.
//!
//! A node that already holds data is never moved on its own: `c0mpute disk
//! volume` says what it found and how to move. `[storage] root` set to
//! anything but the data dir, `[storage] auto_volume = false` and
//! `C0MPUTE_VOLUMES=0` all turn this off.
//!
//! A chosen volume that is not mounted is not used: the directory under an
//! empty mount point is on the system disk, and filling that is the failure
//! this exists to avoid. The node falls back to the data dir until the
//! volume is back.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

const GIB: u64 = 1024 * 1024 * 1024;

/// The smallest filesystem that counts as a volume worth moving to.
pub const MIN_VOLUME_BYTES: u64 = 100 * GIB;

/// The file in the data dir that records the chosen volume.
pub const CHOICE_FILE: &str = "storage-volume.json";

/// The directory a node makes for itself on a volume.
pub const DIR_NAME: &str = "c0mpute";

/// What a storage root holds, by name. A node with any file under these is
/// a node that holds data.
const HELD: &[&str] = &[
    "shards", "slab", "hosting", "apps", "ads", "seeding", "swarm", "dm",
];

/// One mounted filesystem.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Mount {
    pub mount: PathBuf,
    pub device: String,
    pub fs: String,
    pub total_bytes: u64,
    pub free_bytes: u64,
    pub removable: bool,
}

/// The choice a node made, as written to [`CHOICE_FILE`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Choice {
    /// The storage root, `<mount>/c0mpute`. `None`: the operator said to
    /// stay on the data dir (`c0mpute disk volume use off`).
    pub root: Option<PathBuf>,
    /// The mount point the root is on.
    #[serde(default)]
    pub mount: Option<PathBuf>,
    /// The device that was mounted there when it was chosen.
    #[serde(default)]
    pub device: Option<String>,
}

/// Why a worker start did not move to a volume, or that it did.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Outcome {
    /// Moved: the storage root is now this, on this mount.
    Adopted { root: PathBuf, volume: Mount },
    /// The data dir already holds data; the volume is there if the operator
    /// moves it.
    HoldsData { volume: Mount },
    /// The node could not make or write its directory on the volume.
    NotWritable { dir: PathBuf, volume: Mount },
    /// `<mount>/c0mpute` already holds data this node did not put there:
    /// another node on the same machine, or a move done by hand that
    /// `c0mpute disk volume use` has not been told about.
    InUse { dir: PathBuf, volume: Mount },
}

/// Off by `C0MPUTE_VOLUMES=0` (also `false`, `no`, `off`).
pub fn env_enabled() -> bool {
    enabled_with(std::env::var("C0MPUTE_VOLUMES").ok().as_deref())
}

fn enabled_with(env: Option<&str>) -> bool {
    !matches!(env.map(|v| v.trim().to_ascii_lowercase()).as_deref(), Some("0" | "false" | "no" | "off"))
}

/// Every mounted filesystem the OS reports.
pub fn mounts() -> Vec<Mount> {
    sysinfo::Disks::new_with_refreshed_list()
        .list()
        .iter()
        .map(|d| Mount {
            mount: d.mount_point().to_path_buf(),
            device: d.name().to_string_lossy().into_owned(),
            fs: d.file_system().to_string_lossy().to_ascii_lowercase(),
            total_bytes: d.total_space(),
            free_bytes: d.available_space(),
            removable: d.is_removable(),
        })
        .collect()
}

/// Filesystems a node can keep its store on. Network and FAT-family
/// filesystems are left out: no unix permissions, or not this machine's disk.
fn real_fs(fs: &str) -> bool {
    matches!(fs, "ext4" | "ext3" | "ext2" | "xfs" | "btrfs" | "zfs" | "f2fs" | "bcachefs" | "jfs" | "apfs" | "hfs")
}

/// Mount points that belong to the system, whatever their size.
fn system_mount(mount: &Path) -> bool {
    const EXACT: &[&str] = &["/", "/home", "/usr", "/var", "/tmp", "/nix", "/System/Volumes/Data"];
    const UNDER: &[&str] = &[
        "/boot", "/efi", "/snap", "/run", "/sys", "/proc", "/dev", "/var/lib/docker", "/var/lib/containers",
        "/var/lib/kubelet", "/var/snap", "/nix", "/System", "/private", "/Library",
    ];
    EXACT.iter().any(|p| mount == Path::new(p)) || UNDER.iter().any(|p| mount.starts_with(p))
}

/// The mount holding `path`: the deepest one that contains it.
pub fn mount_of<'a>(mounts: &'a [Mount], path: &Path) -> Option<&'a Mount> {
    mounts
        .iter()
        .filter(|m| path.starts_with(&m.mount))
        .max_by_key(|m| m.mount.components().count())
}

/// The large attached volumes among `mounts`, most free space first.
/// `data_dir` is the (resolved) default data dir: its own filesystem is not
/// "attached", it is where the node already is.
pub fn attached(mounts: &[Mount], data_dir: &Path) -> Vec<Mount> {
    let home = mount_of(mounts, data_dir);
    let mut out: Vec<Mount> = Vec::new();
    for m in mounts {
        if !real_fs(&m.fs) || system_mount(&m.mount) || m.removable || m.total_bytes < MIN_VOLUME_BYTES {
            continue;
        }
        if m.device.starts_with("/dev/loop") {
            continue;
        }
        if home.is_some_and(|h| h.mount == m.mount || (!h.device.is_empty() && h.device == m.device)) {
            continue;
        }
        // One device mounted twice (btrfs subvolumes, a bind mount): keep
        // the shortest mount point.
        if let Some(seen) = out.iter_mut().find(|o| !m.device.is_empty() && o.device == m.device) {
            if m.mount.components().count() < seen.mount.components().count() {
                *seen = m.clone();
            }
            continue;
        }
        out.push(m.clone());
    }
    out.sort_by(|a, b| b.free_bytes.cmp(&a.free_bytes).then_with(|| a.mount.cmp(&b.mount)));
    out
}

/// The volume a fresh node should move to: the attached volume with the most
/// free space, when that beats what the data dir's own disk has free.
pub fn best(mounts: &[Mount], data_dir: &Path) -> Option<Mount> {
    let here = mount_of(mounts, data_dir).map_or(0, |m| m.free_bytes);
    attached(mounts, data_dir).into_iter().next().filter(|v| v.free_bytes > here)
}

/// `path` with symlinks resolved, through its nearest existing ancestor
/// when it does not exist yet.
pub fn resolve(path: &Path) -> PathBuf {
    let mut rest = Vec::new();
    let mut cur = path;
    loop {
        if let Ok(real) = std::fs::canonicalize(cur) {
            return rest.iter().rev().fold(real, |p, c: &std::ffi::OsString| p.join(c));
        }
        match (cur.parent(), cur.file_name()) {
            (Some(parent), Some(name)) => {
                rest.push(name.to_os_string());
                cur = parent;
            }
            _ => return path.to_path_buf(),
        }
    }
}

/// The choice recorded in `data_dir`, if any.
pub fn read_choice(data_dir: &Path) -> Option<Choice> {
    serde_json::from_slice(&std::fs::read(data_dir.join(CHOICE_FILE)).ok()?).ok()
}

/// Record a choice in `data_dir`.
pub fn write_choice(data_dir: &Path, choice: &Choice) -> std::io::Result<()> {
    std::fs::create_dir_all(data_dir)?;
    let bytes = serde_json::to_vec_pretty(choice).map_err(std::io::Error::other)?;
    crate::config::write_atomic(&data_dir.join(CHOICE_FILE), &bytes)
}

/// Forget the choice in `data_dir`.
pub fn clear_choice(data_dir: &Path) -> std::io::Result<()> {
    match std::fs::remove_file(data_dir.join(CHOICE_FILE)) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    }
}

/// The storage root recorded for `data_dir`, when its volume is mounted
/// right now. `None`: no choice, the operator chose the data dir, or the
/// volume is not there.
pub fn chosen(data_dir: &Path, mounts: &[Mount]) -> Option<PathBuf> {
    let choice = read_choice(data_dir)?;
    let (root, mount) = (choice.root?, choice.mount?);
    let live = mounts.iter().any(|m| m.mount == mount) && root.starts_with(&mount);
    (live && root.is_dir()).then_some(root)
}

/// A chosen volume that is not mounted: (root, mount). For a warning.
pub fn missing(data_dir: &Path, mounts: &[Mount]) -> Option<(PathBuf, PathBuf)> {
    let choice = read_choice(data_dir)?;
    let (root, mount) = (choice.root?, choice.mount?);
    (chosen(data_dir, mounts).is_none()).then_some((root, mount))
}

/// Anything stored under `root`: a regular file anywhere under the
/// directories a storage root holds. Stops at the first one.
pub fn holds_data(root: &Path) -> bool {
    fn any_file(dir: &Path, depth: usize) -> bool {
        let Ok(rd) = std::fs::read_dir(dir) else { return false };
        for e in rd.flatten() {
            match e.file_type() {
                Ok(t) if t.is_dir() => {
                    if depth < 12 && any_file(&e.path(), depth + 1) {
                        return true;
                    }
                }
                Ok(_) => return true,
                Err(_) => {}
            }
        }
        false
    }
    HELD.iter().any(|name| any_file(&root.join(name), 0))
}

/// Make the node's directory on `volume` and check it can be written.
pub fn prepare(volume: &Mount) -> std::io::Result<PathBuf> {
    let dir = volume.mount.join(DIR_NAME);
    let made = !dir.exists();
    std::fs::create_dir_all(&dir)?;
    #[cfg(unix)]
    if made {
        use std::os::unix::fs::PermissionsExt;
        // A directory someone else made (the operator script, by hand)
        // keeps the mode it was given.
        let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o750));
    }
    #[cfg(not(unix))]
    let _ = made;
    let probe = dir.join(format!(".write-probe-{}", std::process::id()));
    std::fs::write(&probe, b"c0mpute")?;
    std::fs::remove_file(&probe)?;
    Ok(dir)
}

/// Move a node that holds nothing yet to the best attached volume, and
/// record it. `None`: nothing to do (no volume, or a choice already made).
pub fn adopt(data_dir: &Path, mounts: &[Mount]) -> Option<Outcome> {
    if read_choice(data_dir).is_some() {
        return None;
    }
    let volume = best(mounts, &resolve(data_dir))?;
    if holds_data(data_dir) {
        return Some(Outcome::HoldsData { volume });
    }
    let dir = volume.mount.join(DIR_NAME);
    if holds_data(&dir) {
        return Some(Outcome::InUse { dir, volume });
    }
    let Ok(root) = prepare(&volume) else {
        return Some(Outcome::NotWritable { dir, volume });
    };
    let choice = Choice { root: Some(root.clone()), mount: Some(volume.mount.clone()), device: Some(volume.device.clone()) };
    if write_choice(data_dir, &choice).is_err() {
        return Some(Outcome::NotWritable { dir: data_dir.to_path_buf(), volume });
    }
    Some(Outcome::Adopted { root, volume })
}

/// Bytes held under `dir` (regular files only, symlinks not followed).
/// Best-effort: unreadable entries are skipped.
fn dir_bytes(dir: &Path) -> u64 {
    fn walk(dir: &Path, depth: usize, total: &mut u64) {
        let Ok(rd) = std::fs::read_dir(dir) else { return };
        for e in rd.flatten() {
            match e.file_type() {
                Ok(t) if t.is_dir() => {
                    if depth < 32 {
                        walk(&e.path(), depth + 1, total);
                    }
                }
                Ok(t) if t.is_file() => {
                    if let Ok(m) = e.metadata() {
                        *total += m.len();
                    }
                }
                _ => {}
            }
        }
    }
    let mut total = 0;
    walk(dir, 0, &mut total);
    total
}

/// A node that is not a storage provider must not keep shard data. Stale
/// `shards/` left under the storage root by an earlier config, or by a
/// reprovisioned rental that once stored, can fill a small disk and knock
/// the node out of the job pool (the model host and job scratch both gate on
/// free disk). Sweep it once at startup so disk is reclaimed with no operator
/// action. Returns the bytes reclaimed, `0` when there was nothing to do.
/// Only ever touches `shards/` — never hosted sites or any other role's data.
pub fn reclaim_shards_if_no_storage(storage_root: &Path, storage_enabled: bool) -> u64 {
    if storage_enabled {
        return 0;
    }
    let shards = storage_root.join("shards");
    if !shards.exists() {
        return 0;
    }
    let freed = dir_bytes(&shards);
    if let Err(e) = std::fs::remove_dir_all(&shards) {
        tracing::warn!(error = %e, dir = %shards.display(), "could not sweep stale shards");
        return 0;
    }
    freed
}

#[cfg(test)]
mod tests {
    use super::*;

    fn m(mount: &str, device: &str, fs: &str, total_gib: u64, free_gib: u64) -> Mount {
        Mount { mount: mount.into(), device: device.into(), fs: fs.into(), total_bytes: total_gib * GIB, free_bytes: free_gib * GIB, removable: false }
    }

    /// inference.vienna as `df` shows it, plus the noise a real box has.
    fn vienna() -> Vec<Mount> {
        vec![
            m("/", "/dev/vda4", "ext4", 251, 179),
            m("/boot", "/dev/vda3", "ext4", 1, 1),
            m("/boot/efi", "/dev/vda2", "vfat", 1, 1),
            m("/mnt/vdb", "/dev/vdb1", "ext4", 3993, 1740),
            m("/snap/core24/2124", "/dev/loop2", "squashfs", 1, 0),
            m("/var/lib/docker/overlay2/x/merged", "overlay", "overlay", 251, 179),
        ]
    }

    #[test]
    fn a_big_data_volume_is_found_and_system_mounts_are_not() {
        let found = attached(&vienna(), Path::new("/home/anthony/.local/share/c0mpute"));
        assert_eq!(found.iter().map(|v| v.mount.to_str().unwrap()).collect::<Vec<_>>(), vec!["/mnt/vdb"]);
        assert_eq!(best(&vienna(), Path::new("/home/anthony/.local/share/c0mpute")).unwrap().mount, Path::new("/mnt/vdb"));
    }

    #[test]
    fn a_data_dir_already_on_the_volume_has_nothing_to_move_to() {
        // seed.vienna: ~/.local/share/c0mpute -> /mnt/vdb/c0mpute, resolved.
        assert!(attached(&vienna(), Path::new("/mnt/vdb/c0mpute")).is_empty());
    }

    #[test]
    fn a_volume_with_less_room_than_the_system_disk_is_not_chosen() {
        // seed.vienna 12-17: /mnt/vdb 99% full, / has 229 GiB free.
        let mounts = vec![m("/", "/dev/vda3", "ext4", 629, 229), m("/mnt/vdb", "/dev/vdb1", "ext4", 3700, 46)];
        assert_eq!(attached(&mounts, Path::new("/home/a")).len(), 1, "it is listed");
        assert!(best(&mounts, Path::new("/home/a")).is_none(), "but not moved to");
    }

    #[test]
    fn small_removable_network_and_fat_volumes_do_not_count() {
        let mut usb = m("/media/a/stick", "/dev/sdc1", "ext4", 500, 400);
        usb.removable = true;
        let mounts = vec![
            m("/", "/dev/sda2", "ext4", 200, 50),
            m("/mnt/small", "/dev/sdb1", "ext4", 50, 49),
            usb,
            m("/mnt/nas", "nas:/export", "nfs4", 8000, 7000),
            m("/mnt/win", "/dev/sdd1", "exfat", 2000, 1900),
            m("/home", "/dev/sda3", "ext4", 900, 800),
        ];
        assert!(attached(&mounts, Path::new("/root/.local/share/c0mpute")).is_empty());
    }

    #[test]
    fn the_roomiest_volume_wins_and_a_device_mounted_twice_counts_once() {
        let mounts = vec![
            m("/", "/dev/nvme0n1p2", "ext4", 200, 50),
            m("/data/sub/vol", "/dev/sdb", "btrfs", 4000, 900),
            m("/data", "/dev/sdb", "btrfs", 4000, 900),
            m("/mnt/big", "/dev/sdc1", "xfs", 8000, 7000),
        ];
        let found = attached(&mounts, Path::new("/home/a/.local/share/c0mpute"));
        assert_eq!(found.iter().map(|v| v.mount.to_str().unwrap()).collect::<Vec<_>>(), vec!["/mnt/big", "/data"]);
    }

    #[test]
    fn a_mac_external_volume_counts_and_its_system_volumes_do_not() {
        let mounts = vec![
            m("/", "/dev/disk3s1s1", "apfs", 460, 120),
            m("/System/Volumes/Data", "/dev/disk3s5", "apfs", 460, 120),
            m("/Volumes/Archive", "/dev/disk5s1", "apfs", 4000, 3000),
        ];
        let found = attached(&mounts, Path::new("/Users/a/Library/Application Support/com.c0mpute.c0mpute"));
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].mount, Path::new("/Volumes/Archive"));
    }

    #[test]
    fn the_switch_reads_the_usual_off_words() {
        assert!(enabled_with(None) && enabled_with(Some("1")) && enabled_with(Some("")));
        for off in ["0", "false", "No", " off "] {
            assert!(!enabled_with(Some(off)), "{off}");
        }
    }

    /// A temp dir standing in for a mounted volume, and one for the data dir.
    fn fake(free_here: u64, free_there: u64) -> (tempfile::TempDir, tempfile::TempDir, Vec<Mount>) {
        let data = tempfile::tempdir().unwrap();
        let vol = tempfile::tempdir().unwrap();
        let mounts = vec![
            Mount { mount: resolve(data.path()), device: "/dev/vda1".into(), fs: "ext4".into(), total_bytes: 200 * GIB, free_bytes: free_here, removable: false },
            Mount { mount: resolve(vol.path()), device: "/dev/vdb1".into(), fs: "ext4".into(), total_bytes: 4000 * GIB, free_bytes: free_there, removable: false },
        ];
        (data, vol, mounts)
    }

    #[test]
    fn a_fresh_node_moves_to_the_volume_and_stays_there() {
        let (data, vol, mut mounts) = fake(50 * GIB, 3000 * GIB);
        let root = resolve(vol.path()).join(DIR_NAME);
        match adopt(data.path(), &mounts) {
            Some(Outcome::Adopted { root: r, .. }) => assert_eq!(r, root),
            other => panic!("{other:?}"),
        }
        assert!(root.is_dir());
        assert_eq!(chosen(data.path(), &mounts), Some(root.clone()));
        assert_eq!(adopt(data.path(), &mounts), None, "a choice is made once");
        // The volume fills up past the system disk: the node does not move back.
        mounts[1].free_bytes = GIB;
        assert_eq!(chosen(data.path(), &mounts), Some(root));
    }

    #[test]
    fn a_node_that_holds_data_is_not_moved() {
        let (data, vol, mounts) = fake(50 * GIB, 3000 * GIB);
        std::fs::create_dir_all(data.path().join("shards/ab")).unwrap();
        let moved = Outcome::Adopted { root: resolve(vol.path()).join(DIR_NAME), volume: mounts[1].clone() };
        assert_eq!(adopt(data.path(), &mounts), Some(moved), "empty directories are not data");
        clear_choice(data.path()).unwrap();
        std::fs::write(data.path().join("shards/ab/cd"), b"x").unwrap();
        assert!(matches!(adopt(data.path(), &mounts), Some(Outcome::HoldsData { .. })));
        assert!(read_choice(data.path()).is_none(), "nothing is recorded");
    }

    #[test]
    fn a_directory_another_node_stores_in_is_not_taken() {
        // Two nodes on one machine (two users, two HOMEs): the second must
        // not share the first one's store.
        let (data, vol, mounts) = fake(50 * GIB, 3000 * GIB);
        let theirs = resolve(vol.path()).join(DIR_NAME);
        std::fs::create_dir_all(theirs.join("shards/ab")).unwrap();
        std::fs::write(theirs.join("shards/ab/cd"), b"x").unwrap();
        assert!(matches!(adopt(data.path(), &mounts), Some(Outcome::InUse { .. })));
        assert!(read_choice(data.path()).is_none());
    }

    #[test]
    fn an_unmounted_volume_is_not_used() {
        let (data, _vol, mounts) = fake(50 * GIB, 3000 * GIB);
        assert!(matches!(adopt(data.path(), &mounts), Some(Outcome::Adopted { .. })));
        let only_root = vec![mounts[0].clone()];
        assert_eq!(chosen(data.path(), &only_root), None);
        assert!(missing(data.path(), &only_root).is_some());
        assert!(missing(data.path(), &mounts).is_none());
    }

    #[test]
    fn staying_on_the_data_dir_is_a_choice_too() {
        let (data, _vol, mounts) = fake(50 * GIB, 3000 * GIB);
        write_choice(data.path(), &Choice { root: None, mount: None, device: None }).unwrap();
        assert_eq!(adopt(data.path(), &mounts), None);
        assert_eq!(chosen(data.path(), &mounts), None);
        assert!(missing(data.path(), &mounts).is_none());
    }

    #[cfg(unix)]
    #[test]
    fn a_volume_the_node_cannot_write_is_reported_not_recorded() {
        use std::os::unix::fs::PermissionsExt;
        let (data, vol, mounts) = fake(50 * GIB, 3000 * GIB);
        std::fs::set_permissions(vol.path(), std::fs::Permissions::from_mode(0o555)).unwrap();
        let out = adopt(data.path(), &mounts);
        std::fs::set_permissions(vol.path(), std::fs::Permissions::from_mode(0o755)).unwrap();
        // root ignores the mode (CI containers): either answer is right there.
        if !matches!(out, Some(Outcome::Adopted { .. })) {
            assert!(matches!(out, Some(Outcome::NotWritable { .. })), "{out:?}");
            assert!(read_choice(data.path()).is_none());
        }
    }

    #[test]
    fn a_non_storage_node_sweeps_stale_shards_but_keeps_them_when_storage_is_on() {
        let root = tempfile::tempdir().unwrap();
        let shards = root.path().join("shards/ab");
        std::fs::create_dir_all(&shards).unwrap();
        std::fs::write(shards.join("cd"), vec![0u8; 4096]).unwrap();
        // A hosted site lives beside shards and must never be touched.
        std::fs::create_dir_all(root.path().join("hosting/site")).unwrap();
        std::fs::write(root.path().join("hosting/site/index.html"), b"keep").unwrap();

        // Storage on: nothing is removed.
        assert_eq!(reclaim_shards_if_no_storage(root.path(), true), 0);
        assert!(root.path().join("shards").exists());

        // Storage off: shards are swept and the bytes reported; hosting stays.
        let freed = reclaim_shards_if_no_storage(root.path(), false);
        assert!(freed >= 4096, "reported {freed} bytes freed");
        assert!(!root.path().join("shards").exists(), "shards removed");
        assert!(root.path().join("hosting/site/index.html").exists(), "hosting untouched");

        // Idempotent: a second sweep with nothing to do returns 0.
        assert_eq!(reclaim_shards_if_no_storage(root.path(), false), 0);
    }
}
