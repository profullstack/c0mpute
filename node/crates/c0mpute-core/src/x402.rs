//! Charge bots for what this gateway serves (`x402` plugin).
//!
//! Off by default. An operator who turns it on sells day passes to declared
//! bulk crawlers (AI training crawlers such as GPTBot, ClaudeBot, CCBot and
//! Bytespider, and SEO resale crawlers such as AhrefsBot and SemrushBot) that
//! fetch through this gateway: hosted sites (`/s/<site>/...`), apps
//! (`/a/<app>/...`, on unless `gate_apps = false`), custom domains, and
//! optionally `/storage/v1` reads. Who pays and who never does is in
//! `botgate.rs`; an operator can exempt one app with `exclude_apps`. The crawler gets HTTP 402 with an x402 v2
//! offer, pays USDC through CoinPay (the operator's own CoinPay key, money
//! straight to the operator's `pay_to` wallet), and gets back a signed pass
//! (`x-crawl-pass` header or `Authorization: Bearer`) good for the days it
//! paid for. People, retrieval agents (ChatGPT-User, Claude-User,
//! PerplexityBot, ...) and the network's own traffic are never charged.
//!
//! The protocol is the `x402-gateway` crate (profullstack/x402-ports, a port
//! of `@profullstack/x402-gateway`), so a c0mpute gateway answers exactly
//! like every Profullstack site and `x402 pay <url>` works against it.
//!
//! ```toml
//! [x402]
//! enabled = true
//! # pay_to: optional. Empty = read from your CoinPay account (the key's
//! # business USDC wallet, GET /api/x402/pay-to, refreshed hourly).
//! api_key_env = "C0MPUTE_X402_COINPAY_KEY"  # env var holding a CoinPay key (x402 scope) gitleaks:allow
//! price_cents = 200                     # per day
//! ```
//!
//! A pass is signed with a secret kept in `<data_dir>/x402/secret`, so it is
//! good at the gateway that sold it, across restarts. Sales are appended to
//! `<data_dir>/x402/sales.jsonl`; the money itself is in your CoinPay account.

use std::{
    io::Write,
    net::{IpAddr, SocketAddr},
    path::{Path, PathBuf},
    sync::{Arc, RwLock},
};

use axum::{
    body::Body,
    extract::{ConnectInfo, Request, State},
    http::{HeaderMap, HeaderValue, Method},
    middleware::Next,
    response::{IntoResponse, Response},
};
use base64::Engine as _;

use crate::botgate::{self, Agents, Outcome, Scope, Stats};
use crate::threatcrush::Net;
use serde::{Deserialize, Serialize};
use tracing::{info, warn};
use x402_gateway::{Gateway, Options, Sale, Transport};

/// `[x402]` in config.toml.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct X402Config {
    /// Charge training crawlers for what this gateway serves. Default false.
    #[serde(default)]
    pub enabled: bool,
    /// Override the receiving EVM address. Empty (default): the wallet comes
    /// from the CoinPay account the key belongs to, re-read every hour.
    #[serde(default)]
    pub pay_to: String,
    /// Environment variable holding a CoinPay API key that may verify and
    /// settle x402 payments. The key never goes in config.toml.
    #[serde(default = "default_key_env")]
    pub api_key_env: String,
    #[serde(default = "default_coinpay_url")]
    pub coinpay_url: String,
    /// Price of one day, in cents.
    #[serde(default = "default_price_cents")]
    pub price_cents: f64,
    #[serde(default = "default_pass_minutes")]
    pub pass_minutes: i64,
    /// Most days one payment can buy.
    #[serde(default = "default_max_days")]
    pub max_days: i64,
    /// Where the sale (offer, sales page, pass) answers. Namespaced so it
    /// never shadows a path on a hosted site's custom domain.
    #[serde(default = "default_path")]
    pub path: String,
    /// The public origin crawlers are told to buy at. Default
    /// `[gateway] announce`, else `http://<bind>`.
    #[serde(default)]
    pub site_url: Option<String>,
    /// Also charge browsers that send no Sec-Fetch headers (scrapers posing
    /// as Chrome). Off by default: it catches real but unusual clients too.
    #[serde(default)]
    pub charge_spoofed_browsers: bool,
    /// Also gate `/storage/v1` object reads, not only hosted sites.
    #[serde(default)]
    pub gate_storage: bool,
    /// Site ids this gateway never charges for (`/s/<id>/`).
    #[serde(default)]
    pub exclude_sites: Vec<String>,
    /// Hosts (custom domains) this gateway never charges for.
    #[serde(default)]
    pub exclude_hosts: Vec<String>,
    /// Where a crawler operator asks to be allowlisted: a URL or mailto:,
    /// linked from the sales page and named in every 402.
    #[serde(default)]
    pub contact: String,
    /// Charge for apps (`/a/<app>/...`) as well as hosted sites. Default
    /// true: every app this gateway fronts is covered unless excluded.
    #[serde(default = "default_true")]
    pub gate_apps: bool,
    /// Apps this gateway never charges for: app ids, or the public hosts
    /// they answer on. The per-app override.
    #[serde(default)]
    pub exclude_apps: Vec<String>,
    /// When not empty, charge for these apps only (ids or hosts). For
    /// rolling the gate out one app at a time; sites are not affected.
    #[serde(default)]
    pub only_apps: Vec<String>,
    /// Also charge browsers that say they are headless (HeadlessChrome,
    /// Lightpanda, PhantomJS). Off by default: renderers, link checkers and
    /// rented browsers are headless too.
    #[serde(default)]
    pub charge_headless: bool,
    /// More user-agent tokens to charge (substring, case-insensitive). A
    /// named search or link-preview fetcher is never caught by these.
    #[serde(default)]
    pub extra_paid_agents: Vec<String>,
    /// More user-agent tokens that `extra_paid_agents` and `charge_headless`
    /// never catch.
    #[serde(default)]
    pub extra_free_agents: Vec<String>,
    /// More paths (inside an app or site) that are never charged. Exact,
    /// or a prefix when it ends in `/`.
    #[serde(default)]
    pub extra_open_paths: Vec<String>,
    /// Direct callers on these networks are never charged (the operator's
    /// own services; a request a proxy passed on never counts as one).
    /// Default: loopback, private ranges and 100.64.0.0/10.
    #[serde(default = "botgate::default_exempt_cidrs")]
    pub exempt_cidrs: Vec<String>,
    /// Send per-app, per-bot counts (challenged, paid, allowed) to CrawlProof
    /// once a minute. Counts only: no addresses, no user agents.
    #[serde(default = "default_true")]
    pub report: bool,
    #[serde(default = "default_report_url")]
    pub report_url: String,
    /// The CrawlProof site that requests on the gateway's own host are filed
    /// under. Default: the host of `site_url`.
    #[serde(default)]
    pub report_site: Option<String>,
}

fn default_true() -> bool {
    true
}
fn default_report_url() -> String {
    "https://crawlproof.com/api/tracker/v1/bot-hits".into()
}

fn default_key_env() -> String {
    "C0MPUTE_X402_COINPAY_KEY".into()
}
fn default_coinpay_url() -> String {
    "https://coinpayportal.com".into()
}
/// Two dollars a day: twice what a day of a crawler's reads costs to serve.
fn default_price_cents() -> f64 {
    200.0
}
fn default_pass_minutes() -> i64 {
    1440
}
fn default_max_days() -> i64 {
    30
}
fn default_path() -> String {
    "/_x402/crawl".into()
}

