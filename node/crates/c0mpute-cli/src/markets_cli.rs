//! `c0mpute markets ...`: Auto Earn, the two-sided compute broker.
//!
//! This file is the thin shell around `c0mpute-auto-earn`: it parses
//! arguments, loads and saves the node config, gives the adapters a real
//! transport (a supported CLI run as an argv, or an HTTP request), and runs
//! the daemon loop next to the worker. What each command does lives in
//! `c0mpute_auto_earn::ops`; the loop body in `c0mpute_auto_earn::daemon`.
//!
//! Nothing here prompts. Setup is explicit flags; the daemon reads the
//! config it was given and reports blockers once.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{Context, Result, bail};
use c0mpute_auto_earn as ae;
use c0mpute_auto_earn::adapter::{
    Call, CallKind, Ctx, MarketAdapter, Reply, Transport, TransportError,
};
use c0mpute_auto_earn::venue::Venue;
use c0mpute_core::config::Config;
use clap::{Args, Subcommand};

/// The fixed start of `markets simulate`, so two runs print the same thing:
/// Wednesday 2026-12-23 20:00 UTC.
const SIMULATION_START: i64 = 1_798_056_000;

#[derive(Subcommand, Debug)]
pub enum MarketsCmd {
    /// The seven markets: pinned version, what each adapter can do, verified or not.
    List {
        #[arg(long)]
        json: bool,
    },
    /// Check what is installed, enrolled and eligible, and what in the config keeps things off.
    Doctor {
        /// One market (default: all of them).
        market: Option<String>,
        #[arg(long)]
        all: bool,
        #[arg(long)]
        json: bool,
    },
    /// One-time setup, by explicit flags. Saves an allowlist; never posts an offer.
    Setup(SetupArgs),
    /// All 56 directed routes: status, reasons, evidence, and the mode each would run in.
    Routes {
        #[arg(long)]
        json: bool,
    },
    /// The daily, weekly and monthly rental budget.
    Budget {
        #[command(subcommand)]
        cmd: BudgetCmd,
    },
    /// A reproducible replay against simulated markets. Contacts no provider.
    Simulate {
        #[arg(long, default_value_t = 840)]
        hours: u64,
        /// Test amounts for this run only (USD). They authorize nothing.
        #[arg(long)]
        daily: Option<String>,
        #[arg(long)]
        weekly: Option<String>,
        #[arg(long)]
        monthly: Option<String>,
        /// Run approved candidate routes live against the simulated markets
        /// (default: the shadow mode a real node starts in).
        #[arg(long)]
        live: bool,
        /// Unix time the replay starts at (default: a fixed instant).
        #[arg(long)]
        start: Option<i64>,
        #[arg(long)]
        json: bool,
    },
    /// Mode, readiness per direction, budget, commitments, alerts, last decisions.
    Status {
        #[arg(long)]
        json: bool,
    },
    /// Why a resource is doing what it is doing: the last decision and every rejected alternative.
    Explain {
        /// e.g. gpu:0
        #[arg(long)]
        resource: String,
        #[arg(long)]
        json: bool,
    },
    /// Realized net, fees, costs and unpaid balances by direction, market and node.
    Earnings {
        /// 24h, 7d, 30d ...
        #[arg(long, default_value = "30d")]
        period: String,
        #[arg(long)]
        json: bool,
        /// One line per receipt, for a spreadsheet.
        #[arg(long, conflicts_with = "json")]
        csv: bool,
    },
    /// Stop taking new work on one market; commitments drain. Others keep running.
    Pause {
        market: String,
        /// Accepted for clarity: pausing always drains, it never interrupts.
        #[arg(long)]
        drain: bool,
    },
    Resume {
        market: String,
    },
    /// Turn Auto Earn off: withdraw new offers, drain commitments, keep accounting.
    Disable {
        #[arg(long)]
        all: bool,
        #[arg(long)]
        drain: bool,
    },
}

#[derive(Subcommand, Debug)]
pub enum BudgetCmd {
    /// Remaining, reserved and posted per period, next reset, commitments.
    Status {
        #[arg(long)]
        json: bool,
    },
    /// Set limits in USD. Omit a period to leave it; "" removes its limit; 0 forbids new spend.
    Set {
        #[arg(long)]
        daily: Option<String>,
        #[arg(long)]
        weekly: Option<String>,
        #[arg(long)]
        monthly: Option<String>,
        /// IANA time zone whose calendar bounds the periods.
        #[arg(long)]
        timezone: Option<String>,
        #[arg(long)]
        week_starts: Option<String>,
        /// Validate and show the result; save nothing.
        #[arg(long)]
        dry_run: bool,
    },
}

