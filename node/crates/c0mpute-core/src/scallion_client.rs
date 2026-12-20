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

use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result, bail};
use c0mpute_net::libp2p::identity::Keypair;
use c0mpute_net::scallion_participation::RelayRecord;
use c0mpute_net::scallion_paths::{PathPolicy, RELAY_QUIET_AFTER, RelayMeta, multiaddr_ips};
use c0mpute_net::scallion_socks::{SocksHandle, SocksLimits, SocksOptions, start_socks};
use c0mpute_net::{Libp2pNetwork, NetworkConfig, bootstrap};
use serde_json::{Value, json};
use tracing::warn;

use crate::capabilities::Registry;
use crate::scallion_billing::{Account, Biller, NOT_SIGNED_IN, UsageSource};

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

pub(crate) fn unix_now_ms() -> u64 {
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
///
/// And only those heard recently: a relay whose last ad is older than
/// [`RELAY_QUIET_AFTER`] is left out ([`usable_relays_at`]).
pub fn usable_relays(records: Vec<c0mpute_net::scallion_participation::RelayRecord>) -> Vec<c0mpute_net::scallion_handshake::VerifiedRelay> {
    usable_relays_at(records, unix_now_ms())
}

/// [`usable_relays`] at a given time. A relay is used for paths when its
/// latest ad says it carries and that ad was heard within
/// [`RELAY_QUIET_AFTER`] of `now_ms` (this node's own clock both times, so
/// the relay's clock does not matter). The directory keeps a quiet relay
/// until its own rule drops it ([`crate::capabilities::MAX_AD_AGE`]); here
/// it is only not chosen, and it is chosen again as soon as it is heard.
/// A quiet relay is exactly as usable as one that is not listed: a pinned
/// guard that goes quiet counts as unlisted until it advertises again.
pub fn usable_relays_at(
    records: Vec<c0mpute_net::scallion_participation::RelayRecord>,
    now_ms: u64,
) -> Vec<c0mpute_net::scallion_handshake::VerifiedRelay> {
    records.into_iter().filter(|r| r.carries && heard_recently(r, now_ms)).map(|r| r.relay).collect()
}

/// Whether `record` was heard within [`RELAY_QUIET_AFTER`] of `now_ms`.
pub fn heard_recently(record: &RelayRecord, now_ms: u64) -> bool {
    now_ms.saturating_sub(record.last_seen_ms) <= RELAY_QUIET_AFTER.as_millis() as u64
}

// The window only means something between the advertise interval and the
// directory's own expiry: at least two ads fit in it, and it ends before
// the directory would drop the relay anyway.
const _: () = {
    use crate::capabilities::{DEFAULT_ADVERTISE_INTERVAL, MAX_AD_AGE};
    assert!(RELAY_QUIET_AFTER.as_secs() >= 2 * DEFAULT_ADVERTISE_INTERVAL.as_secs());
    assert!(RELAY_QUIET_AFTER.as_secs() < MAX_AD_AGE.as_secs());
};

/// Per relay peer id, the IPs where this client has had a direct
/// connection to it.
type ReachedAddrs = Arc<std::sync::RwLock<HashMap<String, Vec<IpAddr>>>>;

/// How often the reached-address table is refreshed from the swarm.
const REACHED_REFRESH: Duration = Duration::from_secs(15);

/// What the path planner knows beyond descriptors: each relay's verified
/// family declaration (a family counts only where both relays declare it,
/// [`RelayMeta::same_family`]) and the addresses this client reached it at.
///
/// Only addresses of direct connections are used, never addresses a relay
/// merely lists (identify, DHT): a relay that could claim any address could
/// claim the honest relays' networks and so exclude them from paths behind
/// it, the same funnel the operator label allowed. A connection proves the
/// relay is reachable there. The client connects to its guard and to DHT
/// peers only (connecting to every relay would show each one the client's
/// address), so this mostly separates the guard from the other hops.
pub fn relay_meta(records: &[RelayRecord], reached: &HashMap<String, Vec<IpAddr>>) -> RelayMeta {
    let mut meta = RelayMeta::from_records(records);
    for r in records {
        if let Some(ips) = reached.get(r.relay.peer_id()) {
            meta.set_addresses(r.relay.peer_id(), ips.iter().copied());
        }
    }
    meta
}

/// Keep `reached` up to date with the swarm's direct-connection addresses
/// while the network lives.
fn track_reached_addrs(net: &Arc<Libp2pNetwork>, reached: ReachedAddrs) {
    let weak = Arc::downgrade(net);
    tokio::spawn(async move {
        loop {
            let Some(net) = weak.upgrade() else { return };
            let seen = net.connected_addrs().await;
            drop(net);
            let table: HashMap<String, Vec<IpAddr>> = seen
                .into_iter()
                .map(|(peer, addrs)| (peer.to_string(), multiaddr_ips(&addrs)))
                .filter(|(_, ips)| !ips.is_empty())
                .collect();
            *reached.write().unwrap_or_else(|e| e.into_inner()) = table;
            tokio::time::sleep(REACHED_REFRESH).await;
        }
    });
}

/// A started client: its own libp2p node, the relay directory it hears, and
/// the SOCKS5 listener.
pub struct ClientRun {
    dir: PathBuf,
    net: Arc<Libp2pNetwork>,
    registry: Registry,
    socks: SocksHandle,
    started_ms: u64,
    /// Bandwidth billing: the account, its allowance and the usage reports.
    biller: Arc<Biller>,
}

impl ClientRun {
    /// Boot a fresh-identity libp2p node, start hearing relay descriptors and
    /// bind the SOCKS5 listener on `listen` (loopback only, checked before
    /// anything else). Refuses when another client is running from `dir`.
    pub async fn start(dir: &Path, listen: SocketAddr, paths: PathPolicy) -> Result<Self> {
        Self::start_billed(dir, listen, paths, UsageSource::Socks).await
    }

    /// [`ClientRun::start`], naming where the usage comes from (an OpenVPN
    /// gateway bills its devices' traffic to the gateway owner's account).
    ///
    /// Needs a signed-in c0mpute account: the traffic is billed by bandwidth
    /// (a free allowance a month, then per GB from the balance). Nothing is
    /// carried until c0mpute.com grants an allowance.
    pub async fn start_billed(dir: &Path, listen: SocketAddr, paths: PathPolicy, source: UsageSource) -> Result<Self> {
        Self::start_with_limits(dir, listen, paths, source, SocksLimits::default()).await
    }

    /// [`ClientRun::start_billed`] with the SOCKS5 client's limits chosen by
    /// the caller (the OpenVPN gateway sizes the circuit limits for its
    /// device limit, so each device can have circuits of its own).
    pub async fn start_with_limits(
        dir: &Path,
        listen: SocketAddr,
        paths: PathPolicy,
        source: UsageSource,
        limits: SocksLimits,
    ) -> Result<Self> {
        c0mpute_net::scallion_socks::require_loopback(&listen)?;
        if let Some(running) = read_status(dir) {
            bail!(
                "a Scallion SOCKS5 client is already running on {} (pid {}); `c0mpute scallion stop` it first",
                running["listen"].as_str().unwrap_or("?"),
                running["pid"]
            );
        }
        let account = Account::from_env().ok_or_else(|| anyhow::anyhow!(NOT_SIGNED_IN))?;
        let started_ms = unix_now_ms();
        let biller = Arc::new(Biller::new(account, source, format!("{started_ms:x}{:x}", std::process::id()))?);
        if let Err(e) = biller.refresh().await {
            let msg = format!("{e:#}");
            if msg.contains("refused the account key") {
                bail!("{msg}");
            }
            // c0mpute.com away: start anyway; nothing is carried until it answers.
            warn!(err = %msg, "scallion client: could not read the bandwidth allowance yet; retrying");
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
        // Families (verified, mutual) and the addresses where this client has
        // actually reached each relay, for keeping hops apart.
        let reached: ReachedAddrs = Default::default();
        track_reached_addrs(&net, reached.clone());
        let heard = registry.clone();
        let meta: c0mpute_net::scallion_socks::RelayMetaSource = Arc::new(move || {
            let reached = reached.read().unwrap_or_else(|e| e.into_inner());
            relay_meta(&heard.scallion_relays(), &reached)
        });
        // The guard set outlives the per-start identity on purpose: a client
        // that picked new guards every start would meet many more relays
        // that see its address (see the threat model).
        let options = SocksOptions {
            listen,
            limits,
            relays,
            meta: Some(meta),
            paths,
            guard_file: Some(dir.join(GUARD_FILE)),
            meter: Some(biller.meter.clone()),
        };
        let socks = start_socks(net.clone(), options).await?;
        biller.clone().spawn();
        let run = Self { dir: dir.to_path_buf(), net, registry, socks, started_ms, biller };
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
        // Listed and carrying, but not heard for RELAY_QUIET_AFTER: not
        // used for paths until they advertise again.
        let now = unix_now_ms();
        let quiet = relays.iter().filter(|r| r.carries && !heard_recently(r, now)).count();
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
            "relays_quiet": quiet,
            "socks": self.socks.status(),
            "billing": self.biller.status_json(),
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
        // Bill what was carried since the last report before going.
        self.biller.flush().await;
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

    /// A relay that stopped advertising is left out of paths after
    /// RELAY_QUIET_AFTER, while the directory still lists it until its own
    /// five-minute rule; one missed ad changes nothing; an ad brings it back.
    #[test]
    fn a_relay_that_went_quiet_is_not_used_but_stays_listed_until_pruned() {
        use crate::capabilities::{DEFAULT_ADVERTISE_INTERVAL, MAX_AD_AGE};
        use c0mpute_net::libp2p::identity::Keypair;
        use c0mpute_net::scallion_handshake::RelayStaticKey;
        use c0mpute_net::scallion_participation::{Participation, RelayDirectory};
        let t0 = unix_now_ms();
        let interval = DEFAULT_ADVERTISE_INTERVAL.as_millis() as u64;
        let quiet = RELAY_QUIET_AFTER.as_millis() as u64;
        let max_age = MAX_AD_AGE.as_millis() as u64;
        let mut dir = RelayDirectory::new();
        let mut ads = Vec::new();
        for _ in 0..2 {
            let id = Keypair::generate_ed25519();
            let peer = id.public().to_peer_id().to_string();
            let wire = Participation::with_exit([443])
                .unwrap()
                .descriptor(&peer, RelayStaticKey::generate().public(), "", t0)
                .unwrap()
                .sign(&id)
                .unwrap()
                .encode();
            dir.accept(&peer, &wire, t0, true).unwrap();
            ads.push((peer, wire));
        }
        let (alive, dead) = (ads[0].clone(), ads[1].clone());
        let used = |dir: &RelayDirectory, now: u64| -> Vec<String> {
            usable_relays_at(dir.list(now), now).iter().map(|r| r.peer_id().to_string()).collect()
        };
        let listed = |dir: &RelayDirectory, now: u64| -> Vec<String> {
            dir.list(now).iter().map(|r| r.relay.peer_id().to_string()).collect()
        };
        // `alive` keeps advertising every interval; `dead` never does again.
        let mut now = t0;
        while now + interval <= t0 + quiet {
            now += interval;
            dir.accept(&alive.0, &alive.1, now, true).unwrap();
            dir.prune(now, max_age);
            // One, then two missed ads: still used.
            assert!(used(&dir, now).contains(&dead.0), "set aside after {} s", (now - t0) / 1000);
        }
        // Exactly at the window it is still used; one millisecond later not.
        assert!(used(&dir, t0 + quiet).contains(&dead.0));
        let now = t0 + quiet + 1;
        dir.accept(&alive.0, &alive.1, now, true).unwrap();
        dir.prune(now, max_age);
        assert_eq!(used(&dir, now), vec![alive.0.clone()], "the quiet relay is not offered for paths");
        assert_eq!(listed(&dir, now).len(), 2, "the directory still lists it");
        // It advertises again: used again at once, never relisted.
        dir.accept(&dead.0, &dead.1, now + 1_000, true).unwrap();
        assert!(used(&dir, now + 1_000).contains(&dead.0));
        // Quiet for the directory's own limit: the existing prune rule drops it.
        let later = now + 1_000 + max_age + 1;
        dir.accept(&alive.0, &alive.1, later, true).unwrap();
        dir.prune(later, max_age);
        assert_eq!(listed(&dir, later), vec![alive.0.clone()]);
    }

    /// With every relay quiet there is no path: the planner returns none
    /// (the SOCKS client answers "network unreachable"), not a stale path.
    #[test]
    fn when_every_relay_is_quiet_there_is_no_path() {
        use c0mpute_net::libp2p::identity::Keypair;
        use c0mpute_net::scallion_handshake::RelayStaticKey;
        use c0mpute_net::scallion_participation::{Participation, RelayDirectory};
        use c0mpute_net::scallion_paths::PathPlanner;
        let t0 = unix_now_ms();
        let mut dir = RelayDirectory::new();
        for _ in 0..4 {
            let id = Keypair::generate_ed25519();
            let peer = id.public().to_peer_id().to_string();
            let wire = Participation::with_exit([443])
                .unwrap()
                .descriptor(&peer, RelayStaticKey::generate().public(), "", t0)
                .unwrap()
                .sign(&id)
                .unwrap()
                .encode();
            dir.accept(&peer, &wire, t0, true).unwrap();
        }
        let mut planner = PathPlanner::new(PathPolicy::default(), None);
        assert!(planner.choose(&usable_relays_at(dir.list(t0), t0), "me", 443, t0).is_some());
        let later = t0 + RELAY_QUIET_AFTER.as_millis() as u64 + 1;
        let relays = usable_relays_at(dir.list(later), later);
        assert!(relays.is_empty());
        assert!(planner.choose(&relays, "me", 443, later).is_none(), "a path through relays that went quiet");
    }

    #[test]
    fn the_planner_gets_mutual_families_and_reached_addresses() {
        use c0mpute_net::libp2p::identity::Keypair;
        use c0mpute_net::scallion_handshake::RelayStaticKey;
        use c0mpute_net::scallion_participation::{Participation, RelayDirectory, RelayFamily};
        use c0mpute_net::scallion_paths::{PathPlanner, PathPolicy};
        let now = unix_now_ms();
        let mut dir = RelayDirectory::new();
        // seed.vienna, inference.vienna (one /16), a relay elsewhere, and
        // two relays of one operator that declare each other.
        let keys: Vec<Keypair> = (0..5).map(|_| Keypair::generate_ed25519()).collect();
        let peers: Vec<String> = keys.iter().map(|k| k.public().to_peer_id().to_string()).collect();
        for (k, peer) in keys.iter().zip(&peers) {
            let wire = Participation::with_exit([443])
                .unwrap()
                .descriptor(peer, RelayStaticKey::generate().public(), "", now)
                .unwrap()
                .sign(k)
                .unwrap()
                .encode();
            dir.accept(peer, &wire, now, true).unwrap();
        }
        for (me, other) in [(3usize, 4usize), (4, 3)] {
            let fam = RelayFamily::new(&peers[me], [peers[other].clone()], now).unwrap().sign(&keys[me]).unwrap();
            dir.accept_family(&peers[me], &fam.encode(), now).unwrap();
        }
        let mut reached = HashMap::new();
        reached.insert(peers[0].clone(), vec!["152.53.47.37".parse().unwrap()]);
        reached.insert(peers[1].clone(), vec!["152.53.113.127".parse().unwrap()]);
        reached.insert(peers[2].clone(), vec!["198.100.1.1".parse().unwrap()]);
        let records = dir.list(now);
        let meta = relay_meta(&records, &reached);
        assert!(meta.same_network(&peers[0], &peers[1]), "seed.vienna and inference.vienna share a /16");
        assert!(meta.same_family(&peers[3], &peers[4]));
        let relays = usable_relays(records);
        let mut planner = PathPlanner::new(PathPolicy::default(), None);
        planner.set_relay_meta(meta);
        for _ in 0..200 {
            let p = planner.choose(&relays, "me", 443, now).unwrap();
            let ids: Vec<&str> = p.relays.iter().map(|r| r.peer_id()).collect();
            assert!(!(ids.contains(&peers[0].as_str()) && ids.contains(&peers[1].as_str())), "both Vienna relays");
            assert!(!(ids.contains(&peers[3].as_str()) && ids.contains(&peers[4].as_str())), "one family twice");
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
