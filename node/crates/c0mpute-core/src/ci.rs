//! CI on the network (`c0mpute ci`, docs/ci.md): the `[ci]` table of a
//! repository's `c0mpute.toml` names jobs, and each job runs as one
//! `container.run` job (DIP 0033) on a trusted builder, with the commit's
//! tree copied into the workdir. No protocol of its own: this is a planner
//! and a runner on the buyer side.
//!
//! ```toml
//! [ci]
//! image = "node:22"
//!
//! [ci.jobs.test]
//! run = ["npm ci", "npm test"]
//!
//! [ci.jobs.image]
//! dockerfile = "Dockerfile"
//! needs = ["test"]
//! ```

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use serde::Deserialize;
use serde_json::json;

use crate::config::Config;
use crate::container_run::{self, BuildSpec, Progress, Request};

/// The longest `sh -c` script one job may carry (one `cmd` argument, DIP 0033).
pub const MAX_SCRIPT_BYTES: usize = 8192;
/// Most jobs in one `[ci]` table.
pub const MAX_JOBS: usize = 64;

/// `run = "make test"` or `run = ["npm ci", "npm test"]`.
#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(untagged)]
pub enum Steps {
    One(String),
    Many(Vec<String>),
}

impl Steps {
    pub fn list(&self) -> Vec<&str> {
        match self {
            Steps::One(s) => vec![s.as_str()],
            Steps::Many(v) => v.iter().map(String::as_str).collect(),
        }
    }
}

/// `[ci]` in `c0mpute.toml`. Keys here are the defaults for every job.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CiSection {
    /// Image jobs run in: pinned (`name@sha256:...`) or a tag (`node:22`,
    /// resolved on the builder).
    pub image: Option<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    pub timeout_secs: Option<u64>,
    pub cpus: Option<f64>,
    pub memory_mb: Option<u64>,
    pub disk_mb: Option<u64>,
    pub network: Option<bool>,
    #[serde(default)]
    pub jobs: BTreeMap<String, Job>,
}

/// `[ci.jobs.<name>]`.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Job {
    pub image: Option<String>,
    /// Build this Dockerfile from the repository and run in the result (or,
    /// with no `run`, only check that it builds).
    pub dockerfile: Option<String>,
    pub target: Option<String>,
    #[serde(default)]
    pub build_args: BTreeMap<String, String>,
    pub run: Option<Steps>,
    /// Jobs that must pass first.
    #[serde(default)]
    pub needs: Vec<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    /// Paths to bring back (relative to the workdir, or absolute).
    #[serde(default)]
    pub outputs: Vec<String>,
    pub workdir: Option<String>,
    /// Copy the repository into the workdir before `run` (default true).
    pub checkout: Option<bool>,
    pub timeout_secs: Option<u64>,
    pub cpus: Option<f64>,
    pub memory_mb: Option<u64>,
    pub disk_mb: Option<u64>,
    pub network: Option<bool>,
}

#[derive(Deserialize)]
struct Root {
    ci: Option<CiSection>,
}

fn valid_name(n: &str) -> bool {
    !n.is_empty()
        && n.len() <= 64
        && n.chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
        && !n.starts_with('-')
}

/// An image reference safe to write after `FROM`: no whitespace, no control
/// characters, nothing that starts an option.
pub fn valid_image_ref(r: &str) -> bool {
    !r.is_empty()
        && r.len() <= 256
        && !r.starts_with('-')
        && r.chars()
            .all(|c| c.is_ascii_alphanumeric() || "./:_-@".contains(c))
}

/// The `[ci]` table of a `c0mpute.toml`, checked. `None`: the file has none.
pub fn parse(toml_text: &str) -> Result<Option<CiSection>> {
    let root: Root = toml::from_str(toml_text).context("c0mpute.toml")?;
    let Some(ci) = root.ci else { return Ok(None) };
    validate(&ci)?;
    Ok(Some(ci))
}

