//! The fleet-wide spending budget: daily, weekly and monthly caps on what
//! Auto Earn may spend renting upstream capacity, enforced by one ledger for
//! every node, market, retry and concurrent bid that draws on the same
//! funding account.
//!
//! The rules, in the order they are checked:
//!
//! * **No policy, no purchases.** A missing, malformed or all-omitted policy,
//!   an unknown time zone, or an unknown cash balance refuses every
//!   reservation. An omitted period adds no limit; an explicit zero forbids
//!   new spend.
//! * **One fenced authority.** The ledger is the single place spend is
//!   debited, for every node on the account. Each node's daemon holds a
//!   lease on its own scope and gets a [`Fence`] (holder and epoch). A daemon
//!   whose lease ran out, or that a newer daemon of the same node
//!   superseded, is refused: a partitioned node cannot create new obligations.
//! * **Worst case first.** A reservation holds the worst enforceable cost
//!   before any binding call. For each affected period
//!   `remaining = cap - posted - reserved`, and an order that does not fit
//!   every bucket it touches is refused whole.
//! * **Holds outlive uncertainty.** A hold stays until a provider answer
//!   proves it unused ([`ReleaseEvidence`]); a timeout frees nothing.
//! * **Posted is fact.** Metered charges move from reserved to posted in the
//!   bucket they were allocated to, so a late invoice does not land in a
//!   fresh period. Revenue, refunds and resets never add authority.
//!
//! Time is a parameter. The ledger keeps the highest clock it has seen and
//! never buckets below it, so a clock rollback cannot reopen a spent period.

use std::collections::BTreeMap;
use std::fmt;

use serde::{Deserialize, Serialize};

use crate::money::{Micros, format_usd, metered_cost};
use crate::tz::{Bucket, Period, TzError, Weekday, Zone, bucket_at};

/// A clock this far behind the highest one seen is not trusted for new spend.
pub const MAX_CLOCK_ROLLBACK_SECS: i64 = 300;

/// The operator's spending authority for one funding account.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct BudgetPolicy {
    /// Bumped on every accepted change; a reservation records the version it
    /// was granted under.
    pub version: u64,
    /// The account whose money is spent. Every node and market that draws on
    /// it shares this one ledger.
    pub funding_account: String,
    pub currency: String,
    /// IANA zone whose calendar days, weeks and months bound the periods.
    pub timezone: String,
    pub week_starts: Weekday,
    pub daily: Option<Micros>,
    pub weekly: Option<Micros>,
    pub monthly: Option<Micros>,
    /// Refundable collateral that may be locked at once, capped apart from spend.
    pub max_locked_collateral: Micros,
}

impl BudgetPolicy {
    pub fn cap(&self, period: Period) -> Option<Micros> {
        match period {
            Period::Daily => self.daily,
            Period::Weekly => self.weekly,
            Period::Monthly => self.monthly,
        }
    }

    pub fn has_any_cap(&self) -> bool {
        self.daily.is_some() || self.weekly.is_some() || self.monthly.is_some()
    }
}

/// Who is asking for a policy change. The optimizer may tighten its own
/// limits; only the authenticated operator may loosen them.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PolicyAuthor {
    Operator,
    Optimizer,
}

/// Proof of authority to create obligations: the holder and the epoch it was
/// granted. A holder is written `scope#instance` ("node-a#4411"): the scope
/// is the node, the instance is one daemon process of it. A holder with no
/// `#` is its own scope.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Fence {
    pub holder: String,
    pub epoch: u64,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Authority {
    pub scope: String,
    pub epoch: u64,
    pub holder: String,
    pub lease_until: i64,
}

/// The scope a holder belongs to: the part before `#`.
pub fn scope_of(holder: &str) -> &str {
    holder.split('#').next().unwrap_or(holder)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChargeKind {
    /// Paid or irrevocable at commitment: booked in the period of the commitment.
    Prepaid,
    /// Accrues over a service window: booked in the period of that window.
    Metered,
    /// Setup, transfer, gas, purchase fee or tax tied to the commitment.
    Fee,
    /// Storage tails, IPs and other charges that outlast the compute.
    Tail,
}

/// One payable amount and the instant its period is decided by.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChargeLine {
    pub at_utc: i64,
    pub amount: Micros,
    pub kind: ChargeKind,
}

/// A request to hold the worst enforceable cost of one binding action.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReserveRequest {
    /// Unique per external write; a repeat with the same content returns the
    /// same hold instead of a second one.
    pub op_id: String,
    pub trade_id: String,
    /// The directed route ("vast->c0mpute").
    pub route: String,
    pub node: String,
    pub lines: Vec<ChargeLine>,
    /// Refundable collateral this action locks (not spend; capped apart).
    pub collateral: Micros,
    /// Cash known to be available on the funding account right now. `None`
    /// (unknown account state) refuses the reservation.
    pub available_cash: Option<Micros>,
}

impl ReserveRequest {
    pub fn total(&self) -> Micros {
        self.lines.iter().map(|l| l.amount).sum()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HoldState {
    /// Held; the binding call has not been confirmed either way.
    Reserved,
    /// The binding call timed out or answered ambiguously. Nothing is freed
    /// until the provider's state has been read back.
    Uncertain,
    /// The provider confirmed the commitment; charges are being metered.
    Confirmed,
    /// Finished: everything was posted or released.
    Closed,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct HoldLine {
    /// The allocation instant (already clamped to the ledger clock for
    /// prepaid lines). Buckets are derived from this, never from "now".
    pub at_utc: i64,
    pub kind: ChargeKind,
    pub reserved: Micros,
    /// Still held (not yet posted or released).
    pub remaining: Micros,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Hold {
    pub op_id: String,
    pub trade_id: String,
    pub route: String,
    pub node: String,
    pub state: HoldState,
    pub lines: Vec<HoldLine>,
    pub collateral: Micros,
    pub posted: Micros,
    pub released: Micros,
    pub policy_version: u64,
    pub fence_epoch: u64,
    pub created_at: i64,
    pub updated_at: i64,
    /// The request as first made, to tell a retry from a reused id.
    pub request_total: Micros,
}

impl Hold {
    pub fn remaining(&self) -> Micros {
        self.lines.iter().map(|l| l.remaining).sum()
    }

    pub fn is_open(&self) -> bool {
        self.state != HoldState::Closed
    }
}

/// What proves that a hold, or the rest of it, will never be charged.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReleaseEvidence {
    /// The provider was read back and holds no order for this operation id.
    ConfirmedNotCreated,
    /// The provider reported the order cancelled with no late award.
    ConfirmedCancelled,
    /// The provider's final invoice or receipt is in and fully posted.
    ConfirmedFinal,
    /// The local plan was abandoned before any external call was made.
    NeverSent,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PostedEntry {
    /// Unique per charge; a repeated delivery is ignored.
    pub id: String,
    pub op_id: Option<String>,
    /// The allocation instant: the hold line's, so a late invoice keeps its
    /// original period.
    pub at_utc: i64,
    pub amount: Micros,
    pub recorded_at: i64,
    pub note: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct JournalEntry {
    pub seq: u64,
    pub at: i64,
    pub kind: String,
    pub op_id: String,
    pub amount: Micros,
    pub detail: String,
}

/// Why a reservation was refused. `code()` is the stable reason code.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "code", rename_all = "snake_case")]
pub enum Refusal {
    NoPolicy {
        reason: String,
    },
    NoCaps,
    OverCap {
        period: Period,
        key: String,
        cap: Micros,
        posted: Micros,
        reserved: Micros,
        requested: Micros,
    },
    CollateralOverCap {
        cap: Micros,
        locked: Micros,
        requested: Micros,
    },
    CashUnknown,
    CashShort {
        available: Micros,
        needed: Micros,
    },
    Superseded {
        have: u64,
        current: u64,
    },
    LeaseExpired {
        lease_until: i64,
        now: i64,
    },
    NotHolder {
        holder: String,
    },
    ClockUntrusted {
        now: i64,
        high_water: i64,
    },
    OpIdReused {
        op_id: String,
    },
    EmptyOpId,
}

impl Refusal {
    pub fn code(&self) -> &'static str {
        match self {
            Refusal::NoPolicy { .. } => "budget_no_policy",
            Refusal::NoCaps => "budget_no_caps",
            Refusal::OverCap { period, .. } => match period {
                Period::Daily => "budget_daily_exhausted",
                Period::Weekly => "budget_weekly_exhausted",
                Period::Monthly => "budget_monthly_exhausted",
            },
            Refusal::CollateralOverCap { .. } => "collateral_cap_exhausted",
            Refusal::CashUnknown => "cash_unknown",
            Refusal::CashShort { .. } => "cash_short",
            Refusal::Superseded { .. } => "authority_superseded",
            Refusal::LeaseExpired { .. } => "authority_lease_expired",
            Refusal::NotHolder { .. } => "authority_not_holder",
            Refusal::ClockUntrusted { .. } => "clock_untrusted",
            Refusal::OpIdReused { .. } => "op_id_reused",
            Refusal::EmptyOpId => "op_id_empty",
        }
    }
}

impl fmt::Display for Refusal {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Refusal::NoPolicy { reason } => write!(
                f,
                "no valid budget policy ({reason}): purchases are disabled"
            ),
            Refusal::NoCaps => write!(
                f,
                "no daily, weekly or monthly limit is set: purchases are disabled"
            ),
            Refusal::OverCap {
                period,
                key,
                cap,
                posted,
                reserved,
                requested,
            } => write!(
                f,
                "{} budget {key}: cap {} - posted {} - reserved {} leaves less than the {} asked",
                period.as_str(),
                format_usd(*cap),
                format_usd(*posted),
                format_usd(*reserved),
                format_usd(*requested)
            ),
            Refusal::CollateralOverCap {
                cap,
                locked,
                requested,
            } => write!(
                f,
                "collateral cap {}: {} locked, {} more asked",
                format_usd(*cap),
                format_usd(*locked),
                format_usd(*requested)
            ),
            Refusal::CashUnknown => write!(
                f,
                "the funding account's balance is unknown: purchases are disabled"
            ),
            Refusal::CashShort { available, needed } => {
                write!(
                    f,
                    "cash {} does not cover the {} held and asked",
                    format_usd(*available),
                    format_usd(*needed)
                )
            }
            Refusal::Superseded { have, current } => {
                write!(f, "authority epoch {have} was superseded by {current}")
            }
            Refusal::LeaseExpired { lease_until, now } => {
                write!(f, "authority lease ended at {lease_until} (now {now})")
            }
            Refusal::NotHolder { holder } => write!(f, "budget authority is held by {holder}"),
            Refusal::ClockUntrusted { now, high_water } => {
                write!(
                    f,
                    "clock {now} is behind the last trusted time {high_water}"
                )
            }
            Refusal::OpIdReused { op_id } => write!(
                f,
                "operation id {op_id} was already used for a different order"
            ),
            Refusal::EmptyOpId => write!(f, "a reservation needs an operation id"),
        }
    }
}

impl std::error::Error for Refusal {}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum LedgerError {
    UnknownHold(String),
    Closed(String),
    Refused(Refusal),
    /// The optimizer tried to raise a limit; only the operator may.
    NotAuthorized(String),
    Zone(TzError),
    Corrupt(String),
}

impl fmt::Display for LedgerError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            LedgerError::UnknownHold(id) => write!(f, "no hold for operation {id}"),
            LedgerError::Closed(id) => write!(f, "hold {id} is already closed"),
            LedgerError::Refused(r) => write!(f, "{r}"),
            LedgerError::NotAuthorized(what) => write!(f, "not authorized: {what}"),
            LedgerError::Zone(e) => write!(f, "{e}"),
            LedgerError::Corrupt(e) => write!(f, "budget ledger unreadable: {e}"),
        }
    }
}

