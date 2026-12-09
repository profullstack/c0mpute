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
/// Download and load a model on a node without running inference (free; c0mpute.com's
/// `POST /v1/models/{id}/load`). Answers once the model is warm.
pub const WORKLOAD_LOAD: &str = "sie.load";
pub const WORKLOADS: &[&str] = &[WORKLOAD_ENCODE, WORKLOAD_SCORE, WORKLOAD_EXTRACT, WORKLOAD_LOAD];
/// Gossip topic on which SIE nodes publish which models they hold warm,
/// cached or loading (with download progress), and bridges listen.
pub const STATE_TOPIC: &str = "c0mpute/sie/state/1";
/// Per-model tags in the capability ad (non-cold models only).
pub const WARM_TAG_PREFIX: &str = "c0mpute:sie:warm:";
pub const CACHED_TAG_PREFIX: &str = "c0mpute:sie:cached:";
/// Models every SIE node keeps warm by default, so common calls never cold-start.
pub const DEFAULT_PRELOAD: &[&str] = &[
    "BAAI/bge-m3",
    "sentence-transformers/all-MiniLM-L6-v2",
    "BAAI/bge-reranker-v2-m3",
    "urchade/gliner_multi-v2.1",
];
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
    /// Models kept warm (loaded at start, re-loaded if evicted). `[]` for none.
    #[serde(default = "default_preload")]
    pub preload: Vec<String>,
}

fn default_preload() -> Vec<String> {
    DEFAULT_PRELOAD.iter().map(|s| s.to_string()).collect()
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
            preload: default_preload(),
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
static CACHE_DIR: OnceLock<PathBuf> = OnceLock::new();
static PORT: AtomicU16 = AtomicU16::new(0);

/// Point this process at a running container (`c0mpute models --local`):
/// the port and cache the worker recorded in its state file.
pub fn attach_local() -> Result<SieConfig> {
    let st = read_state().context("no SIE runtime on this node (the worker has not started c0mpute-sie)")?;
    if st.port == 0 {
        bail!("the SIE runtime has no port yet: {}", st.reason.unwrap_or_default());
    }
    PORT.store(st.port, Ordering::Relaxed);
    HEALTHY.store(true, Ordering::Relaxed);
    Ok(SieConfig { cache_dir: st.cache_dir, ..SieConfig::default() })
}

/// [`refresh_states`] for the CLI, returning this model's state (cold when absent).
pub async fn local_state(config: &SieConfig, id: &str) -> ModelState {
    refresh_states(config).await;
    model_states().into_iter().find(|m| m.id == id).unwrap_or(ModelState {
        id: id.to_string(),
        state: ModelStatus::Cold,
        phase: None,
        bytes_done: None,
        bytes_total: None,
        percent: None,
        eta_s: None,
    })
}

/// Free a model on this node: delete its weights from the cache and, when it
/// is in memory, restart the container (SIE has no per-model unload; the
/// other models load again on demand and the preload set is re-warmed).
pub async fn unload_local(config: &SieConfig, id: &str) -> Result<String> {
    let m = model(id).with_context(|| format!("{id} is not an allowlisted SIE model"))?;
    let warm = sie_model_states().await.and_then(|s| s.get(id).cloned()).as_deref() == Some("loaded");
    let dir = config.cache_dir().join("hub").join(cache_dir_name(&m.hf));
    let mut done = Vec::new();
    if dir.is_dir() {
        std::fs::remove_dir_all(&dir).with_context(|| format!("delete {}", dir.display()))?;
        done.push("deleted its cached weights".to_string());
    }
    if warm {
        docker(&["restart", CONTAINER], Duration::from_secs(120)).await?;
        done.push("restarted c0mpute-sie to free its memory (other models reload on demand)".to_string());
    }
    Ok(if done.is_empty() { format!("{id} was not on this node") } else { format!("{id}: {}", done.join("; ")) })
}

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
    for m in model_states() {
        match m.state {
            ModelStatus::Warm => tags.push(format!("{WARM_TAG_PREFIX}{}", m.id)),
            ModelStatus::Cached => tags.push(format!("{CACHED_TAG_PREFIX}{}", m.id)),
            _ => {}
        }
    }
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
    /// The Hugging Face cache the container mounts (for `c0mpute models --local`).
    #[serde(default)]
    pub cache_dir: Option<PathBuf>,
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
        cache_dir: CACHE_DIR.get().cloned(),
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
        // Unload models idle for 30 minutes so RAM goes back to the box
        // (the preload set is warmed again by the state loop).
        ("SIE_IDLE_EVICT_S", "1800"),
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
    let _ = CACHE_DIR.set(cache.clone());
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

// ─── model state: cold / cached / loading / warm, with load progress ────

/// Where a model stands on this node.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ModelStatus {
    /// Not on disk.
    Cold,
    /// Weights on disk, not in memory.
    Cached,
    /// Downloading or loading into memory.
    Loading,
    /// In memory: answers at once.
    Warm,
}

