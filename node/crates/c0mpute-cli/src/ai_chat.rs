//! `c0mpute chat`: chat with models on the c0mpute network, either peer to
//! peer (`--p2p`, and the default when not signed in: an `infernet.inference`
//! auction over libp2p, answered by a worker's own Ollama/llama-server; see
//! `c0mpute_core::inference`) or through c0mpute.com with a signed-in key.
//!
//! ```text
//! c0mpute chat --p2p "explain LoRA"      # a worker answers over libp2p, no account
//! c0mpute chat login                     # device sign-in: approve on c0mpute.com with CoinPay (DID required)
//! c0mpute chat "explain LoRA"            # one answer, streamed
//! c0mpute chat                           # interactive session (TTY), saved under ~/.c0mpute/chats
//! c0mpute chat --resume [id]             # reopen the last (or a given) conversation
//! c0mpute chat history                   # saved conversations, this machine's and the account's
//! cat notes.md | c0mpute chat --system "summarize"
//! c0mpute chat models | whoami | logout
//! c0mpute chat mcp                       # stdio MCP bridge to https://c0mpute.com/api/mcp
//! c0mpute chat connect hosting --name n1 # publish what you /push hosting from c0mpute.com/chat
//! c0mpute chat push hosting ls           # your pushed sites (also nodes, status, rm, <name> <dir>)
//! c0mpute chat plugins add threatcrush   # chat plugins: remote MCP tools the model can use (ls, add, rm, on, off)
//! ```
//!
//! The key lives in `~/.c0mpute/chat.json` (0600). `C0MPUTE_API_KEY` and
//! `C0MPUTE_URL` override it, for CI and other machines.

use std::io::{BufRead, IsTerminal, Read, Write};
use std::path::PathBuf;
use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail};
use clap::Parser;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::chat_history::{self, Convo};
use crate::money::{self, Held};

const DEFAULT_URL: &str = "https://c0mpute.com";

#[derive(Parser, Debug)]
#[command(
    name = "c0mpute chat",
    about = "Chat with open models on the c0mpute network",
    long_about = "Chat with open models on the c0mpute network (served by Infernet provider nodes).\n\n\
Sign in once with `c0mpute chat login` (CoinPay, a DID is required), then:\n\n  \
c0mpute chat \"what is a LoRA adapter?\"\n  \
c0mpute chat                      # interactive\n  \
cat file.md | c0mpute chat --system \"summarize this\"\n  \
c0mpute chat models | whoami | logout\n  \
c0mpute chat mcp                  # stdio MCP server for Claude Code, Cursor, ...\n  \
c0mpute chat connect hosting --name <node>  # publish what you /push hosting in the chat\n  \
c0mpute chat push hosting ls | nodes | status <name> -w | rm <name> | <name> <dir>\n  \
c0mpute mcp add --transport http dbml https://dbml.db.pit.world/mcp  # add a remote MCP server (claude mcp add syntax)\n  \
c0mpute chat plugins ls | add <url|name> [--key] | rm | on | off | key | rename <name>  # tools from remote MCP servers\n  \
c0mpute plugins paper moomoo | live moomoo --confirm  # brokerage orders: paper (default) or real money\n\n\
A money action (Mercury payment, CoinPay invoice, moomoo order) shows its card and runs only after you\n\
type y at the terminal. --yes approves the other held tool calls, never a money one.\n\n\
--debug (or C0MPUTE_DEBUG=1) prints [debug] key=value lines on stderr: the endpoint, model asked for and\n\
served, payload size and token estimate, TCP connect, time to headers, first byte, first token and total,\n\
response size, HTTP status and error bodies, and which node answered and why (route, worker or provider\n\
with its name, class and version, the candidates and scores, the bids the auction weighed). With --p2p it\n\
shows the peers' bids, the ranking, the draw, re-awards and requeues. Secrets are redacted.\n\n  \
c0mpute chat --debug -m qwen2.5:0.5b \"say hi\"\n\n\
Secure p2p messaging moved to `c0mpute dm`."
)]
struct Args {
    /// Model id (see `c0mpute chat models`); default: any live model.
    #[arg(long, short)]
    model: Option<String>,
    /// System prompt.
    #[arg(long, short)]
    system: Option<String>,
    /// Cap on generated tokens.
    #[arg(long)]
    max_tokens: Option<u32>,
    /// Sampling temperature (0-2).
    #[arg(long)]
    temperature: Option<f32>,
    /// Print the full JSON response instead of streaming text.
    #[arg(long)]
    json: bool,
    /// Ask a worker directly over libp2p (`infernet.inference`): no sign-in,
    /// no c0mpute.com. The default when this machine is not signed in.
    #[arg(long)]
    p2p: bool,
    /// With --p2p: the most you pay a worker for one answer, in USD.
    #[arg(long, default_value_t = 0.01)]
    max_price: f64,
    /// With --p2p: seconds to wait for an answer.
    #[arg(long, default_value_t = 300)]
    timeout_s: u64,
    /// c0mpute site URL (default https://c0mpute.com, or $C0MPUTE_URL).
    #[arg(long)]
    url: Option<String>,
    /// Approve held plugin calls that move no money without asking. A money
    /// action (Mercury, CoinPay, moomoo: payments, invoices, orders) is never
    /// approved by this: it shows its card and waits for `y` at a terminal.
    #[arg(long, short = 'y')]
    yes: bool,
    /// Reopen a saved conversation in the interactive session: the most
    /// recent with no value, or one id from `c0mpute chat history` (this
    /// machine's, else the account's).
    #[arg(long, num_args = 0..=1, default_missing_value = "", value_name = "ID")]
    resume: Option<String>,
    /// Do not read the web for this chat. By default, like the web chat, a
    /// question about the world is searched on pit.world and a link you paste
    /// is read, and the answer cites those pages.
    #[arg(long)]
    no_web: bool,
    /// The prompt. Omit for an interactive session, or pipe it on stdin.
    prompt: Vec<String>,
}

#[derive(Serialize, Deserialize, Default)]
struct Saved {
    url: Option<String>,
    key: Option<String>,
}

fn config_path() -> Result<PathBuf> {
    let home = std::env::var("HOME").map_err(|_| anyhow!("HOME not set"))?;
    Ok(PathBuf::from(home).join(".c0mpute").join("chat.json"))
}

fn load() -> Saved {
    config_path()
        .ok()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn store(saved: &Saved) -> Result<PathBuf> {
    let path = config_path()?;
    std::fs::create_dir_all(path.parent().unwrap())?;
    let body = serde_json::to_string_pretty(saved)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&path)?;
        f.write_all(body.as_bytes())?;
    }
    #[cfg(not(unix))]
    std::fs::write(&path, body)?;
    Ok(path)
}

pub(crate) fn base_url(flag: Option<&str>) -> String {
    flag.map(str::to_string)
        .or_else(|| std::env::var("C0MPUTE_URL").ok().filter(|s| !s.is_empty()))
        .or_else(|| load().url)
        .unwrap_or_else(|| DEFAULT_URL.into())
        .trim_end_matches('/')
        .to_string()
}

pub(crate) fn api_key() -> Option<String> {
    std::env::var("C0MPUTE_API_KEY")
        .ok()
        .filter(|s| !s.is_empty())
        .or_else(|| load().key)
}

pub(crate) fn require_key() -> Result<String> {
    api_key().ok_or_else(|| anyhow!("not signed in: run `c0mpute login` (or set C0MPUTE_API_KEY)"))
}

pub(crate) fn client() -> Result<reqwest::Client> {
    Ok(reqwest::Client::builder()
        .user_agent(concat!("c0mpute-cli/", env!("CARGO_PKG_VERSION")))
        .connect_timeout(Duration::from_secs(15))
        .build()?)
}

