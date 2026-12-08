//! `sie.encode`, `sie.score`, `sie.extract`: open models served through SIE,
//! the Superlinked Inference Engine (github.com/superlinked/sie, Apache-2.0).
//!
//! One long-lived container per node, `c0mpute-sie`, serves every model in
//! the allowlist (`sie_models.json`, compiled in): embeddings (dense, sparse,
//! multivector/ColBERT), rerankers, NER/GLiNER, zero-shot classification,
//! OCR, detection and speech. SIE loads a model from Hugging Face on its
//! first request and evicts idle ones, so a node with the role serves any
//! allowlisted model on demand; there is no per-model gossip tag.
//!
//! The container is bound to 127.0.0.1 only, runs as the worker's own user
//! (never root), with telemetry off, a memory cap and a size-capped,
//! LRU-pruned Hugging Face cache under the c0mpute data dir. On by default on
//! Linux x86_64 nodes with docker, >= 8 GB RAM and >= 20 GB free disk; opt
//! out with `C0MPUTE_SIE=0` or `[sie] enabled = false` (the container is then
//! removed). The CUDA image is used only with `[sie] gpu = true` on an NVIDIA
//! box: the GPU nodes share VRAM with Ollama.
//!
//! A job carries `{"v": 1, "model": "<allowlisted id>", "request": {...}}`
//! where `request` is SIE's native JSON body for that task; the worker
//! forwards it to the local SIE and returns `{"v": 1, "ok": true,
//! "response": <SIE's JSON>}` (or `ok: false` with SIE's error for a bad
//! request).

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU16, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use c0mpute_net::Libp2pNetwork;
use c0mpute_net::topics::JobStatus;
use c0mpute_store::ChunkStore;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::mpsc;
use tracing::{info, warn};

use crate::runner::{AcceptedJob, WorkerLoad, publish_receipt};

pub const WORKLOAD_ENCODE: &str = "sie.encode";
pub const WORKLOAD_SCORE: &str = "sie.score";
pub const WORKLOAD_EXTRACT: &str = "sie.extract";
pub const WORKLOADS: &[&str] = &[WORKLOAD_ENCODE, WORKLOAD_SCORE, WORKLOAD_EXTRACT];
/// Capability tag: this node runs a healthy SIE container.
pub const ROLE_TAG: &str = "c0mpute:role:sie";
/// Prefix of the per-task tags (`c0mpute:sie:task:encode`, ...).
pub const TASK_TAG_PREFIX: &str = "c0mpute:sie:task:";

/// The SIE release the node runs. Images are pinned by digest, never a tag.
pub const SIE_VERSION: &str = "v0.11.7";
pub const CPU_IMAGE: &str = "ghcr.io/superlinked/sie-server@sha256:547d8a6ec2fb393f4c5a15788ae0e5479092137353fae7b41cbc979e2f169ca6";
pub const CUDA_IMAGE: &str = "ghcr.io/superlinked/sie-server@sha256:d665e0dbaf7ddbdbd062fae0efbb4c8cf96ca9c19737471b2d9c2b5db2f5256c";
pub const CONTAINER: &str = "c0mpute-sie";
pub const DEFAULT_PORT: u16 = 18080;

/// Items per request (encode / extract) and documents per score request.
pub const MAX_ENCODE_ITEMS: usize = 256;
pub const MAX_SCORE_ITEMS: usize = 1000;
pub const MAX_EXTRACT_ITEMS: usize = 64;
/// 256 items x 1024 dims as JSON is ~5 MB; multivector outputs are bigger.
pub const MAX_RESULT_BYTES: usize = 16 * 1024 * 1024;
/// A job's whole budget on the worker: the first call to a model downloads
/// its weights (up to a few GB), so allow minutes.
const JOB_TIMEOUT: Duration = Duration::from_secs(14 * 60);
/// How long a fresh container may take to answer `/readyz`.
const START_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const MONITOR_EVERY: Duration = Duration::from_secs(30);
const PRUNE_EVERY: Duration = Duration::from_secs(10 * 60);
const PULL_TIMEOUT: Duration = Duration::from_secs(60 * 60);
const RETRY_BACKOFF: Duration = Duration::from_secs(30 * 60);
/// Disk left free on the cache's filesystem whatever the cap says.
const DISK_HEADROOM: u64 = 10 * GIB;
const GIB: u64 = 1024 * 1024 * 1024;

const ALLOWLIST_JSON: &str = include_str!("sie_models.json");

// ─── allowlist ───────────────────────────────────────────────────────────

/// One task SIE serves.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Task {
    Encode,
    Score,
    Extract,
}

impl Task {
    pub const ALL: [Task; 3] = [Task::Encode, Task::Score, Task::Extract];

    pub fn name(self) -> &'static str {
        match self {
            Task::Encode => "encode",
            Task::Score => "score",
            Task::Extract => "extract",
        }
    }

    pub fn workload(self) -> &'static str {
        match self {
            Task::Encode => WORKLOAD_ENCODE,
            Task::Score => WORKLOAD_SCORE,
            Task::Extract => WORKLOAD_EXTRACT,
        }
    }

    pub fn from_workload(workload: &str) -> Option<Task> {
        Task::ALL.into_iter().find(|t| t.workload() == workload)
    }

    pub fn tag(self) -> String {
        format!("{TASK_TAG_PREFIX}{}", self.name())
    }

    fn max_items(self) -> usize {
        match self {
            Task::Encode => MAX_ENCODE_ITEMS,
            Task::Score => MAX_SCORE_ITEMS,
            Task::Extract => MAX_EXTRACT_ITEMS,
        }
    }
}

/// An allowlisted model.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
pub struct Model {
    /// SIE's model id (`sie_id`): what a job names and the URL path uses.
    pub id: String,
    /// The Hugging Face repository the weights load from.
    pub hf: String,
    pub license: String,
    pub tasks: Vec<Task>,
}

impl Model {
    pub fn serves(&self, task: Task) -> bool {
        self.tasks.contains(&task)
    }
}

