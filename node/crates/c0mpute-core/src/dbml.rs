//! `dbml` on the c0mpute network (DIP 0045): the node side.
//!
//! Every node serves the dbml.db engine by default (validate, parse, summary,
//! review, format, DBML <-> SQL, clean-room scaffold). c0mpute.com sells the
//! calls ($0.001 each, the node keeps 95%) and hands them to nodes over the
//! signed long poll `POST /api/v1/nodes/dbml` (c0mpute-cli `dbml_agent.rs`).
//!
//! The engine is one JavaScript file (`plugins/dbml/runner/dbml-runner.mjs`,
//! built from `packages/dbml-engine`), compressed into this binary. The node
//! writes it to `<data_dir>/dbml/` and keeps one runner open with the box's
//! own `node` (18+) or `bun`: JSON lines in, JSON lines out, no network, no
//! files, nothing but the job's text. Jobs are tiny and deterministic, so
//! c0mpute.com checks any node's answer by running it again.
//!
//! Opt out: `[dbml] enabled = false` in config.toml or `C0MPUTE_DBML=0`.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};

/// The engine, zstd-compressed (about 1.6 MB; 16 MB of JavaScript inside).
static RUNNER_ZST: &[u8] = include_bytes!("../../../../plugins/dbml/runner/dbml-runner.mjs.zst");

/// The engine version this binary carries; c0mpute.com sends jobs only to
/// nodes reporting the same one (its own copy checks their answers).
pub const ENGINE: &str = "1";

/// Ops a node runs (rules and syntax are static: c0mpute.com answers them).
pub const OPS: [&str; 8] = [
    "validate",
    "parse",
    "summary",
    "review",
    "format",
    "dbml-to-sql",
    "sql-to-dbml",
    "scaffold",
];

/// One schema is at most 512 KiB (the engine's own limit); a job body with
/// its options at most 1 MiB.
pub const MAX_INPUT_BYTES: usize = 512 * 1024;
pub const MAX_BODY_BYTES: usize = 1024 * 1024;
/// Longest one job may take in the runner before it is killed.
pub const JOB_TIMEOUT: Duration = Duration::from_secs(20);
/// Starting the runner loads 16 MB of JavaScript: allow it a while.
const START_TIMEOUT: Duration = Duration::from_secs(60);

/// Price (USD) per call, as published at `GET /api/v1/dbml/price`.
pub const PRICE_PER_CALL_USD: f64 = 0.001;

/// `[dbml]` in config.toml.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct DbmlConfig {
    /// Serve dbml calls for c0mpute.com. Default true; `C0MPUTE_DBML=0` also turns it off.
    #[serde(default = "default_true")]
    pub enabled: bool,
    /// The site that sells the calls. Default: the linked account's site, else c0mpute.com.
    #[serde(default)]
    pub site: Option<String>,
    /// Jobs taken per poll.
    #[serde(default = "default_max_jobs")]
    pub max_jobs: u32,
    /// A JavaScript runtime to use (path to `node` or `bun`). Default: found on PATH.
    #[serde(default)]
    pub runtime: Option<PathBuf>,
}

fn default_true() -> bool {
    true
}
fn default_max_jobs() -> u32 {
    8
}

impl Default for DbmlConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            site: None,
            max_jobs: default_max_jobs(),
            runtime: None,
        }
    }
}

impl DbmlConfig {
    /// On in config.toml and not turned off with `C0MPUTE_DBML=0`.
    pub fn enabled(&self) -> bool {
        crate::config::env_switch("C0MPUTE_DBML", self.enabled)
    }
}

/// One call, as c0mpute.com hands it out.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Job {
    pub id: String,
    pub op: String,
    #[serde(default)]
    pub body: Value,
}

/// What a node reports for one call. `ran: false` means nothing ran (never billed).
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct JobResult {
    pub id: String,
    pub ran: bool,
    pub status: u16,
    /// The engine's answer, byte for byte as the runner printed it.
    pub body_json: String,
    pub ms: u64,
    pub error: Option<String>,
}

impl JobResult {
    pub fn refused(id: &str, why: impl Into<String>) -> Self {
        Self {
            id: id.to_string(),
            ran: false,
            status: 0,
            body_json: String::new(),
            ms: 0,
            error: Some(why.into()),
        }
    }
}

/// Can this node run dbml jobs, and with what.
#[derive(Clone, Debug, Default, Serialize, PartialEq)]
pub struct Readiness {
    /// e.g. "node 24.1.0" or "bun 1.3.2".
    pub runtime: Option<String>,
    pub engine: Option<String>,
    pub reason: Option<String>,
}

