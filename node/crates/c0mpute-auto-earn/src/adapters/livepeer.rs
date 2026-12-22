//! Livepeer adapter, written against `livepeer/node` v1.0.14 (not the
//! deprecated go-livepeer).
//!
//! Documentation read on 2026-12-22:
//! - <https://github.com/livepeer/node/blob/master/docs/orchestrator.md>
//! - <https://github.com/livepeer/node/blob/master/docs/http-api.md>
//! - <https://github.com/livepeer/node/blob/master/docs/discovery.md> and
//!   `docs/discovery.schema.json`
//! - <https://github.com/livepeer/node/blob/master/docs/metrics.md>
//! - <https://github.com/livepeer/node/blob/master/docs/signer.md>
//! - <https://github.com/livepeer/node/blob/master/docs/chain.md>
//! - <https://github.com/livepeer/node/blob/master/docs/configuration.md>
//! - <https://github.com/livepeer/node/blob/master/docs/payment-recovery.md>
//!
//! What the adapter does is read: probes (`/healthz`, `/readyz`), the
//! discovery inventory (`GET /discovery`, `GET /discover-orchestrators`) and
//! the Prometheus metrics the docs name. Every write is blocked, each with the
//! exact gap in the documentation:
//!
//! - A runner's price and capacity travel in the runner's own periodic
//!   `POST /runners/heartbeat` snapshot (strictly increasing `seq`, a
//!   runner-scoped credential issued in the registration response). Nothing
//!   documented lets a second party read the `seq`, `runner_url` or
//!   `session_ids` needed to rebuild that snapshot, and a heartbeat sent from
//!   outside the runner is replaced by the runner's next one. The static path
//!   (`RunnerConfig`) is a file read at startup; a restart ends all sessions.
//! - `POST /runners/{runner_id}/unregister` ends the runner's sessions.
//! - The chain CLI has `--output json`, but its field names are not
//!   documented, so stake, registration and reward figures are not parsed.
//! - `livepeer orchestrator redemptions` has no documented output format.
//! - Buying a session needs request headers (`Livepeer-Payer-Address`,
//!   `Livepeer-Payment`, `Livepeer-Segment`) the transport contract cannot
//!   carry, and a payment loop for the life of the session.
//!
//! The adapter never funds, unlocks or withdraws the TicketBroker deposit and
//! never bonds stake: those are operator setup steps.

use serde_json::Value;

use crate::adapter::{
    AdapterError, Call, CapabilityMatrix, Ctx, DrainStatus, Enrollment, ExternalReceipt, Health,
    Intent, InventoryItem, MarketAdapter, MarketSide, MatrixBuilder, Obligation, ObligationKind,
    Operation, Probe, Published, Quote, QuoteRequest, Reconciled, TransportError, Withdrawn,
};
use crate::adapters::util::{
    Fx, fresh_fx, integer, json, number, safe_id, text, usd_to_micros, version_supported,
};
use crate::money::Micros;
use crate::tz::{DAY_SECS, Date};
use crate::venue::Venue;

const VENUE: Venue = Venue::Livepeer;

/// Discovery sources are polled every five minutes by default (`RefreshInterval`,
/// `DiscoveryRefreshInterval`): a discovery price is treated as indicative for that long.
const QUOTE_TTL_SECS: i64 = 300;

const WHY_PRICE: &str = "a runner's price_info and capacity are set only by the runner's own periodic POST /runners/heartbeat snapshot \
(strictly increasing seq, runner-scoped credential) or by the RunnerConfig file read at startup; no documented read returns the seq, \
runner_url or session_ids needed to send that snapshot from outside the runner, and an orchestrator restart ends all sessions";
const WHY_WITHDRAW: &str = "POST /runners/{runner_id}/unregister ends the runner's sessions; the documented graceful path is the runner \
omitting the app from its own heartbeat, which the adapter cannot send (see publish)";
const WHY_DRAIN: &str = "a drain starts when the runner's own heartbeat omits the app (DrainTimeout, 12 hours at most); the adapter cannot \
send that heartbeat (see publish)";
const WHY_RECEIPTS: &str = "winning tickets and redemptions are listed by `livepeer orchestrator redemptions`, whose output format is not \
documented; the redemption metrics are approximate counters that reset on restart; LPT rewards and fees come from `livepeer chain ... --output json`, \
whose field names are not documented";
const WHY_NO_WRITES: &str =
    "this adapter makes no write on Livepeer, so there is nothing to plan or reconcile";
const WHY_DEMAND_SESSION: &str = "opening and paying for a session needs the request headers Livepeer-Payer-Address, Livepeer-Payment and \
Livepeer-Segment, which the transport contract cannot carry, and a payment loop for the life of the session; signer price limits do not cap \
cumulative spending";
const WHY_DEMAND_LIST: &str =
    "the signer has no documented endpoint that lists the sessions or payments made with its key";