#[derive(Debug, Deserialize)]
pub struct Excluded {
    pub hf: String,
    #[serde(default)]
    pub license: Option<String>,
    #[serde(default)]
    pub reason: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct Allowlist {
    pub sie_version: String,
    pub bundle: String,
    pub models: Vec<Model>,
    /// Models deliberately not served (non-commercial or gated licenses,
    /// CUDA-only bundles). Kept so a test can prove none slipped in.
    #[serde(default)]
    pub excluded: Vec<Excluded>,
}

/// The compiled-in allowlist.
pub fn allowlist() -> &'static Allowlist {
    static LIST: OnceLock<Allowlist> = OnceLock::new();
    LIST.get_or_init(|| serde_json::from_str(ALLOWLIST_JSON).expect("sie_models.json is valid"))
}

/// An allowlisted model by its exact id.
pub fn model(id: &str) -> Option<&'static Model> {
    allowlist().models.iter().find(|m| m.id == id)
}

/// Licenses c0mpute may sell inference on. Anything else stays out.
pub fn license_is_commercial(license: &str) -> bool {
    const OK: &[&str] = &[
        "apache-2.0",
        "mit",
        "bsd-2-clause",
        "bsd-3-clause",
        "cc-by-4.0",
        "cdla-permissive-2.0",
    ];
    let l = license.trim().to_ascii_lowercase();
    !l.is_empty() && l.split('+').all(|part| OK.contains(&part.trim()))
}

// ─── job specs and results ───────────────────────────────────────────────

/// A parsed job: the model and SIE's native request body.
#[derive(Clone, Debug)]
pub struct Spec {
    pub task: Task,
    pub model: &'static Model,
    pub request: Value,
}

/// Check a buyer's spec for `task`. The model must be allowlisted for the
/// task; the request is SIE's native body, checked for shape and size only
/// (SIE checks the rest and its 400 comes back as an `ok: false` result).
pub fn parse_spec(task: Task, spec: &Value) -> std::result::Result<Spec, String> {
    let obj = spec.as_object().ok_or("spec must be a JSON object")?;
    if obj.get("v").and_then(Value::as_u64) != Some(1) {
        return Err(format!(
            "unsupported {} spec version (want v: 1)",
            task.workload()
        ));
    }
    let id = obj
        .get("model")
        .and_then(Value::as_str)
        .ok_or("spec needs a model")?;
    let model = model(id).ok_or_else(|| {
        format!("model {id:?} is not served on c0mpute (see https://c0mpute.com/sie-models.json)")
    })?;
    if !model.serves(task) {
        return Err(format!("model {id} does not do {}", task.name()));
    }
    let request = obj
        .get("request")
        .ok_or("spec needs a request (the SIE request body)")?;
    let req = request.as_object().ok_or("request must be a JSON object")?;
    let items = req
        .get("items")
        .and_then(Value::as_array)
        .ok_or("request.items must be an array")?;
    if items.is_empty() || items.len() > task.max_items() {
        return Err(format!(
            "request.items must hold 1 to {} items",
            task.max_items()
        ));
    }
    if !items.iter().all(Value::is_object) {
        return Err(
            "each item must be an object ({\"text\": ...}, {\"images\": [...]}, ...)".into(),
        );
    }
    if task == Task::Score && !req.get("query").is_some_and(Value::is_object) {
        return Err("a score request needs a query item".into());
    }
    let size = serde_json::to_vec(spec)
        .map(|b| b.len())
        .unwrap_or(usize::MAX);
    if size > crate::workflow::MAX_SPEC_BYTES {
        return Err(format!(
            "spec is over the {}-byte limit",
            crate::workflow::MAX_SPEC_BYTES
        ));
    }
    Ok(Spec {
        task,
        model,
        request: request.clone(),
    })
}

/// The capability tags a job for `task` needs.
pub fn required_capabilities(task: Task) -> Vec<String> {
    vec![ROLE_TAG.to_string(), task.tag()]
}

/// A worker's answer: `ok` with SIE's response, or `ok: false` with an error.
pub fn valid_result(value: &Value) -> bool {
    if value.get("v").and_then(Value::as_u64) != Some(1) {
        return false;
    }
    match value.get("ok").and_then(Value::as_bool) {
        Some(true) => value.get("response").is_some_and(Value::is_object),
        Some(false) => value.get("error").is_some_and(Value::is_string),
        None => false,
    }
}

// ─── config ──────────────────────────────────────────────────────────────

/// `[sie]`: the SIE runtime.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SieConfig {
    /// On by default where the box can run it. `C0MPUTE_SIE=0` also turns it off.
    #[serde(default = "default_true")]
    pub enabled: bool,
    /// Run the CUDA image on an NVIDIA box. Off by default: GPU nodes share
    /// VRAM with their LLM runtime.
    #[serde(default)]
    pub gpu: bool,
    /// Loopback port for the container (the next free one if taken).
    #[serde(default = "default_port")]
    pub port: u16,
    /// Hugging Face cache; default `<data dir>/sie/hf`.
    #[serde(default)]
    pub cache_dir: Option<PathBuf>,
    /// Most the model cache may hold; the least recently used models go first.
    #[serde(default = "default_cache_max_gb")]
    pub cache_max_gb: u64,
    /// Do not start without this much free disk where the cache lives.
    #[serde(default = "default_min_free_disk_gb")]
    pub min_free_disk_gb: u64,
    /// Do not start on a box with less RAM than this.
    #[serde(default = "default_min_ram_gb")]
    pub min_ram_gb: u64,
    /// Container memory cap; default min(50% of RAM, 16 GB).
    #[serde(default)]
    pub memory_limit_gb: Option<u64>,
}

fn default_true() -> bool {
    true
}
fn default_port() -> u16 {
    DEFAULT_PORT
}
fn default_cache_max_gb() -> u64 {
    30
}
fn default_min_free_disk_gb() -> u64 {
    20
}
fn default_min_ram_gb() -> u64 {
    8
}

