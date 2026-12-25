//! The broker: one pass of it reads provider truth, decides, acts and
//! verifies, with no prompt anywhere on the path.
//!
//! A pass ([`Broker::tick`]) does, in order:
//!
//! 1. renew budget authority (a daemon that cannot is fenced out of new
//!    obligations and keeps serving the ones it has);
//! 2. per market, independently: health, enrollment, obligations and
//!    receipts, with backoff and one alert per blocker; a market that fails
//!    stops taking new work until two healthy passes;
//! 3. per resource: build candidates, decide, then publish, reprice or
//!    withdraw, and verify by reading back;
//! 4. per open trade: one lifecycle step.
//!
//! Exports never buy anything. Imports and cross-market resale buy only
//! against backed demand, after the worst-case spend is held in the budget.
//! In shadow mode every write is replaced by a journaled plan.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};

use crate::adapter::{
    AdapterError, Backoff, Ctx, Enrollment, ExternalReceipt, ExternalReceiptKind, Intent,
    MarketAdapter, MarketSide, Obligation, QuoteRequest, Transport,
};
use crate::budget::{
    BudgetAuthority, ChargeKind, ChargeLine, Fence, ReleaseEvidence, ReserveRequest,
};
use crate::config::{AutoEarnConfig, CostModel};
use crate::decision::{
    Action, Candidate, Current, Decision, DecisionPolicy, Pricing, SwitchMemory, decide,
};
use crate::earnings::{EarningsLedger, EntryKind, Payee, Payout, Receipt, ReceiptStatus};
use crate::money::{CENT, Micros, NATIVE_FEE_BPS, bps_floor};
use crate::resource::{Owner, ResourceBook, ResourceKind, ResourceSpec, ResourceState};
use crate::routes::{Qualification, RouteKey, RouteMode, RoutePolicy, activation};
use crate::trade::{Demand, Trade, TradePolicy, TradeState, plan};
use crate::tz::Zone;
use crate::venue::Venue;

/// The existing c0mpute checkout, as the broker needs it: is a payment hold
/// good, charge it once, release it.
pub trait BuyerPayments {
    fn hold_is_valid(&self, hold_ref: &str, amount: Micros, now: i64) -> bool;
    /// Charge the hold. `idem_key` makes a repeat harmless; returns whether
    /// this call is the one that charged.
    fn charge(
        &mut self,
        hold_ref: &str,
        amount: Micros,
        idem_key: &str,
        now: i64,
    ) -> Result<bool, String>;
    fn release(&mut self, hold_ref: &str, now: i64);
}

/// Where a rented allocation is delivered: the buyer's c0mpute job for an
/// import, or the destination market's contract for a cross-market trade.
pub trait Destination {
    /// Bind the verified allocation exclusively to the purchasing job.
    fn bind(&mut self, demand: &Demand, allocation_ref: &str, now: i64) -> Result<String, String>;
    /// `Some(true)` delivered and accepted, `Some(false)` failed, `None` still running.
    fn delivered(&mut self, demand_id: &str, now: i64) -> Option<bool>;
}

