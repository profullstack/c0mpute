//! `c0mpute sandbox`: agent sandboxes (DIP 0052, v2 DIP 0055). A persistent
//! `/work` on the network that commands run in, files you can read and write
//! without running anything, and long-running processes with an HTTPS preview.
//! A thin client over `/api/v1/sandboxes`, signed in like every other
//! account command (`c0mpute login`, or C0MPUTE_API_KEY). A scoped sandbox
//! token (`c0sbt_...`, from `POST /api/v1/sandboxes/<id>/tokens`) in
//! C0MPUTE_SANDBOX_TOKEN is used instead, for an agent handed one sandbox.
//!
//! Every HTTP call lives in [`Client`], the one sandbox client: the CLI
//! subcommands print what it returns, and `c0mpute tui`'s Sandboxes tab runs
//! the same subcommands with `--json` (`list --processes`, `process list`,
//! `process start`, `process logs`, `process stop`) so there is one client.
//!
//! ```text
//! c0mpute sandbox create --image node --network          # -> sbx_...
//! c0mpute sandbox files put sbx_... server.js
//! c0mpute sandbox exec sbx_... -- npm install
//! c0mpute sandbox process start sbx_... --port 3000 -- node server.js
//! c0mpute sandbox process logs sbx_... sbp_... --tail 50
//! c0mpute sandbox process stop sbx_... sbp_...
//! c0mpute sandbox delete sbx_...
//! ```

use std::path::PathBuf;
use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail};
use base64::Engine;
use clap::Subcommand;
use serde_json::{Value, json};

use crate::ai_chat::{api_error, base_url, client, require_key};

/// A scoped token for one sandbox, used instead of the account key when set.
pub const TOKEN_ENV: &str = "C0MPUTE_SANDBOX_TOKEN";

#[derive(Subcommand, Debug, Clone)]
pub enum SandboxCmd {
    /// Create a sandbox: alpine (default), python, node or debian. --network
    /// lets commands reach the internet (and /work grow to 256 MiB).
    Create {
        #[arg(long, default_value = "alpine")]
        image: String,
        #[arg(long)]
        name: Option<String>,
        #[arg(long)]
        network: bool,
        /// NAME=value, repeatable.
        #[arg(long = "env", value_name = "NAME=VALUE")]
        env: Vec<String>,
        #[arg(long)]
        json: bool,
        #[arg(long)]
        site: Option<String>,
    },
    /// Your sandboxes.
    List {
        #[arg(long)]
        json: bool,
        /// Also fetch each sandbox's processes (as `processes`, with their
        /// preview URLs); one extra request per sandbox.
        #[arg(long)]
        processes: bool,
        #[arg(long)]
        site: Option<String>,
    },
    /// One sandbox.
    Get {
        id: String,
        #[arg(long)]
        json: bool,
        #[arg(long)]
        site: Option<String>,
    },
    /// Delete a sandbox, its files and its processes.
    Delete {
        id: String,
        #[arg(long)]
        site: Option<String>,
    },
    /// Run a command in /work (billed like exec: $0.001 + $0.0001/s). Exits with its exit code.
    Exec {
        id: String,
        /// Seconds the command may run (default 60, at most 600).
        #[arg(long)]
        timeout: Option<u64>,
        /// The most this command may cost, USD (default $0.01).
        #[arg(long)]
        max_usd: Option<f64>,
        #[arg(long)]
        json: bool,
        #[arg(long)]
        site: Option<String>,
        /// The command (after `--`).
        #[arg(trailing_var_arg = true, allow_hyphen_values = true, required = true)]
        cmd: Vec<String>,
    },
    /// Files in /work, without running anything (free).
    Files {
        #[command(subcommand)]
        cmd: FilesCmd,
    },
    /// Long-running processes (a dev server, a worker), billed per minute while they run.
    Process {
        #[command(subcommand)]
        cmd: ProcessCmd,
    },
}