impl Default for SieConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            gpu: false,
            port: DEFAULT_PORT,
            cache_dir: None,
            cache_max_gb: default_cache_max_gb(),
            min_free_disk_gb: default_min_free_disk_gb(),
            min_ram_gb: default_min_ram_gb(),
            memory_limit_gb: None,
        }
    }
}

impl SieConfig {
    /// The config, with `C0MPUTE_SIE` (0/false/no/off) able to turn it off.
    pub fn enabled_now(&self) -> bool {
        crate::config::auto_install_enabled_with(self.enabled, std::env::var("C0MPUTE_SIE").ok())
    }

    pub fn cache_dir(&self) -> PathBuf {
        self.cache_dir
            .clone()
            .unwrap_or_else(|| sie_root().join("hf"))
    }

    pub fn cache_max_bytes(&self) -> u64 {
        self.cache_max_gb.saturating_mul(GIB)
    }

    /// The container memory cap in MiB for a box with `total_ram` bytes.
    pub fn memory_limit_mib(&self, total_ram: u64) -> u64 {
        let mib = |b: u64| b / 1024 / 1024;
        match self.memory_limit_gb {
            Some(gb) if gb > 0 => gb * 1024,
            _ => mib(total_ram / 2).min(16 * 1024).max(2048),
        }
    }
}

pub fn sie_root() -> PathBuf {
    crate::config::data_dir()
        .unwrap_or_else(|| PathBuf::from("./c0mpute-data"))
        .join("sie")
}

fn state_path() -> PathBuf {
    sie_root().join("state.json")
}

// ─── runtime state ───────────────────────────────────────────────────────

static HEALTHY: AtomicBool = AtomicBool::new(false);
static PORT: AtomicU16 = AtomicU16::new(0);

/// The runtime answered its last health check.
pub fn healthy() -> bool {
    HEALTHY.load(Ordering::Relaxed)
}

/// Tags this node adds for the SIE role right now.
pub fn role_tags() -> Vec<String> {
    if !healthy() {
        return Vec::new();
    }
    let mut tags = vec![ROLE_TAG.to_string()];
    tags.extend(Task::ALL.iter().map(|t| t.tag()));
    tags
}

/// What `c0mpute node status` shows (the worker writes it).
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct State {
    pub healthy: bool,
    pub port: u16,
    pub image: String,
    pub reason: Option<String>,
    pub updated_unix: u64,
}

pub fn read_state() -> Option<State> {
    serde_json::from_slice(&std::fs::read(state_path()).ok()?).ok()
}

fn write_state(healthy: bool, reason: Option<String>, image: &str) {
    HEALTHY.store(healthy, Ordering::Relaxed);
    let state = State {
        healthy,
        port: PORT.load(Ordering::Relaxed),
        image: image.to_string(),
        reason,
        updated_unix: now_secs(),
    };
    let _ = std::fs::create_dir_all(sie_root());
    if let Ok(bytes) = serde_json::to_vec_pretty(&state) {
        let _ = std::fs::write(state_path(), bytes);
    }
}

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn base_url() -> String {
    format!("http://127.0.0.1:{}", PORT.load(Ordering::Relaxed))
}

fn client() -> &'static reqwest::Client {
    static C: OnceLock<reqwest::Client> = OnceLock::new();
    C.get_or_init(|| {
        reqwest::Client::builder()
            .no_proxy()
            .connect_timeout(Duration::from_secs(5))
            .build()
            .expect("reqwest client")
    })
}

// ─── gates ───────────────────────────────────────────────────────────────

/// Why this box cannot run SIE, or `None` when it can. `free_disk` is free
/// bytes where the cache lives, `cache_bytes` what the cache holds already.
pub fn gate_reason(
    config: &SieConfig,
    os_arch: (&str, &str),
    docker: bool,
    total_ram: u64,
    free_disk: u64,
    cache_bytes: u64,
) -> Option<String> {
    if !config.enabled_now() {
        return Some("turned off (C0MPUTE_SIE=0 or [sie] enabled = false)".into());
    }
    if os_arch != ("linux", "x86_64") {
        return Some(format!(
            "SIE images are linux/amd64 only (this box is {}/{})",
            os_arch.0, os_arch.1
        ));
    }
    if !docker {
        return Some("docker is not reachable by this user".into());
    }
    if total_ram < config.min_ram_gb.saturating_mul(GIB) {
        return Some(format!(
            "{} GB RAM, needs {} GB",
            total_ram / GIB,
            config.min_ram_gb
        ));
    }
    // A cache already on disk counts: it is the space SIE needs.
    if free_disk.saturating_add(cache_bytes) < config.min_free_disk_gb.saturating_mul(GIB) {
        return Some(format!(
            "{} GB free disk, needs {} GB",
            free_disk / GIB,
            config.min_free_disk_gb
        ));
    }
    None
}

/// The cap the cache is held to now: the configured cap, but never so much
/// that the disk drops under [`DISK_HEADROOM`] free.
pub fn effective_cache_cap(config: &SieConfig, free_disk: u64, cache_bytes: u64) -> u64 {
    let room = free_disk
        .saturating_add(cache_bytes)
        .saturating_sub(DISK_HEADROOM);
    config.cache_max_bytes().min(room)
}

fn total_ram() -> u64 {
    let mut sys = sysinfo::System::new();
    sys.refresh_memory();
    sys.total_memory()
}

fn image_for(config: &SieConfig) -> &'static str {
    if config.gpu && crate::gpu::detect().is_some_and(|g| g.kind == crate::gpu::GpuKind::Nvidia) {
        CUDA_IMAGE
    } else {
        CPU_IMAGE
    }
}

// ─── docker ──────────────────────────────────────────────────────────────

