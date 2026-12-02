//! Workspaces: file CRUD and commands on a node, from the account it is
//! linked to (c0mpute chat `/files` and `/run`, `c0mpute files`/`run`, the
//! API and MCP), always inside a VM on that node and never on the host.
//!
//! One persistent workspace per owner (the linked account) with its own
//! filesystem. Two backends, both a KVM guest kernel between the owner's
//! commands and this host:
//!
//!   - `devvm`: a devvm (Lima/QEMU/KVM) VM made for the owner's workspace
//!     folder `<root>/<owner>`, which is the only host folder it mounts;
//!     commands reach it over devvm's ssh (`devvm host`).
//!   - `kata`: a long-lived container on a Kata Containers docker runtime
//!     (a VM per container), the owner's folder bind-mounted at /workspace and
//!     nothing else, read-only root, every capability dropped, no network
//!     unless `[workspace] network = true`, CPU/memory/pids limits.
//!
//! With neither, workspaces FAIL CLOSED: every request is answered with
//! [`Readiness::reason`] and nothing runs. There is no host or plain-runc
//! fallback, by design.
//!
//! Every operation is a fixed argv run inside the guest: file paths are
//! checked to stay under the workspace root ([`guest_path`]) and are passed as
//! arguments, never through a shell. Host code never reads or writes the
//! workspace folder's contents (a symlink made inside the guest is only ever
//! followed inside the guest). `[workspace] enabled = false` turns it off.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

/// Docker label on workspace containers.
pub const LABEL: &str = "c0mpute.workspace";
/// Container name prefix (`c0ws-<owner slug>`).
pub const NAME_PREFIX: &str = "c0ws-";
/// Where the owner's folder is inside a Kata workspace.
pub const KATA_ROOT: &str = "/workspace";

/// Longest command accepted.
pub const MAX_CMD_BYTES: usize = 16 * 1024;
/// Largest file `put` writes or `cat` returns.
pub const MAX_FILE_BYTES: usize = 1024 * 1024;
/// Output (stdout + stderr) streamed back per operation; the rest is drained.
pub const MAX_OUTPUT_BYTES: usize = 1024 * 1024;
/// Longest path accepted.
pub const MAX_PATH_BYTES: usize = 1024;

/// The image a Kata workspace runs (digest-pinned; DIP 0040's debian).
pub fn default_image() -> String {
    crate::exec::resolve_image("debian").map(|(_, full)| full.to_string()).unwrap_or_default()
}

/// `[workspace]` in config.toml.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct WorkspaceConfig {
    /// On/off. Unset = on where VM isolation is available (and off, failing
    /// closed with the reason, where it is not). `C0MPUTE_WORKSPACE=0` wins.
    pub enabled: Option<bool>,
    /// "auto" (devvm, else Kata), "devvm" or "kata".
    pub backend: String,
    /// Where owners' workspace folders live (default `<data dir>/workspaces`).
    pub root: Option<PathBuf>,
    /// Kata: the docker runtime (blank = the first Kata runtime docker has).
    pub vm_runtime: String,
    /// Kata: the image (blank = pinned debian:bookworm-slim).
    pub image: String,
    /// CPUs, memory (MiB) and processes a workspace may use.
    pub cpus: f64,
    pub memory_mb: u64,
    pub pids: u64,
    /// The workspace folder's size cap, MiB: writes are refused over it.
    pub disk_mb: u64,
    /// Per-command limit (seconds) a caller may ask for, and the default.
    pub max_timeout_secs: u64,
    pub default_timeout_secs: u64,
    /// Network inside the workspace (off by default).
    pub network: bool,
    /// Stop an idle workspace VM after this many minutes (its files stay).
    pub idle_stop_minutes: u64,
}

impl Default for WorkspaceConfig {
    fn default() -> Self {
        Self {
            enabled: None,
            backend: "auto".into(),
            root: None,
            vm_runtime: String::new(),
            image: String::new(),
            cpus: 1.0,
            memory_mb: 1024,
            pids: 512,
            disk_mb: 2048,
            max_timeout_secs: 600,
            default_timeout_secs: 60,
            network: false,
            idle_stop_minutes: 30,
        }
    }
}

impl WorkspaceConfig {
    /// The operator's switch: Some(false) when turned off in the config or by
    /// `C0MPUTE_WORKSPACE=0`, Some(true) when forced on, None = auto.
    pub fn switch(&self) -> Option<bool> {
        match std::env::var("C0MPUTE_WORKSPACE").ok().map(|v| v.trim().to_ascii_lowercase()) {
            Some(v) if ["0", "false", "no", "off"].contains(&v.as_str()) => Some(false),
            Some(v) if ["1", "true", "yes", "on"].contains(&v.as_str()) => Some(true),
            _ => self.enabled,
        }
    }

    pub fn root_dir(&self) -> PathBuf {
        self.root
            .clone()
            .or_else(|| crate::config::data_dir().map(|d| d.join("workspaces")))
            .unwrap_or_else(|| PathBuf::from("workspaces"))
    }

    pub fn image_ref(&self) -> String {
        if self.image.trim().is_empty() { default_image() } else { self.image.trim().to_string() }
    }

    /// A caller's timeout, clamped to the operator's limit.
    pub fn timeout(&self, asked: Option<u64>) -> u64 {
        let max = self.max_timeout_secs.clamp(1, 3600);
        asked.unwrap_or(self.default_timeout_secs).clamp(1, max)
    }
}

/// Which VM a workspace runs in.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Backend {
    /// devvm (Lima/QEMU/KVM): the binary to drive.
    Devvm { bin: PathBuf },
    /// A Kata Containers docker runtime: its name in daemon.json.
    Kata { runtime: String },
}

impl Backend {
    pub fn name(&self) -> String {
        match self {
            Backend::Devvm { .. } => "devvm".into(),
            Backend::Kata { runtime } => format!("kata ({runtime})"),
        }
    }
}

/// Whether this node runs workspaces, on what, and why not.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Readiness {
    pub enabled: bool,
    pub backend: Option<String>,
    pub reason: String,
    #[serde(skip)]
    pub chosen: Option<Backend>,
}

