//! `c0mpute connect list`, `c0mpute files <node> ...`, `c0mpute run <node> -- <cmd>`
//! and `c0mpute workspace ...`: the CLI face of workspaces (docs/workspaces.md).
//! Requests go through c0mpute.com (signed fleet commands) to the node, which
//! runs them inside the owner's VM there, never on the host.

use std::io::{Read, Write};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, anyhow, bail};
use base64::Engine;
use clap::Subcommand;
use reqwest::Method;
use serde_json::{Value, json};

use crate::account_cli::api;

#[derive(Subcommand, Debug)]
pub enum ConnectCmd {
    /// Your nodes (online, last seen, workspace), the apps on them and your hosting sites.
    #[command(alias = "ls")]
    List {
        #[arg(long)]
        json: bool,
    },
}

#[derive(Subcommand, Debug)]
pub enum FilesCmd {
    /// List a folder in the node's workspace (default: its root).
    Ls { path: Option<String> },
    /// Print a file (up to 1 MiB).
    Cat { path: String },
    /// Write a file (up to 1 MiB) from --from <local file>, or stdin.
    Put {
        path: String,
        #[arg(long)]
        from: Option<std::path::PathBuf>,
    },
    /// Remove a file or folder.
    Rm { path: String },
    /// Move or rename.
    Mv { from: String, to: String },
    /// Make a folder (and its parents).
    Mkdir { path: String },
}

#[derive(Subcommand, Debug)]
pub enum WorkspaceCmd {
    /// On this node: is there VM isolation (devvm or Kata), and the limits.
    Status {
        #[arg(long)]
        json: bool,
    },
    /// On this node: its append-only log of workspace requests.
    Audit {
        #[arg(long, default_value_t = 50)]
        lines: usize,
    },
    /// Run a command in a node's workspace: `c0mpute workspace run <node> -- uname -a`.
    Run {
        node: String,
        #[arg(long)]
        timeout: Option<u64>,
        #[arg(last = true, required = true)]
        cmd: Vec<String>,
    },
}

pub async fn connect(cmd: ConnectCmd) -> Result<()> {
    let ConnectCmd::List { json } = cmd;
    let v = api(Method::GET, "/api/v1/connect", None).await?;
    if json {
        println!("{}", serde_json::to_string_pretty(&v)?);
        return Ok(());
    }
    print!("{}", v["text"].as_str().unwrap_or(""));
    Ok(())
}

/// Start a request and follow it to the end, printing output as it comes.
/// Returns the command's exit code (None when it did not run).
pub async fn follow(node: &str, body: Value) -> Result<Option<i32>> {
    let mut b = body;
    b["node"] = json!(node);
    let v = api(Method::POST, "/api/v1/workspace/runs", Some(b)).await?;
    let id = v["run"]["id"].as_str().ok_or_else(|| anyhow!("no run id in the answer"))?.to_string();
    let started = Instant::now();
    let mut after = 0u64;
    let mut out = std::io::stdout();
    let mut err = std::io::stderr();
    loop {
        tokio::time::sleep(Duration::from_millis(700)).await;
        let r = match api(Method::GET, &format!("/api/v1/workspace/runs/{id}?after={after}"), None).await {
            Ok(r) => r,
            // A deploy answers 5xx for a moment: keep going.
            Err(e) if started.elapsed() < Duration::from_secs(900) && e.to_string().contains("HTTP 5") => continue,
            Err(e) => return Err(e),
        };
        for c in r["chunks"].as_array().cloned().unwrap_or_default() {
            let d = c["d"].as_str().unwrap_or("");
            if c["s"] == "e" {
                let _ = err.write_all(d.as_bytes());
            } else {
                let _ = out.write_all(d.as_bytes());
            }
            after = after.max(c["seq"].as_u64().unwrap_or(after));
        }
        let _ = out.flush();
        let run = &r["run"];
        match run["status"].as_str().unwrap_or("") {
            "done" | "failed" | "expired" => {
                let res = &run["result"];
                if let Some(e) = res["error"].as_str().or_else(|| run["error"].as_str()) {
                    bail!("{e}");
                }
                if run["status"] == "expired" {
                    bail!("the node did not pick it up in time (offline, or older than v0.3.161)");
                }
                if res["timed_out"] == true {
                    eprintln!("(timed out)");
                }
                if res["truncated"] == true {
                    eprintln!("(output cut at 1 MiB)");
                }
                return Ok(res["code"].as_i64().map(|c| c as i32));
            }
            _ => {}
        }
    }
}

pub async fn files(node: String, cmd: FilesCmd) -> Result<()> {
    let body = match cmd {
        FilesCmd::Ls { path } => json!({"op": "ls", "path": path.unwrap_or_default()}),
        FilesCmd::Cat { path } => json!({"op": "cat", "path": path}),
        FilesCmd::Put { path, from } => {
            let mut data = Vec::new();
            match from {
                Some(f) => {
                    data = std::fs::read(&f).with_context(|| format!("read {}", f.display()))?;
                }
                None => {
                    std::io::stdin().take(c0mpute_core::workspace::MAX_FILE_BYTES as u64 + 1).read_to_end(&mut data)?;
                }
            }
            if data.len() > c0mpute_core::workspace::MAX_FILE_BYTES {
                bail!("files are at most 1 MiB");
            }
            json!({"op": "put", "path": path, "data_b64": base64::engine::general_purpose::STANDARD.encode(&data)})
        }
        FilesCmd::Rm { path } => json!({"op": "rm", "path": path}),
        FilesCmd::Mv { from, to } => json!({"op": "mv", "from": from, "to": to}),
        FilesCmd::Mkdir { path } => json!({"op": "mkdir", "path": path}),
    };
    match follow(&node, body).await? {
        Some(0) => Ok(()),
        Some(c) => std::process::exit(c),
        None => Ok(()),
    }
}

/// `c0mpute run <node> -- <cmd>` and `c0mpute workspace run`: exits with the command's code.
pub async fn run(node: &str, cmd: &[String], timeout: Option<u64>) -> Result<()> {
    let line = if cmd.len() == 1 { cmd[0].clone() } else { cmd.iter().map(|w| quote(w)).collect::<Vec<_>>().join(" ") };
    let mut body = json!({"op": "exec", "cmd": line});
    if let Some(t) = timeout {
        body["timeout_secs"] = json!(t);
    }
    match follow(node, body).await? {
        Some(0) => Ok(()),
        Some(c) => std::process::exit(c),
        None => Ok(()),
    }
}

pub async fn workspace(cmd: WorkspaceCmd) -> Result<()> {
    match cmd {
        WorkspaceCmd::Status { json } => crate::workspace_agent::status(json).await,
        WorkspaceCmd::Audit { lines } => crate::workspace_agent::audit_tail(lines),
        WorkspaceCmd::Run { node, timeout, cmd } => run(&node, &cmd, timeout).await,
    }
}

/// One argv word for `sh -c` (words with nothing special stay bare).
pub fn quote(w: &str) -> String {
    if !w.is_empty() && w.chars().all(|c| c.is_ascii_alphanumeric() || "-_./=:,@%+".contains(c)) {
        w.to_string()
    } else {
        c0mpute_core::workspace::sh_quote(w)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn argv_words_are_quoted_for_the_guest_shell() {
        assert_eq!(quote("uname"), "uname");
        assert_eq!(quote("-a"), "-a");
        assert_eq!(quote("a b"), "'a b'");
        assert_eq!(quote("it's"), "'it'\\''s'");
        assert_eq!(quote(""), "''");
    }
}
