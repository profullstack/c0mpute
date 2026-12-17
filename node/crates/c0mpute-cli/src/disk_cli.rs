//! `c0mpute disk`: the operator's allotment of disk for the network.
//!
//! One number for everything a node keeps for other people (storage shards,
//! hosted sites, seeded torrents): `[disk] share_bytes` in config.toml, or
//! the fleet's `disk` setting from c0mpute.com/dashboard/nodes. The worker
//! fits each of those inside it when it starts
//! (`Config::apply_disk_share`).

use std::path::Path;

use anyhow::{bail, Result};
use clap::Subcommand;
use serde_json::json;

use c0mpute_core::config::{split_disk_share, Config};
use c0mpute_core::fleet_settings::{self, MIN_DISK_SHARE_BYTES};
use c0mpute_core::volumes;

#[derive(Subcommand, Debug)]
pub enum DiskCmd {
    /// The allotment, where it comes from, what is held and the disk.
    Show {
        /// Print JSON.
        #[arg(long)]
        json: bool,
    },
    /// Share at most this much disk with the network: `500GiB`, `2TiB`,
    /// `750G`. `auto` (or `off`) goes back to sizing from the disk. Takes
    /// effect when the worker restarts.
    Share {
        /// A size (at least 1 GiB), or `auto`.
        size: String,
    },
    /// Large attached volumes (`/mnt/vdb`, `/data`, a second disk) and the
    /// one this node stores on. A node that holds nothing yet moves to the
    /// roomiest one by itself when its worker starts.
    Volume {
        #[command(subcommand)]
        cmd: Option<VolumeCmd>,
    },
}

#[derive(Subcommand, Debug)]
pub enum VolumeCmd {
    /// The volumes found, the storage root in use and what the next worker
    /// start will do.
    Show {
        /// Print JSON.
        #[arg(long)]
        json: bool,
    },
    /// Store on this volume: a mount point (`/mnt/vdb`), `auto` for the
    /// roomiest one, or `off` to stay on the data dir. Takes effect when the
    /// worker restarts. Data the node already holds is not moved: stop the
    /// worker and move it first (the command says how).
    Use {
        /// A mount point, `auto` or `off`.
        target: String,
        /// Switch even though the current root holds data that was not
        /// moved (the node starts empty on the volume).
        #[arg(long)]
        force: bool,
    },
}

pub async fn run(cmd: Option<DiskCmd>, config_path: &Path) -> Result<()> {
    match cmd.unwrap_or(DiskCmd::Show { json: false }) {
        DiskCmd::Show { json } => show(config_path, json),
        DiskCmd::Share { size } => share(config_path, &size),
        DiskCmd::Volume { cmd } => match cmd.unwrap_or(VolumeCmd::Show { json: false }) {
            VolumeCmd::Show { json } => volume_show(config_path, json),
            VolumeCmd::Use { target, force } => volume_use(config_path, &target, force),
        },
    }
}

/// The default data dir: where the volume choice is recorded.
fn data_dir() -> Result<std::path::PathBuf> {
    c0mpute_core::config::data_dir().ok_or_else(|| anyhow::anyhow!("no data directory on this system"))
}

/// Why this node does not pick a volume by itself, if it does not.
fn not_automatic(cfg: &Config, data_dir: &Path) -> Option<String> {
    if !cfg.storage.auto_volume {
        return Some("[storage] auto_volume = false".into());
    }
    if !volumes::env_enabled() {
        return Some("C0MPUTE_VOLUMES is off".into());
    }
    (cfg.storage.root != data_dir).then(|| format!("[storage] root = {} is set in config.toml", cfg.storage.root.display()))
}

