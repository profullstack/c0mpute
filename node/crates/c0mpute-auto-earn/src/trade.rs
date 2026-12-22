//! One brokered purchase: backed demand on one side, a supplier quote on the
//! other, and everything that ties them together (ids, price snapshot,
//! budget hold, expected profit, every state it went through).
//!
//! Used by imports (external supplier, c0mpute buyer) and by cross-market
//! resale (external supplier, external buyer). Exports buy nothing upstream
//! and do not create a trade.
//!
//! [`plan`] is the pure check that runs twice: when demand is matched, and
//! again immediately before the binding call with a fresh quote. It never
//! passes a supplier price rise on to the buyer: the buyer's accepted price
//! is fixed, so slippage only lowers the margin, and a margin under the
//! floor rejects the trade.

use std::fmt;

use serde::{Deserialize, Serialize};

use crate::adapter::Quote;
use crate::money::{
    Micros, bps_floor, margin_bps_rounded, margin_meets, metered_cost, operator_net,
};
use crate::routes::RouteKey;
use crate::venue::Venue;

/// Real demand with enforceable payment backing and a delivery window. A
/// posted ask, an estimated reward or an open listing is not demand.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Demand {
    /// The buyer's order or job id. One id is brokered at most once.
    pub id: String,
    /// Where the buyer is (c0mpute for an import).
    pub venue: Venue,
    pub buyer: String,
    pub gpus: u32,
    pub min_vram_mib: u64,
    pub hours: u64,
    /// The total price the buyer accepted. Never raised.
    pub accepted_price: Micros,
    /// The payment hold or conditional order backing it, and when it lapses.
    pub hold_ref: Option<String>,
    pub hold_expires_at: i64,
    pub deliver_by: i64,
    /// The buyer allows processing outside c0mpute.
    pub external_ok: bool,
    /// The buyer asked for native capacity only.
    pub native_only: bool,
    pub region: Option<String>,
    /// The most data the job may send out, when the supplier bills egress.
    pub max_egress_gb: Option<u64>,
    /// The buyer needs it to run to the end (no interruptible supply).
    pub firm: bool,
    /// Venues this demand has already passed through (signed origin and hop
    /// metadata, where the venue carries it).
    pub hops: Vec<Venue>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TradePolicy {
    pub min_net_margin_bps: u64,
    /// The single fee on the sale (the existing c0mpute fee on an import).
    pub fee_bps: u64,
    pub max_quote_age_secs: i64,
    /// Time kept between downstream completion and the upstream end for teardown.
    pub cleanup_buffer_secs: i64,
    pub max_external_lease_hours: u64,
    /// Seconds a rental may take to boot and verify, charged inside the reserve.
    pub verify_secs: u64,
}