impl Readiness {
    pub fn ready(&self) -> bool {
        self.enabled && self.chosen.is_some()
    }

    fn off(reason: impl Into<String>) -> Self {
        Self { enabled: false, backend: None, reason: reason.into(), chosen: None }
    }
}

/// The message every refused request gets on a node without VM isolation.
pub const FAIL_CLOSED: &str = "this node has no VM isolation for workspaces (neither devvm with KVM nor a Kata Containers docker runtime), so it refuses: workspace commands never run on the host. Install devvm (`c0mpute install devvm`, needs /dev/kvm) or Kata Containers (docs/workspaces.md)";

/// Decide the backend from what was found (pure, for tests). `devvm_ok`:
/// devvm and its VM backend work here (`devvm doctor` passed); `runtimes`:
/// docker's runtimes.
pub fn choose(cfg: &WorkspaceConfig, devvm: Option<PathBuf>, devvm_ok: bool, runtimes: &[String]) -> Readiness {
    if cfg.switch() == Some(false) {
        return Readiness::off("workspaces are turned off on this node ([workspace] enabled = false or C0MPUTE_WORKSPACE=0)");
    }
    let kata = crate::apps::runtime::pick_vm_runtime(runtimes, &cfg.vm_runtime).filter(|r| r.starts_with("kata"));
    let dv = devvm.filter(|_| devvm_ok);
    let pick = match cfg.backend.trim().to_ascii_lowercase().as_str() {
        "devvm" => dv.map(|bin| Backend::Devvm { bin }),
        "kata" => kata.map(|runtime| Backend::Kata { runtime }),
        // auto (and anything else): devvm first, then Kata.
        _ => dv.map(|bin| Backend::Devvm { bin }).or(kata.map(|runtime| Backend::Kata { runtime })),
    };
    match pick {
        Some(b) => Readiness { enabled: true, backend: Some(b.name()), reason: String::new(), chosen: Some(b) },
        None => Readiness::off(FAIL_CLOSED),
    }
}

fn find_devvm() -> Option<PathBuf> {
    if let Ok(p) = std::env::var("C0MPUTE_DEVVM") {
        let p = PathBuf::from(p);
        return p.is_file().then_some(p);
    }
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH").map(|p| std::env::split_paths(&p).collect()).unwrap_or_default();
    if let Some(home) = std::env::var_os("HOME") {
        dirs.push(PathBuf::from(home).join(".local/bin"));
    }
    dirs.into_iter().map(|d| d.join("devvm")).find(|p| p.is_file())
}

/// The devvm layer every workspace VM is made with (`--layers c0mpute`).
pub const DEVVM_LAYER: &str = "c0mpute";

/// Its script, `~/.config/devvm/layers/c0mpute.sh`, which devvm runs once on top
/// of base when it builds the layer's image. devvm 0.1.0's Ubuntu 26.04 base has
/// no jq (Ubuntu's jq update left it automatic and base's purge of the server
/// extras autoremoved it; fixed upstream in devvmhq/devvm 97cc14b7, unreleased
/// on 2026-12-02), and devvm's own post-boot sync.sh needs it, so every VM made
/// with `--layers none` failed setup: "sync.sh: line 197: jq: command not found".
/// Harmless once a fixed base ships. Changing it makes devvm rebuild the image.
pub const DEVVM_LAYER_SCRIPT: &str = r#"#!/bin/bash
# c0mpute: the devvm layer c0mpute workspaces are made with (written by the
# c0mpute worker; edits are overwritten). devvm 0.1.0's base lacks jq, which
# devvm's own sync.sh needs; install it and mark it manual so nothing removes it.
set -euo pipefail
if ! command -v jq >/dev/null 2>&1; then
  sudo DEBIAN_FRONTEND=noninteractive apt-get update -qq
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends jq
fi
sudo apt-mark manual jq libjq1 >/dev/null
jq --version
"#;

/// devvm's layers folder: `$XDG_CONFIG_HOME/devvm/layers`, else `~/.config/devvm/layers`.
fn devvm_layers_dir() -> Option<PathBuf> {
    let base = std::env::var_os("XDG_CONFIG_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".config")))?;
    Some(base.join("devvm").join("layers"))
}

/// Write the c0mpute layer (script, and an empty allowlist beside it) into
/// `dir` unless it is already there as is. Returns whether anything changed.
pub fn ensure_devvm_layer_in(dir: &Path) -> std::io::Result<bool> {
    std::fs::create_dir_all(dir)?;
    let script = dir.join(format!("{DEVVM_LAYER}.sh"));
    let mut changed = false;
    if std::fs::read_to_string(&script).ok().as_deref() != Some(DEVVM_LAYER_SCRIPT) {
        std::fs::write(&script, DEVVM_LAYER_SCRIPT)?;
        changed = true;
    }
    let policy = dir.join(format!("{DEVVM_LAYER}.policy"));
    if !policy.exists() {
        std::fs::write(&policy, "# Hosts VMs with the c0mpute layer reach on the allowlist tier (none).\n")?;
        changed = true;
    }
    Ok(changed)
}

/// The host name in `devvm host`'s output: a line that is only a name (what
/// it is documented to print), or the `ssh NAME` in devvm 0.1.0's sentence
/// "Connect with ssh devvm-website, or with Remote-SSH: ...". 0.1.0 ends with
/// "The project folder in the VM is ...", so the last line is not the name.
pub fn parse_devvm_host(out: &str) -> Option<String> {
    let ok = |n: &str| !n.is_empty() && n.len() <= 253 && n.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '.' | '_'));
    let lines: Vec<&str> = out.lines().map(str::trim).filter(|l| !l.is_empty()).collect();
    if let Some(bare) = lines.iter().rev().find(|l| ok(l)) {
        return Some((*bare).to_string());
    }
    for l in &lines {
        let mut words = l.split_whitespace();
        while let Some(w) = words.next() {
            if w == "ssh" {
                if let Some(n) = words.next().map(|n| n.trim_end_matches([',', '.', ';', ':'])) {
                    if ok(n) {
                        return Some(n.to_string());
                    }
                }
            }
        }
    }
    None
}

