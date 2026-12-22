//! Salad adapter: observe-only, operator-supplied, and it reaches nothing.
//!
//! Salad's earning client is a Windows GUI application. Salad documents no
//! CLI and no API for it: the only controls are settings in the window. What
//! it pays is Salad Balance, reward points that "have no cash value" under
//! the Chef terms, and those terms forbid commercial or third-party use and
//! any automated use. So nothing is read from Salad automatically and
//! nothing is ever written. Everything this adapter reports is what the
//! operator recorded in `Config`:
//!
//! * whether the client is installed, and which workload classes the
//!   operator approved;
//! * an earnings estimate copied from the client, returned as a points quote
//!   so the decision engine keeps it out of cash optimization;
//! * balance snapshots, returned as `Reward` receipts with no USD value;
//! * cash redemptions the operator verified, returned as `Payout`.
//!
//! SaladCloud, the customer product, is a different thing with a documented
//! API. It is blocked here as a source of capacity and no client for it is
//! implemented.
//!
//! Sources, read on 2026-12-22:
//! * <https://salad.com/terms/chefs/>
//! * <https://support.salad.com/faq/jobs/how-estimated-earnings-work>
//! * <https://support.salad.com/guides/using-salad/how-to-enable-auto-start>
//! * <https://support.salad.com/faq/compatibility/is-my-machine-compatible-with-salad>
//! * <https://support.salad.com/faq/your-account/salad-balance-expiration>
//! * <https://support.salad.com/faq/your-account/is-there-a-withdrawal-limit>
//! * <https://salad.com/terms/saladcloud/>
//! * <https://docs.salad.com/general/explanation/billing.md>

use crate::adapter::{
    AdapterError, Call, CapabilityMatrix, Ctx, DrainStatus, Enrollment, ExternalReceipt,
    ExternalReceiptKind, Health, Intent, InventoryItem, MarketAdapter, MarketSide, MatrixBuilder,
    Obligation, Operation, Probe, Published, Quote, QuoteRequest, Reconciled, Withdrawn,
};
use crate::adapters::util::{micros_arg, version_supported};
use crate::money::Micros;
use crate::venue::Venue;

pub const NO_UNATTENDED_CONTROL: &str = "no documented unattended control: the Salad earning client is a Windows GUI application with no documented CLI or API";
pub const NO_CASH_VALUE: &str =
    "Salad Balance has no cash value: it is reward points redeemable only in the Salad storefront";
pub const NO_WRITES: &str = "the Salad client has no documented CLI or API; automating its GUI is unsupported automation and the Chef terms forbid commercial or third-party use";
pub const NO_READS: &str = "the Salad client has no documented CLI or API, so nothing is read from Salad; only what the operator records is reported";
pub const NO_ESTIMATE: &str = "no documented interface reports Salad's earning rate, and the operator has supplied no current estimate";
pub const DEMAND_BLOCKED: &str = "SaladCloud terms forbid reselling raw compute; the prepaid balance is not a hard cap (overage is invoiced); nodes are interruptible";

/// The asset name of Salad Balance. The broker treats it as not cash.
pub const POINTS: &str = "points";

/// Workload classes that are never approved, whatever the operator lists.
pub const NEVER_APPROVED: [&str; 2] = ["bandwidth_sharing", "mining"];

/// The estimated rate the operator copied from the Salad client. Salad calls
/// it a projection from the last few minutes, not a promise.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Estimate {
    /// Millionths of a Salad Balance point per hour.
    pub micro_points_per_hour: u64,
    pub observed_at: i64,
}

/// A Salad Balance reading the operator recorded.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BalanceSnapshot {
    pub at: i64,
    /// Millionths of a Salad Balance point.
    pub micro_points: u64,
}

