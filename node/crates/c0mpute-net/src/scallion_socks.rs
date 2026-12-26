//! Experimental Scallion SOCKS5 client: a loopback-only SOCKS5 proxy whose
//! every connection is a stream through a three-hop Scallion circuit.
//!
//! - Binds loopback only ([`require_loopback`]); a non-loopback address is
//!   refused before anything is bound.
//! - Speaks SOCKS5 `CONNECT` (RFC 1928) to a domain name, an IPv4 or an IPv6
//!   address. A domain name is sent to the exit as is: this side never
//!   resolves it, so no DNS query leaves the client. `BIND` and
//!   `UDP ASSOCIATE` are refused (reply 7).
//! - Stream isolation by SOCKS credentials, the way Tor does it. An app may
//!   offer the username/password method (RFC 1929). The credentials are
//!   never checked: any pair is accepted, and it only names an isolation
//!   key ([`Isolation`]). Streams with different keys never share a
//!   circuit. Apps that use no authentication all share one key. The key
//!   stays in this process: it is hashed on arrival, never logged, never in
//!   the status, and never sent to a relay.
//! - Fails closed. With no eligible path (no relays, no exit that allows the
//!   port, fewer than three distinct peers) the request is refused with
//!   reply 3 and nothing is connected; there is no direct connection, ever.
//!   A refused or failed stream is never retried outside the circuit.
//! - Bounded: concurrent streams, connections still in the SOCKS handshake,
//!   circuits (all keys together, and per isolation key), streams per
//!   circuit, and buffers (one cell per direction plus
//!   the stream window of [`STREAM_WINDOW`] cells). A stream ends when
//!   either side closes; there is no half-close.
//!
//! Path selection and lifecycle ([`crate::scallion_paths`]): the guard is
//! the first usable one of a small pinned guard set, persisted across
//! restarts and rotated every 30 to 60 days. Middle and exit come from the
//! #383 planner ([`crate::scallion::rank_routes_with`]) fed only by timings
//! of this client's own circuit builds and streams (no probes), with a
//! share of circuits on a uniformly random middle and exit. Every path has
//! three distinct peer ids, never this node, an exit advertising the
//! destination port, no two hops in one mutual family (each relay's signed
//! family declaration lists the other) and, where the client knows dial
//! addresses, no two hops in one IPv4 /16 or IPv6 /32
//! ([`crate::scallion_paths::RelayMeta`], from [`SocksOptions::meta`]).
//! The self-declared operator label is never used: it is display only. None
//! of this is verified operator diversity.
//!
//! Circuit rotation: a circuit takes new streams for
//! [`PathPolicy::circuit_lifetime`] after it was built; later streams go on
//! a fresh circuit. Streams already on a retired circuit run until they end
//! and the circuit closes after its last one; nothing is cut mid-flight.
//!
//! This is NOT a VPN and makes no anonymity claim. It has had no independent
//! security review; multi-host tests only on the project's own hosts. Spec:
//! docs/protocol/scallion-link.md.

use std::collections::HashSet;
use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{Result, anyhow, bail, ensure};
use rand::seq::SliceRandom;
use serde::Serialize;
use sha2::{Digest, Sha256};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Semaphore;
use tokio::task::{JoinHandle, JoinSet};
use tracing::{debug, info};

use crate::Libp2pNetwork;
use crate::scallion_handshake::{HOPS, VerifiedRelay};
use crate::scallion_link::{ClientCircuit, LinkLimits, ScallionStream, Session, StreamRefused};
use crate::scallion_meter::Meter;
use crate::scallion_paths::{Choice, PathPlanner, PathPolicy, PathStatus, RelayMeta, unix_now_ms};
use crate::scallion_stream::{EndReason, MAX_STREAM_DATA, STREAM_WINDOW};

/// The port `c0mpute scallion start` listens on unless told otherwise.
pub const DEFAULT_SOCKS_PORT: u16 = 9150;

const SOCKS_VERSION: u8 = 5;
const METHOD_NO_AUTH: u8 = 0x00;
const METHOD_USER_PASS: u8 = 0x02;
/// The version byte of the RFC 1929 username/password exchange.
const USER_PASS_VERSION: u8 = 1;
const METHOD_NONE_ACCEPTABLE: u8 = 0xFF;
const CMD_CONNECT: u8 = 1;
const ATYP_IPV4: u8 = 1;
const ATYP_DOMAIN: u8 = 3;
const ATYP_IPV6: u8 = 4;

/// SOCKS5 reply codes (RFC 1928 section 6) this client sends.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum Reply {
    Succeeded = 0,
    /// Circuit build failed, a limit was reached, or anything else.
    GeneralFailure = 1,
    /// The exit's policy refused the destination.
    NotAllowed = 2,
    /// No eligible Scallion path: no direct connection is made instead.
    NetworkUnreachable = 3,
    /// The exit could not resolve or reach the destination.
    HostUnreachable = 4,
    ConnectionRefused = 5,
    /// The exit timed out resolving or connecting.
    TtlExpired = 6,
    /// `BIND`, `UDP ASSOCIATE` or an unknown command.
    CommandNotSupported = 7,
    AddressTypeNotSupported = 8,
}