async fn docker(args: &[&str], timeout: Duration) -> Result<String> {
    let mut cmd = crate::container::command();
    cmd.args(args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    let out = tokio::time::timeout(timeout, cmd.output())
        .await
        .with_context(|| format!("docker {} timed out", args.first().unwrap_or(&"")))?
        .with_context(|| "run docker".to_string())?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        bail!(
            "docker {}: {}",
            args.first().unwrap_or(&""),
            err.trim().lines().last().unwrap_or("failed")
        );
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// The container's image reference and whether it runs, if it exists.
async fn inspect_container() -> Option<(String, bool)> {
    let out = docker(
        &[
            "inspect",
            "--format",
            "{{.Config.Image}}|{{.State.Running}}",
            CONTAINER,
        ],
        Duration::from_secs(20),
    )
    .await
    .ok()?;
    let (image, running) = out.split_once('|')?;
    Some((image.to_string(), running == "true"))
}

/// The host port the container publishes 8080 on.
async fn container_port() -> Option<u16> {
    let out = docker(&["port", CONTAINER, "8080/tcp"], Duration::from_secs(20))
        .await
        .ok()?;
    parse_published_port(&out)
}

/// `127.0.0.1:18080` (one line per binding) -> 18080.
pub fn parse_published_port(out: &str) -> Option<u16> {
    out.lines()
        .find_map(|l| l.trim().rsplit_once(':').and_then(|(_, p)| p.parse().ok()))
}

fn free_port(from: u16) -> Option<u16> {
    (from..from.saturating_add(50)).find(|p| std::net::TcpListener::bind(("127.0.0.1", *p)).is_ok())
}

#[cfg(unix)]
fn user_spec() -> String {
    // SAFETY: getuid/getgid cannot fail.
    unsafe { format!("{}:{}", libc::getuid(), libc::getgid()) }
}
#[cfg(not(unix))]
fn user_spec() -> String {
    "1000:1000".into()
}

/// The `docker run` arguments for the SIE container.
pub fn run_args(
    image: &str,
    port: u16,
    cache: &Path,
    memory_mib: u64,
    cpus: usize,
    user: &str,
    gpu: bool,
) -> Vec<String> {
    let mut a: Vec<String> = vec![
        "run".into(),
        "-d".into(),
        "--name".into(),
        CONTAINER.into(),
        "--restart".into(),
        "unless-stopped".into(),
        // Loopback only: the worker is the only client.
        "-p".into(),
        format!("127.0.0.1:{port}:8080"),
        // Never root: the worker's own user, which owns the cache.
        "--user".into(),
        user.into(),
        "--memory".into(),
        format!("{memory_mib}m"),
        "--memory-swap".into(),
        format!("{memory_mib}m"),
        "--cpus".into(),
        cpus.to_string(),
        "--pids-limit".into(),
        "2048".into(),
        "--security-opt".into(),
        "no-new-privileges".into(),
        "--cap-drop".into(),
        "ALL".into(),
        "--label".into(),
        "c0mpute.role=sie".into(),
        "--label".into(),
        format!("c0mpute.sie.version={SIE_VERSION}"),
        "-v".into(),
        format!("{}:/hf", cache.display()),
    ];
    for (k, v) in [
        // Telemetry is on by default before SIE 0.13.
        ("DO_NOT_TRACK", "1"),
        ("SIE_TELEMETRY_DISABLED", "1"),
        ("HF_HUB_DISABLE_TELEMETRY", "1"),
        ("HF_HOME", "/hf"),
        ("SIE_DATA_DIR", "/hf/sie-data"),
        ("HOME", "/hf/home"),
        // Unload models idle for 15 minutes so RAM goes back to the box.
        ("SIE_IDLE_EVICT_S", "900"),
    ] {
        a.push("-e".into());
        a.push(format!("{k}={v}"));
    }
    if gpu {
        a.push("--gpus".into());
        a.push("all".into());
    }
    a.push(image.into());
    a
}

// ─── cache ───────────────────────────────────────────────────────────────

fn dir_size_and_last_use(dir: &Path) -> (u64, std::time::SystemTime) {
    let mut size = 0u64;
    let mut last = std::time::UNIX_EPOCH;
    let mut stack = vec![dir.to_path_buf()];
    while let Some(d) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(&d) else {
            continue;
        };
        for e in rd.flatten() {
            let Ok(md) = e.path().symlink_metadata() else {
                continue;
            };
            for t in [md.modified(), md.accessed()].into_iter().flatten() {
                last = last.max(t);
            }
            if md.is_dir() {
                stack.push(e.path());
            } else {
                size += md.len();
            }
        }
    }
    (size, last)
}

/// Model directories in the Hugging Face cache (`hub/models--*`), with their
/// size and last use.
fn cache_models(cache: &Path) -> Vec<(PathBuf, u64, std::time::SystemTime)> {
    let Ok(rd) = std::fs::read_dir(cache.join("hub")) else {
        return Vec::new();
    };
    rd.flatten()
        .filter(|e| e.file_name().to_string_lossy().starts_with("models--"))
        .map(|e| {
            let (size, last) = dir_size_and_last_use(&e.path());
            (e.path(), size, last)
        })
        .collect()
}

pub fn cache_bytes(cache: &Path) -> u64 {
    if !cache.exists() {
        return 0;
    }
    dir_size_and_last_use(cache).0
}

/// Which models to delete so the cache fits `cap`: the least recently used
/// first. `models` is (dir, size, last use).
pub fn prune_plan(
    mut models: Vec<(PathBuf, u64, std::time::SystemTime)>,
    cap: u64,
) -> Vec<PathBuf> {
    let mut total: u64 = models.iter().map(|m| m.1).sum();
    models.sort_by_key(|m| m.2);
    let mut out = Vec::new();
    for (dir, size, _) in models {
        if total <= cap {
            break;
        }
        total = total.saturating_sub(size);
        out.push(dir);
    }
    out
}

fn prune_cache(config: &SieConfig) {
    let cache = config.cache_dir();
    let free = crate::speech::free_bytes_for(&cache);
    let models = cache_models(&cache);
    let held: u64 = models.iter().map(|m| m.1).sum();
    let cap = effective_cache_cap(config, free, held);
    for dir in prune_plan(models, cap) {
        info!(dir = %dir.display(), "sie: pruning least recently used model from the cache");
        if let Err(e) = std::fs::remove_dir_all(&dir) {
            warn!(dir = %dir.display(), err = %e, "sie: could not prune model");
        }
    }
}

// ─── lifecycle ───────────────────────────────────────────────────────────

async fn ready_once(timeout: Duration) -> bool {
    match client()
        .get(format!("{}/readyz", base_url()))
        .timeout(timeout)
        .send()
        .await
    {
        Ok(r) => r.status().is_success(),
        Err(_) => false,
    }
}

async fn wait_ready(limit: Duration) -> bool {
    let started = Instant::now();
    while started.elapsed() < limit {
        if ready_once(Duration::from_secs(5)).await {
            return true;
        }
        tokio::time::sleep(Duration::from_secs(3)).await;
    }
    false
}

fn ensure_lock() -> &'static tokio::sync::Mutex<Option<Instant>> {
    static L: OnceLock<tokio::sync::Mutex<Option<Instant>>> = OnceLock::new();
    L.get_or_init(|| tokio::sync::Mutex::new(None))
}