impl Readiness {
    pub fn ready(&self) -> bool {
        self.reason.is_none() && self.engine.as_deref() == Some(ENGINE)
    }
}

static LAST: OnceLock<Mutex<Option<Readiness>>> = OnceLock::new();

/// The last readiness (for `c0mpute status` and the role tag).
pub fn last_readiness() -> Option<Readiness> {
    LAST.get()
        .and_then(|m| m.lock().ok())
        .and_then(|g| g.clone())
}

pub fn set_last(r: &Readiness) {
    if let Ok(mut g) = LAST.get_or_init(|| Mutex::new(None)).lock() {
        *g = Some(r.clone());
    }
}

/// A job id c0mpute.com mints: `dbml_` and 6 to 40 url-safe characters.
pub fn valid_id(id: &str) -> bool {
    id.len() >= 11
        && id.len() <= 45
        && id.starts_with("dbml_")
        && id[5..]
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// Check a job before it reaches the runner.
pub fn validate(job: &Job) -> std::result::Result<(), String> {
    if !valid_id(&job.id) {
        return Err("bad job id".into());
    }
    if !OPS.contains(&job.op.as_str()) {
        return Err(format!(
            "unknown op {:?}",
            job.op.chars().take(40).collect::<String>()
        ));
    }
    if !job.body.is_object() {
        return Err("body: a JSON object".into());
    }
    let n = serde_json::to_vec(&job.body)
        .map(|v| v.len())
        .unwrap_or(usize::MAX);
    if n > MAX_BODY_BYTES {
        return Err(format!("body: at most {MAX_BODY_BYTES} bytes"));
    }
    Ok(())
}

/// The engine as JavaScript.
pub fn runner_source() -> Result<Vec<u8>> {
    use std::io::Read;
    let mut dec = ruzstd::decoding::StreamingDecoder::new(RUNNER_ZST)
        .map_err(|e| anyhow!("dbml runner: zstd: {e}"))?;
    let mut out = Vec::with_capacity(16 * 1024 * 1024);
    dec.read_to_end(&mut out)
        .context("dbml runner: decompress")?;
    Ok(out)
}

/// Write the runner under `dir` (once per engine build) and return its path.
/// Older copies are removed.
pub fn install_runner(dir: &Path) -> Result<PathBuf> {
    let src = runner_source()?;
    let sha = hex::encode(Sha256::digest(&src));
    let name = format!("dbml-runner-{}.mjs", &sha[..16]);
    let path = dir.join(&name);
    std::fs::create_dir_all(dir).with_context(|| format!("create {}", dir.display()))?;
    let fresh = std::fs::read(&path)
        .map(|have| have == src)
        .unwrap_or(false);
    if !fresh {
        let tmp = dir.join(format!(".{name}.{}", std::process::id()));
        std::fs::write(&tmp, &src).with_context(|| format!("write {}", tmp.display()))?;
        std::fs::rename(&tmp, &path).with_context(|| format!("install {}", path.display()))?;
    }
    if let Ok(rd) = std::fs::read_dir(dir) {
        for e in rd.flatten() {
            let n = e.file_name().to_string_lossy().to_string();
            if n.starts_with("dbml-runner-") && n.ends_with(".mjs") && n != name {
                let _ = std::fs::remove_file(e.path());
            }
        }
    }
    Ok(path)
}

/// Where the runner lives: `<data_dir>/dbml`.
pub fn runner_dir() -> Option<PathBuf> {
    crate::config::data_dir().map(|d| d.join("dbml"))
}

fn on_path(bin: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path)
        .map(|d| d.join(bin))
        .find(|p| p.is_file())
}

/// `node` 18 or newer: the major version from `node --version`.
fn node_major(v: &str) -> Option<u32> {
    v.trim()
        .trim_start_matches('v')
        .split('.')
        .next()?
        .parse()
        .ok()
}

