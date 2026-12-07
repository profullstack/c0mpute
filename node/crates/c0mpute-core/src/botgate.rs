//! Who the x402 gate charges, who it never charges, and the counts it keeps.
//!
//! The gate (`x402.rs`) sits in front of every site and app a gateway serves,
//! so the rule here is: charge only what says it is a bulk crawler, and let
//! everything else through untouched. Nothing in the request path calls out
//! to anyone, so there is no classifier to be slow or down: a request this
//! module does not recognise is served.
//!
//! **Charged** (`is_paid`): the user agents that declare a corpus crawl or an
//! SEO resale crawl. The lists are the ones every Profullstack site uses
//! (`@profullstack/x402-gateway` `src/agents.js`: TRAINING_AGENTS,
//! SCRAPER_AGENTS, and HEADLESS_AGENTS when `charge_headless` is on).
//!
//! **Never charged** (`allow_reason`), even with a charged user agent:
//! anything that is not a GET/HEAD (webhooks, OAuth token posts, MCP, API
//! writes, CORS preflight), anything carrying a credential (Authorization,
//! an API key header, a cookie, a webhook signature), health checks, feeds,
//! robots.txt, sitemaps, `/.well-known/`, llms.txt, OAuth callbacks, webhook
//! and MCP paths, IndexNow key files, and callers on the operator's own
//! networks (`exempt_cidrs`). Search and link-preview fetchers (bingbot,
//! YandexBot, IndexNow, facebookexternalhit, Slackbot, ...) are simply not on
//! the charged list; `FREE_AGENTS` names them so an operator's
//! `extra_paid_agents` can never catch one by accident.

use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::http::{HeaderMap, Method};
use tracing::{debug, warn};

/// Training-only crawlers (x402-gateway TRAINING_AGENTS).
pub const TRAINING_AGENTS: &[&str] = &[
    "GPTBot",
    "ClaudeBot",
    "anthropic-ai",
    "CCBot",
    "meta-externalagent",
    "FacebookBot",
    "Bytespider",
    "Applebot-Extended",
    "Amazonbot",
];

/// SEO backlink and keyword resellers (x402-gateway SCRAPER_AGENTS).
pub const SCRAPER_AGENTS: &[&str] = &[
    "AhrefsBot",
    "SemrushBot",
    "MJ12bot",
    "DataForSeoBot",
    "DotBot",
    "BLEXBot",
    "serpstatbot",
    "Barkrowler",
];

/// Headless browsers that say so (x402-gateway HEADLESS_AGENTS). Charged only
/// with `charge_headless`: our own renderers and rented browsers use them.
pub const HEADLESS_AGENTS: &[&str] = &["Lightpanda", "HeadlessChrome", "PhantomJS"];

/// Fetchers that are welcome by name: search and answer-engine retrieval
/// (Bing and Yandex are how our sites get indexed, via IndexNow), and the
/// link-preview fetchers that unfurl a shared link. None of them is on a
/// charged list; this list only shields them from `extra_paid_agents`.
pub const FREE_AGENTS: &[&str] = &[
    // search + IndexNow
    "bingbot",
    "BingPreview",
    "msnbot",
    "adidxbot",
    "YandexBot",
    "YandexImages",
    "YandexMobileBot",
    "YandexWebmaster",
    "IndexNow",
    "DuckDuckBot",
    "DuckAssistBot",
    "Googlebot",
    "Google-InspectionTool",
    "Google-Extended",
    "Applebot",
    // retrieval and AI chat fetchers
    "OAI-SearchBot",
    "ChatGPT-User",
    "Claude-SearchBot",
    "Claude-User",
    "PerplexityBot",
    "Perplexity-User",
    "Meta-ExternalFetcher",
    "MistralAI-User",
    "meta-webindexer",
    "YouBot",
    "ExaSearchBot",
    "AionBot",
    // link previews
    "facebookexternalhit",
    "Facebot",
    "Twitterbot",
    "Slackbot",
    "Slack-ImgProxy",
    "Discordbot",
    "TelegramBot",
    "WhatsApp",
    "LinkedInBot",
    "Mastodon",
    "Bluesky",
    "redditbot",
    "Pinterestbot",
    "SkypeUriPreview",
    "Iframely",
    "Embedly",
    "vkShare",
    "Signal",
    // feed readers and uptime checks
    "Feedly",
    "Feedbin",
    "Inoreader",
    "NewsBlur",
    "Miniflux",
    "FreshRSS",
    "CrawlProof",
    "UptimeRobot",
];