/// Can this process open /dev/kvm (Linux)? devvm and Kata both need it.
fn kvm_usable() -> bool {
    if cfg!(target_os = "macos") {
        return true;
    }
    std::fs::OpenOptions::new().read(true).write(true).open("/dev/kvm").is_ok()
}

/// Probe this node (devvm doctor, docker runtimes) and pick a backend.
pub async fn detect(cfg: &WorkspaceConfig) -> Readiness {
    if cfg.switch() == Some(false) {
        return choose(cfg, None, false, &[]);
    }
    let devvm = find_devvm();
    let devvm_ok = match &devvm {
        Some(bin) if kvm_usable() => run_quiet(bin.as_os_str(), &["doctor", "--no-input"], Duration::from_secs(60)).await.is_ok(),
        _ => false,
    };
    let runtimes = if crate::container::which().is_some() { crate::apps::runtime::docker_runtimes().await } else { Vec::new() };
    choose(cfg, devvm, devvm_ok, &runtimes)
}

async fn run_quiet(bin: &std::ffi::OsStr, args: &[&str], timeout: Duration) -> Result<String, String> {
    let out = tokio::time::timeout(timeout, tokio::process::Command::new(bin).args(args).stdin(Stdio::null()).kill_on_drop(true).output())
        .await
        .map_err(|_| format!("{} {} timed out", bin.to_string_lossy(), args.first().unwrap_or(&"")))?
        .map_err(|e| format!("run {}: {e}", bin.to_string_lossy()))?;
    if !out.status.success() {
        return Err(format!("{} {}: {}", bin.to_string_lossy(), args.first().unwrap_or(&""), String::from_utf8_lossy(&out.stderr).trim()));
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

// ── owners and paths ─────────────────────────────────────────────────────────

/// A short, filesystem- and docker-safe id for an owner (account id).
pub fn owner_slug(account_id: &str) -> String {
    use sha2::Digest;
    hex::encode(sha2::Sha256::digest(format!("c0mpute workspace v1\n{account_id}").as_bytes()))[..16].to_string()
}

pub fn container_name(owner: &str) -> String {
    format!("{NAME_PREFIX}{}", owner_slug(owner))
}

/// The owner's folder on this host.
pub fn host_dir(cfg: &WorkspaceConfig, owner: &str) -> PathBuf {
    cfg.root_dir().join(owner_slug(owner))
}

/// A caller's path as an absolute path inside the guest, under `root`:
/// relative paths are relative to it, absolute ones must be under it, and no
/// `..`, NUL or over-long path is accepted.
pub fn guest_path(root: &str, raw: &str) -> Result<String, String> {
    if raw.len() > MAX_PATH_BYTES || raw.contains('\0') {
        return Err("path too long or contains NUL".into());
    }
    let root = root.trim_end_matches('/');
    let raw = raw.trim();
    let rel: &str = if raw.is_empty() || raw == "." || raw == "~" {
        ""
    } else if raw.starts_with('/') {
        if raw.trim_end_matches('/') == root {
            ""
        } else if let Some(r) = raw.strip_prefix(root).and_then(|r| r.strip_prefix('/')) {
            r
        } else {
            return Err(format!("{raw}: outside the workspace ({root})"));
        }
    } else if let Some(r) = raw.strip_prefix("~/") {
        r
    } else {
        raw
    };
    clean_rel(rel).map(|r| join(root, &r))
}

fn clean_rel(rel: &str) -> Result<String, String> {
    let mut parts = Vec::new();
    for p in rel.split('/') {
        match p {
            "" | "." => {}
            ".." => return Err("`..` is not allowed in a workspace path".into()),
            p => parts.push(p),
        }
    }
    Ok(parts.join("/"))
}

fn join(root: &str, rel: &str) -> String {
    if rel.is_empty() { root.to_string() } else { format!("{root}/{rel}") }
}

// ── operations ───────────────────────────────────────────────────────────────

/// One request, as the site sends it (signed with the fleet command).
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(tag = "op", rename_all = "lowercase")]
pub enum Op {
    Exec {
        cmd: String,
        #[serde(default)]
        timeout_secs: Option<u64>,
    },
    Ls {
        #[serde(default)]
        path: String,
    },
    Cat {
        path: String,
    },
    Put {
        path: String,
        /// The file's bytes, base64.
        data_b64: String,
    },
    Rm {
        path: String,
    },
    Mv {
        from: String,
        to: String,
    },
    Mkdir {
        path: String,
    },
}

impl Op {
    pub fn name(&self) -> &'static str {
        match self {
            Op::Exec { .. } => "exec",
            Op::Ls { .. } => "ls",
            Op::Cat { .. } => "cat",
            Op::Put { .. } => "put",
            Op::Rm { .. } => "rm",
            Op::Mv { .. } => "mv",
            Op::Mkdir { .. } => "mkdir",
        }
    }

    /// What the audit log keeps about it (never file contents).
    pub fn summary(&self) -> String {
        let cut = |s: &str| s.chars().take(500).collect::<String>();
        match self {
            Op::Exec { cmd, .. } => cut(cmd),
            Op::Ls { path } | Op::Cat { path } | Op::Rm { path } | Op::Mkdir { path } => cut(path),
            Op::Put { path, data_b64 } => format!("{} ({} bytes)", cut(path), data_b64.len() / 4 * 3),
            Op::Mv { from, to } => format!("{} -> {}", cut(from), cut(to)),
        }
    }
}

/// Parse a command's args (JSON) into an operation.
pub fn parse_op(args: &str) -> Result<Op, String> {
    serde_json::from_str::<Op>(args).map_err(|e| format!("bad workspace request: {e}"))
}