/// Pull `error.message` (or `error`) out of an API error body.
pub(crate) fn api_error(status: reqwest::StatusCode, body: &str) -> anyhow::Error {
    let msg = serde_json::from_str::<Value>(body)
        .ok()
        .and_then(|v| {
            v.pointer("/error/message")
                .or_else(|| v.get("error"))
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .unwrap_or_else(|| body.chars().take(300).collect());
    anyhow!("HTTP {}: {msg}", status.as_u16())
}

pub async fn run(args: &[String]) -> Result<()> {
    // `--debug` was already taken (main enables debug mode from argv).
    let args: Vec<String> = args.iter().filter(|a| a.as_str() != "--debug").cloned().collect();
    let args = args.as_slice();
    match args.first().map(String::as_str) {
        Some("login") => return login(args.get(1..).unwrap_or_default()).await,
        Some("logout") => return logout(),
        Some("whoami") => return whoami(&base_url(None)).await,
        Some("models") => return models(&base_url(None)).await,
        Some("mcp") => return mcp_stdio(&base_url(None)).await,
        Some("connect") => return crate::chat_connect::run(args.get(1..).unwrap_or_default()).await,
        Some("push") => return crate::chat_push::run(args.get(1..).unwrap_or_default()).await,
        Some("plugins") | Some("plugin") => return crate::chat_plugins::run(args.get(1..).unwrap_or_default()).await,
        Some("history") => return history(&base_url(None)).await,
        Some("commands") => return commands_help(&base_url(None)).await,
        _ => {}
    }
    let a = Args::try_parse_from(std::iter::once("c0mpute chat".to_string()).chain(args.iter().cloned()))
        .unwrap_or_else(|e| e.exit());
    let url = base_url(a.url.as_deref());
    let p2p = a.p2p || api_key().is_none();
    if p2p && !a.p2p {
        eprintln!("(not signed in: asking a c0mpute worker peer to peer; `c0mpute chat login` uses c0mpute.com instead)");
    }

    let mut prompt = a.prompt.join(" ");
    let stdin = std::io::stdin();
    if !stdin.is_terminal() {
        let mut piped = String::new();
        stdin.lock().read_to_string(&mut piped)?;
        if !piped.trim().is_empty() {
            prompt = if prompt.is_empty() { piped } else { format!("{prompt}\n\n{piped}") };
        }
    }

    let mut messages = Vec::new();
    if let Some(s) = &a.system {
        messages.push(json!({"role": "system", "content": s}));
    }
    if let Some(id) = &a.resume {
        if !prompt.trim().is_empty() {
            bail!("--resume opens the interactive session: drop the prompt, then type it there");
        }
        let convo = find_saved(&url, id, if p2p { None } else { api_key() }).await?;
        if p2p {
            return P2pChat::boot(&a).await?.repl(&a, convo).await;
        }
        return repl(&url, &require_key()?, &a, convo).await;
    }
    if prompt.trim().is_empty() {
        if !std::io::stdin().is_terminal() {
            bail!("no prompt: pass it as an argument or pipe it on stdin");
        }
        let convo = Convo::new(a.model.as_deref(), messages);
        if p2p {
            return P2pChat::boot(&a).await?.repl(&a, convo).await;
        }
        return repl(&url, &require_key()?, &a, convo).await;
    }
    if is_help(prompt.trim()) {
        return commands_help(&url).await;
    }
    messages.push(json!({"role": "user", "content": prompt}));
    if p2p {
        let chat = P2pChat::boot(&a).await?;
        let (text, raw) = chat.ask(&a, a.model.clone(), &messages).await?;
        if a.json {
            println!("{}", serde_json::to_string_pretty(&raw)?);
        } else {
            println!("{text}");
        }
        return Ok(());
    }
    let key = require_key()?;
    let mut turn = complete(&url, &key, &a, &messages, a.json, &[], None).await?;
    if a.json {
        println!("{}", turn.answer);
        return Ok(());
    }
    // A chat plugin wants to run a held tool: a money action shows its card
    // and needs `y` at the terminal; --yes approves only the others.
    while !turn.approvals.is_empty() {
        let ok = ask_approvals(&url, &key, &mut turn.approvals, a.yes, std::io::stdin().is_terminal()).await?;
        if ok.is_empty() {
            break;
        }
        turn = complete(&url, &key, &a, &messages, false, &ok, None).await?;
    }
    Ok(())
}

/// One answer from c0mpute.com, plus any plugin calls waiting for approval.
pub(crate) struct Turn {
    answer: String,
    /// Calls held for approval, each with its signed token.
    approvals: Vec<Held>,
}

/// "plugin · tool {args}" for a plugin event.
fn describe_call(e: &Value) -> String {
    let args = e.get("arguments").map(|a| a.to_string()).unwrap_or_default();
    let args = if args.len() > 200 { format!("{}…", &args[..args.char_indices().nth(200).map(|(i, _)| i).unwrap_or(args.len())]) } else { args };
    format!("{} · {} {}", e["plugin"].as_str().unwrap_or("?"), e["tool"].as_str().unwrap_or("?"), if args == "{}" { String::new() } else { args })
}

/// "[1] Title · https://..." for each web source of a grounded turn.
fn source_lines(sources: &Value) -> Vec<String> {
    sources
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|s| {
                    let url = s["url"].as_str()?;
                    let title: String = s["title"].as_str().unwrap_or("").chars().take(80).collect();
                    Some(format!("[{}] {} · {url}", s["n"].as_u64().unwrap_or(0), title.replace('\n', " ")))
                })
                .collect()
        })
        .unwrap_or_default()
}

/// Print a chat plugin step to stderr (the answer itself goes to stdout).
fn show_plugin_event(e: &Value, approvals: &mut Vec<Held>) {
    match e["type"].as_str() {
        Some("tool_call") => eprintln!("\x1b[2m[plugin] {}\x1b[0m", describe_call(e)),
        Some("tool_result") => {
            let ok = e["ok"].as_bool().unwrap_or(false);
            let text: String = e["text"].as_str().unwrap_or("").chars().take(160).collect::<String>().replace('\n', " ");
            eprintln!("\x1b[2m[plugin] {} {} {}\x1b[0m", if ok { "ok" } else { "failed" }, e["tool"].as_str().unwrap_or(""), text);
        }
        Some("approval_needed") => {
            eprintln!("\x1b[33m[plugin] wants to run {}\x1b[0m", describe_call(e));
            if let Some(h) = Held::from_event(e) {
                approvals.push(h);
            }
        }
        Some("plugin_error") => eprintln!("\x1b[33m[plugin] {}\x1b[0m", e["message"].as_str().unwrap_or("")),
        _ => {}
    }
}

/// Settle which held calls are money actions: a call the server summarized
/// already is; otherwise the plugin's URL decides (by host, like the server),
/// looked up once. A failed lookup counts as money, never as less.
async fn classify_held(url: &str, key: &str, held: &mut [Held]) {
    if held.iter().all(|h| h.summary.is_some()) {
        return;
    }
    let urls: Option<std::collections::HashMap<String, String>> = async {
        let res = client().ok()?.get(format!("{url}/api/v1/chat/plugins")).bearer_auth(key).timeout(Duration::from_secs(20)).send().await.ok()?;
        if !res.status().is_success() {
            return None;
        }
        let v: Value = res.json().await.ok()?;
        Some(
            v["plugins"]
                .as_array()?
                .iter()
                .filter_map(|p| Some((p["slug"].as_str()?.to_string(), p["url"].as_str()?.to_string())))
                .collect(),
        )
    }
    .await;
    for h in held.iter_mut().filter(|h| h.summary.is_none()) {
        match &urls {
            Some(m) => h.classify(Some(m.get(&h.plugin).map(String::as_str).unwrap_or(""))),
            None => h.classify(None),
        }
    }
}

/// What to do with one held call; prints the card for a money action and the
/// reason for a decline. `Some(true)` = ask now.
fn present(h: &Held, yes: bool, interactive: bool) -> Option<bool> {
    if h.money {
        eprintln!("\x1b[33m{}\x1b[0m", money::render_card(h));
    }
    match money::plan(h, yes, interactive) {
        money::Plan::Approve => {
            eprintln!("\x1b[2m(approved by --yes: {})\x1b[0m", h.describe());
            Some(false)
        }
        money::Plan::Ask => {
            eprint!("{}", money::prompt(h));
            std::io::stderr().flush().ok();
            Some(true)
        }
        money::Plan::Decline(why) => {
            eprintln!("\x1b[33m{why}\x1b[0m");
            None
        }
    }
}

/// Approval for each held call (one-shot mode); returns the approved tokens.
async fn ask_approvals(url: &str, key: &str, held: &mut [Held], yes: bool, interactive: bool) -> Result<Vec<String>> {
    classify_held(url, key, held).await;
    let mut ok = Vec::new();
    for h in held.iter() {
        match present(h, yes, interactive) {
            Some(false) => ok.push(h.token.clone()),
            Some(true) => {
                let mut line = String::new();
                std::io::stdin().lock().read_line(&mut line)?;
                if money::accepts(&line) {
                    ok.push(h.token.clone());
                }
            }
            None => {}
        }
    }
    Ok(ok)
}

/// A resumable turn's run id, known once the server names it. Shared so the
/// REPL can still cancel the run after Ctrl+C dropped the request, and saved
/// into the conversation file at once (`pending_run`) so `--resume` can
/// reattach after a crash.
pub(crate) struct RunTrack {
    id: std::sync::Mutex<Option<String>>,
    save: Option<Convo>,
}

impl RunTrack {
    fn new(save: Option<Convo>) -> Self {
        Self { id: std::sync::Mutex::new(None), save }
    }

    fn id(&self) -> Option<String> {
        self.id.lock().ok().and_then(|g| g.clone())
    }

    fn seen(&self, id: &str) {
        let Ok(mut g) = self.id.lock() else { return };
        if g.as_deref() == Some(id) {
            return;
        }
        *g = Some(id.to_string());
        if let Some(c) = &self.save {
            let mut c = c.clone();
            c.pending_run = Some(id.to_string());
            chat_history::save(&c).ok();
        }
    }
}

/// The run id in a `{"object":"c0mpute.run","id":...}` SSE event.
fn run_event_id(v: &Value) -> Option<&str> {
    (v["object"].as_str() == Some("c0mpute.run")).then(|| v["id"].as_str()).flatten().filter(|id| !id.is_empty() && id.len() <= 128)
}

