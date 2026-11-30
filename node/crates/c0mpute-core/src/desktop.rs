//! `desktop.start` / `desktop.stop`: rent a Linux desktop on a worker by the
//! day ($5/day by default) and reach it over the c0mpute network with any VNC
//! client, or in the browser from the c0mpute.com/desktop app.
//!
//! A start job is an ordinary auction whose job is short, like
//! [`crate::gameserver`]: the winner creates a container from a pinned image
//! (Debian + Xfce + TigerVNC, `docker create`, argv only, never a shell) with
//! memory, CPU and pid limits and a named volume for the home directory,
//! starts it and returns the desktop's id and expiry.
//!
//! The VNC port is published on the worker's loopback only. Nothing about a
//! desktop is reachable from the internet: the way in is a libp2p stream on
//! [`PROTOCOL`]. The client opens it to the worker's peer id and sends one
//! [`Hello`] line with the desktop id and the access token; the worker checks
//! `sha256(token)` against the access hash in the start spec and then pipes
//! the stream into the container's VNC port. libp2p streams are Noise
//! encrypted and the worker is addressed by its key, so `c0mpute desktop
//! connect` is end to end. Browsers cannot speak libp2p: they reach a
//! gateway over a TLS WebSocket and the gateway opens the stream
//! ([`client_handshake`] + [`pipe`]); there the gateway sees the RFB bytes.
//!
//! Secrets: the offer carries only hashes and the buyer's fresh X25519 key.
//! The VNC password is sealed to the winner after the accept
//! ([`crate::handoff`]). The stop token never leaves the buyer's machine
//! until `desktop stop`; the access token is what a share link carries.
//!
//! Expiry does not depend on the worker being online: the desktop runs under
//! `timeout` (with `--init`) and `--rm`, and at boot and on every sweep the
//! worker kills any labelled desktop past its expiry and removes its volume.
//!
//! Only opt-in nodes serve it (`--roles ...,desktop`): it holds RAM for days.
//! A node advertises it only when `docker info` works and the image is
//! pulled. It needs no public address and no open ports.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, anyhow, bail};
use base64::Engine;
use c0mpute_net::topics::{JobOffer, JobStatus};
use c0mpute_net::Libp2pNetwork;
use futures::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, StreamExt};
use c0mpute_net::libp2p::swarm::Stream as P2pStream;
use c0mpute_net::libp2p::{PeerId, StreamProtocol};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
use tokio::sync::mpsc;
use tracing::{debug, info, warn};

use crate::gameserver::{allocate_ports, docker, docker_sync_ok, is_hex, now_secs, port_bindable, sha256_ref};
use crate::runner::{AcceptedJob, WorkerLoad, publish_receipt};

pub const WORKLOAD_START: &str = "desktop.start";
pub const WORKLOAD_STOP: &str = "desktop.stop";
pub const ROLE_TAG: &str = "c0mpute:role:desktop";
/// The libp2p protocol a VNC session travels on.
pub const PROTOCOL: StreamProtocol = StreamProtocol::new("/c0mpute/desktop/1");
pub const SPEC_VERSION: u32 = 1;
/// The house price, per desktop per day. Workers may ask more
/// (`[desktop] usd_per_day`); the buyer's cap is days x this by default.
pub const USD_PER_DAY: f64 = 5.0;
pub const MAX_DAYS: u32 = 30;
pub const MIN_RAM_GB: u32 = 2;
pub const MAX_RAM_GB: u32 = 32;
pub const MAX_CPUS: f64 = 8.0;
pub const DEFAULT_RESOLUTION: &str = "1280x800";
/// Debian + Xfce + TigerVNC + noVNC (ConSol docker-headless-vnc-container),
/// multi-arch index digest (amd64, arm64). Runs as uid 1000.
pub const IMAGE: &str = "consol/debian-xfce-vnc@sha256:72f53a2a809fdfc362f1127c9bad23d18e6e240eec894d405d0823f95ac54f45";
/// VNC inside the container.
pub const VNC_PORT: u16 = 5901;
/// Where the buyer's files live inside the container (the image's HOME).
const HOME_DIR: &str = "/headless";
const HANDOFF_WAIT: Duration = Duration::from_secs(120);
const EXPIRY_KILL_AFTER_SECS: u64 = 60;
pub const REAP_EVERY: Duration = Duration::from_secs(30);
const KEEP_STOPPED_SECS: u64 = 7 * 86_400;
/// Longest hello line a worker reads before giving up on a stream.
const MAX_HELLO: usize = 512;
/// VNC sessions open to one desktop at once.
const MAX_SESSIONS_PER_DESKTOP: usize = 8;
/// Default share-link base: the PWA reads the fragment, which never reaches a server.
pub const APP_URL: &str = "https://c0mpute.com/desktop";

// ── specs ───────────────────────────────────────────────────────────────

/// `spec_inline` of a `desktop.start` offer. Everything in it is public.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct StartSpec {
    pub v: u32,
    pub days: u32,
    pub ram_gb: u32,
    pub cpus: f64,
    /// `WxH`, e.g. `1280x800`; a phone portrait size works too.
    #[serde(default = "default_resolution")]
    pub resolution: String,
    /// `sha256:<hex>` of the stop token only the buyer holds.
    pub stop_hash: String,
    /// `sha256:<hex>` of the access token a VNC session presents.
    pub access_hash: String,
    /// The buyer's fresh X25519 key for this job's [`crate::handoff`].
    pub client_pubkey: String,
}

fn default_resolution() -> String {
    DEFAULT_RESOLUTION.into()
}

fn valid_sha256_ref(s: &str) -> bool {
    s.strip_prefix("sha256:").is_some_and(|h| is_hex(h, 64))
}

/// `WxH` with both sides in range (portrait allowed).
pub fn valid_resolution(r: &str) -> bool {
    let Some((w, h)) = r.split_once('x') else { return false };
    let (Ok(w), Ok(h)) = (w.parse::<u32>(), h.parse::<u32>()) else { return false };
    (320..=3840).contains(&w) && (320..=3840).contains(&h) && w * h <= 3840 * 2160
}

impl StartSpec {
    pub fn validate(&self) -> std::result::Result<(), String> {
        if self.v != SPEC_VERSION {
            return Err(format!("unsupported desktop spec version {} (this node speaks {SPEC_VERSION})", self.v));
        }
        if !(1..=MAX_DAYS).contains(&self.days) {
            return Err(format!("days must be 1..={MAX_DAYS}"));
        }
        if !(MIN_RAM_GB..=MAX_RAM_GB).contains(&self.ram_gb) {
            return Err(format!("ram must be {MIN_RAM_GB}..={MAX_RAM_GB} GB"));
        }
        if !(self.cpus.is_finite() && (0.5..=MAX_CPUS).contains(&self.cpus)) {
            return Err(format!("cpus must be 0.5..={MAX_CPUS}"));
        }
        if !valid_resolution(&self.resolution) {
            return Err("resolution must be WxH, each side 320..=3840".into());
        }
        if !valid_sha256_ref(&self.stop_hash) || !valid_sha256_ref(&self.access_hash) {
            return Err("stop_hash and access_hash must be sha256:<64 lowercase hex>".into());
        }
        if self.stop_hash == self.access_hash {
            return Err("the stop token and the access token must differ".into());
        }
        if !is_hex(&self.client_pubkey, 64) {
            return Err("client_pubkey must be an X25519 key (64 hex)".into());
        }
        Ok(())
    }
}