#[derive(Args, Debug)]
pub struct SetupArgs {
    /// Approve every route that is not blocked, in the directions enabled here.
    #[arg(long)]
    pub all: bool,
    /// Persist the opt-in ([auto_earn] enabled = true). Still shadow mode.
    #[arg(long)]
    pub enable: bool,
    /// Approve one directed route, e.g. c0mpute->vast. Never approves the reverse.
    #[arg(long = "approve", value_name = "ROUTE")]
    pub approve: Vec<String>,
    #[arg(long = "revoke", value_name = "ROUTE")]
    pub revoke: Vec<String>,
    #[arg(long)]
    pub enable_import: bool,
    #[arg(long)]
    pub enable_export: bool,
    #[arg(long)]
    pub enable_cross_market: bool,
    #[arg(long)]
    pub disable_import: bool,
    #[arg(long)]
    pub disable_export: bool,
    #[arg(long)]
    pub disable_cross_market: bool,
    /// Consent per machine: gpu:0=vast,livepeer
    #[arg(long = "resource", value_name = "ID=MARKETS")]
    pub resources: Vec<String>,
    /// The provider's id for a machine: gpu:0=vast:41523
    #[arg(long = "external-id", value_name = "ID=MARKET:EXTERNAL")]
    pub external_ids: Vec<String>,
    /// Acknowledge a permissionless protocol with no governing terms.
    #[arg(long = "ack", value_name = "MARKET")]
    pub acknowledge: Vec<String>,
    /// A secret reference, never the secret: vast-host=file:~/.config/c0mpute/vast-host.key
    #[arg(long = "credential", value_name = "NAME=REF")]
    pub credentials: Vec<String>,
    #[arg(long)]
    pub power_usd_per_kwh: Option<String>,
    #[arg(long)]
    pub idle_watts: Option<u32>,
    #[arg(long)]
    pub load_watts: Option<u32>,
    #[arg(long)]
    pub wear_usd_per_hour: Option<String>,
    #[arg(long)]
    pub bandwidth_usd_per_gb: Option<String>,
    /// Show what would be saved; save nothing.
    #[arg(long)]
    pub dry_run: bool,
    #[arg(long)]
    pub json: bool,
}

fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn state_dir() -> ae::store::StateDir {
    let root = c0mpute_core::config::data_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("auto-earn");
    ae::store::StateDir::new(root)
}

/// This node's id: its peer id when it has an identity, else the hostname.
fn node_id() -> String {
    c0mpute_core::config::config_dir()
        .and_then(|d| c0mpute_net::identity::existing_peer_id(&d))
        .map(|p| p.to_string())
        .or_else(|| std::env::var("HOSTNAME").ok().filter(|h| !h.is_empty()))
        .unwrap_or_else(|| "node".to_string())
}

/// The funding account: the linked c0mpute account, else this node alone.
fn funding_account(node: &str) -> String {
    crate::account_cli::load_link()
        .map(|l| l.account_id)
        .unwrap_or_else(|| format!("local:{node}"))
}

/// `c0mpute node start --auto-earn` is `c0mpute worker start` with Auto Earn
/// on for this run. `--auto-earn` is taken off the command line here and
/// handed to the worker (and to a daemon child) through the environment.
pub fn rewrite_args(mut args: Vec<String>) -> (Vec<String>, bool) {
    let mut i = 1;
    while i < args.len() {
        let a = args[i].as_str();
        if a == "--config" {
            i += 2;
        } else if a.starts_with('-') {
            i += 1;
        } else {
            break;
        }
    }
    let mut requested = false;
    if i + 1 < args.len() && (args[i] == "node" || args[i] == "worker") && args[i + 1] == "start" {
        if args[i] == "node" {
            args[i] = "worker".to_string();
        }
        let before = args.len();
        args.retain(|a| a != "--auto-earn");
        requested = args.len() != before;
    }
    (args, requested)
}

pub const AUTO_EARN_ENV: &str = "C0MPUTE_AUTO_EARN";

/// Was Auto Earn asked for on this run's command line?
pub fn forced_by_flag() -> bool {
    std::env::var(AUTO_EARN_ENV)
        .map(|v| v == "1")
        .unwrap_or(false)
}