const CUT_OFF: &str = "the answer stream was cut off (the serving node or the network restarted); try again";

enum StreamEnd {
    Done,
    /// The connection broke before [DONE]: worth reattaching to the run.
    Cut,
}

/// "0:12 · ~45 tokens · 3.6 tok/s · first token 4.1 s · qwen2.5-coder:7b"
/// from a `: stats` object (c0mpute.com lib/chat/live-stats.ts).
fn stats_text(v: &Value) -> String {
    let mmss = |ms: f64| {
        let t = (ms / 1000.0).round().max(0.0) as u64;
        format!("{}:{:02}", t / 60, t % 60)
    };
    let mut parts = vec![mmss(v["elapsed_ms"].as_f64().unwrap_or(0.0))];
    if v["phase"].as_str() == Some("queued") {
        parts.push("waiting for a node".into());
        if let Some(eta) = v["eta_ms"].as_f64() {
            parts.push(if eta > 0.0 { format!("about {} left", mmss(eta)) } else { "past the estimate".into() });
        }
    } else {
        let est = if v["estimated"].as_bool().unwrap_or(true) { "~" } else { "" };
        parts.push(format!("{est}{} tokens", v["tokens_out"].as_u64().unwrap_or(0)));
        if let Some(tps) = v["tokens_per_s"].as_f64() {
            parts.push(format!("{tps} tok/s"));
        }
        if let Some(ttft) = v["ttft_ms"].as_f64() {
            parts.push(format!("first token {:.1} s", ttft / 1000.0));
        }
    }
    if let Some(m) = v["model"].as_str() {
        parts.push(m.to_string());
    }
    parts.join(" · ")
}

/// Read one SSE answer to the end: text to stdout, plugin steps to stderr.
async fn read_stream(res: &mut reqwest::Response, answer: &mut String, waiting: &mut Vec<Held>, track: Option<&RunTrack>, dbg: &mut crate::debug::Turn) -> Result<StreamEnd> {
    let mut out = std::io::stdout();
    let mut buf = String::new();
    // A status line (queued, asking a node, running a tool) shown on stderr
    // until the first token, then wiped: a slow network is never a blank screen.
    let tty = std::io::IsTerminal::is_terminal(&std::io::stderr());
    let mut status_shown = false;
    loop {
        let chunk = match res.chunk().await {
            Ok(Some(c)) => c,
            // A plain stream may end without [DONE] (the old behaviour: that
            // is the answer). A resumable run always ends with [DONE], so an
            // early end there means the connection broke.
            Ok(None) if track.and_then(RunTrack::id).is_none() => return Ok(StreamEnd::Done),
            Ok(None) => return Ok(StreamEnd::Cut),
            Err(_) if track.and_then(RunTrack::id).is_none() => bail!(CUT_OFF),
            Err(_) => return Ok(StreamEnd::Cut),
        };
        dbg.on_bytes(chunk.len());
        buf.push_str(&String::from_utf8_lossy(&chunk));
        while let Some(nl) = buf.find('\n') {
            let line = buf[..nl].trim().to_string();
            buf.drain(..=nl);
            // ": stats {...}": live time / estimate / tokens / speed from the
            // server. Before the first token it replaces the status line; when
            // the turn is done it becomes a one-line summary (stderr, TTY only).
            if let Some(s) = line.strip_prefix(": stats") {
                if tty {
                    if let Ok(v) = serde_json::from_str::<Value>(s.trim()) {
                        if v["phase"].as_str() == Some("done") {
                            if status_shown {
                                eprint!("\r\x1b[2K");
                                status_shown = false;
                            }
                            if !answer.is_empty() {
                                out.flush().ok();
                                eprint!("\n\x1b[2m— {}\x1b[0m", stats_text(&v));
                            }
                        } else if answer.is_empty() {
                            eprint!("\r\x1b[2K\x1b[2m// {}\x1b[0m", stats_text(&v));
                            status_shown = true;
                        }
                    }
                }
                continue;
            }
            // Which node served it and why (Infernet, through c0mpute.com).
            if let Some(r) = line.strip_prefix(": route ") {
                dbg.on_route(r.trim());
                continue;
            }
            if let Some(s) = line.strip_prefix(": status") {
                if crate::debug::enabled() {
                    crate::debug::line("stream.status", &[("status", s.trim().to_string())]);
                }
                if tty && answer.is_empty() {
                    if let Some(msg) = serde_json::from_str::<Value>(s.trim()).ok().as_ref().and_then(|v| v["message"].as_str()) {
                        eprint!("\r\x1b[2K\x1b[2m// {msg}\x1b[0m");
                        status_shown = true;
                    }
                }
                continue;
            }
            let Some(data) = line.strip_prefix("data:").map(str::trim) else { continue };
            if data == "[DONE]" {
                return Ok(StreamEnd::Done);
            }
            let Ok(v) = serde_json::from_str::<Value>(data) else { continue };
            if let Some(msg) = v.pointer("/error/message").and_then(Value::as_str) {
                if status_shown {
                    eprintln!();
                }
                crate::debug::line("stream.error", &[("error", data.chars().take(2000).collect())]);
                out.flush().ok();
                bail!("{msg}");
            }
            if let Some(id) = run_event_id(&v) {
                if let Some(t) = track {
                    t.seen(id);
                }
                continue;
            }
            if v["object"].as_str() == Some("c0mpute.plugin_event") {
                show_plugin_event(&v["event"], waiting);
                continue;
            }
            // The pages a grounded answer cites as [n] (the web chat shows them as cards).
            if v["object"].as_str() == Some("c0mpute.sources") {
                if status_shown {
                    eprint!("\r\x1b[2K");
                    status_shown = false;
                }
                for line in source_lines(&v["sources"]) {
                    eprintln!("\x1b[2m{line}\x1b[0m");
                }
                continue;
            }
            if let Some(t) = v.pointer("/choices/0/delta/content").and_then(Value::as_str) {
                if !t.is_empty() {
                    dbg.on_token();
                }
                if status_shown {
                    eprint!("\r\x1b[2K");
                    status_shown = false;
                }
                answer.push_str(t);
                print!("{t}");
                out.flush().ok();
            }
        }
    }
}

/// GET the run's replay, retrying a dropped network for about 30 s.
/// None: the run is gone (unknown, expired, or the server restarted).
async fn reattach(url: &str, key: &str, id: &str) -> Result<Option<reqwest::Response>> {
    let client = client()?;
    for wait in [0u64, 1, 2, 4, 8, 15] {
        tokio::time::sleep(Duration::from_secs(wait)).await;
        match client.get(format!("{url}/api/v1/chat/runs/{id}")).bearer_auth(key).send().await {
            Ok(r) if r.status().is_success() => return Ok(Some(r)),
            Ok(r) if r.status().as_u16() == 404 => return Ok(None),
            Ok(r) if r.status().as_u16() == 401 => bail!("{}\nrun `c0mpute chat login`", api_error(r.status(), &r.text().await.unwrap_or_default())),
            _ => {}
        }
    }
    Ok(None)
}

/// Stream a turn, reattaching to its run when the connection drops.
async fn stream_turn(url: &str, key: &str, mut res: reqwest::Response, track: Option<&RunTrack>, dbg: &mut crate::debug::Turn) -> Result<Turn> {
    let mut answer = String::new();
    let mut waiting = Vec::new();
    for _ in 0..5 {
        match read_stream(&mut res, &mut answer, &mut waiting, track, dbg).await? {
            StreamEnd::Done => {
                println!();
                return Ok(Turn { answer, approvals: waiting });
            }
            StreamEnd::Cut => {
                let Some(id) = track.and_then(RunTrack::id) else { bail!(CUT_OFF) };
                let Some(r) = reattach(url, key, &id).await? else { bail!(CUT_OFF) };
                // The replay starts from the beginning of the answer.
                eprintln!("\n\x1b[2m(reconnected, replaying)\x1b[0m");
                answer.clear();
                waiting.clear();
                res = r;
            }
        }
    }
    bail!(CUT_OFF)
}

/// Stop a resumable run on the server (closing the connection no longer
/// does). Fire and forget.
fn cancel_run(url: &str, key: &str, id: &str) {
    let (url, key, id) = (url.to_string(), key.to_string(), id.to_string());
    tokio::spawn(async move {
        if let Ok(c) = client() {
            let _ = c.delete(format!("{url}/api/v1/chat/runs/{id}")).bearer_auth(&key).timeout(Duration::from_secs(10)).send().await;
        }
    });
}