impl Reply {
    pub fn code(self) -> u8 {
        self as u8
    }
}

/// The SOCKS reply for a stream the circuit could not open.
pub fn reply_for(err: &anyhow::Error) -> Reply {
    match err.downcast_ref::<StreamRefused>() {
        Some(StreamRefused(EndReason::ExitPolicy)) => Reply::NotAllowed,
        Some(StreamRefused(EndReason::Unreachable)) => Reply::HostUnreachable,
        Some(StreamRefused(EndReason::Timeout)) => Reply::TtlExpired,
        _ => Reply::GeneralFailure,
    }
}

/// Refuse anything but a loopback address: the proxy must never be
/// reachable from another machine.
pub fn require_loopback(addr: &SocketAddr) -> Result<()> {
    ensure!(
        addr.ip().is_loopback(),
        "refusing to bind the Scallion SOCKS5 client to {addr}: it listens on loopback only (127.0.0.1 or ::1)"
    );
    Ok(())
}

/// Bounds the client enforces.
#[derive(Clone, Debug)]
pub struct SocksLimits {
    /// Open proxied streams, all circuits together. A connection over the
    /// limit is answered with a general failure.
    pub max_streams: usize,
    /// Connections still in the SOCKS greeting or request. More are closed
    /// at once.
    pub max_pending: usize,
    /// Circuits held open at once, all isolation keys together. This is
    /// what bounds the load one client puts on relays however many keys
    /// its apps present; it must stay at or under what a guard allows one
    /// peer ([`LinkLimits::max_circuits_per_peer`]).
    pub max_circuits: usize,
    /// Circuits one isolation key may hold at once (at most
    /// `max_circuits`). A key at this limit that needs another circuit
    /// gives up one of its own idle circuits or is refused; it never takes
    /// a stream slot on another key's circuit.
    pub max_circuits_per_key: usize,
    /// Streams per circuit, at most what a relay allows
    /// ([`LinkLimits::max_streams_per_circuit`]).
    pub streams_per_circuit: usize,
    /// For the whole SOCKS greeting and request.
    pub handshake_timeout: Duration,
    /// For each step of building a circuit.
    pub build_timeout: Duration,
    /// For the exit to answer a stream request.
    pub open_timeout: Duration,
}

impl Default for SocksLimits {
    fn default() -> Self {
        let per_circuit = LinkLimits::default().max_streams_per_circuit;
        Self {
            max_streams: 4 * per_circuit,
            max_pending: 64,
            max_circuits: 4,
            max_circuits_per_key: 4,
            streams_per_circuit: per_circuit,
            handshake_timeout: Duration::from_secs(10),
            build_timeout: Duration::from_secs(20),
            open_timeout: Duration::from_secs(30),
        }
    }
}

impl SocksLimits {
    /// The most stream bytes the client buffers, all streams together: per
    /// stream one read buffer and one window of cells toward the app.
    pub fn max_buffered_bytes(&self) -> usize {
        self.max_streams * (STREAM_WINDOW as usize + 1) * MAX_STREAM_DATA
    }
}

/// Where the client gets relay descriptors from, each already verified.
pub type RelaySource = Arc<dyn Fn() -> Vec<VerifiedRelay> + Send + Sync>;

/// Where the client gets what it knows about relays beyond their
/// descriptors: verified family declarations and known dial addresses.
/// Read before every path choice.
pub type RelayMetaSource = Arc<dyn Fn() -> RelayMeta + Send + Sync>;

/// What the client is started with.
pub struct SocksOptions {
    /// Must be a loopback address.
    pub listen: SocketAddr,
    pub limits: SocksLimits,
    pub relays: RelaySource,
    /// Families and dial addresses for hop separation. `None`: hops are
    /// kept apart by peer id only.
    pub meta: Option<RelayMetaSource>,
    /// Path choice, guards and circuit rotation.
    pub paths: PathPolicy,
    /// Where the pinned guard set is kept. `None`: in memory only, a new
    /// guard set every start.
    pub guard_file: Option<PathBuf>,
    /// Bandwidth billing: every byte is counted to its circuit path, and no
    /// stream opens (or keeps moving) once the account's grant is spent.
    /// `None`: unmetered (tests).
    pub meter: Option<Arc<Meter>>,
}

/// One circuit in [`SocksStatus`]. Peer ids are public; no key material.
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
pub struct CircuitStatus {
    pub id: u64,
    pub hops: usize,
    /// Peer ids, guard first.
    pub path: Vec<String>,
    /// The ports the exit advertises.
    pub exit_ports: Vec<u16>,
    pub streams: usize,
    pub age_secs: u64,
    /// How long each build step took to answer, in ms, guard first.
    pub build_ms: Vec<u64>,
    /// "ranked", "explored" or "uniform".
    pub chosen: String,
    /// Past its lifetime: takes no new streams, closes after its last one.
    pub retired: bool,
    /// Whether the circuit belongs to an isolation key an app named with
    /// SOCKS credentials (`false`: the key shared by apps that sent none).
    /// The key itself is never shown.
    pub isolated: bool,
}

