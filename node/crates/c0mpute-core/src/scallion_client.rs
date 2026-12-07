//! `c0mpute scallion start`: the experimental Scallion SOCKS5 client as a
//! foreground process.
//!
//! Why a separate foreground process and not part of the worker: the
//! worker's gateway answers the public internet on :7777, so neither a
//! start/stop control nor the client's circuit paths belong there. The
//! client runs as its own libp2p node with a FRESH identity on every start
//! (not the worker's peer id), listening on loopback only, and hears relay
//! descriptors the same way a worker does (capability ads on
//! `c0mpute/cap/v1`, each descriptor verified). It never advertises
//! anything itself.
//!
//! Control is through files in its own directory, with no network surface:
//! it rewrites `status.json` every second (what `c0mpute scallion status`
//! reads; peer ids and counters, no key material), and stops when `stop`
//! appears (what `c0mpute scallion stop` writes) or on Ctrl-C.
//!
//! EXPERIMENTAL: unreviewed, tested in one process only, not a VPN, no
//! anonymity claim. Spec: docs/protocol/scallion-link.md.

use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result, bail};
use c0mpute_net::libp2p::identity::Keypair;
use c0mpute_net::scallion_paths::PathPolicy;
use c0mpute_net::scallion_socks::{SocksHandle, SocksLimits, SocksOptions, start_socks};
use c0mpute_net::{Libp2pNetwork, NetworkConfig, bootstrap};
use serde_json::{Value, json};
use tracing::warn;

use crate::capabilities::Registry;

/// Said wherever the client's state is shown.
pub const CLIENT_NOTE: &str = "The Scallion SOCKS5 client is EXPERIMENTAL and NOT production-ready: three-hop circuits over libp2p with DNS resolved at the exit and no direct fallback, but no independent security review, multi-host leak and chaos tests only on the project's own hosts (one operator), and no traffic-analysis defence. This is not a VPN and makes no anonymity claim.";

const STATUS_FILE: &str = "status.json";
const STOP_FILE: &str = "stop";
/// The pinned guard set (peer ids and their sampling and expiry times).
const GUARD_FILE: &str = "guards.json";
/// A status file not rewritten for this long belongs to a client that is
/// gone (killed without cleaning up).
const STALE_MS: u64 = 5_000;
const TICK: Duration = Duration::from_secs(1);

/// The client's directory: its libp2p node files, status and stop request.
pub fn client_dir() -> PathBuf {
    crate::config::data_dir().unwrap_or_else(|| PathBuf::from(".")).join("scallion-client")
}

fn status_path(dir: &Path) -> PathBuf {
    dir.join(STATUS_FILE)
}

fn stop_path(dir: &Path) -> PathBuf {
    dir.join(STOP_FILE)
}

fn unix_now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// The running client's status, if one is running (its status file was
/// rewritten within the last few seconds).
pub fn read_status(dir: &Path) -> Option<Value> {
    let raw = std::fs::read(status_path(dir)).ok()?;
    let status: Value = serde_json::from_slice(&raw).ok()?;
    let updated = status.get("updated_ms")?.as_u64()?;
    (unix_now_ms().saturating_sub(updated) <= STALE_MS).then_some(status)
}

/// Ask a running client to stop. False when none is running.
pub fn request_stop(dir: &Path) -> Result<bool> {
    if read_status(dir).is_none() {
        return Ok(false);
    }
    std::fs::write(stop_path(dir), b"stop\n").with_context(|| format!("write {}", stop_path(dir).display()))?;
    Ok(true)
}

/// The relays a circuit may use: those whose ad says they carry. Every
/// worker advertises guard and middle (and some exit) by default without
/// carrying anything; picking one of those as a hop fails every circuit,
/// and with guard pinning it burns through the whole guard set.
pub fn usable_relays(records: Vec<c0mpute_net::scallion_participation::RelayRecord>) -> Vec<c0mpute_net::scallion_handshake::VerifiedRelay> {
    records.into_iter().filter(|r| r.carries).map(|r| r.relay).collect()
}

