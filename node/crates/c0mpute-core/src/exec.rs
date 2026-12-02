//! `exec` on the c0mpute network (DIP 0040): the node side.
//!
//! c0mpute.com sells one shell command per call, paid per execution from the
//! caller's compute balance. Hosts are nodes with the opt-in `exec` role that
//! c0mpute.com lists in `C0MPUTE_EXEC_HOSTS`. Each host long-polls
//! `POST /api/v1/nodes/exec` (signed with its identity key, results inside the
//! signed state) for jobs, runs each one here with [`run`], and reports the
//! result in its next poll. c0mpute-cli `exec_agent.rs` drives that loop.
//!
//! Sandbox: one `docker create` per job, argv only (the command is the single
//! argument after `sh -c`, never through a host shell). No network unless the
//! job asks for it and this host's apps egress guard is in, every capability
//! dropped, no-new-privileges, read-only root with tmpfs `/tmp` and `/work`,
//! pids/CPU/memory limits, no mounts, no published ports. stdin is piped in,
//! stdout and stderr are read separately up to a cap, and the deadline kills
//! and removes the container.

use std::collections::BTreeMap;
use std::process::Stdio;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};

pub const LABEL: &str = "c0mpute.exec";
/// Container name prefix (`c0exec-<job id>`).
pub const NAME_PREFIX: &str = "c0exec-";

pub const MAX_CMD_BYTES: usize = 64 * 1024;
pub const MAX_STDIN_BYTES: usize = 1024 * 1024;
pub const MAX_ENV: usize = 32;
pub const MAX_ENV_VALUE_BYTES: usize = 4 * 1024;
pub const MAX_ENV_KEY_BYTES: usize = 256;
pub const MIN_TIMEOUT_SECS: u64 = 1;
pub const MAX_TIMEOUT_SECS: u64 = 600;
pub const DEFAULT_TIMEOUT_SECS: u64 = 60;
/// stdout kept per job; the rest is drained and flagged.
pub const STDOUT_CAP: usize = 1024 * 1024;
/// stderr kept per job.
pub const STDERR_CAP: usize = 256 * 1024;
/// Exit code reported for a job the deadline killed.
pub const TIMEOUT_EXIT: i64 = 137;

/// Prices (USD), as published at `GET /api/v1/exec/price`.
pub const PRICE_PER_EXEC_USD: f64 = 0.001;
pub const PRICE_PER_SECOND_USD: f64 = 0.0001;
pub const DEFAULT_MAX_USD: f64 = 0.01;
pub const MAX_MAX_USD: f64 = 5.0;

/// The images an exec job may name, digest-pinned multi-arch indexes (both
/// sides know this list; DIP 0040).
pub const IMAGES: [(&str, &str); 4] = [
    (
        "alpine",
        "alpine:3.20@sha256:d9e853e87e55526f6b2917df91a2115c36dd7c696a35be12163d44e6e2a4b6bc",
    ),
    (
        "python",
        "python:3.12-alpine@sha256:c5ba3deef00c7758561a0f03c26f44f10589263d40e732b8748e0d1f38f6dd89",
    ),
    (
        "node",
        "node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a",
    ),
    (
        "debian",
        "debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e",
    ),
];

/// The default image (`alpine`), also what `c0mpute run` uses without `--image`.
pub const DEFAULT_IMAGE: &str = IMAGES[0].1;

/// Resolve an image a job names: a table name (`alpine`), a table ref
/// exactly, or any `<repo>[:tag]@sha256:<digest>` whose digest is in the
/// table. Anything else is refused.
pub fn resolve_image(name: &str) -> Option<(&'static str, &'static str)> {
    let n = name.trim();
    IMAGES.iter().copied().find(|(short, full)| {
        n == *short
            || n == *full
            || n.split_once("@sha256:")
                .is_some_and(|(_, d)| full.ends_with(&format!("@sha256:{d}")) && d.len() == 64)
    })
}

/// `[exec]`: the opt-in host side of exec (DIP 0040).
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct ExecConfig {
    /// The site that sells exec (default: the linked account's site, else c0mpute.com).
    pub site: Option<String>,
    /// Jobs running here at once.
    pub max_jobs: u32,
}

impl Default for ExecConfig {
    fn default() -> Self {
        Self {
            site: None,
            max_jobs: 2,
        }
    }
}

/// `[shell]`: owner commands (`/connect shell` in the c0mpute.com chat). Off
/// unless set: with `owner_exec = true` this node runs the `$(cmd)` its OWN
/// account types in chat, with `sh -c` as the worker's user (not in a sandbox),
/// in `dir`, at most [`OWNER_MAX_TIMEOUT_SECS`]. c0mpute.com hands such a job
/// only to the one node it was pinned to, and only when that node is linked
/// (verified) to the account that typed it. Each command is logged here.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct ShellConfig {
    pub owner_exec: bool,
    /// Working directory (default: the worker's home).
    pub dir: Option<String>,
}

