//! Scallion bandwidth billing, client side: the signed-in c0mpute account,
//! its allowance, and the usage reports that charge it.
//!
//! Scallion is free for normal use and paid for heavy use: every account gets
//! a free allowance a month, then pays per GB from its compute balance, and
//! the relays that carried the paid bytes earn it (guard and middle one share
//! each, the exit two; c0mpute keeps 5%). The server decides all of that
//! (c0mpute.com `/api/v1/scallion/*`); the client counts bytes per circuit
//! path ([`Meter`]), reports them about every half minute, and carries no
//! more than the server last granted.
//!
//! A report is resent under the same id until the server answers, so a lost
//! answer never charges twice. An OpenVPN gateway reports as source
//! "openvpn": its devices' traffic counts against the gateway owner's account.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, anyhow, bail};
use c0mpute_net::scallion_meter::{Meter, PendingReport};
use serde::Serialize;
use serde_json::{Value, json};
use tracing::{debug, warn};

pub const DEFAULT_URL: &str = "https://c0mpute.com";
/// Shown when the client cannot find an account key.
pub const NOT_SIGNED_IN: &str = "Scallion needs a c0mpute account: run `c0mpute login` first (or set C0MPUTE_API_KEY). Normal use is free (a monthly allowance); heavy use is paid per GB from your balance.";

/// Report at least this often while carrying traffic.
const REPORT_EVERY: Duration = Duration::from_secs(30);
/// Report early once this much is unreported.
const REPORT_BYTES: u64 = 256 * 1024 * 1024;
/// Report early when the budget falls under this, to learn a fresh grant.
const LOW_BUDGET: u64 = 64 * 1024 * 1024;
/// Ask for the allowance again this often while paused (a top-up resumes it).
const PAUSED_RECHECK: Duration = Duration::from_secs(30);
/// And this often while idle and allowed.
const IDLE_RECHECK: Duration = Duration::from_secs(300);
const TICK: Duration = Duration::from_secs(2);

/// Where the usage is reported from.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum UsageSource {
    Socks,
    Openvpn,
}

/// The c0mpute account the client bills to: the key `c0mpute login` stored.
#[derive(Clone)]
pub struct Account {
    pub base_url: String,
    pub key: String,
}

impl std::fmt::Debug for Account {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Account").field("base_url", &self.base_url).finish_non_exhaustive()
    }
}

fn chat_json() -> Option<Value> {
    let home = std::env::var("HOME").ok()?;
    let raw = std::fs::read_to_string(PathBuf::from(home).join(".c0mpute").join("chat.json")).ok()?;
    serde_json::from_str(&raw).ok()
}

impl Account {
    /// `C0MPUTE_API_KEY` / `C0MPUTE_URL`, else `~/.c0mpute/chat.json` (the same
    /// sign-in `c0mpute login` and `c0mpute chat` use).
    pub fn from_env() -> Option<Self> {
        let saved = chat_json();
        let pick = |env: &str, field: &str| {
            std::env::var(env)
                .ok()
                .filter(|s| !s.trim().is_empty())
                .or_else(|| saved.as_ref().and_then(|v| v.get(field)).and_then(|v| v.as_str()).map(str::to_string))
                .filter(|s| !s.trim().is_empty())
        };
        let key = pick("C0MPUTE_API_KEY", "key")?;
        let base_url = pick("C0MPUTE_URL", "url").unwrap_or_else(|| DEFAULT_URL.into()).trim_end_matches('/').to_string();
        Some(Self { base_url, key })
    }
}

/// What the client last heard about its allowance (shown in `scallion status`).
#[derive(Clone, Debug, Default, Serialize)]
pub struct BillingState {
    pub allowed: bool,
    pub unlimited: bool,
    pub reason: Option<String>,
    pub free_left_bytes: u64,
    pub used_bytes_month: u64,
    pub paid_bytes_month: u64,
    pub spent_usd_month: f64,
    pub usd_per_gb: f64,
    pub balance_usd: Option<f64>,
    pub top_up: Option<String>,
    pub last_answer_ms: Option<u64>,
    pub last_error: Option<String>,
    pub reports_sent: u64,
}