/// Start (or adopt) the SIE container and wait until it answers. Idempotent,
/// serialized, never fatal: false means this node does not serve SIE now.
pub async fn ensure(config: &SieConfig) -> bool {
    let mut last_failure = ensure_lock().lock().await;
    if healthy() {
        return true;
    }
    if last_failure.is_some_and(|t| t.elapsed() < RETRY_BACKOFF) {
        return false;
    }
    match start(config).await {
        Ok(()) => {
            *last_failure = None;
            spawn_monitor(config.clone());
            true
        }
        Err(e) => {
            let reason = format!("{e:#}");
            warn!(err = %reason, "sie: not serving sie.* (opt out with C0MPUTE_SIE=0)");
            write_state(false, Some(reason), image_for(config));
            *last_failure = Some(Instant::now());
            false
        }
    }
}

async fn start(config: &SieConfig) -> Result<()> {
    let cache = config.cache_dir();
    let docker_ok = crate::container::which().is_some()
        && tokio::task::spawn_blocking(|| crate::container_run::runtime().docker_version.is_some())
            .await
            .unwrap_or(false);
    let held = cache_bytes(&cache);
    let free = crate::speech::free_bytes_for(if cache.exists() {
        &cache
    } else {
        cache.parent().unwrap_or(&cache)
    });
    if let Some(reason) = gate_reason(
        config,
        (std::env::consts::OS, std::env::consts::ARCH),
        docker_ok,
        total_ram(),
        free,
        held,
    ) {
        bail!(reason);
    }
    std::fs::create_dir_all(cache.join("home")).context("create the SIE cache")?;
    std::fs::create_dir_all(cache.join("sie-data"))?;
    let image = image_for(config);
    let gpu = image == CUDA_IMAGE;

    match inspect_container().await {
        Some((existing, running)) if existing == image => {
            if let Some(p) = container_port().await {
                PORT.store(p, Ordering::Relaxed);
            }
            if !running {
                docker(&["start", CONTAINER], Duration::from_secs(60)).await?;
            }
        }
        Some(_) => {
            info!("sie: replacing the container (image changed)");
            docker(&["rm", "-f", CONTAINER], Duration::from_secs(60)).await?;
            create(config, image, &cache, gpu).await?;
        }
        None => create(config, image, &cache, gpu).await?,
    }
    if !wait_ready(START_TIMEOUT).await {
        bail!(
            "the SIE container did not answer /readyz within {}s",
            START_TIMEOUT.as_secs()
        );
    }
    info!(
        port = PORT.load(Ordering::Relaxed),
        image, "sie: runtime ready; serving sie.encode, sie.score, sie.extract"
    );
    write_state(true, None, image);
    Ok(())
}

async fn create(config: &SieConfig, image: &str, cache: &Path, gpu: bool) -> Result<()> {
    // `docker image inspect` is cheap; pull only when the image is missing.
    if docker(
        &["image", "inspect", "--format", "{{.Id}}", image],
        Duration::from_secs(20),
    )
    .await
    .is_err()
    {
        info!(image, "sie: pulling the SIE image (one time, a few GB)");
        write_state(false, Some("pulling the SIE image".into()), image);
        docker(&["pull", "--quiet", image], PULL_TIMEOUT).await?;
    }
    let port = free_port(config.port).context("no free loopback port for SIE")?;
    PORT.store(port, Ordering::Relaxed);
    let cpus = std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(2);
    let cpus = (cpus / 2).max(1).min(16);
    let args = run_args(
        image,
        port,
        cache,
        config.memory_limit_mib(total_ram()),
        cpus,
        &user_spec(),
        gpu,
    );
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    docker(&refs, Duration::from_secs(120)).await?;
    Ok(())
}

/// Health-check the container every 30 s (restarting it if it stopped) and
/// keep the model cache under its cap. Started once.
fn spawn_monitor(config: SieConfig) {
    static STARTED: AtomicBool = AtomicBool::new(false);
    if STARTED.swap(true, Ordering::SeqCst) {
        return;
    }
    tokio::spawn(async move {
        let image = image_for(&config);
        let mut failures = 0u32;
        let mut last_prune = Instant::now() - PRUNE_EVERY;
        loop {
            tokio::time::sleep(MONITOR_EVERY).await;
            if ready_once(Duration::from_secs(10)).await {
                if failures > 0 || !healthy() {
                    info!("sie: runtime healthy again");
                    write_state(true, None, image);
                }
                failures = 0;
            } else {
                failures += 1;
                if failures >= 3 && healthy() {
                    warn!("sie: runtime not answering; no longer advertising c0mpute:role:sie");
                    write_state(false, Some("not answering /readyz".into()), image);
                }
                if failures % 4 == 3 {
                    match inspect_container().await {
                        Some((_, false)) => {
                            let _ = docker(&["start", CONTAINER], Duration::from_secs(60)).await;
                        }
                        None => {
                            let cache = config.cache_dir();
                            let _ = create(&config, image, &cache, image == CUDA_IMAGE).await;
                        }
                        _ => {}
                    }
                }
            }
            if last_prune.elapsed() >= PRUNE_EVERY {
                last_prune = Instant::now();
                let c = config.clone();
                let _ = tokio::task::spawn_blocking(move || prune_cache(&c)).await;
            }
        }
    });
}

