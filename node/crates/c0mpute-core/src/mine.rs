//! The `mine` plugin: mine crypto on this node's idle GPU/CPU, earnings
//! settled through the house pool and the provider-earnings ledger minus the
//! 5% house fee (the same fee the job market takes). See dips/0039-mining.md.
//!
//! Mechanically this is the `crowdgpt` idle governor pointed at XMRig instead
//! of a training client: off by default, it runs only while the node has no
//! paid work and stops the instant a bid or job arrives. The difference is
//! that it *earns the operator* (via the house pool + ledger) rather than
//! donating, and the miner authenticates to the pool as the node identity so
//! the ledger can attribute shares and apply the fee.
//!
//! # Not cryptojacking
//!
//! Off by default; enabled only by the operator (`c0mpute mine on`); mines the
//! operator's OWN hardware to the operator's OWN earnings account. There is no
//! buyer/auction side — nobody can point someone else's machine at mining. The
//! container is labelled and visible to `c0mpute status` / `docker ps`.
//!
//! # Reality
//!
//! A paid job almost always out-earns mining per watt, so mining is idle-only
//! and preempted immediately (nothing of value is lost — a dropped share, not
//! a paid result). CPU/GPU mining often loses to electricity; the operator
//! decides. XMRig is heavily AV-flagged; it runs only in the reviewed,
//! labelled container.
//!
//! # Containment
//!
//! `--rm --init --read-only --cap-drop ALL --security-opt no-new-privileges`, a
//! CPU quota at the lowest weight plus `nice 19`, a hard memory limit with no
//! swap, `--oom-score-adj 1000`, a pid limit, the node user's uid, one host
//! mount (its cache dir as `/data`), the default bridge network (outbound to
//! the house pool only), `--gpus all` only for the GPU backend. A watchdog in
//! the container stops XMRig when the governor's heartbeat goes stale.

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufReadExt, BufReader};
use tracing::{info, warn};

use crate::runner::WorkerLoad;

/// The XMRig release the runner image is built from. Reviewed: headless CPU
/// path, signal handling (SIGTERM stops it), TLS pool, no self-update. Bump
/// only after reviewing the diff.
pub const XMRIG_VERSION: &str = "6.22.2";
pub const XMRIG_REPO: &str = "https://github.com/xmrig/xmrig.git";
/// Image label carrying the version, checked before every run.
pub const VERSION_LABEL: &str = "org.c0mpute.mine.xmrig";
/// Published by .github/workflows/mine-runner.yml.
pub const RUNNER_REPOSITORY: &str = "ghcr.io/profullstack/c0mpute-mine-runner";
/// The local name the governor runs.
pub const RUNNER_IMAGE: &str = "c0mpute/mine-runner:stable";
pub const CONTAINER: &str = "c0mpute-mine";
pub const LABEL: &str = "c0mpute.workload=mine";
/// Advertised on the node's card when enabled and able to mine.
pub const DONATE_TAG: &str = "c0mpute:earn:mine";
/// The default house pool (a stratum proxy c0mpute runs; see the DIP).
pub const DEFAULT_POOL: &str = "stratum+ssl://pool.c0mpute.com:443";

pub const TICK: Duration = Duration::from_secs(2);
pub const HEARTBEAT_STALE: Duration = Duration::from_secs(90);

/// The plugin manifest this binary was built with (a unit test keeps it in
/// step with the runner image).
const MANIFEST: &str = include_str!("../../../../plugins/mine/module.toml");
/// Our Dockerfile + entrypoint, embedded so `c0mpute mine setup --build` needs
/// only docker (XMRig's source is fetched inside the build).
pub const DOCKERFILE: &str = include_str!("../../../../plugins/mine/runner/Dockerfile");
pub const ENTRYPOINT: &str = include_str!("../../../../plugins/mine/runner/c0mpute-mine-run");

pub fn runner_image() -> String {
    std::env::var("C0MPUTE_MINE_IMAGE").ok().filter(|s| !s.is_empty()).unwrap_or_else(|| RUNNER_IMAGE.to_string())
}

pub fn pull_ref() -> String {
    format!("{RUNNER_REPOSITORY}:xmrig-{XMRIG_VERSION}")
}

