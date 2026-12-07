//! A throwaway Scallion relay for multi-host testing (issue #386, item 5).
//!
//! Not a product surface and not shipped in releases: a test harness that
//! runs the same relay code a worker runs, without the rest of the worker
//! (gateway, jobs, storage, auto-update, account links), so it can sit next
//! to production workers on a shared host without touching them.
//!
//! What it runs, all from the library the worker uses:
//!
//! - a libp2p node (`Libp2pNetwork`) with its own identity in `--dir`,
//!   listening only where `--listen` says, bootstrapping from
//!   `C0MPUTE_BOOTSTRAP_MODE` / `C0MPUTE_BOOTSTRAP_PEERS` like any node;
//! - `scallion_node::start`, fed by the usual `[scallion]` environment
//!   (`C0MPUTE_SCALLION_CARRY`, `C0MPUTE_SCALLION_EXIT`,
//!   `C0MPUTE_SCALLION_EXIT_PORTS`, `C0MPUTE_SCALLION_OPERATOR`), which
//!   starts the relay and, with the exit opt-in, the real exit service;
//! - `capabilities::advertise_loop`, which puts the signed relay descriptor
//!   in the capability ad exactly as a worker does.
//!
//! It writes `<dir>/relay-status.json` every 2 s (peer id, connected peers,
//! relay counters; no key material) and exits on SIGTERM or Ctrl-C.
//!
//! ```text
//! C0MPUTE_DISABLE_MDNS=1 C0MPUTE_BOOTSTRAP_MODE=community \
//! C0MPUTE_BOOTSTRAP_PEERS=/ip4/.../tcp/.../p2p/... \
//! C0MPUTE_SCALLION_CARRY=1 C0MPUTE_SCALLION_EXIT=1 \
//!   scallion_testnet_relay --dir ./exit --listen /ip4/100.64.0.1/tcp/47311
//! ```
//!
//! EXPERIMENTAL: Scallion is unreviewed, not a VPN and makes no anonymity
//! claim. See scripts/scallion-multihost-test.sh and
//! docs/protocol/scallion-multihost-results.md.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result, bail};
use c0mpute_core::scallion_node::{self, ScallionConfig, ScallionEnv};
use c0mpute_net::{Libp2pNetwork, NetworkConfig, bootstrap};
use serde_json::json;

struct Args {
    dir: PathBuf,
    listen: Vec<String>,
    ad_interval: Duration,
}

fn parse_args() -> Result<Args> {
    let mut dir = None;
    let mut listen = Vec::new();
    let mut ad_interval = Duration::from_secs(15);
    let mut it = std::env::args().skip(1);
    while let Some(arg) = it.next() {
        match arg.as_str() {
            "--dir" => dir = it.next().map(PathBuf::from),
            "--listen" => listen.push(it.next().context("--listen needs a multiaddr")?),
            "--ad-interval-secs" => {
                ad_interval = Duration::from_secs(it.next().context("--ad-interval-secs needs a number")?.parse()?)
            }
            "-h" | "--help" => {
                println!("scallion_testnet_relay --dir <dir> --listen <multiaddr> [--listen ...] [--ad-interval-secs 15]");
                std::process::exit(0);
            }
            other => bail!("unknown argument {other}"),
        }
    }
    let dir = dir.context("--dir is required")?;
    if listen.is_empty() {
        bail!("--listen is required (a test relay never listens on every interface by default)");
    }
    Ok(Args { dir, listen, ad_interval })
}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info,libp2p=warn")),
        )
        .with_writer(std::io::stderr)
        .init();
    let args = parse_args()?;
    let node_dir = args.dir.join("node");
    std::fs::create_dir_all(&node_dir).with_context(|| format!("create {}", node_dir.display()))?;

    let listen = args.listen.iter().map(|a| a.parse()).collect::<Result<Vec<_>, _>>()?;
    let seeds = bootstrap::fetch_or_fallback(bootstrap::DEFAULT_BOOTSTRAP_URL, bootstrap::default_seeds()).await;
    let cfg = NetworkConfig::for_dir(&node_dir).with_listen(listen).with_bootstrap(seeds.clone());
    let net = Arc::new(Libp2pNetwork::spawn(cfg).await?);

    let resolved = ScallionConfig::default().resolve(&ScallionEnv::from_process(), false);
    if !resolved.carry {
        bail!("this harness only makes sense with C0MPUTE_SCALLION_CARRY=1");
    }
    scallion_node::start(&net, &resolved);
    eprintln!("{}", scallion_node::status_line(&resolved));
    println!("peer_id {}", net.peer_id());

    tokio::spawn(c0mpute_core::capabilities::advertise_loop(
        net.clone(),
        vec!["scallion-testnet".to_string()],
        json!({}),
        None,
        args.ad_interval,
    ));

    let status_path = args.dir.join("relay-status.json");
    let started_ms = now_ms();
    let mut tick = tokio::time::interval(Duration::from_secs(2));
    let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    loop {
        tokio::select! {
            _ = tick.tick() => {
                let peers: Vec<String> = net.connected_peers().await.iter().map(|p| p.to_string()).collect();
                let status = json!({
                    "peer_id": net.peer_id().to_string(),
                    "pid": std::process::id(),
                    "started_ms": started_ms,
                    "updated_ms": now_ms(),
                    "bootstrap": seeds.iter().map(|a| a.to_string()).collect::<Vec<_>>(),
                    "connected_peers": peers,
                    "scallion": scallion_node::status_json(&resolved),
                    "relay": scallion_node::relay_stats_json(),
                });
                let tmp = args.dir.join("relay-status.json.tmp");
                std::fs::write(&tmp, serde_json::to_vec_pretty(&status)?)?;
                std::fs::rename(&tmp, &status_path)?;
            }
            _ = tokio::signal::ctrl_c() => break,
            _ = term.recv() => break,
        }
    }
    let _ = std::fs::remove_file(&status_path);
    Ok(())
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}
