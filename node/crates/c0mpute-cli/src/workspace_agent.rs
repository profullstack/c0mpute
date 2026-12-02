//! The node side of workspaces (docs/workspaces.md): a linked node long-polls
//! c0mpute.com for its owner's file and command requests (`/files`, `/run`),
//! runs each inside the owner's VM (c0mpute_core::workspace: devvm or Kata,
//! never the host) and streams the output back.
//!
//! A request runs only when it passes the same checks as every fleet command
//! (fleet_agent `refuse`): signed by the c0mpute.com fleet key this node
//! pinned at link time, for this node's peer id and the account it is linked
//! to, not expired, not seen before. Polls are signed with the node's
//! identity key over its state (fleet_agent `poll_message_with_state`);
//! output is signed over the SHA-256 of each payload ([`output_message`]).
//! A node without VM isolation answers every request with the fail-closed
//! reason and runs nothing.

use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use anyhow::Result;
use c0mpute_core::workspace::{self, Chunk, Op, Outcome, Readiness, Workspace};
use serde_json::{Value, json};
use tokio::sync::Semaphore;
use tracing::{debug, info, warn};

use crate::account_cli::{LinkRecord, load_link};
use crate::fleet_agent::{poll_message_with_state, refuse, signed_post, signed_post_timeout};

pub const POLL_PATH: &str = "/api/v1/nodes/workspace";
pub const OUTPUT_PATH: &str = "/api/v1/nodes/workspace/output";
/// Prefix of the fleet command actions this agent takes.
pub const ACTION_PREFIX: &str = "workspace.";
/// The server holds a poll up to 20 s.
const HTTP_TIMEOUT: Duration = Duration::from_secs(45);
const BACKOFF_MIN: Duration = Duration::from_secs(5);
const BACKOFF_MAX: Duration = Duration::from_secs(60);
/// Re-probe devvm/Kata this often (installing either needs no restart).
const RECHECK: Duration = Duration::from_secs(600);
/// A node with workspaces turned off reports that this often, without holding a poll.
const OFF_POLL: Duration = Duration::from_secs(600);
/// Requests running at once.
const MAX_RUNNING: usize = 4;
/// Output is sent at least this often while a command runs.
const FLUSH_EVERY: Duration = Duration::from_millis(500);
const FLUSH_BYTES: usize = 32 * 1024;
const RECENT_KEEP: usize = 512;

fn now_s() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// What the node signs to send output for a request (the site's `outputMessage`).
pub fn output_message(site: &str, peer_id: &str, ts: u64, id: &str, payload: &str) -> String {
    use sha2::Digest;
    format!(
        "c0mpute node workspace v1\nsite: {site}\nnode: {peer_id}\nts: {ts}\nid: {id}\npayload: {}",
        hex::encode(sha2::Sha256::digest(payload.as_bytes()))
    )
}

/// The longest valid UTF-8 prefix of `buf` as text; an incomplete character
/// at the end stays in `buf` for the next chunk.
pub fn take_utf8(buf: &mut Vec<u8>) -> String {
    match std::str::from_utf8(buf) {
        Ok(s) => {
            let s = s.to_string();
            buf.clear();
            s
        }
        Err(e) if e.error_len().is_none() && buf.len() - e.valid_up_to() < 4 => {
            let rest = buf.split_off(e.valid_up_to());
            let s = String::from_utf8_lossy(buf).into_owned();
            *buf = rest;
            s
        }
        Err(_) => {
            let s = String::from_utf8_lossy(buf).into_owned();
            buf.clear();
            s
        }
    }
}

/// The JSON state each poll reports: readiness, version, apps on this node.
pub fn poll_state(r: &Readiness, running: usize, apps: &[Value]) -> Value {
    json!({
        "v": 1,
        "version": env!("CARGO_PKG_VERSION"),
        "workspace": {"enabled": r.enabled, "ready": r.ready(), "backend": r.backend, "reason": r.reason},
        "running": running,
        "apps": apps,
    })
}