/// What the buyer seals to the winning worker after the accept.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
pub struct StartSecrets {
    pub v: u32,
    /// The VNC password (VNC uses at most 8 characters).
    pub vnc_password: String,
}

pub fn valid_vnc_password(p: &str) -> bool {
    (6..=8).contains(&p.len()) && p.chars().all(|c| c.is_ascii_alphanumeric())
}

impl StartSecrets {
    pub fn validate(&self) -> std::result::Result<(), String> {
        if self.v != 1 {
            return Err("unsupported secrets version".into());
        }
        if !valid_vnc_password(&self.vnc_password) {
            return Err("vnc password must be 6-8 letters or digits".into());
        }
        Ok(())
    }
}

/// `spec_inline` of a `desktop.stop` offer.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct StopSpec {
    pub v: u32,
    pub id: String,
    pub token: String,
}

pub fn valid_desktop_id(id: &str) -> bool {
    id.strip_prefix("dk-").is_some_and(|h| is_hex(h, 16))
}

impl StopSpec {
    pub fn validate(&self) -> std::result::Result<(), String> {
        if self.v != 1 {
            return Err(format!("unsupported desktop spec version {}", self.v));
        }
        if !valid_desktop_id(&self.id) {
            return Err("id must be dk-<16 hex>".into());
        }
        if !is_hex(&self.token, 64) {
            return Err("token must be 64 hex".into());
        }
        Ok(())
    }
}

/// The desktop's id, derived from the start job's id.
pub fn desktop_id(job_id: &str) -> String {
    use sha2::{Digest, Sha256};
    format!("dk-{}", &hex::encode(Sha256::digest(job_id.as_bytes()))[..16])
}

pub fn expires_at(start: u64, days: u32) -> u64 {
    start + u64::from(days) * 86_400
}

// ── container ───────────────────────────────────────────────────────────

#[derive(Clone, Debug, PartialEq)]
pub struct ContainerPlan {
    pub name: String,
    pub volume: String,
    pub image: String,
    pub memory_mb: u64,
    pub cpus: f64,
    /// Loopback port on the worker that maps to the container's VNC port.
    pub host_port: u16,
    pub run_secs: u64,
    pub resolution: String,
    pub vnc_password: String,
    pub labels: Vec<(String, String)>,
}

impl ContainerPlan {
    pub fn new(id: &str, image: &str, spec: &StartSpec, secrets: &StartSecrets, host_port: u16, now: u64, expires: u64) -> Self {
        let name = format!("c0mpute-{id}");
        Self {
            volume: name.clone(),
            name,
            image: image.to_string(),
            memory_mb: u64::from(spec.ram_gb) * 1024,
            cpus: spec.cpus,
            host_port,
            run_secs: expires.saturating_sub(now).max(1),
            resolution: spec.resolution.clone(),
            vnc_password: secrets.vnc_password.clone(),
            labels: vec![
                ("c0mpute.desktop".into(), "1".into()),
                ("c0mpute.desktop.id".into(), id.to_string()),
                ("c0mpute.desktop.expires".into(), expires.to_string()),
            ],
        }
    }

    /// `docker create` argv (without the leading `docker`). Every value is
    /// its own argument. VNC is published on 127.0.0.1 only: the one way in
    /// is the worker's [`PROTOCOL`] stream.
    pub fn create_argv(&self) -> Vec<String> {
        let mut a: Vec<String> = vec!["create".into(), "--name".into(), self.name.clone(), "--rm".into(), "--init".into()];
        for (k, v) in [
            ("--restart", "no".to_string()),
            ("--memory", format!("{}m", self.memory_mb)),
            ("--memory-swap", format!("{}m", self.memory_mb)),
            ("--cpus", format!("{}", self.cpus)),
            ("--pids-limit", "2048".into()),
            ("--shm-size", "512m".into()),
            ("--security-opt", "no-new-privileges".into()),
            ("--cap-drop", "ALL".into()),
            ("--log-opt", "max-size=10m".into()),
            ("--log-opt", "max-file=2".into()),
            ("--stop-timeout", "30".into()),
            ("--entrypoint", "timeout".into()),
        ] {
            a.push(k.into());
            a.push(v);
        }
        for (k, v) in &self.labels {
            a.push("--label".into());
            a.push(format!("{k}={v}"));
        }
        a.push("-p".into());
        a.push(format!("127.0.0.1:{}:{VNC_PORT}/tcp", self.host_port));
        a.push("-v".into());
        a.push(format!("{}:{HOME_DIR}", self.volume));
        for (k, v) in [("VNC_PW", self.vnc_password.as_str()), ("VNC_RESOLUTION", self.resolution.as_str()), ("VNC_VIEW_ONLY", "false")] {
            a.push("-e".into());
            a.push(format!("{k}={v}"));
        }
        a.push(self.image.clone());
        for x in ["-s".to_string(), "TERM".into(), "-k".into(), format!("{EXPIRY_KILL_AFTER_SECS}s"), format!("{}s", self.run_secs)] {
            a.push(x);
        }
        a.push("/dockerstartup/vnc_startup.sh".into());
        a.push("--wait".into());
        a
    }
}

/// What a worker needs from a container runtime. [`Docker`] in production.
#[async_trait::async_trait]
pub trait Runtime: Send + Sync + 'static {
    async fn create(&self, plan: &ContainerPlan) -> Result<()>;
    async fn start(&self, name: &str) -> Result<()>;
    async fn running(&self, name: &str) -> bool;
    async fn remove(&self, name: &str, volume: &str);
    /// `(container, expires_at)` of every labelled desktop.
    async fn labelled(&self) -> Result<Vec<(String, u64)>>;
}

pub struct Docker;

#[async_trait::async_trait]
impl Runtime for Docker {
    async fn create(&self, plan: &ContainerPlan) -> Result<()> {
        let argv = plan.create_argv();
        let args: Vec<&str> = argv.iter().map(String::as_str).collect();
        docker(&args, Duration::from_secs(120)).await.map(|_| ())
    }
    async fn start(&self, name: &str) -> Result<()> {
        docker(&["start", name], Duration::from_secs(60)).await.map(|_| ())
    }
    async fn running(&self, name: &str) -> bool {
        docker(&["inspect", "-f", "{{.State.Running}}", name], Duration::from_secs(15)).await.is_ok_and(|s| s == "true")
    }
    async fn remove(&self, name: &str, volume: &str) {
        let _ = docker(&["rm", "-f", name], Duration::from_secs(60)).await;
        let _ = docker(&["volume", "rm", "-f", volume], Duration::from_secs(60)).await;
    }
    async fn labelled(&self) -> Result<Vec<(String, u64)>> {
        let out = docker(&["ps", "-a", "--filter", "label=c0mpute.desktop=1", "--format", "{{.Names}}\t{{.Label \"c0mpute.desktop.expires\"}}"], Duration::from_secs(30)).await?;
        Ok(crate::gameserver::parse_labelled(&out))
    }
}