const WHY_DEMAND_PROBE: &str = "probe and health describe the orchestrator; signer readiness and the TicketBroker ceiling are reported by the demand inventory";

#[derive(Clone, Debug)]
pub struct Config {
    /// The bundled dispatcher executable (`livepeer version`).
    pub program: String,
    /// Orchestrator application listener (`GET /discovery`).
    pub orchestrator_url: String,
    /// Orchestrator metrics listener (`/healthz`, `/readyz`, `/metrics`).
    pub orchestrator_metrics_url: String,
    /// Our own signer's application listener (`GET /discover-orchestrators`).
    pub signer_url: String,
    /// Our own signer's metrics listener.
    pub signer_metrics_url: String,
    /// A standalone discovery service listing other orchestrators.
    pub discovery_url: String,
    /// Name of the credential the proxy in front of the signer expects, if any.
    pub signer_credential: Option<String>,
    /// Our registered orchestrator address: checked against discovery, and
    /// left out of peer quotes.
    pub orchestrator_address: Option<String>,
    /// Application name to ask the signer for when quoting the demand side.
    pub demand_app: Option<String>,
    /// ETH/USD, for discovery prices that carry no `price_usd`.
    pub fx: Option<Fx>,
    pub pinned_version: String,
}

impl Default for Config {
    fn default() -> Self {
        Config {
            program: "livepeer".to_string(),
            orchestrator_url: "http://127.0.0.1:8935".to_string(),
            orchestrator_metrics_url: "http://127.0.0.1:8936".to_string(),
            signer_url: "http://127.0.0.1:8937".to_string(),
            signer_metrics_url: "http://127.0.0.1:8938".to_string(),
            discovery_url: "http://127.0.0.1:8939".to_string(),
            signer_credential: None,
            orchestrator_address: None,
            demand_app: None,
            fx: None,
            pinned_version: "1.0.14".to_string(),
        }
    }
}

pub struct Adapter {
    pub config: Config,
}

impl Adapter {
    pub fn new(config: Config) -> Self {
        Self { config }
    }

    fn url(base: &str, path: &str) -> String {
        format!("{}{path}", base.trim_end_matches('/'))
    }

    fn discovery(&self, cx: &mut Ctx<'_>, call: &Call) -> Result<Vec<Runner>, AdapterError> {
        let reply = cx.call_ok(call)?;
        parse_discovery(&json(&reply)?)
    }

    fn quote_from(
        &self,
        r: &Runner,
        side: MarketSide,
        now: i64,
    ) -> Result<Option<Quote>, AdapterError> {
        let Some(price) = r.hourly_usd(self.config.fx, now)? else {
            return Ok(None);
        };
        let gpu = r.gpu_name.as_deref().unwrap_or("no GPU named");
        Ok(Some(Quote {
            venue: VENUE,
            side,
            external_id: r.url.clone(),
            price_per_hour: price,
            setup: 0,
            storage_per_hour: 0,
            egress_per_gb: 0,
            billing_increment_secs: 1,
            hard_end_at: None,
            expires_at: now + QUOTE_TTL_SECS,
            observed_at: r.observed_at.unwrap_or(now),
            interruptible: false,
            fixed_reward: false,
            region: String::new(),
            summary: format!("{} on {gpu} via {}", r.app, r.address),
            raw_price: r.raw_price(),
            asset: "ETH".to_string(),
        }))
    }
}

fn unsupported<T>(operation: Operation, side: MarketSide, reason: &str) -> Result<T, AdapterError> {
    Err(AdapterError::Unsupported {
        venue: VENUE,
        operation,
        side,
        reason: reason.to_string(),
    })
}

impl MarketAdapter for Adapter {
    fn venue(&self) -> Venue {
        VENUE
    }