pub struct VenueSlot {
    pub adapter: Box<dyn MarketAdapter>,
    pub transport: Box<dyn Transport>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct VenueRuntime {
    pub backoff: Backoff,
    /// Healthy reconciliations since this process started. Zero means
    /// provider truth has not been read yet: nothing is scheduled on it.
    pub reconciled: u32,
    /// Why new work is suspended (renewed consent, identity check, queue).
    pub suspended: Option<String>,
    pub last_ok: i64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExportPhase {
    Offered,
    /// The publish call got no answer: reconcile by operation id.
    PublishUncertain,
    /// Withdrawal sent, not yet confirmed.
    Withdrawing,
    /// A binding award holds the resource.
    Committed,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ExportOffer {
    pub resource: String,
    pub route: RouteKey,
    pub reference: Option<String>,
    pub ask_per_hour: Option<Micros>,
    pub since: i64,
    pub op_id: String,
    /// A plan only: nothing exists on the provider and the resource stays free.
    pub shadow: bool,
    pub phase: ExportPhase,
    pub end_at: i64,
    /// The last write could not be read back yet.
    pub unconfirmed_write: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct AuditEvent {
    pub seq: u64,
    pub at: i64,
    pub kind: String,
    pub subject: String,
    pub detail: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Alert {
    pub key: String,
    pub at: i64,
    pub message: String,
}

/// Everything the broker must not forget across a restart.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct BrokerState {
    pub resources: ResourceBook,
    pub exports: BTreeMap<String, ExportOffer>,
    pub trades: BTreeMap<String, Trade>,
    /// Every job id ever brokered: one id is never brokered twice.
    pub brokered_jobs: BTreeSet<String>,
    pub earnings: EarningsLedger,
    pub memory: BTreeMap<String, SwitchMemory>,
    pub venues: BTreeMap<Venue, VenueRuntime>,
    pub decisions: Vec<Decision>,
    pub journal: Vec<AuditEvent>,
    pub alerts: Vec<Alert>,
    pub active_alerts: BTreeSet<String>,
    pub seen_receipts: BTreeSet<String>,
    /// Earning receipts waiting for the payout that settles them.
    pub awaiting_payout: BTreeMap<String, Vec<String>>,
    /// External reference ("vast:L12") to the resource and operation that
    /// created it, kept after the offer is gone so a late receipt is still
    /// attributed to the right machine.
    pub export_refs: BTreeMap<String, (String, String)>,
    pub seq: u64,
    /// The global stop: no new offers, no new trades.
    pub stopped: bool,
}

#[derive(Clone, Debug)]
pub struct BrokerSettings {
    pub node: String,
    pub operator: String,
    pub routes: RoutePolicy,
    pub decision: DecisionPolicy,
    pub trade: TradePolicy,
    pub lease_secs: i64,
    pub max_external_lease_hours: u64,
    /// The c0mpute fee on exports. Zero while payouts are operator-direct:
    /// no authorized path collects a fee from them, so none is booked.
    pub export_fee_bps: u64,
    /// Markets each resource may be offered on. No entry, no market.
    pub consent: BTreeMap<String, Vec<Venue>>,
    pub min_payout: BTreeMap<String, Micros>,
    /// Missing cost inputs make every resource ineligible.
    pub costs: Option<CostModel>,
    pub zone: Zone,
    pub qualifications: BTreeMap<RouteKey, Qualification>,
    /// Each venue's commission on what we earn there, where it is known.
    pub commission_bps: BTreeMap<Venue, u64>,
    /// Refundable collateral an open offer locks on a venue (Akash bid deposit).
    pub collateral: BTreeMap<Venue, Micros>,
    /// Conservative fill chances for a venue with no history: at or below
    /// the peer price, and above it.
    pub fill_bps: (u64, u64),
    /// Most decisions kept in memory.
    pub decision_log_cap: usize,
    /// The provider's id for a resource on a venue, from setup. Without one
    /// the resource's own id is used (the simulator's convention).
    pub external_ids: BTreeMap<(Venue, String), String>,
}

impl BrokerSettings {
    pub fn from_config(cfg: &AutoEarnConfig, node: &str, operator: &str) -> Self {
        let mut consent: BTreeMap<String, Vec<Venue>> = BTreeMap::new();
        let mut min_payout: BTreeMap<String, Micros> = BTreeMap::new();
        let mut external_ids: BTreeMap<(Venue, String), String> = BTreeMap::new();
        for r in &cfg.resources {
            consent.insert(r.id.clone(), cfg.consent_for(&r.id));
            for (market, ext) in &r.external_ids {
                if let Some(v) = Venue::parse(market) {
                    external_ids.insert((v, r.id.clone()), ext.clone());
                }
            }
            if let Some(Ok(m)) = r
                .min_payout_usd_per_hour
                .as_ref()
                .map(|s| crate::money::parse_usd(s))
            {
                min_payout.insert(r.id.clone(), m);
            }
        }
        BrokerSettings {
            node: node.to_string(),
            operator: operator.to_string(),
            routes: cfg.route_policy(),
            decision: DecisionPolicy {
                min_net_margin_bps: cfg.min_net_margin_bps,
                switch_gain_bps: cfg.switch_gain_bps,
                min_dwell_secs: cfg.min_dwell_seconds as i64,
                max_quote_age_secs: cfg.max_quote_age_seconds as i64,
                native_wins_ties: cfg.native_wins_ties,
                fresh_samples_to_switch: 2,
            },
            trade: TradePolicy {
                min_net_margin_bps: cfg.min_net_margin_bps,
                fee_bps: NATIVE_FEE_BPS,
                max_quote_age_secs: cfg.max_quote_age_seconds as i64,
                cleanup_buffer_secs: 600,
                max_external_lease_hours: cfg.max_external_lease_hours,
                verify_secs: 0,
            },
            lease_secs: (cfg.refresh_seconds as i64 * 3).max(180),
            max_external_lease_hours: cfg.max_external_lease_hours,
            export_fee_bps: 0,
            consent,
            min_payout,
            costs: cfg.costs.model().ok(),
            zone: Zone::load(&cfg.budget.timezone).unwrap_or_else(|_| Zone::utc()),
            qualifications: BTreeMap::new(),
            commission_bps: BTreeMap::new(),
            collateral: BTreeMap::new(),
            fill_bps: (5000, 500),
            decision_log_cap: 5000,
            external_ids,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct NativeView {
    /// What native work on this resource grosses per billable hour.
    pub rate_per_hour: Micros,
    pub utilization_bps: u64,
}

#[derive(Clone, Debug, Default)]
pub struct TickInput {
    pub now: i64,
    pub native: BTreeMap<String, NativeView>,
    /// FX rates are older than allowed: no new commitment priced in a non-USD asset.
    pub fx_stale: bool,
    /// The clock agrees with a trusted source. When false, no new commitments.
    pub clock_drift: bool,
    /// Cash on the funding account right now; `None` when unknown.
    pub available_cash: Option<Micros>,
    /// Fresh USD rates by token, from the node's price feed.
    pub rates: BTreeMap<String, crate::adapters::util::Fx>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct TickReport {
    pub at: i64,
    pub decisions: Vec<Decision>,
    pub events: usize,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "answer", rename_all = "snake_case")]
pub enum NativeAnswer {
    Assigned,
    /// The resource cannot take the job: route native demand elsewhere.
    Unavailable {
        reason: String,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "answer", rename_all = "snake_case")]
pub enum DemandAnswer {
    /// A trade was opened on this route.
    Matched { trade_id: String, route: RouteKey },
    /// A native offer is at least as good: keep it local.
    NativePreferred,
    /// Shadow mode: this is what would have been traded.
    WouldMatch {
        route: RouteKey,
        expected_net: i64,
        supplier_cost: Micros,
    },
    /// Nothing qualifies; the buyer's hold was released.
    NoFill { reasons: Vec<(String, String)> },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum WithdrawOutcome {
    Freed,
    LateAward,
    Pending,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Unresolved {
    pub subject: String,
    pub kind: String,
    pub earliest_release: Option<i64>,
}

pub struct Broker {
    pub settings: BrokerSettings,
    pub state: BrokerState,
    venues: BTreeMap<Venue, VenueSlot>,
    budget: Box<dyn BudgetAuthority>,
    payments: Box<dyn BuyerPayments>,
    destination: Box<dyn Destination>,
    fence: Option<Fence>,
    /// The last epoch this daemon held. Without a live fence it may still
    /// finish and release what it already owns; it may not start anything.
    last_epoch: u64,
    cash: Option<Micros>,
}

fn call_venue<R>(
    venues: &mut BTreeMap<Venue, VenueSlot>,
    venue: Venue,
    now: i64,
    write_enabled: bool,
    f: impl FnOnce(&mut dyn MarketAdapter, &mut Ctx<'_>) -> Result<R, AdapterError>,
) -> Result<R, AdapterError> {
    let Some(slot) = venues.get_mut(&venue) else {
        return Err(AdapterError::Unsupported {
            venue,
            operation: crate::adapter::Operation::Probe,
            side: MarketSide::Supply,
            reason: "no adapter is installed for this market".to_string(),
        });
    };
    let mut cx = Ctx {
        transport: slot.transport.as_mut(),
        now,
        write_enabled,
    };
    f(slot.adapter.as_mut(), &mut cx)
}

fn retry_after(e: &AdapterError) -> Option<u64> {
    match e {
        AdapterError::Transport {
            error: crate::adapter::TransportError::RateLimited { retry_after_secs },
        } => *retry_after_secs,
        _ => None,
    }
}

fn is_unsupported(e: &AdapterError) -> bool {
    matches!(e, AdapterError::Unsupported { .. })
}

fn native_route() -> RouteKey {
    RouteKey::new(Venue::C0mpute, Venue::C0mpute)
}

impl Broker {
    pub fn new(
        settings: BrokerSettings,
        state: BrokerState,
        budget: Box<dyn BudgetAuthority>,
        payments: Box<dyn BuyerPayments>,
        destination: Box<dyn Destination>,
    ) -> Self {
        let mut state = state;
        // A restart knows nothing about provider truth until it reads it.
        for rt in state.venues.values_mut() {
            rt.reconciled = 0;
        }
        Broker {
            settings,
            state,
            venues: BTreeMap::new(),
            budget,
            payments,
            destination,
            fence: None,
            last_epoch: 0,
            cash: None,
        }
    }

    pub fn add_venue(&mut self, adapter: Box<dyn MarketAdapter>, transport: Box<dyn Transport>) {
        let v = adapter.venue();
        self.state.venues.entry(v).or_default();
        self.venues.insert(v, VenueSlot { adapter, transport });
    }

    pub fn add_resource(&mut self, spec: ResourceSpec, now: i64) {
        self.state.resources.add(spec, now);
    }

    pub fn budget(&self) -> &dyn BudgetAuthority {
        self.budget.as_ref()
    }

    pub fn budget_mut(&mut self) -> &mut dyn BudgetAuthority {
        self.budget.as_mut()
    }

    // ---- bookkeeping -----------------------------------------------------

    fn next_seq(&mut self) -> u64 {
        self.state.seq += 1;
        self.state.seq
    }

    fn audit(&mut self, at: i64, kind: &str, subject: &str, detail: String) {
        let seq = self.next_seq();
        self.state.journal.push(AuditEvent {
            seq,
            at,
            kind: kind.to_string(),
            subject: subject.to_string(),
            detail,
        });
    }

    /// Raise an alert once per blocker; repeats are dropped until it clears.
    fn alert_once(&mut self, key: &str, at: i64, message: String) {
        if self.state.active_alerts.insert(key.to_string()) {
            self.state.alerts.push(Alert {
                key: key.to_string(),
                at,
                message,
            });
        }
    }

    fn clear_alert(&mut self, key: &str) {
        self.state.active_alerts.remove(key);
    }

    fn epoch(&self) -> u64 {
        self.fence
            .as_ref()
            .map(|f| f.epoch)
            .unwrap_or(self.last_epoch)
    }

    pub fn mode(&self, route: RouteKey) -> RouteMode {
        if self.state.stopped {
            return RouteMode::Off;
        }
        activation(route, &self.settings.routes, &self.settings.qualifications).mode
    }

    /// Can this market's adapter perform `op` on `side` at all? An adapter
    /// that reports the operation as blocked is never asked to do it.
    fn adapter_can(&self, v: Venue, side: MarketSide, op: crate::adapter::Operation) -> bool {
        let Some(slot) = self.venues.get(&v) else {
            return false;
        };
        let qualified = self.settings.qualifications.keys().any(|r| r.src == v || r.dst == v);
        let matrix = slot.adapter.capabilities(qualified);
        matrix.status(side, op).map(|c| c.status != crate::adapter::OpStatus::Blocked).unwrap_or(false)
    }

    fn venue_may_work(&self, v: Venue) -> Result<(), String> {
        let Some(rt) = self.state.venues.get(&v) else {
            return Err("no_adapter".to_string());
        };
        if !self.venues.contains_key(&v) {
            return Err("no_adapter".to_string());
        }
        if rt.reconciled == 0 {
            return Err("provider_state_not_reconciled".to_string());
        }
        if !rt.backoff.may_work() {
            return Err("market_unavailable".to_string());
        }
        if let Some(why) = &rt.suspended {
            return Err(why.clone());
        }
        Ok(())
    }

    fn step_resource(
        &mut self,
        id: &str,
        to: ResourceState,
        owner: Option<Owner>,
        op: &str,
        now: i64,
        note: &str,
    ) -> bool {
        let Some(version) = self.state.resources.get(id).map(|r| r.version) else {
            return false;
        };
        let epoch = self.epoch();
        match self
            .state
            .resources
            .transition(id, version, to, owner, op, epoch, now, note)
        {
            Ok(_) => true,
            Err(e) => {
                self.audit(now, "resource_move_refused", id, e.to_string());
                false
            }
        }
    }

    fn walk(
        &mut self,
        id: &str,
        path: &[ResourceState],
        owner: Option<Owner>,
        op: &str,
        now: i64,
        note: &str,
    ) -> bool {
        for to in path {
            if !self.step_resource(id, *to, owner.clone(), op, now, note) {
                return false;
            }
        }
        true
    }

    /// Bring a resource back to the free pool along the legal path.
    fn release_resource(&mut self, id: &str, now: i64, note: &str) -> bool {
        use ResourceState::*;
        let Some(state) = self.state.resources.get(id).map(|r| r.state) else {
            return false;
        };
        let path: &[ResourceState] = match state {
            Free => &[],
            Reserved | Quarantined | Released => &[Free],
            Offered => &[Reserved, Free],
            Committed | Running => &[Draining, Released, Free],
            Draining => &[Released, Free],
        };
        self.walk(id, path, None, "release", now, note)
    }

    /// Put a resource under a binding owner along the legal path.
    fn commit_resource(&mut self, id: &str, owner: Owner, now: i64, note: &str) -> bool {
        use ResourceState::*;
        let Some(state) = self.state.resources.get(id).map(|r| r.state) else {
            return false;
        };
        let path: &[ResourceState] = match state {
            Free => &[Reserved, Committed, Running],
            Reserved | Offered | Quarantined => &[Committed, Running],
            Committed => &[Running],
            Running => &[],
            Draining | Released => return false,
        };
        let op = owner.op_id.clone();
        self.walk(id, path, Some(owner), &op, now, note)
    }

    // ---- the pass --------------------------------------------------------

    pub fn tick(&mut self, input: &TickInput) -> TickReport {
        let now = input.now;
        let journal_before = self.state.journal.len();
        self.cash = input.available_cash;
        for (asset, fx) in &input.rates {
            for slot in self.venues.values_mut() {
                slot.adapter.set_rate(asset, *fx);
            }
        }

        let holder = self.settings.node.clone();
        match self.budget.acquire(&holder, now, self.settings.lease_secs) {
            Ok(f) => {
                self.last_epoch = f.epoch;
                self.fence = Some(f);
                self.clear_alert("authority");
            }
            Err(r) => {
                self.fence = None;
                self.alert_once(
                    "authority",
                    now,
                    format!("no budget authority ({}): no new obligations", r.code()),
                );
            }
        }

        let ids: Vec<Venue> = self.venues.keys().copied().collect();
        for v in ids {
            self.reconcile_venue(v, now);
        }

        let mut decisions = Vec::new();
        self.run_exports(input, &mut decisions);
        self.step_trades(input);

        let cap = self.settings.decision_log_cap;
        self.state.decisions.extend(decisions.iter().cloned());
        if self.state.decisions.len() > cap {
            let drop = self.state.decisions.len() - cap;
            self.state.decisions.drain(0..drop);
        }
        TickReport {
            at: now,
            decisions,
            events: self.state.journal.len() - journal_before,
        }
    }

    fn venue_failed(&mut self, v: Venue, now: i64, code: &str, detail: &str, retry: Option<u64>) {
        let seed = v as u64 + 1;
        let delay = {
            let rt = self.state.venues.entry(v).or_default();
            rt.reconciled = 0;
            rt.backoff.fail(now, code, retry, seed)
        };
        self.audit(
            now,
            "market_failed",
            v.as_str(),
            format!("{code}: {detail}; next retry in {delay} s"),
        );
        self.alert_once(&format!("market:{v}"), now, format!("{v}: {code}"));
        // Uncommitted offers there are in an unknown state: nothing else may
        // schedule those resources until provider truth is read again.
        let unknown: Vec<String> = self
            .state
            .exports
            .values()
            .filter(|e| e.route.dst == v && !e.shadow && e.phase != ExportPhase::Committed)
            .map(|e| e.resource.clone())
            .collect();
        for id in unknown {
            if self.state.resources.get(&id).map(|r| r.state) == Some(ResourceState::Offered) {
                self.step_resource(
                    &id,
                    ResourceState::Quarantined,
                    None,
                    "quarantine",
                    now,
                    "provider state unknown",
                );
            }
        }
    }

    fn reconcile_venue(&mut self, v: Venue, now: i64) {
        let ready = self.state.venues.entry(v).or_default().backoff.ready(now);
        if !ready {
            return;
        }
        match call_venue(&mut self.venues, v, now, false, |a, cx| a.health(cx)) {
            Ok(h) if h.ok => {}
            Ok(h) => return self.venue_failed(v, now, "unhealthy", &h.detail, None),
            Err(e) => return self.venue_failed(v, now, e.code(), &e.to_string(), retry_after(&e)),
        }
        match call_venue(&mut self.venues, v, now, false, |a, cx| a.probe(cx)) {
            Ok(p) => {
                let key = format!("enrollment:{v}");
                if p.enrollment == Enrollment::Pending || p.enrollment == Enrollment::NotEnrolled {
                    let why = if p.enrollment == Enrollment::Pending {
                        "enrollment_pending"
                    } else {
                        "not_enrolled"
                    };
                    self.state.venues.entry(v).or_default().suspended = Some(why.to_string());
                    // Reported once; rechecked every pass; resumed when it clears.
                    self.alert_once(&key, now, format!("{v}: {why}: {}", p.blockers.join("; ")));
                } else {
                    if self
                        .state
                        .venues
                        .entry(v)
                        .or_default()
                        .suspended
                        .take()
                        .is_some()
                    {
                        self.audit(
                            now,
                            "market_resumed",
                            v.as_str(),
                            "enrollment cleared".to_string(),
                        );
                    }
                    self.clear_alert(&key);
                }
            }
            Err(e) if is_unsupported(&e) => {}
            Err(e) => return self.venue_failed(v, now, e.code(), &e.to_string(), retry_after(&e)),
        }
        match call_venue(&mut self.venues, v, now, false, |a, cx| {
            a.obligations(cx, MarketSide::Supply)
        }) {
            Ok(obs) => self.reconcile_exports(v, &obs, now),
            Err(e) if is_unsupported(&e) => {}
            Err(e) => return self.venue_failed(v, now, e.code(), &e.to_string(), retry_after(&e)),
        }
        match call_venue(&mut self.venues, v, now, false, |a, cx| {
            a.obligations(cx, MarketSide::Demand)
        }) {
            Ok(obs) => self.reconcile_rentals(v, &obs, now),
            Err(e) if is_unsupported(&e) => {}
            Err(e) => return self.venue_failed(v, now, e.code(), &e.to_string(), retry_after(&e)),
        }
        let since = self
            .state
            .venues
            .get(&v)
            .map(|rt| rt.last_ok)
            .unwrap_or(0)
            .saturating_sub(3600)
            .max(0);
        for side in [MarketSide::Supply, MarketSide::Demand] {
            match call_venue(&mut self.venues, v, now, false, |a, cx| {
                a.receipts(cx, side, since)
            }) {
                Ok(rs) => self.ingest(v, side, rs, now),
                Err(e) if is_unsupported(&e) => {}
                Err(e) => {
                    return self.venue_failed(v, now, e.code(), &e.to_string(), retry_after(&e));
                }
            }
        }
        let resumed = {
            let rt = self.state.venues.entry(v).or_default();
            let was_down = !rt.backoff.may_work();
            let ok = rt.backoff.succeed();
            rt.reconciled = rt.reconciled.saturating_add(1);
            rt.last_ok = now;
            was_down && ok
        };
        if resumed {
            self.audit(
                now,
                "market_resumed",
                v.as_str(),
                "two healthy reconciliations".to_string(),
            );
        }
        if self
            .state
            .venues
            .get(&v)
            .map(|rt| rt.backoff.may_work())
            .unwrap_or(false)
        {
            self.clear_alert(&format!("market:{v}"));
        }
    }

    fn reconcile_exports(&mut self, v: Venue, obs: &[Obligation], now: i64) {
        let ours: Vec<ExportOffer> = self
            .state
            .exports
            .values()
            .filter(|e| e.route.dst == v && !e.shadow)
            .cloned()
            .collect();
        for ex in ours {
            // A venue that cannot label what we create (Vast) is matched on
            // the provider's own id for the machine.
            let external = self.external_id(v, &ex.resource);
            let unlabeled = obs.iter().all(|o| o.owner_op.is_none());
            let matches = |o: &Obligation| {
                (ex.reference.is_some() && Some(&o.reference) == ex.reference.as_ref())
                    || o.owner_op.as_deref() == Some(ex.op_id.as_str())
                    || (o.binding && o.external_id.as_deref() == Some(external.as_str()))
                    || (unlabeled && o.external_id.as_deref() == Some(external.as_str()))
            };
            let award = obs.iter().find(|o| o.binding && matches(o)).cloned();
            let listed = obs.iter().find(|o| !o.binding && matches(o)).cloned();
            let id = ex.resource.clone();
            match (ex.phase, award, listed) {
                (ExportPhase::Committed, Some(_), _) => {}
                (ExportPhase::Committed, None, _) => {
                    // The work ended and the provider released it: clean up,
                    // health-check, back to the free pool, and re-decide.
                    self.release_resource(&id, now, "external work ended");
                    self.state.exports.remove(&id);
                    self.state.memory.remove(&id);
                    self.audit(
                        now,
                        "export_released",
                        &id,
                        format!("{} ended; resource restored to the free pool", ex.route),
                    );
                }
                (_, Some(a), _) => {
                    self.state.export_refs.insert(
                        format!("{v}:{}", a.reference),
                        (id.clone(), ex.op_id.clone()),
                    );
                    let owner = Owner {
                        venue: v,
                        route: ex.route,
                        reference: a.reference.clone(),
                        op_id: ex.op_id.clone(),
                    };
                    self.commit_resource(&id, owner, now, "external award");
                    if let Some(e) = self.state.exports.get_mut(&id) {
                        e.phase = ExportPhase::Committed;
                        e.reference = Some(a.reference.clone());
                        e.unconfirmed_write = false;
                    }
                    self.audit(
                        now,
                        "export_awarded",
                        &id,
                        format!("{} award {}", ex.route, a.reference),
                    );
                }
                (ExportPhase::Withdrawing, None, Some(_)) => {}
                (_, None, Some(l)) => {
                    // The offer is on the book: recover from quarantine or an uncertain publish.
                    self.state.export_refs.insert(
                        format!("{v}:{}", l.reference),
                        (id.clone(), ex.op_id.clone()),
                    );
                    let state = self.state.resources.get(&id).map(|r| r.state);
                    if state == Some(ResourceState::Quarantined) {
                        let owner = Owner {
                            venue: v,
                            route: ex.route,
                            reference: l.reference.clone(),
                            op_id: ex.op_id.clone(),
                        };
                        self.step_resource(
                            &id,
                            ResourceState::Offered,
                            Some(owner),
                            &ex.op_id,
                            now,
                            "offer found on the provider",
                        );
                    }
                    if let Some(e) = self.state.exports.get_mut(&id) {
                        e.phase = ExportPhase::Offered;
                        e.reference = Some(l.reference.clone());
                        if l.rate_per_hour.is_some() && l.rate_per_hour == e.ask_per_hour {
                            e.unconfirmed_write = false;
                        }
                        // A token-priced ask drifts with the token. Past 5% the
                        // book is corrected, so the next decision reprices it.
                        if let (Some(seen), Some(ask)) = (l.rate_per_hour, e.ask_per_hour)
                            && !e.unconfirmed_write
                            && seen.abs_diff(ask) * 20 > ask
                        {
                            e.ask_per_hour = Some(seen);
                        }
                    }
                }
                (_, None, None) => {
                    // Neither awarded nor listed: expired, withdrawn or never created.
                    self.release_resource(&id, now, "offer no longer on the provider");
                    self.state.exports.remove(&id);
                    self.audit(
                        now,
                        "export_gone",
                        &id,
                        format!("{} offer is no longer listed", ex.route),
                    );
                }
            }
        }
    }

    fn reconcile_rentals(&mut self, v: Venue, obs: &[Obligation], now: i64) {
        for o in obs.iter().filter(|o| o.binding) {
            let Some(op) = &o.owner_op else {
                // Not labeled as ours: reported once, never touched.
                let key = format!("unrecognized:{v}:{}", o.reference);
                if self.state.active_alerts.insert(key.clone()) {
                    self.audit(
                        now,
                        "unrecognized_obligation",
                        v.as_str(),
                        format!(
                            "{} is on the account and was not created by Auto Earn",
                            o.reference
                        ),
                    );
                }
                continue;
            };
            let known = self
                .state
                .trades
                .values()
                .find(|t| &t.rent_op == op)
                .map(|t| (t.id.clone(), t.state, t.torn_down));
            // A rental still running for a trade of ours that already ended,
            // or labeled as this node's and matching no trade, is stranded.
            // Another node's rental on a shared account is not ours to end.
            let mine = op.starts_with(&format!("trade-{}-", self.settings.node));
            let orphan = match known {
                None => mine,
                Some((_, state, _)) => state.is_terminal(),
            };
            if !orphan {
                continue;
            }
            // Ours, and no open trade owns it: terminate the stranded capacity.
            let reference = o.reference.clone();
            let sweep_op = format!("sweep:{op}");
            let live = self.settings.routes.live;
            match call_venue(&mut self.venues, v, now, live, |a, cx| {
                a.withdraw(cx, MarketSide::Demand, &reference, &sweep_op)
            }) {
                Ok(w) if w.confirmed => {
                    self.audit(
                        now,
                        "orphan_swept",
                        v.as_str(),
                        format!("{reference} (from {op}) terminated"),
                    );
                }
                Ok(_) => self.audit(now, "orphan_sweep_pending", v.as_str(), reference.clone()),
                Err(e) => self.audit(
                    now,
                    "orphan_sweep_failed",
                    v.as_str(),
                    format!("{reference}: {}", e.code()),
                ),
            }
            self.alert_once(
                &format!("orphan:{v}:{reference}"),
                now,
                format!("{v}: stranded rental {reference} found and terminated"),
            );
        }
    }

    fn ingest(&mut self, v: Venue, side: MarketSide, receipts: Vec<ExternalReceipt>, now: i64) {
        for r in receipts {
            let key = format!("{v}:{}", r.id);
            if !self.state.seen_receipts.insert(key.clone()) {
                continue;
            }
            match (side, r.kind) {
                (MarketSide::Supply, ExternalReceiptKind::Earning)
                | (MarketSide::Supply, ExternalReceiptKind::Held)
                | (MarketSide::Supply, ExternalReceiptKind::Reward) => {
                    let route = RouteKey::new(Venue::C0mpute, v);
                    let export = self
                        .state
                        .export_refs
                        .get(&format!("{v}:{}", r.reference))
                        .cloned();
                    let resource = export.as_ref().map(|e| e.0.clone()).unwrap_or_default();
                    let cash = r.kind == ExternalReceiptKind::Earning && r.usd.is_some();
                    let gross = if r.kind == ExternalReceiptKind::Reward {
                        0
                    } else {
                        r.usd.unwrap_or(0) as i64
                    };
                    let commission = bps_floor(
                        gross as u64,
                        self.settings.commission_bps.get(&v).copied().unwrap_or(0),
                    ) as i64;
                    let fee = bps_floor(gross as u64, self.settings.export_fee_bps) as i64;
                    let cost = match (&self.settings.costs, r.billable_secs) {
                        (Some(c), secs) if secs > 0 && r.kind == ExternalReceiptKind::Earning => {
                            let hour = ((r.at + self.settings.zone.offset_at(r.at))
                                .rem_euclid(86_400)
                                / 3600) as u8;
                            (c.run_cost_per_hour(hour, 1) as u128 * secs as u128).div_ceil(3600)
                                as i64
                        }
                        _ => 0,
                    };
                    let status = match r.kind {
                        ExternalReceiptKind::Held => ReceiptStatus::Held,
                        ExternalReceiptKind::Reward => ReceiptStatus::Estimate,
                        _ if !cash => ReceiptStatus::Estimate,
                        _ if r.settled => ReceiptStatus::Confirmed,
                        _ => ReceiptStatus::Accrued,
                    };
                    let entry = Receipt {
                        id: key.clone(),
                        kind: EntryKind::Receipt,
                        corrects: None,
                        market: v,
                        route,
                        operator: self.settings.operator.clone(),
                        node: self.settings.node.clone(),
                        resource,
                        external_account: String::new(),
                        offer_ref: export.as_ref().map(|e| e.1.clone()).unwrap_or_default(),
                        contract_ref: r.id.clone(),
                        trade_id: None,
                        asset: r.asset.clone(),
                        amount_raw: r.amount_raw.clone(),
                        gross,
                        external_commission: commission,
                        c0mpute_fee: fee,
                        cost,
                        operator_net: gross - commission - fee - cost,
                        fx_rate: None,
                        converted_at: r.converted_at,
                        status,
                        payout_ref: None,
                        payee: Payee::OperatorDirect,
                        at: r.at,
                        updated_at: now,
                    };
                    if let Err(e) = self.state.earnings.record(entry) {
                        self.audit(now, "receipt_refused", v.as_str(), e.to_string());
                    }
                    if let Some(p) = &r.payout_ref {
                        self.state
                            .awaiting_payout
                            .entry(format!("{v}:{p}"))
                            .or_default()
                            .push(key.clone());
                    }
                }
                (MarketSide::Supply, ExternalReceiptKind::Payout) => {
                    let ids = self.state.awaiting_payout.remove(&key).unwrap_or_default();
                    let payout = Payout {
                        id: key.clone(),
                        market: v,
                        at: r.at,
                        usd: r.usd.unwrap_or(0) as i64,
                        receipt_ids: ids,
                    };
                    for id in &payout.receipt_ids {
                        let _ = self
                            .state
                            .earnings
                            .advance(id, ReceiptStatus::Confirmed, now);
                    }
                    match self.state.earnings.link_payout(payout) {
                        Ok(_) => self.audit(now, "payout_reconciled", v.as_str(), r.id.clone()),
                        Err(e) => self.audit(now, "payout_unreconciled", v.as_str(), e.to_string()),
                    }
                }
                (_, ExternalReceiptKind::Reversal) => {
                    let target = format!("{v}:{}", r.reference);
                    match self.state.earnings.reverse(&target, &key, now) {
                        Ok(_) => {
                            self.audit(now, "receipt_reversed", v.as_str(), r.reference.clone())
                        }
                        Err(e) => self.audit(now, "reversal_unmatched", v.as_str(), e.to_string()),
                    }
                }
                (MarketSide::Demand, ExternalReceiptKind::Charge) => {
                    self.ingest_charge(v, &r, &key, now)
                }
                _ => {
                    self.audit(
                        now,
                        "receipt_ignored",
                        v.as_str(),
                        format!("{:?} {}", r.kind, r.id),
                    );
                }
            }
        }
    }

    fn ingest_charge(&mut self, v: Venue, r: &ExternalReceipt, key: &str, now: i64) {
        let amount = r.usd.unwrap_or(0);
        let trade = self
            .state
            .trades
            .values()
            .find(|t| t.supplier_ref.as_deref() == Some(r.reference.as_str()))
            .map(|t| t.id.clone());
        let Some(tid) = trade else {
            // A charge no trade explains is still real spend.
            self.budget
                .post_unreserved(key, amount, r.at, "charge with no matching trade", now);
            self.alert_once(
                &format!("charge:{key}"),
                now,
                format!("{v}: charge {} matches no trade", r.id),
            );
            return;
        };
        let (terminal, rent_op, reserved_at, receipt_id, route) = {
            let t = &self.state.trades[&tid];
            let reserved_at = t
                .history
                .iter()
                .find(|h| h.to == TradeState::Reserved)
                .map(|h| h.at)
                .unwrap_or(r.at);
            (
                t.state.is_terminal(),
                t.rent_op.clone(),
                reserved_at,
                t.receipt_id.clone(),
                t.plan.route,
            )
        };
        if !terminal {
            if let Err(e) = self.budget.post(&rent_op, key, amount, None, now) {
                self.audit(now, "charge_post_failed", &tid, e.to_string());
            }
            if let Some(t) = self.state.trades.get_mut(&tid) {
                t.supplier_charged += amount;
            }
            return;
        }
        // A late invoice after the trade closed: it keeps the trade's original
        // budget period, and the earnings get a compensating entry.
        self.budget
            .post_unreserved(key, amount, reserved_at, "late invoice", now);
        if let Some(t) = self.state.trades.get_mut(&tid) {
            t.supplier_charged += amount;
        }
        if let Some(orig) = receipt_id.and_then(|id| self.state.earnings.get(&id).cloned()) {
            let mut c = orig.clone();
            c.id = format!("{}:late:{}", orig.id, r.id);
            c.kind = EntryKind::Correction;
            c.corrects = Some(orig.id.clone());
            c.gross = 0;
            c.external_commission = 0;
            c.c0mpute_fee = 0;
            c.cost = amount as i64;
            c.operator_net = -(amount as i64);
            c.at = now;
            c.updated_at = now;
            let _ = self.state.earnings.record(c);
        }
        self.audit(
            now,
            "late_invoice",
            &tid,
            format!(
                "{route}: {} posted to the trade's original period",
                crate::money::format_usd(amount)
            ),
        );
        self.alert_once(
            &format!("late:{key}"),
            now,
            format!("{v}: late charge on closed trade {tid}"),
        );
    }

    // ---- exports ---------------------------------------------------------

    fn external_request(spec: &ResourceSpec, hours: u64) -> QuoteRequest {
        QuoteRequest {
            side: MarketSide::Supply,
            gpus: if spec.kind == ResourceKind::Gpu || spec.kind == ResourceKind::Host {
                1
            } else {
                0
            },
            min_vram_mib: spec.vram_mib,
            cpu_cores: (spec.cpu_milli / 1000) as u32,
            ram_mib: spec.ram_mib,
            disk_gb: spec.disk_gb,
            hours,
        }
    }

    fn candidates(&mut self, spec: &ResourceSpec, input: &TickInput) -> Vec<Candidate> {
        let now = input.now;
        let Some(costs) = self.settings.costs.clone() else {
            return Vec::new();
        };
        let hour = ((now + self.settings.zone.offset_at(now)).rem_euclid(86_400) / 3600) as u8;
        let term = self.settings.max_external_lease_hours.max(1);
        let mut out = Vec::new();
        if let Some(nv) = input.native.get(&spec.id) {
            out.push(Candidate {
                route: native_route(),
                pricing: Pricing::Native {
                    rate_per_hour: nv.rate_per_hour,
                },
                utilization_bps: nv.utilization_bps,
                external_commission_bps: 0,
                c0mpute_fee_bps: NATIVE_FEE_BPS,
                cost_per_hour: costs.run_cost_per_hour(hour, 1),
                transition_cost: 0,
                term_hours: 1,
                quote_at: now,
                low_confidence: false,
                cash: true,
                blocked: None,
            });
        }
        let consented = self
            .settings
            .consent
            .get(&spec.id)
            .cloned()
            .unwrap_or_default();
        for v in consented {
            let route = RouteKey::new(Venue::C0mpute, v);
            let act = activation(route, &self.settings.routes, &self.settings.qualifications);
            let mut blocked: Option<String> = None;
            if self.state.stopped {
                blocked = Some("stopped".to_string());
            } else if act.mode == RouteMode::Off {
                blocked = act.reasons.first().map(|r| r.code().to_string());
            } else if !self.adapter_can(v, MarketSide::Supply, crate::adapter::Operation::Publish) {
                // The provider documents no way to list or price from outside.
                blocked = Some(crate::venue::Reason::AdapterBlocked.code().to_string());
            } else if let Err(why) = self.venue_may_work(v) {
                blocked = Some(why);
            } else if input.clock_drift {
                blocked = Some("clock_drift".to_string());
            }
            let mut pricing = Pricing::Configurable {
                tick: CENT,
                peer_ask: None,
                fill_at_or_below_peer_bps: 0,
                fill_above_peer_bps: 0,
            };
            let mut quote_at = now;
            let mut cash = true;
            if blocked.is_none() {
                let req = Self::external_request(spec, term);
                match call_venue(&mut self.venues, v, now, false, |a, cx| a.quote(cx, &req)) {
                    Ok(quotes) => match quotes.iter().min_by_key(|q| q.price_per_hour) {
                        Some(q) => {
                            quote_at = q.observed_at;
                            cash = q.asset != "points";
                            if input.fx_stale && q.asset != "USD" {
                                blocked = Some("fx_stale".to_string());
                            }
                            pricing = if q.fixed_reward {
                                Pricing::FixedReward {
                                    rate_per_hour: q.price_per_hour,
                                }
                            } else {
                                Pricing::Configurable {
                                    tick: CENT,
                                    peer_ask: Some(q.price_per_hour),
                                    fill_at_or_below_peer_bps: self.settings.fill_bps.0,
                                    fill_above_peer_bps: self.settings.fill_bps.1,
                                }
                            };
                        }
                        None => blocked = Some("no_price_data".to_string()),
                    },
                    // The market publishes no comparable price. An ask of our
                    // own still covers cost and margin; it is only less sure
                    // to be taken, which the lower fill chance reflects.
                    Err(e) if is_unsupported(&e) => {
                        pricing = Pricing::Configurable {
                            tick: CENT,
                            peer_ask: None,
                            fill_at_or_below_peer_bps: self.settings.fill_bps.0,
                            fill_above_peer_bps: self.settings.fill_bps.1,
                        };
                    }
                    Err(e) => blocked = Some(e.code().to_string()),
                }
            }
            out.push(Candidate {
                route,
                pricing,
                utilization_bps: 10_000,
                external_commission_bps: self.settings.commission_bps.get(&v).copied().unwrap_or(0),
                c0mpute_fee_bps: self.settings.export_fee_bps,
                cost_per_hour: costs.run_cost_per_hour(hour, term),
                transition_cost: 0,
                term_hours: term,
                quote_at,
                low_confidence: !self.settings.commission_bps.contains_key(&v),
                cash,
                blocked,
            });
        }
        out
    }

    fn run_exports(&mut self, input: &TickInput, decisions: &mut Vec<Decision>) {
        let now = input.now;
        let ids: Vec<String> = self
            .state
            .resources
            .all()
            .map(|r| r.spec.id.clone())
            .collect();
        for id in ids {
            let Some(res) = self.state.resources.get(&id).cloned() else {
                continue;
            };
            let export = self.state.exports.get(&id).cloned();
            // Retry an in-flight write before deciding anything new.
            if let Some(ex) = &export {
                match ex.phase {
                    ExportPhase::Withdrawing => {
                        self.withdraw_export(&id, now, "retry");
                        continue;
                    }
                    ExportPhase::PublishUncertain => {
                        self.resolve_uncertain_publish(&id, now);
                        continue;
                    }
                    _ => {}
                }
            }
            if res.protected {
                continue;
            }
            if res.state == ResourceState::Quarantined {
                continue;
            }
            let native_busy = res
                .owner
                .as_ref()
                .map(|o| o.venue == Venue::C0mpute)
                .unwrap_or(false)
                && res.state != ResourceState::Free;
            if native_busy {
                continue;
            }
            if self.settings.costs.is_none() {
                if !self
                    .settings
                    .consent
                    .get(&id)
                    .map(|c| c.is_empty())
                    .unwrap_or(true)
                {
                    self.alert_once(
                        &format!("costs:{id}"),
                        now,
                        format!(
                            "{id}: cost inputs are missing, so it is not eligible for any market"
                        ),
                    );
                }
                continue;
            }
            let candidates = self.candidates(&res.spec, input);
            if candidates.is_empty() && export.is_none() {
                continue;
            }
            let current = export.as_ref().map(|e| Current {
                route: e.route,
                ask_per_hour: e.ask_per_hour,
                since: e.since,
                committed: e.phase == ExportPhase::Committed,
            });
            let policy = self.settings.decision.clone();
            let mut memory = self.state.memory.remove(&id).unwrap_or_default();
            let mut d = decide(
                &id,
                &candidates,
                current.as_ref(),
                &mut memory,
                &policy,
                now,
            );
            self.state.memory.insert(id.clone(), memory);
            // The operator's minimum payout is a second floor under any ask.
            if let Some(min) = self.settings.min_payout.get(&id).copied() {
                match &mut d.action {
                    Action::Offer {
                        ask_per_hour: Some(a),
                        ..
                    }
                    | Action::Switch {
                        ask_per_hour: Some(a),
                        ..
                    } => *a = (*a).max(min),
                    Action::Reprice { ask_per_hour, .. } => {
                        *ask_per_hour = (*ask_per_hour).max(min)
                    }
                    _ => {}
                }
            }
            self.execute(&id, &d, now);
            decisions.push(d);
        }
    }

    fn execute(&mut self, id: &str, d: &Decision, now: i64) {
        match &d.action {
            Action::Idle | Action::Keep { .. } => {}
            Action::Offer {
                route,
                ask_per_hour,
            } => self.publish_export(id, *route, *ask_per_hour, now),
            Action::Reprice {
                route,
                ask_per_hour,
            } => self.reprice_export(id, *route, *ask_per_hour, now),
            Action::Withdraw { .. } => {
                self.withdraw_export(id, now, &d.reason);
            }
            Action::Switch {
                to, ask_per_hour, ..
            } => {
                // Leave the current venue first; the new offer goes out only
                // once the withdrawal is confirmed and the resource is free.
                if self.withdraw_export(id, now, "switch") == WithdrawOutcome::Freed {
                    self.publish_export(id, *to, *ask_per_hour, now);
                }
            }
        }
    }

    fn external_id(&self, v: Venue, id: &str) -> String {
        self.settings
            .external_ids
            .get(&(v, id.to_string()))
            .cloned()
            .unwrap_or_else(|| id.to_string())
    }

    fn intent_for(&self, v: Venue, id: &str, ask: Option<Micros>, now: i64, op_id: &str) -> Intent {
        Intent {
            side: MarketSide::Supply,
            op_id: op_id.to_string(),
            resource_id: id.to_string(),
            external_id: Some(self.external_id(v, id)),
            ask_per_hour: ask,
            end_at: now + self.settings.max_external_lease_hours.max(1) as i64 * 3600,
            max_total: 0,
            workload: None,
        }
    }

    fn publish_export(&mut self, id: &str, route: RouteKey, ask: Option<Micros>, now: i64) {
        let offer = |shadow: bool,
                     phase: ExportPhase,
                     reference: Option<String>,
                     op_id: &str,
                     end_at: i64,
                     unconfirmed: bool| ExportOffer {
            resource: id.to_string(),
            route,
            reference,
            ask_per_hour: ask,
            since: now,
            op_id: op_id.to_string(),
            shadow,
            phase,
            end_at,
            unconfirmed_write: unconfirmed,
        };
        if route == native_route() {
            // Native work goes through the existing scheduler. This only
            // records the stance, so a later switch can be measured against it.
            self.state.exports.insert(
                id.to_string(),
                offer(true, ExportPhase::Offered, None, "native", now, false),
            );
            return;
        }
        let v = route.dst;
        let seq = self.next_seq();
        let op_id = format!("exp:{}:{}:{}", self.settings.node, id, seq);
        let intent = self.intent_for(v, id, ask, now, &op_id);
        if self.mode(route) != RouteMode::Live {
            let plan = call_venue(&mut self.venues, v, now, false, |a, _cx| a.plan(&intent));
            let detail = match plan {
                Ok(calls) => calls
                    .iter()
                    .map(|c| c.signature())
                    .collect::<Vec<_>>()
                    .join(" && "),
                Err(e) => format!("no plan: {}", e.code()),
            };
            self.audit(
                now,
                "shadow_publish",
                id,
                format!("{route} ask {:?}: {detail}", ask),
            );
            self.state.exports.insert(
                id.to_string(),
                offer(
                    true,
                    ExportPhase::Offered,
                    None,
                    &op_id,
                    intent.end_at,
                    false,
                ),
            );
            return;
        }
        let Some(fence) = self.fence.clone() else {
            self.audit(
                now,
                "publish_skipped",
                id,
                "no budget authority: a fenced-out daemon creates no obligations".to_string(),
            );
            return;
        };
        let collateral = self.settings.collateral.get(&v).copied().unwrap_or(0);
        if collateral > 0 {
            let req = ReserveRequest {
                op_id: op_id.clone(),
                trade_id: op_id.clone(),
                route: route.to_string(),
                node: self.settings.node.clone(),
                lines: Vec::new(),
                collateral,
                available_cash: self.cash,
            };
            if let Err(r) = self.budget.reserve(&req, &fence, now) {
                self.audit(
                    now,
                    "publish_refused",
                    id,
                    format!("{route}: collateral: {}", r.code()),
                );
                return;
            }
        }
        if !self.step_resource(
            id,
            ResourceState::Reserved,
            None,
            &op_id,
            now,
            "reserved for an external offer",
        ) {
            return;
        }
        // The intent is on record before the external write.
        self.audit(
            now,
            "intent",
            id,
            format!("{op_id}: publish on {route} at {:?}", ask),
        );
        match call_venue(&mut self.venues, v, now, true, |a, cx| {
            a.publish(cx, &intent)
        }) {
            Ok(p) => {
                let owner = Owner {
                    venue: v,
                    route,
                    reference: p.reference.clone(),
                    op_id: op_id.clone(),
                };
                self.state.export_refs.insert(
                    format!("{v}:{}", p.reference),
                    (id.to_string(), op_id.clone()),
                );
                self.step_resource(
                    id,
                    ResourceState::Offered,
                    Some(owner),
                    &op_id,
                    now,
                    "offer published",
                );
                if !p.verified {
                    self.audit(
                        now,
                        "delayed_confirmation",
                        id,
                        format!("{route}: publish not yet readable on the provider"),
                    );
                }
                self.state.exports.insert(
                    id.to_string(),
                    offer(
                        false,
                        ExportPhase::Offered,
                        Some(p.reference),
                        &op_id,
                        intent.end_at,
                        !p.verified,
                    ),
                );
                self.audit(now, "export_published", id, format!("{route} at {:?}", ask));
            }
            Err(e) if e.is_uncertain() => {
                self.step_resource(
                    id,
                    ResourceState::Quarantined,
                    None,
                    &op_id,
                    now,
                    "publish outcome unknown",
                );
                self.state.exports.insert(
                    id.to_string(),
                    offer(
                        false,
                        ExportPhase::PublishUncertain,
                        None,
                        &op_id,
                        intent.end_at,
                        true,
                    ),
                );
                self.audit(
                    now,
                    "publish_uncertain",
                    id,
                    format!("{route}: {}; will reconcile before any retry", e.code()),
                );
            }
            Err(e) => {
                self.step_resource(id, ResourceState::Free, None, &op_id, now, "publish failed");
                if collateral > 0 {
                    let _ = self.budget.release(
                        &op_id,
                        ReleaseEvidence::ConfirmedNotCreated,
                        &fence,
                        now,
                    );
                }
                self.audit(now, "publish_failed", id, format!("{route}: {}", e.code()));
                if e.is_transient() {
                    self.venue_failed(v, now, e.code(), &e.to_string(), retry_after(&e));
                }
            }
        }
    }

    fn resolve_uncertain_publish(&mut self, id: &str, now: i64) {
        let Some(ex) = self.state.exports.get(id).cloned() else {
            return;
        };
        let v = ex.route.dst;
        let op = ex.op_id.clone();
        match call_venue(&mut self.venues, v, now, false, |a, cx| {
            a.reconcile(cx, MarketSide::Supply, &op)
        }) {
            Ok(r) if r.exists => {
                let reference = r.reference.unwrap_or_default();
                let owner = Owner {
                    venue: v,
                    route: ex.route,
                    reference: reference.clone(),
                    op_id: op.clone(),
                };
                self.step_resource(
                    id,
                    ResourceState::Offered,
                    Some(owner),
                    &op,
                    now,
                    "reconciled: the offer exists",
                );
                if let Some(e) = self.state.exports.get_mut(id) {
                    e.phase = ExportPhase::Offered;
                    e.reference = Some(reference);
                    e.unconfirmed_write = false;
                }
                self.audit(
                    now,
                    "publish_reconciled",
                    id,
                    "the provider holds the offer; no second one is sent".to_string(),
                );
            }
            Ok(_) => {
                self.release_resource(id, now, "reconciled: no offer was created");
                self.state.exports.remove(id);
                if let Some(f) = self.fence.clone() {
                    let _ = self
                        .budget
                        .release(&op, ReleaseEvidence::ConfirmedNotCreated, &f, now);
                }
                self.audit(
                    now,
                    "publish_reconciled",
                    id,
                    "the provider holds nothing for this operation".to_string(),
                );
            }
            Err(e) => self.audit(now, "reconcile_pending", id, e.code().to_string()),
        }
    }

    fn reprice_export(&mut self, id: &str, route: RouteKey, ask: Micros, now: i64) {
        let Some(ex) = self.state.exports.get(id).cloned() else {
            return;
        };
        if ex.shadow {
            if let Some(e) = self.state.exports.get_mut(id) {
                e.ask_per_hour = Some(ask);
            }
            self.audit(
                now,
                "shadow_reprice",
                id,
                format!("{route} to {}", crate::money::format_usd(ask)),
            );
            return;
        }
        let (Some(reference), ExportPhase::Offered) = (ex.reference.clone(), ex.phase) else {
            return;
        };
        let intent = self.intent_for(route.dst, id, Some(ask), now, &ex.op_id);
        match call_venue(&mut self.venues, route.dst, now, true, |a, cx| {
            a.amend(cx, &reference, &intent)
        }) {
            Ok(p) => {
                if let Some(e) = self.state.exports.get_mut(id) {
                    e.ask_per_hour = Some(ask);
                    e.unconfirmed_write = !p.verified;
                }
                if !p.verified {
                    self.audit(
                        now,
                        "delayed_confirmation",
                        id,
                        format!("{route}: new price not yet readable on the provider"),
                    );
                }
                self.audit(
                    now,
                    "export_repriced",
                    id,
                    format!("{route} to {}", crate::money::format_usd(ask)),
                );
            }
            Err(e) => {
                // The old ask stays on record, so the next pass decides the
                // same reprice again; an amend is idempotent.
                self.audit(now, "reprice_failed", id, format!("{route}: {}", e.code()));
                if e.is_transient() {
                    self.venue_failed(route.dst, now, e.code(), &e.to_string(), retry_after(&e));
                }
            }
        }
    }

    fn withdraw_export(&mut self, id: &str, now: i64, why: &str) -> WithdrawOutcome {
        let Some(ex) = self.state.exports.get(id).cloned() else {
            return WithdrawOutcome::Freed;
        };
        if ex.shadow {
            self.state.exports.remove(id);
            if ex.route != native_route() {
                self.audit(now, "shadow_withdraw", id, format!("{} ({why})", ex.route));
            }
            return WithdrawOutcome::Freed;
        }
        if ex.phase == ExportPhase::Committed {
            // A binding award keeps its resource until a valid release.
            return WithdrawOutcome::LateAward;
        }
        let Some(reference) = ex.reference.clone() else {
            return WithdrawOutcome::Pending;
        };
        let v = ex.route.dst;
        let op = format!("{}:withdraw", ex.op_id);
        match call_venue(&mut self.venues, v, now, true, |a, cx| {
            a.withdraw(cx, MarketSide::Supply, &reference, &op)
        }) {
            Ok(w) => {
                if let Some(award) = w.late_award {
                    let owner = Owner {
                        venue: v,
                        route: ex.route,
                        reference: award.clone(),
                        op_id: ex.op_id.clone(),
                    };
                    self.commit_resource(id, owner, now, "late award found on withdrawal");
                    if let Some(e) = self.state.exports.get_mut(id) {
                        e.phase = ExportPhase::Committed;
                        e.reference = Some(award.clone());
                    }
                    self.audit(
                        now,
                        "late_award",
                        id,
                        format!(
                            "{}: {award} was awarded before the withdrawal took effect",
                            ex.route
                        ),
                    );
                    WithdrawOutcome::LateAward
                } else if w.confirmed {
                    self.release_resource(id, now, "offer withdrawn");
                    self.state.exports.remove(id);
                    if let Some(f) = self.fence.clone() {
                        let _ = self.budget.release(
                            &ex.op_id,
                            ReleaseEvidence::ConfirmedCancelled,
                            &f,
                            now,
                        );
                    }
                    self.audit(now, "export_withdrawn", id, format!("{} ({why})", ex.route));
                    WithdrawOutcome::Freed
                } else {
                    if let Some(e) = self.state.exports.get_mut(id) {
                        e.phase = ExportPhase::Withdrawing;
                    }
                    self.audit(now, "withdraw_unconfirmed", id, ex.route.to_string());
                    WithdrawOutcome::Pending
                }
            }
            Err(e) if is_unsupported(&e) => {
                // The market has no way to take one offer down. The offer
                // stands, and saying otherwise would hide it.
                self.alert_once(
                    &format!("withdraw:{id}"),
                    now,
                    format!("{id}: {v} cannot take an offer down; stop its provider to end it"),
                );
                WithdrawOutcome::Pending
            }
            Err(e) => {
                if let Some(x) = self.state.exports.get_mut(id) {
                    x.phase = ExportPhase::Withdrawing;
                }
                self.audit(
                    now,
                    "withdraw_failed",
                    id,
                    format!("{}: {}", ex.route, e.code()),
                );
                if e.is_transient() {
                    self.venue_failed(v, now, e.code(), &e.to_string(), retry_after(&e));
                }
                WithdrawOutcome::Pending
            }
        }
    }

    // ---- native arbitration ----------------------------------------------

    /// A native job wants this resource. An open external offer is withdrawn
    /// first; the job is assigned only after the withdrawal is confirmed and
    /// no late award exists.
    pub fn native_request(&mut self, id: &str, job: &str, now: i64) -> NativeAnswer {
        let Some(res) = self.state.resources.get(id).cloned() else {
            return NativeAnswer::Unavailable {
                reason: "unknown_resource".to_string(),
            };
        };
        let owner = Owner {
            venue: Venue::C0mpute,
            route: native_route(),
            reference: job.to_string(),
            op_id: format!("native:{job}"),
        };
        match res.state {
            ResourceState::Free => {
                if self
                    .state
                    .exports
                    .get(id)
                    .map(|e| e.shadow)
                    .unwrap_or(false)
                {
                    self.state.exports.remove(id);
                }
                if self.commit_resource(id, owner, now, "native job") {
                    self.audit(now, "native_assigned", id, job.to_string());
                    NativeAnswer::Assigned
                } else {
                    NativeAnswer::Unavailable {
                        reason: "busy".to_string(),
                    }
                }
            }
            ResourceState::Offered => match self.withdraw_export(id, now, "native job arrived") {
                WithdrawOutcome::Freed => {
                    if self.commit_resource(id, owner, now, "native job") {
                        self.audit(
                            now,
                            "native_assigned",
                            id,
                            format!("{job} after confirmed withdrawal"),
                        );
                        NativeAnswer::Assigned
                    } else {
                        NativeAnswer::Unavailable {
                            reason: "busy".to_string(),
                        }
                    }
                }
                WithdrawOutcome::LateAward => NativeAnswer::Unavailable {
                    reason: "external_award_binding".to_string(),
                },
                WithdrawOutcome::Pending => NativeAnswer::Unavailable {
                    reason: "withdrawal_unconfirmed".to_string(),
                },
            },
            ResourceState::Quarantined => NativeAnswer::Unavailable {
                reason: "state_unknown".to_string(),
            },
            _ => {
                let reason = if res.owner.as_ref().map(|o| o.venue) == Some(Venue::C0mpute) {
                    "busy_native"
                } else {
                    "external_commitment"
                };
                NativeAnswer::Unavailable {
                    reason: reason.to_string(),
                }
            }
        }
    }

    /// The native job on this resource ended.
    pub fn native_done(&mut self, id: &str, now: i64) {
        let native = self
            .state
            .resources
            .get(id)
            .and_then(|r| r.owner.as_ref().map(|o| o.venue))
            == Some(Venue::C0mpute);
        if native {
            self.release_resource(id, now, "native job ended");
            self.state.memory.remove(id);
        }
    }

    // ---- imports and cross-market resale ---------------------------------

    /// Backed demand asks for capacity. `native_price` is the best native
    /// offer for the same job, if one exists.
    pub fn submit_demand(
        &mut self,
        demand: Demand,
        native_price: Option<Micros>,
        input: &TickInput,
    ) -> DemandAnswer {
        let now = input.now;
        let mut reasons: Vec<(String, String)> = Vec::new();
        let no_fill = |me: &mut Self, reasons: Vec<(String, String)>| {
            if let Some(h) = &demand.hold_ref {
                me.payments.release(h, now);
            }
            me.audit(now, "no_fill", &demand.id, format!("{reasons:?}"));
            DemandAnswer::NoFill { reasons }
        };
        if self.state.brokered_jobs.contains(&demand.id) {
            reasons.push(("*".to_string(), "repeated_job_id".to_string()));
            return DemandAnswer::NoFill { reasons };
        }
        if demand.native_only {
            // A native-only order stays local and is never brokered.
            return DemandAnswer::NativePreferred;
        }
        if self.state.stopped {
            reasons.push(("*".to_string(), "stopped".to_string()));
            return no_fill(self, reasons);
        }
        if input.clock_drift {
            reasons.push(("*".to_string(), "clock_drift".to_string()));
            return no_fill(self, reasons);
        }
        if let Some(h) = &demand.hold_ref {
            if !self.payments.hold_is_valid(h, demand.accepted_price, now) {
                reasons.push(("*".to_string(), "hold_invalid".to_string()));
                return no_fill(self, reasons);
            }
        }
        // Native wins a tie: an equal or cheaper native offer keeps the job local.
        if let Some(p) = native_price {
            if p <= demand.accepted_price {
                self.audit(
                    now,
                    "native_preferred",
                    &demand.id,
                    format!("native {} <= external {}", p, demand.accepted_price),
                );
                return DemandAnswer::NativePreferred;
            }
        }
        let mut best: Option<(crate::trade::TradePlan, crate::adapter::Quote, RouteMode)> = None;
        let sources: Vec<Venue> = self.venues.keys().copied().collect();
        for src in sources {
            let route = RouteKey::new(src, demand.venue);
            if route.is_self_trade() {
                continue;
            }
            let act = activation(route, &self.settings.routes, &self.settings.qualifications);
            if act.mode == RouteMode::Off {
                if let Some(r) = act.reasons.first() {
                    reasons.push((route.to_string(), r.code().to_string()));
                }
                continue;
            }
            if !self.adapter_can(src, MarketSide::Demand, crate::adapter::Operation::Publish) {
                reasons.push((route.to_string(), crate::venue::Reason::AdapterBlocked.code().to_string()));
                continue;
            }
            if let Err(why) = self.venue_may_work(src) {
                reasons.push((route.to_string(), why));
                continue;
            }
            let req = QuoteRequest {
                side: MarketSide::Demand,
                gpus: demand.gpus,
                min_vram_mib: demand.min_vram_mib,
                cpu_cores: 0,
                ram_mib: 0,
                disk_gb: 0,
                hours: demand.hours,
            };
            let quotes =
                match call_venue(&mut self.venues, src, now, false, |a, cx| a.quote(cx, &req)) {
                    Ok(q) => q,
                    Err(e) => {
                        reasons.push((route.to_string(), e.code().to_string()));
                        continue;
                    }
                };
            if quotes.is_empty() {
                reasons.push((route.to_string(), "no_supply".to_string()));
            }
            for q in quotes {
                if input.fx_stale && q.asset != "USD" {
                    reasons.push((route.to_string(), "fx_stale".to_string()));
                    continue;
                }
                match plan(route, &demand, &q, &self.settings.trade, now) {
                    Ok(p) => {
                        // Rank by expected net per budget dollar.
                        let better = match &best {
                            None => true,
                            Some((b, _, _)) => {
                                (p.expected_net as i128) * (b.supplier_cost as i128)
                                    > (b.expected_net as i128) * (p.supplier_cost as i128)
                            }
                        };
                        if better {
                            best = Some((p, q, act.mode));
                        }
                    }
                    Err(r) => reasons.push((route.to_string(), r.code)),
                }
            }
        }
        let Some((p, q, mode)) = best else {
            return no_fill(self, reasons);
        };
        if mode != RouteMode::Live {
            self.audit(
                now,
                "shadow_trade",
                &demand.id,
                format!(
                    "{}: would rent {} for {} and net {}",
                    p.route,
                    q.external_id,
                    crate::money::format_usd(p.supplier_cost),
                    crate::money::format_signed(p.expected_net)
                ),
            );
            return DemandAnswer::WouldMatch {
                route: p.route,
                expected_net: p.expected_net,
                supplier_cost: p.supplier_cost,
            };
        }
        let seq = self.next_seq();
        let id = format!("trade-{}-{}", self.settings.node, seq);
        let route = p.route;
        let trade = Trade::new(&id, p, demand.clone(), q, now);
        self.state.brokered_jobs.insert(demand.id.clone());
        self.state.trades.insert(id.clone(), trade);
        self.audit(
            now,
            "trade_matched",
            &id,
            format!("{route} for job {}", demand.id),
        );
        self.step_trade(&id, input);
        // A trade that could not even be reserved is a no fill.
        if self.state.trades.get(&id).map(|t| t.state) == Some(TradeState::Unwound) {
            let why = self.state.trades[&id]
                .history
                .last()
                .map(|h| h.note.clone())
                .unwrap_or_default();
            reasons.push((route.to_string(), why));
            return DemandAnswer::NoFill { reasons };
        }
        DemandAnswer::Matched {
            trade_id: id,
            route,
        }
    }

    fn step_trades(&mut self, input: &TickInput) {
        let open: Vec<String> = self
            .state
            .trades
            .values()
            .filter(|t| !t.state.is_terminal())
            .map(|t| t.id.clone())
            .collect();
        for id in open {
            self.step_trade(&id, input);
        }
    }

    fn trade_go(&mut self, id: &str, to: TradeState, now: i64, note: &str) {
        if let Some(t) = self.state.trades.get_mut(id) {
            if t.go(to, now, note) {
                let seq = self.next_seq();
                self.state.journal.push(AuditEvent {
                    seq,
                    at: now,
                    kind: format!("trade_{}", to.as_str()),
                    subject: id.to_string(),
                    detail: note.to_string(),
                });
            }
        }
    }

    /// Give up on a trade before anything exists upstream.
    fn abandon(&mut self, id: &str, now: i64, why: &str, evidence: Option<ReleaseEvidence>) {
        let (hold, rent_op) = {
            let t = &self.state.trades[id];
            (t.demand.hold_ref.clone(), t.rent_op.clone())
        };
        if let (Some(ev), Some(f)) = (evidence, self.fence.clone()) {
            let _ = self.budget.release(&rent_op, ev, &f, now);
        }
        if let Some(h) = hold {
            self.payments.release(&h, now);
        }
        self.trade_go(id, TradeState::Unwound, now, why);
    }

    fn step_trade(&mut self, id: &str, input: &TickInput) {
        let now = input.now;
        let Some(t) = self.state.trades.get(id).cloned() else {
            return;
        };
        let src = t.plan.route.src;
        match t.state {
            TradeState::Matched => {
                let Some(fence) = self.fence.clone() else {
                    return self.abandon(id, now, "no_budget_authority", None);
                };
                // Prepaid or irrevocable: the whole worst case is booked at commitment.
                let req = ReserveRequest {
                    op_id: t.rent_op.clone(),
                    trade_id: t.id.clone(),
                    route: t.plan.route.to_string(),
                    node: self.settings.node.clone(),
                    lines: vec![ChargeLine {
                        at_utc: now,
                        amount: t.plan.supplier_cost,
                        kind: ChargeKind::Prepaid,
                    }],
                    collateral: 0,
                    available_cash: self.cash,
                };
                match self.budget.reserve(&req, &fence, now) {
                    // The binding call waits for the next pass, where both
                    // sides are rechecked with fresh quotes first.
                    Ok(_) => self.trade_go(id, TradeState::Reserved, now, "worst-case spend held"),
                    Err(r) => self.abandon(id, now, r.code(), None),
                }
            }
            TradeState::Reserved => {
                // Recheck both sides immediately before binding.
                let hold_ok = t
                    .demand
                    .hold_ref
                    .as_ref()
                    .map(|h| self.payments.hold_is_valid(h, t.demand.accepted_price, now))
                    .unwrap_or(false);
                if !hold_ok {
                    return self.abandon(id, now, "hold_invalid", Some(ReleaseEvidence::NeverSent));
                }
                let req = QuoteRequest {
                    side: MarketSide::Demand,
                    gpus: t.demand.gpus,
                    min_vram_mib: t.demand.min_vram_mib,
                    cpu_cores: 0,
                    ram_mib: 0,
                    disk_gb: 0,
                    hours: t.demand.hours,
                };
                let quotes = match call_venue(&mut self.venues, src, now, false, |a, cx| {
                    a.quote(cx, &req)
                }) {
                    Ok(q) => q,
                    Err(e) => {
                        return self.abandon(id, now, e.code(), Some(ReleaseEvidence::NeverSent));
                    }
                };
                // The same offer at today's price, else any other that still
                // fits the buyer's accepted price and the amount already held.
                let policy = self.settings.trade.clone();
                let mut chosen: Option<(crate::trade::TradePlan, crate::adapter::Quote)> = None;
                let mut why = "supply_gone".to_string();
                let mut ordered = quotes.clone();
                ordered.sort_by_key(|q| (q.external_id != t.quote.external_id, q.price_per_hour));
                for q in ordered {
                    match plan(t.plan.route, &t.demand, &q, &policy, now) {
                        Ok(p) if p.supplier_cost <= t.plan.supplier_cost => {
                            chosen = Some((p, q));
                            break;
                        }
                        Ok(_) => why = "slippage_exceeds_hold".to_string(),
                        Err(r) => why = r.code,
                    }
                }
                let Some((p, q)) = chosen else {
                    return self.abandon(id, now, &why, Some(ReleaseEvidence::NeverSent));
                };
                if q.external_id != t.quote.external_id {
                    self.audit(
                        now,
                        "trade_rematched",
                        id,
                        format!("{} replaced by {}", t.quote.external_id, q.external_id),
                    );
                }
                let intent = Intent {
                    side: MarketSide::Demand,
                    op_id: t.rent_op.clone(),
                    resource_id: t.demand.id.clone(),
                    external_id: Some(q.external_id.clone()),
                    ask_per_hour: Some(q.price_per_hour),
                    end_at: p.rent_until,
                    max_total: t.plan.supplier_cost,
                    workload: Some(t.demand.id.clone()),
                };
                if let Some(tr) = self.state.trades.get_mut(id) {
                    tr.plan = crate::trade::TradePlan {
                        supplier_cost: t.plan.supplier_cost,
                        ..p.clone()
                    };
                    tr.quote = q.clone();
                }
                self.audit(
                    now,
                    "intent",
                    id,
                    format!(
                        "{}: rent {} until {}",
                        t.rent_op, q.external_id, p.rent_until
                    ),
                );
                match call_venue(&mut self.venues, src, now, true, |a, cx| {
                    a.publish(cx, &intent)
                }) {
                    Ok(pb) => {
                        let _ = self.budget.mark_confirmed(&t.rent_op, now);
                        if let Some(tr) = self.state.trades.get_mut(id) {
                            tr.supplier_ref = Some(pb.reference.clone());
                        }
                        self.trade_go(
                            id,
                            TradeState::SupplierBound,
                            now,
                            &format!("rented {}", pb.reference),
                        );
                    }
                    Err(e) if e.is_uncertain() => {
                        let _ = self.budget.mark_uncertain(&t.rent_op, now);
                        self.trade_go(
                            id,
                            TradeState::SupplierUncertain,
                            now,
                            "rent call got no answer; hold kept",
                        );
                    }
                    Err(e) => self.abandon(
                        id,
                        now,
                        e.code(),
                        Some(ReleaseEvidence::ConfirmedNotCreated),
                    ),
                }
            }
            TradeState::SupplierUncertain => {
                let op = t.rent_op.clone();
                match call_venue(&mut self.venues, src, now, false, |a, cx| {
                    a.reconcile(cx, MarketSide::Demand, &op)
                }) {
                    Ok(r) if r.exists => {
                        let _ = self.budget.mark_confirmed(&t.rent_op, now);
                        if let Some(tr) = self.state.trades.get_mut(id) {
                            tr.supplier_ref = r.reference.clone();
                        }
                        self.trade_go(
                            id,
                            TradeState::SupplierBound,
                            now,
                            "reconciled: the rental exists; no second one is funded",
                        );
                    }
                    Ok(_) => self.abandon(
                        id,
                        now,
                        "reconciled_not_created",
                        Some(ReleaseEvidence::ConfirmedNotCreated),
                    ),
                    Err(e) => self.audit(now, "reconcile_pending", id, e.code().to_string()),
                }
            }
            TradeState::SupplierBound => {
                let reference = t.supplier_ref.clone().unwrap_or_default();
                match call_venue(&mut self.venues, src, now, false, |a, cx| {
                    a.obligations(cx, MarketSide::Demand)
                }) {
                    Ok(obs) => {
                        if obs.iter().any(|o| o.reference == reference && o.binding) {
                            self.trade_go(
                                id,
                                TradeState::Verified,
                                now,
                                "allocation attested and healthy",
                            );
                            self.step_trade(id, input);
                        } else if now > t.plan.rent_until {
                            self.trade_go(
                                id,
                                TradeState::Unwinding,
                                now,
                                "allocation never came up",
                            );
                        }
                    }
                    Err(e) => self.audit(now, "verify_pending", id, e.code().to_string()),
                }
            }
            TradeState::Verified => {
                let reference = t.supplier_ref.clone().unwrap_or_default();
                let hold_ok = t
                    .demand
                    .hold_ref
                    .as_ref()
                    .map(|h| self.payments.hold_is_valid(h, t.demand.accepted_price, now))
                    .unwrap_or(false);
                if !hold_ok {
                    return self.trade_go(id, TradeState::Unwinding, now, "hold_invalid");
                }
                match self.destination.bind(&t.demand, &reference, now) {
                    Ok(dest) => {
                        if let Some(tr) = self.state.trades.get_mut(id) {
                            tr.destination_ref = Some(dest);
                        }
                        self.trade_go(
                            id,
                            TradeState::Running,
                            now,
                            "bound exclusively to the purchasing job",
                        );
                    }
                    Err(e) => self.trade_go(
                        id,
                        TradeState::Unwinding,
                        now,
                        &format!("destination_refused: {e}"),
                    ),
                }
            }
            TradeState::Running => match self.destination.delivered(&t.demand.id, now) {
                Some(true) => {
                    self.trade_go(
                        id,
                        TradeState::Delivered,
                        now,
                        "output delivered and accepted",
                    );
                    self.step_trade(id, input);
                }
                Some(false) => self.trade_go(id, TradeState::Unwinding, now, "delivery_failed"),
                None => {
                    if now > t.plan.rent_until {
                        self.trade_go(id, TradeState::Unwinding, now, "ran_past_upstream_end");
                    }
                }
            },
            TradeState::Delivered => self.settle_trade(id, now, true),
            TradeState::Unwinding => self.settle_trade(id, now, false),
            TradeState::Quarantined | TradeState::Closed | TradeState::Unwound => {}
        }
    }

    /// Finish a trade: charge the buyer once (on delivery), tear the rental
    /// down, post the final supplier bill, book the receipt. If teardown is
    /// not confirmed the trade stays open and this runs again next pass.
    fn settle_trade(&mut self, id: &str, now: i64, delivered: bool) {
        let Some(t) = self.state.trades.get(id).cloned() else {
            return;
        };
        let src = t.plan.route.src;
        if delivered && !t.buyer_charged {
            let key = format!("{}:charge", t.id);
            let hold = t.demand.hold_ref.clone().unwrap_or_default();
            match self
                .payments
                .charge(&hold, t.demand.accepted_price, &key, now)
            {
                Ok(_) => {
                    if let Some(tr) = self.state.trades.get_mut(id) {
                        tr.buyer_charged = true;
                    }
                }
                Err(e) => {
                    self.audit(now, "buyer_charge_failed", id, e);
                    return;
                }
            }
        }
        if let (Some(reference), false) = (t.supplier_ref.clone(), t.torn_down) {
            let op = t.teardown_op.clone();
            match call_venue(&mut self.venues, src, now, true, |a, cx| {
                a.withdraw(cx, MarketSide::Demand, &reference, &op)
            }) {
                Ok(w) if w.confirmed => {
                    if let Some(tr) = self.state.trades.get_mut(id) {
                        tr.torn_down = true;
                    }
                    self.clear_alert(&format!("teardown:{id}"));
                }
                Ok(_) => {
                    self.alert_once(
                        &format!("teardown:{id}"),
                        now,
                        format!("{id}: teardown of {reference} is not confirmed yet"),
                    );
                    return;
                }
                Err(e) => {
                    self.audit(now, "teardown_failed", id, e.code().to_string());
                    self.alert_once(
                        &format!("teardown:{id}"),
                        now,
                        format!(
                            "{id}: teardown of {reference} failed ({}); retrying",
                            e.code()
                        ),
                    );
                    if e.is_transient() {
                        self.venue_failed(src, now, e.code(), &e.to_string(), retry_after(&e));
                    }
                    return;
                }
            }
        }
        // Final charges: everything the supplier billed for this rental.
        let reference = t.supplier_ref.clone().unwrap_or_default();
        if !reference.is_empty() {
            match call_venue(&mut self.venues, src, now, false, |a, cx| {
                a.receipts(cx, MarketSide::Demand, 0)
            }) {
                Ok(rs) => self.ingest(src, MarketSide::Demand, rs, now),
                Err(e) => {
                    self.audit(now, "final_charges_pending", id, e.code().to_string());
                    return;
                }
            }
        }
        let charged = self
            .state
            .trades
            .get(id)
            .map(|t| t.supplier_charged)
            .unwrap_or(0);
        // Close the hold: whatever was not billed is released on finality.
        let closed = self.budget.post(
            &t.rent_op,
            &format!("{}:final", t.id),
            0,
            Some(ReleaseEvidence::ConfirmedFinal),
            now,
        );
        if let Err(e) = closed {
            self.audit(now, "hold_close_failed", id, e.to_string());
        }
        let (gross, fee) = if delivered {
            (t.plan.sale as i64, t.plan.fee as i64)
        } else {
            (0, 0)
        };
        if !delivered {
            if let Some(h) = &t.demand.hold_ref {
                self.payments.release(h, now);
            }
        }
        let receipt_id = format!("c0mpute:{}:{}", self.settings.operator, t.id);
        let entry = Receipt {
            id: receipt_id.clone(),
            kind: EntryKind::Receipt,
            corrects: None,
            market: src,
            route: t.plan.route,
            operator: self.settings.operator.clone(),
            node: self.settings.node.clone(),
            resource: t.quote.external_id.clone(),
            external_account: String::new(),
            offer_ref: t.quote.external_id.clone(),
            contract_ref: t.id.clone(),
            trade_id: Some(t.id.clone()),
            asset: "USD".to_string(),
            amount_raw: crate::money::format_signed(gross),
            gross,
            external_commission: 0,
            c0mpute_fee: fee,
            cost: charged as i64,
            operator_net: gross - fee - charged as i64,
            fx_rate: None,
            converted_at: None,
            status: ReceiptStatus::Confirmed,
            payout_ref: None,
            payee: Payee::Pooled,
            at: now,
            updated_at: now,
        };
        if let Err(e) = self.state.earnings.record(entry) {
            self.audit(now, "receipt_refused", id, e.to_string());
        }
        if let Some(tr) = self.state.trades.get_mut(id) {
            tr.receipt_id = Some(receipt_id);
        }
        if delivered {
            self.trade_go(
                id,
                TradeState::Closed,
                now,
                "buyer charged once, supplier bill posted, rental torn down",
            );
        } else {
            self.trade_go(
                id,
                TradeState::Unwound,
                now,
                "stranded capacity terminated and accounted",
            );
        }
    }

    // ---- operator controls -----------------------------------------------

    /// Pause one market: no new work there. Uncommitted offers are
    /// withdrawn; commitments drain. Other markets keep running.
    pub fn pause(&mut self, v: Venue, now: i64) {
        if !self.settings.routes.paused.contains(&v) {
            self.settings.routes.paused.push(v);
        }
        let ids: Vec<String> = self
            .state
            .exports
            .values()
            .filter(|e| e.route.dst == v)
            .map(|e| e.resource.clone())
            .collect();
        for id in ids {
            self.withdraw_export(&id, now, "market paused");
        }
        self.audit(now, "market_paused", v.as_str(), "draining".to_string());
    }

    pub fn resume(&mut self, v: Venue, now: i64) {
        self.settings.routes.paused.retain(|x| *x != v);
        self.audit(now, "market_unpaused", v.as_str(), String::new());
    }

    /// The global stop: withdraw new offers, start no trades, let
    /// commitments and storage service run to their end, keep accounting.
    pub fn disable_all(&mut self, now: i64) {
        self.state.stopped = true;
        let ids: Vec<String> = self.state.exports.keys().cloned().collect();
        for id in ids {
            self.withdraw_export(&id, now, "auto earn disabled");
        }
        self.audit(now, "disabled", "*", "draining commitments".to_string());
    }

    /// What still binds us, and the earliest it can be released.
    pub fn unresolved(&self) -> Vec<Unresolved> {
        let mut out = Vec::new();
        for e in self.state.exports.values().filter(|e| !e.shadow) {
            out.push(Unresolved {
                subject: e.resource.clone(),
                kind: format!("export_{:?}", e.phase).to_lowercase(),
                earliest_release: Some(e.end_at),
            });
        }
        for t in self
            .state
            .trades
            .values()
            .filter(|t| !t.state.is_terminal())
        {
            out.push(Unresolved {
                subject: t.id.clone(),
                kind: format!("trade_{}", t.state.as_str()),
                earliest_release: Some(t.plan.rent_until),
            });
        }
        out
    }

    /// The last decision made for a resource (`c0mpute markets explain`).
    pub fn explain(&self, resource: &str) -> Option<&Decision> {
        self.state
            .decisions
            .iter()
            .rev()
            .find(|d| d.resource == resource)
    }

    /// Record canary evidence for a route. Insufficient evidence is refused.
    pub fn qualify(&mut self, q: Qualification) -> Result<(), Vec<&'static str>> {
        let problems = q.problems();
        if !problems.is_empty() {
            return Err(problems);
        }
        self.settings.qualifications.insert(q.route, q);
        Ok(())
    }
}