impl Default for X402Config {
    fn default() -> Self {
        Self {
            enabled: false,
            pay_to: String::new(),
            api_key_env: default_key_env(),
            coinpay_url: default_coinpay_url(),
            price_cents: default_price_cents(),
            pass_minutes: default_pass_minutes(),
            max_days: default_max_days(),
            path: default_path(),
            site_url: None,
            charge_spoofed_browsers: false,
            gate_storage: false,
            exclude_sites: Vec::new(),
            exclude_hosts: Vec::new(),
            contact: String::new(),
            gate_apps: true,
            exclude_apps: Vec::new(),
            only_apps: Vec::new(),
            charge_headless: false,
            extra_paid_agents: Vec::new(),
            extra_free_agents: Vec::new(),
            extra_open_paths: Vec::new(),
            exempt_cidrs: botgate::default_exempt_cidrs(),
            report: true,
            report_url: default_report_url(),
            report_site: None,
        }
    }
}

/// The part of `[x402]` that is re-read from config.toml while the node
/// runs (every `POLICY_RELOAD`), so an operator can exempt an app, widen a
/// rollout or stop charging apps without restarting the gateway.
struct Policy {
    gate_apps: bool,
    only_apps: Vec<String>,
    exclude_apps: Vec<String>,
    exclude_sites: Vec<String>,
    exclude_hosts: Vec<String>,
    extra_open_paths: Vec<String>,
    exempt: Vec<Net>,
    contact: String,
}

fn lower(list: &[String]) -> Vec<String> {
    list.iter().map(|s| s.trim().to_ascii_lowercase()).filter(|s| !s.is_empty()).collect()
}

impl Policy {
    fn from(x: &X402Config) -> Policy {
        Policy {
            gate_apps: x.gate_apps,
            only_apps: lower(&x.only_apps),
            exclude_apps: lower(&x.exclude_apps),
            exclude_sites: x.exclude_sites.clone(),
            exclude_hosts: lower(&x.exclude_hosts),
            extra_open_paths: x.extra_open_paths.clone(),
            exempt: crate::threatcrush::compile(&x.exempt_cidrs),
            contact: x.contact.trim().to_string(),
        }
    }

    /// Whether this operator charges for the thing the request is for.
    fn charges(&self, scope: &Scope, host: &str) -> bool {
        let named = |list: &[String], id: &str| {
            list.iter().any(|x| x == id || (!host.is_empty() && x == host))
        };
        if !host.is_empty() && self.exclude_hosts.iter().any(|x| x == host) {
            return false;
        }
        match scope {
            Scope::App(id) => {
                let id = id.to_ascii_lowercase();
                self.gate_apps
                    && (self.only_apps.is_empty() || named(&self.only_apps, &id))
                    && !named(&self.exclude_apps, &id)
            }
            Scope::Site(id) => !self.exclude_sites.iter().any(|x| x == id),
            Scope::Host => !named(&self.exclude_apps, host),
        }
    }
}

fn agents_from(x: &X402Config) -> Agents {
    Agents {
        charge_headless: x.charge_headless,
        extra_paid: x.extra_paid_agents.clone(),
        extra_free: x.extra_free_agents.clone(),
    }
}

/// How often the policy is re-read from config.toml.
const POLICY_RELOAD: std::time::Duration = std::time::Duration::from_secs(30);


/// Paths the gate never charges on: the network's own hosting API (edges and
/// other gateways read chunks through it) and the private loader (ciphertext
/// only). The gate is layered only on the hosting and storage routers, so the
/// node's other APIs never reach it.
const OPEN_PATHS: &[&str] = &["/healthz", "/hosting/v1/", "/p/", "/apps/v1/"];

/// The gate in front of hosted files.
///
/// The x402 `Gateway` is built once the wallet is known. With `pay_to` in
/// config that is at once; without it, the node asks CoinPay
/// (`GET /api/x402/pay-to`, the key's own business wallets) in the
/// background and refreshes hourly, so changing the receiving wallet in the
/// CoinPay account reaches every node. Until it is known, nothing is charged.
pub struct HostingGate {
    gw: std::sync::RwLock<Option<Arc<Gateway>>>,
    policy: RwLock<Arc<Policy>>,
    /// Shared with the x402 gateway's own "who pays" predicate.
    agents: Arc<RwLock<Agents>>,
    pub stats: Stats,
    /// The gateway's own public host, and where its counts are filed.
    own_host: RwLock<String>,
    report_site: Option<String>,
    pub gate_storage: bool,
    pub path: String,
}

/// Everything needed to (re)build the x402 gateway for a given wallet.
#[derive(Clone)]
struct GateParts {
    x: X402Config,
    key: String,
    secret: String,
    site_url: String,
    sales: PathBuf,
    agents: Arc<RwLock<Agents>>,
    stats: Stats,
    report_site: String,
}

impl GateParts {
    fn build(&self, pay_to: &str) -> Option<Gateway> {
        let sales = self.sales.clone();
        let agents = self.agents.clone();
        let sale_agents = self.agents.clone();
        let stats = self.stats.clone();
        let report_site = self.report_site.clone();
        let opts = Options {
            site_url: self.site_url.clone(),
            site_name: Some(format!("c0mpute gateway {}", host_of(&self.site_url))),
            coinpay_api_key: self.key.clone(),
            coinpay_base_url: self.x.coinpay_url.clone(),
            pay_to: pay_to.to_string(),
            price_cents: self.x.price_cents,
            pass_minutes: self.x.pass_minutes,
            max_days: self.x.max_days,
            path: self.x.path.clone(),
            open_paths: open_paths(self.x.gate_storage),
            charge_spoofed_browsers: self.x.charge_spoofed_browsers,
            secret: self.secret.clone(),
            contact: self.x.contact.clone(),
            is_paid_agent: Some(Arc::new(move |ua: &str| {
                agents.read().map(|a| a.is_paid(ua)).unwrap_or(false)
            })),
            on_sale: Some(Arc::new(move |s: Sale| {
                let token = sale_agents
                    .read()
                    .ok()
                    .and_then(|a| a.paid_token(&s.user_agent))
                    .unwrap_or_else(|| "other".into());
                stats.record("sales", &report_site, "/", &token, Outcome::Settled);
                record_sale(&sales, &s)
            })),
            transport: Some(Box::new(ReqwestTransport::new())),
            ..Options::default()
        };
        match Gateway::new(opts) {
            Ok(g) => Some(g),
            Err(e) => {
                warn!(err = %e, "x402: gateway config rejected");
                None
            }
        }
    }
}

/// How often the wallet is re-read from CoinPay, and the retry after a miss.
const PAY_TO_REFRESH: std::time::Duration = std::time::Duration::from_secs(3600);
const PAY_TO_RETRY: std::time::Duration = std::time::Duration::from_secs(60);

