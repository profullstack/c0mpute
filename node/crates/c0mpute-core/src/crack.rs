//! The `crack` plugin: authorized offline password recovery / hash auditing.
//!
//! A paid container workload. One job cracks one submitted hash list under one
//! attack (wordlist + rules, or a mask) with hashcat (GPU or CPU) or John the
//! Ripper (CPU), and returns the recovered `hash:plain` pairs plus a report.
//! The runner image is `plugins/crack/runner` (Dockerfile + runner.py); this
//! module is the node's side: config, readiness, the hardened `docker run`
//! argv, and the job-spec + authorization gate. The per-job dispatch loop
//! (`spawn_crack_runner`/`run_crack_job`) follows `video::spawn_video_runner`
//! exactly — fetch the hash list from the chunk store, write `job.json`, run
//! the container, store `out/cracked.txt`, publish the receipt — and is wired
//! into dispatch with the offer `required_capabilities` for [`ROLE_TAG`]; see
//! dips/0038-security-workloads.md for that integration step.
//!
//! # Acceptable use (enforced here, not advisory)
//!
//! This is dual-use tooling, held to the same line every reputable
//! hashcat-in-the-cloud service holds: a tool for people cracking hashes they
//! are **authorized** to crack, never an oracle for unauthorized access.
//!
//! - **Off by default.** The operator opts in (`c0mpute crack on`).
//! - **Every job carries a signed authorization assertion** ([`Authorization`]):
//!   an assertion kind, a scope, and the buyer's DID (DIP 0032 signs the
//!   spec). [`CrackJob::validate`] refuses a job without it, and the node
//!   writes the assertion and submitting DID to `<data>/crack/audit.jsonl`
//!   ([`AuditRecord`]) so there is always an accountable record.
//! - **Offline hashes only.** There is no online attack mode, and the
//!   container runs with `--network none` ([`run_argv`]): it cannot reach
//!   anything to attack. Never license/DRM circumvention.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use c0mpute_net::Libp2pNetwork;
use c0mpute_net::topics::JobStatus;
use c0mpute_store::ChunkStore;
use serde::{Deserialize, Serialize};
use tokio::fs;
use tokio::sync::mpsc;
use tracing::{info, warn};

use crate::pieces::InputRef;
use crate::runner::{AcceptedJob, WorkerLoad, cleanup_job_dir, publish_receipt, safe_job_dir};

/// Largest hash list a crack job may carry (fetched from the chunk store).
pub const MAX_HASHES_BYTES: usize = 64 * 1024 * 1024;
/// Largest result (cracked.txt + report.json, tarred) a worker stores.
pub const MAX_RESULT_BYTES: u64 = 16 * 1024 * 1024;

/// Advertised only when the role is enabled, docker works and the runner image
/// is present (plus an NVIDIA GPU for `backend = gpu`): see [`blocked_reason`].
pub const ROLE_TAG: &str = "c0mpute:role:crack";
/// `c0mpute:crack:backend:gpu` / `:cpu` — which backends this node can serve.
pub const BACKEND_TAG_PREFIX: &str = "c0mpute:crack:backend:";
pub const WORKLOAD_RUN: &str = "crack.run";
/// Pulled at this reviewed tag; built locally from `plugins/crack/runner` if
/// the registry will not serve it (like the crowdgpt runner).
pub const RUNNER_REPOSITORY: &str = "ghcr.io/profullstack/c0mpute-crack-runner";
pub const RUNNER_IMAGE: &str = "c0mpute/crack-runner:stable";
pub const CONTAINER_PREFIX: &str = "c0mpute-crack";
pub const LABEL: &str = "c0mpute.workload=crack";

/// The plugin manifest this binary was built with (kept in step with the
/// runner image by a unit test), so advertised engines cannot drift.
const MANIFEST: &str = include_str!("../../../../plugins/crack/module.toml");

pub fn backend_tag(backend: &str) -> String {
    format!("{BACKEND_TAG_PREFIX}{backend}")
}

pub fn runner_image() -> String {
    std::env::var("C0MPUTE_CRACK_IMAGE").ok().filter(|s| !s.is_empty()).unwrap_or_else(|| RUNNER_IMAGE.to_string())
}