impl BillingState {
    fn apply(&mut self, a: &Value) {
        let u = |k: &str| a.get(k).and_then(Value::as_u64).unwrap_or(0);
        let f = |k: &str| a.get(k).and_then(Value::as_f64).unwrap_or(0.0);
        self.allowed = a.get("allowed").and_then(Value::as_bool).unwrap_or(false);
        self.unlimited = a.get("unlimited").and_then(Value::as_bool).unwrap_or(false);
        self.reason = a.get("reason").and_then(Value::as_str).map(str::to_string);
        self.free_left_bytes = u("free_left_bytes");
        self.used_bytes_month = u("used_bytes_month");
        self.paid_bytes_month = u("paid_bytes_month");
        self.spent_usd_month = f("spent_usd_month");
        self.usd_per_gb = f("usd_per_gb");
        self.balance_usd = a.get("balance_usd").and_then(Value::as_f64);
        self.top_up = a.get("top_up").and_then(Value::as_str).map(str::to_string);
        self.last_answer_ms = Some(crate::scallion_client::unix_now_ms());
        self.last_error = None;
    }
}

/// The grant in an allowance answer: None when unlimited, 0 when paused.
pub fn grant_of(a: &Value) -> Option<u64> {
    if a.get("unlimited").and_then(Value::as_bool) == Some(true) {
        return None;
    }
    if a.get("allowed").and_then(Value::as_bool) != Some(true) {
        return Some(0);
    }
    Some(a.get("grant_bytes").and_then(Value::as_u64).unwrap_or(0))
}

/// The report body the server takes.
pub fn report_body(r: &PendingReport, source: UsageSource) -> Value {
    json!({
        "report_id": r.id,
        "source": source,
        "circuits": r.circuits.iter().map(|c| json!({ "path": c.path, "bytes": c.bytes })).collect::<Vec<_>>(),
    })
}

/// Talks to c0mpute.com for one running client.
pub struct Biller {
    account: Account,
    source: UsageSource,
    http: reqwest::Client,
    pub meter: Arc<Meter>,
    pub state: Arc<Mutex<BillingState>>,
}