fn volume_show(config_path: &Path, as_json: bool) -> Result<()> {
    // The file as written, so an operator's own root shows as theirs.
    let raw = Config::load_raw(config_path)?;
    let cfg = Config::load_or_default(config_path)?;
    let data_dir = data_dir()?;
    let mounts = volumes::mounts();
    let found = volumes::attached(&mounts, &volumes::resolve(&data_dir));
    // The disk the root in use is on: a volume a node is already on is not
    // "attached" from its own point of view, but it is what the operator
    // asking wants to see.
    let in_use = volumes::mount_of(&mounts, &volumes::resolve(&cfg.storage.root)).cloned();
    let manual = not_automatic(&raw, &data_dir);
    let choice = volumes::read_choice(&data_dir);
    let missing = volumes::missing(&data_dir, &mounts);
    let best = volumes::best(&mounts, &volumes::resolve(&data_dir));
    let holds = volumes::holds_data(&data_dir);
    let next = if let Some(why) = &manual {
        format!("nothing: {why}")
    } else if let Some((root, mount)) = &missing {
        format!("{} is not mounted: the node stores on the data dir until it is back ({})", mount.display(), root.display())
    } else if choice.is_some() {
        "nothing: the choice is made".to_string()
    } else {
        match (&best, holds) {
            (None, _) => "nothing: no attached volume has more room than the data dir's disk".to_string(),
            (Some(v), false) if volumes::holds_data(&v.mount.join(volumes::DIR_NAME)) => format!(
                "nothing by itself: {} already holds data this node did not put there. If it is this node's: c0mpute disk volume use {}",
                v.mount.join(volumes::DIR_NAME).display(),
                v.mount.display()
            ),
            (Some(v), false) => format!("the next worker start moves storage to {}", v.mount.join(volumes::DIR_NAME).display()),
            (Some(v), true) => format!("nothing by itself: the data dir holds data. To move: {}", move_steps(&data_dir, v)),
        }
    };
    if as_json {
        println!(
            "{}",
            serde_json::to_string_pretty(&json!({
                "storage_root": cfg.storage.root,
                "storage_root_mount": in_use,
                "data_dir": data_dir,
                "automatic": manual.is_none(),
                "not_automatic_because": manual,
                "choice": choice,
                "chosen_volume_missing": missing.as_ref().map(|(_, m)| m),
                "volumes": found,
                "best": best,
                "data_dir_holds_data": holds,
                "next_worker_start": next,
            }))?
        );
        return Ok(());
    }
    println!("storage   {}", cfg.storage.root.display());
    if let Some(m) = &in_use {
        println!("          on {} ({}, {} free of {})", m.mount.display(), m.device, human(m.free_bytes), human(m.total_bytes));
    }
    if found.is_empty() {
        println!("volumes   none besides the disk the data dir is on (a volume counts from {} up, on its own device)", human(volumes::MIN_VOLUME_BYTES));
    }
    for (i, v) in found.iter().enumerate() {
        println!(
            "{}{}  {} free of {}  {} {}",
            if i == 0 { "volumes   " } else { "          " },
            v.mount.display(),
            human(v.free_bytes),
            human(v.total_bytes),
            v.fs,
            v.device
        );
    }
    println!("next      {next}");
    println!("change it: c0mpute disk volume use <mount point|auto|off>");
    Ok(())
}

/// The commands that move a node's data to a volume, for a person to run.
fn move_steps(from: &Path, v: &volumes::Mount) -> String {
    let dir = v.mount.join(volumes::DIR_NAME);
    format!(
        "stop the worker; mkdir -p {dir}; for d in shards hosting apps ads seeding swarm dm peers.json; do [ -e {from}/$d ] && mv {from}/$d {dir}/; done; c0mpute disk volume use {mount}; start the worker",
        dir = dir.display(),
        from = from.display(),
        mount = v.mount.display()
    )
}

