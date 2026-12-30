//! Apps: backends (APIs, MCP servers, workers with a database) run by the
//! network itself, with three copies and no coordinator. DIP 0031.
//!
//! * An owner signs an [`record::AppRecord`]: a container image (published
//!   as a hosting site, so the network keeps it even while the owner is
//!   offline), a port, public env, an optional state directory, `replicas`.
//! * Every `apps` node gossips what it holds on [`TOPIC`] every
//!   [`Timing::announce_every`]. From that alone every node computes the same
//!   holders and the same primary ([`placement`]). The highest-ranked nodes
//!   with room take a copy; nobody is elected by anybody.
//! * The primary runs the container (hard limits, loopback port only) and
//!   snapshots its state every `snapshot_secs`: paused for the copy, so the
//!   snapshot is crash-consistent, then encrypted under the app key in
//!   deduplicating 1 MiB pieces ([`snapshot`]). Standbys pull each new
//!   snapshot (only the pieces that changed) and keep the image loaded.
//! * When the primary stops announcing for [`Timing::node_ttl`], the standby
//!   with the newest snapshot promotes itself at `epoch + 1`, restores, and
//!   starts. A node that comes back with a lower epoch sees the new primary
//!   and stays down. Recovery point: one snapshot interval.
//! * Secrets (and the app key) reach holders sealed to each one's X25519
//!   key: from the owner's CLI at deploy, and from any holder that has them
//!   to a newcomer, so the owner can go offline.
//! * Every gateway serves `/a/<app_id>/...` and custom domains (TXT
//!   `_c0mpute-app.<domain>` = `app=<app_id>`), forwarding to the primary
//!   over the `apps.http` RPC ([`proxy`]), NAT or not. WebSockets, SSE and
//!   other long-lived responses go over a libp2p stream ([`stream`]).

pub mod archive;
mod capacity;
pub mod deploy;
pub mod guard;
pub mod owner;
pub mod placement;
pub mod proxy;
pub mod record;
mod restart;
pub mod runtime;
pub mod snapshot;
pub mod stream;
pub mod sock;
pub mod usage;

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{Context, Result, anyhow};
use axum::Router;
use axum::body::Body;
use axum::extract::{Path as AxPath, Request, State};
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Redirect, Response};
use axum::routing::{any, get, post};
use c0mpute_net::{GossipMessage, Libp2pNetwork, RpcHandler};
use c0mpute_proto::{ChunkRequest, Hash};
use c0mpute_store::ChunkStore;
use serde::{Deserialize, Serialize};
use tokio::sync::RwLock;
use tracing::{debug, info, warn};

use crate::hosting::Hosting;
use crate::hosting::dns;
use crate::temporal::crypto;
use placement::{AppRole, HeldApp, NodeView, Primary, SnapRef, WalPos};
use record::{AppRecord, ImageSource};
use snapshot::{AppSecrets, SnapManifest};

pub const TOPIC: &str = "c0mpute/apps/v1";
pub const ROLE_TAG: &str = "c0mpute:role:apps";
pub const RPC_HTTP: &str = "apps.http";
pub const RPC_LOGS: &str = "apps.logs";
pub const RPC_RECORD: &str = "apps.record";
/// Sealed secrets handed straight to one holder (the same payload as the
/// [`AppsMsg::Seal`] gossip, which a node outside the holder's mesh may
/// never get through).
pub const RPC_SEAL: &str = "apps.seal";
/// This node's current announcement ([`AppsMsg::Node`]), on request: what a
/// standby asks a primary it no longer hears on gossip before it takes the
/// app over. Nodes older than this RPC answer with an error, and are then
/// treated as before (silent means gone).
pub const RPC_NODE: &str = "apps.node";
// A live stateless container can wedge without exiting. Allow slow initial
// migrations two minutes; a previously healthy process gets six probes.
fn stateless_restart_due(misses: u32, was_healthy: bool, age: Option<Duration>) -> bool {
    misses >= 6 && (was_healthy || age.is_some_and(|t| t >= Duration::from_secs(120)))
}

/// A primary that was healthy and then failed this many health probes in a
/// row (one per tick, each up to 3 s against a hung container: ~16-24 s by
/// default) hands the app to a standby that can run it, instead of staying
/// primary over a hung app forever. It was 6 (~36-48 s, measured in a live
/// drill on 2026-12-02, #394).
pub const HEALTH_FAILOVER_PROBES: u32 = 3;
/// From this many failed probes in a row, while a standby is ready to take
/// over, the primary stops passing requests to its container and answers
/// not-serving at once: a hung container otherwise holds every request for
/// the full upstream timeout until the handover.
pub const FAIL_FAST_PROBES: u32 = 2;
/// Apps per announcement, so one message stays well under gossipsub's limit.
const APPS_PER_MESSAGE: usize = 100;
/// No fixed per-app quota by default. The disk reserve still applies.
pub const DEFAULT_MAX_DISK_MB: u64 = 0;
/// How often a non-root worker re-checks the root-installed egress guard.
const GUARD_CHECK_EVERY: Duration = Duration::from_secs(30);
/// How often a running app's disk use is measured (docker walks the
/// container's writable layer to answer).
const DISK_CHECK_EVERY: Duration = Duration::from_secs(60);
/// A snapshot freezes the app while its state is copied, and the copy takes
/// longer the more state there is. The wait after a snapshot is at least this
/// many times what it took, so an app is frozen at most 1/20 of the time
/// however large its state and however short the interval it asked for.
const SNAPSHOT_REST_FACTOR: u32 = 19;

/// How long after one snapshot the next may start: the app's own interval, or
/// longer when the last snapshot took long (see [`SNAPSHOT_REST_FACTOR`]).
fn snapshot_rest(interval: Duration, last_took: Option<Duration>) -> Duration {
    interval.max(last_took.unwrap_or_default().saturating_mul(SNAPSHOT_REST_FACTOR))
}
/// A primary keeps a superseded snapshot's pieces at least this long (and at
/// least [`SNAPSHOT_KEEP_INTERVALS`] snapshot intervals), at most
/// [`SNAPSHOT_KEEP_MAX`] of them. A standby fetches a snapshot piece by piece;
/// when the primary deleted each snapshot the moment the next one existed, a
/// standby that needed longer than one interval for the changed pieces never
/// finished a fetch and fell further behind with every snapshot (#896).
const SNAPSHOT_KEEP_SECS: u64 = 300;
const SNAPSHOT_KEEP_INTERVALS: u64 = 20;
const SNAPSHOT_KEEP_MAX: usize = 24;
/// A primary claims the app back from a claimant that started from older
/// state ([`placement::contests`]) only while the claimant has held the role
/// for less than this many node TTLs.
const CONTEST_TENURE_TTLS: u32 = 8;
/// A primary that fails this many health probes in a row while its container
/// is paused, with no snapshot of this node's in flight, is resumed.
const ORPHAN_PAUSE_PROBES: u32 = 2;

/// Is a paused container an orphaned pause this node should lift? Not while
/// one of its own snapshots holds the pause (`busy`), and not on the first
/// failed probe (a pause that is just being lifted).
fn orphan_pause_due(paused: bool, busy: bool, failed_probes: u32) -> bool {
    paused && !busy && failed_probes >= ORPHAN_PAUSE_PROBES
}

/// After the owner changes an app's host list, a holder that is no longer on
/// it keeps its copy (not serving) at most this long while a holder on the
/// new list fetches its newest snapshot, and a holder on the new list
/// believes it about that snapshot for as long.
const HANDOVER_MAX_SECS: u64 = 600;

/// Has a holder on the app's host list (`allowed`), other than `me`, a
/// snapshot at least as new as `mine`? Then a holder taken off the list can
/// let go of its copy without the app losing state.
fn handover_done(app_id: &str, me: &str, mine: &SnapRef, allowed: impl Fn(&str) -> bool, view: &HashMap<String, NodeView>) -> bool {
    view.iter().any(|(p, n)| {
        p != me
            && allowed(p.as_str())
            && n.apps.get(app_id).and_then(|a| a.snapshot.as_ref()).is_some_and(|s| s.order() >= mine.order())
    })
}

/// Was `peer` on the host list this node's previous record of the app had
/// (`prev`: that list, empty meaning any node, and when it was replaced),
/// recently enough to still be believed about the app's state?
fn former_host(prev: Option<&(Vec<String>, u64)>, peer: &str, now: u64) -> bool {
    prev.is_some_and(|(hosts, at)| {
        now.saturating_sub(*at) < HANDOVER_MAX_SECS && (hosts.is_empty() || hosts.iter().any(|h| h == peer))
    })
}

/// A standby that cannot take snapshots says so at warn at most this often
/// per app (it retries every few seconds).
const SNAPSHOT_WARN_EVERY: Duration = Duration::from_secs(60);

/// Is it time to log again something last logged at `last`?
fn warn_due(last: Option<Instant>, every: Duration) -> bool {
    last.is_none_or(|t| t.elapsed() >= every)
}

/// Why a snapshot fetch failed, short enough to gossip and to show in
/// `apps status`: the cause, without the 64-character hash of the piece.
fn snapshot_error_text(e: &anyhow::Error) -> String {
    let full = format!("{e:#}");
    let text: String = full
        .split_whitespace()
        .map(|w| {
            let bare = w.trim_end_matches(':');
            if bare.len() == 64 && bare.bytes().all(|b| b.is_ascii_hexdigit()) { "<piece>:" } else { w }
        })
        .collect::<Vec<_>>()
        .join(" ");
    text.chars().take(240).collect()
}

/// Did a snapshot fail because the container was paused before it began?
fn found_orphan_pause(e: &anyhow::Error) -> bool {
    format!("{e:#}").contains(runtime::ALREADY_PAUSED)
}

/// What became of asking a quiet primary directly whether it still runs.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Probe {
    /// Asked, no answer yet.
    Pending,
    /// It answered (its answer was applied like an announcement).
    Alive,
    /// Unreachable, or too old to be asked.
    Gone,
}

/// May an elected standby promote itself while `lapsed` (a primary that
/// stopped announcing but has not been forgotten) exists? Only once a direct
/// question to it went unanswered. `probe` is the last result for that peer,
/// if it is recent enough to trust.
fn promotion_blocked_by(lapsed: bool, probe: Option<Probe>) -> bool {
    lapsed && probe != Some(Probe::Gone)
}

/// Tries of one holder for a request safe to repeat, when the connection to it
/// drops. An app with one holder otherwise turns every dropped connection into
/// a 503 for the visitor.
const FORWARD_ATTEMPTS: u32 = 3;
/// Pause before the second try; the third waits twice as long.
const FORWARD_RETRY_PAUSE: Duration = Duration::from_millis(150);
/// Logged once per run by a node that runs apps without the egress guard.
const NO_VM_RUNTIME_NOTE: &str = "apps: isolation auto: docker has no VM runtime, so apps run as containers that share this host's kernel; install Kata Containers to give each app its own VM (docs/apps.md)";
const OPEN_EGRESS_WARNING: &str = "apps: no egress guard on this node (it needs a root worker, or the root c0mpute-apps-guard service for a non-root one, iptables and [apps] egress_guard on): app containers can reach this machine's LAN, the host itself and cloud metadata addresses. Set [apps] require_egress_guard = true to run apps only behind the guard";

/// How often things happen. Tests shrink these.
#[derive(Clone, Debug)]
pub struct Timing {
    pub announce_every: Duration,
    pub records_every: Duration,
    pub tick: Duration,
    /// A node silent this long is gone (its primary claim lapses).
    pub node_ttl: Duration,
    /// A freshly started node listens this long before it elects itself.
    pub warmup: Duration,
    pub fetch_timeout: Duration,
}

impl Default for Timing {
    fn default() -> Self {
        Self {
            announce_every: Duration::from_secs(10),
            records_every: Duration::from_secs(60),
            tick: Duration::from_secs(5),
            node_ttl: Duration::from_secs(35),
            warmup: Duration::from_secs(30),
            fetch_timeout: Duration::from_secs(30),
        }
    }
}

/// Gossip on [`TOPIC`].
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "t", rename_all = "snake_case")]
pub enum AppsMsg {
    Record {
        record: AppRecord,
    },
    /// "This is me and what I hold." Owners' CLIs send it with `hosts: false`.
    Node {
        x25519: String,
        free_mb: u32,
        hosts: bool,
        apps: Vec<HeldApp>,
        #[serde(default)]
        addrs: Vec<String>,
        /// Owner keys whose apps this node runs (empty = anyone's).
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        owners: Vec<String>,
        /// Serves streamed requests ([`stream::PROTOCOL`]). Absent (false)
        /// from nodes that predate them: gateways send those buffered.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        streams: bool,
        /// Its storage is at its free-space floor, so it cannot store a
        /// snapshot ([`NodeView::no_state_room`]). Absent (false) from nodes
        /// that predate it, which also ignore it.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        no_state_room: bool,
    },
    /// Hours of app use this node metered, priced at its rates ([`usage`]).
    /// Kept only from the holder itself (the gossip source).
    Usage {
        reports: Vec<usage::UsageReport>,
    },
    /// Secrets sealed to one holder (`to`), by the owner or another holder.
    Seal {
        app_id: String,
        secrets_hash: String,
        to: String,
        from_pub: String,
        ct: String,
    },
}

/// One app this node holds.
#[derive(Clone, Debug, Serialize, Deserialize)]
struct Local {
    rec: AppRecord,
    role: AppRole,
    epoch: u64,
    #[serde(skip)]
    ready_seq: Option<u64>,
    /// The opened secrets. Kept when a newer record names other ones (the
    /// running old version still needs its key and env) until the new ones
    /// arrive; [`Local::has_secrets`] compares against the current record.
    secrets: Option<AppSecrets>,
    snapshot: Option<SnapRef>,
    /// The epoch this node's state volume was last live under as primary.
    volume_epoch: Option<u64>,
    /// The version the container this node runs was started on. Persisted so
    /// a worker that re-executes (an update) adopts the running container
    /// instead of killing every app it runs.
    #[serde(default)]
    running_seq: Option<u64>,
    #[serde(skip)]
    host_port: Option<u16>,
    #[serde(skip)]
    healthy: bool,
    #[serde(skip)]
    busy: bool,
    #[serde(skip)]
    last_snap: Option<Instant>,
    /// How long the last snapshot took (the app was frozen for most of it).
    #[serde(skip)]
    last_snap_took: Option<Duration>,
    #[serde(skip)]
    failures: u32,
    #[serde(skip)]
    restart: restart::Backoff,
    #[serde(skip)]
    started_at: Option<Instant>,
    /// Size of the last state tar, or the observed lower bound when a
    /// positive operator quota interrupted the copy.
    #[serde(skip)]
    state_bytes: u64,
    #[serde(skip)]
    disk_checked: Option<Instant>,
    /// Health probes failed in a row while running (see
    /// [`HEALTH_FAILOVER_PROBES`]), and whether it passed one since it started.
    #[serde(skip)]
    unhealthy: u32,
    #[serde(skip)]
    was_healthy: bool,
    /// A standby could take this app over right now (as of the last tick):
    /// the condition for failing fast ([`fail_fast`]) and for handing over.
    #[serde(skip)]
    standby_ready: bool,
    /// Stepped down for failing its health probes: not electable (announced
    /// not ready) until this passes, so a standby takes over.
    #[serde(skip)]
    cooloff_until: Option<Instant>,
    /// Why this node last stopped the app itself (over its disk limit).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    /// What the write probe found wrong with the state directory when this
    /// node last started the app ([`runtime::prepare_state_dir`]).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    state_error: Option<String>,
    /// A streaming app ([`sock`]): the version a follower container runs
    /// here on (standby only).
    #[serde(skip)]
    follower_seq: Option<u64>,
    #[serde(skip)]
    follow_retry: restart::Backoff,
    /// The epoch of the primary this follower last streamed WAL from, and
    /// when (unix seconds): what a failover by WAL position trusts.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    followed: Option<(u64, u64)>,
    /// A disconnected bootstrap must not restore a snapshot from an
    /// earlier primary just because the current one fell out of gossip.
    #[serde(default)]
    observed_primary: u64,
    /// This copy's WAL position, as gossiped ([`placement::WalPos`]).
    #[serde(skip)]
    wal: Option<WalPos>,
    /// Elected for holding the most WAL: start as primary on the follower's
    /// own volume (its Postgres promotes) instead of restoring a snapshot.
    #[serde(skip)]
    promote: bool,
    /// Bytes in this app's WAL archive, as of this node's last pass (primary).
    #[serde(skip)]
    archive_bytes: u64,
    /// Primary: the snapshot the running state was restored from, announced
    /// as [`HeldApp::base`] ([`placement::contests`]).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    base: Option<SnapRef>,
    /// Unix seconds this node took the primary role at `epoch`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    primary_since: Option<u64>,
    /// Primary: superseded snapshots whose pieces are still kept, so a
    /// standby that is fetching one can finish ([`SNAPSHOT_KEEP_SECS`]).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    retired: Vec<SnapRef>,
    /// Elected, but a newer snapshot was announced by a node that has gone
    /// quiet: the snapshot this node is still trying to get before it
    /// promotes itself without it.
    #[serde(skip)]
    missed: Option<SnapRef>,
    /// A snapshot is being fetched while the image still loads (the image
    /// load holds `busy`).
    #[serde(skip)]
    fetching: bool,
    /// Taken off the app's host list: when this node noticed, and whether it
    /// has taken its last snapshot as primary ([`Apps::leaving_keeps_copy`]).
    #[serde(skip)]
    leaving: Option<Instant>,
    #[serde(skip)]
    final_snap: bool,
    /// Standby: why the last snapshot fetch failed, announced as
    /// [`HeldApp::snapshot_error`], and when it was last logged at warn.
    #[serde(skip)]
    snapshot_error: Option<String>,
    #[serde(skip)]
    snapshot_warned: Option<Instant>,
    /// The host list of the record this node held before the owner last
    /// changed it, and when it saw the change (unix seconds): for
    /// [`HANDOVER_MAX_SECS`] a holder on that list is still believed about
    /// its snapshot, so the app's state can follow it to the new hosts.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    prev_hosts: Option<(Vec<String>, u64)>,
}

impl Local {
    fn new(rec: AppRecord) -> Self {
        Local {
            rec,
            role: AppRole::Standby,
            epoch: 0,
            ready_seq: None,
            secrets: None,
            snapshot: None,
            volume_epoch: None,
            running_seq: None,
            host_port: None,
            healthy: false,
            busy: false,
            last_snap: None,
            last_snap_took: None,
            failures: 0,
            restart: Default::default(),
            started_at: None,
            state_bytes: 0,
            disk_checked: None,
            unhealthy: 0,
            was_healthy: false,
            standby_ready: false,
            cooloff_until: None,
            error: None,
            state_error: None,
            follower_seq: None,
            follow_retry: Default::default(),
            followed: None,
            observed_primary: 0,
            wal: None,
            promote: false,
            archive_bytes: 0,
            base: None,
            primary_since: None,
            retired: Vec::new(),
            missed: None,
            fetching: false,
            leaving: None,
            final_snap: false,
            snapshot_error: None,
            snapshot_warned: None,
            prev_hosts: None,
        }
    }

    fn cooling_off(&self) -> bool {
        self.cooloff_until.is_some_and(|t| Instant::now() < t)
    }

    fn ready(&self) -> bool {
        self.ready_seq == Some(self.rec.seq)
    }

    fn has_secrets(&self) -> bool {
        match (&self.rec.secrets_hash, &self.secrets) {
            (None, _) => true,
            (Some(h), Some(s)) => s.hash() == *h,
            _ => false,
        }
    }

    fn can_promote(&self) -> bool {
        if !self.rec.streams() || self.role == AppRole::Primary || self.observed_primary == 0 {
            return true;
        }
        self.snapshot.as_ref().is_some_and(|s| s.epoch >= self.observed_primary)
            || (self.follower_seq == Some(self.rec.seq) && self.wal.as_ref().is_some_and(|w|
                w.epoch >= self.observed_primary && w.streamed_at > 0 && w.lsn > 0))
    }

    fn held(&self) -> HeldApp {
        HeldApp {
            app_id: self.rec.app_id.clone(),
            seq: self.rec.seq,
            role: self.role,
            epoch: self.epoch,
            snapshot: self.snapshot.clone(),
            healthy: self.healthy,
            has_secrets: self.has_secrets(),
            ready: self.ready() && !self.cooling_off() && self.can_promote(),
            wal: self.wal.clone(),
            base: if self.role == AppRole::Primary { self.base.clone() } else { None },
            tenure: match (self.role, self.primary_since) {
                (AppRole::Primary, Some(t)) => Some(now_secs().saturating_sub(t)),
                _ => None,
            },
            // Only the copy that runs it: a standby's last finding is stale.
            state_error: (self.role == AppRole::Primary).then(|| self.state_error.clone()).flatten(),
            // Only a copy that receives snapshots can fail to.
            snapshot_error: (self.role == AppRole::Standby).then(|| self.snapshot_error.clone()).flatten(),
        }
    }
}

#[derive(Default, Serialize, Deserialize)]
struct Persisted {
    records: HashMap<String, AppRecord>,
    local: HashMap<String, Local>,
    #[serde(default)]
    owned: HashMap<String, AppSecrets>,
}

struct Inner {
    net: Arc<Libp2pNetwork>,
    store: ChunkStore,
    me: String,
    hosts: bool,
    max_apps: usize,
    max_memory_mb: u32,
    owners: Vec<String>,
    egress_guard: bool,
    require_egress_guard: bool,
    /// A non-root worker that requires the guard: it depends on the guard
    /// root installed and attested, so it re-checks it every
    /// [`GUARD_CHECK_EVERY`]. Always false for a root worker.
    guard_attested: bool,
    /// With `guard_attested`: the attestation did not hold at the last
    /// check, so this node takes no new copies, is not electable, and its
    /// running apps are stopped for another holder to take over.
    guard_down: std::sync::atomic::AtomicBool,
    guard_checked: std::sync::Mutex<Option<Instant>>,
    /// Most disk one app may use (state plus writable layer); 0 = no limit.
    max_disk_bytes: u64,
    /// `[apps] isolation` and `vm_runtime`: a VM per app or a container.
    isolation: runtime::Isolation,
    vm_runtime: String,
    /// The "apps can reach the LAN" warning has been logged this run.
    warned_open_egress: std::sync::atomic::AtomicBool,
    timing: Timing,
    x25519: crypto::KeyPair,
    hosting: Option<Hosting>,
    dns: dns::Verifier,
    records: RwLock<HashMap<String, AppRecord>>,
    nodes: RwLock<HashMap<String, (NodeView, Instant)>>,
    local: RwLock<HashMap<String, Local>>,
    retry_wake: Arc<tokio::sync::Notify>,
    /// Owner side: secrets this machine hands to the holders of its apps.
    owned: RwLock<HashMap<String, AppSecrets>>,
    /// `<data_dir>/apps/owner`, read by a worker on the machine apps were
    /// deployed from: it hands their secrets to holders that lack them (and
    /// keeps a copy of their images) after the deploying CLI has exited.
    owner_dir: Option<PathBuf>,
    /// Secrets read from `owner_dir` (never persisted elsewhere).
    owner_files: RwLock<HashMap<String, AppSecrets>>,
    owner_checked: std::sync::Mutex<Option<Instant>>,
    /// Image sites (site id, manifest) this node already keeps for its owner.
    seeded: std::sync::Mutex<HashSet<(String, String)>>,
    /// [`ALIVE_FILE`]: touched every tick, read at start to tell a quick
    /// re-exec (adopt the running apps) from a cold start.
    alive_path: Option<PathBuf>,
    sealed_to: RwLock<HashMap<(String, String), Instant>>,
    /// Apps this node let go as surplus, and when: it does not take them back
    /// for a few TTLs, so a late announcement cannot make copies flap.
    released: RwLock<HashMap<String, Instant>>,
    state_path: Option<PathBuf>,
    started: Instant,
    stopped: std::sync::atomic::AtomicBool,
    /// Round-robin turn over the holders serving a stateless app.
    turn: std::sync::atomic::AtomicUsize,
    /// What this node charges for the apps it runs (`[apps] price_*`).
    rates: usage::Rates,
    /// Use of the apps this node runs, for the hour in progress.
    meter: std::sync::Mutex<usage::Meter>,
    /// Every usage report heard (and this node's own), for `/apps/v1/usage`.
    book: std::sync::Mutex<usage::Book>,
    /// Streamed requests ([`stream`]): limits, whether this node serves
    /// them, its open streams as a holder (with their drain signals) and as
    /// a gateway.
    stream_limits: stream::Limits,
    streams: std::sync::atomic::AtomicBool,
    held_streams: stream::Held,
    gate: stream::Gate,
    /// Where streaming apps' control directories live (`<dir>/ctl/<app>`),
    /// `None` without a data dir (no streaming then).
    ctl_base: Option<PathBuf>,
    /// The follower listeners of streaming apps this node is a standby of.
    followers: std::sync::Mutex<HashMap<String, Follower>>,
    /// Apps whose WAL archive pass is running now.
    archiving: std::sync::Mutex<HashSet<String>>,
    archive_warned: std::sync::atomic::AtomicBool,
    /// Private database sockets of the apps this node runs: (app, name).
    db_links: std::sync::Mutex<HashMap<(String, String), tokio::task::JoinHandle<()>>>,
    /// Direct questions to primaries that went quiet ([`RPC_NODE`]), by peer.
    probes: std::sync::Mutex<HashMap<String, (Instant, Probe)>>,
}

/// One follower's listener ([`sock::bind_follower`]): every connection its
/// container makes becomes a stream to `target`, the primary of the moment.
struct Follower {
    target: Arc<std::sync::Mutex<Option<(String, u64)>>>,
    /// The epoch of a tunnel carrying WAL right now, and when bytes last came.
    live: Arc<std::sync::Mutex<Option<(u64, u64)>>>,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for Follower {
    fn drop(&mut self) {
        self.task.abort();
    }
}

/// Options for [`Apps::start`].
pub struct Options {
    /// Runs apps for the network (the `apps` role, needs docker).
    pub hosts: bool,
    /// Optional app count ceiling. Zero imposes no count limit.
    pub max_apps: usize,
    /// Optional reservation ceiling in MiB. Zero uses physical capacity.
    pub max_memory_mb: u32,
    /// Where this node keeps its app state (records, secrets, X25519 key).
    pub dir: Option<PathBuf>,
    /// The owner files (`<data_dir>/apps/owner`) of apps deployed from this
    /// machine: their secrets are handed to holders that lack them, and their
    /// images kept, while this node runs. A worker sets it; a CLI does not.
    pub owner_dir: Option<PathBuf>,
    /// Run only apps signed by these owner keys (hex ed25519); empty = anyone's.
    pub owners: Vec<String>,
    /// `[apps] egress_guard`, `require_egress_guard` and `max_disk_mb`.
    /// `None` reads the node's config file, so a caller that predates these
    /// settings still gets what the operator wrote.
    pub egress_guard: Option<bool>,
    pub require_egress_guard: Option<bool>,
    pub max_disk_mb: Option<u64>,
    /// `[apps] isolation` and `vm_runtime`; `None` reads the config file.
    pub isolation: Option<String>,
    pub vm_runtime: Option<String>,
    pub timing: Timing,
    /// To read images published as hosting sites.
    pub hosting: Option<Hosting>,
    pub dns: dns::Verifier,
    /// Capability ads, to find and dial other apps nodes and gateways. The
    /// apps topic has few subscribers, and gossipsub only carries a topic
    /// between peers that are connected and both subscribed.
    pub registry: Option<crate::capabilities::Registry>,
    /// Timeouts and caps for streamed requests (WebSockets, SSE).
    pub streams: stream::Limits,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            hosts: false,
            max_apps: 0,
            max_memory_mb: 0,
            dir: None,
            owner_dir: None,
            owners: Vec::new(),
            egress_guard: None,
            require_egress_guard: None,
            max_disk_mb: None,
            isolation: None,
            vm_runtime: None,
            timing: Timing::default(),
            hosting: None,
            dns: dns::Verifier::default(),
            registry: None,
            streams: stream::Limits::default(),
        }
    }
}