#[derive(Subcommand, Debug, Clone)]
pub enum FilesCmd {
    /// List a directory (default /work).
    Ls {
        id: String,
        path: Option<String>,
        #[arg(long)]
        site: Option<String>,
    },
    /// Upload a local file to /work/<remote> (default: its file name).
    Put {
        id: String,
        local: PathBuf,
        remote: Option<String>,
        #[arg(long)]
        executable: bool,
        #[arg(long)]
        site: Option<String>,
    },
    /// Download /work/<remote> (to stdout, or -o FILE).
    Get {
        id: String,
        remote: String,
        #[arg(short, long)]
        output: Option<PathBuf>,
        #[arg(long)]
        site: Option<String>,
    },
    /// Remove a file or directory.
    Rm {
        id: String,
        path: String,
        #[arg(long)]
        site: Option<String>,
    },
}

#[derive(Subcommand, Debug, Clone)]
pub enum ProcessCmd {
    /// Start a process with /work as it is now. --port gives it an HTTPS
    /// preview URL (needs a sandbox created with --network). $0.002/min.
    Start {
        id: String,
        #[arg(long)]
        port: Option<u16>,
        /// The most minutes it may run (5..1440, default 60).
        #[arg(long)]
        max_minutes: Option<u32>,
        #[arg(long)]
        json: bool,
        #[arg(long)]
        site: Option<String>,
        /// The command (after `--`).
        #[arg(trailing_var_arg = true, allow_hyphen_values = true, required = true)]
        cmd: Vec<String>,
    },
    /// A sandbox's processes.
    List {
        id: String,
        #[arg(long)]
        json: bool,
        #[arg(long)]
        site: Option<String>,
    },
    /// One process.
    Get {
        id: String,
        pid: String,
        #[arg(long)]
        json: bool,
        #[arg(long)]
        site: Option<String>,
    },
    /// The last lines of a process's stdout and stderr.
    Logs {
        id: String,
        pid: String,
        #[arg(long, default_value_t = 200)]
        tail: u32,
        /// The whole response ({process, state, tail, stdout, stderr}).
        #[arg(long)]
        json: bool,
        #[arg(long)]
        site: Option<String>,
    },
    /// Stop a process (billing stops; paid blocks are not refunded).
    Stop {
        id: String,
        pid: String,
        #[arg(long)]
        json: bool,
        #[arg(long)]
        site: Option<String>,
    },
}

