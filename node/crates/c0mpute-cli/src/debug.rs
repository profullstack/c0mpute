//! `--debug` (or `C0MPUTE_DEBUG=1`): everything needed to debug a request
//! that is not working, on stderr, as `[debug] +<secs>s <event> key=value`
//! lines, plus the c0mpute crates' tracing at debug level.
//!
//! What it prints for a chat: the endpoint, model asked for and model that
//! answered, payload size and a token estimate, TCP connect time, time to
//! response headers, first byte and first token, total time, response size,
//! HTTP status and error bodies, and which node served it (route, provider or
//! worker, its name, operator, class, cores, version) with why it was chosen
//! (candidates, scores, the bids the auction weighed). Peer to peer
//! (`--p2p`), the buyer's own auction logs show every bid, the ranking, the
//! draw, re-awards and requeues.
//!
//! Never prints secrets: request headers are listed by name with
//! Authorization redacted, and every value goes through [`redact`] (API
//! keys, bearer tokens, JWTs, private keys, `key=`/`token=` pairs).

use std::sync::OnceLock;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant;

use serde_json::Value;

static ON: AtomicBool = AtomicBool::new(false);
static START: OnceLock<Instant> = OnceLock::new();

/// Tracing filter in debug mode (`RUST_LOG` still wins): c0mpute crates at
/// debug, the libp2p plumbing (connections, autonat, mDNS) kept quiet.
pub const TRACING_FILTER: &str = "info,c0mpute=debug,c0mpute_cli=debug,c0mpute_core=debug,c0mpute_gateway=debug,\
c0mpute_net=info,c0mpute_net::swarm=warn,libp2p=warn,libp2p_mdns=warn,libp2p_identify=error,hyper=info,reqwest=info,h2=info";

/// `C0MPUTE_DEBUG` set to anything but empty, 0, false, no or off.
pub fn env_wants_debug() -> bool {
    env_value_on(std::env::var("C0MPUTE_DEBUG").ok().as_deref())
}

pub(crate) fn env_value_on(v: Option<&str>) -> bool {
    match v.map(|s| s.trim().to_ascii_lowercase()) {
        None => false,
        Some(s) => !matches!(s.as_str(), "" | "0" | "false" | "no" | "off"),
    }
}

/// `--debug` anywhere before a `--` (subcommands that take raw arguments,
/// like `c0mpute chat`, see it there rather than as a global flag).
pub fn argv_wants_debug(args: &[String]) -> bool {
    args.iter().skip(1).take_while(|a| a.as_str() != "--").any(|a| a == "--debug")
}

pub fn enable() {
    START.get_or_init(Instant::now);
    ON.store(true, Ordering::Relaxed);
}

pub fn enabled() -> bool {
    ON.load(Ordering::Relaxed)
}

/// Seconds since debug mode started.
fn uptime() -> f64 {
    START.get_or_init(Instant::now).elapsed().as_secs_f64()
}

/// One `[debug]` line: `event` then `key=value` pairs (values redacted,
/// quoted when they hold spaces or quotes). A no-op unless enabled.
pub fn line(event: &str, kv: &[(&str, String)]) {
    if !enabled() {
        return;
    }
    eprintln!("{}", format_line(uptime(), event, kv));
}

pub(crate) fn format_line(secs: f64, event: &str, kv: &[(&str, String)]) -> String {
    let mut out = format!("[debug] +{secs:.3}s {event}");
    for (k, v) in kv {
        out.push(' ');
        out.push_str(k);
        out.push('=');
        out.push_str(&quote(&redact(v)));
    }
    out
}

fn quote(v: &str) -> String {
    if v.is_empty() {
        return "\"\"".into();
    }
    if v.chars().any(|c| c.is_whitespace() || c == '"' || c == '=') {
        return format!("{v:?}");
    }
    v.to_string()
}

/// Most characters of an error body shown; the rest is summarised by size.
pub const EXCERPT_CHARS: usize = 300;