/// What the gateway API says about an app.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct AppInfo {
    pub app_id: String,
    pub name: String,
    pub owner: String,
    pub seq: u64,
    pub replicas: u8,
    pub holders: Vec<String>,
    pub primary: Option<String>,
    pub epoch: u64,
    pub healthy: bool,
    pub snapshot: Option<SnapRef>,
    pub domains: Vec<String>,
    pub path: String,
    /// Why the answering node last stopped this app itself (over its disk
    /// limit), when it holds a copy and did.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// Each holder: version, role, image loaded, secrets in hand, health.
    #[serde(default)]
    pub holder_states: Vec<HolderState>,
    /// How many copies could really run it, and how many nodes could hold it.
    #[serde(default)]
    pub redundancy: placement::Redundancy,
    /// What is wrong with its redundancy, worst first (empty: nothing).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<String>,
}

/// The apps service: one per node. Cheap to clone.
#[derive(Clone)]
pub struct Apps(Arc<Inner>);

fn load_x25519(dir: Option<&PathBuf>) -> crypto::KeyPair {
    let Some(dir) = dir else {
        return crypto::keypair();
    };
    let path = dir.join("x25519.key");
    if let Ok(h) = std::fs::read_to_string(&path)
        && let Ok(secret) = crypto::secret_from_hex(h.trim())
    {
        let public_hex = hex::encode(x25519_dalek::PublicKey::from(&secret).as_bytes());
        return crypto::KeyPair { secret, public_hex };
    }
    let kp = crypto::keypair();
    let _ = std::fs::create_dir_all(dir);
    let _ = write_private(&path, hex::encode(kp.secret.to_bytes()).as_bytes());
    kp
}

/// The view as this app sees it: nodes off its host allowlist do not exist
/// for its placement, primary election, snapshots or secrets.
fn scoped(rec: &AppRecord, view: &HashMap<String, NodeView>) -> HashMap<String, NodeView> {
    if rec.hosts.is_empty() {
        return view.clone();
    }
    view.iter()
        .filter(|(p, _)| rec.allows(p))
        .map(|(p, n)| (p.clone(), n.clone()))
        .collect()
}

/// Write a file only its owner can read.
pub fn write_private(path: &std::path::Path, bytes: &[u8]) -> std::io::Result<()> {
    let tmp = path.with_extension("tmp");
    {
        use std::io::Write;
        let mut o = std::fs::OpenOptions::new();
        o.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            o.mode(0o600);
        }
        let mut f = o.open(&tmp)?;
        f.write_all(bytes)?;
    }
    std::fs::rename(tmp, path)
}

/// Seal `secrets` for the holder whose X25519 key is `to_pub`: the
/// ciphertext of an [`AppsMsg::Seal`].
fn seal_for(my: &crypto::KeyPair, to_pub: &str, app_id: &str, secrets: &AppSecrets) -> Option<String> {
    let k = crypto::session_key(&my.secret, to_pub, &snapshot::seal_session(app_id, &secrets.hash())).ok()?;
    crypto::seal(&k, &secrets.to_bytes()).ok()
}

/// Open a sealed secrets message: `None` unless it opens with this node's
/// key and what is inside hashes to `secrets_hash`.
fn open_sealed(
    secret: &x25519_dalek::StaticSecret,
    app_id: &str,
    secrets_hash: &str,
    from_pub: &str,
    ct: &str,
) -> Option<AppSecrets> {
    let key = crypto::session_key(secret, from_pub, &snapshot::seal_session(app_id, secrets_hash)).ok()?;
    let plain = crypto::open(&key, ct).ok()?;
    let secrets = serde_json::from_slice::<AppSecrets>(&plain).ok()?;
    (secrets.hash() == secrets_hash).then_some(secrets)
}

/// The (record, secrets) of every owner file in `dir` whose record verifies
/// (`<name>.json`, and `<name>.machine.json` a `--move` left behind).
fn read_owner_files(dir: &std::path::Path) -> Vec<(AppRecord, Option<AppSecrets>)> {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for e in rd.flatten().take(1000) {
        let p = e.path();
        if p.extension().and_then(|x| x.to_str()) != Some("json") {
            continue;
        }
        let Ok(b) = std::fs::read(&p) else { continue };
        let Ok(st) = serde_json::from_slice::<deploy::OwnerState>(&b) else {
            continue;
        };
        if let Some(rec) = st.record.filter(|r| r.verify()) {
            out.push((rec, st.secrets));
        }
    }
    out
}

/// Holders other than `me` that announce they lack the current secrets and
/// are not ahead of this node's record (`seq`): who to seal to. A holder
/// still on an older version is included; it takes the seal once its record
/// catches up (the seal is checked against the newest record it knows).
fn holders_lacking(app_id: &str, seq: u64, me: &str, view: &HashMap<String, NodeView>) -> Vec<String> {
    let mut v: Vec<String> = view
        .iter()
        .filter(|(p, n)| *p != me && n.apps.get(app_id).is_some_and(|h| !h.has_secrets && h.seq <= seq))
        .map(|(p, _)| p.clone())
        .collect();
    v.sort();
    v
}

/// One holder of an app, for `apps status`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct HolderState {
    pub peer: String,
    pub seq: u64,
    pub role: AppRole,
    pub epoch: u64,
    /// Image of its version loaded.
    pub ready: bool,
    /// Has the secrets its record names (or the app needs none).
    pub has_secrets: bool,
    pub healthy: bool,
    /// On the record's current version.
    pub current: bool,
    /// A streaming app: this copy's WAL position (DIP 0047 phase 2).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wal: Option<WalPos>,
    /// A streaming standby: bytes of WAL the primary has that it has not
    /// replayed, and the replay delay, as the primary reports them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lag_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lag_ms: Option<u64>,
    /// A streaming standby: the primary waits for it to commit (`sync`,
    /// `quorum`), or not (`async`, `potential`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sync_state: Option<String>,
    /// The primary: its state directory failed the write probe at start (the
    /// user the app runs as cannot create files in it), and why.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state_error: Option<String>,
    /// The newest snapshot this copy holds, as `(epoch, n)`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snapshot: Option<(u64, u64)>,
    /// A standby: how many seconds of the app's state it lacks compared
    /// with the newest snapshot any live holder has (absent when it has that
    /// one). What a failover to this copy would lose, if it happened now.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub behind_secs: Option<u64>,
    /// A standby: why it could not take the newest snapshot, as it says.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snapshot_error: Option<String>,
}

/// What `apps status` says about standbys whose copy is far behind: a
/// failover to one of them would lose that much. Streaming standbys are
/// measured by their WAL lag instead.
fn behind_warnings(rec: &AppRecord, states: &[HolderState]) -> Vec<String> {
    if rec.state_path.is_none() || rec.streams() {
        return Vec::new();
    }
    let limit = placement::stale_lag(rec.snapshot_secs as u64);
    // Somebody has a snapshot, so a standby without one is missing it.
    let any = states.iter().any(|h| h.snapshot.is_some());
    states
        .iter()
        .filter(|h| h.role == AppRole::Standby)
        .filter_map(|h| match (h.snapshot, h.behind_secs) {
            (Some(_), Some(b)) if b > limit => Some((h, b)),
            (None, _) if any => Some((h, 0)),
            _ => None,
        })
        .map(|(h, b)| {
            let short = &h.peer[h.peer.len().saturating_sub(8)..];
            // What the standby itself says is wrong, when it says.
            let why = match &h.snapshot_error {
                Some(e) => format!("standby {short} cannot take snapshots: {e}"),
                None => format!("standby {short} is not receiving snapshots (check its disk space and its connection to the primary)"),
            };
            match h.snapshot {
                Some((e, n)) => format!(
                    "{why}; its newest snapshot ({e}/{n}) is {b} s older than the primary's, and a failover to it now would lose those writes"
                ),
                None => format!("{why}; it has no snapshot yet, and a failover to it now would start from nothing"),
            }
        })
        .collect()
}

/// A warning for each holder whose state directory failed the write probe:
/// the health route keeps answering while every write fails.
fn state_warnings(holders: &[HolderState]) -> Vec<String> {
    holders
        .iter()
        .filter_map(|h| {
            let why = h.state_error.as_ref()?;
            let short: String = h.peer.chars().rev().take(8).collect::<Vec<_>>().into_iter().rev().collect();
            Some(format!("on holder {short}: {why}"))
        })
        .collect()
}

fn holder_states(rec: &AppRecord, view: &HashMap<String, NodeView>) -> Vec<HolderState> {
    // The primary's own report of its standbys is the one to trust for lag.
    let standbys: Vec<placement::StandbyLag> = view
        .values()
        .filter_map(|n| n.apps.get(&rec.app_id))
        .filter(|a| a.role == AppRole::Primary)
        .max_by_key(|a| a.epoch)
        .and_then(|a| a.wal.as_ref())
        .map(|w| w.standbys.clone())
        .unwrap_or_default();
    let newest = placement::newest_snapshot(&rec.app_id, view).map(|(_, s)| s);
    placement::holders(&rec.app_id, view)
        .into_iter()
        .filter_map(|p| {
            let a = view.get(&p)?.apps.get(&rec.app_id)?;
            let behind = match (&newest, a.role) {
                // A lag is a difference between two snapshots: a copy with
                // none has no lag to state (it is reported as having none).
                (Some(n), AppRole::Standby) if a.snapshot.is_some() => {
                    Some(placement::behind_secs(a.snapshot.as_ref(), n)).filter(|b| *b > 0)
                }
                _ => None,
            };
            let lag = (a.role == AppRole::Standby)
                .then(|| {
                    let tag = placement::standby_tag(&p);
                    standbys.iter().find(|s| s.tag == tag).cloned()
                })
                .flatten();
            Some(HolderState {
                wal: a.wal.clone(),
                lag_bytes: lag.as_ref().map(|l| l.lag_bytes),
                lag_ms: lag.as_ref().and_then(|l| l.lag_ms),
                sync_state: lag.map(|l| l.sync_state),
                snapshot: a.snapshot.as_ref().map(|s| s.order()),
                behind_secs: behind,
                seq: a.seq,
                role: a.role,
                epoch: a.epoch,
                ready: a.ready,
                has_secrets: a.has_secrets || !rec.needs_secrets(),
                healthy: a.healthy,
                current: a.seq == rec.seq,
                state_error: a.state_error.clone(),
                snapshot_error: a.snapshot_error.clone(),
                peer: p,
            })
        })
        .collect()
}

/// Should a primary hand over for its health? Only one that passed a probe
/// since it started and has failed [`HEALTH_FAILOVER_PROBES`] in a row since:
/// an app that never comes up healthy (a broken version) fails the same way
/// on every holder, and moving it around would only add restores.
fn failover_due(was_healthy: bool, unhealthy: u32) -> bool {
    was_healthy && unhealthy >= HEALTH_FAILOVER_PROBES
}

/// Should the primary refuse requests (not-serving) instead of passing them
/// to its container? Only on the way to a handover: it was healthy, has now
/// failed [`FAIL_FAST_PROBES`] in a row, and a standby is ready. A lone copy
/// keeps trying its container, since nothing else could answer.
fn fail_fast(was_healthy: bool, unhealthy: u32, standby_ready: bool) -> bool {
    was_healthy && standby_ready && unhealthy >= FAIL_FAST_PROBES
}

/// A not-serving answer: the gateway tries the app's next holder, and the
/// visitor only ever sees it when none serves.
/// One connection from a container's socket (a follower's Postgres, or an app
/// reaching its database): a [`sock::PROTOCOL`] stream to the primary's
/// node, then bytes both ways. `live` notes the epoch and time whenever WAL
/// (any byte) arrives from the primary.
async fn tunnel_out(
    net: &Libp2pNetwork,
    peer: &str,
    hello: sock::Hello,
    unix: sock::Stream,
    live: Option<Arc<std::sync::Mutex<Option<(u64, u64)>>>>,
) -> Result<()> {
    let (app_id, epoch) = (hello.app_id.clone(), hello.epoch);
    use futures::AsyncWriteExt;
    let pid: c0mpute_net::PeerId = peer.parse().context("primary is not a peer id")?;
    let timeout = Duration::from_secs(20);
    net.reach(pid, timeout).await.context("could not reach the primary")?;
    let mut s = tokio::time::timeout(timeout, async {
        net.stream_control()
            .open_stream(pid, c0mpute_net::libp2p::StreamProtocol::new(sock::PROTOCOL))
            .await
            .map_err(|e| anyhow!("{e}"))
    })
    .await
    .context("timed out opening a tunnel to the primary")??;
    let mut line = serde_json::to_vec(&hello)?;
    line.push(b'\n');
    s.write_all(&line).await?;
    s.flush().await?;
    let reply = tokio::time::timeout(timeout, crate::desktop::read_line(&mut s, sock::MAX_HELLO))
        .await
        .context("the primary did not answer")??;
    if reply != "ok" {
        anyhow::bail!("the primary refused: {reply}");
    }
    let (down, up) = sock::pipe(s, unix, |_| {
        if let Some(live) = &live
            && let Ok(mut l) = live.lock()
        {
            *l = Some((epoch, now_secs()));
        }
    })
    .await;
    debug!(app = %app_id, %peer, down, up, "apps: follower tunnel closed");
    Ok(())
}

fn not_serving(msg: &str) -> proxy::HttpResp {
    proxy::HttpResp {
        status: 503,
        headers: vec![
            ("retry-after".into(), "10".into()),
            (proxy::NOT_SERVING.into(), "1".into()),
        ],
        body: msg.as_bytes().to_vec(),
    }
}

/// Where a gateway sends a request for a stateful app, and the epoch fence it
/// sends along: the primary its view names first, then the app's other
/// holders, except any still claiming primary at a lower epoch. Only a node
/// running the app as primary at `min_epoch` or later serves a request (any
/// other answers not-serving without touching the app), so trying the rest
/// is safe, and it reaches a standby promoted since this view was gossiped.
fn stateful_order(app_id: &str, primary: Option<&str>, view: &HashMap<String, NodeView>) -> (Vec<String>, u64) {
    let held: Vec<(&String, &HeldApp)> = view
        .iter()
        .filter_map(|(p, n)| n.apps.get(app_id).map(|a| (p, a)))
        .collect();
    let min_epoch = held
        .iter()
        .filter(|(_, a)| a.role == AppRole::Primary)
        .map(|(_, a)| a.epoch)
        .max()
        .unwrap_or(0);
    let mut rest: Vec<&String> = held
        .iter()
        .filter(|(p, a)| Some(p.as_str()) != primary && !(a.role == AppRole::Primary && a.epoch < min_epoch))
        .map(|(p, _)| *p)
        .collect();
    rest.sort();
    let order = primary
        .map(str::to_string)
        .into_iter()
        .chain(rest.into_iter().cloned())
        .collect();
    (order, min_epoch)
}

/// Is there a live holder other than `me` that could run version `seq` now:
/// image loaded, secrets in hand (or none needed), and announcing ready (a
/// holder cooling off after its own hand-over does not)?
fn standby_can_take_over(app_id: &str, seq: u64, needs_secrets: bool, me: &str, view: &HashMap<String, NodeView>) -> bool {
    view.iter().any(|(p, n)| {
        p != me
            && n.apps
                .get(app_id)
                .is_some_and(|a| a.seq == seq && a.ready && (a.has_secrets || !needs_secrets))
    })
}

/// Written every supervision tick: when this node last ran its apps.
const ALIVE_FILE: &str = "apps.alive";

/// Did this node's apps run (tick) within the node TTL? Then the network
/// still counts its primary claims, and a restarted worker keeps them.
fn resume_fresh(alive: Option<&str>, now: u64, ttl: Duration) -> bool {
    alive
        .and_then(|s| s.trim().parse::<u64>().ok())
        .is_some_and(|t| t <= now && now - t < ttl.as_secs())
}

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

impl Apps {
    /// Subscribe to [`TOPIC`], register the RPCs and start the loops.
    pub async fn start(net: Arc<Libp2pNetwork>, store: ChunkStore, opts: Options) -> Result<Self> {
        let x25519 = load_x25519(opts.dir.as_ref());
        let state_path = opts.dir.as_ref().map(|d| d.join("apps.json"));
        let persisted: Persisted = state_path
            .as_ref()
            .and_then(|p| std::fs::read(p).ok())
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default();
        let me = net.peer_id().to_base58();
        let mut local = persisted.local;
        // Resume as primary only straight after a re-exec (an update, a
        // restart): the last tick was within the node TTL, so the network
        // still counts this node's claim and nobody took over. Its running
        // containers are then adopted ([`Self::sweep_orphans`]) instead of
        // killed: every release used to stop every app on every node, and an
        // app whose image or secrets could not be fetched again stayed down.
        // Otherwise the network may have moved on: a node that is still the
        // best choice is re-elected after warmup.
        let alive_path = opts.dir.as_ref().map(|d| d.join(ALIVE_FILE));
        let fresh = resume_fresh(
            alive_path.as_ref().and_then(|p| std::fs::read_to_string(p).ok()).as_deref(),
            now_secs(),
            opts.timing.node_ttl,
        );
        for l in local.values_mut() {
            if !(fresh && l.role == AppRole::Primary && l.running_seq.is_some()) {
                l.role = AppRole::Standby;
                l.running_seq = None;
            }
        }
        let records = persisted
            .records
            .into_iter()
            .filter(|(_, r)| r.verify())
            .collect();
        // Settings the caller did not pass come from the node's config file.
        let all_passed = opts.egress_guard.is_some()
            && opts.require_egress_guard.is_some()
            && opts.max_disk_mb.is_some()
            && opts.isolation.is_some()
            && opts.vm_runtime.is_some();
        let file = match all_passed {
            true => crate::config::AppsConfig::default(),
            _ if !opts.hosts => crate::config::AppsConfig::default(),
            _ => crate::config::Config::load_raw(&crate::config::default_config_path()).unwrap_or_default().apps,
        };
        let require_egress_guard = opts.require_egress_guard.unwrap_or(file.require_egress_guard);
        let egress_guard = opts.egress_guard.unwrap_or(file.egress_guard) || require_egress_guard;
        let max_disk_mb = opts.max_disk_mb.unwrap_or(file.max_disk_mb);
        let isolation_raw = opts.isolation.unwrap_or(file.isolation);
        let (isolation, understood) = runtime::Isolation::parse(&isolation_raw);
        let vm_runtime = opts.vm_runtime.unwrap_or(file.vm_runtime);
        let hosts = opts.hosts;
        if hosts && !understood {
            warn!("apps: [apps] isolation = {isolation_raw:?} is not auto, vm or container; read as \"vm\" (apps run only in a VM)");
        }
        if hosts {
            let vm = runtime::pick_vm_runtime(&runtime::docker_runtimes().await, &vm_runtime);
            match runtime::runtime_for(isolation, vm.as_deref()) {
                Ok(Some(rt)) => info!("apps: isolation {}: each app runs in its own VM (docker runtime {rt})", isolation.as_str()),
                Ok(None) if isolation == runtime::Isolation::Container => {
                    info!("apps: isolation container: apps share this host's kernel ([apps] isolation)")
                }
                Ok(None) => info!("{NO_VM_RUNTIME_NOTE}"),
                Err(e) => warn!("apps: {e}"),
            }
        }
        // The guard is iptables rules, which only root can add. A non-root
        // worker runs apps only while root keeps the guard in place for it
        // and attests that (the c0mpute-apps-guard service, see `guard`).
        let guard_attested = hosts && require_egress_guard && !crate::container_run::is_root();
        let guard_down = guard_attested && !runtime::ensure_guarded_network().await;
        if guard_down {
            warn!(
                "apps: [apps] require_egress_guard is set and this worker is not root, so it runs apps only behind the egress guard root installs and attests; none is attested now, so it runs no apps until one is. To fix: {}",
                guard::FIX_HINT
            );
        }
        if hosts && opts.owners.is_empty() {
            warn!("apps: [apps] owners is empty, so this node runs containers for any owner on the network; list owner keys there to run only theirs");
        }
        // Known already at start for a guard turned off; a worker with it on
        // finds out when docker and iptables (or, non-root, the
        // attestation) are asked.
        let open_egress = hosts && !egress_guard;
        if open_egress {
            warn!("{OPEN_EGRESS_WARNING}");
        }
        let a = Apps(Arc::new(Inner {
            net: net.clone(),
            store,
            me,
            hosts,
            max_apps: opts.max_apps,
            max_memory_mb: opts.max_memory_mb,
            owners: opts.owners,
            egress_guard,
            require_egress_guard,
            guard_attested,
            guard_down: std::sync::atomic::AtomicBool::new(guard_down),
            guard_checked: std::sync::Mutex::new(Some(Instant::now())),
            max_disk_bytes: max_disk_mb.saturating_mul(1 << 20),
            isolation,
            vm_runtime,
            rates: usage::Rates::from_config(&file.price_cpu_hour, &file.price_ram_gib_hour, &file.price_disk_gib_month, &file.price_egress_gib),
            meter: Default::default(),
            book: Default::default(),
            warned_open_egress: std::sync::atomic::AtomicBool::new(open_egress),
            timing: opts.timing,
            x25519,
            hosting: opts.hosting,
            dns: opts.dns,
            records: RwLock::new(records),
            nodes: RwLock::new(HashMap::new()),
            retry_wake: Arc::default(),
            local: RwLock::new(if hosts { local } else { HashMap::new() }),
            owned: RwLock::new(persisted.owned),
            owner_dir: opts.owner_dir,
            owner_files: RwLock::new(HashMap::new()),
            owner_checked: std::sync::Mutex::new(None),
            seeded: Default::default(),
            alive_path,
            sealed_to: RwLock::new(HashMap::new()),
            released: RwLock::new(HashMap::new()),
            state_path,
            started: Instant::now(),
            stopped: std::sync::atomic::AtomicBool::new(false),
            turn: std::sync::atomic::AtomicUsize::new(0),
            stream_limits: opts.streams.clone(),
            streams: std::sync::atomic::AtomicBool::new(false),
            held_streams: stream::Held::default(),
            gate: stream::Gate::default(),
            ctl_base: opts.dir.clone(),
            followers: std::sync::Mutex::new(HashMap::new()),
            db_links: std::sync::Mutex::new(HashMap::new()),
            archiving: std::sync::Mutex::new(HashSet::new()),
            archive_warned: std::sync::atomic::AtomicBool::new(false),
            probes: Default::default(),
        }));
        net.subscribe(TOPIC)
            .await
            .context("subscribe to apps topic")?;
        net.register_rpc(RPC_HTTP, Arc::new(HttpHandler(a.clone())));
        net.register_rpc(RPC_LOGS, Arc::new(LogsHandler(a.clone())));
        net.register_rpc(RPC_RECORD, Arc::new(RecordHandler(a.clone())));
        net.register_rpc(RPC_SEAL, Arc::new(SealHandler(a.clone())));
        net.register_rpc(RPC_NODE, Arc::new(NodeHandler(a.clone())));
        if hosts && opts.streams.enabled {
            a.spawn_stream_server();
        }
        a.spawn_gossip_reader();
        a.spawn_announcer();
        a.spawn_supervisor();
        if hosts && a.0.ctl_base.is_some() {
            a.spawn_tunnels();
        }
        if let Some(reg) = opts.registry {
            a.spawn_linker(reg);
        }
        Ok(a)
    }

    pub fn peer_id(&self) -> &str {
        &self.0.me
    }

    /// Stop announcing and supervising (the node is leaving). Its claims
    /// lapse once the network's node TTL passes. Containers are left as they
    /// are; a node that starts again sweeps them.
    pub fn stop(&self) {
        self.0
            .stopped
            .store(true, std::sync::atomic::Ordering::Relaxed);
    }

    fn is_stopped(&self) -> bool {
        self.0.stopped.load(std::sync::atomic::Ordering::Relaxed)
    }

    /// What this node says about an app it holds.
    pub async fn held(&self, app_id: &str) -> Option<HeldApp> {
        self.0.local.read().await.get(app_id).map(|l| l.held())
    }

    pub fn x25519_public(&self) -> &str {
        &self.0.x25519.public_hex
    }

    async fn persist(&self) {
        let Some(path) = &self.0.state_path else {
            return;
        };
        let p = Persisted {
            records: self.0.records.read().await.clone(),
            local: self.0.local.read().await.clone(),
            owned: self.0.owned.read().await.clone(),
        };
        if let Ok(b) = serde_json::to_vec(&p) {
            if let Some(d) = path.parent() {
                let _ = std::fs::create_dir_all(d);
            }
            let _ = write_private(path, &b);
        }
    }

    // ── gossip ───────────────────────────────────────────────────────────

    async fn publish(&self, msg: &AppsMsg) {
        if let Ok(bytes) = serde_json::to_vec(msg)
            && let Err(e) = self.0.net.publish(TOPIC, bytes).await
        {
            debug!(err = %e, "apps: publish (mesh forming?)");
        }
    }

    /// Accept a record if it verifies and is newer. Returns true on change.
    pub async fn apply_record(&self, rec: AppRecord) -> bool {
        if !rec.verify() {
            return false;
        }
        let mut records = self.0.records.write().await;
        match records.get(&rec.app_id) {
            Some(old) if old.seq >= rec.seq => false,
            _ => {
                records.insert(rec.app_id.clone(), rec);
                true
            }
        }
    }

    /// Publish a record (owner side, or the gateway API) and keep it.
    pub async fn publish_record(&self, rec: AppRecord) -> Result<()> {
        if !rec.verify() {
            return Err(anyhow!("record does not verify"));
        }
        self.apply_record(rec.clone()).await;
        self.publish(&AppsMsg::Record { record: rec }).await;
        self.persist().await;
        Ok(())
    }

    /// Owner side: hand these secrets to the app's holders as they appear.
    pub async fn own_secrets(&self, app_id: &str, secrets: AppSecrets) {
        self.0
            .owned
            .write()
            .await
            .insert(app_id.to_string(), secrets);
    }

    fn spawn_gossip_reader(&self) {
        let a = self.clone();
        let mut rx = self.0.net.messages();
        tokio::spawn(async move {
            loop {
                let msg: GossipMessage = match rx.recv().await {
                    Ok(m) => m,
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(_) => return,
                };
                if msg.topic != TOPIC {
                    continue;
                }
                let Some(source) = msg.source else { continue };
                let Ok(m) = serde_json::from_slice::<AppsMsg>(&msg.data) else {
                    continue;
                };
                a.handle_msg(source, m).await;
            }
        });
    }