impl HostingGate {
    /// Build the gate from config, or None when it is off or has no CoinPay
    /// key (logged: a gate that cannot settle would only annoy).
    pub fn from_config(cfg: &crate::config::Config) -> Option<Arc<HostingGate>> {
        let x = &cfg.x402;
        if !x.enabled {
            return None;
        }
        if cfg.private.enabled {
            warn!("x402: private mode serves nothing public; gate off");
            return None;
        }
        let key = std::env::var(&x.api_key_env).unwrap_or_default().trim().to_string();
        if key.is_empty() {
            warn!(env = %x.api_key_env, "x402: enabled but the CoinPay key is missing; gate off");
            return None;
        }
        let dir = crate::config::data_dir()
            .unwrap_or_else(|| PathBuf::from("."))
            .join("x402");
        let secret = match load_or_create_secret(&dir) {
            Ok(s) => s,
            Err(e) => {
                warn!(err = %e, "x402: cannot keep a pass secret; gate off");
                return None;
            }
        };
        let site_url = x
            .site_url
            .clone()
            .or_else(|| cfg.gateway.announce.clone())
            .unwrap_or_else(|| format!("http://{}", cfg.gateway.bind));
        let gate = Arc::new(HostingGate::empty(x));
        let report_site = x
            .report_site
            .clone()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| host_only(host_of(&site_url)));
        *gate.own_host.write().unwrap_or_else(|p| p.into_inner()) = host_only(host_of(&site_url));
        let parts = GateParts {
            x: x.clone(),
            key,
            secret,
            site_url,
            sales: dir.join("sales.jsonl"),
            agents: gate.agents.clone(),
            stats: gate.stats.clone(),
            report_site,
        };
        if let Ok(rt) = tokio::runtime::Handle::try_current() {
            // The allowlists follow config.toml without a restart.
            let g = gate.clone();
            rt.spawn(async move { g.follow_config(crate::config::default_config_path()).await });
            if x.report && !x.report_url.trim().is_empty() {
                rt.spawn(botgate::report_loop(gate.stats.clone(), x.report_url.trim().to_string()));
            }
        }
        let fixed = x.pay_to.trim().to_string();
        if !fixed.is_empty() {
            gate.install(&parts, &fixed, "config");
        } else if let Ok(rt) = tokio::runtime::Handle::try_current() {
            // Never await CoinPay in boot: fetch in the background.
            let g = gate.clone();
            rt.spawn(async move { g.follow_coinpay(parts).await });
        } else {
            warn!("x402: no pay_to and no runtime to ask CoinPay; gate off");
            return None;
        }
        Some(gate)
    }

    fn empty(x: &X402Config) -> HostingGate {
        HostingGate {
            gw: std::sync::RwLock::new(None),
            policy: RwLock::new(Arc::new(Policy::from(x))),
            agents: Arc::new(RwLock::new(agents_from(x))),
            stats: Stats::default(),
            own_host: RwLock::new(String::new()),
            report_site: x.report_site.clone().filter(|s| !s.trim().is_empty()),
            gate_storage: x.gate_storage,
            path: x.path.clone(),
        }
    }

    fn policy(&self) -> Arc<Policy> {
        self.policy.read().unwrap_or_else(|p| p.into_inner()).clone()
    }

    /// Take the reloadable part of a newer `[x402]`.
    pub fn apply(&self, x: &X402Config) {
        *self.policy.write().unwrap_or_else(|p| p.into_inner()) = Arc::new(Policy::from(x));
        *self.agents.write().unwrap_or_else(|p| p.into_inner()) = agents_from(x);
    }

    /// Re-read `[x402]` from config.toml. A file that is missing or does not
    /// parse changes nothing: the last good policy stays.
    async fn follow_config(self: Arc<Self>, path: PathBuf) {
        let mut seen: Option<std::time::SystemTime> = std::fs::metadata(&path).and_then(|m| m.modified()).ok();
        loop {
            tokio::time::sleep(POLICY_RELOAD).await;
            let now = std::fs::metadata(&path).and_then(|m| m.modified()).ok();
            if now.is_none() || now == seen {
                continue;
            }
            match crate::config::Config::load_raw(&path) {
                Ok(cfg) => {
                    self.apply(&cfg.x402);
                    seen = now;
                    info!(
                        gate_apps = cfg.x402.gate_apps,
                        only_apps = cfg.x402.only_apps.len(),
                        exclude_apps = cfg.x402.exclude_apps.len(),
                        "x402: policy reloaded from config"
                    );
                }
                Err(e) => warn!(err = %e, "x402: config did not parse; keeping the current policy"),
            }
        }
    }

    /// The gate with a ready gateway (tests, fixed wallets).
    pub fn with_gateway(x: &X402Config, gw: Gateway) -> HostingGate {
        let g = HostingGate::empty(x);
        *g.gw.write().unwrap_or_else(|p| p.into_inner()) = Some(Arc::new(gw));
        g
    }

    fn current(&self) -> Option<Arc<Gateway>> {
        self.gw.read().unwrap_or_else(|p| p.into_inner()).clone()
    }

    fn install(&self, parts: &GateParts, pay_to: &str, source: &str) {
        if let Some(gw) = parts.build(pay_to) {
            *self.gw.write().unwrap_or_else(|p| p.into_inner()) = Some(Arc::new(gw));
            info!(
                site_url = %parts.site_url,
                pay_to = %pay_to,
                source,
                price_cents = parts.x.price_cents,
                storage = parts.x.gate_storage,
                apps = parts.x.gate_apps,
                "x402: charging training crawlers for hosted files"
            );
        }
    }

    /// Keep the wallet in step with the CoinPay account.
    async fn follow_coinpay(self: Arc<Self>, parts: GateParts) {
        let mut current = String::new();
        loop {
            let wait = match fetch_pay_to(&parts.x.coinpay_url, &parts.key).await {
                Ok(addr) => {
                    if addr != current {
                        self.install(&parts, &addr, "coinpay");
                        current = addr;
                    }
                    PAY_TO_REFRESH
                }
                Err(e) => {
                    warn!(err = %e, "x402: could not read the wallet from CoinPay; retrying");
                    if current.is_empty() { PAY_TO_RETRY } else { PAY_TO_REFRESH }
                }
            };
            tokio::time::sleep(wait).await;
        }
    }

    /// The gate on parts, for a GET from an unknown peer. None = carry on.
    pub fn check(&self, path: &str, query: Option<&str>, h: &HeaderMap) -> Option<Response<String>> {
        self.check_request(&Method::GET, path, query, h, None)
    }

    /// The gate. None = carry on to the file or the app.
    ///
    /// Order: no wallet yet, the sales path, the network's own paths, then
    /// the cheapest test first: a user agent that is not a declared crawler
    /// is served without another look (people, our own services, search and
    /// link-preview fetchers). Only a declared crawler reaches the
    /// allowlists, the pass check and the 402.
    pub fn check_request(
        &self,
        method: &Method,
        path: &str,
        query: Option<&str>,
        h: &HeaderMap,
        peer: Option<IpAddr>,
    ) -> Option<Response<String>> {
        let gw = self.current()?;
        let path = if path.is_empty() { "/" } else { path };
        if path == self.path {
            return gw.handle_parts(path, query, h).map(|r| self.decorate(r));
        }
        if OPEN_PATHS.iter().any(|p| if p.ends_with('/') { path.starts_with(p) } else { path == *p })
            || (!self.gate_storage && path.starts_with("/storage/"))
        {
            return None;
        }
        let ua = h.get("user-agent").and_then(|v| v.to_str().ok()).unwrap_or("");
        let token = self.agents.read().ok().and_then(|a| a.paid_token(ua));
        let spoofed = token.is_none() && gw.options().charge_spoofed_browsers && x402_gateway::is_spoofed_browser(h);
        if token.is_none() && !spoofed {
            return None;
        }
        let token = token.unwrap_or_else(|| "spoofed_browser".into());
        let policy = self.policy();
        let (scope, inner) = botgate::scope_of(path);
        let host = public_host(h);
        if !policy.charges(&scope, &host) {
            return None;
        }
        let own = self.own_host.read().map(|o| o.clone()).unwrap_or_default();
        let named = !host.is_empty() && host != own && !is_address(&host);
        let label = match &scope {
            Scope::App(id) => format!("a/{id}"),
            Scope::Site(id) => format!("s/{id}"),
            Scope::Host => if named { host.clone() } else { "gateway".into() },
        };
        // CrawlProof files every request under the gateway's own site with
        // the full /a/<id>/... path (one place that has every app), and a
        // request that came in on a public name under that name too, with
        // the path people see (a site CrawlProof does not track is dropped
        // there).
        let gateway_site = self
            .report_site
            .clone()
            .unwrap_or_else(|| if own.is_empty() { host.clone() } else { own.clone() });
        let count = |o: Outcome| {
            self.stats.record(&label, &gateway_site, path, &token, o);
            if named && host != gateway_site {
                self.stats.file(&host, inner, &token, o);
            }
        };

        if h.contains_key("x-payment") {
            count(Outcome::Attempt);
            return gw.handle_parts(path, query, h).map(|r| self.decorate(r));
        }
        let from_own_network = is_direct_from(peer, h, &policy.exempt);
        if from_own_network || botgate::allow_reason(method, inner, h, &policy.extra_open_paths).is_some() {
            count(Outcome::Allowed);
            return None;
        }
        match gw.handle_parts(path, query, h) {
            Some(r) if r.status() == 402 => {
                count(Outcome::Challenged);
                Some(self.decorate(r))
            }
            Some(r) => Some(r),
            None => {
                // A declared crawler on a charged path that the gateway let
                // through: it holds a valid pass.
                count(Outcome::Paid);
                None
            }
        }
    }

    /// Make a 402 say everything a crawler operator needs: the x402
    /// `PAYMENT-REQUIRED` header (the offer, base64 JSON), and in the JSON
    /// body how to pay and how to ask for an allowlist entry.
    fn decorate(&self, mut r: Response<String>) -> Response<String> {
        if r.status() != 402 {
            return r;
        }
        let is_json = r
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .map(|c| c.contains("json"))
            .unwrap_or(false);
        let contact = self.policy().contact.clone();
        let ask = if contact.is_empty() {
            "To be allowlisted instead, contact the operator of this gateway.".to_string()
        } else {
            format!("To be allowlisted instead, ask at {contact}.")
        };
        if is_json {
            if let Ok(mut v) = serde_json::from_str::<serde_json::Value>(r.body()) {
                let buy = v["pass"]["buy"].as_str().unwrap_or("").to_string();
                let price = v["pass"]["price"].as_str().unwrap_or("").to_string();
                let header = v["pass"]["header"].as_str().unwrap_or("x-crawl-pass").to_string();
                let how = format!(
                    "Automated crawlers pay {price} per day here. Pay with any x402 client (for example `x402 pay {buy}`): retry with an X-PAYMENT proof for one of `accepts`, then send the pass you get back as `{header}: <pass>` on every request until it expires."
                );
                if let Some(o) = v.as_object_mut() {
                    // Keep a settlement failure's own reason; replace only
                    // the bare "payment required" line.
                    if o.get("error").and_then(|e| e.as_str()).map(|e| e.starts_with("Payment required")).unwrap_or(true) {
                        o.insert("error".into(), format!("Payment required for automated crawlers: {price} per day. Read {buy} for how. {ask}").into());
                    }
                    o.insert("how_to_pay".into(), how.into());
                    o.insert("allowlist".into(), ask.clone().into());
                }
                let required = serde_json::json!({
                    "x402Version": v["x402Version"],
                    "error": v["error"],
                    "resource": { "url": buy, "description": v["accepts"][0]["description"], "mimeType": "application/json" },
                    "accepts": v["accepts"],
                });
                let encoded = base64::engine::general_purpose::STANDARD.encode(required.to_string());
                if let Ok(hv) = HeaderValue::from_str(&encoded) {
                    r.headers_mut().insert("payment-required", hv);
                }
                if let Ok(body) = serde_json::to_string_pretty(&v) {
                    *r.body_mut() = body;
                    r.headers_mut().remove("content-length");
                }
            }
        }
        r
    }

    fn needs_io(&self, h: &HeaderMap) -> bool {
        self.current().map(|g| g.needs_io(h)).unwrap_or(false)
    }
}