/// A sandbox id (`sbx_...`) or process id (`sbp_...`): checked before it goes in a URL.
pub fn check_id(prefix: &str, id: &str) -> Result<()> {
    let ok = id.strip_prefix(prefix).is_some_and(|r| (6..=40).contains(&r.len()) && r.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-'));
    if !ok {
        bail!("{id:?} is not a {prefix}... id");
    }
    Ok(())
}

/// `sh -c` takes one string: the words after `--`, joined (quote in your shell as needed).
pub fn join_cmd(words: &[String]) -> String {
    words.join(" ")
}

pub fn env_map(pairs: &[String]) -> Result<Value> {
    let mut m = serde_json::Map::new();
    for p in pairs {
        let (k, v) = p.split_once('=').ok_or_else(|| anyhow!("--env {p:?}: NAME=value"))?;
        m.insert(k.to_string(), json!(v));
    }
    Ok(Value::Object(m))
}

pub fn create_body(image: &str, name: Option<&str>, network: bool, env: &[String]) -> Result<Value> {
    let mut b = json!({ "image": image, "network": network });
    if let Some(n) = name {
        b["name"] = json!(n);
    }
    if !env.is_empty() {
        b["env"] = env_map(env)?;
    }
    Ok(b)
}

pub fn exec_body(cmd: &str, timeout: Option<u64>, max_usd: Option<f64>) -> Value {
    let mut b = json!({ "cmd": cmd });
    if let Some(t) = timeout {
        b["timeout_secs"] = json!(t);
    }
    if let Some(m) = max_usd {
        b["max_usd"] = json!(m);
    }
    b
}

pub fn process_body(cmd: &str, port: Option<u16>, max_minutes: Option<u32>) -> Value {
    let mut b = json!({ "cmd": cmd });
    if let Some(p) = port {
        b["port"] = json!(p);
    }
    if let Some(m) = max_minutes {
        b["max_minutes"] = json!(m);
    }
    b
}

/// The PUT /files body for one file: text as `content`, anything else as `content_b64`.
pub fn put_body(remote: &str, bytes: &[u8], executable: bool) -> Value {
    let mut f = json!({ "path": remote, "executable": executable });
    match std::str::from_utf8(bytes) {
        Ok(s) => f["content"] = json!(s),
        Err(_) => f["content_b64"] = json!(base64::engine::general_purpose::STANDARD.encode(bytes)),
    }
    json!({ "files": [f] })
}

/// A file read back from GET /files: its bytes.
pub fn file_bytes(v: &Value) -> Result<Vec<u8>> {
    if v.get("type").and_then(Value::as_str) != Some("file") {
        bail!("not a file (a {}): use `c0mpute sandbox files ls`", v.get("type").and_then(Value::as_str).unwrap_or("?"));
    }
    let content = v.get("content").and_then(Value::as_str).unwrap_or("");
    if v.get("encoding").and_then(Value::as_str) == Some("base64") {
        return base64::engine::general_purpose::STANDARD.decode(content).context("bad base64 from the server");
    }
    Ok(content.as_bytes().to_vec())
}

fn pct(s: &str) -> String {
    s.bytes().map(|b| if b.is_ascii_alphanumeric() || b"-_.~/".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") }).collect()
}

/// The items of a list response: `data` (the API's envelope) or a bare key.
pub fn list_items(v: &Value, key: &str) -> Vec<Value> {
    v.get("data").or_else(|| v.get(key)).and_then(Value::as_array).cloned().unwrap_or_default()
}

/// The sandbox client: every `/api/v1/sandboxes` call the CLI makes, and so
/// every call `c0mpute tui` makes through it. Ids are checked here, before
/// they reach a URL.
#[derive(Clone)]
pub struct Client {
    http: reqwest::Client,
    site: String,
    key: String,
}

impl Client {
    /// Signed in like every account command; a `c0sbt_` token in
    /// C0MPUTE_SANDBOX_TOKEN wins over the account key.
    pub fn new(site: Option<&str>) -> Result<Self> {
        let key = std::env::var(TOKEN_ENV).ok().filter(|s| s.starts_with("c0sbt_")).map(Ok).unwrap_or_else(require_key)?;
        Ok(Self { http: client()?, site: base_url(site), key })
    }
    fn url(&self, path: &str) -> String {
        format!("{}/api/v1/sandboxes{path}", self.site)
    }
    async fn send(&self, req: reqwest::RequestBuilder) -> Result<Value> {
        let res = req.bearer_auth(&self.key).timeout(Duration::from_secs(300)).send().await.context("could not reach c0mpute.com")?;
        let status = res.status();
        let text = res.text().await.unwrap_or_default();
        if !status.is_success() {
            return Err(api_error(status, &text));
        }
        serde_json::from_str(&text).context("bad response")
    }
    async fn get(&self, path: &str) -> Result<Value> {
        self.send(self.http.get(self.url(path))).await
    }
    async fn post(&self, path: &str, body: &Value) -> Result<Value> {
        self.send(self.http.post(self.url(path)).json(body)).await
    }
    async fn put(&self, path: &str, body: &Value) -> Result<Value> {
        self.send(self.http.put(self.url(path)).json(body)).await
    }
    async fn delete(&self, path: &str) -> Result<Value> {
        self.send(self.http.delete(self.url(path))).await
    }

    // ─── sandboxes ─────────────────────────────────────────────────────

    /// GET /api/v1/sandboxes: `{object: "list", data: [...]}`.
    pub async fn list(&self) -> Result<Value> {
        self.get("").await
    }

    /// The list with each sandbox's processes attached as `processes` (at
    /// most 8 requests at a time). A sandbox whose processes could not be
    /// read gets `processes_error` instead, so one bad row never hides the list.
    pub async fn list_with_processes(&self) -> Result<Value> {
        let mut v = self.list().await?;
        let ids: Vec<String> = list_items(&v, "sandboxes").iter().map(|x| s(x, "id").to_string()).collect();
        let mut found: std::collections::HashMap<String, Result<Value, String>> = std::collections::HashMap::new();
        for chunk in ids.chunks(8) {
            let mut set = tokio::task::JoinSet::new();
            for id in chunk {
                let (me, id) = (self.clone(), id.clone());
                set.spawn(async move {
                    let r = me.processes(&id).await.map(|p| Value::Array(list_items(&p, "processes"))).map_err(|e| format!("{e:#}"));
                    (id, r)
                });
            }
            while let Some(done) = set.join_next().await {
                if let Ok((id, r)) = done {
                    found.insert(id, r);
                }
            }
        }
        if let Some(list) = v.get_mut("data").and_then(Value::as_array_mut) {
            attach_processes(list, &mut found);
        } else if let Some(list) = v.get_mut("sandboxes").and_then(Value::as_array_mut) {
            attach_processes(list, &mut found);
        }
        Ok(v)
    }

    pub async fn create(&self, body: &Value) -> Result<Value> {
        self.post("", body).await
    }

    pub async fn sandbox(&self, id: &str) -> Result<Value> {
        check_id("sbx_", id)?;
        self.get(&format!("/{id}")).await
    }

    pub async fn delete_sandbox(&self, id: &str) -> Result<Value> {
        check_id("sbx_", id)?;
        self.delete(&format!("/{id}")).await
    }

    /// Start a command; poll [`Client::run`] while its `status` is "running".
    pub async fn exec(&self, id: &str, body: &Value) -> Result<Value> {
        check_id("sbx_", id)?;
        self.post(&format!("/{id}/exec"), body).await
    }

    pub async fn run(&self, id: &str, run: &str) -> Result<Value> {
        check_id("sbx_", id)?;
        self.get(&format!("/{id}/runs/{}", pct(run))).await
    }

    // ─── files ─────────────────────────────────────────────────────────

    /// A directory listing, or one file (with its content) when `path` is a file.
    pub async fn files(&self, id: &str, path: Option<&str>) -> Result<Value> {
        check_id("sbx_", id)?;
        let q = path.map(|p| format!("?path={}", pct(p))).unwrap_or_default();
        self.get(&format!("/{id}/files{q}")).await
    }

    pub async fn put_files(&self, id: &str, body: &Value) -> Result<Value> {
        check_id("sbx_", id)?;
        self.put(&format!("/{id}/files"), body).await
    }

    pub async fn remove_file(&self, id: &str, path: &str) -> Result<Value> {
        check_id("sbx_", id)?;
        self.delete(&format!("/{id}/files?path={}", pct(path))).await
    }

    // ─── processes ─────────────────────────────────────────────────────

    pub async fn processes(&self, id: &str) -> Result<Value> {
        check_id("sbx_", id)?;
        self.get(&format!("/{id}/processes")).await
    }

    pub async fn start_process(&self, id: &str, body: &Value) -> Result<Value> {
        check_id("sbx_", id)?;
        self.post(&format!("/{id}/processes"), body).await
    }

    pub async fn process(&self, id: &str, pid: &str) -> Result<Value> {
        check_id("sbx_", id)?;
        check_id("sbp_", pid)?;
        self.get(&format!("/{id}/processes/{pid}")).await
    }

    /// `{process, state, tail, stdout, stderr}`.
    pub async fn process_logs(&self, id: &str, pid: &str, tail: u32) -> Result<Value> {
        check_id("sbx_", id)?;
        check_id("sbp_", pid)?;
        self.get(&format!("/{id}/processes/{pid}/logs?tail={tail}")).await
    }

    pub async fn stop_process(&self, id: &str, pid: &str) -> Result<Value> {
        check_id("sbx_", id)?;
        check_id("sbp_", pid)?;
        self.delete(&format!("/{id}/processes/{pid}")).await
    }
}

/// Put each sandbox's processes (or the error reading them) on its row.
pub fn attach_processes(list: &mut [Value], found: &mut std::collections::HashMap<String, Result<Value, String>>) {
    for x in list.iter_mut() {
        let id = s(x, "id").to_string();
        match found.remove(&id) {
            Some(Ok(p)) => x["processes"] = p,
            Some(Err(e)) => x["processes_error"] = json!(e),
            None => {}
        }
    }
}

fn s<'a>(v: &'a Value, k: &str) -> &'a str {
    v.get(k).and_then(Value::as_str).unwrap_or("")
}