/// Hosted apps on this node (`c0mpute-app-<id>` containers), for `/connect list`.
async fn apps_here() -> Vec<Value> {
    if c0mpute_core::container::which().is_none() {
        return Vec::new();
    }
    let out = tokio::time::timeout(
        Duration::from_secs(15),
        c0mpute_core::container::command()
            .args(["ps", "-a", "--filter", "name=c0mpute-app-", "--format", "{{.Names}}|{{.State}}|{{.Status}}"])
            .stdin(std::process::Stdio::null())
            .kill_on_drop(true)
            .output(),
    )
    .await;
    let Ok(Ok(o)) = out else { return Vec::new() };
    String::from_utf8_lossy(&o.stdout)
        .lines()
        .filter_map(|l| {
            let mut p = l.splitn(3, '|');
            let name = p.next()?.strip_prefix("c0mpute-app-")?.to_string();
            Some(json!({"app": name, "state": p.next().unwrap_or(""), "status": p.next().unwrap_or("")}))
        })
        .take(50)
        .collect()
}

struct Agent {
    ws: Arc<Workspace>,
    checked: Instant,
    recent: VecDeque<String>,
    slots: Arc<Semaphore>,
    last_used: Arc<Mutex<Option<Instant>>>,
}

/// Start the agent (worker start). Polls only once the node is linked.
pub fn spawn() {
    if std::env::var("C0MPUTE_WORKSPACE_AGENT").as_deref() == Ok("0") {
        info!("workspaces: agent off (C0MPUTE_WORKSPACE_AGENT=0)");
        return;
    }
    tokio::spawn(async {
        let jitter = (std::process::id() as u64 * 104_729) % 20;
        tokio::time::sleep(Duration::from_secs(3 + jitter)).await;
        let mut agent: Option<Agent> = None;
        let mut backoff = BACKOFF_MIN;
        loop {
            let Some(rec) = load_link() else {
                tokio::time::sleep(Duration::from_secs(60)).await;
                continue;
            };
            if agent.as_ref().is_none_or(|a| a.checked.elapsed() >= RECHECK) {
                let cfg = c0mpute_core::config::Config::load_or_default(&c0mpute_core::config::default_config_path()).unwrap_or_default().workspace;
                let ready = workspace::detect(&cfg).await;
                if ready.ready() {
                    info!(backend = ready.backend.as_deref().unwrap_or(""), "workspaces: ready (commands run in a VM, never on the host)");
                } else {
                    info!(reason = %ready.reason, "workspaces: not available here; requests are refused");
                }
                let prev = agent.take();
                let last_used = prev.as_ref().map(|a| a.last_used.clone()).unwrap_or_default();
                // Keep the slots too: requests still running hold permits.
                let slots = prev.as_ref().map(|a| a.slots.clone()).unwrap_or_else(|| Arc::new(Semaphore::new(MAX_RUNNING)));
                let recent = prev.map(|a| a.recent).unwrap_or_default();
                agent = Some(Agent { ws: Arc::new(Workspace::new(cfg, ready)), checked: Instant::now(), recent, slots, last_used });
            }
            let a = agent.as_mut().expect("workspace agent");
            idle_stop(a, &rec).await;
            let off = !a.ws.ready.enabled && a.ws.cfg.switch() == Some(false);
            match poll_once(a, &rec, !off).await {
                Ok(()) => backoff = BACKOFF_MIN,
                Err(e) => {
                    debug!(err = %format!("{e:#}"), "workspace poll failed");
                    tokio::time::sleep(backoff).await;
                    backoff = (backoff * 2).min(BACKOFF_MAX);
                }
            }
            if off {
                tokio::time::sleep(OFF_POLL).await;
            }
        }
    });
}

