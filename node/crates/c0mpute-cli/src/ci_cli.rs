//! `c0mpute ci` (docs/ci.md): run the `[ci]` jobs of a repository's
//! `c0mpute.toml` on trusted builders on the network. `run` tests the tree
//! you are in, `watch` polls GitHub repositories and reports each job as a
//! commit status, so a pull request shows checks with no Actions run.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use anyhow::{Context, Result, bail};
use c0mpute_core::ci::{self, CiSection, GithubStatus, JobReport, RunOptions, Status};
use c0mpute_core::config::Config;
use c0mpute_core::container_run::{self, Progress};
use clap::{Args, Subcommand};
use serde_json::{Value, json};

#[derive(Subcommand, Debug)]
pub enum CiCmd {
    /// Run the [ci] jobs of ./c0mpute.toml on your builders. In a git
    /// repository this tests HEAD plus your uncommitted changes to tracked
    /// files; `--ref` tests exactly one commit. Exits 1 when a job fails.
    ///
    ///   c0mpute ci run
    ///   c0mpute ci run --job test --artifacts out
    ///   c0mpute ci run --ref HEAD --github-status
    #[command(verbatim_doc_comment)]
    Run(RunArgs),
    /// The jobs of ./c0mpute.toml in the order they run.
    List {
        #[arg(default_value = ".")]
        dir: PathBuf,
        #[arg(long)]
        json: bool,
    },
    /// Add a starter [ci] table to ./c0mpute.toml, guessed from the project.
    Init {
        #[arg(default_value = ".")]
        dir: PathBuf,
    },
    /// Poll GitHub repositories and run CI on every new commit of the
    /// default branch and of open pull requests from the repository itself
    /// (never forks), reporting each job as a commit status. Needs a token
    /// that may write commit statuses: GH_TOKEN, GITHUB_TOKEN or `gh auth
    /// token`.
    ///
    ///   c0mpute ci watch acme/api acme/web
    ///   c0mpute ci watch acme/api --once        # one pass, for cron
    #[command(verbatim_doc_comment)]
    Watch(WatchArgs),
}

/// Who runs the jobs (shared by run and watch).
#[derive(Args, Debug, Clone)]
pub struct Builders {
    /// Builder to send jobs to: a peer id, or a multiaddr ending in
    /// /p2p/<peer id> (repeat for several). Defaults to `[containers]
    /// builders` and `C0MPUTE_BUILDERS`.
    #[arg(long = "peer", value_name = "PEER_ID|MULTIADDR")]
    pub peers: Vec<String>,
    /// Accept any builder on the network. It sees your source and controls
    /// the result: use only for throwaway work.
    #[arg(long)]
    pub any_worker: bool,
    /// Highest price in USD per job (your own builders bid 0).
    #[arg(long, default_value_t = 0.0)]
    pub max_price: f64,
    /// Jobs at once. Keep it within your builders' job slots
    /// (`[containers] max_jobs`, 1 by default).
    #[arg(long, default_value_t = 1)]
    pub parallel: usize,
    /// Environment variable for every job, KEY=VALUE (repeatable). Visible
    /// to the builder.
    #[arg(short = 'e', long = "env", value_name = "KEY=VALUE")]
    pub env: Vec<String>,
}

#[derive(Args, Debug)]
pub struct RunArgs {
    /// The repository (or any directory with a c0mpute.toml).
    #[arg(default_value = ".")]
    pub dir: PathBuf,
    /// Run this job and what it needs (repeatable). Default: every job.
    #[arg(long = "job", value_name = "NAME")]
    pub jobs: Vec<String>,
    /// Test exactly this commit (its tree and its c0mpute.toml).
    #[arg(long = "ref", value_name = "REV")]
    pub rev: Option<String>,
    /// Unpack each job's `outputs` into DIR/<job>/.
    #[arg(long, value_name = "DIR")]
    pub artifacts: Option<PathBuf>,
    /// Report each job to GitHub as a commit status (`c0mpute/<job>`).
    /// Needs a clean tree or --ref, and GH_TOKEN, GITHUB_TOKEN or `gh`.
    #[arg(long)]
    pub github_status: bool,
    /// owner/repo for --github-status (default: the origin remote).
    #[arg(long, value_name = "OWNER/REPO")]
    pub github_repo: Option<String>,
    /// GitHub API root (GitHub Enterprise: https://host/api/v3).
    #[arg(long, default_value = "https://api.github.com")]
    pub github_api: String,
    #[command(flatten)]
    pub builders: Builders,
    /// Print the result JSON on stdout.
    #[arg(long)]
    pub json: bool,
}