/// Remove the container (role dropped or `[sie] enabled = false`). Quiet
/// when there is no docker or no container.
pub async fn stop() {
    if crate::container::which().is_none() {
        return;
    }
    if inspect_container().await.is_some() {
        match docker(&["rm", "-f", CONTAINER], Duration::from_secs(60)).await {
            Ok(_) => info!("sie: role off; removed the c0mpute-sie container"),
            Err(e) => warn!(err = %e, "sie: could not remove the c0mpute-sie container"),
        }
    }
    HEALTHY.store(false, Ordering::Relaxed);
}

// ─── calls ───────────────────────────────────────────────────────────────

/// Forward one request to the local SIE. Retries while SIE answers 503
/// (a model still loading, or capacity) until the job's budget is spent.
/// SIE's own 4xx is a result (`ok: false`), not a failure.
pub async fn call(spec: &Spec, budget: Duration) -> Result<Value> {
    let started = Instant::now();
    let url = format!("{}/v1/{}/{}", base_url(), spec.task.name(), spec.model.id);
    let body = serde_json::to_vec(&spec.request)?;
    let mut delay = Duration::from_secs(2);
    loop {
        let left = budget.saturating_sub(started.elapsed());
        if left.is_zero() {
            bail!("SIE timed out loading or running {}", spec.model.id);
        }
        let sent = client()
            .post(&url)
            .header("content-type", "application/json")
            .header("accept", "application/json")
            .timeout(left)
            .body(body.clone())
            .send()
            .await;
        let resp = match sent {
            Ok(r) => r,
            Err(e) if e.is_timeout() => bail!("SIE timed out on {}", spec.model.id),
            Err(e) => bail!("could not reach the local runtime (SIE): {e}"),
        };
        let status = resp.status();
        let bytes = resp.bytes().await.context("read the SIE response")?;
        if bytes.len() > MAX_RESULT_BYTES {
            bail!("SIE answered more than {MAX_RESULT_BYTES} bytes");
        }
        if status.is_success() {
            let response: Value =
                serde_json::from_slice(&bytes).context("SIE answered invalid JSON")?;
            return Ok(json!({
                "v": 1,
                "ok": true,
                "task": spec.task.name(),
                "model": spec.model.id,
                "response": response,
                "duration_ms": started.elapsed().as_millis() as u64,
            }));
        }
        let detail = error_detail(&bytes);
        if status.as_u16() == 503 || status.as_u16() == 429 {
            // Loading weights or at capacity: wait and ask again.
            tokio::time::sleep(delay.min(left)).await;
            delay = (delay * 2).min(Duration::from_secs(15));
            continue;
        }
        if status.is_client_error() {
            return Ok(json!({
                "v": 1,
                "ok": false,
                "status": status.as_u16(),
                "error": detail,
                "task": spec.task.name(),
                "model": spec.model.id,
            }));
        }
        bail!("SIE answered {status}: {detail}");
    }
}

/// SIE's error message from a JSON error body (`{"detail": ...}` or the
/// OpenAI `{"error": {"message": ...}}` envelope), else the raw text.
pub fn error_detail(bytes: &[u8]) -> String {
    let text = String::from_utf8_lossy(bytes);
    let v: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
    let pick = v
        .pointer("/error/message")
        .or_else(|| v.pointer("/detail/message"))
        .or_else(|| v.get("detail"))
        .or_else(|| v.get("message"));
    let s = match pick {
        Some(Value::String(s)) => s.clone(),
        Some(other) => other.to_string(),
        None => text.trim().to_string(),
    };
    s.chars().take(500).collect()
}

// ─── worker runner ───────────────────────────────────────────────────────

pub fn spawn_runner(
    task: Task,
    net: Arc<Libp2pNetwork>,
    store: ChunkStore,
    load: WorkerLoad,
) -> mpsc::Sender<AcceptedJob> {
    let (tx, mut rx) = mpsc::channel::<AcceptedJob>(16);
    tokio::spawn(async move {
        while let Some(job) = rx.recv().await {
            let Some(slot) = load.acquire().await else {
                return;
            };
            let net = net.clone();
            let store = store.clone();
            let load = load.clone();
            tokio::spawn(async move {
                let _slot = slot;
                let started = Instant::now();
                let job_id = job.accept.job_id.clone();
                match crate::job_control::cancellable(
                    &job.accept.job_id,
                    run_job(task, &net, &store, &job),
                )
                .await
                {
                    Ok(hash) => {
                        load.record_job(started.elapsed());
                        info!(%job_id, %hash, task = task.name(), "sie runner: job complete");
                        publish_receipt(&net, &job.accept, Some(hash), JobStatus::Completed).await;
                    }
                    Err(error) => {
                        warn!(%job_id, task = task.name(), err = %format!("{error:#}"), "sie runner: job failed");
                        publish_receipt(&net, &job.accept, None, JobStatus::Failed).await;
                    }
                }
            });
        }
    });
    tx
}