pub fn validate(ci: &CiSection) -> Result<()> {
    if ci.jobs.is_empty() {
        bail!("[ci] has no jobs: add a [ci.jobs.<name>] table with `run`");
    }
    if ci.jobs.len() > MAX_JOBS {
        bail!("[ci] holds at most {MAX_JOBS} jobs");
    }
    if let Some(i) = &ci.image
        && !valid_image_ref(i)
    {
        bail!("[ci] image {i:?} is not an image reference");
    }
    for (name, job) in &ci.jobs {
        if !valid_name(name) {
            bail!("job name {name:?}: use 1-64 letters, digits, _ or -");
        }
        if job.image.is_some() && job.dockerfile.is_some() {
            bail!("job {name}: give `image` or `dockerfile`, not both");
        }
        if let Some(i) = &job.image
            && !valid_image_ref(i)
        {
            bail!("job {name}: image {i:?} is not an image reference");
        }
        if job.run.is_none() && job.dockerfile.is_none() {
            bail!("job {name}: needs `run` (commands) or `dockerfile` (a build)");
        }
        if let Some(run) = &job.run {
            let steps = run.list();
            if steps.is_empty() || steps.iter().any(|s| s.trim().is_empty()) {
                bail!("job {name}: `run` has an empty step");
            }
            if script(&steps).len() > MAX_SCRIPT_BYTES {
                bail!(
                    "job {name}: `run` is longer than {MAX_SCRIPT_BYTES} bytes; put the steps in a script in the repository and run that"
                );
            }
        } else if !job.outputs.is_empty() {
            bail!("job {name}: `outputs` needs `run` (a build-only job returns nothing)");
        }
        for need in &job.needs {
            if need == name {
                bail!("job {name} needs itself");
            }
            if !ci.jobs.contains_key(need) {
                bail!("job {name} needs {need:?}, which is not a job");
            }
        }
    }
    order(ci, &[]).map(|_| ())
}

/// Jobs in an order that runs every job after its needs (ties by name).
/// `only` keeps the named jobs and what they need.
pub fn order(ci: &CiSection, only: &[String]) -> Result<Vec<String>> {
    let mut wanted: BTreeSet<&str> = BTreeSet::new();
    if only.is_empty() {
        wanted.extend(ci.jobs.keys().map(String::as_str));
    } else {
        let mut stack: Vec<&str> = Vec::new();
        for o in only {
            let Some((k, _)) = ci.jobs.get_key_value(o) else {
                bail!(
                    "no job {o:?} in [ci] (jobs: {})",
                    ci.jobs.keys().cloned().collect::<Vec<_>>().join(", ")
                );
            };
            stack.push(k.as_str());
        }
        while let Some(n) = stack.pop() {
            if wanted.insert(n) {
                stack.extend(ci.jobs[n].needs.iter().map(String::as_str));
            }
        }
    }
    let mut done: Vec<String> = Vec::new();
    let mut placed: BTreeSet<&str> = BTreeSet::new();
    while placed.len() < wanted.len() {
        let next: Vec<&str> = wanted
            .iter()
            .copied()
            .filter(|n| !placed.contains(n))
            .filter(|n| {
                ci.jobs[*n]
                    .needs
                    .iter()
                    .all(|d| placed.contains(d.as_str()))
            })
            .collect();
        if next.is_empty() {
            let stuck: Vec<&str> = wanted
                .iter()
                .copied()
                .filter(|n| !placed.contains(n))
                .collect();
            bail!("`needs` forms a cycle among: {}", stuck.join(", "));
        }
        for n in next {
            placed.insert(n);
            done.push(n.to_string());
        }
    }
    Ok(done)
}

fn sh_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// The `sh -c` script for a job's steps: stop at the first failure, and
/// print each step before it runs so the log reads like a transcript.
pub fn script(steps: &[&str]) -> String {
    let mut s = String::from("set -e\n");
    for step in steps {
        let first = step.lines().next().unwrap_or("");
        s.push_str(&format!(
            "printf '%s\\n' {}\n",
            sh_quote(&format!("$ {first}"))
        ));
        s.push_str(step);
        s.push('\n');
    }
    s
}

/// Who runs the jobs, and what the run adds to every job.
#[derive(Clone, Default)]
pub struct RunOptions {
    pub builders: Vec<String>,
    pub any_worker: bool,
    pub max_price_usd: f64,
    /// Jobs at once (at least 1). Keep it within your builders' job slots.
    pub parallel: usize,
    /// Run these jobs and what they need (empty = all).
    pub only: Vec<String>,
    /// Added to every job's environment (visible to the builder).
    pub env: BTreeMap<String, String>,
    /// The commit and ref under test, exported as `C0MPUTE_SHA` / `C0MPUTE_REF`.
    pub sha: Option<String>,
    pub git_ref: Option<String>,
    /// Post a commit status per job to GitHub.
    pub github: Option<GithubStatus>,
}