fn volume_use(config_path: &Path, target: &str, force: bool) -> Result<()> {
    let raw = Config::load_raw(config_path)?;
    let data_dir = data_dir()?;
    if let Some(why) = not_automatic(&raw, &data_dir) {
        bail!("this node's storage root is not automatic ({why}); change that first");
    }
    if matches!(target.trim().to_ascii_lowercase().as_str(), "off" | "none" | "no") {
        let was = volumes::read_choice(&data_dir).and_then(|c| c.root);
        volumes::write_choice(&data_dir, &volumes::Choice { root: None, mount: None, device: None })?;
        println!("storage stays on the data dir {} (attached volumes are not used)", data_dir.display());
        if let Some(root) = was {
            println!("note: what the node holds under {} stays there; move it back before the worker restarts, or it starts empty", root.display());
        }
        return Ok(());
    }
    let mounts = volumes::mounts();
    let found = volumes::attached(&mounts, &volumes::resolve(&data_dir));
    let volume = if target.trim().eq_ignore_ascii_case("auto") {
        found.first().cloned().ok_or_else(|| {
            anyhow::anyhow!("no attached volume found (a volume counts from {} up, on its own device)", human(volumes::MIN_VOLUME_BYTES))
        })?
    } else {
        let want = volumes::resolve(Path::new(target.trim()));
        found.iter().find(|v| v.mount == want).cloned().ok_or_else(|| {
            let seen: Vec<String> = found.iter().map(|v| v.mount.display().to_string()).collect();
            anyhow::anyhow!(
                "{} is not an attached volume here ({}). For any other path set [storage] root in {}",
                want.display(),
                if seen.is_empty() { "none found".to_string() } else { format!("found: {}", seen.join(", ")) },
                config_path.display()
            )
        })?
    };
    let dir = volume.mount.join(volumes::DIR_NAME);
    let current = Config::load_or_default(config_path)?.storage.root;
    if current != dir && volumes::holds_data(&current) && !volumes::holds_data(&dir) && !force {
        bail!(
            "{} holds data that would be left behind. Move it first ({}), or pass --force to start empty on the volume",
            current.display(),
            move_steps(&current, &volume)
        );
    }
    let root = volumes::prepare(&volume).map_err(|e| {
        anyhow::anyhow!("cannot write {d} ({e}). Make it yours once:  sudo install -d -o \"$USER\" -m 0750 {d}", d = dir.display())
    })?;
    volumes::write_choice(
        &data_dir,
        &volumes::Choice { root: Some(root.clone()), mount: Some(volume.mount.clone()), device: Some(volume.device.clone()) },
    )?;
    println!("storage root is now {} ({} free of {} on {})", root.display(), human(volume.free_bytes), human(volume.total_bytes), volume.device);
    println!("Restart the worker to apply it (a running worker keeps the root it started with).");
    Ok(())
}

/// The allotment the next worker start uses, and where it comes from.
fn in_force(cfg: &Config, fleet: &fleet_settings::FleetSettings) -> (Option<u64>, &'static str) {
    if fleet.disk_all == Some(true) {
        return (None, "all but 20 GiB free (fleet setting; caps in config.toml are ignored)");
    }
    match (fleet.disk_share_bytes, cfg.disk.share()) {
        (Some(b), _) => (Some(b), "fleet setting (c0mpute.com/dashboard/nodes)"),
        (None, Some(b)) => (Some(b), "[disk] share_bytes"),
        (None, None) => (None, "everything but 20 GiB free, within any [storage] or [hosting] cap in config.toml"),
    }
}

fn show(config_path: &Path, as_json: bool) -> Result<()> {
    let cfg = Config::load_or_default(config_path)?;
    let fleet = fleet_settings::current();
    let (share, from) = in_force(&cfg, &fleet);
    let (free, total) = c0mpute_store::free_space_at(&cfg.storage.root);
    let started = c0mpute_core::opendisk::StorageCap::read(&cfg.storage.root);
    let split = share.map(|s| split_disk_share(s, cfg.seeding.enabled, cfg.seeding.max_bytes));
    if as_json {
        println!(
            "{}",
            serde_json::to_string_pretty(&json!({
                "share_bytes": share,
                "from": from,
                "storage_and_hosting_bytes": split.map(|s| s.0),
                "seeding_bytes": split.map(|s| s.1),
                "held_bytes_at_start": started.as_ref().map(|c| c.used_bytes),
                "worker_cap_bytes": started.as_ref().map(|c| c.cap_bytes),
                "disk_free_bytes": free,
                "disk_total_bytes": total,
                "storage_root": cfg.storage.root,
            }))?
        );
        return Ok(());
    }
    match share {
        Some(s) => println!("share     {} ({from})", human(s)),
        None => println!("share     {from}"),
    }
    if let Some((store, seed)) = split {
        println!("          storage and hosted sites {}, seeding {}", human(store), if cfg.seeding.enabled { human(seed) } else { "off".into() });
    }
    if let Some(c) = started {
        println!("held      {} when the worker started, of a {} storage cap", human(c.used_bytes), human(c.cap_bytes));
    }
    if total > 0 {
        println!("disk      {} free of {} at {}", human(free), human(total), cfg.storage.root.display());
    }
    println!("change it: c0mpute disk share <size>  (e.g. 500GiB; `auto` to size from the disk)");
    Ok(())
}