/// Networks whose callers are the operator's own: loopback, private ranges,
/// the CGNAT range tailnets use. Matched against the TCP peer, and only for a
/// direct call: a request a proxy passed on (it carries X-Forwarded-For,
/// X-Real-IP, Forwarded or X-Forwarded-Host) is a stranger's. A box's public
/// address is deliberately not here: a relay on the same box reaches the
/// gateway from it on strangers' behalf.
pub fn default_exempt_cidrs() -> Vec<String> {
    [
        "127.0.0.0/8",
        "::1/128",
        "10.0.0.0/8",
        "172.16.0.0/12",
        "192.168.0.0/16",
        "100.64.0.0/10",
        "fc00::/7",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect()
}

fn names(ua_lower: &str, list: &[&str]) -> Option<String> {
    list.iter()
        .find(|t| ua_lower.contains(&t.to_ascii_lowercase()))
        .map(|t| t.to_string())
}

fn names_owned(ua_lower: &str, list: &[String]) -> Option<String> {
    list.iter()
        .filter(|t| !t.trim().is_empty())
        .find(|t| ua_lower.contains(&t.trim().to_ascii_lowercase()))
        .map(|t| t.trim().to_string())
}

/// Which agents pay. Cheap to clone into the x402 gateway's predicate.
#[derive(Clone, Debug, Default)]
pub struct Agents {
    pub charge_headless: bool,
    pub extra_paid: Vec<String>,
    pub extra_free: Vec<String>,
}

impl Agents {
    /// The charged token this user agent declares, if any. An empty user
    /// agent is never charged: our own services and health checks send none.
    pub fn paid_token(&self, user_agent: &str) -> Option<String> {
        let ua = user_agent.to_ascii_lowercase();
        if ua.trim().is_empty() {
            return None;
        }
        if let Some(t) = names(&ua, TRAINING_AGENTS).or_else(|| names(&ua, SCRAPER_AGENTS)) {
            return Some(t);
        }
        // Operator additions and headless strings never catch a named
        // welcome fetcher (a link preview rendered in headless Chrome).
        let free = names(&ua, FREE_AGENTS).is_some() || names_owned(&ua, &self.extra_free).is_some();
        if free {
            return None;
        }
        if self.charge_headless {
            if let Some(t) = names(&ua, HEADLESS_AGENTS) {
                return Some(t);
            }
        }
        names_owned(&ua, &self.extra_paid)
    }

    pub fn is_paid(&self, user_agent: &str) -> bool {
        self.paid_token(user_agent).is_some()
    }
}

/// What a gated path belongs to, and the path inside it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Scope {
    /// `/a/<id>/...`
    App(String),
    /// `/s/<id>/...`
    Site(String),
    /// A custom domain (or the gateway's own root).
    Host,
}

/// Split a gateway path into its scope and the path inside the app or site.
pub fn scope_of(path: &str) -> (Scope, &str) {
    for (prefix, app) in [("/a/", true), ("/s/", false)] {
        if let Some(rest) = path.strip_prefix(prefix) {
            let (id, inner) = match rest.find('/') {
                Some(i) => (&rest[..i], &rest[i..]),
                None => (rest, "/"),
            };
            let id = id.to_string();
            return (if app { Scope::App(id) } else { Scope::Site(id) }, inner);
        }
    }
    (Scope::Host, if path.is_empty() { "/" } else { path })
}

/// Why a request with a charged user agent is served anyway.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Allow {
    Method,
    Credential,
    Health,
    Feed,
    Robots,
    WellKnown,
    OAuth,
    Webhook,
    Mcp,
    IndexNow,
    OperatorPath,
    Network,
}

impl Allow {
    pub fn as_str(self) -> &'static str {
        match self {
            Allow::Method => "method",
            Allow::Credential => "credential",
            Allow::Health => "health",
            Allow::Feed => "feed",
            Allow::Robots => "robots",
            Allow::WellKnown => "well_known",
            Allow::OAuth => "oauth",
            Allow::Webhook => "webhook",
            Allow::Mcp => "mcp",
            Allow::IndexNow => "indexnow",
            Allow::OperatorPath => "operator_path",
            Allow::Network => "network",
        }
    }
}

