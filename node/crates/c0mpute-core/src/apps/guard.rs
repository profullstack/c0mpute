//! The apps egress guard for a worker that does not run as root.
//!
//! The guard itself is the `c0mpute-apps` docker network on the `c0apps0`
//! bridge plus iptables rules ([`super::runtime::guard_rules`]). Only root
//! can add those rules, and the operator's rule is that the worker does not
//! run as root. So root does it on the worker's behalf: `c0mpute apps guard
//! install` (run by the `c0mpute-apps-guard` systemd service, re-run every
//! minute by its timer) creates the network, applies the rules and writes a
//! root-owned attestation file saying so. A non-root worker trusts the guard
//! only while that file:
//!
//! - is owned by root, not writable by group or other, in a root-owned
//!   directory that is not writable by group or other, and not a symlink;
//! - is fresh (written within [`MAX_AGE`]);
//! - names the network docker reports now (same id, still passing
//!   [`super::runtime::inspect_guarded_network`]);
//! - carries the hash of the exact rule set this binary would apply, so a
//!   guard installed by a binary with different rules is not trusted.
//!
//! What it proves, honestly: root applied these rules to this network a
//! short while ago. It does not prove nothing removed them since (a docker
//! restart, a `ufw reload` or anyone in the docker group, which is
//! root-equivalent on the host, can). That is why the timer re-applies them
//! every minute and the file goes stale fast.

use std::path::Path;
use std::time::Duration;

use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};

use super::runtime::{APPS_BRIDGE, APPS_NETWORK};

/// Where root writes the attestation. `/run` is a tmpfs, so a reboot clears
/// it until the service runs again.
pub const ATTESTATION_DIR: &str = "/run/c0mpute";
pub const ATTESTATION_PATH: &str = "/run/c0mpute/apps-guard.json";
/// How old an attestation may be. The timer rewrites it every minute.
pub const MAX_AGE: Duration = Duration::from_secs(180);
/// Clock skew tolerated for an attestation dated in the future.
const MAX_FUTURE: Duration = Duration::from_secs(60);
/// What a non-root operator runs to fix a missing or stale guard.
pub const FIX_HINT: &str = "install and enable the root c0mpute-apps-guard service and timer (scripts/systemd/, see docs/apps.md: `sudo systemctl enable --now c0mpute-apps-guard.timer`), or run `sudo c0mpute apps guard install` once to check";

/// What root wrote after applying the guard.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Attestation {
    pub version: u32,
    pub network: String,
    pub bridge: String,
    pub network_id: String,
    /// [`rules_hash`] of the rules applied.
    pub rules_sha256: String,
    /// Unix seconds when the rules were (re)applied.
    pub applied_at: u64,
    /// The c0mpute version that applied them (informational).
    #[serde(default)]
    pub by: String,
}

/// A stable hash of an iptables rule set: sha256 over each rule's argv,
/// arguments separated by 0x1f and rules by '\n'.
pub fn rules_hash(rules: &[Vec<String>]) -> String {
    use sha2::{Digest, Sha256};
    let mut h = Sha256::new();
    for rule in rules {
        h.update(rule.join("\u{1f}").as_bytes());
        h.update(b"\n");
    }
    hex::encode(h.finalize())
}

/// The hash of the rules this binary applies to the apps bridge.
pub fn expected_rules_hash() -> String {
    rules_hash(&super::runtime::guard_rules(APPS_BRIDGE))
}

/// Ownership and mode of a file or directory, as [`check_owner_mode`] needs.
#[derive(Clone, Copy, Debug)]
pub struct Facts {
    pub uid: u32,
    pub mode: u32,
}

/// The file must be owned by `trusted_uid` (root, outside tests) and not
/// writable by group or other.
pub fn check_owner_mode(what: &str, facts: Facts, trusted_uid: u32) -> Result<()> {
    ensure!(
        facts.uid == trusted_uid,
        "{what} is owned by uid {}, not root (uid {trusted_uid})",
        facts.uid
    );
    ensure!(
        facts.mode & 0o022 == 0,
        "{what} is writable by group or other (mode {:o})",
        facts.mode & 0o7777
    );
    Ok(())
}