// ── session handshake ───────────────────────────────────────────────────

/// The first line a client writes on a [`PROTOCOL`] stream.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Hello {
    pub v: u32,
    pub id: String,
    /// The access token (64 hex) whose hash is in the start spec.
    pub token: String,
}

/// Read one `\n`-terminated line of at most `max` bytes.
pub async fn read_line<R: AsyncRead + Unpin>(r: &mut R, max: usize) -> Result<String> {
    let mut out = Vec::with_capacity(128);
    let mut b = [0u8; 1];
    loop {
        if r.read(&mut b).await? == 0 {
            bail!("stream closed before the line ended");
        }
        if b[0] == b'\n' {
            break;
        }
        out.push(b[0]);
        if out.len() > max {
            bail!("line too long");
        }
    }
    Ok(String::from_utf8(out)?)
}

/// Client side: send the hello and wait for the worker's `ok`. After it the
/// stream carries raw RFB (VNC) bytes both ways.
pub async fn client_handshake<S: AsyncRead + AsyncWrite + Unpin>(s: &mut S, id: &str, token: &str) -> Result<()> {
    let mut line = serde_json::to_vec(&Hello { v: 1, id: id.into(), token: token.into() })?;
    line.push(b'\n');
    s.write_all(&line).await?;
    s.flush().await?;
    let reply = tokio::time::timeout(Duration::from_secs(20), read_line(s, MAX_HELLO)).await.context("worker did not answer the hello")??;
    match reply.strip_prefix("err ") {
        Some(e) => bail!("worker refused: {e}"),
        None if reply == "ok" => Ok(()),
        None => bail!("unexpected reply: {reply}"),
    }
}

/// Pipe a futures-io stream (a libp2p stream) and a TCP connection both ways
/// until either side closes.
pub async fn pipe<S: AsyncRead + AsyncWrite + Unpin + Send>(s: S, tcp: tokio::net::TcpStream) -> (u64, u64) {
    let (mut sr, mut sw) = s.split();
    let (mut tr, mut tw) = tcp.into_split();
    let up = async {
        let mut buf = vec![0u8; 32 * 1024];
        let mut n_total = 0u64;
        loop {
            let n = match sr.read(&mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(n) => n,
            };
            if tw.write_all(&buf[..n]).await.is_err() {
                break;
            }
            n_total += n as u64;
        }
        let _ = tw.shutdown().await;
        n_total
    };
    let down = async {
        let mut buf = vec![0u8; 32 * 1024];
        let mut n_total = 0u64;
        loop {
            let n = match tr.read(&mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(n) => n,
            };
            if sw.write_all(&buf[..n]).await.is_err() || sw.flush().await.is_err() {
                break;
            }
            n_total += n as u64;
        }
        let _ = sw.close().await;
        n_total
    };
    // Either side closing ends the session: VNC has no half-close.
    tokio::select! {
        a = up => (a, 0),
        b = down => (0, b),
    }
}

/// Open a session to a desktop: dial the worker, open the stream, shake hands.
pub async fn open_session(net: &Libp2pNetwork, worker: &str, id: &str, token: &str, timeout: Duration) -> Result<P2pStream> {
    let peer: PeerId = worker.parse().context("worker is not a peer id")?;
    let mut s = tokio::time::timeout(timeout, async { net.stream_control().open_stream(peer, PROTOCOL).await.map_err(|e| anyhow!("{e}")) })
        .await
        .context("timed out reaching the worker")??;
    client_handshake(&mut s, id, token).await?;
    Ok(s)
}

// ── worker ──────────────────────────────────────────────────────────────

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct DesktopState {
    pub id: String,
    pub container: String,
    pub volume: String,
    pub ram_mb: u64,
    pub host_port: u16,
    pub resolution: String,
    pub started_at: u64,
    pub expires_at: u64,
    pub stop_hash: String,
    pub access_hash: String,
    pub buyer: String,
    #[serde(default)]
    pub stopped_at: Option<u64>,
}

impl DesktopState {
    pub fn running(&self) -> bool {
        self.stopped_at.is_none()
    }
}

/// Whether one more desktop of this spec fits.
pub fn has_capacity(cfg: &crate::config::DesktopConfig, total_ram_mb: u64, desktops: &HashMap<String, DesktopState>, spec: &StartSpec) -> std::result::Result<(), String> {
    if spec.days > cfg.max_days.min(MAX_DAYS) {
        return Err(format!("this node rents at most {} days", cfg.max_days));
    }
    let live: Vec<&DesktopState> = desktops.values().filter(|d| d.running()).collect();
    if live.len() as u32 >= cfg.max_desktops {
        return Err("no desktop slot free".into());
    }
    let cap_mb = if cfg.max_total_ram_gb == 0 { total_ram_mb / 2 } else { u64::from(cfg.max_total_ram_gb) * 1024 };
    let used: u64 = live.iter().map(|d| d.ram_mb).sum();
    if used + u64::from(spec.ram_gb) * 1024 > cap_mb {
        return Err("not enough RAM left for desktops".into());
    }
    Ok(())
}

/// Check a hello against the desktops this worker holds.
pub fn authorize(desktops: &HashMap<String, DesktopState>, hello: &Hello, now: u64) -> std::result::Result<u16, &'static str> {
    if hello.v != 1 || !valid_desktop_id(&hello.id) || !is_hex(&hello.token, 64) {
        return Err("bad hello");
    }
    let Some(d) = desktops.get(&hello.id) else { return Err("no such desktop") };
    // Constant-ish time is not needed: the comparison is between hashes.
    if d.access_hash != sha256_ref(hello.token.as_bytes()) {
        return Err("wrong access token");
    }
    if !d.running() || d.expires_at <= now {
        return Err("desktop has ended");
    }
    Ok(d.host_port)
}

pub struct Worker {
    net: Arc<Libp2pNetwork>,
    cfg: crate::config::DesktopConfig,
    state_path: PathBuf,
    state_dir: PathBuf,
    rt: Arc<dyn Runtime>,
    desktops: Mutex<HashMap<String, DesktopState>>,
    sessions: Mutex<HashMap<String, Arc<AtomicUsize>>>,
}

impl Worker {
    pub fn new(net: Arc<Libp2pNetwork>, cfg: crate::config::DesktopConfig, state_dir: &Path) -> Arc<Self> {
        Self::with_runtime(net, cfg, state_dir, Arc::new(Docker))
    }