/// `auto`/`off`/`none` clear the allotment; anything else is a size.
pub fn parse_share(raw: &str) -> Result<Option<u64>> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "auto" | "off" | "none" | "0" => Ok(None),
        _ => {
            let b = crate::seeding_cli::parse_size(raw)?;
            if b < MIN_DISK_SHARE_BYTES {
                bail!("share at least 1 GiB (or `auto` to size from the disk)");
            }
            Ok(Some(b))
        }
    }
}

fn share(config_path: &Path, raw: &str) -> Result<()> {
    let want = parse_share(raw)?;
    // The file as written: the defaults a load applies must not be saved.
    let mut cfg = Config::load_raw(config_path)?;
    cfg.disk.share_bytes = want;
    cfg.save(config_path)?;
    // The newest choice wins: a share set here replaces one set from the fleet.
    let mut fleet = fleet_settings::current();
    if fleet.disk_share_bytes.is_some() || fleet.disk_all.is_some() {
        fleet.disk_share_bytes = None;
        fleet.disk_all = None;
        fleet_settings::save(&fleet)?;
    }
    match want {
        Some(b) => {
            println!("[disk] share_bytes = {b} ({}) in {}", human(b), config_path.display());
            let (_, total) = c0mpute_store::free_space_at(&cfg.storage.root);
            let room = total.saturating_sub(c0mpute_store::auto_reserve(total));
            if total > 0 && b > room {
                eprintln!(
                    "note: the disk at {} is {}; the node still keeps {} free, so it will hold at most about {}",
                    cfg.storage.root.display(),
                    human(total),
                    human(total - room),
                    human(room)
                );
            }
        }
        None => println!("[disk] share_bytes removed from {}: the node shares everything but 20 GiB free", config_path.display()),
    }
    println!("Restart the worker to apply it (a running worker keeps what it started with); a node holding more than the new share gives copies back, never below two on the network.");
    Ok(())
}

/// Bytes in GiB/TiB words.
pub fn human(b: u64) -> String {
    const GIB: f64 = (1u64 << 30) as f64;
    let g = b as f64 / GIB;
    if g >= 1024.0 {
        format!("{:.1} TiB", g / 1024.0)
    } else if g >= 10.0 {
        format!("{g:.0} GiB")
    } else {
        format!("{g:.1} GiB")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shares_parse() {
        let gib = 1u64 << 30;
        assert_eq!(parse_share("500GiB").unwrap(), Some(500 * gib));
        assert_eq!(parse_share("2TiB").unwrap(), Some(2048 * gib));
        assert_eq!(parse_share("750G").unwrap(), Some(750 * gib));
        assert_eq!(parse_share("auto").unwrap(), None);
        assert_eq!(parse_share("OFF").unwrap(), None);
        assert!(parse_share("100MiB").is_err(), "under 1 GiB");
        assert!(parse_share("lots").is_err());
    }

    #[test]
    fn fleet_setting_beats_config() {
        let gib = 1u64 << 30;
        let mut cfg = Config::default();
        let mut fleet = fleet_settings::FleetSettings::default();
        assert_eq!(in_force(&cfg, &fleet).0, None);
        cfg.disk.share_bytes = Some(100 * gib);
        assert_eq!(in_force(&cfg, &fleet).0, Some(100 * gib));
        fleet.disk_share_bytes = Some(300 * gib);
        assert_eq!(in_force(&cfg, &fleet).0, Some(300 * gib));
        fleet.disk_all = Some(true);
        assert_eq!(in_force(&cfg, &fleet).0, None);
        assert!(in_force(&cfg, &fleet).1.contains("all but 20 GiB"));
    }

    #[test]
    fn human_sizes() {
        let gib = 1u64 << 30;
        assert_eq!(human(500 * gib), "500 GiB");
        assert_eq!(human(2048 * gib), "2.0 TiB");
        assert_eq!(human(gib + gib / 2), "1.5 GiB");
    }
}