const HEALTH_PATHS: &[&str] = &[
    "/healthz", "/health", "/livez", "/readyz", "/ready", "/live", "/ping", "/status", "/up",
    "/api/health", "/api/healthz", "/api/status", "/api/ping", "/_health",
];
const ROBOTS_PATHS: &[&str] = &[
    "/robots.txt", "/llms.txt", "/llms-full.txt", "/ai.txt", "/security.txt", "/humans.txt",
    "/ads.txt", "/app-ads.txt", "/opensearch.xml", "/BingSiteAuth.xml",
];
const FEED_PATHS: &[&str] = &[
    "/feed", "/feed/", "/feed.xml", "/feed.json", "/feed.rss", "/feed.atom", "/rss", "/rss/",
    "/rss.xml", "/atom", "/atom.xml", "/index.xml", "/index.rss", "/podcast.xml", "/opml",
    "/opml.xml", "/api/feed", "/api/feeds", "/api/rss",
];
/// Headers that carry a credential or a webhook signature.
const CREDENTIAL_HEADERS: &[&str] = &[
    "x-api-key",
    "api-key",
    "x-auth-token",
    "x-access-token",
    "proxy-authorization",
    "cookie",
    "x-hub-signature",
    "x-hub-signature-256",
    "x-github-event",
    "x-coinpay-signature",
    "x-webhook-signature",
    "x-signature",
    "telnyx-signature-ed25519",
    "svix-signature",
    "webhook-signature",
    "mcp-session-id",
];

fn has_segment(lower: &str, pred: impl Fn(&str) -> bool) -> bool {
    lower.split('/').any(|s| !s.is_empty() && pred(s))
}

/// The path rules, on the path inside the app or site (lowercased here).
pub fn path_allow(inner: &str, extra_open: &[String]) -> Option<Allow> {
    let p = inner.split('?').next().unwrap_or("/");
    let lower = p.to_ascii_lowercase();
    let l = lower.as_str();
    if HEALTH_PATHS.contains(&l) {
        return Some(Allow::Health);
    }
    if l.starts_with("/.well-known/") || l == "/.well-known" {
        return Some(Allow::WellKnown);
    }
    if ROBOTS_PATHS.iter().any(|r| r.eq_ignore_ascii_case(l))
        || (l.starts_with("/sitemap") && (l.ends_with(".xml") || l.ends_with(".xml.gz") || l.ends_with(".txt")))
        || l.starts_with("/sitemaps/")
    {
        return Some(Allow::Robots);
    }
    if FEED_PATHS.contains(&l)
        || l.ends_with(".rss")
        || l.ends_with(".atom")
        || l.ends_with("/feed.xml")
        || l.ends_with("/feed.json")
        || l.ends_with("/rss.xml")
        || l.ends_with("/atom.xml")
        || l.ends_with("/feed")
        || l.ends_with("/rss")
        || l.starts_with("/feeds/")
    {
        return Some(Allow::Feed);
    }
    if has_segment(l, |s| s == "oauth" || s == "oauth2" || s == "callback")
        || l.starts_with("/auth/")
        || l.starts_with("/api/auth/")
    {
        return Some(Allow::OAuth);
    }
    if has_segment(l, |s| s == "webhook" || s == "webhooks" || s == "hooks" || s.ends_with("-webhook")) {
        return Some(Allow::Webhook);
    }
    if has_segment(l, |s| s == "mcp") {
        return Some(Allow::Mcp);
    }
    if is_indexnow_key(p) {
        return Some(Allow::IndexNow);
    }
    let open = extra_open.iter().map(|s| s.trim()).filter(|s| s.starts_with('/')).any(|o| {
        if o.ends_with('/') { p.starts_with(o) } else { p == o }
    });
    open.then_some(Allow::OperatorPath)
}