    async fn handle_msg(&self, source: c0mpute_net::PeerId, m: AppsMsg) {
        let src = source.to_base58();
        match m {
            AppsMsg::Record { record } => {
                if self.apply_record(record).await {
                    debug!(from = %src, "apps: new record");
                }
            }
            AppsMsg::Node {
                x25519,
                free_mb,
                hosts,
                apps,
                addrs,
                owners,
                streams,
                no_state_room,
            } => {
                if !crate::handoff::valid_pubkey(&x25519) {
                    return;
                }
                for a in addrs.iter().take(8) {
                    if let Ok(ma) = a.parse::<c0mpute_net::Multiaddr>() {
                        self.0.net.add_peer_address(source, ma).await;
                    }
                }
                let view = NodeView {
                    free_mb,
                    x25519,
                    apps: apps
                        .into_iter()
                        .take(APPS_PER_MESSAGE)
                        .map(|h| (h.app_id.clone(), h))
                        .collect(),
                    hosts,
                    owners: owners.into_iter().take(64).collect(),
                    streams,
                    no_state_room,
                };
                self.0
                    .nodes
                    .write()
                    .await
                    .insert(src, (view, Instant::now()));
            }
            AppsMsg::Usage { reports } => {
                let now = now_secs();
                let mut book = self.0.book.lock().expect("book");
                for r in reports.into_iter().take(usage::REPORTS_PER_MESSAGE) {
                    book.apply(&src, r, now);
                }
            }
            AppsMsg::Seal {
                app_id,
                secrets_hash,
                to,
                from_pub,
                ct,
            } => {
                if to != self.0.me {
                    return;
                }
                self.open_seal(&src, &app_id, &secrets_hash, &from_pub, &ct)
                    .await;
            }
        }
    }

    /// Take sealed secrets for an app this node holds. True when they were
    /// new here.
    ///
    /// Any sender is accepted: what is opened must hash to the record's
    /// `secrets_hash`, which the owner signed, and the hash covers the random
    /// (or identity-derived) 32-byte app key, so only someone who already has
    /// the secrets can produce bytes that match. Restricting senders to the
    /// owner's CLI and current holders is what left an app down when the CLI
    /// had exited and its one holder had lost them: the owner's own worker,
    /// a former holder or a holder seen late could not hand them over.
    async fn open_seal(&self, src: &str, app_id: &str, secrets_hash: &str, from_pub: &str, ct: &str) -> bool {
        let Some(rec) = self.0.records.read().await.get(app_id).cloned() else {
            return false;
        };
        if rec.secrets_hash.as_deref() != Some(secrets_hash) {
            return false;
        }
        let already = self
            .0
            .local
            .read()
            .await
            .get(app_id)
            .map(|l| l.secrets.as_ref().is_some_and(|s| s.hash() == secrets_hash));
        // Not held here, or held with these very secrets: nothing to open.
        if already != Some(false) {
            return false;
        }
        let Some(secrets) = open_sealed(&self.0.x25519.secret, app_id, secrets_hash, from_pub, ct) else {
            return false;
        };
        let mut local = self.0.local.write().await;
        let took = match local.get_mut(app_id) {
            Some(l) if !l.secrets.as_ref().is_some_and(|s| s.hash() == secrets_hash) => {
                l.secrets = Some(secrets);
                info!(app = %app_id, from = %src, "apps: secrets received");
                true
            }
            _ => false,
        };
        drop(local);
        if took {
            self.persist().await;
            self.announce().await;
        }
        took
    }

    fn spawn_announcer(&self) {
        let a = self.clone();
        tokio::spawn(async move {
            let mut last_records = Instant::now() - a.0.timing.records_every;
            loop {
                if a.is_stopped() {
                    return;
                }
                a.announce().await;
                if last_records.elapsed() >= a.0.timing.records_every {
                    last_records = Instant::now();
                    a.regossip_records().await;
                }
                tokio::time::sleep(a.0.timing.announce_every).await;
            }
        });
    }

    fn capacity(&self) -> capacity::Capacity {
        let mut system = sysinfo::System::new();
        if self.0.hosts {
            system.refresh_memory();
        }
        let mut total = system.total_memory();
        let mut available = system.available_memory();
        if total != 0 && let Some(limits) = system.cgroup_limits() {
            total = total.min(limits.total_memory);
            available = available.min(limits.free_memory);
        }
        capacity::Capacity {
            total_mb: total >> 20,
            available_mb: available >> 20,
            max_apps: self.0.max_apps,
            max_memory_mb: self.0.max_memory_mb,
        }
    }

    async fn my_view(&self) -> NodeView {
        let capacity = self.capacity();
        let local = self.0.local.read().await;
        let guard_down = self.guard_down();
        NodeView {
            free_mb: capacity.free_mb(local.values().map(|l| l.rec.memory_mb)),
            x25519: self.0.x25519.public_hex.clone(),
            apps: local
                .iter()
                .map(|(k, l)| {
                    let mut held = l.held();
                    // Without the guard this node must not be elected.
                    if guard_down {
                        held.ready = false;
                    }
                    (k.clone(), held)
                })
                .collect(),
            // Without the guard, no new copies are placed here.
            hosts: self.0.hosts && !guard_down,
            owners: self.0.owners.clone(),
            streams: self.0.streams.load(std::sync::atomic::Ordering::Relaxed),
            // One snapshot piece would be refused: say so, so that no new
            // stateful app counts on a standby that can hold no state.
            no_state_room: self.0.hosts && !self.0.store.has_room(snapshot::PIECE_BYTES as u64),
        }
    }

    /// This node's announcement, as gossiped and as answered on [`RPC_NODE`].
    async fn node_msg(&self, view: NodeView) -> AppsMsg {
        let addrs = self
            .0
            .net
            .advertised_addrs()
            .await
            .into_iter()
            .take(8)
            .map(|a| a.to_string())
            .collect();
        AppsMsg::Node {
            x25519: view.x25519,
            free_mb: view.free_mb,
            hosts: view.hosts,
            apps: view.apps.into_values().take(APPS_PER_MESSAGE).collect(),
            addrs,
            owners: view.owners,
            streams: view.streams,
            no_state_room: view.no_state_room,
        }
    }

    /// Announce this node (and count itself in its own view).
    pub async fn announce(&self) {
        let view = self.my_view().await;
        self.0
            .nodes
            .write()
            .await
            .insert(self.0.me.clone(), (view.clone(), Instant::now()));
        let msg = self.node_msg(view).await;
        self.publish(&msg).await;
    }

    /// A node that claimed `app_id` as primary, stopped announcing longer
    /// than the TTL ago, and is not forgotten yet (four TTLs): the highest
    /// epoch among them.
    async fn lapsed_primary(&self, app_id: &str) -> Option<String> {
        let ttl = self.0.timing.node_ttl;
        self.0
            .nodes
            .read()
            .await
            .iter()
            .filter(|(p, (_, at))| **p != self.0.me && at.elapsed() >= ttl && at.elapsed() < ttl * 4)
            .filter_map(|(p, (n, _))| n.apps.get(app_id).filter(|a| a.role == AppRole::Primary).map(|a| (a.epoch, p.clone())))
            .max()
            .map(|(_, p)| p)
    }

    /// Every node still remembered (heard within four TTLs), quiet ones
    /// included: what a standby consults before it promotes itself.
    async fn remembered_view(&self) -> HashMap<String, NodeView> {
        let ttl = self.0.timing.node_ttl;
        self.0
            .nodes
            .read()
            .await
            .iter()
            .filter(|(_, (_, at))| at.elapsed() < ttl * 4)
            .map(|(p, (n, _))| (p.clone(), n.clone()))
            .collect()
    }

    /// The last answer of `peer` to a direct question, asking (again) when
    /// there is none recent. Gossip is the heartbeat, and gossip links drop
    /// under load: on 2026-12-20 a standby lost a healthy primary's
    /// announcements for one TTL, promoted itself on an hour-old snapshot,
    /// and the primary stepped down to it (#896). A reachable primary is
    /// now asked before anyone takes its app.
    fn probe(&self, peer: &str) -> Probe {
        let ttl = self.0.timing.node_ttl;
        let mut probes = self.0.probes.lock().expect("probes");
        probes.retain(|_, (at, _)| at.elapsed() < ttl * 4);
        if let Some((at, state)) = probes.get(peer)
            && at.elapsed() < ttl
        {
            return *state;
        }
        probes.insert(peer.to_string(), (Instant::now(), Probe::Pending));
        drop(probes);
        let (a, peer) = (self.clone(), peer.to_string());
        tokio::spawn(async move {
            let wait = a.0.timing.fetch_timeout.min(Duration::from_secs(8));
            let asked = async {
                let pid: c0mpute_net::PeerId = peer.parse().ok()?;
                tokio::time::timeout(wait, async {
                    a.0.net.reach(pid, wait).await.ok()?;
                    a.0.net.rpc(pid, RPC_NODE, Vec::new()).await.ok()
                })
                .await
                .ok()
                .flatten()
                .and_then(|b| serde_json::from_slice::<AppsMsg>(&b).ok())
                .filter(|m| matches!(m, AppsMsg::Node { .. }))
                .map(|m| (pid, m))
            }
            .await;
            let state = match asked {
                Some((pid, msg)) => {
                    // Its answer is its announcement: it is live again in
                    // this node's view, with whatever role it now reports.
                    a.handle_msg(pid, msg).await;
                    info!(%peer, "apps: a primary that went quiet on gossip answered directly; not taking its apps over");
                    Probe::Alive
                }
                None => Probe::Gone,
            };
            a.0.probes.lock().expect("probes").insert(peer, (Instant::now(), state));
        });
        Probe::Pending
    }

    /// Elected with no live primary: is promoting now premature? True while
    /// the last primary may still be running (it went quiet, and has not
    /// yet failed to answer a direct question), and while a snapshot newer
    /// than this node's by more than [`placement::stale_lag`] was announced
    /// by a node still remembered (this node keeps trying to fetch it, from
    /// that node and every other holder). Bounded: a quiet node is
    /// forgotten after four TTLs, and then the best copy left is promoted,
    /// as before, with a warning that says what it lacks.
    async fn promotion_premature(&self, rec: &AppRecord) -> bool {
        let id = &rec.app_id;
        if let Some(peer) = self.lapsed_primary(id).await {
            let last = self.probe(&peer);
            if promotion_blocked_by(true, Some(last)) {
                debug!(app = %id, primary = %peer, ?last, "apps: the primary went quiet; asking it directly before taking over");
                return true;
            }
        }
        // A streaming database is elected by WAL position, which has its own
        // guards ([`placement::elect_by_wal`], [`Local::can_promote`]).
        if rec.state_path.is_none() || rec.streams() {
            return false;
        }
        let (mine, prev_hosts) = match self.0.local.read().await.get(id) {
            Some(l) => (l.snapshot.clone(), l.prev_hosts.clone()),
            None => return false,
        };
        // Holders on the host list, and for a while those the owner has just
        // taken off it: the app's state may still be on one of them only.
        let now = now_secs();
        let remembered: HashMap<String, NodeView> = self
            .remembered_view()
            .await
            .into_iter()
            .filter(|(p, _)| rec.allows(p) || former_host(prev_hosts.as_ref(), p, now))
            .collect();
        let newest = placement::newest_snapshot(id, &remembered).filter(|(p, _)| *p != self.0.me);
        let behind = newest
            .as_ref()
            .map(|(_, s)| placement::behind_secs(mine.as_ref(), s))
            .unwrap_or(0);
        // A holder leaving the list is alive and waiting to hand its state
        // over: take all of it. Otherwise up to the usual lag is accepted.
        let leaving = newest.as_ref().is_some_and(|(p, _)| !rec.allows(p));
        let wait = behind > if leaving { 0 } else { placement::stale_lag(rec.snapshot_secs as u64) };
        let known = newest.is_some();
        let missed = if wait { newest.map(|(_, s)| s) } else { None };
        let first = {
            let mut local = self.0.local.write().await;
            let Some(l) = local.get_mut(id) else { return false };
            let first = wait && l.missed.is_none();
            if wait {
                l.missed = missed.clone();
            } else if known {
                // Caught up (or close enough) with what is still announced.
                l.missed = None;
            }
            first
        };
        if let Some(s) = &missed {
            if first {
                warn!(app = %id, have = ?mine.as_ref().map(|m| m.order()), newest = ?s.order(), behind_secs = behind,
                    "apps: elected, but this copy is behind the last snapshot announced; trying to fetch it before taking over");
            }
            self.maybe_fetch_snapshot(rec, &remembered).await;
        }
        wait
    }

    /// This node holds an app whose owner took it off the host list. True
    /// while it should keep its copy: it used to drop the app at once, state
    /// and snapshots included, so when it was the primary and the holders on
    /// the new list had not fetched its newest snapshot, the app came back
    /// empty on one of them (#896, 2026-12-22). Now a primary takes one last
    /// snapshot, stops serving, and keeps the copy (announced as a standby)
    /// until a holder on the list has a snapshot at least as new, or
    /// [`HANDOVER_MAX_SECS`] pass.
    async fn leaving_keeps_copy(&self, rec: &AppRecord, view: &HashMap<String, NodeView>) -> bool {
        let id = &rec.app_id;
        if rec.state_path.is_none() {
            return false;
        }
        let (role, running, busy, mine, since, final_snap) = {
            let mut local = self.0.local.write().await;
            let Some(l) = local.get_mut(id) else { return false };
            let since = *l.leaving.get_or_insert_with(Instant::now);
            (l.role, l.running_seq.is_some() && l.host_port.is_some(), l.busy, l.snapshot.clone(), since, l.final_snap)
        };
        if since.elapsed() >= Duration::from_secs(HANDOVER_MAX_SECS) {
            warn!(app = %id, "apps: taken off the app's host list and no holder on it took this copy's snapshot in time; letting go anyway");
            return false;
        }
        if busy {
            return true;
        }
        if role == AppRole::Primary && running {
            if !final_snap {
                if let Some(l) = self.0.local.write().await.get_mut(id) {
                    l.final_snap = true;
                }
                info!(app = %id, "apps: taken off the app's host list; taking a last snapshot before handing over");
                self.spawn_snapshot(id.clone());
                return true;
            }
            info!(app = %id, snapshot = ?mine.as_ref().map(|s| s.order()), "apps: taken off the app's host list; stopped serving, keeping the copy until a holder on the list has its snapshot");
            if let Some(l) = self.0.local.write().await.get_mut(id) {
                l.role = AppRole::Standby;
                l.running_seq = None;
                l.host_port = None;
                l.healthy = false;
                l.volume_epoch = None;
            }
            self.stop_listener(id);
            self.stop_db_links(id, &[]);
            let _ = runtime::remove(id).await;
            self.persist().await;
            self.announce().await;
            return true;
        }
        if role == AppRole::Primary {
            // Not running: nothing newer here than the snapshot.
            if let Some(l) = self.0.local.write().await.get_mut(id) {
                l.role = AppRole::Standby;
            }
        }
        let Some(mine) = mine else {
            return false;
        };
        !handover_done(id, &self.0.me, &mine, |p| rec.allows(p), view)
    }

    /// A higher epoch claims the app while this node runs it. True when this
    /// node keeps it instead of stepping down ([`placement::contests`]): it
    /// re-claims one epoch above, and the claimant stops by the epoch rule.
    async fn contest(&self, rec: &AppRecord, peer: &str, epoch: u64, view: &HashMap<String, NodeView>) -> bool {
        let Some(other) = view.get(peer).and_then(|n| n.apps.get(&rec.app_id)) else {
            return false;
        };
        let max_tenure = (self.0.timing.node_ttl * CONTEST_TENURE_TTLS).as_secs();
        let kept = {
            let mut local = self.0.local.write().await;
            let Some(l) = local.get_mut(&rec.app_id) else { return false };
            let running_healthy = l.role == AppRole::Primary
                && l.running_seq == Some(rec.seq)
                && l.host_port.is_some()
                && l.healthy
                && l.was_healthy;
            if !placement::contests(&l.held(), running_healthy, rec.streams(), other, max_tenure) {
                return false;
            }
            warn!(
                app = %rec.app_id, claimant = %peer, their_epoch = epoch, my_epoch = l.epoch,
                mine = ?l.snapshot.as_ref().map(|s| s.order()),
                theirs = ?other.base.as_ref().or(other.snapshot.as_ref()).map(|s| s.order()),
                "apps: another node claimed this app from an older snapshot while it runs healthy here; keeping it and claiming the next epoch"
            );
            l.epoch = epoch.saturating_add(1);
            l.volume_epoch = Some(l.epoch);
            true
        };
        if kept {
            self.persist().await;
            self.announce().await;
        }
        kept
    }

    /// Re-gossip the records of apps this node holds or owns, so newcomers
    /// learn them without the owner.
    pub async fn regossip_records(&self) {
        let mut ids: HashSet<String> = self.0.local.read().await.keys().cloned().collect();
        ids.extend(self.0.owned.read().await.keys().cloned());
        let records = self.0.records.read().await;
        for id in ids {
            if let Some(r) = records.get(&id) {
                self.publish(&AppsMsg::Record { record: r.clone() }).await;
            }
        }
    }

    /// Live nodes (heard within the TTL), this one included.
    pub async fn live_view(&self) -> HashMap<String, NodeView> {
        let ttl = self.0.timing.node_ttl;
        let mut nodes = self.0.nodes.write().await;
        nodes.retain(|_, (_, at)| at.elapsed() < ttl * 4);
        let mut v: HashMap<String, NodeView> = nodes
            .iter()
            .filter(|(_, (_, at))| at.elapsed() < ttl)
            .map(|(p, (n, _))| (p.clone(), n.clone()))
            .collect();
        drop(nodes);
        v.insert(self.0.me.clone(), self.my_view().await);
        v
    }