/// A started client: its own libp2p node, the relay directory it hears, and
/// the SOCKS5 listener.
pub struct ClientRun {
    dir: PathBuf,
    net: Arc<Libp2pNetwork>,
    registry: Registry,
    socks: SocksHandle,
    started_ms: u64,
}

impl ClientRun {
    /// Boot a fresh-identity libp2p node, start hearing relay descriptors and
    /// bind the SOCKS5 listener on `listen` (loopback only, checked before
    /// anything else). Refuses when another client is running from `dir`.
    pub async fn start(dir: &Path, listen: SocketAddr, paths: PathPolicy) -> Result<Self> {
        c0mpute_net::scallion_socks::require_loopback(&listen)?;
        if let Some(running) = read_status(dir) {
            bail!(
                "a Scallion SOCKS5 client is already running on {} (pid {}); `c0mpute scallion stop` it first",
                running["listen"].as_str().unwrap_or("?"),
                running["pid"]
            );
        }
        let node_dir = dir.join("node");
        std::fs::create_dir_all(&node_dir).with_context(|| format!("create {}", node_dir.display()))?;
        let _ = std::fs::remove_file(stop_path(dir));
        let seeds = bootstrap::fetch_or_fallback(bootstrap::DEFAULT_BOOTSTRAP_URL, bootstrap::default_seeds()).await;
        // A fresh identity every start, never the worker's; libp2p listens
        // on loopback only (the client dials out, nobody needs to reach it).
        let cfg = NetworkConfig::for_dir(&node_dir)
            .with_keypair(Keypair::generate_ed25519())
            .with_listen(vec!["/ip4/127.0.0.1/tcp/0".parse()?])
            .with_bootstrap(seeds)
            // It only dials out: a relay reservation would make it reachable
            // at a public circuit address (seen on the live network).
            .without_relay_reservations();
        let net = Arc::new(Libp2pNetwork::spawn(cfg).await?);
        let registry = Registry::new();
        registry.run(net.clone());
        let heard = registry.clone();
        let relays: c0mpute_net::scallion_socks::RelaySource =
            Arc::new(move || usable_relays(heard.scallion_relays()));
        // The guard set outlives the per-start identity on purpose: a client
        // that picked new guards every start would meet many more relays
        // that see its address (see the threat model).
        let options = SocksOptions {
            listen,
            limits: SocksLimits::default(),
            relays,
            paths,
            guard_file: Some(dir.join(GUARD_FILE)),
        };
        let socks = start_socks(net.clone(), options).await?;
        let run = Self { dir: dir.to_path_buf(), net, registry, socks, started_ms: unix_now_ms() };
        run.write_status()?;
        Ok(run)
    }

    /// The SOCKS5 address actually bound.
    pub fn local_addr(&self) -> SocketAddr {
        self.socks.local_addr()
    }

    /// What `c0mpute scallion status` shows. Peer ids and counters only.
    pub fn status_json(&self) -> Value {
        let relays = self.registry.scallion_relays();
        let carrying = relays.iter().filter(|r| r.carries).count();
        let exits = relays.iter().filter(|r| r.carries && r.relay.roles().exit).count();
        json!({
            "running": true,
            "pid": std::process::id(),
            "listen": self.socks.local_addr().to_string(),
            "client_peer_id": self.net.peer_id().to_string(),
            "started_ms": self.started_ms,
            "updated_ms": unix_now_ms(),
            "relays_known": relays.len(),
            "relays_carrying": carrying,
            "exits_known": exits,
            "socks": self.socks.status(),
            "experimental": true,
            "production_ready": false,
            "note": CLIENT_NOTE,
        })
    }