#[derive(Args, Debug)]
pub struct WatchArgs {
    /// Repositories to watch, owner/repo.
    #[arg(required = true, value_name = "OWNER/REPO")]
    pub repos: Vec<String>,
    /// Seconds between polls.
    #[arg(long, default_value_t = 60)]
    pub interval: u64,
    /// Also watch this branch (repeatable). The default branch always is.
    #[arg(long = "branch")]
    pub branches: Vec<String>,
    /// Do not run CI for open pull requests.
    #[arg(long)]
    pub no_prs: bool,
    /// One pass, then exit (1 when a run failed).
    #[arg(long)]
    pub once: bool,
    /// GitHub API root (GitHub Enterprise: https://host/api/v3).
    #[arg(long, default_value = "https://api.github.com")]
    pub github_api: String,
    #[command(flatten)]
    pub builders: Builders,
}

fn kv(list: &[String]) -> Result<BTreeMap<String, String>> {
    let mut out = BTreeMap::new();
    for item in list {
        let (k, v) = item
            .split_once('=')
            .with_context(|| format!("--env {item:?} must be KEY=VALUE"))?;
        out.insert(k.to_string(), v.to_string());
    }
    Ok(out)
}

fn unique() -> String {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("{}-{nanos}", std::process::id())
}

fn scratch() -> Result<PathBuf> {
    let dir = container_run::identity_dir().join("tmp");
    std::fs::create_dir_all(&dir)?;
    Ok(dir)
}