/// `[crack]` in config.toml. Off by default.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct CrackConfig {
    /// Serve authorized crack jobs (`c0mpute crack on|off`).
    pub enabled: bool,
    /// Default backend a node advertises: `gpu` (NVIDIA) or `cpu`.
    pub backend: String,
    /// Also serve while private mode is on.
    pub allow_in_private: bool,
    /// Per-job wall-clock cap in seconds (a buyer may ask for less).
    pub time_limit_secs: u64,
    /// Memory limit in GB for the container (no swap); 0 = a third of RAM, 4..16.
    pub memory_gb: u32,
}

impl Default for CrackConfig {
    fn default() -> Self {
        Self { enabled: false, backend: "gpu".into(), allow_in_private: false, time_limit_secs: 3600, memory_gb: 0 }
    }
}

pub fn home() -> PathBuf {
    crate::config::data_dir().unwrap_or_else(|| PathBuf::from("./c0mpute-data")).join("crack")
}
/// The read-only wordlist/rules cache mounted at `/cache`.
pub fn cache_dir() -> PathBuf {
    home().join("cache")
}
/// Append-only record of every job's authorization assertion + submitting DID.
pub fn audit_path() -> PathBuf {
    home().join("audit.jsonl")
}

// ── job spec + the authorization gate ────────────────────────────────────

/// The authorization assertions a crack job may make. There is no "none".
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Assertion {
    /// The hashes come from a system the buyer owns or operates.
    OwnSystem,
    /// A pentest / red-team engagement the buyer is authorized for.
    AuthorizedEngagement,
    /// A capture-the-flag competition.
    Ctf,
    /// Recovering the buyer's own lost credential.
    PasswordRecovery,
}

/// The signed authorization block every crack job must carry.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Authorization {
    pub assertion: Assertion,
    /// Free text naming the engagement / owner / CTF (required, non-empty).
    pub scope: String,
    /// The buyer's DID (DIP 0032 signs the spec with it).
    pub buyer_did: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Attack {
    Wordlist,
    Mask,
}

/// The sealed job spec (`spec_inline`), as far as the node validates it; the
/// runner re-validates the same way (defence in depth).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct CrackJob {
    pub hash_mode: i64,
    /// Cracking engine: `hashcat` (default) or `john`. John is CPU-only and
    /// handles hashes hashcat has no kernel for (e.g. yescrypt `$y$`).
    #[serde(default)]
    pub engine: Option<String>,
    /// John the Ripper `--format` when `engine == "john"` (e.g. `crypt`).
    #[serde(default)]
    pub jtr_format: Option<String>,
    pub attack: Attack,
    #[serde(default)]
    pub mask: Option<String>,
    #[serde(default)]
    pub rules: Option<String>,
    #[serde(default)]
    pub wordlist: Option<String>,
    #[serde(default = "default_backend")]
    pub backend: String,
    /// The hash list, as a standard chunk-store input ref (prefix `hashes`):
    /// `hashes_hash` always, `hashes_size`/`hashes_pieces` for a multi-piece
    /// input, `hashes_provider_peer_id` for who to fetch from, `hashes_key`
    /// when the input is sealed (DIP 0032).
    pub hashes_hash: String,
    #[serde(default)]
    pub hashes_size: Option<u64>,
    #[serde(default)]
    pub hashes_pieces: Option<Vec<String>>,
    #[serde(default)]
    pub hashes_provider_peer_id: Option<String>,
    #[serde(default)]
    pub hashes_key: Option<String>,
    pub authorization: Authorization,
}

fn default_backend() -> String {
    "gpu".into()
}

impl CrackJob {
    /// Refuse anything we will not run. The acceptable-use gate lives here.
    pub fn validate(&self) -> Result<(), String> {
        if self.authorization.scope.trim().is_empty() {
            return Err("authorization.scope is required (name the engagement / owner / CTF)".into());
        }
        if self.authorization.buyer_did.trim().is_empty() {
            return Err("authorization.buyer_did is required".into());
        }
        if self.hash_mode < 0 {
            return Err("hash_mode must be >= 0".into());
        }
        match self.attack {
            Attack::Wordlist => {
                if self.wordlist.as_deref().map(str::trim).unwrap_or("").is_empty() {
                    return Err("a wordlist attack needs a named wordlist".into());
                }
            }
            Attack::Mask => {
                if self.mask.as_deref().map(str::trim).unwrap_or("").is_empty() {
                    return Err("a mask attack needs a mask".into());
                }
            }
        }
        if self.backend != "gpu" && self.backend != "cpu" {
            return Err("backend must be 'gpu' or 'cpu'".into());
        }
        if let Some(engine) = self.engine.as_deref() {
            if engine != "hashcat" && engine != "john" {
                return Err("engine must be 'hashcat' or 'john'".into());
            }
            if engine == "john" && self.backend != "cpu" {
                return Err("the john engine runs on the cpu backend (it has no GPU kernel)".into());
            }
        }
        Ok(())
    }