/// The first [`EXCERPT_CHARS`] characters of `body` on one line (whitespace
/// runs collapsed, so a 5 KB HTML error page is one short line), with
/// `… (+N bytes)` when cut.
pub fn excerpt(body: &str) -> String {
    let flat = body.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut out: String = flat.chars().take(EXCERPT_CHARS).collect();
    if out.len() < flat.len() {
        out.push_str(&format!("… (+{} bytes)", flat.len() - out.len()));
    }
    out
}

/// Milliseconds as a debug value.
pub fn ms(d: std::time::Duration) -> String {
    format!("{}", d.as_millis())
}

/// Prefixes of credentials we issue or handle (c0mpute keys, Infernet keys,
/// OpenAI-style keys, GitHub and Slack tokens, nostr secrets).
const SECRET_PREFIXES: &[&str] = &[
    "c0k_", "ik_", "ifc_", "ifr_", "ifk_", "sk-", "sk_", "pk_live_", "rk_", "ghp_", "gho_", "ghs_", "ghu_", "github_pat_", "xoxb-", "xoxp-", "whsec_", "nsec1", "eyJ",
];

/// Words that make the value after `=`, `:` or a space a secret.
const SECRET_KEYS: &[&str] = &["authorization", "bearer", "token", "api_key", "apikey", "api-key", "secret", "password", "private_key", "privatekey", "key"];

/// Mask secrets in `s`: known key prefixes, the word after `Bearer`, values
/// of `token=`/`"key":` style pairs, and PEM private keys.
pub fn redact(s: &str) -> String {
    if s.contains("PRIVATE KEY-----") {
        return "[redacted: private key]".into();
    }
    let mut out = String::with_capacity(s.len());
    let mut mask_next = false;
    for piece in split_keep(s) {
        if piece.chars().all(|c| !is_word(c)) {
            out.push_str(piece);
            continue;
        }
        let lower = piece.to_ascii_lowercase();
        if mask_next {
            out.push_str("[redacted]");
            // "Authorization: Bearer <token>": the scheme word is masked and
            // so is the token after it.
            mask_next = lower == "bearer";
            continue;
        }
        if let Some(p) = SECRET_PREFIXES.iter().find(|p| piece.starts_with(**p) && piece.len() > p.len() + 3) {
            out.push_str(p);
            out.push_str("[redacted]");
            continue;
        }
        out.push_str(piece);
        if SECRET_KEYS.iter().any(|k| lower == *k || lower.ends_with(&format!("_{k}")) || lower.ends_with(&format!("-{k}"))) {
            mask_next = true;
        }
    }
    out
}

fn is_word(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.' | '/' | '+')
}

/// Split into alternating runs of word and non-word characters.
fn split_keep(s: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut start = 0;
    let mut prev: Option<bool> = None;
    for (i, c) in s.char_indices() {
        let w = is_word(c);
        if prev.is_some_and(|p| p != w) {
            out.push(&s[start..i]);
            start = i;
        }
        prev = Some(w);
    }
    if start < s.len() {
        out.push(&s[start..]);
    }
    out
}

/// Timings and size of one streamed answer.
pub struct Turn {
    pub started: Instant,
    pub headers_at: Option<Instant>,
    pub first_byte_at: Option<Instant>,
    pub first_token_at: Option<Instant>,
    pub bytes: usize,
    pub chunks: usize,
    /// The last `: route {...}` Infernet sent (through c0mpute.com).
    pub route: Option<Value>,
}

impl Turn {
    pub fn new() -> Self {
        Self { started: Instant::now(), headers_at: None, first_byte_at: None, first_token_at: None, bytes: 0, chunks: 0, route: None }
    }

    pub fn on_bytes(&mut self, n: usize) {
        if self.first_byte_at.is_none() {
            self.first_byte_at = Some(Instant::now());
        }
        self.bytes += n;
    }

    pub fn on_token(&mut self) {
        self.chunks += 1;
        if self.first_token_at.is_none() {
            self.first_token_at = Some(Instant::now());
        }
    }

    /// A `: route` comment: remembered and printed as it arrives.
    pub fn on_route(&mut self, json: &str) {
        if let Ok(v) = serde_json::from_str::<Value>(json) {
            if enabled() {
                route_line("route.update", &v);
            }
            self.route = Some(v);
        }
    }