/// The `container.run` request for one job. `tag_context` builds the
/// one-line context an unpinned image needs (see [`tag_context`]).
pub fn request_for(
    ci: &CiSection,
    name: &str,
    src: &Path,
    opts: &RunOptions,
    tag_context: &dyn Fn(&str) -> Result<PathBuf>,
) -> Result<Request> {
    let job = ci
        .jobs
        .get(name)
        .with_context(|| format!("no job {name:?}"))?;
    let mut env = ci.env.clone();
    env.extend(job.env.clone());
    env.extend(opts.env.clone());
    env.insert("CI".into(), "true".into());
    env.insert("C0MPUTE_CI".into(), "true".into());
    env.insert("C0MPUTE_CI_JOB".into(), name.to_string());
    if let Some(sha) = &opts.sha {
        env.insert("C0MPUTE_SHA".into(), sha.clone());
    }
    if let Some(r) = &opts.git_ref {
        env.insert("C0MPUTE_REF".into(), r.clone());
    }
    let cmd = match &job.run {
        Some(run) => vec!["sh".to_string(), "-c".to_string(), script(&run.list())],
        None => Vec::new(),
    };
    let runs = !cmd.is_empty();
    let mut req = Request {
        cmd,
        env: if runs { env } else { BTreeMap::new() },
        outputs: job.outputs.clone(),
        workdir: if runs { job.workdir.clone() } else { None },
        cpus: job.cpus.or(ci.cpus),
        memory_mb: job.memory_mb.or(ci.memory_mb),
        disk_mb: job.disk_mb.or(ci.disk_mb),
        timeout_secs: job.timeout_secs.or(ci.timeout_secs),
        network: job.network.or(ci.network),
        builders: opts.builders.clone(),
        any_worker: opts.any_worker,
        max_price_usd: opts.max_price_usd,
        // CI never needs the image itself, only whether it built.
        leave_image: true,
        ..Default::default()
    };
    if runs && job.checkout.unwrap_or(true) {
        req.input = Some(src.to_path_buf());
    }
    if let Some(dockerfile) = &job.dockerfile {
        req.context = Some(src.to_path_buf());
        req.build = Some(BuildSpec {
            dockerfile: dockerfile.clone(),
            build_args: job.build_args.clone(),
            target: job.target.clone(),
        });
        return Ok(req);
    }
    let image = job
        .image
        .clone()
        .or_else(|| ci.image.clone())
        .unwrap_or_else(|| crate::exec::DEFAULT_IMAGE.to_string());
    if container_run::valid_pinned_image(&image) {
        req.image = Some(image);
    } else {
        // A tag is not a pinned image, and a run step takes pinned images
        // only: build `FROM <tag>` on the builder and run in that.
        req.context = Some(tag_context(&image)?);
        req.build = Some(BuildSpec {
            dockerfile: "Dockerfile".into(),
            ..Default::default()
        });
    }
    Ok(req)
}

/// A build context holding only `FROM <image>`, packed into `dir`.
pub fn tag_context(image: &str, dir: &Path) -> Result<PathBuf> {
    if !valid_image_ref(image) {
        bail!("{image:?} is not an image reference");
    }
    let safe: String = image
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
        .collect();
    let dest = dir.join(format!("from-{safe}.tar.gz"));
    if dest.exists() {
        return Ok(dest);
    }
    let ctx = dir.join(format!("from-{safe}"));
    std::fs::create_dir_all(&ctx)?;
    std::fs::write(ctx.join("Dockerfile"), format!("FROM {image}\n"))?;
    container_run::pack_dir(&ctx, &dest, false)?;
    let _ = std::fs::remove_dir_all(&ctx);
    Ok(dest)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Status {
    Passed,
    Failed,
    Skipped,
}

impl Status {
    pub fn as_str(self) -> &'static str {
        match self {
            Status::Passed => "passed",
            Status::Failed => "failed",
            Status::Skipped => "skipped",
        }
    }
}

/// How one job ended.
#[derive(Clone, Debug)]
pub struct JobReport {
    pub name: String,
    pub status: Status,
    pub secs: u64,
    pub worker: String,
    pub job_id: String,
    pub exit_code: Option<i64>,
    pub error: Option<String>,
    pub log_tail: String,
    /// Output tarballs `(path asked for, local tar.gz)`; the caller unpacks
    /// or removes them.
    pub outputs: Vec<(String, PathBuf)>,
}