/// What a running client reports.
#[derive(Clone, Debug, Default, Serialize, PartialEq, Eq)]
pub struct SocksStatus {
    pub listen: String,
    pub streams: usize,
    pub max_streams: usize,
    pub max_circuits: usize,
    pub max_circuits_per_key: usize,
    /// Distinct isolation keys among the open circuits (a count only).
    pub isolation_keys: usize,
    pub circuits: Vec<CircuitStatus>,
    pub streams_opened: u64,
    /// Refused by the exit, by a limit, or failed to open.
    pub streams_refused: u64,
    /// Requests refused because no eligible path existed.
    pub no_path: u64,
    pub circuits_built: u64,
    pub circuit_failures: u64,
    /// `BIND`, `UDP ASSOCIATE`, unknown commands or address types.
    pub commands_refused: u64,
    /// Circuits built on a ranked path.
    pub circuits_ranked: u64,
    /// Circuits closed after their lifetime, once their streams ended.
    pub circuits_rotated: u64,
    /// Requests refused because the account's bandwidth allowance is spent.
    pub over_allowance: u64,
    /// Guards, measurement summary, rotation period.
    pub paths: PathStatus,
}

#[derive(Default)]
struct Counters {
    streams_opened: AtomicU64,
    streams_refused: AtomicU64,
    no_path: AtomicU64,
    circuits_built: AtomicU64,
    circuit_failures: AtomicU64,
    commands_refused: AtomicU64,
    circuits_ranked: AtomicU64,
    circuits_rotated: AtomicU64,
    over_allowance: AtomicU64,
}

fn bump(c: &AtomicU64) {
    c.fetch_add(1, Ordering::Relaxed);
}

/// Which streams may share a circuit: only those with the same key.
///
/// `Shared` is every app that used no authentication. `Key` is a SHA-256
/// of the username and password an app sent (RFC 1929), so the credentials
/// themselves are not kept. A key is compared, never checked against
/// anything: it is not authentication. It is used only to pick a circuit
/// in this process and is never logged, reported or sent to a relay.
#[derive(Clone, PartialEq, Eq, Hash)]
pub enum Isolation {
    Shared,
    Key([u8; 32]),
}

impl Isolation {
    /// The key for one username and password. Lengths are part of the
    /// hash, so ("ab", "c") and ("a", "bc") differ.
    pub fn from_credentials(username: &[u8], password: &[u8]) -> Self {
        let mut h = Sha256::new();
        h.update(b"c0mpute scallion socks isolation v1");
        h.update((username.len() as u64).to_be_bytes());
        h.update(username);
        h.update((password.len() as u64).to_be_bytes());
        h.update(password);
        Self::Key(h.finalize().into())
    }
}

/// Never prints the key.
impl std::fmt::Debug for Isolation {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Shared => "Isolation::Shared",
            Self::Key(_) => "Isolation::Key(..)",
        })
    }
}

struct Pooled {
    id: u64,
    key: Isolation,
    session: Arc<Session>,
    path: Arc<Vec<String>>,
    exit_ports: Vec<u16>,
    streams: Arc<AtomicUsize>,
    built: Instant,
    build_ms: Vec<u64>,
    chosen: Choice,
}

impl Pooled {
    fn retired(&self, lifetime: Duration) -> bool {
        self.built.elapsed() >= lifetime
    }
}

/// A stream's claim on a circuit; released when dropped.
struct Slot {
    session: Arc<Session>,
    streams: Arc<AtomicUsize>,
    path: Arc<Vec<String>>,
}

impl Drop for Slot {
    fn drop(&mut self) {
        self.streams.fetch_sub(1, Ordering::Relaxed);
    }
}

/// Circuits tried for one app connection before it is answered, the first
/// included. Every exit tried learns the destination name, so this is kept
/// small.
pub const MAX_OPEN_ATTEMPTS: usize = 3;

/// No further attempt starts once this much time has gone by since the app
/// asked.
pub const RETRY_WITHIN: Duration = Duration::from_secs(30);

/// What one app connection has already tried.
#[derive(Default)]
struct Tried {
    /// Exits that refused the stream or whose circuit broke while opening it.
    exits: HashSet<String>,
    /// Paths (peer ids, guard first) whose build failed.
    failed_paths: Vec<Vec<String>>,
}

/// Whether another exit may succeed where this one did not. The exit's own
/// policy or limits, and a circuit that broke or never answered, say nothing
/// about other exits. A destination an exit could not resolve or reach is
/// final, and so is a broken stream protocol.
fn worth_another_exit(err: &anyhow::Error) -> bool {
    match err.downcast_ref::<StreamRefused>() {
        Some(StreamRefused(reason)) => {
            matches!(reason, EndReason::ExitPolicy | EndReason::NotAnExit | EndReason::Limit)
        }
        None => true,
    }
}

/// Why no circuit was handed out.
#[derive(Debug, PartialEq, Eq)]
enum NoCircuit {
    NoPath,
    Limit,
    BuildFailed,
}