    /// Keep connections to the other apps nodes (and a few gateways), found
    /// through their capability ads, so the apps gossip reaches them.
    fn spawn_linker(&self, registry: crate::capabilities::Registry) {
        let a = self.clone();
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(10)).await;
                if a.is_stopped() {
                    return;
                }
                let mut peers: Vec<c0mpute_net::PeerId> = registry
                    .find_with_tag(ROLE_TAG)
                    .await
                    .into_iter()
                    .map(|(p, _)| p)
                    .take(16)
                    .collect();
                peers.extend(
                    registry
                        .find_with_tag("c0mpute:role:gateway")
                        .await
                        .into_iter()
                        .map(|(p, _)| p)
                        .take(8),
                );
                for p in peers {
                    if p == a.0.net.peer_id() || a.0.net.is_connected(p).await {
                        continue;
                    }
                    if tokio::time::timeout(Duration::from_secs(10), a.0.net.connect(p))
                        .await
                        .is_ok()
                    {
                        debug!(peer = %p, "apps: linked");
                    }
                }
                tokio::time::sleep(Duration::from_secs(20)).await;
            }
        });
    }

    // ── supervision ──────────────────────────────────────────────────────

    fn spawn_supervisor(&self) {
        let a = self.clone();
        tokio::spawn(async move {
            if a.0.hosts {
                a.sweep_orphans().await;
            }
            let mut next = Instant::now() + a.0.timing.tick;
            loop {
                tokio::select! {
                    biased;
                    _ = tokio::time::sleep_until(next.into()) => {
                        if a.is_stopped() { return; }
                        a.tick().await;
                        next = Instant::now() + a.0.timing.tick;
                    }
                    _ = a.0.retry_wake.notified() => {
                        if a.is_stopped() { return; }
                        a.retry_due().await;
                    }
                }
            }
        });
    }

    /// Remove app containers this node no longer holds (after a crash), and
    /// adopt the ones it ran as primary right before a quick re-exec (see
    /// [`Self::start`]): same container, same port, no outage.
    async fn sweep_orphans(&self) {
        let adoptable: HashMap<String, (u16, u64)> = self
            .0
            .local
            .read()
            .await
            .iter()
            .filter(|(_, l)| l.role == AppRole::Primary)
            .filter_map(|(id, l)| l.running_seq.map(|s| (id.clone(), (l.rec.port, s))))
            .collect();
        let labelled: HashSet<String> = runtime::labelled().await.into_iter().collect();
        for id in &labelled {
            let adopted = match adoptable.get(id) {
                Some((port, seq)) if runtime::running(id).await => match runtime::host_port(id, *port).await {
                    Ok(host_port) => {
                        self.recover_snapshot_pause(id).await;
                        // Nothing of this process has paused anything yet: a
                        // container still paused now was left that way by a
                        // previous process (0.3.201 to 0.3.203 wrote no
                        // marker to recover from), and nobody else will
                        // resume it.
                        if runtime::paused(id).await.unwrap_or(false) {
                            match runtime::unpause(id).await {
                                Ok(()) => warn!(app = %id, "apps: adopted a container that was left paused; resumed it (a manual docker pause of an app container is undone the same way)"),
                                Err(e) => warn!(app = %id, err = %e, "apps: adopted a container that was left paused and could not resume it"),
                            }
                        }
                        let image = self.0.local.read().await.get(id).map(|l| l.rec.image_ref().to_string());
                        let image_here = match image {
                            Some(i) => runtime::image_present(&i).await,
                            None => false,
                        };
                        let mut local = self.0.local.write().await;
                        if let Some(l) = local.get_mut(id) {
                            l.host_port = Some(host_port);
                            // A running container can still be paused or warming.
                            l.started_at = Some(Instant::now());
                            l.healthy = false;
                            l.was_healthy = false;
                            // The image is loaded (a container runs on it);
                            // fetching it again would leave the app
                            // unsupervised until that finished.
                            if image_here && *seq == l.rec.seq {
                                l.ready_seq = Some(l.rec.seq);
                            }
                            // State saved by a version that did not record it:
                            // a lower bound, counted from now.
                            if l.primary_since.is_none() {
                                l.primary_since = Some(now_secs());
                            }
                            info!(app = %id, epoch = l.epoch, port = host_port, "apps: adopted the running container after a restart");
                        }
                        true
                    }
                    Err(_) => false,
                },
                _ => false,
            };
            if !adopted {
                // Not held, or held but this process cannot vouch for it:
                // stop it until the network says this node is primary again.
                let _ = runtime::remove(id).await;
            }
        }
        // A claim with no container behind it is dropped.
        let mut local = self.0.local.write().await;
        for (id, l) in local.iter_mut() {
            if l.role == AppRole::Primary && l.host_port.is_none() {
                debug!(app = %id, "apps: was primary, but its container is gone; standby");
                l.role = AppRole::Standby;
                l.running_seq = None;
            }
        }
    }

    /// Note that this node's apps ran now ([`ALIVE_FILE`]).
    fn touch_alive(&self) {
        if let Some(p) = &self.0.alive_path {
            let _ = std::fs::write(p, now_secs().to_string());
        }
    }

    /// The root-installed guard a non-root worker depends on is not attested.
    fn guard_down(&self) -> bool {
        self.0.guard_attested && self.0.guard_down.load(std::sync::atomic::Ordering::Relaxed)
    }

    /// Non-root worker that requires the guard: re-check the attestation
    /// every [`GUARD_CHECK_EVERY`]. While it does not hold, stop the apps
    /// this node runs as primary the way the disk check does (give up
    /// primary, remove the container, keep the state volume), so another
    /// holder takes over from the last snapshot.
    async fn check_guard(&self) {
        if !self.0.guard_attested {
            return;
        }
        {
            let mut last = self.0.guard_checked.lock().expect("guard_checked");
            if last.is_some_and(|t| t.elapsed() < GUARD_CHECK_EVERY) {
                return;
            }
            *last = Some(Instant::now());
        }
        let ok = runtime::ensure_guarded_network().await;
        let was_down = self.0.guard_down.swap(!ok, std::sync::atomic::Ordering::Relaxed);
        if ok {
            if was_down {
                info!("apps: egress guard attested; taking apps again");
                self.announce().await;
            }
            return;
        }
        if !was_down {
            warn!("apps: the egress guard is no longer attested; stopping this node's apps and taking no new ones. To fix: {}", guard::FIX_HINT);
        }
        let running: Vec<String> = self
            .0
            .local
            .read()
            .await
            .iter()
            .filter(|(_, l)| l.role == AppRole::Primary)
            .map(|(id, _)| id.clone())
            .collect();
        for id in running {
            self.stop_for_disk(
                &id,
                runtime::DiskStop {
                    reason: "the egress guard is no longer attested on this node".into(),
                    drop_state: false,
                },
            )
            .await;
        }
        if !was_down {
            self.announce().await;
        }
    }

    async fn retry_due(&self) {
        // A delayed restart must still be allowed by the current record
        // and election. Do not advance health counters on unrelated apps.
        let ids: Vec<_> = self.0.local.read().await.iter()
            .filter(|(_, l)| !l.busy && (l.restart.due() || l.follow_retry.due()))
            .map(|(id, _)| id.clone()).collect();
        if ids.is_empty() { return; }
        let view = self.live_view().await;
        let mut capacity = self.capacity();
        let mut changed = false;
        for id in ids {
            let Some(rec) = self.record(&id).await else { continue };
            changed |= self.step(&rec, &scoped(&rec, &view), &mut capacity).await;
        }
        if changed {
            self.announce().await;
            self.persist().await;
        }
    }

    /// One supervision pass over every known app.
    pub async fn tick(&self) {
        self.check_guard().await;
        if self.0.hosts {
            self.touch_alive();
        }
        self.load_owner_files().await;
        let records: Vec<AppRecord> = self.0.records.read().await.values().cloned().collect();
        let view = self.live_view().await;
        let mut capacity = self.capacity();
        let mut changed = false;
        for rec in records {
            let v = scoped(&rec, &view);
            changed |= self.step(&rec, &v, &mut capacity).await;
            self.seal_to_holders(&rec, &v).await;
            self.db_links_upkeep(&rec).await;
        }
        self.publish_usage().await;
        // Apps this node holds whose record vanished: nothing to do but wait.
        if changed {
            self.announce().await;
            self.persist().await;
        }
    }

    /// Read the owner files of apps deployed from this machine (every
    /// [`Timing::records_every`]): their records join the known ones, their
    /// secrets are handed to holders that lack them ([`Self::seal_to_holders`]),
    /// and their images are kept here ([`Self::seed_image`]). This is what
    /// keeps an app whole after the deploying CLI exits: before, only that
    /// process held the image and the secrets, and a holder that missed them
    /// while it ran could not get them without another deploy.
    async fn load_owner_files(&self) {
        let Some(dir) = self.0.owner_dir.clone() else {
            return;
        };
        {
            let mut last = self.0.owner_checked.lock().expect("owner_checked");
            if last.is_some_and(|t| t.elapsed() < self.0.timing.records_every) {
                return;
            }
            *last = Some(Instant::now());
        }
        let found = tokio::task::spawn_blocking(move || read_owner_files(&dir)).await.unwrap_or_default();
        let mut secrets = HashMap::new();
        for (rec, s) in found {
            let id = rec.app_id.clone();
            if rec.deleted {
                continue;
            }
            // The newest record wins; a stale owner file never rolls an app back.
            self.apply_record(rec.clone()).await;
            let live = self.record(&id).await.unwrap_or(rec);
            if live.deleted {
                continue;
            }
            if let Some(s) = s
                && live.secrets_hash.as_deref() == Some(s.hash().as_str())
            {
                secrets.insert(id, s);
            }
            self.seed_image(&live);
        }
        *self.0.owner_files.write().await = secrets;
    }

    /// Keep a copy of an owned app's image site on this node, so holders can
    /// fetch it after the CLI that published it has exited ("no holders").
    fn seed_image(&self, rec: &AppRecord) {
        let (Some(hosting), ImageSource::Site { site_id, manifest, .. }) = (self.0.hosting.clone(), &rec.image) else {
            return;
        };
        let key = (site_id.clone(), manifest.clone());
        if !self.0.seeded.lock().expect("seeded").insert(key.clone()) {
            return;
        }
        let a = self.clone();
        let app = rec.app_id.clone();
        tokio::spawn(async move {
            let ok = match a.site_record(&hosting, &key.0).await {
                Some(site) if site.manifest == key.1 => match hosting.replicate(&site).await {
                    Ok(()) => {
                        hosting.announce_holding().await;
                        info!(app = %app, site = %key.0, "apps: keeping the image of an app deployed from here");
                        true
                    }
                    Err(e) => {
                        warn!(app = %app, site = %key.0, err = %e, "apps: cannot keep the image of an app deployed from here");
                        false
                    }
                },
                _ => false,
            };
            if !ok {
                // Try again on a later pass, not every minute.
                tokio::time::sleep(Duration::from_secs(600)).await;
                a.0.seeded.lock().expect("seeded").remove(&key);
            }
        });
    }

    /// Bring this node's part of one app in line with the view. True when
    /// this node's own state changed.
    async fn step(&self, rec: &AppRecord, view: &HashMap<String, NodeView>, capacity: &mut capacity::Capacity) -> bool {
        let id = rec.app_id.clone();
        let holding = self.0.local.read().await.contains_key(&id);
        if holding && !rec.deleted && !rec.allows(&self.0.me) {
            // Its state must reach a holder on the new list first.
            if self.leaving_keeps_copy(rec, view).await {
                return true;
            }
            info!(app = %id, "apps: no longer on the app's host list; dropping");
            self.drop_app(&id).await;
            return true;
        }
        if rec.deleted {
            if holding {
                info!(app = %id, "apps: deleted by owner; dropping");
                self.drop_app(&id).await;
                return true;
            }
            return false;
        }
        if !holding {
            if !self.0.hosts || self.guard_down() {
                return false;
            }
            if let Some(at) = self.0.released.read().await.get(&id)
                && at.elapsed() < self.0.timing.node_ttl * 4
            {
                return false;
            }
            let fill = placement::fill_for(&id, &rec.owner, rec.replicas as usize, rec.memory_mb, rec.state_path.is_some(), view);
            if fill.iter().any(|p| *p == self.0.me) {
                let mut local = self.0.local.write().await;
                if local.contains_key(&id) || !capacity.reserve(local.values().map(|l| l.rec.memory_mb), rec.memory_mb) {
                    return false;
                }
                info!(app = %id, name = %rec.name, "apps: taking a copy");
                local.insert(id.clone(), Local::new(rec.clone()));
                drop(local);
                self.spawn_prepare(id);
                return true;
            }
            return false;
        }

        let mut changed = false;
        // A newer record: take it, reload the image, restart if primary.
        {
            let mut local = self.0.local.write().await;
            if let Some(l) = local.get_mut(&id)
                && l.rec.seq < rec.seq
            {
                // The secrets are kept even when the new record names other
                // ones: the old version may still be running on them (its
                // snapshots need the key) until the new ones are sealed here.
                // `has_secrets` is false meanwhile, so the new version never
                // starts on them and holders that have them seal them here.
                // Re-signing placement alone must not put an already loaded
                // image behind a network fetch or interrupt a healthy app.
                if l.rec.image == rec.image && l.ready() {
                    l.ready_seq = Some(rec.seq);
                }
                if l.rec.hosts != rec.hosts {
                    l.prev_hosts = Some((l.rec.hosts.clone(), now_secs()));
                }
                l.leaving = None;
                l.final_snap = false;
                if l.rec.same_container(rec) {
                    if l.running_seq == Some(l.rec.seq) { l.running_seq = Some(rec.seq); }
                    if l.follower_seq == Some(l.rec.seq) { l.follower_seq = Some(rec.seq); }
                } else {
                    l.restart.healthy();
                    l.follow_retry.healthy();
                    l.failures = 0;
                }
                l.rec = rec.clone();
                changed = true;
            }
        }
        if rec.streams()
            && let Primary::Running { peer, epoch } = placement::primary(&id, rec.needs_secrets(), view)
            && peer != self.0.me
            && let Some(l) = self.0.local.write().await.get_mut(&id)
            && epoch > l.observed_primary
        {
            l.observed_primary = epoch;
            changed = true;
        }
        if placement::surplus(&id, rec.replicas as usize, view).as_deref()
            == Some(self.0.me.as_str())
        {
            info!(app = %id, "apps: surplus copy; letting go");
            self.0
                .released
                .write()
                .await
                .insert(id.clone(), Instant::now());
            self.drop_app(&id).await;
            return true;
        }
        let (busy, ready, role, running_seq, snap_due, host_port, has_secrets) = {
            let local = self.0.local.read().await;
            let Some(l) = local.get(&id) else {
                return changed;
            };
            let snap_due = l.rec.state_path.is_some()
                && l.last_snap
                    .map(|t| {
                        t.elapsed() >= snapshot_rest(Duration::from_secs(l.rec.snapshot_secs as u64), l.last_snap_took)
                    })
                    .unwrap_or(true);
            (
                l.busy,
                l.ready(),
                l.role,
                l.running_seq,
                snap_due,
                l.host_port,
                l.has_secrets(),
            )
        };
        if busy {
            // A snapshot can take minutes to transfer. Continue reporting the
            // running standby's WAL position while it is in progress.
            if role == AppRole::Standby && rec.streams() {
                self.refresh_wal(&id).await;
            }
            // The image is still loading (that is what holds `busy` on a
            // copy that is not ready): the snapshot does not have to wait
            // for it. A standby used to hold no state at all until its image
            // was there, which can take many minutes for a pulled image.
            if !ready && role == AppRole::Standby && rec.state_path.is_some() && !rec.streams() {
                self.fetch_newer_snapshot(rec, view, true).await;
            }
            return changed;
        }
        // Running an older version while the new one cannot start here yet
        // (its image is still loading, or its secrets have not arrived):
        // keep the old one running, probed and snapshotted. It used to be
        // left unsupervised (no health checks, no snapshots) and then killed
        // by the first restart attempt, so a redeploy whose image or secrets
        // never arrived took a working app down.
        let old_running = role == AppRole::Primary && running_seq.is_some_and(|s| s != rec.seq);
        let new_blocked = !ready || (rec.needs_secrets() && !has_secrets);
        if old_running && new_blocked {
            if !ready {
                self.spawn_prepare(id.clone());
            }
            if let Some(port) = host_port {
                changed |= self.keep_running(&id, rec, port, snap_due).await;
            }
            if rec.state_path.is_some()
                && let Primary::Running { peer, epoch } = placement::primary(&id, rec.needs_secrets(), view)
                && peer != self.0.me
            {
                // Fenced by a higher epoch elsewhere: the usual step-down.
                changed |= self.step_down(&id, epoch).await;
            }
            return changed;
        }
        if !ready {
            self.spawn_prepare(id);
            return changed;
        }
        if rec.state_path.is_none() {
            return self.step_stateless(rec, role, running_seq, host_port).await || changed;
        }
        if rec.streams() {
            self.refresh_wal(&id).await;
        }
        match placement::primary(&id, rec.needs_secrets(), view) {
            Primary::Running { peer, .. } if peer == self.0.me => {
                // Primary: keep it running the current version, healthy, snapshotted.
                self.stop_listener(&id);
                let promote = self.0.local.read().await.get(&id).is_some_and(|l| l.promote);
                if running_seq == Some(rec.seq) {
                    if self.health_failover_due(&id, rec, view).await {
                        changed |= self.hand_over_unhealthy(&id).await;
                    } else if let Some(port) = host_port {
                        changed |= self.keep_running(&id, rec, port, snap_due).await;
                        if rec.streams() {
                            self.primary_upkeep(rec, view).await;
                        }
                    }
                } else if rec.needs_secrets() && !has_secrets {
                    // Nothing to start it with: wait for a holder (or the
                    // owner's machine) to seal the secrets here.
                } else if promote {
                    // Elected for its WAL: its own follower volume is the
                    // newest state, whatever the snapshots say.
                    self.spawn_start(id, None);
                } else if self.behind_snapshot(rec, view).await {
                    // (Re)start from the newest state any live holder has;
                    // pull it first when that is not this node.
                    self.maybe_fetch_snapshot(rec, view).await;
                } else {
                    self.spawn_start(id, placement::newest_snapshot(&rec.app_id, view));
                }
            }
            Primary::Running { peer, epoch } => {
                // Someone else runs it. If this node thought it did, step
                // down, unless the claimant started from older state while
                // this node was running the app all along.
                if role == AppRole::Primary && self.contest(rec, &peer, epoch, view).await {
                    return true;
                }
                changed |= self.step_down(&id, epoch).await;
                // Follower startup and snapshot transfer share the busy flag.
                // A fresh snapshot on every tick must not starve a standby
                // that can bootstrap directly from the primary.
                if self.can_stream(rec).await {
                    if self.follow(rec, &peer, epoch).await {
                        return true;
                    }
                } else {
                    self.stop_follower(&id).await;
                }
                self.maybe_fetch_snapshot(rec, view).await;
            }
            Primary::Elect { peer, epoch } if peer == self.0.me => {
                if self.0.started.elapsed() >= self.0.timing.warmup || role == AppRole::Primary {
                    // Not over a primary that may still run, and not on a
                    // copy far behind one it can still fetch.
                    if role != AppRole::Primary && self.promotion_premature(rec).await {
                        return changed;
                    }
                    let streams = rec.streams();
                    let mut local = self.0.local.write().await;
                    if let Some(l) = local.get_mut(&id) {
                        // Elected for the WAL its follower holds (it streamed
                        // from the primary just before this epoch): start on
                        // that volume. Otherwise the newest snapshot, as ever.
                        if !l.can_promote() { return changed; }
                        if let Some(missed) = l.missed.take() {
                            warn!(
                                app = %id, epoch, have = ?l.snapshot.as_ref().map(|s| s.order()), missed = ?missed.order(),
                                behind_secs = placement::behind_secs(l.snapshot.as_ref(), &missed),
                                "apps: promoting on an older snapshot: the newest one was announced by a node that is gone and could not be fetched; writes after this copy's snapshot are not here"
                            );
                        }
                        l.primary_since = Some(now_secs());
                        l.promote = streams
                            && l.follower_seq == Some(rec.seq)
                            && l.wal.as_ref().is_some_and(|w| w.epoch.saturating_add(1) == epoch && w.lsn > 0 && w.streamed_at > 0);
                        info!(app = %id, epoch, from_wal = l.promote, "apps: promoting to primary");
                        l.role = AppRole::Primary;
                        l.epoch = epoch;
                        l.running_seq = None;
                    }
                    drop(local);
                    self.announce().await;
                    // Started on the next pass, once the newest snapshot is here.
                    changed = true;
                }
            }
            Primary::Elect { .. } | Primary::None => {
                self.maybe_fetch_snapshot(rec, view).await;
            }
        }
        changed
    }

    /// Another primary wins (a higher epoch): stop running the app here.
    /// True when this node thought it was primary.
    async fn step_down(&self, id: &str, epoch: u64) -> bool {
        // (The guard must be gone before any await that takes `local` again:
        // tokio's RwLock is not reentrant.)
        let stepped_down = {
            let mut local = self.0.local.write().await;
            match local.get_mut(id) {
                Some(l) if l.role == AppRole::Primary => {
                    warn!(app = %id, epoch, "apps: another primary wins; stepping down");
                    l.role = AppRole::Standby;
                    l.running_seq = None;
                    l.host_port = None;
                    l.healthy = false;
                    l.volume_epoch = None;
                    true
                }
                _ => false,
            }
        };
        if stepped_down {
            let _ = runtime::remove(id).await;
        }
        stepped_down
    }

    // ── private database access for apps (DIP 0047 phase 2) ───────────────

    /// `rec` lists databases to reach privately and this node can give it
    /// the sockets (a data dir, short enough paths, plain containers).
    async fn can_link_db(&self, rec: &AppRecord) -> bool {
        let links = rec.db_links();
        if links.is_empty() || !self.0.hosts {
            return false;
        }
        let Some(ctl) = self.ctl(&rec.app_id) else { return false };
        links.iter().all(|(n, _)| ctl.db_fits(n)) && matches!(self.app_runtime().await, Ok(None))
    }

    /// Keep one socket per linked database for each app this node runs.
    async fn db_links_upkeep(&self, rec: &AppRecord) {
        let links = rec.db_links();
        let runs = self
            .0
            .local
            .read()
            .await
            .get(&rec.app_id)
            .is_some_and(|l| l.role == AppRole::Primary && l.running_seq.is_some());
        if links.is_empty() || !runs || !self.can_link_db(rec).await {
            self.stop_db_links(&rec.app_id, &[]);
            return;
        }
        let names: Vec<String> = links.iter().map(|(n, _)| n.clone()).collect();
        self.stop_db_links(&rec.app_id, &names);
        let Some(ctl) = self.ctl(&rec.app_id) else { return };
        for (name, db_id) in links {
            let key = (rec.app_id.clone(), name.clone());
            let alive = self.0.db_links.lock().ok().is_some_and(|m| m.get(&key).is_some_and(|t| !t.is_finished()));
            if alive {
                continue;
            }
            let dir = ctl.db().join(&name);
            let listener = match ctl.prepare_db(std::slice::from_ref(&name)).and_then(|_| sock::bind_socket(&dir)) {
                Ok(l) => match sock::Listener::from_std(l) {
                    Ok(l) => l,
                    Err(e) => {
                        warn!(app = %rec.app_id, db = %name, err = %e, "apps: private database socket");
                        continue;
                    }
                },
                Err(e) => {
                    warn!(app = %rec.app_id, db = %name, err = %e, "apps: private database socket");
                    continue;
                }
            };
            info!(app = %rec.app_id, db = %name, db_app = %db_id, "apps: private database socket ready");
            let (a, app_id) = (self.clone(), rec.app_id.clone());
            let task = tokio::spawn(async move {
                loop {
                    let Ok((unix, _)) = listener.accept().await else { return };
                    let (a, app_id, db_id) = (a.clone(), app_id.clone(), db_id.clone());
                    tokio::spawn(async move {
                        if let Err(e) = a.db_link_session(&app_id, &db_id, unix).await {
                            debug!(app = %app_id, db_app = %db_id, err = %format!("{e:#}"), "apps: private database connection ended");
                        }
                    });
                }
            });
            if let Ok(mut m) = self.0.db_links.lock() {
                m.insert(key, task);
            }
        }
    }

    /// One connection from an app to its database: to the database's
    /// primary of the moment, whoever that is.
    async fn db_link_session(&self, app_id: &str, db_id: &str, unix: sock::Stream) -> Result<()> {
        let db = self.lookup_record(db_id).await.context("database record not known here")?;
        let view = scoped(&db, &self.live_view().await);
        let Primary::Running { peer, epoch } = placement::primary(db_id, db.needs_secrets(), &view) else {
            anyhow::bail!("the database has no running primary right now");
        };
        let hello = sock::Hello { v: 1, app_id: db_id.to_string(), epoch, purpose: sock::Purpose::App, from_app: Some(app_id.to_string()) };
        if peer == self.0.me {
            // The database's primary runs on this very node: same checks, no
            // network (a node cannot open a libp2p stream to itself).
            let view = self.admit_view(&self.0.me, &hello).await;
            sock::admit(&hello, &view).map_err(|e| anyhow!("refused: {e}"))?;
            let ctl = self.ctl(db_id).context("no control directory")?;
            let pg = sock::connect_socket(&ctl.pg(), sock::SOCKET).await.context("the database's socket")?;
            let (mut a, mut b) = (unix, pg);
            let _ = tokio::io::copy_bidirectional(&mut a, &mut b).await;
            return Ok(());
        }
        tunnel_out(&self.0.net, &peer, hello, unix, None).await
    }

    /// Close an app's database sockets, all of them or those not in `keep`.
    fn stop_db_links(&self, app_id: &str, keep: &[String]) {
        let gone: Vec<(String, String)> = match self.0.db_links.lock() {
            Ok(mut m) => {
                let keys: Vec<_> = m.keys().filter(|(a, n)| a == app_id && !keep.contains(n)).cloned().collect();
                for k in &keys {
                    if let Some(t) = m.remove(k) {
                        t.abort();
                    }
                }
                keys
            }
            Err(_) => Vec::new(),
        };
        if let Some(ctl) = self.ctl(app_id) {
            for (_, n) in gone {
                let _ = std::fs::remove_file(ctl.db().join(n).join(sock::SOCKET));
            }
        }
    }

    // ── streaming between holders (DIP 0047 phase 2, `sock`) ────────────

    fn ctl(&self, id: &str) -> Option<sock::CtlDir> {
        self.0.ctl_base.as_ref().map(|b| sock::CtlDir::new(b, id))
    }

    /// This node can run `rec` as a streaming app: the record asks for it,
    /// this node has a data dir for the control sockets (short enough for a
    /// socket path), and apps run as plain containers here (a VM per app has
    /// no shared Unix sockets with the host). Anything else and the app runs
    /// here exactly as before (snapshots only), and this copy reports no WAL
    /// state, which keeps failover on snapshots for every holder.
    async fn can_stream(&self, rec: &AppRecord) -> bool {
        if !rec.streams() || !self.0.hosts {
            return false;
        }
        let Some(ctl) = self.ctl(&rec.app_id) else { return false };
        ctl.fits() && matches!(self.app_runtime().await, Ok(None))
    }

    /// The mounts and env a streaming app's container gets.
    fn stream_opts(&self, rec: &AppRecord, role: AppRole, epoch: u64, create: &mut runtime::CreateOpts) -> Result<()> {
        let ctl = self.ctl(&rec.app_id).context("no control directory")?;
        ctl.prepare().with_context(|| format!("prepare {}", ctl.root().display()))?;
        create.extra_args.extend(ctl.mount_args());
        let role = match role {
            AppRole::Primary => "primary",
            AppRole::Standby => "standby",
        };
        create.extra_env.insert("C0MPUTE_ROLE".into(), role.into());
        create.extra_env.insert("C0MPUTE_EPOCH".into(), epoch.to_string());
        create.extra_env.insert("C0MPUTE_NODE_TAG".into(), placement::standby_tag(&self.0.me));
        create.extra_env.insert("C0MPUTE_CTL".into(), sock::MOUNT_ROOT.into());
        Ok(())
    }

    /// This copy's WAL position from what its container last wrote and what
    /// the tunnel saw, for the next announcement.
    async fn refresh_wal(&self, id: &str) {
        let Some(ctl) = self.ctl(id) else { return };
        let st = sock::read_status(&ctl);
        let live = self
            .0
            .followers
            .lock()
            .ok()
            .and_then(|f| f.get(id).and_then(|f| f.live.lock().ok().and_then(|l| *l)));
        let now = now_secs();
        let mut local = self.0.local.write().await;
        let Some(l) = local.get_mut(id) else { return };
        // Streaming through a tunnel to the primary of `epoch` right now.
        if let (Some((epoch, _)), Some(st)) = (live, st.as_ref())
            && l.role == AppRole::Standby
            && st.role == "standby" && st.streaming
            && sock::parse_lsn(&st.lsn).is_some_and(|n| n > 0)
            && st.at / 1000 + 30 >= now
        {
            // The base backup opens a tunnel too. Only a confirmed replay
            // means a standby has started or can safely promote its WAL.
            l.follow_retry.healthy();
            l.followed = Some((epoch, now));
        }
        let running = match l.role {
            AppRole::Primary => l.running_seq.is_some(),
            AppRole::Standby => l.follower_seq.is_some() || l.followed.is_some(),
        };
        l.wal = if running {
            sock::wal_pos(l.role, l.epoch, st.as_ref(), l.followed, now.saturating_mul(1000))
        } else {
            None
        };
    }

    /// Primary of a streaming app: tell its container which standbys count
    /// for a synchronous commit (the holders of the moment).
    async fn primary_upkeep(&self, rec: &AppRecord, view: &HashMap<String, NodeView>) {
        self.refresh_wal(&rec.app_id).await;
        let Some(ctl) = self.ctl(&rec.app_id) else { return };
        let mut tags: Vec<String> = placement::holders(&rec.app_id, view)
            .into_iter()
            .filter(|p| *p != self.0.me)
            .map(|p| placement::standby_tag(&p))
            .collect();
        tags.sort();
        if let Err(e) = sock::write_standbys(&ctl, &tags) {
            debug!(app = %rec.app_id, err = %e, "apps: could not write standbys.json");
        }
        if rec.archives() {
            self.spawn_archive(rec, &ctl);
        }
    }

    /// Move what the primary's Postgres archived into c0mpute storage (one
    /// pass at a time per app, only when there is something to move).
    fn spawn_archive(&self, rec: &AppRecord, ctl: &sock::CtlDir) {
        let pending = std::fs::read_dir(ctl.arch())
            .map(|d| d.filter_map(|e| e.ok()).any(|e| e.file_name().to_str().and_then(archive::Pending::parse).is_some()))
            .unwrap_or(false);
        if !pending {
            return;
        }
        let Some(hosting) = self.0.hosting.clone() else {
            if !self.0.archive_warned.swap(true, std::sync::atomic::Ordering::Relaxed) {
                warn!(app = %rec.app_id, "apps: this node has no hosting service, so it cannot archive WAL to c0mpute storage");
            }
            return;
        };
        if !self.0.archiving.lock().map(|mut s| s.insert(rec.app_id.clone())).unwrap_or(false) {
            return;
        }
        let (a, id, arch, days) = (self.clone(), rec.app_id.clone(), ctl.arch(), archive::days(&rec.env));
        tokio::spawn(async move {
            let res = async {
                let key = a.0.local.read().await.get(&id).and_then(|l| l.secrets.clone()).context("no secrets")?.key()?;
                let store: Arc<dyn crate::sealed_store::BlobStore> =
                    Arc::new(crate::sealed_store::NetworkStore::with_hosting(hosting, crate::sealed_store::DEFAULT_GATEWAY));
                archive::pass(store, Arc::new(archive::archive_secret(&key)), &id, &arch, days, now_secs()).await
            }
            .await;
            match res {
                Ok((moved, bytes)) => {
                    if moved > 0 {
                        info!(app = %id, moved, bytes, "apps: WAL archived to c0mpute storage");
                    }
                    if let Some(l) = a.0.local.write().await.get_mut(&id) {
                        l.archive_bytes = bytes;
                    }
                }
                Err(e) => warn!(app = %id, err = %format!("{e:#}"), "apps: WAL archive pass failed; the files wait for the next one"),
            }
            if let Ok(mut s) = a.0.archiving.lock() {
                s.remove(&id);
            }
        });
    }

    /// Standby of a streaming app: keep a follower container running here,
    /// its socket tunnelled to the primary `peer` at `epoch`.
    /// True reserves this tick for a start or restart, deferring snapshots.
    async fn follow(&self, rec: &AppRecord, peer: &str, epoch: u64) -> bool {
        let id = &rec.app_id;
        let Some(ctl) = self.ctl(id) else { return false };
        if let Err(e) = self.ensure_listener(id, &ctl, peer, epoch) {
            warn!(app = %id, err = %e, "apps: follower socket");
            return false;
        }
        self.refresh_wal(id).await;
        let (start, busy) = {
            let local = self.0.local.read().await;
            let Some(l) = local.get(id) else { return false };
            let can = l.ready() && (!rec.needs_secrets() || l.has_secrets()) && l.role == AppRole::Standby;
            let due = !l.follow_retry.waiting();
            (can && due && l.follower_seq != Some(rec.seq), l.busy)
        };
        if busy {
            return false;
        }
        let running = self.0.local.read().await.get(id).and_then(|l| l.follower_seq).is_some();
        if running && !start && !runtime::running(id).await {
            if let Some(l) = self.0.local.write().await.get_mut(id) {
                l.follower_seq = None;
                let wait = l.follow_retry.failed(&self.0.me, id, &self.0.retry_wake);
                warn!(app = %id, retry_in = ?wait, "apps: follower container stopped");
            }
            return true;
        }
        if start {
            self.spawn_follower_start(id.clone(), epoch);
            return true;
        }
        false
    }

    fn spawn_follower_start(&self, id: String, epoch: u64) {
        let a = self.clone();
        tokio::spawn(async move {
            if !a.set_busy(&id, true).await {
                return;
            }
            let res = a.start_follower(&id, epoch).await;
            let mut local = a.0.local.write().await;
            if let Some(l) = local.get_mut(&id) {
                l.busy = false;
                match res {
                    Ok(seq) => {
                        info!(app = %id, epoch, "apps: running as a streaming follower");
                        l.follower_seq = Some(seq);
                        l.follow_retry.started();
                    }
                    Err(e) => {
                        let wait = l.follow_retry.failed(&a.0.me, &id, &a.0.retry_wake);
                        warn!(app = %id, err = %format!("{e:#}"), retry_in = ?wait, "apps: follower start failed");
                    }
                }
            }
        });
    }

    /// Create and start the follower container on this node's own volume
    /// (the container decides whether what is there can keep streaming or
    /// needs a fresh base backup).
    async fn start_follower(&self, id: &str, epoch: u64) -> Result<u64> {
        let (rec, secrets, role) = {
            let local = self.0.local.read().await;
            let l = local.get(id).context("not held")?;
            (l.rec.clone(), l.secrets.clone(), l.role)
        };
        if role != AppRole::Standby {
            anyhow::bail!("not a standby any more");
        }
        let (free, floor) = runtime::host_free().await;
        if free < floor {
            anyhow::bail!("this node's docker disk is down to {} GiB free (it keeps {} GiB)", free >> 30, floor >> 30);
        }
        let secret_env = secrets.as_ref().map(|s| s.env.clone()).unwrap_or_default();
        let mut create = runtime::CreateOpts {
            network: self.app_network().await?,
            layer_quota_mb: runtime::layer_quota_mb(self.0.max_disk_bytes).await,
            runtime: self.app_runtime().await?,
            ..Default::default()
        };
        self.stream_opts(&rec, AppRole::Standby, epoch, &mut create)?;
        runtime::create(&rec, &secret_env, &create).await?;
        runtime::start(id).await?;
        Ok(rec.seq)
    }

    /// The follower container goes (the app no longer streams here, or this
    /// node is no longer a standby of it). Its volume stays.
    async fn stop_follower(&self, id: &str) {
        self.stop_listener(id);
        let was = {
            let mut local = self.0.local.write().await;
            match local.get_mut(id) {
                Some(l) if l.role == AppRole::Standby && l.follower_seq.is_some() => {
                    l.follower_seq = None;
                    l.wal = None;
                    true
                }
                _ => false,
            }
        };
        if was {
            info!(app = %id, "apps: follower stopped");
            let _ = runtime::remove(id).await;
        }
    }

    fn stop_listener(&self, id: &str) {
        let gone = self.0.followers.lock().ok().and_then(|mut f| f.remove(id));
        if gone.is_some()
            && let Some(ctl) = self.ctl(id)
        {
            let _ = std::fs::remove_file(ctl.up().join(sock::SOCKET));
        }
    }

    /// Listen for the follower's Postgres (once), and point it at `peer`.
    fn ensure_listener(&self, id: &str, ctl: &sock::CtlDir, peer: &str, epoch: u64) -> Result<()> {
        let mut followers = self.0.followers.lock().map_err(|_| anyhow!("followers lock"))?;
        if let Some(f) = followers.get(id) {
            if let Ok(mut t) = f.target.lock() {
                if t.as_ref().is_none_or(|(p, e)| p != peer || *e != epoch) {
                    info!(app = %id, %peer, epoch, "apps: follower now streams from this primary");
                }
                *t = Some((peer.to_string(), epoch));
            }
            if !f.task.is_finished() {
                return Ok(());
            }
            followers.remove(id);
        }
        ctl.prepare()?;
        let listener = sock::Listener::from_std(sock::bind_follower(ctl)?)?;
        let target = Arc::new(std::sync::Mutex::new(Some((peer.to_string(), epoch))));
        let live = Arc::new(std::sync::Mutex::new(None));
        let (net, app_id, t2, l2) = (self.0.net.clone(), id.to_string(), target.clone(), live.clone());
        let task = tokio::spawn(async move {
            loop {
                let Ok((unix, _)) = listener.accept().await else { return };
                let target = t2.lock().ok().and_then(|t| t.clone());
                let Some((peer, epoch)) = target else { continue };
                let (net, app_id, live) = (net.clone(), app_id.clone(), l2.clone());
                tokio::spawn(async move {
                    let hello = sock::Hello { v: 1, app_id: app_id.clone(), epoch, purpose: sock::Purpose::Replication, from_app: None };
                    if let Err(e) = tunnel_out(&net, &peer, hello, unix, Some(live)).await {
                        debug!(app = %app_id, %peer, err = %format!("{e:#}"), "apps: follower tunnel ended");
                    }
                });
            }
        });
        followers.insert(id.to_string(), Follower { target, live, task });
        Ok(())
    }

    /// Accept tunnels from the followers of the streaming apps this node is
    /// primary of.
    fn spawn_tunnels(&self) {
        let a = self.clone();
        let mut incoming = match self.0.net.stream_control().accept(c0mpute_net::libp2p::StreamProtocol::new(sock::PROTOCOL)) {
            Ok(i) => i,
            Err(e) => {
                warn!(err = %e, "apps: cannot accept follower tunnels; streaming apps will not replicate from this node");
                return;
            }
        };
        tokio::spawn(async move {
            use futures::StreamExt;
            while let Some((peer, s)) = incoming.next().await {
                let a = a.clone();
                tokio::spawn(async move {
                    if let Err(e) = a.tunnel_session(peer.to_base58(), s).await {
                        debug!(%peer, err = %format!("{e:#}"), "apps: tunnel refused or ended");
                    }
                });
            }
        });
    }

    async fn admit_view(&self, peer: &str, hello: &sock::Hello) -> sock::AdmitView {
        let app_id = hello.app_id.as_str();
        let rec = self.0.records.read().await.get(app_id).cloned();
        let Some(rec) = rec else { return sock::AdmitView::default() };
        let client = match &hello.from_app {
            Some(c) => self.0.records.read().await.get(c).cloned(),
            None => None,
        };
        let primary_epoch = {
            let local = self.0.local.read().await;
            local
                .get(app_id)
                .filter(|l| l.role == AppRole::Primary && l.running_seq.is_some() && l.rec.streams())
                .map(|l| l.epoch)
        };
        let live = self.live_view().await;
        let view = scoped(&rec, &live);
        let (client_admitted, peer_runs_client) = match &client {
            Some(c) => (
                rec.admits_client(c),
                scoped(c, &live)
                    .get(peer)
                    .and_then(|n| n.apps.get(&c.app_id))
                    .is_some_and(|a| a.role == AppRole::Primary && a.seq == c.seq),
            ),
            None => (false, false),
        };
        sock::AdmitView {
            primary_epoch,
            peer_holds: placement::holders(app_id, &view).iter().any(|p| p == peer),
            peer_allowed: rec.allows(peer),
            client_admitted,
            peer_runs_client,
        }
    }

    async fn tunnel_session(&self, peer: String, mut s: c0mpute_net::libp2p::swarm::Stream) -> Result<()> {
        use futures::AsyncWriteExt;
        let line = tokio::time::timeout(Duration::from_secs(10), crate::desktop::read_line(&mut s, sock::MAX_HELLO))
            .await
            .context("no hello")??;
        let hello: sock::Hello = serde_json::from_str(&line).context("hello is not JSON")?;
        let view = self.admit_view(&peer, &hello).await;
        if let Err(e) = sock::admit(&hello, &view) {
            let _ = s.write_all(format!("err {e}\n").as_bytes()).await;
            let _ = s.close().await;
            anyhow::bail!("refused {peer} for {}: {e}", hello.app_id);
        }
        let ctl = self.ctl(&hello.app_id).context("no control directory")?;
        let unix = match sock::connect_socket(&ctl.pg(), sock::SOCKET).await {
            Ok(u) => u,
            Err(e) => {
                let _ = s.write_all(b"err the database is not accepting connections\n").await;
                let _ = s.close().await;
                return Err(anyhow::Error::from(e).context("the primary's database socket"));
            }
        };
        s.write_all(b"ok\n").await?;
        s.flush().await?;
        debug!(app = %hello.app_id, %peer, epoch = hello.epoch, "apps: follower tunnel open");
        let (down, up) = sock::pipe(s, unix, |_| {}).await;
        debug!(app = %hello.app_id, %peer, down, up, "apps: follower tunnel closed");
        Ok(())
    }

    /// The primary has failed [`HEALTH_FAILOVER_PROBES`] health probes in a
    /// row after passing one, and a standby could run the current version
    /// now (image loaded, secrets in hand, not cooling off itself).
    async fn health_failover_due(&self, id: &str, rec: &AppRecord, view: &HashMap<String, NodeView>) -> bool {
        let standby = standby_can_take_over(id, rec.seq, rec.needs_secrets(), &self.0.me, view);
        let mut local = self.0.local.write().await;
        let Some(l) = local.get_mut(id) else {
            return false;
        };
        // Voluntary database handover is more restrictive than disaster
        // recovery. An image, a snapshot or a base backup is not a hot standby.
        let standby = standby && (!rec.streams() || view.iter().any(|(peer, node)| {
            peer != &self.0.me && node.apps.get(id).is_some_and(|other| {
                other.role == AppRole::Standby && other.seq == rec.seq && other.ready && other.has_secrets
                    && other.wal.as_ref().is_some_and(|w| w.epoch == l.epoch && w.streaming && w.lsn > 0)
            })
        }));
        l.standby_ready = standby;
        standby && failover_due(l.was_healthy, l.unhealthy)
    }

    /// Give the primary role up over a failing health probe: the container
    /// goes, this copy is announced not ready for a few TTLs so it is not
    /// re-elected, and the best standby is elected at `epoch + 1` (the usual
    /// failover, with the usual epoch fencing). Its state volume stays, as
    /// on disk, but is not started from again (the new primary's snapshots
    /// supersede it).
    async fn hand_over_unhealthy(&self, id: &str) -> bool {
        {
            let mut local = self.0.local.write().await;
            let Some(l) = local.get_mut(id) else {
                return false;
            };
            if l.busy || l.role != AppRole::Primary {
                return false;
            }
            warn!(app = %id, probes = l.unhealthy, epoch = l.epoch, "apps: failing its health checks while a standby is ready; handing over");
            l.error = Some(format!("handed over at {}: failed {} health checks in a row", now_secs(), l.unhealthy));
            l.role = AppRole::Standby;
            l.running_seq = None;
            l.host_port = None;
            l.healthy = false;
            l.unhealthy = 0;
            l.was_healthy = false;
            l.volume_epoch = None;
            l.cooloff_until = Some(Instant::now() + self.0.timing.node_ttl * 4);
        }
        let _ = runtime::remove(id).await;
        self.persist().await;
        self.announce().await;
        true
    }

    /// A stateless app (no `state` path): there is no state to diverge, so
    /// every holder that can runs it at once and gateways round-robin over
    /// them ([`placement::serving`]) instead of electing one primary. A
    /// holder without the guard or the secrets does not run it.
    async fn step_stateless(
        &self,
        rec: &AppRecord,
        role: AppRole,
        running_seq: Option<u64>,
        host_port: Option<u16>,
    ) -> bool {
        let id = rec.app_id.clone();
        let has_secrets = self
            .0
            .local
            .read()
            .await
            .get(&id)
            .is_some_and(|l| l.has_secrets());
        if self.guard_down() || !has_secrets {
            let stopped = {
                let mut local = self.0.local.write().await;
                match local.get_mut(&id) {
                    Some(l) if l.role == AppRole::Primary => {
                        l.role = AppRole::Standby;
                        l.running_seq = None;
                        l.host_port = None;
                        l.healthy = false;
                        true
                    }
                    _ => false,
                }
            };
            if stopped {
                let _ = runtime::remove(&id).await;
            }
            return stopped;
        }
        if role != AppRole::Primary {
            if self.0.started.elapsed() < self.0.timing.warmup {
                return false;
            }
            info!(app = %id, "apps: stateless; running it alongside the other holders");
            {
                let mut local = self.0.local.write().await;
                if let Some(l) = local.get_mut(&id) {
                    l.role = AppRole::Primary;
                    l.epoch = l.epoch.max(1);
                    l.running_seq = None;
                }
            }
            self.announce().await;
            return true;
        }
        if running_seq != Some(rec.seq) {
            self.spawn_start(id, None);
            return false;
        }
        match host_port {
            Some(port) => self.keep_running(&id, rec, port, false).await,
            None => false,
        }
    }

    /// The app runs here: probe its health, restart it when the container
    /// died, and schedule the disk check and (when due) a snapshot. True when
    /// its announced health changed.
    async fn keep_running(&self, id: &str, rec: &AppRecord, port: u16, snap_due: bool) -> bool {
        if rec.state_path.is_some() {
            self.recover_snapshot_pause(id).await;
        }
        let mut ok = runtime::healthy(port, &rec.health_path).await;
        let alive = ok || runtime::running(id).await;
        if alive && !ok {
            ok = self.lift_orphan_pause(id, port, rec).await;
        }
        // Docker can publish a different loopback port on a manual restart.
        let rebound = if alive && !ok {
            runtime::host_port(id, rec.port).await.ok().filter(|p| *p != port)
        } else { None };
        if let Some(p) = rebound {
            ok = runtime::healthy(p, &rec.health_path).await;
        }
        let mut changed = false;
        let mut disk_due = false;
        let mut local = self.0.local.write().await;
        if let Some(l) = local.get_mut(id) {
            if l.healthy != ok {
                changed = true;
            }
            if let Some(p) = rebound {
                l.host_port = Some(p);
            }
            l.healthy = ok;
            if ok {
                l.restart.healthy();
                l.failures = 0;
                l.unhealthy = 0;
                l.was_healthy = true;
            } else if alive {
                l.unhealthy = l.unhealthy.saturating_add(1);
            }
            let hung = rec.state_path.is_none() && l.running_seq == Some(rec.seq)
                && stateless_restart_due(l.unhealthy, l.was_healthy, l.started_at.map(|t| t.elapsed()));
            if !alive || hung {
                let wait = l.restart.failed(&self.0.me, id, &self.0.retry_wake);
                warn!(app = %id, hung, retry_in = ?wait, "apps: scheduling container restart");
                l.running_seq = None;
                l.host_port = None;
                changed = true;
            } else if l.disk_checked.is_none_or(|t| t.elapsed() >= DISK_CHECK_EVERY) {
                l.disk_checked = Some(Instant::now());
                disk_due = true;
            }
        }
        drop(local);
        if disk_due {
            self.spawn_disk_check(id.to_string());
        }
        if alive && snap_due && ok {
            self.spawn_snapshot(id.to_string());
        }
        changed
    }

    /// A running container that fails its probe may be paused with nobody
    /// left to resume it: a snapshot of a previous process of this node
    /// that died before it could write its marker (or whose marker names
    /// another container), or anything else that paused it. No snapshot of
    /// this node is in flight here (the caller runs only when the app is
    /// not busy), so after [`ORPHAN_PAUSE_PROBES`] failed probes the
    /// container is resumed. Left alone, such an app stayed down for ten
    /// hours on 2026-12-20 while its node, alive, kept the primary role
    /// (#896). True when the app answers its health probe again.
    async fn lift_orphan_pause(&self, id: &str, port: u16, rec: &AppRecord) -> bool {
        let (busy, failed) = match self.0.local.read().await.get(id) {
            // This probe failed too.
            Some(l) => (l.busy, l.unhealthy.saturating_add(1)),
            None => return false,
        };
        // One `docker inspect`, and only once the probes say something is wrong.
        if failed < ORPHAN_PAUSE_PROBES || busy {
            return false;
        }
        let paused = runtime::paused(id).await.unwrap_or(false);
        if !orphan_pause_due(paused, busy, failed) {
            return false;
        }
        match runtime::unpause(id).await {
            Ok(()) => {
                warn!(app = %id, failed_probes = failed, "apps: the container was paused with no snapshot of this node in flight; resumed it (a manual docker pause of an app container is undone the same way)");
                if let Some(marker) = self.pause_marker(id) {
                    let _ = std::fs::remove_file(marker);
                }
                runtime::healthy(port, &rec.health_path).await
            }
            Err(e) => {
                warn!(app = %id, err = %e, "apps: the container is paused with no snapshot in flight and could not be resumed");
                false
            }
        }
    }

    async fn set_busy(&self, id: &str, busy: bool) -> bool {
        let mut local = self.0.local.write().await;
        match local.get_mut(id) {
            Some(l) if busy && l.busy => false,
            Some(l) => {
                l.busy = busy;
                true
            }
            None => false,
        }
    }

    async fn drop_app(&self, id: &str) {
        let l = self.0.local.write().await.remove(id);
        self.stop_listener(id);
        self.stop_db_links(id, &[]);
        let _ = runtime::remove(id).await;
        let _ = runtime::remove_volume(id).await;
        if let Some(ctl) = self.ctl(id) {
            ctl.remove();
        }
        if let Some(l) = l {
            for s in l.retired.iter().chain(l.snapshot.iter()) {
                self.delete_snapshot(s, &[]).await;
            }
        }
        self.persist().await;
    }

    /// Load (or pull) the image for the current record.
    fn spawn_prepare(&self, id: String) {
        let a = self.clone();
        tokio::spawn(async move {
            if !a.set_busy(&id, true).await {
                return;
            }
            let rec = a.0.local.read().await.get(&id).map(|l| l.rec.clone());
            let res = match rec.as_ref() {
                Some(rec) => a.prepare_image(rec).await,
                None => Ok(()),
            };
            let mut local = a.0.local.write().await;
            if let Some(l) = local.get_mut(&id) {
                l.busy = false;
                match res {
                    Ok(()) => {
                        if let Some(rec) = rec {
                            l.ready_seq = Some(rec.seq);
                            info!(app = %id, seq = rec.seq, "apps: image ready");
                        }
                    }
                    Err(e) => {
                        warn!(app = %id, err = %e, "apps: image not ready");
                    }
                }
            }
        });
    }

    async fn prepare_image(&self, rec: &AppRecord) -> Result<()> {
        let present = runtime::image_present(rec.image_ref()).await;
        match &rec.image {
            ImageSource::Pull { .. } if present => Ok(()),
            ImageSource::Pull { reference } => runtime::pull(reference).await,
            ImageSource::Site {
                site_id,
                manifest,
                file,
                tag,
            } => {
                let Some(hosting) = self.0.hosting.as_ref() else {
                    if present {
                        return Ok(());
                    }
                    anyhow::bail!("hosting is off on this node");
                };
                // A node that already has the image is ready now. Becoming a
                // source for the others is done beside it, never waited for: a
                // copy that hung kept apps down after a restart (2026-12-30).
                if present {
                    let (a, hosting, rec) = (self.clone(), hosting.clone(), rec.clone());
                    let (site_id, manifest) = (site_id.clone(), manifest.clone());
                    tokio::spawn(async move {
                        match a.site_record(&hosting, &site_id).await {
                            Some(s) if s.manifest == manifest => a.keep_image_site(&hosting, &s, &rec.app_id).await,
                            _ => {}
                        }
                    });
                    return Ok(());
                }
                let site = match self.site_record(hosting, site_id).await {
                    Some(s) if s.manifest == *manifest => s,
                    Some(_) => anyhow::bail!(
                        "image site is at another version (waiting for the matching record)"
                    ),
                    None => anyhow::bail!("image site is not known yet"),
                };
                // A node too full to keep a copy still reads it once below.
                self.keep_image_site(hosting, &site, &rec.app_id).await;
                let (_, bytes) = hosting
                    .read_file(&site, file)
                    .await?
                    .context("image file missing from site")?;
                let dir = std::env::temp_dir().join(format!("c0mpute-app-{}", rec.app_id));
                std::fs::create_dir_all(&dir)?;
                let path = dir.join("image.tar");
                tokio::fs::write(&path, &bytes).await?;
                drop(bytes);
                let res = runtime::load(&path).await;
                let _ = std::fs::remove_dir_all(&dir);
                res?;
                if !runtime::image_present(tag).await {
                    anyhow::bail!("image loaded but {tag} is not among its tags");
                }
                Ok(())
            }
        }
    }

    /// Keep a real copy of the image site (stored and announced), so every
    /// holder of the app is a source the next one can fetch from: an app never
    /// depends on hosting nodes it cannot reach. Given up after a while; what
    /// did arrive is kept and the next attempt goes on from there.
    async fn keep_image_site(&self, hosting: &Hosting, site: &crate::hosting::site::SiteRecord, app: &str) {
        const LONGEST: std::time::Duration = std::time::Duration::from_secs(15 * 60);
        match tokio::time::timeout(LONGEST, hosting.replicate(site)).await {
            Ok(Ok(())) => hosting.announce_holding().await,
            Ok(Err(e)) => debug!(%app, err = %e, "apps: not keeping a copy of the image site"),
            Err(_) => debug!(%app, "apps: copying the image site takes too long, going on without"),
        }
    }

    async fn site_record(
        &self,
        hosting: &Hosting,
        site_id: &str,
    ) -> Option<crate::hosting::site::SiteRecord> {
        if let Some(r) = hosting.record_for(site_id).await {
            return Some(r);
        }
        hosting.lookup_record(site_id).await
    }

    /// Become (or stay) the running primary: restore if needed, create, start.
    fn spawn_start(&self, id: String, newest: Option<(String, SnapRef)>) {
        let a = self.clone();
        tokio::spawn(async move {
            {
                let mut local = a.0.local.write().await;
                let Some(l) = local.get_mut(&id) else { return };
                if l.busy || l.restart.waiting() || l.role != AppRole::Primary { return; }
                l.busy = true;
                l.healthy = false;
                l.was_healthy = false;
                l.unhealthy = 0;
                l.running_seq = None;
                l.host_port = None;
            }
            let res = a.start_container(&id, newest).await;
            let mut local = a.0.local.write().await;
            if let Some(l) = local.get_mut(&id) {
                l.busy = false;
                match res {
                    Ok((port, started_from)) => {
                        // What this primary's state comes from: the snapshot
                        // just restored, nothing (a new volume), or unchanged
                        // when it restarted on its own live volume.
                        if let Some(base) = started_from {
                            l.base = base;
                        }
                        if l.primary_since.is_none() {
                            l.primary_since = Some(now_secs());
                        }
                        l.running_seq = Some(l.rec.seq);
                        l.host_port = Some(port);
                        l.volume_epoch = Some(l.epoch);
                        l.restart.started();
                        l.started_at = Some(Instant::now());
                        l.promote = false;
                        l.follower_seq = None;
                        // It runs again, so the reason it was last stopped
                        // (over its disk limit) no longer describes it. The
                        // field is persisted and shown in the status API;
                        // left set, a recovered app kept reporting "stopped".
                        l.error = None;
                        info!(app = %id, epoch = l.epoch, port, "apps: running as primary");
                    }
                    Err(e) => {
                        l.failures = l.failures.saturating_add(1);
                        let wait = l.restart.failed(&a.0.me, &id, &a.0.retry_wake);
                        warn!(app = %id, err = %e, retry_in = ?wait, "apps: start failed");
                        // A local snapshot that does not read back (a piece
                        // missing or damaged) is forgotten, so the next pass
                        // pulls a fresh copy from the other holders instead
                        // of failing on the same bytes again.
                        let msg = format!("{e:#}");
                        if msg.contains("chunk") || msg.contains("snapshot") {
                            l.snapshot = None;
                        }
                        // Give the role up after repeated failures so another
                        // holder can try.
                        if l.failures >= 3 {
                            l.role = AppRole::Standby;
                            l.ready_seq = None;
                            l.promote = false;
                            l.follower_seq = None;
                        }
                    }
                }
            }
            drop(local);
            a.persist().await;
            a.announce().await;
        });
    }

    /// Start the app here as primary. Returns its host port and what its
    /// state was started from: `Some(Some(s))` restored from snapshot `s`,
    /// `Some(None)` a new empty volume, `None` the volume this node already had.
    async fn start_container(&self, id: &str, newest: Option<(String, SnapRef)>) -> Result<(u16, Option<Option<SnapRef>>)> {
        let (rec, secrets, mine, volume_epoch, epoch, promote) = {
            let local = self.0.local.read().await;
            let l = local.get(id).context("not held")?;
            (
                l.rec.clone(),
                l.secrets.clone(),
                l.snapshot.clone(),
                l.volume_epoch,
                l.epoch,
                l.promote,
            )
        };
        let secret_env = secrets.as_ref().map(|s| s.env.clone()).unwrap_or_default();
        let mut started_from: Option<Option<SnapRef>> = None;
        self.drain_streams(id).await;
        let _ = runtime::remove(id).await;
        let mut create = runtime::CreateOpts {
            network: self.app_network().await?,
            layer_quota_mb: runtime::layer_quota_mb(self.0.max_disk_bytes).await,
            runtime: self.app_runtime().await?,
            ..Default::default()
        };
        if self.can_stream(&rec).await {
            self.stream_opts(&rec, AppRole::Primary, epoch, &mut create)?;
        }
        if self.can_link_db(&rec).await {
            let ctl = self.ctl(id).context("no control directory")?;
            let names: Vec<String> = rec.db_links().into_iter().map(|(n, _)| n).collect();
            ctl.prepare_db(&names).with_context(|| format!("prepare {}", ctl.db().display()))?;
            create.extra_args.extend(ctl.db_mount_args());
        }
        // Same floor as the disk watchdog: an app it would stop is not started.
        let (free, floor) = runtime::host_free().await;
        if free < floor {
            anyhow::bail!("this node's docker disk is down to {} GiB free (it keeps {} GiB)", free >> 30, floor >> 30);
        }
        if let Some(state_path) = &rec.state_path {
            let secrets = secrets.context("no secrets for a stateful app")?;
            let key = secrets.key()?;
            // The state to start from: this node's live volume when it was the
            // last primary and nothing newer exists, else the newest snapshot.
            let newest = newest
                .map(|(_, s)| s)
                .into_iter()
                .chain(mine.clone())
                .max_by_key(|s| s.order());
            let mut restored_dir = None;
            let keep_volume = promote
                || match (volume_epoch, &newest) {
                    (Some(v), Some(s)) => v >= s.epoch && v + 1 >= epoch,
                    (Some(_), None) => true,
                    (None, _) => false,
                };
            if !keep_volume {
                // Fresh volume, the snapshot unpacked into it, then the app
                // container on top (see `runtime::restore_state`).
                if let Some(s) = newest {
                    let have = mine.as_ref().map(|m| m.order()) == Some(s.order());
                    if !have {
                        anyhow::bail!("newest snapshot is not here yet; fetching first");
                    }
                    let m = self.snap_manifest(&s.manifest).await?;
                    m.check_limit(self.0.max_disk_bytes)?;
                    if m.app_id != id || (m.epoch, m.n) != (s.epoch, s.n) {
                        anyhow::bail!("snapshot identity does not match the requested app");
                    }
                    if m.size > free.saturating_sub(floor) {
                        anyhow::bail!("insufficient Docker disk space to restore {} bytes", m.size);
                    }
                    let index = self.local_index(m).await?;
                    let _ = runtime::remove_volume(id).await;
                    restored_dir = runtime::restore_state(id, &self.0.store, &key, &index).await?;
                    info!(app = %id, epoch = s.epoch, n = s.n, bytes = index.size, path = %state_path, "apps: state restored");
                    started_from = Some(Some(s));
                } else {
                    let _ = runtime::remove_volume(id).await;
                    started_from = Some(None);
                }
                runtime::create(&rec, &secret_env, &create).await?;
            } else {
                runtime::create(&rec, &secret_env, &create).await?;
            }
            // The volume's own directory belongs to who the snapshot says,
            // or to the user the app runs as; then the write probe.
            let state_error = runtime::prepare_state_dir(id, state_path, restored_dir).await;
            if let Some(l) = self.0.local.write().await.get_mut(id) {
                l.state_error = state_error;
            }
        } else {
            runtime::create(&rec, &secret_env, &create).await?;
        }
        runtime::start(id).await?;
        let port = runtime::host_port(id, rec.port).await?;
        Ok((port, started_from))
    }

    /// The docker network this node's app containers join: the guarded apps
    /// network when the egress guard is in place. Without it (a non-root
    /// worker, or `egress_guard = false`) apps stay on docker's default
    /// bridge, said once per run; with `require_egress_guard` nothing starts.
    async fn app_network(&self) -> Result<Option<&'static str>> {
        let guarded = self.0.egress_guard && runtime::ensure_guarded_network().await;
        let network = runtime::network_for(guarded, self.0.require_egress_guard).map_err(anyhow::Error::msg)?;
        if network.is_none() && !self.0.warned_open_egress.swap(true, std::sync::atomic::Ordering::Relaxed) {
            warn!("{OPEN_EGRESS_WARNING}");
        }
        Ok(network)
    }

    /// The docker runtime this node's app containers run under: a VM runtime
    /// (each app in its own KVM guest) when `[apps] isolation` allows one and
    /// docker has one, else docker's default. With isolation "vm" and no VM
    /// runtime nothing starts. Asked per start, so a VM runtime installed
    /// later is used from the next app start on.
    async fn app_runtime(&self) -> Result<Option<String>> {
        let vm = runtime::pick_vm_runtime(&runtime::docker_runtimes().await, &self.0.vm_runtime);
        runtime::runtime_for(self.0.isolation, vm.as_deref()).map_err(anyhow::Error::msg)
    }

    /// Measure one running app's disk use and stop it when it is over its
    /// limit or the host is under its free-space floor.
    fn spawn_disk_check(&self, id: String) {
        let a = self.clone();
        tokio::spawn(async move {
            let Some((state, owner, archive)) = a.0.local.read().await.get(&id).map(|l| (l.state_bytes, l.rec.owner.clone(), l.archive_bytes)) else {
                return;
            };
            // A size docker cannot report counts as nothing written: an app
            // is never stopped on a failed measurement.
            let layer = runtime::layer_bytes(&id).await.unwrap_or(0);
            // Meter it while we are here (once a minute): CPU, RAM and
            // traffic from docker, disk = what it wrote plus its state.
            if let Some(st) = runtime::stats(&id).await {
                a.0.meter
                    .lock()
                    .expect("meter")
                    // A WAL archive in c0mpute storage is billed as disk, at the same rate.
                    .sample(&id, &owner, &a.0.me, a.0.rates, st, layer.saturating_add(state).saturating_add(archive), now_secs());
            }
            let (free, floor) = runtime::host_free().await;
            if let Some(stop) = runtime::disk_verdict(layer, state, a.0.max_disk_bytes, free, floor) {
                a.stop_for_disk(&id, stop).await;
            }
        });
    }

    /// Stop an app this node runs for the disk it uses: record why, give the
    /// primary role up so another holder can take over from the last
    /// snapshot, and remove the container while retaining its state.
    async fn stop_for_disk(&self, id: &str, stop: runtime::DiskStop) {
        {
            let mut local = self.0.local.write().await;
            let Some(l) = local.get_mut(id) else { return };
            // Mid-start or mid-snapshot: the next check decides.
            if l.busy || l.role != AppRole::Primary {
                return;
            }
            warn!(app = %id, reason = %stop.reason, "apps: stopping the app");
            l.error = Some(format!("stopped at {}: {}", now_secs(), stop.reason));
            l.role = AppRole::Standby;
            l.running_seq = None;
            l.host_port = None;
            l.healthy = false;
            l.ready_seq = None;
            l.failures += 1;
            l.disk_checked = None;
            if stop.drop_state {
                l.volume_epoch = None;
                l.state_bytes = 0;
            }
        }
        let _ = runtime::remove(id).await;
        if stop.drop_state {
            let _ = runtime::remove_volume(id).await;
        }
        self.persist().await;
        self.announce().await;
    }

    async fn snap_manifest(&self, hash_hex: &str) -> Result<SnapManifest> {
        let h = Hash::from_hex(hash_hex)?;
        SnapManifest::from_bytes(&self.0.store.get(&h).await?)
    }

    async fn local_index(&self, m: SnapManifest) -> Result<snapshot::Index> {
        snapshot::Index::resolve(m, |hash| async move { self.0.store.get(&hash).await }).await
    }

    fn pause_marker(&self, id: &str) -> Option<PathBuf> {
        self.0.alive_path.as_ref().map(|p| p.with_file_name(format!("{id}.snapshot-pause")))
    }

    async fn recover_snapshot_pause(&self, id: &str) {
        if let Some(marker) = self.pause_marker(id)
            && let Err(e) = runtime::recover_pause(id, &marker).await
        {
            warn!(app = %id, err = %e, "apps: snapshot pause recovery failed");
        }
    }

    fn spawn_snapshot(&self, id: String) {
        let a = self.clone();
        tokio::spawn(async move {
            if !a.set_busy(&id, true).await {
                return;
            }
            let began = Instant::now();
            let res = a.take_snapshot(&id).await;
            // Found paused before this snapshot paused it, and this is the
            // only snapshot of this app this node runs (it holds `busy`):
            // nobody is going to resume it. A health probe does not always
            // catch this, and the snapshot failed the same way every
            // interval for ten hours (#896).
            if res.as_ref().err().is_some_and(found_orphan_pause) {
                match runtime::unpause(&id).await {
                    Ok(()) => warn!(app = %id, "apps: the container was paused with no snapshot of this node in flight; resumed it (a manual docker pause of an app container is undone the same way)"),
                    Err(e) => warn!(app = %id, err = %e, "apps: the container is paused with no snapshot in flight and could not be resumed"),
                }
            }
            let mut local = a.0.local.write().await;
            if let Some(l) = local.get_mut(&id) {
                l.busy = false;
                l.last_snap = Some(Instant::now());
                l.last_snap_took = Some(began.elapsed());
                match res {
                    Ok(Some((s, old))) => {
                        debug!(app = %id, epoch = s.epoch, n = s.n, "apps: snapshot");
                        l.snapshot = Some(s.clone());
                        // The superseded snapshot is kept for a while: a
                        // standby may be in the middle of fetching it.
                        l.retired.extend(old);
                        let keep_secs = SNAPSHOT_KEEP_SECS.max((l.rec.snapshot_secs as u64).saturating_mul(SNAPSHOT_KEEP_INTERVALS));
                        let gone = placement::expire_retired(&mut l.retired, now_secs(), keep_secs, SNAPSHOT_KEEP_MAX);
                        let mut keep = l.retired.clone();
                        keep.push(s);
                        drop(local);
                        for old in gone {
                            a.delete_snapshot(&old, &keep).await;
                        }
                        a.persist().await;
                    }
                    Ok(None) => {}
                    Err(e) => {
                        warn!(app = %id, err = %e, "apps: snapshot failed");
                        if let Some(over) = e.downcast_ref::<snapshot::OverQuota>() {
                            l.state_bytes = over.0;
                            l.disk_checked = None;
                        }
                    }
                }
            }
        });
    }

    async fn take_snapshot(&self, id: &str) -> Result<Option<(SnapRef, Option<SnapRef>)>> {
        let (rec, secrets, epoch, prev) = {
            let local = self.0.local.read().await;
            let l = local.get(id).context("not held")?;
            (
                l.rec.clone(),
                l.secrets.clone(),
                l.epoch,
                l.snapshot.clone(),
            )
        };
        let (Some(path), Some(secrets)) = (rec.state_path.as_ref(), secrets) else {
            return Ok(None);
        };
        let n = match &prev {
            Some(p) if p.epoch == epoch => p.n + 1,
            _ => 1,
        };
        let taken_at = now_secs();
        let meta = SnapManifest::new(id, epoch, n, taken_at);
        let (manifest, bytes) = runtime::snapshot_state(
            path, &self.0.store, &secrets.key()?, meta, self.0.max_disk_bytes,
            self.pause_marker(id).as_deref(),
        ).await?;
        if let Some(l) = self.0.local.write().await.get_mut(id) {
            l.state_bytes = bytes;
        }
        let s = SnapRef {
            manifest,
            epoch,
            n,
            taken_at,
        };
        if prev
            .as_ref()
            .map(|p| p.manifest == s.manifest)
            .unwrap_or(false)
        {
            return Ok(Some((s, None)));
        }
        Ok(Some((s, prev)))
    }

    /// Delete an old snapshot's chunks that none of `keep` shares. Nothing
    /// is deleted when a kept snapshot cannot be read here (its pieces are
    /// then unknown).
    async fn delete_snapshot(&self, old: &SnapRef, keep: &[SnapRef]) {
        if keep.iter().any(|k| k.manifest == old.manifest) {
            return;
        }
        let Ok(m) = self.snap_manifest(&old.manifest).await else {
            return;
        };
        let Ok(index) = self.local_index(m).await else { return };
        let mut keep_pieces = HashSet::new();
        for k in keep {
            let Ok(m) = self.snap_manifest(&k.manifest).await else { return };
            let Ok(new) = self.local_index(m).await else { return };
            keep_pieces.extend(new.hashes().cloned());
        }
        for p in index.hashes().filter(|p| !keep_pieces.contains(*p)) {
            if let Ok(h) = Hash::from_hex(p) {
                let _ = self.0.store.delete(&h).await;
            }
        }
        if let Ok(h) = Hash::from_hex(&old.manifest) {
            let _ = self.0.store.delete(&h).await;
        }
    }

    /// Another live holder has a newer snapshot than this node.
    async fn behind_snapshot(&self, rec: &AppRecord, view: &HashMap<String, NodeView>) -> bool {
        if rec.state_path.is_none() {
            return false;
        }
        let Some((peer, s)) = placement::newest_snapshot(&rec.app_id, view) else {
            return false;
        };
        if peer == self.0.me {
            return false;
        }
        let mine = self
            .0
            .local
            .read()
            .await
            .get(&rec.app_id)
            .and_then(|l| l.snapshot.clone());
        !mine.map(|m| m.order() >= s.order()).unwrap_or(false)
    }

    /// Standby: pull the newest snapshot when a holder has one newer.
    async fn maybe_fetch_snapshot(&self, rec: &AppRecord, view: &HashMap<String, NodeView>) {
        self.fetch_newer_snapshot(rec, view, false).await;
    }

    /// Claim (`on`) or release the right to fetch a snapshot of `id`: the
    /// `busy` flag, or, for a fetch made while the image loads (`early`,
    /// when `busy` is taken by that load), the `fetching` flag. One fetch at
    /// a time either way.
    async fn fetch_gate(&self, id: &str, early: bool, on: bool) -> bool {
        let mut local = self.0.local.write().await;
        let Some(l) = local.get_mut(id) else { return false };
        match (on, early) {
            (true, true) if l.fetching => false,
            (true, false) if l.fetching || l.busy => false,
            (true, true) => {
                l.fetching = true;
                true
            }
            (true, false) => {
                l.busy = true;
                true
            }
            (false, true) => {
                l.fetching = false;
                true
            }
            (false, false) => {
                l.busy = false;
                true
            }
        }
    }

    /// [`Self::maybe_fetch_snapshot`]; `early` while the image still loads.
    async fn fetch_newer_snapshot(&self, rec: &AppRecord, view: &HashMap<String, NodeView>, early: bool) {
        if rec.state_path.is_none() {
            return;
        }
        let Some((peer, s)) = placement::newest_snapshot(&rec.app_id, view) else {
            return;
        };
        if peer == self.0.me {
            return;
        }
        let mine = self
            .0
            .local
            .read()
            .await
            .get(&rec.app_id)
            .and_then(|l| l.snapshot.clone());
        if mine
            .as_ref()
            .map(|m| m.order() >= s.order())
            .unwrap_or(false)
        {
            return;
        }
        let a = self.clone();
        let id = rec.app_id.clone();
        let others: Vec<String> = placement::holders(&id, view)
            .into_iter()
            .filter(|p| *p != peer && *p != a.0.me)
            .collect();
        tokio::spawn(async move {
            if !a.fetch_gate(&id, early, true).await {
                return;
            }
            let res = a.fetch_snapshot(&id, &peer, &others, &s).await;
            a.fetch_gate(&id, early, false).await;
            let mut local = a.0.local.write().await;
            if let Some(l) = local.get_mut(&id) {
                match res {
                    Ok(()) => {
                        l.snapshot_error = None;
                        l.snapshot_warned = None;
                        let old = l.snapshot.replace(s.clone());
                        // Snapshots this node kept from a time as primary are
                        // superseded by what the current primary sends.
                        let mut gone = std::mem::take(&mut l.retired);
                        gone.extend(old);
                        drop(local);
                        for old in gone {
                            a.delete_snapshot(&old, std::slice::from_ref(&s)).await;
                        }
                        a.persist().await;
                    }
                    Err(e) => {
                        // Said out loud, but not on every try: a standby
                        // that cannot take snapshots is not a copy of the
                        // app's state, and the owner has to hear why.
                        let why = snapshot_error_text(&e);
                        if warn_due(l.snapshot_warned, SNAPSHOT_WARN_EVERY) {
                            l.snapshot_warned = Some(Instant::now());
                            warn!(app = %id, err = %why, "apps: this standby cannot take the app's snapshot; a failover to it would lose state");
                        } else {
                            debug!(app = %id, err = %e, "apps: snapshot fetch");
                        }
                        let changed = l.snapshot_error.as_deref() != Some(why.as_str());
                        l.snapshot_error = Some(why);
                        drop(local);
                        if changed {
                            a.announce().await;
                        }
                    }
                }
            }
        });
    }

    async fn fetch_chunk(&self, hash: &Hash, peers: &[String]) -> Result<Vec<u8>> {
        if self.0.store.has(hash).await {
            return self.0.store.get(hash).await;
        }
        let req = ChunkRequest {
            chunk_hash: *hash,
            shard_index: None,
        };
        let mut last = "no peers".to_string();
        for p in peers {
            let Ok(pid) = p.parse::<c0mpute_net::PeerId>() else {
                continue;
            };
            match tokio::time::timeout(
                self.0.timing.fetch_timeout,
                self.0.net.fetch_from_peer(pid, &req),
            )
            .await
            {
                Ok(Ok(b)) if Hash::of(&b) == *hash => {
                    self.0.store.put(&b).await?;
                    return Ok(b);
                }
                Ok(Ok(_)) => last = format!("{p}: bytes do not match"),
                Ok(Err(e)) => last = format!("{p}: {e}"),
                Err(_) => last = format!("{p}: timed out"),
            }
        }
        anyhow::bail!("chunk {}: {last}", hash.to_hex())
    }

    async fn fetch_snapshot(&self, id: &str, peer: &str, others: &[String], s: &SnapRef) -> Result<()> {
        let mut peers = vec![peer.to_string()];
        peers.extend(others.iter().cloned());
        let mh = Hash::from_hex(&s.manifest)?;
        let m = SnapManifest::from_bytes(&self.fetch_chunk(&mh, &peers).await?)?;
        if m.app_id != id || (m.epoch, m.n) != (s.epoch, s.n) {
            anyhow::bail!("snapshot identity mismatch");
        }
        m.check_limit(self.0.max_disk_bytes)?;
        let (free, floor) = runtime::host_free().await;
        if m.size > free.saturating_sub(floor) {
            anyhow::bail!("not enough room to restore this snapshot");
        }
        let peers = &peers;
        let index = snapshot::Index::resolve(m, |h| async move { self.fetch_chunk(&h, peers).await }).await?;
        for p in &index.pieces {
            self.fetch_chunk(&Hash::from_hex(p)?, peers).await?;
        }
        Ok(())
    }

    /// The current secrets of `rec` this node can hand out: the ones an
    /// owner's CLI holds, the owner files of apps deployed from this machine
    /// (a worker), or its own copy as a holder, whichever matches the hash.
    async fn secrets_source(&self, rec: &AppRecord) -> Option<AppSecrets> {
        let hash = rec.secrets_hash.as_deref()?;
        let owned = self.0.owned.read().await.get(&rec.app_id).cloned();
        let files = self.0.owner_files.read().await.get(&rec.app_id).cloned();
        let held = self.0.local.read().await.get(&rec.app_id).and_then(|l| l.secrets.clone());
        [owned, files, held].into_iter().flatten().find(|s| s.hash() == hash)
    }

    /// Seal secrets to every holder that announces it lacks the current ones
    /// (rate-limited per peer): from the owner's CLI, the owner's machine
    /// (its worker reads the owner files), and every holder that has them.
    /// Sent both as gossip and straight to the holder over [`RPC_SEAL`], so a
    /// holder outside this node's gossip mesh still gets them.
    async fn seal_to_holders(&self, rec: &AppRecord, view: &HashMap<String, NodeView>) {
        let Some(hash) = rec.secrets_hash.clone() else {
            return;
        };
        let Some(secrets) = self.secrets_source(rec).await else {
            return;
        };
        for peer in holders_lacking(&rec.app_id, rec.seq, &self.0.me, view) {
            let Some(n) = view.get(&peer) else { continue };
            let key = (rec.app_id.clone(), peer.clone());
            if let Some(at) = self.0.sealed_to.read().await.get(&key)
                && at.elapsed() < Duration::from_secs(30)
            {
                continue;
            }
            let Some(ct) = seal_for(&self.0.x25519, &n.x25519, &rec.app_id, &secrets) else {
                continue;
            };
            self.0.sealed_to.write().await.insert(key, Instant::now());
            debug!(app = %rec.app_id, to = %peer, "apps: sealing secrets");
            let msg = AppsMsg::Seal {
                app_id: rec.app_id.clone(),
                secrets_hash: hash.clone(),
                to: peer.clone(),
                from_pub: self.0.x25519.public_hex.clone(),
                ct,
            };
            self.publish(&msg).await;
            if let (Ok(pid), Ok(body)) = (peer.parse::<c0mpute_net::PeerId>(), serde_json::to_vec(&msg)) {
                let net = self.0.net.clone();
                let app = rec.app_id.clone();
                tokio::spawn(async move {
                    match tokio::time::timeout(Duration::from_secs(20), net.rpc(pid, RPC_SEAL, body)).await {
                        Ok(Ok(r)) => debug!(app = %app, to = %pid, answer = %String::from_utf8_lossy(&r), "apps: secrets handed over"),
                        Ok(Err(e)) => debug!(app = %app, to = %pid, err = %e, "apps: direct seal failed (gossip carries it too)"),
                        Err(_) => debug!(app = %app, to = %pid, "apps: direct seal timed out (gossip carries it too)"),
                    }
                });
            }
        }
    }

    /// Owner side (`c0mpute apps reseal`, and before a deploy gives up):
    /// seal the current secrets to every holder lacking them right now,
    /// ignoring the per-peer rate limit. Returns the holders sealed to.
    pub async fn seal_now(&self, app_id: &str) -> Vec<String> {
        let Some(rec) = self.record(app_id).await else {
            return Vec::new();
        };
        let view = scoped(&rec, &self.live_view().await);
        let lacking = holders_lacking(app_id, rec.seq, &self.0.me, &view);
        {
            let mut sealed = self.0.sealed_to.write().await;
            for p in &lacking {
                sealed.remove(&(app_id.to_string(), p.clone()));
            }
        }
        if self.secrets_source(&rec).await.is_none() {
            return Vec::new();
        }
        self.seal_to_holders(&rec, &view).await;
        lacking
    }

    /// Per-holder state of an app, as the live view says.
    pub async fn holder_states(&self, rec: &AppRecord) -> Vec<HolderState> {
        let view = scoped(rec, &self.live_view().await);
        holder_states(rec, &view)
    }

    // ── queries ──────────────────────────────────────────────────────────

    pub async fn record(&self, app_id: &str) -> Option<AppRecord> {
        self.0.records.read().await.get(app_id).cloned()
    }

    /// Ask connected peers for a record this node has not heard yet.
    pub async fn lookup_record(&self, app_id: &str) -> Option<AppRecord> {
        if let Some(r) = self.record(app_id).await {
            return Some(r);
        }
        for p in self.0.net.connected_peers().await.into_iter().take(12) {
            let Ok(Ok(body)) = tokio::time::timeout(
                Duration::from_secs(5),
                self.0.net.rpc(p, RPC_RECORD, app_id.as_bytes().to_vec()),
            )
            .await
            else {
                continue;
            };
            if let Ok(rec) = serde_json::from_slice::<AppRecord>(&body)
                && rec.app_id == app_id
                && self.apply_record(rec.clone()).await
            {
                return Some(rec);
            }
        }
        self.record(app_id).await
    }

    pub async fn info(&self, rec: &AppRecord, view: &HashMap<String, NodeView>) -> AppInfo {
        let view = &scoped(rec, view);
        let holders = placement::holders(&rec.app_id, view);
        let p = placement::primary(&rec.app_id, rec.needs_secrets(), view);
        let (primary, epoch, healthy) = match &p {
            Primary::Running { peer, epoch } => (
                Some(peer.clone()),
                *epoch,
                view.get(peer)
                    .and_then(|n| n.apps.get(&rec.app_id))
                    .map(|a| a.healthy)
                    .unwrap_or(false),
            ),
            _ => (None, 0, false),
        };
        let redundancy = placement::redundancy_for(
            &rec.app_id,
            &rec.owner,
            rec.seq,
            rec.replicas as usize,
            rec.memory_mb,
            rec.needs_secrets(),
            rec.state_path.is_some(),
            view,
        );
        let mut warnings = redundancy.warnings(rec.hosts.len());
        let unseen = rec.hosts.iter().filter(|h| !view.contains_key(*h)).count();
        if unseen > 0 {
            warnings.push(format!(
                "{unseen} of the {} peer(s) on its host list are not live apps nodes right now",
                rec.hosts.len()
            ));
        }
        let holder_states = holder_states(rec, view);
        warnings.extend(behind_warnings(rec, &holder_states));
        warnings.extend(state_warnings(&holder_states));
        AppInfo {
            holder_states,
            redundancy,
            warnings,
            app_id: rec.app_id.clone(),
            name: rec.name.clone(),
            owner: rec.owner.clone(),
            seq: rec.seq,
            replicas: rec.replicas,
            holders,
            primary,
            epoch,
            healthy,
            snapshot: placement::newest_snapshot(&rec.app_id, view).map(|(_, s)| s),
            domains: rec.domains.clone(),
            path: format!("/a/{}/", rec.app_id),
            error: self.0.local.read().await.get(&rec.app_id).and_then(|l| l.error.clone()),
        }
    }

    pub async fn apps(&self) -> Vec<AppInfo> {
        let view = self.live_view().await;
        let records: Vec<AppRecord> = self
            .0
            .records
            .read()
            .await
            .values()
            .filter(|r| !r.deleted)
            .cloned()
            .collect();
        let mut out = Vec::with_capacity(records.len());
        for r in &records {
            out.push(self.info(r, &view).await);
        }
        out.sort_by(|a, b| a.name.cmp(&b.name).then(a.app_id.cmp(&b.app_id)));
        out
    }

    /// Owner side: the last `tail` log lines from the primary.
    pub async fn logs(&self, app_id: &str, tail: u32) -> Result<String> {
        let rec = self.lookup_record(app_id).await.context("unknown app")?;
        let view = scoped(&rec, &self.live_view().await);
        let peer = placement::primary(app_id, rec.needs_secrets(), &view)
            .peer()
            .map(str::to_string)
            .context("no primary is running this app right now")?;
        let pid: c0mpute_net::PeerId = peer.parse().map_err(|_| anyhow!("bad peer id"))?;
        let body = serde_json::to_vec(&serde_json::json!({"app_id": app_id, "tail": tail}))?;
        let out = self.0.net.rpc(pid, RPC_LOGS, body).await?;
        Ok(String::from_utf8_lossy(&out).into_owned())
    }

    // ── serving ──────────────────────────────────────────────────────────

    /// Forward one request to the app: round-robin over every holder serving
    /// a stateless app, else to its primary (local or over libp2p).
    pub async fn forward(&self, req: proxy::HttpReq) -> Response {
        let Some(rec) = self.lookup_record(&req.app_id).await.filter(|r| !r.deleted) else {
            return (StatusCode::NOT_FOUND, "no such app").into_response();
        };
        let view = scoped(&rec, &self.live_view().await);
        if rec.state_path.is_none() {
            let serving = placement::serving(&rec.app_id, rec.seq, &view);
            if !serving.is_empty() {
                return self.forward_sticky(req, &rec.app_id, &serving).await;
            }
        }
        let primary = placement::primary(&rec.app_id, rec.needs_secrets(), &view);
        let (order, min_epoch) = stateful_order(&rec.app_id, primary.peer(), &view);
        if order.is_empty() {
            return proxy::unavailable("this app has no running copy right now");
        }
        let mut req = req;
        req.min_epoch = min_epoch;
        match self.forward_round_robin(&req, &order).await {
            (resp, Some(_)) => resp,
            (_, None) => proxy::unavailable("the app's primary did not answer; failover may be in progress"),
        }
    }

    /// Try `order` (round-robin first, the rest as failover) until one
    /// answers. A holder that says it is not serving the app (stopped since
    /// the view was gossiped) is always skipped; a holder that cannot be
    /// reached is skipped only for methods safe to repeat, since a request
    /// that failed in transit may still have reached the app.
    async fn forward_round_robin(&self, req: &proxy::HttpReq, order: &[String]) -> (Response, Option<String>) {
        let retry_on_error = proxy::idempotent(&req.method);
        let Ok(body) = serde_json::to_vec(req) else {
            return ((StatusCode::BAD_REQUEST, "bad request").into_response(), None);
        };
        for (index, peer) in order.iter().enumerate() {
            let another = index + 1 < order.len();
            let resp = if *peer == self.0.me {
                self.serve_local(req).await
            } else {
                let Ok(pid) = peer.parse::<c0mpute_net::PeerId>() else {
                    continue;
                };
                // A connection to a holder can drop mid-request ("closed before a
                // response was received", "failed to dial") while the holder is fine.
                // With one holder there is no next peer to fail over to, so a request
                // safe to repeat is tried on the same holder again before moving on.
                let mut answer = None;
                let attempts = if another { 1 } else { FORWARD_ATTEMPTS };
                for attempt in 0..attempts {
                    match self.0.net.rpc(pid, RPC_HTTP, body.clone()).await {
                        Ok(b) => {
                            answer = Some(b);
                            break;
                        }
                        Err(e) => {
                            debug!(app = %req.app_id, %peer, attempt, err = %e, "apps: forward failed");
                            if !retry_on_error {
                                return (proxy::unavailable("the app's holder did not answer"), None);
                            }
                            if attempt + 1 < attempts {
                                tokio::time::sleep(FORWARD_RETRY_PAUSE * (attempt + 1)).await;
                            }
                        }
                    }
                }
                let Some(b) = answer else { continue };
                match serde_json::from_slice::<proxy::HttpResp>(&b) {
                    Ok(r) => r,
                    Err(_) if retry_on_error => continue,
                    Err(_) => return (proxy::unavailable("the app sent a malformed answer"), None),
                }
            };
            if proxy::not_serving(&resp) {
                continue;
            }
            return (proxy::into_response(resp), Some(peer.clone()));
        }
        (proxy::unavailable("no holder of this app answered"), None)
    }

    /// Sticky round robin over the holders serving a stateless app. Such an
    /// app keeps no state on disk, but may well keep sessions in memory, so
    /// a visitor stays on one holder: the one their affinity cookie names
    /// while it still serves the app, else the first in their rendezvous
    /// order (by address), so different visitors spread over every holder.
    /// The cookie is (re)set whenever another holder answers. With no
    /// address to go by, requests rotate.
    async fn forward_sticky(&self, mut req: proxy::HttpReq, app_id: &str, serving: &[String]) -> Response {
        let pinned = proxy::cookie(&req, proxy::AFFINITY_COOKIE).filter(|p| serving.contains(p));
        proxy::strip_cookie(&mut req, proxy::AFFINITY_COOKIE);
        let key = proxy::client_key(&req);
        let mut order = if key.is_empty() {
            let turn = self.0.turn.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
            placement::rotated(serving, turn)
        } else {
            placement::affine(app_id, &key, serving)
        };
        if let Some(p) = &pinned {
            order.retain(|x| x != p);
            order.insert(0, p.clone());
        }
        let (mut resp, answered) = self.forward_round_robin(&req, &order).await;
        if let Some(peer) = answered
            && pinned.as_deref() != Some(peer.as_str())
            && let Ok(v) = header::HeaderValue::from_str(&proxy::affinity_set_cookie(&req, &peer))
        {
            resp.headers_mut().append(header::SET_COOKIE, v);
        }
        resp
    }

    async fn serve_local(&self, req: &proxy::HttpReq) -> proxy::HttpResp {
        match self.local_port(req).await {
            Ok(p) => proxy::forward_local(p, req).await,
            Err(msg) => not_serving(msg),
        }
    }

    /// The loopback port of this node's container for the request, or why
    /// this node does not serve it.
    async fn local_port(&self, req: &proxy::HttpReq) -> Result<u16, &'static str> {
        let (port, failing) = {
            let local = self.0.local.read().await;
            match local
                .get(&req.app_id)
                .filter(|l| l.role == AppRole::Primary && l.running_seq.is_some() && l.epoch >= req.min_epoch)
            {
                Some(l) => (l.host_port, fail_fast(l.was_healthy, l.unhealthy, l.standby_ready)),
                None => (None, false),
            }
        };
        match port {
            _ if failing => Err("this app's primary is failing its health checks; a standby is taking over"),
            Some(p) => Ok(p),
            None => Err("not the primary for this app"),
        }
    }

    // ── streamed requests (WebSockets, SSE) ─────────────────────────────

    /// Accept streamed requests on [`stream::PROTOCOL`] and say so in the
    /// gossip, so gateways send them here.
    fn spawn_stream_server(&self) {
        use futures::StreamExt;
        let mut incoming = match self.0.net.stream_control().accept(stream::PROTOCOL) {
            Ok(i) => i,
            Err(e) => {
                warn!(err = %e, "apps: cannot accept streamed requests; WebSockets and SSE to apps here go buffered");
                return;
            }
        };
        self.0.streams.store(true, std::sync::atomic::Ordering::Relaxed);
        let a = self.clone();
        tokio::spawn(async move {
            while let Some((peer, s)) = incoming.next().await {
                let a = a.clone();
                tokio::spawn(async move {
                    if let Err(e) = a.serve_stream(s).await {
                        debug!(%peer, err = %format!("{e:#}"), "apps: stream refused");
                    }
                });
            }
        });
    }

    /// Holder side of one streamed request.
    async fn serve_stream<S: stream::Duplex>(&self, mut s: S) -> Result<()> {
        let hello = stream::read_hello(&mut s).await?;
        let app = hello.req.app_id.clone();
        let port = match self.local_port(&hello.req).await {
            Ok(p) => p,
            Err(why) => {
                stream::refuse(s).await;
                anyhow::bail!("{app}: {why}");
            }
        };
        let limits = &self.0.stream_limits;
        let (slot, drain) = match self.0.held_streams.admit(&app, limits.per_app) {
            Ok(x) => x,
            Err(why) => {
                stream::refuse(s).await;
                anyhow::bail!("{app}: {why}");
            }
        };
        let end = stream::serve(s, port, &hello, limits, drain).await;
        drop(slot);
        debug!(app = %app, upgrade = ?hello.upgrade, ?end, "apps: stream closed");
        Ok(())
    }

    /// A stream to `peer`'s holder side: a libp2p stream, or an in-memory
    /// pipe when `peer` is this node. `Err(true)`: the peer does not speak
    /// [`stream::PROTOCOL`] (an older node).
    async fn stream_to(&self, peer: &str) -> std::result::Result<Box<dyn stream::Duplex>, bool> {
        if peer == self.0.me {
            let (a, b) = tokio::io::duplex(256 * 1024);
            let me = self.clone();
            tokio::spawn(async move {
                if let Err(e) = me.serve_stream(stream::Compat(b)).await {
                    debug!(err = %format!("{e:#}"), "apps: local stream refused");
                }
            });
            return Ok(Box::new(stream::Compat(a)));
        }
        let pid: c0mpute_net::PeerId = peer.parse().map_err(|_| false)?;
        let timeout = Duration::from_secs(10);
        if self.0.net.reach(pid, timeout).await.is_err() {
            return Err(false);
        }
        match tokio::time::timeout(timeout, self.0.net.stream_control().open_stream(pid, stream::PROTOCOL)).await {
            Ok(Ok(s)) => Ok(Box::new(s)),
            Ok(Err(libp2p_stream::OpenStreamError::UnsupportedProtocol(_))) => Err(true),
            _ => Err(false),
        }
    }

    /// Forward a request that wants streaming ([`stream::Mode`]) to the
    /// same holder a buffered request would reach. Holders that do not
    /// announce streams, or refuse the protocol, get it buffered instead
    /// (today's path: an upgrade is then answered as a plain GET).
    pub async fn forward_stream(
        &self,
        req: proxy::HttpReq,
        mode: stream::Mode,
        on_upgrade: Option<hyper::upgrade::OnUpgrade>,
    ) -> Response {
        let limits = self.0.stream_limits.clone();
        if !limits.enabled {
            return self.forward(req).await;
        }
        let Some(rec) = self.lookup_record(&req.app_id).await.filter(|r| !r.deleted) else {
            return (StatusCode::NOT_FOUND, "no such app").into_response();
        };
        let view = scoped(&rec, &self.live_view().await);
        let orig = req.clone();
        let mut req = req;
        let mut pinned = None;
        let order = match placement::serving(&rec.app_id, rec.seq, &view) {
            serving if rec.state_path.is_none() && !serving.is_empty() => {
                pinned = proxy::cookie(&req, proxy::AFFINITY_COOKIE).filter(|p| serving.contains(p));
                proxy::strip_cookie(&mut req, proxy::AFFINITY_COOKIE);
                let key = proxy::client_key(&req);
                let mut order = if key.is_empty() {
                    let turn = self.0.turn.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    placement::rotated(&serving, turn)
                } else {
                    placement::affine(&rec.app_id, &key, &serving)
                };
                if let Some(p) = &pinned {
                    order.retain(|x| x != p);
                    order.insert(0, p.clone());
                }
                order
            }
            _ => {
                let primary = placement::primary(&rec.app_id, rec.needs_secrets(), &view);
                let (order, min_epoch) = stateful_order(&rec.app_id, primary.peer(), &view);
                req.min_epoch = min_epoch;
                order
            }
        };
        if order.is_empty() {
            return proxy::unavailable("this app has no running copy right now");
        }
        let capable: Vec<String> = order
            .into_iter()
            .filter(|p| view.get(p).is_some_and(|n| n.streams))
            .collect();
        if capable.is_empty() {
            return self.forward(orig).await;
        }
        let Some(slots) = self.0.gate.admit(&rec.app_id, &limits) else {
            return proxy::unavailable("too many open streams through this gateway");
        };
        let upgrade = match &mode {
            stream::Mode::Upgrade(p) => Some(p.clone()),
            stream::Mode::Stream => None,
        };
        let hello = stream::Hello { v: 1, req, upgrade: upgrade.clone() };
        let retry = proxy::idempotent(&hello.req.method);
        let mut on_upgrade = on_upgrade;
        let mut unsupported = 0usize;
        for peer in &capable {
            let mut s = match self.stream_to(peer).await {
                Ok(s) => s,
                Err(old) => {
                    unsupported += old as usize;
                    continue;
                }
            };
            let head = match stream::open(&mut s, &hello, &limits).await {
                Ok(h) if h.not_serving => continue,
                Ok(h) => h,
                Err(e) => {
                    debug!(app = %rec.app_id, %peer, err = %format!("{e:#}"), "apps: stream to holder failed");
                    if retry {
                        continue;
                    }
                    return proxy::unavailable("the app's holder did not answer");
                }
            };
            let up = match (on_upgrade.take(), &upgrade) {
                (Some(o), Some(p)) => Some((o, p.clone())),
                _ => None,
            };
            let status = head.status;
            let mut resp = stream::respond(head, s, up, &limits, slots);
            if status != 101
                && rec.state_path.is_none()
                && pinned.as_deref() != Some(peer.as_str())
                && let Ok(v) = header::HeaderValue::from_str(&proxy::affinity_set_cookie(&hello.req, peer))
            {
                resp.headers_mut().append(header::SET_COOKIE, v);
            }
            return resp;
        }
        if unsupported == capable.len() {
            drop(slots);
            return self.forward(orig).await;
        }
        proxy::unavailable("no holder of this app answered")
    }

    /// Before the container is replaced (a redeploy): refuse new streams to
    /// it, SIGTERM it so the app can close its WebSockets itself, and give
    /// open streams [`stream::Limits::grace`] to end. Streams left open then
    /// get a close frame from the holder. Nothing to do with none open.
    async fn drain_streams(&self, id: &str) {
        let open = self.0.held_streams.open(id);
        if open == 0 {
            return;
        }
        let grace = self.0.stream_limits.grace;
        info!(app = %id, open, grace_secs = grace.as_secs(), "apps: draining open streams before replacing the container");
        let stop = async {
            if let Err(e) = runtime::stop(id, grace).await {
                debug!(app = %id, err = %e, "apps: graceful stop failed; removing anyway");
            }
        };
        let (closed, ()) = tokio::join!(self.0.held_streams.drain(id, grace), stop);
        info!(app = %id, closed, left = self.0.held_streams.open(id), "apps: streams drained");
    }

    /// Serve a request whose Host is a custom domain of an app. `None` when
    /// no app claims the host (the caller serves it some other way).
    pub async fn serve_host(&self, host: &str, req: Request) -> Result<Response, Request> {
        let candidates: Vec<AppRecord> = self
            .0
            .records
            .read()
            .await
            .values()
            .filter(|r| !r.deleted && r.domains.iter().any(|d| d == host))
            .cloned()
            .collect();
        for rec in candidates {
            if self.0.dns.confirms_app(host, &rec.app_id).await {
                let path = req
                    .uri()
                    .path_and_query()
                    .map(|p| p.as_str().to_string())
                    .unwrap_or_else(|| "/".into());
                return Ok(self
                    .proxy_request(&rec.app_id, &path, Some(host), req, None)
                    .await);
            }
        }
        Err(req)
    }

    async fn proxy_request(
        &self,
        app_id: &str,
        path: &str,
        host: Option<&str>,
        req: Request,
        prefix: Option<String>,
    ) -> Response {
        let mode = stream::mode(req.method(), req.headers());
        let (mut parts, body) = req.into_parts();
        // The visitor's connection, to take over for an upgrade (absent over
        // HTTP/2, where the request then goes buffered as before).
        let on_upgrade = match mode {
            Some(stream::Mode::Upgrade(_)) => parts.extensions.remove::<hyper::upgrade::OnUpgrade>(),
            _ => None,
        };
        let Ok(bytes) = axum::body::to_bytes(body, proxy::MAX_REQUEST_BODY).await else {
            return (
                StatusCode::PAYLOAD_TOO_LARGE,
                "request body too large for an app",
            )
                .into_response();
        };
        let client = parts
            .headers
            .get("x-forwarded-for")
            .and_then(|v| v.to_str().ok())
            .map(str::to_string);
        let proto = parts
            .headers
            .get("x-forwarded-proto")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("http")
            .to_string();
        let mut env = match proxy::wrap(
            app_id,
            &parts.method,
            path,
            &parts.headers,
            bytes.to_vec(),
            host,
            &proto,
            client.as_deref(),
        ) {
            Ok(e) => e,
            Err(e) => return (StatusCode::BAD_REQUEST, e.to_string()).into_response(),
        };
        if let Some(p) = prefix {
            env.headers.push(("x-forwarded-prefix".into(), p));
        }
        // A sandbox process preview (DIP 0055): no record, an app id bound to
        // the key of the rent host that runs it, found through c0mpute.com.
        if self.record(app_id).await.is_none()
            && let Some(peer) = crate::rent_sandbox::resolve_preview(app_id).await
        {
            return match mode {
                Some(stream::Mode::Upgrade(_)) if on_upgrade.is_none() => self.forward_preview(&peer, &env).await,
                Some(m) => self.forward_preview_stream(&peer, env, m, on_upgrade).await,
                None => self.forward_preview(&peer, &env).await,
            };
        }
        match mode {
            Some(stream::Mode::Upgrade(_)) if on_upgrade.is_none() => self.forward(env).await,
            Some(m) => self.forward_stream(env, m, on_upgrade).await,
            None => self.forward(env).await,
        }
    }

    /// A streamed sandbox preview request (a WebSocket, SSE) to the rent
    /// host that runs it, on [`crate::rent_sandbox::PREVIEW_STREAM`]. A host
    /// that does not speak it (an older node) gets the request buffered.
    async fn forward_preview_stream(
        &self,
        peer: &str,
        req: proxy::HttpReq,
        mode: stream::Mode,
        on_upgrade: Option<hyper::upgrade::OnUpgrade>,
    ) -> Response {
        let limits = crate::rent_sandbox::preview_limits(self.0.stream_limits.enabled);
        if !limits.enabled {
            return self.forward_preview(peer, &req).await;
        }
        let Some(slots) = self.0.gate.admit(&req.app_id, &limits) else {
            return proxy::unavailable("too many open streams through this gateway");
        };
        let mut s: Box<dyn stream::Duplex> = if peer == self.0.me {
            let (a, b) = tokio::io::duplex(256 * 1024);
            tokio::spawn(async move {
                if let Err(e) = crate::rent_sandbox::serve_preview_stream(stream::Compat(b)).await {
                    debug!(err = %format!("{e:#}"), "apps: local preview stream refused");
                }
            });
            Box::new(stream::Compat(a))
        } else {
            let Ok(pid) = peer.parse::<c0mpute_net::PeerId>() else {
                return proxy::unavailable("bad preview host");
            };
            let timeout = Duration::from_secs(10);
            if self.0.net.reach(pid, timeout).await.is_err() {
                return proxy::unavailable("the sandbox process behind this preview did not answer");
            }
            match tokio::time::timeout(timeout, self.0.net.stream_control().open_stream(pid, crate::rent_sandbox::PREVIEW_STREAM)).await {
                Ok(Ok(s)) => Box::new(s),
                Ok(Err(libp2p_stream::OpenStreamError::UnsupportedProtocol(_))) => {
                    drop(slots);
                    return self.forward_preview(peer, &req).await;
                }
                _ => return proxy::unavailable("the sandbox process behind this preview did not answer"),
            }
        };
        let upgrade = match &mode {
            stream::Mode::Upgrade(p) => Some(p.clone()),
            stream::Mode::Stream => None,
        };
        let hello = stream::Hello { v: 1, req, upgrade: upgrade.clone() };
        let head = match stream::open(&mut s, &hello, &limits).await {
            Ok(h) if h.not_serving => return proxy::unavailable("this sandbox preview is not running on its host"),
            Ok(h) => h,
            Err(e) => {
                debug!(app = %hello.req.app_id, %peer, err = %format!("{e:#}"), "apps: preview stream failed");
                return proxy::unavailable("the sandbox process behind this preview did not answer");
            }
        };
        let up = match (on_upgrade, upgrade) {
            (Some(o), Some(p)) => Some((o, p)),
            _ => None,
        };
        stream::respond(head, s, up, &limits, slots)
    }

    /// Send a sandbox preview request to the rent host that runs it (buffered;
    /// WebSockets and SSE go [`Self::forward_preview_stream`]).
    async fn forward_preview(&self, peer: &str, req: &proxy::HttpReq) -> Response {
        if peer == self.0.me {
            return proxy::into_response(crate::rent_sandbox::serve_preview(req).await);
        }
        let (Ok(pid), Ok(body)) = (peer.parse::<c0mpute_net::PeerId>(), serde_json::to_vec(req)) else {
            return proxy::unavailable("bad preview host");
        };
        match self.0.net.rpc(pid, crate::rent_sandbox::PREVIEW_RPC, body).await {
            Ok(b) => match serde_json::from_slice::<proxy::HttpResp>(&b) {
                Ok(r) => proxy::into_response(r),
                Err(_) => proxy::unavailable("the preview's host sent a malformed answer"),
            },
            Err(e) => {
                debug!(app = %req.app_id, %peer, err = %e, "apps: preview forward failed");
                proxy::unavailable("the sandbox process behind this preview did not answer")
            }
        }
    }

    /// Gossip the hours of use that ended since the last call, and keep them.
    async fn publish_usage(&self) {
        let now = now_secs();
        let done = self.0.meter.lock().expect("meter").take_finished(&self.0.me, self.0.rates, now);
        if done.is_empty() {
            return;
        }
        {
            let mut book = self.0.book.lock().expect("book");
            for r in &done {
                book.apply(&self.0.me, r.clone(), now);
            }
        }
        for chunk in done.chunks(usage::REPORTS_PER_MESSAGE) {
            info!(reports = chunk.len(), "apps: usage metered");
            let msg = AppsMsg::Usage { reports: chunk.to_vec() };
            if let Ok(bytes) = serde_json::to_vec(&msg)
                && let Err(e) = self.0.net.publish(TOPIC, bytes).await
            {
                debug!(err = %e, "apps: usage gossip failed");
            }
        }
    }

    /// Usage reports for hours starting in `[from, to)`.
    pub fn usage_between(&self, from: u64, to: u64) -> Vec<usage::UsageReport> {
        self.0.book.lock().expect("book").between(from, to)
    }

    pub fn router(&self) -> Router {
        Router::new()
            .route("/apps/v1/usage", get(api_usage))
            .route("/apps/v1/apps", get(api_list))
            .route("/apps/v1/apps/{id}", get(api_get))
            .route("/apps/v1/records", post(api_post_record))
            .route("/a/{app}", any(redirect_root))
            .route("/a/{app}/", any(proxy_root))
            .route("/a/{app}/{*path}", any(proxy_path))
            .with_state(self.clone())
    }
}