/// The attestation's content against what is true now.
pub fn check_attestation(a: &Attestation, now: u64, network_id: &str, expected_hash: &str) -> Result<()> {
    ensure!(a.version == 1, "unknown attestation version {}", a.version);
    ensure!(
        a.network == APPS_NETWORK && a.bridge == APPS_BRIDGE,
        "attestation is for network {} on {}, not {APPS_NETWORK} on {APPS_BRIDGE}",
        a.network,
        a.bridge
    );
    ensure!(
        a.applied_at <= now.saturating_add(MAX_FUTURE.as_secs()),
        "attestation is dated in the future ({}s ahead)",
        a.applied_at - now
    );
    let age = now.saturating_sub(a.applied_at);
    ensure!(
        age <= MAX_AGE.as_secs(),
        "attestation is stale: written {age}s ago, trusted for {}s (is the c0mpute-apps-guard.timer running?)",
        MAX_AGE.as_secs()
    );
    ensure!(
        !network_id.is_empty() && a.network_id == network_id,
        "attestation names network id {}, docker reports {network_id} (the network was recreated since)",
        short(&a.network_id)
    );
    ensure!(
        a.rules_sha256 == expected_hash,
        "attested rule set {} is not this binary's {} (update the c0mpute the root service runs to the worker's version)",
        short(&a.rules_sha256),
        short(expected_hash)
    );
    Ok(())
}

fn short(s: &str) -> &str {
    s.get(..12).unwrap_or(s)
}

#[cfg(unix)]
fn facts_of(m: &std::fs::Metadata) -> Facts {
    use std::os::unix::fs::MetadataExt;
    Facts { uid: m.uid(), mode: m.mode() }
}

/// Read and parse the attestation at `path`, checking the file and its
/// directory belong to `trusted_uid` (0 outside tests) and are not
/// writable by anyone else. The file is opened without following symlinks
/// and checked on the open handle, so it cannot be swapped in between.
#[cfg(unix)]
pub fn read_attestation(path: &Path, trusted_uid: u32) -> Result<Attestation> {
    use std::io::Read;
    use std::os::unix::fs::OpenOptionsExt;

    let dir = path.parent().context("attestation path has no directory")?;
    let dir_meta = std::fs::symlink_metadata(dir).with_context(|| format!("{} is missing", dir.display()))?;
    ensure!(dir_meta.is_dir(), "{} is not a directory", dir.display());
    check_owner_mode(&dir.display().to_string(), facts_of(&dir_meta), trusted_uid)?;

    let mut f = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .with_context(|| format!("no apps guard attestation at {}", path.display()))?;
    let meta = f.metadata()?;
    ensure!(meta.is_file(), "{} is not a regular file", path.display());
    check_owner_mode(&path.display().to_string(), facts_of(&meta), trusted_uid)?;
    ensure!(meta.len() <= 64 * 1024, "{} is too large", path.display());
    let mut buf = Vec::new();
    f.read_to_end(&mut buf)?;
    serde_json::from_slice(&buf).with_context(|| format!("{} is not a valid attestation", path.display()))
}

#[cfg(not(unix))]
pub fn read_attestation(_path: &Path, _trusted_uid: u32) -> Result<Attestation> {
    bail!("the apps guard attestation is only supported on unix")
}

/// Write the attestation as root: the directory root-owned 0755, the file
/// 0644, replaced atomically.
#[cfg(unix)]
pub fn write_attestation(path: &Path, a: &Attestation) -> Result<()> {
    use std::io::Write;
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};

    let dir = path.parent().context("attestation path has no directory")?;
    std::fs::create_dir_all(dir).with_context(|| format!("create {}", dir.display()))?;
    std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o755))?;
    let me = unsafe { libc::geteuid() };
    let dir_meta = std::fs::symlink_metadata(dir)?;
    ensure!(dir_meta.is_dir(), "{} is not a directory", dir.display());
    check_owner_mode(&dir.display().to_string(), facts_of(&dir_meta), me)?;

    let tmp = path.with_extension("json.tmp");
    let _ = std::fs::remove_file(&tmp);
    {
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o644)
            .custom_flags(libc::O_NOFOLLOW)
            .open(&tmp)
            .with_context(|| format!("create {}", tmp.display()))?;
        f.set_permissions(std::fs::Permissions::from_mode(0o644))?;
        f.write_all(&serde_json::to_vec_pretty(a)?)?;
        f.write_all(b"\n")?;
        f.sync_all()?;
    }
    std::fs::rename(&tmp, path).with_context(|| format!("write {}", path.display()))?;
    Ok(())
}

#[cfg(not(unix))]
pub fn write_attestation(_path: &Path, _a: &Attestation) -> Result<()> {
    bail!("the apps guard attestation is only supported on unix")
}

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// The apps network as docker describes it, checked, and its id.
async fn verified_network() -> Result<String> {
    let value = super::runtime::inspect_apps_network().await?;
    super::runtime::inspect_guarded_network(&value)?;
    let id = value[0]["Id"].as_str().unwrap_or_default().to_string();
    ensure!(!id.is_empty(), "docker reports no id for the {APPS_NETWORK} network");
    Ok(id)
}