struct Shared {
    net: Arc<Libp2pNetwork>,
    relays: RelaySource,
    meta: Option<RelayMetaSource>,
    limits: SocksLimits,
    listen: SocketAddr,
    pool: Mutex<Vec<Pooled>>,
    /// Held while a circuit is built, so one request builds at a time.
    building: tokio::sync::Mutex<()>,
    streams: Arc<Semaphore>,
    pending: Arc<Semaphore>,
    next_circuit: AtomicU64,
    counters: Counters,
    paths: Mutex<PathPlanner>,
    lifetime: Duration,
    meter: Option<Arc<Meter>>,
}

/// A running client. Dropping it closes the listener, every proxied
/// connection and every circuit.
pub struct SocksHandle {
    task: JoinHandle<()>,
    shared: Arc<Shared>,
}

impl SocksHandle {
    /// The address actually bound (useful with port 0).
    pub fn local_addr(&self) -> SocketAddr {
        self.shared.listen
    }

    pub fn is_running(&self) -> bool {
        !self.task.is_finished()
    }

    pub fn status(&self) -> SocksStatus {
        let s = &self.shared;
        let per = s.per_circuit();
        let circuits: Vec<CircuitStatus> = s
            .lock_pool()
            .iter()
            .filter(|c| c.session.is_open())
            .map(|c| CircuitStatus {
                isolated: c.key != Isolation::Shared,
                id: c.id,
                hops: c.path.len(),
                path: c.path.to_vec(),
                exit_ports: c.exit_ports.clone(),
                streams: c.streams.load(Ordering::Relaxed).min(per),
                age_secs: c.built.elapsed().as_secs(),
                build_ms: c.build_ms.clone(),
                chosen: match c.chosen {
                    Choice::Ranked => "ranked",
                    Choice::Explored => "explored",
                    Choice::Uniform => "uniform",
                }
                .to_string(),
                retired: c.retired(s.lifetime),
            })
            .collect();
        let load = |c: &AtomicU64| c.load(Ordering::Relaxed);
        SocksStatus {
            listen: s.listen.to_string(),
            streams: s.limits.max_streams.saturating_sub(s.streams.available_permits()),
            max_streams: s.limits.max_streams,
            max_circuits: s.limits.max_circuits,
            max_circuits_per_key: s.per_key(),
            isolation_keys: {
                let pool = s.lock_pool();
                let keys: HashSet<&Isolation> =
                    pool.iter().filter(|c| c.session.is_open()).map(|c| &c.key).collect();
                keys.len()
            },
            circuits,
            streams_opened: load(&s.counters.streams_opened),
            streams_refused: load(&s.counters.streams_refused),
            no_path: load(&s.counters.no_path),
            circuits_built: load(&s.counters.circuits_built),
            circuit_failures: load(&s.counters.circuit_failures),
            commands_refused: load(&s.counters.commands_refused),
            circuits_ranked: load(&s.counters.circuits_ranked),
            circuits_rotated: load(&s.counters.circuits_rotated),
            over_allowance: load(&s.counters.over_allowance),
            paths: s.lock_paths().status(unix_now_ms()),
        }
    }
}

impl Drop for SocksHandle {
    fn drop(&mut self) {
        self.task.abort();
        self.shared.lock_pool().clear();
    }
}

/// Start the SOCKS5 client on `options.listen` (loopback only). Circuits are
/// built on demand from `options.relays` through `net`.
pub async fn start_socks(net: Arc<Libp2pNetwork>, options: SocksOptions) -> Result<SocksHandle> {
    require_loopback(&options.listen)?;
    ensure!(
        options.limits.max_streams > 0 && options.limits.max_circuits > 0 && options.limits.max_circuits_per_key > 0,
        "Scallion SOCKS limits must be positive"
    );
    let listener = TcpListener::bind(options.listen).await?;
    let listen = listener.local_addr()?;
    // Checked again on the bound address, in case the OS chose otherwise.
    require_loopback(&listen)?;
    let lifetime = options.paths.circuit_lifetime.max(Duration::from_millis(1));
    let shared = Arc::new(Shared {
        net,
        relays: options.relays,
        meta: options.meta,
        paths: Mutex::new(PathPlanner::new(options.paths, options.guard_file)),
        lifetime,
        streams: Arc::new(Semaphore::new(options.limits.max_streams)),
        pending: Arc::new(Semaphore::new(options.limits.max_pending.max(1))),
        limits: options.limits,
        listen,
        pool: Mutex::new(Vec::new()),
        building: tokio::sync::Mutex::new(()),
        next_circuit: AtomicU64::new(1),
        counters: Counters::default(),
        meter: options.meter,
    });
    info!(%listen, "scallion: SOCKS5 client listening (EXPERIMENTAL: unreviewed, not a VPN, no anonymity claim)");
    let task = tokio::spawn(accept_loop(listener, shared.clone()));
    Ok(SocksHandle { task, shared })
}