#[derive(Deserialize)]
struct UsageQuery {
    from: Option<u64>,
    to: Option<u64>,
}

/// `GET /apps/v1/usage?from=&to=` (unix seconds, at most 24 h; default the
/// last full hour): every hour of app use this node heard, as metered and
/// gossiped (signed) by the node that ran it, priced at that node's rates.
async fn api_usage(State(a): State<Apps>, axum::extract::Query(q): axum::extract::Query<UsageQuery>) -> Response {
    let now = now_secs();
    let to = q.to.unwrap_or(now / usage::HOUR_SECS * usage::HOUR_SECS);
    let from = q.from.unwrap_or(to.saturating_sub(usage::HOUR_SECS));
    if from >= to || to - from > usage::KEEP_HOURS * usage::HOUR_SECS {
        return (StatusCode::BAD_REQUEST, axum::Json(serde_json::json!({"error": "need from < to and a window of at most 24 h"}))).into_response();
    }
    axum::Json(serde_json::json!({ "from": from, "to": to, "usage": a.usage_between(from, to) })).into_response()
}

async fn api_list(State(a): State<Apps>) -> Response {
    axum::Json(serde_json::json!({ "apps": a.apps().await })).into_response()
}

async fn api_get(State(a): State<Apps>, AxPath(id): AxPath<String>) -> Response {
    let Some(rec) = a.lookup_record(&id).await else {
        return (
            StatusCode::NOT_FOUND,
            axum::Json(serde_json::json!({"error": "no such app"})),
        )
            .into_response();
    };
    let view = a.live_view().await;
    let info = a.info(&rec, &view).await;
    axum::Json(serde_json::json!({ "app": info, "record": rec })).into_response()
}