    fn capabilities(&self, qualified: bool) -> CapabilityMatrix {
        let pinned = format!("livepeer/node v{}", self.config.pinned_version);
        MatrixBuilder::new(VENUE, &pinned, qualified)
            .observe(
                MarketSide::Supply,
                Operation::Probe,
                "livepeer version; GET /metrics (livepeer_build_info), /healthz, /readyz on the metrics listener; GET /discovery",
            )
            .observe(MarketSide::Supply, Operation::Capabilities, "static, from the livepeer/node documentation")
            .observe(MarketSide::Supply, Operation::Health, "GET /healthz and /readyz on the orchestrator metrics listener")
            .observe(MarketSide::Supply, Operation::Inventory, "GET /discovery on the orchestrator lists its ready runners with capacity and price")
            .observe(MarketSide::Supply, Operation::Quote, "GET /discovery on a standalone discovery service lists other orchestrators' runner prices")
            .observe(MarketSide::Supply, Operation::Obligations, "GET /metrics: livepeer_runner_sessions{state} per app registration")
            .blocked(MarketSide::Supply, Operation::Plan, WHY_NO_WRITES)
            .blocked(MarketSide::Supply, Operation::Publish, WHY_PRICE)
            .blocked(MarketSide::Supply, Operation::Amend, WHY_PRICE)
            .blocked(MarketSide::Supply, Operation::Withdraw, WHY_WITHDRAW)
            .blocked(MarketSide::Supply, Operation::Drain, WHY_DRAIN)
            .blocked(MarketSide::Supply, Operation::Receipts, WHY_RECEIPTS)
            .blocked(MarketSide::Supply, Operation::Reconcile, WHY_NO_WRITES)
            .observe(MarketSide::Demand, Operation::Capabilities, "static, from the livepeer/node documentation")
            .observe(
                MarketSide::Demand,
                Operation::Inventory,
                "signer /readyz and /metrics (livepeer_signer_deposit_eth, livepeer_signer_reserve_eth): the TicketBroker ceiling",
            )
            .observe(MarketSide::Demand, Operation::Quote, "GET /discover-orchestrators on our own signer lists runners, capacity and prices")
            .blocked(MarketSide::Demand, Operation::Probe, WHY_DEMAND_PROBE)
            .blocked(MarketSide::Demand, Operation::Health, WHY_DEMAND_PROBE)
            .blocked(MarketSide::Demand, Operation::Obligations, WHY_DEMAND_LIST)
            .blocked(MarketSide::Demand, Operation::Receipts, WHY_DEMAND_LIST)
            .block_rest(MarketSide::Demand, WHY_DEMAND_SESSION)
            .build()
    }

    fn probe(&mut self, cx: &mut Ctx<'_>) -> Result<Probe, AdapterError> {
        let c = &self.config;
        let mut probe = Probe {
            venue: VENUE,
            installed: false,
            version: None,
            version_supported: false,
            enrollment: Enrollment::Unknown,
            account: None,
            eligible: false,
            blockers: Vec::new(),
            notes: vec![
                "the adapter never bonds or buys stake; registration and activation are operator steps".to_string(),
                "the JSON field names of `livepeer chain orchestrator get` and `stake get` are not documented and are not parsed: \
                 activity is proven by the on-chain /readyz, which requires an active recipient"
                    .to_string(),
                "LPT inflation rewards are not cash and are not reported by this adapter".to_string(),
            ],
        };

        let cli_version = match cx.call(&Call::exec(VENUE, &c.program, &["version"])) {
            Ok(reply) => {
                probe.installed = true;
                if reply.succeeded() {
                    semver_token(&reply.body)
                } else {
                    None
                }
            }
            Err(AdapterError::Transport {
                error: TransportError::NotInstalled { .. },
            }) => {
                probe
                    .blockers
                    .push(format!("{} is not installed", c.program));
                return Ok(probe);
            }
            Err(e) => return Err(e),
        };

        let metrics = match cx.call(&Call::get(
            VENUE,
            &Self::url(&c.orchestrator_metrics_url, "/metrics"),
        )) {
            Ok(reply) if reply.succeeded() => Some(parse_metrics(&reply.body)),
            Ok(reply) => {
                probe.blockers.push(format!(
                    "the orchestrator metrics listener answered {}",
                    reply.status
                ));
                None
            }
            Err(AdapterError::Transport {
                error: TransportError::Unreachable { .. },
            }) => {
                probe.blockers.push(format!(
                    "the orchestrator is not running: nothing answers at {}",
                    c.orchestrator_metrics_url
                ));
                None
            }
            Err(e) => return Err(e),
        };
        let running_version = metrics.as_ref().and_then(|m| {
            m.iter()
                .find(|s| s.name == "livepeer_build_info")
                .and_then(|s| s.label("version"))
        });
        match (running_version, cli_version) {
            (Some(v), _) => probe.version = Some(v.to_string()),
            (None, Some(v)) => {
                probe.notes.push("version read from the text of `livepeer version`, whose format is not documented".to_string());
                probe.version = Some(v);
            }
            (None, None) => {}
        }
        match &probe.version {
            Some(v) => {
                probe.version_supported = version_supported(v, &c.pinned_version);
                if !probe.version_supported {
                    probe.blockers.push(format!(
                        "livepeer/node {v} is not the supported line (pinned {})",
                        c.pinned_version
                    ));
                }
            }
            None => probe
                .blockers
                .push("the livepeer/node version could not be read".to_string()),
        }
        if metrics.is_none() {
            return Ok(probe);
        }

        let healthy = cx
            .call(&Call::get(
                VENUE,
                &Self::url(&c.orchestrator_metrics_url, "/healthz"),
            ))?
            .succeeded();
        if !healthy {
            probe
                .blockers
                .push("the orchestrator /healthz check fails".to_string());
        }
        let ready = cx.call(&Call::get(
            VENUE,
            &Self::url(&c.orchestrator_metrics_url, "/readyz"),
        ))?;
        if !ready.succeeded() {
            probe.blockers.push(format!(
                "the orchestrator is not ready (/readyz {}): on chain this needs payment storage, chain access, an active recipient and valid pricing",
                ready.status
            ));
        }

        let runners = self.discovery(
            cx,
            &Call::get(VENUE, &Self::url(&c.orchestrator_url, "/discovery")),
        )?;
        let address = runners.iter().find_map(|r| r.orchestrator.clone());
        let on_chain = address.is_some();
        if runners.is_empty() {
            probe.blockers.push("no ready runner is advertised in GET /discovery, so on-chain operation cannot be proven".to_string());
        } else if !on_chain {
            probe.enrollment = Enrollment::NotEnrolled;
            probe.blockers.push(
                "the orchestrator runs off chain (discovery carries no orchestrator address): it advertises free service and cannot be paid".to_string(),
            );
        }
        let mut address_matches = true;
        if let (Some(found), Some(want)) = (&address, &c.orchestrator_address)
            && !found.eq_ignore_ascii_case(want)
        {
            address_matches = false;
            probe.blockers.push(format!(
                "discovery advertises orchestrator {found}, not the configured {want}"
            ));
        }
        probe.account = address;
        if on_chain && ready.succeeded() {
            probe.enrollment = Enrollment::Approved;
        }
        probe.eligible =
            probe.version_supported && healthy && ready.succeeded() && on_chain && address_matches;
        Ok(probe)
    }

