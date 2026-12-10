//! `c0mpute models`: the model catalog c0mpute sells (c0mpute.com/models),
//! each model's status on the network, one-command installs with a live
//! progress bar, and the maintainer command that puts a model's weights on
//! c0mpute storage (DIP 0058).
//!
//!   c0mpute models [list] [--task encode|score|chat] [--json]
//!   c0mpute models status <id> [--json]
//!   c0mpute models load <id> [--no-wait] [--json]   the network picks the node
//!   c0mpute models load <id> --local                 on this node (a model-host node)
//!   c0mpute models unload <id>                       on this node: unload + delete weights
//!   c0mpute models setup                             install the runtime on this node
//!   c0mpute models mirror <id> [--write <models_mirrors.json>]   (maintainers)
//!
//! `load` calls `POST /v1/models/{id}/load` with the key `c0mpute login`
//! stored, then follows `/v1/models/{id}/load/events`. Ctrl-C detaches: the
//! load keeps going on the node.

use std::io::{IsTerminal, Write};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail};
use clap::Subcommand;
use serde_json::{Value, json};

use crate::ai_chat::{api_error, base_url, client, require_key};
use c0mpute_core::model_host;

#[derive(Subcommand, Debug, PartialEq)]
pub enum ModelsCmd {
    /// List every model c0mpute sells, with its status and warm node count.
    List {
        /// Only models for this task: encode, score or chat.
        #[arg(long)]
        task: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// One model's status: warm nodes and any install in progress.
    Status {
        id: String,
        #[arg(long)]
        json: bool,
    },
    /// Install a model on the network with a live progress bar. The network
    /// picks the node: one that has it already, else the one with the most
    /// room that fits it.
    Load {
        id: String,
        /// Start the install and return at once.
        #[arg(long)]
        no_wait: bool,
        /// On a model-host node: download and load it on this machine.
        #[arg(long)]
        local: bool,
        #[arg(long)]
        json: bool,
    },
    /// On a model-host node: unload a model and delete its weights.
    Unload { id: String },
    /// Install the model host runtime (pinned Python venv) on this machine.
    Setup,
    /// Maintainers: download a model from Hugging Face once, publish it to
    /// c0mpute storage (a hosting site), and print its manifest entry (file
    /// list with blake3) for models_mirrors.json.
    Mirror {
        id: String,
        /// Where the snapshot is staged (kept: it seeds the site).
        #[arg(long, default_value = "./model-mirrors")]
        dir: std::path::PathBuf,
        /// Add the entry to this models_mirrors.json.
        #[arg(long)]
        write: Option<std::path::PathBuf>,
        /// Seconds `hosting publish` waits for network copies.
        #[arg(long, default_value_t = 900)]
        wait_secs: u64,
        /// Hugging Face revision (commit) to snapshot.
        #[arg(long, default_value = "main")]
        revision: String,
    },
}

pub async fn run(cmd: Option<ModelsCmd>) -> Result<()> {
    match cmd.unwrap_or(ModelsCmd::List {
        task: None,
        json: false,
    }) {
        ModelsCmd::List { task, json } => list(task.as_deref(), json).await,
        ModelsCmd::Status { id, json } => status(&id, json).await,
        ModelsCmd::Load {
            id,
            local: true,
            json,
            ..
        } => load_local(&id, json).await,
        ModelsCmd::Load {
            id, no_wait, json, ..
        } => load(&id, no_wait, json).await,
        ModelsCmd::Unload { id } => {
            println!("{}", model_host::unload(&id).await?);
            Ok(())
        }
        ModelsCmd::Setup => {
            model_host::install_runtime().await?;
            println!(
                "model host runtime ready in {}",
                model_host::root().display()
            );
            Ok(())
        }
        ModelsCmd::Mirror {
            id,
            dir,
            write,
            wait_secs,
            revision,
        } => mirror(&id, &dir, write.as_deref(), wait_secs, &revision).await,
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
        "encode" => endpoint.contains("/embeddings"),
        "score" => endpoint.contains("/rerank"),
        "extract" => endpoint.contains("/extract"),
        _ => false,
    }
}

async fn list(task: Option<&str>, as_json: bool) -> Result<()> {
    if let Some(t) = task
        && !["encode", "score", "chat"].contains(&t)
    {
        bail!("--task must be encode, score or chat");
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
        let st = r["status"].as_str().unwrap_or(if r["live"] == true {
            "live"
        } else {
            "coming soon"
        });
        let warm = r["warm_nodes"]
            .as_u64()
            .filter(|n| *n > 0)
            .map(|n| format!(" ({n} warm)"))
            .unwrap_or_default();
        println!(
            "{:<60} {:<28} {}{}",
            r["id"].as_str().unwrap_or(""),
            r["task"].as_str().unwrap_or(""),
            st,
            warm
        );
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
        if let Some(n) = v["warm_nodes"].as_u64().filter(|n| *n > 0) {
            println!(
                "warm on {n} node(s){}",
                v["warm_on"]
                    .as_array()
                    .filter(|a| !a.is_empty())
                    .map(|a| format!(
                        ": {}",
                        a.iter()
                            .filter_map(Value::as_str)
                            .collect::<Vec<_>>()
                            .join(", ")
                    ))
                    .unwrap_or_default()
            );
        }
        if v["phase"].is_string() || v["status"] == "error" {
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

/// One progress line from a status object (`{status, node, phase, source,
/// bytes_done, bytes_total, percent, eta_s, error}`), `width` characters of bar.
pub fn render(id: &str, v: &Value, width: usize) -> String {
    let node = v["node"].as_str().unwrap_or("a c0mpute node");
    match (v["status"].as_str(), v["phase"].as_str()) {
        (Some("warm"), _) => format!("Ready on {node}"),
        (Some("error"), _) => format!(
            "Failed: {}",
            v["error"].as_str().unwrap_or("the load failed")
        ),
        (_, Some("loading")) => format!("Loading {id} into memory on {node}…"),
        (_, Some("starting")) => format!("Starting the install of {id} on {node}…"),
        (_, Some("downloading")) | (Some("loading"), _) => {
            let pct = v["percent"].as_f64();
            let filled = pct
                .map(|p| ((p / 100.0) * width as f64).round() as usize)
                .unwrap_or(0)
                .min(width);
            let bar = format!("[{}{}]", "#".repeat(filled), ".".repeat(width - filled));
            let pct_s = pct.map(|p| format!(" {p:.0}%")).unwrap_or_default();
            let bytes = match (v["bytes_done"].as_u64(), v["bytes_total"].as_u64()) {
                (Some(d), Some(t)) => format!("  {} / {}", mb(d), mb(t)),
                (Some(d), None) => format!("  {}", mb(d)),
                _ => String::new(),
            };
            let eta = v["eta_s"]
                .as_u64()
                .map(|s| format!("  ~{s}s"))
                .unwrap_or_default();
            let from = v["source"]
                .as_str()
                .map(|s| format!("  from {s}"))
                .unwrap_or_default();
            format!("Installing {id} on {node}  {bar}{pct_s}{bytes}{eta}{from}")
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

async fn load(id: &str, no_wait: bool, as_json: bool) -> Result<()> {
    let base = base_url(None);
    let key = require_key()?;
    let res = client()?
        .post(model_url(&base, id, "/load"))
        .bearer_auth(&key)
        .json(&json!({}))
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
    let mut p = Printer {
        tty: std::io::stdout().is_terminal() && !as_json,
        last: String::new(),
    };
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
                let Ok(v) = serde_json::from_str::<Value>(data) else {
                    continue;
                };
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
    Err(anyhow!(
        "the progress stream ended before {id} was warm; check `c0mpute models status {id}`"
    ))
}

/// `--local`: install the runtime if needed, download and load the model in
/// this process, with the same bar. The weights stay in the node's cache, so
/// the worker loads them from disk.
async fn load_local(id: &str, as_json: bool) -> Result<()> {
    let m = model_host::model(id)
        .with_context(|| format!("{id} is not in the catalog (see c0mpute models list)"))?;
    m.hostable().map_err(anyhow::Error::msg)?;
    let cfg =
        c0mpute_core::config::Config::load_or_default(&c0mpute_core::config::default_config_path())
            .map(|c| c.models)
            .unwrap_or_default();
    if !model_host::ensure(&cfg).await {
        bail!(
            "the model host runtime is not available here: {}",
            model_host::read_state()
                .and_then(|s| s.reason)
                .unwrap_or_default()
        );
    }
    let node = c0mpute_core::capabilities::node_name().unwrap_or_else(|| "this node".into());
    let mut p = Printer {
        tty: std::io::stdout().is_terminal() && !as_json,
        last: String::new(),
    };
    let task = tokio::spawn(async move { model_host::ensure_warm(m).await });
    loop {
        let st = model_host::local_state(id);
        let mut v = serde_json::to_value(&st)?;
        v["status"] = json!(st.state);
        v["node"] = json!(node);
        if as_json {
            println!("{v}");
        } else {
            p.show(render(id, &v, 30));
        }
        if task.is_finished() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    let loaded = task.await??;
    let line = render(id, &json!({"status": "warm", "node": node}), 30);
    if as_json {
        println!(
            "{}",
            json!({"status": "warm", "node": node, "source": loaded.source, "duration_ms": loaded.duration_ms})
        );
    } else {
        p.show(format!(
            "{line} (from {}, {} ms)",
            loaded.source.unwrap_or_default(),
            loaded.duration_ms
        ));
        p.done();
    }
    Ok(())
}

/// Today as `YYYY-MM-DD` (UTC).
fn httpdate_now() -> String {
    let days = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() / 86_400)
        .unwrap_or(0) as i64;
    // Civil date from days since 1970-01-01 (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02}")
}

/// A hosting site name for a model id: `m-` + 1-61 of a-z, 0-9, '-'.
pub fn site_name(id: &str) -> String {
    let mut s = String::from("m-");
    let mut dash = false;
    for c in id.to_ascii_lowercase().chars() {
        if c.is_ascii_alphanumeric() {
            s.push(c);
            dash = false;
        } else if !dash {
            s.push('-');
            dash = true;
        }
    }
    let mut s: String = s.trim_end_matches('-').chars().take(63).collect();
    while s.ends_with('-') {
        s.pop();
    }
    s
}

/// `site:    <id>` from `c0mpute hosting publish` output.
pub fn parse_site(out: &str) -> Option<String> {
    out.lines()
        .find_map(|l| l.strip_prefix("site:"))
        .map(|r| r.split_whitespace().next().unwrap_or("").to_string())
        .filter(|s| s.len() == 20 && s.bytes().all(|b| b.is_ascii_hexdigit()))
}

async fn mirror(
    id: &str,
    root: &std::path::Path,
    write: Option<&std::path::Path>,
    wait_secs: u64,
    revision: &str,
) -> Result<()> {
    let m = model_host::model(id).with_context(|| format!("{id} is not in the catalog"))?;
    m.hostable().map_err(anyhow::Error::msg)?;
    let dir = root.join(id.replace('/', "--"));
    if dir.exists() {
        tokio::fs::remove_dir_all(&dir).await?;
    }
    tokio::fs::create_dir_all(&dir).await?;
    eprintln!(
        "downloading {} @ {revision} from Hugging Face into {}",
        m.hf,
        dir.display()
    );
    let done = Arc::new(AtomicU64::new(0));
    let total = Arc::new(AtomicU64::new(0));
    let (d2, t2) = (done.clone(), total.clone());
    let ticker = tokio::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(5)).await;
            eprintln!(
                "  {} / {}",
                mb(d2.load(Ordering::Relaxed)),
                mb(t2.load(Ordering::Relaxed))
            );
        }
    });
    let fetched = model_host::fetch_hf(&m.hf, revision, &dir, &done, Some(&total)).await;
    ticker.abort();
    let (sha, files) = fetched?;
    let hash = model_host::set_hash(&files);
    let bytes: u64 = files.iter().map(|f| f.size).sum();
    eprintln!(
        "{} files, {}, set hash {hash}; publishing to c0mpute storage",
        files.len(),
        mb(bytes)
    );
    let name = site_name(id);
    let out = tokio::process::Command::new(std::env::current_exe()?)
        .args(["hosting", "publish"])
        .arg(&dir)
        .args(["--name", &name, "--wait-secs", &wait_secs.to_string()])
        .stderr(std::process::Stdio::inherit())
        .output()
        .await
        .context("run c0mpute hosting publish")?;
    let stdout = String::from_utf8_lossy(&out.stdout);
    eprint!("{stdout}");
    // The record is on the network once publish printed its site id; copies
    // are durability, not existence. With fewer than three copies, keep this
    // machine seeding until hosting nodes take theirs.
    let site = parse_site(&stdout).with_context(|| {
        format!(
            "hosting publish failed ({}) before publishing a record",
            out.status
        )
    })?;
    if !out.status.success() {
        eprintln!(
            "warning: fewer than 3 hosting nodes hold {id} yet; gateways serve it from this machine while it seeds. \
             Keep it seeding until they do: HOME={} c0mpute hosting publish {} --name {name} --wait-secs 2592000",
            std::env::var("HOME").unwrap_or_default(),
            dir.display()
        );
    }
    let entry = model_host::Mirror {
        revision: sha,
        site,
        hash,
        files,
        mirrored_at: Some(httpdate_now()),
    };
    println!("{}", serde_json::to_string_pretty(&json!({ id: entry }))?);
    if let Some(path) = write {
        let mut all: model_host::Mirrors = serde_json::from_slice(&tokio::fs::read(path).await?)?;
        all.models.insert(id.to_string(), entry);
        let mut text = serde_json::to_string_pretty(&all)?;
        text.push('\n');
        tokio::fs::write(path, text).await?;
        eprintln!("wrote {id} into {}", path.display());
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
        cmd: ModelsCmd,
    }

    #[test]
    fn parses() {
        let t = T::try_parse_from(["models", "load", "BAAI/bge-m3", "--no-wait"]).unwrap();
        assert_eq!(
            t.cmd,
            ModelsCmd::Load {
                id: "BAAI/bge-m3".into(),
                no_wait: true,
                local: false,
                json: false
            }
        );
        // The network picks the node: there is no --node.
        assert!(T::try_parse_from(["models", "load", "BAAI/bge-m3", "--node", "vienna"]).is_err());
        let t = T::try_parse_from(["models", "list", "--task", "score", "--json"]).unwrap();
        assert_eq!(
            t.cmd,
            ModelsCmd::List {
                task: Some("score".into()),
                json: true
            }
        );
        assert!(matches!(
            T::try_parse_from(["models", "status", "x"]).unwrap().cmd,
            ModelsCmd::Status { .. }
        ));
        assert!(matches!(
            T::try_parse_from(["models", "unload", "x"]).unwrap().cmd,
            ModelsCmd::Unload { .. }
        ));
        assert!(matches!(
            T::try_parse_from(["models", "mirror", "x", "--write", "m.json"])
                .unwrap()
                .cmd,
            ModelsCmd::Mirror { .. }
        ));
        assert!(T::try_parse_from(["models", "load"]).is_err());
    }

    #[test]
    fn renders_progress() {
        let v = json!({"status":"loading","node":"vienna","phase":"downloading","bytes_done":398_458_880u64,"bytes_total":943_718_400u64,"percent":42.2,"eta_s":20,"source":"c0mpute storage"});
        assert_eq!(
            render("BAAI/bge-m3", &v, 10),
            "Installing BAAI/bge-m3 on vienna  [####......] 42%  380 MB / 900 MB  ~20s  from c0mpute storage"
        );
        let v = json!({"status":"loading","node":"vienna","phase":"loading"});
        assert_eq!(
            render("BAAI/bge-m3", &v, 10),
            "Loading BAAI/bge-m3 into memory on vienna…"
        );
        assert_eq!(
            render(
                "m",
                &json!({"status":"loading","node":"n","phase":"starting"}),
                10
            ),
            "Starting the install of m on n…"
        );
        assert_eq!(
            render("m", &json!({"status":"warm","node":"vienna"}), 10),
            "Ready on vienna"
        );
        assert_eq!(
            render("m", &json!({"status":"cold"}), 10),
            "Waiting for a node to start loading m…"
        );
        assert_eq!(
            render("m", &json!({"status":"error","error":"no node"}), 10),
            "Failed: no node"
        );
        assert_eq!(
            render(
                "m",
                &json!({"status":"loading","node":"n","phase":"downloading","bytes_done":2_147_483_648u64}),
                4
            ),
            "Installing m on n  [....]  2.0 GB"
        );
    }

    #[test]
    fn task_filter_and_names() {
        assert!(row_matches_task(
            &json!({"endpoint":"POST /v1/embeddings"}),
            "encode"
        ));
        assert!(row_matches_task(
            &json!({"endpoint":"POST /v1/rerank"}),
            "score"
        ));
        assert!(row_matches_task(
            &json!({"endpoint":"POST /v1/chat/completions"}),
            "chat"
        ));
        assert!(!row_matches_task(
            &json!({"endpoint":"POST /v1/chat/completions"}),
            "encode"
        ));
        assert_eq!(
            site_name("sentence-transformers/all-MiniLM-L6-v2"),
            "m-sentence-transformers-all-minilm-l6-v2"
        );
        assert_eq!(site_name("BAAI/bge-m3"), "m-baai-bge-m3");
        assert!(site_name(&"x".repeat(100)).len() <= 63);
        assert_eq!(
            parse_site("site:    ec601e419ec508ad0d9b\nversion: 1\n"),
            Some("ec601e419ec508ad0d9b".into())
        );
        assert_eq!(parse_site("nothing"), None);
    }
}