/// Non-root: is the root-installed guard attested, fresh, on the network
/// docker has now, with this binary's rules?
pub async fn verify_attested() -> Result<Attestation> {
    let a = read_attestation(Path::new(ATTESTATION_PATH), 0)?;
    let id = verified_network().await?;
    check_attestation(&a, now_secs(), &id, &expected_rules_hash())?;
    Ok(a)
}

/// Root: create (or check) the apps network, apply the guard rules and
/// write the attestation. Idempotent: rules already in are not added again.
pub async fn install() -> Result<Attestation> {
    ensure!(crate::container_run::is_root(), "`c0mpute apps guard install` must run as root (it changes iptables)");
    crate::container_run::ensure_bridge_network(APPS_NETWORK, APPS_BRIDGE, "c0mpute.apps=1")
        .await
        .context("create the apps network")?;
    let network_id = verified_network().await.context("the apps network is not safe to guard")?;
    let rules = super::runtime::guard_rules(APPS_BRIDGE);
    if !crate::container_run::ensure_rules(rules.clone()).await {
        bail!("iptables refused the apps guard rules (is iptables installed, and docker's DOCKER-USER chain present?)");
    }
    let a = Attestation {
        version: 1,
        network: APPS_NETWORK.into(),
        bridge: APPS_BRIDGE.into(),
        network_id,
        rules_sha256: rules_hash(&rules),
        applied_at: now_secs(),
        by: env!("CARGO_PKG_VERSION").into(),
    };
    write_attestation(Path::new(ATTESTATION_PATH), &a)?;
    Ok(a)
}