    fn health(&mut self, cx: &mut Ctx<'_>) -> Result<Health, AdapterError> {
        let base = &self.config.orchestrator_metrics_url;
        let live = cx.call(&Call::get(VENUE, &Self::url(base, "/healthz")))?;
        if !live.succeeded() {
            return Ok(Health {
                ok: false,
                detail: format!("/healthz answered {}", live.status),
            });
        }
        let ready = cx.call(&Call::get(VENUE, &Self::url(base, "/readyz")))?;
        if !ready.succeeded() {
            return Ok(Health {
                ok: false,
                detail: format!("/readyz answered {}", ready.status),
            });
        }
        Ok(Health {
            ok: true,
            detail: "alive and ready".to_string(),
        })
    }

    fn inventory(
        &mut self,
        cx: &mut Ctx<'_>,
        side: MarketSide,
    ) -> Result<Vec<InventoryItem>, AdapterError> {
        match side {
            MarketSide::Supply => {
                let now = cx.now;
                let runners = self.discovery(
                    cx,
                    &Call::get(
                        VENUE,
                        &Self::url(&self.config.orchestrator_url, "/discovery"),
                    ),
                )?;
                Ok(runners
                    .iter()
                    .map(|r| InventoryItem {
                        external_id: r.app_id.clone().unwrap_or_else(|| r.url.clone()),
                        label: r.app.clone(),
                        listed: true,
                        // A wei price with no fresh ETH rate is reported raw in `detail`, not guessed.
                        ask_per_hour: r.hourly_usd(self.config.fx, now).ok().flatten(),
                        occupied: r.capacity_used.unwrap_or(0) > 0,
                        end_at: None,
                        detail: r.describe(),
                    })
                    .collect())
            }
            MarketSide::Demand => {
                let base = &self.config.signer_metrics_url;
                let ready = cx.call(&Call::get(VENUE, &Self::url(base, "/readyz")))?;
                let reply = cx.call_ok(&Call::get(VENUE, &Self::url(base, "/metrics")))?;
                let samples = parse_metrics(&reply.body);
                let gauge = |name: &str| samples.iter().find(|s| s.name == name).map(|s| s.value);
                let (Some(deposit), Some(reserve)) = (
                    gauge("livepeer_signer_deposit_eth"),
                    gauge("livepeer_signer_reserve_eth"),
                ) else {
                    return Err(AdapterError::Parse {
                        detail: "signer metrics carry no livepeer_signer_deposit_eth / livepeer_signer_reserve_eth".to_string(),
                    });
                };
                let state = if ready.succeeded() {
                    "signer ready".to_string()
                } else {
                    format!("signer not ready (/readyz {})", ready.status)
                };
                Ok(vec![InventoryItem {
                    external_id: "ticketbroker".to_string(),
                    label: "TicketBroker deposit and reserve".to_string(),
                    listed: ready.succeeded(),
                    ask_per_hour: None,
                    occupied: false,
                    end_at: None,
                    detail: format!(
                        "deposit {deposit} ETH, reserve {reserve} ETH (approximate, from signer metrics); {state}; \
                         the deposit plus reserve is the spending ceiling and is never funded or withdrawn by the adapter"
                    ),
                }])
            }
        }
    }