impl JobReport {
    fn skipped(name: &str, why: String) -> Self {
        Self {
            name: name.to_string(),
            status: Status::Skipped,
            secs: 0,
            worker: String::new(),
            job_id: String::new(),
            exit_code: None,
            error: Some(why),
            log_tail: String::new(),
            outputs: Vec::new(),
        }
    }

    /// One line for a person: `test passed in 42s on 12D3...`.
    pub fn line(&self) -> String {
        match self.status {
            Status::Skipped => format!(
                "{} skipped{}",
                self.name,
                self.error
                    .as_deref()
                    .map(|e| format!(" ({e})"))
                    .unwrap_or_default()
            ),
            s => format!(
                "{} {} in {}s{}{}",
                self.name,
                s.as_str(),
                self.secs,
                if self.worker.is_empty() {
                    String::new()
                } else {
                    format!(" on {}", self.worker)
                },
                match (&self.error, self.exit_code) {
                    (Some(e), _) if s == Status::Failed => format!(": {e}"),
                    (None, Some(c)) if s == Status::Failed => format!(": exit code {c}"),
                    _ => String::new(),
                }
            ),
        }
    }

    pub fn json(&self) -> serde_json::Value {
        json!({
            "job": self.name,
            "status": self.status.as_str(),
            "secs": self.secs,
            "worker": self.worker,
            "job_id": self.job_id,
            "exit_code": self.exit_code,
            "error": self.error,
            "log_tail": self.log_tail,
        })
    }
}

pub fn all_passed(reports: &[JobReport]) -> bool {
    !reports.is_empty() && reports.iter().all(|r| r.status == Status::Passed)
}

/// Commit statuses on GitHub (`c0mpute/<job>`), so a pull request shows the
/// checks with no Actions run.
#[derive(Clone, Debug)]
pub struct GithubStatus {
    /// `owner/repo`.
    pub repo: String,
    pub sha: String,
    pub token: String,
    /// `https://api.github.com`, or a GitHub Enterprise API root.
    pub api: String,
}

impl GithubStatus {
    /// `state`: pending, success, failure or error.
    pub async fn post(&self, context: &str, state: &str, description: &str) -> Result<()> {
        let description: String = description.chars().take(140).collect();
        let url = format!(
            "{}/repos/{}/statuses/{}",
            self.api.trim_end_matches('/'),
            self.repo,
            self.sha
        );
        let res = reqwest::Client::new()
            .post(&url)
            .header("User-Agent", "c0mpute-ci")
            .header("Accept", "application/vnd.github+json")
            .bearer_auth(&self.token)
            .timeout(Duration::from_secs(30))
            .json(&json!({
                "state": state,
                "context": format!("c0mpute/{context}"),
                "description": description,
            }))
            .send()
            .await
            .context("reach the GitHub API")?;
        if !res.status().is_success() {
            let status = res.status();
            let body: String = res
                .text()
                .await
                .unwrap_or_default()
                .chars()
                .take(200)
                .collect();
            bail!("GitHub refused the status for {context} ({status}): {body}");
        }
        Ok(())
    }

    async fn report(&self, r: &JobReport, progress: &Progress) {
        let (state, text) = match r.status {
            Status::Passed => ("success", format!("passed in {}s", r.secs)),
            Status::Failed => (
                "failure",
                match (&r.error, r.exit_code) {
                    (Some(e), _) => format!("failed: {e}"),
                    (None, Some(c)) => format!("failed: exit code {c}"),
                    _ => "failed".to_string(),
                },
            ),
            Status::Skipped => (
                "failure",
                format!(
                    "skipped: {}",
                    r.error.as_deref().unwrap_or("a needed job failed")
                ),
            ),
        };
        if let Err(e) = self.post(&r.name, state, &text).await {
            progress(&format!("{e:#}"));
        }
    }
}

fn unique() -> String {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("{}-{nanos}", std::process::id())
}

fn prefixed(progress: &Progress, name: &str) -> Progress {
    let progress = progress.clone();
    let name = name.to_string();
    std::sync::Arc::new(move |line: &str| progress(&format!("[{name}] {line}")))
}

