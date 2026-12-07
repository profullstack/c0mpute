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
}

pub async fn run(cmd: Option<DiskCmd>, config_path: &Path) -> Result<()> {
    match cmd.unwrap_or(DiskCmd::Show { json: false }) {
        DiskCmd::Show { json } => show(config_path, json),
        DiskCmd::Share { size } => share(config_path, &size),
    }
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