    fn quote(&mut self, cx: &mut Ctx<'_>, req: &QuoteRequest) -> Result<Vec<Quote>, AdapterError> {
        let now = cx.now;
        let call = match req.side {
            MarketSide::Supply => {
                Call::get(VENUE, &Self::url(&self.config.discovery_url, "/discovery"))
            }
            MarketSide::Demand => {
                let mut url = Self::url(&self.config.signer_url, "/discover-orchestrators");
                if let Some(app) = &self.config.demand_app {
                    url = format!("{url}?app={}", safe_id(app)?);
                }
                let call = Call::get(VENUE, &url);
                match &self.config.signer_credential {
                    Some(name) => call.with_credential(name),
                    None => call,
                }
            }
        };
        let runners = self.discovery(cx, &call)?;
        let mut quotes = Vec::new();
        for r in &runners {
            if !r.fits(req) {
                continue;
            }
            // Our own orchestrator is neither a peer to compare with nor a supplier to buy from.
            let ours = match (&r.orchestrator, &self.config.orchestrator_address) {
                (Some(a), Some(b)) => a.eq_ignore_ascii_case(b),
                _ => false,
            };
            if ours || (req.side == MarketSide::Demand && r.capacity_available == Some(0)) {
                continue;
            }
            if let Some(q) = self.quote_from(r, req.side, now)? {
                quotes.push(q);
            }
        }
        Ok(quotes)
    }

    fn plan(&self, intent: &Intent) -> Result<Vec<Call>, AdapterError> {
        unsupported(Operation::Plan, intent.side, WHY_NO_WRITES)
    }

    fn publish(&mut self, _cx: &mut Ctx<'_>, intent: &Intent) -> Result<Published, AdapterError> {
        match intent.side {
            MarketSide::Supply => unsupported(Operation::Publish, intent.side, WHY_PRICE),
            MarketSide::Demand => unsupported(Operation::Publish, intent.side, WHY_DEMAND_SESSION),
        }
    }

    fn amend(
        &mut self,
        _cx: &mut Ctx<'_>,
        _reference: &str,
        intent: &Intent,
    ) -> Result<Published, AdapterError> {
        match intent.side {
            MarketSide::Supply => unsupported(Operation::Amend, intent.side, WHY_PRICE),
            MarketSide::Demand => unsupported(Operation::Amend, intent.side, WHY_DEMAND_SESSION),
        }
    }

    fn withdraw(
        &mut self,
        _cx: &mut Ctx<'_>,
        side: MarketSide,
        _reference: &str,
        _op_id: &str,
    ) -> Result<Withdrawn, AdapterError> {
        match side {
            MarketSide::Supply => unsupported(Operation::Withdraw, side, WHY_WITHDRAW),
            MarketSide::Demand => unsupported(Operation::Withdraw, side, WHY_DEMAND_SESSION),
        }
    }

    fn obligations(
        &mut self,
        cx: &mut Ctx<'_>,
        side: MarketSide,
    ) -> Result<Vec<Obligation>, AdapterError> {
        if side == MarketSide::Demand {
            return unsupported(Operation::Obligations, side, WHY_DEMAND_LIST);
        }
        let reply = cx.call_ok(&Call::get(
            VENUE,
            &Self::url(&self.config.orchestrator_metrics_url, "/metrics"),
        ))?;
        // One obligation per app registration that holds sessions.
        let mut apps: Vec<AppSessions> = Vec::new();
        for s in parse_metrics(&reply.body) {
            if s.name != "livepeer_runner_sessions" {
                continue;
            }
            let (Some(app_id), Some(state)) = (s.label("app_id"), s.label("state")) else {
                return Err(AdapterError::Parse {
                    detail: "livepeer_runner_sessions sample without app_id or state".to_string(),
                });
            };
            if !s.value.is_finite() || s.value < 0.0 {
                return Err(AdapterError::Parse {
                    detail: "livepeer_runner_sessions sample is not a count".to_string(),
                });
            }
            let count = s.value.round() as u64;
            let idx = match apps.iter().position(|a| a.app_id == app_id) {
                Some(i) => i,
                None => {
                    apps.push(AppSessions {
                        app_id: app_id.to_string(),
                        app: s.label("app").unwrap_or("").to_string(),
                        runner_id: s.label("runner_id").map(str::to_string),
                        mode: s.label("mode").unwrap_or("").to_string(),
                        active: 0,
                        pending: 0,
                    });
                    apps.len() - 1
                }
            };
            if let Some(a) = apps.get_mut(idx) {
                match state {
                    "active" => a.active += count,
                    "pending" => a.pending += count,
                    other => {
                        return Err(AdapterError::Parse {
                            detail: format!("unknown session state {other:?}"),
                        });
                    }
                }
            }
        }
        Ok(apps
            .into_iter()
            .filter(|a| a.active + a.pending > 0)
            .map(|a| Obligation {
                reference: a.app_id.clone(),
                kind: ObligationKind::Session,
                side: MarketSide::Supply,
                external_id: a.runner_id.clone(),
                binding: a.active > 0,
                started_at: None,
                ends_at: None,
                rate_per_hour: None,
                owner_op: None,
                detail: format!(
                    "{} active and {} pending sessions on app {:?} ({}); each keeps the price it opened at",
                    a.active, a.pending, a.app, a.mode
                ),
            })
            .collect())
    }