/// One non-cold model on this node, as gossiped and shown on c0mpute.com.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ModelState {
    pub id: String,
    pub state: ModelStatus,
    /// While loading: `downloading` (weights coming from Hugging Face) or
    /// `loading` (into memory).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub phase: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bytes_done: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bytes_total: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub percent: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub eta_s: Option<u64>,
}

/// What a node publishes on [`STATE_TOPIC`].
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct NodeState {
    pub v: u32,
    /// The node's public name (`c0mpute node name`), when it set one.
    #[serde(default)]
    pub name: Option<String>,
    pub models: Vec<ModelState>,
    pub published_at_ms: u64,
}

/// `<cache>/hub/models--org--name` for a Hugging Face repo.
pub fn cache_dir_name(hf: &str) -> String {
    format!("models--{}", hf.replace('/', "--"))
}

/// The state from SIE's own word (`loaded`, `loading`, `available`, ...)
/// and whether the weights are on disk.
pub fn classify(sie_state: Option<&str>, on_disk: bool, loading_here: bool) -> ModelStatus {
    match sie_state {
        Some("loaded") => ModelStatus::Warm,
        Some("loading") => ModelStatus::Loading,
        _ if loading_here => ModelStatus::Loading,
        _ if on_disk => ModelStatus::Cached,
        _ => ModelStatus::Cold,
    }
}

/// Bytes a load downloads: the repo's files, without the formats SIE does
/// not read (ONNX/OpenVINO exports, TF/Flax/Rust weights, and `.bin` /
/// `.pt` weights when safetensors are there). `siblings` is (path, size).
pub fn download_bytes(siblings: &[(String, u64)]) -> u64 {
    let has_safetensors = siblings.iter().any(|(p, _)| p.ends_with(".safetensors"));
    siblings
        .iter()
        .filter(|(p, _)| {
            let p = p.to_ascii_lowercase();
            !(p.starts_with("onnx/")
                || p.starts_with("openvino/")
                || p.contains("/onnx/")
                || p.ends_with(".onnx")
                || p.ends_with(".onnx_data")
                || p.ends_with(".h5")
                || p.ends_with(".msgpack")
                || p.ends_with(".ot")
                || p.ends_with(".tflite")
                || p.ends_with(".gguf")
                || (has_safetensors && (p.ends_with(".bin") || p.ends_with(".pt") || p.ends_with(".pth"))))
        })
        .map(|(_, s)| *s)
        .sum()
}

/// Percent done (0..=99 until the model is warm: the last bytes still have to
/// load into memory) and seconds left at the recent rate. `samples` are
/// (seconds since start, bytes done), oldest first.
pub fn progress(done: u64, total: Option<u64>, samples: &[(f64, u64)]) -> (Option<f64>, Option<u64>) {
    let Some(total) = total.filter(|t| *t > 0) else {
        return (None, None);
    };
    let pct = ((done as f64 / total as f64) * 100.0).clamp(0.0, 99.0);
    let pct = (pct * 10.0).round() / 10.0;
    let eta = match (samples.first(), samples.last()) {
        (Some(a), Some(b)) if b.0 > a.0 && b.1 > a.1 => {
            let rate = (b.1 - a.1) as f64 / (b.0 - a.0);
            Some((total.saturating_sub(done) as f64 / rate).ceil() as u64)
        }
        _ => None,
    };
    (Some(pct), eta)
}