// ---- transport -------------------------------------------------------------

/// Programs an adapter may run. Anything else is refused, whatever asked.
const ALLOWED_PROGRAMS: &[&str] = &[
    "livepeer",
    "vastai",
    "akt",
    "golemsp",
    "yagna",
    "storagenode",
];

/// How long one external call may take.
const CALL_TIMEOUT: Duration = Duration::from_secs(30);

/// A secret reference: `file:<path>` or `env:<VARIABLE>`. Never a secret.
fn resolve_secret(reference: &str) -> Option<String> {
    if let Some(var) = reference.strip_prefix("env:") {
        return std::env::var(var.trim())
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
    }
    let path = reference.strip_prefix("file:")?.trim();
    let expanded = match path.strip_prefix("~/") {
        Some(rest) => PathBuf::from(std::env::var("HOME").ok()?).join(rest),
        None => PathBuf::from(path),
    };
    std::fs::read_to_string(expanded)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

/// The real door: runs a supported CLI as an argv (never through a shell)
/// or sends an HTTP request. Credentials are resolved here from their
/// references and attached as a bearer token on HTTP calls; they are never
/// logged and never part of an error.
pub struct ProcessTransport {
    handle: tokio::runtime::Handle,
    client: reqwest::Client,
    credentials: BTreeMap<String, String>,
}

impl ProcessTransport {
    pub fn new(handle: tokio::runtime::Handle, credentials: BTreeMap<String, String>) -> Self {
        let client = reqwest::Client::builder()
            .timeout(CALL_TIMEOUT)
            .build()
            .unwrap_or_default();
        Self {
            handle,
            client,
            credentials,
        }
    }

    fn exec(&self, program: &str, args: &[String]) -> Result<Reply, TransportError> {
        if !ALLOWED_PROGRAMS.contains(&program) {
            return Err(TransportError::NotAllowed {
                detail: format!("{program} is not a supported provider program"),
            });
        }
        let mut child = match std::process::Command::new(program)
            .args(args)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::null())
            .spawn()
        {
            Ok(c) => c,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                return Err(TransportError::NotInstalled {
                    program: program.to_string(),
                });
            }
            Err(e) => {
                return Err(TransportError::Unreachable {
                    detail: e.kind().to_string(),
                });
            }
        };
        // Drain stdout on its own thread: a reply larger than the pipe buffer
        // would otherwise block the child and look like a timeout.
        let reader = child.stdout.take().map(|mut out| {
            std::thread::spawn(move || {
                use std::io::Read;
                let mut buf = Vec::new();
                let _ = out.read_to_end(&mut buf);
                buf
            })
        });
        let started = std::time::Instant::now();
        let status = loop {
            match child.try_wait() {
                Ok(Some(status)) => break status,
                Ok(None) if started.elapsed() > CALL_TIMEOUT => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(TransportError::Timeout);
                }
                Ok(None) => std::thread::sleep(Duration::from_millis(50)),
                Err(e) => {
                    return Err(TransportError::Unreachable {
                        detail: e.kind().to_string(),
                    });
                }
            }
        };
        let body = reader.and_then(|r| r.join().ok()).unwrap_or_default();
        Ok(Reply {
            status: status.code().unwrap_or(-1),
            body: String::from_utf8_lossy(&body).into_owned(),
        })
    }

    fn http(
        &self,
        method: &str,
        url: &str,
        body: Option<&str>,
        credential: Option<&str>,
    ) -> Result<Reply, TransportError> {
        if !(url.starts_with("http://") || url.starts_with("https://")) {
            return Err(TransportError::NotAllowed {
                detail: "only http and https endpoints are called".to_string(),
            });
        }
        let method = reqwest::Method::from_bytes(method.as_bytes()).map_err(|_| {
            TransportError::NotAllowed {
                detail: "unknown HTTP method".to_string(),
            }
        })?;
        let mut req = self.client.request(method, url);
        if let Some(name) = credential {
            let secret = self
                .credentials
                .get(name)
                .and_then(|r| resolve_secret(r))
                .ok_or_else(|| TransportError::Auth {
                    detail: format!("credential {name} is not configured"),
                })?;
            req = req.bearer_auth(secret);
        }
        if let Some(b) = body {
            req = req
                .header("content-type", "application/json")
                .body(b.to_string());
        }
        let sent = self.handle.block_on(async move {
            let resp = req.send().await?;
            let status = resp.status().as_u16() as i32;
            let retry_after = resp
                .headers()
                .get("retry-after")
                .and_then(|v| v.to_str().ok())
                .and_then(|v| v.trim().parse::<u64>().ok());
            let text = resp.text().await?;
            Ok::<_, reqwest::Error>((status, retry_after, text))
        });
        match sent {
            Ok((429, retry_after, _)) => Err(TransportError::RateLimited {
                retry_after_secs: retry_after,
            }),
            Ok((status, _, body)) => Ok(Reply { status, body }),
            Err(e) if e.is_timeout() => Err(TransportError::Timeout),
            Err(e) => Err(TransportError::Unreachable {
                detail: if e.is_connect() {
                    "connection failed".to_string()
                } else {
                    "request failed".to_string()
                },
            }),
        }
    }
}