    fn drain(
        &mut self,
        _cx: &mut Ctx<'_>,
        side: MarketSide,
        _op_id: &str,
    ) -> Result<DrainStatus, AdapterError> {
        match side {
            MarketSide::Supply => unsupported(Operation::Drain, side, WHY_DRAIN),
            MarketSide::Demand => unsupported(Operation::Drain, side, WHY_DEMAND_SESSION),
        }
    }

    fn receipts(
        &mut self,
        _cx: &mut Ctx<'_>,
        side: MarketSide,
        _since: i64,
    ) -> Result<Vec<ExternalReceipt>, AdapterError> {
        match side {
            MarketSide::Supply => unsupported(Operation::Receipts, side, WHY_RECEIPTS),
            MarketSide::Demand => unsupported(Operation::Receipts, side, WHY_DEMAND_LIST),
        }
    }

    fn reconcile(
        &mut self,
        _cx: &mut Ctx<'_>,
        side: MarketSide,
        _op_id: &str,
    ) -> Result<Reconciled, AdapterError> {
        match side {
            MarketSide::Supply => unsupported(Operation::Reconcile, side, WHY_NO_WRITES),
            MarketSide::Demand => unsupported(Operation::Reconcile, side, WHY_DEMAND_SESSION),
        }
    }
}

struct AppSessions {
    app_id: String,
    app: String,
    runner_id: Option<String>,
    mode: String,
    active: u64,
    pending: u64,
}

/// One runner record of the discovery JSON (`docs/discovery.schema.json`).
#[derive(Clone, Debug, PartialEq)]
struct Runner {
    /// The owning orchestrator's public base URL.
    address: String,
    /// Its Ethereum address; omitted off chain.
    orchestrator: Option<String>,
    url: String,
    app: String,
    /// The `{app_id}` segment of the advertised `/apps/{app_id}/app` URL.
    app_id: Option<String>,
    observed_at: Option<i64>,
    mode: Option<String>,
    capacity: Option<i64>,
    capacity_used: Option<i64>,
    capacity_available: Option<i64>,
    gpu_name: Option<String>,
    vram_mb: Option<i64>,
    price: Option<String>,
    price_usd: Option<f64>,
    currency: Option<String>,
    unit: Option<String>,
}

impl Runner {
    /// USD per hour for work billed by duration. `Ok(None)` when the runner
    /// advertises no price or a fixed per-request price. A wei price without
    /// `price_usd` needs a fresh ETH rate.
    fn hourly_usd(&self, fx: Option<Fx>, now: i64) -> Result<Option<Micros>, AdapterError> {
        if self.unit.as_deref() != Some("seconds") {
            return Ok(None);
        }
        if let Some(per_second) = self.price_usd {
            return Ok(usd_to_micros(per_second * 3600.0));
        }
        if self.currency.as_deref() != Some("wei") {
            return Ok(None);
        }
        let Some(wei_per_second) = self.price.as_deref().and_then(|p| p.parse::<f64>().ok()) else {
            return Ok(None);
        };
        let fx = fresh_fx(fx, "ETH", now)?;
        let usd_per_eth = fx.usd_micros_per_unit as f64 / crate::money::MICROS_PER_USD as f64;
        Ok(usd_to_micros(
            wei_per_second / 1.0e18 * usd_per_eth * 3600.0,
        ))
    }

    fn raw_price(&self) -> String {
        let mut s = match (&self.price, &self.currency, &self.unit) {
            (Some(p), Some(c), Some(u)) => format!("{p} {c}/{u}"),
            _ => String::new(),
        };
        if let (Some(usd), Some(u)) = (self.price_usd, &self.unit) {
            if !s.is_empty() {
                s.push_str("; ");
            }
            s.push_str(&format!("{usd} usd/{u}"));
        }
        s
    }

    fn fits(&self, req: &QuoteRequest) -> bool {
        // A runner record names one GPU at most.
        if req.gpus > 1 {
            return false;
        }
        if req.gpus == 1 && self.gpu_name.is_none() && self.vram_mb.is_none() {
            return false;
        }
        if req.min_vram_mib > 0 {
            match self.vram_mb {
                Some(mb) if mb >= 0 && mb as u64 >= req.min_vram_mib => {}
                _ => return false,
            }
        }
        true
    }