/// `/<key>.txt` at the root: the IndexNow key file Bing and Yandex read.
fn is_indexnow_key(path: &str) -> bool {
    let Some(name) = path.strip_prefix('/').and_then(|n| n.strip_suffix(".txt")) else {
        return false;
    };
    (8..=128).contains(&name.len()) && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

/// A credential that is not a crawl pass: the request belongs to an account
/// or a signed sender, which the app itself will check.
pub fn has_credential(h: &HeaderMap) -> bool {
    if CREDENTIAL_HEADERS.iter().any(|n| h.contains_key(*n)) {
        return true;
    }
    match h.get("authorization").and_then(|v| v.to_str().ok()) {
        None => false,
        Some(v) => {
            let v = v.trim();
            let token = v
                .strip_prefix("Bearer ")
                .or_else(|| v.strip_prefix("bearer "))
                .map(str::trim);
            // `Bearer cp_...` is a crawl pass: the gate reads it itself.
            !v.is_empty() && !matches!(token, Some(t) if t.starts_with("cp_"))
        }
    }
}

/// Every reason a charged user agent is served free on this request.
pub fn allow_reason(method: &Method, inner: &str, h: &HeaderMap, extra_open: &[String]) -> Option<Allow> {
    if method != Method::GET && method != Method::HEAD {
        return Some(Allow::Method);
    }
    if has_credential(h) {
        return Some(Allow::Credential);
    }
    path_allow(inner, extra_open)
}

// ------------------------------------------------------------------ counts --

/// What happened to a request with a charged user agent.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Outcome {
    /// Answered 402 with the offer.
    Challenged,
    /// Served on a valid pass.
    Paid,
    /// Served on an allowlist rule.
    Allowed,
    /// Arrived carrying a payment proof.
    Attempt,
    /// A proof settled: a pass was sold.
    Settled,
}

impl Outcome {
    pub fn as_str(self) -> &'static str {
        match self {
            Outcome::Challenged => "challenged",
            Outcome::Paid => "paid",
            Outcome::Allowed => "allowed",
            Outcome::Attempt => "attempt",
            Outcome::Settled => "settled",
        }
    }
}

/// A `bot:` bucket name CrawlProof accepts (`^bot:[a-z0-9_]{1,40}$`).
pub fn bucket_for(token: &str) -> String {
    let mut s: String = token
        .to_ascii_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
        .collect();
    s.truncate(40);
    if s.is_empty() {
        s.push_str("other");
    }
    format!("bot:{s}")
}

#[derive(Default)]
struct Counts {
    /// (label, bot token, outcome) since boot. Label = app/site id or host.
    total: HashMap<(String, String, Outcome), u64>,
    /// (report site, bucket, path) since the last flush to CrawlProof.
    pending: HashMap<(String, String, String), u64>,
}

/// The most distinct rows held between two flushes; past it paths fold to `/`.
const PENDING_MAX: usize = 4000;
const TOTAL_MAX: usize = 20_000;

/// Counts of challenged, paid and allowed bot requests, per app and per bot.
#[derive(Clone, Default)]
pub struct Stats(Arc<Mutex<Counts>>);

impl Stats {
    /// Record one request. `label` names the app (`a/<id>`, `s/<id>` or a
    /// host) in the local totals; `site` and `path` are where CrawlProof
    /// files it (a tracked hostname and the path on it).
    pub fn record(&self, label: &str, site: &str, path: &str, token: &str, outcome: Outcome) {
        let Ok(mut c) = self.0.lock() else { return };
        if c.total.len() < TOTAL_MAX || c.total.contains_key(&(label.to_string(), token.to_string(), outcome)) {
            *c.total.entry((label.to_string(), token.to_string(), outcome)).or_default() += 1;
        }
        drop(c);
        self.file(site, path, token, outcome);
    }

    /// Queue one request for CrawlProof under `site` without adding to the
    /// local totals (the same request filed under a second site).
    pub fn file(&self, site: &str, path: &str, token: &str, outcome: Outcome) {
        let Ok(mut c) = self.0.lock() else { return };
        let buckets: Vec<String> = match outcome {
            Outcome::Challenged => vec![bucket_for(token), "x402:offer".to_string()],
            Outcome::Paid => vec!["bot:paid".to_string()],
            Outcome::Allowed => vec!["bot:allowed".to_string()],
            Outcome::Attempt => vec!["x402:attempt".to_string()],
            Outcome::Settled => vec!["x402:settled".to_string()],
        };
        let path = if c.pending.len() >= PENDING_MAX { "/" } else { path.split('?').next().unwrap_or("/") };
        let path: String = path.chars().take(256).collect();
        for b in buckets {
            *c.pending.entry((site.to_string(), b, path.clone())).or_default() += 1;
        }
    }

