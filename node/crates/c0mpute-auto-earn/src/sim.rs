//! A deterministic simulator: in-memory marketplaces that implement the real
//! adapter contract, with the faults a month away from the keyboard will
//! meet (outage, rate limiting, a lost acknowledgment, a late award, a
//! teardown that fails, expired credentials, a duplicated payout, a
//! reversal).
//!
//! The broker under test is the production broker; only the far side of the
//! adapter boundary is simulated. Nothing here opens a socket or runs a
//! program, and every run with the same inputs produces the same journal.
//! It backs the acceptance tests and `c0mpute markets simulate`.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex, MutexGuard};

use serde::{Deserialize, Serialize};

use crate::adapter::{
    AdapterError, Call, CapabilityMatrix, Ctx, Enrollment, ExternalReceipt, ExternalReceiptKind,
    Health, Intent, MarketAdapter, MarketSide, MatrixBuilder, Obligation, ObligationKind,
    Operation, Probe, Published, Quote, QuoteRequest, Reconciled, Reply, Transport, TransportError,
    Withdrawn, require_bounded,
};
use crate::broker::{
    Broker, BrokerSettings, BrokerState, BuyerPayments, Destination, NativeView, TickInput,
};
use crate::budget::{BudgetAuthority, BudgetLedger, BudgetStatus, SharedLedger};
use crate::config::AutoEarnConfig;
use crate::money::{BPS, Micros, bps_floor, format_signed, format_usd};
use crate::resource::{ResourceKind, ResourceSpec};
use crate::routes::{Qualification, RouteKey, RouteStatus, all_routes, assess};
use crate::trade::Demand;
use crate::tz::Zone;
use crate::venue::Venue;

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    match m.lock() {
        Ok(g) => g,
        Err(poisoned) => poisoned.into_inner(),
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SimListing {
    pub reference: String,
    pub resource: String,
    pub ask: Option<Micros>,
    pub end_at: i64,
    pub op_id: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SimAward {
    pub reference: String,
    pub resource: String,
    pub rate: Micros,
    pub started_at: i64,
    pub op_id: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SimRental {
    pub reference: String,
    pub op_id: String,
    pub quote_id: String,
    pub max_total: Micros,
    pub started_at: i64,
    pub end_at: i64,
    pub torn_down: bool,
}

/// One simulated marketplace. The harness reaches in between passes to move
/// prices, award offers and inject faults.
#[derive(Clone, Debug)]
pub struct SimState {
    pub venue: Venue,
    pub enrollment: Enrollment,
    pub supply_supported: bool,
    pub demand_supported: bool,
    /// The comparable price a supplier sees for its hardware.
    pub peer_ask: Option<Micros>,
    pub fixed_reward: bool,
    pub asset: String,
    /// When set, supply quotes carry this observation time (stale data).
    pub quote_frozen_at: Option<i64>,
    pub listings: BTreeMap<String, SimListing>,
    pub awards: BTreeMap<String, SimAward>,
    /// Supplier offers we could rent.
    pub asks: Vec<Quote>,
    pub rentals: BTreeMap<String, SimRental>,
    pub receipts_supply: Vec<ExternalReceipt>,
    pub receipts_demand: Vec<ExternalReceipt>,
    /// Share of the reserved worst case the supplier finally bills.
    pub bill_bps: u64,
    pub outage: bool,
    pub rate_limited: Option<u64>,
    pub auth_expired: bool,
    /// The next write is applied but its answer is lost.
    pub lose_next_ack: bool,
    /// A withdrawal finds the offer already awarded.
    pub late_award_on_withdraw: bool,
    pub withdraw_unconfirmed: bool,
    pub teardown_fails: bool,
    pub publish_unverified: bool,
    /// The next write times out before it is applied (nothing is created).
    pub drop_next_write: bool,
    pub writes: u64,
    pub reads: u64,
    seq: u64,
}

impl SimState {
    pub fn new(venue: Venue) -> Self {
        SimState {
            venue,
            enrollment: Enrollment::Approved,
            supply_supported: true,
            demand_supported: true,
            peer_ask: None,
            fixed_reward: false,
            asset: "USD".to_string(),
            quote_frozen_at: None,
            listings: BTreeMap::new(),
            awards: BTreeMap::new(),
            asks: Vec::new(),
            rentals: BTreeMap::new(),
            receipts_supply: Vec::new(),
            receipts_demand: Vec::new(),
            bill_bps: BPS,
            outage: false,
            rate_limited: None,
            auth_expired: false,
            lose_next_ack: false,
            late_award_on_withdraw: false,
            withdraw_unconfirmed: false,
            teardown_fails: false,
            publish_unverified: false,
            drop_next_write: false,
            writes: 0,
            reads: 0,
            seq: 0,
        }
    }

    fn next(&mut self, prefix: &str) -> String {
        self.seq += 1;
        format!("{}-{prefix}{}", self.venue, self.seq)
    }

    /// An outside buyer takes the open offer on `resource`.
    pub fn award(&mut self, resource: &str, now: i64) -> Option<String> {
        let reference = self
            .listings
            .values()
            .find(|l| l.resource == resource)
            .map(|l| l.reference.clone())?;
        let l = self.listings.remove(&reference)?;
        self.awards.insert(
            reference.clone(),
            SimAward {
                reference: reference.clone(),
                resource: l.resource,
                rate: l.ask.or(self.peer_ask).unwrap_or(0),
                started_at: now,
                op_id: l.op_id,
            },
        );
        Some(reference)
    }

    /// The outside buyer's job on `resource` ends; the venue records what it
    /// owes for the hours worked.
    pub fn finish(
        &mut self,
        resource: &str,
        now: i64,
        settled: bool,
        payout: Option<&str>,
    ) -> Option<String> {
        let reference = self
            .awards
            .values()
            .find(|a| a.resource == resource)
            .map(|a| a.reference.clone())?;
        let a = self.awards.remove(&reference)?;
        let secs = (now - a.started_at).max(0) as u64;
        let usd = (a.rate as u128 * secs as u128 / 3600) as u64;
        let id = format!("earn-{reference}");
        self.receipts_supply.push(ExternalReceipt {
            id: id.clone(),
            venue: self.venue,
            kind: ExternalReceiptKind::Earning,
            reference,
            asset: self.asset.clone(),
            amount_raw: format_usd(usd),
            usd: Some(usd),
            converted_at: Some(now),
            at: now,
            billable_secs: secs,
            settled,
            payout_ref: payout.map(|p| p.to_string()),
        });
        Some(id)
    }

    /// The venue sends one aggregated transfer.
    pub fn pay_out(&mut self, payout_id: &str, usd: Micros, now: i64) {
        self.receipts_supply.push(ExternalReceipt {
            id: payout_id.to_string(),
            venue: self.venue,
            kind: ExternalReceiptKind::Payout,
            reference: payout_id.to_string(),
            asset: "USD".to_string(),
            amount_raw: format_usd(usd),
            usd: Some(usd),
            converted_at: Some(now),
            at: now,
            billable_secs: 0,
            settled: true,
            payout_ref: None,
        });
    }

    pub fn reverse(&mut self, earning_id: &str, now: i64) {
        self.receipts_supply.push(ExternalReceipt {
            id: format!("rev-{earning_id}"),
            venue: self.venue,
            kind: ExternalReceiptKind::Reversal,
            reference: earning_id.to_string(),
            asset: "USD".to_string(),
            amount_raw: String::new(),
            usd: None,
            converted_at: None,
            at: now,
            billable_secs: 0,
            settled: true,
            payout_ref: None,
        });
    }

    /// A charge that arrives after the rental was torn down (a volume that
    /// kept billing, an IP, a late invoice).
    pub fn late_charge(&mut self, rental_reference: &str, id: &str, usd: Micros, now: i64) {
        self.receipts_demand
            .push(charge(self.venue, id, rental_reference, usd, now));
    }

    pub fn open_rentals(&self) -> usize {
        self.rentals.values().filter(|r| !r.torn_down).count()
    }
}

fn charge(venue: Venue, id: &str, reference: &str, usd: Micros, now: i64) -> ExternalReceipt {
    ExternalReceipt {
        id: id.to_string(),
        venue,
        kind: ExternalReceiptKind::Charge,
        reference: reference.to_string(),
        asset: "USD".to_string(),
        amount_raw: format_usd(usd),
        usd: Some(usd),
        converted_at: Some(now),
        at: now,
        billable_secs: 0,
        settled: true,
        payout_ref: None,
    }
}

#[derive(Clone)]
pub struct SimVenue(pub Arc<Mutex<SimState>>);

impl SimVenue {
    pub fn new(venue: Venue) -> Self {
        SimVenue(Arc::new(Mutex::new(SimState::new(venue))))
    }

    fn fault(&self) -> Result<(), AdapterError> {
        let mut s = lock(&self.0);
        s.reads += 1;
        if s.outage {
            return Err(TransportError::Unreachable {
                detail: "simulated outage".to_string(),
            }
            .into());
        }
        if let Some(retry) = s.rate_limited {
            return Err(TransportError::RateLimited {
                retry_after_secs: Some(retry),
            }
            .into());
        }
        if s.auth_expired {
            return Err(TransportError::Auth {
                detail: "simulated expired credentials".to_string(),
            }
            .into());
        }
        Ok(())
    }

    fn unsupported<T>(&self, operation: Operation, side: MarketSide) -> Result<T, AdapterError> {
        let venue = lock(&self.0).venue;
        Err(AdapterError::Unsupported {
            venue,
            operation,
            side,
            reason: "this side of the simulated market is switched off".to_string(),
        })
    }

    fn supported(&self, side: MarketSide) -> bool {
        let s = lock(&self.0);
        match side {
            MarketSide::Supply => s.supply_supported,
            MarketSide::Demand => s.demand_supported,
        }
    }

    /// Every simulated write goes through the context, so a read-only
    /// context or a shadow guard stops it exactly as it would a real one.
    fn write(&self, cx: &mut Ctx<'_>, op_id: &str, what: &str) -> Result<(), AdapterError> {
        self.fault()?;
        let venue = lock(&self.0).venue;
        cx.call(&Call::http(venue, "POST", &format!("sim://{venue}/{what}"), None).writing(op_id))?;
        let mut s = lock(&self.0);
        if s.drop_next_write {
            s.drop_next_write = false;
            return Err(TransportError::Timeout.into());
        }
        s.writes += 1;
        Ok(())
    }

    /// Apply the "answer lost" fault after the state change was made.
    fn ack(&self) -> Result<(), AdapterError> {
        let mut s = lock(&self.0);
        if s.lose_next_ack {
            s.lose_next_ack = false;
            return Err(TransportError::Timeout.into());
        }
        Ok(())
    }
}

impl MarketAdapter for SimVenue {
    fn venue(&self) -> Venue {
        lock(&self.0).venue
    }

    fn capabilities(&self, qualified: bool) -> CapabilityMatrix {
        let s = lock(&self.0);
        let mut b = MatrixBuilder::new(s.venue, "simulated", qualified);
        for (side, on) in [
            (MarketSide::Supply, s.supply_supported),
            (MarketSide::Demand, s.demand_supported),
        ] {
            if !on {
                b = b.block_rest(side, "switched off in this simulation");
                continue;
            }
            for op in Operation::ALL {
                b = if op.writes() {
                    b.write(side, op, "simulated")
                } else {
                    b.observe(side, op, "simulated")
                };
            }
        }
        b.build()
    }

    fn probe(&mut self, _cx: &mut Ctx<'_>) -> Result<Probe, AdapterError> {
        self.fault()?;
        let s = lock(&self.0);
        let pending = s.enrollment != Enrollment::Approved;
        Ok(Probe {
            venue: s.venue,
            installed: true,
            version: Some("simulated".to_string()),
            version_supported: true,
            enrollment: s.enrollment,
            account: Some("sim-account".to_string()),
            eligible: !pending,
            blockers: if pending {
                vec!["enrollment is not approved".to_string()]
            } else {
                Vec::new()
            },
            notes: Vec::new(),
        })
    }

    fn health(&mut self, _cx: &mut Ctx<'_>) -> Result<Health, AdapterError> {
        self.fault()?;
        Ok(Health {
            ok: true,
            detail: String::new(),
        })
    }

    fn quote(&mut self, cx: &mut Ctx<'_>, req: &QuoteRequest) -> Result<Vec<Quote>, AdapterError> {
        if !self.supported(req.side) {
            return self.unsupported(Operation::Quote, req.side);
        }
        self.fault()?;
        let s = lock(&self.0);
        let now = cx.now;
        match req.side {
            MarketSide::Supply => Ok(s
                .peer_ask
                .map(|p| Quote {
                    venue: s.venue,
                    side: MarketSide::Supply,
                    external_id: format!("{}-peer", s.venue),
                    price_per_hour: p,
                    setup: 0,
                    storage_per_hour: 0,
                    egress_per_gb: 0,
                    billing_increment_secs: 1,
                    hard_end_at: None,
                    expires_at: now + 600,
                    observed_at: s.quote_frozen_at.unwrap_or(now),
                    interruptible: false,
                    fixed_reward: s.fixed_reward,
                    region: String::new(),
                    summary: "comparable".to_string(),
                    raw_price: format_usd(p),
                    asset: s.asset.clone(),
                })
                .into_iter()
                .collect()),
            MarketSide::Demand => Ok(s
                .asks
                .iter()
                .filter(|q| now < q.expires_at)
                .cloned()
                .map(|mut q| {
                    q.observed_at = now;
                    q
                })
                .collect()),
        }
    }

    fn plan(&self, intent: &Intent) -> Result<Vec<Call>, AdapterError> {
        if !self.supported(intent.side) {
            return self.unsupported(Operation::Plan, intent.side);
        }
        let venue = lock(&self.0).venue;
        let what = if intent.side == MarketSide::Supply {
            "listings"
        } else {
            "rentals"
        };
        Ok(vec![
            Call::http(venue, "POST", &format!("sim://{venue}/{what}"), None)
                .writing(&intent.op_id),
        ])
    }

    fn publish(&mut self, cx: &mut Ctx<'_>, intent: &Intent) -> Result<Published, AdapterError> {
        if !self.supported(intent.side) {
            return self.unsupported(Operation::Publish, intent.side);
        }
        require_bounded(intent, cx.now, 24 * 31)?;
        match intent.side {
            MarketSide::Supply => {
                self.write(cx, &intent.op_id, "listings")?;
                let (reference, verified) = {
                    let mut s = lock(&self.0);
                    let reference = s.next("L");
                    s.listings.insert(
                        reference.clone(),
                        SimListing {
                            reference: reference.clone(),
                            resource: intent.resource_id.clone(),
                            ask: intent.ask_per_hour,
                            end_at: intent.end_at,
                            op_id: intent.op_id.clone(),
                        },
                    );
                    (reference, !s.publish_unverified)
                };
                self.ack()?;
                Ok(Published {
                    reference,
                    verified,
                    ask_per_hour: intent.ask_per_hour,
                    note: String::new(),
                })
            }
            MarketSide::Demand => {
                let known = {
                    let s = lock(&self.0);
                    let id = intent.external_id.clone().unwrap_or_default();
                    s.asks
                        .iter()
                        .any(|q| q.external_id == id && cx.now < q.expires_at)
                };
                if !known {
                    return Err(AdapterError::Refused {
                        status: 404,
                        detail: "the offer is gone".to_string(),
                    });
                }
                self.write(cx, &intent.op_id, "rentals")?;
                let reference = {
                    let mut s = lock(&self.0);
                    let reference = s.next("R");
                    s.rentals.insert(
                        reference.clone(),
                        SimRental {
                            reference: reference.clone(),
                            op_id: intent.op_id.clone(),
                            quote_id: intent.external_id.clone().unwrap_or_default(),
                            max_total: intent.max_total,
                            started_at: cx.now,
                            end_at: intent.end_at,
                            torn_down: false,
                        },
                    );
                    reference
                };
                self.ack()?;
                Ok(Published {
                    reference,
                    verified: true,
                    ask_per_hour: intent.ask_per_hour,
                    note: String::new(),
                })
            }
        }
    }

    fn amend(
        &mut self,
        cx: &mut Ctx<'_>,
        reference: &str,
        intent: &Intent,
    ) -> Result<Published, AdapterError> {
        if !self.supported(intent.side) {
            return self.unsupported(Operation::Amend, intent.side);
        }
        self.write(cx, &intent.op_id, "listings/amend")?;
        let verified = {
            let mut s = lock(&self.0);
            let verified = !s.publish_unverified;
            match s.listings.get_mut(reference) {
                Some(l) => l.ask = intent.ask_per_hour,
                None => {
                    return Err(AdapterError::Refused {
                        status: 404,
                        detail: "no such listing".to_string(),
                    });
                }
            }
            verified
        };
        self.ack()?;
        Ok(Published {
            reference: reference.to_string(),
            verified,
            ask_per_hour: intent.ask_per_hour,
            note: String::new(),
        })
    }

    fn withdraw(
        &mut self,
        cx: &mut Ctx<'_>,
        side: MarketSide,
        reference: &str,
        op_id: &str,
    ) -> Result<Withdrawn, AdapterError> {
        if !self.supported(side) {
            return self.unsupported(Operation::Withdraw, side);
        }
        match side {
            MarketSide::Supply => {
                self.write(cx, op_id, "listings/withdraw")?;
                let mut s = lock(&self.0);
                if s.awards.contains_key(reference) {
                    return Ok(Withdrawn {
                        confirmed: false,
                        late_award: Some(reference.to_string()),
                    });
                }
                if s.late_award_on_withdraw {
                    s.late_award_on_withdraw = false;
                    if let Some(l) = s.listings.remove(reference) {
                        let rate = l.ask.unwrap_or(0);
                        s.awards.insert(
                            reference.to_string(),
                            SimAward {
                                reference: reference.to_string(),
                                resource: l.resource,
                                rate,
                                started_at: cx.now,
                                op_id: l.op_id,
                            },
                        );
                        return Ok(Withdrawn {
                            confirmed: false,
                            late_award: Some(reference.to_string()),
                        });
                    }
                }
                if s.withdraw_unconfirmed {
                    return Ok(Withdrawn {
                        confirmed: false,
                        late_award: None,
                    });
                }
                s.listings.remove(reference);
                Ok(Withdrawn {
                    confirmed: true,
                    late_award: None,
                })
            }
            MarketSide::Demand => {
                if lock(&self.0).teardown_fails {
                    return Err(TransportError::Unreachable {
                        detail: "simulated outage during shutdown".to_string(),
                    }
                    .into());
                }
                self.write(cx, op_id, "rentals/destroy")?;
                let mut s = lock(&self.0);
                let venue = s.venue;
                let bill_bps = s.bill_bps;
                let billed = match s.rentals.get_mut(reference) {
                    Some(r) if !r.torn_down => {
                        r.torn_down = true;
                        Some((
                            format!("charge-{}", r.reference),
                            bps_floor(r.max_total, bill_bps),
                        ))
                    }
                    Some(_) => None,
                    None => {
                        return Err(AdapterError::Refused {
                            status: 404,
                            detail: "no such rental".to_string(),
                        });
                    }
                };
                if let Some((id, usd)) = billed {
                    s.receipts_demand
                        .push(charge(venue, &id, reference, usd, cx.now));
                }
                Ok(Withdrawn {
                    confirmed: true,
                    late_award: None,
                })
            }
        }
    }

    fn obligations(
        &mut self,
        _cx: &mut Ctx<'_>,
        side: MarketSide,
    ) -> Result<Vec<Obligation>, AdapterError> {
        if !self.supported(side) {
            return self.unsupported(Operation::Obligations, side);
        }
        self.fault()?;
        let s = lock(&self.0);
        let mut out = Vec::new();
        match side {
            MarketSide::Supply => {
                for l in s.listings.values() {
                    out.push(Obligation {
                        reference: l.reference.clone(),
                        kind: ObligationKind::Offer,
                        side,
                        external_id: Some(l.resource.clone()),
                        binding: false,
                        started_at: None,
                        ends_at: Some(l.end_at),
                        rate_per_hour: l.ask,
                        owner_op: Some(l.op_id.clone()),
                        detail: String::new(),
                    });
                }
                for a in s.awards.values() {
                    out.push(Obligation {
                        reference: a.reference.clone(),
                        kind: ObligationKind::Rental,
                        side,
                        external_id: Some(a.resource.clone()),
                        binding: true,
                        started_at: Some(a.started_at),
                        ends_at: None,
                        rate_per_hour: Some(a.rate),
                        owner_op: Some(a.op_id.clone()),
                        detail: String::new(),
                    });
                }
            }
            MarketSide::Demand => {
                for r in s.rentals.values().filter(|r| !r.torn_down) {
                    out.push(Obligation {
                        reference: r.reference.clone(),
                        kind: ObligationKind::Rental,
                        side,
                        external_id: Some(r.quote_id.clone()),
                        binding: true,
                        started_at: Some(r.started_at),
                        ends_at: Some(r.end_at),
                        rate_per_hour: None,
                        // A rental with no label was not created by Auto Earn.
                        owner_op: if r.op_id.is_empty() {
                            None
                        } else {
                            Some(r.op_id.clone())
                        },
                        detail: "running".to_string(),
                    });
                }
            }
        }
        Ok(out)
    }

    fn receipts(
        &mut self,
        _cx: &mut Ctx<'_>,
        side: MarketSide,
        since: i64,
    ) -> Result<Vec<ExternalReceipt>, AdapterError> {
        if !self.supported(side) {
            return self.unsupported(Operation::Receipts, side);
        }
        self.fault()?;
        let s = lock(&self.0);
        let all = match side {
            MarketSide::Supply => &s.receipts_supply,
            MarketSide::Demand => &s.receipts_demand,
        };
        Ok(all.iter().filter(|r| r.at >= since).cloned().collect())
    }

    fn reconcile(
        &mut self,
        _cx: &mut Ctx<'_>,
        side: MarketSide,
        op_id: &str,
    ) -> Result<Reconciled, AdapterError> {
        if !self.supported(side) {
            return self.unsupported(Operation::Reconcile, side);
        }
        self.fault()?;
        let s = lock(&self.0);
        let reference = match side {
            MarketSide::Supply => s
                .listings
                .values()
                .find(|l| l.op_id == op_id)
                .map(|l| l.reference.clone())
                .or_else(|| {
                    s.awards
                        .values()
                        .find(|a| a.op_id == op_id)
                        .map(|a| a.reference.clone())
                }),
            MarketSide::Demand => s
                .rentals
                .values()
                .find(|r| r.op_id == op_id)
                .map(|r| r.reference.clone()),
        };
        Ok(Reconciled {
            exists: reference.is_some(),
            reference,
            state: String::new(),
        })
    }
}

/// The transport the simulated venues write through. It reaches nothing; it
/// only counts, so a test can prove how many writes left the broker.
#[derive(Clone, Default)]
pub struct SimTransport {
    pub calls: Arc<Mutex<Vec<Call>>>,
}

impl Transport for SimTransport {
    fn call(&mut self, call: &Call) -> Result<Reply, TransportError> {
        lock(&self.calls).push(call.clone());
        Ok(Reply::ok(""))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HoldStatus {
    Held,
    Charged,
    Released,
}

#[derive(Clone, Debug, Default)]
pub struct PaymentsState {
    pub holds: BTreeMap<String, (Micros, i64, Option<HoldStatus>)>,
    /// (idempotency key, hold, amount).
    pub charges: Vec<(String, String, Micros)>,
}

impl PaymentsState {
    pub fn status(&self, hold: &str) -> Option<HoldStatus> {
        self.holds.get(hold).and_then(|h| h.2)
    }

    /// Holds still open: money a buyer cannot use and nobody charged.
    pub fn stranded(&self) -> Vec<String> {
        self.holds
            .iter()
            .filter(|(_, h)| h.2 == Some(HoldStatus::Held))
            .map(|(k, _)| k.clone())
            .collect()
    }
}

/// The stand-in for c0mpute's checkout and payment holds.
#[derive(Clone, Default)]
pub struct SimPayments(pub Arc<Mutex<PaymentsState>>);

impl SimPayments {
    pub fn hold(&self, id: &str, amount: Micros, expires_at: i64) {
        lock(&self.0)
            .holds
            .insert(id.to_string(), (amount, expires_at, Some(HoldStatus::Held)));
    }
}

impl BuyerPayments for SimPayments {
    fn hold_is_valid(&self, hold_ref: &str, amount: Micros, now: i64) -> bool {
        match lock(&self.0).holds.get(hold_ref) {
            Some((held, expires, Some(HoldStatus::Held))) => *held >= amount && now < *expires,
            _ => false,
        }
    }

    fn charge(
        &mut self,
        hold_ref: &str,
        amount: Micros,
        idem_key: &str,
        _now: i64,
    ) -> Result<bool, String> {
        let mut s = lock(&self.0);
        if s.charges.iter().any(|c| c.0 == idem_key) {
            return Ok(false);
        }
        match s.holds.get_mut(hold_ref) {
            Some(h) if h.2 == Some(HoldStatus::Held) && h.0 >= amount => {
                h.2 = Some(HoldStatus::Charged);
            }
            _ => return Err(format!("hold {hold_ref} cannot be charged")),
        }
        s.charges
            .push((idem_key.to_string(), hold_ref.to_string(), amount));
        Ok(true)
    }

    fn release(&mut self, hold_ref: &str, _now: i64) {
        if let Some(h) = lock(&self.0).holds.get_mut(hold_ref) {
            if h.2 == Some(HoldStatus::Held) {
                h.2 = Some(HoldStatus::Released);
            }
        }
    }
}

#[derive(Clone, Debug, Default)]
pub struct DestinationState {
    pub refuse: BTreeSet<String>,
    pub bound: BTreeMap<String, String>,
    pub done: BTreeMap<String, bool>,
}

#[derive(Clone, Default)]
pub struct SimDestination(pub Arc<Mutex<DestinationState>>);

impl Destination for SimDestination {
    fn bind(&mut self, demand: &Demand, allocation_ref: &str, _now: i64) -> Result<String, String> {
        let mut s = lock(&self.0);
        if s.refuse.contains(&demand.id) {
            return Err("the destination refused the allocation".to_string());
        }
        if let Some(existing) = s.bound.get(&demand.id) {
            if existing != allocation_ref {
                return Err("the job is already bound to another allocation".to_string());
            }
        }
        if s.bound
            .iter()
            .any(|(job, alloc)| alloc == allocation_ref && job != &demand.id)
        {
            return Err("the allocation is already bound to another job".to_string());
        }
        s.bound
            .insert(demand.id.clone(), allocation_ref.to_string());
        Ok(format!("job:{}", demand.id))
    }

    fn delivered(&mut self, demand_id: &str, _now: i64) -> Option<bool> {
        lock(&self.0).done.get(demand_id).copied()
    }
}

/// One simulated node with its broker and every door it talks through.
pub struct Sim {
    pub broker: Broker,
    pub venues: BTreeMap<Venue, Arc<Mutex<SimState>>>,
    pub payments: SimPayments,
    pub destination: SimDestination,
    pub transport: SimTransport,
    pub ledger: SharedLedger,
    shadow: bool,
}

pub fn gpu(node: &str, id: &str) -> ResourceSpec {
    ResourceSpec {
        id: id.to_string(),
        node: node.to_string(),
        kind: ResourceKind::Gpu,
        gpu_uuid: Some(format!("GPU-{node}-{id}")),
        vram_mib: 24_576,
        cpu_milli: 0,
        ram_mib: 0,
        disk_gb: 0,
    }
}

/// Canary evidence, made up for a simulation. Never written to disk and
/// never accepted by a real node: it exists so a simulated broker can run in
/// live mode against simulated venues.
pub fn simulated_qualification(route: RouteKey) -> Qualification {
    Qualification {
        route,
        qualified_at: 0,
        observed_hours: 72,
        external_order_refs: vec!["simulated".to_string()],
        receipt_ids: vec!["simulated".to_string()],
        payout_ref: "simulated".to_string(),
        fee_reconciled: true,
        incremental_net_micros: 1,
        resource: "simulated".to_string(),
        released_and_verified: true,
    }
}

impl Sim {
    /// A node named `node` drawing on `ledger`, with all seven venues
    /// attached. `shadow` wraps every transport in the shadow guard.
    pub fn new(settings: BrokerSettings, ledger: SharedLedger, shadow: bool) -> Self {
        let payments = SimPayments::default();
        let destination = SimDestination::default();
        let transport = SimTransport::default();
        let mut broker = Broker::new(
            settings,
            BrokerState::default(),
            Box::new(ledger.clone()),
            Box::new(payments.clone()),
            Box::new(destination.clone()),
        );
        let mut venues = BTreeMap::new();
        for v in Venue::EXTERNAL {
            let sim = SimVenue::new(v);
            venues.insert(v, Arc::clone(&sim.0));
            if shadow {
                broker.add_venue(
                    Box::new(sim),
                    Box::new(crate::adapter::ShadowGuard::new(transport.clone())),
                );
            } else {
                broker.add_venue(Box::new(sim), Box::new(transport.clone()));
            }
        }
        Sim {
            broker,
            venues,
            payments,
            destination,
            transport,
            ledger,
            shadow,
        }
    }

    /// Kill the daemon and start a new one from what was persisted: the
    /// broker state goes through JSON, the outside world stays as it was.
    pub fn reboot(self) -> Result<Sim, String> {
        let json = serde_json::to_string(&self.broker.state).map_err(|e| e.to_string())?;
        let state: BrokerState = serde_json::from_str(&json).map_err(|e| e.to_string())?;
        let settings = self.broker.settings.clone();
        let mut broker = Broker::new(
            settings,
            state,
            Box::new(self.ledger.clone()),
            Box::new(self.payments.clone()),
            Box::new(self.destination.clone()),
        );
        for (_, arc) in self.venues.iter() {
            let sim = SimVenue(Arc::clone(arc));
            if self.shadow {
                broker.add_venue(
                    Box::new(sim),
                    Box::new(crate::adapter::ShadowGuard::new(self.transport.clone())),
                );
            } else {
                broker.add_venue(Box::new(sim), Box::new(self.transport.clone()));
            }
        }
        Ok(Sim {
            broker,
            venues: self.venues,
            payments: self.payments,
            destination: self.destination,
            transport: self.transport,
            ledger: self.ledger,
            shadow: self.shadow,
        })
    }

    pub fn venue(&self, v: Venue) -> MutexGuard<'_, SimState> {
        lock(&self.venues[&v])
    }

    pub fn tick(&mut self, input: &TickInput) -> crate::broker::TickReport {
        self.broker.tick(input)
    }

    /// Writes that reached the (simulated) outside world.
    pub fn external_writes(&self) -> usize {
        lock(&self.transport.calls)
            .iter()
            .filter(|c| c.write)
            .count()
    }

    pub fn budget_status(&self, now: i64) -> BudgetStatus {
        self.ledger.status(now)
    }
}

/// Settings for a simulated node: the operator's config, plus simulated
/// qualification for every approved route that is at least a candidate.
pub fn sim_settings(cfg: &AutoEarnConfig, node: &str, assume_qualified: bool) -> BrokerSettings {
    let mut s = BrokerSettings::from_config(cfg, node, "sim-operator");
    s.zone = Zone::builtin(&cfg.budget.timezone).unwrap_or_else(Zone::utc);
    if assume_qualified {
        for r in s.routes.approved.clone() {
            if assess(r, true).status == RouteStatus::Qualified {
                s.qualifications.insert(r, simulated_qualification(r));
            }
        }
        s.routes.acknowledged = Venue::EXTERNAL.to_vec();
    }
    s
}

// ---- the standard replay ---------------------------------------------------

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct RouteResult {
    pub route: String,
    pub status: String,
    pub reasons: Vec<String>,
    pub realized_net: i64,
    pub platform_fee: i64,
    pub entries: u64,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SimReport {
    pub hours: u64,
    pub start_utc: i64,
    pub mode: String,
    pub passes: u64,
    pub decisions: u64,
    pub trades_closed: u64,
    pub trades_unwound: u64,
    pub trades_open: u64,
    pub no_fills: u64,
    pub native_jobs_assigned: u64,
    pub native_jobs_deferred: u64,
    pub external_writes: u64,
    pub realized_net: i64,
    pub platform_fees: i64,
    pub native_only_net: i64,
    pub incremental_net: i64,
    pub spend_posted: Micros,
    pub spend_reserved: Micros,
    pub over_cap_buckets: u64,
    pub double_allocations: u64,
    pub duplicate_buyer_charges: u64,
    pub stranded_holds: u64,
    pub leaked_rentals: u64,
    pub alerts: Vec<String>,
    pub routes: Vec<RouteResult>,
    pub budget: Option<BudgetStatus>,
    pub journal_len: u64,
    /// A digest of the whole journal: two runs with the same inputs match.
    pub journal_digest: String,
}

impl SimReport {
    /// The invariants every replay must end with.
    pub fn violations(&self) -> Vec<String> {
        let mut v = Vec::new();
        if self.over_cap_buckets > 0 {
            v.push(format!("{} budget buckets over cap", self.over_cap_buckets));
        }
        if self.double_allocations > 0 {
            v.push(format!("{} double allocations", self.double_allocations));
        }
        if self.duplicate_buyer_charges > 0 {
            v.push(format!(
                "{} duplicate buyer charges",
                self.duplicate_buyer_charges
            ));
        }
        if self.leaked_rentals > 0 {
            v.push(format!("{} rentals left running", self.leaked_rentals));
        }
        if self.mode == "shadow" && self.external_writes > 0 {
            v.push(format!(
                "{} external writes in shadow mode",
                self.external_writes
            ));
        }
        v
    }

    pub fn render(&self) -> String {
        let mut out = String::new();
        out.push_str(&format!(
            "simulated {} hours in {} mode: {} passes, {} decisions\n",
            self.hours, self.mode, self.passes, self.decisions
        ));
        out.push_str(&format!(
            "trades: {} closed, {} unwound, {} open, {} no fill; native jobs: {} assigned, {} deferred\n",
            self.trades_closed, self.trades_unwound, self.trades_open, self.no_fills, self.native_jobs_assigned, self.native_jobs_deferred
        ));
        out.push_str(&format!(
            "realized operator net {} (native-only replay {}, incremental {}); platform fees {}\n",
            format_signed(self.realized_net),
            format_signed(self.native_only_net),
            format_signed(self.incremental_net),
            format_signed(self.platform_fees)
        ));
        out.push_str(&format!(
            "supplier spend posted {}, still reserved {}\n",
            format_usd(self.spend_posted),
            format_usd(self.spend_reserved)
        ));
        out.push_str(&format!(
            "external writes: {} (simulated venues only)\n",
            self.external_writes
        ));
        for r in &self.routes {
            if r.entries > 0 || r.status != "blocked" {
                out.push_str(&format!(
                    "  {:<20} {:<10} net {:>10}  fee {:>8}  {}\n",
                    r.route,
                    r.status,
                    format_signed(r.realized_net),
                    format_signed(r.platform_fee),
                    r.reasons.join(",")
                ));
            }
        }
        let v = self.violations();
        if v.is_empty() {
            out.push_str("invariants: no overspend, no double allocation, no duplicate charge, no leaked rental\n");
        } else {
            out.push_str(&format!("INVARIANT VIOLATIONS: {}\n", v.join("; ")));
        }
        out.push_str(&format!(
            "journal: {} events, digest {}\n",
            self.journal_len, self.journal_digest
        ));
        out
    }
}

struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }

    fn below(&mut self, n: u64) -> u64 {
        self.next() % n.max(1)
    }
}

fn fnv(bytes: &[u8], mut h: u64) -> u64 {
    for b in bytes {
        h ^= *b as u64;
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    h
}

fn import_ask(venue: Venue, id: &str, per_hour: Micros, now: i64) -> Quote {
    Quote {
        venue,
        side: MarketSide::Demand,
        external_id: id.to_string(),
        price_per_hour: per_hour,
        setup: 50_000,
        storage_per_hour: 0,
        egress_per_gb: 0,
        billing_increment_secs: 3600,
        hard_end_at: Some(now + 72 * 3600),
        expires_at: now + 3600,
        observed_at: now,
        interruptible: false,
        fixed_reward: false,
        region: String::new(),
        summary: "1x 24 GB".to_string(),
        raw_price: format_usd(per_hour),
        asset: "USD".to_string(),
    }
}

/// The reproducible replay behind `c0mpute markets simulate`: one node with
/// two GPUs, the operator's own config, a made-up month of prices, native
/// jobs, buyer demand and provider faults. With `assume_qualified` the
/// operator's approved candidate routes run live against the simulated
/// venues; without it the run is the shadow mode a real node starts in.
///
/// The amounts are test data. Nothing here authorizes spending.
pub fn run_standard(
    cfg: &AutoEarnConfig,
    hours: u64,
    start_utc: i64,
    assume_qualified: bool,
) -> SimReport {
    let node = "sim-node";
    let mut cfg = cfg.clone();
    cfg.enabled = true;
    if cfg.resources.is_empty() {
        for id in ["gpu:0", "gpu:1"] {
            cfg.resources.push(crate::config::ResourceConsent {
                id: id.to_string(),
                markets: cfg.markets.clone(),
                ..Default::default()
            });
        }
    }
    if cfg.costs.model().is_err() {
        // A simulation needs some cost inputs; these are stated as test data.
        cfg.costs = crate::config::CostsConfig {
            power_usd_per_kwh: Some("0.30".to_string()),
            tariff: vec![crate::config::TariffWindow {
                from_hour: 16,
                to_hour: 21,
                usd_per_kwh: "0.55".to_string(),
            }],
            idle_watts: Some(50),
            load_watts: Some(350),
            bandwidth_usd_per_gb: Some("0".to_string()),
            wear_usd_per_hour: Some("0.01".to_string()),
            rental_usd_per_hour: None,
            rental_includes_power: false,
        };
    }
    if assume_qualified {
        cfg.broker.mode = "live".to_string();
    }
    let mut settings = sim_settings(&cfg, node, assume_qualified);
    settings.commission_bps.insert(Venue::Vast, 0);
    settings.commission_bps.insert(Venue::Golem, 0);
    settings.commission_bps.insert(Venue::Akash, 0);
    settings.commission_bps.insert(Venue::Livepeer, 0);
    settings.commission_bps.insert(Venue::Storj, 0);
    let zone = settings.zone.clone();
    let ledger = match cfg.budget_policy("sim-operator") {
        Ok(p) => SharedLedger::new(BudgetLedger::new(p, zone)),
        Err(e) => SharedLedger::new(BudgetLedger::disabled(&e)),
    };
    let live = settings.routes.live && assume_qualified;
    let mut sim = Sim::new(settings, ledger, !live);
    sim.broker.add_resource(gpu(node, "gpu:0"), start_utc);
    sim.broker.add_resource(gpu(node, "gpu:1"), start_utc);

    // Venue character, from what each provider's side actually is.
    for v in Venue::EXTERNAL {
        let mut s = sim.venue(v);
        match v {
            Venue::Vast => s.peer_ask = Some(420_000),
            Venue::Akash => s.peer_ask = Some(380_000),
            Venue::Golem => s.peer_ask = Some(60_000),
            Venue::Livepeer => {
                s.peer_ask = Some(300_000);
                s.asset = "ETH".to_string();
            }
            Venue::Storj => {
                s.peer_ask = Some(5_000);
                s.fixed_reward = true;
            }
            Venue::C0mpute => {}
            Venue::Render => s.enrollment = Enrollment::Pending,
            Venue::Salad => {
                s.peer_ask = Some(150_000);
                s.fixed_reward = true;
                s.asset = "points".to_string();
            }
        }
    }

    let mut rng = Rng(0x5EED_C0DE_2026_1222 ^ hours);
    let step = cfg.refresh_seconds.max(60) as i64;
    let end = start_utc + hours as i64 * 3600;
    let mut now = start_utc;
    let mut report = SimReport {
        hours,
        start_utc,
        mode: if live {
            "live (simulated venues)".to_string()
        } else {
            "shadow".to_string()
        },
        ..SimReport::default()
    };
    let mut native_only_net: i64 = 0;
    let mut native_job: BTreeMap<String, i64> = BTreeMap::new();
    let mut awards: BTreeMap<(Venue, String), i64> = BTreeMap::new();
    let mut job_seq: u64 = 0;
    let native_rate: Micros = 400_000;
    let native_cost: i64 = 115_000;

    while now < end {
        let hour_tick = (now - start_utc) % 3600 < step;
        if hour_tick {
            // Prices drift; a competitor undercuts now and then.
            for v in [Venue::Vast, Venue::Akash] {
                let mut s = sim.venue(v);
                let base = if v == Venue::Vast { 420_000 } else { 380_000 };
                let swing = rng.below(160_000) as i64 - 80_000;
                s.peer_ask = Some((base + swing).max(100_000) as u64 / 10_000 * 10_000);
                // Fresh supplier offers to rent.
                let ask = 180_000 + rng.below(120_000);
                s.asks = vec![import_ask(
                    v,
                    &format!("{v}-ask-{}", now / 3600),
                    ask / 10_000 * 10_000,
                    now,
                )];
            }
            // Faults, rarely.
            let roll = rng.below(200);
            let victim =
                [Venue::Vast, Venue::Akash, Venue::Golem, Venue::Livepeer][rng.below(4) as usize];
            {
                let mut s = sim.venue(victim);
                s.outage = roll == 0 || (s.outage && rng.below(3) != 0);
                s.rate_limited = if roll == 1 { Some(300) } else { None };
                if roll == 2 {
                    s.lose_next_ack = true;
                }
            }
            // Native demand comes and goes.
            for id in ["gpu:0", "gpu:1"] {
                if !native_job.contains_key(id) && rng.below(10) < 3 {
                    job_seq += 1;
                    let job = format!("native-{job_seq}");
                    let hours_long = 1 + rng.below(3) as i64;
                    // The native-only replay takes every one of these jobs.
                    native_only_net +=
                        (native_rate as i64 - bps_floor(native_rate, 500) as i64 - native_cost)
                            * hours_long;
                    match sim.broker.native_request(id, &job, now) {
                        crate::broker::NativeAnswer::Assigned => {
                            report.native_jobs_assigned += 1;
                            native_job.insert(id.to_string(), now + hours_long * 3600);
                            let net = (native_rate as i64
                                - bps_floor(native_rate, 500) as i64
                                - native_cost)
                                * hours_long;
                            let mut r = crate::earnings::Receipt {
                                id: format!("native:{job}"),
                                kind: crate::earnings::EntryKind::Receipt,
                                corrects: None,
                                market: Venue::C0mpute,
                                route: RouteKey::new(Venue::C0mpute, Venue::C0mpute),
                                operator: "sim-operator".to_string(),
                                node: node.to_string(),
                                resource: id.to_string(),
                                external_account: String::new(),
                                offer_ref: job.clone(),
                                contract_ref: job.clone(),
                                trade_id: None,
                                asset: "USD".to_string(),
                                amount_raw: String::new(),
                                gross: native_rate as i64 * hours_long,
                                external_commission: 0,
                                c0mpute_fee: bps_floor(native_rate, 500) as i64 * hours_long,
                                cost: native_cost * hours_long,
                                operator_net: 0,
                                fx_rate: None,
                                converted_at: None,
                                status: crate::earnings::ReceiptStatus::Confirmed,
                                payout_ref: None,
                                payee: crate::earnings::Payee::OperatorDirect,
                                at: now,
                                updated_at: now,
                            };
                            r.operator_net = net;
                            let _ = sim.broker.state.earnings.record(r);
                        }
                        crate::broker::NativeAnswer::Unavailable { .. } => {
                            report.native_jobs_deferred += 1
                        }
                    }
                }
            }
            // A buyer asks for imported capacity every few hours.
            if rng.below(4) == 0 {
                job_seq += 1;
                let id = format!("job-{job_seq}");
                let hours_long = 1 + rng.below(3);
                let price = (300_000 + rng.below(150_000)) * hours_long + 50_000;
                let hold = format!("hold-{id}");
                sim.payments.hold(&hold, price, now + 1800);
                let demand = Demand {
                    id: id.clone(),
                    venue: Venue::C0mpute,
                    buyer: "sim-buyer".to_string(),
                    gpus: 1,
                    min_vram_mib: 16_000,
                    hours: hours_long,
                    accepted_price: price,
                    hold_ref: Some(hold),
                    hold_expires_at: now + 1800,
                    deliver_by: now + (hours_long as i64 + 3) * 3600,
                    external_ok: true,
                    native_only: false,
                    region: None,
                    max_egress_gb: None,
                    firm: true,
                    hops: vec![Venue::C0mpute],
                };
                let input = TickInput {
                    now,
                    available_cash: Some(1_000_000_000),
                    ..TickInput::default()
                };
                match sim.broker.submit_demand(demand, None, &input) {
                    crate::broker::DemandAnswer::Matched { .. } => {
                        lock(&sim.destination.0).done.insert(id, true);
                    }
                    crate::broker::DemandAnswer::NoFill { .. } => report.no_fills += 1,
                    _ => {}
                }
            }
            // Outside buyers take and finish export offers.
            for v in [Venue::Vast, Venue::Akash, Venue::Golem, Venue::Livepeer] {
                for id in ["gpu:0", "gpu:1"] {
                    let key = (v, id.to_string());
                    if let Some(until) = awards.get(&key).copied() {
                        if now >= until {
                            sim.venue(v).finish(id, now, true, None);
                            awards.remove(&key);
                        }
                    } else if rng.below(5) == 0 && sim.venue(v).award(id, now).is_some() {
                        awards.insert(key, now + (1 + rng.below(4) as i64) * 3600);
                    }
                }
            }
            // Native jobs end.
            let finished: Vec<String> = native_job
                .iter()
                .filter(|(_, until)| now >= **until)
                .map(|(k, _)| k.clone())
                .collect();
            for id in finished {
                sim.broker.native_done(&id, now);
                native_job.remove(&id);
            }
        }
        let mut input = TickInput {
            now,
            available_cash: Some(1_000_000_000),
            ..TickInput::default()
        };
        for id in ["gpu:0", "gpu:1"] {
            input.native.insert(
                id.to_string(),
                NativeView {
                    rate_per_hour: native_rate,
                    utilization_bps: 3000,
                },
            );
        }
        let r = sim.tick(&input);
        report.passes += 1;
        report.decisions += r.decisions.len() as u64;
        now += step;
    }

    // Let everything in flight finish: no new demand, no new awards.
    for v in Venue::EXTERNAL {
        let mut s = sim.venue(v);
        s.outage = false;
        s.rate_limited = None;
        s.teardown_fails = false;
    }
    let keys: Vec<(Venue, String)> = awards.keys().cloned().collect();
    for (v, id) in keys {
        sim.venue(v).finish(&id, now, true, None);
    }
    sim.broker.disable_all(now);
    for _ in 0..400 {
        let input = TickInput {
            now,
            available_cash: Some(1_000_000_000),
            ..TickInput::default()
        };
        sim.tick(&input);
        now += step;
    }

    let summary = sim.broker.state.earnings.summary(0, i64::MAX);
    report.realized_net = summary.total.realized_net;
    report.platform_fees = summary.total.realized_platform_fee;
    report.native_only_net = native_only_net;
    report.incremental_net = report.realized_net - native_only_net;
    for t in sim.broker.state.trades.values() {
        match t.state {
            crate::trade::TradeState::Closed => report.trades_closed += 1,
            crate::trade::TradeState::Unwound => report.trades_unwound += 1,
            _ => report.trades_open += 1,
        }
    }
    report.external_writes = sim.external_writes() as u64;
    let status = sim.budget_status(now);
    report.spend_reserved = status.reserved_total;
    {
        let l = lock(&sim.ledger.0);
        report.spend_posted = l.posted_total();
        report.over_cap_buckets = l.over_cap().len() as u64;
    }
    report.budget = Some(status);
    report.double_allocations = sim.broker.state.resources.double_allocations().len() as u64;
    {
        let p = lock(&sim.payments.0);
        let mut seen = BTreeSet::new();
        report.duplicate_buyer_charges = p
            .charges
            .iter()
            .filter(|c| !seen.insert(c.1.clone()))
            .count() as u64;
        report.stranded_holds = p.stranded().len() as u64;
    }
    report.leaked_rentals = Venue::EXTERNAL
        .iter()
        .map(|v| sim.venue(*v).open_rentals() as u64)
        .sum();
    report.alerts = sim
        .broker
        .state
        .alerts
        .iter()
        .map(|a| a.message.clone())
        .collect();
    for route in all_routes() {
        let a = assess(route, false);
        let t = summary
            .by_route
            .get(&route.to_string())
            .cloned()
            .unwrap_or_default();
        report.routes.push(RouteResult {
            route: route.to_string(),
            status: match a.status {
                RouteStatus::Qualified => "qualified".to_string(),
                RouteStatus::Candidate => "candidate".to_string(),
                RouteStatus::Blocked => "blocked".to_string(),
            },
            reasons: a.reasons.iter().map(|r| r.code().to_string()).collect(),
            realized_net: t.realized_net,
            platform_fee: t.realized_platform_fee,
            entries: t.entries,
        });
    }
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for e in &sim.broker.state.journal {
        h = fnv(
            format!("{}|{}|{}|{}|{}", e.seq, e.at, e.kind, e.subject, e.detail).as_bytes(),
            h,
        );
    }
    report.journal_len = sim.broker.state.journal.len() as u64;
    report.journal_digest = format!("{h:016x}");
    report
}