/// A JavaScript runtime: the configured one, else `node` (18+), else `bun`
/// (on PATH, in ~/.bun/bin, or managed by mise, which the installer uses).
pub fn find_runtime(cfg: &DbmlConfig) -> Option<PathBuf> {
    if let Some(p) = cfg.runtime.as_ref().filter(|p| p.is_file()) {
        return Some(p.clone());
    }
    let version = |p: &Path| -> Option<String> {
        let out = std::process::Command::new(p)
            .arg("--version")
            .stdin(Stdio::null())
            .output()
            .ok()?;
        out.status
            .success()
            .then(|| String::from_utf8_lossy(&out.stdout).trim().to_string())
    };
    if let Some(p) = on_path("node")
        && version(&p)
            .and_then(|v| node_major(&v))
            .is_some_and(|m| m >= 18)
    {
        return Some(p);
    }
    if let Some(p) = on_path("bun") {
        return Some(p);
    }
    let home = std::env::var_os("HOME").map(PathBuf::from);
    if let Some(p) = home
        .as_ref()
        .map(|h| h.join(".bun/bin/bun"))
        .filter(|p| p.is_file())
    {
        return Some(p);
    }
    let mise = on_path("mise").or_else(|| {
        home.as_ref()
            .map(|h| h.join(".local/bin/mise"))
            .filter(|p| p.is_file())
    })?;
    for tool in ["bun", "node"] {
        let out = std::process::Command::new(&mise)
            .args(["which", tool])
            .stdin(Stdio::null())
            .output()
            .ok()?;
        if out.status.success() {
            let p = PathBuf::from(String::from_utf8_lossy(&out.stdout).trim());
            if p.is_file()
                && (tool == "bun"
                    || version(&p)
                        .and_then(|v| node_major(&v))
                        .is_some_and(|m| m >= 18))
            {
                return Some(p);
            }
        }
    }
    None
}

/// One open runner process.
pub struct Runner {
    child: Child,
    stdin: ChildStdin,
    lines: Lines<BufReader<ChildStdout>>,
    pub readiness: Readiness,
}

#[derive(Deserialize)]
struct Line {
    id: Option<String>,
    status: u16,
    #[serde(default)]
    ms: u64,
    body_json: String,
}

impl Runner {
    /// Start the runner and ask it who it is.
    pub async fn start(runtime: &Path, script: &Path) -> Result<Self> {
        let mut child = Command::new(runtime)
            .arg(script)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .env_remove("NODE_OPTIONS")
            .spawn()
            .with_context(|| format!("start {}", runtime.display()))?;
        let stdin = child.stdin.take().ok_or_else(|| anyhow!("runner stdin"))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| anyhow!("runner stdout"))?;
        let mut r = Self {
            child,
            stdin,
            lines: BufReader::new(stdout).lines(),
            readiness: Readiness::default(),
        };
        let hello = r
            .roundtrip(
                &serde_json::json!({"id": "dbml_hello0", "op": "hello"}),
                START_TIMEOUT,
            )
            .await?;
        let v: Value = serde_json::from_str(&hello.body_json).context("runner hello")?;
        r.readiness = Readiness {
            runtime: v["runtime"].as_str().map(str::to_string),
            engine: v["engine"].as_str().map(str::to_string),
            reason: None,
        };
        if r.readiness.engine.as_deref() != Some(ENGINE) {
            r.readiness.reason = Some(format!(
                "the runner reports engine {:?}, this binary expects {ENGINE}",
                r.readiness.engine
            ));
        }
        Ok(r)
    }

    async fn roundtrip(&mut self, msg: &Value, timeout: Duration) -> Result<Line> {
        let mut text = serde_json::to_string(msg)?;
        text.push('\n');
        let want = msg["id"].as_str().map(str::to_string);
        let io = async {
            self.stdin.write_all(text.as_bytes()).await?;
            self.stdin.flush().await?;
            let line = self
                .lines
                .next_line()
                .await?
                .ok_or_else(|| anyhow!("the runner exited"))?;
            let l: Line = serde_json::from_str(&line).context("runner answer")?;
            if l.id != want {
                bail!("the runner answered {:?} for {:?}", l.id, want);
            }
            Ok::<_, anyhow::Error>(l)
        };
        match tokio::time::timeout(timeout, io).await {
            Ok(r) => r,
            Err(_) => {
                let _ = self.child.start_kill();
                bail!("the runner took longer than {}s", timeout.as_secs())
            }
        }
    }

    /// Run one job. An Err means the runner is gone (killed on a deadline,
    /// crashed): start a new one; the job did not run.
    pub async fn run(&mut self, job: &Job) -> Result<JobResult> {
        let l = self
            .roundtrip(
                &serde_json::json!({"id": job.id, "op": job.op, "body": job.body}),
                JOB_TIMEOUT,
            )
            .await?;
        Ok(JobResult {
            id: job.id.clone(),
            ran: true,
            status: l.status,
            body_json: l.body_json,
            ms: l.ms,
            error: None,
        })
    }

    pub fn alive(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(None))
    }
}