fn show(v: &Value, as_json: bool, line: impl Fn(&Value) -> String) {
    if as_json {
        println!("{}", serde_json::to_string_pretty(v).unwrap_or_default());
    } else {
        println!("{}", line(v));
    }
}

fn sandbox_line(v: &Value) -> String {
    format!(
        "{}{} · {}{} · {} files · {} runs, ${}",
        s(v, "id"),
        v.get("name").and_then(Value::as_str).map(|n| format!(" {n}")).unwrap_or_default(),
        s(v, "image"),
        if v.get("network").and_then(Value::as_bool) == Some(true) { ", network" } else { "" },
        v.get("files").map(|x| x.to_string()).unwrap_or_else(|| "?".into()),
        v.get("runs").map(|x| x.to_string()).unwrap_or_else(|| "0".into()),
        v.get("cost_usd").map(|x| x.to_string()).unwrap_or_else(|| "0".into()),
    )
}

pub fn process_line(v: &Value) -> String {
    let mut out = format!("{} · {}", s(v, "id"), s(v, "state"));
    if let Some(p) = v.get("port").and_then(Value::as_u64) {
        out.push_str(&format!(" · port {p}"));
    }
    if let Some(u) = v.get("preview_url").and_then(Value::as_str) {
        out.push_str(&format!(" · {u}"));
    }
    out.push_str(&format!(" · {} min paid, ${}", v.get("paid_minutes").and_then(Value::as_u64).unwrap_or(0), v.get("cost_usd").map(|x| x.to_string()).unwrap_or_else(|| "0".into())));
    if let Some(c) = v.get("exit_code").and_then(Value::as_i64) {
        out.push_str(&format!(" · exit {c}"));
    }
    if let Some(e) = v.get("error").and_then(Value::as_str) {
        out.push_str(&format!(" · {e}"));
    }
    let cmd = s(v, "cmd");
    if !cmd.is_empty() {
        out.push_str(&format!(" · {}", cmd.chars().take(80).collect::<String>()));
    }
    out
}