/// One completion. Streams text to stdout (returns it too), or returns raw
/// JSON with `json`. With a `track` the turn is resumable: it outlives a
/// dropped connection on the server and is reattached here.
async fn complete(url: &str, key: &str, a: &Args, messages: &[Value], json_out: bool, approvals: &[String], track: Option<&RunTrack>) -> Result<Turn> {
    let mut body = json!({"messages": messages, "stream": !json_out, "plugin_events": true});
    if !json_out && track.is_some() {
        body["resumable"] = json!(true);
    }
    // Web grounding (search + reading pasted links), as the web chat asks for.
    // Streamed turns only: a grounded answer always comes back as SSE.
    if !json_out && !a.no_web {
        body["web"] = json!(true);
    }
    if !approvals.is_empty() {
        body["approvals"] = json!(approvals);
    }
    if let Some(m) = &a.model {
        body["model"] = json!(m);
    }
    if let Some(t) = a.max_tokens {
        body["max_tokens"] = json!(t);
    }
    if let Some(t) = a.temperature {
        body["temperature"] = json!(t);
    }
    let endpoint = format!("{url}/api/v1/chat/completions");
    let mut dbg = crate::debug::Turn::new();
    if crate::debug::enabled() {
        debug_request(&endpoint, &body, messages).await;
        dbg = crate::debug::Turn::new();
    }
    let res = client()?
        .post(&endpoint)
        .bearer_auth(key)
        .json(&body)
        .send()
        .await
        .map_err(|e| {
            crate::debug::line("request.failed", &[("url", endpoint.clone()), ("error", format!("{e:#}")), ("after_ms", crate::debug::ms(dbg.started.elapsed()))]);
            e
        })
        .with_context(|| format!("could not reach {url}"))?;
    dbg.headers_at = Some(std::time::Instant::now());
    let status = res.status();
    if crate::debug::enabled() {
        debug_response(&res, &dbg);
        // The route header is served_by until a `: route` line in the body
        // (or the JSON's x_infernet_route) says otherwise: a stream that
        // carries no route line still names its node.
        if let Some(info) = res
            .headers()
            .get("x-infernet-route-info")
            .and_then(|v| v.to_str().ok())
            .and_then(|s| serde_json::from_str::<Value>(s).ok())
            .filter(Value::is_object)
        {
            dbg.route = Some(info);
        }
    }
    if !status.is_success() {
        let text = res.text().await.unwrap_or_default();
        crate::debug::line("response.error", &[("status", status.as_u16().to_string()), ("body", text.chars().take(2000).collect())]);
        if status.as_u16() == 401 {
            bail!("{}\nrun `c0mpute chat login`", api_error(status, &text));
        }
        return Err(api_error(status, &text));
    }
    if json_out {
        let text = res.text().await?;
        if crate::debug::enabled() {
            dbg.on_bytes(text.len());
            if let Some(r) = serde_json::from_str::<Value>(&text).ok().map(|v| v["x_infernet_route"].clone()).filter(Value::is_object) {
                crate::debug::route_line("route", &r);
                dbg.route = Some(r);
            }
            dbg.finish(text.len());
            debug_served_by(url, &dbg).await;
        }
        return Ok(Turn { answer: text, approvals: Vec::new() });
    }
    if let (Some(t), Some(id)) = (track, res.headers().get("x-c0mpute-run").and_then(|h| h.to_str().ok())) {
        t.seen(id);
    }
    let turn = stream_turn(url, key, res, track, &mut dbg).await;
    if crate::debug::enabled() {
        match &turn {
            Ok(t) => dbg.finish(t.answer.chars().count()),
            Err(e) => crate::debug::line("response.failed", &[("error", format!("{e:#}")), ("after_ms", crate::debug::ms(dbg.started.elapsed()))]),
        }
        debug_served_by(url, &dbg).await;
    }
    turn
}

/// `--debug`: the request about to go out (never the key: Authorization is
/// listed by name only), and the TCP connect time to its host.
async fn debug_request(endpoint: &str, body: &Value, messages: &[Value]) {
    let bytes = serde_json::to_vec(body).map(|b| b.len()).unwrap_or(0);
    let prompt_chars: usize = messages.iter().filter_map(|m| m["content"].as_str()).map(|s| s.chars().count()).sum();
    crate::debug::line(
        "request",
        &[
            ("method", "POST".into()),
            ("url", endpoint.to_string()),
            ("model_requested", body["model"].as_str().unwrap_or("auto").to_string()),
            ("stream", body["stream"].to_string()),
            ("resumable", body.get("resumable").map(Value::to_string).unwrap_or_else(|| "false".into())),
            ("messages", messages.len().to_string()),
            ("payload_bytes", bytes.to_string()),
            // ~4 characters per token for English text.
            ("prompt_tokens_est", prompt_chars.div_ceil(4).to_string()),
            ("headers", "authorization=[redacted] content-type=application/json".into()),
            ("at", chrono_now()),
        ],
    );
    let Ok(u) = reqwest::Url::parse(endpoint) else { return };
    let (Some(host), Some(port)) = (u.host_str().map(str::to_string), u.port_or_known_default()) else { return };
    let t0 = std::time::Instant::now();
    match tokio::time::timeout(Duration::from_secs(10), tokio::net::TcpStream::connect((host.as_str(), port))).await {
        Ok(Ok(s)) => crate::debug::line(
            "connect",
            &[("host", host), ("port", port.to_string()), ("peer", s.peer_addr().map(|a| a.to_string()).unwrap_or_default()), ("tcp_connect_ms", crate::debug::ms(t0.elapsed()))],
        ),
        Ok(Err(e)) => crate::debug::line("connect", &[("host", host), ("port", port.to_string()), ("error", e.to_string())]),
        Err(_) => crate::debug::line("connect", &[("host", host), ("port", port.to_string()), ("error", "timed out after 10 s".into())]),
    }
}

/// UTC wall-clock time, RFC 3339, for correlating with server logs.
fn chrono_now() -> String {
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default();
    let secs = now.as_secs();
    let (days, rem) = (secs / 86_400, secs % 86_400);
    // Civil date from days since 1970-01-01 (Howard Hinnant's algorithm).
    let z = days as i64 + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.{:03}Z", rem / 3600, rem % 3600 / 60, rem % 60, now.subsec_millis())
}

/// `--debug`: status, time to headers and the route headers of a response.
fn debug_response(res: &reqwest::Response, dbg: &crate::debug::Turn) {
    let h = res.headers();
    let get = |n: &str| h.get(n).and_then(|v| v.to_str().ok()).unwrap_or("-").to_string();
    crate::debug::line(
        "response",
        &[
            ("status", res.status().as_u16().to_string()),
            ("headers_ms", crate::debug::ms(dbg.started.elapsed())),
            ("content_type", get("content-type")),
            ("x-c0mpute-run", get("x-c0mpute-run")),
            ("x-c0mpute-route", get("x-c0mpute-route")),
            ("x-infernet-route", get("x-infernet-route")),
            ("x-infernet-provider", get("x-infernet-provider")),
            ("x-infernet-model", get("x-infernet-model")),
            ("x-infernet-job", get("x-infernet-job")),
            ("x-infernet-worker", get("x-infernet-worker")),
        ],
    );
    if let Some(info) = h.get("x-infernet-route-info").and_then(|v| v.to_str().ok()).and_then(|s| serde_json::from_str::<Value>(s).ok()) {
        crate::debug::route_line("route.header", &info);
    }
}

/// `--debug`: the node that served the turn, from the last route info, with
/// its card from the node board.
async fn debug_served_by(url: &str, dbg: &crate::debug::Turn) {
    let Some(r) = &dbg.route else {
        crate::debug::line("served_by", &[("note", "no route info from the server (Infernet or c0mpute.com older than the route passthrough)".into())]);
        return;
    };
    crate::debug::route_line("served_by", r);
    if let Some(worker) = r["worker"].as_str() {
        crate::debug::worker_card(url, worker).await;
    }
}

/// `--resume` with an answer still streaming when the session ended: replay
/// it if the server still has the run. None when it is gone.
async fn resume_pending(url: &str, key: &str, id: &str) -> Result<Option<Turn>> {
    let Some(res) = reattach(url, key, id).await? else { return Ok(None) };
    let track = RunTrack::new(None);
    track.seen(id);
    stream_turn(url, key, res, Some(&track), &mut crate::debug::Turn::new()).await.map(Some)
}

/// What happened to a turn run through [`Input::during`].
enum TurnOutcome<T> {
    Done(T),
    /// Ctrl+C: the request was dropped (which closes it, so the server stops
    /// the model and any plugin tool loop).
    Interrupted,
}

/// The interactive session's keyboard: lines arrive from a reader thread, so
/// the person can keep typing while an answer streams. A line typed during a
/// turn is queued and sent when the turn ends; Ctrl+C interrupts the turn and
/// the next queued line goes at once. Ctrl+C at an empty prompt exits.
struct Input {
    rx: tokio::sync::mpsc::UnboundedReceiver<String>,
    queue: std::collections::VecDeque<String>,
    closed: bool,
}

impl Input {
    fn spawn() -> Self {
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        std::thread::spawn(move || {
            let stdin = std::io::stdin();
            loop {
                let mut line = String::new();
                match stdin.lock().read_line(&mut line) {
                    Ok(0) | Err(_) => return,
                    Ok(_) => {
                        if tx.send(line.trim_end_matches(['\r', '\n']).to_string()).is_err() {
                            return;
                        }
                    }
                }
            }
        });
        Self::from_receiver(rx)
    }