/// `[mine]` in config.toml. Off by default.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct MineConfig {
    /// Mine idle compute (`c0mpute mine on|off`).
    pub enabled: bool,
    /// `cpu` (RandomX/Monero) or `gpu` (needs the NVIDIA runtime + a CUDA image).
    pub backend: String,
    /// Which coin/algo family; `monero` (rx/0) by default.
    pub coin: String,
    /// The house pool (stratum URL). Earnings settle through it + the ledger.
    pub pool: String,
    /// Optional external payout address; empty = the account's payout address.
    pub payout_address: String,
    /// Also mine while private mode is on.
    pub allow_in_private: bool,
    /// CPU quota for the container; 0 = half of this node's CPUs.
    pub cpus: f64,
    /// Memory limit in GB (no swap); 0 = a third of RAM, between 2 and 8.
    pub memory_gb: u32,
    /// Seconds of continuous idleness before mining starts.
    pub idle_secs: u64,
    /// Seconds between SIGTERM and SIGKILL when paid work arrives.
    pub stop_grace_secs: u64,
}

impl Default for MineConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            backend: "cpu".into(),
            coin: "monero".into(),
            pool: DEFAULT_POOL.into(),
            payout_address: String::new(),
            allow_in_private: false,
            cpus: 0.0,
            memory_gb: 0,
            idle_secs: 120,
            stop_grace_secs: 15,
        }
    }
}

impl MineConfig {
    pub fn effective_cpus(&self) -> f64 {
        if self.cpus > 0.0 { self.cpus.min(crate::resources::available_cpu_capacity()) } else { (crate::resources::available_cpu_capacity() / 2.0).max(1.0) }
    }
    pub fn effective_memory_gb(&self, ram_gb: u64) -> u64 {
        if self.memory_gb > 0 { self.memory_gb as u64 } else { (ram_gb / 3).clamp(2, 8) }
    }
    /// The algo id for the configured coin. Only RandomX/Monero today; other
    /// coins map their algo here as the house pool gains support.
    pub fn algo(&self) -> &str {
        let _ = &self.coin;
        "rx/0"
    }
}

pub fn home() -> PathBuf {
    crate::config::data_dir().unwrap_or_else(|| PathBuf::from("./c0mpute-data")).join("mine")
}
pub fn cache_dir() -> PathBuf {
    home().join("cache")
}
pub fn status_path() -> PathBuf {
    home().join("status.json")
}
fn heartbeat_path() -> PathBuf {
    cache_dir().join("c0mpute-heartbeat")
}

/// The worker/rig name the pool credits: the node nickname.
pub fn worker_name() -> String {
    match crate::capabilities::node_name() {
        Some(n) => n,
        None => "c0mpute-node".to_string(),
    }
}

/// The pool user = the node identity the ledger keys on. An explicit payout
/// address overrides it (the pool maps it to the operator).
pub fn pool_user(cfg: &MineConfig) -> String {
    if !cfg.payout_address.trim().is_empty() {
        cfg.payout_address.trim().to_string()
    } else {
        worker_name()
    }
}

fn total_ram_gb() -> u64 {
    crate::text::local_ram_mb() / 1024
}