/// Accept an owner-signed record from any client that can sign one.
async fn api_post_record(State(a): State<Apps>, body: axum::body::Bytes) -> Response {
    let Ok(rec) = serde_json::from_slice::<AppRecord>(&body) else {
        return (
            StatusCode::BAD_REQUEST,
            axum::Json(serde_json::json!({"error": "not an app record"})),
        )
            .into_response();
    };
    match a.publish_record(rec.clone()).await {
        Ok(()) => (
            StatusCode::ACCEPTED,
            axum::Json(serde_json::json!({"app_id": rec.app_id, "seq": rec.seq})),
        )
            .into_response(),
        Err(e) => (
            StatusCode::BAD_REQUEST,
            axum::Json(serde_json::json!({"error": e.to_string()})),
        )
            .into_response(),
    }
}

async fn redirect_root(AxPath(app): AxPath<String>, uri: axum::http::Uri) -> Response {
    if !record::valid_app_id(&app) {
        return (StatusCode::NOT_FOUND, "not found").into_response();
    }
    let q = uri.query().map(|q| format!("?{q}")).unwrap_or_default();
    Redirect::permanent(&format!("/a/{app}/{q}")).into_response()
}

async fn proxy_root(State(a): State<Apps>, AxPath(app): AxPath<String>, req: Request) -> Response {
    proxy_to(a, app, String::new(), req).await
}