#[derive(Default)]
struct Tracker {
    started: Option<Instant>,
    total: Option<u64>,
    samples: std::collections::VecDeque<(f64, u64)>,
}

fn trackers() -> &'static std::sync::Mutex<std::collections::HashMap<String, Tracker>> {
    static T: OnceLock<std::sync::Mutex<std::collections::HashMap<String, Tracker>>> = OnceLock::new();
    T.get_or_init(Default::default)
}

fn states_cell() -> &'static std::sync::RwLock<Vec<ModelState>> {
    static S: OnceLock<std::sync::RwLock<Vec<ModelState>>> = OnceLock::new();
    S.get_or_init(Default::default)
}

/// The non-cold models on this node, as of the last refresh.
pub fn model_states() -> Vec<ModelState> {
    states_cell().read().map(|s| s.clone()).unwrap_or_default()
}

/// SIE's state for every model it knows: `GET /v1/models` -> name -> state.
async fn sie_model_states() -> Option<std::collections::HashMap<String, String>> {
    let r = client()
        .get(format!("{}/v1/models", base_url()))
        .header("accept", "application/json")
        .timeout(Duration::from_secs(10))
        .send()
        .await
        .ok()?;
    let v: Value = r.json().await.ok()?;
    let list = v.get("models").and_then(Value::as_array)?;
    Some(
        list.iter()
            .filter_map(|m| {
                let name = m.get("name")?.as_str()?.to_string();
                let state = m
                    .get("state")
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .or_else(|| m.get("loaded").and_then(Value::as_bool).map(|l| if l { "loaded" } else { "available" }.to_string()))?;
                Some((name, state))
            })
            .collect(),
    )
}

/// Sizes of a repo's files from the Hugging Face API, for the progress bar.
async fn repo_bytes(hf: &str) -> Option<u64> {
    let r = client()
        .get(format!("https://huggingface.co/api/models/{hf}?blobs=true"))
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .ok()?;
    let v: Value = r.json().await.ok()?;
    let siblings: Vec<(String, u64)> = v
        .get("siblings")?
        .as_array()?
        .iter()
        .filter_map(|s| Some((s.get("rfilename")?.as_str()?.to_string(), s.get("size")?.as_u64()?)))
        .collect();
    Some(download_bytes(&siblings)).filter(|b| *b > 0)
}

/// Re-read every allowlisted model's state (SIE's word + the cache on disk),
/// updating download progress for loading ones. True while any is loading.
async fn refresh_states(config: &SieConfig) -> bool {
    let sie = sie_model_states().await.unwrap_or_default();
    let cache = config.cache_dir().join("hub");
    let mut out = Vec::new();
    let mut loading_any = false;
    for m in &allowlist().models {
        let dir = cache.join(cache_dir_name(&m.hf));
        let on_disk = dir.is_dir();
        let here = trackers().lock().map(|t| t.contains_key(&m.id)).unwrap_or(false);
        let status = classify(sie.get(&m.id).map(String::as_str), on_disk, here);
        match status {
            ModelStatus::Cold => {}
            ModelStatus::Cached | ModelStatus::Warm => {
                if let Ok(mut t) = trackers().lock() {
                    t.remove(&m.id);
                }
                out.push(ModelState { id: m.id.clone(), state: status, phase: None, bytes_done: None, bytes_total: None, percent: None, eta_s: None });
            }
            ModelStatus::Loading => {
                loading_any = true;
                let need_total = trackers().lock().map(|t| t.get(&m.id).is_none_or(|x| x.total.is_none())).unwrap_or(false);
                let total = if need_total { repo_bytes(&m.hf).await } else { None };
                let dir2 = dir.clone();
                let done = tokio::task::spawn_blocking(move || if dir2.is_dir() { dir_size_and_last_use(&dir2).0 } else { 0 })
                    .await
                    .unwrap_or(0);
                let (total, samples) = {
                    let mut t = match trackers().lock() {
                        Ok(t) => t,
                        Err(_) => continue,
                    };
                    let tr = t.entry(m.id.clone()).or_default();
                    let started = *tr.started.get_or_insert_with(Instant::now);
                    if total.is_some() {
                        tr.total = total;
                    }
                    tr.samples.push_back((started.elapsed().as_secs_f64(), done));
                    while tr.samples.len() > 8 {
                        tr.samples.pop_front();
                    }
                    (tr.total, tr.samples.iter().copied().collect::<Vec<_>>())
                };
                let (pct, eta) = progress(done, total, &samples);
                // Downloading until the bytes are in (or stop growing); then
                // SIE is reading them into memory.
                let grew = samples.len() >= 2 && samples[samples.len() - 1].1 > samples[samples.len() - 2].1;
                let downloading = total.is_some_and(|t| done < t * 98 / 100) || grew;
                out.push(ModelState {
                    id: m.id.clone(),
                    state: ModelStatus::Loading,
                    phase: Some(if downloading { "downloading" } else { "loading" }.into()),
                    bytes_done: Some(done),
                    bytes_total: total,
                    percent: pct,
                    eta_s: if downloading { eta } else { None },
                });
            }
        }
    }
    if let Ok(mut s) = states_cell().write() {
        *s = out;
    }
    loading_any
}

