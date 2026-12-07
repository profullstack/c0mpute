//! `c0mpute sandbox`: agent sandboxes (DIP 0052, v2 DIP 0055). A persistent
//! `/work` on the network that commands run in, files you can read and write
//! without running anything, and long-running processes with an HTTPS preview.
//! A thin client over `/api/v1/sandboxes`, signed in like every other
//! account command (`c0mpute login`, or C0MPUTE_API_KEY). A scoped sandbox
//! token (`c0sbt_...`, from `POST /api/v1/sandboxes/<id>/tokens`) in
//! C0MPUTE_SANDBOX_TOKEN is used instead, for an agent handed one sandbox.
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
        #[arg(long)]
        site: Option<String>,
    },
    /// Stop a process (billing stops; paid blocks are not refunded).
    Stop {
        id: String,
        pid: String,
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

struct Api {
    http: reqwest::Client,
    site: String,
    key: String,
}

impl Api {
    fn new(site: Option<&str>) -> Result<Self> {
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
            let api = Api::new(site.as_deref())?;
            let v = api.post("", &create_body(&image, name.as_deref(), network, &env)?).await?;
            show(&v, as_json, sandbox_line);
        }
        SandboxCmd::List { json: as_json, site } => {
            let api = Api::new(site.as_deref())?;
            let v = api.get("").await?;
            let list = v.get("data").or_else(|| v.get("sandboxes")).and_then(Value::as_array).cloned().unwrap_or_default();
            if as_json {
                println!("{}", serde_json::to_string_pretty(&v)?);
            } else if list.is_empty() {
                println!("no sandboxes yet (c0mpute sandbox create)");
            } else {
                for x in &list {
                    println!("{}", sandbox_line(x));
                }
            }
        }
        SandboxCmd::Get { id, json: as_json, site } => {
            check_id("sbx_", &id)?;
            let v = Api::new(site.as_deref())?.get(&format!("/{id}")).await?;
            show(&v, as_json, sandbox_line);
        }
        SandboxCmd::Delete { id, site } => {
            check_id("sbx_", &id)?;
            Api::new(site.as_deref())?.delete(&format!("/{id}")).await?;
            println!("deleted {id}");
        }
        SandboxCmd::Exec { id, timeout, max_usd, json: as_json, site, cmd } => {
            check_id("sbx_", &id)?;
            let api = Api::new(site.as_deref())?;
            let mut v = api.post(&format!("/{id}/exec"), &exec_body(&join_cmd(&cmd), timeout, max_usd)).await?;
            while s(&v, "status") == "running" {
                tokio::time::sleep(Duration::from_secs(2)).await;
                let run = s(&v, "id").to_string();
                v = api.get(&format!("/{id}/runs/{}", pct(&run))).await?;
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
            check_id("sbx_", &id)?;
            let q = path.map(|p| format!("?path={}", pct(&p))).unwrap_or_default();
            let v = Api::new(site.as_deref())?.get(&format!("/{id}/files{q}")).await?;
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
            let v = Api::new(site.as_deref())?.put(&format!("/{id}/files"), &put_body(&remote, &bytes, executable)).await?;
            let w = v.pointer("/written/0").cloned().unwrap_or(Value::Null);
            println!("wrote {} ({} bytes)", s(&w, "path"), w.get("size").and_then(Value::as_u64).unwrap_or(bytes.len() as u64));
        }
        FilesCmd::Get { id, remote, output, site } => {
            check_id("sbx_", &id)?;
            let v = Api::new(site.as_deref())?.get(&format!("/{id}/files?path={}", pct(&remote))).await?;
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
            check_id("sbx_", &id)?;
            let v = Api::new(site.as_deref())?.delete(&format!("/{id}/files?path={}", pct(&path))).await?;
            println!("removed {} ({} entries)", s(&v, "path"), v.get("removed").and_then(Value::as_u64).unwrap_or(0));
        }
    }
    Ok(())
}

async fn process(cmd: ProcessCmd) -> Result<()> {
    match cmd {
        ProcessCmd::Start { id, port, max_minutes, json: as_json, site, cmd } => {
            check_id("sbx_", &id)?;
            let v = Api::new(site.as_deref())?.post(&format!("/{id}/processes"), &process_body(&join_cmd(&cmd), port, max_minutes)).await?;
            show(&v, as_json, |v| format!("{}\n${}/min, up to {} min; logs: c0mpute sandbox process logs {id} {}", process_line(v), v.get("usd_per_minute").map(|x| x.to_string()).unwrap_or_default(), v.get("max_minutes").map(|x| x.to_string()).unwrap_or_default(), s(v, "id")));
        }
        ProcessCmd::List { id, json: as_json, site } => {
            check_id("sbx_", &id)?;
            let v = Api::new(site.as_deref())?.get(&format!("/{id}/processes")).await?;
            let list = v.get("data").or_else(|| v.get("processes")).and_then(Value::as_array).cloned().unwrap_or_default();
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
            check_id("sbx_", &id)?;
            check_id("sbp_", &pid)?;
            let v = Api::new(site.as_deref())?.get(&format!("/{id}/processes/{pid}")).await?;
            show(&v, as_json, process_line);
        }
        ProcessCmd::Logs { id, pid, tail, site } => {
            check_id("sbx_", &id)?;
            check_id("sbp_", &pid)?;
            let v = Api::new(site.as_deref())?.get(&format!("/{id}/processes/{pid}/logs?tail={tail}")).await?;
            print!("{}", s(&v, "stdout"));
            eprint!("{}", s(&v, "stderr"));
            eprintln!("[{}]", s(&v, "state"));
        }
        ProcessCmd::Stop { id, pid, site } => {
            check_id("sbx_", &id)?;
            check_id("sbp_", &pid)?;
            let v = Api::new(site.as_deref())?.delete(&format!("/{id}/processes/{pid}")).await?;
            println!("{}", process_line(&v));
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
    fn process_lines_read_well() {
        let v = json!({"id": "sbp_abcdef12", "state": "running", "port": 3000, "preview_url": "https://gateway.c0mpute.com/a/0123456789abcdef0123/", "paid_minutes": 5, "cost_usd": 0.01, "cmd": "node server.js", "exit_code": null, "error": null});
        assert_eq!(process_line(&v), "sbp_abcdef12 · running · port 3000 · https://gateway.c0mpute.com/a/0123456789abcdef0123/ · 5 min paid, $0.01 · node server.js");
        assert_eq!(pct("src/a b.js"), "src/a%20b.js");
    }
}