impl Transport for ProcessTransport {
    fn call(&mut self, call: &Call) -> Result<Reply, TransportError> {
        match &call.kind {
            CallKind::Exec { program, args } => self.exec(program, args),
            CallKind::Http { method, url, body } => {
                self.http(method, url, body.as_deref(), call.credential.as_deref())
            }
        }
    }
}

// ---- commands --------------------------------------------------------------

fn budget_status_now(
    cfg: &ae::config::AutoEarnConfig,
    dir: &ae::store::StateDir,
    now: i64,
) -> ae::budget::BudgetStatus {
    if cfg.budget.authority.trim().eq_ignore_ascii_case("local") {
        ae::store::FileLedger::open(dir.clone()).read().status(now)
    } else {
        ae::budget::BudgetLedger::disabled(
            "the account budget authority is not connected on this node; see docs/auto-earn.md",
        )
        .status(now)
    }
}

/// Probe and health-check every (or one) market, read-only.
fn probe_markets(
    handle: tokio::runtime::Handle,
    credentials: BTreeMap<String, String>,
    only: Option<Venue>,
    now: i64,
) -> Vec<(
    Venue,
    std::result::Result<ae::adapter::Probe, String>,
    std::result::Result<ae::adapter::Health, String>,
)> {
    let mut out = Vec::new();
    for mut adapter in ae::daemon::adapters() {
        let v = adapter.venue();
        if only.map(|o| o != v).unwrap_or(false) {
            continue;
        }
        // Reads only: the shadow guard refuses any write an adapter might attempt.
        let mut transport = ae::adapter::ShadowGuard::new(ProcessTransport::new(
            handle.clone(),
            credentials.clone(),
        ));
        let probe = {
            let mut cx = Ctx::read_only(&mut transport, now);
            adapter.probe(&mut cx).map_err(|e| e.to_string())
        };
        let health = {
            let mut cx = Ctx::read_only(&mut transport, now);
            adapter.health(&mut cx).map_err(|e| e.to_string())
        };
        out.push((v, probe, health));
    }
    out
}

fn matrices(qualified: &[ae::routes::Qualification]) -> Vec<ae::adapter::CapabilityMatrix> {
    ae::daemon::adapters()
        .iter()
        .map(|a: &Box<dyn MarketAdapter>| {
            let v = a.venue();
            a.capabilities(
                qualified
                    .iter()
                    .any(|q| q.route.src == v || q.route.dst == v),
            )
        })
        .collect()
}