/// A tiny request for `model`'s first task: SIE loads a model on its first
/// request. Sent in the background; its answer does not matter.
fn warmup_body(model: &Model) -> (Task, Value) {
    let task = model.tasks[0];
    let body = match task {
        Task::Encode => json!({"items": [{"text": "warmup"}]}),
        Task::Score => json!({"query": {"text": "warmup"}, "items": [{"text": "warmup"}]}),
        Task::Extract => json!({"items": [{"text": "warmup"}], "params": {"labels": ["thing"]}}),
    };
    (task, body)
}

/// Start loading `model` (idempotent: a warm or loading model is left be).
pub fn trigger_load(model: &'static Model) {
    if let Ok(mut t) = trackers().lock() {
        t.entry(model.id.clone()).or_default().started.get_or_insert_with(Instant::now);
    }
    let (task, body) = warmup_body(model);
    let url = format!("{}/v1/{}/{}", base_url(), task.name(), model.id);
    tokio::spawn(async move {
        let _ = client()
            .post(url)
            .header("content-type", "application/json")
            .header("accept", "application/json")
            .timeout(JOB_TIMEOUT)
            .body(body.to_string())
            .send()
            .await;
    });
}

/// Load `model` and wait until it is warm (or `budget` passes). The cache
/// cap applies as for any model (the prune loop keeps it).
pub async fn load_and_wait(model: &'static Model, budget: Duration) -> Result<ModelStatus> {
    let started = Instant::now();
    let mut kicked = Instant::now() - Duration::from_secs(3600);
    loop {
        let state = sie_model_states().await.and_then(|m| m.get(&model.id).cloned());
        match state.as_deref() {
            Some("loaded") => return Ok(ModelStatus::Warm),
            Some("failed") => bail!("SIE could not load {}", model.id),
            Some("loading") => {}
            _ => {
                // Not loading: ask for it (again every 30 s, in case the
                // first request was refused before the load started).
                if kicked.elapsed() > Duration::from_secs(30) {
                    trigger_load(model);
                    kicked = Instant::now();
                }
            }
        }
        if started.elapsed() >= budget {
            return Ok(ModelStatus::Loading);
        }
        tokio::time::sleep(Duration::from_secs(2)).await;
    }
}