    /// Totals since boot, for `GET <sales path>/stats`.
    pub fn snapshot(&self) -> serde_json::Value {
        let Ok(c) = self.0.lock() else { return serde_json::json!({}) };
        let mut totals: HashMap<&'static str, u64> = HashMap::new();
        let mut by_app: HashMap<String, HashMap<&'static str, u64>> = HashMap::new();
        let mut by_bot: HashMap<String, HashMap<&'static str, u64>> = HashMap::new();
        for ((label, token, outcome), n) in c.total.iter() {
            *totals.entry(outcome.as_str()).or_default() += n;
            *by_app.entry(label.clone()).or_default().entry(outcome.as_str()).or_default() += n;
            *by_bot.entry(token.clone()).or_default().entry(outcome.as_str()).or_default() += n;
        }
        serde_json::json!({ "since": "boot", "totals": totals, "by_app": by_app, "by_bot": by_bot })
    }

    /// Take what is waiting for CrawlProof, grouped by site.
    fn drain(&self) -> HashMap<String, Vec<(String, String, u64)>> {
        let Ok(mut c) = self.0.lock() else { return HashMap::new() };
        let mut out: HashMap<String, Vec<(String, String, u64)>> = HashMap::new();
        for ((site, bucket, path), n) in c.pending.drain() {
            out.entry(site).or_default().push((bucket, path, n));
        }
        out
    }
}

/// CrawlProof's row limit per call.
const REPORT_ROWS: usize = 200;
const REPORT_EVERY: Duration = Duration::from_secs(60);
const REPORT_TIMEOUT: Duration = Duration::from_secs(5);

/// Post the counts to CrawlProof (`POST /api/tracker/v1/bot-hits`) once a
/// minute. Never in a request's path; a failed post drops that minute.
pub async fn report_loop(stats: Stats, url: String) {
    let client = match reqwest::Client::builder()
        .timeout(REPORT_TIMEOUT)
        .user_agent(concat!("c0mpute/", env!("CARGO_PKG_VERSION"), " x402"))
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            warn!(err = %e, "x402: no client for CrawlProof reports");
            return;
        }
    };
    loop {
        tokio::time::sleep(REPORT_EVERY).await;
        for (site, rows) in stats.drain() {
            for chunk in rows.chunks(REPORT_ROWS) {
                let body = report_body(&site, chunk);
                match client.post(&url).json(&body).send().await {
                    Ok(r) if r.status().is_success() => {}
                    Ok(r) => debug!(site = %site, status = %r.status(), "x402: CrawlProof did not take the counts"),
                    Err(e) => debug!(site = %site, err = %e, "x402: CrawlProof unreachable; counts dropped"),
                }
            }
        }
    }
}