async fn accept_loop(listener: TcpListener, shared: Arc<Shared>) {
    // Owned here, so aborting this task aborts every connection too.
    let mut conns = JoinSet::new();
    // Closes retired circuits whose last stream has ended, even when no new
    // request comes in to notice.
    let period = (shared.lifetime / 4).clamp(Duration::from_millis(50), Duration::from_secs(5));
    let mut reap = tokio::time::interval(period);
    reap.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        tokio::select! {
            _ = reap.tick() => shared.reap(),
            accepted = listener.accept() => {
                let Ok((tcp, peer)) = accepted else {
                    // Out of file descriptors, say: back off instead of spinning.
                    tokio::time::sleep(Duration::from_millis(100)).await;
                    continue;
                };
                // Belt and braces: a loopback listener only hears loopback.
                if !peer.ip().is_loopback() {
                    continue;
                }
                let Ok(pending) = shared.pending.clone().try_acquire_owned() else {
                    debug!("scallion socks: too many connections in the handshake; closing one");
                    continue;
                };
                conns.spawn(serve(shared.clone(), tcp, pending));
            }
            Some(_) = conns.join_next(), if !conns.is_empty() => {}
        }
    }
}

impl Shared {
    fn lock_pool(&self) -> std::sync::MutexGuard<'_, Vec<Pooled>> {
        self.pool.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn lock_paths(&self) -> std::sync::MutexGuard<'_, PathPlanner> {
        self.paths.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Drop closed circuits, and retired ones with no stream left (which
    /// closes them).
    fn reap(&self) {
        let mut pool = self.lock_pool();
        let before = pool.len();
        pool.retain(|c| c.session.is_open());
        let closed = before - pool.len();
        let lifetime = self.lifetime;
        let mut rotated = 0;
        pool.retain(|c| {
            let done = c.retired(lifetime) && c.streams.load(Ordering::Relaxed) == 0;
            rotated += done as u64;
            !done
        });
        drop(pool);
        if rotated > 0 {
            self.counters.circuits_rotated.fetch_add(rotated, Ordering::Relaxed);
            debug!(rotated, closed, "scallion socks: closed retired circuits");
        }
    }

    fn per_circuit(&self) -> usize {
        self.limits.streams_per_circuit.clamp(1, LinkLimits::default().max_streams_per_circuit)
    }

    fn per_key(&self) -> usize {
        self.limits.max_circuits_per_key.clamp(1, self.limits.max_circuits.max(1))
    }

    /// A slot on an open, unretired circuit of isolation key `key` whose
    /// exit allows `port`, if one has room. A retired circuit never takes a
    /// new stream, and neither does a circuit of any other key.
    /// Circuits ending at an exit in `avoid` are passed over.
    fn existing(&self, key: &Isolation, port: u16, avoid: &HashSet<String>) -> Option<Slot> {
        self.reap();
        let per = self.per_circuit();
        let pool = self.lock_pool();
        let c = pool.iter().find(|c| {
            c.key == *key
                && c.session.is_open()
                && !c.retired(self.lifetime)
                && c.exit_ports.contains(&port)
                && !c.path.last().is_some_and(|exit| avoid.contains(exit))
                && c.streams.load(Ordering::Relaxed) < per
        })?;
        c.streams.fetch_add(1, Ordering::Relaxed);
        Some(Slot { session: c.session.clone(), streams: c.streams.clone(), path: c.path.clone() })
    }

    /// Make room in the pool for one more circuit of `key`, or say there
    /// is none. Only a circuit with no stream is ever dropped.
    ///
    /// A key at its own limit gives up one of its own idle circuits. When
    /// the pool is full, the idle circuit to go is one of the key that
    /// holds the most circuits (the oldest of them), so a key with several
    /// circuits makes way before a key with one. With no idle circuit to
    /// drop the request is refused: it is never put on another key's
    /// circuit and never connected directly.
    fn make_room(pool: &mut Vec<Pooled>, key: &Isolation, max_total: usize, max_per_key: usize) -> bool {
        let victim = {
            let view: &[Pooled] = pool;
            let idle = |c: &Pooled| c.streams.load(Ordering::Relaxed) == 0;
            let held = |k: &Isolation| view.iter().filter(|c| c.key == *k).count();
            if held(key) >= max_per_key {
                match view.iter().position(|c| c.key == *key && idle(c)) {
                    Some(i) => Some(i),
                    None => return false,
                }
            } else if view.len() < max_total {
                None
            } else {
                // Most circuits first; among those, the oldest in the pool.
                match (0..view.len()).filter(|&i| idle(&view[i])).max_by_key(|&i| (held(&view[i].key), std::cmp::Reverse(i))) {
                    Some(i) => Some(i),
                    None => return false,
                }
            }
        };
        if let Some(i) = victim {
            pool.remove(i);
        }
        true
    }

    async fn circuit_for(&self, key: &Isolation, port: u16, tried: &mut Tried) -> std::result::Result<Slot, NoCircuit> {
        if let Some(slot) = self.existing(key, port, &tried.exits) {
            return Ok(slot);
        }
        let _building = self.building.lock().await;
        if let Some(slot) = self.existing(key, port, &tried.exits) {
            return Ok(slot);
        }
        let local = self.net.peer_id().to_string();
        let relays = (self.relays)();
        let meta = self.meta.as_ref().map(|m| m());
        let chosen = {
            let mut paths = self.lock_paths();
            if let Some(meta) = meta {
                paths.set_relay_meta(meta);
            }
            paths.choose_avoiding(&relays, &local, port, unix_now_ms(), &tried.exits).ok_or(NoCircuit::NoPath)?
        };
        let path = chosen.relays;
        let ids: Vec<String> = path.iter().map(|r| r.peer_id().to_string()).collect();
        // The path that just failed is all there is: do not build it again.
        if tried.failed_paths.contains(&ids) {
            return Err(NoCircuit::NoPath);
        }
        {
            // Make room: drop an idle circuit, or refuse.
            let mut pool = self.lock_pool();
            if !Self::make_room(&mut pool, key, self.limits.max_circuits, self.per_key()) {
                return Err(NoCircuit::Limit);
            }
        }
        let mut steps = Vec::with_capacity(HOPS);
        let built = ClientCircuit::build_measured(&self.net, &path, self.limits.build_timeout, &mut steps).await;
        self.lock_paths().record_build(&path, &steps, built.is_ok(), unix_now_ms());
        let circuit = match built {
            Ok(c) => c,
            Err(e) => {
                debug!(err = %format!("{e:#}"), "scallion socks: circuit build failed");
                bump(&self.counters.circuit_failures);
                tried.failed_paths.push(ids);
                return Err(NoCircuit::BuildFailed);
            }
        };
        bump(&self.counters.circuits_built);
        if chosen.how == Choice::Ranked {
            bump(&self.counters.circuits_ranked);
        }
        let pooled = Pooled {
            key: key.clone(),
            id: self.next_circuit.fetch_add(1, Ordering::Relaxed),
            path: Arc::new(circuit.path()),
            session: Arc::new(circuit.into_session()),
            exit_ports: path[HOPS - 1].exit_ports().to_vec(),
            streams: Arc::new(AtomicUsize::new(1)),
            built: Instant::now(),
            build_ms: steps.iter().map(|d| d.as_millis() as u64).collect(),
            chosen: chosen.how,
        };
        let slot = Slot { session: pooled.session.clone(), streams: pooled.streams.clone(), path: pooled.path.clone() };
        self.lock_pool().push(pooled);
        Ok(slot)
    }
}

/// A random three-hop path with no pinned guard, kept for reference and
/// tests; the client chooses through [`crate::scallion_paths::PathPlanner`].
/// Guard, middle and exit are three distinct peers, none of them `local`,
/// no two in one mutual family or one known network
/// ([`RelayMeta::separate`]); the operator label is not consulted. `None`
/// when no such path exists.
pub fn pick_path(relays: &[VerifiedRelay], local: &str, port: u16, meta: &RelayMeta) -> Option<[VerifiedRelay; HOPS]> {
    let mut rng = rand::thread_rng();
    let usable: Vec<&VerifiedRelay> = relays.iter().filter(|r| r.peer_id() != local).collect();
    let distinct = |a: &VerifiedRelay, b: &VerifiedRelay| meta.separate(a.peer_id(), b.peer_id());
    let mut exits: Vec<&VerifiedRelay> =
        usable.iter().copied().filter(|r| r.roles().exit && r.exit_ports().contains(&port)).collect();
    exits.shuffle(&mut rng);
    for exit in exits {
        let mut guards: Vec<&VerifiedRelay> =
            usable.iter().copied().filter(|r| r.roles().guard && distinct(r, exit)).collect();
        guards.shuffle(&mut rng);
        for guard in guards {
            let middles: Vec<&VerifiedRelay> = usable
                .iter()
                .copied()
                .filter(|r| r.roles().middle && distinct(r, exit) && distinct(r, guard))
                .collect();
            if let Some(middle) = middles.choose(&mut rng) {
                return Some([guard.clone(), (*middle).clone(), exit.clone()]);
            }
        }
    }
    None
}

/// A parsed `CONNECT` target. `host` is a domain name exactly as the app
/// sent it, or an IP literal; nothing here resolves it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Target {
    pub host: String,
    pub port: u16,
}