/// Install the runner and start it. Never fails: a node that cannot serve
/// says why in the readiness.
pub async fn prepare(cfg: &DbmlConfig) -> (Readiness, Option<Runner>) {
    let not = |why: String| {
        (
            Readiness {
                reason: Some(why),
                ..Readiness::default()
            },
            None,
        )
    };
    if !cfg.enabled() {
        return not("turned off ([dbml] enabled = false or C0MPUTE_DBML=0)".into());
    }
    let Some(dir) = runner_dir() else {
        return not("no data directory".into());
    };
    let script = match tokio::task::spawn_blocking(move || install_runner(&dir)).await {
        Ok(Ok(p)) => p,
        Ok(Err(e)) => return not(format!("{e:#}")),
        Err(e) => return not(format!("install: {e}")),
    };
    let c = cfg.clone();
    let Some(rt) = tokio::task::spawn_blocking(move || find_runtime(&c))
        .await
        .ok()
        .flatten()
    else {
        return not("no JavaScript runtime: install node 18+ or bun (`curl -fsSL https://bun.sh/install | bash`)".into());
    };
    match Runner::start(&rt, &script).await {
        Ok(r) => (r.readiness.clone(), Some(r)),
        Err(e) => not(format!(
            "the runner did not start with {}: {e:#}",
            rt.display()
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_ops_and_bodies_are_checked() {
        let job = |id: &str, op: &str, body: Value| Job {
            id: id.into(),
            op: op.into(),
            body,
        };
        let ok = serde_json::json!({"dbml": "Table t { id int [pk] }"});
        assert!(validate(&job("dbml_abcdef12", "review", ok.clone())).is_ok());
        assert!(validate(&job("exec_abcdef12", "review", ok.clone())).is_err());
        assert!(validate(&job("dbml_ab", "review", ok.clone())).is_err());
        assert!(validate(&job("dbml_abc def1", "review", ok.clone())).is_err());
        assert!(
            validate(&job("dbml_abcdef12", "rules", ok.clone())).is_err(),
            "static ops never reach a node"
        );
        assert!(validate(&job("dbml_abcdef12", "review", Value::String("x".into()))).is_err());
        let big = serde_json::json!({"dbml": "x".repeat(MAX_BODY_BYTES + 1)});
        assert!(validate(&job("dbml_abcdef12", "review", big)).is_err());
    }

    #[test]
    fn config_defaults_on_and_parses() {
        let c: DbmlConfig = toml::from_str("").unwrap();
        assert!(c.enabled && c.max_jobs == 8 && c.runtime.is_none());
        let c: DbmlConfig = toml::from_str("enabled = false\nmax_jobs = 2").unwrap();
        assert!(!c.enabled() && c.max_jobs == 2);
    }

    #[test]
    fn node_versions() {
        assert_eq!(node_major("v24.11.1"), Some(24));
        assert_eq!(node_major("v16.0.0"), Some(16));
        assert_eq!(node_major("bun"), None);
    }

    #[test]
    fn the_embedded_runner_decompresses_and_installs_once() {
        let src = runner_source().unwrap();
        assert!(src.len() > 1_000_000, "the engine bundle is in the binary");
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("dbml-runner-old.mjs"), "x").unwrap();
        let a = install_runner(dir.path()).unwrap();
        let b = install_runner(dir.path()).unwrap();
        assert_eq!(a, b);
        assert_eq!(std::fs::read(&a).unwrap(), src);
        assert!(!dir.path().join("dbml-runner-old.mjs").exists());
    }

    /// Runs the real engine when node or bun is on this machine (CI and dev boxes).
    #[tokio::test]
    async fn the_runner_answers_jobs_when_a_runtime_exists() {
        let Some(rt) = find_runtime(&DbmlConfig::default()) else {
            eprintln!("no node/bun here: skipped");
            return;
        };
        let dir = tempfile::tempdir().unwrap();
        let script = install_runner(dir.path()).unwrap();
        let mut r = Runner::start(&rt, &script).await.unwrap();
        assert!(r.readiness.ready(), "{:?}", r.readiness);
        let job = Job {
            id: "dbml_test0001".into(),
            op: "review".into(),
            body: serde_json::json!({"dbml": "Table t { id int [pk] }"}),
        };
        let res = r.run(&job).await.unwrap();
        assert!(res.ran);
        assert_eq!(res.status, 200);
        let v: Value = serde_json::from_str(&res.body_json).unwrap();
        assert_eq!(v["valid"], true);
        let bad = Job {
            id: "dbml_test0002".into(),
            op: "parse".into(),
            body: serde_json::json!({"dbml": "Table x {"}),
        };
        assert_eq!(r.run(&bad).await.unwrap().status, 422);
        assert!(r.alive());
    }
}