pub async fn run(cmd: SandboxCmd) -> Result<()> {
    match cmd {
        SandboxCmd::Create { image, name, network, env, json: as_json, site } => {
            let v = Client::new(site.as_deref())?.create(&create_body(&image, name.as_deref(), network, &env)?).await?;
            show(&v, as_json, sandbox_line);
        }
        SandboxCmd::List { json: as_json, processes, site } => {
            let api = Client::new(site.as_deref())?;
            let v = if processes { api.list_with_processes().await? } else { api.list().await? };
            let list = list_items(&v, "sandboxes");
            if as_json {
                println!("{}", serde_json::to_string_pretty(&v)?);
            } else if list.is_empty() {
                println!("no sandboxes yet (c0mpute sandbox create)");
            } else {
                for x in &list {
                    println!("{}", sandbox_line(x));
                    for p in x.get("processes").and_then(Value::as_array).into_iter().flatten() {
                        println!("  {}", process_line(p));
                    }
                }
            }
        }
        SandboxCmd::Get { id, json: as_json, site } => {
            let v = Client::new(site.as_deref())?.sandbox(&id).await?;
            show(&v, as_json, sandbox_line);
        }
        SandboxCmd::Delete { id, site } => {
            Client::new(site.as_deref())?.delete_sandbox(&id).await?;
            println!("deleted {id}");
        }
        SandboxCmd::Exec { id, timeout, max_usd, json: as_json, site, cmd } => {
            let api = Client::new(site.as_deref())?;
            let mut v = api.exec(&id, &exec_body(&join_cmd(&cmd), timeout, max_usd)).await?;
            while s(&v, "status") == "running" {
                tokio::time::sleep(Duration::from_secs(2)).await;
                let run = s(&v, "id").to_string();
                v = api.run(&id, &run).await?;
            }
            if as_json {
                println!("{}", serde_json::to_string_pretty(&v)?);
            } else {
                print!("{}", s(&v, "stdout"));
                eprint!("{}", s(&v, "stderr"));
                if s(&v, "status") != "done" {
                    bail!("the command failed: {}", s(&v, "error"));
                }
                if v.get("state_saved").and_then(Value::as_bool) == Some(false) {
                    eprintln!("[state NOT kept: {}]", s(&v, "error"));
                }
            }
            let code = v.get("exit_code").and_then(Value::as_i64).unwrap_or(0);
            if code != 0 {
                std::process::exit(code.clamp(1, 255) as i32);
            }
        }
        SandboxCmd::Files { cmd } => files(cmd).await?,
        SandboxCmd::Process { cmd } => process(cmd).await?,
    }
    Ok(())
}