/// What a SOCKS request asked for.
#[derive(Debug, PartialEq, Eq)]
pub enum Request {
    Connect(Target),
    /// Answer with this code and close.
    Refuse(Reply),
}

/// Read the greeting and answer it, and the username/password exchange
/// (RFC 1929) when the app offered that method. Returns the stream's
/// isolation key. `Ok(None)`: no acceptable method was offered (answered
/// with 0xFF); close.
///
/// Username/password is chosen whenever it is offered, as Tor does, so an
/// app that offers both methods gets its own key. Any username and
/// password are accepted, empty ones included: they are an isolation key,
/// not a login, and nothing here compares them with anything. They are
/// hashed at once and not kept, logged or sent anywhere.
pub async fn negotiate<S: AsyncRead + AsyncWrite + Unpin>(s: &mut S) -> Result<Option<Isolation>> {
    let mut head = [0u8; 2];
    s.read_exact(&mut head).await?;
    if head[0] != SOCKS_VERSION {
        bail!("not a SOCKS5 client (version {})", head[0]);
    }
    let mut methods = vec![0u8; head[1] as usize];
    s.read_exact(&mut methods).await?;
    if methods.contains(&METHOD_USER_PASS) {
        s.write_all(&[SOCKS_VERSION, METHOD_USER_PASS]).await?;
        let mut head = [0u8; 2];
        s.read_exact(&mut head).await?;
        if head[0] != USER_PASS_VERSION {
            s.write_all(&[USER_PASS_VERSION, 1]).await?;
            bail!("bad SOCKS5 username/password version");
        }
        let mut username = vec![0u8; head[1] as usize];
        s.read_exact(&mut username).await?;
        let mut len = [0u8; 1];
        s.read_exact(&mut len).await?;
        let mut password = vec![0u8; len[0] as usize];
        s.read_exact(&mut password).await?;
        let key = Isolation::from_credentials(&username, &password);
        s.write_all(&[USER_PASS_VERSION, 0]).await?;
        Ok(Some(key))
    } else if methods.contains(&METHOD_NO_AUTH) {
        s.write_all(&[SOCKS_VERSION, METHOD_NO_AUTH]).await?;
        Ok(Some(Isolation::Shared))
    } else {
        s.write_all(&[SOCKS_VERSION, METHOD_NONE_ACCEPTABLE]).await?;
        Ok(None)
    }
}

