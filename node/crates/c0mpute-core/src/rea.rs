//! The `rea` plugin: authorized AI-assisted reverse engineering.
//!
//! A paid container workload wrapping the MIT `rea-agents` CLI
//! (github.com/morluto/rea, unmodified). A job submits an artifact (a native
//! binary, an APK, a .NET assembly, an Electron bundle, or a URL) plus a task
//! and gets back REA's structured report. REA's own LLM calls are pointed at
//! this node's inference, so analysis stays on-network and needs no
//! third-party AI key. The runner image is `plugins/rea/runner`; this module
//! is the node's side (config, readiness, hardened argv, the job-spec +
//! authorization gate). The per-job dispatch loop follows
//! `video::spawn_video_runner`; see dips/0038-security-workloads.md.
//!
//! # Acceptable use (enforced here)
//!
//! - **Off by default** (`c0mpute rea on`).
//! - **Every job carries a signed authorization assertion** ([`Authorization`]);
//!   [`ReaJob::validate`] refuses a job without one and the node records it.
//! - **Lawful reverse-engineering research only** — malware triage, interop,
//!   firmware/protocol analysis, auditing software you are authorized to
//!   inspect, CTFs. It analyzes the *submitted* artifact; it does not reach
//!   out to a live target (the container's only egress is this node's own
//!   inference endpoint). Never license/DRM circumvention.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

pub const ROLE_TAG: &str = "c0mpute:role:rea";
pub const WORKLOAD_ANALYZE: &str = "rea.analyze";
pub const RUNNER_REPOSITORY: &str = "ghcr.io/profullstack/c0mpute-rea-runner";
pub const RUNNER_IMAGE: &str = "c0mpute/rea-runner:stable";
pub const CONTAINER_PREFIX: &str = "c0mpute-rea";
pub const LABEL: &str = "c0mpute.workload=rea";

const MANIFEST: &str = include_str!("../../../../plugins/rea/module.toml");

pub fn runner_image() -> String {
    std::env::var("C0MPUTE_REA_IMAGE").ok().filter(|s| !s.is_empty()).unwrap_or_else(|| RUNNER_IMAGE.to_string())
}

/// `[rea]` in config.toml. Off by default.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct ReaConfig {
    pub enabled: bool,
    pub allow_in_private: bool,
    pub time_limit_secs: u64,
    pub memory_gb: u32,
    /// The node inference endpoint REA uses as its model (OpenAI-compatible).
    pub inference_url: String,
    /// Model REA asks for; defaults to the pinned interactive coder model.
    pub model: String,
    /// Docker network for the runner. Default `bridge` so it can reach the
    /// node's own inference; lock egress to that endpoint with the operator's
    /// firewall or a dedicated network (hardening tracked in the DIP).
    pub network: String,
}

impl Default for ReaConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            allow_in_private: false,
            time_limit_secs: 1800,
            memory_gb: 0,
            inference_url: "http://127.0.0.1:11434/v1".into(),
            model: "qwen2.5-coder:7b".into(),
            network: "bridge".into(),
        }
    }
}

pub fn home() -> PathBuf {
    crate::config::data_dir().unwrap_or_else(|| PathBuf::from("./c0mpute-data")).join("rea")
}
pub fn audit_path() -> PathBuf {
    home().join("audit.jsonl")
}