    fn from_receiver(rx: tokio::sync::mpsc::UnboundedReceiver<String>) -> Self {
        Self { rx, queue: Default::default(), closed: false }
    }

    /// The next line to act on: a queued one first, else wait for the
    /// keyboard. None on end of input or Ctrl+C.
    async fn next(&mut self) -> Option<String> {
        if let Some(q) = self.queue.pop_front() {
            eprintln!("\x1b[32m> \x1b[0m{q}  \x1b[2m(queued)\x1b[0m");
            return Some(q);
        }
        if self.closed {
            return None;
        }
        eprint!("\x1b[32m> \x1b[0m");
        std::io::stderr().flush().ok();
        tokio::select! {
            l = self.rx.recv() => {
                if l.is_none() {
                    self.closed = true;
                    eprintln!();
                }
                l
            }
            _ = tokio::signal::ctrl_c() => {
                eprintln!();
                None
            }
        }
    }

    /// One raw line (approval prompts), bypassing the queue.
    async fn line(&mut self) -> Option<String> {
        if self.closed {
            return None;
        }
        let l = self.rx.recv().await;
        if l.is_none() {
            self.closed = true;
        }
        l
    }

    /// Run a turn while still listening: typed lines queue, Ctrl+C interrupts.
    async fn during<T>(&mut self, fut: impl std::future::Future<Output = T>) -> TurnOutcome<T> {
        tokio::pin!(fut);
        loop {
            tokio::select! {
                r = &mut fut => return TurnOutcome::Done(r),
                l = self.rx.recv(), if !self.closed => match l {
                    None => self.closed = true,
                    Some(l) if l.trim().is_empty() => {}
                    Some(l) => {
                        self.queue.push_back(l.trim().to_string());
                        eprintln!(
                            "\x1b[2m(queued {}: sends when this answer finishes · Ctrl+C stops it now)\x1b[0m",
                            self.queue.len()
                        );
                    }
                },
                _ = tokio::signal::ctrl_c() => {
                    println!();
                    eprintln!(
                        "\x1b[33m(stopped{})\x1b[0m",
                        if self.queue.is_empty() { String::new() } else { format!("; sending {} queued", self.queue.len()) }
                    );
                    return TurnOutcome::Interrupted;
                }
            }
        }
    }
}

/// Approval for each held call, read through the session's [`Input`].
async fn ask_approvals_in(input: &mut Input, url: &str, key: &str, held: &mut [Held], yes: bool) -> Vec<String> {
    classify_held(url, key, held).await;
    let interactive = std::io::stdin().is_terminal();
    let mut ok = Vec::new();
    for h in held.iter() {
        match present(h, yes, interactive) {
            Some(false) => ok.push(h.token.clone()),
            Some(true) => {
                let line = input.line().await.unwrap_or_default();
                if money::accepts(&line) {
                    ok.push(h.token.clone());
                }
            }
            None => {}
        }
    }
    ok
}

/// `/plugin ls | on | off | rm | connect | paper <name> | live <name>` in the
/// session: the same calls as `c0mpute chat plugins ...`. Live trading is
/// asked about here (or given `--confirm`) before the API is told to switch.
async fn repl_plugin(input: &mut Input, mut words: Vec<String>) -> Result<()> {
    if let Some(slug) = crate::chat_plugins::live_needs_confirm(&words) {
        eprint!("{}\nswitch {slug} to LIVE trading? type y to confirm [y/N] ", crate::chat_plugins::LIVE_WARNING);
        std::io::stderr().flush().ok();
        let line = input.line().await.unwrap_or_default();
        if !money::accepts(&line) {
            eprintln!("(still on paper)");
            return Ok(());
        }
        words.push("--confirm".into());
    }
    crate::chat_plugins::run(&words).await
}

/// Save locally and (signed in) to the account; a failure only warns.
async fn persist(c: &mut Convo, account: Option<(&str, &str)>) {
    if !c.messages.iter().any(|m| m["role"] == "user") {
        return;
    }
    if let Err(e) = chat_history::save(c) {
        eprintln!("\x1b[2m(not saved: {e:#})\x1b[0m");
    }
    if let Some((url, key)) = account {
        let before = c.updated;
        match chat_history::put(url, key, c).await {
            Ok(()) if c.updated != before => {
                chat_history::save(c).ok();
            }
            Ok(()) => {}
            Err(e) => eprintln!("\x1b[2m(not synced to your account: {e:#})\x1b[0m"),
        }
    }
}

/// The conversation `--resume [id]` names: this machine's first, then the
/// account's.
async fn find_saved(url: &str, id: &str, key: Option<String>) -> Result<Convo> {
    let dir = chat_history::chats_dir()?;
    if id.is_empty() {
        return chat_history::latest_in(&dir).ok_or_else(|| anyhow!("no saved conversations yet (they are saved as you chat)"));
    }
    if let Some(c) = chat_history::load_in(&dir, id) {
        return Ok(c);
    }
    if let Some(key) = key
        && let Some(c) = chat_history::get(url, &key, id).await?
    {
        return Ok(c);
    }
    bail!("no conversation {id:?} (see `c0mpute chat history`)")
}

/// Show where a resumed conversation left off.
fn show_resumed(c: &Convo) {
    let turns: Vec<&Value> = c.messages.iter().filter(|m| matches!(m["role"].as_str(), Some("user" | "assistant"))).collect();
    eprintln!("\x1b[2m(resumed \"{}\", {} messages)\x1b[0m", c.title, turns.len());
    for m in turns.iter().skip(turns.len().saturating_sub(4)) {
        let text: String = m["content"].as_str().unwrap_or("").chars().take(300).collect();
        let who = if m["role"] == "user" { "> " } else { "" };
        eprintln!("\x1b[2m{who}{}\x1b[0m", text.trim_end());
    }
}

async fn repl(url: &str, key: &str, a: &Args, mut convo: Convo) -> Result<()> {
    if a.model.is_some() {
        convo.model = a.model.clone().unwrap_or_default();
    }
    let resumed = !convo.messages.is_empty() && convo.messages.iter().any(|m| m["role"] == "user");
    eprintln!(
        "c0mpute chat · {} · /help, /model <id>, /models, /plugin, /reset, /exit · type while it answers to queue · Ctrl+C stops an answer",
        convo.model_opt().as_deref().unwrap_or("any live model")
    );
    let account = Some((url, key));
    if resumed {
        show_resumed(&convo);
    }
    // An answer that was still streaming when the last session ended.
    if let Some(run) = convo.pending_run.take() {
        eprintln!("\x1b[2m(reattaching to the answer that was streaming)\x1b[0m");
        match resume_pending(url, key, &run).await {
            Ok(Some(turn)) => {
                convo.messages.push(json!({"role": "assistant", "content": turn.answer}));
            }
            Ok(None) => {
                eprintln!("\x1b[2m(that answer is gone from the server; ask again)\x1b[0m");
                if convo.messages.last().is_some_and(|m| m["role"] == "user") {
                    convo.messages.pop();
                }
            }
            Err(e) => eprintln!("error: {e:#}"),
        }
        convo.updated = chat_history::now_ms();
        persist(&mut convo, account).await;
    }
    let mut input = Input::spawn();
    let base: Vec<Value> = convo.messages.iter().filter(|m| m["role"] == "system").cloned().collect();
    loop {
        let Some(line) = input.next().await else { return Ok(()) };
        let line = line.trim();
        match line {
            "" => continue,
            "/exit" | "/quit" => return Ok(()),
            "/reset" => {
                convo = Convo::new(convo.model_opt().as_deref(), base.clone());
                eprintln!("(new conversation)");
                continue;
            }
            "/models" => {
                models(url).await?;
                continue;
            }
            // Plugin-store lines (/plugin install|list|search|marketplace …) go to the server like a message.
            _ if !crate::chat_plugins::is_store_line(line) && (line == "/plugins" || line == "/plugin" || line.starts_with("/plugin ") || line.starts_with("/plugins ")) => {
                let words: Vec<String> = line.split_whitespace().skip(1).map(str::to_string).collect();
                if let Err(e) = repl_plugin(&mut input, words).await {
                    eprintln!("error: {e:#}");
                }
                continue;
            }
            _ if is_help(line) => {
                if let Err(e) = commands_help(url).await {
                    eprintln!("error: {e:#}");
                }
                continue;
            }
            _ if line.starts_with("/model") => {
                let m = line.trim_start_matches("/model").trim();
                convo.model = if m.is_empty() { "auto".into() } else { m.to_string() };
                eprintln!("(model: {})", convo.model_opt().as_deref().unwrap_or("any live model"));
                continue;
            }
            _ => {}
        }
        convo.messages.push(json!({"role": "user", "content": line}));
        convo.retitle();
        convo.updated = chat_history::now_ms();
        let messages = convo.model_messages();
        let args = Args { model: convo.model_opt(), ..clone_args(a) };
        let track = RunTrack::new(Some(convo.clone()));
        let mut result = input.during(complete(url, key, &args, &messages, false, &[], Some(&track))).await;
        while let TurnOutcome::Done(Ok(turn)) = &mut result {
            if turn.approvals.is_empty() {
                break;
            }
            let ok = ask_approvals_in(&mut input, url, key, &mut turn.approvals, a.yes).await;
            if ok.is_empty() {
                break;
            }
            result = input.during(complete(url, key, &args, &messages, false, &ok, Some(&track))).await;
        }
        match result {
            TurnOutcome::Done(Ok(turn)) => convo.messages.push(json!({"role": "assistant", "content": turn.answer})),
            TurnOutcome::Done(Err(e)) => {
                convo.messages.pop();
                eprintln!("error: {e:#}");
            }
            // The cut-off answer is not kept, so the next message starts
            // clean; the run is stopped on the server too.
            TurnOutcome::Interrupted => {
                if let Some(id) = track.id() {
                    cancel_run(url, key, &id);
                }
                convo.messages.pop();
            }
        }
        convo.pending_run = None;
        convo.updated = chat_history::now_ms();
        persist(&mut convo, account).await;
    }
}

