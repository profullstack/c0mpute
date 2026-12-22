//! The Auto Earn receipts ledger: what was earned, owed, held, paid and
//! reversed, per market, route, node and resource.
//!
//! * Every entry has a key that survives restarts and repeated delivery; a
//!   second delivery of the same key changes nothing.
//! * Estimates, accrued, held, claimable, confirmed, reversed and paid are
//!   different things and are never added together as "earned". Realized
//!   means confirmed or paid.
//! * Amounts are never edited. A correction or a reversal is a new,
//!   compensating entry that points at the one it corrects.
//! * Every entry balances to the smallest unit:
//!   `gross = external commission + c0mpute fee + cost + operator net`.
//! * The c0mpute fee is the existing 5% (`money::NATIVE_FEE_BPS`), applied
//!   once per contract and only where an authorized path collects it.
//!   Operator-direct payouts record a receipt and create no payable.

use std::collections::BTreeMap;
use std::fmt;

use serde::{Deserialize, Serialize};

use crate::money::format_signed;
use crate::routes::{Direction, RouteKey};
use crate::venue::Venue;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReceiptStatus {
    Estimate,
    Accrued,
    Held,
    Claimable,
    Confirmed,
    Reversed,
    Paid,
}

impl ReceiptStatus {
    fn rank(self) -> u8 {
        match self {
            ReceiptStatus::Estimate => 0,
            ReceiptStatus::Accrued => 1,
            ReceiptStatus::Held => 2,
            ReceiptStatus::Claimable => 3,
            ReceiptStatus::Confirmed => 4,
            ReceiptStatus::Paid => 5,
            ReceiptStatus::Reversed => 6,
        }
    }

    pub fn is_realized(self) -> bool {
        matches!(self, ReceiptStatus::Confirmed | ReceiptStatus::Paid)
    }