/// Read one request. The whole request is read before deciding, so a
/// refusal reply is never lost to a reset.
pub async fn read_request<R: AsyncRead + Unpin>(r: &mut R) -> Result<Request> {
    let mut head = [0u8; 4];
    r.read_exact(&mut head).await?;
    if head[0] != SOCKS_VERSION {
        bail!("bad SOCKS5 request version {}", head[0]);
    }
    let (cmd, atyp) = (head[1], head[3]);
    let host = match atyp {
        ATYP_IPV4 => {
            let mut b = [0u8; 4];
            r.read_exact(&mut b).await?;
            Ok(Ipv4Addr::from(b).to_string())
        }
        ATYP_IPV6 => {
            let mut b = [0u8; 16];
            r.read_exact(&mut b).await?;
            Ok(Ipv6Addr::from(b).to_string())
        }
        ATYP_DOMAIN => {
            let mut len = [0u8; 1];
            r.read_exact(&mut len).await?;
            let mut name = vec![0u8; len[0] as usize];
            r.read_exact(&mut name).await?;
            // Sent to the exit as is; it checks and resolves. Only reject
            // what a stream cell cannot carry.
            if name.is_empty() || !name.iter().all(u8::is_ascii_graphic) {
                Err(Reply::GeneralFailure)
            } else {
                Ok(String::from_utf8(name).map_err(|_| anyhow!("host"))?)
            }
        }
        // Unknown address type: its length is unknown, so nothing more can
        // be read; the reply goes out regardless.
        _ => return Ok(Request::Refuse(Reply::AddressTypeNotSupported)),
    };
    let mut port = [0u8; 2];
    r.read_exact(&mut port).await?;
    let port = u16::from_be_bytes(port);
    if cmd != CMD_CONNECT {
        return Ok(Request::Refuse(Reply::CommandNotSupported));
    }
    let host = match host {
        Ok(h) => h,
        Err(reply) => return Ok(Request::Refuse(reply)),
    };
    if port == 0 {
        return Ok(Request::Refuse(Reply::GeneralFailure));
    }
    Ok(Request::Connect(Target { host, port }))
}

/// Write a reply. The bound address is always reported as 0.0.0.0:0: the
/// real one is the exit's, which the client does not learn.
pub async fn write_reply<W: AsyncWrite + Unpin>(w: &mut W, reply: Reply) -> Result<()> {
    w.write_all(&[SOCKS_VERSION, reply.code(), 0, ATYP_IPV4, 0, 0, 0, 0, 0, 0]).await?;
    w.flush().await?;
    Ok(())
}

async fn refuse(tcp: &mut TcpStream, reply: Reply) {
    let _ = write_reply(tcp, reply).await;
    let _ = tcp.shutdown().await;
}