/// `c0mpute chat history`: saved conversations, newest first.
async fn history(url: &str) -> Result<()> {
    let local = chat_history::chats_dir().map(|d| chat_history::list_in(&d)).unwrap_or_default();
    let remote = match api_key() {
        Some(key) => match chat_history::list_remote(url, &key).await {
            Ok(r) => r,
            Err(e) => {
                eprintln!("(account list unavailable: {e:#})");
                Vec::new()
            }
        },
        None => Vec::new(),
    };
    let rows = chat_history::merge_rows(&local, &remote);
    if rows.is_empty() {
        println!("no saved conversations yet (`c0mpute chat` saves them as you go)");
        return Ok(());
    }
    for r in rows {
        let place = match (r.local, r.account) {
            (true, true) => "both",
            (true, false) => "here",
            _ => "account",
        };
        println!("{:<14} {}  {:<7} {}", r.id, chat_history::when(r.updated), place, r.title);
    }
    println!("\nreopen one: c0mpute chat --resume <id>");
    Ok(())
}

fn clone_args(a: &Args) -> Args {
    Args {
        model: a.model.clone(),
        system: a.system.clone(),
        max_tokens: a.max_tokens,
        temperature: a.temperature,
        json: false,
        yes: a.yes,
        p2p: a.p2p,
        max_price: a.max_price,
        timeout_s: a.timeout_s,
        url: a.url.clone(),
        resume: None,
        no_web: a.no_web,
        prompt: vec![],
    }
}

/// The `infernet.inference` spec for one turn.
fn p2p_spec(a: &Args, model: Option<String>, messages: &[Value]) -> Result<Value> {
    let mut spec = json!({"v": 1, "messages": messages});
    if let Some(m) = model {
        spec["model"] = json!(m);
    }
    if let Some(t) = a.max_tokens {
        spec["max_tokens"] = json!(t);
    }
    if let Some(t) = a.temperature {
        spec["temperature"] = json!(t);
    }
    c0mpute_core::inference::parse_spec(&spec).map_err(|e| anyhow!(e))?;
    Ok(spec)
}

/// Chat with workers over libp2p: one buyer node for the whole session, one
/// `infernet.inference` auction per turn, answers fetched from the winner and
/// checked against its receipt.
struct P2pChat {
    bridge: c0mpute_core::jobs_gateway::JobsBridge,
}

impl P2pChat {
    async fn boot(a: &Args) -> Result<Self> {
        let sup = c0mpute_core::Supervisor::boot_buyer(c0mpute_core::Config::default()).await?;
        // Any token: the bridge's HTTP side is never mounted here.
        let token: String = std::iter::repeat_n('x', 32).collect();
        let bridge = c0mpute_core::jobs_gateway::JobsBridge::new(sup.libp2p, sup.store, token, a.max_price, Vec::new())?;
        // Let the swarm reach peers before the first auction.
        tokio::time::sleep(Duration::from_secs(5)).await;
        crate::debug::line("p2p.boot", &[("note", "buyer node up; peers and bids follow in the c0mpute_core::buyer debug log".into())]);
        Ok(Self { bridge })
    }

    async fn ask(&self, a: &Args, model: Option<String>, messages: &[Value]) -> Result<(String, Value)> {
        let spec = p2p_spec(a, model, messages)?;
        let started = std::time::Instant::now();
        if crate::debug::enabled() {
            let bytes = serde_json::to_vec(&spec).map(|b| b.len()).unwrap_or(0);
            let chars: usize = messages.iter().filter_map(|m| m["content"].as_str()).map(|s| s.chars().count()).sum();
            crate::debug::line(
                "p2p.request",
                &[
                    ("workload", c0mpute_core::inference::WORKLOAD.to_string()),
                    ("model_requested", spec["model"].as_str().unwrap_or("any").to_string()),
                    ("messages", messages.len().to_string()),
                    ("spec_bytes", bytes.to_string()),
                    ("prompt_tokens_est", chars.div_ceil(4).to_string()),
                    ("max_price_usd", a.max_price.to_string()),
                    ("timeout_s", a.timeout_s.clamp(10, 900).to_string()),
                    ("at", chrono_now()),
                ],
            );
        }
        let r = self
            .bridge
            .submit_once(c0mpute_core::inference::WORKLOAD, spec, Duration::from_secs(a.timeout_s.clamp(10, 900)))
            .await
            .map_err(|e| {
                crate::debug::line("p2p.failed", &[("error", format!("{e:#}")), ("after_ms", crate::debug::ms(started.elapsed()))]);
                e
            })
            .context("no worker answered (none serving infernet.inference for this model, or all over --max-price)")?;
        if crate::debug::enabled() {
            let result_bytes = serde_json::to_vec(&r["result"]).map(|b| b.len()).unwrap_or(0);
            crate::debug::line(
                "p2p.done",
                &[
                    ("total_ms", crate::debug::ms(started.elapsed())),
                    ("worker", r["worker"].as_str().unwrap_or("-").to_string()),
                    ("model", r["result"]["model"].as_str().unwrap_or("-").to_string()),
                    ("price_usd", r["price"].to_string()),
                    ("job_id", r["job_id"].as_str().unwrap_or("-").to_string()),
                    ("result_bytes", result_bytes.to_string()),
                    ("ok", r["result"]["ok"].to_string()),
                ],
            );
            if let Some(bids) = r["bids"].as_array() {
                crate::debug::bids_lines(bids);
            }
            if let Some(w) = r["worker"].as_str() {
                crate::debug::worker_card(&base_url(a.url.as_deref()), w).await;
            }
        }
        let v = r.get("result").cloned().unwrap_or(r.clone());
        if v["ok"] != json!(true) {
            bail!("the worker could not answer: {}", v["error"].as_str().unwrap_or("?"));
        }
        Ok((v["text"].as_str().unwrap_or_default().to_string(), r))
    }

    async fn repl(&self, a: &Args, mut convo: Convo) -> Result<()> {
        if a.model.is_some() {
            convo.model = a.model.clone().unwrap_or_default();
        }
        convo.pending_run = None;
        let mut model = convo.model_opt();
        eprintln!(
            "c0mpute chat (peer to peer) · {} · /model <id>, /reset, /exit · type while it answers to queue · Ctrl+C stops an answer",
            model.as_deref().unwrap_or("any served model")
        );
        if convo.messages.iter().any(|m| m["role"] == "user") {
            show_resumed(&convo);
        }
        let mut input = Input::spawn();
        let base: Vec<Value> = convo.messages.iter().filter(|m| m["role"] == "system").cloned().collect();
        let mut messages = convo.model_messages();
        loop {
            let Some(line) = input.next().await else { return Ok(()) };
            let line = line.trim();
            match line {
                "" => continue,
                "/exit" | "/quit" => return Ok(()),
                "/reset" => {
                    convo = Convo::new(model.as_deref(), base.clone());
                    messages = base.clone();
                    eprintln!("(new conversation)");
                    continue;
                }
                _ if line.starts_with("/model") => {
                    let m = line.trim_start_matches("/model").trim();
                    model = (!m.is_empty() && m != "auto").then(|| m.to_string());
                    convo.model = model.clone().unwrap_or_else(|| "auto".into());
                    eprintln!("(model: {})", model.as_deref().unwrap_or("any served model"));
                    continue;
                }
                _ => {}
            }
            messages.push(json!({"role": "user", "content": line}));
            match input.during(self.ask(a, model.clone(), &messages)).await {
                TurnOutcome::Done(Ok((answer, _))) => {
                    println!("{answer}");
                    messages.push(json!({"role": "assistant", "content": answer}));
                }
                TurnOutcome::Done(Err(e)) => {
                    messages.pop();
                    eprintln!("error: {e:#}");
                }
                TurnOutcome::Interrupted => {
                    messages.pop();
                }
            }
            // Saved on this machine only (no account in peer-to-peer mode).
            let system: Vec<Value> = convo.messages.iter().filter(|m| m["role"] == "system").cloned().collect();
            if messages.iter().any(|m| m["role"] == "user") {
                convo.messages = if messages.first().is_some_and(|m| m["role"] == "system") { messages.clone() } else { [system, messages.clone()].concat() };
                convo.retitle();
                convo.updated = chat_history::now_ms();
                persist(&mut convo, None).await;
            }
        }
    }
}