/// A redemption the operator made in the Salad storefront and recorded.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Redemption {
    pub at: i64,
    /// The operator's own reference for it (an order or transfer id).
    pub reference: String,
    /// The cash that arrived, in micro-USD.
    pub usd: Micros,
    /// The operator confirmed the cash arrived (a PayPal transfer that
    /// landed). Gift cards and anything unconfirmed are not cash.
    pub verified_cash: bool,
}

#[derive(Clone, Debug)]
pub struct Config {
    /// The Salad app release this adapter was written against.
    pub pinned_version: String,
    /// Set by the operator at setup: the client is installed on this machine.
    pub client_installed: bool,
    /// The client version the operator saw, if recorded.
    pub client_version: Option<String>,
    /// The operator's account state, if recorded. Nothing confirms it.
    pub enrollment: Option<Enrollment>,
    /// A label for the operator's own Salad account. Never a credential.
    pub account: Option<String>,
    /// Workload classes the operator approved in the client. Bandwidth
    /// sharing and mining are never in the default and are dropped if listed.
    pub approved_workloads: Vec<String>,
    pub estimate: Option<Estimate>,
    /// An estimate older than this is not quoted.
    pub estimate_max_age_secs: i64,
    pub balance_snapshots: Vec<BalanceSnapshot>,
    pub redemptions: Vec<Redemption>,
}

impl Default for Config {
    fn default() -> Self {
        Config {
            pinned_version: "1.9.32".to_string(),
            client_installed: false,
            client_version: None,
            enrollment: None,
            account: None,
            approved_workloads: vec!["container_jobs".to_string()],
            estimate: None,
            estimate_max_age_secs: 3600,
            balance_snapshots: Vec::new(),
            redemptions: Vec::new(),
        }
    }
}

pub struct Adapter {
    pub config: Config,
}

fn unsupported<T>(operation: Operation, side: MarketSide, reason: &str) -> Result<T, AdapterError> {
    Err(AdapterError::Unsupported {
        venue: Venue::Salad,
        operation,
        side,
        reason: reason.to_string(),
    })
}