/// Open a stream to `target` on a circuit of `key`, or say what to answer.
///
/// The app has not been answered yet and has sent nothing to the
/// destination, so a failure here can be tried again on another circuit
/// without losing or repeating data: up to [`MAX_OPEN_ATTEMPTS`] circuits,
/// none started after [`RETRY_WITHIN`], never the same exit after it
/// refused, never the same three relays after their build failed. When
/// nothing else is left the app gets the reason of the last real attempt.
/// Every attempt is a three-hop circuit of the same isolation key; there is
/// no direct connection at any point.
async fn open(shared: &Shared, key: &Isolation, target: &Target) -> std::result::Result<(Slot, ScallionStream), Reply> {
    let started = Instant::now();
    let mut tried = Tried::default();
    let mut last = None;
    for _ in 0..MAX_OPEN_ATTEMPTS {
        if last.is_some() && started.elapsed() >= RETRY_WITHIN {
            break;
        }
        let slot = match shared.circuit_for(key, target.port, &mut tried).await {
            Ok(slot) => slot,
            Err(NoCircuit::BuildFailed) => {
                last = Some(Reply::GeneralFailure);
                continue;
            }
            // Nothing else to try: the earlier attempt's reason stands.
            Err(_) if last.is_some() => break,
            Err(NoCircuit::NoPath) => {
                bump(&shared.counters.no_path);
                return Err(Reply::NetworkUnreachable);
            }
            Err(NoCircuit::Limit) => {
                bump(&shared.counters.streams_refused);
                return Err(Reply::GeneralFailure);
            }
        };
        match slot.session.open_stream(&target.host, target.port, shared.limits.open_timeout).await {
            Ok(stream) => return Ok((slot, stream)),
            Err(e) => {
                debug!(err = %e, "scallion socks: stream refused");
                last = Some(reply_for(&e));
                if !worth_another_exit(&e) {
                    break;
                }
                tried.exits.extend(slot.path.last().cloned());
            }
        }
    }
    // A failed build is counted where it fails; this is one refused request.
    if tried.failed_paths.is_empty() || !tried.exits.is_empty() {
        bump(&shared.counters.streams_refused);
    }
    Err(last.unwrap_or(Reply::GeneralFailure))
}

async fn serve(shared: Arc<Shared>, mut tcp: TcpStream, pending: tokio::sync::OwnedSemaphorePermit) {
    let handshake = async {
        let Some(key) = negotiate(&mut tcp).await? else {
            return Ok::<Option<(Isolation, Request)>, anyhow::Error>(None);
        };
        read_request(&mut tcp).await.map(|r| Some((key, r)))
    };
    let (key, request) = match tokio::time::timeout(shared.limits.handshake_timeout, handshake).await {
        Ok(Ok(Some(r))) => r,
        _ => return,
    };
    let target = match request {
        Request::Connect(t) => t,
        Request::Refuse(reply) => {
            bump(&shared.counters.commands_refused);
            refuse(&mut tcp, reply).await;
            return;
        }
    };
    let Ok(_stream_permit) = shared.streams.clone().try_acquire_owned() else {
        debug!("scallion socks: stream limit reached");
        bump(&shared.counters.streams_refused);
        refuse(&mut tcp, Reply::GeneralFailure).await;
        return;
    };
    drop(pending);
    if shared.meter.as_ref().is_some_and(|m| !m.allowed()) {
        // The bandwidth allowance is spent: refused before any circuit is
        // used, never sent direct instead.
        bump(&shared.counters.over_allowance);
        refuse(&mut tcp, Reply::GeneralFailure).await;
        return;
    }
    let (slot, stream) = match open(&shared, &key, &target).await {
        Ok(opened) => opened,
        Err(reply) => {
            refuse(&mut tcp, reply).await;
            return;
        }
    };
    if write_reply(&mut tcp, Reply::Succeeded).await.is_err() {
        return;
    }
    bump(&shared.counters.streams_opened);
    let started = Instant::now();
    let bytes = pump(tcp, stream, shared.meter.clone(), slot.path.clone()).await;
    shared.lock_paths().record_throughput(&slot.path, bytes, started.elapsed(), unix_now_ms());
    drop(slot);
}

/// Move bytes both ways until either side closes or fails, then end the
/// stream. The stream layer has no half-close, so an app that shuts down its
/// sending side ends the stream. Returns the bytes moved, both ways.
async fn pump(tcp: TcpStream, stream: ScallionStream, meter: Option<Arc<Meter>>, path: Arc<Vec<String>>) -> u64 {
    let (mut reader, mut writer) = stream.split();
    let (mut rd, mut wr) = tcp.into_split();
    let moved = Arc::new(AtomicU64::new(0));
    let (up_count, down_count) = (moved.clone(), moved.clone());
    // Billed bytes are counted as they move, so a long stream is metered
    // while it runs and ends once the allowance is spent.
    let (up_meter, down_meter) = (meter.clone(), meter);
    let (up_path, down_path) = (path.clone(), path);
    let up = async move {
        let mut buf = vec![0u8; MAX_STREAM_DATA];
        loop {
            if up_meter.as_ref().is_some_and(|m| !m.allowed()) {
                return;
            }
            match rd.read(&mut buf).await {
                Ok(0) | Err(_) => return,
                Ok(n) => {
                    if writer.write(&buf[..n]).await.is_err() {
                        return;
                    }
                    up_count.fetch_add(n as u64, Ordering::Relaxed);
                    if let Some(m) = &up_meter {
                        m.add(&up_path, n as u64);
                    }
                }
            }
        }
    };
    let down = async move {
        while let Some(data) = reader.read().await {
            if wr.write_all(&data).await.is_err() {
                return;
            }
            down_count.fetch_add(data.len() as u64, Ordering::Relaxed);
            if let Some(m) = &down_meter {
                m.add(&down_path, data.len() as u64);
                if !m.allowed() {
                    break;
                }
            }
        }
        let _ = wr.shutdown().await;
    };
    // Dropping both halves ends the stream at the exit.
    tokio::select! {
        _ = up => {}
        _ = down => {}
    }
    moved.load(Ordering::Relaxed)
}

#[cfg(test)]
pub(crate) mod tests;