/// An owner command runs at most this long.
pub const OWNER_MAX_TIMEOUT_SECS: u64 = 60;

fn default_timeout() -> u64 {
    DEFAULT_TIMEOUT_SECS
}

/// One job as c0mpute.com hands it out (`jobs[]` in the poll answer).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Job {
    pub id: String,
    pub cmd: String,
    /// One of [`IMAGES`]' full pinned refs, exactly.
    pub image: String,
    #[serde(default)]
    pub stdin: String,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    #[serde(default = "default_timeout")]
    pub timeout_secs: u64,
    /// Informational: the sandbox always runs 1 CPU.
    #[serde(default)]
    pub cpus: Option<f64>,
    /// Informational: the sandbox always runs 512 MiB.
    #[serde(default)]
    pub memory_mb: Option<u64>,
    #[serde(default)]
    pub network: bool,
    /// An owner command (`[shell] owner_exec`): run here with `sh -c`, not in a container.
    #[serde(default)]
    pub owner: bool,
}

/// One result as the host reports it (`results[]` in the poll state).
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct ExecResult {
    pub id: String,
    /// The container started: the result is billable (also a non-zero exit
    /// or a timeout). False means nothing ran.
    pub started: bool,
    pub exit_code: Option<i64>,
    pub stdout: String,
    pub stderr: String,
    pub stdout_truncated: bool,
    pub stderr_truncated: bool,
    pub duration_ms: u64,
    pub timed_out: bool,
    pub oom_killed: bool,
    pub error: Option<String>,
}

impl ExecResult {
    /// Nothing ran (not billable).
    pub fn refused(id: &str, error: impl Into<String>) -> Self {
        Self {
            id: id.to_string(),
            error: Some(error.into()),
            ..Default::default()
        }
    }
}

/// `exec_[A-Za-z0-9_-]{6,40}`.
pub fn valid_id(id: &str) -> bool {
    id.strip_prefix("exec_").is_some_and(|rest| {
        (6..=40).contains(&rest.len())
            && rest
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    })
}

/// `[A-Za-z_][A-Za-z0-9_]*`, at most 256 bytes.
pub fn valid_env_key(k: &str) -> bool {
    let mut b = k.bytes();
    k.len() <= MAX_ENV_KEY_BYTES
        && b.next()
            .is_some_and(|c| c.is_ascii_alphabetic() || c == b'_')
        && b.all(|c| c.is_ascii_alphanumeric() || c == b'_')
}

/// Check a job against DIP 0040's limits. Ok: the image ref to run.
pub fn validate(job: &Job) -> Result<&'static str, String> {
    if !valid_id(&job.id) {
        return Err("bad exec id".into());
    }
    if job.cmd.trim().is_empty() {
        return Err("empty command".into());
    }
    if job.cmd.len() > MAX_CMD_BYTES {
        return Err(format!("command is over {} KiB", MAX_CMD_BYTES / 1024));
    }
    if job.cmd.contains('\0') {
        return Err("command contains a NUL byte".into());
    }
    if job.stdin.len() > MAX_STDIN_BYTES {
        return Err(format!(
            "stdin is over {} MiB",
            MAX_STDIN_BYTES / (1024 * 1024)
        ));
    }
    if job.env.len() > MAX_ENV {
        return Err(format!("at most {MAX_ENV} environment variables"));
    }
    for (k, v) in &job.env {
        if !valid_env_key(k) {
            return Err(format!("bad environment variable name {k:?}"));
        }
        if v.len() > MAX_ENV_VALUE_BYTES {
            return Err(format!(
                "environment variable {k} is over {} KiB",
                MAX_ENV_VALUE_BYTES / 1024
            ));
        }
        if v.contains('\0') {
            return Err(format!("environment variable {k} contains a NUL byte"));
        }
    }
    if !(MIN_TIMEOUT_SECS..=MAX_TIMEOUT_SECS).contains(&job.timeout_secs) {
        return Err(format!(
            "timeout must be {MIN_TIMEOUT_SECS}-{MAX_TIMEOUT_SECS} s"
        ));
    }
    // c0mpute.com sends the full pinned ref; nothing else runs here.
    IMAGES
        .iter()
        .map(|(_, full)| *full)
        .find(|full| *full == job.image)
        .ok_or_else(|| {
            format!(
                "image {:?} is not offered (alpine, python, node, debian)",
                job.image
            )
        })
}