/// `GET <coinpay>/api/x402/pay-to`: the key's own business USDC wallet.
async fn fetch_pay_to(coinpay_url: &str, key: &str) -> Result<String, String> {
    let url = format!("{}/api/x402/pay-to", coinpay_url.trim_end_matches('/'));
    let resp = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(20))
        .user_agent(concat!("c0mpute/", env!("CARGO_PKG_VERSION"), " x402"))
        .build()
        .map_err(|e| e.to_string())?
        .get(&url)
        .header("x-api-key", key)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let status = resp.status();
    let body: serde_json::Value = resp.json().await.map_err(|e| e.to_string())?;
    if !status.is_success() {
        return Err(format!(
            "{status}: {}",
            body.get("error").and_then(|v| v.as_str()).unwrap_or("")
        ));
    }
    pay_to_from(&body).ok_or_else(|| "no USDC wallet on the CoinPay business".into())
}

/// The address out of a pay-to answer; an EVM address only.
fn pay_to_from(body: &serde_json::Value) -> Option<String> {
    let a = body.get("pay_to")?.as_str()?.trim();
    (a.len() == 42 && a.starts_with("0x") && a[2..].bytes().all(|b| b.is_ascii_hexdigit()))
        .then(|| a.to_string())
}

fn open_paths(gate_storage: bool) -> Vec<String> {
    let mut v: Vec<String> = OPEN_PATHS.iter().map(|s| s.to_string()).collect();
    if !gate_storage {
        v.push("/storage/".into());
    }
    v
}

fn host_of(url: &str) -> &str {
    url.split("//").nth(1).unwrap_or(url).split('/').next().unwrap_or(url)
}

fn host_only(host: &str) -> String {
    let h = host.trim().to_ascii_lowercase();
    match h.strip_prefix('[') {
        Some(rest) => rest.split(']').next().unwrap_or("").to_string(),
        None => h.split(':').next().unwrap_or("").to_string(),
    }
}

/// The public name the request came in on: the edge's `X-Forwarded-Host`
/// when there is one (it sends the gateway its own address as Host), else
/// Host. Used to name the app in counts and to match `exclude_hosts`.
fn public_host(h: &HeaderMap) -> String {
    let get = |n: &str| h.get(n).and_then(|v| v.to_str().ok()).map(|v| v.split(',').next().unwrap_or("").trim());
    let raw = get("x-forwarded-host").filter(|v| !v.is_empty()).or_else(|| get("host")).unwrap_or("");
    host_only(raw)
}

fn is_address(host: &str) -> bool {
    host == "localhost" || host.parse::<IpAddr>().is_ok()
}

/// Headers a proxy adds when it passes on someone else's request.
const FORWARDING_HEADERS: &[&str] = &["x-forwarded-for", "x-real-ip", "forwarded", "x-forwarded-host"];