/// Root: delete the attestation first (a non-root worker then stops trusting
/// the guard within a check), then the rules. The network is left alone:
/// app containers may still be attached to it.
pub async fn remove() -> Result<()> {
    ensure!(crate::container_run::is_root(), "`c0mpute apps guard remove` must run as root (it changes iptables)");
    match std::fs::remove_file(ATTESTATION_PATH) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e).context(format!("remove {ATTESTATION_PATH}")),
    }
    for rule in super::runtime::guard_rules(APPS_BRIDGE) {
        let (chain, rest) = rule.split_first().expect("non-empty rule");
        // Delete every copy (an older install may have inserted one twice).
        for _ in 0..8 {
            let mut del = vec!["-D".to_string(), chain.clone()];
            del.extend(rest.iter().cloned());
            let ok = tokio::process::Command::new("iptables")
                .args(&del)
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status()
                .await
                .is_ok_and(|s| s.success());
            if !ok {
                break;
            }
        }
    }
    Ok(())
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn me() -> u32 {
        unsafe { libc::geteuid() }
    }

    fn good(now: u64) -> Attestation {
        Attestation {
            version: 1,
            network: APPS_NETWORK.into(),
            bridge: APPS_BRIDGE.into(),
            network_id: "abc123".into(),
            rules_sha256: expected_rules_hash(),
            applied_at: now - 30,
            by: "test".into(),
        }
    }

    /// A directory and attestation file laid out the way root writes them,
    /// owned by the test user (the fake-uid seam stands in for root).
    fn layout(dir_mode: u32, file_mode: u32) -> (tempfile::TempDir, std::path::PathBuf) {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("run");
        std::fs::create_dir(&dir).unwrap();
        let path = dir.join("apps-guard.json");
        std::fs::write(&path, serde_json::to_vec(&good(1_000_000)).unwrap()).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(file_mode)).unwrap();
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(dir_mode)).unwrap();
        (tmp, path)
    }

    #[test]
    fn a_root_owned_private_attestation_reads() {
        let (_t, path) = layout(0o755, 0o644);
        let a = read_attestation(&path, me()).expect("reads");
        assert_eq!(a, good(1_000_000));
    }

    #[test]
    fn an_attestation_not_owned_by_root_is_refused() {
        let (_t, path) = layout(0o755, 0o644);
        let err = read_attestation(&path, me().wrapping_add(1)).unwrap_err().to_string();
        assert!(err.contains("owned by uid"), "{err}");
    }

    #[test]
    fn a_group_or_world_writable_file_or_directory_is_refused() {
        for (dir_mode, file_mode) in [(0o755, 0o664), (0o755, 0o646), (0o775, 0o644), (0o757, 0o644), (0o1777, 0o644)] {
            let (_t, path) = layout(dir_mode, file_mode);
            let err = read_attestation(&path, me()).unwrap_err().to_string();
            assert!(err.contains("writable by group or other"), "{dir_mode:o}/{file_mode:o}: {err}");
        }
    }

    #[test]
    fn a_symlinked_or_missing_attestation_is_refused() {
        let (t, path) = layout(0o755, 0o644);
        let link = path.parent().unwrap().join("link.json");
        std::os::unix::fs::symlink(&path, &link).unwrap();
        assert!(read_attestation(&link, me()).is_err());
        assert!(read_attestation(&t.path().join("run/none.json"), me()).is_err());
        assert!(read_attestation(&t.path().join("nodir/a.json"), me()).is_err());
    }

    #[test]
    fn garbage_is_refused() {
        let (_t, path) = layout(0o755, 0o644);
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
        std::fs::write(&path, b"{not json").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert!(read_attestation(&path, me()).is_err());
    }

    #[test]
    fn write_then_read_round_trips_with_safe_modes() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("c0mpute/apps-guard.json");
        let a = good(2_000_000);
        write_attestation(&path, &a).unwrap();
        // Idempotent: a second write replaces it.
        write_attestation(&path, &a).unwrap();
        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o644);
        let dmode = std::fs::metadata(path.parent().unwrap()).unwrap().permissions().mode() & 0o777;
        assert_eq!(dmode, 0o755);
        assert_eq!(read_attestation(&path, me()).unwrap(), a);
    }

    #[test]
    fn a_fresh_matching_attestation_passes() {
        let now = 1_000_000;
        check_attestation(&good(now), now, "abc123", &expected_rules_hash()).unwrap();
        // Right at the bound still passes; slight clock skew too.
        let mut a = good(now);
        a.applied_at = now - MAX_AGE.as_secs();
        check_attestation(&a, now, "abc123", &expected_rules_hash()).unwrap();
        a.applied_at = now + 10;
        check_attestation(&a, now, "abc123", &expected_rules_hash()).unwrap();
    }

    #[test]
    fn a_stale_or_future_attestation_is_refused() {
        let now = 1_000_000;
        let mut a = good(now);
        a.applied_at = now - MAX_AGE.as_secs() - 1;
        let err = check_attestation(&a, now, "abc123", &expected_rules_hash()).unwrap_err().to_string();
        assert!(err.contains("stale"), "{err}");
        a.applied_at = now + 3600;
        let err = check_attestation(&a, now, "abc123", &expected_rules_hash()).unwrap_err().to_string();
        assert!(err.contains("future"), "{err}");
    }

    #[test]
    fn another_network_id_is_refused() {
        let now = 1_000_000;
        let err = check_attestation(&good(now), now, "recreated", &expected_rules_hash()).unwrap_err().to_string();
        assert!(err.contains("network id"), "{err}");
        assert!(check_attestation(&good(now), now, "", &expected_rules_hash()).is_err());
        let mut a = good(now);
        a.network_id = String::new();
        assert!(check_attestation(&a, now, "", &expected_rules_hash()).is_err());
    }

    #[test]
    fn rules_from_another_binary_are_refused() {
        let now = 1_000_000;
        let mut a = good(now);
        let mut older = super::super::runtime::guard_rules(APPS_BRIDGE);
        older.pop();
        a.rules_sha256 = rules_hash(&older);
        let err = check_attestation(&a, now, "abc123", &expected_rules_hash()).unwrap_err().to_string();
        assert!(err.contains("rule set"), "{err}");
    }

    #[test]
    fn another_bridge_or_version_is_refused() {
        let now = 1_000_000;
        let mut a = good(now);
        a.bridge = "docker0".into();
        assert!(check_attestation(&a, now, "abc123", &expected_rules_hash()).is_err());
        let mut a = good(now);
        a.version = 2;
        assert!(check_attestation(&a, now, "abc123", &expected_rules_hash()).is_err());
    }

    #[test]
    fn the_rules_hash_is_stable_and_order_sensitive() {
        let rules = super::super::runtime::guard_rules(APPS_BRIDGE);
        assert_eq!(rules_hash(&rules), rules_hash(&rules.clone()));
        assert_eq!(rules_hash(&rules).len(), 64);
        let mut rev = rules.clone();
        rev.reverse();
        assert_ne!(rules_hash(&rules), rules_hash(&rev));
        // Argument boundaries matter: ["a b"] is not ["a", "b"].
        assert_ne!(
            rules_hash(&[vec!["a b".into()]]),
            rules_hash(&[vec!["a".into(), "b".into()]])
        );
    }

    #[test]
    fn the_rules_hash_changes_with_the_bridge() {
        assert_ne!(
            rules_hash(&super::super::runtime::guard_rules(APPS_BRIDGE)),
            rules_hash(&super::super::runtime::guard_rules("c0jobs0"))
        );
    }
}