    pub fn with_runtime(net: Arc<Libp2pNetwork>, cfg: crate::config::DesktopConfig, state_dir: &Path, rt: Arc<dyn Runtime>) -> Arc<Self> {
        let state_path = state_dir.join("desktops.json");
        let desktops = std::fs::read(&state_path).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        Arc::new(Self {
            net,
            cfg,
            state_path,
            state_dir: state_dir.to_path_buf(),
            rt,
            desktops: Mutex::new(desktops),
            sessions: Mutex::new(HashMap::new()),
        })
    }

    pub fn snapshot(&self) -> HashMap<String, DesktopState> {
        self.desktops.lock().map(|g| g.clone()).unwrap_or_default()
    }

    fn save(&self) {
        let snap = self.snapshot();
        let _ = std::fs::create_dir_all(&self.state_dir);
        let tmp = self.state_path.with_extension("tmp");
        if std::fs::write(&tmp, serde_json::to_vec_pretty(&snap).unwrap_or_default()).is_ok() {
            let _ = std::fs::rename(&tmp, &self.state_path);
        }
    }

    fn used_ports(desktops: &HashMap<String, DesktopState>) -> HashSet<u16> {
        desktops.values().filter(|d| d.running()).map(|d| d.host_port).collect()
    }

    pub fn accepts_start(&self, offer: &JobOffer) -> bool {
        let spec = match crate::job_e2e::bid_spec(offer) {
            Some(crate::job_e2e::BidSpec::Public(v)) => Some(crate::job_e2e::with_placeholders(
                v,
                &[
                    ("stop_hash", json!(format!("sha256:{}", "0".repeat(64)))),
                    ("access_hash", json!(format!("sha256:{}", "1".repeat(64)))),
                    ("client_pubkey", json!("1".repeat(64))),
                ],
            )),
            Some(crate::job_e2e::BidSpec::Full(v)) => Some(v.clone()),
            None => None,
        };
        let Some(spec) = spec.and_then(|v| serde_json::from_value::<StartSpec>(v).ok()) else {
            return false;
        };
        if spec.validate().is_err() {
            return false;
        }
        if offer.max_price_usd + 1e-9 < self.cfg.usd_per_day * f64::from(spec.days) {
            return false;
        }
        let desktops = self.snapshot();
        if has_capacity(&self.cfg, crate::text::local_ram_mb(), &desktops, &spec).is_err() {
            return false;
        }
        allocate_ports(self.cfg.port_min, self.cfg.port_max, 1, &Self::used_ports(&desktops), port_bindable).is_some()
    }

    pub fn accepts_stop(&self, offer: &JobOffer) -> bool {
        if let Some(crate::job_e2e::BidSpec::Public(v)) = crate::job_e2e::bid_spec(offer) {
            let (Some(id), Some(h)) = (v["id"].as_str(), v["token_hash"].as_str()) else {
                return false;
            };
            return self.snapshot().get(id).is_some_and(|d| d.stop_hash == h);
        }
        let Some(spec) = offer.spec_inline.as_ref().and_then(|v| serde_json::from_value::<StopSpec>(v.clone()).ok()) else {
            return false;
        };
        spec.validate().is_ok() && self.snapshot().get(&spec.id).is_some_and(|d| d.stop_hash == sha256_ref(spec.token.as_bytes()))
    }

    async fn start(&self, job: &AcceptedJob) -> Result<Value> {
        let spec: StartSpec = serde_json::from_value(job.accept.spec_inline.clone().context("accept lacks spec_inline")?)?;
        spec.validate().map_err(|e| anyhow!(e))?;
        let raw = crate::handoff::receive(&self.net, WORKLOAD_START, &job.accept, &spec.client_pubkey, HANDOFF_WAIT).await.context("receive the sealed VNC password")?;
        let secrets: StartSecrets = serde_json::from_slice(&raw).context("sealed secrets are not JSON")?;
        drop(raw);
        secrets.validate().map_err(|e| anyhow!(e))?;
        let id = desktop_id(&job.accept.job_id);
        let plan = {
            let mut desktops = self.desktops.lock().map_err(|_| anyhow!("state lock poisoned"))?;
            if desktops.contains_key(&id) {
                bail!("desktop {id} already exists");
            }
            has_capacity(&self.cfg, crate::text::local_ram_mb(), &desktops, &spec).map_err(|e| anyhow!(e))?;
            let port = allocate_ports(self.cfg.port_min, self.cfg.port_max, 1, &Self::used_ports(&desktops), port_bindable).context("no free loopback port")?;
            let started = now_secs();
            let expires = expires_at(started, spec.days);
            let plan = ContainerPlan::new(&id, &self.cfg.image, &spec, &secrets, port, started, expires);
            desktops.insert(
                id.clone(),
                DesktopState {
                    id: id.clone(),
                    container: plan.name.clone(),
                    volume: plan.volume.clone(),
                    ram_mb: plan.memory_mb,
                    host_port: port,
                    resolution: spec.resolution.clone(),
                    started_at: started,
                    expires_at: expires,
                    stop_hash: spec.stop_hash.clone(),
                    access_hash: spec.access_hash.clone(),
                    buyer: job.accept.buyer_peer_id.clone(),
                    stopped_at: None,
                },
            );
            plan
        };
        let res = async {
            self.rt.create(&plan).await?;
            self.rt.start(&plan.name).await?;
            wait_for_vnc(plan.host_port, Duration::from_secs(90)).await
        }
        .await;
        if let Err(e) = res {
            self.rt.remove(&plan.name, &plan.volume).await;
            if let Ok(mut d) = self.desktops.lock() {
                d.remove(&id);
            }
            return Err(e);
        }
        self.save();
        let expires = plan.labels.iter().find(|(k, _)| k == "c0mpute.desktop.expires").and_then(|(_, v)| v.parse::<u64>().ok()).unwrap_or(0);
        info!(%id, expires_at = expires, "desktop: started");
        Ok(json!({
            "v": 1, "ok": true, "id": id, "worker": self.net.peer_id().to_base58(),
            "expires_at": expires, "resolution": spec.resolution, "image": plan.image,
            "protocol": PROTOCOL.as_ref(),
        }))
    }

    async fn stop(&self, job: &AcceptedJob) -> Result<Value> {
        let spec: StopSpec = serde_json::from_value(job.accept.spec_inline.clone().context("accept lacks spec_inline")?)?;
        spec.validate().map_err(|e| anyhow!(e))?;
        let d = self.snapshot().get(&spec.id).cloned().with_context(|| format!("no desktop {}", spec.id))?;
        if d.stop_hash != sha256_ref(spec.token.as_bytes()) {
            bail!("wrong stop token");
        }
        self.end(&d).await;
        Ok(json!({"v": 1, "ok": true, "id": d.id, "stopped_at": now_secs()}))
    }