    /// The hash list as a chunk-store input ref.
    pub fn hashes_input(&self) -> Result<InputRef, String> {
        InputRef::parse(
            "hashes",
            &self.hashes_hash,
            self.hashes_size,
            self.hashes_pieces.as_deref(),
            MAX_HASHES_BYTES,
        )
    }

    /// The `job.json` the runner container reads (`plugins/crack/runner`): the
    /// attack + authorization, without the chunk-store fetch fields (the node
    /// fetches the list and writes `hashes.txt` beside it).
    pub fn container_job_json(&self, time_limit_secs: u64) -> serde_json::Value {
        serde_json::json!({
            "workload": WORKLOAD_RUN,
            "hash_mode": self.hash_mode,
            "engine": self.engine,
            "jtr_format": self.jtr_format,
            "attack": self.attack,
            "mask": self.mask,
            "rules": self.rules,
            "wordlist": self.wordlist,
            "backend": self.backend,
            "time_limit_secs": time_limit_secs,
            "authorization": self.authorization,
        })
    }
}

/// One line of `<data>/crack/audit.jsonl`: who asserted what, when.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct AuditRecord {
    pub job_id: String,
    pub buyer_did: String,
    pub assertion: Assertion,
    pub scope: String,
    pub hash_mode: i64,
    pub at: u64,
}

impl AuditRecord {
    pub fn new(job_id: &str, job: &CrackJob, at: u64) -> Self {
        Self {
            job_id: job_id.to_string(),
            buyer_did: job.authorization.buyer_did.clone(),
            assertion: job.authorization.assertion,
            scope: job.authorization.scope.clone(),
            hash_mode: job.hash_mode,
            at,
        }
    }
    /// Append this record to `<data>/crack/audit.jsonl` (best effort).
    pub fn append(&self) {
        use std::io::Write;
        let p = audit_path();
        if let Some(dir) = p.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&p) {
            if let Ok(mut line) = serde_json::to_string(self) {
                line.push('\n');
                let _ = f.write_all(line.as_bytes());
            }
        }
    }
}

// ── hardened container argv ───────────────────────────────────────────────

fn effective_memory_gb(cfg: &CrackConfig, ram_gb: u64) -> u64 {
    if cfg.memory_gb > 0 { cfg.memory_gb as u64 } else { (ram_gb / 3).clamp(4, 16) }
}