async fn proxy_path(
    State(a): State<Apps>,
    AxPath((app, path)): AxPath<(String, String)>,
    req: Request,
) -> Response {
    proxy_to(a, app, path, req).await
}

async fn proxy_to(a: Apps, app: String, path: String, req: Request<Body>) -> Response {
    if !record::valid_app_id(&app) {
        return (StatusCode::NOT_FOUND, "not found").into_response();
    }
    let host = req
        .headers()
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let q = req
        .uri()
        .query()
        .map(|q| format!("?{q}"))
        .unwrap_or_default();
    let full = format!("/{path}{q}");
    a.proxy_request(&app, &full, host.as_deref(), req, Some(format!("/a/{app}")))
        .await
}

/// Lets the hosting fallback hand custom-domain requests to apps first.
#[async_trait::async_trait]
impl crate::hosting::HostHook for Apps {
    async fn serve_host(&self, host: &str, req: Request) -> Result<Response, Request> {
        Apps::serve_host(self, host, req).await
    }
}

struct HttpHandler(Apps);

#[async_trait::async_trait]
impl RpcHandler for HttpHandler {
    async fn handle(
        &self,
        _peer: c0mpute_net::PeerId,
        body: Vec<u8>,
    ) -> std::result::Result<Vec<u8>, String> {
        let req: proxy::HttpReq =
            serde_json::from_slice(&body).map_err(|_| "bad request".to_string())?;
        let resp = self.0.serve_local(&req).await;
        serde_json::to_vec(&resp).map_err(|e| e.to_string())
    }
}

struct LogsHandler(Apps);

#[async_trait::async_trait]
impl RpcHandler for LogsHandler {
    async fn handle(
        &self,
        peer: c0mpute_net::PeerId,
        body: Vec<u8>,
    ) -> std::result::Result<Vec<u8>, String> {
        #[derive(Deserialize)]
        struct Q {
            app_id: String,
            tail: u32,
        }
        let q: Q = serde_json::from_slice(&body).map_err(|_| "bad request".to_string())?;
        let rec = self.0.record(&q.app_id).await.ok_or("unknown app")?;
        if rec.owner_peer().as_deref() != Some(peer.to_base58().as_str()) {
            return Err("only the app's owner may read its logs".into());
        }
        if !self.0.0.local.read().await.contains_key(&q.app_id) {
            return Err("this node does not hold the app".into());
        }
        runtime::logs(&q.app_id, q.tail)
            .await
            .map(String::into_bytes)
            .map_err(|e| e.to_string())
    }
}

/// [`RPC_SEAL`]: an [`AppsMsg::Seal`] handed straight to this holder.
struct SealHandler(Apps);

#[async_trait::async_trait]
impl RpcHandler for SealHandler {
    async fn handle(
        &self,
        peer: c0mpute_net::PeerId,
        body: Vec<u8>,
    ) -> std::result::Result<Vec<u8>, String> {
        let Ok(AppsMsg::Seal {
            app_id,
            secrets_hash,
            to,
            from_pub,
            ct,
        }) = serde_json::from_slice::<AppsMsg>(&body)
        else {
            return Err("not a seal".into());
        };
        if to != self.0.0.me {
            return Err("sealed to another node".into());
        }
        let took = self
            .0
            .open_seal(&peer.to_base58(), &app_id, &secrets_hash, &from_pub, &ct)
            .await;
        Ok(if took { b"taken".to_vec() } else { b"not taken".to_vec() })
    }
}

struct NodeHandler(Apps);

#[async_trait::async_trait]
impl RpcHandler for NodeHandler {
    async fn handle(
        &self,
        _peer: c0mpute_net::PeerId,
        _body: Vec<u8>,
    ) -> std::result::Result<Vec<u8>, String> {
        if self.0.is_stopped() {
            return Err("stopped".into());
        }
        let msg = self.0.node_msg(self.0.my_view().await).await;
        serde_json::to_vec(&msg).map_err(|e| e.to_string())
    }
}

struct RecordHandler(Apps);