    fn describe(&self) -> String {
        let mut parts = vec![format!("app {}", self.app)];
        if let Some(m) = &self.mode {
            parts.push(format!("mode {m}"));
        }
        if let Some(c) = self.capacity {
            parts.push(format!("capacity {c}"));
        }
        if let Some(u) = self.capacity_used {
            parts.push(format!("used {u}"));
        }
        if let Some(a) = self.capacity_available {
            parts.push(format!("available {a}"));
        }
        if let Some(g) = &self.gpu_name {
            parts.push(format!("gpu {g}"));
        }
        let price = self.raw_price();
        if !price.is_empty() {
            parts.push(format!("price {price}"));
        }
        parts.join(", ")
    }
}

/// Runner records of a discovery reply. Metadata-only entries (`nodes`) and,
/// as the documentation prescribes, malformed runner records are skipped; a
/// reply that is not an array is a parse error.
fn parse_discovery(v: &Value) -> Result<Vec<Runner>, AdapterError> {
    let Value::Array(entries) = v else {
        return Err(AdapterError::Parse {
            detail: "discovery reply is not an array".to_string(),
        });
    };
    let mut out = Vec::new();
    for entry in entries {
        let Some(address) = text(entry, &["address"]) else {
            continue;
        };
        let orchestrator = text(entry, &["orchestrator"]).filter(|a| is_eth_address(a));
        let Some(Value::Array(runners)) = entry.get("runners") else {
            continue;
        };
        for r in runners {
            let (Some(url), Some(app)) = (text(r, &["url"]), text(r, &["app"])) else {
                continue;
            };
            let gpu = r.get("gpu");
            let price = r.get("price_info");
            out.push(Runner {
                address: address.clone(),
                orchestrator: orchestrator.clone(),
                app_id: app_id_of(&url),
                url,
                app,
                observed_at: text(r, &["observed_at"]).and_then(|t| rfc3339(&t)),
                mode: text(r, &["mode"]),
                capacity: integer(r, &["capacity"]),
                capacity_used: integer(r, &["capacity_used"]),
                capacity_available: integer(r, &["capacity_available"]),
                gpu_name: gpu.and_then(|g| text(g, &["name"])),
                vram_mb: gpu.and_then(|g| integer(g, &["vram_mb"])),
                price: price.and_then(|p| text(p, &["price"])),
                price_usd: price.and_then(|p| number(p, &["price_usd"])),
                currency: price.and_then(|p| text(p, &["currency"])),
                unit: price.and_then(|p| text(p, &["unit"])),
            });
        }
    }
    Ok(out)
}

fn is_eth_address(s: &str) -> bool {
    s.len() == 42 && s.starts_with("0x") && s.chars().skip(2).all(|c| c.is_ascii_hexdigit())
}

/// The `{app_id}` of an advertised `.../apps/{app_id}/app` URL.
fn app_id_of(url: &str) -> Option<String> {
    let rest = url.split("/apps/").nth(1)?;
    let id = rest.split('/').next()?;
    safe_id(id).ok().map(str::to_string)
}

/// The first `MAJOR.MINOR.PATCH` token in a text.
fn semver_token(text: &str) -> Option<String> {
    text.split(|c: char| !(c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '+'))
        .map(|t| t.trim_start_matches('v'))
        .find(|t| {
            let core = t.split(['-', '+']).next().unwrap_or("");
            let parts: Vec<&str> = core.split('.').collect();
            parts.len() == 3
                && parts
                    .iter()
                    .all(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_digit()))
        })
        .map(str::to_string)
}

/// An RFC 3339 timestamp as seconds since the epoch (fractions dropped).
fn rfc3339(s: &str) -> Option<i64> {
    let s = s.trim();
    let b = s.as_bytes();
    if b.len() < 20
        || b.get(4) != Some(&b'-')
        || b.get(7) != Some(&b'-')
        || b.get(13) != Some(&b':')
        || b.get(16) != Some(&b':')
    {
        return None;
    }
    if !matches!(b.get(10), Some(b'T') | Some(b't') | Some(b' ')) {
        return None;
    }
    let num = |from: usize, to: usize| s.get(from..to).and_then(|p| p.parse::<i64>().ok());
    let (year, month, day) = (num(0, 4)?, num(5, 7)?, num(8, 10)?);
    let (hour, minute, second) = (num(11, 13)?, num(14, 16)?, num(17, 19)?);
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || hour > 23
        || minute > 59
        || second > 60
    {
        return None;
    }
    let mut rest = s.get(19..)?;
    if let Some(frac) = rest.strip_prefix('.') {
        let digits = frac.chars().take_while(|c| c.is_ascii_digit()).count();
        if digits == 0 {
            return None;
        }
        rest = frac.get(digits..)?;
    }
    let offset = match rest {
        "Z" | "z" => 0,
        _ => {
            let sign = match rest.chars().next()? {
                '+' => 1,
                '-' => -1,
                _ => return None,
            };
            if rest.len() != 6 || rest.as_bytes().get(3) != Some(&b':') {
                return None;
            }
            let h = rest.get(1..3)?.parse::<i64>().ok()?;
            let m = rest.get(4..6)?.parse::<i64>().ok()?;
            sign * (h * 3600 + m * 60)
        }
    };
    let days = Date::new(year as i32, month as u32, day as u32).to_days();
    Some(days * DAY_SECS + hour * 3600 + minute * 60 + second - offset)
}