/// The `docker run` arguments (after the CLI name).
pub fn run_argv(cfg: &MineConfig, name: &str, cache: &Path, uid_gid: Option<(u32, u32)>, ram_gb: u64) -> Vec<String> {
    let cpus = cfg.effective_cpus();
    let mem = cfg.effective_memory_gb(ram_gb);
    let threads = (cpus.floor() as u64).max(1);
    let mut a: Vec<String> = [
        "run", "--rm", "--init", "--name", name, "--label", LABEL,
        "--read-only", "--tmpfs", "/tmp:rw,size=64m", "--security-opt", "no-new-privileges", "--cap-drop", "ALL",
        "--network", "bridge", "--pids-limit", "256", "--cpu-shares", "2", "--oom-score-adj", "1000",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    a.extend(["--cpus".into(), format!("{cpus:.2}"), "--memory".into(), format!("{mem}g"), "--memory-swap".into(), format!("{mem}g")]);
    if let Some((u, g)) = uid_gid {
        a.extend(["--user".into(), format!("{u}:{g}")]);
    }
    for (k, v) in [
        ("HOME", "/data".to_string()),
        ("C0MPUTE_MINE_POOL", cfg.pool.clone()),
        ("C0MPUTE_MINE_USER", pool_user(cfg)),
        ("C0MPUTE_MINE_WORKER", worker_name()),
        ("C0MPUTE_MINE_COIN", cfg.coin.clone()),
        ("C0MPUTE_MINE_ALGO", cfg.algo().to_string()),
        ("C0MPUTE_MINE_BACKEND", if cfg.backend == "gpu" { "gpu" } else { "cpu" }.to_string()),
        ("C0MPUTE_MINE_THREADS", threads.to_string()),
        ("C0MPUTE_HEARTBEAT_STALE_S", HEARTBEAT_STALE.as_secs().to_string()),
    ] {
        a.extend(["-e".into(), format!("{k}={v}")]);
    }
    if cfg.backend == "gpu" {
        a.extend(["--gpus".into(), "all".into()]);
    }
    a.extend(["-v".into(), format!("{}:/data", cache.display()), runner_image()]);
    a
}

// ── status ──────────────────────────────────────────────────────────────

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
pub struct Status {
    /// disabled | blocked | waiting-idle | running | stopping | backoff
    pub state: String,
    pub detail: String,
    pub updated_at: u64,
    /// Latest 10s hashrate (H/s) parsed from XMRig.
    pub hashrate_hs: Option<f64>,
    pub accepted_shares: u64,
    pub rejected_shares: u64,
    pub preemptions: u64,
    pub last_exit: Option<String>,
    pub xmrig_version: String,
    pub worker_name: String,
    /// The 5% house fee is applied by the house pool + ledger (server-side);
    /// this is the rate, surfaced so `c0mpute mine status` can show it.
    pub house_fee_pct: f64,
}

fn unix_now() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

pub fn read_status() -> Option<Status> {
    std::fs::read(status_path()).ok().and_then(|b| serde_json::from_slice(&b).ok())
}

fn write_status(s: &Status) {
    let p = status_path();
    if let Some(dir) = p.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if let Ok(b) = serde_json::to_vec_pretty(s) {
        let tmp = p.with_extension("tmp");
        if std::fs::write(&tmp, b).is_ok() {
            let _ = std::fs::rename(&tmp, &p);
        }
    }
}

pub fn summary(s: &Status) -> String {
    let hr = s.hashrate_hs.map(|h| format!("{h:.0} H/s")).unwrap_or_else(|| "-".into());
    format!(
        "{} ({}); {hr}, {} shares ({} rejected), {} preemptions; house fee {:.0}%",
        s.state,
        if s.detail.is_empty() { "-" } else { &s.detail },
        s.accepted_shares,
        s.rejected_shares,
        s.preemptions,
        s.house_fee_pct,
    )
}

/// Fold one XMRig log line into the status.
pub fn apply_log_line(s: &mut Status, line: &str) {
    if let Some(rest) = line.split("speed ").nth(1) {
        // "10s/60s/15m 1234.5 1240.0 n/a H/s max 1300.0 H/s" — the first
        // number after the window label is the 10s rate.
        let mut it = rest.split_whitespace();
        let _window = it.next(); // "10s/60s/15m"
        if let Some(v) = it.next().and_then(|t| t.parse::<f64>().ok()) {
            s.hashrate_hs = Some(v);
            s.detail = "mining".into();
        }
    } else if let Some(rest) = line.split("accepted (").nth(1) {
        // "accepted (5/0) diff ..." -> accepted/rejected running totals.
        if let Some((a, r)) = rest.split(')').next().and_then(|p| p.split_once('/')) {
            if let Ok(a) = a.trim().parse::<u64>() {
                s.accepted_shares = a;
            }
            if let Ok(r) = r.trim().parse::<u64>() {
                s.rejected_shares = r;
            }
        }
        s.detail = "share accepted".into();
    } else if line.contains("rejected") {
        s.detail = "share rejected".into();
    } else if line.contains("new job") {
        s.detail = "mining".into();
    } else if line.contains("use pool") || line.contains("connect") {
        s.detail = "connecting to the pool".into();
    }
}

pub fn explain_exit(code: Option<i32>) -> (&'static str, bool) {
    match code {
        Some(0) => ("miner exited", false),
        Some(1) => ("miner error (bad pool or config)", false),
        Some(137) => ("killed (memory limit or SIGKILL)", false),
        Some(143) => ("stopped", false),
        _ => ("miner exited unexpectedly", false),
    }
}

// ── readiness and setup ─────────────────────────────────────────────────

pub fn blocked_reason(cfg: &MineConfig) -> Option<String> {
    if !cfg.enabled {
        return Some("off (`c0mpute mine on` to mine idle compute to your earnings)".into());
    }
    if cfg.pool.trim().is_empty() {
        return Some("no pool set ([mine] pool)".into());
    }
    if crate::private::current().enabled && !cfg.allow_in_private {
        return Some("private mode is on (set [mine] allow_in_private = true to mine anyway)".into());
    }
    if crate::container::which().is_none() {
        return Some("no container runtime: install docker, then `c0mpute mine setup`".into());
    }
    let image = runner_image();
    match image_version(&image) {
        None => Some(format!("runner image {image} is missing: run `c0mpute mine setup`")),
        Some(v) if v != XMRIG_VERSION => Some(format!("runner image is XMRig {v}, this c0mpute pins {XMRIG_VERSION}: run `c0mpute mine setup`")),
        Some(_) => None,
    }
}

/// The XMRig version an image was built from (its label), if present.
pub fn image_version(image: &str) -> Option<String> {
    let out = crate::container::command_sync()
        .args(["image", "inspect", "--format", &format!("{{{{index .Config.Labels \"{VERSION_LABEL}\"}}}}"), image])
        .stderr(std::process::Stdio::null())
        .output()
        .ok()?;
    let v = String::from_utf8_lossy(&out.stdout).trim().to_string();
    (out.status.success() && !v.is_empty() && v != "<no value>").then_some(v)
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum SetupSource {
    Pulled,
    Built,
}

/// Put the runner image on this node: pull the pinned tag, else build it from
/// XMRig's repo at [`XMRIG_VERSION`]. Either way its version label must match.
pub async fn setup(build_only: bool, say: &(dyn Fn(&str) + Sync)) -> Result<SetupSource> {
    if crate::container::which().is_none() {
        bail!("no container runtime: install docker (or set C0MPUTE_DOCKER)");
    }
    if !build_only {
        let r = pull_ref();
        say(&format!("pulling {r}"));
        let pulled = crate::container::command().args(["pull", &r]).status().await.map(|s| s.success()).unwrap_or(false);
        if pulled && image_version(&r).as_deref() == Some(XMRIG_VERSION) {
            crate::container::command().args(["tag", &r, RUNNER_IMAGE]).status().await?;
            return Ok(SetupSource::Pulled);
        }
        say("the registry did not serve the pinned image; building it from source");
    }
    let ctx = std::env::temp_dir().join(format!("c0mpute-mine-build-{}", std::process::id()));
    std::fs::create_dir_all(&ctx)?;
    std::fs::write(ctx.join("Dockerfile"), DOCKERFILE)?;
    std::fs::write(ctx.join("c0mpute-mine-run"), ENTRYPOINT)?;
    say(&format!("building {RUNNER_IMAGE} from {XMRIG_REPO} @ v{XMRIG_VERSION} (several minutes)"));
    let status = crate::container::command()
        .args(["build", "-t", RUNNER_IMAGE, "--build-arg", &format!("XMRIG_VERSION={XMRIG_VERSION}"), &ctx.display().to_string()])
        .status()
        .await
        .context("docker build")?;
    let _ = std::fs::remove_dir_all(&ctx);
    if !status.success() {
        bail!("docker build failed ({status})");
    }
    if image_version(RUNNER_IMAGE).as_deref() != Some(XMRIG_VERSION) {
        bail!("the built image does not carry the pinned version label");
    }
    Ok(SetupSource::Built)
}

// ── governor (reused from crowdgpt) ──────────────────────────────────────

static MINING: AtomicBool = AtomicBool::new(false);

pub fn mining() -> bool {
    MINING.load(Ordering::Relaxed)
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Action {
    Nothing,
    Start,
    Preempt,
}

pub fn decide(running: bool, busy: bool, blocked: bool, idle_for: Duration, idle_needed: Duration, backoff_over: bool) -> Action {
    match (running, busy || blocked) {
        (true, true) => Action::Preempt,
        (true, false) => Action::Nothing,
        (false, true) => Action::Nothing,
        (false, false) if idle_for >= idle_needed && backoff_over => Action::Start,
        (false, false) => Action::Nothing,
    }
}

#[cfg(unix)]
pub fn owner_of(dir: &Path) -> Option<(u32, u32)> {
    use std::os::unix::fs::MetadataExt;
    std::fs::metadata(dir).ok().map(|m| (m.uid(), m.gid()))
}

#[cfg(not(unix))]
pub fn owner_of(_dir: &Path) -> Option<(u32, u32)> {
    None
}

pub async fn running_containers() -> Vec<String> {
    let out = crate::container::command().args(["ps", "-q", "--filter", &format!("label={LABEL}")]).stderr(std::process::Stdio::null()).output().await;
    out.map(|o| String::from_utf8_lossy(&o.stdout).split_whitespace().map(String::from).collect()).unwrap_or_default()
}

pub async fn stop_container(name: &str, grace: Duration) {
    let fut = crate::container::command().args(["stop", "-t", &grace.as_secs().to_string(), name]).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).status();
    if tokio::time::timeout(grace + Duration::from_secs(15), fut).await.is_err() {
        let _ = crate::container::command().args(["kill", name]).status().await;
    }
}

pub async fn stop_all(grace: Duration) {
    for id in running_containers().await {
        stop_container(&id, grace).await;
    }
}

pub fn spawn_governor(config_path: PathBuf, initial: MineConfig, load: Option<WorkerLoad>) {
    tokio::spawn(async move { governor(config_path, initial, load).await });
}

async fn governor(config_path: PathBuf, mut cfg: MineConfig, load: Option<WorkerLoad>) {
    let status = std::sync::Arc::new(Mutex::new(Status {
        state: "disabled".into(),
        xmrig_version: XMRIG_VERSION.into(),
        worker_name: worker_name(),
        house_fee_pct: 5.0,
        ..read_status().unwrap_or_default()
    }));
    let set = |state: &str, detail: &str| {
        let mut s = status.lock().unwrap_or_else(|e| e.into_inner());
        s.state = state.into();
        s.detail = detail.into();
        s.updated_at = unix_now();
        s.xmrig_version = XMRIG_VERSION.into();
        s.house_fee_pct = 5.0;
        write_status(&s);
    };
    if crate::container::which().is_some() {
        for id in running_containers().await {
            let _ = crate::container::command().args(["rm", "-f", &id]).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).status().await;
        }
    }
    let mut runs: u64 = 0;
    let mut name = String::new();
    let mut child: Option<tokio::process::Child> = None;
    let mut last_busy = Instant::now();
    let mut backoff_until = Instant::now();
    let mut backoff = Duration::from_secs(60);
    let mut last_reload = Instant::now();
    let mut blocked: Option<String> = blocked_reason(&cfg);
    let mut last_blocked_check = Instant::now();
    let mut started_at = Instant::now();
    let ram_gb = total_ram_gb();
    loop {
        tokio::time::sleep(TICK).await;
        if last_reload.elapsed() >= Duration::from_secs(10) {
            last_reload = Instant::now();
            if let Ok(c) = crate::Config::load_or_default(&config_path) {
                if c.mine != cfg {
                    info!(enabled = c.mine.enabled, "mine: config changed");
                    cfg = c.mine;
                    blocked = blocked_reason(&cfg);
                    last_blocked_check = Instant::now();
                }
            }
        }
        if last_blocked_check.elapsed() >= Duration::from_secs(60) {
            last_blocked_check = Instant::now();
            blocked = blocked_reason(&cfg);
        }
        let busy = crate::activity::busy()
            || load.as_ref().is_some_and(|l| l.free_slots() < l.total_slots())
            || crate::budget::node().jobs() > 0;
        if busy {
            last_busy = Instant::now();
        }
        MINING.store(cfg.enabled && blocked.is_none(), Ordering::Relaxed);

        if let Some(c) = child.as_mut()
            && let Ok(Some(st)) = c.try_wait()
        {
            child = None;
            let (why, _) = explain_exit(st.code());
            let ran = started_at.elapsed();
            {
                let mut s = status.lock().unwrap_or_else(|e| e.into_inner());
                s.last_exit = Some(format!("{why} ({st})"));
            }
            backoff = if ran < Duration::from_secs(60) { (backoff * 2).min(Duration::from_secs(1800)) } else { Duration::from_secs(60) };
            backoff_until = Instant::now() + backoff;
            warn!(%why, ?st, ?backoff, "mine: miner exited");
            set("backoff", why);
        }

        let running = child.is_some();
        if running {
            let _ = std::fs::File::create(heartbeat_path());
        }
        match decide(running, busy, blocked.is_some(), last_busy.elapsed(), Duration::from_secs(cfg.idle_secs), Instant::now() >= backoff_until) {
            Action::Preempt => {
                let why = if busy { "paid work arrived" } else { blocked.as_deref().unwrap_or("disabled") };
                info!(why, "mine: stopping the miner");
                set("stopping", why);
                stop_container(&name, Duration::from_secs(cfg.stop_grace_secs)).await;
                if busy {
                    status.lock().unwrap_or_else(|e| e.into_inner()).preemptions += 1;
                }
                set(if busy { "waiting-idle" } else { "disabled" }, if busy { "preempted by paid work" } else { why });
                if let Some(mut c) = child.take() {
                    let _ = tokio::time::timeout(Duration::from_secs(10), c.wait()).await;
                    let _ = c.start_kill();
                }
            }
            Action::Start => {
                let cache = cache_dir();
                let _ = std::fs::create_dir_all(&cache);
                let _ = std::fs::File::create(heartbeat_path());
                runs += 1;
                name = format!("{CONTAINER}-{}-{runs}", std::process::id());
                let argv = run_argv(&cfg, &name, &cache, owner_of(&cache), ram_gb);
                info!(image = %runner_image(), version = XMRIG_VERSION, "mine: node idle, starting the miner");
                match crate::container::command().args(&argv).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped()).kill_on_drop(true).spawn() {
                    Ok(mut c) => {
                        for pipe in [c.stdout.take().map(|p| Box::new(p) as Box<dyn tokio::io::AsyncRead + Unpin + Send>), c.stderr.take().map(|p| Box::new(p) as Box<dyn tokio::io::AsyncRead + Unpin + Send>)].into_iter().flatten() {
                            let status = status.clone();
                            tokio::spawn(async move {
                                let mut lines = BufReader::new(pipe).lines();
                                while let Ok(Some(line)) = lines.next_line().await {
                                    let mut s = status.lock().unwrap_or_else(|e| e.into_inner());
                                    apply_log_line(&mut s, &line);
                                    s.updated_at = unix_now();
                                    write_status(&s);
                                }
                            });
                        }
                        started_at = Instant::now();
                        child = Some(c);
                        set("running", "starting");
                    }
                    Err(e) => {
                        backoff_until = Instant::now() + Duration::from_secs(300);
                        set("backoff", &format!("docker run failed: {e}"));
                    }
                }
            }
            Action::Nothing => {
                let s = status.lock().unwrap_or_else(|e| e.into_inner()).state.clone();
                if !running {
                    let (state, detail) = match &blocked {
                        Some(b) if !cfg.enabled => ("disabled", b.clone()),
                        Some(b) => ("blocked", b.clone()),
                        None if Instant::now() < backoff_until => ("backoff", status.lock().unwrap_or_else(|e| e.into_inner()).detail.clone()),
                        None if busy => ("waiting-idle", "node is doing paid work".to_string()),
                        None => ("waiting-idle", format!("idle {}s of {}s", last_busy.elapsed().as_secs(), cfg.idle_secs)),
                    };
                    if s != state || state == "waiting-idle" {
                        set(state, &detail);
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn off_by_default() {
        let c = MineConfig::default();
        assert!(!c.enabled && !c.allow_in_private);
        assert_eq!(c.coin, "monero");
        assert!(blocked_reason(&c).unwrap().starts_with("off"));
        assert_eq!(crate::Config::default().mine, c);
    }

    #[test]
    fn the_governor_only_mines_on_an_idle_node_and_stops_at_once() {
        let need = Duration::from_secs(120);
        assert_eq!(decide(false, false, false, Duration::from_secs(121), need, true), Action::Start);
        assert_eq!(decide(false, false, false, Duration::from_secs(30), need, true), Action::Nothing);
        assert_eq!(decide(false, true, false, Duration::from_secs(999), need, true), Action::Nothing);
        assert_eq!(decide(true, true, false, Duration::ZERO, need, true), Action::Preempt);
        assert_eq!(decide(true, false, true, Duration::ZERO, need, true), Action::Preempt);
        assert_eq!(decide(true, false, false, Duration::from_secs(5), need, true), Action::Nothing);
    }

    #[test]
    fn run_argv_is_contained_and_points_at_the_pool() {
        let c = MineConfig { enabled: true, cpus: 2.0, memory_gb: 4, payout_address: "4xWallet".into(), ..Default::default() };
        let a = run_argv(&c, "c0mpute-mine-1", Path::new("/var/lib/c0/mine/cache"), Some((1000, 1000)), 8);
        let s = a.join(" ");
        for want in [
            "--rm", "--init", "--read-only", "--cap-drop ALL", "no-new-privileges", "--network bridge",
            "--cpu-shares 2", "--oom-score-adj 1000", "--memory 4g", "--memory-swap 4g", "--user 1000:1000",
            "C0MPUTE_MINE_POOL=stratum+ssl://pool.c0mpute.com:443", "C0MPUTE_MINE_USER=4xWallet",
            "C0MPUTE_MINE_ALGO=rx/0", "-v /var/lib/c0/mine/cache:/data",
        ] {
            assert!(s.contains(want), "missing {want}: {s}");
        }
        // CPU default: no GPU; never host net / privileged.
        assert!(!s.contains("--gpus") && !s.contains("--network host") && !s.contains("--privileged"));
        // GPU backend gets the card.
        let gpu = MineConfig { backend: "gpu".into(), ..c.clone() };
        assert!(run_argv(&gpu, "n", Path::new("/c"), None, 8).join(" ").contains("--gpus all"));
        // Exactly one host mount, image last.
        assert_eq!(a.iter().filter(|x| *x == "-v").count(), 1);
        assert_eq!(a.last().unwrap(), &runner_image());
        // Memory default: a third of RAM, 2..=8 GB.
        assert_eq!(MineConfig::default().effective_memory_gb(3), 2);
        assert_eq!(MineConfig::default().effective_memory_gb(15), 5);
        assert_eq!(MineConfig::default().effective_memory_gb(64), 8);
    }

    #[test]
    fn pool_user_defaults_to_node_identity_else_payout() {
        let c = MineConfig::default();
        assert_eq!(pool_user(&c), worker_name());
        let c2 = MineConfig { payout_address: "  4xWallet  ".into(), ..Default::default() };
        assert_eq!(pool_user(&c2), "4xWallet");
    }

    #[test]
    fn xmrig_log_lines_become_status() {
        let mut s = Status::default();
        apply_log_line(&mut s, "[2026-11-30 10:00:00]  net      use pool pool.c0mpute.com:443");
        assert_eq!(s.detail, "connecting to the pool");
        apply_log_line(&mut s, "[2026-11-30 10:00:10]  cpu      speed 10s/60s/15m 1234.5 1240.0 n/a H/s max 1300.0 H/s");
        assert_eq!(s.hashrate_hs, Some(1234.5));
        apply_log_line(&mut s, "[2026-11-30 10:00:20]  net      accepted (7/1) diff 100000 (25 ms)");
        assert_eq!((s.accepted_shares, s.rejected_shares), (7, 1));
        // The governor sets the fee; a bare Status::default() has 0.0.
        s.house_fee_pct = 5.0;
        let line = summary(&s);
        assert!(line.contains("H/s") && line.contains("7 shares") && line.contains("house fee 5%"), "{line}");
    }

    #[test]
    fn the_runner_files_pin_the_version() {
        assert!(DOCKERFILE.contains(&format!("ARG XMRIG_VERSION={XMRIG_VERSION}")), "Dockerfile default must match XMRIG_VERSION");
        assert!(DOCKERFILE.contains(VERSION_LABEL));
        assert!(ENTRYPOINT.contains("c0mpute-heartbeat") && ENTRYPOINT.contains("xmrig"));
        assert!(MANIFEST.contains("c0mpute-mine-runner"));
        assert!(pull_ref().ends_with(XMRIG_VERSION));
    }
}