#[async_trait::async_trait]
impl RpcHandler for RecordHandler {
    async fn handle(
        &self,
        _peer: c0mpute_net::PeerId,
        body: Vec<u8>,
    ) -> std::result::Result<Vec<u8>, String> {
        let id = String::from_utf8(body).map_err(|_| "bad id".to_string())?;
        let rec = self.0.record(id.trim()).await.ok_or("unknown app")?;
        serde_json::to_vec(&rec).map_err(|e| e.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    fn held(seq: u64, ready: bool, has_secrets: bool) -> HeldApp {
        HeldApp {
            app_id: "a".into(),
            seq,
            role: AppRole::Standby,
            epoch: 1,
            snapshot: None,
            healthy: false,
            has_secrets,
            ready,
            wal: None,
            base: None,
            tenure: None,
            state_error: None,
            snapshot_error: None,
        }
    }

    fn test_record() -> AppRecord {
        let kp = c0mpute_net::libp2p::identity::Keypair::generate_ed25519();
        AppRecord::sign(&kp, record::tests::spec("api"), 1).unwrap()
    }

    /// #896, 2026-12-22: `apps hosts --set` took the primary off the list; it
    /// dropped the app and its ten snapshots at once, and the remaining
    /// holder, which had none of them, started the app empty.
    #[test]
    fn a_holder_taken_off_the_host_list_keeps_its_copy_until_a_listed_holder_has_it() {
        let snap = |n: u64| Some(SnapRef { manifest: format!("m{n}"), epoch: 1, n, taken_at: 1_000 + n });
        let mine = snap(10).unwrap();
        let listed = |p: &str| p == "wiley";
        let with = |s: Option<SnapRef>| view(&[("wiley", HeldApp { snapshot: s, ..held(1, false, true) })]);
        assert!(!handover_done("a", "vienna", &mine, listed, &with(None)), "the listed holder has nothing yet");
        assert!(!handover_done("a", "vienna", &mine, listed, &with(snap(9))), "it has an older snapshot");
        assert!(handover_done("a", "vienna", &mine, listed, &with(snap(10))));
        // The new primary's own snapshots (a later epoch) count as newer.
        let later = Some(SnapRef { manifest: "n".into(), epoch: 2, n: 1, taken_at: 2_000 });
        assert!(handover_done("a", "vienna", &mine, listed, &with(later)));
        // A holder that is not on the list does not count, nor does this node.
        let other = view(&[("elsewhere", HeldApp { snapshot: snap(10), ..held(1, true, true) }), ("vienna", HeldApp { snapshot: snap(10), ..held(1, true, true) })]);
        assert!(!handover_done("a", "vienna", &mine, listed, &other));
        assert!(!handover_done("a", "vienna", &mine, |_: &str| true, &view(&[("vienna", HeldApp { snapshot: snap(10), ..held(1, true, true) })])));

        // Who a listed holder still believes about the app's state.
        let prev = (vec!["vienna".to_string(), "wiley".to_string()], 5_000u64);
        assert!(former_host(Some(&prev), "vienna", 5_100));
        assert!(!former_host(Some(&prev), "stranger", 5_100), "never on the owner's list");
        assert!(!former_host(Some(&prev), "vienna", 5_000 + HANDOVER_MAX_SECS), "not for ever");
        assert!(!former_host(None, "vienna", 5_100), "this node never saw another list");
        // The list was open before: any node may have held it.
        assert!(former_host(Some(&(Vec::new(), 5_000)), "anyone", 5_100));
    }

    /// #896: `storage full` every 5 to 10 s, at debug only.
    #[test]
    fn a_standby_that_cannot_take_snapshots_says_why_once_a_minute() {
        assert!(warn_due(None, SNAPSHOT_WARN_EVERY), "the first failure is said at once");
        assert!(!warn_due(Some(Instant::now()), SNAPSHOT_WARN_EVERY), "not again on the next try");
        assert!(warn_due(Some(Instant::now()), Duration::ZERO));
        assert_eq!(SNAPSHOT_WARN_EVERY, Duration::from_secs(60));
        let e = anyhow!("storage full: 49 GiB free under /mnt/vdb/c0mpute, keeping 50 GiB free (C0MPUTE_STORAGE_MIN_FREE_GB)");
        assert_eq!(snapshot_error_text(&e), format!("{e}"));
        // A piece's hash is noise to the owner (and changes on every try).
        let chunk = anyhow!("chunk {}: 12D3KooWpeer: provider returned NotFound for chunk", "ab".repeat(32));
        assert_eq!(snapshot_error_text(&chunk), "chunk <piece>: 12D3KooWpeer: provider returned NotFound for chunk");
        assert!(snapshot_error_text(&anyhow!("{}", "x ".repeat(500))).chars().count() <= 240);
        // Only a standby announces it, and older nodes read the announcement without it.
        let mut l = Local::new(test_record());
        l.snapshot_error = Some("storage full".into());
        assert_eq!(l.held().snapshot_error.as_deref(), Some("storage full"));
        let v = serde_json::to_value(l.held()).unwrap();
        assert_eq!(v["snapshot_error"], "storage full");
        l.role = AppRole::Primary;
        assert_eq!(l.held().snapshot_error, None);
        assert!(!serde_json::to_string(&l.held()).unwrap().contains("snapshot_error"));
    }

    #[test]
    fn a_quiet_primary_is_asked_before_anyone_takes_its_app() {
        // No primary went quiet: nothing to wait for.
        assert!(!promotion_blocked_by(false, None));
        assert!(!promotion_blocked_by(false, Some(Probe::Alive)));
        // It went quiet: not before it was asked, not while the question is
        // out, and not when it answered.
        assert!(promotion_blocked_by(true, None));
        assert!(promotion_blocked_by(true, Some(Probe::Pending)));
        assert!(promotion_blocked_by(true, Some(Probe::Alive)));
        // It did not answer (or is too old to be asked): the usual failover.
        assert!(!promotion_blocked_by(true, Some(Probe::Gone)));
    }

    #[test]
    fn a_pause_nobody_will_lift_is_lifted_but_not_a_snapshots_own() {
        assert!(orphan_pause_due(true, false, ORPHAN_PAUSE_PROBES));
        assert!(orphan_pause_due(true, false, ORPHAN_PAUSE_PROBES + 5));
        assert!(!orphan_pause_due(true, true, ORPHAN_PAUSE_PROBES + 5), "this node's snapshot holds the pause");
        assert!(!orphan_pause_due(true, false, ORPHAN_PAUSE_PROBES - 1), "one failed probe is not enough");
        assert!(!orphan_pause_due(false, false, 99), "not paused: an ordinary unhealthy app");
        // A snapshot that found the container paused before it began.
        assert!(found_orphan_pause(&anyhow!(runtime::ALREADY_PAUSED)));
        assert!(found_orphan_pause(&anyhow!(runtime::ALREADY_PAUSED).context("snapshot")));
        assert!(!found_orphan_pause(&anyhow!("storage full: 19 GiB free")));
    }

    #[test]
    fn a_primary_announces_where_its_state_came_from_and_a_standby_does_not() {
        let mut l = Local::new(test_record());
        let base = SnapRef { manifest: "m".into(), epoch: 76, n: 64, taken_at: 7_000 };
        l.base = Some(base.clone());
        l.primary_since = Some(now_secs().saturating_sub(40));
        assert_eq!((l.held().base, l.held().tenure), (None, None), "a standby says neither");
        l.role = AppRole::Primary;
        let h = l.held();
        assert_eq!(h.base, Some(base));
        assert!(h.tenure.is_some_and(|t| (40..60).contains(&t)), "{:?}", h.tenure);
        // Nodes before these fields read the announcement as before, and
        // their announcements read here without them.
        let v = serde_json::to_value(&h).unwrap();
        assert!(v.get("base").is_some() && v.get("tenure").is_some());
        let mut old = v.clone();
        old.as_object_mut().unwrap().remove("base");
        old.as_object_mut().unwrap().remove("tenure");
        let back: HeldApp = serde_json::from_value(old).unwrap();
        assert_eq!((back.base, back.tenure, back.epoch), (None, None, h.epoch));
        // What survives a restart: the base, the tenure start and the kept snapshots.
        l.retired.push(SnapRef { manifest: "r".into(), epoch: 76, n: 63, taken_at: 6_990 });
        l.missed = Some(SnapRef { manifest: "x".into(), epoch: 76, n: 99, taken_at: 8_000 });
        let saved: Local = serde_json::from_slice(&serde_json::to_vec(&l).unwrap()).unwrap();
        assert_eq!((saved.base.is_some(), saved.primary_since, saved.retired.len(), saved.missed), (true, l.primary_since, 1, None));
    }

    #[test]
    fn status_says_which_standby_is_behind_and_by_how_much() {
        let id = "a".to_string();
        let snap = |n: u64, at: u64| Some(SnapRef { manifest: format!("m{n}"), epoch: 76, n, taken_at: at });
        let mut rec = test_record();
        rec.app_id = id.clone();
        rec.state_path = Some("/data".into());
        rec.snapshot_secs = 10;
        let p = HeldApp { role: AppRole::Primary, epoch: 76, snapshot: snap(257, 10_000), healthy: true, ..held(rec.seq, true, true) };
        let near = HeldApp { epoch: 76, snapshot: snap(256, 9_984), ..held(rec.seq, true, true) };
        let far = HeldApp { epoch: 76, snapshot: snap(64, 7_000), ..held(rec.seq, true, true) };
        let none = HeldApp { epoch: 0, snapshot: None, ..held(rec.seq, true, true) };
        let v = view(&[("peer-primary", p), ("peer-near0001", near), ("peer-far00002", far), ("peer-none0003", none)]);
        let states = holder_states(&rec, &v);
        let get = |peer: &str| states.iter().find(|h| h.peer == peer).unwrap().clone();
        assert_eq!((get("peer-primary").snapshot, get("peer-primary").behind_secs), (Some((76, 257)), None));
        assert_eq!(get("peer-near0001").behind_secs, Some(16));
        assert_eq!((get("peer-far00002").snapshot, get("peer-far00002").behind_secs), (Some((76, 64)), Some(3_000)));
        assert_eq!(
            (get("peer-none0003").snapshot, get("peer-none0003").behind_secs),
            (None, None),
            "no snapshot: no lag made up from the newest one's timestamp"
        );
        let w = behind_warnings(&rec, &states);
        assert_eq!(w.len(), 2, "{w:?}");
        assert!(w.iter().any(|m| m.contains("ar00002") && m.contains("76/64") && m.contains("3000 s")), "{w:?}");
        assert!(w.iter().any(|m| m.contains("ne0003") && m.contains("no snapshot")), "{w:?}");
        // The standby's own reason replaces the generic hint.
        let mut told = states.clone();
        for h in told.iter_mut().filter(|h| h.peer == "peer-none0003") {
            h.snapshot_error = Some("storage full: 49 GiB free under /mnt/vdb/c0mpute, keeping 50 GiB free (C0MPUTE_STORAGE_MIN_FREE_GB)".into());
        }
        let w2 = behind_warnings(&rec, &told);
        assert!(
            w2.iter().any(|m| m.contains("ne0003") && m.contains("cannot take snapshots: storage full: 49 GiB free") && m.contains("no snapshot yet")),
            "{w2:?}"
        );
        assert!(w2.iter().any(|m| m.contains("ar00002") && m.contains("is not receiving snapshots")), "{w2:?}");
        // One interval behind is the design, not a warning.
        assert!(!w.iter().any(|m| m.contains("ar0001")));
        // Nobody has a snapshot yet (a new app): nothing is missing anywhere.
        let fresh = view(&[("peer-primary", HeldApp { role: AppRole::Primary, ..held(rec.seq, true, true) }), ("peer-none0003", held(rec.seq, true, true))]);
        let fresh_states = holder_states(&rec, &fresh);
        assert!(fresh_states.iter().all(|h| h.behind_secs.is_none()));
        assert!(behind_warnings(&rec, &fresh_states).is_empty());
        // A stateless app has no snapshots to be behind on.
        rec.state_path = None;
        assert!(behind_warnings(&rec, &states).is_empty());
    }

    fn view(apps: &[(&str, HeldApp)]) -> HashMap<String, NodeView> {
        apps.iter()
            .map(|(p, h)| {
                let mut n = NodeView {
                    free_mb: 1024,
                    x25519: "00".repeat(32),
                    hosts: true,
                    ..Default::default()
                };
                n.apps.insert("a".into(), h.clone());
                (p.to_string(), n)
            })
            .collect()
    }

    #[test]
    fn a_failed_state_write_probe_shows_in_status() {
        // Additive on the wire: absent from nodes that predate it, and not
        // sent while there is nothing to say.
        let old: HeldApp = serde_json::from_str(r#"{"app_id":"a","seq":1,"role":"standby","epoch":1}"#).unwrap();
        assert_eq!(old.state_error, None);
        assert!(!serde_json::to_string(&held(1, true, true)).unwrap().contains("state_error"));
        let why = "state directory /data is not writable by the user the app runs as (uid 1000, gid 1000)";
        let bad = HeldApp { role: AppRole::Primary, state_error: Some(why.into()), ..held(1, true, true) };
        let back: HeldApp = serde_json::from_str(&serde_json::to_string(&bad).unwrap()).unwrap();
        assert_eq!(back, bad);

        let h = |peer: &str, state_error: Option<&str>| HolderState {
            peer: peer.into(),
            seq: 1,
            role: AppRole::Primary,
            epoch: 1,
            ready: true,
            has_secrets: true,
            healthy: true,
            current: true,
            wal: None,
            lag_bytes: None,
            lag_ms: None,
            sync_state: None,
            snapshot: None,
            behind_secs: None,
            state_error: state_error.map(str::to_string),
            snapshot_error: None,
        };
        // The health route passes, so the warning is the only sign.
        assert!(state_warnings(&[h("12D3KooWgoodgoodgood", None)]).is_empty());
        let w = state_warnings(&[h("12D3KooWabcdemhusn9U", Some(why)), h("12D3KooWgoodgoodgood", None)]);
        assert_eq!(w, vec![format!("on holder emhusn9U: {why}")]);
    }

    #[test]
    fn a_slow_snapshot_is_followed_by_a_long_rest() {
        let s = Duration::from_secs;
        // Nothing measured yet, or a quick snapshot: the app's own interval.
        assert_eq!(snapshot_rest(s(10), None), s(10));
        assert_eq!(snapshot_rest(s(30), Some(Duration::from_millis(200))), s(30));
        // A 5 s freeze every 10 s would be a third of the time; it becomes 5 s in 100.
        assert_eq!(snapshot_rest(s(10), Some(s(5))), s(95));
        let (took, rest) = (s(5), snapshot_rest(s(10), Some(s(5))));
        assert!(took.as_secs_f64() / (took + rest).as_secs_f64() <= 0.05);
        // Never shorter than what the app asked for, and no overflow on nonsense.
        assert_eq!(snapshot_rest(s(3600), Some(s(5))), s(3600));
        assert_eq!(snapshot_rest(s(10), Some(Duration::MAX)), Duration::MAX);
    }

    #[test]
    fn holder_states_carry_each_standbys_lag_as_the_primary_reports_it() {
        let kp = c0mpute_net::libp2p::identity::Keypair::generate_ed25519();
        let mut sp = record::tests::spec("db");
        sp.state_path = Some("/data".into());
        sp.env.insert(record::REPLICATION_ENV.into(), "stream".into());
        let rec = AppRecord::sign(&kp, sp, 5).unwrap();
        assert!(rec.streams());
        let id = rec.app_id.clone();
        let mut p = HeldApp { app_id: id.clone(), role: AppRole::Primary, epoch: 3, ..held(5, true, true) };
        p.wal = Some(WalPos {
            epoch: 3,
            lsn: 0x5000,
            standbys: vec![placement::StandbyLag {
                tag: placement::standby_tag("s1"),
                lsn: 0x4000,
                lag_bytes: 0x1000,
                lag_ms: Some(40),
                sync_state: "quorum".into(),
            }],
            sync: Some("on".into()),
            ..Default::default()
        });
        let mut s1 = HeldApp { app_id: id.clone(), ..held(5, true, true) };
        s1.wal = Some(WalPos { epoch: 3, lsn: 0x4000, streaming: true, streamed_at: 9, ..Default::default() });
        let s2 = HeldApp { app_id: id.clone(), ..held(5, true, true) };
        let mut v = view(&[("p", p), ("s1", s1), ("s2", s2)]);
        for n in v.values_mut() {
            let h = n.apps.remove("a").unwrap();
            n.apps.insert(id.clone(), h);
        }
        let states = holder_states(&rec, &v);
        let get = |peer: &str| states.iter().find(|h| h.peer == peer).unwrap().clone();
        assert_eq!((get("s1").lag_bytes, get("s1").lag_ms, get("s1").sync_state.as_deref()), (Some(0x1000), Some(40), Some("quorum")));
        assert_eq!(get("s1").wal.as_ref().map(|w| w.lsn), Some(0x4000));
        assert_eq!(get("s2").lag_bytes, None, "a standby the primary does not see has no lag to report");
        assert_eq!(get("p").lag_bytes, None);
        assert_eq!(get("p").wal.as_ref().and_then(|w| w.sync.clone()).as_deref(), Some("on"));
        // A record without the env key does not stream; the key is the only switch.
        let plain = AppRecord::sign(&kp, record::tests::spec("db2"), 1).unwrap();
        assert!(!plain.streams());
    }

    #[test]
    fn a_quick_reexec_resumes_and_a_cold_start_does_not() {
        let ttl = Duration::from_secs(35);
        assert!(resume_fresh(Some("1000"), 1010, ttl), "ten seconds ago: the claim still stands");
        assert!(resume_fresh(Some("1000\n"), 1000, ttl));
        assert!(!resume_fresh(Some("1000"), 1035, ttl), "a TTL ago: the network may have moved on");
        assert!(!resume_fresh(Some("2000"), 1000, ttl), "a clock that went back is not trusted");
        assert!(!resume_fresh(Some("garbage"), 1000, ttl));
        assert!(!resume_fresh(None, 1000, ttl), "never ran: cold start");
    }

    #[test]
    fn running_seq_survives_a_restart_on_disk() {
        let kp = c0mpute_net::libp2p::identity::Keypair::generate_ed25519();
        let rec = AppRecord::sign(&kp, record::tests::spec("api"), 3).unwrap();
        let mut l = Local::new(rec);
        l.role = AppRole::Primary;
        l.epoch = 4;
        l.running_seq = Some(3);
        let back: Local = serde_json::from_slice(&serde_json::to_vec(&l).unwrap()).unwrap();
        assert_eq!((back.role, back.epoch, back.running_seq), (AppRole::Primary, 4, Some(3)));
        // An apps.json written before this field existed still loads.
        let mut v = serde_json::to_value(&l).unwrap();
        v.as_object_mut().unwrap().remove("running_seq");
        let old: Local = serde_json::from_value(v).unwrap();
        assert_eq!(old.running_seq, None);
    }

    #[test]
    fn health_failover_needs_a_once_healthy_primary_and_a_ready_standby() {
        assert!(!failover_due(false, 100), "never healthy (a broken version): it would fail anywhere");
        assert!(!failover_due(true, HEALTH_FAILOVER_PROBES - 1));
        assert!(failover_due(true, HEALTH_FAILOVER_PROBES));
        let v = view(&[("me", held(5, true, true)), ("b", held(5, true, false)), ("c", held(4, true, true))]);
        assert!(
            !standby_can_take_over("a", 5, true, "me", &v),
            "b lacks the secrets and c is on an older version"
        );
        assert!(standby_can_take_over("a", 5, false, "me", &v), "an app with no secrets: b can run it");
        let v = view(&[("me", held(5, true, true)), ("b", held(5, true, true))]);
        assert!(standby_can_take_over("a", 5, true, "me", &v));
        // A standby still loading the image (or cooling off: announced not ready) cannot.
        let v = view(&[("me", held(5, true, true)), ("b", held(5, false, true))]);
        assert!(!standby_can_take_over("a", 5, true, "me", &v));
        // Itself never counts.
        let v = view(&[("me", held(5, true, true))]);
        assert!(!standby_can_take_over("a", 5, true, "me", &v));
    }

    #[test]
    fn stateless_hangs_get_a_startup_grace_and_do_not_need_a_standby() {
        assert!(!stateless_restart_due(5, true, None));
        assert!(stateless_restart_due(6, true, None));
        assert!(!stateless_restart_due(6, false, Some(Duration::from_secs(119))));
        assert!(stateless_restart_due(6, false, Some(Duration::from_secs(120))));
    }

    #[test]
    fn a_failing_primary_fails_fast_only_on_the_way_to_a_handover() {
        assert!(FAIL_FAST_PROBES < HEALTH_FAILOVER_PROBES, "refuse requests before the handover, not after");
        assert!(fail_fast(true, FAIL_FAST_PROBES, true));
        assert!(!fail_fast(true, FAIL_FAST_PROBES - 1, true), "one slow probe is not enough");
        assert!(!fail_fast(true, 100, false), "a lone copy keeps trying its container");
        assert!(!fail_fast(false, 100, true), "never healthy: no handover follows, so keep serving");
    }

    #[test]
    fn a_gateway_tries_the_primary_first_then_holders_not_fenced_out() {
        let primary = |epoch| HeldApp {
            role: AppRole::Primary,
            epoch,
            ..held(5, true, true)
        };
        let standby = |epoch| HeldApp {
            epoch,
            ..held(5, true, true)
        };
        // The drill on 2026-12-02: the view still names the old primary (b) while
        // the standbys (c, d) lag on older epochs. Both are tried after it, and the
        // fence is the primary's epoch, so whichever got promoted (epoch 8) serves.
        let v = view(&[("b", primary(7)), ("d", standby(6)), ("c", standby(5))]);
        assert_eq!(
            stateful_order("a", Some("b"), &v),
            (vec!["b".to_string(), "c".to_string(), "d".to_string()], 7)
        );
        // A partition: an old primary (b, epoch 7) still claims the app while the
        // new one (c, epoch 8) restores. b is left out and the fence is 8, so a
        // write never lands on state that is about to be discarded.
        let v = view(&[("b", primary(7)), ("c", primary(8)), ("d", standby(6))]);
        assert_eq!(
            stateful_order("a", Some("c"), &v),
            (vec!["c".to_string(), "d".to_string()], 8)
        );
        // No primary claim at all (an election): every holder, no fence.
        let v = view(&[("c", standby(5)), ("b", standby(6))]);
        assert_eq!(stateful_order("a", Some("b"), &v), (vec!["b".to_string(), "c".to_string()], 0));
        assert_eq!(stateful_order("a", None, &view(&[])), (vec![], 0));
    }

    #[test]
    fn a_bootstrapping_standby_cannot_promote_an_old_database() {
        let kp = c0mpute_net::libp2p::identity::Keypair::generate_ed25519();
        let mut spec = record::tests::spec("db");
        spec.env.insert("C0MPUTE_REPLICATION".into(), "stream".into());
        let mut l = Local::new(AppRecord::sign(&kp, spec, 1).unwrap());
        l.ready_seq = Some(1);
        assert!(l.can_promote(), "first deployment");
        l.observed_primary = 42;
        l.follower_seq = Some(1);
        l.snapshot = Some(SnapRef { manifest: String::new(), epoch: 41, n: 30, taken_at: 99 });
        l.wal = Some(WalPos { epoch: 42, streamed_at: 100, ..Default::default() });
        assert!(!l.held().ready, "a tunnel with no replayed WAL is not a replica");
        l.wal.as_mut().unwrap().lsn = 5;
        assert!(l.held().ready);
        l.observed_primary = 43;
        assert!(!l.held().ready);
        l.snapshot.as_mut().unwrap().epoch = 43;
        assert!(l.held().ready, "a snapshot of the observed primary can be restored");
    }

    #[test]
    fn a_cooling_off_holder_is_not_electable() {
        let kp = c0mpute_net::libp2p::identity::Keypair::generate_ed25519();
        let rec = AppRecord::sign(&kp, record::tests::spec("api"), 1).unwrap();
        let mut l = Local::new(rec);
        l.ready_seq = Some(1);
        assert!(l.held().ready);
        l.cooloff_until = Some(Instant::now() + Duration::from_secs(60));
        assert!(!l.held().ready, "announced not ready, so placement elects a standby");
        assert!(l.ready(), "its own image is still loaded");
        l.cooloff_until = Some(Instant::now() - Duration::from_secs(1));
        assert!(l.held().ready);
    }

    #[test]
    fn every_holder_lacking_the_secrets_is_sealed_to_not_only_new_ones() {
        let v = view(&[
            ("me", held(5, true, false)),
            ("old-holder", held(5, true, false)),
            ("behind", held(4, true, false)),
            ("ahead", held(6, true, false)),
            ("fine", held(5, true, true)),
        ]);
        assert_eq!(
            holders_lacking("a", 5, "me", &v),
            vec!["behind".to_string(), "old-holder".into()],
            "a holder that has them, one on a newer record, and this node itself are skipped"
        );
        assert!(holders_lacking("other", 5, "me", &v).is_empty());
    }

    #[test]
    fn a_new_record_keeps_the_old_secrets_but_does_not_count_them() {
        let kp = c0mpute_net::libp2p::identity::Keypair::generate_ed25519();
        let old = AppSecrets::generate(BTreeMap::new());
        let new = AppSecrets::generate(BTreeMap::from([("K".to_string(), "v".to_string())]));
        let mut sp = record::tests::spec("api");
        sp.secrets_hash = Some(old.hash());
        let mut l = Local::new(AppRecord::sign(&kp, sp.clone(), 1).unwrap());
        l.secrets = Some(old.clone());
        assert!(l.has_secrets());
        sp.secrets_hash = Some(new.hash());
        l.rec = AppRecord::sign(&kp, sp, 2).unwrap();
        assert!(!l.has_secrets(), "the new version never starts on the old secrets");
        assert!(!l.held().has_secrets, "and holders that have the new ones seal them here");
        l.secrets = Some(new);
        assert!(l.has_secrets());
    }

    #[test]
    fn sealed_secrets_open_from_any_sender_only_when_they_match_the_hash() {
        let holder = crypto::keypair();
        let owner_worker = crypto::keypair();
        let s = AppSecrets::generate(BTreeMap::from([("DB".to_string(), "x".to_string())]));
        let ct = seal_for(&owner_worker, &holder.public_hex, "app1", &s).unwrap();
        // The holder opens it with its key, whoever sent it.
        let got = open_sealed(&holder.secret, "app1", &s.hash(), &owner_worker.public_hex, &ct).unwrap();
        assert_eq!(got, s);
        // Claimed under another hash (another record's), it does not open.
        let other = AppSecrets::generate(BTreeMap::new());
        assert!(open_sealed(&holder.secret, "app1", &other.hash(), &owner_worker.public_hex, &ct).is_none());
        // Secrets that do not match the hash they are sealed under are refused
        // even when they open: the hash is what the owner signed.
        let k = crypto::session_key(&owner_worker.secret, &holder.public_hex, &snapshot::seal_session("app1", &s.hash())).unwrap();
        let forged = crypto::seal(&k, &other.to_bytes()).unwrap();
        assert!(open_sealed(&holder.secret, "app1", &s.hash(), &owner_worker.public_hex, &forged).is_none());
        // Sealed to someone else: this holder cannot open it.
        let stranger = crypto::keypair();
        let ct2 = seal_for(&owner_worker, &stranger.public_hex, "app1", &s).unwrap();
        assert!(open_sealed(&holder.secret, "app1", &s.hash(), &owner_worker.public_hex, &ct2).is_none());
    }

    #[test]
    fn owner_files_give_their_records_and_secrets() {
        let dir = tempfile::tempdir().unwrap();
        let kp = c0mpute_net::libp2p::identity::Keypair::generate_ed25519();
        let s = AppSecrets::generate(BTreeMap::new());
        let mut sp = record::tests::spec("api");
        sp.secrets_hash = Some(s.hash());
        let rec = AppRecord::sign(&kp, sp, 7).unwrap();
        let st = deploy::OwnerState { secrets: Some(s.clone()), record: Some(rec.clone()) };
        std::fs::write(dir.path().join("api.json"), serde_json::to_vec(&st).unwrap()).unwrap();
        // A record that does not verify, a file that is not an owner file, and
        // one with secrets but no record are all skipped.
        let mut forged = rec.clone();
        forged.port = 1;
        let bad = deploy::OwnerState { secrets: Some(s.clone()), record: Some(forged) };
        std::fs::write(dir.path().join("bad.json"), serde_json::to_vec(&bad).unwrap()).unwrap();
        std::fs::write(dir.path().join("x.json"), b"not json").unwrap();
        std::fs::write(dir.path().join("y.txt"), serde_json::to_vec(&st).unwrap()).unwrap();
        let only_secrets = deploy::OwnerState { secrets: Some(s.clone()), record: None };
        std::fs::write(dir.path().join("z.json"), serde_json::to_vec(&only_secrets).unwrap()).unwrap();
        let got = read_owner_files(dir.path());
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].0, rec);
        assert_eq!(got[0].1.as_ref(), Some(&s));
        assert!(read_owner_files(&dir.path().join("missing")).is_empty());
    }

    #[test]
    fn holder_states_say_who_can_run_the_app() {
        let kp = c0mpute_net::libp2p::identity::Keypair::generate_ed25519();
        let rec = AppRecord::sign(&kp, record::tests::spec("api"), 5).unwrap();
        let mut v = view(&[("p1", held(5, true, false)), ("p2", held(4, false, true))]);
        for n in v.values_mut() {
            let h = n.apps.remove("a").unwrap();
            n.apps.insert(rec.app_id.clone(), HeldApp { app_id: rec.app_id.clone(), ..h });
        }
        let st = holder_states(&rec, &v);
        assert_eq!(st.len(), 2);
        let p1 = st.iter().find(|s| s.peer == "p1").unwrap();
        assert!(p1.current && p1.ready && !p1.has_secrets);
        let p2 = st.iter().find(|s| s.peer == "p2").unwrap();
        assert!(!p2.current && !p2.ready && p2.has_secrets);
    }
}