fn by_side(side: MarketSide, supply: &'static str) -> &'static str {
    if side == MarketSide::Demand {
        DEMAND_BLOCKED
    } else {
        supply
    }
}

fn never_approved(class: &str) -> bool {
    let c = class.trim().to_ascii_lowercase().replace(['-', ' '], "_");
    NEVER_APPROVED.contains(&c.as_str()) || c.contains("bandwidth") || c.contains("mining")
}

impl Adapter {
    pub fn new(config: Config) -> Self {
        Self { config }
    }

    /// The operator's approved workload classes, with bandwidth sharing and
    /// mining removed however they were spelled.
    pub fn approved_workloads(&self) -> Vec<String> {
        self.config
            .approved_workloads
            .iter()
            .filter(|w| !w.trim().is_empty() && !never_approved(w))
            .cloned()
            .collect()
    }
}

impl MarketAdapter for Adapter {
    fn venue(&self) -> Venue {
        Venue::Salad
    }

    fn capabilities(&self, qualified: bool) -> CapabilityMatrix {
        use MarketSide::Supply;
        MatrixBuilder::new(Venue::Salad, crate::venue::SALAD.pinned, qualified)
            .observe(Supply, Operation::Probe, "what the operator recorded at setup; nothing is read from Salad")
            .observe(Supply, Operation::Capabilities, "static: observe-only")
            .observe(Supply, Operation::Quote, "the operator-supplied estimate only, as reward points; nothing is read from Salad")
            .observe(Supply, Operation::Receipts, "operator-supplied balance snapshots (points, no USD) and verified cash redemptions; nothing is read from Salad")
            .blocked(Supply, Operation::Health, NO_READS)
            .blocked(Supply, Operation::Inventory, NO_READS)
            .blocked(Supply, Operation::Obligations, NO_READS)
            .blocked(Supply, Operation::Reconcile, NO_READS)
            .blocked(Supply, Operation::Plan, NO_WRITES)
            .blocked(Supply, Operation::Publish, NO_WRITES)
            .blocked(Supply, Operation::Amend, NO_WRITES)
            .blocked(Supply, Operation::Withdraw, NO_WRITES)
            .blocked(Supply, Operation::Drain, NO_WRITES)
            .block_rest(MarketSide::Demand, DEMAND_BLOCKED)
            .build()
    }

    fn probe(&mut self, _cx: &mut Ctx<'_>) -> Result<Probe, AdapterError> {
        let c = &self.config;
        let mut blockers = vec![NO_UNATTENDED_CONTROL.to_string(), NO_CASH_VALUE.to_string()];
        let mut notes = Vec::new();
        if !c.client_installed {
            blockers.push("the operator has not recorded a Salad client on this machine (it is a Windows GUI application)".to_string());
        }
        let dropped: Vec<&String> = c
            .approved_workloads
            .iter()
            .filter(|w| never_approved(w))
            .collect();
        if !dropped.is_empty() {
            blockers.push("bandwidth sharing and mining are never approved workload classes; they were removed from the operator's list".to_string());
        }
        let approved = self.approved_workloads();
        if approved.is_empty() {
            blockers.push("the operator has approved no workload class".to_string());
        } else {
            notes.push(format!(
                "operator-approved workload classes: {}",
                approved.join(", ")
            ));
        }
        let enrollment = if c.client_installed {
            c.enrollment.unwrap_or(Enrollment::Unknown)
        } else {
            c.enrollment.unwrap_or(Enrollment::NotEnrolled)
        };
        notes.push(
            "everything here is the operator's record; Salad documents no interface to confirm it"
                .to_string(),
        );
        Ok(Probe {
            venue: Venue::Salad,
            installed: c.client_installed,
            version: c.client_version.clone(),
            version_supported: c
                .client_version
                .as_deref()
                .map(|v| version_supported(v, &c.pinned_version))
                .unwrap_or(false),
            enrollment,
            account: c.account.clone(),
            // Reward points are not earnings, and nothing proves the client's state.
            eligible: false,
            blockers,
            notes,
        })
    }

    fn health(&mut self, _cx: &mut Ctx<'_>) -> Result<Health, AdapterError> {
        unsupported(Operation::Health, MarketSide::Supply, NO_READS)
    }

    fn inventory(
        &mut self,
        _cx: &mut Ctx<'_>,
        side: MarketSide,
    ) -> Result<Vec<InventoryItem>, AdapterError> {
        unsupported(Operation::Inventory, side, by_side(side, NO_READS))
    }

    fn quote(&mut self, cx: &mut Ctx<'_>, req: &QuoteRequest) -> Result<Vec<Quote>, AdapterError> {
        if req.side == MarketSide::Demand {
            return unsupported(Operation::Quote, req.side, DEMAND_BLOCKED);
        }
        let Some(e) = &self.config.estimate else {
            return unsupported(Operation::Quote, req.side, NO_ESTIMATE);
        };
        let expires_at = e
            .observed_at
            .saturating_add(self.config.estimate_max_age_secs);
        if expires_at <= cx.now {
            return unsupported(Operation::Quote, req.side, NO_ESTIMATE);
        }
        Ok(vec![Quote {
            venue: Venue::Salad,
            side: MarketSide::Supply,
            external_id: "salad:operator-estimate".to_string(),
            // Points, not money: `asset` says so and the broker excludes it from cash.
            price_per_hour: e.micro_points_per_hour,
            setup: 0,
            storage_per_hour: 0,
            egress_per_gb: 0,
            billing_increment_secs: 0,
            hard_end_at: None,
            expires_at,
            observed_at: e.observed_at,
            // Salad assigns and removes workloads as it likes.
            interruptible: true,
            fixed_reward: true,
            region: String::new(),
            summary: "Salad's own estimate as the operator copied it from the client: a projection from the last few minutes, not a promise, paid in Salad Balance points with no cash value".to_string(),
            raw_price: format!("{} points/h (estimated)", micros_arg(e.micro_points_per_hour)),
            asset: POINTS.to_string(),
        }])
    }

    fn plan(&self, intent: &Intent) -> Result<Vec<Call>, AdapterError> {
        unsupported(
            Operation::Plan,
            intent.side,
            by_side(intent.side, NO_WRITES),
        )
    }

    fn publish(&mut self, _cx: &mut Ctx<'_>, intent: &Intent) -> Result<Published, AdapterError> {
        unsupported(
            Operation::Publish,
            intent.side,
            by_side(intent.side, NO_WRITES),
        )
    }

    fn amend(
        &mut self,
        _cx: &mut Ctx<'_>,
        _reference: &str,
        intent: &Intent,
    ) -> Result<Published, AdapterError> {
        unsupported(
            Operation::Amend,
            intent.side,
            by_side(intent.side, NO_WRITES),
        )
    }

    fn withdraw(
        &mut self,
        _cx: &mut Ctx<'_>,
        side: MarketSide,
        _reference: &str,
        _op_id: &str,
    ) -> Result<Withdrawn, AdapterError> {
        unsupported(Operation::Withdraw, side, by_side(side, NO_WRITES))
    }

    fn obligations(
        &mut self,
        _cx: &mut Ctx<'_>,
        side: MarketSide,
    ) -> Result<Vec<Obligation>, AdapterError> {
        unsupported(Operation::Obligations, side, by_side(side, NO_READS))
    }

    fn drain(
        &mut self,
        _cx: &mut Ctx<'_>,
        side: MarketSide,
        _op_id: &str,
    ) -> Result<DrainStatus, AdapterError> {
        unsupported(Operation::Drain, side, by_side(side, NO_WRITES))
    }

    /// The operator's balance snapshots as `Reward` (points, no USD, never
    /// settled) and the redemptions the operator verified as cash as
    /// `Payout`. Nothing is fetched.
    fn receipts(
        &mut self,
        _cx: &mut Ctx<'_>,
        side: MarketSide,
        since: i64,
    ) -> Result<Vec<ExternalReceipt>, AdapterError> {
        if side == MarketSide::Demand {
            return unsupported(Operation::Receipts, side, DEMAND_BLOCKED);
        }
        let mut out = Vec::new();
        for s in self
            .config
            .balance_snapshots
            .iter()
            .filter(|s| s.at >= since)
        {
            out.push(ExternalReceipt {
                id: format!("salad:balance:{}", s.at),
                venue: Venue::Salad,
                kind: ExternalReceiptKind::Reward,
                reference: "salad-balance".to_string(),
                asset: POINTS.to_string(),
                amount_raw: micros_arg(s.micro_points),
                usd: None,
                converted_at: None,
                at: s.at,
                billable_secs: 0,
                settled: false,
                payout_ref: None,
            });
        }
        for r in self
            .config
            .redemptions
            .iter()
            .filter(|r| r.verified_cash && r.at >= since)
        {
            out.push(ExternalReceipt {
                id: format!("salad:redemption:{}", r.reference),
                venue: Venue::Salad,
                kind: ExternalReceiptKind::Payout,
                reference: r.reference.clone(),
                asset: "USD".to_string(),
                amount_raw: micros_arg(r.usd),
                usd: Some(r.usd),
                converted_at: Some(r.at),
                at: r.at,
                billable_secs: 0,
                settled: true,
                payout_ref: Some(r.reference.clone()),
            });
        }
        Ok(out)
    }

    fn reconcile(
        &mut self,
        _cx: &mut Ctx<'_>,
        side: MarketSide,
        _op_id: &str,
    ) -> Result<Reconciled, AdapterError> {
        unsupported(Operation::Reconcile, side, by_side(side, NO_READS))
    }
}