/// One sample of the Prometheus text exposition format.
#[derive(Clone, Debug, PartialEq)]
struct Sample {
    name: String,
    labels: Vec<(String, String)>,
    value: f64,
}

impl Sample {
    fn label(&self, key: &str) -> Option<&str> {
        self.labels
            .iter()
            .find(|(k, _)| k == key)
            .map(|(_, v)| v.as_str())
    }
}

/// Parse metric samples; comment lines and lines that are not samples are skipped.
fn parse_metrics(body: &str) -> Vec<Sample> {
    body.lines().filter_map(parse_sample).collect()
}

fn parse_sample(line: &str) -> Option<Sample> {
    let line = line.trim();
    if line.is_empty() || line.starts_with('#') {
        return None;
    }
    let name_end = line.find(|c: char| c == '{' || c.is_whitespace())?;
    let name = line.get(..name_end)?.to_string();
    let mut rest = line.get(name_end..)?;
    let mut labels = Vec::new();
    if let Some(inner) = rest.strip_prefix('{') {
        let mut chars = inner.char_indices().peekable();
        let end = loop {
            while matches!(chars.peek(), Some((_, c)) if *c == ',' || c.is_whitespace()) {
                chars.next();
            }
            if let Some((i, '}')) = chars.peek().copied() {
                break i + 1;
            }
            let mut key = String::new();
            loop {
                match chars.next()? {
                    (_, '=') => break,
                    (_, c) => key.push(c),
                }
            }
            if chars.next()?.1 != '"' {
                return None;
            }
            let mut value = String::new();
            loop {
                match chars.next()?.1 {
                    '"' => break,
                    '\\' => match chars.next()?.1 {
                        'n' => value.push('\n'),
                        c => value.push(c),
                    },
                    c => value.push(c),
                }
            }
            labels.push((key.trim().to_string(), value));
        };
        rest = inner.get(end..)?;
    }
    let value = rest.split_whitespace().next()?.parse::<f64>().ok()?;
    Some(Sample {
        name,
        labels,
        value,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rfc3339_reads_utc_fractions_and_offsets() {
        assert_eq!(rfc3339("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(
            rfc3339("2026-10-22T18:05:00Z"),
            Some(crate::tz::utc(2026, 10, 22, 18, 5))
        );
        assert_eq!(
            rfc3339("2026-10-22T18:05:00.123456Z"),
            Some(crate::tz::utc(2026, 10, 22, 18, 5))
        );
        assert_eq!(
            rfc3339("2026-10-22T20:05:00+02:00"),
            Some(crate::tz::utc(2026, 10, 22, 18, 5))
        );
        assert_eq!(rfc3339("2026-10-22"), None);
        assert_eq!(rfc3339("2026-13-22T18:05:00Z"), None);
        assert_eq!(rfc3339("not a time at all, sorry"), None);
    }

    #[test]
    fn metric_samples_parse_with_and_without_labels() {
        let s = parse_metrics(
            "# HELP x y\nlivepeer_signer_deposit_eth 0.25\nlivepeer_runner_sessions{app=\"a \\\"b\\\"\",app_id=\"a1\",state=\"active\"} 2\nbroken{\n",
        );
        assert_eq!(s.len(), 2);
        assert_eq!(s[0].name, "livepeer_signer_deposit_eth");
        assert_eq!(s[0].value, 0.25);
        assert_eq!(s[1].label("app"), Some("a \"b\""));
        assert_eq!(s[1].label("state"), Some("active"));
        assert_eq!(s[1].value, 2.0);
    }

    #[test]
    fn version_tokens_and_app_ids() {
        assert_eq!(
            semver_token("livepeer version 1.0.14 (abc)").as_deref(),
            Some("1.0.14")
        );
        assert_eq!(semver_token("v1.0.14\n").as_deref(), Some("1.0.14"));
        assert_eq!(semver_token("no version here"), None);
        assert_eq!(
            app_id_of("https://orch.example.com:8935/apps/a1/app").as_deref(),
            Some("a1")
        );
        assert_eq!(
            app_id_of("https://orch.example.com:8935/apps/--help/app"),
            None
        );
        assert_eq!(app_id_of("https://orch.example.com:8935/"), None);
    }
}