    fn write_status(&self) -> Result<()> {
        let path = status_path(&self.dir);
        let tmp = self.dir.join(format!("{STATUS_FILE}.tmp"));
        std::fs::write(&tmp, serde_json::to_vec_pretty(&self.status_json())?)?;
        std::fs::rename(&tmp, &path).with_context(|| format!("write {}", path.display()))?;
        Ok(())
    }

    /// Serve until Ctrl-C or `c0mpute scallion stop`, then close every
    /// connection and circuit and remove the status file.
    pub async fn run_until_stopped(self) -> Result<()> {
        let mut tick = tokio::time::interval(TICK);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let ctrl_c = tokio::signal::ctrl_c();
        tokio::pin!(ctrl_c);
        let result = loop {
            tokio::select! {
                _ = tick.tick() => {
                    if stop_path(&self.dir).exists() {
                        break Ok(());
                    }
                    if !self.socks.is_running() {
                        break Err(anyhow::anyhow!("the SOCKS5 listener stopped"));
                    }
                    if let Err(e) = self.write_status() {
                        warn!(err = %format!("{e:#}"), "scallion client: could not write its status file");
                    }
                }
                _ = &mut ctrl_c => break Ok(()),
            }
        };
        let _ = std::fs::remove_file(status_path(&self.dir));
        let _ = std::fs::remove_file(stop_path(&self.dir));
        drop(self);
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tempdir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("c0mpute-scallion-client-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn a_stale_or_missing_status_means_not_running() {
        let dir = tempdir("stale");
        assert!(read_status(&dir).is_none());
        assert!(!request_stop(&dir).unwrap(), "nothing to stop");
        let old = json!({ "listen": "127.0.0.1:9150", "pid": 1, "updated_ms": unix_now_ms() - 60_000 });
        std::fs::write(status_path(&dir), old.to_string()).unwrap();
        assert!(read_status(&dir).is_none());
        let fresh = json!({ "listen": "127.0.0.1:9150", "pid": 1, "updated_ms": unix_now_ms() });
        std::fs::write(status_path(&dir), fresh.to_string()).unwrap();
        assert_eq!(read_status(&dir).unwrap()["listen"], "127.0.0.1:9150");
        assert!(request_stop(&dir).unwrap());
        assert!(stop_path(&dir).exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn only_relays_that_carry_are_used_for_circuits() {
        use c0mpute_net::libp2p::identity::Keypair;
        use c0mpute_net::scallion_handshake::RelayStaticKey;
        use c0mpute_net::scallion_participation::{Participation, RelayDirectory};
        let now = unix_now_ms();
        let mut dir = RelayDirectory::new();
        let mut ids = Vec::new();
        for (i, carries) in [false, true, false, true].into_iter().enumerate() {
            let id = Keypair::generate_ed25519();
            let peer = id.public().to_peer_id().to_string();
            let p = if i == 3 { Participation::with_exit([443]).unwrap() } else { Participation::relay_only() };
            let wire = p.descriptor(&peer, RelayStaticKey::generate().public(), "", now).unwrap().sign(&id).unwrap().encode();
            dir.accept(&peer, &wire, now, carries).unwrap();
            ids.push((peer, carries));
        }
        let usable: Vec<String> = usable_relays(dir.list(now)).iter().map(|r| r.peer_id().to_string()).collect();
        assert_eq!(usable.len(), 2);
        for (peer, carries) in ids {
            assert_eq!(usable.contains(&peer), carries, "{peer}");
        }
    }

    #[tokio::test]
    async fn a_non_loopback_listen_is_refused_before_anything_starts() {
        let dir = tempdir("bind");
        for addr in ["0.0.0.0:9150", "[::]:9150", "192.168.1.2:9150"] {
            let err = ClientRun::start(&dir, addr.parse().unwrap(), PathPolicy::default()).await.err().unwrap().to_string();
            assert!(err.contains("loopback only"), "{addr}: {err}");
        }
        assert!(!dir.join("node").exists(), "a refused start created a node");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