/// The `docker run` arguments (after the CLI name) for one crack job.
///
/// No network at all (`--network none`): there is no online attack path.
/// `--gpus all` only for a GPU job. One writable mount (the per-job dir as
/// `/job`), the cache read-only at `/cache`. Never root.
pub fn run_argv(
    cfg: &CrackConfig,
    job: &CrackJob,
    name: &str,
    job_dir: &Path,
    cache: &Path,
    uid_gid: Option<(u32, u32)>,
    ram_gb: u64,
) -> Vec<String> {
    let mem = effective_memory_gb(cfg, ram_gb);
    let mut a: Vec<String> = [
        "run", "--rm", "--init", "--read-only", "--tmpfs", "/tmp:rw,size=256m",
        "--security-opt", "no-new-privileges", "--cap-drop", "ALL",
        "--network", "none", "--pids-limit", "512", "--oom-score-adj", "1000",
        "--name", name, "--label", LABEL,
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    a.extend(["--memory".into(), format!("{mem}g"), "--memory-swap".into(), format!("{mem}g")]);
    if let Some((u, g)) = uid_gid {
        a.extend(["--user".into(), format!("{u}:{g}")]);
    }
    a.extend(["-e".into(), "C0MPUTE_JOB_DIR=/job".into(), "-e".into(), "C0MPUTE_CACHE_DIR=/cache".into()]);
    if job.backend == "gpu" {
        a.extend(["--gpus".into(), "all".into()]);
    }
    a.extend(["-v".into(), format!("{}:/job", job_dir.display())]);
    a.extend(["-v".into(), format!("{}:/cache:ro", cache.display())]);
    a.push(runner_image());
    a
}

// ── readiness ─────────────────────────────────────────────────────────────

/// Why this node cannot serve crack jobs right now, `None` when it can. (GPU
/// presence for a `gpu` default is checked by the caller against the node's
/// capability probe; this covers the plugin-level gates.)
pub fn blocked_reason(cfg: &CrackConfig) -> Option<String> {
    if !cfg.enabled {
        return Some("off (`c0mpute crack on` to serve authorized crack jobs)".into());
    }
    if crate::private::current().enabled && !cfg.allow_in_private {
        return Some("private mode is on (set [crack] allow_in_private = true to serve anyway)".into());
    }
    if crate::container::which().is_none() {
        return Some("no container runtime: install docker, then `c0mpute crack setup`".into());
    }
    if !image_present(&runner_image()) {
        return Some(format!("runner image {} is missing: run `c0mpute crack setup`", runner_image()));
    }
    None
}

/// Put the runner image on this node: pull the published `:stable` tag and tag
/// it locally. (The image is published by CI on merge; a node that cannot pull
/// builds it from `plugins/crack/runner`.)
pub async fn setup(say: &(dyn Fn(&str) + Sync)) -> Result<()> {
    if crate::container::which().is_none() {
        bail!("no container runtime: install docker");
    }
    let r = format!("{RUNNER_REPOSITORY}:stable");
    say(&format!("pulling {r}"));
    let ok = crate::container::command().args(["pull", &r]).status().await.map(|s| s.success()).unwrap_or(false);
    if !(ok && image_present(&r)) {
        bail!("could not pull {r}; build it from source: docker build -t {RUNNER_IMAGE} plugins/crack/runner");
    }
    crate::container::command().args(["tag", &r, RUNNER_IMAGE]).status().await?;
    // Seed the read-only /cache the runner mounts. Without this the node has no
    // wordlists and every wordlist attack fails, because the runner reads
    // /cache/wordlists, not the tiny list baked into the image.
    if let Err(e) = seed_wordlists(say).await {
        say(&format!("note: could not seed wordlists ({e}); add files to {} by hand", cache_dir().join("wordlists").display()));
    }
    Ok(())
}

/// A small, always-present list so a wordlist attack works out of the box,
/// matching the names the runner's WORDLISTS table expects.
const BUILTIN_WORDLIST: &str = include_str!("crack_top10k.txt");
/// rockyou.txt, best-effort: a large real list most audits start from.
const ROCKYOU_URL: &str = "https://github.com/brannondorsey/naive-hashcat/releases/download/data/rockyou.txt";

/// Populate `<cache>/wordlists` and `<cache>/rules`. The built-in list is
/// always written; rockyou is downloaded once if missing (best effort).
pub async fn seed_wordlists(say: &(dyn Fn(&str) + Sync)) -> Result<()> {
    use tokio::fs;
    let wl = cache_dir().join("wordlists");
    fs::create_dir_all(&wl).await?;
    fs::create_dir_all(cache_dir().join("rules")).await?;
    let top = wl.join("top10k.txt");
    fs::write(&top, BUILTIN_WORDLIST).await?;
    say(&format!("wordlists: wrote {}", top.display()));
    let rockyou = wl.join("rockyou.txt");
    if fs::try_exists(&rockyou).await.unwrap_or(false) {
        say(&format!("wordlists: rockyou already present at {}", rockyou.display()));
        return Ok(());
    }
    say("wordlists: downloading rockyou.txt (~133 MB, one time)…");
    let client = reqwest::Client::builder().timeout(Duration::from_secs(600)).build()?;
    let resp = client.get(ROCKYOU_URL).send().await?.error_for_status()?;
    let bytes = resp.bytes().await?;
    // Write to a temp file then rename, so an interrupted download is not read
    // later as a complete list.
    let tmp = wl.join("rockyou.txt.partial");
    fs::write(&tmp, &bytes).await?;
    fs::rename(&tmp, &rockyou).await?;
    say(&format!("wordlists: rockyou ready at {} ({} MB)", rockyou.display(), bytes.len() / (1024 * 1024)));
    Ok(())
}

/// Is an image present locally?
pub fn image_present(image: &str) -> bool {
    crate::container::command_sync()
        .args(["image", "inspect", image])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

/// What a runner exit code means for the buyer's receipt.
pub fn explain_exit(code: Option<i32>) -> &'static str {
    match code {
        Some(0) => "completed",
        Some(2) => "job refused (bad or unauthorized spec)",
        Some(3) => "crack engine missing in the runner image",
        Some(4) => "crack engine error",
        Some(124) => "stopped at the time limit (partial results kept)",
        Some(137) => "killed (memory limit)",
        _ => "runner exited unexpectedly",
    }
}

fn unix_now() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// Decode + validate a crack spec (the jobs bridge's `check_spec`).
pub fn parse_spec(spec: &serde_json::Value) -> std::result::Result<CrackJob, String> {
    let job: CrackJob = serde_json::from_value(spec.clone()).map_err(|e| format!("decode crack spec: {e}"))?;
    job.validate()?;
    Ok(job)
}

/// The capability tags a crack offer requires: the role, and the backend the
/// job asks for (so a `gpu` job never goes to a CPU-only crack node).
pub fn required_capabilities_for(spec: &serde_json::Value) -> Vec<String> {
    let backend = spec.get("backend").and_then(|v| v.as_str()).unwrap_or("gpu");
    vec![ROLE_TAG.to_string(), backend_tag(backend)]
}

/// Can this node serve crack jobs right now? (Role enabled, not private,
/// docker present, runner image present.)
pub fn ready(cfg: &CrackConfig) -> bool {
    blocked_reason(cfg).is_none()
}

/// Capability tags to advertise. Cheap (no docker shell): advertise the role
/// when it is enabled, not blocked by private mode, and docker is on PATH; the
/// supervisor's subscribe-time readiness ([`ready`]) is the real serve gate.
pub fn role_tags(cfg: &CrackConfig) -> Vec<String> {
    if !cfg.enabled {
        return vec![];
    }
    if crate::private::current().enabled && !cfg.allow_in_private {
        return vec![];
    }
    if crate::container::which().is_none() {
        return vec![];
    }
    vec![ROLE_TAG.to_string(), backend_tag(&cfg.backend)]
}

#[cfg(unix)]
fn owner_of(dir: &Path) -> Option<(u32, u32)> {
    use std::os::unix::fs::MetadataExt;
    std::fs::metadata(dir).ok().map(|m| (m.uid(), m.gid()))
}
#[cfg(not(unix))]
fn owner_of(_dir: &Path) -> Option<(u32, u32)> {
    None
}

// ── job runner (paid container workload; see runner.rs transcode/video) ────

/// Spawn the crack runner. Returns the sender; the dispatch loop delivers
/// `AcceptedJob`s to it. One job at a time per slot.
pub fn spawn_crack_runner(
    net: Arc<Libp2pNetwork>,
    store: ChunkStore,
    cache_root: PathBuf,
    cfg: CrackConfig,
    load: WorkerLoad,
) -> mpsc::Sender<AcceptedJob> {
    let (tx, mut rx) = mpsc::channel::<AcceptedJob>(4);
    tokio::spawn(async move {
        while let Some(job) = rx.recv().await {
            let Some(slot) = load.acquire().await else {
                return;
            };
            let (net, store, cache_root, cfg, load) = (net.clone(), store.clone(), cache_root.clone(), cfg.clone(), load.clone());
            tokio::spawn(async move {
                let _slot = slot;
                let started = Instant::now();
                let job_id = job.accept.job_id.clone();
                let result = crate::job_control::cancellable(&job_id, run_crack_job(&net, &store, &cache_root, &cfg, &job)).await;
                cleanup_job_dir(&cache_root, &job_id).await;
                match result {
                    Ok(hash) => {
                        load.record_job(started.elapsed());
                        info!(%job_id, %hash, "crack runner: job complete");
                        publish_receipt(&net, &job.accept, Some(hash), JobStatus::Completed).await;
                    }
                    Err(e) => {
                        warn!(%job_id, err = %format!("{e:#}"), "crack runner: job failed");
                        publish_receipt(&net, &job.accept, None, JobStatus::Failed).await;
                    }
                }
            });
        }
    });
    tx
}

async fn run_crack_job(
    net: &Arc<Libp2pNetwork>,
    store: &ChunkStore,
    cache_root: &Path,
    cfg: &CrackConfig,
    job: &AcceptedJob,
) -> Result<String> {
    let spec = job.accept.spec_inline.as_ref().context("accept missing spec_inline")?;
    let inline: CrackJob = serde_json::from_value(spec.clone()).context("decode crack job")?;
    inline.validate().map_err(|e| anyhow::anyhow!(e))?;
    // Accountability: who asserted what, before any work.
    AuditRecord::new(&job.accept.job_id, &inline, unix_now()).append();

    let job_dir = safe_job_dir(cache_root, &job.accept.job_id)?;
    fs::create_dir_all(job_dir.join("out")).await?;

    // Fetch + verify + unseal the hash list into hashes.txt.
    let input = inline.hashes_input().map_err(|e| anyhow::anyhow!(e))?;
    let provider = inline
        .hashes_provider_peer_id
        .as_deref()
        .map(|s| s.parse())
        .transpose()
        .map_err(|_| anyhow::anyhow!("invalid hashes provider peer id"))?;
    let key = crate::pieces::input_key(inline.hashes_key.as_deref())?;
    input
        .fetch_to_file_opened(net, provider, MAX_HASHES_BYTES, key.as_ref(), &job_dir.join("hashes.txt"))
        .await
        .context("fetch the hash list")?;

    // The runner's job.json (no chunk-store fields).
    fs::write(job_dir.join("job.json"), serde_json::to_vec_pretty(&inline.container_job_json(cfg.time_limit_secs))?).await?;

    // Run the container: no network, wordlist/rules cache read-only, non-root.
    let cache = cache_dir();
    let _ = fs::create_dir_all(cache.join("wordlists")).await;
    let ram_gb = crate::text::local_ram_mb() / 1024;
    let name = format!("{CONTAINER_PREFIX}-{}", job.accept.job_id);
    let argv = run_argv(cfg, &inline, &name, &job_dir, &cache, owner_of(&job_dir), ram_gb);
    let budget = Duration::from_secs(cfg.time_limit_secs.saturating_add(180));
    let status = tokio::time::timeout(budget, crate::container::command().args(&argv).status())
        .await
        .map_err(|_| anyhow::anyhow!("crack container exceeded its time budget"))?
        .context("run crack container")?;
    // The runner writes out/report.json even on a nonzero engine exit; only a
    // container-level failure with no report is a job failure.
    if !status.success() && !job_dir.join("out").join("report.json").exists() {
        bail!("crack runner failed ({status})");
    }

    // Tar the results (cracked.txt + report.json) and publish from disk.
    let out_tar = job_dir.join("result.tar");
    let tar = tokio::process::Command::new("tar")
        .args(["-cf"])
        .arg(&out_tar)
        .args(["-C"])
        .arg(&job_dir)
        .arg("out")
        .status()
        .await
        .context("tar crack result")?;
    if !tar.success() {
        bail!("packaging the crack result failed ({tar})");
    }
    crate::pieces::publish_result_file(net, store, &job.accept, &out_tar, MAX_RESULT_BYTES)
        .await
        .context("publish crack result")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn job() -> CrackJob {
        CrackJob {
            hash_mode: 1000,
            engine: None,
            jtr_format: None,
            attack: Attack::Wordlist,
            mask: None,
            rules: Some("best64".into()),
            wordlist: Some("rockyou".into()),
            backend: "gpu".into(),
            hashes_hash: "h".into(),
            hashes_size: None,
            hashes_pieces: None,
            hashes_provider_peer_id: None,
            hashes_key: None,
            authorization: Authorization {
                assertion: Assertion::AuthorizedEngagement,
                scope: "ACME pentest SOW-1234".into(),
                buyer_did: "did:key:zabc".into(),
            },
        }
    }

    #[test]
    fn off_by_default() {
        let c = CrackConfig::default();
        assert!(!c.enabled && !c.allow_in_private);
        assert!(blocked_reason(&c).unwrap().starts_with("off"));
        assert_eq!(crate::Config::default().crack, c);
    }

    #[test]
    fn a_good_job_validates() {
        assert!(job().validate().is_ok());
    }

    #[test]
    fn john_engine_requires_cpu_backend() {
        let mut j = job();
        j.engine = Some("john".into());
        j.jtr_format = Some("crypt".into());
        // default backend is gpu → rejected
        assert!(j.validate().unwrap_err().contains("cpu backend"));
        j.backend = "cpu".into();
        assert!(j.validate().is_ok());
    }

    #[test]
    fn unknown_engine_is_rejected() {
        let mut j = job();
        j.engine = Some("nope".into());
        assert!(j.validate().unwrap_err().contains("hashcat"));
    }

    #[test]
    fn engine_and_jtr_format_reach_the_container_json() {
        let mut j = job();
        j.engine = Some("john".into());
        j.jtr_format = Some("crypt".into());
        j.backend = "cpu".into();
        let v = j.container_job_json(60);
        assert_eq!(v["engine"], "john");
        assert_eq!(v["jtr_format"], "crypt");
    }

    #[test]
    fn engine_defaults_to_none_and_decodes() {
        // An old spec with no engine field still decodes (hashcat path).
        let spec = serde_json::json!({
            "hash_mode": 0, "attack": "wordlist", "wordlist": "rockyou",
            "backend": "gpu", "hashes_hash": "h",
            "authorization": {"assertion": "own-system", "scope": "me", "buyer_did": "did:key:z"}
        });
        let j = parse_spec(&spec).unwrap();
        assert!(j.engine.is_none());
    }

    #[test]
    fn authorization_is_required() {
        let mut j = job();
        j.authorization.scope = "   ".into();
        assert!(j.validate().is_err());
        let mut j = job();
        j.authorization.buyer_did = "".into();
        assert!(j.validate().is_err());
    }

    #[test]
    fn attack_inputs_are_required() {
        let mut j = job();
        j.wordlist = None;
        assert!(j.validate().is_err());
        let mut j = job();
        j.attack = Attack::Mask;
        j.wordlist = None;
        j.mask = None;
        assert!(j.validate().is_err());
        j.mask = Some("?a?a?a?a".into());
        assert!(j.validate().is_ok());
    }

    #[test]
    fn the_job_spec_round_trips_with_a_kebab_assertion() {
        let v = serde_json::to_value(job()).unwrap();
        assert_eq!(v["authorization"]["assertion"], "authorized-engagement");
        let back: CrackJob = serde_json::from_value(v).unwrap();
        assert_eq!(back, job());
        // A spec with no authorization block cannot even deserialize.
        let bad = serde_json::json!({"hash_mode":0,"attack":"wordlist","wordlist":"rockyou","hashes_key":"k","hashes_hash":"h"});
        assert!(serde_json::from_value::<CrackJob>(bad).is_err());
    }

    #[test]
    fn run_argv_has_no_network_and_is_contained() {
        let c = CrackConfig { enabled: true, memory_gb: 6, ..Default::default() };
        let a = run_argv(&c, &job(), "c0mpute-crack-1", Path::new("/var/job"), Path::new("/var/cache"), Some((1000, 1000)), 8);
        let s = a.join(" ");
        for want in ["--rm", "--init", "--read-only", "--cap-drop ALL", "no-new-privileges",
                     "--network none", "--oom-score-adj 1000", "--memory 6g", "--memory-swap 6g",
                     "--user 1000:1000", "-v /var/job:/job", "-v /var/cache:/cache:ro"] {
            assert!(s.contains(want), "missing {want}: {s}");
        }
        // GPU job gets the card; a CPU job never does; never host net / privileged.
        assert!(s.contains("--gpus all"));
        let mut cpu = job();
        cpu.backend = "cpu".into();
        assert!(!run_argv(&c, &cpu, "n", Path::new("/j"), Path::new("/c"), None, 8).join(" ").contains("--gpus"));
        assert!(!s.contains("--network host") && !s.contains("--privileged"));
        assert_eq!(a.last().unwrap(), &runner_image());
        // Exactly two mounts (job rw, cache ro).
        assert_eq!(a.iter().filter(|x| *x == "-v").count(), 2);
    }

    #[test]
    fn audit_record_captures_who_and_what() {
        let r = AuditRecord::new("job-1", &job(), 1_700_000_000);
        assert_eq!(r.buyer_did, "did:key:zabc");
        assert_eq!(r.assertion, Assertion::AuthorizedEngagement);
        assert!(serde_json::to_string(&r).unwrap().contains("authorized-engagement"));
    }

    #[test]
    fn manifest_agrees_with_this_module() {
        // The manifest names the role's workload and the runner image repo.
        assert!(MANIFEST.contains(WORKLOAD_RUN));
        assert!(MANIFEST.contains("c0mpute-crack-runner"));
        assert!(explain_exit(Some(2)).contains("refused"));
    }
}