pub(crate) async fn login(rest: &[String]) -> Result<()> {
    let mut url_flag = None;
    let mut it = rest.iter();
    while let Some(arg) = it.next() {
        match arg.as_str() {
            "--url" => url_flag = it.next().cloned(),
            "-h" | "--help" => {
                println!("c0mpute login [--url https://c0mpute.com]   (also: c0mpute chat login)\n\nSigns this machine in to your c0mpute account: approve the code on c0mpute.com with CoinPay, a passkey or a password.");
                return Ok(());
            }
            other => bail!("unknown argument: {other}"),
        }
    }
    let url = base_url(url_flag.as_deref());
    let host = std::fs::read_to_string("/etc/hostname")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| std::env::var("HOSTNAME").ok())
        .unwrap_or_else(|| "this machine".into());
    let http = client()?;
    let res = http
        .post(format!("{url}/api/v1/cli/device"))
        .json(&json!({"label": format!("c0mpute cli on {host}")}))
        .send()
        .await
        .with_context(|| format!("could not reach {url}"))?;
    let status = res.status();
    let text = res.text().await?;
    if !status.is_success() {
        return Err(api_error(status, &text));
    }
    let d: Value = serde_json::from_str(&text)?;
    let device = d["device_code"].as_str().context("no device_code")?.to_string();
    let code = d["user_code"].as_str().unwrap_or_default();
    let link = d["verification_uri_complete"].as_str().unwrap_or_default();
    let interval = d["interval"].as_u64().unwrap_or(3).max(1);
    let expires = d["expires_in"].as_u64().unwrap_or(600);

    println!("Open this link and sign in (CoinPay, a passkey or a password):\n\n  {link}\n\nand check it shows the code  {code}\n");
    open_browser(link);
    eprint!("waiting for approval");
    let deadline = std::time::Instant::now() + Duration::from_secs(expires);
    while std::time::Instant::now() < deadline {
        tokio::time::sleep(Duration::from_secs(interval)).await;
        eprint!(".");
        let res = match http
            .post(format!("{url}/api/v1/cli/token"))
            .json(&json!({"device_code": device}))
            .send()
            .await
        {
            Ok(r) => r,
            Err(_) => continue,
        };
        match res.status().as_u16() {
            200 => {
                let v: Value = res.json().await?;
                let key = v["key"].as_str().context("no key in response")?.to_string();
                let saved = Saved { url: (url != DEFAULT_URL).then(|| url.clone()), key: Some(key) };
                let path = store(&saved)?;
                eprintln!();
                println!("signed in; key saved to {}", path.display());
                return crate::account_cli::whoami(Some(&url), false).await;
            }
            428 | 429 => continue,
            410 => break,
            s => {
                let t = res.text().await.unwrap_or_default();
                eprintln!();
                return Err(api_error(reqwest::StatusCode::from_u16(s)?, &t));
            }
        }
    }
    eprintln!();
    bail!("the code expired before it was approved; run `c0mpute login` again")
}

pub(crate) fn open_browser(link: &str) {
    if link.is_empty() || std::env::var_os("SSH_CONNECTION").is_some() {
        return;
    }
    let opener = if cfg!(target_os = "macos") { "open" } else { "xdg-open" };
    let _ = std::process::Command::new(opener)
        .arg(link)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn();
}

pub(crate) fn logout() -> Result<()> {
    let path = config_path()?;
    if path.exists() {
        std::fs::remove_file(&path)?;
        println!("signed out (removed {}). Revoke the key itself at https://c0mpute.com/account (API keys).", path.display());
    } else {
        println!("not signed in");
    }
    Ok(())
}

async fn whoami(url: &str) -> Result<()> {
    let key = require_key()?;
    let res = client()?.get(format!("{url}/api/v1/me")).bearer_auth(&key).send().await?;
    let status = res.status();
    let text = res.text().await?;
    if !status.is_success() {
        return Err(api_error(status, &text));
    }
    let v: Value = serde_json::from_str(&text)?;
    match v["name"].as_str() {
        Some(n) => println!("{n}  {}", v["did"].as_str().unwrap_or_default()),
        None => println!("{}", v["did"].as_str().unwrap_or_default()),
    }
    Ok(())
}

fn is_help(line: &str) -> bool {
    matches!(line, "/help" | "/h" | "/?" | "/commands")
}

/// `/help`: the session commands plus the server's prompt commands
/// (GET /api/v1/chat/commands: /analyze, the finance pack, ...), which the
/// server expands when a message starts with one.
async fn commands_help(url: &str) -> Result<()> {
    println!("session:\n  /model [id]   pick a model (none: any live model)\n  /models       list live models\n  /plugin       chat plugins (ls, add <url>, on/off/rm <name>)\n  /reset        new conversation\n  /exit         quit");
    let res = client()?.get(format!("{url}/api/v1/chat/commands")).send().await?;
    let status = res.status();
    let text = res.text().await?;
    if !status.is_success() {
        return Err(api_error(status, &text));
    }
    let v: Value = serde_json::from_str(&text)?;
    let list = v["data"].as_array().cloned().unwrap_or_default();
    let width = list.iter().filter_map(|c| c["usage"].as_str()).map(str::len).max().unwrap_or(0);
    println!("prompt commands (start a message with one):");
    for c in &list {
        let usage = c["usage"].as_str().unwrap_or_default();
        let pack = c["pack_title"].as_str().map(|p| format!("  [{p}]")).unwrap_or_default();
        println!("  {usage:width$}  {}{pack}", c["description"].as_str().unwrap_or_default());
    }
    println!("example: c0mpute chat \"/analyze which month grew most?\" < signups.csv");
    Ok(())
}

async fn models(url: &str) -> Result<()> {
    let res = client()?.get(format!("{url}/v1/models")).send().await?;
    let status = res.status();
    let text = res.text().await?;
    if !status.is_success() {
        return Err(api_error(status, &text));
    }
    let v: Value = serde_json::from_str(&text)?;
    let list = v["data"].as_array().cloned().unwrap_or_default();
    if list.is_empty() {
        println!("(no models online right now)");
    }
    for m in list {
        let id = m["id"].as_str().unwrap_or_default();
        // Models c0mpute hosts (embeddings, rerank) are listed, but are not chat models.
        if m["kind"].as_str() == Some("hosted") {
            let tasks: Vec<&str> = m["tasks"].as_array().map(|t| t.iter().filter_map(Value::as_str).collect()).unwrap_or_default();
            println!("{id}  ({}; not a chat model, see `c0mpute models`)", tasks.join(", "));
        } else {
            println!("{id}");
        }
    }
    Ok(())
}

/// stdio MCP server: each JSON-RPC line on stdin is POSTed to /api/mcp and the
/// answer written back as one line. Logs go to stderr only.
async fn mcp_stdio(url: &str) -> Result<()> {
    let key = require_key()?;
    let http = client()?;
    let stdin = std::io::stdin();
    let mut out = std::io::stdout();
    for line in stdin.lock().lines() {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }
        let id = serde_json::from_str::<Value>(&line).ok().and_then(|v| v.get("id").cloned());
        let id_present = id.is_some();
        let res = http
            .post(format!("{url}/api/mcp"))
            .bearer_auth(&key)
            .header("content-type", "application/json")
            .body(line)
            .send()
            .await;
        let reply = match res {
            Ok(r) if r.status().as_u16() == 202 => None,
            Ok(r) => {
                let status = r.status();
                let text = r.text().await.unwrap_or_default();
                if serde_json::from_str::<Value>(&text).is_ok() {
                    Some(text)
                } else {
                    Some(rpc_error(id, &format!("HTTP {}: {}", status.as_u16(), text.chars().take(200).collect::<String>())))
                }
            }
            Err(e) => Some(rpc_error(id, &format!("could not reach {url}: {e}"))),
        };
        // Notifications (no id) never get an answer, even an error.
        if let (Some(r), true) = (reply, id_present) {
            writeln!(out, "{}", r.replace('\n', " "))?;
            out.flush()?;
        }
    }
    Ok(())
}

fn rpc_error(id: Option<Value>, msg: &str) -> String {
    json!({"jsonrpc": "2.0", "id": id.unwrap_or(Value::Null), "error": {"code": -32000, "message": msg}}).to_string()
}

#[cfg(test)]
mod tests {
    #[test]
    fn stats_line_reads_queued_and_done() {
        let q = serde_json::json!({"elapsed_ms": 12_000, "phase": "queued", "eta_ms": 30_000, "tokens_out": 0, "estimated": true});
        assert_eq!(super::stats_text(&q), "0:12 · waiting for a node · about 0:30 left");
        let d = serde_json::json!({"elapsed_ms": 75_400, "phase": "done", "ttft_ms": 4_100, "tokens_out": 45, "tokens_per_s": 3.6, "model": "qwen2.5-coder:7b", "estimated": true});
        assert_eq!(super::stats_text(&d), "1:15 · ~45 tokens · 3.6 tok/s · first token 4.1 s · qwen2.5-coder:7b");
    }