fn git(dir: &Path, args: &[&str]) -> Result<String> {
    let out = std::process::Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .output()
        .context("run git")?;
    if !out.status.success() {
        bail!(
            "git {}: {}",
            args.join(" "),
            String::from_utf8_lossy(&out.stderr).trim()
        );
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

fn progress_fn() -> Progress {
    Arc::new(|line: &str| eprintln!("  {line}"))
}

fn run_options(cfg: &Config, b: &Builders) -> Result<RunOptions> {
    Ok(RunOptions {
        builders: if b.peers.is_empty() {
            cfg.containers.builders_with_env()
        } else {
            b.peers.clone()
        },
        any_worker: b.any_worker,
        max_price_usd: b.max_price,
        parallel: b.parallel.max(1),
        env: kv(&b.env)?,
        ..Default::default()
    })
}

/// What `run` tests: the jobs, the packed tree and where it came from.
struct Prepared {
    ci: CiSection,
    src: PathBuf,
    /// The commit under test; `None` outside git.
    sha: Option<String>,
    git_ref: Option<String>,
    /// The tree holds uncommitted changes (so it is not `sha` exactly).
    dirty: bool,
    root: PathBuf,
}

const NO_CI: &str =
    "c0mpute.toml has no [ci] table: `c0mpute ci init` writes a starter (docs/ci.md)";

fn prepare(dir: &Path, rev: Option<&str>) -> Result<Prepared> {
    let src = scratch()?.join(format!("ci-src-{}.tar.gz", unique()));
    let Ok(root) = git(dir, &["rev-parse", "--show-toplevel"]) else {
        if rev.is_some() {
            bail!("--ref needs a git repository; {} is not one", dir.display());
        }
        let text = std::fs::read_to_string(dir.join("c0mpute.toml"))
            .with_context(|| format!("no c0mpute.toml in {}", dir.display()))?;
        let ci = ci::parse(&text)?.context(NO_CI)?;
        container_run::pack_dir(dir, &src, true)?;
        return Ok(Prepared {
            ci,
            src,
            sha: None,
            git_ref: None,
            dirty: true,
            root: dir.to_path_buf(),
        });
    };
    let root = PathBuf::from(root);
    let (tree, sha, dirty, text) = match rev {
        Some(rev) => {
            let sha = git(
                &root,
                &["rev-parse", "--verify", &format!("{rev}^{{commit}}")],
            )?;
            let text = git(&root, &["show", &format!("{sha}:c0mpute.toml")])
                .with_context(|| format!("{rev} has no c0mpute.toml"))?;
            (sha.clone(), sha, false, text)
        }
        None => {
            let head = git(&root, &["rev-parse", "--verify", "HEAD^{commit}"])
                .context("the repository has no commit yet")?;
            // `git stash create` snapshots tracked changes as a commit
            // without touching the stash, the index or the work tree.
            let snap = git(&root, &["stash", "create"]).unwrap_or_default();
            let text = std::fs::read_to_string(root.join("c0mpute.toml"))
                .with_context(|| format!("no c0mpute.toml in {}", root.display()))?;
            if snap.is_empty() {
                (head.clone(), head, false, text)
            } else {
                (snap, head, true, text)
            }
        }
    };
    let ci = ci::parse(&text)?.context(NO_CI)?;
    ci::archive_commit(&root, &tree, &src)?;
    let git_ref = git(&root, &["rev-parse", "--abbrev-ref", "HEAD"])
        .ok()
        .filter(|r| r != "HEAD" && rev.is_none());
    Ok(Prepared {
        ci,
        src,
        sha: Some(sha),
        git_ref,
        dirty,
        root,
    })
}

fn github_token() -> Result<String> {
    for k in ["GH_TOKEN", "GITHUB_TOKEN"] {
        if let Ok(v) = std::env::var(k)
            && !v.trim().is_empty()
        {
            return Ok(v.trim().to_string());
        }
    }
    let out = std::process::Command::new("gh")
        .args(["auth", "token"])
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .filter(|t| !t.is_empty());
    out.context("no GitHub token: set GH_TOKEN (or GITHUB_TOKEN), or sign in with `gh auth login`")
}

/// `owner/repo` from a GitHub remote URL (https, ssh or scp form).
pub fn github_repo_from_url(url: &str) -> Option<String> {
    let url = url.trim().trim_end_matches('/');
    let url = url.strip_suffix(".git").unwrap_or(url);
    let rest = url
        .split_once("://")
        .map(|(_, r)| r)
        .or_else(|| url.split_once('@').map(|(_, r)| r))?;
    let rest = rest.rsplit_once('@').map(|(_, r)| r).unwrap_or(rest);
    let path = rest.split_once([':', '/']).map(|(_, p)| p)?;
    let mut parts = path.rsplit('/');
    let (repo, owner) = (parts.next()?, parts.next()?);
    valid_repo(&format!("{owner}/{repo}")).then(|| format!("{owner}/{repo}"))
}

fn valid_repo(r: &str) -> bool {
    let ok = |s: &str| {
        !s.is_empty()
            && s.len() <= 100
            && !s.starts_with(['-', '.'])
            && s.chars()
                .all(|c| c.is_ascii_alphanumeric() || "._-".contains(c))
    };
    matches!(r.split_once('/'), Some((o, n)) if ok(o) && ok(n))
}

fn print_reports(reports: &[JobReport]) {
    for r in reports
        .iter()
        .filter(|r| r.status == Status::Failed && !r.log_tail.is_empty())
    {
        eprintln!("--- {} ---\n{}", r.name, r.log_tail.trim_end());
    }
    eprintln!();
    for r in reports {
        eprintln!(
            "{} {}",
            match r.status {
                Status::Passed => "ok  ",
                Status::Failed => "FAIL",
                Status::Skipped => "skip",
            },
            r.line()
        );
    }
}

fn unpack_artifacts(reports: &[JobReport], dest: Option<&Path>) {
    let Some(dest) = dest else {
        ci::discard_outputs(reports);
        return;
    };
    for r in reports {
        if r.outputs.is_empty() {
            continue;
        }
        let dir = dest.join(&r.name);
        if let Err(e) = std::fs::create_dir_all(&dir) {
            eprintln!("could not create {}: {e}", dir.display());
            continue;
        }
        for (path, file) in &r.outputs {
            match crate::container_cli::unpack_output(file, &dir, path) {
                Ok(()) => eprintln!("artifact {}: {path} -> {}", r.name, dir.display()),
                Err(e) => eprintln!("could not unpack {path} of {}: {e:#}", r.name),
            }
        }
    }
    ci::discard_outputs(reports);
}

pub async fn run(cmd: CiCmd, config_path: &Path) -> Result<()> {
    match cmd {
        CiCmd::Run(args) => run_run(args, config_path).await,
        CiCmd::List { dir, json } => list(&dir, json),
        CiCmd::Init { dir } => init(&dir),
        CiCmd::Watch(args) => watch(args, config_path).await,
    }
}

async fn run_run(args: RunArgs, config_path: &Path) -> Result<()> {
    let cfg = Config::load_or_default(config_path)?;
    let p = prepare(&args.dir, args.rev.as_deref())?;
    let res = async {
        let mut opts = run_options(&cfg, &args.builders)?;
        opts.only = args.jobs.clone();
        opts.sha = p.sha.clone();
        opts.git_ref = p.git_ref.clone();
        if args.github_status {
            let sha = p
                .sha
                .clone()
                .context("--github-status needs a git repository")?;
            if p.dirty {
                bail!(
                    "--github-status reports on a commit, and this tree has uncommitted changes: commit them, or pass --ref HEAD to test the commit as it is"
                );
            }
            let repo = match &args.github_repo {
                Some(r) => r.clone(),
                None => git(&p.root, &["remote", "get-url", "origin"])
                    .ok()
                    .filter(|u| {
                        u.contains("github.com") || args.github_api != "https://api.github.com"
                    })
                    .and_then(|u| github_repo_from_url(&u))
                    .context("origin is not a GitHub repository: pass --github-repo owner/repo")?,
            };
            if !valid_repo(&repo) {
                bail!("--github-repo {repo:?} must be owner/repo");
            }
            opts.github = Some(GithubStatus {
                repo,
                sha,
                token: github_token()?,
                api: args.github_api.clone(),
            });
        }
        eprintln!(
            "ci: {}{}",
            match &p.sha {
                Some(s) => format!("commit {}", &s[..12.min(s.len())]),
                None => format!("directory {}", p.root.display()),
            },
            if p.dirty && p.sha.is_some() {
                " + uncommitted changes to tracked files"
            } else {
                ""
            }
        );
        ci::run(cfg, &p.ci, &p.src, opts, progress_fn()).await
    }
    .await;
    let _ = std::fs::remove_file(&p.src);
    let reports = res?;
    print_reports(&reports);
    unpack_artifacts(&reports, args.artifacts.as_deref());
    let passed = ci::all_passed(&reports);
    if args.json {
        println!(
            "{}",
            serde_json::to_string_pretty(&json!({
                "passed": passed,
                "sha": p.sha,
                "jobs": reports.iter().map(JobReport::json).collect::<Vec<_>>(),
            }))?
        );
    }
    if !passed {
        std::process::exit(1);
    }
    Ok(())
}

fn list(dir: &Path, as_json: bool) -> Result<()> {
    let root = git(dir, &["rev-parse", "--show-toplevel"])
        .map(PathBuf::from)
        .unwrap_or_else(|_| dir.to_path_buf());
    let text = std::fs::read_to_string(root.join("c0mpute.toml"))
        .with_context(|| format!("no c0mpute.toml in {}", root.display()))?;
    let ci = ci::parse(&text)?.context(NO_CI)?;
    let names = ci::order(&ci, &[])?;
    if as_json {
        let jobs: Vec<Value> = names
            .iter()
            .map(|n| {
                let j = &ci.jobs[n];
                json!({
                    "job": n,
                    "needs": j.needs,
                    "image": j.image.clone().or_else(|| if j.dockerfile.is_none() { ci.image.clone() } else { None }),
                    "dockerfile": j.dockerfile,
                    "run": j.run.as_ref().map(|r| r.list()),
                })
            })
            .collect();
        println!("{}", serde_json::to_string_pretty(&jobs)?);
        return Ok(());
    }
    for n in &names {
        let j = &ci.jobs[n];
        let env = match (&j.dockerfile, j.image.as_ref().or(ci.image.as_ref())) {
            (Some(d), _) => format!("build {d}"),
            (None, Some(i)) => i.clone(),
            (None, None) => "alpine".to_string(),
        };
        println!(
            "{n}  [{env}]{}",
            if j.needs.is_empty() {
                String::new()
            } else {
                format!("  after {}", j.needs.join(", "))
            }
        );
        for s in j.run.as_ref().map(|r| r.list()).unwrap_or_default() {
            println!("    $ {}", s.lines().next().unwrap_or(""));
        }
    }
    Ok(())
}

/// A starter `[ci]` for what the directory looks like.
pub fn starter(dir: &Path) -> String {
    let has = |f: &str| dir.join(f).exists();
    let (image, steps): (&str, Vec<&str>) = if has("bun.lock") || has("bun.lockb") {
        (
            "oven/bun:1",
            vec!["bun install --frozen-lockfile", "bun test"],
        )
    } else if has("pnpm-lock.yaml") {
        (
            "node:22",
            vec![
                "corepack enable",
                "pnpm install --frozen-lockfile",
                "pnpm test",
            ],
        )
    } else if has("package.json") {
        ("node:22", vec!["npm ci", "npm test"])
    } else if has("Cargo.toml") {
        ("rust:1", vec!["cargo test --locked"])
    } else if has("go.mod") {
        ("golang:1", vec!["go test ./..."])
    } else if has("pyproject.toml") {
        ("python:3", vec!["pip install -e .", "python -m pytest"])
    } else if has("requirements.txt") {
        (
            "python:3",
            vec!["pip install -r requirements.txt", "python -m pytest"],
        )
    } else {
        ("alpine:3", vec!["echo \"replace me with your checks\""])
    };
    let mut s = format!(
        "# CI on c0mpute: `c0mpute ci run` here, or on every push (docs/ci.md).\n[ci]\nimage = \"{image}\"\n\n[ci.jobs.test]\nrun = [\n"
    );
    for step in steps {
        s.push_str(&format!("  {},\n", toml::Value::String(step.to_string())));
    }
    s.push_str("]\n");
    if has("Dockerfile") {
        s.push_str("\n[ci.jobs.image]\ndockerfile = \"Dockerfile\"\nneeds = [\"test\"]\n");
    }
    s
}

fn init(dir: &Path) -> Result<()> {
    let path = dir.join("c0mpute.toml");
    let existing = std::fs::read_to_string(&path).unwrap_or_default();
    if !existing.is_empty() && ci::parse(&existing).map(|c| c.is_some()).unwrap_or(true) {
        bail!("{} already has a [ci] table", path.display());
    }
    let block = starter(dir);
    ci::parse(&block)?.context("the starter has no [ci]")?;
    let mut out = existing;
    if !out.is_empty() && !out.ends_with("\n\n") {
        out.push_str(if out.ends_with('\n') { "\n" } else { "\n\n" });
    }
    out.push_str(&block);
    std::fs::write(&path, out)?;
    eprintln!("wrote [ci] to {}", path.display());
    print!("{block}");
    eprintln!("\nnext: `c0mpute ci run` (builders: `c0mpute containers show`)");
    Ok(())
}

// ---- watch -------------------------------------------------------------

async fn gh_get(api: &str, token: &str, path: &str) -> Result<Value> {
    let url = format!("{}{path}", api.trim_end_matches('/'));
    let res = reqwest::Client::new()
        .get(&url)
        .header("User-Agent", "c0mpute-ci")
        .header("Accept", "application/vnd.github+json")
        .bearer_auth(token)
        .timeout(std::time::Duration::from_secs(30))
        .send()
        .await
        .with_context(|| format!("reach {url}"))?;
    if !res.status().is_success() {
        bail!("GitHub answered {} for {path}", res.status());
    }
    res.json().await.context("GitHub sent no JSON")
}

/// The web root that serves git for an API root.
fn web_root(api: &str) -> String {
    let api = api.trim_end_matches('/');
    if api == "https://api.github.com" {
        return "https://github.com".into();
    }
    api.strip_suffix("/api/v3").unwrap_or(api).to_string()
}

/// `(sha, label)` for every head to test in `repo`, newest facts from GitHub.
async fn heads(args: &WatchArgs, token: &str, repo: &str) -> Result<Vec<(String, String)>> {
    let api = &args.github_api;
    let info = gh_get(api, token, &format!("/repos/{repo}")).await?;
    let mut branches: Vec<String> = Vec::new();
    if let Some(d) = info["default_branch"].as_str() {
        branches.push(d.to_string());
    }
    for b in &args.branches {
        if !branches.contains(b) {
            branches.push(b.clone());
        }
    }
    let mut out: Vec<(String, String)> = Vec::new();
    for b in &branches {
        match gh_get(api, token, &format!("/repos/{repo}/branches/{b}")).await {
            Ok(v) => {
                if let Some(sha) = v["commit"]["sha"].as_str() {
                    out.push((sha.to_string(), b.clone()));
                }
            }
            Err(e) => eprintln!("ci watch: {repo} branch {b}: {e:#}"),
        }
    }
    if !args.no_prs {
        let prs = gh_get(
            api,
            token,
            &format!("/repos/{repo}/pulls?state=open&per_page=100"),
        )
        .await?;
        for pr in prs.as_array().into_iter().flatten() {
            // A fork's code never runs on your builders.
            let same = pr["head"]["repo"]["full_name"]
                .as_str()
                .is_some_and(|f| f.eq_ignore_ascii_case(repo));
            if let (true, Some(sha), Some(n)) =
                (same, pr["head"]["sha"].as_str(), pr["number"].as_u64())
                && !out.iter().any(|(s, _)| s == sha)
            {
                out.push((sha.to_string(), format!("pr/{n}")));
            }
        }
    }
    out.retain(|(sha, _)| sha.len() >= 40 && sha.chars().all(|c| c.is_ascii_hexdigit()));
    Ok(out)
}

fn watch_dir() -> Result<PathBuf> {
    let dir = c0mpute_core::config::data_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("ci-watch");
    std::fs::create_dir_all(&dir)?;
    Ok(dir)
}

fn seen_path(dir: &Path, repo: &str) -> PathBuf {
    dir.join(format!("{}.json", repo.replace('/', "__")))
}

fn load_seen(path: &Path) -> Vec<String> {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|t| serde_json::from_str::<Value>(&t).ok())
        .and_then(|v| v["seen"].as_array().cloned())
        .map(|a| {
            a.iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

fn save_seen(path: &Path, seen: &[String]) {
    let keep = &seen[seen.len().saturating_sub(500)..];
    let tmp = path.with_extension("json.tmp");
    if std::fs::write(&tmp, json!({ "seen": keep }).to_string()).is_ok() {
        let _ = std::fs::rename(&tmp, path);
    }
}

/// Fetch one commit of `repo` into a bare cache and return the cache path.
/// The token rides in git's environment config, never in the URL or argv.
fn fetch_commit(dir: &Path, api: &str, token: &str, repo: &str, sha: &str) -> Result<PathBuf> {
    use base64::Engine;
    let bare = dir.join(format!("{}.git", repo.replace('/', "__")));
    if !bare.join("HEAD").exists() {
        std::fs::create_dir_all(&bare)?;
        git(&bare, &["init", "--bare", "--quiet"])?;
    }
    let web = web_root(api);
    let auth = base64::engine::general_purpose::STANDARD.encode(format!("x-access-token:{token}"));
    let out = std::process::Command::new("git")
        .arg("-C")
        .arg(&bare)
        .args(["fetch", "--quiet", "--depth", "1"])
        .arg(format!("{web}/{repo}.git"))
        .arg(sha)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_CONFIG_COUNT", "1")
        .env("GIT_CONFIG_KEY_0", format!("http.{web}/.extraheader"))
        .env("GIT_CONFIG_VALUE_0", format!("Authorization: Basic {auth}"))
        .output()
        .context("run git")?;
    if !out.status.success() {
        bail!(
            "git fetch {repo} {}: {}",
            &sha[..12],
            String::from_utf8_lossy(&out.stderr).trim()
        );
    }
    let _ = git(&bare, &["gc", "--auto", "--quiet"]);
    Ok(bare)
}

/// CI for one commit of a watched repo. `None`: nothing to run there.
async fn watch_commit(
    args: &WatchArgs,
    cfg: &Config,
    dir: &Path,
    token: &str,
    repo: &str,
    sha: &str,
    label: &str,
) -> Result<Option<bool>> {
    let bare = fetch_commit(dir, &args.github_api, token, repo, sha)?;
    let Ok(text) = git(&bare, &["show", &format!("{sha}:c0mpute.toml")]) else {
        return Ok(None);
    };
    let gh = GithubStatus {
        repo: repo.to_string(),
        sha: sha.to_string(),
        token: token.to_string(),
        api: args.github_api.clone(),
    };
    let ci = match ci::parse(&text) {
        Ok(Some(ci)) => ci,
        Ok(None) => return Ok(None),
        Err(e) => {
            let _ = gh.post("ci", "error", &format!("{e:#}")).await;
            return Err(e);
        }
    };
    let src = scratch()?.join(format!("ci-src-{}.tar.gz", unique()));
    let res = async {
        ci::archive_commit(&bare, sha, &src)?;
        let mut opts = run_options(cfg, &args.builders)?;
        opts.sha = Some(sha.to_string());
        opts.git_ref = Some(label.to_string());
        opts.github = Some(gh.clone());
        let tag = format!("{repo}@{}", &sha[..12]);
        let progress: Progress = Arc::new(move |line: &str| eprintln!("  {tag} {line}"));
        ci::run(cfg.clone(), &ci, &src, opts, progress).await
    }
    .await;
    let _ = std::fs::remove_file(&src);
    let reports = match res {
        Ok(r) => r,
        Err(e) => {
            let _ = gh.post("ci", "error", &format!("did not run: {e:#}")).await;
            return Err(e);
        }
    };
    print_reports(&reports);
    ci::discard_outputs(&reports);
    Ok(Some(ci::all_passed(&reports)))
}

async fn watch(args: WatchArgs, config_path: &Path) -> Result<()> {
    for r in &args.repos {
        if !valid_repo(r) {
            bail!("{r:?} must be owner/repo");
        }
    }
    let cfg = Config::load_or_default(config_path)?;
    if run_options(&cfg, &args.builders)?.builders.is_empty() && !args.builders.any_worker {
        bail!(
            "no trusted builders: `c0mpute containers add-builder <peer id|multiaddr>`, C0MPUTE_BUILDERS or --peer"
        );
    }
    let token = github_token()?;
    let dir = watch_dir()?;
    eprintln!(
        "ci watch: {} every {}s (state in {})",
        args.repos.join(", "),
        args.interval.max(10),
        dir.display()
    );
    let mut any_failed = false;
    loop {
        for repo in &args.repos {
            let found = match heads(&args, &token, repo).await {
                Ok(h) => h,
                Err(e) => {
                    eprintln!("ci watch: {repo}: {e:#}");
                    any_failed = true;
                    continue;
                }
            };
            let path = seen_path(&dir, repo);
            let mut seen = load_seen(&path);
            for (sha, label) in found {
                if seen.contains(&sha) {
                    continue;
                }
                eprintln!("ci watch: {repo} {label} is at {}", &sha[..12]);
                match watch_commit(&args, &cfg, &dir, &token, repo, &sha, &label).await {
                    Ok(None) => eprintln!("ci watch: {repo}@{} has no [ci]", &sha[..12]),
                    Ok(Some(true)) => eprintln!("ci watch: {repo}@{} passed", &sha[..12]),
                    Ok(Some(false)) => {
                        eprintln!("ci watch: {repo}@{} FAILED", &sha[..12]);
                        any_failed = true;
                    }
                    Err(e) => {
                        eprintln!("ci watch: {repo}@{}: {e:#}", &sha[..12]);
                        any_failed = true;
                    }
                }
                // A commit is tried once: a new push (or `c0mpute ci run
                // --ref <sha> --github-status`) runs it again.
                seen.push(sha);
                save_seen(&path, &seen);
            }
        }
        if args.once {
            if any_failed {
                std::process::exit(1);
            }
            return Ok(());
        }
        tokio::time::sleep(std::time::Duration::from_secs(args.interval.max(10))).await;
    }
}

// ---- MCP ---------------------------------------------------------------

/// `ci_run`: run the `[ci]` jobs of `dir` and return every job's result.
pub async fn mcp_run(a: &Value) -> Result<Value> {
    let strs = |k: &str| -> Vec<String> {
        a.get(k)
            .and_then(Value::as_array)
            .map(|v| {
                v.iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default()
    };
    let dir = PathBuf::from(
        a.get("dir")
            .and_then(Value::as_str)
            .context("dir is required")?,
    );
    let cfg = Config::load_or_default(&c0mpute_core::config::default_config_path())?;
    let p = prepare(&dir, a.get("ref").and_then(Value::as_str))?;
    let peers = strs("peers");
    let opts = RunOptions {
        builders: if peers.is_empty() {
            cfg.containers.builders_with_env()
        } else {
            peers
        },
        any_worker: a
            .get("any_worker")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        max_price_usd: a.get("max_price").and_then(Value::as_f64).unwrap_or(0.0),
        parallel: a
            .get("parallel")
            .and_then(Value::as_u64)
            .unwrap_or(1)
            .max(1) as usize,
        only: strs("jobs"),
        sha: p.sha.clone(),
        git_ref: p.git_ref.clone(),
        ..Default::default()
    };
    // stdout is the MCP channel: progress goes to stderr.
    let progress: Progress = Arc::new(|line: &str| eprintln!("[c0mpute ci] {line}"));
    let res = ci::run(cfg, &p.ci, &p.src, opts, progress).await;
    let _ = std::fs::remove_file(&p.src);
    let reports = res?;
    ci::discard_outputs(&reports);
    Ok(json!({
        "passed": ci::all_passed(&reports),
        "sha": p.sha,
        "uncommitted_changes": p.dirty && p.sha.is_some(),
        "jobs": reports.iter().map(JobReport::json).collect::<Vec<_>>(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_github_remote_names_its_repo() {
        for (url, want) in [
            ("https://github.com/acme/api.git", Some("acme/api")),
            ("https://github.com/acme/api", Some("acme/api")),
            ("git@github.com:acme/api.git", Some("acme/api")),
            ("ssh://git@github.com/acme/api.git", Some("acme/api")),
            (
                "https://x-access-token:abc@github.com/acme/my.repo/",
                Some("acme/my.repo"),
            ),
            ("c0mpute://owner/repo", None),
            ("/srv/git/api.git", None),
            ("https://github.com/acme", None),
        ] {
            assert_eq!(github_repo_from_url(url).as_deref(), want, "{url}");
        }
    }

    #[test]
    fn repo_names_cannot_smuggle_a_path_or_an_option() {
        assert!(valid_repo("acme/api.v2_x-1"));
        for bad in [
            "acme", "acme/", "/api", "a/b/c", "-x/y", "a/..", "a/b c", "a/b?x",
        ] {
            assert!(!valid_repo(bad), "{bad}");
        }
    }

    #[test]
    fn the_starter_is_a_valid_ci_table_for_each_project_kind() {
        for (files, image) in [
            (vec!["bun.lock", "package.json"], "oven/bun:1"),
            (vec!["pnpm-lock.yaml", "package.json"], "node:22"),
            (vec!["package.json"], "node:22"),
            (vec!["Cargo.toml", "Dockerfile"], "rust:1"),
            (vec!["go.mod"], "golang:1"),
            (vec!["requirements.txt"], "python:3"),
            (vec![], "alpine:3"),
        ] {
            let dir = tempfile::tempdir().unwrap();
            for f in &files {
                std::fs::write(dir.path().join(f), "").unwrap();
            }
            let text = starter(dir.path());
            let ci = ci::parse(&text).unwrap().unwrap();
            assert_eq!(ci.image.as_deref(), Some(image), "{files:?}");
            assert!(ci.jobs.contains_key("test"));
            assert_eq!(ci.jobs.contains_key("image"), files.contains(&"Dockerfile"));
        }
    }

    #[test]
    fn enterprise_api_roots_map_to_their_git_host() {
        assert_eq!(web_root("https://api.github.com/"), "https://github.com");
        assert_eq!(
            web_root("https://ghe.acme.dev/api/v3"),
            "https://ghe.acme.dev"
        );
    }
}