/// Publish this node's model states on [`STATE_TOPIC`] (every second while a
/// model loads, every 30 s otherwise) and keep the preload set warm. Started
/// once, by the first sie.* subscription.
pub fn spawn_state_loop(net: Arc<Libp2pNetwork>, config: SieConfig) {
    static STARTED: AtomicBool = AtomicBool::new(false);
    if STARTED.swap(true, Ordering::SeqCst) {
        return;
    }
    tokio::spawn(async move {
        let _ = net.subscribe(STATE_TOPIC).await;
        let mut last_publish = Instant::now() - Duration::from_secs(3600);
        let mut last_preload = Instant::now() - Duration::from_secs(3600);
        loop {
            let loading = if healthy() { refresh_states(&config).await } else { false };
            if healthy() && last_preload.elapsed() >= Duration::from_secs(5 * 60) {
                last_preload = Instant::now();
                let states = model_states();
                for id in &config.preload {
                    let Some(m) = model(id) else { continue };
                    if !states.iter().any(|s| s.id == *id && matches!(s.state, ModelStatus::Warm | ModelStatus::Loading)) {
                        info!(model = %id, "sie: preloading");
                        trigger_load(m);
                    }
                }
            }
            if loading || last_publish.elapsed() >= Duration::from_secs(30) {
                last_publish = Instant::now();
                let msg = NodeState {
                    v: 1,
                    name: crate::capabilities::node_name(),
                    models: if healthy() { model_states() } else { Vec::new() },
                    published_at_ms: now_secs() * 1000,
                };
                if let Ok(bytes) = serde_json::to_vec(&msg) {
                    let _ = net.publish(STATE_TOPIC, bytes).await;
                }
            }
            tokio::time::sleep(if loading { Duration::from_secs(1) } else { Duration::from_secs(5) }).await;
        }
    });
}

/// A `sie.load` job: `{"v": 1, "model": "<allowlisted id>"}`.
pub fn parse_load_spec(spec: &Value) -> std::result::Result<&'static Model, String> {
    if spec.get("v").and_then(Value::as_u64) != Some(1) {
        return Err("unsupported sie.load spec version (want v: 1)".into());
    }
    let id = spec.get("model").and_then(Value::as_str).ok_or("spec needs a model")?;
    model(id).ok_or_else(|| format!("model {id:?} is not served on c0mpute"))
}

pub fn spawn_load_runner(net: Arc<Libp2pNetwork>, store: ChunkStore, load: WorkerLoad) -> mpsc::Sender<AcceptedJob> {
    let (tx, mut rx) = mpsc::channel::<AcceptedJob>(16);
    tokio::spawn(async move {
        while let Some(job) = rx.recv().await {
            let Some(slot) = load.acquire().await else {
                return;
            };
            let net = net.clone();
            let store = store.clone();
            tokio::spawn(async move {
                let _slot = slot;
                let run = async {
                    let spec = crate::workflow::resolve_spec(&net, &job).await?;
                    let m = parse_load_spec(&spec).map_err(anyhow::Error::msg)?;
                    if !healthy() {
                        bail!("the SIE runtime is not running on this node");
                    }
                    let started = Instant::now();
                    let status = load_and_wait(m, JOB_TIMEOUT).await?;
                    let result = json!({
                        "v": 1,
                        "ok": true,
                        "model": m.id,
                        "response": {"status": status, "model": m.id, "duration_ms": started.elapsed().as_millis() as u64},
                    });
                    crate::pieces::publish_result_bytes(&net, &store, &job.accept, &serde_json::to_vec(&result)?)
                        .await
                        .context("publish sie.load result")
                };
                match crate::job_control::cancellable(&job.accept.job_id, run).await {
                    Ok(hash) => publish_receipt(&net, &job.accept, Some(hash), JobStatus::Completed).await,
                    Err(e) => {
                        warn!(job_id = %job.accept.job_id, err = %format!("{e:#}"), "sie load: failed");
                        publish_receipt(&net, &job.accept, None, JobStatus::Failed).await;
                    }
                }
            });
        }
    });
    tx
}

/// Bridge side: the latest state each SIE node gossiped, for routing (warm,
/// then cached nodes first) and for c0mpute.com's model status and load
/// progress.
#[derive(Clone, Default)]
pub struct Board(Arc<std::sync::RwLock<std::collections::HashMap<String, (NodeState, u64)>>>);

/// A node's state is dropped this long after its last message.
const BOARD_TTL_MS: u64 = 90_000;

impl Board {
    pub fn run(&self, net: Arc<Libp2pNetwork>) {
        let me = self.clone();
        tokio::spawn(async move {
            if let Err(e) = net.subscribe(STATE_TOPIC).await {
                warn!(err = %e, "sie board: subscribe failed");
                return;
            }
            let mut rx = net.messages();
            loop {
                let msg = match rx.recv().await {
                    Ok(m) => m,
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(_) => return,
                };
                if msg.topic != STATE_TOPIC {
                    continue;
                }
                let (Some(source), Ok(state)) = (msg.source, serde_json::from_slice::<NodeState>(&msg.data)) else {
                    continue;
                };
                me.observe(&source.to_base58(), state, now_secs() * 1000);
            }
        });
    }