/// Whether this is a direct call from the operator's own networks: the TCP
/// peer is on one of them and no proxy passed the request on.
///
/// A request that came through a proxy (nginx, Caddy, the Moshpit edge, the
/// pit.world relay) is a stranger's, whatever address it claims: not every
/// hop overwrites `X-Real-IP` / `X-Forwarded-For`, so a crawler can send
/// `X-Real-IP: 127.0.0.1` and have it carried through. Our own services that
/// go through a public name leave from a public address, which was never
/// exempt, so nothing of ours depends on a forwarded address.
fn is_direct_from(peer: Option<IpAddr>, h: &HeaderMap, own: &[Net]) -> bool {
    let Some(peer) = peer.map(|p| p.to_canonical()) else { return false };
    own.iter().any(|n| n.contains(peer)) && !FORWARDING_HEADERS.iter().any(|n| h.contains_key(*n))
}

/// axum middleware: `router.layer(from_fn_with_state(gate, x402::gate))`.
pub async fn gate(State(g): State<Arc<HostingGate>>, req: Request, next: Next) -> Response {
    let (mut parts, body) = req.into_parts();
    let path = parts.uri.path().to_string();
    let query = parts.uri.query().map(String::from);
    let method = parts.method.clone();
    let peer = parts.extensions.get::<ConnectInfo<SocketAddr>>().map(|c| c.0.ip());
    // x402 names the proof header PAYMENT-SIGNATURE; older clients send X-PAYMENT.
    if !parts.headers.contains_key("x-payment") {
        if let Some(v) = parts.headers.get("payment-signature").cloned() {
            parts.headers.insert("x-payment", v);
        }
    }
    let answer = if g.needs_io(&parts.headers) {
        // A payment proof: CoinPay verify + settle is blocking I/O.
        let g2 = g.clone();
        let headers = parts.headers.clone();
        tokio::task::spawn_blocking(move || g2.check_request(&method, &path, query.as_deref(), &headers, peer))
            .await
            .unwrap_or(None)
    } else {
        g.check_request(&method, &path, query.as_deref(), &parts.headers, peer)
    };
    match answer {
        Some(r) => r.map(Body::from).into_response(),
        None => next.run(Request::from_parts(parts, body)).await,
    }
}

/// The sales path as its own route, so it answers on every host this gateway
/// serves even where no gated router would see it.
pub fn sales_router(g: Arc<HostingGate>) -> axum::Router {
    let path = g.path.clone();
    axum::Router::new()
        .route(&path, axum::routing::any(sell))
        .route(&format!("{}/stats", path.trim_end_matches('/')), axum::routing::get(stats))
        .with_state(g)
}

/// `GET <sales path>/stats`: bot requests challenged, served on a pass and
/// served on an allowlist rule since this gateway started, per app and per
/// bot. Counts only.
async fn stats(State(g): State<Arc<HostingGate>>) -> Response {
    let mut v = g.stats.snapshot();
    if let Some(o) = v.as_object_mut() {
        let p = g.policy();
        o.insert("gate_apps".into(), p.gate_apps.into());
        o.insert("only_apps".into(), p.only_apps.clone().into());
        o.insert("exclude_apps".into(), p.exclude_apps.clone().into());
        o.insert("ready".into(), g.current().is_some().into());
    }
    (
        [(axum::http::header::CACHE_CONTROL, "no-store")],
        axum::Json(v),
    )
        .into_response()
}

async fn sell(State(g): State<Arc<HostingGate>>, req: Request) -> Response {
    let (parts, _) = req.into_parts();
    let path = parts.uri.path().to_string();
    let query = parts.uri.query().map(String::from);
    let mut headers = parts.headers;
    if !headers.contains_key("x-payment") {
        if let Some(v) = headers.get("payment-signature").cloned() {
            headers.insert("x-payment", v);
        }
    }
    let g2 = g.clone();
    let r = tokio::task::spawn_blocking(move || g2.check(&path, query.as_deref(), &headers))
        .await
        .ok()
        .flatten();
    match r {
        Some(r) => r.map(Body::from).into_response(),
        None => (axum::http::StatusCode::NOT_FOUND, "not found").into_response(),
    }
}

/// CoinPay over the node's own HTTP stack. Called from a blocking thread
/// (spawn_blocking), so it can wait on the runtime it came from.
struct ReqwestTransport {
    client: reqwest::Client,
    rt: Option<tokio::runtime::Handle>,
}

impl ReqwestTransport {
    fn new() -> Self {
        Self {
            client: reqwest::Client::builder()
                .timeout(std::time::Duration::from_secs(20))
                .user_agent(concat!("c0mpute/", env!("CARGO_PKG_VERSION"), " x402"))
                .build()
                .unwrap_or_default(),
            rt: tokio::runtime::Handle::try_current().ok(),
        }
    }
}

impl Transport for ReqwestTransport {
    fn post(&self, url: &str, api_key: &str, body: &str) -> (u16, String) {
        let Some(rt) = self.rt.clone().or_else(|| tokio::runtime::Handle::try_current().ok()) else {
            return (0, String::new());
        };
        let req = self
            .client
            .post(url)
            .header("content-type", "application/json")
            .header("x-api-key", api_key)
            .body(body.to_string());
        rt.block_on(async move {
            match req.send().await {
                Ok(r) => {
                    let code = r.status().as_u16();
                    (code, r.text().await.unwrap_or_default())
                }
                Err(_) => (0, String::new()),
            }
        })
    }
}

/// A 32-byte random secret, hex, created once with mode 0600.
fn load_or_create_secret(dir: &Path) -> std::io::Result<String> {
    let path = dir.join("secret");
    if let Ok(s) = std::fs::read_to_string(&path) {
        let s = s.trim().to_string();
        if s.len() >= 32 {
            return Ok(s);
        }
    }
    std::fs::create_dir_all(dir)?;
    let mut bytes = [0u8; 32];
    rand::RngCore::fill_bytes(&mut rand::rngs::OsRng, &mut bytes);
    let s = hex::encode(bytes);
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    opts.open(&path)?.write_all(s.as_bytes())?;
    Ok(s)
}