async fn run_job(
    task: Task,
    net: &Libp2pNetwork,
    store: &ChunkStore,
    job: &AcceptedJob,
) -> Result<String> {
    let spec = crate::workflow::resolve_spec(net, job).await?;
    let spec = parse_spec(task, &spec).map_err(anyhow::Error::msg)?;
    if !healthy() {
        bail!("the SIE runtime is not running on this node");
    }
    let result = call(&spec, JOB_TIMEOUT).await?;
    let bytes = serde_json::to_vec(&result)?;
    if bytes.len() > MAX_RESULT_BYTES {
        bail!("SIE result is over the {MAX_RESULT_BYTES}-byte limit");
    }
    crate::pieces::publish_result_bytes(net, store, &job.accept, &bytes)
        .await
        .context("publish SIE result")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allowlist_is_commercial_and_complete() {
        let list = allowlist();
        assert_eq!(list.sie_version, SIE_VERSION);
        assert_eq!(list.bundle, "default");
        assert!(list.models.len() >= 100, "{} models", list.models.len());
        let mut ids = std::collections::HashSet::new();
        for m in &list.models {
            assert!(
                license_is_commercial(&m.license),
                "{} has license {:?}",
                m.id,
                m.license
            );
            assert!(!m.tasks.is_empty(), "{} has no tasks", m.id);
            assert!(ids.insert(m.id.as_str()), "{} is listed twice", m.id);
            assert!(
                m.id.chars()
                    .all(|c| c.is_ascii_alphanumeric() || "-._/".contains(c))
                    && !m.id.contains(".."),
                "{} is not URL-path safe",
                m.id
            );
        }
        // Nothing we excluded on purpose is served under any name.
        assert!(!list.excluded.is_empty());
        for e in &list.excluded {
            assert!(
                !list.models.iter().any(|m| m.hf == e.hf || m.id == e.hf),
                "{} is excluded ({:?}) but listed",
                e.hf,
                e.reason
            );
        }
        // Non-commercial licenses are never commercial.
        for l in [
            "cc-by-nc-4.0",
            "cc-by-nc-sa-4.0",
            "gemma",
            "other:customized-nscl-v1",
            "",
            "?",
        ] {
            assert!(!license_is_commercial(l), "{l}");
        }
        assert!(license_is_commercial("Apache-2.0"));
        assert!(license_is_commercial("cdla-permissive-2.0+apache-2.0"));
    }

    #[test]
    fn known_models() {
        let m = model("BAAI/bge-m3").unwrap();
        assert!(m.serves(Task::Encode) && m.serves(Task::Score) && !m.serves(Task::Extract));
        assert!(
            model("BAAI/bge-reranker-v2-m3")
                .unwrap()
                .serves(Task::Score)
        );
        assert!(
            model("urchade/gliner_multi-v2.1")
                .unwrap()
                .serves(Task::Extract)
        );
        assert!(model("text-embedding-3-small").is_none());
        // An excluded, non-commercial model.
        assert!(model("jinaai/jina-reranker-v2-base-multilingual").is_none());
    }

    #[test]
    fn spec_validation() {
        let ok = json!({"v":1,"model":"BAAI/bge-m3","request":{"items":[{"text":"hi"}]}});
        let s = parse_spec(Task::Encode, &ok).unwrap();
        assert_eq!(s.model.id, "BAAI/bge-m3");
        assert!(
            parse_spec(Task::Extract, &ok)
                .unwrap_err()
                .contains("does not do extract")
        );
        assert!(
            parse_spec(
                Task::Encode,
                &json!({"v":2,"model":"BAAI/bge-m3","request":{"items":[{}]}})
            )
            .is_err()
        );
        assert!(
            parse_spec(
                Task::Encode,
                &json!({"v":1,"model":"nope/nope","request":{"items":[{}]}})
            )
            .unwrap_err()
            .contains("not served")
        );
        assert!(
            parse_spec(
                Task::Encode,
                &json!({"v":1,"model":"BAAI/bge-m3","request":{"items":[]}})
            )
            .is_err()
        );
        assert!(
            parse_spec(
                Task::Encode,
                &json!({"v":1,"model":"BAAI/bge-m3","request":{"items":["x"]}})
            )
            .is_err()
        );
        assert!(parse_spec(Task::Encode, &json!({"v":1,"model":"BAAI/bge-m3"})).is_err());
        let many: Vec<Value> = (0..=MAX_ENCODE_ITEMS)
            .map(|_| json!({"text":"x"}))
            .collect();
        assert!(
            parse_spec(
                Task::Encode,
                &json!({"v":1,"model":"BAAI/bge-m3","request":{"items":many}})
            )
            .is_err()
        );
        // Score needs a query.
        let score =
            json!({"v":1,"model":"BAAI/bge-reranker-v2-m3","request":{"items":[{"text":"a"}]}});
        assert!(
            parse_spec(Task::Score, &score)
                .unwrap_err()
                .contains("query")
        );
        let score = json!({"v":1,"model":"BAAI/bge-reranker-v2-m3","request":{"query":{"text":"q"},"items":[{"text":"a"}]}});
        assert!(parse_spec(Task::Score, &score).is_ok());
        // Over the spec size limit.
        let big = "y".repeat(crate::workflow::MAX_SPEC_BYTES);
        assert!(
            parse_spec(
                Task::Encode,
                &json!({"v":1,"model":"BAAI/bge-m3","request":{"items":[{"text":big}]}})
            )
            .unwrap_err()
            .contains("limit")
        );
    }

    #[test]
    fn results() {
        assert!(valid_result(
            &json!({"v":1,"ok":true,"response":{"items":[]}})
        ));
        assert!(valid_result(&json!({"v":1,"ok":false,"error":"bad"})));
        assert!(!valid_result(&json!({"v":1,"ok":true})));
        assert!(!valid_result(&json!({"v":1,"ok":false})));
        assert!(!valid_result(&json!({"v":2,"ok":true,"response":{}})));
        assert_eq!(
            error_detail(br#"{"detail":"Model not found"}"#),
            "Model not found"
        );
        assert_eq!(
            error_detail(br#"{"error":{"message":"too long","type":"x"}}"#),
            "too long"
        );
        assert_eq!(error_detail(b"plain"), "plain");
    }

    #[test]
    fn tasks_and_tags() {
        for t in Task::ALL {
            assert_eq!(Task::from_workload(t.workload()), Some(t));
            assert_eq!(
                required_capabilities(t),
                vec![ROLE_TAG.to_string(), t.tag()]
            );
        }
        assert_eq!(Task::Score.tag(), "c0mpute:sie:task:score");
        assert_eq!(Task::from_workload("embed.text"), None);
    }

    #[test]
    fn gates() {
        let c = SieConfig::default();
        let la = ("linux", "x86_64");
        if std::env::var_os("C0MPUTE_SIE").is_none() {
            assert_eq!(gate_reason(&c, la, true, 16 * GIB, 100 * GIB, 0), None);
            assert!(
                gate_reason(&c, ("linux", "aarch64"), true, 16 * GIB, 100 * GIB, 0)
                    .unwrap()
                    .contains("amd64")
            );
            assert!(gate_reason(&c, ("macos", "x86_64"), true, 16 * GIB, 100 * GIB, 0).is_some());
            assert!(
                gate_reason(&c, la, false, 16 * GIB, 100 * GIB, 0)
                    .unwrap()
                    .contains("docker")
            );
            assert!(
                gate_reason(&c, la, true, 4 * GIB, 100 * GIB, 0)
                    .unwrap()
                    .contains("RAM")
            );
            assert!(
                gate_reason(&c, la, true, 16 * GIB, 10 * GIB, 0)
                    .unwrap()
                    .contains("disk")
            );
            // A cache already held counts toward the disk it needs.
            assert_eq!(
                gate_reason(&c, la, true, 16 * GIB, 10 * GIB, 15 * GIB),
                None
            );
        }
        let off = SieConfig {
            enabled: false,
            ..SieConfig::default()
        };
        assert!(
            gate_reason(&off, la, true, 16 * GIB, 100 * GIB, 0)
                .unwrap()
                .contains("turned off")
        );
    }

    #[test]
    fn memory_and_cache_caps() {
        let c = SieConfig::default();
        assert_eq!(c.memory_limit_mib(64 * GIB), 16 * 1024);
        assert_eq!(c.memory_limit_mib(16 * GIB), 8 * 1024);
        assert_eq!(c.memory_limit_mib(2 * GIB), 2048);
        let fixed = SieConfig {
            memory_limit_gb: Some(6),
            ..SieConfig::default()
        };
        assert_eq!(fixed.memory_limit_mib(64 * GIB), 6 * 1024);
        // Plenty of disk: the configured 30 GB cap.
        assert_eq!(effective_cache_cap(&c, 500 * GIB, 0), 30 * GIB);
        // 25 GB free + 5 GB held, keep 10 GB free: 20 GB.
        assert_eq!(effective_cache_cap(&c, 25 * GIB, 5 * GIB), 20 * GIB);
        assert_eq!(effective_cache_cap(&c, 2 * GIB, 0), 0);
    }

    #[test]
    fn prune_least_recently_used_first() {
        let t = |s| std::time::UNIX_EPOCH + Duration::from_secs(s);
        let models = vec![
            (PathBuf::from("new"), 10 * GIB, t(300)),
            (PathBuf::from("old"), 10 * GIB, t(100)),
            (PathBuf::from("mid"), 10 * GIB, t(200)),
        ];
        assert_eq!(prune_plan(models.clone(), 30 * GIB), Vec::<PathBuf>::new());
        assert_eq!(
            prune_plan(models.clone(), 25 * GIB),
            vec![PathBuf::from("old")]
        );
        assert_eq!(
            prune_plan(models, 5 * GIB),
            vec![
                PathBuf::from("old"),
                PathBuf::from("mid"),
                PathBuf::from("new")
            ]
        );
    }

    #[test]
    fn docker_args() {
        let a = run_args(
            CPU_IMAGE,
            18080,
            Path::new("/data/sie/hf"),
            8192,
            4,
            "1000:1000",
            false,
        );
        let s = a.join(" ");
        assert!(s.contains("-p 127.0.0.1:18080:8080"), "{s}");
        assert!(!s.contains("0.0.0.0"));
        assert!(s.contains("--restart unless-stopped"));
        assert!(s.contains("--user 1000:1000"));
        assert!(s.contains("--memory 8192m"));
        assert!(s.contains("-e DO_NOT_TRACK=1") && s.contains("-e SIE_TELEMETRY_DISABLED=1"));
        assert!(s.contains("-v /data/sie/hf:/hf"));
        assert!(!s.contains("--gpus"));
        assert_eq!(a.last().map(String::as_str), Some(CPU_IMAGE));
        assert!(CPU_IMAGE.contains("@sha256:") && CUDA_IMAGE.contains("@sha256:"));
        let g = run_args(
            CUDA_IMAGE,
            18081,
            Path::new("/c"),
            8192,
            4,
            "1000:1000",
            true,
        )
        .join(" ");
        assert!(g.contains("--gpus all"));
        assert_eq!(parse_published_port("127.0.0.1:18081\n"), Some(18081));
        assert_eq!(parse_published_port("[::1]:18082"), Some(18082));
        assert_eq!(parse_published_port(""), None);
    }

    /// Starts the real SIE container (pulls ~1.2 GB, downloads a small model),
    /// so it runs only with `C0MPUTE_TEST_SIE_RUNTIME=1` on a docker box.
    #[tokio::test]
    async fn runtime_end_to_end() {
        if std::env::var("C0MPUTE_TEST_SIE_RUNTIME").ok().as_deref() != Some("1") {
            eprintln!("skipping: set C0MPUTE_TEST_SIE_RUNTIME=1 to run the SIE container");
            return;
        }
        let config = SieConfig {
            min_free_disk_gb: 5,
            ..SieConfig::default()
        };
        assert!(ensure(&config).await, "{:?}", read_state());
        let spec = parse_spec(
            Task::Encode,
            &json!({"v":1,"model":"sentence-transformers/all-MiniLM-L6-v2","request":{"items":[{"text":"hello"},{"text":"world"}]}}),
        )
        .unwrap();
        let out = call(&spec, JOB_TIMEOUT).await.unwrap();
        assert!(valid_result(&out), "{out}");
        assert_eq!(out["response"]["items"].as_array().map(Vec::len), Some(2));
    }
}
