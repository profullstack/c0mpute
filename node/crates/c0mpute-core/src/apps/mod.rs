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
//!   over the `apps.http` RPC ([`proxy`]), NAT or not.

pub mod deploy;
pub mod guard;
pub mod owner;
pub mod placement;
pub mod proxy;
pub mod record;
pub mod runtime;
pub mod snapshot;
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
use placement::{AppRole, HeldApp, NodeView, Primary, SnapRef};
use record::{AppRecord, ImageSource};
use snapshot::{AppSecrets, SnapManifest};

pub const TOPIC: &str = "c0mpute/apps/v1";
pub const ROLE_TAG: &str = "c0mpute:role:apps";
pub const RPC_HTTP: &str = "apps.http";
pub const RPC_LOGS: &str = "apps.logs";
pub const RPC_RECORD: &str = "apps.record";
/// Apps per announcement, so one message stays well under gossipsub's limit.
const APPS_PER_MESSAGE: usize = 100;
/// `[apps] max_disk_mb` when the operator sets none: the 1 GiB of state an
/// app may keep ([`snapshot::MAX_STATE_BYTES`]) plus as much again written
/// inside its container.
pub const DEFAULT_MAX_DISK_MB: u64 = 2048;
/// How often a non-root worker re-checks the root-installed egress guard.
const GUARD_CHECK_EVERY: Duration = Duration::from_secs(30);
/// How often a running app's disk use is measured (docker walks the
/// container's writable layer to answer).
const DISK_CHECK_EVERY: Duration = Duration::from_secs(60);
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
    secrets: Option<AppSecrets>,
    snapshot: Option<SnapRef>,
    /// The epoch this node's state volume was last live under as primary.
    volume_epoch: Option<u64>,
    #[serde(skip)]
    running_seq: Option<u64>,
    #[serde(skip)]
    host_port: Option<u16>,
    #[serde(skip)]
    healthy: bool,
    #[serde(skip)]
    busy: bool,
    #[serde(skip)]
    last_snap: Option<Instant>,
    #[serde(skip)]
    failures: u32,
    /// Size of the state directory at the last snapshot (its tar), or one
    /// byte over the cap when a snapshot was refused for size.
    #[serde(skip)]
    state_bytes: u64,
    #[serde(skip)]
    disk_checked: Option<Instant>,
    /// Why this node last stopped the app itself (over its disk limit).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    error: Option<String>,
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
            failures: 0,
            state_bytes: 0,
            disk_checked: None,
            error: None,
        }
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

    fn held(&self) -> HeldApp {
        HeldApp {
            app_id: self.rec.app_id.clone(),
            seq: self.rec.seq,
            role: self.role,
            epoch: self.epoch,
            snapshot: self.snapshot.clone(),
            healthy: self.healthy,
            has_secrets: self.has_secrets(),
            ready: self.ready(),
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
    /// Owner side: secrets this machine hands to the holders of its apps.
    owned: RwLock<HashMap<String, AppSecrets>>,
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
}

/// Options for [`Apps::start`].
pub struct Options {
    /// Runs apps for the network (the `apps` role, needs docker).
    pub hosts: bool,
    pub max_apps: usize,
    /// Memory all apps on this node may reserve together.
    pub max_memory_mb: u32,
    /// Where this node keeps its app state (records, secrets, X25519 key).
    pub dir: Option<PathBuf>,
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
}

impl Default for Options {
    fn default() -> Self {
        Self {
            hosts: false,
            max_apps: 4,
            max_memory_mb: 2048,
            dir: None,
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
        // Never resume as primary: the network may have moved on. A node that
        // is still the best choice is re-elected after warmup.
        for l in local.values_mut() {
            l.role = AppRole::Standby;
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
            max_apps: opts.max_apps.max(1),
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
            local: RwLock::new(if hosts { local } else { HashMap::new() }),
            owned: RwLock::new(persisted.owned),
            sealed_to: RwLock::new(HashMap::new()),
            released: RwLock::new(HashMap::new()),
            state_path,
            started: Instant::now(),
            stopped: std::sync::atomic::AtomicBool::new(false),
            turn: std::sync::atomic::AtomicUsize::new(0),
        }));
        net.subscribe(TOPIC)
            .await
            .context("subscribe to apps topic")?;
        net.register_rpc(RPC_HTTP, Arc::new(HttpHandler(a.clone())));
        net.register_rpc(RPC_LOGS, Arc::new(LogsHandler(a.clone())));
        net.register_rpc(RPC_RECORD, Arc::new(RecordHandler(a.clone())));
        a.spawn_gossip_reader();
        a.spawn_announcer();
        a.spawn_supervisor();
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

    async fn open_seal(
        &self,
        src: &str,
        app_id: &str,
        secrets_hash: &str,
        from_pub: &str,
        ct: &str,
    ) {
        let Some(rec) = self.0.records.read().await.get(app_id).cloned() else {
            return;
        };
        if rec.secrets_hash.as_deref() != Some(secrets_hash) {
            return;
        }
        // Only the owner or a node that holds the app may hand out secrets.
        let from_owner = rec.owner_peer().as_deref() == Some(src);
        if !from_owner && !rec.allows(src) {
            return;
        }
        let from_holder = self
            .0
            .nodes
            .read()
            .await
            .get(src)
            .map(|(n, _)| n.apps.contains_key(app_id))
            .unwrap_or(false);
        if !from_owner && !from_holder {
            return;
        }
        let Ok(key) = crypto::session_key(
            &self.0.x25519.secret,
            from_pub,
            &snapshot::seal_session(app_id, secrets_hash),
        ) else {
            return;
        };
        let Ok(plain) = crypto::open(&key, ct) else {
            return;
        };
        let Ok(secrets) = serde_json::from_slice::<AppSecrets>(&plain) else {
            return;
        };
        if secrets.hash() != secrets_hash {
            return;
        }
        let mut local = self.0.local.write().await;
        if let Some(l) = local.get_mut(app_id)
            && !l.has_secrets()
        {
            l.secrets = Some(secrets);
            info!(app = %app_id, from = %src, "apps: secrets received");
        }
        drop(local);
        self.persist().await;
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

    async fn my_view(&self) -> NodeView {
        let local = self.0.local.read().await;
        let used: u32 = local.values().map(|l| l.rec.memory_mb).sum();
        let room = local.len() < self.0.max_apps;
        let guard_down = self.guard_down();
        NodeView {
            free_mb: if room {
                self.0.max_memory_mb.saturating_sub(used)
            } else {
                0
            },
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
        }
    }

    /// Announce this node (and count itself in its own view).
    pub async fn announce(&self) {
        let view = self.my_view().await;
        let addrs = self
            .0
            .net
            .advertised_addrs()
            .await
            .into_iter()
            .take(8)
            .map(|a| a.to_string())
            .collect();
        self.0
            .nodes
            .write()
            .await
            .insert(self.0.me.clone(), (view.clone(), Instant::now()));
        self.publish(&AppsMsg::Node {
            x25519: view.x25519,
            free_mb: view.free_mb,
            hosts: view.hosts,
            apps: view.apps.into_values().take(APPS_PER_MESSAGE).collect(),
            addrs,
            owners: view.owners,
        })
        .await;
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
            loop {
                tokio::time::sleep(a.0.timing.tick).await;
                if a.is_stopped() {
                    return;
                }
                a.tick().await;
            }
        });
    }

    /// Remove app containers this node no longer holds (after a crash).
    async fn sweep_orphans(&self) {
        let held: HashSet<String> = self.0.local.read().await.keys().cloned().collect();
        for id in runtime::labelled().await {
            if !held.contains(&id) {
                let _ = runtime::remove(&id).await;
            } else {
                // Held, but this process did not start it: stop it until the
                // network says this node is primary again.
                let _ = runtime::remove(&id).await;
            }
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

    /// One supervision pass over every known app.
    pub async fn tick(&self) {
        self.check_guard().await;
        let records: Vec<AppRecord> = self.0.records.read().await.values().cloned().collect();
        let view = self.live_view().await;
        let mut changed = false;
        for rec in records {
            let v = scoped(&rec, &view);
            changed |= self.step(&rec, &v).await;
            self.seal_to_holders(&rec, &v).await;
        }
        self.publish_usage().await;
        // Apps this node holds whose record vanished: nothing to do but wait.
        if changed {
            self.announce().await;
            self.persist().await;
        }
    }

    /// Bring this node's part of one app in line with the view. True when
    /// this node's own state changed.
    async fn step(&self, rec: &AppRecord, view: &HashMap<String, NodeView>) -> bool {
        let id = rec.app_id.clone();
        let holding = self.0.local.read().await.contains_key(&id);
        if holding && !rec.deleted && !rec.allows(&self.0.me) {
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
            let fill = placement::fill(&id, &rec.owner, rec.replicas as usize, rec.memory_mb, view);
            if fill.iter().any(|p| *p == self.0.me) {
                info!(app = %id, name = %rec.name, "apps: taking a copy");
                self.0
                    .local
                    .write()
                    .await
                    .insert(id.clone(), Local::new(rec.clone()));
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
                l.rec = rec.clone();
                if l.secrets
                    .as_ref()
                    .map(|s| Some(s.hash()) != rec.secrets_hash)
                    .unwrap_or(false)
                {
                    l.secrets = None;
                }
                changed = true;
            }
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
        let (busy, ready, role, running_seq, snap_due, host_port) = {
            let local = self.0.local.read().await;
            let Some(l) = local.get(&id) else {
                return changed;
            };
            let snap_due = l.rec.state_path.is_some()
                && l.last_snap
                    .map(|t| t.elapsed() >= Duration::from_secs(l.rec.snapshot_secs as u64))
                    .unwrap_or(true);
            (
                l.busy,
                l.ready(),
                l.role,
                l.running_seq,
                snap_due,
                l.host_port,
            )
        };
        if busy {
            return changed;
        }
        if !ready {
            self.spawn_prepare(id);
            return changed;
        }
        if rec.state_path.is_none() {
            return self.step_stateless(rec, role, running_seq, host_port).await || changed;
        }
        match placement::primary(&id, rec.needs_secrets(), view) {
            Primary::Running { peer, .. } if peer == self.0.me => {
                // Primary: keep it running the current version, healthy, snapshotted.
                if running_seq != Some(rec.seq) {
                    // (Re)start from the newest state any live holder has;
                    // pull it first when that is not this node.
                    if self.behind_snapshot(rec, view).await {
                        self.maybe_fetch_snapshot(rec, view).await;
                    } else {
                        self.spawn_start(id, placement::newest_snapshot(&rec.app_id, view));
                    }
                } else if let Some(port) = host_port {
                    changed |= self.keep_running(&id, rec, port, snap_due).await;
                }
            }
            Primary::Running { epoch, .. } => {
                // Someone else runs it. If this node thought it did, step down.
                // (The guard must be gone before any await that takes `local`
                // again: tokio's RwLock is not reentrant.)
                let stepped_down = {
                    let mut local = self.0.local.write().await;
                    match local.get_mut(&id) {
                        Some(l) if l.role == AppRole::Primary => {
                            warn!(app = %id, epoch, "apps: another primary wins; stepping down");
                            l.role = AppRole::Standby;
                            l.running_seq = None;
                            l.healthy = false;
                            l.volume_epoch = None;
                            true
                        }
                        _ => false,
                    }
                };
                if stepped_down {
                    changed = true;
                    let _ = runtime::remove(&id).await;
                }
                self.maybe_fetch_snapshot(rec, view).await;
            }
            Primary::Elect { peer, epoch } if peer == self.0.me => {
                if self.0.started.elapsed() >= self.0.timing.warmup || role == AppRole::Primary {
                    info!(app = %id, epoch, "apps: promoting to primary");
                    let mut local = self.0.local.write().await;
                    if let Some(l) = local.get_mut(&id) {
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
        let ok = runtime::healthy(port, &rec.health_path).await;
        let alive = ok || runtime::running(id).await;
        let mut changed = false;
        let mut disk_due = false;
        let mut local = self.0.local.write().await;
        if let Some(l) = local.get_mut(id) {
            if l.healthy != ok {
                changed = true;
            }
            l.healthy = ok;
            if !alive {
                warn!(app = %id, "apps: container stopped; restarting");
                l.running_seq = None;
                l.failures += 1;
            } else if l.disk_checked.is_none_or(|t| t.elapsed() >= DISK_CHECK_EVERY) {
                l.disk_checked = Some(Instant::now());
                disk_due = true;
            }
        }
        drop(local);
        if disk_due {
            self.spawn_disk_check(id.to_string());
        }
        if alive && snap_due {
            self.spawn_snapshot(id.to_string());
        }
        changed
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
        let _ = runtime::remove(id).await;
        let _ = runtime::remove_volume(id).await;
        if let Some(l) = l
            && let Some(s) = l.snapshot
        {
            self.delete_snapshot(&s, None).await;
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
                        l.failures += 1;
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
                // A node that already has the image is ready whatever happens
                // below; it only tries to become a source for the others.
                let hosting = match self.0.hosting.as_ref() {
                    Some(h) => h,
                    None if present => return Ok(()),
                    None => anyhow::bail!("hosting is off on this node"),
                };
                let site = match self.site_record(hosting, site_id).await {
                    Some(s) if s.manifest == *manifest => s,
                    _ if present => return Ok(()),
                    Some(_) => anyhow::bail!(
                        "image site is at another version (waiting for the matching record)"
                    ),
                    None => anyhow::bail!("image site is not known yet"),
                };
                // Keep a real copy of the image site (stored and announced), so
                // every holder of the app is a source the next one can fetch
                // from: an app never depends on hosting nodes it cannot reach.
                // A node too full to keep a copy still reads it once below.
                match hosting.replicate(&site).await {
                    Ok(()) => hosting.announce_holding().await,
                    Err(e) => {
                        debug!(app = %rec.app_id, err = %e, "apps: not keeping a copy of the image site")
                    }
                }
                if present {
                    return Ok(());
                }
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
            if !a.set_busy(&id, true).await {
                return;
            }
            let res = a.start_container(&id, newest).await;
            let mut local = a.0.local.write().await;
            if let Some(l) = local.get_mut(&id) {
                l.busy = false;
                match res {
                    Ok(port) => {
                        l.running_seq = Some(l.rec.seq);
                        l.host_port = Some(port);
                        l.volume_epoch = Some(l.epoch);
                        l.failures = 0;
                        // It runs again, so the reason it was last stopped
                        // (over its disk limit) no longer describes it. The
                        // field is persisted and shown in the status API;
                        // left set, a recovered app kept reporting "stopped".
                        l.error = None;
                        info!(app = %id, epoch = l.epoch, port, "apps: running as primary");
                    }
                    Err(e) => {
                        l.failures += 1;
                        warn!(app = %id, err = %e, "apps: start failed");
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
                        }
                    }
                }
            }
            drop(local);
            a.persist().await;
            a.announce().await;
        });
    }

    async fn start_container(&self, id: &str, newest: Option<(String, SnapRef)>) -> Result<u16> {
        let (rec, secrets, mine, volume_epoch, epoch) = {
            let local = self.0.local.read().await;
            let l = local.get(id).context("not held")?;
            (
                l.rec.clone(),
                l.secrets.clone(),
                l.snapshot.clone(),
                l.volume_epoch,
                l.epoch,
            )
        };
        let secret_env = secrets.as_ref().map(|s| s.env.clone()).unwrap_or_default();
        let _ = runtime::remove(id).await;
        let create = runtime::CreateOpts {
            network: self.app_network().await?,
            layer_quota_mb: runtime::layer_quota_mb(self.0.max_disk_bytes).await,
            runtime: self.app_runtime().await?,
        };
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
            let keep_volume = match (volume_epoch, &newest) {
                (Some(v), Some(s)) => v >= s.epoch && v + 1 >= epoch,
                (Some(_), None) => true,
                (None, _) => false,
            };
            if !keep_volume {
                // Fresh volume, the snapshot unpacked into it, then the app
                // container on top (see `runtime::restore_state`).
                let _ = runtime::remove_volume(id).await;
                if let Some(s) = newest {
                    let have = mine.as_ref().map(|m| m.order()) == Some(s.order());
                    if !have {
                        anyhow::bail!("newest snapshot is not here yet; fetching first");
                    }
                    let m = self.snap_manifest(&s.manifest).await?;
                    let tar = snapshot::load(&self.0.store, &key, &m).await?;
                    runtime::restore_state(id, &tar).await?;
                    info!(app = %id, epoch = s.epoch, n = s.n, bytes = tar.len(), path = %state_path, "apps: state restored");
                }
                runtime::create(&rec, &secret_env, &create).await?;
            } else {
                runtime::create(&rec, &secret_env, &create).await?;
            }
        } else {
            runtime::create(&rec, &secret_env, &create).await?;
        }
        runtime::start(id).await?;
        let port = runtime::host_port(id, rec.port).await?;
        Ok(port)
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
            let Some((state, owner)) = a.0.local.read().await.get(&id).map(|l| (l.state_bytes, l.rec.owner.clone())) else {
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
                    .sample(&id, &owner, &a.0.me, a.0.rates, st, layer.saturating_add(state), now_secs());
            }
            let (free, floor) = runtime::host_free().await;
            if let Some(stop) = runtime::disk_verdict(layer, state, a.0.max_disk_bytes, free, floor) {
                a.stop_for_disk(&id, stop).await;
            }
        });
    }

    /// Stop an app this node runs for the disk it uses: record why, give the
    /// primary role up so another holder can take over from the last
    /// snapshot, and remove the container (and the state volume when the
    /// state itself is over the cap).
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

    fn spawn_snapshot(&self, id: String) {
        let a = self.clone();
        tokio::spawn(async move {
            if !a.set_busy(&id, true).await {
                return;
            }
            let res = a.take_snapshot(&id).await;
            let mut local = a.0.local.write().await;
            if let Some(l) = local.get_mut(&id) {
                l.busy = false;
                l.last_snap = Some(Instant::now());
                match res {
                    Ok(Some((s, old))) => {
                        debug!(app = %id, epoch = s.epoch, n = s.n, "apps: snapshot");
                        l.snapshot = Some(s.clone());
                        drop(local);
                        if let Some(old) = old {
                            a.delete_snapshot(&old, Some(&s)).await;
                        }
                        a.persist().await;
                    }
                    Ok(None) => {}
                    Err(e) => {
                        warn!(app = %id, err = %e, "apps: snapshot failed");
                        if runtime::over_state_cap(&e) {
                            // More state than an app may keep: the disk
                            // check on the next pass stops it.
                            l.state_bytes = snapshot::MAX_STATE_BYTES as u64 + 1;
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
        let tar = runtime::snapshot_state(id, path).await?;
        if let Some(l) = self.0.local.write().await.get_mut(id) {
            l.state_bytes = tar.len() as u64;
        }
        let n = match &prev {
            Some(p) if p.epoch == epoch => p.n + 1,
            _ => 1,
        };
        let taken_at = now_secs();
        let (h, _) =
            snapshot::store(&self.0.store, &secrets.key()?, id, epoch, n, taken_at, &tar).await?;
        let s = SnapRef {
            manifest: h.to_hex(),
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

    /// Delete an old snapshot's chunks that the new one does not share.
    async fn delete_snapshot(&self, old: &SnapRef, keep: Option<&SnapRef>) {
        let Ok(m) = self.snap_manifest(&old.manifest).await else {
            return;
        };
        let keep_pieces: HashSet<String> = match keep {
            Some(k) => self
                .snap_manifest(&k.manifest)
                .await
                .map(|m| m.pieces.into_iter().collect())
                .unwrap_or_default(),
            None => HashSet::new(),
        };
        if keep_pieces.is_empty() && keep.is_some() {
            return; // could not read the new manifest: keep everything
        }
        for p in m.pieces.iter().filter(|p| !keep_pieces.contains(*p)) {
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
            if !a.set_busy(&id, true).await {
                return;
            }
            let res = a.fetch_snapshot(&peer, &others, &s).await;
            let mut local = a.0.local.write().await;
            if let Some(l) = local.get_mut(&id) {
                l.busy = false;
                match res {
                    Ok(()) => {
                        let old = l.snapshot.replace(s.clone());
                        drop(local);
                        if let Some(old) = old {
                            a.delete_snapshot(&old, Some(&s)).await;
                        }
                        a.persist().await;
                    }
                    Err(e) => debug!(app = %id, err = %e, "apps: snapshot fetch"),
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

    async fn fetch_snapshot(&self, peer: &str, others: &[String], s: &SnapRef) -> Result<()> {
        let mut peers = vec![peer.to_string()];
        peers.extend(others.iter().cloned());
        let mh = Hash::from_hex(&s.manifest)?;
        let m = SnapManifest::from_bytes(&self.fetch_chunk(&mh, &peers).await?)?;
        for p in &m.pieces {
            self.fetch_chunk(&Hash::from_hex(p)?, &peers).await?;
        }
        Ok(())
    }

    /// Seal secrets to holders that lack them: the owner for every holder,
    /// a holder for the others (rate-limited per peer).
    async fn seal_to_holders(&self, rec: &AppRecord, view: &HashMap<String, NodeView>) {
        let Some(hash) = rec.secrets_hash.clone() else {
            return;
        };
        let secrets = match self.0.owned.read().await.get(&rec.app_id).cloned() {
            Some(s) => Some(s),
            None => self
                .0
                .local
                .read()
                .await
                .get(&rec.app_id)
                .and_then(|l| l.secrets.clone()),
        };
        let Some(secrets) = secrets.filter(|s| s.hash() == hash) else {
            return;
        };
        for (peer, n) in view {
            if *peer == self.0.me {
                continue;
            }
            let Some(h) = n.apps.get(&rec.app_id) else {
                continue;
            };
            if h.has_secrets || h.seq != rec.seq {
                continue;
            }
            let key = (rec.app_id.clone(), peer.clone());
            if let Some(at) = self.0.sealed_to.read().await.get(&key)
                && at.elapsed() < Duration::from_secs(30)
            {
                continue;
            }
            let Ok(k) = crypto::session_key(
                &self.0.x25519.secret,
                &n.x25519,
                &snapshot::seal_session(&rec.app_id, &hash),
            ) else {
                continue;
            };
            let Ok(ct) = crypto::seal(&k, &secrets.to_bytes()) else {
                continue;
            };
            self.0.sealed_to.write().await.insert(key, Instant::now());
            debug!(app = %rec.app_id, to = %peer, "apps: sealing secrets");
            self.publish(&AppsMsg::Seal {
                app_id: rec.app_id.clone(),
                secrets_hash: hash.clone(),
                to: peer.clone(),
                from_pub: self.0.x25519.public_hex.clone(),
                ct,
            })
            .await;
        }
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
        AppInfo {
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
        let Some(peer) = placement::primary(&rec.app_id, rec.needs_secrets(), &view)
            .peer()
            .map(str::to_string)
        else {
            return proxy::unavailable("this app has no running copy right now");
        };
        if peer == self.0.me {
            return proxy::into_response(self.serve_local(&req).await);
        }
        let Ok(pid) = peer.parse::<c0mpute_net::PeerId>() else {
            return proxy::unavailable("bad primary peer id");
        };
        let Ok(body) = serde_json::to_vec(&req) else {
            return (StatusCode::BAD_REQUEST, "bad request").into_response();
        };
        match self.0.net.rpc(pid, RPC_HTTP, body).await {
            Ok(b) => match serde_json::from_slice::<proxy::HttpResp>(&b) {
                Ok(r) => proxy::into_response(r),
                Err(_) => proxy::unavailable("the primary sent a malformed answer"),
            },
            Err(e) => {
                debug!(app = %rec.app_id, err = %e, "apps: forward failed");
                proxy::unavailable("the app's primary did not answer; failover may be in progress")
            }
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
        for peer in order {
            let resp = if *peer == self.0.me {
                self.serve_local(req).await
            } else {
                let Ok(pid) = peer.parse::<c0mpute_net::PeerId>() else {
                    continue;
                };
                match self.0.net.rpc(pid, RPC_HTTP, body.clone()).await {
                    Ok(b) => match serde_json::from_slice::<proxy::HttpResp>(&b) {
                        Ok(r) => r,
                        Err(_) if retry_on_error => continue,
                        Err(_) => return (proxy::unavailable("the app sent a malformed answer"), None),
                    },
                    Err(e) => {
                        debug!(app = %req.app_id, %peer, err = %e, "apps: forward failed");
                        if retry_on_error {
                            continue;
                        }
                        return (proxy::unavailable("the app's holder did not answer"), None);
                    }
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
        let port = {
            let local = self.0.local.read().await;
            local
                .get(&req.app_id)
                .filter(|l| l.role == AppRole::Primary && l.running_seq.is_some())
                .and_then(|l| l.host_port)
        };
        match port {
            Some(p) => proxy::forward_local(p, req).await,
            None => proxy::HttpResp {
                status: 503,
                headers: vec![
                    ("retry-after".into(), "10".into()),
                    (proxy::NOT_SERVING.into(), "1".into()),
                ],
                body: b"not the primary for this app".to_vec(),
            },
        }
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
        let (parts, body) = req.into_parts();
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
        self.forward(env).await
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