    pub fn observe(&self, peer: &str, mut state: NodeState, now_ms: u64) {
        // Only allowlisted ids, and a name that passes the public-name rule.
        state.models.retain(|m| model(&m.id).is_some());
        state.models.truncate(allowlist().models.len());
        state.name = state.name.as_deref().and_then(crate::capabilities::sanitize_node_name);
        if let Ok(mut b) = self.0.write() {
            b.insert(peer.to_string(), (state, now_ms));
            b.retain(|_, (_, at)| now_ms.saturating_sub(*at) < BOARD_TTL_MS);
        }
    }

    fn fresh(&self, now_ms: u64) -> Vec<(String, NodeState)> {
        self.0
            .read()
            .map(|b| {
                b.iter()
                    .filter(|(_, (_, at))| now_ms.saturating_sub(*at) < BOARD_TTL_MS)
                    .map(|(p, (s, _))| (p.clone(), s.clone()))
                    .collect()
            })
            .unwrap_or_default()
    }

    /// SIE nodes that published `name` as their public name.
    pub fn peers_named(&self, name: &str, now_ms: u64) -> Vec<String> {
        let name = name.trim().to_ascii_lowercase();
        self.fresh(now_ms).into_iter().filter(|(_, s)| s.name.as_deref() == Some(name.as_str())).map(|(p, _)| p).collect()
    }

    /// Peers to prefer for `model`: warm ones, then loading, then cached.
    pub fn preferred(&self, model_id: &str, now_ms: u64) -> Vec<String> {
        let mut ranked: Vec<(u8, String)> = self
            .fresh(now_ms)
            .into_iter()
            .filter_map(|(p, s)| {
                let m = s.models.iter().find(|m| m.id == model_id)?;
                let rank = match m.state {
                    ModelStatus::Warm => 0,
                    ModelStatus::Loading => 1,
                    ModelStatus::Cached => 2,
                    ModelStatus::Cold => return None,
                };
                Some((rank, p))
            })
            .collect();
        ranked.sort();
        ranked.into_iter().map(|(_, p)| p).collect()
    }

    /// `{ status, warm_nodes, cached_nodes, loading: [{node, peer, phase, ...}] }` for one model.
    pub fn model_view(&self, model_id: &str, now_ms: u64) -> Value {
        let mut warm = Vec::new();
        let mut cached = 0usize;
        let mut loading = Vec::new();
        for (peer, s) in self.fresh(now_ms) {
            let Some(m) = s.models.iter().find(|m| m.id == model_id) else { continue };
            let node = s.name.clone().unwrap_or_else(|| format!("node {}", &peer[peer.len().saturating_sub(8)..]));
            match m.state {
                ModelStatus::Warm => warm.push(node),
                ModelStatus::Cached => cached += 1,
                ModelStatus::Loading => loading.push(json!({
                    "node": node,
                    "peer": peer,
                    "phase": m.phase,
                    "bytes_done": m.bytes_done,
                    "bytes_total": m.bytes_total,
                    "percent": m.percent,
                    "eta_s": m.eta_s,
                })),
                ModelStatus::Cold => {}
            }
        }
        let status = if !warm.is_empty() {
            "warm"
        } else if !loading.is_empty() {
            "loading"
        } else if cached > 0 {
            "cached"
        } else {
            "cold"
        };
        json!({ "id": model_id, "status": status, "warm_nodes": warm.len(), "warm_on": warm, "cached_nodes": cached, "loading": loading })
    }

