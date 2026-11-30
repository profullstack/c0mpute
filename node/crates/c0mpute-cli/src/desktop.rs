//! `c0mpute desktop rent|ls|connect|link|stop`: rent a Linux desktop on a
//! c0mpute worker by the day and reach it with VNC over the c0mpute network.

use std::net::SocketAddr;
use std::time::Duration;

use anyhow::{Context, Result};
use c0mpute_core::desktop::{self, StartRequest};
use clap::{Parser, Subcommand};

#[derive(Parser, Debug)]
#[command(name = "c0mpute desktop", about = "Rent a Linux desktop by the day and reach it with VNC over the c0mpute network")]
struct DesktopCli {
    #[command(subcommand)]
    cmd: Sub,
}

#[derive(Subcommand, Debug)]
enum Sub {
    /// Rent a desktop (Debian + Xfce). Prints a link for the c0mpute.com/desktop app.
    Rent {
        /// Rental length; the worker ends the desktop (and wipes it) when it runs out.
        #[arg(long, default_value_t = 1)]
        days: u32,
        /// RAM limit, e.g. 4g (whole GB).
        #[arg(long, default_value = "4g")]
        ram: String,
        #[arg(long, default_value_t = 2.0)]
        cpus: f64,
        /// Screen size WxH. Use a portrait size such as 430x932 for a phone.
        #[arg(long, default_value = desktop::DEFAULT_RESOLUTION)]
        resolution: String,
        /// Most you pay for the whole rental, USD (default: $5 x days).
        #[arg(long)]
        max_price: Option<f64>,
        /// Only accept bids from these worker peer ids. Repeatable.
        #[arg(long)]
        worker: Vec<String>,
        #[arg(long, default_value_t = 600)]
        timeout_secs: u64,
        #[arg(long)]
        json: bool,
    },
    /// List the desktops rented from this machine.
    Ls {
        #[arg(long)]
        json: bool,
    },
    /// Forward a local port to the desktop over the c0mpute network, then
    /// point any VNC client at it (end to end: no gateway in the path).
    Connect {
        id: String,
        #[arg(long, default_value = "127.0.0.1:5901")]
        listen: SocketAddr,
    },
    /// Print the c0mpute.com/desktop link (opens the desktop in a browser or on a phone).
    Link {
        id: String,
        #[arg(long, default_value = desktop::APP_URL)]
        base: String,
    },
    /// End a desktop early. Its files are wiped.
    Stop {
        id: String,
        #[arg(long, default_value_t = 300)]
        timeout_secs: u64,
    },
}

fn parse_ram_gb(s: &str) -> Result<u32> {
    let t = s.trim().to_ascii_lowercase();
    let n = t.trim_end_matches("gb").trim_end_matches('g');
    n.parse::<u32>().with_context(|| format!("--ram {s:?}: use whole gigabytes, e.g. 4g"))
}

fn left(expires_at: u64) -> String {
    let now = c0mpute_core::gameserver::now_secs();
    if now >= expires_at {
        return "expired".into();
    }
    let s = expires_at - now;
    format!("{}d{:02}h{:02}m", s / 86_400, (s % 86_400) / 3600, (s % 3600) / 60)
}

async fn buyer() -> Result<c0mpute_core::Supervisor> {
    let sup = c0mpute_core::Supervisor::boot_buyer(c0mpute_core::Config::default()).await?;
    // Let the swarm find peers before the auction or the dial.
    tokio::time::sleep(Duration::from_secs(5)).await;
    Ok(sup)
}

pub async fn run(args: &[String]) -> Result<()> {
    let cli = DesktopCli::try_parse_from(std::iter::once("c0mpute desktop".to_string()).chain(args.iter().cloned())).unwrap_or_else(|e| e.exit());
    let dir = desktop::buyer_dir();
    match cli.cmd {
        Sub::Rent { days, ram, cpus, resolution, max_price, worker, timeout_secs, json } => {
            let req = StartRequest {
                days,
                ram_gb: parse_ram_gb(&ram)?,
                cpus,
                resolution,
                max_price_usd: max_price.unwrap_or(desktop::USD_PER_DAY * f64::from(days)),
                workers: worker,
                timeout: Duration::from_secs(timeout_secs.clamp(60, 3600)),
            };
            eprintln!("looking for a worker that rents desktops (up to ${:.2}) ...", req.max_price_usd);
            let sup = buyer().await?;
            let r = desktop::start_with(sup.libp2p.clone(), &dir, req).await?;
            if json {
                println!("{}", serde_json::json!({"rental": r, "link": r.share_link(desktop::APP_URL)}));
            } else {
                println!("desktop {} is up on worker {}", r.id, r.worker);
                println!("  ${:.2} for {} day(s), ends in {}", r.price_usd, r.days, left(r.expires_at));
                println!("  open on any device:  {}", r.share_link(desktop::APP_URL));
                println!("  or with a VNC client: c0mpute desktop connect {}   (then vnc://127.0.0.1:5901, password {})", r.id, r.vnc_password);
                println!("  end it early:         c0mpute desktop stop {}", r.id);
                println!("  anyone with the link can use the desktop until it ends; keep it private");
            }
            Ok(())
        }
        Sub::Ls { json } => {
            let all = desktop::load_rentals(&dir);
            if json {
                println!("{}", serde_json::to_string(&all)?);
                return Ok(());
            }
            if all.is_empty() {
                println!("no desktops rented from this machine (c0mpute desktop rent --days 1)");
            }
            for r in all {
                let status = if r.stopped_at.is_some() { "stopped".to_string() } else { left(r.expires_at) };
                println!("{:20} {:10} {}g/{}cpu  {}  {}", r.id, r.resolution, r.ram_gb, r.cpus, status, r.worker);
            }
            Ok(())
        }
        Sub::Connect { id, listen } => {
            let r = desktop::find_rental(&dir, &id)?;
            let sup = buyer().await?;
            eprintln!("reaching {} on worker {} over the c0mpute network ...", r.id, r.worker);
            // Prove the path once before telling the user to connect.
            drop(desktop::open_session(&sup.libp2p, &r.worker, &r.id, &r.access_token, Duration::from_secs(60)).await?);
            println!("connect a VNC client to vnc://{listen}  (password {}); Ctrl-C to stop forwarding", r.vnc_password);
            desktop::forward(sup.libp2p.clone(), r, listen).await
        }
        Sub::Link { id, base } => {
            let r = desktop::find_rental(&dir, &id)?;
            println!("{}", r.share_link(&base));
            Ok(())
        }
        Sub::Stop { id, timeout_secs } => {
            let sup = buyer().await?;
            let r = desktop::stop_with(sup.libp2p.clone(), &dir, &id, Duration::from_secs(timeout_secs.clamp(30, 3600))).await?;
            println!("{} ended; its files are wiped", r.id);
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ram_and_left() {
        assert_eq!(parse_ram_gb("4g").unwrap(), 4);
        assert!(parse_ram_gb("1.5g").is_err());
        assert_eq!(left(0), "expired");
    }
}
