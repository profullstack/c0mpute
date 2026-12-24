//! `c0mpute autoscale`: stop a RENTED node while nobody needs it, start it as
//! soon as somebody does.
//!
//! Opt-in, for nodes you rent by the hour (Vast.ai, SaladCloud; Thunder
//! Compute is status-only because it has no native stop). A box you own saves
//! nothing by stopping, so leave it out. Runs on any always-on machine you own,
//! never on the rented box itself (a stopped box cannot start itself). The
//! provider API key stays on that machine: it is read from a file or an
//! environment variable there and is only ever sent to the provider.
//!
//! The network supplies both signals, through c0mpute.com's
//! `GET /api/v1/autoscale/signal` (the status aggregators' `GET /autoscale`):
//!
//! - **demand**: auctions on the mesh for the node's models (waiting, in the
//!   last two minutes, found no taker);
//! - **activity**: when the node last won and finished a job, jobs in flight,
//!   whether it is online and which models its ad says it serves.
//!
//! Policy per node (defaults): stop after `idle_minutes` (20) with no job for
//! the node, no auction for its models in the last two minutes, nothing in
//! flight, `busy_cmd` (if set) not busy, and at least `min_run_minutes` (15)
//! since it started. Start at once when an auction for one of its models is
//! waiting or was published in the last two minutes. A start that is not
//! serving within `boot_timeout_minutes` (8) is an error, or on Vast with
//! `[node.replace]`, rents a replacement within the price cap, waits for it to
//! serve the same node id, then destroys the dead instance.
//!
//! ```text
//! c0mpute autoscale init                 # example ~/.config/c0mpute/autoscale.toml (0600)
//! c0mpute autoscale run                  # the loop (a systemd --user service)
//! c0mpute autoscale once [--dry-run]     # one pass, print what it would do
//! c0mpute autoscale status [--json]
//! c0mpute autoscale start|stop <name>    # by hand (the loop still applies its policy after)
//! c0mpute autoscale reset <name>         # clear an error so the loop acts on it again
//! ```

use std::collections::BTreeMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail};
use clap::{Args, Subcommand};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::ai_chat::{base_url, client};