/// What to run inside the guest for `op`: the argv and the bytes for its stdin.
/// `root` is the workspace root in the guest.
pub fn guest_argv(op: &Op, root: &str, timeout_secs: u64) -> Result<(Vec<String>, Option<Vec<u8>>), String> {
    let s = |a: &[&str]| a.iter().map(|x| x.to_string()).collect::<Vec<_>>();
    let t = timeout_secs.to_string();
    // Every operation is bounded by the guest's own `timeout`, so a host-side
    // kill of the transport (docker exec / ssh) never leaves it running.
    let mut argv = s(&["timeout", "-s", "KILL", &t]);
    let mut stdin = None;
    match op {
        Op::Exec { cmd, .. } => {
            if cmd.trim().is_empty() {
                return Err("empty command".into());
            }
            if cmd.len() > MAX_CMD_BYTES {
                return Err(format!("command over {} KiB", MAX_CMD_BYTES / 1024));
            }
            if cmd.contains('\0') {
                return Err("command contains NUL".into());
            }
            argv.extend(s(&["sh", "-c", cmd]));
        }
        Op::Ls { path } => argv.extend(s(&["ls", "-la", "--", &guest_path(root, path)?])),
        Op::Cat { path } => argv.extend(s(&["head", "-c", &(MAX_FILE_BYTES + 1).to_string(), "--", &guest_path(root, path)?])),
        Op::Put { path, data_b64 } => {
            use base64::Engine;
            let p = guest_path(root, path)?;
            if p == root.trim_end_matches('/') {
                return Err("put needs a file path".into());
            }
            let data = base64::engine::general_purpose::STANDARD.decode(data_b64.trim()).map_err(|_| "data_b64 is not base64".to_string())?;
            if data.len() > MAX_FILE_BYTES {
                return Err(format!("file over {} KiB", MAX_FILE_BYTES / 1024));
            }
            // The path is $1, never part of the script.
            argv.extend(s(&["sh", "-c", "mkdir -p -- \"$(dirname -- \"$1\")\" && cat > \"$1\"", "put", &p]));
            stdin = Some(data);
        }
        Op::Rm { path } => {
            let p = guest_path(root, path)?;
            if p == root.trim_end_matches('/') {
                return Err("refusing to remove the workspace root".into());
            }
            argv.extend(s(&["rm", "-rf", "--", &p]));
        }
        Op::Mv { from, to } => {
            let (a, b) = (guest_path(root, from)?, guest_path(root, to)?);
            if a == root.trim_end_matches('/') || b == root.trim_end_matches('/') {
                return Err("refusing to move the workspace root".into());
            }
            argv.extend(s(&["mv", "-f", "--", &a, &b]));
        }
        Op::Mkdir { path } => argv.extend(s(&["mkdir", "-p", "--", &guest_path(root, path)?])),
    }
    Ok((argv, stdin))
}

/// Single-quote one word for a POSIX shell (devvm's ssh takes a string).
pub fn sh_quote(w: &str) -> String {
    format!("'{}'", w.replace('\'', "'\\''"))
}

/// The guest root for a backend and owner.
pub fn guest_root(b: &Backend, cfg: &WorkspaceConfig, owner: &str) -> String {
    match b {
        // devvm mounts the folder at the same path.
        Backend::Devvm { .. } => host_dir(cfg, owner).to_string_lossy().into_owned(),
        Backend::Kata { .. } => KATA_ROOT.into(),
    }
}

/// `docker run` for an owner's Kata workspace. Nothing from the host but the
/// owner's folder; every capability dropped; read-only root.
pub fn kata_run_argv(cfg: &WorkspaceConfig, runtime: &str, owner: &str, dir: &Path, user: (u32, u32)) -> Vec<String> {
    let slug = owner_slug(owner);
    let mut a: Vec<String> = vec!["run".into(), "-d".into()];
    let pairs: Vec<(&str, String)> = vec![
        ("--name", container_name(owner)),
        ("--hostname", format!("c0ws-{}", &slug[..8])),
        ("--runtime", runtime.to_string()),
        ("--label", format!("{LABEL}=1")),
        ("--label", format!("{LABEL}.owner={slug}")),
        ("--cpus", format!("{}", cfg.cpus.clamp(0.1, 64.0))),
        ("--memory", format!("{}m", cfg.memory_mb.clamp(128, 1 << 20))),
        ("--memory-swap", format!("{}m", cfg.memory_mb.clamp(128, 1 << 20))),
        ("--pids-limit", cfg.pids.clamp(16, 1 << 16).to_string()),
        ("--cap-drop", "ALL".into()),
        ("--security-opt", "no-new-privileges".into()),
        ("--network", if cfg.network { "bridge".into() } else { "none".into() }),
        ("--user", format!("{}:{}", user.0, user.1)),
        ("--mount", format!("type=bind,src={},dst={KATA_ROOT}", dir.display())),
        ("--workdir", KATA_ROOT.into()),
        ("--env", format!("HOME={KATA_ROOT}")),
        ("--tmpfs", "/tmp:rw,size=256m".into()),
        ("--log-driver", "none".into()),
        ("--restart", "no".into()),
        ("--entrypoint", "sleep".into()),
    ];
    for (k, v) in pairs {
        a.push(k.into());
        a.push(v);
    }
    a.push("--read-only".into());
    a.push(cfg.image_ref());
    a.push("infinity".into());
    a
}

/// What the host runs to execute `argv` in the guest.
pub fn host_command(b: &Backend, owner: &str, root: &str, ssh_host: Option<&str>, argv: &[String], stdin: bool) -> (std::ffi::OsString, Vec<String>) {
    match b {
        Backend::Kata { .. } => {
            let mut a = vec!["exec".to_string()];
            if stdin {
                a.push("-i".into());
            }
            a.extend(["-w".into(), root.to_string(), container_name(owner)]);
            a.extend(argv.iter().cloned());
            (crate::container::cli(), a)
        }
        Backend::Devvm { .. } => {
            let remote = format!("cd {} && exec {}", sh_quote(root), argv.iter().map(|w| sh_quote(w)).collect::<Vec<_>>().join(" "));
            let a = vec![
                "-o".into(),
                "BatchMode=yes".into(),
                "-o".into(),
                "ConnectTimeout=20".into(),
                ssh_host.unwrap_or("").to_string(),
                "--".into(),
                remote,
            ];
            ("ssh".into(), a)
        }
    }
}