impl Default for TradePolicy {
    fn default() -> Self {
        Self {
            min_net_margin_bps: 1500,
            fee_bps: crate::money::NATIVE_FEE_BPS,
            max_quote_age_secs: 180,
            cleanup_buffer_secs: 600,
            max_external_lease_hours: 24,
            verify_secs: 0,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TradePlan {
    pub route: RouteKey,
    pub demand_id: String,
    pub quote_id: String,
    pub hours: u64,
    /// Worst enforceable supplier bill: rental rounded up to the billing
    /// increment, setup, storage for the whole term, bounded egress.
    pub supplier_cost: Micros,
    pub sale: Micros,
    pub fee: Micros,
    pub expected_net: i64,
    pub margin_bps: i64,
    /// The latest instant the upstream rental may run to.
    pub rent_until: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TradeRejection {
    pub code: String,
    pub detail: String,
}

impl fmt::Display for TradeRejection {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code, self.detail)
    }
}

fn no(code: &str, detail: String) -> TradeRejection {
    TradeRejection {
        code: code.to_string(),
        detail,
    }
}

/// Can this demand be served from this quote, at a margin that clears the floor?
pub fn plan(
    route: RouteKey,
    demand: &Demand,
    quote: &Quote,
    policy: &TradePolicy,
    now: i64,
) -> Result<TradePlan, TradeRejection> {
    if route.is_self_trade() || route.src != quote.venue || route.dst != demand.venue {
        return Err(no(
            "route_mismatch",
            format!(
                "{route} does not connect {} to {}",
                quote.venue, demand.venue
            ),
        ));
    }
    if demand.hops.contains(&route.src) {
        return Err(no(
            "circular_route",
            format!(
                "demand {} already passed through {:?}",
                demand.id, demand.hops
            ),
        ));
    }
    if demand.hops.len() > 1 {
        return Err(no(
            "re_export_chain",
            format!("demand {} was already resold once", demand.id),
        ));
    }
    if demand.native_only {
        return Err(no(
            "native_only",
            "the buyer asked for native capacity".to_string(),
        ));
    }
    if !demand.external_ok {
        return Err(no(
            "external_processing_not_allowed",
            "the buyer's policy keeps this job on c0mpute".to_string(),
        ));
    }
    if demand.hold_ref.is_none() {
        return Err(no(
            "demand_not_backed",
            "no payment hold or conditional order backs this demand".to_string(),
        ));
    }
    if now >= demand.hold_expires_at {
        return Err(no(
            "hold_expired",
            "the buyer's hold has lapsed".to_string(),
        ));
    }
    if now - quote.observed_at > policy.max_quote_age_secs {
        return Err(no(
            "quote_stale",
            format!("quote is {} s old", now - quote.observed_at),
        ));
    }
    if now >= quote.expires_at {
        return Err(no(
            "quote_expired",
            "the supplier's offer is gone".to_string(),
        ));
    }
    if quote.interruptible && demand.firm {
        return Err(no(
            "interruptible_supply",
            "interruptible supply cannot back a firm delivery".to_string(),
        ));
    }
    if let (Some(want), false) = (&demand.region, quote.region.is_empty()) {
        if !want.eq_ignore_ascii_case(&quote.region) {
            return Err(no(
                "region_mismatch",
                format!("buyer wants {want}, supplier is in {}", quote.region),
            ));
        }
    }
    if demand.hours == 0 || demand.hours > policy.max_external_lease_hours {
        return Err(no(
            "duration_out_of_bounds",
            format!(
                "{} hours is outside 1..={}",
                demand.hours, policy.max_external_lease_hours
            ),
        ));
    }
    let run_secs = demand.hours * 3600 + policy.verify_secs;
    let rent_until = now + run_secs as i64 + policy.cleanup_buffer_secs;
    if now + run_secs as i64 > demand.deliver_by {
        return Err(no(
            "deadline_unreachable",
            "the job cannot finish inside the delivery window".to_string(),
        ));
    }
    match quote.hard_end_at {
        // The upstream end must lie beyond downstream completion plus cleanup.
        Some(end) if end < rent_until => {
            return Err(no(
                "supplier_ends_too_early",
                "the supplier's offer ends before the job plus cleanup".to_string(),
            ));
        }
        Some(_) => {}
        None => {
            return Err(no(
                "no_enforceable_expiry",
                "the supplier enforces no end date: a local timer is not enough".to_string(),
            ));
        }
    }
    let billed_secs = run_secs + policy.cleanup_buffer_secs as u64;
    let mut cost =
        metered_cost(quote.price_per_hour, run_secs, quote.billing_increment_secs) + quote.setup;
    cost += metered_cost(
        quote.storage_per_hour,
        billed_secs,
        quote.billing_increment_secs,
    );
    if quote.egress_per_gb > 0 {
        match demand.max_egress_gb {
            Some(gb) => cost += quote.egress_per_gb.saturating_mul(gb),
            None => {
                return Err(no(
                    "unbounded_egress",
                    "the supplier bills egress and the job has no egress bound".to_string(),
                ));
            }
        }
    }
    let sale = demand.accepted_price;
    let fee = bps_floor(sale, policy.fee_bps);
    let net = operator_net(sale, fee, cost);
    let margin = margin_bps_rounded(net, sale);
    if net <= 0 {
        return Err(no("nonpositive_profit", format!("net {net} micro-USD")));
    }
    if !margin_meets(net, sale, policy.min_net_margin_bps) {
        return Err(no(
            "below_margin_floor",
            format!(
                "margin {margin} bps under the {} bps floor",
                policy.min_net_margin_bps
            ),
        ));
    }
    Ok(TradePlan {
        route,
        demand_id: demand.id.clone(),
        quote_id: quote.external_id.clone(),
        hours: demand.hours,
        supplier_cost: cost,
        sale,
        fee,
        expected_net: net,
        margin_bps: margin,
        rent_until,
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TradeState {
    /// Demand and a quote fit; nothing is held yet.
    Matched,
    /// Worst-case spend is held in the budget.
    Reserved,
    /// The rent call went out and no answer came back: reconcile, never retry blind.
    SupplierUncertain,
    /// The supplier confirmed the rental.
    SupplierBound,
    /// Resources attested and the health check passed.
    Verified,
    /// Bound to the buyer's job and running.
    Running,
    /// Output delivered and accepted.
    Delivered,
    /// Buyer charged once, supplier charges posted, rental torn down.
    Closed,
    /// A leg failed: remaining actions cancelled, stranded capacity being terminated.
    Unwinding,
    /// Unwound with nothing left running or owed.
    Unwound,
    /// Something is unknown and needs provider truth before any next step.
    Quarantined,
}

impl TradeState {
    pub fn is_terminal(self) -> bool {
        matches!(self, TradeState::Closed | TradeState::Unwound)
    }

    pub fn as_str(self) -> &'static str {
        match self {
            TradeState::Matched => "matched",
            TradeState::Reserved => "reserved",
            TradeState::SupplierUncertain => "supplier_uncertain",
            TradeState::SupplierBound => "supplier_bound",
            TradeState::Verified => "verified",
            TradeState::Running => "running",
            TradeState::Delivered => "delivered",
            TradeState::Closed => "closed",
            TradeState::Unwinding => "unwinding",
            TradeState::Unwound => "unwound",
            TradeState::Quarantined => "quarantined",
        }
    }
}

fn legal(from: TradeState, to: TradeState) -> bool {
    use TradeState::*;
    if from.is_terminal() {
        return false;
    }
    if matches!(to, Unwinding | Quarantined) {
        return true;
    }
    matches!(
        (from, to),
        (Matched, Reserved)
            | (Matched, Unwound)
            | (Reserved, SupplierBound)
            | (Reserved, SupplierUncertain)
            | (Reserved, Unwound)
            | (SupplierUncertain, SupplierBound)
            | (SupplierUncertain, Unwound)
            | (SupplierBound, Verified)
            | (Verified, Running)
            | (Running, Delivered)
            | (Delivered, Closed)
            | (Unwinding, Unwound)
            | (Quarantined, SupplierBound)
            | (Quarantined, Unwound)
    )
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TradeEvent {
    pub at: i64,
    pub from: TradeState,
    pub to: TradeState,
    pub note: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Trade {
    pub id: String,
    pub plan: TradePlan,
    pub demand: Demand,
    /// The price snapshot the plan was made from.
    pub quote: Quote,
    pub state: TradeState,
    /// Operation ids, persisted before the external write they name.
    pub rent_op: String,
    pub teardown_op: String,
    pub supplier_ref: Option<String>,
    pub destination_ref: Option<String>,
    pub buyer_charged: bool,
    pub torn_down: bool,
    /// Supplier charges posted so far.
    pub supplier_charged: Micros,
    pub receipt_id: Option<String>,
    pub history: Vec<TradeEvent>,
}

impl Trade {
    pub fn new(id: &str, plan: TradePlan, demand: Demand, quote: Quote, now: i64) -> Self {
        Trade {
            id: id.to_string(),
            rent_op: format!("{id}:rent"),
            teardown_op: format!("{id}:teardown"),
            plan,
            demand,
            quote,
            state: TradeState::Matched,
            supplier_ref: None,
            destination_ref: None,
            buyer_charged: false,
            torn_down: false,
            supplier_charged: 0,
            receipt_id: None,
            history: vec![TradeEvent {
                at: now,
                from: TradeState::Matched,
                to: TradeState::Matched,
                note: "matched".to_string(),
            }],
        }
    }

    /// Move to `to`, recording the step. An illegal move is refused and the
    /// trade is left where it was.
    pub fn go(&mut self, to: TradeState, now: i64, note: &str) -> bool {
        if !legal(self.state, to) {
            return false;
        }
        self.history.push(TradeEvent {
            at: now,
            from: self.state,
            to,
            note: note.to_string(),
        });
        self.state = to;
        true
    }

    /// Anything still running or owed upstream?
    pub fn has_upstream_exposure(&self) -> bool {
        self.supplier_ref.is_some() && !self.torn_down
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::adapter::MarketSide;
    use crate::money::{format_bps, parse_usd};

    fn usd(s: &str) -> Micros {
        parse_usd(s).unwrap()
    }

    pub(crate) fn demand(id: &str, price: &str, hours: u64, now: i64) -> Demand {
        Demand {
            id: id.to_string(),
            venue: Venue::C0mpute,
            buyer: "buyer-1".to_string(),
            gpus: 1,
            min_vram_mib: 16_000,
            hours,
            accepted_price: usd(price),
            hold_ref: Some(format!("hold-{id}")),
            hold_expires_at: now + 900,
            deliver_by: now + (hours as i64 + 2) * 3600,
            external_ok: true,
            native_only: false,
            region: None,
            max_egress_gb: None,
            firm: true,
            hops: vec![],
        }
    }

    pub(crate) fn quote(venue: Venue, id: &str, per_hour: &str, setup: &str, now: i64) -> Quote {
        Quote {
            venue,
            side: MarketSide::Demand,
            external_id: id.to_string(),
            price_per_hour: usd(per_hour),
            setup: usd(setup),
            storage_per_hour: 0,
            egress_per_gb: 0,
            billing_increment_secs: 3600,
            hard_end_at: Some(now + 48 * 3600),
            expires_at: now + 600,
            observed_at: now,
            interruptible: false,
            fixed_reward: false,
            region: String::new(),
            summary: "1x 24 GB".to_string(),
            raw_price: format!("{per_hour} USD/h"),
            asset: "USD".to_string(),
        }
    }

    fn policy() -> TradePolicy {
        TradePolicy {
            fee_bps: 1000,
            cleanup_buffer_secs: 0,
            ..TradePolicy::default()
        }
    }

    fn akash() -> RouteKey {
        RouteKey::parse("akash->c0mpute").unwrap()
    }

    /// PRD section 8.1: two hours at 0.20 plus 0.05 mandatory charges for a
    /// backed 0.70 sale with a 0.07 fee: reserve 0.45 gross, 0.18 net,
    /// 25.71%, one fee. At 0.25 an hour: 0.08 net, 11.43%, rejected at 15%.
    #[test]
    fn the_prd_resale_trade() {
        let now = 1_000_000;
        let d = demand("job-1", "0.70", 2, now);
        let p = plan(
            akash(),
            &d,
            &quote(Venue::Akash, "bid-1", "0.20", "0.05", now),
            &policy(),
            now,
        )
        .unwrap();
        assert_eq!(p.supplier_cost, usd("0.45"));
        assert_eq!(p.fee, usd("0.07"));
        assert_eq!(p.expected_net, 180_000);
        assert_eq!(format_bps(p.margin_bps), "25.71%");
        // The quote rises before purchase: net 0.08, margin 11.43%, rejected.
        let r = plan(
            akash(),
            &d,
            &quote(Venue::Akash, "bid-1", "0.25", "0.05", now),
            &policy(),
            now,
        )
        .unwrap_err();
        assert_eq!(r.code, "below_margin_floor");
        assert!(r.detail.contains("1143 bps"), "{}", r.detail);
    }

    #[test]
    fn unbacked_stale_expired_and_private_demand_never_triggers_a_rental() {
        let now = 1_000_000;
        let q = quote(Venue::Akash, "bid-1", "0.20", "0.05", now);
        let code =
            |d: &Demand, q: &Quote, at: i64| plan(akash(), d, q, &policy(), at).unwrap_err().code;
        let mut d = demand("job-1", "0.70", 2, now);
        d.hold_ref = None;
        assert_eq!(code(&d, &q, now), "demand_not_backed");
        let mut d = demand("job-1", "0.70", 2, now);
        d.native_only = true;
        assert_eq!(code(&d, &q, now), "native_only");
        d.native_only = false;
        d.external_ok = false;
        assert_eq!(code(&d, &q, now), "external_processing_not_allowed");
        let d = demand("job-1", "0.70", 2, now);
        assert_eq!(code(&d, &q, now + 181), "quote_stale");
        let mut fresh = q.clone();
        fresh.observed_at = now + 600;
        assert_eq!(code(&d, &fresh, now + 600), "quote_expired");
        assert_eq!(code(&d, &q, now + 900), "hold_expired");
        let mut spot = q.clone();
        spot.interruptible = true;
        assert_eq!(code(&d, &spot, now), "interruptible_supply");
        let mut elsewhere = q.clone();
        elsewhere.region = "eu".to_string();
        let mut d = demand("job-1", "0.70", 2, now);
        d.region = Some("us".to_string());
        assert_eq!(code(&d, &elsewhere, now), "region_mismatch");
        let d = demand("job-1", "5.00", 25, now);
        assert_eq!(code(&d, &q, now), "duration_out_of_bounds");
    }

    #[test]
    fn uncapped_or_too_short_supply_is_refused() {
        let now = 1_000_000;
        let d = demand("job-1", "0.70", 2, now);
        let mut open = quote(Venue::Akash, "bid-1", "0.20", "0.05", now);
        open.hard_end_at = None;
        assert_eq!(
            plan(akash(), &d, &open, &policy(), now).unwrap_err().code,
            "no_enforceable_expiry"
        );
        let mut short = quote(Venue::Akash, "bid-1", "0.20", "0.05", now);
        short.hard_end_at = Some(now + 3600);
        assert_eq!(
            plan(akash(), &d, &short, &policy(), now).unwrap_err().code,
            "supplier_ends_too_early"
        );
        let mut egress = quote(Venue::Akash, "bid-1", "0.20", "0.05", now);
        egress.egress_per_gb = usd("0.01");
        assert_eq!(
            plan(akash(), &d, &egress, &policy(), now).unwrap_err().code,
            "unbounded_egress"
        );
        let mut bounded = demand("job-1", "0.70", 2, now);
        bounded.max_egress_gb = Some(5);
        let p = plan(akash(), &bounded, &egress, &policy(), now).unwrap();
        assert_eq!(
            p.supplier_cost,
            usd("0.50"),
            "bounded egress is inside the reserve"
        );
        // Storage is billed through the cleanup buffer too.
        let mut stored = quote(Venue::Akash, "bid-1", "0.20", "0.05", now);
        stored.storage_per_hour = usd("0.01");
        stored.billing_increment_secs = 1;
        let mut pol = policy();
        pol.cleanup_buffer_secs = 1800;
        let p = plan(akash(), &d, &stored, &pol, now).unwrap();
        assert_eq!(p.supplier_cost, usd("0.40") + usd("0.05") + usd("0.025"));
    }

    #[test]
    fn self_trades_loops_and_re_exports_are_refused() {
        let now = 1_000_000;
        let q = quote(Venue::Akash, "bid-1", "0.20", "0.05", now);
        let mut d = demand("job-1", "0.70", 2, now);
        d.hops = vec![Venue::Akash];
        assert_eq!(
            plan(akash(), &d, &q, &policy(), now).unwrap_err().code,
            "circular_route"
        );
        d.hops = vec![Venue::Vast, Venue::Golem];
        assert_eq!(
            plan(akash(), &d, &q, &policy(), now).unwrap_err().code,
            "re_export_chain"
        );
        let d = demand("job-1", "0.70", 2, now);
        let wrong = RouteKey::parse("vast->c0mpute").unwrap();
        assert_eq!(
            plan(wrong, &d, &q, &policy(), now).unwrap_err().code,
            "route_mismatch"
        );
    }

    #[test]
    fn a_trade_only_moves_along_legal_steps_and_records_each_one() {
        let now = 1_000_000;
        let d = demand("job-1", "0.70", 2, now);
        let q = quote(Venue::Akash, "bid-1", "0.20", "0.05", now);
        let p = plan(akash(), &d, &q, &policy(), now).unwrap();
        let mut t = Trade::new("trade-1", p, d, q, now);
        assert!(
            !t.go(TradeState::Running, now, "skip"),
            "cannot run before renting"
        );
        for (to, note) in [
            (TradeState::Reserved, "budget held"),
            (TradeState::SupplierUncertain, "rent timed out"),
            (TradeState::SupplierBound, "reconciled: order exists"),
            (TradeState::Verified, "gpu attested"),
            (TradeState::Running, "bound to job"),
            (TradeState::Delivered, "output accepted"),
            (TradeState::Closed, "settled and torn down"),
        ] {
            assert!(t.go(to, now + 1, note), "{to:?}");
        }
        assert!(t.state.is_terminal());
        assert!(!t.go(TradeState::Unwinding, now + 2, "too late"));
        assert_eq!(t.history.len(), 8);
        assert_eq!(t.rent_op, "trade-1:rent");
        let json = serde_json::to_string(&t).unwrap();
        assert_eq!(serde_json::from_str::<Trade>(&json).unwrap(), t);
    }
}