impl Biller {
    pub fn new(account: Account, source: UsageSource, id_prefix: String) -> Result<Self> {
        let http = reqwest::Client::builder()
            .user_agent(concat!("c0mpute-scallion/", env!("CARGO_PKG_VERSION")))
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(30))
            .build()?;
        Ok(Self { account, source, http, meter: Arc::new(Meter::new(id_prefix)), state: Default::default() })
    }

    fn url(&self, path: &str) -> String {
        format!("{}{path}", self.account.base_url)
    }

    async fn answer(res: reqwest::Response) -> Result<Value> {
        let status = res.status();
        let body: Value = res.json().await.unwrap_or(Value::Null);
        if status == reqwest::StatusCode::UNAUTHORIZED {
            bail!("c0mpute.com refused the account key (run `c0mpute login` again)");
        }
        if !status.is_success() {
            let msg = body.pointer("/error/message").and_then(Value::as_str).unwrap_or("no detail");
            bail!("c0mpute.com answered {status}: {msg}");
        }
        Ok(body)
    }

    /// Ask for the allowance and apply it to the meter.
    pub async fn refresh(&self) -> Result<Value> {
        let res = self.http.get(self.url("/api/v1/scallion/allowance")).bearer_auth(&self.account.key).send().await.context("reach c0mpute.com")?;
        let a = Self::answer(res).await?;
        self.meter.set_grant(grant_of(&a));
        self.state.lock().unwrap_or_else(|e| e.into_inner()).apply(&a);
        Ok(a)
    }

    /// Send the pending report (or what was counted since the last one).
    /// Ok(false) when there was nothing to send.
    pub async fn report(&self) -> Result<bool> {
        let Some(r) = self.meter.take_report() else { return Ok(false) };
        let res = self
            .http
            .post(self.url("/api/v1/scallion/usage"))
            .bearer_auth(&self.account.key)
            .json(&report_body(&r, self.source))
            .send()
            .await
            .context("reach c0mpute.com")?;
        let out = Self::answer(res).await?;
        let a = out.get("allowance").cloned().ok_or_else(|| anyhow!("no allowance in the answer"))?;
        self.meter.acknowledge(&r.id, grant_of(&a));
        let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
        st.apply(&a);
        st.reports_sent += 1;
        Ok(true)
    }

    fn failed(&self, e: &anyhow::Error) {
        self.state.lock().unwrap_or_else(|e| e.into_inner()).last_error = Some(format!("{e:#}"));
    }

    /// Report and refresh for the life of the client (until the meter's last
    /// owner goes). Keeps spending the last grant while c0mpute.com is away.
    pub fn spawn(self: Arc<Self>) -> tokio::task::JoinHandle<()> {
        tokio::spawn(async move {
            let mut last_report = Instant::now();
            let mut last_check = Instant::now();
            loop {
                tokio::time::sleep(TICK).await;
                if Arc::strong_count(&self) == 1 {
                    // The client is gone: one last report, then stop.
                    let _ = self.report().await;
                    return;
                }
                let waiting = self.meter.unacknowledged();
                let low = self.meter.budget_left().is_some_and(|b| b < LOW_BUDGET);
                if waiting > 0 && (last_report.elapsed() >= REPORT_EVERY || waiting >= REPORT_BYTES || low) {
                    match self.report().await {
                        Ok(_) => {
                            last_report = Instant::now();
                            last_check = Instant::now();
                        }
                        Err(e) => {
                            debug!(err = %format!("{e:#}"), "scallion billing: report not delivered; resent next time");
                            self.failed(&e);
                            last_report = Instant::now(); // back off one period
                        }
                    }
                    continue;
                }
                let every = if self.meter.allowed() { IDLE_RECHECK } else { PAUSED_RECHECK };
                if last_check.elapsed() >= every {
                    last_check = Instant::now();
                    if let Err(e) = self.refresh().await {
                        warn!(err = %format!("{e:#}"), "scallion billing: could not read the allowance");
                        self.failed(&e);
                    }
                }
            }
        })
    }

    /// What `scallion status` shows about billing.
    pub fn status_json(&self) -> Value {
        let st = self.state.lock().unwrap_or_else(|e| e.into_inner()).clone();
        json!({
            "account": self.account.base_url,
            "source": self.source,
            "allowed": self.meter.allowed(),
            "budget_left_bytes": self.meter.budget_left(),
            "unreported_bytes": self.meter.unacknowledged(),
            "carried_bytes": self.meter.total(),
            "server": st,
        })
    }

    /// Flush what is left (on stop). Best effort, short.
    pub async fn flush(&self) {
        for _ in 0..2 {
            match tokio::time::timeout(Duration::from_secs(8), self.report()).await {
                Ok(Ok(false)) => return,
                Ok(Ok(true)) => continue,
                _ => return,
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use c0mpute_net::scallion_meter::PathBytes;

    #[test]
    fn grants_from_allowance_answers() {
        assert_eq!(grant_of(&json!({ "allowed": true, "unlimited": true, "grant_bytes": null })), None);
        assert_eq!(grant_of(&json!({ "allowed": true, "unlimited": false, "grant_bytes": 42 })), Some(42));
        assert_eq!(grant_of(&json!({ "allowed": false, "unlimited": false, "grant_bytes": 99 })), Some(0));
        assert_eq!(grant_of(&json!({})), Some(0));
    }

    #[test]
    fn the_report_body_is_what_the_server_validates() {
        let r = PendingReport { id: "abc12345-1".into(), circuits: vec![PathBytes { path: vec!["g".into(), "m".into(), "x".into()], bytes: 9 }] };
        let b = report_body(&r, UsageSource::Openvpn);
        assert_eq!(b, json!({ "report_id": "abc12345-1", "source": "openvpn", "circuits": [{ "path": ["g", "m", "x"], "bytes": 9 }] }));
    }

    #[test]
    fn state_takes_the_server_numbers() {
        let mut st = BillingState::default();
        st.apply(&json!({ "allowed": false, "reason": "top up", "free_left_bytes": 0, "used_bytes_month": 5, "usd_per_gb": 0.05, "balance_usd": 0.0, "top_up": "https://c0mpute.com/checkout" }));
        assert!(!st.allowed);
        assert_eq!(st.reason.as_deref(), Some("top up"));
        assert_eq!(st.usd_per_gb, 0.05);
        assert!(st.last_answer_ms.is_some());
    }

    #[test]
    fn the_key_is_never_in_debug_output() {
        let a = Account { base_url: "https://c0mpute.com".into(), key: "c0k_secret".into() };
        assert!(!format!("{a:?}").contains("c0k_secret"));
    }
}
