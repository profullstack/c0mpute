//! `c0mpute models`: the model catalog c0mpute sells (c0mpute.com/models),
//! each model's status on the network, and on-demand loads of SIE models
//! with a live progress bar.
//!
//!   c0mpute models [list] [--task encode|score|extract|chat] [--json]
//!   c0mpute models status <id> [--json]
//!   c0mpute models load <id> [--node <name>] [--no-wait] [--local] [--json]
//!   c0mpute models unload <id>          (on a node: frees it from the local SIE)
//!
//! `load` calls `POST /v1/models/{id}/load` with the key `c0mpute login`
//! stored, then follows `/v1/models/{id}/load/events`. Ctrl-C detaches: the
//! load keeps going on the node.

use std::io::{IsTerminal, Write};
use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail};
use clap::Subcommand;
use serde_json::{Value, json};

use crate::ai_chat::{api_error, base_url, client, require_key};

#[derive(Subcommand, Debug, PartialEq)]
pub enum ModelsCmd {
    /// List every model c0mpute sells, with its status and warm node count.
    List {
        /// Only models for this task: encode, score, extract or chat.
        #[arg(long)]
        task: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// One model's status: warm nodes and any load in progress.
    Status {
        id: String,
        #[arg(long)]
        json: bool,
    },
    /// Download and load an SIE model on a node, with a live progress bar.
    Load {
        id: String,
        /// Load it on this node (its public name, as on c0mpute.com/nodes).
        #[arg(long)]
        node: Option<String>,
        /// Start the load and return at once.
        #[arg(long)]
        no_wait: bool,
        /// On a node with the SIE role: load straight into the local runtime.
        #[arg(long)]
        local: bool,
        #[arg(long)]
        json: bool,
    },
    /// On a node with the SIE role: free a model (its cached weights, and its
    /// memory by restarting the local SIE container when it is warm).
    Unload { id: String },
}

pub async fn run(cmd: Option<ModelsCmd>) -> Result<()> {
    match cmd.unwrap_or(ModelsCmd::List { task: None, json: false }) {
        ModelsCmd::List { task, json } => list(task.as_deref(), json).await,
        ModelsCmd::Status { id, json } => status(&id, json).await,
        ModelsCmd::Load { id, node, no_wait, local: true, json } => {
            let _ = (node, no_wait);
            load_local(&id, json).await
        }
        ModelsCmd::Load { id, node, no_wait, json, .. } => load(&id, node.as_deref(), no_wait, json).await,
        ModelsCmd::Unload { id } => {
            let cfg = c0mpute_core::sie::attach_local()?;
            println!("{}", c0mpute_core::sie::unload_local(&cfg, &id).await?);
            Ok(())
        }
    }
}

/// `/v1/models/BAAI/bge-m3`: ids keep their slash (it is a path segment pair).
fn model_url(base: &str, id: &str, tail: &str) -> String {
    format!("{base}/v1/models/{id}{tail}")
}

/// Whether a catalog row (from /models.json) is for `task`.
pub fn row_matches_task(row: &Value, task: &str) -> bool {
    let endpoint = row["endpoint"].as_str().unwrap_or("");
    match task {
        "chat" => endpoint.contains("/chat/completions"),
        "encode" => endpoint.contains("/embeddings") || endpoint.contains("/sie/encode"),
        "score" => endpoint.contains("/rerank") || endpoint.contains("/sie/score"),
        "extract" => endpoint.contains("/sie/extract"),
        _ => false,
    }
}

async fn list(task: Option<&str>, as_json: bool) -> Result<()> {
    if let Some(t) = task
        && !["encode", "score", "extract", "chat"].contains(&t)
    {
        bail!("--task must be encode, score, extract or chat");
    }
    let base = base_url(None);
    let res = client()?.get(format!("{base}/models.json")).send().await?;
    let status = res.status();
    let text = res.text().await?;
    if !status.is_success() {
        return Err(api_error(status, &text));
    }
    let v: Value = serde_json::from_str(&text).context("the catalog is not JSON")?;
    let rows: Vec<Value> = v["sections"]
        .as_array()
        .into_iter()
        .flatten()
        .flat_map(|s| s["rows"].as_array().cloned().unwrap_or_default())
        .filter(|r| task.is_none_or(|t| row_matches_task(r, t)))
        .collect();
    if as_json {
        println!("{}", serde_json::to_string_pretty(&rows)?);
        return Ok(());
    }
    println!("{} models", rows.len());
    for r in &rows {
        let st = r["status"].as_str().unwrap_or("live");
        let warm = r["warm_nodes"].as_u64().map(|n| format!(" ({n} warm)")).unwrap_or_default();
        println!("{:<60} {:<28} {}{}", r["id"].as_str().unwrap_or(""), r["task"].as_str().unwrap_or(""), st, warm);
    }
    Ok(())
}

async fn get_status(base: &str, id: &str) -> Result<Value> {
    let res = client()?.get(model_url(base, id, "")).send().await?;
    let status = res.status();
    let text = res.text().await?;
    if !status.is_success() {
        return Err(api_error(status, &text));
    }
    Ok(serde_json::from_str(&text)?)
}

async fn status(id: &str, as_json: bool) -> Result<()> {
    let v = get_status(&base_url(None), id).await?;
    if as_json {
        println!("{}", serde_json::to_string_pretty(&v)?);
    } else {
        println!("{} {}", id, v["status"].as_str().unwrap_or("?"));
        if let Some(n) = v["warm_nodes"].as_u64() {
            println!("warm on {n} node(s){}", v["warm_on"].as_array().filter(|a| !a.is_empty()).map(|a| format!(": {}", a.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(", "))).unwrap_or_default());
        }
        if v["phase"].is_string() {
            println!("{}", render(id, &v, 30));
        }
    }
    Ok(())
}

fn mb(b: u64) -> String {
    if b >= 1024 * 1024 * 1024 {
        format!("{:.1} GB", b as f64 / 1024.0 / 1024.0 / 1024.0)
    } else {
        format!("{} MB", b / 1024 / 1024)
    }
}

/// One progress line from a status object (`{status, node, phase,
/// bytes_done, bytes_total, percent, eta_s}`), `width` characters of bar.
pub fn render(id: &str, v: &Value, width: usize) -> String {
    let node = v["node"].as_str().unwrap_or("a c0mpute node");
    match (v["status"].as_str(), v["phase"].as_str()) {
        (Some("warm"), _) => format!("Ready on {node}"),
        (Some("error"), _) => format!("Failed: {}", v["error"].as_str().unwrap_or("load failed")),
        (_, Some("loading")) => format!("Loading {id} into memory on {node}…"),
        (_, Some("downloading")) | (Some("loading"), _) => {
            let pct = v["percent"].as_f64();
            let filled = pct.map(|p| ((p / 100.0) * width as f64).round() as usize).unwrap_or(0).min(width);
            let bar = format!("[{}{}]", "#".repeat(filled), ".".repeat(width - filled));
            let pct_s = pct.map(|p| format!(" {p:.0}%")).unwrap_or_default();
            let bytes = match (v["bytes_done"].as_u64(), v["bytes_total"].as_u64()) {
                (Some(d), Some(t)) => format!("  {} / {}", mb(d), mb(t)),
                (Some(d), None) => format!("  {}", mb(d)),
                _ => String::new(),
            };
            let eta = v["eta_s"].as_u64().map(|s| format!("  ~{s}s")).unwrap_or_default();
            format!("Installing {id} on {node}  {bar}{pct_s}{bytes}{eta}")
        }
        _ => format!("Waiting for a node to start loading {id}…"),
    }
}

/// Print one update: a redrawn line on a terminal, a plain line otherwise.
struct Printer {
    tty: bool,
    last: String,
}

impl Printer {
    fn show(&mut self, line: String) {
        if line == self.last {
            return;
        }
        if self.tty {
            print!("\r\x1b[2K{line}");
            let _ = std::io::stdout().flush();
        } else {
            println!("{line}");
        }
        self.last = line;
    }
    fn done(&self) {
        if self.tty {
            println!();
        }
    }
}

async fn load(id: &str, node: Option<&str>, no_wait: bool, as_json: bool) -> Result<()> {
    let base = base_url(None);
    let key = require_key()?;
    let res = client()?
        .post(model_url(&base, id, "/load"))
        .bearer_auth(&key)
        .json(&json!({ "node": node }))
        .send()
        .await?;
    let status = res.status();
    let text = res.text().await?;
    if !status.is_success() {
        return Err(api_error(status, &text));
    }
    let first: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
    if no_wait || first["status"] == "warm" {
        if as_json {
            println!("{}", serde_json::to_string_pretty(&first)?);
        } else {
            println!("{}", render(id, &first, 30));
        }
        return Ok(());
    }
    follow(&base, &key, id, as_json).await
}

/// Follow the SSE progress stream until the model is warm (exit 0) or the
/// load fails. Ctrl-C detaches; the node keeps loading.
async fn follow(base: &str, key: &str, id: &str, as_json: bool) -> Result<()> {
    let mut res = client()?
        .get(model_url(base, id, "/load/events"))
        .bearer_auth(key)
        .header("accept", "text/event-stream")
        .send()
        .await?;
    if !res.status().is_success() {
        let s = res.status();
        return Err(api_error(s, &res.text().await.unwrap_or_default()));
    }
    let mut p = Printer { tty: std::io::stdout().is_terminal() && !as_json, last: String::new() };
    let mut buf = String::new();
    loop {
        let chunk = tokio::select! {
            c = res.chunk() => c?,
            _ = tokio::signal::ctrl_c() => {
                p.done();
                eprintln!("detached: {id} keeps loading on the node (`c0mpute models status {id}`)");
                return Ok(());
            }
        };
        let Some(chunk) = chunk else { break };
        buf.push_str(&String::from_utf8_lossy(&chunk));
        while let Some(i) = buf.find("\n\n") {
            let event: String = buf.drain(..i + 2).collect();
            for data in event.lines().filter_map(|l| l.strip_prefix("data: ")) {
                let Ok(v) = serde_json::from_str::<Value>(data) else { continue };
                if as_json {
                    println!("{v}");
                } else {
                    p.show(render(id, &v, 30));
                }
                match v["status"].as_str() {
                    Some("warm") => {
                        p.done();
                        return Ok(());
                    }
                    Some("error") => {
                        p.done();
                        bail!("{}", v["error"].as_str().unwrap_or("the load failed"));
                    }
                    _ => {}
                }
            }
        }
    }
    p.done();
    Err(anyhow!("the progress stream ended before {id} was warm; check `c0mpute models status {id}`"))
}

/// `--local`: load into this node's own SIE container, same bar.
async fn load_local(id: &str, as_json: bool) -> Result<()> {
    let m = c0mpute_core::sie::model(id).with_context(|| format!("{id} is not an allowlisted SIE model (see c0mpute models list)"))?;
    let cfg = c0mpute_core::sie::attach_local()?;
    let node = c0mpute_core::capabilities::node_name().unwrap_or_else(|| "this node".into());
    let mut p = Printer { tty: std::io::stdout().is_terminal() && !as_json, last: String::new() };
    c0mpute_core::sie::trigger_load(m);
    let started = std::time::Instant::now();
    loop {
        let st = c0mpute_core::sie::local_state(&cfg, id).await;
        let mut v = serde_json::to_value(&st)?;
        v["status"] = json!(st.state);
        v["node"] = json!(node);
        if as_json {
            println!("{v}");
        } else {
            p.show(render(id, &v, 30));
        }
        if st.state == c0mpute_core::sie::ModelStatus::Warm {
            p.done();
            return Ok(());
        }
        if started.elapsed() > Duration::from_secs(30 * 60) {
            p.done();
            bail!("{id} did not finish loading in 30 minutes");
        }
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_secs(1)) => {}
            _ = tokio::signal::ctrl_c() => {
                p.done();
                eprintln!("detached: {id} keeps loading in the local SIE");
                return Ok(());
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;

    #[derive(Parser, Debug)]
    struct T {
        #[command(subcommand)]
        cmd: ModelsCmd,
    }

    #[test]
    fn parses() {
        let t = T::try_parse_from(["models", "load", "BAAI/bge-m3", "--node", "vienna", "--no-wait"]).unwrap();
        assert_eq!(t.cmd, ModelsCmd::Load { id: "BAAI/bge-m3".into(), node: Some("vienna".into()), no_wait: true, local: false, json: false });
        let t = T::try_parse_from(["models", "list", "--task", "score", "--json"]).unwrap();
        assert_eq!(t.cmd, ModelsCmd::List { task: Some("score".into()), json: true });
        assert!(matches!(T::try_parse_from(["models", "status", "x"]).unwrap().cmd, ModelsCmd::Status { .. }));
        assert!(matches!(T::try_parse_from(["models", "unload", "x"]).unwrap().cmd, ModelsCmd::Unload { .. }));
        assert!(T::try_parse_from(["models", "load"]).is_err());
    }

    #[test]
    fn renders_progress() {
        let v = json!({"status":"loading","node":"vienna","phase":"downloading","bytes_done":398_458_880u64,"bytes_total":943_718_400u64,"percent":42.2,"eta_s":20});
        assert_eq!(render("BAAI/bge-m3", &v, 10), "Installing BAAI/bge-m3 on vienna  [####......] 42%  380 MB / 900 MB  ~20s");
        let v = json!({"status":"loading","node":"vienna","phase":"loading"});
        assert_eq!(render("BAAI/bge-m3", &v, 10), "Loading BAAI/bge-m3 into memory on vienna…");
        assert_eq!(render("m", &json!({"status":"warm","node":"vienna"}), 10), "Ready on vienna");
        assert_eq!(render("m", &json!({"status":"cold"}), 10), "Waiting for a node to start loading m…");
        assert_eq!(render("m", &json!({"status":"error","error":"no node"}), 10), "Failed: no node");
        // Big repos in GB, no total yet.
        assert_eq!(render("m", &json!({"status":"loading","node":"n","phase":"downloading","bytes_done":2_147_483_648u64}), 4), "Installing m on n  [....]  2.0 GB");
    }

    #[test]
    fn task_filter() {
        assert!(row_matches_task(&json!({"endpoint":"POST /v1/embeddings"}), "encode"));
        assert!(row_matches_task(&json!({"endpoint":"POST /v1/rerank"}), "score"));
        assert!(row_matches_task(&json!({"endpoint":"POST /v1/sie/extract"}), "extract"));
        assert!(row_matches_task(&json!({"endpoint":"POST /v1/chat/completions"}), "chat"));
        assert!(!row_matches_task(&json!({"endpoint":"POST /v1/chat/completions"}), "encode"));
    }
}