fn record_sale(path: &Path, s: &Sale) {
    let line = serde_json::json!({
        "at": std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0),
        "payer": s.payer,
        "ref": s.r#ref,
        "user_agent": s.user_agent,
        "days": s.days,
        "price_cents": s.price_cents,
        "total_cents": s.total_cents,
        "currency": s.currency,
        "expires_at": s.expires_at,
    });
    info!(
        payer = ?s.payer,
        days = s.days,
        total_cents = s.total_cents,
        ua = %s.user_agent,
        "x402: sold a crawl pass"
    );
    let res = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .and_then(|mut f| writeln!(f, "{line}"));
    if let Err(e) = res {
        warn!(err = %e, "x402: could not record sale");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn gate_with(cfg: X402Config) -> HostingGate {
        let gw = Gateway::new(Options {
            site_url: "http://gw.example:7777".into(),
            coinpay_api_key: "k".into(),
            pay_to: "0x0000000000000000000000000000000000000001".into(),
            path: cfg.path.clone(),
            price_cents: cfg.price_cents,
            open_paths: open_paths(cfg.gate_storage),
            secret: "s".repeat(64),
            ..Options::default()
        })
        .unwrap();
        HostingGate::with_gateway(&cfg, gw)
    }

    /// The gate as `from_config` builds it (our own "who pays" predicate),
    /// with a clock the test moves.
    fn real_gate(cfg: X402Config, now: Arc<std::sync::atomic::AtomicI64>) -> HostingGate {
        let g = HostingGate::empty(&cfg);
        *g.own_host.write().unwrap() = "gw.example".into();
        let agents = g.agents.clone();
        let gw = Gateway::new(Options {
            site_url: "https://gw.example".into(),
            coinpay_api_key: "k".into(),
            pay_to: "0x0000000000000000000000000000000000000001".into(),
            path: cfg.path.clone(),
            price_cents: cfg.price_cents,
            pass_minutes: cfg.pass_minutes,
            open_paths: open_paths(cfg.gate_storage),
            secret: SECRET.into(),
            contact: cfg.contact.clone(),
            is_paid_agent: Some(Arc::new(move |ua: &str| agents.read().unwrap().is_paid(ua))),
            now: Some(Arc::new(move || now.load(std::sync::atomic::Ordering::SeqCst))),
            ..Options::default()
        })
        .unwrap();
        *g.gw.write().unwrap() = Some(Arc::new(gw));
        g
    }

    const SECRET: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    const T0: i64 = 1_800_000_000;
    const APP: &str = "/a/496ccd2e3fdc17667448/post/1";
    const CHROME: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36";
    const DATAFORSEO: &str = "Mozilla/5.0 (compatible; DataForSeoBot/1.0; +https://dataforseo.com/dataforseo-bot)";

    fn clock() -> Arc<std::sync::atomic::AtomicI64> {
        Arc::new(std::sync::atomic::AtomicI64::new(T0))
    }

    fn browser() -> HeaderMap {
        let mut h = ua(CHROME);
        for (k, v) in [
            ("accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"),
            ("accept-language", "en-US,en;q=0.9"),
            ("sec-fetch-mode", "navigate"),
            ("sec-fetch-dest", "document"),
            ("sec-fetch-site", "none"),
            ("upgrade-insecure-requests", "1"),
        ] {
            h.insert(k, v.parse().unwrap());
        }
        h
    }

    #[test]
    fn the_default_price_is_two_dollars_a_day_and_apps_are_on() {
        let c: X402Config = toml::from_str("").unwrap();
        assert_eq!(c.price_cents, 200.0);
        assert_eq!(c.pass_minutes, 1440);
        assert!(c.gate_apps);
        assert!(c.only_apps.is_empty() && c.exclude_apps.is_empty());
        assert!(!c.charge_headless);
        assert!(c.report);
        // an operator's own price still wins
        let c: X402Config = toml::from_str("price_cents = 350").unwrap();
        assert_eq!(c.price_cents, 350.0);
    }

    #[test]
    fn a_browser_is_never_challenged_on_an_app() {
        let g = real_gate(X402Config::default(), clock());
        for p in [APP, "/a/496ccd2e3fdc17667448/", SITE, "/", "/index.html"] {
            assert!(g.check(p, None, &browser()).is_none(), "{p}");
        }
        // nor a bare browser string, nor our own tooling
        for agent in [CHROME, "node", "Bun/1.2.23", "curl/8.18.0", "moshpit-c0mpute-edge probe", "CrawlProof-Uptime/1.0"] {
            assert!(g.check(APP, None, &ua(agent)).is_none(), "{agent}");
        }
        let mut none = HeaderMap::new();
        none.insert("host", "gw.example".parse().unwrap());
        assert!(g.check(APP, None, &none).is_none(), "no user agent");
        assert_eq!(g.stats.snapshot()["totals"], serde_json::json!({}), "people are not counted");
    }

    #[test]
    fn a_scraper_gets_402_with_valid_payment_requirements_on_an_app() {
        let cfg = X402Config { contact: "mailto:hello@c0mpute.com".into(), ..X402Config::default() };
        let g = real_gate(cfg, clock());
        for agent in [GPTBOT, DATAFORSEO] {
            let r = g.check(APP, None, &ua(agent)).expect("gated");
            assert_eq!(r.status(), 402, "{agent}");
            assert_eq!(r.headers()["cache-control"], "no-store");
            let v: serde_json::Value = serde_json::from_str(r.body()).unwrap();
            assert_eq!(v["x402Version"], 2);
            let accepts = v["accepts"].as_array().unwrap();
            assert_eq!(accepts.len(), 3, "Base, Polygon, Ethereum");
            for a in accepts {
                assert_eq!(a["scheme"], "exact");
                assert_eq!(a["amount"], "2000000", "2.00 USDC, 6 decimals");
                assert_eq!(a["payTo"], "0x0000000000000000000000000000000000000001");
                assert!(a["network"].as_str().unwrap().starts_with("eip155:"));
                assert!(a["asset"].as_str().unwrap().starts_with("0x"));
            }
            assert_eq!(v["pass"]["price"], "2.00 USD");
            assert_eq!(v["pass"]["minutes"], 1440);
            assert_eq!(v["pass"]["buy"], "https://gw.example/_x402/crawl");
            let err = v["error"].as_str().unwrap();
            assert!(err.contains("2.00 USD per day") && err.contains("mailto:hello@c0mpute.com"), "{err}");
            assert!(v["how_to_pay"].as_str().unwrap().contains("x-crawl-pass"));
            assert!(v["allowlist"].as_str().unwrap().contains("mailto:hello@c0mpute.com"));
            // the spec header carries the same offer
            let raw = base64::engine::general_purpose::STANDARD
                .decode(r.headers()["payment-required"].as_bytes())
                .unwrap();
            let pr: serde_json::Value = serde_json::from_slice(&raw).unwrap();
            assert_eq!(pr["x402Version"], 2);
            assert_eq!(pr["accepts"], v["accepts"]);
            assert_eq!(pr["resource"]["url"], "https://gw.example/_x402/crawl");
        }
        // a person reading the refusal gets the page, still a 402
        let mut h = ua(GPTBOT);
        h.insert("accept", "text/html".parse().unwrap());
        let r = g.check(APP, None, &h).expect("gated");
        assert_eq!(r.status(), 402);
        assert!(r.headers()["content-type"].to_str().unwrap().contains("text/html"));
        let snap = g.stats.snapshot();
        assert_eq!(snap["totals"]["challenged"], 3);
        assert_eq!(snap["by_app"]["a/496ccd2e3fdc17667448"]["challenged"], 3);
        assert_eq!(snap["by_bot"]["GPTBot"]["challenged"], 2);
        assert_eq!(snap["by_bot"]["DataForSeoBot"]["challenged"], 1);
    }

    #[test]
    fn a_paid_pass_is_honoured_until_it_expires() {
        let now = clock();
        let g = real_gate(X402Config::default(), now.clone());
        let pass = x402_gateway::mint_pass(SECRET, Some("0xnonce"), T0 + 86_400, T0).unwrap();
        let mut h = ua(GPTBOT);
        h.insert("x-crawl-pass", pass.token.parse().unwrap());
        assert!(g.check(APP, None, &h).is_none(), "served on the pass");
        // as a bearer too
        let mut b = ua(GPTBOT);
        b.insert("authorization", format!("Bearer {}", pass.token).parse().unwrap());
        assert!(g.check(APP, None, &b).is_none(), "served on the bearer pass");
        // one second before the day is up
        now.store(T0 + 86_399, std::sync::atomic::Ordering::SeqCst);
        assert!(g.check(APP, None, &h).is_none());
        assert_eq!(g.stats.snapshot()["totals"]["paid"], 3);
        // the day is up
        now.store(T0 + 86_401, std::sync::atomic::Ordering::SeqCst);
        assert_eq!(g.check(APP, None, &h).expect("expired").status(), 402);
        assert_eq!(g.check(APP, None, &b).expect("expired").status(), 402);
        // a pass another gateway's secret signed, or a forged one, buys nothing
        now.store(T0, std::sync::atomic::Ordering::SeqCst);
        let other = x402_gateway::mint_pass(&"f".repeat(64), None, T0 + 86_400, T0).unwrap();
        let mut f = ua(GPTBOT);
        f.insert("x-crawl-pass", other.token.parse().unwrap());
        assert_eq!(g.check(APP, None, &f).expect("forged").status(), 402);
    }

    #[test]
    fn every_allowlist_class_passes_for_a_charged_crawler() {
        let g = real_gate(X402Config::default(), clock());
        let app = "/a/496ccd2e3fdc17667448";
        // paths: health, feeds, robots, sitemaps, .well-known, OAuth
        // callbacks, webhooks, MCP, IndexNow key
        for inner in [
            "/healthz", "/health", "/robots.txt", "/sitemap.xml", "/feed.xml", "/rss", "/blog/atom.xml",
            "/.well-known/security.txt", "/llms.txt", "/auth/coinpay/callback", "/api/v1/oauth/callback",
            "/api/webhooks/coinpay", "/webhook/telnyx", "/mcp", "/api/mcp",
            "/0f3a9c1e7b2d4a6f8c0e1b3d5f7a9c2e.txt",
        ] {
            assert!(g.check(&format!("{app}{inner}"), None, &ua(GPTBOT)).is_none(), "{inner}");
            // and on a custom domain / hosted site
            assert!(g.check(inner, None, &ua(GPTBOT)).is_none(), "host {inner}");
            assert!(g.check(&format!("/s/53021d6e8d5a0e1aac48{inner}"), None, &ua(GPTBOT)).is_none(), "site {inner}");
        }
        // the gateway's own and the network's paths
        for p in ["/healthz", "/hosting/v1/sites", "/p/53021d6e8d5a0e1aac48/", "/apps/v1/apps", "/storage/v1/objects/x"] {
            assert!(g.check(p, None, &ua(GPTBOT)).is_none(), "{p}");
        }
        // writes: webhooks, OAuth token posts, MCP calls, preflight
        for m in [Method::POST, Method::PUT, Method::PATCH, Method::DELETE, Method::OPTIONS] {
            assert!(g.check_request(&m, APP, None, &ua(GPTBOT), None).is_none(), "{m}");
        }
        // credentials: bearer token, API key, session cookie, signed webhook
        for (k, v) in [
            ("authorization", "Bearer c0k_live_abc"),
            ("x-api-key", "k"),
            ("cookie", "session=1"),
            ("x-hub-signature-256", "sha256=ab"),
        ] {
            let mut h = ua(GPTBOT);
            h.insert(k, v.parse().unwrap());
            assert!(g.check(APP, None, &h).is_none(), "{k}");
        }
        // search (Bing, Yandex, IndexNow), retrieval and link previews
        for agent in [
            "Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)",
            "Mozilla/5.0 (compatible; YandexBot/3.0; +http://yandex.com/bots)",
            "IndexNow/1.0",
            "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
            "Mozilla/5.0 (compatible; ChatGPT-User/1.0)",
            "facebookexternalhit/1.1",
            "Twitterbot/1.0",
            "Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)",
            "Mozilla/5.0 (compatible; Discordbot/2.0)",
            "TelegramBot (like TwitterBot)",
            "WhatsApp/2.23.20.0",
            "LinkedInBot/1.0",
        ] {
            assert!(g.check(APP, None, &ua(agent)).is_none(), "{agent}");
        }
        // our own networks: loopback, a container bridge, the tailnet
        for peer in ["127.0.0.1", "10.200.64.2", "100.79.224.95", "::1"] {
            let peer: IpAddr = peer.parse().unwrap();
            assert!(g.check_request(&Method::GET, APP, None, &ua(GPTBOT), Some(peer)).is_none(), "{peer}");
        }
        // ... but a stranger forwarded by our own proxy is still a stranger,
        // and so is this box's public address (a relay speaks from it)
        let mut fwd = ua(GPTBOT);
        fwd.insert("x-forwarded-for", "203.0.113.9".parse().unwrap());
        let lo: IpAddr = "127.0.0.1".parse().unwrap();
        assert_eq!(g.check_request(&Method::GET, APP, None, &fwd, Some(lo)).expect("stranger").status(), 402);
        let public: IpAddr = "23.95.228.174".parse().unwrap();
        assert_eq!(g.check_request(&Method::GET, APP, None, &ua(GPTBOT), Some(public)).expect("public").status(), 402);
        // a stranger cannot claim to be on our network
        let mut lie = ua(GPTBOT);
        lie.insert("x-forwarded-for", "127.0.0.1".parse().unwrap());
        assert_eq!(g.check_request(&Method::GET, APP, None, &lie, Some(public)).expect("liar").status(), 402);
        // ... nor through one of our own proxies: a hop that copies headers
        // (the Moshpit edge) would carry a forged X-Real-IP straight through
        for (k, v) in [
            ("x-real-ip", "127.0.0.1"),
            ("x-forwarded-for", "10.0.0.5"),
            ("x-forwarded-for", "127.0.0.1, 127.0.0.1"),
            ("forwarded", "for=127.0.0.1"),
            ("x-forwarded-host", "ghost.writer.pit.world"),
        ] {
            let mut forged = ua(GPTBOT);
            forged.insert(k, v.parse().unwrap());
            for peer in ["127.0.0.1", "100.79.224.95"] {
                let peer: IpAddr = peer.parse().unwrap();
                assert_eq!(
                    g.check_request(&Method::GET, APP, None, &forged, Some(peer)).expect("forged").status(),
                    402,
                    "{k}: {v} via {peer}"
                );
            }
        }
        // the same crawler on an ordinary page pays
        assert_eq!(g.check(APP, None, &ua(GPTBOT)).expect("page").status(), 402);
        let snap = g.stats.snapshot();
        assert!(snap["totals"]["allowed"].as_u64().unwrap() > 40, "{snap}");
    }

    #[test]
    fn the_gate_fails_open_when_it_is_not_ready() {
        // No wallet from CoinPay yet (down, slow, key rejected): nobody is
        // challenged, on any path, with any user agent.
        let g = HostingGate::empty(&X402Config::default());
        for agent in [GPTBOT, DATAFORSEO, CHROME] {
            for p in [APP, SITE, "/", "/_x402/crawl"] {
                assert!(g.check(p, None, &ua(agent)).is_none(), "{agent} {p}");
            }
        }
        assert!(!g.needs_io(&ua(GPTBOT)));
    }

    #[test]
    fn per_app_override_and_staged_rollout() {
        let other = "/a/c5a47367d28d7c160454/playground";
        // exclude one app by id
        let g = real_gate(
            X402Config { exclude_apps: vec!["496CCD2E3FDC17667448".into()], ..X402Config::default() },
            clock(),
        );
        assert!(g.check(APP, None, &ua(GPTBOT)).is_none());
        assert_eq!(g.check(other, None, &ua(GPTBOT)).unwrap().status(), 402);
        // exclude an app by the public name it answers on (edge: X-Forwarded-Host)
        let g = real_gate(
            X402Config { exclude_apps: vec!["ghost.writer.pit.world".into()], ..X402Config::default() },
            clock(),
        );
        let mut named = ua(GPTBOT);
        named.insert("host", "127.0.0.1:7777".parse().unwrap());
        named.insert("x-forwarded-host", "ghost.writer.pit.world".parse().unwrap());
        assert!(g.check(APP, None, &named).is_none());
        assert_eq!(g.check(APP, None, &ua(GPTBOT)).unwrap().status(), 402);
        // only_apps: one app first, the rest untouched, sites as before
        let g = real_gate(
            X402Config { only_apps: vec!["496ccd2e3fdc17667448".into()], ..X402Config::default() },
            clock(),
        );
        assert_eq!(g.check(APP, None, &ua(GPTBOT)).unwrap().status(), 402);
        assert!(g.check(other, None, &ua(GPTBOT)).is_none());
        assert_eq!(g.check(SITE, None, &ua(GPTBOT)).unwrap().status(), 402);
        // gate_apps = false: sites only, as before this change
        let g = real_gate(X402Config { gate_apps: false, ..X402Config::default() }, clock());
        assert!(g.check(APP, None, &ua(GPTBOT)).is_none());
        assert_eq!(g.check(SITE, None, &ua(GPTBOT)).unwrap().status(), 402);
        // a running gateway takes a new policy without a restart
        g.apply(&X402Config::default());
        assert_eq!(g.check(APP, None, &ua(GPTBOT)).unwrap().status(), 402);
        g.apply(&X402Config { exclude_apps: vec!["496ccd2e3fdc17667448".into()], ..X402Config::default() });
        assert!(g.check(APP, None, &ua(GPTBOT)).is_none());
    }

    #[test]
    fn counts_are_filed_under_the_public_name() {
        let g = real_gate(X402Config::default(), clock());
        let mut named = ua(GPTBOT);
        named.insert("host", "127.0.0.1:7777".parse().unwrap());
        named.insert("x-forwarded-host", "ghost.writer.pit.world".parse().unwrap());
        assert_eq!(g.check(APP, None, &named).unwrap().status(), 402);
        assert_eq!(g.check(APP, None, &ua(GPTBOT)).unwrap().status(), 402);
        let snap = g.stats.snapshot();
        assert_eq!(snap["by_app"]["a/496ccd2e3fdc17667448"]["challenged"], 2);
    }

    #[test]
    fn nothing_is_charged_before_the_wallet_is_known() {
        let g = HostingGate::empty(&X402Config::default());
        assert!(g.check(SITE, None, &ua(GPTBOT)).is_none());
        assert!(g.check("/_x402/crawl", None, &ua(GPTBOT)).is_none());
        assert!(!g.needs_io(&ua(GPTBOT)));
    }

    #[test]
    fn pay_to_answer_is_parsed_strictly() {
        let ok = serde_json::json!({"pay_to": "0xEBcEB7b0E8BbC411E7c0AFF3bebc4e5EF54b9702", "networks": {}});
        assert_eq!(pay_to_from(&ok).as_deref(), Some("0xEBcEB7b0E8BbC411E7c0AFF3bebc4e5EF54b9702"));
        assert!(pay_to_from(&serde_json::json!({"pay_to": null})).is_none());
        assert!(pay_to_from(&serde_json::json!({"pay_to": "E8YXaJ3SJyVD1XnzPtiS9RxeTyeHDvZPrrPPQc2eMZ5h"})).is_none());
        assert!(pay_to_from(&serde_json::json!({"pay_to": "0x123"})).is_none());
        assert!(pay_to_from(&serde_json::json!({})).is_none());
    }

    #[tokio::test]
    async fn fixed_pay_to_needs_no_coinpay_call() {
        let x = X402Config {
            pay_to: "0x0000000000000000000000000000000000000002".into(),
            ..X402Config::default()
        };
        let g = HostingGate::empty(&x);
        let parts = GateParts {
            x: x.clone(),
            key: "k".into(),
            secret: "s".repeat(64),
            site_url: "http://gw.example:7777".into(),
            sales: std::env::temp_dir().join("x402-test-sales.jsonl"),
            agents: g.agents.clone(),
            stats: g.stats.clone(),
            report_site: "gw.example".into(),
        };
        g.install(&parts, &x.pay_to, "config");
        let r = g.check(SITE, None, &ua(GPTBOT)).expect("gated");
        assert_eq!(r.status(), 402);
        assert!(r.body().contains("0x0000000000000000000000000000000000000002"));
    }

    fn ua(s: &str) -> HeaderMap {
        let mut h = HeaderMap::new();
        h.insert("user-agent", s.parse().unwrap());
        h.insert("host", "gw.example:7777".parse().unwrap());
        h
    }

    const GPTBOT: &str = "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.2; +https://openai.com/gptbot)";
    const SITE: &str = "/s/53021d6e8d5a0e1aac48/movie.mp4";

    #[test]
    fn training_crawler_pays_for_hosted_files() {
        let g = gate_with(X402Config::default());
        let r = g.check(SITE, None, &ua(GPTBOT)).expect("gated");
        assert_eq!(r.status(), 402);
    }

    #[test]
    fn people_and_retrieval_agents_pass() {
        let g = gate_with(X402Config::default());
        assert!(g.check(SITE, None, &ua("Mozilla/5.0 (X11; Linux x86_64) Firefox/140.0")).is_none());
        assert!(g.check(SITE, None, &ua("Mozilla/5.0 (compatible; ChatGPT-User/1.0)")).is_none());
    }

    #[test]
    fn network_apis_stay_open() {
        let g = gate_with(X402Config::default());
        for p in ["/healthz", "/hosting/v1/sites", "/p/53021d6e8d5a0e1aac48/", "/storage/v1/objects/x"] {
            assert!(g.check(p, None, &ua(GPTBOT)).is_none(), "{p}");
        }
    }

    #[test]
    fn storage_gated_only_when_asked() {
        let g = gate_with(X402Config { gate_storage: true, ..X402Config::default() });
        assert_eq!(g.check("/storage/v1/objects/x", None, &ua(GPTBOT)).unwrap().status(), 402);
    }

    #[test]
    fn excluded_sites_and_hosts_are_free() {
        let g = gate_with(X402Config {
            exclude_sites: vec!["53021d6e8d5a0e1aac48".into()],
            exclude_hosts: vec!["free.example".into()],
            ..X402Config::default()
        });
        assert!(g.check(SITE, None, &ua(GPTBOT)).is_none());
        let mut h = ua(GPTBOT);
        h.insert("host", "free.example".parse().unwrap());
        assert!(g.check("/index.html", None, &h).is_none());
        // the sales path still answers, excluded or not
        assert_eq!(g.check("/_x402/crawl", None, &h).unwrap().status(), 402);
    }

    #[test]
    fn sales_path_answers_any_client() {
        let g = gate_with(X402Config::default());
        let r = g.check("/_x402/crawl", None, &ua("curl/8.5.0")).expect("sale");
        assert_eq!(r.status(), 402);
    }

    #[test]
    fn secret_persists() {
        let d = tempfile::tempdir().unwrap();
        let a = load_or_create_secret(d.path()).unwrap();
        let b = load_or_create_secret(d.path()).unwrap();
        assert_eq!(a, b);
        assert_eq!(a.len(), 64);
    }

    #[test]
    fn config_defaults_off() {
        let c: X402Config = toml::from_str("").unwrap();
        assert!(!c.enabled);
        assert_eq!(c.path, "/_x402/crawl");
        assert_eq!(c.api_key_env, "C0MPUTE_X402_COINPAY_KEY"); // gitleaks:allow
    }
}