/// How an operation ended.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct Outcome {
    pub code: Option<i32>,
    pub timed_out: bool,
    pub duration_ms: u64,
    pub stdout_bytes: u64,
    pub stderr_bytes: u64,
    pub truncated: bool,
    /// Why it did not run (fail-closed, bad path, VM did not start, ...).
    pub error: Option<String>,
    pub backend: Option<String>,
    /// The guest's hostname, so a caller can see where it ran.
    pub guest: Option<String>,
}

/// A piece of output as it arrives.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Chunk {
    Stdout(Vec<u8>),
    Stderr(Vec<u8>),
}

/// The process user a Kata workspace runs as: this node's own uid/gid, or
/// nobody when the node runs as root (the folder is then given to nobody).
pub fn guest_user() -> (u32, u32) {
    #[cfg(unix)]
    {
        // SAFETY: getuid/getgid have no preconditions and cannot fail.
        let (u, g) = unsafe { (libc::geteuid(), libc::getegid()) };
        if u == 0 { (65534, 65534) } else { (u, g) }
    }
    #[cfg(not(unix))]
    {
        (65534, 65534)
    }
}

/// Size of a folder on the host, not following symlinks (metadata only).
pub fn dir_bytes(dir: &Path) -> u64 {
    let mut total = 0u64;
    let mut stack = vec![dir.to_path_buf()];
    let mut seen = 0usize;
    while let Some(d) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(&d) else { continue };
        for e in rd.flatten() {
            seen += 1;
            if seen > 500_000 {
                return total;
            }
            let Ok(md) = std::fs::symlink_metadata(e.path()) else { continue };
            if md.is_dir() {
                stack.push(e.path());
            } else {
                total = total.saturating_add(md.len());
            }
        }
    }
    total
}

/// The runner: holds the chosen backend and runs operations in it.
pub struct Workspace {
    pub cfg: WorkspaceConfig,
    pub ready: Readiness,
}

impl Workspace {
    pub fn new(cfg: WorkspaceConfig, ready: Readiness) -> Self {
        Self { cfg, ready }
    }