async fn files(cmd: FilesCmd) -> Result<()> {
    match cmd {
        FilesCmd::Ls { id, path, site } => {
            let v = Client::new(site.as_deref())?.files(&id, path.as_deref()).await?;
            if s(&v, "type") == "file" {
                println!("- {} {}", v.get("size").map(|x| x.to_string()).unwrap_or_default(), s(&v, "path"));
                return Ok(());
            }
            let entries = v.get("entries").and_then(Value::as_array).cloned().unwrap_or_default();
            if entries.is_empty() {
                println!("{} is empty", if s(&v, "path").is_empty() { "/work" } else { s(&v, "path") });
            }
            for e in entries {
                let t = match s(&e, "type") {
                    "dir" => "d",
                    "symlink" => "l",
                    _ => "-",
                };
                println!("{t} {:>8} {}", e.get("size").and_then(Value::as_u64).unwrap_or(0), s(&e, "path"));
            }
        }
        FilesCmd::Put { id, local, remote, executable, site } => {
            check_id("sbx_", &id)?;
            let bytes = std::fs::read(&local).with_context(|| format!("read {}", local.display()))?;
            let remote = match remote {
                Some(r) => r,
                None => local.file_name().and_then(|n| n.to_str()).context("give the remote path")?.to_string(),
            };
            let v = Client::new(site.as_deref())?.put_files(&id, &put_body(&remote, &bytes, executable)).await?;
            let w = v.pointer("/written/0").cloned().unwrap_or(Value::Null);
            println!("wrote {} ({} bytes)", s(&w, "path"), w.get("size").and_then(Value::as_u64).unwrap_or(bytes.len() as u64));
        }
        FilesCmd::Get { id, remote, output, site } => {
            let v = Client::new(site.as_deref())?.files(&id, Some(&remote)).await?;
            let bytes = file_bytes(&v)?;
            match output {
                Some(p) => {
                    std::fs::write(&p, &bytes).with_context(|| format!("write {}", p.display()))?;
                    eprintln!("wrote {} ({} bytes)", p.display(), bytes.len());
                }
                None => {
                    use std::io::Write;
                    std::io::stdout().write_all(&bytes)?;
                }
            }
        }
        FilesCmd::Rm { id, path, site } => {
            let v = Client::new(site.as_deref())?.remove_file(&id, &path).await?;
            println!("removed {} ({} entries)", s(&v, "path"), v.get("removed").and_then(Value::as_u64).unwrap_or(0));
        }
    }
    Ok(())
}