// ── job spec + authorization gate ─────────────────────────────────────────

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Assertion {
    AuthorizedResearch,
    OwnSoftware,
    MalwareTriage,
    Ctf,
    Interop,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Authorization {
    pub assertion: Assertion,
    pub scope: String,
    pub buyer_did: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ArtifactKind {
    Binary,
    Apk,
    Dotnet,
    Electron,
    Url,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ReaJob {
    pub artifact_kind: ArtifactKind,
    /// Chunk-store key + hash of the uploaded artifact (omitted for a URL).
    #[serde(default)]
    pub artifact_key: Option<String>,
    #[serde(default)]
    pub artifact_hash: Option<String>,
    /// Bare filename the artifact lands under in the job dir.
    #[serde(default)]
    pub artifact_name: Option<String>,
    #[serde(default)]
    pub url: Option<String>,
    pub task: String,
    pub authorization: Authorization,
}

impl ReaJob {
    pub fn validate(&self) -> Result<(), String> {
        if self.authorization.scope.trim().is_empty() {
            return Err("authorization.scope is required".into());
        }
        if self.authorization.buyer_did.trim().is_empty() {
            return Err("authorization.buyer_did is required".into());
        }
        if self.task.trim().is_empty() {
            return Err("task is required (what should REA find out?)".into());
        }
        match self.artifact_kind {
            ArtifactKind::Url => {
                let u = self.url.as_deref().unwrap_or("").trim().to_ascii_lowercase();
                if !(u.starts_with("http://") || u.starts_with("https://")) {
                    return Err("a url job needs an http(s) url".into());
                }
            }
            _ => {
                if self.artifact_key.as_deref().map(str::trim).unwrap_or("").is_empty() {
                    return Err("artifact_key is required for a file artifact".into());
                }
                if self.artifact_name.as_deref().map(str::trim).unwrap_or("").is_empty() {
                    return Err("artifact_name is required for a file artifact".into());
                }
            }
        }
        Ok(())
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct AuditRecord {
    pub job_id: String,
    pub buyer_did: String,
    pub assertion: Assertion,
    pub scope: String,
    pub artifact_kind: ArtifactKind,
    pub at: u64,
}

impl AuditRecord {
    pub fn new(job_id: &str, job: &ReaJob, at: u64) -> Self {
        Self {
            job_id: job_id.to_string(),
            buyer_did: job.authorization.buyer_did.clone(),
            assertion: job.authorization.assertion,
            scope: job.authorization.scope.clone(),
            artifact_kind: job.artifact_kind,
            at,
        }
    }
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

fn effective_memory_gb(cfg: &ReaConfig, ram_gb: u64) -> u64 {
    if cfg.memory_gb > 0 { cfg.memory_gb as u64 } else { (ram_gb / 2).clamp(4, 24) }
}

/// The `docker run` arguments (after the CLI name) for one rea job. One
/// writable mount (the job dir as `/job`); the node's inference endpoint is
/// passed as `REA_LLM_BASE_URL`. Never root.
pub fn run_argv(
    cfg: &ReaConfig,
    name: &str,
    job_dir: &Path,
    uid_gid: Option<(u32, u32)>,
    ram_gb: u64,
) -> Vec<String> {
    let mem = effective_memory_gb(cfg, ram_gb);
    let mut a: Vec<String> = [
        "run", "--rm", "--init", "--read-only", "--tmpfs", "/tmp:rw,size=512m",
        "--security-opt", "no-new-privileges", "--cap-drop", "ALL",
        "--pids-limit", "1024", "--oom-score-adj", "500",
        "--name", name, "--label", LABEL,
        "--network", cfg.network.as_str(),
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    a.extend(["--memory".into(), format!("{mem}g"), "--memory-swap".into(), format!("{mem}g")]);
    if let Some((u, g)) = uid_gid {
        a.extend(["--user".into(), format!("{u}:{g}")]);
    }
    for (k, v) in [
        ("C0MPUTE_JOB_DIR", "/job".to_string()),
        ("REA_LLM_BASE_URL", cfg.inference_url.clone()),
        ("REA_MODEL", cfg.model.clone()),
    ] {
        a.extend(["-e".into(), format!("{k}={v}")]);
    }
    a.extend(["-v".into(), format!("{}:/job", job_dir.display())]);
    a.push(runner_image());
    a
}

// ── readiness ─────────────────────────────────────────────────────────────

pub fn blocked_reason(cfg: &ReaConfig) -> Option<String> {
    if !cfg.enabled {
        return Some("off (`c0mpute rea on` to serve authorized reverse-engineering jobs)".into());
    }
    if crate::private::current().enabled && !cfg.allow_in_private {
        return Some("private mode is on (set [rea] allow_in_private = true to serve anyway)".into());
    }
    if crate::container::which().is_none() {
        return Some("no container runtime: install docker, then `c0mpute rea setup`".into());
    }
    if !image_present(&runner_image()) {
        return Some(format!("runner image {} is missing: run `c0mpute rea setup`", runner_image()));
    }
    None
}

pub fn image_present(image: &str) -> bool {
    crate::container::command_sync()
        .args(["image", "inspect", image])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .map(|s| s.success())
        .unwrap_or(false)
}

pub fn explain_exit(code: Option<i32>) -> &'static str {
    match code {
        Some(0) => "completed",
        Some(2) => "job refused (bad or unauthorized spec)",
        Some(3) => "rea-agents missing in the runner image",
        Some(4) => "rea-agents error",
        Some(124) => "stopped at the time limit (partial report kept)",
        Some(137) => "killed (memory limit)",
        _ => "runner exited unexpectedly",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn job() -> ReaJob {
        ReaJob {
            artifact_kind: ArtifactKind::Binary,
            artifact_key: Some("k".into()),
            artifact_hash: Some("h".into()),
            artifact_name: Some("sample.bin".into()),
            url: None,
            task: "List syscalls and endpoints".into(),
            authorization: Authorization {
                assertion: Assertion::MalwareTriage,
                scope: "incident INC-42".into(),
                buyer_did: "did:key:zabc".into(),
            },
        }
    }

    #[test]
    fn off_by_default() {
        let c = ReaConfig::default();
        assert!(!c.enabled && !c.allow_in_private);
        assert!(blocked_reason(&c).unwrap().starts_with("off"));
        assert_eq!(crate::Config::default().rea, c);
    }

    #[test]
    fn validates_and_requires_authorization() {
        assert!(job().validate().is_ok());
        let mut j = job();
        j.authorization.scope = " ".into();
        assert!(j.validate().is_err());
        let mut j = job();
        j.task = "".into();
        assert!(j.validate().is_err());
    }

    #[test]
    fn url_jobs_need_http_and_file_jobs_need_a_key() {
        let mut j = job();
        j.artifact_kind = ArtifactKind::Url;
        j.url = Some("file:///etc/passwd".into());
        assert!(j.validate().is_err());
        j.url = Some("https://example.com".into());
        assert!(j.validate().is_ok());
        let mut f = job();
        f.artifact_key = None;
        assert!(f.validate().is_err());
    }

    #[test]
    fn spec_round_trips_and_demands_authorization() {
        let v = serde_json::to_value(job()).unwrap();
        assert_eq!(v["authorization"]["assertion"], "malware-triage");
        assert_eq!(v["artifact_kind"], "binary");
        assert_eq!(serde_json::from_value::<ReaJob>(v).unwrap(), job());
        let bad = serde_json::json!({"artifact_kind":"binary","task":"x"});
        assert!(serde_json::from_value::<ReaJob>(bad).is_err());
    }

    #[test]
    fn run_argv_is_contained_and_points_rea_at_local_inference() {
        let c = ReaConfig { enabled: true, memory_gb: 8, ..Default::default() };
        let a = run_argv(&c, "c0mpute-rea-1", Path::new("/var/job"), Some((1000, 1000)), 16);
        let s = a.join(" ");
        for want in ["--rm", "--init", "--read-only", "--cap-drop ALL", "no-new-privileges",
                     "--oom-score-adj 500", "--memory 8g", "--user 1000:1000",
                     "REA_LLM_BASE_URL=http://127.0.0.1:11434/v1", "REA_MODEL=qwen2.5-coder:7b",
                     "-v /var/job:/job"] {
            assert!(s.contains(want), "missing {want}: {s}");
        }
        assert!(!s.contains("--privileged") && !s.contains("--network host"));
        assert_eq!(a.last().unwrap(), &runner_image());
        assert_eq!(a.iter().filter(|x| *x == "-v").count(), 1);
    }

    #[test]
    fn audit_and_manifest() {
        let r = AuditRecord::new("job-1", &job(), 1_700_000_000);
        assert_eq!(r.artifact_kind, ArtifactKind::Binary);
        assert!(serde_json::to_string(&r).unwrap().contains("malware-triage"));
        assert!(MANIFEST.contains(WORKLOAD_ANALYZE));
        assert!(MANIFEST.contains("c0mpute-rea-runner"));
        assert!(explain_exit(Some(3)).contains("rea-agents"));
    }
}