pub fn container_name(id: &str) -> String {
    format!("{NAME_PREFIX}{id}")
}

/// `docker create` argv (without `docker`) for one validated job. Every value
/// is its own argument; the command is the one argument after `sh -c`.
/// `network_name`: the guarded bridge for a network job, None for `--network none`.
pub fn create_argv(job: &Job, network_name: Option<&str>) -> Vec<String> {
    let image = IMAGES
        .iter()
        .map(|(_, f)| *f)
        .find(|f| *f == job.image)
        .unwrap_or(DEFAULT_IMAGE);
    let mut a: Vec<String> = vec!["create".into(), "--name".into(), container_name(&job.id)];
    let net = if job.network {
        network_name.unwrap_or("none")
    } else {
        "none"
    };
    for (flag, v) in [
        ("--network", net.to_string()),
        ("--cap-drop", "ALL".into()),
        ("--security-opt", "no-new-privileges".into()),
        ("--read-only", String::new()),
        ("--tmpfs", "/tmp:rw,size=64m".into()),
        ("--tmpfs", "/work:rw,size=256m,exec".into()),
        ("-w", "/work".into()),
        ("-e", "HOME=/work".into()),
        ("--pids-limit", "256".into()),
        ("--cpus", "1".into()),
        ("--memory", "512m".into()),
        ("--memory-swap", "512m".into()),
        ("-i", String::new()),
        // Output comes over the attach stream; keep nothing on the host's disk.
        ("--log-driver", "none".into()),
        ("--restart", "no".into()),
        ("--label", format!("{LABEL}=1")),
        ("--label", format!("{LABEL}.id={}", job.id)),
        // The images' own entrypoints (node's docker-entrypoint.sh) stay out of it.
        ("--entrypoint", String::new()),
    ] {
        a.push(flag.into());
        if !v.is_empty() || flag == "--entrypoint" {
            a.push(v);
        }
    }
    for (k, v) in &job.env {
        a.push(format!("--env={k}={v}"));
    }
    a.push(image.into());
    a.push("sh".into());
    a.push("-c".into());
    a.push(job.cmd.clone());
    a
}

/// Read `r` to the end, keeping the first `cap` bytes. True: more was dropped.
pub async fn read_capped<R: AsyncRead + Unpin>(mut r: R, cap: usize) -> (Vec<u8>, bool) {
    let mut keep = Vec::new();
    let mut truncated = false;
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        match r.read(&mut buf).await {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                let room = cap.saturating_sub(keep.len());
                if n > room {
                    truncated = true;
                }
                keep.extend_from_slice(&buf[..n.min(room)]);
            }
        }
    }
    (keep, truncated)
}