    use super::*;

    #[test]
    fn spots_the_run_event_and_nothing_else() {
        assert_eq!(run_event_id(&json!({"object": "c0mpute.run", "id": "r_abc"})), Some("r_abc"));
        assert_eq!(run_event_id(&json!({"object": "c0mpute.run", "id": ""})), None);
        assert_eq!(run_event_id(&json!({"object": "c0mpute.plugin_event", "id": "x"})), None);
        let s = json!([{"n": 1, "title": "HQ BBS", "url": "https://bbs.example.com/"}, {"n": 2, "title": "no url"}]);
        assert_eq!(source_lines(&s), vec!["[1] HQ BBS · https://bbs.example.com/".to_string()]);
        assert_eq!(run_event_id(&json!({"choices": [{"delta": {"content": "c0mpute.run"}}]})), None);
    }

    #[test]
    fn resume_flag_takes_an_optional_id() {
        let a = Args::try_parse_from(["c0mpute chat", "--resume"]).unwrap();
        assert_eq!(a.resume.as_deref(), Some(""));
        let a = Args::try_parse_from(["c0mpute chat", "--resume", "abc123"]).unwrap();
        assert_eq!(a.resume.as_deref(), Some("abc123"));
        assert!(a.prompt.is_empty());
        let a = Args::try_parse_from(["c0mpute chat", "hi"]).unwrap();
        assert_eq!(a.resume, None);
    }

    #[tokio::test]
    async fn run_track_saves_the_pending_run_once_known() {
        let dir = tempfile::tempdir().unwrap();
        // chat_history::save writes under $HOME/.c0mpute/chats.
        let old = std::env::var_os("HOME");
        unsafe { std::env::set_var("HOME", dir.path()) };
        let mut c = Convo::new(None, vec![json!({"role": "user", "content": "hi"})]);
        c.id = "trackme1".into();
        let t = RunTrack::new(Some(c.clone()));
        assert_eq!(t.id(), None);
        t.seen("run_1");
        t.seen("run_1");
        assert_eq!(t.id().as_deref(), Some("run_1"));
        let saved = chat_history::load_in(&dir.path().join(".c0mpute/chats"), "trackme1").unwrap();
        assert_eq!(saved.pending_run.as_deref(), Some("run_1"));
        match old {
            Some(h) => unsafe { std::env::set_var("HOME", h) },
            None => unsafe { std::env::remove_var("HOME") },
        }
    }

    #[tokio::test]
    async fn lines_typed_during_a_turn_queue_and_come_back_first_in_order() {
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        let mut input = Input::from_receiver(rx);
        let (done_tx, done_rx) = tokio::sync::oneshot::channel::<&str>();
        let typing = tx.clone();
        let turn = async move { done_rx.await.unwrap() };
        let feeder = tokio::spawn(async move {
            typing.send("second".into()).unwrap();
            typing.send("   ".into()).unwrap();
            typing.send("third".into()).unwrap();
            tokio::time::sleep(Duration::from_millis(20)).await;
            done_tx.send("answer").unwrap();
        });
        match input.during(turn).await {
            TurnOutcome::Done(a) => assert_eq!(a, "answer"),
            TurnOutcome::Interrupted => panic!("not interrupted"),
        }
        feeder.await.unwrap();
        assert_eq!(input.queue, ["second", "third"]);
        tx.send("typed later".into()).unwrap();
        assert_eq!(input.next().await.as_deref(), Some("second"));
        assert_eq!(input.next().await.as_deref(), Some("third"));
        assert_eq!(input.next().await.as_deref(), Some("typed later"));
        drop(tx);
        assert_eq!(input.next().await, None);
        // End of input during a turn does not spin or end the turn early.
        let r = input.during(async { tokio::time::sleep(Duration::from_millis(5)).await; 7 }).await;
        assert!(matches!(r, TurnOutcome::Done(7)));
    }

    /// A one-route HTTP server answering every request with `body` (JSON).
    async fn mock_api(body: Value) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            while let Ok((mut sock, _)) = listener.accept().await {
                let body = body.to_string();
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 8192];
                    let _ = sock.read(&mut buf).await;
                    let res = format!(
                        "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = sock.write_all(res.as_bytes()).await;
                });
            }
        });
        format!("http://{addr}")
    }

    fn held_event(plugin: &str, tool: &str, token: &str) -> Held {
        Held::from_event(&json!({"type": "approval_needed", "plugin": plugin, "tool": tool, "arguments": {"amount": 5}, "approval": token})).unwrap()
    }

    #[tokio::test]
    async fn yes_never_approves_a_money_call_without_a_terminal() {
        // "pay" is a custom slug; only its URL (CoinPay's host) makes it money.
        let url = mock_api(json!({"plugins": [
            {"slug": "pay", "url": "https://coinpayportal.com/api/mcp"},
            {"slug": "notes", "url": "https://notes.example.com/mcp"}
        ]}))
        .await;
        let mut held = vec![
            held_event("pay", "invoice_create_draft", "t-money"),
            held_event("coinpay", "invoice_create_draft", "t-coinpay"),
            held_event("notes", "write_note", "t-notes"),
        ];
        let ok = ask_approvals(&url, "k", &mut held, true, false).await.unwrap();
        assert_eq!(ok, vec!["t-notes".to_string()], "--yes approved only the call that moves no money");
        assert!(held[0].money && held[1].money && !held[2].money);
        assert_eq!(held[0].summary.as_ref().unwrap().title, "Invoice create draft");
        // Without --yes and without a terminal, nothing is approved.
        let ok = ask_approvals(&url, "k", &mut held, false, false).await.unwrap();
        assert!(ok.is_empty());
    }

    #[tokio::test]
    async fn an_unreachable_plugin_list_counts_as_money() {
        let mut held = vec![held_event("mystery", "do_thing", "t1")];
        let ok = ask_approvals("http://127.0.0.1:9", "k", &mut held, true, false).await.unwrap();
        assert!(ok.is_empty());
        assert!(held[0].money);
    }

    #[test]
    fn yes_flag_parses() {
        assert!(Args::try_parse_from(["c0mpute chat", "--yes", "hi"]).unwrap().yes);
        assert!(Args::try_parse_from(["c0mpute chat", "-y", "hi"]).unwrap().yes);
        assert!(!Args::try_parse_from(["c0mpute chat", "hi"]).unwrap().yes);
    }

    #[test]
    fn parses_prompt_and_flags() {
        let a = Args::try_parse_from(["c0mpute chat", "--model", "qwen2.5:7b", "-s", "terse", "what", "is", "2+2"]).unwrap();
        assert_eq!(a.model.as_deref(), Some("qwen2.5:7b"));
        assert_eq!(a.system.as_deref(), Some("terse"));
        assert_eq!(a.prompt.join(" "), "what is 2+2");
        assert!(!a.p2p);
    }

    #[test]
    fn p2p_turn_is_a_valid_inference_spec() {
        let a = Args::try_parse_from(["c0mpute chat", "--p2p", "--max-tokens", "64", "--temperature", "0.3", "hi"]).unwrap();
        assert!(a.p2p);
        let msgs = vec![json!({"role": "system", "content": "terse"}), json!({"role": "user", "content": "hi"})];
        let spec = p2p_spec(&a, Some("qwen2.5:0.5b".into()), &msgs).unwrap();
        assert_eq!(spec["v"], 1);
        assert_eq!(spec["model"], "qwen2.5:0.5b");
        assert_eq!(spec["max_tokens"], 64);
        assert_eq!(
            c0mpute_core::inference::required_capabilities(&spec),
            vec!["infernet:inference".to_string(), "infernet:inference:model:qwen2.5:0.5b".to_string()]
        );
        let any = p2p_spec(&a, None, &msgs).unwrap();
        assert!(any.get("model").is_none());
        // A turn the workers would refuse never leaves this machine.
        let bad = Args::try_parse_from(["c0mpute chat", "--p2p", "--temperature", "9", "hi"]).unwrap();
        assert!(p2p_spec(&bad, None, &msgs).is_err());
    }

    #[test]
    fn api_error_reads_openai_envelope() {
        let e = api_error(reqwest::StatusCode::UNAUTHORIZED, r#"{"error":{"message":"nope"}}"#);
        assert_eq!(e.to_string(), "HTTP 401: nope");
        let e = api_error(reqwest::StatusCode::GONE, r#"{"error":"expired_token"}"#);
        assert_eq!(e.to_string(), "HTTP 410: expired_token");
    }

    #[test]
    fn rpc_error_keeps_id() {
        let v: Value = serde_json::from_str(&rpc_error(Some(json!(7)), "x")).unwrap();
        assert_eq!(v["id"], 7);
        assert_eq!(v["error"]["message"], "x");
    }
}