    fn since(&self, t: Option<Instant>) -> String {
        t.map(|t| ms(t.duration_since(self.started))).unwrap_or_else(|| "-".into())
    }

    pub fn finish(&self, answer_chars: usize) {
        line(
            "response.done",
            &[
                ("total_ms", ms(self.started.elapsed())),
                ("headers_ms", self.since(self.headers_at)),
                ("first_byte_ms", self.since(self.first_byte_at)),
                ("first_token_ms", self.since(self.first_token_at)),
                ("response_bytes", self.bytes.to_string()),
                ("token_chunks", self.chunks.to_string()),
                ("answer_chars", answer_chars.to_string()),
            ],
        );
    }
}

impl Default for Turn {
    fn default() -> Self {
        Self::new()
    }
}

fn s(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Null => "-".into(),
        other => other.to_string(),
    }
}

/// One line for a route info object, then its bids and ranked candidates.
pub fn route_line(event: &str, r: &Value) {
    let provider = &r["provider"];
    let mut kv = vec![
        ("route", s(&r["route"])),
        ("model_requested", s(&r["model_requested"])),
        ("model", s(&r["model"])),
        ("job", s(&r["job_id"])),
    ];
    if provider.is_object() {
        kv.push(("provider", s(&provider["id"])));
        kv.push(("provider_name", s(&provider["name"])));
        kv.push(("gpu", s(&provider["gpu"])));
        kv.push(("cpu_cores", s(&provider["cpu"]["cores"])));
        kv.push(("region", s(&provider["region"])));
    }
    if !r["worker"].is_null() {
        kv.push(("worker", s(&r["worker"])));
    }
    for k in ["price_usd", "attempts", "requeues", "failovers"] {
        if !r[k].is_null() {
            kv.push((k, s(&r[k])));
        }
    }
    let d = &r["decision"];
    if d.is_object() {
        kv.push(("policy", s(&d["policy"])));
        kv.push(("live", s(&d["live"])));
        kv.push(("serving_model", s(&d["serving_model"])));
        kv.push(("candidates", s(&d["candidates"])));
        kv.push(("near_best", s(&d["near_best"])));
    }
    line(event, &kv);
    if let Some(ranked) = d["ranked"].as_array() {
        for c in ranked {
            line(
                "route.candidate",
                &[
                    ("id", s(&c["id"])),
                    ("name", s(&c["name"])),
                    ("group", s(&c["group"])),
                    ("score", s(&c["score"])),
                    ("tps", s(&c["tps"])),
                    ("active", s(&c["active"])),
                    ("cap", s(&c["cap"])),
                    ("near_best", s(&c["near_best"])),
                    ("chosen", s(&c["chosen"])),
                ],
            );
        }
    }
    if let Some(bids) = r["bids"].as_array() {
        bids_lines(bids);
    }
}

/// One line per bid an auction weighed (the bridge's or our own `bids`).
pub fn bids_lines(bids: &[Value]) {
    for b in bids {
        line(
            "auction.bid",
            &[
                ("worker", s(&b["worker"])),
                ("rank", s(&b["rank"])),
                ("price", s(&b["price"])),
                ("eta_s", s(&b["eta_s"])),
                ("load", s(&b["load"])),
                ("bench", s(&b["bench"])),
                ("gpu", s(&b["gpu"])),
                ("model", s(&b["model"])),
                ("near_best", s(&b["near_best"])),
                ("chosen", s(&b["chosen"])),
            ],
        );
    }
}