    pub fn as_str(self) -> &'static str {
        match self {
            ReceiptStatus::Estimate => "estimate",
            ReceiptStatus::Accrued => "accrued",
            ReceiptStatus::Held => "held",
            ReceiptStatus::Claimable => "claimable",
            ReceiptStatus::Confirmed => "confirmed",
            ReceiptStatus::Reversed => "reversed",
            ReceiptStatus::Paid => "paid",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Payee {
    /// The venue pays the operator's own account. Recorded, never re-paid.
    OperatorDirect,
    /// An authorized pooled account received it; confirmed, attributable
    /// funds are distributed through the existing split path.
    Pooled,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EntryKind {
    Receipt,
    Correction,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Receipt {
    pub id: String,
    pub kind: EntryKind,
    /// The entry this one compensates, for a correction or reversal.
    pub corrects: Option<String>,
    pub market: Venue,
    pub route: RouteKey,
    pub operator: String,
    pub node: String,
    pub resource: String,
    pub external_account: String,
    pub offer_ref: String,
    pub contract_ref: String,
    pub trade_id: Option<String>,
    pub asset: String,
    pub amount_raw: String,
    /// Signed micro-USD; corrections carry negative amounts.
    pub gross: i64,
    pub external_commission: i64,
    pub c0mpute_fee: i64,
    pub cost: i64,
    pub operator_net: i64,
    pub fx_rate: Option<String>,
    pub converted_at: Option<i64>,
    pub status: ReceiptStatus,
    pub payout_ref: Option<String>,
    pub payee: Payee,
    pub at: i64,
    pub updated_at: i64,
}

impl Receipt {
    pub fn direction(&self) -> Direction {
        self.route.direction()
    }

    pub fn balances(&self) -> bool {
        self.gross == self.external_commission + self.c0mpute_fee + self.cost + self.operator_net
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct UnmatchedFunds {
    pub id: String,
    pub market: Venue,
    pub asset: String,
    pub amount_raw: String,
    pub usd: i64,
    pub seen_at: i64,
    pub note: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Payout {
    pub id: String,
    pub market: Venue,
    pub at: i64,
    pub usd: i64,
    /// The work this aggregated transfer settles.
    pub receipt_ids: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum EarningsError {
    Unbalanced {
        id: String,
        difference: i64,
    },
    /// A second fee-bearing receipt for one contract.
    FeeTwice {
        contract: String,
        first: String,
    },
    Unknown(String),
    /// Status only moves forward.
    Backwards {
        id: String,
        from: ReceiptStatus,
        to: ReceiptStatus,
    },
    EmptyId,
}

impl fmt::Display for EarningsError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            EarningsError::Unbalanced { id, difference } => {
                write!(
                    f,
                    "receipt {id} does not balance (off by {})",
                    format_signed(*difference)
                )
            }
            EarningsError::FeeTwice { contract, first } => write!(
                f,
                "contract {contract} already carries the c0mpute fee on receipt {first}"
            ),
            EarningsError::Unknown(id) => write!(f, "no receipt {id}"),
            EarningsError::Backwards { id, from, to } => write!(
                f,
                "receipt {id} cannot go from {} back to {}",
                from.as_str(),
                to.as_str()
            ),
            EarningsError::EmptyId => write!(f, "a receipt needs an id"),
        }
    }
}

impl std::error::Error for EarningsError {}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Totals {
    pub entries: u64,
    /// Confirmed or paid.
    pub realized_gross: i64,
    pub realized_commission: i64,
    pub realized_platform_fee: i64,
    pub realized_cost: i64,
    pub realized_net: i64,
    /// Not yet realized, reported apart.
    pub estimated_net: i64,
    pub accrued_net: i64,
    pub held_net: i64,
    pub claimable_net: i64,
    /// Confirmed but not yet paid out.
    pub unpaid_net: i64,
    pub reversed_net: i64,
}

impl Totals {
    fn add(&mut self, r: &Receipt, effective: ReceiptStatus) {
        self.entries += 1;
        match effective {
            ReceiptStatus::Confirmed | ReceiptStatus::Paid => {
                self.realized_gross += r.gross;
                self.realized_commission += r.external_commission;
                self.realized_platform_fee += r.c0mpute_fee;
                self.realized_cost += r.cost;
                self.realized_net += r.operator_net;
                if effective == ReceiptStatus::Confirmed {
                    self.unpaid_net += r.operator_net;
                }
            }
            ReceiptStatus::Estimate => self.estimated_net += r.operator_net,
            ReceiptStatus::Accrued => self.accrued_net += r.operator_net,
            ReceiptStatus::Held => self.held_net += r.operator_net,
            ReceiptStatus::Claimable => self.claimable_net += r.operator_net,
            ReceiptStatus::Reversed => self.reversed_net += r.operator_net,
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Summary {
    pub since: i64,
    pub until: i64,
    pub total: Totals,
    pub by_direction: BTreeMap<String, Totals>,
    pub by_market: BTreeMap<String, Totals>,
    pub by_route: BTreeMap<String, Totals>,
    pub by_node: BTreeMap<String, Totals>,
    pub unmatched_usd: i64,
    /// Realized net of a native-only replay of the same demand, when known.
    pub native_only_baseline: Option<i64>,
    /// `realized net (all directions) - baseline`.
    pub incremental_net: Option<i64>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct EarningsLedger {
    receipts: BTreeMap<String, Receipt>,
    unmatched: Vec<UnmatchedFunds>,
    payouts: BTreeMap<String, Payout>,
    /// Pooled receipts already handed to the split path, by transfer key.
    transferred: BTreeMap<String, String>,
    native_only_baseline: Option<i64>,
}

impl EarningsLedger {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn receipts(&self) -> impl Iterator<Item = &Receipt> {
        self.receipts.values()
    }

    pub fn get(&self, id: &str) -> Option<&Receipt> {
        self.receipts.get(id)
    }

    pub fn unmatched(&self) -> &[UnmatchedFunds] {
        &self.unmatched
    }

    pub fn payouts(&self) -> impl Iterator<Item = &Payout> {
        self.payouts.values()
    }

    pub fn set_native_only_baseline(&mut self, net: i64) {
        self.native_only_baseline = Some(net);
    }

    /// Add an entry. Returns false for a repeated delivery of a known id.
    pub fn record(&mut self, r: Receipt) -> Result<bool, EarningsError> {
        if r.id.trim().is_empty() {
            return Err(EarningsError::EmptyId);
        }
        if self.receipts.contains_key(&r.id) {
            return Ok(false);
        }
        if !r.balances() {
            let difference =
                r.gross - (r.external_commission + r.c0mpute_fee + r.cost + r.operator_net);
            return Err(EarningsError::Unbalanced {
                id: r.id.clone(),
                difference,
            });
        }
        if r.kind == EntryKind::Receipt && r.c0mpute_fee != 0 && !r.contract_ref.is_empty() {
            if let Some(first) = self.receipts.values().find(|x| {
                x.kind == EntryKind::Receipt
                    && x.c0mpute_fee != 0
                    && x.market == r.market
                    && x.contract_ref == r.contract_ref
            }) {
                return Err(EarningsError::FeeTwice {
                    contract: r.contract_ref.clone(),
                    first: first.id.clone(),
                });
            }
        }
        self.receipts.insert(r.id.clone(), r);
        Ok(true)
    }

    /// Move an entry forward. Moving to the status it already has is a no-op.
    pub fn advance(
        &mut self,
        id: &str,
        to: ReceiptStatus,
        now: i64,
    ) -> Result<bool, EarningsError> {
        let r = self
            .receipts
            .get_mut(id)
            .ok_or_else(|| EarningsError::Unknown(id.to_string()))?;
        if r.status == to {
            return Ok(false);
        }
        if to.rank() < r.status.rank() || r.status == ReceiptStatus::Reversed {
            return Err(EarningsError::Backwards {
                id: id.to_string(),
                from: r.status,
                to,
            });
        }
        r.status = to;
        r.updated_at = now;
        Ok(true)
    }

    /// Reverse an entry with a compensating one. Idempotent by `reversal_id`.
    pub fn reverse(
        &mut self,
        id: &str,
        reversal_id: &str,
        now: i64,
    ) -> Result<bool, EarningsError> {
        if self.receipts.contains_key(reversal_id) {
            return Ok(false);
        }
        let orig = self
            .receipts
            .get(id)
            .cloned()
            .ok_or_else(|| EarningsError::Unknown(id.to_string()))?;
        let mut c = orig.clone();
        c.id = reversal_id.to_string();
        c.kind = EntryKind::Correction;
        c.corrects = Some(id.to_string());
        c.gross = -orig.gross;
        c.external_commission = -orig.external_commission;
        c.c0mpute_fee = -orig.c0mpute_fee;
        c.cost = -orig.cost;
        c.operator_net = -orig.operator_net;
        c.at = now;
        c.updated_at = now;
        // The compensating entry is realized in the same class as the original.
        c.status = orig.status;
        self.receipts.insert(c.id.clone(), c);
        if let Some(o) = self.receipts.get_mut(id) {
            o.updated_at = now;
        }
        Ok(true)
    }

    /// Link an aggregated payout to the work it settles. A payout id seen
    /// before changes nothing: the same transfer is never counted twice.
    /// Whatever the payout carries beyond its receipts is recorded as
    /// unmatched funds, never as earnings.
    pub fn link_payout(&mut self, payout: Payout) -> Result<bool, EarningsError> {
        if self.payouts.contains_key(&payout.id) {
            return Ok(false);
        }
        let mut settled: i64 = 0;
        for id in &payout.receipt_ids {
            let r = self
                .receipts
                .get_mut(id)
                .ok_or_else(|| EarningsError::Unknown(id.clone()))?;
            if r.status != ReceiptStatus::Paid && r.status != ReceiptStatus::Reversed {
                r.status = ReceiptStatus::Paid;
                r.payout_ref = Some(payout.id.clone());
                r.updated_at = payout.at;
                // What the venue owes for this work: gross less its own cut.
                // Our costs and fee are not the venue's to pay.
                settled += r.gross - r.external_commission;
            }
        }
        if payout.usd > settled {
            self.unmatched.push(UnmatchedFunds {
                id: format!("unmatched:{}", payout.id),
                market: payout.market,
                asset: "USD".to_string(),
                amount_raw: format_signed(payout.usd - settled),
                usd: payout.usd - settled,
                seen_at: payout.at,
                note: "payout exceeds the receipts it settles".to_string(),
            });
        }
        self.payouts.insert(payout.id.clone(), payout);
        Ok(true)
    }

    pub fn record_unmatched(&mut self, u: UnmatchedFunds) -> bool {
        if self.unmatched.iter().any(|x| x.id == u.id) {
            return false;
        }
        self.unmatched.push(u);
        true
    }

    /// Pooled, confirmed, attributable funds not yet handed to the split
    /// path. Operator-direct receipts are never payable by us.
    pub fn payable(&self) -> Vec<&Receipt> {
        self.receipts
            .values()
            .filter(|r| {
                r.payee == Payee::Pooled
                    && r.kind == EntryKind::Receipt
                    && r.status == ReceiptStatus::Confirmed
                    && !self.transferred.contains_key(&r.id)
                    && !self
                        .receipts
                        .values()
                        .any(|c| c.corrects.as_deref() == Some(r.id.as_str()))
            })
            .collect()
    }

    /// Record that a payable was handed to the existing split path under
    /// `transfer_key`. A second call for the same receipt returns false: it
    /// is never transferred twice.
    pub fn mark_transferred(&mut self, id: &str, transfer_key: &str) -> bool {
        if self.transferred.contains_key(id) {
            return false;
        }
        self.transferred
            .insert(id.to_string(), transfer_key.to_string());
        true
    }

    /// The status an entry counts under: a reversed pair nets to zero in the
    /// class the original was in.
    fn effective(&self, r: &Receipt) -> ReceiptStatus {
        r.status
    }

    pub fn summary(&self, since: i64, until: i64) -> Summary {
        let mut s = Summary {
            since,
            until,
            ..Summary::default()
        };
        for r in self.receipts.values() {
            if r.at < since || r.at >= until {
                continue;
            }
            let eff = self.effective(r);
            s.total.add(r, eff);
            s.by_direction
                .entry(r.direction().as_str().to_string())
                .or_default()
                .add(r, eff);
            s.by_market
                .entry(r.market.as_str().to_string())
                .or_default()
                .add(r, eff);
            s.by_route
                .entry(r.route.to_string())
                .or_default()
                .add(r, eff);
            s.by_node.entry(r.node.clone()).or_default().add(r, eff);
        }
        s.unmatched_usd = self
            .unmatched
            .iter()
            .filter(|u| u.seen_at >= since && u.seen_at < until)
            .map(|u| u.usd)
            .sum();
        s.native_only_baseline = self.native_only_baseline;
        s.incremental_net = self.native_only_baseline.map(|b| s.total.realized_net - b);
        s
    }

    /// CSV with a header row, one line per entry, oldest first.
    pub fn to_csv(&self) -> String {
        let mut rows: Vec<&Receipt> = self.receipts.values().collect();
        rows.sort_by(|a, b| a.at.cmp(&b.at).then_with(|| a.id.cmp(&b.id)));
        let mut out = String::from(
            "id,kind,corrects,at,market,route,direction,operator,node,resource,external_account,offer_ref,contract_ref,asset,amount_raw,gross_usd,external_commission_usd,c0mpute_fee_usd,cost_usd,operator_net_usd,fx_rate,converted_at,status,payout_ref,payee\n",
        );
        for r in rows {
            let fields = [
                r.id.clone(),
                if r.kind == EntryKind::Receipt {
                    "receipt".to_string()
                } else {
                    "correction".to_string()
                },
                r.corrects.clone().unwrap_or_default(),
                r.at.to_string(),
                r.market.to_string(),
                r.route.to_string(),
                r.direction().as_str().to_string(),
                r.operator.clone(),
                r.node.clone(),
                r.resource.clone(),
                r.external_account.clone(),
                r.offer_ref.clone(),
                r.contract_ref.clone(),
                r.asset.clone(),
                r.amount_raw.clone(),
                format_signed(r.gross),
                format_signed(r.external_commission),
                format_signed(r.c0mpute_fee),
                format_signed(r.cost),
                format_signed(r.operator_net),
                r.fx_rate.clone().unwrap_or_default(),
                r.converted_at.map(|t| t.to_string()).unwrap_or_default(),
                r.status.as_str().to_string(),
                r.payout_ref.clone().unwrap_or_default(),
                if r.payee == Payee::Pooled {
                    "pooled".to_string()
                } else {
                    "operator_direct".to_string()
                },
            ];
            let line: Vec<String> = fields.iter().map(|f| csv_field(f)).collect();
            out.push_str(&line.join(","));
            out.push('\n');
        }
        out
    }
}

fn csv_field(s: &str) -> String {
    if s.contains(',') || s.contains('"') || s.contains('\n') || s.contains('\r') {
        format!("\"{}\"", s.replace('"', "\"\""))
    } else {
        s.to_string()
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub(crate) fn receipt(
        id: &str,
        route: &str,
        gross: i64,
        commission: i64,
        fee: i64,
        cost: i64,
    ) -> Receipt {
        let route = RouteKey::parse(route).unwrap();
        let market = if route.dst.is_external() {
            route.dst
        } else {
            route.src
        };
        Receipt {
            id: id.to_string(),
            kind: EntryKind::Receipt,
            corrects: None,
            market,
            route,
            operator: "acct-1".to_string(),
            node: "node-a".to_string(),
            resource: "gpu:0".to_string(),
            external_account: "ext-1".to_string(),
            offer_ref: format!("offer-{id}"),
            contract_ref: format!("contract-{id}"),
            trade_id: None,
            asset: "USD".to_string(),
            amount_raw: format_signed(gross),
            gross,
            external_commission: commission,
            c0mpute_fee: fee,
            cost,
            operator_net: gross - commission - fee - cost,
            fx_rate: None,
            converted_at: None,
            status: ReceiptStatus::Accrued,
            payout_ref: None,
            payee: Payee::OperatorDirect,
            at: 100,
            updated_at: 100,
        }
    }

    #[test]
    fn a_repeated_delivery_changes_nothing() {
        let mut l = EarningsLedger::new();
        assert!(
            l.record(receipt(
                "vast:ext-1:c1",
                "c0mpute->vast",
                400_000,
                20_000,
                20_000,
                280_000
            ))
            .unwrap()
        );
        assert!(
            !l.record(receipt(
                "vast:ext-1:c1",
                "c0mpute->vast",
                400_000,
                20_000,
                20_000,
                280_000
            ))
            .unwrap()
        );
        assert!(
            !l.record(receipt("vast:ext-1:c1", "c0mpute->vast", 999_000, 0, 0, 0))
                .unwrap(),
            "same key, different content: still ignored"
        );
        assert_eq!(l.receipts().count(), 1);
        assert_eq!(l.get("vast:ext-1:c1").unwrap().operator_net, 80_000);
    }

    #[test]
    fn entries_must_balance_to_the_micro_and_carry_the_fee_once() {
        let mut l = EarningsLedger::new();
        let mut bad = receipt("r1", "c0mpute->vast", 400_000, 20_000, 20_000, 280_000);
        bad.operator_net += 1;
        assert_eq!(
            l.record(bad),
            Err(EarningsError::Unbalanced {
                id: "r1".to_string(),
                difference: -1
            })
        );
        l.record(receipt(
            "r1",
            "c0mpute->vast",
            400_000,
            20_000,
            20_000,
            280_000,
        ))
        .unwrap();
        // A second fee-bearing receipt for the same contract is refused.
        let mut twice = receipt("r2", "c0mpute->vast", 100_000, 5_000, 5_000, 0);
        twice.contract_ref = "contract-r1".to_string();
        assert!(matches!(
            l.record(twice.clone()),
            Err(EarningsError::FeeTwice { .. })
        ));
        // The same later accrual with no fee is fine.
        twice.operator_net += twice.c0mpute_fee;
        twice.c0mpute_fee = 0;
        assert!(l.record(twice).unwrap());
    }

    #[test]
    fn estimates_held_and_claimable_are_not_realized() {
        let mut l = EarningsLedger::new();
        let mut est = receipt("salad:est", "c0mpute->salad", 500_000, 0, 0, 0);
        est.status = ReceiptStatus::Estimate;
        l.record(est).unwrap();
        let mut held = receipt("storj:held", "c0mpute->storj", 300_000, 0, 0, 100_000);
        held.status = ReceiptStatus::Held;
        l.record(held).unwrap();
        let mut done = receipt(
            "vast:done",
            "c0mpute->vast",
            400_000,
            20_000,
            20_000,
            280_000,
        );
        done.status = ReceiptStatus::Confirmed;
        l.record(done).unwrap();
        let s = l.summary(0, 1000);
        assert_eq!(s.total.realized_net, 80_000);
        assert_eq!(s.total.estimated_net, 500_000);
        assert_eq!(s.total.held_net, 200_000);
        assert_eq!(s.total.unpaid_net, 80_000);
        assert_eq!(s.by_market["salad"].realized_net, 0);
        assert_eq!(s.by_direction["export"].entries, 3);
    }

    #[test]
    fn status_only_moves_forward() {
        let mut l = EarningsLedger::new();
        l.record(receipt(
            "r1",
            "c0mpute->vast",
            400_000,
            20_000,
            20_000,
            280_000,
        ))
        .unwrap();
        assert!(l.advance("r1", ReceiptStatus::Confirmed, 200).unwrap());
        assert!(!l.advance("r1", ReceiptStatus::Confirmed, 201).unwrap());
        assert!(matches!(
            l.advance("r1", ReceiptStatus::Accrued, 202),
            Err(EarningsError::Backwards { .. })
        ));
        assert!(l.advance("r1", ReceiptStatus::Paid, 203).unwrap());
        assert!(l.advance("nope", ReceiptStatus::Paid, 204).is_err());
    }

    #[test]
    fn a_duplicated_payout_is_counted_once_and_surplus_is_unmatched() {
        let mut l = EarningsLedger::new();
        for id in ["r1", "r2"] {
            let mut r = receipt(id, "c0mpute->vast", 400_000, 20_000, 20_000, 280_000);
            r.status = ReceiptStatus::Confirmed;
            l.record(r).unwrap();
        }
        // The venue owes gross less its commission: 380,000 for each receipt.
        let payout = Payout {
            id: "wise-123".to_string(),
            market: Venue::Vast,
            at: 500,
            usd: 770_000,
            receipt_ids: vec!["r1".to_string(), "r2".to_string()],
        };
        assert!(l.link_payout(payout.clone()).unwrap());
        assert!(
            !l.link_payout(payout).unwrap(),
            "the same transfer delivered twice"
        );
        let s = l.summary(0, 1000);
        assert_eq!(s.total.realized_net, 160_000);
        assert_eq!(s.total.unpaid_net, 0);
        assert_eq!(l.get("r1").unwrap().payout_ref.as_deref(), Some("wise-123"));
        // 770,000 arrived for 760,000 owed: the extra 10,000 is unmatched, not earnings.
        assert_eq!(s.unmatched_usd, 10_000);
        assert_eq!(l.unmatched().len(), 1);
    }

    #[test]
    fn a_reversal_is_a_compensating_entry_not_an_edit() {
        let mut l = EarningsLedger::new();
        let mut r = receipt("r1", "c0mpute->vast", 400_000, 20_000, 20_000, 280_000);
        r.status = ReceiptStatus::Confirmed;
        l.record(r).unwrap();
        assert!(l.reverse("r1", "r1:reversal", 600).unwrap());
        assert!(!l.reverse("r1", "r1:reversal", 601).unwrap());
        assert_eq!(
            l.get("r1").unwrap().gross,
            400_000,
            "the original amount is untouched"
        );
        assert_eq!(l.get("r1:reversal").unwrap().gross, -400_000);
        assert_eq!(
            l.get("r1:reversal").unwrap().corrects.as_deref(),
            Some("r1")
        );
        let s = l.summary(0, 1000);
        assert_eq!(s.total.realized_net, 0);
        assert_eq!(s.total.realized_platform_fee, 0);
        assert_eq!(s.total.entries, 2);
    }

    #[test]
    fn operator_direct_receipts_create_no_payable_and_pooled_ones_transfer_once() {
        let mut l = EarningsLedger::new();
        let mut direct = receipt("direct", "c0mpute->vast", 400_000, 20_000, 0, 280_000);
        direct.status = ReceiptStatus::Confirmed;
        l.record(direct).unwrap();
        let mut pooled = receipt("pooled", "akash->c0mpute", 700_000, 0, 70_000, 450_000);
        pooled.status = ReceiptStatus::Confirmed;
        pooled.payee = Payee::Pooled;
        l.record(pooled).unwrap();
        let mut unconfirmed = receipt("pending", "akash->c0mpute", 700_000, 0, 70_000, 450_000);
        unconfirmed.payee = Payee::Pooled;
        unconfirmed.contract_ref = "other".to_string();
        l.record(unconfirmed).unwrap();
        let payable: Vec<&str> = l.payable().iter().map(|r| r.id.as_str()).collect();
        assert_eq!(
            payable,
            vec!["pooled"],
            "only confirmed, attributable, pooled funds"
        );
        assert!(l.mark_transferred("pooled", "split-1"));
        assert!(
            !l.mark_transferred("pooled", "split-2"),
            "never transferred twice"
        );
        assert!(l.payable().is_empty());
    }

    #[test]
    fn incremental_profit_is_measured_against_a_native_only_replay() {
        let mut l = EarningsLedger::new();
        let mut r = receipt("r1", "c0mpute->vast", 400_000, 20_000, 20_000, 280_000);
        r.status = ReceiptStatus::Confirmed;
        l.record(r).unwrap();
        assert_eq!(l.summary(0, 1000).incremental_net, None);
        l.set_native_only_baseline(50_000);
        assert_eq!(l.summary(0, 1000).incremental_net, Some(30_000));
    }

    #[test]
    fn csv_export_escapes_and_has_one_line_per_entry() {
        let mut l = EarningsLedger::new();
        let mut r = receipt("r,1", "c0mpute->vast", 400_000, 20_000, 20_000, 280_000);
        r.external_account = "acct \"A\"".to_string();
        l.record(r).unwrap();
        let csv = l.to_csv();
        let lines: Vec<&str> = csv.lines().collect();
        assert_eq!(lines.len(), 2);
        assert!(lines[0].starts_with("id,kind,corrects,at,market,route,direction"));
        assert!(lines[1].starts_with("\"r,1\",receipt,,100,vast,c0mpute->vast,export,"));
        assert!(lines[1].contains("\"acct \"\"A\"\"\""));
        assert!(lines[1].contains(",0.40,0.02,0.02,0.28,0.08,"));
        let json = serde_json::to_string(&l).unwrap();
        assert_eq!(serde_json::from_str::<EarningsLedger>(&json).unwrap(), l);
    }
}