// ─── config ───────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Config {
    /// Send each node's state to your c0mpute.com dashboard (needs
    /// `C0MPUTE_API_KEY` or `c0mpute chat login`). Never sends provider keys.
    #[serde(default = "yes")]
    pub report: bool,
    /// c0mpute site (default https://c0mpute.com or $C0MPUTE_URL).
    #[serde(default)]
    pub site: Option<String>,
    /// Seconds between passes.
    #[serde(default = "default_interval")]
    pub interval_s: u64,
    /// Also append every transition here (journald gets them on stdout).
    #[serde(default)]
    pub log_file: Option<String>,
    #[serde(default, rename = "node")]
    pub nodes: Vec<NodeCfg>,
    /// Prepaid provider balance guard (Vast). Crypto-funded accounts cannot
    /// autobill, so nothing new is rented below the floor or runway, and the
    /// low-balance hook asks for a top-up.
    #[serde(default)]
    pub billing: Option<BillingCfg>,
    /// Elastic Vast nodes rented only while jobs for their models keep waiting.
    #[serde(default, rename = "pool")]
    pub pools: Vec<PoolCfg>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct BillingCfg {
    /// Vast only for now.
    #[serde(default = "d_vast")]
    pub provider: String,
    #[serde(default)]
    pub api_key_file: Option<String>,
    #[serde(default)]
    pub api_key_env: Option<String>,
    /// Never rent while available credit is at or under this.
    #[serde(default = "d_floor")]
    pub floor_usd: f64,
    /// Never rent while credit covers fewer hours than this at the current burn.
    #[serde(default = "d_runway")]
    pub min_runway_hours: f64,
    /// Suggested top-up, handed to the hook.
    #[serde(default = "d_topup")]
    pub topup_usd: f64,
    /// Run when the guard blocks renting (env C0MPUTE_AUTOSCALE_CREDIT_USD,
    /// _BURN_USD_H, _RUNWAY_H, _TOPUP_USD, _TOPUP_URL, _REASON).
    #[serde(default)]
    pub low_balance_cmd: Option<String>,
    #[serde(default = "d_alert_every")]
    pub alert_every_hours: f64,
}
fn d_vast() -> String {
    "vast".into()
}
fn d_floor() -> f64 {
    2.0
}
fn d_runway() -> f64 {
    24.0
}
fn d_topup() -> f64 {
    25.0
}
fn d_alert_every() -> f64 {
    6.0
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct PoolCfg {
    pub name: String,
    /// Models the pool serves; waiting jobs for these rent a node.
    pub models: Vec<String>,
    #[serde(default)]
    pub api_key_file: Option<String>,
    #[serde(default)]
    pub api_key_env: Option<String>,
    #[serde(default = "d_one")]
    pub max_nodes: u32,
    /// Hard cap on what the pool may spend per UTC day; at the cap every
    /// pool node is destroyed and nothing is rented until tomorrow.
    pub max_usd_per_day: f64,
    /// Jobs waiting with no taker that count as demand...
    #[serde(default = "d_one_u64")]
    pub scale_out_waiting: u64,
    /// ...for at least this long before a node is rented.
    #[serde(default = "d_scale_out_min")]
    pub scale_out_minutes: u64,
    /// A pool node with no job this long (past min_run) is DESTROYED: a
    /// stopped Vast box still bills its disk.
    #[serde(default = "d_pool_idle")]
    pub idle_minutes: u64,
    #[serde(default = "d_min_run")]
    pub min_run_minutes: u64,
    #[serde(default = "d_pool_boot")]
    pub boot_timeout_minutes: u64,
    /// Rent only while trailing-7d earnings from other buyers are at least
    /// this multiple of 7d rent plus a week of the new node. 0 = off.
    #[serde(default)]
    pub payback_multiple: f64,
    /// Growth: reinvest this share of trailing-7d surplus (earned from other
    /// buyers on c0mpute.com, less the operator's fixed GPU spend) into the
    /// pool. 0 = off (the pool keeps max_nodes / max_usd_per_day). With it on,
    /// max_usd_per_day becomes the SEED budget and max_nodes the floor; both grow
    /// with surplus, up to the ceilings, and shrink when it does. Pool spend
    /// over a week then stays at or under 7 x seed + share x surplus, so the
    /// fleet keeps (1 - share) of its surplus as profit.
    #[serde(default)]
    pub reinvest_share: f64,
    #[serde(default = "d_ceiling_nodes")]
    pub max_nodes_ceiling: u32,
    #[serde(default = "d_ceiling_usd")]
    pub max_usd_per_day_ceiling: f64,
    #[serde(default = "yes")]
    pub enabled: bool,
    #[serde(default)]
    pub dry_run: bool,
    /// The box to rent. `identity_file` is not allowed: every pool slot gets
    /// its own identity (kept across rentals, so its reputation is too).
    pub rent: ReplaceCfg,
}
fn d_one() -> u32 {
    1
}
fn d_ceiling_nodes() -> u32 {
    8
}
fn d_ceiling_usd() -> f64 {
    50.0
}
fn d_one_u64() -> u64 {
    1
}
fn d_scale_out_min() -> u64 {
    3
}
fn d_pool_idle() -> u64 {
    15
}
fn d_pool_boot() -> u64 {
    15
}

fn yes() -> bool {
    true
}
fn default_interval() -> u64 {
    60
}
fn d_idle() -> u64 {
    20
}
fn d_min_run() -> u64 {
    15
}
fn d_boot() -> u64 {
    8
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct NodeCfg {
    pub name: String,
    /// vast | salad | thunder
    pub provider: String,
    /// The provider's instance id (Salad: the container group name).
    pub instance: String,
    /// The c0mpute node: its peer id or the 8-character id on /nodes.
    pub node: String,
    /// Models it serves; demand for these starts it.
    pub models: Vec<String>,
    #[serde(default)]
    pub api_key_file: Option<String>,
    #[serde(default)]
    pub api_key_env: Option<String>,
    #[serde(default = "d_idle")]
    pub idle_minutes: u64,
    #[serde(default = "d_min_run")]
    pub min_run_minutes: u64,
    #[serde(default = "d_boot")]
    pub boot_timeout_minutes: u64,
    /// Shell command: exit 1 means idle; exit 0 (busy) or anything else (the
    /// check itself failed) keeps the node running.
    #[serde(default)]
    pub busy_cmd: Option<String>,
    /// Shell command run right before a stop (e.g. stop the worker so it
    /// takes no new job while the provider powers down).
    #[serde(default)]
    pub pre_stop_cmd: Option<String>,
    /// $/h while running / stopped, when the provider does not say.
    #[serde(default)]
    pub usd_per_hour: Option<f64>,
    #[serde(default)]
    pub stopped_usd_per_hour: Option<f64>,
    /// SaladCloud organization and project.
    #[serde(default)]
    pub org: Option<String>,
    #[serde(default)]
    pub project: Option<String>,
    #[serde(default = "yes")]
    pub enabled: bool,
    /// Watch and log what it would do, never call start/stop/rent (a node
    /// you want up 24/7 but still want the numbers for).
    #[serde(default)]
    pub dry_run: bool,
    #[serde(default)]
    pub replace: Option<ReplaceCfg>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct ReplaceCfg {
    /// Hard price cap per hour for a replacement (all-in, as Vast quotes it).
    pub max_usd_per_hour: f64,
    pub gpus: Vec<String>,
    #[serde(default = "d_ram")]
    pub min_gpu_ram_gb: f64,
    /// Host RAM floor. A video node offloads Wan 2.2 5B to host memory on a
    /// 24 GB card (~29 GB RSS): a 30 GB box OOM-kills the render (2026-11-28).
    #[serde(default)]
    pub min_cpu_ram_gb: f64,
    #[serde(default = "d_rel")]
    pub min_reliability: f64,
    #[serde(default = "d_disk")]
    pub disk_gb: f64,
    pub image: String,
    /// The boot script (Vast "onstart"); it gets the identity in
    /// $C0MPUTE_IDENTITY_KEY_B64 when `identity_file` is set.
    pub onstart_file: String,
    /// The node's identity.key, so the replacement keeps the node id.
    #[serde(default)]
    pub identity_file: Option<String>,
    /// The node's account link (`account.json`, written by `c0mpute node link`),
    /// sent as $C0MPUTE_ACCOUNT_JSON_B64 so the replacement keeps taking fleet
    /// commands without being linked again. Not secret: it holds the site, the
    /// account id, the peer id and the site's public fleet key.
    #[serde(default)]
    pub account_file: Option<String>,
    #[serde(default)]
    pub label: Option<String>,
}
fn d_ram() -> f64 {
    12.0
}
fn d_rel() -> f64 {
    0.98
}
fn d_disk() -> f64 {
    60.0
}

pub fn expand(p: &str) -> PathBuf {
    match p.strip_prefix("~/") {
        Some(rest) => std::env::var_os("HOME").map(PathBuf::from).unwrap_or_default().join(rest),
        None => PathBuf::from(p),
    }
}

pub fn default_config_path() -> PathBuf {
    c0mpute_core::config::config_dir().unwrap_or_else(|| PathBuf::from(".")).join("autoscale.toml")
}

fn state_path() -> PathBuf {
    c0mpute_core::config::data_dir().unwrap_or_else(|| PathBuf::from(".")).join("autoscale-state.json")
}

pub fn parse_config(text: &str) -> Result<Config> {
    let cfg: Config = toml::from_str(text).context("autoscale.toml")?;
    let mut names = std::collections::HashSet::new();
    for n in &cfg.nodes {
        if !names.insert(n.name.clone()) {
            bail!("node {:?} is listed twice", n.name);
        }
        if !["vast", "salad", "thunder"].contains(&n.provider.as_str()) {
            bail!("node {:?}: provider must be vast, salad or thunder", n.name);
        }
        if n.models.is_empty() {
            bail!("node {:?}: list the models it serves (demand for them starts it)", n.name);
        }
        if !c0mpute_core::autoscale_signal::valid_node_id(&n.node) {
            bail!("node {:?}: node must be its peer id or the 8-character id on /nodes", n.name);
        }
        if n.provider == "salad" && (n.org.is_none() || n.project.is_none()) {
            bail!("node {:?}: salad needs org and project", n.name);
        }
        if let Some(r) = &n.replace {
            if n.provider != "vast" {
                bail!("node {:?}: [node.replace] is Vast only", n.name);
            }
            if !(r.max_usd_per_hour.is_finite() && r.max_usd_per_hour > 0.0) {
                bail!("node {:?}: replace.max_usd_per_hour must be a positive price cap", n.name);
            }
            if r.gpus.is_empty() {
                bail!("node {:?}: replace.gpus is empty", n.name);
            }
        }
    }
    if let Some(b) = &cfg.billing {
        if b.provider != "vast" {
            bail!("[billing]: provider must be vast");
        }
        if !(b.floor_usd.is_finite() && b.min_runway_hours.is_finite() && b.topup_usd.is_finite() && b.alert_every_hours > 0.0) {
            bail!("[billing]: numbers must be finite, alert_every_hours > 0");
        }
    }
    for p in &cfg.pools {
        if !names.insert(p.name.clone()) {
            bail!("pool {:?}: name already used by a node or pool", p.name);
        }
        if p.models.is_empty() {
            bail!("pool {:?}: list its models", p.name);
        }
        // With growth on, max_usd_per_day is the SEED and may be 0: the pool then
        // rents only out of real profit. Without growth it is the whole budget.
        let seed_ok = if p.reinvest_share > 0.0 { p.max_usd_per_day >= 0.0 } else { p.max_usd_per_day > 0.0 };
        if !(p.max_usd_per_day.is_finite() && seed_ok) {
            bail!("pool {:?}: max_usd_per_day must be a positive daily cap (0 allowed only as a growth seed)", p.name);
        }
        if !(p.rent.max_usd_per_hour.is_finite() && p.rent.max_usd_per_hour > 0.0) || p.rent.gpus.is_empty() {
            bail!("pool {:?}: [pool.rent] needs max_usd_per_hour and gpus", p.name);
        }
        if p.rent.identity_file.is_some() || p.rent.account_file.is_some() {
            bail!("pool {:?}: [pool.rent] identity_file and account_file are not allowed (each slot gets its own)", p.name);
        }
        if p.max_nodes == 0 || p.max_nodes > 16 {
            bail!("pool {:?}: max_nodes must be 1..=16", p.name);
        }
        if !(p.reinvest_share.is_finite() && (0.0..1.0).contains(&p.reinvest_share)) {
            bail!("pool {:?}: reinvest_share must be 0 (off) up to but under 1 (keep some profit)", p.name);
        }
        if p.max_nodes_ceiling < p.max_nodes || p.max_nodes_ceiling > 64 {
            bail!("pool {:?}: max_nodes_ceiling must be max_nodes..=64", p.name);
        }
        if !(p.max_usd_per_day_ceiling.is_finite() && p.max_usd_per_day_ceiling >= p.max_usd_per_day) {
            bail!("pool {:?}: max_usd_per_day_ceiling must be at least max_usd_per_day", p.name);
        }
        if !(p.payback_multiple.is_finite() && p.payback_multiple >= 0.0) {
            bail!("pool {:?}: payback_multiple must be >= 0", p.name);
        }
    }
    Ok(cfg)
}

pub const EXAMPLE: &str = r#"# c0mpute autoscale: stop rented nodes nobody needs, start them on demand.
# Runs on an always-on machine you own (not the rented box). Provider keys stay here.
report = true            # show state on c0mpute.com/dashboard/nodes (C0MPUTE_API_KEY)
interval_s = 60
# log_file = "~/autoscale.log"

[[node]]
name = "my-gpu"
provider = "vast"        # vast | salad | thunder (thunder: status only)
instance = "12345678"
node = "abcdEFGH"        # the 8-character id on c0mpute.com/nodes, or the peer id
models = ["eriktonon/qwen3.8-uncensored:9b"]
api_key_file = "~/.config/c0mpute/vast.key"
idle_minutes = 20
min_run_minutes = 15
boot_timeout_minutes = 8
# busy_cmd = "ssh -p 12345 root@ssh1.vast.ai 'test $(nvidia-smi --query-gpu=utilization.gpu --format=csv,noheader,nounits) -gt 10'"
# pre_stop_cmd = "ssh -p 12345 root@ssh1.vast.ai 'pkill -f \"c0mpute worker\"'"

# [node.replace]         # Vast only: a start that never comes up rents a replacement
# max_usd_per_hour = 0.12
# gpus = ["RTX 3060", "RTX 3070", "RTX 4060 Ti"]
# min_gpu_ram_gb = 12
# min_cpu_ram_gb = 0                        # host RAM floor (a 5B video node needs ~60)
# min_reliability = 0.98
# disk_gb = 60
# image = "nvidia/cuda:12.4.1-runtime-ubuntu22.04"
# onstart_file = "~/.config/c0mpute/vast-onstart.sh"
# identity_file = "~/.config/c0mpute/node-identity.key"
# account_file = "~/.config/c0mpute/node-account.json"   # its account.json: keeps fleet commands after a move

# [billing]              # prepaid (crypto) balance guard: nothing is rented below it
# api_key_file = "~/.config/c0mpute/vast.key"
# floor_usd = 2
# min_runway_hours = 24  # credit must cover this many hours at the current burn
# topup_usd = 25
# low_balance_cmd = "notify-send \"Vast credit $C0MPUTE_AUTOSCALE_CREDIT_USD: add $C0MPUTE_AUTOSCALE_TOPUP_USD at $C0MPUTE_AUTOSCALE_TOPUP_URL\""

# [[pool]]               # Vast: rent extra nodes while jobs keep waiting, destroy them when idle
# name = "9b-burst"
# models = ["eriktonon/qwen3.8-uncensored:9b"]
# api_key_file = "~/.config/c0mpute/vast.key"
# max_nodes = 2
# max_usd_per_day = 3    # hard daily cap for the whole pool
# scale_out_waiting = 2  # jobs waiting with no taker...
# scale_out_minutes = 3  # ...for this long
# idle_minutes = 15      # then destroyed (a stopped Vast box still bills disk)
# payback_multiple = 0   # e.g. 5: rent only while 7d earnings >= 5x rent
# [pool.rent]
# max_usd_per_hour = 0.12
# gpus = ["RTX 3060", "RTX 3070", "RTX 4060 Ti"]
# image = "nvidia/cuda:12.4.1-runtime-ubuntu22.04"
# onstart_file = "~/.config/c0mpute/vast-onstart.sh"   # gets $C0MPUTE_IDENTITY_KEY_B64
"#;

// ─── persisted state ──────────────────────────────────────────────────────

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum Phase {
    #[default]
    Unknown,
    Running,
    Stopped,
    Starting,
    Stopping,
    Replacing,
    Error,
}

impl Phase {
    pub fn as_str(self) -> &'static str {
        match self {
            Phase::Unknown => "unknown",
            Phase::Running => "running",
            Phase::Stopped => "stopped",
            Phase::Starting => "starting",
            Phase::Stopping => "stopping",
            Phase::Replacing => "replacing",
            Phase::Error => "error",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
pub struct NodeState {
    /// The instance in use (differs from the config after a replacement).
    #[serde(default)]
    pub instance: Option<String>,
    #[serde(default)]
    pub phase: Phase,
    #[serde(default)]
    pub reason: String,
    #[serde(default)]
    pub since_ms: u64,
    /// When the node last came up (or was first seen running).
    #[serde(default)]
    pub started_at_ms: u64,
    /// When we asked the provider to start it.
    #[serde(default)]
    pub start_issued_ms: u64,
    #[serde(default)]
    pub saved_usd: f64,
    #[serde(default)]
    pub running_usd_h: Option<f64>,
    #[serde(default)]
    pub stopped_usd_h: Option<f64>,
    #[serde(default)]
    pub last_tick_ms: u64,
    #[serde(default)]
    pub last_report_ms: u64,
    /// Seconds from start request to serving, newest last (10 kept).
    #[serde(default)]
    pub cold_starts_s: Vec<u64>,
    #[serde(default)]
    pub replacement: Option<Replacement>,
    /// `dry_run` nodes: the last action it would have taken, and what the
    /// stops it would have made would have saved.
    #[serde(default)]
    pub would: String,
    #[serde(default)]
    pub would_save_usd: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Replacement {
    pub instance: String,
    pub created_ms: u64,
    pub usd_per_hour: f64,
}

fn load_state() -> BTreeMap<String, NodeState> {
    std::fs::read_to_string(state_path())
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn save_state(s: &BTreeMap<String, NodeState>) -> Result<()> {
    let p = state_path();
    if let Some(d) = p.parent() {
        std::fs::create_dir_all(d)?;
    }
    let tmp = p.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_vec_pretty(s)?)?;
    std::fs::rename(tmp, p)?;
    Ok(())
}

// ─── the network signal ───────────────────────────────────────────────────

#[derive(Debug, Clone, Deserialize, Default, PartialEq)]
pub struct Signal {
    #[serde(default)]
    pub node: SigNode,
    #[serde(default)]
    pub models: BTreeMap<String, SigModel>,
}

#[derive(Debug, Clone, Deserialize, Default, PartialEq)]
pub struct SigNode {
    #[serde(default)]
    pub online: bool,
    #[serde(default)]
    pub last_seen_s: Option<u64>,
    #[serde(default)]
    pub in_flight: u64,
    #[serde(default)]
    pub last_accept_ms: Option<u64>,
    #[serde(default)]
    pub last_receipt_ms: Option<u64>,
    #[serde(default)]
    pub serves: Vec<String>,
}

#[derive(Debug, Clone, Deserialize, Default, PartialEq)]
pub struct SigModel {
    #[serde(default)]
    pub offers_window: u64,
    #[serde(default)]
    pub offers_2m: u64,
    #[serde(default)]
    pub waiting: u64,
    #[serde(default)]
    pub unserved_window: u64,
}

impl Signal {
    /// Somebody wants one of these models now.
    pub fn demand(&self) -> Option<String> {
        self.models.iter().find_map(|(m, d)| {
            if d.waiting > 0 {
                Some(format!("{} job(s) for {m} waiting with no free node", d.waiting))
            } else if d.offers_2m > 0 {
                Some(format!("{} job(s) for {m} in the last 2 min", d.offers_2m))
            } else {
                None
            }
        })
    }

    /// The node is up on the network and advertises every model.
    pub fn serving(&self, models: &[String]) -> bool {
        self.node.online
            && self.node.last_seen_s.is_some_and(|s| s <= 180)
            && models.iter().all(|m| self.node.serves.iter().any(|s| s == m))
    }

    pub fn last_activity_ms(&self) -> Option<u64> {
        match (self.node.last_accept_ms, self.node.last_receipt_ms) {
            (Some(a), Some(r)) => Some(a.max(r)),
            (a, r) => a.or(r),
        }
    }
}

async fn fetch_signal(http: &reqwest::Client, site: &str, n: &NodeCfg) -> Result<Signal> {
    fetch_signal_for(http, site, &n.node, &n.models, n.idle_minutes).await
}

async fn fetch_signal_for(http: &reqwest::Client, site: &str, node: &str, models: &[String], idle_minutes: u64) -> Result<Signal> {
    let window = (idle_minutes.max(1) * 60).to_string();
    let r = http
        .get(format!("{site}/api/v1/autoscale/signal"))
        .query(&[("node", node), ("models", &models.join(",")), ("window_s", &window)])
        .timeout(Duration::from_secs(20))
        .send()
        .await?;
    let status = r.status();
    let body = r.text().await?;
    if !status.is_success() {
        bail!("signal HTTP {}: {}", status.as_u16(), body.chars().take(200).collect::<String>());
    }
    Ok(serde_json::from_str(&body)?)
}

// ─── providers ────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PState {
    Running,
    Stopped,
    /// On its way up (scheduled, loading, intended running).
    Starting,
    Stopping,
    /// Destroyed, or the provider does not know it.
    Gone,
    Unknown,
}

#[derive(Debug, Clone, PartialEq)]
pub struct PStatus {
    pub state: PState,
    pub running_usd_h: Option<f64>,
    pub stopped_usd_h: Option<f64>,
    pub detail: String,
}

/// Vast.ai: `actual_status` + `intended_status` of `GET /api/v0/instances/{id}/`.
pub fn vast_status(v: &Value) -> PStatus {
    let i = v.get("instances").filter(|x| x.is_object()).unwrap_or(v);
    let s = |k: &str| i.get(k).and_then(Value::as_str).unwrap_or("").to_ascii_lowercase();
    let (actual, intended, cur) = (s("actual_status"), s("intended_status"), s("cur_state"));
    let state = if i.is_null() || i.as_object().is_some_and(|o| o.is_empty()) {
        PState::Gone
    } else if actual == "running" && intended != "stopped" {
        PState::Running
    } else if actual == "running" && intended == "stopped" {
        PState::Stopping
    } else if intended == "running" || ["loading", "created", "scheduling"].contains(&actual.as_str()) {
        PState::Starting
    } else if ["exited", "stopped", "offline", "inactive"].contains(&actual.as_str()) || cur == "stopped" || intended == "stopped" {
        PState::Stopped
    } else {
        PState::Unknown
    };
    let f = |p: &str| i.pointer(p).and_then(Value::as_f64).filter(|x| x.is_finite() && *x >= 0.0);
    PStatus {
        state,
        running_usd_h: f("/dph_total"),
        stopped_usd_h: f("/instance/diskHour").or_else(|| f("/storage_total_cost")),
        detail: format!("{actual}/{intended} {}", i.get("status_msg").and_then(Value::as_str).unwrap_or("")).trim().to_string(),
    }
}

/// SaladCloud: `current_state.status` of a container group.
pub fn salad_status(v: &Value) -> PStatus {
    let st = v.pointer("/current_state/status").and_then(Value::as_str).unwrap_or("").to_ascii_lowercase();
    let state = match st.as_str() {
        "running" => PState::Running,
        "stopped" => PState::Stopped,
        "pending" | "deploying" => PState::Starting,
        "stopping" => PState::Stopping,
        "" => PState::Gone,
        _ => PState::Unknown,
    };
    PStatus { state, running_usd_h: None, stopped_usd_h: Some(0.0), detail: st }
}

pub struct Provider {
    kind: String,
    key: String,
    org: Option<String>,
    project: Option<String>,
    http: reqwest::Client,
}

const VAST: &str = "https://console.vast.ai";
const SALAD: &str = "https://api.salad.com/api/public";
const THUNDER: &str = "https://api.thundercompute.com:8443";

impl Provider {
    pub fn new(n: &NodeCfg, http: reqwest::Client) -> Result<Self> {
        let key = read_key(&n.name, &n.provider, n.api_key_file.as_deref(), n.api_key_env.as_deref())?;
        Ok(Self { kind: n.provider.clone(), key, org: n.org.clone(), project: n.project.clone(), http })
    }

    /// A Vast client for `[billing]` or a `[[pool]]`.
    pub fn vast(name: &str, file: Option<&str>, env: Option<&str>, http: reqwest::Client) -> Result<Self> {
        Ok(Self { kind: "vast".into(), key: read_key(name, "vast", file, env)?, org: None, project: None, http })
    }

    /// Vast account: credit available to spend, in USD.
    pub async fn vast_funds(&self) -> Result<f64> {
        let v = self.call(reqwest::Method::GET, format!("{VAST}/api/v0/users/current/"), None).await?;
        vast_available_usd(&v).ok_or_else(|| anyhow!("vast account has no credit field"))
    }
}

/// What can be spent: prepaid credit, less anything owed (a negative balance).
pub fn vast_available_usd(v: &Value) -> Option<f64> {
    let credit = v.get("credit").and_then(Value::as_f64)?;
    let balance = v.get("balance").and_then(Value::as_f64).unwrap_or(0.0);
    Some(credit + balance.min(0.0))
}

fn read_key(name: &str, provider: &str, file: Option<&str>, env: Option<&str>) -> Result<String> {
    {
        let key = if let Some(f) = file {
            let p = expand(f);
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                if let Ok(m) = std::fs::metadata(&p)
                    && m.permissions().mode() & 0o077 != 0
                {
                    bail!("{}: provider key file must not be readable by others (chmod 600)", p.display());
                }
            }
            let raw = std::fs::read_to_string(&p).with_context(|| format!("read {}", p.display()))?;
            // A bare key, or KEY=value lines (any *_API_KEY).
            raw.lines()
                .map(str::trim)
                .find_map(|l| match l.split_once('=') {
                    Some((k, v)) if k.trim().ends_with("API_KEY") => Some(v.trim().trim_matches('"').to_string()),
                    None if !l.is_empty() && !l.starts_with('#') => Some(l.to_string()),
                    _ => None,
                })
                .ok_or_else(|| anyhow!("{}: no key", p.display()))?
        } else {
            let var = env.map(str::to_string).unwrap_or_else(|| format!("{}_API_KEY", provider.to_ascii_uppercase()));
            std::env::var(&var).map_err(|_| anyhow!("{name:?}: set api_key_file or ${var}"))?
        };
        Ok(key)
    }
}

impl Provider {
    async fn call(&self, method: reqwest::Method, url: String, body: Option<Value>) -> Result<Value> {
        let mut rq = self.http.request(method.clone(), &url).timeout(Duration::from_secs(30));
        rq = match self.kind.as_str() {
            "salad" => rq.header("Salad-Api-Key", &self.key),
            _ => rq.bearer_auth(&self.key),
        };
        if let Some(b) = body {
            rq = rq.json(&b);
        }
        let r = rq.send().await?;
        let status = r.status();
        let text = r.text().await.unwrap_or_default();
        if status == reqwest::StatusCode::NOT_FOUND {
            return Ok(Value::Null);
        }
        if !status.is_success() {
            // Never echo the URL query or headers: they can carry the key.
            bail!("{} {} -> HTTP {}: {}", self.kind, method, status.as_u16(), text.chars().take(300).collect::<String>());
        }
        Ok(serde_json::from_str(&text).unwrap_or(Value::Null))
    }

    fn salad_group(&self, name: &str) -> String {
        format!(
            "{SALAD}/organizations/{}/projects/{}/containers/{}",
            self.org.as_deref().unwrap_or(""),
            self.project.as_deref().unwrap_or(""),
            name
        )
    }

    pub async fn status(&self, instance: &str) -> Result<PStatus> {
        match self.kind.as_str() {
            "vast" => Ok(vast_status(&self.call(reqwest::Method::GET, format!("{VAST}/api/v0/instances/{instance}/"), None).await?)),
            "salad" => Ok(salad_status(&self.call(reqwest::Method::GET, self.salad_group(instance), None).await?)),
            "thunder" => {
                let v = self.call(reqwest::Method::GET, format!("{THUNDER}/v1/instances/list"), None).await?;
                let found = v
                    .as_object()
                    .and_then(|o| o.get(instance).cloned())
                    .or_else(|| {
                        v.as_array().and_then(|a| {
                            a.iter().find(|x| x.get("id").and_then(Value::as_str) == Some(instance) || x.get("uuid").and_then(Value::as_str) == Some(instance)).cloned()
                        })
                    })
                    .unwrap_or(Value::Null);
                let st = found.get("status").and_then(Value::as_str).unwrap_or("").to_ascii_lowercase();
                let state = match st.as_str() {
                    "running" => PState::Running,
                    "" => PState::Gone,
                    "stopped" | "terminated" | "deleted" => PState::Gone,
                    _ => PState::Starting,
                };
                Ok(PStatus { state, running_usd_h: None, stopped_usd_h: None, detail: st })
            }
            k => bail!("unknown provider {k}"),
        }
    }

    pub async fn set_running(&self, instance: &str, on: bool) -> Result<()> {
        match self.kind.as_str() {
            "vast" => {
                let v = self
                    .call(reqwest::Method::PUT, format!("{VAST}/api/v0/instances/{instance}/"), Some(json!({"state": if on { "running" } else { "stopped" }})))
                    .await?;
                if v.get("success").and_then(Value::as_bool) == Some(false) {
                    bail!("vast refused: {}", v.get("msg").or_else(|| v.get("error")).cloned().unwrap_or(v.clone()));
                }
                Ok(())
            }
            "salad" => {
                self.call(reqwest::Method::POST, format!("{}/{}", self.salad_group(instance), if on { "start" } else { "stop" }), None).await?;
                Ok(())
            }
            "thunder" => bail!("Thunder Compute has no native stop/start (snapshot + delete only): status only for now"),
            k => bail!("unknown provider {k}"),
        }
    }

    /// Vast: the cheapest offer that fits `r`, cheapest first.
    pub async fn vast_offers(&self, r: &ReplaceCfg) -> Result<Vec<(u64, f64, String)>> {
        let q = json!({
            "verified": {"eq": true}, "external": {"eq": false}, "rentable": {"eq": true}, "rented": {"eq": false},
            "gpu_name": {"in": r.gpus}, "num_gpus": {"eq": 1},
            "gpu_ram": {"gte": r.min_gpu_ram_gb * 1000.0}, "cpu_ram": {"gte": r.min_cpu_ram_gb * 1000.0},
            "reliability2": {"gte": r.min_reliability},
            "dph_total": {"lte": r.max_usd_per_hour},
            "order": [["dph_total", "asc"]], "type": "on-demand", "allocated_storage": r.disk_gb, "limit": 10
        });
        let v = self.call(reqwest::Method::POST, format!("{VAST}/api/v0/bundles/"), Some(q)).await?;
        Ok(vast_offer_rows(&v, r.max_usd_per_hour))
    }

    pub async fn vast_create(&self, offer: u64, r: &ReplaceCfg, env: BTreeMap<String, String>, label: &str) -> Result<String> {
        let onstart = std::fs::read_to_string(expand(&r.onstart_file)).with_context(|| format!("read {}", r.onstart_file))?;
        let body = json!({
            "client_id": "me", "image": r.image, "env": env, "price": null, "disk": r.disk_gb,
            "label": label, "onstart": onstart, "runtype": "ssh_direc ssh_proxy", "cancel_unavail": true
        });
        let v = self.call(reqwest::Method::PUT, format!("{VAST}/api/v0/asks/{offer}/"), Some(body)).await?;
        v.get("new_contract")
            .and_then(|c| c.as_u64().map(|n| n.to_string()).or_else(|| c.as_str().map(str::to_string)))
            .ok_or_else(|| anyhow!("vast create gave no instance id: {v}"))
    }

    pub async fn vast_destroy(&self, instance: &str) -> Result<()> {
        self.call(reqwest::Method::DELETE, format!("{VAST}/api/v0/instances/{instance}/"), Some(json!({}))).await?;
        Ok(())
    }
}

/// (offer id, $/h, description), only offers within the cap, cheapest first.
pub fn vast_offer_rows(v: &Value, cap: f64) -> Vec<(u64, f64, String)> {
    let mut rows: Vec<(u64, f64, String)> = v
        .get("offers")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|o| {
            let id = o.get("id")?.as_u64()?;
            let p = o.get("dph_total")?.as_f64()?;
            (p.is_finite() && p > 0.0 && p <= cap).then(|| {
                (id, p, format!("{} {} rel {:.3}", o.get("gpu_name").and_then(Value::as_str).unwrap_or("?"), o.get("geolocation").and_then(Value::as_str).unwrap_or("?"), o.get("reliability2").and_then(Value::as_f64).unwrap_or(0.0)))
            })
        })
        .collect();
    rows.sort_by(|a, b| a.1.partial_cmp(&b.1).unwrap_or(std::cmp::Ordering::Equal));
    rows
}

// ─── policy (pure) ────────────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq)]
pub enum Action {
    Nothing,
    Start(String),
    Stop(String),
    /// Mark running (came up, or found running), with the cold start in s.
    Up(Option<u64>),
    /// The provider reports it stopped (by us or by hand).
    Down,
    /// A start that never came up.
    StartTimedOut(String),
}

pub struct Inputs<'a> {
    pub cfg: &'a NodeCfg,
    pub st: &'a NodeState,
    pub provider: PState,
    /// None when the network signal could not be read.
    pub signal: Option<&'a Signal>,
    /// busy_cmd said busy.
    pub busy: bool,
    pub now: u64,
}

pub fn decide(i: &Inputs) -> Action {
    let min = 60_000u64;
    let demand = i.signal.and_then(Signal::demand);
    match i.provider {
        PState::Stopped => {
            if let Some(d) = demand {
                return Action::Start(d);
            }
            // Just asked to start: the provider has not caught up yet.
            if i.st.phase == Phase::Starting && i.now.saturating_sub(i.st.start_issued_ms) <= i.cfg.boot_timeout_minutes * min {
                return Action::Nothing;
            }
            if i.st.phase != Phase::Stopped && i.st.phase != Phase::Error {
                return Action::Down;
            }
            Action::Nothing
        }
        PState::Starting | PState::Running => {
            let serving = i.signal.is_some_and(|s| s.serving(&i.cfg.models));
            if matches!(i.st.phase, Phase::Starting | Phase::Stopped | Phase::Unknown | Phase::Replacing) {
                if i.provider == PState::Running && serving {
                    let cold = (i.st.start_issued_ms > 0 && i.st.phase == Phase::Starting)
                        .then(|| i.now.saturating_sub(i.st.start_issued_ms) / 1000);
                    return Action::Up(cold);
                }
                if i.st.phase == Phase::Starting
                    && i.now.saturating_sub(i.st.start_issued_ms) > i.cfg.boot_timeout_minutes * min
                {
                    return Action::StartTimedOut(format!(
                        "not serving {} min after the start (provider: {:?}, online: {})",
                        i.cfg.boot_timeout_minutes,
                        i.provider,
                        i.signal.is_some_and(|s| s.node.online)
                    ));
                }
                if i.st.phase == Phase::Unknown && i.provider == PState::Running {
                    // Found running but not (yet) on the network: treat as up so
                    // the idle clock and min-run guard apply.
                    return Action::Up(None);
                }
                return Action::Nothing;
            }
            if i.st.phase != Phase::Running || i.provider != PState::Running {
                return Action::Nothing;
            }
            // Running: stop only when everything says idle.
            let Some(sig) = i.signal else { return Action::Nothing };
            if demand.is_some() || i.busy || sig.node.in_flight > 0 {
                return Action::Nothing;
            }
            if i.now.saturating_sub(i.st.started_at_ms) < i.cfg.min_run_minutes * min {
                return Action::Nothing;
            }
            let last = sig.last_activity_ms().unwrap_or(0).max(i.st.started_at_ms);
            let idle = i.now.saturating_sub(last);
            if idle >= i.cfg.idle_minutes * min {
                return Action::Stop(format!(
                    "idle {} min: no job for the node, nothing in flight, no demand for {}",
                    idle / min,
                    i.cfg.models.join(", ")
                ));
            }
            Action::Nothing
        }
        PState::Stopping => Action::Nothing,
        PState::Gone | PState::Unknown => Action::Nothing,
    }
}

// ─── the loop ─────────────────────────────────────────────────────────────

#[derive(Args, Debug)]
pub struct AutoscaleArgs {
    #[command(subcommand)]
    pub cmd: AutoscaleCmd,
    /// Config file (default ~/.config/c0mpute/autoscale.toml).
    #[arg(long, global = true)]
    pub config: Option<PathBuf>,
}

#[derive(Subcommand, Debug)]
pub enum AutoscaleCmd {
    /// Write an example config (0600) if there is none.
    Init,
    /// Run the loop (for a systemd --user service).
    Run {
        #[arg(long)]
        dry_run: bool,
    },
    /// One pass over every node.
    Once {
        #[arg(long)]
        dry_run: bool,
    },
    /// Each node's state, the provider's view and the network signal.
    Status {
        #[arg(long)]
        json: bool,
    },
    /// Start a node now.
    Start { name: String },
    /// Stop a node now (the guards do not apply).
    Stop { name: String },
    /// Clear an error so the loop acts on the node again.
    Reset { name: String },
}

struct Ctx {
    cfg: Config,
    site: String,
    http: reqwest::Client,
    dry_run: bool,
    /// Log every pass (`once`), not only transitions.
    verbose: bool,
    /// A `dry_run = true` node in the loop: keep its watch state, report it.
    watch: bool,
    /// Set by the `[billing]` guard each pass: why nothing may be rented now.
    rent_block: std::sync::Arc<std::sync::Mutex<Option<String>>>,
}

impl Ctx {
    fn rent_blocked(&self) -> Option<String> {
        self.rent_block.lock().ok().and_then(|g| g.clone())
    }
}

fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn stamp() -> String {
    let s = now_ms() / 1000;
    let (d, r) = (s / 86_400, s % 86_400);
    // civil from days (UTC)
    let z = d as i64 + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + if m <= 2 { 1 } else { 0 };
    format!("{y:04}-{m:02}-{day:02}T{:02}:{:02}:{:02}Z", r / 3600, (r % 3600) / 60, r % 60)
}

fn log(ctx: &Ctx, name: &str, msg: &str) {
    let line = format!("{} {name}: {msg}", stamp());
    println!("{line}");
    if let Some(f) = &ctx.cfg.log_file {
        let p = expand(f);
        if let Some(d) = p.parent() {
            let _ = std::fs::create_dir_all(d);
        }
        if let Ok(mut fh) = std::fs::OpenOptions::new().create(true).append(true).open(p) {
            let _ = writeln!(fh, "{line}");
        }
    }
}

/// Run an operator hook with `C0MPUTE_AUTOSCALE_{NAME,INSTANCE,NODE}` set, so
/// one script can follow the node across a replacement.
/// `cmd` comes only from the operator's config file (checked by
/// `check_hook_config_trust`); values go in by env, never into the string.
async fn sh(cmd: &str, n: &NodeCfg, instance: &str) -> Option<i32> {
    let fut = tokio::process::Command::new("sh").arg("-c").arg(cmd)
        .env("C0MPUTE_AUTOSCALE_NAME", &n.name).env("C0MPUTE_AUTOSCALE_INSTANCE", instance).env("C0MPUTE_AUTOSCALE_NODE", &n.node).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).status();
    match tokio::time::timeout(Duration::from_secs(60), fut).await {
        Ok(Ok(s)) => s.code(),
        _ => None,
    }
}

async fn report(ctx: &Ctx, n: &NodeCfg, st: &mut NodeState, force: bool) {
    if !ctx.cfg.report || (ctx.dry_run && !ctx.watch) {
        return;
    }
    let now = now_ms();
    if !force && now.saturating_sub(st.last_report_ms) < 10 * 60_000 {
        return;
    }
    let Ok(key) = crate::ai_chat::require_key() else { return };
    let body = json!({
        "node": n.node, "provider": n.provider, "instance": st.instance.clone().unwrap_or_else(|| n.instance.clone()),
        "state": st.phase.as_str(), "reason": st.reason.chars().take(300).collect::<String>(), "at_ms": st.since_ms,
        "saved_usd": ((if ctx.watch { st.would_save_usd } else { st.saved_usd }) * 10_000.0).round() / 10_000.0,
        "running_usd_per_hour": st.running_usd_h, "stopped_usd_per_hour": st.stopped_usd_h,
        "idle_minutes": n.idle_minutes, "models": n.models,
    });
    let r = ctx.http.post(format!("{}/api/v1/operator/autoscale", ctx.site)).bearer_auth(key).json(&body).timeout(Duration::from_secs(15)).send().await;
    match r {
        Ok(r) if r.status().is_success() => st.last_report_ms = now,
        Ok(r) => eprintln!("autoscale: report for {} -> HTTP {}", n.name, r.status().as_u16()),
        Err(e) => eprintln!("autoscale: report for {}: {e}", n.name),
    }
}

fn transition(ctx: &Ctx, n: &NodeCfg, st: &mut NodeState, phase: Phase, reason: String) {
    log(ctx, &n.name, &format!("{} -> {}: {reason}", st.phase.as_str(), phase.as_str()));
    st.phase = phase;
    st.reason = reason;
    st.since_ms = now_ms();
}

async fn tick(ctx: &Ctx, n: &NodeCfg, st: &mut NodeState) -> Result<()> {
    if n.dry_run && !ctx.dry_run {
        let dry = Ctx { cfg: ctx.cfg.clone(), site: ctx.site.clone(), http: ctx.http.clone(), dry_run: true, verbose: ctx.verbose, watch: true, rent_block: ctx.rent_block.clone() };
        return Box::pin(tick(&dry, n, st)).await;
    }
    let now = now_ms();
    let instance = st.instance.clone().unwrap_or_else(|| n.instance.clone());
    st.instance = Some(instance.clone());
    let prov = Provider::new(n, ctx.http.clone())?;
    let ps = prov.status(&instance).await?;
    if let Some(r) = ps.running_usd_h.or(n.usd_per_hour) {
        st.running_usd_h = Some(r);
    }
    if let Some(s) = ps.stopped_usd_h.or(n.stopped_usd_per_hour) {
        st.stopped_usd_h = Some(s);
    }
    // Savings accrue while the provider says stopped.
    if st.last_tick_ms > 0 && ps.state == PState::Stopped && !ctx.dry_run {
        let hours = now.saturating_sub(st.last_tick_ms) as f64 / 3_600_000.0;
        let rate = st.running_usd_h.unwrap_or(0.0) - st.stopped_usd_h.unwrap_or(0.0);
        if rate > 0.0 && hours < 1.0 {
            st.saved_usd += rate * hours;
        }
    }
    if !ctx.dry_run {
        st.last_tick_ms = now;
    }

    let signal = match fetch_signal(&ctx.http, &ctx.site, n).await {
        Ok(s) => Some(s),
        Err(e) => {
            log(ctx, &n.name, &format!("no network signal ({e}); holding"));
            None
        }
    };

    // A replacement in progress has its own clock.
    if st.phase == Phase::Replacing {
        return replacing(ctx, n, st, &prov, signal.as_ref()).await;
    }
    if st.phase == Phase::Error {
        report(ctx, n, st, false).await;
        return Ok(());
    }
    if ps.state == PState::Gone {
        transition(ctx, n, st, Phase::Error, format!("instance {instance} is gone at {}", n.provider));
        report(ctx, n, st, true).await;
        return Ok(());
    }

    let busy = match (&n.busy_cmd, ps.state) {
        (Some(c), PState::Running) if st.phase == Phase::Running => sh(c, n, &instance).await != Some(1),
        _ => false,
    };
    let action = decide(&Inputs { cfg: n, st, provider: ps.state, signal: signal.as_ref(), busy, now });
    if ctx.dry_run {
        if ctx.verbose {
            log(ctx, &n.name, &format!("[dry-run] provider {:?} ({}), phase {}, would: {action:?}", ps.state, ps.detail, st.phase.as_str()));
        }
        if !ctx.watch {
            return Ok(());
        }
        // Watch only: follow what the provider reports, never act; log each
        // change in what it would do, and tally what its stops would save.
        match &action {
            Action::Up(_) => {
                st.started_at_ms = now;
                transition(ctx, n, st, Phase::Running, "[dry-run] running".into());
            }
            Action::Down => transition(ctx, n, st, Phase::Stopped, "[dry-run] provider reports it stopped".into()),
            _ => {}
        }
        let kind = match &action {
            Action::Stop(_) => "stop",
            Action::Start(_) => "start",
            Action::StartTimedOut(_) => "timeout",
            _ => "hold",
        };
        if kind == "stop" && st.would == "stop" && st.last_tick_ms > 0 {
            let hours = now.saturating_sub(st.last_tick_ms) as f64 / 3_600_000.0;
            let rate = st.running_usd_h.unwrap_or(0.0) - st.stopped_usd_h.unwrap_or(0.0);
            if rate > 0.0 && hours < 1.0 {
                st.would_save_usd += rate * hours;
            }
        }
        if kind != st.would {
            let what = match &action {
                Action::Stop(w) | Action::Start(w) | Action::StartTimedOut(w) => format!("would {kind}: {w}"),
                _ => "would hold (busy or demand)".to_string(),
            };
            log(ctx, &n.name, &format!("[dry-run] {what} (would have saved ${:.2} so far)", st.would_save_usd));
            st.would = kind.to_string();
            st.reason = format!("[dry-run] {what}");
            report(ctx, n, st, true).await;
        }
        st.last_tick_ms = now;
        report(ctx, n, st, false).await;
        return Ok(());
    }
    match action {
        Action::Nothing => {}
        Action::Start(why) => {
            if let Err(e) = prov.set_running(&instance, true).await {
                // Vast refuses a start outright when another renter holds the host's GPU
                // ("Required resources are currently unavailable, state change queued").
                // That never reaches the boot timeout, so without this the node retried
                // every minute for hours while its jobs waited. Treat it as a failed start.
                if n.replace.is_some() && host_unavailable(&e) {
                    st.start_issued_ms = now;
                    transition(ctx, n, st, Phase::Replacing, format!("start: {why}; host GPU taken ({e:#}); renting a replacement"));
                    report(ctx, n, st, true).await;
                    return replacing(ctx, n, st, &prov, signal.as_ref()).await;
                }
                return Err(e);
            }
            st.start_issued_ms = now;
            transition(ctx, n, st, Phase::Starting, format!("start: {why}"));
            report(ctx, n, st, true).await;
        }
        Action::Stop(why) => {
            if let Some(c) = &n.pre_stop_cmd {
                let ok = sh(c, n, &instance).await;
                log(ctx, &n.name, &format!("pre_stop_cmd: {}", match ok { Some(0) => "ok", Some(_) => "failed", None => "timed out" }));
                // A job could have landed while the worker wound down: let it finish.
                if let Ok(s) = fetch_signal(&ctx.http, &ctx.site, n).await
                    && s.node.in_flight > 0
                {
                    log(ctx, &n.name, "a job is in flight after pre_stop_cmd; stopping on a later pass");
                    return Ok(());
                }
            }
            prov.set_running(&instance, false).await?;
            transition(ctx, n, st, Phase::Stopped, format!("stop: {why}"));
            report(ctx, n, st, true).await;
        }
        Action::Up(cold) => {
            st.started_at_ms = now;
            let why = match cold {
                Some(s) => {
                    st.cold_starts_s.push(s);
                    if st.cold_starts_s.len() > 10 {
                        st.cold_starts_s.remove(0);
                    }
                    format!("serving {} {s} s after the start", n.models.join(", "))
                }
                None => "found running".to_string(),
            };
            transition(ctx, n, st, Phase::Running, why);
            report(ctx, n, st, true).await;
        }
        Action::Down => {
            transition(ctx, n, st, Phase::Stopped, "provider reports it stopped".into());
            report(ctx, n, st, true).await;
        }
        Action::StartTimedOut(why) => {
            if n.replace.is_some() {
                transition(ctx, n, st, Phase::Replacing, format!("{why}; renting a replacement"));
                report(ctx, n, st, true).await;
                return replacing(ctx, n, st, &prov, signal.as_ref()).await;
            }
            transition(ctx, n, st, Phase::Error, why);
            report(ctx, n, st, true).await;
        }
    }
    report(ctx, n, st, false).await;
    Ok(())
}

/// Vast's refusal when another renter holds the host's GPU, so a stopped
/// instance cannot start until they leave (which may be never).
fn host_unavailable(e: &anyhow::Error) -> bool {
    let s = format!("{e:#}").to_ascii_lowercase();
    s.contains("vast refused") && s.contains("resources are currently unavailable")
}

/// Vast: rent a replacement (once), wait for it to serve the same node, then
/// destroy the instance that never came up. Gives up (and destroys the
/// replacement) after two boot timeouts.
async fn replacing(ctx: &Ctx, n: &NodeCfg, st: &mut NodeState, prov: &Provider, sig: Option<&Signal>) -> Result<()> {
    let Some(r) = &n.replace else {
        transition(ctx, n, st, Phase::Error, "replacing without [node.replace]".into());
        return Ok(());
    };
    let now = now_ms();
    let old = st.instance.clone().unwrap_or_else(|| n.instance.clone());
    match st.replacement.clone() {
        None => {
            // The old one may have come up after all.
            if prov.status(&old).await?.state == PState::Running && sig.is_some_and(|s| s.serving(&n.models)) {
                st.started_at_ms = now;
                transition(ctx, n, st, Phase::Running, "came up late; no replacement needed".into());
                return Ok(());
            }
            if let Some(why) = ctx.rent_blocked() {
                let msg = format!("waiting to rent a replacement: {why}");
                if st.reason != msg {
                    log(ctx, &n.name, &msg);
                    st.reason = msg;
                    report(ctx, n, st, true).await;
                }
                return Ok(());
            }
            let offers = prov.vast_offers(r).await?;
            let Some((offer, price, desc)) = offers.first().cloned() else {
                transition(ctx, n, st, Phase::Error, format!("no offer for {:?} at or under ${}/h", r.gpus, r.max_usd_per_hour));
                report(ctx, n, st, true).await;
                return Ok(());
            };
            if price > r.max_usd_per_hour {
                bail!("offer over the cap");
            }
            let mut env = BTreeMap::new();
            if let Some(f) = &r.identity_file {
                use base64::Engine;
                let k = std::fs::read(expand(f)).with_context(|| format!("read {f}"))?;
                env.insert("C0MPUTE_IDENTITY_KEY_B64".to_string(), base64::engine::general_purpose::STANDARD.encode(k));
            }
            if let Some(f) = &r.account_file {
                use base64::Engine;
                let a = std::fs::read(expand(f)).with_context(|| format!("read {f}"))?;
                env.insert("C0MPUTE_ACCOUNT_JSON_B64".to_string(), base64::engine::general_purpose::STANDARD.encode(a));
            }
            let label = r.label.clone().unwrap_or_else(|| format!("c0mpute-autoscale {}", n.name));
            let id = prov.vast_create(offer, r, env, &label).await?;
            log(ctx, &n.name, &format!("rented replacement {id} (offer {offer}, {desc}, ${price:.4}/h)"));
            st.replacement = Some(Replacement { instance: id, created_ms: now, usd_per_hour: price });
            report(ctx, n, st, true).await;
        }
        Some(rep) => {
            let ps = prov.status(&rep.instance).await?;
            if ps.state == PState::Running && sig.is_some_and(|s| s.serving(&n.models)) {
                log(ctx, &n.name, &format!("replacement {} serves {}; destroying {old}", rep.instance, n.models.join(", ")));
                if let Err(e) = prov.vast_destroy(&old).await {
                    log(ctx, &n.name, &format!("destroy {old} failed: {e:#} (destroy it by hand)"));
                }
                st.instance = Some(rep.instance.clone());
                st.replacement = None;
                st.started_at_ms = now;
                st.running_usd_h = Some(rep.usd_per_hour);
                st.cold_starts_s.push(now.saturating_sub(st.start_issued_ms) / 1000);
                transition(ctx, n, st, Phase::Running, format!("replaced {old} with {}", rep.instance));
                report(ctx, n, st, true).await;
            } else if now.saturating_sub(rep.created_ms) > 2 * n.boot_timeout_minutes * 60_000 {
                log(ctx, &n.name, &format!("replacement {} not serving after {} min; destroying it", rep.instance, 2 * n.boot_timeout_minutes));
                let _ = prov.vast_destroy(&rep.instance).await;
                st.replacement = None;
                transition(ctx, n, st, Phase::Error, "the replacement did not come up either; needs a person (`c0mpute autoscale reset`)".into());
                report(ctx, n, st, true).await;
            }
        }
    }
    Ok(())
}

// ─── [billing]: the prepaid balance guard ─────────────────────────────────

pub const VAST_TOPUP_URL: &str = "https://cloud.vast.ai/billing/";

/// Why nothing may be rented at this balance and burn, or None.
pub fn rent_block(b: &BillingCfg, available_usd: f64, burn_usd_h: f64) -> Option<String> {
    if available_usd <= b.floor_usd {
        return Some(format!("Vast credit ${available_usd:.2} is at or under the ${:.2} floor", b.floor_usd));
    }
    if burn_usd_h > 0.0 {
        let runway = available_usd / burn_usd_h;
        if runway < b.min_runway_hours {
            return Some(format!(
                "Vast credit ${available_usd:.2} lasts {runway:.1} h at ${burn_usd_h:.3}/h (needs {} h)",
                b.min_runway_hours
            ));
        }
    }
    None
}

/// $/h the account burns now: running nodes at their rate, stopped Vast
/// nodes at their disk rate, plus every rented pool node.
fn burn_usd_h(states: &BTreeMap<String, NodeState>, cfg: &Config, pools: &PoolFile) -> f64 {
    let nodes: f64 = cfg
        .nodes
        .iter()
        .filter(|n| n.provider == "vast")
        .filter_map(|n| states.get(&n.name))
        .map(|st| match st.phase {
            Phase::Running | Phase::Starting | Phase::Replacing => st.running_usd_h.unwrap_or(0.0),
            _ => st.stopped_usd_h.unwrap_or(0.0),
        })
        .sum();
    nodes + pools.pools.values().flat_map(|p| p.members.iter()).map(|m| m.usd_per_hour).sum::<f64>()
}

async fn billing_pass(ctx: &Ctx, states: &BTreeMap<String, NodeState>, pools: &mut PoolFile) {
    let Some(b) = &ctx.cfg.billing else { return };
    let set = |v: Option<String>| {
        if let Ok(mut g) = ctx.rent_block.lock() {
            *g = v;
        }
    };
    let available = match Provider::vast("billing", b.api_key_file.as_deref(), b.api_key_env.as_deref(), ctx.http.clone()) {
        Ok(p) => p.vast_funds().await,
        Err(e) => Err(e),
    };
    let available = match available {
        Ok(a) => a,
        Err(e) => {
            // Cannot see the balance: do not rent blind.
            set(Some(format!("Vast balance unreadable ({e:#})")));
            log(ctx, "billing", &format!("balance unreadable, renting held: {e:#}"));
            return;
        }
    };
    let burn = burn_usd_h(states, &ctx.cfg, pools);
    pools.credit_usd = Some(available);
    pools.burn_usd_h = burn;
    let block = rent_block(b, available, burn);
    let was = ctx.rent_blocked();
    if block.is_some() != was.is_some() {
        log(ctx, "billing", &match &block {
            Some(w) => format!("renting held: {w}; add crypto credit at {VAST_TOPUP_URL}"),
            None => format!("renting allowed again: credit ${available:.2}, burn ${burn:.3}/h"),
        });
    }
    set(block.clone());
    let Some(why) = block else { return };
    let now = now_ms();
    if ctx.dry_run || now.saturating_sub(pools.last_alert_ms) < (b.alert_every_hours * 3_600_000.0) as u64 {
        return;
    }
    pools.last_alert_ms = now;
    let Some(cmd) = &b.low_balance_cmd else { return };
    let runway = if burn > 0.0 { available.max(0.0) / burn } else { f64::INFINITY };
    let need = b.topup_usd.max(b.floor_usd - available + burn * b.min_runway_hours);
    // `cmd` is the operator's own `low_balance_cmd`, run as written (see
    // `check_hook_config_trust`); every runtime value goes in by env, never
    // into the command string.
    let fut = tokio::process::Command::new("sh")
        .arg("-c")
        .arg(cmd)
        .env("C0MPUTE_AUTOSCALE_CREDIT_USD", format!("{available:.2}"))
        .env("C0MPUTE_AUTOSCALE_BURN_USD_H", format!("{burn:.4}"))
        .env("C0MPUTE_AUTOSCALE_RUNWAY_H", if runway.is_finite() { format!("{runway:.1}") } else { "inf".into() })
        .env("C0MPUTE_AUTOSCALE_TOPUP_USD", format!("{:.0}", need.ceil()))
        .env("C0MPUTE_AUTOSCALE_TOPUP_URL", VAST_TOPUP_URL)
        .env("C0MPUTE_AUTOSCALE_REASON", env_safe(&why))
        .stdin(std::process::Stdio::null())
        .status();
    let r = tokio::time::timeout(Duration::from_secs(60), fut).await;
    log(ctx, "billing", &format!("low_balance_cmd: {}", match r { Ok(Ok(s)) if s.success() => "ok".into(), Ok(Ok(s)) => format!("exit {:?}", s.code()), _ => "failed or timed out".into() }));
}

// ─── [[pool]]: elastic nodes ──────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
pub struct PoolFile {
    #[serde(default)]
    pub pools: BTreeMap<String, PoolState>,
    #[serde(default)]
    pub last_alert_ms: u64,
    #[serde(default)]
    pub credit_usd: Option<f64>,
    #[serde(default)]
    pub burn_usd_h: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
pub struct PoolState {
    #[serde(default)]
    pub members: Vec<Member>,
    /// When the current run of waiting jobs began (0 = none waiting).
    #[serde(default)]
    pub demand_since_ms: u64,
    /// UTC day (ms / 86.4M) and what the pool spent on it.
    #[serde(default)]
    pub day: u64,
    #[serde(default)]
    pub spent_today_usd: f64,
    #[serde(default)]
    pub spent_total_usd: f64,
    #[serde(default)]
    pub last_tick_ms: u64,
    #[serde(default)]
    pub reason: String,
    /// Growth: the limits the governor set from profit, and when / why.
    #[serde(default)]
    pub eff_max_nodes: Option<u32>,
    #[serde(default)]
    pub eff_max_usd_per_day: Option<f64>,
    #[serde(default)]
    pub growth_at_ms: u64,
    #[serde(default)]
    pub growth: String,
}

/// The node cap in force: the governor's when growth is on, else the config's.
pub fn cap_nodes(p: &PoolCfg, ps: &PoolState) -> u32 {
    ps.eff_max_nodes.unwrap_or(p.max_nodes).clamp(1, p.max_nodes_ceiling.max(p.max_nodes))
}
/// The daily budget in force.
pub fn cap_usd(p: &PoolCfg, ps: &PoolState) -> f64 {
    ps.eff_max_usd_per_day.unwrap_or(p.max_usd_per_day).clamp(0.0, p.max_usd_per_day_ceiling.max(p.max_usd_per_day))
}

/**
 * The growth governor (pure): from trailing-7d earnings from other buyers and
 * the operator's fixed GPU spend, the pool's node cap and daily budget.
 * budget = seed + share x surplus / 7, surplus = earned - fixed spend (>= 0);
 * nodes = budget / (a node all day at the price cap), never under max_nodes.
 */
pub fn growth_limits(p: &PoolCfg, earned_7d: f64, fixed_spend_7d: f64) -> (u32, f64, String) {
    if p.reinvest_share <= 0.0 {
        return (p.max_nodes, p.max_usd_per_day, "growth off".into());
    }
    let surplus = (earned_7d - fixed_spend_7d.max(0.0)).max(0.0);
    let budget = (p.max_usd_per_day + p.reinvest_share * surplus / 7.0).min(p.max_usd_per_day_ceiling);
    let node_day = (p.rent.max_usd_per_hour * 24.0).max(0.01);
    let nodes = ((budget / node_day).floor() as u32).max(p.max_nodes).min(p.max_nodes_ceiling);
    let why = format!(
        "7d earned ${earned_7d:.2} - fixed GPU spend ${:.2} = surplus ${surplus:.2}; reinvest {:.0}% -> ${budget:.2}/day, {nodes} node(s)",
        fixed_spend_7d.max(0.0),
        p.reinvest_share * 100.0
    );
    (nodes, budget, why)
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Member {
    pub slot: u32,
    pub instance: String,
    /// The slot's peer id.
    pub node: String,
    pub usd_per_hour: f64,
    pub created_ms: u64,
    #[serde(default)]
    pub serving_since_ms: Option<u64>,
}

fn pools_path() -> PathBuf {
    c0mpute_core::config::data_dir().unwrap_or_else(|| PathBuf::from(".")).join("autoscale-pools.json")
}

fn load_pools() -> PoolFile {
    std::fs::read_to_string(pools_path()).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default()
}

fn save_pools(p: &PoolFile) -> Result<()> {
    let path = pools_path();
    if let Some(d) = path.parent() {
        std::fs::create_dir_all(d)?;
    }
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_vec_pretty(p)?)?;
    std::fs::rename(tmp, path)?;
    Ok(())
}

/// The slot's identity (created once, kept across rentals): (peer id, key bytes).
fn slot_identity(pool: &str, slot: u32) -> Result<(String, Vec<u8>)> {
    let dir = c0mpute_core::config::data_dir()
        .ok_or_else(|| anyhow!("no data dir"))?
        .join("autoscale-pools")
        .join(pool.replace(['/', '\\', '.'], "_"))
        .join(format!("slot-{slot}"));
    let kp = c0mpute_net::identity::load_or_create(&dir)?;
    let bytes = std::fs::read(dir.join("identity.key"))?;
    Ok((kp.public().to_peer_id().to_string(), bytes))
}

/// Accrue spend since the last pass and roll the UTC day.
pub fn accrue(ps: &mut PoolState, now: u64) {
    let day = now / 86_400_000;
    if ps.last_tick_ms > 0 {
        let hours = now.saturating_sub(ps.last_tick_ms) as f64 / 3_600_000.0;
        // A gap over an hour (the loop was down) still billed: count it.
        let cost: f64 = ps.members.iter().map(|m| m.usd_per_hour * hours).sum();
        if ps.day != day {
            ps.spent_today_usd = 0.0;
        }
        ps.spent_today_usd += cost;
        ps.spent_total_usd += cost;
    }
    ps.day = day;
    ps.last_tick_ms = now;
}

/// May the pool rent one more node now? Err = why not.
pub fn scale_out_ok(p: &PoolCfg, ps: &PoolState, waiting: u64, now: u64, price: f64) -> std::result::Result<(), String> {
    if waiting < p.scale_out_waiting {
        return Err(format!("{waiting} waiting (needs {})", p.scale_out_waiting));
    }
    if ps.demand_since_ms == 0 || now.saturating_sub(ps.demand_since_ms) < p.scale_out_minutes * 60_000 {
        return Err(format!("demand not yet sustained {} min", p.scale_out_minutes));
    }
    if ps.members.len() as u32 >= cap_nodes(p, ps) {
        return Err(format!("at max_nodes {}", cap_nodes(p, ps)));
    }
    if ps.members.iter().any(|m| m.serving_since_ms.is_none()) {
        return Err("a node is still booting".into());
    }
    let burn: f64 = ps.members.iter().map(|m| m.usd_per_hour).sum::<f64>() + price;
    if ps.spent_today_usd + burn > cap_usd(p, ps) {
        return Err(format!("daily cap: ${:.2} spent + ${burn:.3}/h would pass ${:.2}", ps.spent_today_usd, cap_usd(p, ps)));
    }
    Ok(())
}

/// Trailing-7d (earned from others, spend) on c0mpute.com for this operator.
async fn earnings_7d(ctx: &Ctx) -> Result<(f64, f64)> {
    let key = crate::ai_chat::require_key()?;
    let v: Value = ctx
        .http
        .get(format!("{}/api/v1/operator/earnings", ctx.site))
        .query(&[("range", "7d")])
        .bearer_auth(key)
        .timeout(Duration::from_secs(20))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    let t = v.get("totals").ok_or_else(|| anyhow!("earnings: no totals"))?;
    let f = |k: &str| t.get(k).and_then(Value::as_f64).unwrap_or(0.0);
    Ok((f("earned_usd"), f("spend_usd")))
}

/// Payback gate: Ok when off or when 7d earnings cover `multiple` x (7d rent + a week of the new node).
pub fn payback_ok(multiple: f64, earned_7d: f64, spend_7d: f64, price: f64) -> std::result::Result<(), String> {
    if multiple <= 0.0 {
        return Ok(());
    }
    let need = multiple * (spend_7d + price * 168.0);
    if earned_7d >= need {
        Ok(())
    } else {
        Err(format!("payback: 7d earned ${earned_7d:.2} < {multiple}x (7d rent ${spend_7d:.2} + new node ${:.2}/wk) = ${need:.2}", price * 168.0))
    }
}

fn pool_log(ctx: &Ctx, p: &PoolCfg, ps: &mut PoolState, msg: String) {
    if ps.reason != msg {
        log(ctx, &format!("pool {}", p.name), &msg);
        ps.reason = msg;
    }
}

/// Refresh the pool's limits from profit (hourly). Unreadable earnings fall back to the seed limits.
async fn govern(ctx: &Ctx, p: &PoolCfg, ps: &mut PoolState) {
    ps.growth_at_ms = now_ms();
    let (nodes, budget, why) = match earnings_7d(ctx).await {
        Ok((earned, spend)) => growth_limits(p, earned, spend),
        Err(e) => (p.max_nodes, p.max_usd_per_day, format!("earnings unreadable ({e:#}); seed limits")),
    };
    if ps.eff_max_nodes != Some(nodes) || ps.eff_max_usd_per_day.map(|b| (b - budget).abs() > 0.005) != Some(false) {
        log(ctx, &format!("pool {}", p.name), &format!("growth: {why}"));
    }
    ps.eff_max_nodes = Some(nodes);
    ps.eff_max_usd_per_day = Some(budget);
    ps.growth = why;
}

/// Put a pool box on the operator's dashboard (and account), so what it earns counts as profit.
async fn report_member(ctx: &Ctx, p: &PoolCfg, m: &Member, state: &str) {
    if !ctx.cfg.report || ctx.dry_run || p.dry_run {
        return;
    }
    let Ok(key) = crate::ai_chat::require_key() else { return };
    let body = json!({
        "node": m.node, "provider": "vast", "instance": m.instance, "state": state,
        "reason": format!("pool {} slot {}", p.name, m.slot), "at_ms": now_ms(), "saved_usd": 0.0,
        "running_usd_per_hour": m.usd_per_hour, "stopped_usd_per_hour": 0.0,
        "idle_minutes": p.idle_minutes, "models": p.models,
    });
    let _ = ctx.http.post(format!("{}/api/v1/operator/autoscale", ctx.site)).bearer_auth(key).json(&body).timeout(Duration::from_secs(15)).send().await;
}

async fn pool_tick(ctx: &Ctx, p: &PoolCfg, ps: &mut PoolState) -> Result<()> {
    let now = now_ms();
    let dry = ctx.dry_run || p.dry_run;
    if !dry {
        accrue(ps, now);
    }
    let prov = Provider::vast(&p.name, p.api_key_file.as_deref(), p.api_key_env.as_deref(), ctx.http.clone())?;
    let name = format!("pool {}", p.name);

    // Daily cap reached: tear the pool down.
    if p.reinvest_share > 0.0 && now.saturating_sub(ps.growth_at_ms) >= 3_600_000 {
        govern(ctx, p, ps).await;
    }
    let budget = cap_usd(p, ps);
    if ps.spent_today_usd >= budget && !ps.members.is_empty() && !dry {
        for m in std::mem::take(&mut ps.members) {
            let r = prov.vast_destroy(&m.instance).await;
            log(ctx, &name, &format!("daily cap ${budget:.2} reached: destroyed {} ({})", m.instance, if r.is_ok() { "ok" } else { "FAILED, destroy by hand" }));
        }
    }

    // Each member: gone, never came up, came up, or idle.
    let mut keep = Vec::new();
    for mut m in std::mem::take(&mut ps.members) {
        let st = prov.status(&m.instance).await.map(|s| s.state).unwrap_or(PState::Unknown);
        if st == PState::Gone {
            log(ctx, &name, &format!("slot {} instance {} is gone", m.slot, m.instance));
            continue;
        }
        let sig = fetch_signal_for(&ctx.http, &ctx.site, &m.node, &p.models, p.idle_minutes).await.ok();
        let serving = st == PState::Running && sig.as_ref().is_some_and(|s| s.serving(&p.models));
        match m.serving_since_ms {
            None if serving => {
                m.serving_since_ms = Some(now);
                report_member(ctx, p, &m, "running").await;
                log(ctx, &name, &format!("slot {} ({}) serving {} s after the rent", m.slot, m.instance, now.saturating_sub(m.created_ms) / 1000));
            }
            None if now.saturating_sub(m.created_ms) > p.boot_timeout_minutes * 60_000 => {
                if !dry {
                    let _ = prov.vast_destroy(&m.instance).await;
                }
                log(ctx, &name, &format!("slot {} ({}) not serving after {} min; destroyed", m.slot, m.instance, p.boot_timeout_minutes));
                continue;
            }
            Some(up) => {
                if let Some(s) = &sig {
                    let last = s.last_activity_ms().unwrap_or(0).max(up);
                    let idle = now.saturating_sub(last);
                    if s.demand().is_none()
                        && s.node.in_flight == 0
                        && now.saturating_sub(up) >= p.min_run_minutes * 60_000
                        && idle >= p.idle_minutes * 60_000
                    {
                        if dry {
                            pool_log(ctx, p, ps, format!("[dry-run] would destroy idle slot {} ({})", m.slot, m.instance));
                        } else {
                            let r = prov.vast_destroy(&m.instance).await;
                            log(ctx, &name, &format!("slot {} ({}) idle {} min: destroyed ({})", m.slot, m.instance, idle / 60_000, if r.is_ok() { "ok" } else { "FAILED" }));
                            if r.is_ok() {
                                continue;
                            }
                        }
                    }
                }
            }
            _ => {}
        }
        keep.push(m);
    }
    ps.members = keep;

    // Demand for the pool's models (the node in the query only shapes the node half).
    let (probe, _) = slot_identity(&p.name, 0)?;
    let sig = match fetch_signal_for(&ctx.http, &ctx.site, &probe, &p.models, p.idle_minutes).await {
        Ok(s) => s,
        Err(e) => {
            pool_log(ctx, p, ps, format!("no network signal ({e:#}); holding"));
            return Ok(());
        }
    };
    let waiting: u64 = p.models.iter().filter_map(|m| sig.models.get(m)).map(|d| d.waiting).sum();
    if waiting >= p.scale_out_waiting {
        if ps.demand_since_ms == 0 {
            ps.demand_since_ms = now;
        }
    } else {
        ps.demand_since_ms = 0;
    }

    if let Err(why) = scale_out_ok(p, ps, waiting, now, p.rent.max_usd_per_hour) {
        if waiting > 0 {
            pool_log(ctx, p, ps, format!("holding: {why}"));
        }
        return Ok(());
    }
    if let Some(why) = ctx.rent_blocked() {
        pool_log(ctx, p, ps, format!("{waiting} waiting, not renting: {why}"));
        return Ok(());
    }
    let offers = prov.vast_offers(&p.rent).await?;
    let Some((offer, price, desc)) = offers.first().cloned() else {
        pool_log(ctx, p, ps, format!("{waiting} waiting, no offer for {:?} at or under ${}/h", p.rent.gpus, p.rent.max_usd_per_hour));
        return Ok(());
    };
    if p.payback_multiple > 0.0 {
        match earnings_7d(ctx).await {
            Ok((earned, spend)) => {
                if let Err(why) = payback_ok(p.payback_multiple, earned, spend, price) {
                    pool_log(ctx, p, ps, format!("{waiting} waiting, not renting: {why}"));
                    return Ok(());
                }
            }
            Err(e) => {
                pool_log(ctx, p, ps, format!("{waiting} waiting, not renting: earnings unreadable ({e:#})"));
                return Ok(());
            }
        }
    }
    let used: Vec<u32> = ps.members.iter().map(|m| m.slot).collect();
    let slot = (0..cap_nodes(p, ps)).find(|s| !used.contains(s)).unwrap_or(0);
    let (peer, key) = slot_identity(&p.name, slot)?;
    if dry {
        pool_log(ctx, p, ps, format!("[dry-run] would rent slot {slot} on offer {offer} ({desc}, ${price:.4}/h) for {waiting} waiting"));
        return Ok(());
    }
    use base64::Engine;
    let mut env = BTreeMap::new();
    env.insert("C0MPUTE_IDENTITY_KEY_B64".to_string(), base64::engine::general_purpose::STANDARD.encode(key));
    let label = format!("{} pool {} slot {slot}", p.rent.label.clone().unwrap_or_else(|| "c0mpute-autoscale".into()), p.name);
    let id = prov.vast_create(offer, &p.rent, env, &label).await?;
    log(ctx, &name, &format!("rented slot {slot} = {id} (offer {offer}, {desc}, ${price:.4}/h) for {waiting} waiting job(s)"));
    let member = Member { slot, instance: id, node: peer, usd_per_hour: price, created_ms: now, serving_since_ms: None };
    report_member(ctx, p, &member, "starting").await;
    ps.members.push(member);
    ps.demand_since_ms = 0;
    ps.reason = format!("rented slot {slot}");
    Ok(())
}

fn load_config(path: &Path) -> Result<Config> {
    let text = std::fs::read_to_string(path).with_context(|| format!("read {} (run `c0mpute autoscale init`)", path.display()))?;
    let cfg = parse_config(&text)?;
    if cfg.has_hooks() {
        check_hook_config_trust(path)?;
    }
    Ok(cfg)
}

impl Config {
    /// True when the file carries a shell hook (`busy_cmd`, `pre_stop_cmd`,
    /// `low_balance_cmd`) that `autoscale` will run.
    fn has_hooks(&self) -> bool {
        self.billing.as_ref().is_some_and(|b| b.low_balance_cmd.is_some())
            || self.nodes.iter().any(|n| n.busy_cmd.is_some() || n.pre_stop_cmd.is_some())
    }
}

/// Hook commands are run through `sh -c` exactly as written, like a crontab
/// line: the config file is the trust boundary, and nothing from the network
/// or a provider is ever interpolated into them (runtime values reach the
/// hook only as `C0MPUTE_AUTOSCALE_*` environment variables). So the file
/// must be as private as an SSH key: owned by us (or root) and writable by
/// nobody else. Otherwise anyone who could edit it could run commands as us.
#[cfg(unix)]
fn check_hook_config_trust(path: &Path) -> Result<()> {
    use std::os::unix::fs::MetadataExt;
    let m = std::fs::metadata(path).with_context(|| format!("stat {}", path.display()))?;
    // SAFETY: geteuid has no preconditions and cannot fail.
    let me = unsafe { libc::geteuid() };
    hook_config_trust(m.mode(), m.uid(), me).map_err(|why| {
        anyhow!("{}: {why}; it holds shell hooks, so fix it with `chmod 600 {0}` (and chown it to yourself)", path.display())
    })
}

#[cfg(not(unix))]
fn check_hook_config_trust(_path: &Path) -> Result<()> {
    Ok(())
}

/// Pure check behind [`check_hook_config_trust`]: `mode` and `owner` of the
/// config file, `me` the effective uid running autoscale.
#[cfg_attr(not(unix), allow(dead_code))]
fn hook_config_trust(mode: u32, owner: u32, me: u32) -> std::result::Result<(), String> {
    if owner != me && owner != 0 {
        return Err(format!("owned by uid {owner}, not by you (uid {me}) or root"));
    }
    if mode & 0o022 != 0 {
        return Err(format!("group- or world-writable (mode {:o})", mode & 0o777));
    }
    Ok(())
}

/// Text from a provider error can end up in a hook's environment: drop
/// control characters so a hook that logs or echoes it cannot be fed
/// terminal escapes or forged log lines.
fn env_safe(s: &str) -> String {
    s.chars().map(|c| if c.is_control() { ' ' } else { c }).collect()
}

pub async fn run(args: AutoscaleArgs) -> Result<()> {
    let path = args.config.clone().unwrap_or_else(default_config_path);
    if let AutoscaleCmd::Init = args.cmd {
        if path.exists() {
            println!("{} exists; not touching it", path.display());
            return Ok(());
        }
        if let Some(d) = path.parent() {
            std::fs::create_dir_all(d)?;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            let mut f = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&path)?;
            f.write_all(EXAMPLE.as_bytes())?;
        }
        #[cfg(not(unix))]
        std::fs::write(&path, EXAMPLE)?;
        println!("wrote {}: edit it, then `c0mpute autoscale once --dry-run`", path.display());
        return Ok(());
    }
    let cfg = load_config(&path)?;
    let site = base_url(cfg.site.as_deref());
    let http = client()?;
    let mut states = load_state();
    let find = |name: &str| cfg.nodes.iter().find(|n| n.name == name).cloned().ok_or_else(|| anyhow!("no node named {name:?} in {}", path.display()));
    match args.cmd {
        AutoscaleCmd::Init => unreachable!(),
        AutoscaleCmd::Status { json: as_json } => {
            let mut out = Vec::new();
            for n in &cfg.nodes {
                let st = states.get(&n.name).cloned().unwrap_or_default();
                let inst = st.instance.clone().unwrap_or_else(|| n.instance.clone());
                let ps = match Provider::new(n, http.clone()) {
                    Ok(p) => p.status(&inst).await.map(|s| format!("{:?} ({})", s.state, s.detail)).unwrap_or_else(|e| format!("error: {e:#}")),
                    Err(e) => format!("error: {e:#}"),
                };
                let sig = fetch_signal(&http, &site, n).await.ok();
                if as_json {
                    out.push(json!({"name": n.name, "instance": inst, "phase": st.phase.as_str(), "reason": st.reason, "since_ms": st.since_ms,
                        "provider": ps, "saved_usd": st.saved_usd, "cold_starts_s": st.cold_starts_s,
                        "online": sig.as_ref().map(|s| s.node.online), "demand": sig.as_ref().and_then(Signal::demand)}));
                } else {
                    println!("{}  {} {}  phase={} since={}s ago  provider={}  saved=${:.2}  cold_starts={:?}\n  reason: {}\n  network: {}",
                        n.name, n.provider, inst, st.phase.as_str(), if st.since_ms == 0 { 0 } else { now_ms().saturating_sub(st.since_ms) / 1000 }, ps, if n.dry_run { st.would_save_usd } else { st.saved_usd }, st.cold_starts_s, st.reason,
                        match &sig { Some(s) => format!("online={} in_flight={} serves={:?} demand={}", s.node.online, s.node.in_flight, s.node.serves, s.demand().unwrap_or_else(|| "none".into())), None => "unavailable".into() });
                }
            }
            let pools = load_pools();
            if let Some(b) = &cfg.billing {
                let credit = match Provider::vast("billing", b.api_key_file.as_deref(), b.api_key_env.as_deref(), http.clone()) {
                    Ok(p) => p.vast_funds().await.ok(),
                    Err(_) => None,
                };
                let burn = burn_usd_h(&states, &cfg, &pools);
                let block = credit.and_then(|c| rent_block(b, c, burn));
                if as_json {
                    out.push(json!({"billing": {"credit_usd": credit, "burn_usd_h": burn, "rent_blocked": block, "topup_url": VAST_TOPUP_URL}}));
                } else {
                    println!("billing  vast credit={}  burn=${burn:.3}/h  runway={}  renting={}",
                        credit.map(|c| format!("${c:.2}")).unwrap_or_else(|| "unreadable".into()),
                        match credit { Some(c) if burn > 0.0 => format!("{:.1} h", c.max(0.0) / burn), _ => "-".into() },
                        match &block { Some(w) => format!("HELD ({w}); add crypto credit at {VAST_TOPUP_URL}"), None => "allowed".into() });
                }
            }
            for p in &cfg.pools {
                let ps = pools.pools.get(&p.name).cloned().unwrap_or_default();
                if as_json {
                    out.push(json!({"pool": p.name, "members": ps.members, "spent_today_usd": ps.spent_today_usd, "spent_total_usd": ps.spent_total_usd,
                        "max_usd_per_day": cap_usd(p, &ps), "max_nodes": cap_nodes(p, &ps), "growth": ps.growth, "reason": ps.reason}));
                } else {
                    println!("pool {}  {}/{} nodes  today=${:.2} of ${:.2}  total=${:.2}{}\n  reason: {}{}",
                        p.name, ps.members.len(), cap_nodes(p, &ps), ps.spent_today_usd, cap_usd(p, &ps), ps.spent_total_usd, if p.dry_run { "  [dry-run]" } else { "" }, ps.reason,
                        if ps.growth.is_empty() { String::new() } else { format!("\n  growth: {}", ps.growth) });
                    for m in &ps.members {
                        println!("  slot {} instance {} node {} ${:.4}/h {}", m.slot, m.instance, &m.node[m.node.len().saturating_sub(8)..], m.usd_per_hour,
                            if m.serving_since_ms.is_some() { "serving" } else { "booting" });
                    }
                }
            }
            if as_json {
                println!("{}", serde_json::to_string_pretty(&out)?);
            }
            Ok(())
        }
        AutoscaleCmd::Reset { name } => {
            let n = find(&name)?;
            let st = states.entry(n.name.clone()).or_default();
            st.phase = Phase::Unknown;
            st.reason = "reset by hand".into();
            st.replacement = None;
            save_state(&states)?;
            println!("{name}: reset");
            Ok(())
        }
        AutoscaleCmd::Start { ref name } | AutoscaleCmd::Stop { ref name } => {
            let on = matches!(args.cmd, AutoscaleCmd::Start { .. });
            let n = find(&name)?;
            let ctx = Ctx { cfg: cfg.clone(), site, http: http.clone(), dry_run: false, verbose: true, watch: false, rent_block: Default::default() };
            let st = states.entry(n.name.clone()).or_default();
            let inst = st.instance.clone().unwrap_or_else(|| n.instance.clone());
            Provider::new(&n, http)?.set_running(&inst, on).await?;
            if on {
                st.start_issued_ms = now_ms();
                transition(&ctx, &n, st, Phase::Starting, "start by hand".into());
            } else {
                transition(&ctx, &n, st, Phase::Stopped, "stop by hand".into());
            }
            report(&ctx, &n, st, true).await;
            save_state(&states)?;
            Ok(())
        }
        AutoscaleCmd::Once { dry_run } | AutoscaleCmd::Run { dry_run } => {
            let looping = matches!(args.cmd, AutoscaleCmd::Run { .. });
            let ctx = Ctx { cfg: cfg.clone(), site, http, dry_run, verbose: !looping, watch: false, rent_block: Default::default() };
            let mut pools = load_pools();
            loop {
                // The balance guard first: it decides whether anything may be rented this pass.
                billing_pass(&ctx, &states, &mut pools).await;
                for n in cfg.nodes.iter().filter(|n| n.enabled) {
                    let st = states.entry(n.name.clone()).or_default();
                    if let Err(e) = tick(&ctx, n, st).await {
                        log(&ctx, &n.name, &format!("error: {e:#}"));
                    }
                }
                for p in cfg.pools.iter().filter(|p| p.enabled) {
                    let ps = pools.pools.entry(p.name.clone()).or_default();
                    if let Err(e) = pool_tick(&ctx, p, ps).await {
                        log(&ctx, &format!("pool {}", p.name), &format!("error: {e:#}"));
                    }
                }
                if !dry_run {
                    save_state(&states)?;
                    save_pools(&pools)?;
                }
                if !looping {
                    return Ok(());
                }
                tokio::time::sleep(Duration::from_secs(cfg.interval_s.max(15))).await;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hook_config_must_be_private() {
        assert!(hook_config_trust(0o100600, 1000, 1000).is_ok());
        assert!(hook_config_trust(0o100644, 1000, 1000).is_ok());
        assert!(hook_config_trust(0o100600, 0, 1000).is_ok());
        assert!(hook_config_trust(0o100664, 1000, 1000).is_err());
        assert!(hook_config_trust(0o100606, 1000, 1000).is_err());
        assert!(hook_config_trust(0o100600, 1001, 1000).is_err());
    }

    #[test]
    fn hooks_detected_and_env_scrubbed() {
        let plain = parse_config("[[node]]\nname = \"g\"\nprovider = \"vast\"\ninstance = \"1\"\nnode = \"sdNT3kCN\"\nmodels = [\"m:9b\"]\n").unwrap();
        assert!(!plain.has_hooks());
        let hooked = parse_config("[[node]]\nname = \"g\"\nprovider = \"vast\"\ninstance = \"1\"\nnode = \"sdNT3kCN\"\nmodels = [\"m:9b\"]\nbusy_cmd = \"true\"\n").unwrap();
        assert!(hooked.has_hooks());
        assert_eq!(env_safe("a\x1b[2Jb\nc"), "a [2Jb c");
    }

    fn node() -> NodeCfg {
        parse_config(
            r#"
[[node]]
name = "g"
provider = "vast"
instance = "1"
node = "sdNT3kCN"
models = ["m:9b"]
"#,
        )
        .unwrap()
        .nodes
        .remove(0)
    }

    fn sig(online: bool, serves: bool, last: Option<u64>, in_flight: u64, waiting: u64, offers_2m: u64) -> Signal {
        let mut s = Signal::default();
        s.node.online = online;
        s.node.last_seen_s = Some(5);
        s.node.in_flight = in_flight;
        s.node.last_receipt_ms = last;
        if serves {
            s.node.serves = vec!["m:9b".into()];
        }
        s.models.insert("m:9b".into(), SigModel { offers_window: offers_2m, offers_2m, waiting, unserved_window: waiting });
        s
    }

    const M: u64 = 60_000;

    #[test]
    fn config_defaults_and_validation() {
        let n = node();
        assert_eq!((n.idle_minutes, n.min_run_minutes, n.boot_timeout_minutes), (20, 15, 8));
        assert!(parse_config(EXAMPLE).is_ok());
        assert!(parse_config("[[node]]\nname='a'\nprovider='aws'\ninstance='1'\nnode='sdNT3kCN'\nmodels=['m']").is_err());
        assert!(parse_config("[[node]]\nname='a'\nprovider='vast'\ninstance='1'\nnode='sdNT3kCN'\nmodels=[]").is_err());
        assert!(parse_config("[[node]]\nname='a'\nprovider='salad'\ninstance='g'\nnode='sdNT3kCN'\nmodels=['m']").is_err());
        assert!(parse_config("[[node]]\nname='a'\nprovider='vast'\ninstance='1'\nnode='sdNT3kCN'\nmodels=['m']\nbogus=1").is_err());
    }

    #[test]
    fn stopped_starts_on_waiting_or_recent_demand_only() {
        let n = node();
        let st = NodeState { phase: Phase::Stopped, ..Default::default() };
        let now = 100 * M;
        let go = |s: &Signal| decide(&Inputs { cfg: &n, st: &st, provider: PState::Stopped, signal: Some(s), busy: false, now });
        assert!(matches!(go(&sig(false, false, None, 0, 1, 0)), Action::Start(_)));
        assert!(matches!(go(&sig(false, false, None, 0, 0, 2)), Action::Start(_)));
        assert_eq!(go(&sig(false, false, None, 0, 0, 0)), Action::Nothing);
        // No signal: never start blind, never stop blind.
        assert_eq!(decide(&Inputs { cfg: &n, st: &st, provider: PState::Stopped, signal: None, busy: false, now }), Action::Nothing);
    }

    #[test]
    fn host_unavailable_matches_only_the_vast_gpu_taken_refusal() {
        let taken = anyhow!("vast refused: \"Required resources are currently unavailable, state change queued.\"");
        assert!(host_unavailable(&taken));
        assert!(host_unavailable(&taken.context("start vast-video-3090")));
        assert!(!host_unavailable(&anyhow!("vast refused: \"insufficient credit\"")));
        assert!(!host_unavailable(&anyhow!("error sending request: connection closed before message completed")));
    }

    #[test]
    fn running_stops_only_when_idle_past_min_run_and_nothing_in_flight() {
        let n = node();
        let now = 1_000 * M;
        let st = NodeState { phase: Phase::Running, started_at_ms: now - 60 * M, ..Default::default() };
        let go = |s: Option<&Signal>, busy: bool, st: &NodeState| decide(&Inputs { cfg: &n, st, provider: PState::Running, signal: s, busy, now });
        let idle = sig(true, true, Some(now - 25 * M), 0, 0, 0);
        assert!(matches!(go(Some(&idle), false, &st), Action::Stop(_)));
        // Recent job.
        assert_eq!(go(Some(&sig(true, true, Some(now - 5 * M), 0, 0, 0)), false, &st), Action::Nothing);
        // In flight.
        assert_eq!(go(Some(&sig(true, true, Some(now - 25 * M), 1, 0, 0)), false, &st), Action::Nothing);
        // Demand.
        assert_eq!(go(Some(&sig(true, true, Some(now - 25 * M), 0, 0, 1)), false, &st), Action::Nothing);
        // busy_cmd.
        assert_eq!(go(Some(&idle), true, &st), Action::Nothing);
        // No signal.
        assert_eq!(go(None, false, &st), Action::Nothing);
        // Min run time after a start.
        let fresh = NodeState { phase: Phase::Running, started_at_ms: now - 10 * M, ..Default::default() };
        assert_eq!(go(Some(&sig(true, true, None, 0, 0, 0)), false, &fresh), Action::Nothing);
        // Started 16 min ago, never got a job: idle counts from the start (16 < 20).
        let st16 = NodeState { phase: Phase::Running, started_at_ms: now - 16 * M, ..Default::default() };
        assert_eq!(go(Some(&sig(true, true, None, 0, 0, 0)), false, &st16), Action::Nothing);
    }

    #[test]
    fn starting_comes_up_when_serving_or_times_out() {
        let n = node();
        let now = 1_000 * M;
        let st = NodeState { phase: Phase::Starting, start_issued_ms: now - 2 * M, ..Default::default() };
        let go = |p: PState, s: &Signal, st: &NodeState| decide(&Inputs { cfg: &n, st, provider: p, signal: Some(s), busy: false, now });
        assert_eq!(go(PState::Running, &sig(true, true, None, 0, 1, 1), &st), Action::Up(Some(120)));
        // Online but the model is not loaded yet.
        assert_eq!(go(PState::Running, &sig(true, false, None, 0, 1, 1), &st), Action::Nothing);
        assert_eq!(go(PState::Starting, &sig(false, false, None, 0, 1, 1), &st), Action::Nothing);
        let late = NodeState { phase: Phase::Starting, start_issued_ms: now - 9 * M, ..Default::default() };
        assert!(matches!(go(PState::Starting, &sig(false, false, None, 0, 1, 1), &late), Action::StartTimedOut(_)));
    }

    #[test]
    fn provider_status_parsing() {
        let v = json!({"instances": {"actual_status": "running", "intended_status": "running", "dph_total": 0.0867, "instance": {"diskHour": 0.0333}}});
        let s = vast_status(&v);
        assert_eq!(s.state, PState::Running);
        assert_eq!(s.running_usd_h, Some(0.0867));
        assert_eq!(s.stopped_usd_h, Some(0.0333));
        assert_eq!(vast_status(&json!({"instances": {"actual_status": "exited", "intended_status": "stopped"}})).state, PState::Stopped);
        assert_eq!(vast_status(&json!({"instances": {"actual_status": "exited", "intended_status": "running"}})).state, PState::Starting);
        assert_eq!(vast_status(&json!({"instances": {"actual_status": "running", "intended_status": "stopped"}})).state, PState::Stopping);
        assert_eq!(vast_status(&Value::Null).state, PState::Gone);
        assert_eq!(salad_status(&json!({"current_state": {"status": "stopped"}})).state, PState::Stopped);
        assert_eq!(salad_status(&json!({"current_state": {"status": "deploying"}})).state, PState::Starting);
    }

    #[test]
    fn offers_over_the_cap_are_never_picked() {
        let v = json!({"offers": [
            {"id": 3, "dph_total": 0.13, "gpu_name": "RTX 3060"},
            {"id": 2, "dph_total": 0.09, "gpu_name": "RTX 3060"},
            {"id": 1, "dph_total": 0.07, "gpu_name": "RTX 3070"}]});
        let rows = vast_offer_rows(&v, 0.12);
        assert_eq!(rows.iter().map(|r| r.0).collect::<Vec<_>>(), vec![1, 2]);
    }

    const POOL: &str = r#"
[billing]
api_key_file = "~/k"
[[pool]]
name = "burst"
models = ["m:9b"]
max_nodes = 2
max_usd_per_day = 3
scale_out_waiting = 2
[pool.rent]
max_usd_per_hour = 0.12
gpus = ["RTX 3060"]
image = "img"
onstart_file = "~/on.sh"
"#;

    fn pool() -> PoolCfg {
        parse_config(POOL).unwrap().pools.remove(0)
    }

    #[test]
    fn pool_and_billing_config() {
        let c = parse_config(POOL).unwrap();
        let b = c.billing.unwrap();
        assert_eq!((b.floor_usd, b.min_runway_hours, b.topup_usd), (2.0, 24.0, 25.0));
        let p = &c.pools[0];
        assert_eq!((p.scale_out_minutes, p.idle_minutes, p.payback_multiple), (3, 15, 0.0));
        assert!(parse_config(&POOL.replace("max_usd_per_day = 3", "max_usd_per_day = 0")).is_err());
        assert!(parse_config(&POOL.replace("onstart_file = \"~/on.sh\"", "onstart_file = \"~/on.sh\"\nidentity_file = \"x\"")).is_err());
        assert!(parse_config(&POOL.replace("onstart_file = \"~/on.sh\"", "onstart_file = \"~/on.sh\"\naccount_file = \"x\"")).is_err());
        assert!(parse_config(&POOL.replace("max_nodes = 2", "max_nodes = 0")).is_err());
        // A pool may not share a node's name.
        let dup = format!("{POOL}\n[[node]]\nname='burst'\nprovider='vast'\ninstance='1'\nnode='sdNT3kCN'\nmodels=['m']");
        assert!(parse_config(&dup).is_err());
    }

    #[test]
    fn vast_credit_less_what_is_owed() {
        assert_eq!(vast_available_usd(&json!({"credit": 0, "balance": -4.37})), Some(-4.37));
        assert_eq!(vast_available_usd(&json!({"credit": 20.5, "balance": 3.0})), Some(20.5));
        assert_eq!(vast_available_usd(&json!({})), None);
    }

    #[test]
    fn rent_is_held_under_the_floor_or_short_runway() {
        let b = parse_config(POOL).unwrap().billing.unwrap();
        assert!(rent_block(&b, -4.37, 0.0).is_some());
        assert!(rent_block(&b, 2.0, 0.0).is_some());
        assert!(rent_block(&b, 10.0, 0.0).is_none());
        // $10 at $0.50/h = 20 h < 24 h.
        assert!(rent_block(&b, 10.0, 0.5).is_some());
        assert!(rent_block(&b, 15.0, 0.5).is_none());
    }

    #[test]
    fn spend_accrues_and_rolls_at_utc_midnight() {
        let day = 86_400_000u64;
        let mut ps = PoolState { members: vec![Member { slot: 0, instance: "1".into(), node: "n".into(), usd_per_hour: 0.12, created_ms: 0, serving_since_ms: None }], ..Default::default() };
        accrue(&mut ps, 10 * day + 1000);
        assert_eq!(ps.spent_today_usd, 0.0);
        accrue(&mut ps, 10 * day + 1000 + 3_600_000);
        assert!((ps.spent_today_usd - 0.12).abs() < 1e-9);
        accrue(&mut ps, 11 * day + 1000);
        // The new day starts with the hours since the last pass only.
        assert!(ps.spent_today_usd > 0.0 && ps.spent_today_usd < 3.0);
        assert!(ps.spent_total_usd > ps.spent_today_usd);
    }

    #[test]
    fn scale_out_needs_sustained_waiting_room_and_budget() {
        let p = pool();
        let now = 1_000 * M;
        let mut ps = PoolState { demand_since_ms: now - 4 * M, ..Default::default() };
        assert!(scale_out_ok(&p, &ps, 2, now, 0.1).is_ok());
        assert!(scale_out_ok(&p, &ps, 1, now, 0.1).is_err());
        ps.demand_since_ms = now - M;
        assert!(scale_out_ok(&p, &ps, 5, now, 0.1).is_err());
        ps.demand_since_ms = now - 4 * M;
        ps.spent_today_usd = 2.95;
        assert!(scale_out_ok(&p, &ps, 5, now, 0.1).unwrap_err().contains("daily cap"));
        ps.spent_today_usd = 0.0;
        let m = |s: u32, up: Option<u64>| Member { slot: s, instance: s.to_string(), node: "n".into(), usd_per_hour: 0.1, created_ms: 0, serving_since_ms: up };
        ps.members = vec![m(0, None)];
        assert!(scale_out_ok(&p, &ps, 5, now, 0.1).unwrap_err().contains("booting"));
        ps.members = vec![m(0, Some(1)), m(1, Some(1))];
        assert!(scale_out_ok(&p, &ps, 5, now, 0.1).unwrap_err().contains("max_nodes"));
    }

    #[test]
    fn growth_reinvests_a_share_of_surplus_and_shrinks_with_it() {
        let mut p = parse_config(&POOL.replace("max_usd_per_day = 3", "max_usd_per_day = 1\nreinvest_share = 0.8\nmax_nodes_ceiling = 6\nmax_usd_per_day_ceiling = 20"))
            .unwrap()
            .pools
            .remove(0);
        // No surplus: seed budget and the node floor.
        let (n, b, _) = growth_limits(&p, 0.0, 14.6);
        assert_eq!((n, b), (2, 1.0));
        // $70/7d earned over $14 fixed spend: 0.8 x 56 / 7 = $6.40 + $1 seed = $7.40; 7.40 / 2.88 = 2 nodes.
        let (n, b, why) = growth_limits(&p, 70.0, 14.0);
        assert!((b - 7.4).abs() < 1e-9, "{why}");
        assert_eq!(n, 2);
        // Big surplus hits the ceilings.
        let (n, b, _) = growth_limits(&p, 10_000.0, 0.0);
        assert_eq!((n, b), (6, 20.0));
        // Spend over a week never exceeds 7 x seed + share x surplus: profit >= (1 - share) x surplus - 7 x seed.
        let (_, b, _) = growth_limits(&p, 140.0, 0.0);
        assert!(b * 7.0 <= 7.0 * 1.0 + 0.8 * 140.0 + 1e-9);
        // Off: config limits.
        p.reinvest_share = 0.0;
        assert_eq!(growth_limits(&p, 10_000.0, 0.0).0, 2);
        // The caps in force come from the governor's state, clamped to the ceilings.
        let ps = PoolState { eff_max_nodes: Some(99), eff_max_usd_per_day: Some(999.0), ..Default::default() };
        assert_eq!((cap_nodes(&p, &ps), cap_usd(&p, &ps)), (6, 20.0));
        assert!(parse_config(&POOL.replace("max_usd_per_day = 3", "max_usd_per_day = 3\nreinvest_share = 1")).is_err());
        // A $0 seed: nothing is rented until there is surplus, then it grows from profit alone.
        let p0 = parse_config(&POOL.replace("max_usd_per_day = 3", "max_usd_per_day = 0\nreinvest_share = 0.8")).unwrap().pools.remove(0);
        assert_eq!(growth_limits(&p0, 0.0, 0.0).1, 0.0);
        let ps0 = PoolState { eff_max_usd_per_day: Some(0.0), demand_since_ms: 1, ..Default::default() };
        assert!(scale_out_ok(&p0, &ps0, 9, 10 * M, 0.1).unwrap_err().contains("daily cap"));
        assert!((growth_limits(&p0, 35.0, 0.0).1 - 4.0).abs() < 1e-9);
        assert!(parse_config(&POOL.replace("max_usd_per_day = 3", "max_usd_per_day = 0")).is_err());
    }

    #[test]
    fn payback_gate() {
        assert!(payback_ok(0.0, 0.0, 100.0, 0.1).is_ok());
        // 5x (7d rent $10 + $0.10 x 168 = $26.80) = $134.
        assert!(payback_ok(5.0, 133.0, 10.0, 0.1).is_err());
        assert!(payback_ok(5.0, 134.0, 10.0, 0.1).is_ok());
    }
}