/// Stop the owner's VM after `[workspace] idle_stop_minutes` without use.
async fn idle_stop(a: &Agent, rec: &LinkRecord) {
    let idle = Duration::from_secs(a.ws.cfg.idle_stop_minutes.max(1) * 60);
    let due = {
        let g = a.last_used.lock().expect("workspace last use");
        g.is_some_and(|t| t.elapsed() > idle) && a.slots.available_permits() == MAX_RUNNING
    };
    if due {
        info!("workspaces: stopping the idle workspace VM (its files stay)");
        a.ws.stop(&rec.account_id).await;
        *a.last_used.lock().expect("workspace last use") = None;
    }
}

async fn poll_once(a: &mut Agent, rec: &LinkRecord, hold: bool) -> Result<()> {
    let apps = apps_here().await;
    let running = MAX_RUNNING - a.slots.available_permits();
    let state = poll_state(&a.ws.ready, running, &apps).to_string();
    let ts = now_s();
    let msg = poll_message_with_state(&rec.site, &rec.peer_id, ts, &state);
    let v = signed_post_timeout(&rec.site, POLL_PATH, json!({"peer_id": rec.peer_id, "ts": ts, "state": state, "hold": hold}), &msg, HTTP_TIMEOUT).await?;
    for c in v["commands"].as_array().cloned().unwrap_or_default() {
        let id = c["id"].as_str().unwrap_or("").to_string();
        if id.is_empty() || a.recent.contains(&id) {
            continue;
        }
        a.recent.push_back(id.clone());
        while a.recent.len() > RECENT_KEEP {
            a.recent.pop_front();
        }
        let action = c["action"].as_str().unwrap_or("");
        let refused = refuse(&c, rec, now_s()).or_else(|| (!action.starts_with(ACTION_PREFIX)).then(|| format!("'{action}' is not a workspace request")));
        if let Some(why) = refused {
            warn!(id, why, "workspaces: refusing a request");
            let out = Outcome { error: Some(format!("refused by the node: {why}")), ..Default::default() };
            send(rec, &id, 0, &[], Some(&out)).await;
            continue;
        }
        let args = c["args"].as_str().unwrap_or("{}").to_string();
        let (ws, rec2, slots, last_used) = (a.ws.clone(), rec.clone(), a.slots.clone(), a.last_used.clone());
        tokio::spawn(async move {
            let Ok(_permit) = slots.acquire_owned().await else { return };
            *last_used.lock().expect("workspace last use") = Some(Instant::now());
            run_one(ws, rec2, id, args).await;
            *last_used.lock().expect("workspace last use") = Some(Instant::now());
        });
    }
    Ok(())
}

/// Send output (and the outcome, when done) for one request.
async fn send(rec: &LinkRecord, id: &str, seq: u64, chunks: &[Value], done: Option<&Outcome>) -> bool {
    let payload = json!({"seq": seq, "chunks": chunks, "done": done}).to_string();
    // A dropped batch is retried once; output is best effort, the outcome matters.
    for attempt in 0..3 {
        let ts = now_s();
        let msg = output_message(&rec.site, &rec.peer_id, ts, id, &payload);
        match signed_post(&rec.site, OUTPUT_PATH, json!({"peer_id": rec.peer_id, "ts": ts, "id": id, "payload": payload}), &msg).await {
            Ok(_) => return true,
            Err(e) => {
                debug!(err = %format!("{e:#}"), id, attempt, "workspace output not sent");
                tokio::time::sleep(Duration::from_millis(500 * (attempt + 1))).await;
            }
        }
    }
    warn!(id, "workspaces: could not send output");
    false
}

type Pending = Arc<Mutex<(Vec<u8>, Vec<u8>, usize)>>;

/// Take what arrived so far as chunks ({s: "o"|"e", d: text}).
fn drain(p: &Pending, last: bool) -> Vec<Value> {
    let mut g = p.lock().expect("workspace output");
    let mut chunks = Vec::new();
    let (out, err, n) = &mut *g;
    let mut push = |s: &str, buf: &mut Vec<u8>| {
        let text = if last { String::from_utf8_lossy(&std::mem::take(buf)).into_owned() } else { take_utf8(buf) };
        if !text.is_empty() {
            chunks.push(json!({"s": s, "d": text}));
        }
    };
    push("o", out);
    push("e", err);
    *n = 0;
    chunks
}