pub async fn run(cmd: MarketsCmd, config_path: &Path) -> Result<()> {
    let mut cfg = Config::load_or_default(config_path)?;
    let dir = state_dir();
    let now = now_secs();
    let node = node_id();
    let account = funding_account(&node);
    let qualifications = ae::daemon::load_qualifications(&dir);
    match cmd {
        MarketsCmd::List { json } => {
            println!(
                "{}",
                ae::ops::list(&cfg.auto_earn, &matrices(&qualifications)).render(json)
            );
        }
        MarketsCmd::Doctor {
            market,
            all: _,
            json,
        } => {
            let only = match market {
                Some(m) => Some(
                    Venue::parse(&m)
                        .filter(|v| v.is_external())
                        .with_context(|| format!("unknown market {m:?}"))?,
                ),
                None => None,
            };
            let handle = tokio::runtime::Handle::current();
            let credentials = cfg.auto_earn.credentials.clone();
            let probes =
                tokio::task::spawn_blocking(move || probe_markets(handle, credentials, only, now))
                    .await
                    .context("probe task")?;
            println!(
                "{}",
                ae::ops::doctor(&cfg.auto_earn, &account, &probes).render(json)
            );
        }
        MarketsCmd::Setup(a) => {
            let pick = |on: bool, off: bool| {
                if on {
                    Some(true)
                } else if off {
                    Some(false)
                } else {
                    None
                }
            };
            let req = ae::ops::SetupRequest {
                enable: a.enable,
                approve_routes: a.approve.clone(),
                revoke_routes: a.revoke.clone(),
                enable_import: pick(a.enable_import, a.disable_import),
                enable_export: pick(a.enable_export, a.disable_export),
                enable_cross_market: pick(a.enable_cross_market, a.disable_cross_market),
                resources: a.resources.clone(),
                external_ids: a.external_ids.clone(),
                acknowledge: a.acknowledge.clone(),
                credentials: a.credentials.clone(),
                power_usd_per_kwh: a.power_usd_per_kwh.clone(),
                idle_watts: a.idle_watts,
                load_watts: a.load_watts,
                wear_usd_per_hour: a.wear_usd_per_hour.clone(),
                bandwidth_usd_per_gb: a.bandwidth_usd_per_gb.clone(),
                all_candidates: a.all,
            };
            let mut next = cfg.auto_earn.clone();
            let changes = match ae::ops::apply_setup(&mut next, &req) {
                Ok(c) => c,
                Err(errors) => bail!(
                    "setup refused, nothing was saved:\n  {}",
                    errors.join("\n  ")
                ),
            };
            let issues = next.validate(&account);
            if a.json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(
                        &serde_json::json!({ "dry_run": a.dry_run, "changes": changes, "issues": issues, "config": next })
                    )?
                );
            } else {
                if changes.is_empty() {
                    println!(
                        "nothing to change. Flags: --approve <route>, --enable-export, --enable-import, --resource gpu:0=vast,livepeer, --power-usd-per-kwh, --idle-watts, --load-watts, --wear-usd-per-hour, --bandwidth-usd-per-gb, --ack <market>, --credential name=file:<path>, --enable. `c0mpute markets routes` lists what can be approved."
                    );
                }
                for c in &changes {
                    println!("{}{c}", if a.dry_run { "would save: " } else { "saved: " });
                }
                for i in &issues {
                    println!("still open: {}: {}", i.field, i.message);
                }
                println!(
                    "Setup never posts an offer. The broker stays in shadow mode until a route has canary evidence and [auto_earn.broker] mode is \"live\"."
                );
            }
            if !a.dry_run && !changes.is_empty() {
                cfg.auto_earn = next;
                cfg.save(config_path)?;
            }
        }
        MarketsCmd::Routes { json } => {
            println!(
                "{}",
                ae::ops::routes(&cfg.auto_earn, &qualifications).render(json)
            );
        }
        MarketsCmd::Budget {
            cmd: BudgetCmd::Status { json },
        } => {
            let zone = ae::tz::Zone::load(&cfg.auto_earn.budget.timezone)
                .unwrap_or_else(|_| ae::tz::Zone::utc());
            let status = budget_status_now(&cfg.auto_earn, &dir, now);
            println!(
                "{}",
                ae::ops::budget_status(&status, &zone, &cfg.auto_earn.budget.authority)
                    .render(json)
            );
        }
        MarketsCmd::Budget {
            cmd:
                BudgetCmd::Set {
                    daily,
                    weekly,
                    monthly,
                    timezone,
                    week_starts,
                    dry_run,
                },
        } => {
            let mut next = cfg.auto_earn.clone();
            let changes = match ae::ops::set_budget(
                &mut next,
                daily.as_deref(),
                weekly.as_deref(),
                monthly.as_deref(),
                timezone.as_deref(),
                week_starts.as_deref(),
                &account,
            ) {
                Ok(c) => c,
                Err(errors) => bail!(
                    "budget refused, nothing was saved:\n  {}",
                    errors.join("\n  ")
                ),
            };
            for c in &changes {
                println!("{}{c}", if dry_run { "would set " } else { "set " });
            }
            if dry_run {
                println!("dry run: nothing was saved and nothing is authorized.");
                return Ok(());
            }
            let local = next.budget.authority.trim().eq_ignore_ascii_case("local");
            let policy = next.budget_policy(&account);
            cfg.auto_earn = next;
            cfg.save(config_path)?;
            if local {
                if let Err(e) = ae::store::FileLedger::open(dir.clone()).sync_policy(policy, now) {
                    bail!("the config was saved but the local ledger refused the policy: {e}");
                }
            } else {
                println!(
                    "This node uses the account budget authority: set the same limits for the whole account at c0mpute.com/dashboard/auto-earn. Until this node can reach that authority it buys nothing."
                );
            }
        }
        MarketsCmd::Simulate {
            hours,
            daily,
            weekly,
            monthly,
            live,
            start,
            json,
        } => {
            let req = ae::ops::SimulateRequest {
                hours,
                daily,
                weekly,
                monthly,
                assume_qualified: live,
                start_utc: start.unwrap_or(SIMULATION_START),
            };
            let auto = cfg.auto_earn.clone();
            let result = tokio::task::spawn_blocking(move || {
                ae::ops::simulate(&auto, &req).map(|(out, _)| out)
            })
            .await
            .context("simulation task")?;
            match result {
                Ok(out) => println!("{}", out.render(json)),
                Err(errors) => bail!("simulation refused:\n  {}", errors.join("\n  ")),
            }
        }
        MarketsCmd::Status { json } => {
            let state = ae::daemon::load_state(&dir);
            let budget = budget_status_now(&cfg.auto_earn, &dir, now);
            println!(
                "{}",
                ae::ops::status(
                    &cfg.auto_earn,
                    state.as_ref(),
                    &budget,
                    &qualifications,
                    now
                )
                .render(json)
            );
        }
        MarketsCmd::Explain { resource, json } => {
            let state = ae::daemon::load_state(&dir);
            println!(
                "{}",
                ae::ops::explain(state.as_ref(), &resource).render(json)
            );
        }
        MarketsCmd::Earnings { period, json, csv } => {
            let secs = ae::ops::parse_period(&period).map_err(anyhow::Error::msg)?;
            let state = ae::daemon::load_state(&dir);
            if csv {
                print!("{}", ae::ops::earnings_csv(state.as_ref()));
            } else {
                println!(
                    "{}",
                    ae::ops::earnings(state.as_ref(), secs, now).render(json)
                );
            }
        }
        MarketsCmd::Pause { market, drain: _ } => {
            let msg = ae::ops::pause(&mut cfg.auto_earn, &market).map_err(anyhow::Error::msg)?;
            cfg.save(config_path)?;
            println!(
                "{msg}\nA running worker applies it on its next pass (within {} s).",
                cfg.auto_earn.refresh_seconds
            );
        }
        MarketsCmd::Resume { market } => {
            let msg = ae::ops::resume(&mut cfg.auto_earn, &market).map_err(anyhow::Error::msg)?;
            cfg.save(config_path)?;
            println!("{msg}");
        }
        MarketsCmd::Disable { all: _, drain: _ } => {
            let msg = ae::ops::disable_all(&mut cfg.auto_earn);
            cfg.save(config_path)?;
            println!("{msg}");
        }
    }
    Ok(())
}