    async fn end(&self, d: &DesktopState) {
        self.rt.remove(&d.container, &d.volume).await;
        if let Ok(mut all) = self.desktops.lock()
            && let Some(e) = all.get_mut(&d.id)
        {
            e.stopped_at = Some(now_secs());
        }
        self.save();
        info!(id = %d.id, "desktop: ended, container and home volume removed");
    }

    /// Kill labelled desktops past their expiry (also ones this worker lost
    /// track of), end expired desktops, forget long-stopped ones.
    pub async fn reap_once(&self) {
        let now = now_secs();
        if let Ok(labelled) = self.rt.labelled().await {
            for (name, exp) in labelled {
                if exp <= now {
                    warn!(container = %name, "desktop: reservation passed; killing");
                    self.rt.remove(&name, &name).await;
                }
            }
        }
        for d in self.snapshot().values() {
            if d.running() && d.expires_at <= now {
                self.end(d).await;
            }
        }
        if let Ok(mut all) = self.desktops.lock() {
            all.retain(|_, d| d.stopped_at.is_none_or(|t| now.saturating_sub(t) < KEEP_STOPPED_SECS));
        }
        self.save();
    }

    /// Accept VNC sessions on [`PROTOCOL`] for as long as the worker runs.
    pub fn serve_sessions(self: &Arc<Self>) -> Result<tokio::task::JoinHandle<()>> {
        let mut incoming = self.net.stream_control().accept(PROTOCOL).map_err(|e| anyhow!("accept {PROTOCOL}: {e}"))?;
        let me = self.clone();
        Ok(tokio::spawn(async move {
            while let Some((peer, stream)) = incoming.next().await {
                let me = me.clone();
                tokio::spawn(async move {
                    if let Err(e) = me.session(stream).await {
                        debug!(%peer, err = %format!("{e:#}"), "desktop: session ended");
                    }
                });
            }
        }))
    }

    async fn session(&self, mut stream: P2pStream) -> Result<()> {
        let line = tokio::time::timeout(Duration::from_secs(15), read_line(&mut stream, MAX_HELLO)).await.context("no hello")??;
        let hello: Hello = serde_json::from_str(&line).context("hello is not JSON")?;
        let port = match authorize(&self.snapshot(), &hello, now_secs()) {
            Ok(p) => p,
            Err(e) => {
                let _ = stream.write_all(format!("err {e}\n").as_bytes()).await;
                let _ = stream.close().await;
                bail!("refused: {e}");
            }
        };
        let counter = self.sessions.lock().map_err(|_| anyhow!("lock"))?.entry(hello.id.clone()).or_default().clone();
        if counter.fetch_add(1, Ordering::SeqCst) >= MAX_SESSIONS_PER_DESKTOP {
            counter.fetch_sub(1, Ordering::SeqCst);
            let _ = stream.write_all(b"err too many sessions\n").await;
            bail!("too many sessions");
        }
        let res = async {
            let tcp = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.context("desktop VNC port")?;
            tcp.set_nodelay(true).ok();
            stream.write_all(b"ok\n").await?;
            stream.flush().await?;
            let (up, down) = pipe(stream, tcp).await;
            debug!(id = %hello.id, up, down, "desktop: session closed");
            Ok(())
        }
        .await;
        counter.fetch_sub(1, Ordering::SeqCst);
        res
    }
}

async fn wait_for_vnc(port: u16, within: Duration) -> Result<()> {
    let deadline = Instant::now() + within;
    loop {
        if let Ok(mut s) = tokio::net::TcpStream::connect(("127.0.0.1", port)).await {
            // An RFB server speaks first: "RFB 003.008\n".
            let mut b = [0u8; 12];
            if tokio::time::timeout(Duration::from_secs(5), s.read_exact(&mut b)).await.is_ok_and(|r| r.is_ok()) && b.starts_with(b"RFB ") {
                return Ok(());
            }
        }
        if Instant::now() > deadline {
            bail!("the desktop's VNC server did not come up");
        }
        tokio::time::sleep(Duration::from_secs(2)).await;
    }
}

fn spawn_runner(worker: Arc<Worker>, store: c0mpute_store::ChunkStore, load: WorkerLoad, stop: bool) -> mpsc::Sender<AcceptedJob> {
    let (tx, mut rx) = mpsc::channel::<AcceptedJob>(8);
    tokio::spawn(async move {
        while let Some(job) = rx.recv().await {
            let Some(slot) = load.acquire().await else { return };
            let w = worker.clone();
            let store = store.clone();
            tokio::spawn(async move {
                let _slot = slot;
                let res = if stop { w.stop(&job).await } else { w.start(&job).await };
                let res = match res {
                    Ok(v) => match serde_json::to_vec(&v) {
                        Ok(b) => crate::pieces::publish_result_bytes(&w.net, &store, &job.accept, &b).await,
                        Err(e) => Err(e.into()),
                    },
                    Err(e) => Err(e),
                };
                match res {
                    Ok(hash) => publish_receipt(&w.net, &job.accept, Some(hash), JobStatus::Completed).await,
                    Err(e) => {
                        warn!(job_id = %job.accept.job_id, stop, err = %format!("{e:#}"), "desktop: job failed");
                        publish_receipt(&w.net, &job.accept, None, JobStatus::Failed).await;
                    }
                }
            });
        }
    });
    tx
}

static READY: OnceLock<Mutex<Option<(Instant, bool)>>> = OnceLock::new();

/// Docker works and the image is present (cached for a minute).
pub fn ready_cached(cfg: &crate::Config) -> bool {
    let cell = READY.get_or_init(|| Mutex::new(None));
    if let Ok(g) = cell.lock()
        && let Some((t, r)) = *g
        && t.elapsed() < Duration::from_secs(60)
    {
        return r;
    }
    let r = docker_sync_ok(&["image", "inspect", &cfg.desktop.image]);
    if let Ok(mut g) = cell.lock() {
        *g = Some((Instant::now(), r));
    }
    r
}

pub fn role_tags(cfg: &crate::Config) -> Vec<String> {
    if ready_cached(cfg) { vec![ROLE_TAG.to_string()] } else { Vec::new() }
}