    /// Run `op` for `owner`, streaming output to `on_chunk`. Never runs
    /// anything on the host itself: without a backend it refuses.
    pub async fn run<F: FnMut(Chunk) + Send>(&self, owner: &str, op: &Op, mut on_chunk: F) -> Outcome {
        let t0 = Instant::now();
        let mut out = Outcome { backend: self.ready.backend.clone(), ..Default::default() };
        let Some(backend) = self.ready.chosen.clone().filter(|_| self.ready.enabled) else {
            out.error = Some(if self.ready.reason.is_empty() { FAIL_CLOSED.into() } else { self.ready.reason.clone() });
            return out;
        };
        let timeout = match op {
            Op::Exec { timeout_secs, .. } => self.cfg.timeout(*timeout_secs),
            _ => self.cfg.timeout(Some(60)),
        };
        let root = guest_root(&backend, &self.cfg, owner);
        let (argv, stdin) = match guest_argv(op, &root, timeout) {
            Ok(x) => x,
            Err(e) => {
                out.error = Some(e);
                return out;
            }
        };
        let dir = host_dir(&self.cfg, owner);
        if let Err(e) = std::fs::create_dir_all(&dir) {
            out.error = Some(format!("could not create the workspace folder: {e}"));
            return out;
        }
        // The disk cap: writes are refused once the folder is over it.
        let cap = self.cfg.disk_mb.saturating_mul(1024 * 1024);
        if matches!(op, Op::Put { .. } | Op::Exec { .. } | Op::Mkdir { .. } | Op::Mv { .. }) && cap > 0 && dir_bytes(&dir) > cap {
            out.error = Some(format!("the workspace is over its {} MiB disk limit: remove something first", self.cfg.disk_mb));
            return out;
        }
        let ssh_host = match self.ensure(&backend, owner, &dir).await {
            Ok(h) => h,
            Err(e) => {
                out.error = Some(format!("the workspace VM did not start: {e}"));
                return out;
            }
        };
        out.guest = self.guest_hostname(&backend, owner, &root, ssh_host.as_deref()).await;
        let (bin, args) = host_command(&backend, owner, &root, ssh_host.as_deref(), &argv, stdin.is_some());
        let mut child = match tokio::process::Command::new(&bin)
            .args(&args)
            .stdin(if stdin.is_some() { Stdio::piped() } else { Stdio::null() })
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
        {
            Ok(c) => c,
            Err(e) => {
                out.error = Some(format!("could not reach the workspace: {e}"));
                return out;
            }
        };
        if let (Some(data), Some(mut w)) = (stdin, child.stdin.take()) {
            tokio::spawn(async move {
                let _ = w.write_all(&data).await;
                let _ = w.shutdown().await;
            });
        }
        let (tx, mut rx) = tokio::sync::mpsc::channel::<Chunk>(64);
        let pump = |r: Option<Box<dyn tokio::io::AsyncRead + Unpin + Send>>, err: bool, tx: tokio::sync::mpsc::Sender<Chunk>| async move {
            let Some(mut r) = r else { return };
            let mut buf = vec![0u8; 16 * 1024];
            loop {
                match r.read(&mut buf).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        let c = buf[..n].to_vec();
                        if tx.send(if err { Chunk::Stderr(c) } else { Chunk::Stdout(c) }).await.is_err() {
                            break;
                        }
                    }
                }
            }
        };
        let so = child.stdout.take().map(|r| Box::new(r) as Box<dyn tokio::io::AsyncRead + Unpin + Send>);
        let se = child.stderr.take().map(|r| Box::new(r) as Box<dyn tokio::io::AsyncRead + Unpin + Send>);
        tokio::spawn(pump(so, false, tx.clone()));
        tokio::spawn(pump(se, true, tx));
        // The guest's `timeout` kills the command; this is the transport's
        // backstop (VM boot, a hung ssh).
        let deadline = tokio::time::Instant::now() + Duration::from_secs(timeout + 30);
        let mut sent = 0usize;
        loop {
            match tokio::time::timeout_at(deadline, rx.recv()).await {
                Ok(Some(c)) => {
                    let n = match &c {
                        Chunk::Stdout(b) => {
                            out.stdout_bytes += b.len() as u64;
                            b.len()
                        }
                        Chunk::Stderr(b) => {
                            out.stderr_bytes += b.len() as u64;
                            b.len()
                        }
                    };
                    let room = MAX_OUTPUT_BYTES.saturating_sub(sent);
                    if room == 0 {
                        out.truncated = true;
                        continue;
                    }
                    let c = if n > room {
                        out.truncated = true;
                        match c {
                            Chunk::Stdout(b) => Chunk::Stdout(b[..room].to_vec()),
                            Chunk::Stderr(b) => Chunk::Stderr(b[..room].to_vec()),
                        }
                    } else {
                        c
                    };
                    sent += n.min(room);
                    on_chunk(c);
                }
                Ok(None) => break,
                Err(_) => {
                    out.timed_out = true;
                    let _ = child.start_kill();
                    break;
                }
            }
        }
        let status = tokio::time::timeout(Duration::from_secs(10), child.wait()).await.ok().and_then(|r| r.ok());
        out.code = status.and_then(|s| s.code());
        // GNU timeout -s KILL exits 137 when it killed the command.
        if out.code == Some(137) && t0.elapsed() >= Duration::from_secs(timeout) {
            out.timed_out = true;
        }
        out.duration_ms = t0.elapsed().as_millis() as u64;
        out
    }

    /// Make sure the owner's VM is up. devvm: returns the ssh host name.
    async fn ensure(&self, b: &Backend, owner: &str, dir: &Path) -> Result<Option<String>, String> {
        match b {
            Backend::Kata { runtime } => {
                let name = container_name(owner);
                let state = docker(&["inspect", "-f", "{{.State.Running}}|{{.HostConfig.Runtime}}", name.as_str()], Duration::from_secs(30)).await;
                match state {
                    Ok(s) => {
                        let (running, rt) = s.split_once('|').unwrap_or((&s, ""));
                        // Never exec into a workspace that is not on a VM runtime.
                        if !rt.starts_with("kata") {
                            let _ = docker(&["rm", "-f", name.as_str()], Duration::from_secs(60)).await;
                            return self.kata_create(runtime, owner, dir).await;
                        }
                        if running != "true" {
                            docker(&["start", name.as_str()], Duration::from_secs(300)).await?;
                        }
                        Ok(None)
                    }
                    Err(_) => self.kata_create(runtime, owner, dir).await,
                }
            }
            Backend::Devvm { bin } => {
                let common: &[&str] = &["--here", "--no-input"];
                let (cpus, mem) = (format!("{}", self.cfg.cpus.ceil().max(1.0) as u64), format!("{}", (self.cfg.memory_mb / 1024).max(1)));
                let net = if self.cfg.network { "internet" } else { "none" };
                // Create on first use: a VM with no toolchains, agents, layers,
                // ports or network, at the operator's CPUs and memory. Its shell
                // exits at once (stdin is closed). No --disk: devvm needs it at
                // least the image's (100 GiB, a sparse file) and cannot shrink it,
                // so `--disk 8` failed every first run on a real node (2026-12-02:
                // "disk is 100 GiB, and a disk can't shrink to 8 GiB"). `disk_mb`
                // caps the owner's folder, which is what the VM mounts.
                // The c0mpute layer (jq; see DEVVM_LAYER_SCRIPT), not "none": devvm 0.1.0's
                // bare base cannot finish its own setup.
                let sized: [&str; 14] = ["--tools", "none", "--agents", "none", "--layers", DEVVM_LAYER, "--ports", "none", "--network", net, "--cpus", &cpus, "--memory", &mem];
                let create: Vec<&str> = [common, &sized[..]].concat();
                let host_args: Vec<&str> = [&["host"][..], common, &["--ssh-config"][..]].concat();
                let host = match devvm_in(bin, dir, &host_args, Duration::from_secs(600)).await {
                    Ok(h) => h,
                    Err(_) => {
                        let layers = devvm_layers_dir().ok_or("no HOME for devvm's layers folder")?;
                        ensure_devvm_layer_in(&layers).map_err(|e| format!("write devvm layer {DEVVM_LAYER}: {e}"))?;
                        devvm_in(bin, dir, &create, Duration::from_secs(1800)).await?;
                        devvm_in(bin, dir, &host_args, Duration::from_secs(600)).await?
                    }
                };
                match parse_devvm_host(&host) {
                    Some(name) => Ok(Some(name)),
                    None => Err(format!("devvm host gave no host name ({host:?})")),
                }
            }
        }
    }

    async fn kata_create(&self, runtime: &str, owner: &str, dir: &Path) -> Result<Option<String>, String> {
        let user = guest_user();
        #[cfg(unix)]
        {
            if user.0 == 65534 {
                // A root node hands the folder to nobody, the guest's user.
                let _ = std::os::unix::fs::chown(dir, Some(user.0), Some(user.1));
            }
        }
        let argv = kata_run_argv(&self.cfg, runtime, owner, dir, user);
        let refs: Vec<&str> = argv.iter().map(String::as_str).collect();
        docker(&refs, Duration::from_secs(900)).await?;
        Ok(None)
    }

    async fn guest_hostname(&self, b: &Backend, owner: &str, root: &str, ssh_host: Option<&str>) -> Option<String> {
        let (bin, args) = host_command(b, owner, root, ssh_host, &["hostname".to_string()], false);
        let o = tokio::time::timeout(Duration::from_secs(20), tokio::process::Command::new(bin).args(args).stdin(Stdio::null()).kill_on_drop(true).output()).await.ok()?.ok()?;
        o.status.success().then(|| String::from_utf8_lossy(&o.stdout).trim().chars().take(64).collect())
    }

    /// Stop the owner's VM (idle); its files stay.
    pub async fn stop(&self, owner: &str) {
        match &self.ready.chosen {
            Some(Backend::Kata { .. }) => {
                let _ = docker(&["stop", "-t", "5", container_name(owner).as_str()], Duration::from_secs(60)).await;
            }
            Some(Backend::Devvm { bin }) => {
                let _ = devvm_in(bin, &host_dir(&self.cfg, owner), &["stop", "--here", "--no-input"], Duration::from_secs(120)).await;
            }
            None => {}
        }
    }
}