async fn run_one(ws: Arc<Workspace>, rec: LinkRecord, id: String, args: String) {
    let t0 = Instant::now();
    let op = match workspace::parse_op(&args) {
        Ok(op) => op,
        Err(e) => {
            let out = Outcome { error: Some(e), backend: ws.ready.backend.clone(), ..Default::default() };
            send(&rec, &id, 0, &[], Some(&out)).await;
            return;
        }
    };
    info!(id, op = op.name(), "workspaces: running a request from the owner");
    let pending: Pending = Arc::new(Mutex::new((Vec::new(), Vec::new(), 0)));
    let notify = Arc::new(tokio::sync::Notify::new());
    let finished = Arc::new(std::sync::atomic::AtomicBool::new(false));
    // The flusher sends what arrived every FLUSH_EVERY (or FLUSH_BYTES).
    let flusher = {
        let (pending, notify, finished, rec, id) = (pending.clone(), notify.clone(), finished.clone(), rec.clone(), id.clone());
        tokio::spawn(async move {
            let mut seq = 0u64;
            loop {
                let _ = tokio::time::timeout(FLUSH_EVERY, notify.notified()).await;
                let done = finished.load(std::sync::atomic::Ordering::SeqCst);
                let chunks = drain(&pending, done);
                if !chunks.is_empty() {
                    seq += 1;
                    send(&rec, &id, seq, &chunks, None).await;
                }
                if done {
                    return seq;
                }
            }
        })
    };
    let outcome = {
        let (pending, notify) = (pending.clone(), notify.clone());
        ws.run(&rec.account_id, &op, move |c| {
            let mut g = pending.lock().expect("workspace output");
            match c {
                Chunk::Stdout(b) => {
                    g.2 += b.len();
                    g.0.extend_from_slice(&b);
                }
                Chunk::Stderr(b) => {
                    g.2 += b.len();
                    g.1.extend_from_slice(&b);
                }
            }
            if g.2 >= FLUSH_BYTES {
                notify.notify_one();
            }
        })
        .await
    };
    finished.store(true, std::sync::atomic::Ordering::SeqCst);
    notify.notify_one();
    let seq = flusher.await.unwrap_or(0);
    send(&rec, &id, seq + 1, &[], Some(&outcome)).await;
    let (bytes_in, summary) = match &op {
        Op::Put { data_b64, .. } => (data_b64.len() as u64 / 4 * 3, op.summary()),
        _ => (0, op.summary()),
    };
    workspace::audit(&json!({
        "at": now_s(),
        "id": id,
        "account": rec.account_id,
        "op": op.name(),
        "what": summary,
        "backend": outcome.backend,
        "guest": outcome.guest,
        "code": outcome.code,
        "timed_out": outcome.timed_out,
        "error": outcome.error,
        "bytes_in": bytes_in,
        "bytes_out": outcome.stdout_bytes + outcome.stderr_bytes,
        "ms": t0.elapsed().as_millis() as u64,
    }));
}

/// `c0mpute workspace status`: what this node would use, as JSON lines.
pub async fn status(as_json: bool) -> Result<()> {
    let cfg = c0mpute_core::config::Config::load_or_default(&c0mpute_core::config::default_config_path()).unwrap_or_default().workspace;
    let r = workspace::detect(&cfg).await;
    let link = load_link();
    let v = json!({
        "ready": r.ready(),
        "enabled": r.enabled,
        "backend": r.backend,
        "reason": r.reason,
        "root": cfg.root_dir(),
        "owner": link.as_ref().map(|l| l.account_id.clone()),
        "folder": link.as_ref().map(|l| workspace::host_dir(&cfg, &l.account_id)),
        "limits": {"cpus": cfg.cpus, "memory_mb": cfg.memory_mb, "disk_mb": cfg.disk_mb, "pids": cfg.pids, "max_timeout_secs": cfg.max_timeout_secs, "network": cfg.network},
    });
    if as_json {
        println!("{}", serde_json::to_string_pretty(&v)?);
    } else if r.ready() {
        println!("workspaces: ready on {} (commands run in a VM, never on this host)", r.backend.unwrap_or_default());
        println!("folder: {}", v["folder"].as_str().unwrap_or("(link this node first: c0mpute node link)"));
    } else {
        println!("workspaces: not available: {}", r.reason);
    }
    Ok(())
}