/// Supervisor entry: pull the image, kill expired leftovers, accept VNC
/// sessions, subscribe to start and stop offers and run the sweep.
pub async fn run_worker(net: Arc<Libp2pNetwork>, store: c0mpute_store::ChunkStore, config: crate::Config, state_dir: PathBuf) {
    if !docker_sync_ok(&["info", "--format", "{{.ServerVersion}}"]) {
        info!("desktop: docker is not usable here; not renting desktops");
        return;
    }
    let worker = Worker::new(net.clone(), config.desktop.clone(), &state_dir);
    worker.reap_once().await;
    let w = worker.clone();
    tokio::spawn(async move {
        loop {
            w.reap_once().await;
            tokio::time::sleep(REAP_EVERY).await;
        }
    });
    // Sessions keep working for desktops that are already up even if the pull below fails.
    if let Err(e) = worker.serve_sessions() {
        warn!(err = %format!("{e:#}"), "desktop: cannot accept sessions");
        return;
    }
    if !docker_sync_ok(&["image", "inspect", &config.desktop.image]) {
        info!(image = %config.desktop.image, "desktop: pulling image");
        if let Err(e) = docker(&["pull", &config.desktop.image], Duration::from_secs(1800)).await {
            warn!(err = %format!("{e:#}"), "desktop: image pull failed; not renting desktops");
            return;
        }
    }
    let tags = crate::capabilities::tags_from_config(&config);
    info!(max = config.desktop.max_desktops, usd_per_day = config.desktop.usd_per_day, "desktop: renting desktops");
    let load = WorkerLoad::for_role(WORKLOAD_START);
    let w = worker.clone();
    let start_filter: crate::dispatch::OfferFilter = Arc::new(move |o| w.accepts_start(o));
    let w = worker.clone();
    let stop_filter: crate::dispatch::OfferFilter = Arc::new(move |o| w.accepts_stop(o));
    crate::dispatch::run_worker_subscriber_with_load(
        net.clone(),
        WORKLOAD_START.into(),
        tags.clone(),
        Some(spawn_runner(worker.clone(), store.clone(), load.clone(), false)),
        Some(start_filter),
        Some(config.pricing.clone()),
        Some(load.clone()),
    );
    crate::dispatch::run_worker_subscriber_with_load(net, WORKLOAD_STOP.into(), tags, Some(spawn_runner(worker, store, load.clone(), true)), Some(stop_filter), None, Some(load));
}

// ── gateway bridge (browsers) ───────────────────────────────────────────

/// Bridge sessions one gateway carries at once.
const MAX_BRIDGE_SESSIONS: usize = 64;

/// What a browser sends as its first WebSocket text message.
#[derive(Clone, Debug, Deserialize)]
pub struct BridgeHello {
    pub v: u32,
    /// The worker's peer id.
    pub w: String,
    pub id: String,
    pub token: String,
}

#[derive(Clone)]
struct Bridge {
    net: Arc<Libp2pNetwork>,
    slots: Arc<tokio::sync::Semaphore>,
}

/// `GET /desktop/v1/ws`: a WebSocket the c0mpute.com/desktop app hands to
/// noVNC. The first text message is a [`BridgeHello`]; the gateway opens a
/// [`PROTOCOL`] stream to that worker, answers `ok` (or closes with the
/// reason) and from then on carries binary RFB frames both ways. The token
/// travels inside the TLS socket, never in the URL.
pub fn router(net: Arc<Libp2pNetwork>) -> axum::Router {
    use axum::routing::get;
    axum::Router::new()
        .route("/desktop/v1/ws", get(ws_upgrade))
        .with_state(Bridge { net, slots: Arc::new(tokio::sync::Semaphore::new(MAX_BRIDGE_SESSIONS)) })
}

async fn ws_upgrade(axum::extract::State(b): axum::extract::State<Bridge>, ws: axum::extract::ws::WebSocketUpgrade) -> axum::response::Response {
    ws.protocols(["binary"]).max_message_size(4 * 1024 * 1024).on_upgrade(move |socket| async move {
        if let Err(e) = bridge_session(b, socket).await {
            debug!(err = %format!("{e:#}"), "desktop: bridge session ended");
        }
    })
}

async fn bridge_session(b: Bridge, mut ws: axum::extract::ws::WebSocket) -> Result<()> {
    use axum::extract::ws::{CloseFrame, Message};
    use futures::SinkExt;
    let close = |reason: String| Message::Close(Some(CloseFrame { code: 4000, reason: reason.chars().take(120).collect::<String>().into() }));
    let Ok(_slot) = b.slots.clone().try_acquire_owned() else {
        let _ = ws.send(close("gateway busy".into())).await;
        bail!("bridge full");
    };
    let hello = match tokio::time::timeout(Duration::from_secs(15), ws.recv()).await {
        Ok(Some(Ok(Message::Text(t)))) => serde_json::from_str::<BridgeHello>(t.as_str()).context("bad hello")?,
        _ => bail!("no hello"),
    };
    if hello.v != 1 || !valid_desktop_id(&hello.id) || !is_hex(&hello.token, 64) {
        let _ = ws.send(close("bad hello".into())).await;
        bail!("bad hello");
    }
    let stream = match open_session(&b.net, &hello.w, &hello.id, &hello.token, Duration::from_secs(30)).await {
        Ok(s) => s,
        Err(e) => {
            let _ = ws.send(close(format!("{e:#}"))).await;
            return Err(e);
        }
    };
    ws.send(Message::Text("ok".into())).await?;
    let (mut sr, mut sw) = stream.split();
    let (mut wtx, mut wrx) = ws.split();
    let up = async {
        while let Some(Ok(m)) = wrx.next().await {
            let data = match m {
                Message::Binary(d) => d,
                Message::Close(_) => break,
                _ => continue,
            };
            if sw.write_all(&data).await.is_err() || sw.flush().await.is_err() {
                break;
            }
        }
        let _ = sw.close().await;
    };
    let down = async {
        let mut buf = vec![0u8; 32 * 1024];
        loop {
            let n = match sr.read(&mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(n) => n,
            };
            if wtx.send(Message::Binary(buf[..n].to_vec().into())).await.is_err() {
                break;
            }
        }
        let _ = wtx.send(Message::Close(None)).await;
    };
    tokio::select! {
        _ = up => {},
        _ = down => {},
    }
    Ok(())
}

// ── buyer ───────────────────────────────────────────────────────────────

/// What the buyer keeps about a desktop (`desktop ls`), mode 0600.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Rental {
    pub id: String,
    pub worker: String,
    pub job_id: String,
    pub started_at: u64,
    pub expires_at: u64,
    pub days: u32,
    pub ram_gb: u32,
    pub cpus: f64,
    pub resolution: String,
    pub price_usd: f64,
    /// Ends the rental. Never leaves this machine until `desktop stop`.
    pub stop_token: String,
    /// Opens VNC sessions. A share link carries it.
    pub access_token: String,
    pub vnc_password: String,
    #[serde(default)]
    pub stopped_at: Option<u64>,
}

impl Rental {
    /// The link the c0mpute.com/desktop app opens. Everything after `#` stays
    /// in the browser: it is never sent to a server.
    pub fn share_link(&self, base: &str) -> String {
        let payload = json!({"v": 1, "id": self.id, "w": self.worker, "a": self.access_token, "p": self.vnc_password, "e": self.expires_at, "r": self.resolution});
        let enc = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(serde_json::to_vec(&payload).unwrap_or_default());
        format!("{base}#d={enc}")
    }
}

pub fn buyer_dir() -> PathBuf {
    crate::config::data_dir().unwrap_or_else(|| PathBuf::from("./c0mpute-data")).join("desktop")
}