async fn run_one(
    net: std::sync::Arc<c0mpute_net::Libp2pNetwork>,
    store: c0mpute_store::ChunkStore,
    name: String,
    req: Request,
    out_dir: PathBuf,
    progress: Progress,
) -> JobReport {
    let started = Instant::now();
    let res = container_run::submit(net, store, req, &out_dir, prefixed(&progress, &name)).await;
    let secs = started.elapsed().as_secs();
    match res {
        Ok(o) => {
            let ok = o.ok();
            let tail = ["log_tail", "build_log_tail"]
                .iter()
                .filter_map(|k| o.result[*k].as_str())
                .find(|t| !t.is_empty())
                .unwrap_or("")
                .to_string();
            JobReport {
                name,
                status: if ok { Status::Passed } else { Status::Failed },
                secs,
                worker: o.worker.clone(),
                job_id: o.job_id.clone(),
                exit_code: o.result["exit_code"].as_i64(),
                error: o.result["error"].as_str().map(str::to_string),
                log_tail: tail,
                outputs: o.outputs,
            }
        }
        Err(e) => JobReport {
            name,
            status: Status::Failed,
            secs,
            worker: String::new(),
            job_id: String::new(),
            exit_code: None,
            error: Some(format!("{e:#}")),
            log_tail: String::new(),
            outputs: Vec::new(),
        },
    }
}

/// Run the jobs of `ci` against the tree in `src` (a tar / tar.gz of the
/// commit). Returns one report per selected job, in run order. An `Err` is
/// a run that could not start (bad options, no network), never a failed job.
pub async fn run(
    cfg: Config,
    ci: &CiSection,
    src: &Path,
    opts: RunOptions,
    progress: Progress,
) -> Result<Vec<JobReport>> {
    validate(ci)?;
    order(ci, &opts.only)?;
    if opts.builders.is_empty() && !opts.any_worker {
        bail!(
            "no trusted builders: add one with `c0mpute containers add-builder <peer id|multiaddr>` (or set C0MPUTE_BUILDERS), or pass --any-worker"
        );
    }
    let id_dir = container_run::identity_dir();
    let scratch = id_dir.join("tmp").join(format!("ci-{}", unique()));
    let _lock = container_run::lock_identity(&id_dir, &progress)?;
    let supervisor = crate::Supervisor::boot_with_identity(cfg, id_dir.clone()).await?;
    progress(&format!(
        "buyer {} joining the network",
        supervisor.libp2p.peer_id()
    ));
    tokio::time::sleep(Duration::from_secs(5)).await;
    run_on(
        supervisor.libp2p.clone(),
        supervisor.store.clone(),
        ci,
        src,
        opts,
        &scratch,
        progress,
    )
    .await
}

/// [`run`] on a node that is already on the network. `scratch` holds the
/// run's temporary files; output tarballs stay in `scratch/job-<name>`.
pub async fn run_on(
    net: std::sync::Arc<c0mpute_net::Libp2pNetwork>,
    store: c0mpute_store::ChunkStore,
    ci: &CiSection,
    src: &Path,
    opts: RunOptions,
    scratch: &Path,
    progress: Progress,
) -> Result<Vec<JobReport>> {
    validate(ci)?;
    let names = order(ci, &opts.only)?;
    if opts.builders.is_empty() && !opts.any_worker {
        bail!("no trusted builders");
    }
    std::fs::create_dir_all(scratch)?;
    // Every request is built before anything is sent: a bad job stops the
    // run here, not after its neighbours already ran.
    let tag_dir = scratch.to_path_buf();
    let make_tag = move |image: &str| tag_context(image, &tag_dir);
    let mut requests: BTreeMap<String, Request> = BTreeMap::new();
    for n in &names {
        requests.insert(n.clone(), request_for(ci, n, src, &opts, &make_tag)?);
    }
    let result = async {
        if let Some(gh) = &opts.github {
            for n in &names {
                if let Err(e) = gh.post(n, "pending", "queued on c0mpute").await {
                    progress(&format!("{e:#}"));
                }
            }
        }
        let parallel = opts.parallel.max(1);
        let mut reports: BTreeMap<String, JobReport> = BTreeMap::new();
        let mut pending: Vec<String> = names.clone();
        while !pending.is_empty() {
            // Skip what can no longer run, then take the jobs whose needs passed.
            let mut ready = Vec::new();
            let mut rest = Vec::new();
            let mut skipped_any = false;
            for n in pending {
                let needs = &ci.jobs[&n].needs;
                if let Some(bad) = needs
                    .iter()
                    .find(|d| reports.get(*d).is_some_and(|r| r.status != Status::Passed))
                {
                    let r = JobReport::skipped(&n, format!("{bad} did not pass"));
                    progress(&r.line());
                    if let Some(gh) = &opts.github {
                        gh.report(&r, &progress).await;
                    }
                    reports.insert(n, r);
                    skipped_any = true;
                } else if needs.iter().all(|d| reports.contains_key(d)) && ready.len() < parallel {
                    ready.push(n);
                } else {
                    rest.push(n);
                }
            }
            pending = rest;
            if ready.is_empty() {
                // A skip can make the jobs behind it skippable on the next pass.
                if pending.is_empty() || skipped_any {
                    continue;
                }
                bail!("ci planner is stuck on: {}", pending.join(", "));
            }
            let mut wave = Vec::new();
            for n in ready {
                progress(&format!("[{n}] starting"));
                let req = requests.remove(&n).expect("request built above");
                wave.push(run_one(
                    net.clone(),
                    store.clone(),
                    n.clone(),
                    req,
                    scratch.join(format!("job-{n}")),
                    progress.clone(),
                ));
            }
            for r in futures::future::join_all(wave).await {
                progress(&r.line());
                if let Some(gh) = &opts.github {
                    gh.report(&r, &progress).await;
                }
                reports.insert(r.name.clone(), r);
            }
        }
        Ok(names
            .iter()
            .filter_map(|n| reports.remove(n))
            .collect::<Vec<_>>())
    }
    .await;
    // Output tarballs live under scratch/job-<name>; keep those, drop the rest.
    if let Ok(entries) = std::fs::read_dir(scratch) {
        for e in entries.flatten() {
            if !e.file_name().to_string_lossy().starts_with("job-") {
                let p = e.path();
                let _ = if p.is_dir() {
                    std::fs::remove_dir_all(&p)
                } else {
                    std::fs::remove_file(&p)
                };
            }
        }
    }
    if result.is_err() {
        let _ = std::fs::remove_dir_all(scratch);
    }
    result
}