// ---- the daemon loop ---------------------------------------------------------

/// The resources this node could offer: its GPU, if it has one. Consent per
/// market still comes from the config; no consent entry means no market.
fn discover_resources(node: &str) -> Vec<ae::resource::ResourceSpec> {
    let mut out = Vec::new();
    if let Some(gpu) = c0mpute_core::gpu::detect() {
        out.push(ae::resource::ResourceSpec {
            id: "gpu:0".to_string(),
            node: node.to_string(),
            kind: ae::resource::ResourceKind::Gpu,
            gpu_uuid: None,
            vram_mib: gpu.vram_mib,
            cpu_milli: 0,
            ram_mib: 0,
            disk_gb: 0,
        });
    }
    out
}

fn daemon_loop(config_path: PathBuf, forced: bool, handle: tokio::runtime::Handle) {
    let node = node_id();
    let mut daemon: Option<ae::daemon::Daemon> = None;
    let mut announced = false;
    loop {
        let mut cfg = match Config::load_or_default(&config_path) {
            Ok(c) => c.auto_earn,
            Err(e) => {
                // A config that does not load buys nothing and lists nothing.
                tracing::warn!("auto earn: config unreadable ({e}); idle");
                std::thread::sleep(Duration::from_secs(60));
                continue;
            }
        };
        if forced {
            cfg.enabled = true;
        }
        if !cfg.enabled && daemon.is_none() {
            std::thread::sleep(Duration::from_secs(60));
            continue;
        }
        let now = now_secs();
        if daemon.is_none() {
            let account = funding_account(&node);
            let credentials = cfg.credentials.clone();
            let handle = handle.clone();
            let mut transport_for = move |_v: Venue| -> Box<dyn Transport> {
                Box::new(ProcessTransport::new(handle.clone(), credentials.clone()))
            };
            daemon = Some(ae::daemon::Daemon::start(
                &cfg,
                &node,
                &account,
                state_dir(),
                discover_resources(&node),
                &mut transport_for,
                now,
            ));
        }
        if let Some(d) = daemon.as_mut() {
            if !announced {
                announced = true;
                eprintln!(
                    "auto earn: {} mode; budget: {}; `c0mpute markets status` shows what it is doing",
                    if d.shadow {
                        "shadow (decisions are journaled, nothing is written to any market)"
                    } else {
                        "live"
                    },
                    d.authority_note
                );
            }
            // Cash on the funding account is not known to this build, and an
            // unknown balance refuses every purchase by design.
            let input = ae::broker::TickInput {
                now,
                ..Default::default()
            };
            let report = d.pass(&cfg, &input);
            tracing::debug!(
                "auto earn: pass at {} made {} decisions, {} events",
                report.at,
                report.decisions.len(),
                report.events
            );
        }
        // Poll with a little per-process jitter so a fleet does not hit a
        // provider in step.
        let jitter = (std::process::id() % 7) as u64;
        std::thread::sleep(Duration::from_secs(cfg.refresh_seconds.max(15) + jitter));
    }
}