impl std::error::Error for LedgerError {}

impl From<Refusal> for LedgerError {
    fn from(r: Refusal) -> Self {
        LedgerError::Refused(r)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PeriodStatus {
    pub period: Period,
    pub key: String,
    pub cap: Option<Micros>,
    pub posted: Micros,
    pub reserved: Micros,
    /// `cap - posted - reserved`, floored at zero. `None` when the period has no cap.
    pub remaining: Option<Micros>,
    pub next_reset_utc: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct BudgetStatus {
    pub funding_account: String,
    pub policy_version: u64,
    pub purchases_enabled: bool,
    pub disabled_reason: Option<String>,
    pub periods: Vec<PeriodStatus>,
    /// What one new prepaid order could spend right now: the smallest
    /// remaining over the capped periods. `None` when purchases are disabled.
    pub remaining_authority: Option<Micros>,
    pub open_holds: usize,
    pub uncertain_holds: usize,
    pub reserved_total: Micros,
    pub locked_collateral: Micros,
    /// Everything that could still be charged if every open hold is billed in full.
    pub worst_case_liability: Micros,
    /// One lease per node scope.
    pub authorities: Vec<Authority>,
    pub clock_high_water: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct BudgetLedger {
    policy: Option<BudgetPolicy>,
    policy_error: Option<String>,
    #[serde(skip)]
    zone: Option<Zone>,
    authorities: BTreeMap<String, Authority>,
    clock_high_water: i64,
    holds: BTreeMap<String, Hold>,
    posted_entries: Vec<PostedEntry>,
    journal: Vec<JournalEntry>,
    seq: u64,
}

fn keys_at(zone: &Zone, week_starts: Weekday, at_utc: i64) -> [Bucket; 3] {
    [
        bucket_at(zone, week_starts, Period::Daily, at_utc),
        bucket_at(zone, week_starts, Period::Weekly, at_utc),
        bucket_at(zone, week_starts, Period::Monthly, at_utc),
    ]
}

impl BudgetLedger {
    /// A ledger with no valid policy: every purchase is refused with `reason`.
    pub fn disabled(reason: &str) -> Self {
        Self {
            policy: None,
            policy_error: Some(reason.to_string()),
            zone: None,
            authorities: BTreeMap::new(),
            clock_high_water: 0,
            holds: BTreeMap::new(),
            posted_entries: Vec::new(),
            journal: Vec::new(),
            seq: 0,
        }
    }

    pub fn new(policy: BudgetPolicy, zone: Zone) -> Self {
        let mut l = Self::disabled("");
        l.policy_error = None;
        l.policy = Some(policy);
        l.zone = Some(zone);
        l
    }

    /// Build from a policy, resolving its zone. An unknown zone yields a
    /// disabled ledger rather than an error: the daemon keeps running and
    /// buys nothing.
    pub fn from_policy(policy: BudgetPolicy) -> Self {
        match Zone::load(&policy.timezone) {
            Ok(zone) => Self::new(policy, zone),
            Err(e) => Self::disabled(&e.to_string()),
        }
    }

    /// Serialize for durable storage.
    pub fn to_json(&self) -> String {
        serde_json::to_string(self).unwrap_or_else(|_| "{}".to_string())
    }

    /// Restore from storage. `resolve` turns the policy's zone name back into
    /// rules; if it cannot, the ledger comes back with its spend history
    /// intact and purchases disabled.
    pub fn restore(
        json: &str,
        resolve: &dyn Fn(&str) -> Result<Zone, TzError>,
    ) -> Result<Self, LedgerError> {
        let mut l: BudgetLedger =
            serde_json::from_str(json).map_err(|e| LedgerError::Corrupt(e.to_string()))?;
        if let Some(p) = &l.policy {
            match resolve(&p.timezone) {
                Ok(z) => l.zone = Some(z),
                Err(e) => {
                    l.zone = None;
                    l.policy_error = Some(e.to_string());
                }
            }
        }
        Ok(l)
    }

    pub fn policy(&self) -> Option<&BudgetPolicy> {
        self.policy.as_ref()
    }

    pub fn authority(&self, scope: &str) -> Option<&Authority> {
        self.authorities.get(scope)
    }

    pub fn holds(&self) -> impl Iterator<Item = &Hold> {
        self.holds.values()
    }

    pub fn hold(&self, op_id: &str) -> Option<&Hold> {
        self.holds.get(op_id)
    }

    pub fn journal(&self) -> &[JournalEntry] {
        &self.journal
    }

    pub fn posted_entries(&self) -> &[PostedEntry] {
        &self.posted_entries
    }

    fn log(&mut self, at: i64, kind: &str, op_id: &str, amount: Micros, detail: String) {
        self.seq += 1;
        self.journal.push(JournalEntry {
            seq: self.seq,
            at,
            kind: kind.to_string(),
            op_id: op_id.to_string(),
            amount,
            detail,
        });
    }

    /// The time the ledger will bucket by: never behind the highest clock seen.
    fn trusted_now(&mut self, now: i64) -> Result<i64, Refusal> {
        if now + MAX_CLOCK_ROLLBACK_SECS < self.clock_high_water {
            return Err(Refusal::ClockUntrusted {
                now,
                high_water: self.clock_high_water,
            });
        }
        if now > self.clock_high_water {
            self.clock_high_water = now;
        }
        Ok(self.clock_high_water)
    }

    /// Like [`trusted_now`] for recording facts: a fact is never refused, it
    /// is stamped with the highest clock seen.
    fn fact_now(&mut self, now: i64) -> i64 {
        if now > self.clock_high_water {
            self.clock_high_water = now;
        }
        self.clock_high_water
    }

    // ---- authority -------------------------------------------------------

    /// Take or renew the right to create obligations for the holder's scope.
    /// Another daemon of the same scope can take over only once the current
    /// lease has run out, and doing so bumps the scope's epoch, which
    /// invalidates every fence the old daemon still has. Different scopes
    /// (different nodes) never block each other: the ledger itself is what
    /// makes their reservations atomic.
    pub fn acquire(&mut self, holder: &str, now: i64, lease_secs: i64) -> Result<Fence, Refusal> {
        let now = self.trusted_now(now)?;
        let scope = scope_of(holder).to_string();
        let current = self.authorities.get(&scope).cloned().unwrap_or_default();
        if current.holder == holder && current.epoch > 0 && now <= current.lease_until {
            if let Some(a) = self.authorities.get_mut(&scope) {
                a.lease_until = now + lease_secs;
            }
            return Ok(Fence {
                holder: holder.to_string(),
                epoch: current.epoch,
            });
        }
        if current.epoch > 0 && current.holder != holder && now <= current.lease_until {
            return Err(Refusal::NotHolder {
                holder: current.holder,
            });
        }
        let epoch = current.epoch + 1;
        self.authorities.insert(
            scope.clone(),
            Authority {
                scope,
                epoch,
                holder: holder.to_string(),
                lease_until: now + lease_secs,
            },
        );
        self.log(
            now,
            "authority_acquired",
            "",
            0,
            format!("holder {holder} epoch {epoch}"),
        );
        Ok(Fence {
            holder: holder.to_string(),
            epoch,
        })
    }

    fn check_fence(&self, fence: &Fence, now: i64) -> Result<(), Refusal> {
        let Some(a) = self.authorities.get(scope_of(&fence.holder)) else {
            return Err(Refusal::Superseded {
                have: fence.epoch,
                current: 0,
            });
        };
        if fence.epoch != a.epoch {
            return Err(Refusal::Superseded {
                have: fence.epoch,
                current: a.epoch,
            });
        }
        if fence.holder != a.holder {
            return Err(Refusal::NotHolder {
                holder: a.holder.clone(),
            });
        }
        if now > a.lease_until {
            return Err(Refusal::LeaseExpired {
                lease_until: a.lease_until,
                now,
            });
        }
        Ok(())
    }

    // ---- usage -----------------------------------------------------------

    fn usage(
        &self,
        zone: &Zone,
        week_starts: Weekday,
        period: Period,
        key: &str,
    ) -> (Micros, Micros) {
        let mut posted: Micros = 0;
        for e in &self.posted_entries {
            if bucket_at(zone, week_starts, period, e.at_utc).key == key {
                posted += e.amount;
            }
        }
        let mut reserved: Micros = 0;
        for h in self.holds.values() {
            if !h.is_open() {
                continue;
            }
            for l in &h.lines {
                if l.remaining > 0 && bucket_at(zone, week_starts, period, l.at_utc).key == key {
                    reserved += l.remaining;
                }
            }
        }
        (posted, reserved)
    }

    pub fn reserved_total(&self) -> Micros {
        self.holds
            .values()
            .filter(|h| h.is_open())
            .map(|h| h.remaining())
            .sum()
    }

    pub fn locked_collateral(&self) -> Micros {
        self.holds
            .values()
            .filter(|h| h.is_open())
            .map(|h| h.collateral)
            .sum()
    }

    pub fn posted_total(&self) -> Micros {
        self.posted_entries.iter().map(|e| e.amount).sum()
    }

    // ---- reserve ---------------------------------------------------------

    /// Hold the worst-case cost of one binding action. All or nothing: if any
    /// line does not fit any bucket it touches, nothing is held.
    pub fn reserve(
        &mut self,
        req: &ReserveRequest,
        fence: &Fence,
        now: i64,
    ) -> Result<Hold, Refusal> {
        if req.op_id.trim().is_empty() {
            return Err(Refusal::EmptyOpId);
        }
        let now = self.trusted_now(now)?;
        if let Some(existing) = self.holds.get(&req.op_id) {
            if existing.trade_id == req.trade_id
                && existing.request_total == req.total()
                && existing.collateral == req.collateral
            {
                return Ok(existing.clone());
            }
            return Err(Refusal::OpIdReused {
                op_id: req.op_id.clone(),
            });
        }
        self.check_fence(fence, now)?;
        let Some(policy) = self.policy.clone() else {
            let reason = self
                .policy_error
                .clone()
                .unwrap_or_else(|| "no policy".to_string());
            return Err(Refusal::NoPolicy { reason });
        };
        let Some(zone) = self.zone.clone() else {
            let reason = self
                .policy_error
                .clone()
                .unwrap_or_else(|| "time zone not resolved".to_string());
            return Err(Refusal::NoPolicy { reason });
        };
        // A collateral-only reservation spends nothing, so it needs no spend
        // cap; it is bounded by the collateral limit below.
        if !policy.has_any_cap() && req.total() > 0 {
            return Err(Refusal::NoCaps);
        }

        // Prepaid, fee and tail amounts are owed at commitment; a metered line
        // dated in the past is owed now as well.
        let lines: Vec<HoldLine> = req
            .lines
            .iter()
            .filter(|l| l.amount > 0)
            .map(|l| {
                let at = match l.kind {
                    ChargeKind::Metered | ChargeKind::Tail => l.at_utc.max(now),
                    ChargeKind::Prepaid | ChargeKind::Fee => now,
                };
                HoldLine {
                    at_utc: at,
                    kind: l.kind,
                    reserved: l.amount,
                    remaining: l.amount,
                }
            })
            .collect();

        // Sum what this order adds to each bucket, then check each against its cap.
        let mut adds: BTreeMap<(Period, String), Micros> = BTreeMap::new();
        for l in &lines {
            for b in keys_at(&zone, policy.week_starts, l.at_utc) {
                *adds.entry((b.period, b.key)).or_insert(0) += l.remaining;
            }
        }
        for ((period, key), requested) in &adds {
            let Some(cap) = policy.cap(*period) else {
                continue;
            };
            let (posted, reserved) = self.usage(&zone, policy.week_starts, *period, key);
            let used = posted.saturating_add(reserved);
            if used.saturating_add(*requested) > cap {
                let refusal = Refusal::OverCap {
                    period: *period,
                    key: key.clone(),
                    cap,
                    posted,
                    reserved,
                    requested: *requested,
                };
                self.log(
                    now,
                    "refused",
                    &req.op_id,
                    *requested,
                    refusal.code().to_string(),
                );
                return Err(refusal);
            }
        }

        let locked = self.locked_collateral();
        if req.collateral > 0
            && locked.saturating_add(req.collateral) > policy.max_locked_collateral
        {
            let refusal = Refusal::CollateralOverCap {
                cap: policy.max_locked_collateral,
                locked,
                requested: req.collateral,
            };
            self.log(
                now,
                "refused",
                &req.op_id,
                req.collateral,
                refusal.code().to_string(),
            );
            return Err(refusal);
        }

        let total: Micros = lines.iter().map(|l| l.remaining).sum();
        if total > 0 || req.collateral > 0 {
            let Some(cash) = req.available_cash else {
                self.log(
                    now,
                    "refused",
                    &req.op_id,
                    total,
                    "cash_unknown".to_string(),
                );
                return Err(Refusal::CashUnknown);
            };
            let needed = self
                .reserved_total()
                .saturating_add(locked)
                .saturating_add(total)
                .saturating_add(req.collateral);
            if needed > cash {
                self.log(now, "refused", &req.op_id, total, "cash_short".to_string());
                return Err(Refusal::CashShort {
                    available: cash,
                    needed,
                });
            }
        }

        let hold = Hold {
            op_id: req.op_id.clone(),
            trade_id: req.trade_id.clone(),
            route: req.route.clone(),
            node: req.node.clone(),
            state: HoldState::Reserved,
            lines,
            collateral: req.collateral,
            posted: 0,
            released: 0,
            policy_version: policy.version,
            fence_epoch: fence.epoch,
            created_at: now,
            updated_at: now,
            request_total: req.total(),
        };
        self.holds.insert(req.op_id.clone(), hold.clone());
        self.log(
            now,
            "reserved",
            &req.op_id,
            total,
            format!(
                "route {} node {} trade {}",
                req.route, req.node, req.trade_id
            ),
        );
        Ok(hold)
    }

    fn open_hold(&mut self, op_id: &str) -> Result<&mut Hold, LedgerError> {
        match self.holds.get_mut(op_id) {
            None => Err(LedgerError::UnknownHold(op_id.to_string())),
            Some(h) if !h.is_open() => Err(LedgerError::Closed(op_id.to_string())),
            Some(h) => Ok(h),
        }
    }

    /// The binding call timed out or answered ambiguously. The hold stays.
    pub fn mark_uncertain(&mut self, op_id: &str, now: i64) -> Result<(), LedgerError> {
        let now = self.fact_now(now);
        let h = self.open_hold(op_id)?;
        h.state = HoldState::Uncertain;
        h.updated_at = now;
        self.log(
            now,
            "uncertain",
            op_id,
            0,
            "no confirmed answer; hold kept".to_string(),
        );
        Ok(())
    }

    /// The provider confirmed the commitment.
    pub fn mark_confirmed(&mut self, op_id: &str, now: i64) -> Result<(), LedgerError> {
        let now = self.fact_now(now);
        let h = self.open_hold(op_id)?;
        h.state = HoldState::Confirmed;
        h.updated_at = now;
        self.log(now, "confirmed", op_id, 0, String::new());
        Ok(())
    }

    /// Move `amount` of a hold into posted spend, in the buckets the hold was
    /// allocated to. `charge_id` makes a repeated delivery harmless. With
    /// `finality`, the rest of the hold is released in the same step.
    ///
    /// A charge larger than what is held is still posted (it is real spend);
    /// the excess lands at the hold's last allocation instant.
    pub fn post(
        &mut self,
        op_id: &str,
        charge_id: &str,
        amount: Micros,
        finality: Option<ReleaseEvidence>,
        now: i64,
    ) -> Result<Micros, LedgerError> {
        let now = self.fact_now(now);
        if self.posted_entries.iter().any(|e| e.id == charge_id) {
            return Ok(0);
        }
        let h = self.open_hold(op_id)?;
        let mut left = amount;
        let mut entries: Vec<(i64, Micros)> = Vec::new();
        for l in h.lines.iter_mut() {
            if left == 0 {
                break;
            }
            let take = left.min(l.remaining);
            if take > 0 {
                l.remaining -= take;
                left -= take;
                entries.push((l.at_utc, take));
            }
        }
        let overrun = left;
        if overrun > 0 {
            let at = h.lines.last().map(|l| l.at_utc).unwrap_or(now);
            entries.push((at, overrun));
        }
        h.posted += amount;
        h.updated_at = now;
        if h.state == HoldState::Reserved || h.state == HoldState::Uncertain {
            h.state = HoldState::Confirmed;
        }
        let mut released: Micros = 0;
        if finality.is_some() {
            for l in h.lines.iter_mut() {
                released += l.remaining;
                l.remaining = 0;
            }
            h.released += released;
            h.collateral = 0;
            h.state = HoldState::Closed;
        }
        for (i, (at, amt)) in entries.iter().enumerate() {
            let id = if i == 0 {
                charge_id.to_string()
            } else {
                format!("{charge_id}#{i}")
            };
            self.posted_entries.push(PostedEntry {
                id,
                op_id: Some(op_id.to_string()),
                at_utc: *at,
                amount: *amt,
                recorded_at: now,
                note: String::new(),
            });
        }
        self.log(now, "posted", op_id, amount, format!("charge {charge_id}"));
        if overrun > 0 {
            self.log(
                now,
                "overrun",
                op_id,
                overrun,
                format!("charge {charge_id} exceeded its hold"),
            );
        }
        if let Some(ev) = finality {
            self.log(now, "released", op_id, released, format!("{ev:?}"));
        }
        Ok(released)
    }

    /// Record spend that has no hold: a charge found by reconciliation, or
    /// history carried in. Idempotent by `charge_id`.
    pub fn post_unreserved(
        &mut self,
        charge_id: &str,
        amount: Micros,
        at_utc: i64,
        note: &str,
        now: i64,
    ) -> bool {
        let now = self.fact_now(now);
        if self.posted_entries.iter().any(|e| e.id == charge_id) {
            return false;
        }
        self.posted_entries.push(PostedEntry {
            id: charge_id.to_string(),
            op_id: None,
            at_utc,
            amount,
            recorded_at: now,
            note: note.to_string(),
        });
        self.log(
            now,
            "posted_unreserved",
            "",
            amount,
            format!("charge {charge_id}: {note}"),
        );
        true
    }

    /// Free what is left of a hold. Only with evidence, and only by the
    /// current authority: a superseded daemon cannot hand budget back.
    pub fn release(
        &mut self,
        op_id: &str,
        evidence: ReleaseEvidence,
        fence: &Fence,
        now: i64,
    ) -> Result<Micros, LedgerError> {
        let now = self.fact_now(now);
        self.check_fence(fence, now)?;
        let h = self.open_hold(op_id)?;
        let mut released: Micros = 0;
        for l in h.lines.iter_mut() {
            released += l.remaining;
            l.remaining = 0;
        }
        h.released += released;
        h.collateral = 0;
        h.state = HoldState::Closed;
        h.updated_at = now;
        self.log(now, "released", op_id, released, format!("{evidence:?}"));
        Ok(released)
    }

    // ---- policy ----------------------------------------------------------

    /// Replace the policy. The optimizer may only keep or lower limits. A
    /// change never resets what was already posted or reserved: usage is
    /// derived from allocation instants, so after a downward change (or a
    /// zone change) the buckets are simply over or under the new caps.
    pub fn set_policy(
        &mut self,
        mut new: BudgetPolicy,
        zone: Zone,
        author: PolicyAuthor,
        now: i64,
    ) -> Result<u64, LedgerError> {
        let now = self.fact_now(now);
        if author == PolicyAuthor::Optimizer {
            let Some(old) = &self.policy else {
                return Err(LedgerError::NotAuthorized(
                    "only the operator can create a budget policy".to_string(),
                ));
            };
            for p in Period::ALL {
                let raised = match (old.cap(p), new.cap(p)) {
                    (Some(o), Some(n)) => n > o,
                    (Some(_), None) => true,
                    (None, _) => false,
                };
                if raised {
                    return Err(LedgerError::NotAuthorized(format!(
                        "raising the {} limit",
                        p.as_str()
                    )));
                }
            }
            if new.max_locked_collateral > old.max_locked_collateral {
                return Err(LedgerError::NotAuthorized(
                    "raising the collateral limit".to_string(),
                ));
            }
            if new.timezone != old.timezone
                || new.week_starts != old.week_starts
                || new.funding_account != old.funding_account
            {
                return Err(LedgerError::NotAuthorized(
                    "changing the calendar or the funding account".to_string(),
                ));
            }
        }
        let version = self.policy.as_ref().map(|p| p.version).unwrap_or(0) + 1;
        new.version = version;
        let detail = format!(
            "daily {:?} weekly {:?} monthly {:?} tz {} by {:?}",
            new.daily, new.weekly, new.monthly, new.timezone, author
        );
        self.policy = Some(new);
        self.policy_error = None;
        self.zone = Some(zone);
        self.log(now, "policy_set", "", 0, detail);
        Ok(version)
    }

    /// Drop the policy (malformed config on reload): purchases stop, history stays.
    pub fn disable(&mut self, reason: &str, now: i64) {
        let now = self.fact_now(now);
        self.policy_error = Some(reason.to_string());
        self.policy = None;
        self.zone = None;
        self.log(now, "policy_disabled", "", 0, reason.to_string());
    }

    // ---- reporting -------------------------------------------------------

    pub fn status(&self, now: i64) -> BudgetStatus {
        let now = now.max(self.clock_high_water);
        let mut periods = Vec::new();
        let mut remaining_authority: Option<Micros> = None;
        let mut enabled = false;
        let mut disabled_reason = self.policy_error.clone();
        if let (Some(policy), Some(zone)) = (&self.policy, &self.zone) {
            enabled = policy.has_any_cap();
            if !enabled {
                disabled_reason = Some("no daily, weekly or monthly limit is set".to_string());
            }
            for b in keys_at(zone, policy.week_starts, now) {
                let (posted, reserved) = self.usage(zone, policy.week_starts, b.period, &b.key);
                let cap = policy.cap(b.period);
                let remaining = cap.map(|c| c.saturating_sub(posted.saturating_add(reserved)));
                if let Some(r) = remaining {
                    remaining_authority = Some(remaining_authority.map_or(r, |m: Micros| m.min(r)));
                }
                periods.push(PeriodStatus {
                    period: b.period,
                    key: b.key,
                    cap,
                    posted,
                    reserved,
                    remaining,
                    next_reset_utc: b.end_utc,
                });
            }
        } else if disabled_reason.is_none() {
            disabled_reason = Some("no budget policy".to_string());
        }
        let reserved_total = self.reserved_total();
        BudgetStatus {
            funding_account: self
                .policy
                .as_ref()
                .map(|p| p.funding_account.clone())
                .unwrap_or_default(),
            policy_version: self.policy.as_ref().map(|p| p.version).unwrap_or(0),
            purchases_enabled: enabled,
            disabled_reason: if enabled { None } else { disabled_reason },
            periods,
            remaining_authority: if enabled { remaining_authority } else { None },
            open_holds: self.holds.values().filter(|h| h.is_open()).count(),
            uncertain_holds: self
                .holds
                .values()
                .filter(|h| h.state == HoldState::Uncertain)
                .count(),
            reserved_total,
            locked_collateral: self.locked_collateral(),
            worst_case_liability: reserved_total,
            authorities: self.authorities.values().cloned().collect(),
            clock_high_water: self.clock_high_water,
        }
    }

    /// Buckets whose posted plus reserved exceed the current cap. Empty unless
    /// a charge overran its hold or the policy was lowered under existing
    /// commitments; while any exist, no reservation touching them is granted.
    pub fn over_cap(&self) -> Vec<(Period, String, Micros, Micros)> {
        let (Some(policy), Some(zone)) = (&self.policy, &self.zone) else {
            return Vec::new();
        };
        let mut instants: Vec<i64> = self.posted_entries.iter().map(|e| e.at_utc).collect();
        for h in self.holds.values().filter(|h| h.is_open()) {
            instants.extend(h.lines.iter().filter(|l| l.remaining > 0).map(|l| l.at_utc));
        }
        let mut seen: BTreeMap<(Period, String), ()> = BTreeMap::new();
        let mut out = Vec::new();
        for at in instants {
            for b in keys_at(zone, policy.week_starts, at) {
                let Some(cap) = policy.cap(b.period) else {
                    continue;
                };
                if seen.insert((b.period, b.key.clone()), ()).is_some() {
                    continue;
                }
                let (posted, reserved) = self.usage(zone, policy.week_starts, b.period, &b.key);
                if posted + reserved > cap {
                    out.push((b.period, b.key, cap, posted + reserved));
                }
            }
        }
        out
    }
}

/// Whoever enforces the budget: this node's own ledger, a ledger shared by
/// several nodes, or the account authority on c0mpute.com. The broker only
/// ever talks to this trait.
pub trait BudgetAuthority {
    fn acquire(&mut self, holder: &str, now: i64, lease_secs: i64) -> Result<Fence, Refusal>;
    fn reserve(&mut self, req: &ReserveRequest, fence: &Fence, now: i64) -> Result<Hold, Refusal>;
    fn mark_uncertain(&mut self, op_id: &str, now: i64) -> Result<(), LedgerError>;
    fn mark_confirmed(&mut self, op_id: &str, now: i64) -> Result<(), LedgerError>;
    fn post(
        &mut self,
        op_id: &str,
        charge_id: &str,
        amount: Micros,
        finality: Option<ReleaseEvidence>,
        now: i64,
    ) -> Result<Micros, LedgerError>;
    fn post_unreserved(
        &mut self,
        charge_id: &str,
        amount: Micros,
        at_utc: i64,
        note: &str,
        now: i64,
    ) -> bool;
    fn release(
        &mut self,
        op_id: &str,
        evidence: ReleaseEvidence,
        fence: &Fence,
        now: i64,
    ) -> Result<Micros, LedgerError>;
    fn status(&self, now: i64) -> BudgetStatus;
}

impl BudgetAuthority for BudgetLedger {
    fn acquire(&mut self, holder: &str, now: i64, lease_secs: i64) -> Result<Fence, Refusal> {
        BudgetLedger::acquire(self, holder, now, lease_secs)
    }
    fn reserve(&mut self, req: &ReserveRequest, fence: &Fence, now: i64) -> Result<Hold, Refusal> {
        BudgetLedger::reserve(self, req, fence, now)
    }
    fn mark_uncertain(&mut self, op_id: &str, now: i64) -> Result<(), LedgerError> {
        BudgetLedger::mark_uncertain(self, op_id, now)
    }
    fn mark_confirmed(&mut self, op_id: &str, now: i64) -> Result<(), LedgerError> {
        BudgetLedger::mark_confirmed(self, op_id, now)
    }
    fn post(
        &mut self,
        op_id: &str,
        charge_id: &str,
        amount: Micros,
        finality: Option<ReleaseEvidence>,
        now: i64,
    ) -> Result<Micros, LedgerError> {
        BudgetLedger::post(self, op_id, charge_id, amount, finality, now)
    }
    fn post_unreserved(
        &mut self,
        charge_id: &str,
        amount: Micros,
        at_utc: i64,
        note: &str,
        now: i64,
    ) -> bool {
        BudgetLedger::post_unreserved(self, charge_id, amount, at_utc, note, now)
    }
    fn release(
        &mut self,
        op_id: &str,
        evidence: ReleaseEvidence,
        fence: &Fence,
        now: i64,
    ) -> Result<Micros, LedgerError> {
        BudgetLedger::release(self, op_id, evidence, fence, now)
    }
    fn status(&self, now: i64) -> BudgetStatus {
        BudgetLedger::status(self, now)
    }
}

/// One ledger shared by several brokers in one process (the simulator's
/// stand-in for the account authority every node of an account talks to).
#[derive(Clone)]
pub struct SharedLedger(pub std::sync::Arc<std::sync::Mutex<BudgetLedger>>);

impl SharedLedger {
    pub fn new(ledger: BudgetLedger) -> Self {
        SharedLedger(std::sync::Arc::new(std::sync::Mutex::new(ledger)))
    }

    fn with<T>(&self, f: impl FnOnce(&mut BudgetLedger) -> T) -> T {
        let mut guard = match self.0.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        f(&mut guard)
    }
}

impl BudgetAuthority for SharedLedger {
    fn acquire(&mut self, holder: &str, now: i64, lease_secs: i64) -> Result<Fence, Refusal> {
        self.with(|l| l.acquire(holder, now, lease_secs))
    }
    fn reserve(&mut self, req: &ReserveRequest, fence: &Fence, now: i64) -> Result<Hold, Refusal> {
        self.with(|l| l.reserve(req, fence, now))
    }
    fn mark_uncertain(&mut self, op_id: &str, now: i64) -> Result<(), LedgerError> {
        self.with(|l| l.mark_uncertain(op_id, now))
    }
    fn mark_confirmed(&mut self, op_id: &str, now: i64) -> Result<(), LedgerError> {
        self.with(|l| l.mark_confirmed(op_id, now))
    }
    fn post(
        &mut self,
        op_id: &str,
        charge_id: &str,
        amount: Micros,
        finality: Option<ReleaseEvidence>,
        now: i64,
    ) -> Result<Micros, LedgerError> {
        self.with(|l| l.post(op_id, charge_id, amount, finality, now))
    }
    fn post_unreserved(
        &mut self,
        charge_id: &str,
        amount: Micros,
        at_utc: i64,
        note: &str,
        now: i64,
    ) -> bool {
        self.with(|l| l.post_unreserved(charge_id, amount, at_utc, note, now))
    }
    fn release(
        &mut self,
        op_id: &str,
        evidence: ReleaseEvidence,
        fence: &Fence,
        now: i64,
    ) -> Result<Micros, LedgerError> {
        self.with(|l| l.release(op_id, evidence, fence, now))
    }
    fn status(&self, now: i64) -> BudgetStatus {
        self.with(|l| l.status(now))
    }
}

/// No reachable authority: every reservation is refused. No quorum means no
/// new orders; obligations already covered keep running.
pub struct NoAuthority {
    pub reason: String,
}

impl BudgetAuthority for NoAuthority {
    fn acquire(&mut self, _holder: &str, _now: i64, _lease_secs: i64) -> Result<Fence, Refusal> {
        Err(Refusal::NoPolicy {
            reason: self.reason.clone(),
        })
    }
    fn reserve(
        &mut self,
        _req: &ReserveRequest,
        _fence: &Fence,
        _now: i64,
    ) -> Result<Hold, Refusal> {
        Err(Refusal::NoPolicy {
            reason: self.reason.clone(),
        })
    }
    fn mark_uncertain(&mut self, op_id: &str, _now: i64) -> Result<(), LedgerError> {
        Err(LedgerError::UnknownHold(op_id.to_string()))
    }
    fn mark_confirmed(&mut self, op_id: &str, _now: i64) -> Result<(), LedgerError> {
        Err(LedgerError::UnknownHold(op_id.to_string()))
    }
    fn post(
        &mut self,
        op_id: &str,
        _charge_id: &str,
        _amount: Micros,
        _finality: Option<ReleaseEvidence>,
        _now: i64,
    ) -> Result<Micros, LedgerError> {
        Err(LedgerError::UnknownHold(op_id.to_string()))
    }
    fn post_unreserved(
        &mut self,
        _charge_id: &str,
        _amount: Micros,
        _at_utc: i64,
        _note: &str,
        _now: i64,
    ) -> bool {
        false
    }
    fn release(
        &mut self,
        op_id: &str,
        _evidence: ReleaseEvidence,
        _fence: &Fence,
        _now: i64,
    ) -> Result<Micros, LedgerError> {
        Err(LedgerError::UnknownHold(op_id.to_string()))
    }
    fn status(&self, now: i64) -> BudgetStatus {
        BudgetLedger::disabled(&self.reason).status(now)
    }
}

/// Charge lines for a metered rental from `start` to `end`: one line per
/// calendar day it touches, each billing increment charged in the day it
/// starts in and rounded up, so the hold is never smaller than the bill.
pub fn metered_lines(
    zone: &Zone,
    week_starts: Weekday,
    start_utc: i64,
    end_utc: i64,
    rate_per_hour: Micros,
    increment_secs: u64,
) -> Vec<ChargeLine> {
    let inc = increment_secs.max(1) as i64;
    let mut by_day: BTreeMap<i64, Micros> = BTreeMap::new();
    let mut t = start_utc;
    while t < end_utc {
        let day = bucket_at(zone, week_starts, Period::Daily, t);
        *by_day.entry(day.start_utc.max(start_utc)).or_insert(0) +=
            metered_cost(rate_per_hour, inc as u64, inc as u64);
        t += inc;
    }
    by_day
        .into_iter()
        .map(|(at_utc, amount)| ChargeLine {
            at_utc,
            amount,
            kind: ChargeKind::Metered,
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::money::parse_usd;
    use crate::tz::utc;
    use std::sync::{Arc, Mutex};

    fn usd(s: &str) -> Micros {
        parse_usd(s).unwrap()
    }

    fn la() -> Zone {
        Zone::builtin("America/Los_Angeles").unwrap()
    }

    fn policy(daily: Option<&str>, weekly: Option<&str>, monthly: Option<&str>) -> BudgetPolicy {
        BudgetPolicy {
            version: 1,
            funding_account: "acct-1".to_string(),
            currency: "USD".to_string(),
            timezone: "America/Los_Angeles".to_string(),
            week_starts: Weekday::Monday,
            daily: daily.map(usd),
            weekly: weekly.map(usd),
            monthly: monthly.map(usd),
            max_locked_collateral: 0,
        }
    }

    fn prepaid(op: &str, amount: &str) -> ReserveRequest {
        ReserveRequest {
            op_id: op.to_string(),
            trade_id: format!("trade-{op}"),
            route: "vast->c0mpute".to_string(),
            node: "node-a".to_string(),
            lines: vec![ChargeLine {
                at_utc: 0,
                amount: usd(amount),
                kind: ChargeKind::Prepaid,
            }],
            collateral: 0,
            available_cash: Some(usd("100000")),
        }
    }

    /// PRD section 8.1: caps 25/100/300 with 20, 96 and 297 posted leave 3.
    /// Two nodes race for 2 each and exactly one wins. Its call times out and
    /// the hold stays. Confirmed at 1.60, 1.40 is left. A daily reset alone
    /// does not lift the monthly limit.
    #[test]
    fn the_prd_three_cap_race() {
        // Wednesday 2026-12-23, noon in Los Angeles.
        let now = utc(2026, 12, 23, 20, 0);
        let mut l = BudgetLedger::new(policy(Some("25"), Some("100"), Some("300")), la());
        // 201 earlier this month, 76 earlier this week, 20 today.
        assert!(l.post_unreserved(
            "inv-month",
            usd("201"),
            utc(2026, 12, 10, 20, 0),
            "history",
            now
        ));
        assert!(l.post_unreserved(
            "inv-week",
            usd("76"),
            utc(2026, 12, 21, 20, 0),
            "history",
            now
        ));
        assert!(l.post_unreserved(
            "inv-day",
            usd("20"),
            utc(2026, 12, 23, 18, 0),
            "history",
            now
        ));
        let s = l.status(now);
        let by = |p: Period| s.periods.iter().find(|x| x.period == p).unwrap().clone();
        assert_eq!(by(Period::Daily).posted, usd("20"));
        assert_eq!(by(Period::Weekly).posted, usd("96"));
        assert_eq!(by(Period::Monthly).posted, usd("297"));
        assert_eq!(s.remaining_authority, Some(usd("3")));

        // Each node holds its own lease; the one ledger makes them atomic.
        let fence = l.acquire("node-a", now, 3600).unwrap();
        let fence_b = l.acquire("node-b", now, 3600).unwrap();
        let shared = Arc::new(Mutex::new(l));
        let mut handles = Vec::new();
        for (node, fence) in [("node-a", fence.clone()), ("node-b", fence_b)] {
            let shared = Arc::clone(&shared);
            handles.push(std::thread::spawn(move || {
                let mut req = prepaid(&format!("op-{node}"), "2");
                req.node = node.to_string();
                shared.lock().unwrap().reserve(&req, &fence, now).is_ok()
            }));
        }
        let wins: Vec<bool> = handles.into_iter().map(|h| h.join().unwrap()).collect();
        assert_eq!(
            wins.iter().filter(|w| **w).count(),
            1,
            "exactly one of two racing nodes may win"
        );
        let mut l = Arc::try_unwrap(shared).unwrap().into_inner().unwrap();
        let winner = l.holds().next().unwrap().op_id.clone();
        assert_eq!(l.status(now).remaining_authority, Some(usd("1")));

        // The winner's call times out: the hold persists.
        l.mark_uncertain(&winner, now + 30).unwrap();
        assert_eq!(l.status(now + 30).remaining_authority, Some(usd("1")));
        assert_eq!(l.status(now + 30).uncertain_holds, 1);
        // The loser still cannot fit 2.
        assert!(matches!(
            l.reserve(&prepaid("op-late", "2"), &fence, now + 31),
            Err(Refusal::OverCap { .. })
        ));

        // Read back and confirmed at 1.60: the unused 0.40 is released.
        let released = l
            .post(
                &winner,
                "charge-1",
                usd("1.60"),
                Some(ReleaseEvidence::ConfirmedFinal),
                now + 60,
            )
            .unwrap();
        assert_eq!(released, usd("0.40"));
        assert_eq!(l.status(now + 60).remaining_authority, Some(usd("1.40")));

        // Next day: the daily bucket is fresh, the monthly one is not.
        let tomorrow = utc(2026, 12, 24, 20, 0);
        let s = l.status(tomorrow);
        let by = |p: Period| s.periods.iter().find(|x| x.period == p).unwrap().clone();
        assert_eq!(by(Period::Daily).remaining, Some(usd("25")));
        assert_eq!(by(Period::Monthly).remaining, Some(usd("1.40")));
        assert_eq!(s.remaining_authority, Some(usd("1.40")));
        let fence = l.acquire("node-a", tomorrow, 3600).unwrap();
        let refused = l
            .reserve(&prepaid("op-next-day", "2"), &fence, tomorrow)
            .unwrap_err();
        assert_eq!(refused.code(), "budget_monthly_exhausted");
        assert!(
            l.reserve(&prepaid("op-next-day-small", "1.40"), &fence, tomorrow)
                .is_ok()
        );
        // The month is exactly full, never over. (The seeded history put 201 on
        // one earlier day, which is over the daily and weekly caps by construction.)
        assert!(
            l.over_cap()
                .iter()
                .all(|(p, _, _, _)| *p != Period::Monthly)
        );
        assert_eq!(l.status(tomorrow).remaining_authority, Some(0));
    }

    #[test]
    fn no_policy_no_caps_or_unknown_cash_disables_purchases() {
        let now = utc(2026, 12, 23, 20, 0);
        let mut l = BudgetLedger::disabled("config: daily is not an amount");
        let fence = l.acquire("a", now, 60).unwrap();
        assert_eq!(
            l.reserve(&prepaid("op", "0.01"), &fence, now)
                .unwrap_err()
                .code(),
            "budget_no_policy"
        );
        assert!(!l.status(now).purchases_enabled);

        let mut l = BudgetLedger::new(policy(None, None, None), la());
        let fence = l.acquire("a", now, 60).unwrap();
        assert_eq!(
            l.reserve(&prepaid("op", "0.01"), &fence, now)
                .unwrap_err()
                .code(),
            "budget_no_caps"
        );
        assert_eq!(l.status(now).remaining_authority, None);

        // An explicit zero forbids new spend; an omitted period adds no limit.
        let mut l = BudgetLedger::new(policy(Some("0"), None, Some("300")), la());
        let fence = l.acquire("a", now, 60).unwrap();
        assert_eq!(
            l.reserve(&prepaid("op", "0.01"), &fence, now)
                .unwrap_err()
                .code(),
            "budget_daily_exhausted"
        );

        let mut l = BudgetLedger::new(policy(Some("25"), None, None), la());
        let fence = l.acquire("a", now, 60).unwrap();
        let mut req = prepaid("op", "1");
        req.available_cash = None;
        assert_eq!(
            l.reserve(&req, &fence, now).unwrap_err().code(),
            "cash_unknown"
        );
        req.available_cash = Some(usd("0.99"));
        assert_eq!(
            l.reserve(&req, &fence, now).unwrap_err().code(),
            "cash_short"
        );
        req.available_cash = Some(usd("1"));
        assert!(l.reserve(&req, &fence, now).is_ok());
        // Cash must cover what is already held as well.
        let mut second = prepaid("op2", "1");
        second.available_cash = Some(usd("1.50"));
        assert_eq!(
            l.reserve(&second, &fence, now).unwrap_err().code(),
            "cash_short"
        );
    }

    #[test]
    fn a_retry_with_the_same_operation_id_holds_once() {
        let now = utc(2026, 12, 23, 20, 0);
        let mut l = BudgetLedger::new(policy(Some("25"), None, None), la());
        let fence = l.acquire("a", now, 600).unwrap();
        let first = l.reserve(&prepaid("op-1", "10"), &fence, now).unwrap();
        let again = l.reserve(&prepaid("op-1", "10"), &fence, now + 5).unwrap();
        assert_eq!(first, again);
        assert_eq!(l.reserved_total(), usd("10"));
        assert_eq!(
            l.reserve(&prepaid("op-1", "11"), &fence, now + 6)
                .unwrap_err()
                .code(),
            "op_id_reused"
        );
        // A duplicated charge delivery posts once.
        l.post("op-1", "c1", usd("4"), None, now + 10).unwrap();
        l.post("op-1", "c1", usd("4"), None, now + 11).unwrap();
        assert_eq!(l.posted_total(), usd("4"));
        assert_eq!(l.reserved_total(), usd("6"));
    }

    #[test]
    fn a_superseded_or_partitioned_daemon_cannot_create_obligations() {
        let now = utc(2026, 12, 23, 20, 0);
        let mut l = BudgetLedger::new(policy(Some("25"), None, None), la());
        let old = l.acquire("node-a#1", now, 60).unwrap();
        // While the first daemon's lease runs, a second daemon of the same node cannot take over.
        assert_eq!(
            l.acquire("node-a#2", now + 30, 60).unwrap_err().code(),
            "authority_not_holder"
        );
        // A different node is a different scope: it is not blocked.
        let other = l.acquire("node-b#1", now + 30, 600).unwrap();
        assert_eq!(other.epoch, 1);
        // The first daemon is partitioned and stops renewing; its lease runs out.
        assert_eq!(
            l.reserve(&prepaid("op-stale", "1"), &old, now + 61)
                .unwrap_err()
                .code(),
            "authority_lease_expired"
        );
        let new = l.acquire("node-a#2", now + 61, 60).unwrap();
        assert_eq!(new.epoch, old.epoch + 1);
        // It comes back with its old fence: refused, and it cannot release either.
        assert_eq!(
            l.reserve(&prepaid("op-stale", "1"), &old, now + 62)
                .unwrap_err()
                .code(),
            "authority_superseded"
        );
        l.reserve(&prepaid("op-live", "1"), &new, now + 62).unwrap();
        assert!(
            l.release(
                "op-live",
                ReleaseEvidence::ConfirmedNotCreated,
                &old,
                now + 63
            )
            .is_err()
        );
        assert_eq!(l.reserved_total(), usd("1"));
        assert_eq!(
            l.release(
                "op-live",
                ReleaseEvidence::ConfirmedNotCreated,
                &new,
                now + 64
            )
            .unwrap(),
            usd("1")
        );
        // A fence nobody ever granted is refused.
        let forged = Fence {
            holder: "node-z#1".to_string(),
            epoch: 1,
        };
        assert_eq!(
            l.reserve(&prepaid("op-forged", "1"), &forged, now + 65)
                .unwrap_err()
                .code(),
            "authority_superseded"
        );
        assert_eq!(l.status(now + 65).authorities.len(), 2);
    }

    #[test]
    fn a_clock_rollback_neither_reopens_a_period_nor_buys() {
        let day1 = utc(2026, 12, 23, 20, 0);
        let day2 = utc(2026, 12, 24, 20, 0);
        let mut l = BudgetLedger::new(policy(Some("25"), None, None), la());
        let fence = l.acquire("a", day1, 10 * 86_400).unwrap();
        l.reserve(&prepaid("d1", "25"), &fence, day1).unwrap();
        l.reserve(&prepaid("d2", "25"), &fence, day2).unwrap();
        // The clock jumps back a day: no third purchase in "yesterday".
        assert_eq!(
            l.reserve(&prepaid("d1-again", "1"), &fence, day1)
                .unwrap_err()
                .code(),
            "clock_untrusted"
        );
        // A small step back is tolerated but still buckets in the latest day.
        assert_eq!(
            l.reserve(&prepaid("d2-more", "1"), &fence, day2 - 60)
                .unwrap_err()
                .code(),
            "budget_daily_exhausted"
        );
        assert_eq!(l.status(day1).periods[0].key, "daily:2026-12-24");
    }

    #[test]
    fn the_optimizer_cannot_raise_its_own_limits() {
        let now = utc(2026, 12, 23, 20, 0);
        let mut l = BudgetLedger::new(policy(Some("25"), Some("100"), None), la());
        let raise = policy(Some("26"), Some("100"), None);
        assert!(matches!(
            l.set_policy(raise, la(), PolicyAuthor::Optimizer, now),
            Err(LedgerError::NotAuthorized(_))
        ));
        let drop_cap = policy(Some("25"), None, None);
        assert!(matches!(
            l.set_policy(drop_cap, la(), PolicyAuthor::Optimizer, now),
            Err(LedgerError::NotAuthorized(_))
        ));
        let lower = policy(Some("10"), Some("100"), None);
        assert_eq!(
            l.set_policy(lower, la(), PolicyAuthor::Optimizer, now)
                .unwrap(),
            2
        );
        let raise = policy(Some("50"), Some("100"), None);
        assert_eq!(
            l.set_policy(raise, la(), PolicyAuthor::Operator, now)
                .unwrap(),
            3
        );
        assert_eq!(l.policy().unwrap().daily, Some(usd("50")));
    }

    #[test]
    fn a_downward_edit_freezes_new_exposure_and_keeps_what_was_spent() {
        let now = utc(2026, 12, 23, 20, 0);
        let mut l = BudgetLedger::new(policy(Some("25"), None, None), la());
        let fence = l.acquire("a", now, 3600).unwrap();
        l.reserve(&prepaid("op-1", "20"), &fence, now).unwrap();
        l.post("op-1", "c1", usd("15"), None, now + 1).unwrap();
        l.set_policy(
            policy(Some("10"), None, None),
            la(),
            PolicyAuthor::Operator,
            now + 2,
        )
        .unwrap();
        // Posted 15 + reserved 5 against a cap of 10: nothing new, nothing lost.
        let s = l.status(now + 2);
        assert_eq!(s.periods[0].posted, usd("15"));
        assert_eq!(s.periods[0].reserved, usd("5"));
        assert_eq!(s.remaining_authority, Some(0));
        assert_eq!(l.over_cap().len(), 1);
        assert_eq!(
            l.reserve(&prepaid("op-2", "0.01"), &fence, now + 3)
                .unwrap_err()
                .code(),
            "budget_daily_exhausted"
        );
        // The covered obligation is still honored and posted.
        l.post(
            "op-1",
            "c2",
            usd("5"),
            Some(ReleaseEvidence::ConfirmedFinal),
            now + 4,
        )
        .unwrap();
        assert_eq!(l.posted_total(), usd("20"));
        // Raising it back mid-period does not reset the bucket.
        l.set_policy(
            policy(Some("25"), None, None),
            la(),
            PolicyAuthor::Operator,
            now + 5,
        )
        .unwrap();
        assert_eq!(l.status(now + 5).remaining_authority, Some(usd("5")));
    }

    #[test]
    fn metered_charges_are_reserved_in_their_service_windows() {
        // Rent from 22:00 to 02:00 local at 1.00 an hour: two hours today, two tomorrow.
        let start = utc(2026, 12, 24, 6, 0);
        let end = utc(2026, 12, 24, 10, 0);
        let zone = la();
        let lines = metered_lines(&zone, Weekday::Monday, start, end, usd("1"), 3600);
        assert_eq!(lines.len(), 2);
        assert_eq!(lines.iter().map(|l| l.amount).sum::<Micros>(), usd("4"));
        let mut l = BudgetLedger::new(policy(Some("3"), None, None), zone);
        let fence = l.acquire("a", start, 86_400).unwrap();
        let mut req = prepaid("rent", "0");
        req.lines = lines;
        l.reserve(&req, &fence, start).unwrap();
        // Today's bucket holds 2 of 3; tomorrow's already holds 2 of 3.
        assert_eq!(l.status(start).periods[0].reserved, usd("2"));
        assert_eq!(l.status(end).periods[0].reserved, usd("2"));
        // A second identical rental would put 4 in each day: refused whole.
        let mut again = prepaid("rent-2", "0");
        again.lines = metered_lines(&la(), Weekday::Monday, start, end, usd("1"), 3600);
        assert_eq!(
            l.reserve(&again, &fence, start).unwrap_err().code(),
            "budget_daily_exhausted"
        );
        assert_eq!(l.reserved_total(), usd("4"));
        // A late invoice for the first day posts into the first day, not "now".
        let much_later = utc(2026, 12, 27, 20, 0);
        l.post("rent", "inv-1", usd("2"), None, much_later).unwrap();
        assert_eq!(l.status(much_later).periods[0].posted, 0);
        assert_eq!(l.status(start).periods[0].key, "daily:2026-12-27");
        let day_one: Micros = l
            .posted_entries()
            .iter()
            .filter(|e| e.at_utc < utc(2026, 12, 24, 8, 0))
            .map(|e| e.amount)
            .sum();
        assert_eq!(day_one, usd("2"));
    }

    #[test]
    fn collateral_is_capped_apart_from_spend() {
        let now = utc(2026, 12, 23, 20, 0);
        let mut p = policy(Some("25"), None, None);
        p.max_locked_collateral = usd("5");
        let mut l = BudgetLedger::new(p, la());
        let fence = l.acquire("a", now, 3600).unwrap();
        let mut bid = prepaid("bid-1", "1");
        bid.collateral = usd("4");
        l.reserve(&bid, &fence, now).unwrap();
        let mut bid2 = prepaid("bid-2", "1");
        bid2.collateral = usd("2");
        assert_eq!(
            l.reserve(&bid2, &fence, now).unwrap_err().code(),
            "collateral_cap_exhausted"
        );
        assert_eq!(l.status(now).locked_collateral, usd("4"));
        // Spend budget was not touched by the collateral.
        assert_eq!(l.status(now).remaining_authority, Some(usd("24")));
        l.release(
            "bid-1",
            ReleaseEvidence::ConfirmedCancelled,
            &fence,
            now + 1,
        )
        .unwrap();
        assert_eq!(l.status(now + 1).locked_collateral, 0);
        assert!(l.reserve(&bid2, &fence, now + 2).is_ok());
    }

    #[test]
    fn a_restart_keeps_holds_posted_spend_and_the_clock() {
        let now = utc(2026, 12, 23, 20, 0);
        let mut l = BudgetLedger::new(policy(Some("25"), Some("100"), Some("300")), la());
        let fence = l.acquire("a", now, 3600).unwrap();
        l.reserve(&prepaid("op-1", "10"), &fence, now).unwrap();
        l.post("op-1", "c1", usd("3"), None, now + 1).unwrap();
        l.mark_uncertain("op-1", now + 2).unwrap();
        let json = l.to_json();
        let mut back = BudgetLedger::restore(&json, &|name| {
            Zone::builtin(name).ok_or(TzError::UnknownZone(name.to_string()))
        })
        .unwrap();
        assert_eq!(back.status(now + 3), l.status(now + 3));
        assert_eq!(back.hold("op-1").unwrap().state, HoldState::Uncertain);
        assert_eq!(
            back.reserve(&prepaid("op-2", "15.01"), &fence, now + 3)
                .unwrap_err()
                .code(),
            "budget_daily_exhausted"
        );
        assert!(
            back.reserve(&prepaid("op-2", "15"), &fence, now + 3)
                .is_ok()
        );
        // An unknown zone on restore keeps history and stops purchases.
        let dead =
            BudgetLedger::restore(&json, &|name| Err(TzError::UnknownZone(name.to_string())))
                .unwrap();
        assert!(!dead.status(now).purchases_enabled);
        assert_eq!(dead.posted_total(), usd("3"));
        assert!(BudgetLedger::restore("not json", &|n| Zone::load(n)).is_err());
    }

    /// PRD section 8.1: at least 35 simulated days, each cap alone and all
    /// together, across a month and a year boundary, a leap day and both
    /// clock changes, with mid-period edits and restarts; zero overspend in
    /// every bucket.
    #[test]
    fn thirty_five_days_and_more_never_overspend_any_bucket() {
        struct Case {
            name: &'static str,
            daily: Option<&'static str>,
            weekly: Option<&'static str>,
            monthly: Option<&'static str>,
            start: i64,
            days: i64,
        }
        let cases = [
            Case {
                name: "daily only",
                daily: Some("25"),
                weekly: None,
                monthly: None,
                start: utc(2026, 12, 10, 8, 0),
                days: 40,
            },
            Case {
                name: "weekly only",
                daily: None,
                weekly: Some("100"),
                monthly: None,
                start: utc(2026, 12, 10, 8, 0),
                days: 40,
            },
            Case {
                name: "monthly only",
                daily: None,
                weekly: None,
                monthly: Some("300"),
                start: utc(2026, 12, 10, 8, 0),
                days: 40,
            },
            Case {
                name: "combined over new year",
                daily: Some("25"),
                weekly: Some("100"),
                monthly: Some("300"),
                start: utc(2026, 12, 10, 8, 0),
                days: 40,
            },
            Case {
                name: "combined over the leap day and spring forward",
                daily: Some("25"),
                weekly: Some("100"),
                monthly: Some("300"),
                start: utc(2028, 2, 15, 8, 0),
                days: 36,
            },
            Case {
                name: "combined over fall back",
                daily: Some("25"),
                weekly: Some("100"),
                monthly: Some("300"),
                start: utc(2027, 10, 20, 7, 0),
                days: 36,
            },
        ];
        for c in cases {
            let zone = la();
            let mut l = BudgetLedger::new(policy(c.daily, c.weekly, c.monthly), zone.clone());
            let mut fence = l.acquire("sim", c.start, 7200).unwrap();
            let mut granted: Micros = 0;
            let mut lowered = false;
            let mut step: u64 = 0;
            let mut t = c.start;
            let end = c.start + c.days * 86_400;
            // A small deterministic generator: amounts and outcomes vary, runs repeat.
            let mut x: u64 = 0x9E37_79B9_7F4A_7C15;
            let mut next = move || {
                x ^= x << 13;
                x ^= x >> 7;
                x ^= x << 17;
                x
            };
            while t < end {
                step += 1;
                fence = l.acquire("sim", t, 7200).unwrap();
                let amount = 500_000 + next() % 9_000_000;
                let op = format!("{}-{step}", c.name);
                let req = ReserveRequest {
                    op_id: op.clone(),
                    trade_id: op.clone(),
                    route: "vast->c0mpute".to_string(),
                    node: format!("node-{}", next() % 3),
                    lines: vec![ChargeLine {
                        at_utc: t,
                        amount,
                        kind: ChargeKind::Prepaid,
                    }],
                    collateral: 0,
                    available_cash: Some(usd("1000000")),
                };
                if l.reserve(&req, &fence, t).is_ok() {
                    granted += amount;
                    match next() % 4 {
                        0 => {
                            l.release(&op, ReleaseEvidence::ConfirmedNotCreated, &fence, t + 60)
                                .unwrap();
                        }
                        1 => {
                            l.mark_uncertain(&op, t + 60).unwrap();
                        }
                        2 => {
                            l.post(
                                &op,
                                &format!("c-{op}"),
                                amount / 2,
                                Some(ReleaseEvidence::ConfirmedFinal),
                                t + 600,
                            )
                            .unwrap();
                        }
                        _ => {
                            l.post(
                                &op,
                                &format!("c-{op}"),
                                amount,
                                Some(ReleaseEvidence::ConfirmedFinal),
                                t + 600,
                            )
                            .unwrap();
                        }
                    }
                }
                // While the operator's temporary lower cap is in force, earlier
                // days are over it by definition; otherwise nothing may be.
                if !lowered {
                    assert!(
                        l.over_cap().is_empty(),
                        "{}: over cap at step {step}: {:?}",
                        c.name,
                        l.over_cap()
                    );
                }
                // Restart every 97 steps: nothing may be forgotten.
                if step % 97 == 0 {
                    let json = l.to_json();
                    l = BudgetLedger::restore(&json, &|n| {
                        Zone::builtin(n).ok_or(TzError::UnknownZone(n.to_string()))
                    })
                    .unwrap();
                }
                // A mid-period edit down and back up, by the operator.
                if step % 211 == 0 {
                    let mut low = policy(c.daily, c.weekly, c.monthly);
                    low.daily = low.daily.map(|d| d / 2);
                    l.set_policy(low, zone.clone(), PolicyAuthor::Operator, t)
                        .unwrap();
                    lowered = c.daily.is_some();
                }
                if step % 211 == 30 {
                    l.set_policy(
                        policy(c.daily, c.weekly, c.monthly),
                        zone.clone(),
                        PolicyAuthor::Operator,
                        t,
                    )
                    .unwrap();
                    lowered = false;
                    assert!(
                        l.over_cap().is_empty(),
                        "{}: raising a cap back must not expose old spend as over",
                        c.name
                    );
                }
                t += 1800 + (next() % 5400) as i64;
            }
            assert!(granted > 0, "{}: the simulation bought nothing", c.name);
            // Every posted dollar sits in a bucket that is within its cap.
            assert!(l.over_cap().is_empty(), "{}: {:?}", c.name, l.over_cap());
            let _ = fence;
        }
    }
}