async fn docker(args: &[String], timeout: Duration) -> Result<String, String> {
    let out = tokio::time::timeout(
        timeout,
        crate::container::command()
            .args(args)
            .stdin(Stdio::null())
            .kill_on_drop(true)
            .output(),
    )
    .await
    .map_err(|_| {
        format!(
            "docker {} timed out",
            args.first().map(String::as_str).unwrap_or("")
        )
    })?
    .map_err(|e| format!("run docker: {e}"))?;
    if !out.status.success() {
        return Err(format!(
            "docker {}: {}",
            args.first().map(String::as_str).unwrap_or(""),
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

fn sv(a: &[&str]) -> Vec<String> {
    a.iter().map(|s| s.to_string()).collect()
}

async fn remove(name: &str) {
    let _ = docker(&sv(&["rm", "-f", name]), Duration::from_secs(60)).await;
}

/// The container's state after it stopped: exit code, OOM-killed, whether it
/// ever started, and the daemon's error.
async fn inspect(name: &str) -> Option<(i64, bool, bool, String)> {
    let s = docker(
        &sv(&[
            "inspect",
            "-f",
            "{{.State.ExitCode}}|{{.State.OOMKilled}}|{{.State.StartedAt}}|{{.State.Error}}",
            name,
        ]),
        Duration::from_secs(30),
    )
    .await
    .ok()?;
    let mut p = s.splitn(4, '|');
    let code = p.next()?.trim().parse().ok()?;
    let oom = p.next()? == "true";
    let started = !p.next()?.starts_with("0001-01-01");
    Some((
        code,
        oom,
        started,
        p.next().unwrap_or("").trim().to_string(),
    ))
}

/// Run one job. `network_ok`: this host's egress guard is in, so a job may
/// have the guarded apps bridge. Always removes its container.
/// Run an owner command on this machine: `sh -c` as the worker's user in
/// `dir`, stdin piped, stdout/stderr capped, its own process group killed at
/// the deadline (a child holding the pipes cannot keep it alive). Logged.
pub async fn run_owner(job: &Job, dir: &std::path::Path) -> ExecResult {
    if job.cmd.trim().is_empty() || job.cmd.len() > MAX_CMD_BYTES || job.cmd.contains('\0') {
        return ExecResult::refused(&job.id, "bad command");
    }
    if !valid_id(&job.id) {
        return ExecResult::refused(&job.id, "bad exec id");
    }
    let timeout = Duration::from_secs(job.timeout_secs.clamp(MIN_TIMEOUT_SECS, OWNER_MAX_TIMEOUT_SECS));
    tracing::info!(id = %job.id, dir = %dir.display(), cmd = %job.cmd.chars().take(500).collect::<String>(), "exec: owner command (account's own $(cmd), [shell] owner_exec)");
    let t0 = Instant::now();
    let mut cmd = tokio::process::Command::new("sh");
    cmd.arg("-c")
        .arg(&job.cmd)
        .current_dir(dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(unix)]
    cmd.process_group(0);
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => return ExecResult::refused(&job.id, format!("could not start sh: {e}")),
    };
    let pid = child.id();
    let stdin = child.stdin.take();
    let input = job.stdin.clone().into_bytes();
    tokio::spawn(async move {
        if let Some(mut w) = stdin {
            let _ = w.write_all(&input).await;
            let _ = w.shutdown().await;
        }
    });
    let out = child.stdout.take().map(|o| tokio::spawn(read_capped(o, STDOUT_CAP)));
    let err = child.stderr.take().map(|e| tokio::spawn(read_capped(e, STDERR_CAP)));
    let (code, timed_out) = match tokio::time::timeout(timeout, child.wait()).await {
        Ok(Ok(st)) => (st.code().map(i64::from), false),
        Ok(Err(_)) => (None, false),
        Err(_) => {
            kill_group(pid);
            let _ = child.kill().await;
            (Some(TIMEOUT_EXIT), true)
        }
    };
    // The leader exited but a background child may still hold the pipes: end the group.
    kill_group(pid);
    async fn collect(h: Option<tokio::task::JoinHandle<(Vec<u8>, bool)>>) -> (String, bool) {
        let Some(h) = h else {
            return (String::new(), false);
        };
        match tokio::time::timeout(Duration::from_secs(5), h).await {
            Ok(Ok((b, t))) => (String::from_utf8_lossy(&b).into_owned(), t),
            _ => (String::new(), false),
        }
    }
    let (stdout, stdout_truncated) = collect(out).await;
    let (stderr, stderr_truncated) = collect(err).await;
    ExecResult {
        id: job.id.clone(),
        started: true,
        exit_code: code,
        stdout,
        stderr,
        stdout_truncated,
        stderr_truncated,
        duration_ms: t0.elapsed().as_millis() as u64,
        timed_out,
        oom_killed: false,
        error: timed_out.then(|| format!("timed out after {}s", timeout.as_secs())),
    }
}

#[cfg(unix)]
fn kill_group(pid: Option<u32>) {
    let Some(pgid) = pid.and_then(|p| libc::pid_t::try_from(p).ok()) else {
        return;
    };
    // pgid 0 or 1 would mean our own group or init's: never.
    if pgid <= 1 {
        return;
    }
    // SAFETY: killpg only sends a signal; the group was created for this child.
    unsafe {
        libc::killpg(pgid, libc::SIGKILL);
    }
}

#[cfg(not(unix))]
fn kill_group(_pid: Option<u32>) {}

pub async fn run(job: &Job, network_ok: bool) -> ExecResult {
    if let Err(e) = validate(job) {
        return ExecResult::refused(&job.id, e);
    }
    if job.network && !network_ok {
        return ExecResult::refused(&job.id, "network jobs are not available on this host");
    }
    let name = container_name(&job.id);
    // A leftover with this name (a repeated job id) is never reused.
    remove(&name).await;
    let net = job.network.then_some(crate::apps::runtime::APPS_NETWORK);
    if let Err(e) = docker(&create_argv(job, net), Duration::from_secs(600)).await {
        remove(&name).await;
        return ExecResult::refused(&job.id, format!("could not create the container: {e}"));
    }
    let r = attach(job, &name).await;
    remove(&name).await;
    r
}

async fn attach(job: &Job, name: &str) -> ExecResult {
    let t0 = Instant::now();
    let mut child = match crate::container::command()
        .args(["start", "-a", "-i", name])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
    {
        Ok(c) => c,
        Err(e) => {
            return ExecResult::refused(&job.id, format!("could not start the container: {e}"));
        }
    };
    let stdin = child.stdin.take();
    let input = job.stdin.clone().into_bytes();
    tokio::spawn(async move {
        if let Some(mut w) = stdin {
            // A command that never reads stdin closes the pipe: fine.
            let _ = w.write_all(&input).await;
            let _ = w.shutdown().await;
        }
    });
    let out = child
        .stdout
        .take()
        .map(|o| tokio::spawn(read_capped(o, STDOUT_CAP)));
    let err = child
        .stderr
        .take()
        .map(|e| tokio::spawn(read_capped(e, STDERR_CAP)));
    let timed_out =
        match tokio::time::timeout(Duration::from_secs(job.timeout_secs), child.wait()).await {
            Ok(_) => false,
            Err(_) => {
                // The deadline: kill and remove the container, then the attach ends.
                remove(name).await;
                if tokio::time::timeout(Duration::from_secs(30), child.wait())
                    .await
                    .is_err()
                {
                    let _ = child.kill().await;
                }
                true
            }
        };
    let duration_ms = t0.elapsed().as_millis() as u64;
    async fn collect(h: Option<tokio::task::JoinHandle<(Vec<u8>, bool)>>) -> (String, bool) {
        let Some(h) = h else {
            return (String::new(), false);
        };
        match tokio::time::timeout(Duration::from_secs(10), h).await {
            Ok(Ok((b, t))) => (String::from_utf8_lossy(&b).into_owned(), t),
            _ => (String::new(), false),
        }
    }
    let (stdout, stdout_truncated) = collect(out).await;
    let (stderr, stderr_truncated) = collect(err).await;
    let mut r = ExecResult {
        id: job.id.clone(),
        stdout,
        stderr,
        stdout_truncated,
        stderr_truncated,
        duration_ms,
        ..Default::default()
    };
    if timed_out {
        r.started = true;
        r.timed_out = true;
        r.exit_code = Some(TIMEOUT_EXIT);
        return r;
    }
    match inspect(name).await {
        Some((code, oom, true, _)) => {
            r.started = true;
            r.exit_code = Some(code);
            r.oom_killed = oom;
        }
        Some((_, _, false, daemon_err)) => {
            // Never started: nothing ran, not billable. The CLI's stderr has the daemon's words.
            let why = if daemon_err.is_empty() {
                r.stderr.trim().to_string()
            } else {
                daemon_err
            };
            return ExecResult {
                duration_ms,
                ..ExecResult::refused(
                    &job.id,
                    format!(
                        "the container did not start: {}",
                        why.chars().take(2000).collect::<String>()
                    ),
                )
            };
        }
        None => {
            return ExecResult {
                duration_ms,
                ..ExecResult::refused(&job.id, "the container's state could not be read")
            };
        }
    }
    r
}

/// Why this node can or cannot host exec jobs.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct Readiness {
    pub docker: bool,
    /// The apps egress guard is in: network jobs may run here.
    pub network: bool,
    /// Image names (from [`IMAGES`]) present here.
    pub images: Vec<String>,
    pub reason: Option<String>,
}

impl Readiness {
    pub fn ready(&self) -> bool {
        self.reason.is_none()
    }
}

/// Docker, the egress guard (for network jobs) and the pinned images (pulled
/// when missing).
pub async fn prepare() -> Readiness {
    let mut r = Readiness {
        docker: docker(
            &sv(&["info", "--format", "{{.ServerVersion}}"]),
            Duration::from_secs(20),
        )
        .await
        .is_ok(),
        ..Default::default()
    };
    if !r.docker {
        r.reason = Some("docker is not reachable".into());
        return r;
    }
    r.network = crate::apps::runtime::ensure_guarded_network().await;
    for (short, full) in IMAGES {
        let have = docker(
            &sv(&["image", "inspect", "--format", "{{.Id}}", full]),
            Duration::from_secs(20),
        )
        .await
        .is_ok();
        if have
            || docker(&sv(&["pull", "-q", full]), Duration::from_secs(1800))
                .await
                .is_ok()
        {
            r.images.push(short.to_string());
        }
    }
    if r.images.is_empty() {
        r.reason = Some("none of the exec images could be pulled".into());
    }
    r
}

/// Remove exec containers a previous run of this node left behind (call once,
/// before any job runs).
pub async fn sweep_stale() {
    if let Ok(ids) = docker(
        &sv(&["ps", "-aq", "--filter", &format!("label={LABEL}=1")]),
        Duration::from_secs(30),
    )
    .await
    {
        for id in ids.lines().filter(|l| !l.trim().is_empty()) {
            remove(id.trim()).await;
        }
    }
}

/// The timeout a call actually gets: never more than the cap pays for.
pub fn effective_timeout(timeout_secs: u64, max_usd: f64) -> u64 {
    let paid = ((max_usd - PRICE_PER_EXEC_USD) / PRICE_PER_SECOND_USD + 1e-9).floor();
    let paid = if paid.is_finite() && paid > 0.0 {
        paid as u64
    } else {
        0
    };
    timeout_secs.min(MAX_TIMEOUT_SECS).min(paid)
}

/// What a run of `secs` wall seconds costs (rounded up, at least one second).
pub fn price_usd(duration_ms: u64) -> f64 {
    let secs = duration_ms.div_ceil(1000).max(1);
    PRICE_PER_EXEC_USD + PRICE_PER_SECOND_USD * secs as f64
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn owner_defaults_to_false_in_a_job_from_c0mpute_com() {
        let j: Job = serde_json::from_value(serde_json::json!({"id": "exec_abc123", "cmd": "ls", "image": IMAGES[0].1})).unwrap();
        assert!(!j.owner, "an older c0mpute.com never makes an owner job");
        let o: Job = serde_json::from_value(serde_json::json!({"id": "exec_abc123", "cmd": "ls", "image": IMAGES[0].1, "owner": true})).unwrap();
        assert!(o.owner);
    }

    fn owner_job(cmd: &str, timeout_secs: u64) -> Job {
        Job {
            id: "exec_owner1".into(),
            cmd: cmd.into(),
            image: IMAGES[0].1.into(),
            stdin: "from stdin".into(),
            env: BTreeMap::new(),
            timeout_secs,
            cpus: None,
            memory_mb: None,
            network: false,
            owner: true,
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn run_owner_runs_here_in_its_dir() {
        let dir = std::env::temp_dir().join(format!("c0-owner-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("tiny.txt"), "a").unwrap();
        std::fs::write(dir.join("big.bin"), vec![b'a'; 5000]).unwrap();
        let r = run_owner(&owner_job("ls -Srt; cat; exit 3", 30), &dir).await;
        assert!(r.started);
        assert_eq!(r.exit_code, Some(3));
        assert_eq!(r.stdout, "tiny.txt\nbig.bin\nfrom stdin");
        assert!(!r.timed_out);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn run_owner_kills_the_whole_group_at_the_deadline() {
        // A background child holds stdout open: the deadline must still end the command.
        let t0 = Instant::now();
        let r = run_owner(&owner_job("sleep 30 & sleep 30", 1), &std::env::temp_dir()).await;
        assert!(r.timed_out);
        assert_eq!(r.exit_code, Some(TIMEOUT_EXIT));
        assert!(t0.elapsed() < Duration::from_secs(10), "took {:?}", t0.elapsed());
    }

    #[tokio::test]
    async fn run_owner_caps_its_deadline() {
        let j = owner_job("true", 600);
        let r = run_owner(&j, &std::env::temp_dir()).await;
        assert_eq!(r.exit_code, Some(0));
        assert!(OWNER_MAX_TIMEOUT_SECS < j.timeout_secs);
    }

    fn job() -> Job {
        Job {
            id: "exec_abc123".into(),
            cmd: "echo hi; uname -sm".into(),
            image: IMAGES[0].1.into(),
            stdin: String::new(),
            env: BTreeMap::new(),
            timeout_secs: 60,
            cpus: Some(1.0),
            memory_mb: Some(512),
            network: false,
            owner: false,
        }
    }

    #[test]
    fn image_table_is_pinned_and_resolves() {
        for (short, full) in IMAGES {
            let digest = full.split_once("@sha256:").unwrap().1;
            assert_eq!(digest.len(), 64, "{short}");
            assert!(digest.bytes().all(|b| b.is_ascii_hexdigit()));
            assert!(crate::container_run::valid_pinned_image(full), "{full}");
            assert_eq!(resolve_image(short).unwrap().1, full);
            assert_eq!(resolve_image(full).unwrap().1, full);
            assert_eq!(
                resolve_image(&format!("{short}@sha256:{digest}"))
                    .unwrap()
                    .1,
                full
            );
        }
        assert_eq!(DEFAULT_IMAGE, IMAGES[0].1);
        assert!(resolve_image("ubuntu").is_none());
        assert!(resolve_image("alpine:latest").is_none());
        assert!(resolve_image(&format!("alpine@sha256:{}", "0".repeat(64))).is_none());
    }

    #[test]
    fn ids() {
        assert!(valid_id("exec_abc123"));
        assert!(valid_id(&format!("exec_{}", "a".repeat(40))));
        assert!(!valid_id(&format!("exec_{}", "a".repeat(41))));
        assert!(!valid_id("exec_abc12"));
        assert!(!valid_id("rent_abc123"));
        assert!(!valid_id("exec_abc 123"));
        assert!(!valid_id("exec_abc;rm"));
    }

    #[test]
    fn validation_limits() {
        assert_eq!(validate(&job()).unwrap(), IMAGES[0].1);
        let bad = |f: &dyn Fn(&mut Job)| {
            let mut j = job();
            f(&mut j);
            validate(&j).unwrap_err()
        };
        assert!(bad(&|j| j.cmd = " ".into()).contains("empty"));
        assert!(bad(&|j| j.cmd = "x".repeat(MAX_CMD_BYTES + 1)).contains("KiB"));
        assert!(bad(&|j| j.stdin = "x".repeat(MAX_STDIN_BYTES + 1)).contains("stdin"));
        assert!(
            bad(&|j| j.env = (0..33).map(|i| (format!("K{i}"), "v".into())).collect())
                .contains("32")
        );
        assert!(
            bad(&|j| {
                j.env.insert("1BAD".into(), "v".into());
            })
            .contains("name")
        );
        assert!(
            bad(&|j| {
                j.env.insert("A-B".into(), "v".into());
            })
            .contains("name")
        );
        assert!(
            bad(&|j| {
                j.env
                    .insert("OK".into(), "v".repeat(MAX_ENV_VALUE_BYTES + 1));
            })
            .contains("KiB")
        );
        assert!(bad(&|j| j.timeout_secs = 0).contains("timeout"));
        assert!(bad(&|j| j.timeout_secs = 601).contains("timeout"));
        assert!(bad(&|j| j.image = "ubuntu".into()).contains("not offered"));
        assert!(
            bad(&|j| j.image = "alpine".into()).contains("not offered"),
            "only the full pinned ref"
        );
        assert!(bad(&|j| j.id = "nope".into()).contains("id"));
        let mut j = job();
        j.cmd = "x".repeat(MAX_CMD_BYTES);
        j.stdin = "x".repeat(MAX_STDIN_BYTES);
        j.env = (0..32)
            .map(|i| (format!("_K{i}"), "v".repeat(MAX_ENV_VALUE_BYTES)))
            .collect();
        j.timeout_secs = 600;
        assert!(validate(&j).is_ok());
    }

    #[test]
    fn create_argv_is_sandboxed_and_shell_free() {
        let mut j = job();
        j.cmd = "echo $HOME; rm -rf / && `id` 'q'".into();
        j.env.insert("FOO".into(), "bar baz;x".into());
        let a = create_argv(&j, Some("c0mpute-apps"));
        // The command is exactly one element, right after sh -c, last.
        let n = a.len();
        assert_eq!(
            &a[n - 4..],
            &[
                IMAGES[0].1.to_string(),
                "sh".into(),
                "-c".into(),
                j.cmd.clone()
            ]
        );
        assert_eq!(a.iter().filter(|x| **x == j.cmd).count(), 1);
        let has = |pair: &[&str]| {
            a.windows(pair.len())
                .any(|w| w.iter().zip(pair).all(|(x, y)| x == y))
        };
        assert_eq!(a[0], "create");
        assert!(has(&["--name", "c0exec-exec_abc123"]));
        assert!(has(&["--network", "none"]), "network off unless asked");
        assert!(has(&["--cap-drop", "ALL"]));
        assert!(has(&["--security-opt", "no-new-privileges"]));
        assert!(a.contains(&"--read-only".to_string()));
        assert!(has(&["--tmpfs", "/tmp:rw,size=64m"]));
        assert!(has(&["--tmpfs", "/work:rw,size=256m,exec"]));
        assert!(has(&["-w", "/work"]));
        assert!(has(&["-e", "HOME=/work"]));
        assert!(has(&["--pids-limit", "256"]));
        assert!(has(&["--cpus", "1"]));
        assert!(has(&["--memory", "512m"]));
        assert!(has(&["--memory-swap", "512m"]));
        assert!(a.contains(&"-i".to_string()));
        assert!(has(&["--label", "c0mpute.exec=1"]));
        assert!(has(&["--entrypoint", ""]));
        assert!(a.contains(&"--env=FOO=bar baz;x".to_string()));
        for forbidden in [
            "-v",
            "--volume",
            "--mount",
            "-p",
            "--publish",
            "--privileged",
            "--cap-add",
            "-t",
        ] {
            assert!(!a[..n - 4].contains(&forbidden.to_string()), "{forbidden}");
        }
        j.network = true;
        let a = create_argv(&j, Some("c0mpute-apps"));
        assert!(
            a.windows(2)
                .any(|w| w[0] == "--network" && w[1] == "c0mpute-apps")
        );
        // A network job without a guarded network still gets none.
        let a = create_argv(&j, None);
        assert!(a.windows(2).any(|w| w[0] == "--network" && w[1] == "none"));
        j.image = IMAGES[1].1.into();
        assert!(create_argv(&j, None).contains(&IMAGES[1].1.to_string()));
    }

    #[tokio::test]
    async fn read_capped_truncates_and_drains() {
        let data = vec![b'x'; 300_000];
        let (keep, t) = read_capped(&data[..], 1000).await;
        assert_eq!(keep.len(), 1000);
        assert!(t);
        let (keep, t) = read_capped(&data[..], 300_000).await;
        assert_eq!(keep.len(), 300_000);
        assert!(!t);
        let (keep, t) = read_capped(&b""[..], 10).await;
        assert!(keep.is_empty() && !t);
    }

    #[test]
    fn serde_matches_the_dip() {
        let j: Job = serde_json::from_value(serde_json::json!({"id":"exec_abcdef","cmd":"uname -sm","image":IMAGES[0].1,"stdin":"","env":{},"timeout_secs":60,"cpus":1,"memory_mb":512,"network":false})).unwrap();
        assert_eq!(j.cmd, "uname -sm");
        let j: Job = serde_json::from_value(
            serde_json::json!({"id":"exec_abcdef","cmd":"x","image":IMAGES[0].1}),
        )
        .unwrap();
        assert_eq!(j.timeout_secs, 60);
        let v = serde_json::to_value(ExecResult::refused("exec_abcdef", "nope")).unwrap();
        for k in [
            "id",
            "started",
            "exit_code",
            "stdout",
            "stderr",
            "stdout_truncated",
            "stderr_truncated",
            "duration_ms",
            "timed_out",
            "oom_killed",
            "error",
        ] {
            assert!(v.get(k).is_some(), "{k}");
        }
        assert_eq!(v["started"], false);
        assert_eq!(v["error"], "nope");
    }

    #[test]
    fn price_and_cap() {
        assert_eq!(effective_timeout(60, 0.01), 60);
        assert_eq!(effective_timeout(600, 0.01), 90);
        assert_eq!(effective_timeout(600, 5.0), 600);
        assert_eq!(effective_timeout(60, 0.001), 0);
        assert!((price_usd(412) - 0.0011).abs() < 1e-12);
        assert!((price_usd(1001) - 0.0012).abs() < 1e-12);
    }

    #[test]
    fn config_defaults() {
        let c: ExecConfig = toml::from_str("").unwrap();
        assert_eq!(c.max_jobs, 2);
        assert!(c.site.is_none());
    }

    /// Real docker: `cargo test -p c0mpute-core exec::tests::docker_smoke -- --ignored --nocapture`.
    #[tokio::test]
    #[ignore]
    async fn docker_smoke() {
        let mut j = job();
        j.id = "exec_smoke_ok".into();
        j.cmd = "echo hi; uname -sm; cat; echo oops >&2; exit 3".into();
        j.stdin = "from-stdin\n".into();
        let r = run(&j, false).await;
        println!("{}", serde_json::to_string_pretty(&r).unwrap());
        assert!(r.started);
        assert_eq!(r.exit_code, Some(3));
        assert!(r.stdout.starts_with("hi\nLinux "));
        assert!(r.stdout.ends_with("from-stdin\n"));
        assert_eq!(r.stderr, "oops\n");

        j.id = "exec_smoke_timeout".into();
        j.cmd = "echo before; sleep 30".into();
        j.timeout_secs = 2;
        let r = run(&j, false).await;
        println!("{}", serde_json::to_string_pretty(&r).unwrap());
        assert!(r.started && r.timed_out);
        assert_eq!(r.exit_code, Some(TIMEOUT_EXIT));
        assert!(r.duration_ms < 15_000);

        j.id = "exec_smoke_big".into();
        j.cmd = "head -c 3000000 /dev/zero | tr '\\0' x; ping -c1 -W1 1.1.1.1 >&2; touch /etc/x 2>&1 >&2; echo $HOME >&2".into();
        j.timeout_secs = 30;
        let r = run(&j, false).await;
        println!(
            "stdout {} bytes truncated={} stderr={:?} exit={:?}",
            r.stdout.len(),
            r.stdout_truncated,
            r.stderr,
            r.exit_code
        );
        assert_eq!(r.stdout.len(), STDOUT_CAP);
        assert!(r.stdout_truncated);
        assert!(r.stderr.contains("/work"));

        let left = docker(
            &sv(&["ps", "-aq", "--filter", &format!("label={LABEL}=1")]),
            Duration::from_secs(30),
        )
        .await
        .unwrap();
        assert!(left.is_empty(), "containers left: {left}");
    }
}