pub fn report_body(site: &str, rows: &[(String, String, u64)]) -> serde_json::Value {
    serde_json::json!({
        "site": site,
        "hits": rows.iter().map(|(bucket, path, n)| serde_json::json!({
            "bucket": bucket, "path": path, "count": n,
        })).collect::<Vec<_>>(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const CHROME: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36";
    const GPTBOT: &str = "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.4; +https://openai.com/gptbot)";

    fn h(pairs: &[(&'static str, &str)]) -> HeaderMap {
        let mut m = HeaderMap::new();
        for (k, v) in pairs {
            m.insert(*k, v.parse().unwrap());
        }
        m
    }

    #[test]
    fn declared_crawlers_pay() {
        let a = Agents::default();
        for ua in [
            GPTBOT,
            "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0; +claudebot@anthropic.com)",
            "Mozilla/5.0 (compatible; DataForSeoBot/1.0; +https://dataforseo.com/dataforseo-bot)",
            "Mozilla/5.0 (compatible; SemrushBot/7~bl; +http://www.semrush.com/bot.html)",
            "Mozilla/5.0 (compatible; MJ12bot/v1.4.8; http://mj12bot.com/)",
            "Mozilla/5.0 (compatible; Bytespider; spider-feedback@bytedance.com)",
            "Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 (Applebot-Extended/0.1)",
            "Mozilla/5.0 (compatible; Amazonbot/0.1; +https://developer.amazon.com/support/amazonbot)",
        ] {
            assert!(a.is_paid(ua), "{ua}");
        }
        assert_eq!(a.paid_token(GPTBOT).as_deref(), Some("GPTBot"));
    }

    #[test]
    fn people_tools_and_welcome_fetchers_never_pay() {
        let a = Agents::default();
        for ua in [
            CHROME,
            "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Mobile/15E148 Safari/604.1",
            "Mozilla/5.0 (X11; Linux x86_64; rv:161.0) Gecko/20100101 Firefox/161.0",
            "",
            "-",
            "node",
            "Bun/1.2.23",
            "curl/8.18.0",
            "moshpit-c0mpute-edge probe",
            "CrawlProof-Uptime/1.0",
            "claude-code/2.1.337 (sdk-cli)",
            "c0mpute-cli/0.3.166",
            "python-httpx/0.27",
            "Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)",
            "Mozilla/5.0 (compatible; YandexBot/3.0; +http://yandex.com/bots)",
            "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
            "Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 (Applebot/0.1; +http://www.apple.com/go/applebot)",
            "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; OAI-SearchBot/1.0)",
            "Mozilla/5.0 (compatible; ChatGPT-User/1.0)",
            "Claude-User/1.0",
            "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)",
            "Twitterbot/1.0",
            "Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)",
            "Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)",
            "TelegramBot (like TwitterBot)",
            "WhatsApp/2.23.20.0",
            "LinkedInBot/1.0 (compatible; Mozilla/5.0)",
            "Feedly/1.0 (+http://www.feedly.com/fetcher.html)",
            // headless is not charged unless the operator asks
            "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/155.0.0.0 Safari/537.36",
        ] {
            assert!(!a.is_paid(ua), "{ua}");
        }
    }

    #[test]
    fn headless_and_extras_are_opt_in_and_never_catch_a_welcome_fetcher() {
        let a = Agents {
            charge_headless: true,
            extra_paid: vec!["bot".into(), "scrapy".into()],
            extra_free: vec!["OurMonitor".into()],
        };
        assert!(a.is_paid("Mozilla/5.0 (X11; Linux x86_64) HeadlessChrome/155.0.0.0 Safari/537.36"));
        assert!(a.is_paid("Scrapy/2.20.0 (+https://scrapy.org)"));
        assert!(a.is_paid("SomeRandomBot/1.0"));
        // "bot" would match these; the welcome list wins
        assert!(!a.is_paid("Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)"));
        assert!(!a.is_paid("Twitterbot/1.0"));
        assert!(!a.is_paid("Slackbot-LinkExpanding 1.0 HeadlessChrome/120"));
        assert!(!a.is_paid("OurMonitor-bot/1.0"));
        // a built-in charged crawler stays charged
        assert!(a.is_paid(GPTBOT));
    }

    #[test]
    fn scope_and_inner_path() {
        assert_eq!(scope_of("/a/abc123/api/x?y=1"), (Scope::App("abc123".into()), "/api/x?y=1"));
        assert_eq!(scope_of("/a/abc123"), (Scope::App("abc123".into()), "/"));
        assert_eq!(scope_of("/s/53021d/movie.mp4"), (Scope::Site("53021d".into()), "/movie.mp4"));
        assert_eq!(scope_of("/blog/post"), (Scope::Host, "/blog/post"));
        assert_eq!(scope_of(""), (Scope::Host, "/"));
    }

    #[test]
    fn every_allowlist_path_class_passes() {
        let cases: &[(&str, Allow)] = &[
            ("/healthz", Allow::Health),
            ("/health", Allow::Health),
            ("/api/health", Allow::Health),
            ("/robots.txt", Allow::Robots),
            ("/sitemap.xml", Allow::Robots),
            ("/sitemap-posts-2.xml", Allow::Robots),
            ("/sitemaps/news.xml", Allow::Robots),
            ("/llms.txt", Allow::Robots),
            ("/BingSiteAuth.xml", Allow::Robots),
            ("/feed.xml", Allow::Feed),
            ("/feed", Allow::Feed),
            ("/rss", Allow::Feed),
            ("/atom.xml", Allow::Feed),
            ("/blog/feed.json", Allow::Feed),
            ("/topics/rust.rss", Allow::Feed),
            ("/feeds/all", Allow::Feed),
            ("/.well-known/x402", Allow::WellKnown),
            ("/.well-known/security.txt", Allow::WellKnown),
            ("/auth/coinpay/callback", Allow::OAuth),
            ("/api/v1/oauth/callback", Allow::OAuth),
            ("/oauth/authorize", Allow::OAuth),
            ("/api/auth/session", Allow::OAuth),
            ("/api/webhooks/coinpay", Allow::Webhook),
            ("/webhook/telnyx", Allow::Webhook),
            ("/hooks/github", Allow::Webhook),
            ("/mcp", Allow::Mcp),
            ("/api/mcp", Allow::Mcp),
            ("/0f3a9c1e7b2d4a6f8c0e1b3d5f7a9c2e.txt", Allow::IndexNow),
        ];
        for (p, want) in cases {
            assert_eq!(path_allow(p, &[]), Some(*want), "{p}");
        }
        for p in ["/", "/article/1", "/playground", "/s/q", "/docs", "/notes.txt", "/feedback", "/token/abc", "/callbacks-explained"] {
            assert_eq!(path_allow(p, &[]), None, "{p}");
        }
        let extra = vec!["/open/".to_string(), "/exact".to_string()];
        assert_eq!(path_allow("/open/x", &extra), Some(Allow::OperatorPath));
        assert_eq!(path_allow("/exact", &extra), Some(Allow::OperatorPath));
        assert_eq!(path_allow("/exact/more", &extra), None);
    }

    #[test]
    fn writes_and_credentials_pass() {
        let none = HeaderMap::new();
        assert_eq!(allow_reason(&Method::POST, "/x", &none, &[]), Some(Allow::Method));
        assert_eq!(allow_reason(&Method::OPTIONS, "/x", &none, &[]), Some(Allow::Method));
        assert_eq!(allow_reason(&Method::GET, "/x", &none, &[]), None);
        assert_eq!(allow_reason(&Method::HEAD, "/x", &none, &[]), None);
        for hdrs in [
            h(&[("authorization", "Bearer c0k_live_abc")]),
            h(&[("authorization", "Basic dXNlcjpwYXNz")]),
            h(&[("x-api-key", "k")]),
            h(&[("cookie", "session=1")]),
            h(&[("x-hub-signature-256", "sha256=ab")]),
            h(&[("mcp-session-id", "1")]),
        ] {
            assert_eq!(allow_reason(&Method::GET, "/x", &hdrs, &[]), Some(Allow::Credential));
        }
        // a crawl pass is not an app credential: the gate reads it itself
        assert_eq!(allow_reason(&Method::GET, "/x", &h(&[("authorization", "Bearer cp_abc.def")]), &[]), None);
        assert_eq!(allow_reason(&Method::GET, "/x", &h(&[("x-crawl-pass", "cp_abc.def")]), &[]), None);
    }

    #[test]
    fn buckets_fit_crawlproof() {
        assert_eq!(bucket_for("GPTBot"), "bot:gptbot");
        assert_eq!(bucket_for("meta-externalagent"), "bot:meta_externalagent");
        assert_eq!(bucket_for("Applebot-Extended"), "bot:applebot_extended");
        assert_eq!(bucket_for(""), "bot:other");
        assert!(bucket_for(&"x".repeat(90)).len() <= 44);
    }

    #[test]
    fn counts_per_app_and_per_bot_and_report_rows() {
        let s = Stats::default();
        s.record("a/abc", "ghost.writer.pit.world", "/post/1?x=1", "GPTBot", Outcome::Challenged);
        s.record("a/abc", "ghost.writer.pit.world", "/post/1", "GPTBot", Outcome::Challenged);
        s.record("a/abc", "ghost.writer.pit.world", "/robots.txt", "GPTBot", Outcome::Allowed);
        s.record("a/def", "gateway.c0mpute.com", "/a/def/", "ClaudeBot", Outcome::Paid);
        let snap = s.snapshot();
        assert_eq!(snap["totals"]["challenged"], 2);
        assert_eq!(snap["totals"]["allowed"], 1);
        assert_eq!(snap["totals"]["paid"], 1);
        assert_eq!(snap["by_app"]["a/abc"]["challenged"], 2);
        assert_eq!(snap["by_bot"]["ClaudeBot"]["paid"], 1);
        let drained = s.drain();
        let gw = &drained["ghost.writer.pit.world"];
        assert!(gw.contains(&("bot:gptbot".into(), "/post/1".into(), 2)));
        assert!(gw.contains(&("x402:offer".into(), "/post/1".into(), 2)));
        assert!(gw.contains(&("bot:allowed".into(), "/robots.txt".into(), 1)));
        assert!(drained["gateway.c0mpute.com"].contains(&("bot:paid".into(), "/a/def/".into(), 1)));
        assert!(s.drain().is_empty(), "a flush empties the queue");
        // totals survive the flush
        assert_eq!(s.snapshot()["totals"]["challenged"], 2);
        let body = report_body("x.example", &[("bot:gptbot".into(), "/p".into(), 3)]);
        assert_eq!(body["site"], "x.example");
        assert_eq!(body["hits"][0]["count"], 3);
    }
}