pub fn load_rentals(dir: &Path) -> Vec<Rental> {
    std::fs::read(dir.join("rentals.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

fn write_private(p: &Path, bytes: &[u8]) -> Result<()> {
    if let Some(d) = p.parent() {
        std::fs::create_dir_all(d)?;
    }
    let tmp = p.with_extension("tmp");
    std::fs::write(&tmp, bytes)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600))?;
    }
    std::fs::rename(&tmp, p)?;
    Ok(())
}

fn upsert_rental(dir: &Path, r: &Rental) -> Result<()> {
    let mut all = load_rentals(dir);
    match all.iter_mut().find(|x| x.id == r.id) {
        Some(x) => *x = r.clone(),
        None => all.push(r.clone()),
    }
    write_private(&dir.join("rentals.json"), &serde_json::to_vec_pretty(&all)?)
}

/// Find a rental by id or unique id prefix.
pub fn find_rental(dir: &Path, id: &str) -> Result<Rental> {
    let all = load_rentals(dir);
    let hits: Vec<&Rental> = all.iter().filter(|r| r.id == id || r.id.starts_with(id)).collect();
    match hits.as_slice() {
        [one] => Ok((*one).clone()),
        [] => bail!("no desktop {id} (see `c0mpute desktop ls`)"),
        _ => bail!("{id} matches more than one desktop"),
    }
}

fn random_password() -> String {
    const A: &[u8] = b"abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    (0..8).map(|_| A[rand::random::<usize>() % A.len()] as char).collect()
}

pub struct StartRequest {
    pub days: u32,
    pub ram_gb: u32,
    pub cpus: f64,
    pub resolution: String,
    /// Cap for the whole rental; default days x [`USD_PER_DAY`].
    pub max_price_usd: f64,
    pub workers: Vec<String>,
    pub timeout: Duration,
}

pub async fn start_with(net: Arc<Libp2pNetwork>, dir: &Path, req: StartRequest) -> Result<Rental> {
    let stop_token = hex::encode(rand::random::<[u8; 32]>());
    let access_token = hex::encode(rand::random::<[u8; 32]>());
    let vnc_password = random_password();
    let kp = crate::handoff::keypair();
    let spec = StartSpec {
        v: SPEC_VERSION,
        days: req.days,
        ram_gb: req.ram_gb,
        cpus: req.cpus,
        resolution: req.resolution.clone(),
        stop_hash: sha256_ref(stop_token.as_bytes()),
        access_hash: sha256_ref(access_token.as_bytes()),
        client_pubkey: kp.public_hex.clone(),
    };
    spec.validate().map_err(|e| anyhow!(e))?;
    let secrets = StartSecrets { v: 1, vnc_password: vnc_password.clone() };
    let mut handoff = crate::handoff::BuyerHandoff::spawn(net.clone(), WORKLOAD_START, kp, serde_json::to_vec(&secrets)?)?;
    let res = crate::gameserver::auction(
        net.clone(),
        WORKLOAD_START,
        serde_json::to_value(&spec)?,
        vec![ROLE_TAG.into()],
        req.workers.clone(),
        Vec::new(),
        req.max_price_usd,
        req.timeout,
        Some(handoff.notify()?),
    )
    .await;
    handoff.finish();
    let (o, v) = res?;
    let rental = Rental {
        id: v["id"].as_str().context("result has no id")?.to_string(),
        worker: o.accepted_bid.bidder_peer_id.clone(),
        job_id: o.job_id.clone(),
        started_at: now_secs(),
        expires_at: v["expires_at"].as_u64().context("result has no expires_at")?,
        days: req.days,
        ram_gb: req.ram_gb,
        cpus: req.cpus,
        resolution: req.resolution,
        price_usd: o.accepted_bid.price_usd,
        stop_token,
        access_token,
        vnc_password,
        stopped_at: None,
    };
    upsert_rental(dir, &rental)?;
    Ok(rental)
}

pub async fn stop_with(net: Arc<Libp2pNetwork>, dir: &Path, id: &str, timeout: Duration) -> Result<Rental> {
    let mut r = find_rental(dir, id)?;
    let spec = StopSpec { v: 1, id: r.id.clone(), token: r.stop_token.clone() };
    crate::gameserver::auction(net, WORKLOAD_STOP, serde_json::to_value(&spec)?, vec![ROLE_TAG.into()], vec![r.worker.clone()], Vec::new(), 0.0, timeout, None).await?;
    r.stopped_at = Some(now_secs());
    upsert_rental(dir, &r)?;
    Ok(r)
}

