//! `c0mpute mine on|off|status|setup`: mine crypto on this node's idle GPU/CPU
//! to the c0mpute house pool, settled through the earnings ledger minus the 5%
//! house fee. See c0mpute_core::mine and dips/0039-mining.md.

use std::path::Path;
use std::time::Duration;

use anyhow::Result;
use c0mpute_core::Config;
use c0mpute_core::mine;
use clap::Subcommand;

#[derive(Subcommand, Debug)]
pub enum MineCmd {
    /// Mine idle compute to your earnings (opt-in; off by default). Runs only
    /// while this node has no paid work and stops the moment a bid or job
    /// arrives. Pulls the runner image if it is missing.
    On {
        /// Also mine while private mode is on.
        #[arg(long)]
        allow_private: bool,
        /// Advertise the CPU backend instead of GPU.
        #[arg(long)]
        cpu: bool,
        /// Payout address (default: the account's payout address).
        #[arg(long)]
        payout: Option<String>,
    },
    /// Stop mining (and stop a running miner now).
    Off,
    /// What the miner is doing: state, hashrate, accepted shares.
    Status {
        #[arg(long)]
        json: bool,
    },
    /// Put the runner image on this node (pull the pinned build, or build it).
    Setup {
        /// Build from source without trying the registry.
        #[arg(long)]
        build: bool,
    },
}

const FEE: &str = "Mining settles through the c0mpute house pool and the earnings ledger, minus the 5% house fee (the same fee the job market takes). Paid jobs always out-earn mining and preempt it.";

pub async fn run(cmd: MineCmd, config_path: &Path) -> Result<()> {
    match cmd {
        MineCmd::On { allow_private, cpu, payout } => {
            let mut cfg = Config::load_or_default(config_path)?;
            cfg.mine.enabled = true;
            if allow_private {
                cfg.mine.allow_in_private = true;
            }
            cfg.mine.backend = if cpu { "cpu".into() } else { "gpu".into() };
            if let Some(p) = payout {
                cfg.mine.payout_address = p.trim().to_string();
            }
            cfg.save(config_path)?;
            if mine::image_version(&mine::runner_image()).as_deref() != Some(mine::XMRIG_VERSION) {
                let how = mine::setup(false, &|l: &str| println!("{l}")).await?;
                println!("runner image ready ({how:?})");
            }
            println!("{FEE}");
            let ram = c0mpute_core::text::local_ram_mb() / 1024;
            println!(
                "on ({} backend): up to {:.1} CPUs and {} GB RAM, after {}s idle; stopped within {}s of paid work.",
                cfg.mine.backend,
                cfg.mine.effective_cpus(),
                cfg.mine.effective_memory_gb(ram),
                cfg.mine.idle_secs,
                cfg.mine.stop_grace_secs
            );
            match mine::blocked_reason(&cfg.mine) {
                Some(why) => println!("not mining yet: {why}"),
                None => println!("a running worker picks this up within 10 s (`c0mpute mine status`)."),
            }
            Ok(())
        }
        MineCmd::Off => {
            let mut cfg = Config::load_or_default(config_path)?;
            cfg.mine.enabled = false;
            cfg.save(config_path)?;
            if c0mpute_core::container::which().is_some() {
                mine::stop_all(Duration::from_secs(cfg.mine.stop_grace_secs)).await;
            }
            println!("off: no longer mining.");
            Ok(())
        }
        MineCmd::Status { json } => {
            let cfg = Config::load_or_default(config_path)?;
            let st = mine::read_status();
            if json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&serde_json::json!({
                        "enabled": cfg.mine.enabled,
                        "blocked": mine::blocked_reason(&cfg.mine),
                        "config": cfg.mine,
                        "status": st,
                    }))?
                );
                return Ok(());
            }
            println!("{FEE}");
            println!("enabled: {}", cfg.mine.enabled);
            if let Some(why) = mine::blocked_reason(&cfg.mine) {
                println!("blocked: {why}");
            }
            if let Some(s) = st {
                println!("{}", mine::summary(&s));
            }
            Ok(())
        }
        MineCmd::Setup { build } => {
            let how = mine::setup(build, &|l: &str| println!("{l}")).await?;
            println!("runner image ready as {} ({how:?})", mine::runner_image());
            Ok(())
        }
    }
}