    /// Every allowlisted model's status (`cold` ones included), and how many SIE nodes report.
    pub fn summary(&self, now_ms: u64) -> Value {
        let nodes = self.fresh(now_ms).len();
        let models: serde_json::Map<String, Value> = allowlist()
            .models
            .iter()
            .map(|m| (m.id.clone(), self.model_view(&m.id, now_ms)))
            .collect();
        json!({ "nodes": nodes, "models": models })
    }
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
    fn model_states_and_progress() {
        assert_eq!(cache_dir_name("BAAI/bge-m3"), "models--BAAI--bge-m3");
        assert_eq!(classify(Some("loaded"), true, false), ModelStatus::Warm);
        assert_eq!(classify(Some("loading"), false, false), ModelStatus::Loading);
        assert_eq!(classify(Some("available"), true, false), ModelStatus::Cached);
        assert_eq!(classify(Some("available"), false, false), ModelStatus::Cold);
        assert_eq!(classify(None, false, true), ModelStatus::Loading);
        // ONNX exports and .bin twins of safetensors are not downloaded.
        let files = vec![
            ("model.safetensors".to_string(), 1000),
            ("pytorch_model.bin".to_string(), 1000),
            ("onnx/model.onnx".to_string(), 500),
            ("tokenizer.json".to_string(), 10),
            ("config.json".to_string(), 1),
        ];
        assert_eq!(download_bytes(&files), 1011);
        assert_eq!(download_bytes(&[("pytorch_model.bin".to_string(), 7)]), 7);
        // 400 of 1000 bytes, 100 bytes/s over the last samples: 6 s left.
        let (pct, eta) = progress(400, Some(1000), &[(1.0, 200), (3.0, 400)]);
        assert_eq!(pct, Some(40.0));
        assert_eq!(eta, Some(6));
        // Never 100% before the model is warm; no rate, no ETA; no total, nothing.
        assert_eq!(progress(1000, Some(1000), &[(0.0, 1000)]), (Some(99.0), None));
        assert_eq!(progress(5, None, &[]), (None, None));
        assert_eq!(progress(0, Some(0), &[]), (None, None));
    }

    #[test]
    fn board_ranks_and_views() {
        let b = Board::default();
        let st = |s: ModelStatus| ModelState { id: "BAAI/bge-m3".into(), state: s, phase: None, bytes_done: None, bytes_total: None, percent: None, eta_s: None };
        let node = |name: &str, s: ModelStatus| NodeState { v: 1, name: Some(name.into()), models: vec![st(s)], published_at_ms: 0 };
        b.observe("peerCACHED", node("cached.example", ModelStatus::Cached), 1_000);
        b.observe("peerWARM", node("warm.example", ModelStatus::Warm), 1_000);
        let mut loading = node("Loading.Example", ModelStatus::Loading);
        loading.models[0].phase = Some("downloading".into());
        loading.models[0].percent = Some(42.0);
        loading.models.push(ModelState { id: "not/allowlisted".into(), ..st(ModelStatus::Warm) });
        b.observe("peerLOADING", loading, 1_000);
        assert_eq!(b.preferred("BAAI/bge-m3", 2_000), vec!["peerWARM", "peerLOADING", "peerCACHED"]);
        let v = b.model_view("BAAI/bge-m3", 2_000);
        assert_eq!(v["status"], "warm");
        assert_eq!(v["warm_nodes"], 1);
        assert_eq!(v["cached_nodes"], 1);
        assert_eq!(v["loading"][0]["node"], "loading.example");
        assert_eq!(v["loading"][0]["percent"], 42.0);
        assert_eq!(b.model_view("urchade/gliner_multi-v2.1", 2_000)["status"], "cold");
        // Stale nodes drop out.
        assert!(b.preferred("BAAI/bge-m3", 1_000 + BOARD_TTL_MS + 1).is_empty());
        assert_eq!(b.summary(2_000)["nodes"], 3);
        assert!(parse_load_spec(&json!({"v":1,"model":"BAAI/bge-m3"})).is_ok());
        assert!(parse_load_spec(&json!({"v":1,"model":"nope"})).is_err());
        assert!(DEFAULT_PRELOAD.iter().all(|id| model(id).is_some()));
        assert_eq!(SieConfig::default().preload.len(), 4);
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
        let m = model("sentence-transformers/all-MiniLM-L6-v2").unwrap();
        assert_eq!(load_and_wait(m, JOB_TIMEOUT).await.unwrap(), ModelStatus::Warm);
        refresh_states(&config).await;
        assert!(model_states().iter().any(|s| s.id == m.id && s.state == ModelStatus::Warm), "{:?}", model_states());
    }
}