/// `c0mpute workspace audit`: this node's own append-only log.
pub fn audit_tail(lines: usize) -> Result<()> {
    let path = c0mpute_core::config::config_dir().map(|d| d.join("workspace-audit.jsonl"));
    let text = path.as_ref().and_then(|p| std::fs::read_to_string(p).ok()).unwrap_or_default();
    let all: Vec<&str> = text.lines().collect();
    for l in &all[all.len().saturating_sub(lines)..] {
        println!("{l}");
    }
    if all.is_empty() {
        println!("(no workspace requests on this node yet)");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn output_is_signed_over_the_payload_hash() {
        let m = output_message("https://c0mpute.com", "P", 5, "fc_1", "{}");
        assert_eq!(
            m,
            "c0mpute node workspace v1\nsite: https://c0mpute.com\nnode: P\nts: 5\nid: fc_1\npayload: 44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a"
        );
    }

    #[test]
    fn split_characters_wait_for_the_next_chunk() {
        let mut b = "héllo".as_bytes()[..2].to_vec(); // "h" + first byte of é
        assert_eq!(take_utf8(&mut b), "h");
        assert_eq!(b.len(), 1);
        b.extend_from_slice(&"héllo".as_bytes()[2..]);
        assert_eq!(take_utf8(&mut b), "éllo");
        assert!(b.is_empty());
        let mut bad = vec![0xff, b'a'];
        assert_eq!(take_utf8(&mut bad), "\u{fffd}a");
    }

    #[test]
    fn state_reports_readiness_without_secrets() {
        let r = c0mpute_core::workspace::choose(&Default::default(), None, false, &[]);
        let s = poll_state(&r, 0, &[]);
        assert_eq!(s["workspace"]["ready"], false);
        assert!(s["workspace"]["reason"].as_str().unwrap().contains("never run on the host"));
    }

    #[test]
    fn only_signed_workspace_requests_for_this_node_run() {
        use base64::Engine;
        use crate::fleet_agent::command_message;
        let site = c0mpute_net::libp2p::identity::ed25519::Keypair::generate();
        let rec = LinkRecord {
            site: "https://c0mpute.com".into(),
            account_id: "u_1".into(),
            peer_id: "12D3KooWnode".into(),
            fleet_key: base64::engine::general_purpose::STANDARD.encode(site.public().to_bytes()),
            linked_at: 0,
        };
        let args = r#"{"op":"exec","cmd":"id"}"#;
        let exp = "2099-01-01T00:00:00.000Z";
        let sig = site.sign(command_message("fc_9", "u_1", "12D3KooWnode", "workspace.exec", args, exp).as_bytes());
        let mut c = json!({"id": "fc_9", "account_id": "u_1", "peer_id": "12D3KooWnode", "action": "workspace.exec", "args": args, "expires_at": exp, "sig": base64::engine::general_purpose::STANDARD.encode(sig)});
        assert_eq!(refuse(&c, &rec, 1_800_000_000), None);
        // A changed command is not the one the site signed.
        c["args"] = json!(r#"{"op":"exec","cmd":"rm -rf /"}"#);
        assert!(refuse(&c, &rec, 1_800_000_000).unwrap().contains("signature"));
        // Unsigned.
        c["sig"] = json!("");
        assert!(refuse(&c, &rec, 1_800_000_000).is_some());
    }
}