/// Forward `listen` (e.g. 127.0.0.1:5901) to the desktop over the c0mpute
/// network: every local TCP connection becomes one [`PROTOCOL`] stream.
pub async fn forward(net: Arc<Libp2pNetwork>, rental: Rental, listen: std::net::SocketAddr) -> Result<()> {
    let l =tokio::net::TcpListener::bind(listen).await.with_context(|| format!("listen on {listen}"))?;
    loop {
        let (tcp, from) = l.accept().await?;
        tcp.set_nodelay(true).ok();
        let net = net.clone();
        let r = rental.clone();
        tokio::spawn(async move {
            match open_session(&net, &r.worker, &r.id, &r.access_token, Duration::from_secs(60)).await {
                Ok(s) => {
                    let (up, down) = pipe(s, tcp).await;
                    debug!(%from, up, down, "desktop: local session closed");
                }
                Err(e) => warn!(%from, err = %format!("{e:#}"), "desktop: could not open a session"),
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spec() -> StartSpec {
        StartSpec {
            v: 1,
            days: 1,
            ram_gb: 4,
            cpus: 2.0,
            resolution: "1280x800".into(),
            stop_hash: sha256_ref(b"stop"),
            access_hash: sha256_ref(b"access"),
            client_pubkey: "a".repeat(64),
        }
    }

    #[test]
    fn spec_validation() {
        assert!(spec().validate().is_ok());
        assert!(StartSpec { days: 0, ..spec() }.validate().is_err());
        assert!(StartSpec { days: MAX_DAYS + 1, ..spec() }.validate().is_err());
        assert!(StartSpec { ram_gb: 1, ..spec() }.validate().is_err());
        assert!(StartSpec { resolution: "390x844".into(), ..spec() }.validate().is_ok(), "phone portrait");
        assert!(StartSpec { resolution: "99999x2".into(), ..spec() }.validate().is_err());
        assert!(StartSpec { access_hash: spec().stop_hash, ..spec() }.validate().is_err());
        assert!(StartSecrets { v: 1, vnc_password: "abc12345".into() }.validate().is_ok());
        assert!(StartSecrets { v: 1, vnc_password: "abc".into() }.validate().is_err());
        assert!(StartSecrets { v: 1, vnc_password: "ab c1234".into() }.validate().is_err());
    }

    #[test]
    fn vnc_is_published_on_loopback_only_and_expires() {
        let s = spec();
        let p = ContainerPlan::new("dk-0123456789abcdef", IMAGE, &s, &StartSecrets { v: 1, vnc_password: "pw123456".into() }, 25901, 1000, expires_at(1000, 1));
        let a = p.create_argv();
        let i = a.iter().position(|x| x == "-p").unwrap();
        assert_eq!(a[i + 1], "127.0.0.1:25901:5901/tcp");
        assert_eq!(a.iter().filter(|x| *x == "-p").count(), 1);
        assert!(a.contains(&"--rm".to_string()) && a.contains(&"ALL".to_string()));
        let img = a.iter().position(|x| x == IMAGE).unwrap();
        assert_eq!(&a[img + 1..], ["-s", "TERM", "-k", "60s", "86400s", "/dockerstartup/vnc_startup.sh", "--wait"]);
        assert!(a.contains(&"VNC_PW=pw123456".to_string()));
    }

    #[test]
    fn authorize_checks_token_and_expiry() {
        let mut m = HashMap::new();
        let id = "dk-0123456789abcdef".to_string();
        let token = "b".repeat(64);
        m.insert(
            id.clone(),
            DesktopState {
                id: id.clone(),
                container: "c".into(),
                volume: "c".into(),
                ram_mb: 4096,
                host_port: 25900,
                resolution: DEFAULT_RESOLUTION.into(),
                started_at: 0,
                expires_at: 100,
                stop_hash: sha256_ref(b"x"),
                access_hash: sha256_ref(token.as_bytes()),
                buyer: "p".into(),
                stopped_at: None,
            },
        );
        let h = |t: &str| Hello { v: 1, id: id.clone(), token: t.into() };
        assert_eq!(authorize(&m, &h(&token), 50), Ok(25900));
        assert_eq!(authorize(&m, &h(&"c".repeat(64)), 50), Err("wrong access token"));
        assert_eq!(authorize(&m, &h(&token), 100), Err("desktop has ended"));
        assert_eq!(authorize(&m, &Hello { v: 1, id: "dk-ffffffffffffffff".into(), token: token.clone() }, 50), Err("no such desktop"));
    }

    #[test]
    fn capacity_counts_live_desktops() {
        let cfg = crate::config::DesktopConfig { max_desktops: 1, max_total_ram_gb: 8, ..Default::default() };
        let empty = HashMap::new();
        assert!(has_capacity(&cfg, 16 * 1024, &empty, &spec()).is_ok());
        assert!(has_capacity(&cfg, 16 * 1024, &empty, &StartSpec { ram_gb: 16, ..spec() }).is_err());
        assert!(has_capacity(&cfg, 16 * 1024, &empty, &StartSpec { days: 30, ..spec() }).is_err(), "default max_days 7");
    }

    #[test]
    fn share_link_keeps_secrets_in_the_fragment() {
        let r = Rental {
            id: "dk-0123456789abcdef".into(),
            worker: "12D3KooW".into(),
            job_id: "j".into(),
            started_at: 0,
            expires_at: 9,
            days: 1,
            ram_gb: 4,
            cpus: 2.0,
            resolution: DEFAULT_RESOLUTION.into(),
            price_usd: 5.0,
            stop_token: "s".repeat(64),
            access_token: "a".repeat(64),
            vnc_password: "pw123456".into(),
            stopped_at: None,
        };
        let link = r.share_link(APP_URL);
        let (base, frag) = link.split_once('#').unwrap();
        assert_eq!(base, APP_URL);
        let v: Value = serde_json::from_slice(&base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(frag.strip_prefix("d=").unwrap()).unwrap()).unwrap();
        assert_eq!(v["a"], json!("a".repeat(64)));
        assert!(!link.contains(&"s".repeat(64)), "the stop token never goes in a link");
    }

    #[tokio::test]
    async fn handshake_and_pipe_over_an_in_memory_stream() {
        // A fake RFB server on loopback.
        let srv = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = srv.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (mut s, _) = srv.accept().await.unwrap();
            s.write_all(b"RFB 003.008\n").await.unwrap();
            let mut b = [0u8; 4];
            s.read_exact(&mut b).await.unwrap();
            s.write_all(&b).await.unwrap();
        });
        let (client, server) = sluice_duplex();
        tokio::spawn(async move {
            let mut server = server;
            let line = read_line(&mut server, MAX_HELLO).await.unwrap();
            let h: Hello = serde_json::from_str(&line).unwrap();
            assert_eq!(h.id, "dk-0123456789abcdef");
            server.write_all(b"ok\n").await.unwrap();
            let tcp = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
            pipe(server, tcp).await;
        });
        let mut c = client;
        client_handshake(&mut c, "dk-0123456789abcdef", &"a".repeat(64)).await.unwrap();
        let mut b = [0u8; 12];
        c.read_exact(&mut b).await.unwrap();
        assert_eq!(&b, b"RFB 003.008\n");
        c.write_all(b"ping").await.unwrap();
        c.flush().await.unwrap();
        let mut e = [0u8; 4];
        c.read_exact(&mut e).await.unwrap();
        assert_eq!(&e, b"ping");
    }

    /// An in-memory full-duplex futures-io pair.
    fn sluice_duplex() -> (impl AsyncRead + AsyncWrite + Unpin + Send, impl AsyncRead + AsyncWrite + Unpin + Send) {
        use tokio_util_compat::Compat;
        let (a, b) = tokio::io::duplex(64 * 1024);
        (Compat::new(a), Compat::new(b))
    }

    /// Minimal tokio -> futures-io adapter for the test (no tokio-util dep).
    mod tokio_util_compat {
        use std::pin::Pin;
        use std::task::{Context, Poll};
        pub struct Compat<T>(T);
        impl<T> Compat<T> {
            pub fn new(t: T) -> Self {
                Self(t)
            }
        }
        impl<T: tokio::io::AsyncRead + Unpin> futures::AsyncRead for Compat<T> {
            fn poll_read(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &mut [u8]) -> Poll<std::io::Result<usize>> {
                let mut rb = tokio::io::ReadBuf::new(buf);
                match Pin::new(&mut self.0).poll_read(cx, &mut rb) {
                    Poll::Ready(Ok(())) => Poll::Ready(Ok(rb.filled().len())),
                    Poll::Ready(Err(e)) => Poll::Ready(Err(e)),
                    Poll::Pending => Poll::Pending,
                }
            }
        }
        impl<T: tokio::io::AsyncWrite + Unpin> futures::AsyncWrite for Compat<T> {
            fn poll_write(mut self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &[u8]) -> Poll<std::io::Result<usize>> {
                Pin::new(&mut self.0).poll_write(cx, buf)
            }
            fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
                Pin::new(&mut self.0).poll_flush(cx)
            }
            fn poll_close(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
                Pin::new(&mut self.0).poll_shutdown(cx)
            }
        }
    }
}