/// Run Auto Earn next to the worker for as long as the worker lives, on its
/// own thread (the adapters and transports are synchronous, and a plain
/// thread never holds up the runtime's shutdown). Does nothing, at the cost
/// of one config read a minute, while Auto Earn is off.
pub fn spawn_daemon(config_path: PathBuf, forced: bool, handle: tokio::runtime::Handle) {
    let spawned = std::thread::Builder::new()
        .name("auto-earn".to_string())
        .spawn(move || daemon_loop(config_path, forced, handle));
    if let Err(e) = spawned {
        tracing::warn!("auto earn: could not start its thread: {e}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn argv(s: &str) -> Vec<String> {
        s.split_whitespace().map(str::to_string).collect()
    }

    #[test]
    fn node_start_is_worker_start_and_the_flag_is_lifted_off() {
        assert_eq!(
            rewrite_args(argv("c0mpute node start --auto-earn")),
            (argv("c0mpute worker start"), true)
        );
        assert_eq!(
            rewrite_args(argv("c0mpute worker start --auto-earn --gpu")),
            (argv("c0mpute worker start --gpu"), true)
        );
        assert_eq!(
            rewrite_args(argv("c0mpute --config /x/c.toml node start -d")),
            (argv("c0mpute --config /x/c.toml worker start -d"), false)
        );
        // Everything else is left exactly as typed.
        assert_eq!(
            rewrite_args(argv("c0mpute node status")),
            (argv("c0mpute node status"), false)
        );
        assert_eq!(
            rewrite_args(argv("c0mpute node link --token c0e_x")),
            (argv("c0mpute node link --token c0e_x"), false)
        );
        assert_eq!(
            rewrite_args(argv("c0mpute markets status --json")),
            (argv("c0mpute markets status --json"), false)
        );
        assert_eq!(rewrite_args(argv("c0mpute")), (argv("c0mpute"), false));
    }

    #[test]
    fn secrets_come_from_references_only() {
        assert_eq!(
            resolve_secret("sk-live-123"),
            None,
            "a bare value is not a reference"
        );
        assert_eq!(resolve_secret("env:C0MPUTE_TEST_NO_SUCH_VARIABLE"), None);
        let path =
            std::env::temp_dir().join(format!("c0mpute-markets-secret-{}", std::process::id()));
        std::fs::write(&path, "  token-value\n").unwrap();
        assert_eq!(
            resolve_secret(&format!("file:{}", path.display())).as_deref(),
            Some("token-value")
        );
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn only_supported_provider_programs_are_ever_run() {
        for p in ["sh", "bash", "curl", "rm", "python3", "/bin/sh"] {
            assert!(!ALLOWED_PROGRAMS.contains(&p));
        }
        assert!(ALLOWED_PROGRAMS.contains(&"vastai"));
    }
}