async fn docker(args: &[&str], timeout: Duration) -> Result<String, String> {
    run_quiet(&crate::container::cli(), args, timeout).await
}

async fn devvm_in(bin: &Path, dir: &Path, args: &[&str], timeout: Duration) -> Result<String, String> {
    let out = tokio::time::timeout(
        timeout,
        tokio::process::Command::new(bin).args(args).current_dir(dir).stdin(Stdio::null()).kill_on_drop(true).output(),
    )
    .await
    .map_err(|_| format!("devvm {} timed out", args.first().unwrap_or(&"")))?
    .map_err(|e| format!("run devvm: {e}"))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        return Err(format!("devvm {}: {}", args.first().unwrap_or(&""), err.trim().lines().last().unwrap_or("")));
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

/// One line of the node's append-only workspace audit log
/// (`<config dir>/workspace-audit.jsonl`).
pub fn audit(entry: &serde_json::Value) {
    use std::io::Write;
    let Some(dir) = crate::config::config_dir() else { return };
    let _ = std::fs::create_dir_all(&dir);
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(dir.join("workspace-audit.jsonl")) {
        let _ = writeln!(f, "{entry}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn devvm_host_name_from_bare_line_or_0_1_0_sentence() {
        // devvm 0.1.0, as dev2 printed it on 2026-12-02.
        let v010 = "Connect with ssh devvm-wsprobe, or with Remote-SSH: Connect to Host in VS Code.\nThe project folder in the VM is /home/x/wsprobe.\n";
        assert_eq!(parse_devvm_host(v010).as_deref(), Some("devvm-wsprobe"));
        assert_eq!(parse_devvm_host("devvm-website\n").as_deref(), Some("devvm-website"));
        assert_eq!(parse_devvm_host("starting...\n\ndevvm-a.b_c\n").as_deref(), Some("devvm-a.b_c"));
        assert_eq!(parse_devvm_host(""), None);
        assert_eq!(parse_devvm_host("Connect with ssh $(rm -rf /), or ..."), None, "never a name with shell characters");
    }

    #[test]
    fn devvm_layer_is_written_once_and_kept() {
        let dir = std::env::temp_dir().join(format!("c0-devvm-layers-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        assert!(ensure_devvm_layer_in(&dir).unwrap(), "first write");
        assert!(!ensure_devvm_layer_in(&dir).unwrap(), "unchanged: devvm keeps its built image");
        let script = std::fs::read_to_string(dir.join("c0mpute.sh")).unwrap();
        assert!(script.contains("apt-mark manual jq") && script.starts_with("#!/bin/bash"));
        std::fs::write(dir.join("c0mpute.sh"), "edited").unwrap();
        assert!(ensure_devvm_layer_in(&dir).unwrap(), "an edited script is put back");
        assert!(dir.join("c0mpute.policy").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn cfg() -> WorkspaceConfig {
        WorkspaceConfig::default()
    }

    #[test]
    fn fails_closed_without_vm_isolation() {
        // No devvm, docker with only runc and gVisor: refused, never the host.
        let r = choose(&cfg(), None, false, &["runc".into(), "runsc".into(), "io.containerd.runc.v2".into()]);
        assert!(!r.ready());
        assert_eq!(r.reason, FAIL_CLOSED);
        // devvm present but its doctor failed (no KVM): still refused.
        let r = choose(&cfg(), Some("/usr/bin/devvm".into()), false, &["runc".into()]);
        assert!(!r.ready());
    }

    #[test]
    fn a_runner_without_a_backend_runs_nothing() {
        let ws = Workspace::new(cfg(), choose(&cfg(), None, false, &[]));
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        let mut got = Vec::new();
        let o = rt.block_on(ws.run("u_1", &Op::Exec { cmd: "touch /tmp/should-not-exist-c0ws".into(), timeout_secs: None }, |c| got.push(c)));
        assert_eq!(o.error.as_deref(), Some(FAIL_CLOSED));
        assert_eq!(o.code, None);
        assert!(got.is_empty());
        assert!(!Path::new("/tmp/should-not-exist-c0ws").exists());
    }

    #[test]
    fn picks_devvm_then_kata_and_honours_the_choice() {
        let rts = vec!["runc".to_string(), "kata-qemu".to_string()];
        let auto = choose(&cfg(), Some("/x/devvm".into()), true, &rts);
        assert_eq!(auto.chosen, Some(Backend::Devvm { bin: "/x/devvm".into() }));
        let no_devvm = choose(&cfg(), None, false, &rts);
        assert_eq!(no_devvm.chosen, Some(Backend::Kata { runtime: "kata-qemu".into() }));
        let kata = choose(&WorkspaceConfig { backend: "kata".into(), ..cfg() }, Some("/x/devvm".into()), true, &rts);
        assert_eq!(kata.chosen, Some(Backend::Kata { runtime: "kata-qemu".into() }));
        let devvm_only = choose(&WorkspaceConfig { backend: "devvm".into(), ..cfg() }, None, false, &rts);
        assert!(!devvm_only.ready(), "asked for devvm, no devvm: refused, not Kata");
        // A named runtime that is not Kata is never used.
        let named = choose(&WorkspaceConfig { backend: "kata".into(), vm_runtime: "runc".into(), ..cfg() }, None, false, &rts);
        assert!(!named.ready());
    }

    #[test]
    fn the_operator_can_turn_it_off() {
        let off = choose(&WorkspaceConfig { enabled: Some(false), ..cfg() }, Some("/x/devvm".into()), true, &["kata".into()]);
        assert!(!off.ready());
        assert!(off.reason.contains("turned off"));
    }

    #[test]
    fn paths_stay_in_the_workspace() {
        assert_eq!(guest_path("/workspace", "").unwrap(), "/workspace");
        assert_eq!(guest_path("/workspace", ".").unwrap(), "/workspace");
        assert_eq!(guest_path("/workspace", "a/b.txt").unwrap(), "/workspace/a/b.txt");
        assert_eq!(guest_path("/workspace", "./a//b/").unwrap(), "/workspace/a/b");
        assert_eq!(guest_path("/workspace", "/workspace/x").unwrap(), "/workspace/x");
        assert_eq!(guest_path("/workspace", "~/x").unwrap(), "/workspace/x");
        assert!(guest_path("/workspace", "../etc/passwd").is_err());
        assert!(guest_path("/workspace", "a/../../x").is_err());
        assert!(guest_path("/workspace", "/etc/passwd").is_err());
        assert!(guest_path("/workspace", "/workspacex/y").is_err());
        assert!(guest_path("/workspace", "a\0b").is_err());
        assert!(guest_path("/workspace", &"a".repeat(2000)).is_err());
    }

    #[test]
    fn operations_are_fixed_argv_with_limits() {
        let (a, i) = guest_argv(&Op::Exec { cmd: "uname -a && id".into(), timeout_secs: None }, "/workspace", 60).unwrap();
        assert_eq!(a, vec!["timeout", "-s", "KILL", "60", "sh", "-c", "uname -a && id"]);
        assert!(i.is_none());
        assert!(guest_argv(&Op::Exec { cmd: " ".into(), timeout_secs: None }, "/workspace", 60).is_err());
        assert!(guest_argv(&Op::Exec { cmd: "x".repeat(MAX_CMD_BYTES + 1), timeout_secs: None }, "/workspace", 60).is_err());
        // A path with shell syntax is an argument, not code.
        let (a, i) = guest_argv(&Op::Put { path: "$(reboot).txt".into(), data_b64: "aGk=".into() }, "/workspace", 60).unwrap();
        assert_eq!(a.last().unwrap(), "/workspace/$(reboot).txt");
        assert_eq!(i.unwrap(), b"hi");
        let big = {
            use base64::Engine;
            base64::engine::general_purpose::STANDARD.encode(vec![0u8; MAX_FILE_BYTES + 1])
        };
        assert!(guest_argv(&Op::Put { path: "f".into(), data_b64: big }, "/workspace", 60).is_err());
        assert!(guest_argv(&Op::Rm { path: "/workspace".into() }, "/workspace", 60).is_err());
        assert!(guest_argv(&Op::Rm { path: "".into() }, "/workspace", 60).is_err());
        assert!(guest_argv(&Op::Mv { from: "a".into(), to: "/etc/x".into() }, "/workspace", 60).is_err());
        let (a, _) = guest_argv(&Op::Ls { path: "".into() }, "/workspace", 60).unwrap();
        assert_eq!(a[4..], ["ls", "-la", "--", "/workspace"]);
    }

    #[test]
    fn requests_parse_from_the_signed_args() {
        assert_eq!(parse_op(r#"{"op":"exec","cmd":"id"}"#).unwrap(), Op::Exec { cmd: "id".into(), timeout_secs: None });
        assert_eq!(parse_op(r#"{"op":"mv","from":"a","to":"b"}"#).unwrap(), Op::Mv { from: "a".into(), to: "b".into() });
        assert!(parse_op(r#"{"op":"chmod","path":"a"}"#).is_err());
        assert!(parse_op("not json").is_err());
    }

    #[test]
    fn timeouts_are_clamped_to_the_operator_limit() {
        let c = WorkspaceConfig { max_timeout_secs: 120, default_timeout_secs: 30, ..cfg() };
        assert_eq!(c.timeout(None), 30);
        assert_eq!(c.timeout(Some(0)), 1);
        assert_eq!(c.timeout(Some(10_000)), 120);
    }

    #[test]
    fn kata_workspace_mounts_only_the_owner_folder() {
        let a = kata_run_argv(&cfg(), "kata-qemu", "u_1", Path::new("/data/workspaces/abc"), (1000, 1000));
        let has = |k: &str, v: &str| a.windows(2).any(|w| w[0] == k && w[1] == v);
        assert!(has("--runtime", "kata-qemu"));
        assert!(has("--network", "none"));
        assert!(has("--cap-drop", "ALL"));
        assert!(has("--security-opt", "no-new-privileges"));
        assert!(has("--memory", "1024m"));
        assert!(has("--pids-limit", "512"));
        assert!(has("--user", "1000:1000"));
        assert!(a.contains(&"--read-only".to_string()));
        let mounts: Vec<_> = a.windows(2).filter(|w| w[0] == "--mount" || w[0] == "-v" || w[0] == "--volume").collect();
        assert_eq!(mounts.len(), 1);
        assert_eq!(mounts[0][1], "type=bind,src=/data/workspaces/abc,dst=/workspace");
        for bad in ["--privileged", "--cap-add", "--publish", "-p", "--pid", "--ipc"] {
            assert!(!a.contains(&bad.to_string()), "{bad}");
        }
    }

    #[test]
    fn owners_get_separate_workspaces() {
        assert_ne!(owner_slug("u_1"), owner_slug("u_2"));
        assert_eq!(owner_slug("u_1").len(), 16);
        assert!(container_name("u_1").starts_with(NAME_PREFIX));
        let c = WorkspaceConfig { root: Some("/w".into()), ..cfg() };
        assert_ne!(host_dir(&c, "u_1"), host_dir(&c, "u_2"));
        assert!(host_dir(&c, "u_1").starts_with("/w"));
    }

    #[test]
    fn devvm_commands_are_quoted_for_its_ssh() {
        let b = Backend::Devvm { bin: "/x/devvm".into() };
        let (bin, a) = host_command(&b, "u_1", "/w/abc", Some("devvm-abc"), &["sh".into(), "-c".into(), "echo 'hi'; id".into()], false);
        assert_eq!(bin, std::ffi::OsString::from("ssh"));
        assert_eq!(a.last().unwrap(), "cd '/w/abc' && exec 'sh' '-c' 'echo '\\''hi'\\''; id'");
        assert!(a.contains(&"devvm-abc".to_string()));
    }

    #[test]
    fn kata_commands_exec_in_the_owner_container() {
        let b = Backend::Kata { runtime: "kata".into() };
        let (_, a) = host_command(&b, "u_1", "/workspace", None, &["id".into()], true);
        assert_eq!(a[..4], ["exec", "-i", "-w", "/workspace"]);
        assert_eq!(a[4], container_name("u_1"));
        assert_eq!(a[5], "id");
    }
}