async fn process(cmd: ProcessCmd) -> Result<()> {
    match cmd {
        ProcessCmd::Start { id, port, max_minutes, json: as_json, site, cmd } => {
            let v = Client::new(site.as_deref())?.start_process(&id, &process_body(&join_cmd(&cmd), port, max_minutes)).await?;
            show(&v, as_json, |v| format!("{}\n${}/min, up to {} min; logs: c0mpute sandbox process logs {id} {}", process_line(v), v.get("usd_per_minute").map(|x| x.to_string()).unwrap_or_default(), v.get("max_minutes").map(|x| x.to_string()).unwrap_or_default(), s(v, "id")));
        }
        ProcessCmd::List { id, json: as_json, site } => {
            let v = Client::new(site.as_deref())?.processes(&id).await?;
            let list = list_items(&v, "processes");
            if as_json {
                println!("{}", serde_json::to_string_pretty(&v)?);
            } else if list.is_empty() {
                println!("no processes in this sandbox (c0mpute sandbox process start)");
            } else {
                for p in &list {
                    println!("{}", process_line(p));
                }
            }
        }
        ProcessCmd::Get { id, pid, json: as_json, site } => {
            let v = Client::new(site.as_deref())?.process(&id, &pid).await?;
            show(&v, as_json, process_line);
        }
        ProcessCmd::Logs { id, pid, tail, json: as_json, site } => {
            let v = Client::new(site.as_deref())?.process_logs(&id, &pid, tail).await?;
            if as_json {
                println!("{}", serde_json::to_string_pretty(&v)?);
            } else {
                print!("{}", s(&v, "stdout"));
                eprint!("{}", s(&v, "stderr"));
                eprintln!("[{}]", s(&v, "state"));
            }
        }
        ProcessCmd::Stop { id, pid, json: as_json, site } => {
            let v = Client::new(site.as_deref())?.stop_process(&id, &pid).await?;
            show(&v, as_json, process_line);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;

    #[derive(Parser, Debug)]
    struct T {
        #[command(subcommand)]
        cmd: SandboxCmd,
    }

    #[test]
    fn ids_are_checked_before_they_reach_a_url() {
        assert!(check_id("sbx_", "sbx_AbC-12_xyz").is_ok());
        assert!(check_id("sbx_", "sbx_../../x").is_err());
        assert!(check_id("sbp_", "sbx_abcdefgh").is_err());
        assert!(check_id("sbp_", "sbp_abc").is_err());
    }

    #[test]
    fn bodies() {
        assert_eq!(create_body("node", Some("web"), true, &["A=1".into(), "B=x=y".into()]).unwrap(), json!({"image": "node", "network": true, "name": "web", "env": {"A": "1", "B": "x=y"}}));
        assert!(create_body("node", None, false, &["NOPE".into()]).is_err());
        assert_eq!(exec_body("ls -la", Some(30), None), json!({"cmd": "ls -la", "timeout_secs": 30}));
        assert_eq!(process_body("npm run dev", Some(3000), Some(120)), json!({"cmd": "npm run dev", "port": 3000, "max_minutes": 120}));
        assert_eq!(process_body("worker", None, None), json!({"cmd": "worker"}));
        assert_eq!(put_body("a.txt", b"hi", false), json!({"files": [{"path": "a.txt", "executable": false, "content": "hi"}]}));
        assert_eq!(put_body("b.bin", &[0xff, 0x00], true)["files"][0]["content_b64"], "/wA=");
    }

    #[test]
    fn files_read_back() {
        assert_eq!(file_bytes(&json!({"type": "file", "encoding": "utf8", "content": "hello"})).unwrap(), b"hello");
        assert_eq!(file_bytes(&json!({"type": "file", "encoding": "base64", "content": "/wA="})).unwrap(), vec![0xff, 0x00]);
        assert!(file_bytes(&json!({"type": "dir", "entries": []})).is_err());
    }

    #[test]
    fn the_command_after_dashes_is_one_shell_string() {
        let t = T::parse_from(["x", "process", "start", "sbx_abcdef12", "--port", "3000", "--", "npm", "run", "dev", "--", "--host"]);
        let SandboxCmd::Process { cmd: ProcessCmd::Start { id, port, cmd, .. } } = t.cmd else { panic!() };
        assert_eq!((id.as_str(), port), ("sbx_abcdef12", Some(3000)));
        assert_eq!(join_cmd(&cmd), "npm run dev -- --host");
        let t = T::parse_from(["x", "exec", "sbx_abcdef12", "--timeout", "30", "--", "ls", "-la"]);
        let SandboxCmd::Exec { timeout, cmd, .. } = t.cmd else { panic!() };
        assert_eq!((timeout, join_cmd(&cmd)), (Some(30), "ls -la".to_string()));
        let t = T::parse_from(["x", "files", "put", "sbx_abcdef12", "./server.js"]);
        assert!(matches!(t.cmd, SandboxCmd::Files { cmd: FilesCmd::Put { .. } }));
    }

    #[test]
    fn the_tui_flags_parse() {
        let t = T::parse_from(["x", "list", "--processes", "--json"]);
        assert!(matches!(t.cmd, SandboxCmd::List { json: true, processes: true, .. }));
        let t = T::parse_from(["x", "process", "logs", "sbx_abcdef12", "sbp_abcdef12", "--tail", "500", "--json"]);
        assert!(matches!(t.cmd, SandboxCmd::Process { cmd: ProcessCmd::Logs { tail: 500, json: true, .. } }));
        let t = T::parse_from(["x", "process", "stop", "sbx_abcdef12", "sbp_abcdef12", "--json"]);
        assert!(matches!(t.cmd, SandboxCmd::Process { cmd: ProcessCmd::Stop { json: true, .. } }));
    }

    #[test]
    fn processes_attach_to_their_sandbox() {
        let v = json!({"object": "list", "data": [{"id": "sbx_aaaaaa"}, {"id": "sbx_bbbbbb"}, {"id": "sbx_cccccc"}]});
        let mut list = list_items(&v, "sandboxes");
        let mut found = std::collections::HashMap::new();
        found.insert("sbx_aaaaaa".to_string(), Ok(json!([{"id": "sbp_111111", "state": "running"}])));
        found.insert("sbx_bbbbbb".to_string(), Err("HTTP 500".to_string()));
        attach_processes(&mut list, &mut found);
        assert_eq!(list[0]["processes"][0]["id"], "sbp_111111");
        assert_eq!(list[1]["processes_error"], "HTTP 500");
        assert!(list[2].get("processes").is_none() && list[2].get("processes_error").is_none());
        assert_eq!(list_items(&json!({"processes": [1, 2]}), "processes").len(), 2);
        assert!(list_items(&json!({}), "processes").is_empty());
    }

    #[test]
    fn process_lines_read_well() {
        let v = json!({"id": "sbp_abcdef12", "state": "running", "port": 3000, "preview_url": "https://gateway.c0mpute.com/a/0123456789abcdef0123/", "paid_minutes": 5, "cost_usd": 0.01, "cmd": "node server.js", "exit_code": null, "error": null});
        assert_eq!(process_line(&v), "sbp_abcdef12 · running · port 3000 · https://gateway.c0mpute.com/a/0123456789abcdef0123/ · 5 min paid, $0.01 · node server.js");
        assert_eq!(pct("src/a b.js"), "src/a%20b.js");
    }
}