/// Look up a c0mpute worker on the public node board (`<url>/api/nodes`) and
/// print its card: name, operator ref, class, cores, RAM, version, last seen.
pub async fn worker_card(base_url: &str, peer: &str) {
    if !enabled() || peer.len() < 8 {
        return;
    }
    let short = &peer[peer.len() - 8..];
    let Ok(client) = reqwest::Client::builder().timeout(std::time::Duration::from_secs(8)).build() else { return };
    let res = client.get(format!("{base_url}/api/nodes")).header("accept", "application/json").send().await;
    let Ok(res) = res else {
        line("worker.card", &[("worker", peer.to_string()), ("error", "node board unreachable".into())]);
        return;
    };
    let Ok(v) = res.json::<Value>().await else { return };
    let node = v["nodes"].as_array().and_then(|ns| ns.iter().find(|n| n["id"].as_str() == Some(short)));
    match node {
        Some(n) => line(
            "worker.card",
            &[
                ("worker", peer.to_string()),
                ("id", short.to_string()),
                ("name", s(&n["name"])),
                ("operator_ref", s(&n["ref"])),
                ("class", s(&n["class"])),
                ("cores", s(&n["cores"])),
                ("ram_gb", n["ram_bytes"].as_f64().map(|b| format!("{:.0}", b / 1e9)).unwrap_or_else(|| "-".into())),
                ("version", s(&n["version"])),
                ("last_seen_s", s(&n["last_seen_s"])),
            ],
        ),
        None => line("worker.card", &[("worker", peer.to_string()), ("id", short.to_string()), ("note", "not on the node board right now".into())]),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_keys_tokens_and_pairs() {
        assert_eq!(redact("Authorization: Bearer c0k_abcdef123456"), "Authorization: [redacted] [redacted]");
        assert_eq!(redact("key c0k_abcdef123456 used"), "key [redacted] used");
        assert_eq!(redact("used c0k_abcdef123456 here"), "used c0k_[redacted] here");
        // Built at runtime so secret scanners do not flag the fixtures.
        let fake_key = ["sk-", "live", "1234567"].concat();
        assert_eq!(redact(&format!(r#"{{"api_key":"{fake_key}"}}"#)), r#"{"api_key":"[redacted]"}"#);
        let fake_jwt = ["ey", "JhbGciOiJIUzI1NiJ9", ".x.y"].concat();
        assert_eq!(redact(&format!("token={fake_jwt}")), "token=[redacted]");
        assert_eq!(redact("jwt eyJhbGciOiJIUzI1NiJ9.x.y"), "jwt eyJ[redacted]");
        assert_eq!(redact("-----BEGIN PRIVATE KEY-----\nabc"), "[redacted: private key]");
        // Ordinary values pass through.
        assert_eq!(redact("https://c0mpute.com/api/v1/chat/completions"), "https://c0mpute.com/api/v1/chat/completions");
        assert_eq!(redact("qwen2.5:0.5b"), "qwen2.5:0.5b");
        assert_eq!(redact("12D3KooWDoacXZDg9aUaxVbAqxqgDjK5cGiTbjM1nir3YSxTG5NF"), "12D3KooWDoacXZDg9aUaxVbAqxqgDjK5cGiTbjM1nir3YSxTG5NF");
    }

    #[test]
    fn lines_are_key_value_and_quoted_when_needed() {
        let l = format_line(1.5, "request", &[("url", "https://c0mpute.com/x".into()), ("note", "two words".into()), ("auth", "Bearer c0k_secret123".into())]);
        assert_eq!(l, r#"[debug] +1.500s request url=https://c0mpute.com/x note="two words" auth="Bearer [redacted]""#);
    }

    #[test]
    fn error_bodies_are_excerpted() {
        let html = format!("<!doctype html>\n<html>\n  {}</html>", "x".repeat(5000));
        let e = excerpt(&html);
        assert!(e.chars().count() < EXCERPT_CHARS + 40, "{e}");
        assert!(e.starts_with("<!doctype html> <html> x"));
        assert!(e.ends_with("bytes)"));
        assert_eq!(excerpt("short error"), "short error");
    }

    #[test]
    fn debug_flag_and_env() {
        let argv = |s: &str| s.split(' ').map(String::from).collect::<Vec<_>>();
        assert!(argv_wants_debug(&argv("c0mpute chat --debug hi")));
        assert!(argv_wants_debug(&argv("c0mpute --debug chat hi")));
        assert!(!argv_wants_debug(&argv("c0mpute chat -- --debug")));
        assert!(!argv_wants_debug(&argv("c0mpute chat hi")));
        assert!(env_value_on(Some("1")) && env_value_on(Some("true")) && env_value_on(Some("yes")));
        assert!(!env_value_on(Some("0")) && !env_value_on(Some("")) && !env_value_on(Some("off")) && !env_value_on(None));
    }
}