/// Remove what a run left on disk (the output tarballs).
pub fn discard_outputs(reports: &[JobReport]) {
    let mut dirs = BTreeSet::new();
    for r in reports {
        for (_, file) in &r.outputs {
            let _ = std::fs::remove_file(file);
            if let Some(d) = file.parent() {
                dirs.insert(d.to_path_buf());
            }
        }
    }
    for d in dirs {
        let _ = std::fs::remove_dir(&d);
        if let Some(parent) = d.parent() {
            let _ = std::fs::remove_dir(parent);
        }
    }
}

/// `git archive` of `rev` as a tar.gz at `dest`, run in `repo` (a work tree
/// or a bare repository).
pub fn archive_commit(repo: &Path, rev: &str, dest: &Path) -> Result<()> {
    let out = std::process::Command::new("git")
        .arg("-C")
        .arg(repo)
        .args(["archive", "--format=tar.gz", "-o"])
        .arg(dest)
        .arg(rev)
        .output()
        .context("run git")?;
    if !out.status.success() {
        bail!(
            "git archive {rev}: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        );
    }
    Ok(())
}

/// `git config c0mpute.ci` is not set to false.
pub fn push_enabled(local: &crate::git::client::Local) -> bool {
    local
        .git(&["config", "--bool", "c0mpute.ci"])
        .map(|v| v != "false")
        .unwrap_or(true)
}

/// CI for a pushed commit (the git remote helper calls this when a push
/// moves the default branch). `None`: the commit has no `[ci]`. `Some(true)`:
/// every job passed.
pub async fn run_for_push(local: &crate::git::client::Local, sha: &str) -> Result<Option<bool>> {
    let Ok(text) = local.git(&["show", &format!("{sha}:c0mpute.toml")]) else {
        return Ok(None);
    };
    let Some(ci) = parse(&text)? else {
        return Ok(None);
    };
    let cfg = Config::load_or_default(&crate::config::default_config_path())?;
    let builders = cfg.containers.builders_with_env();
    if builders.is_empty() {
        bail!(
            "the commit has a [ci] table but this machine has no builders: `c0mpute containers add-builder <peer id|multiaddr>`, or turn CI off for this repo with `git config c0mpute.ci false`"
        );
    }
    let dir = local
        .git_dir
        .join(format!("c0mpute-ci-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir)?;
    let src = dir.join("commit.tar.gz");
    let res = async {
        local.git(&[
            "archive",
            "--format=tar.gz",
            "-o",
            &src.to_string_lossy(),
            sha,
        ])?;
        let short = &sha[..12.min(sha.len())];
        eprintln!(
            "c0mpute: ci for {short}: {} job(s) on {} builder(s)",
            ci.jobs.len(),
            builders.len()
        );
        let progress: Progress = std::sync::Arc::new(|line: &str| eprintln!("c0mpute: ci {line}"));
        let opts = RunOptions {
            builders,
            parallel: 1,
            sha: Some(sha.to_string()),
            ..Default::default()
        };
        run(cfg, &ci, &src, opts, progress).await
    }
    .await;
    let _ = std::fs::remove_dir_all(&dir);
    let reports = res?;
    for r in reports.iter().filter(|r| r.status == Status::Failed) {
        if !r.log_tail.is_empty() {
            eprintln!("--- {} ---\n{}", r.name, r.log_tail.trim_end());
        }
    }
    discard_outputs(&reports);
    Ok(Some(all_passed(&reports)))
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = r#"
[app]
name = "api"

[ci]
image = "node:22"
env = { NODE_ENV = "test" }
timeout_secs = 900

[ci.jobs.lint]
run = "npm run lint"

[ci.jobs.test]
run = ["npm ci", "npm test"]
needs = ["lint"]
env = { CI_FLAG = "1" }
outputs = ["coverage"]

[ci.jobs.image]
dockerfile = "docker/Dockerfile"
needs = ["test"]

[ci.jobs.pinned]
image = "alpine@sha256:0000000000000000000000000000000000000000000000000000000000000000"
run = "true"
checkout = false
"#;

    fn sample() -> CiSection {
        parse(SAMPLE).unwrap().unwrap()
    }

    fn no_tag(_: &str) -> Result<PathBuf> {
        Ok(PathBuf::from("/tmp/from.tar.gz"))
    }

    #[test]
    fn a_manifest_without_ci_is_none() {
        assert!(parse("[app]\nname = \"x\"\n").unwrap().is_none());
        assert!(parse("").unwrap().is_none());
    }

    #[test]
    fn jobs_run_after_their_needs() {
        let ci = sample();
        assert_eq!(
            order(&ci, &[]).unwrap(),
            ["lint", "pinned", "test", "image"]
        );
        assert_eq!(order(&ci, &["test".into()]).unwrap(), ["lint", "test"]);
        assert!(order(&ci, &["nope".into()]).is_err());
    }

    #[test]
    fn bad_manifests_are_refused() {
        for (toml, why) in [
            ("[ci]\n", "no jobs"),
            ("[ci.jobs.a]\n", "run"),
            ("[ci.jobs.a]\nrun = \"x\"\nneeds = [\"b\"]\n", "not a job"),
            ("[ci.jobs.a]\nrun = \"x\"\nneeds = [\"a\"]\n", "itself"),
            (
                "[ci.jobs.a]\nrun = \"x\"\nneeds = [\"b\"]\n[ci.jobs.b]\nrun = \"x\"\nneeds = [\"a\"]\n",
                "cycle",
            ),
            ("[ci.jobs.a]\nrun = \"x\"\nimage = \"a b\"\n", "image"),
            (
                "[ci.jobs.a]\nrun = \"x\"\nimage = \"a\"\ndockerfile = \"D\"\n",
                "not both",
            ),
            (
                "[ci.jobs.a]\ndockerfile = \"D\"\noutputs = [\"x\"]\n",
                "outputs",
            ),
            ("[ci.jobs.a]\nrun = \"x\"\nrnu = 1\n", "unknown field"),
            ("[ci.jobs.\"a b\"]\nrun = \"x\"\n", "job name"),
            ("[ci.jobs.a]\nrun = [\"ok\", \" \"]\n", "empty step"),
        ] {
            let err = format!("{:#}", parse(toml).unwrap_err());
            assert!(err.contains(why), "{toml:?} -> {err}");
        }
        let long = format!("[ci.jobs.a]\nrun = \"{}\"\n", "x".repeat(MAX_SCRIPT_BYTES));
        assert!(parse(&long).is_err());
    }

    #[test]
    fn an_image_ref_cannot_carry_a_second_dockerfile_line() {
        assert!(valid_image_ref("ghcr.io/acme/app:1.2_3@sha256:abc"));
        for bad in ["", "-x", "a\nRUN id", "a b", "a;b", "a$(id)"] {
            assert!(!valid_image_ref(bad), "{bad:?}");
        }
    }

    #[test]
    fn steps_stop_at_the_first_failure_and_echo() {
        let s = script(&["npm ci", "echo 'it''s'"]);
        assert!(s.starts_with("set -e\n"));
        assert!(s.contains("printf '%s\\n' '$ npm ci'\nnpm ci\n"));
        assert!(s.contains("'$ echo '\\''it'\\'''\\''s'\\'''"));
    }

    #[test]
    fn a_tag_image_becomes_a_from_build_and_a_pinned_one_runs_directly() {
        let ci = sample();
        let src = Path::new("/tmp/src.tar.gz");
        let opts = RunOptions {
            builders: vec!["b".into()],
            sha: Some("abc".into()),
            env: [("EXTRA".to_string(), "1".to_string())].into(),
            ..Default::default()
        };
        let test = request_for(&ci, "test", src, &opts, &no_tag).unwrap();
        assert_eq!(test.context.as_deref(), Some(Path::new("/tmp/from.tar.gz")));
        assert_eq!(test.build.as_ref().unwrap().dockerfile, "Dockerfile");
        assert!(test.image.is_none());
        assert_eq!(test.input.as_deref(), Some(src));
        assert_eq!(test.cmd[..2], ["sh", "-c"]);
        assert_eq!(test.outputs, ["coverage"]);
        assert_eq!(test.timeout_secs, Some(900));
        for (k, v) in [
            ("NODE_ENV", "test"),
            ("CI_FLAG", "1"),
            ("EXTRA", "1"),
            ("CI", "true"),
            ("C0MPUTE_CI_JOB", "test"),
            ("C0MPUTE_SHA", "abc"),
        ] {
            assert_eq!(test.env.get(k).map(String::as_str), Some(v), "{k}");
        }
        assert_eq!(test.builders, ["b"]);

        let pinned = request_for(&ci, "pinned", src, &opts, &no_tag).unwrap();
        assert!(pinned.image.as_deref().unwrap().contains("@sha256:"));
        assert!(pinned.build.is_none() && pinned.context.is_none());
        assert!(pinned.input.is_none(), "checkout = false");

        let image = request_for(&ci, "image", src, &opts, &no_tag).unwrap();
        assert!(image.cmd.is_empty(), "a build-only job");
        assert_eq!(image.context.as_deref(), Some(src));
        assert_eq!(
            image.build.as_ref().unwrap().dockerfile,
            "docker/Dockerfile"
        );
        assert!(image.input.is_none() && image.env.is_empty());
    }

    #[test]
    fn every_request_passes_the_container_run_spec_rules() {
        // The same shape container_run::spec_for sends, minus the blobs.
        let ci = sample();
        let opts = RunOptions::default();
        for name in ci.jobs.keys() {
            let r = request_for(&ci, name, Path::new("/s"), &opts, &no_tag).unwrap();
            let mut spec = json!({"v": 1, "mode": if r.cmd.is_empty() { "build" } else { "run" }});
            if let Some(b) = &r.build {
                spec["build"] = json!(b);
                spec["context_hash"] = json!("0".repeat(64));
                spec["context_size"] = json!(1);
                spec["context_provider_peer_id"] = json!("p");
            }
            if let Some(i) = &r.image {
                spec["image"] = json!(i);
            }
            if !r.cmd.is_empty() {
                spec["cmd"] = json!(r.cmd);
                spec["env"] = json!(r.env);
            }
            if !r.outputs.is_empty() {
                spec["outputs"] = json!(r.outputs);
            }
            if let Err(e) = container_run::parse_spec(&spec) {
                // Blob fields differ by transport; anything else is ours.
                assert!(e.contains("context"), "{name}: {e}");
            }
        }
    }

    #[test]
    fn report_lines_read_like_a_sentence() {
        let mut r = JobReport::skipped("deploy", "test did not pass".into());
        assert_eq!(r.line(), "deploy skipped (test did not pass)");
        r.status = Status::Failed;
        r.error = None;
        r.exit_code = Some(2);
        r.secs = 7;
        r.worker = "12D3".into();
        assert_eq!(r.line(), "deploy failed in 7s on 12D3: exit code 2");
        r.status = Status::Passed;
        assert_eq!(r.line(), "deploy passed in 7s on 12D3");
        assert!(all_passed(&[r.clone()]));
        assert!(!all_passed(&[]));
    }
}
