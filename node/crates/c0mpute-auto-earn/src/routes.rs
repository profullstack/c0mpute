//! Directed routes between venues and whether each one may trade.
//!
//! A route is `supplier -> buyer` ("vast->c0mpute", "c0mpute->akash",
//! "akash->livepeer"). There are 56 routes with an external venue on at least
//! one end... 7 imports, 7 exports and 42 external pairs; every one gets an
//! assessment with the product traded, the permission basis, dated evidence
//! and reason codes. Approval of a route never implies its reverse.
//!
//! Status is conservative: the best a route can be from documentation alone
//! is [`RouteStatus::Candidate`]. Only recorded canary evidence
//! ([`Qualification`]) makes it [`RouteStatus::Qualified`], and nothing in
//! the repository ships such evidence.

use std::collections::BTreeMap;
use std::fmt;

use serde::{Deserialize, Serialize};

use crate::venue::{Evidence, Product, Reason, Venue, can_host, facts};

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Direction {
    /// External marketplace -> c0mpute buyer.
    Import,
    /// c0mpute operator -> external marketplace.
    Export,
    /// External marketplace A -> external marketplace B.
    CrossMarket,
    /// c0mpute operator -> c0mpute buyer: the existing path, never brokered.
    Native,
}

impl Direction {
    pub fn as_str(self) -> &'static str {
        match self {
            Direction::Import => "import",
            Direction::Export => "export",
            Direction::CrossMarket => "cross_market",
            Direction::Native => "native",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct RouteKey {
    /// Where the capacity comes from.
    pub src: Venue,
    /// Who buys it.
    pub dst: Venue,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RouteParseError {
    Shape(String),
    UnknownVenue(String),
}

impl fmt::Display for RouteParseError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            RouteParseError::Shape(s) => write!(f, "a route is written supplier->buyer, got {s:?}"),
            RouteParseError::UnknownVenue(v) => write!(f, "unknown market {v:?}"),
        }
    }
}

impl std::error::Error for RouteParseError {}

impl RouteKey {
    pub fn new(src: Venue, dst: Venue) -> Self {
        Self { src, dst }
    }

    pub fn parse(s: &str) -> Result<Self, RouteParseError> {
        let (a, b) = s
            .split_once("->")
            .ok_or_else(|| RouteParseError::Shape(s.to_string()))?;
        let src =
            Venue::parse(a).ok_or_else(|| RouteParseError::UnknownVenue(a.trim().to_string()))?;
        let dst =
            Venue::parse(b).ok_or_else(|| RouteParseError::UnknownVenue(b.trim().to_string()))?;
        Ok(Self { src, dst })
    }

    pub fn direction(self) -> Direction {
        match (self.src.is_external(), self.dst.is_external()) {
            (false, false) => Direction::Native,
            (true, false) => Direction::Import,
            (false, true) => Direction::Export,
            (true, true) => Direction::CrossMarket,
        }
    }

    pub fn reverse(self) -> Self {
        Self {
            src: self.dst,
            dst: self.src,
        }
    }

    pub fn is_self_trade(self) -> bool {
        self.src == self.dst
    }
}

impl fmt::Display for RouteKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}->{}", self.src, self.dst)
    }
}

impl Serialize for RouteKey {
    fn serialize<S: serde::Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(&self.to_string())
    }
}

impl<'de> Deserialize<'de> for RouteKey {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let s = String::deserialize(d)?;
        RouteKey::parse(&s).map_err(serde::de::Error::custom)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RouteStatus {
    /// Canary evidence is on record: paid work, reconciled payout, correct fee.
    Qualified,
    /// Nothing documented forbids it and both lifecycles have a supported
    /// control surface. Unverified until a canary qualifies it.
    Candidate,
    /// Terms, product or control surface rule it out today.
    Blocked,
}

/// The assessment of one directed route.
#[derive(Clone, Debug, Serialize)]
pub struct RouteAssessment {
    pub route: RouteKey,
    pub direction: Direction,
    /// What would be sold on this route, if anything can be.
    pub product: Option<Product>,
    pub status: RouteStatus,
    /// Why it is not qualified. Hard blocks first.
    pub reasons: Vec<Reason>,
    pub permission_basis: String,
    pub evidence: Vec<Evidence>,
    pub missing_evidence: Vec<&'static str>,
    pub evidence_date: &'static str,
}

impl RouteAssessment {
    pub fn is_blocked(&self) -> bool {
        self.status == RouteStatus::Blocked
    }
}

fn permission_basis(reasons: &[Reason]) -> String {
    if reasons.iter().any(|r| r.is_hard_block()) {
        "none: see reasons".to_string()
    } else if reasons.contains(&Reason::NeedsOperatorAcknowledgement) {
        "permissionless protocol with no governing terms found; needs the operator's one-time acknowledgement".to_string()
    } else {
        "operator-owned hardware on the operator's own approved account, under the provider's supplier terms".to_string()
    }
}

/// Assess one route from the venue facts. Pure: the same inputs always give
/// the same answer, and `qualified` is the only way to get past `Candidate`.
pub fn assess(route: RouteKey, qualified: bool) -> RouteAssessment {
    let direction = route.direction();
    let mut reasons: Vec<Reason> = Vec::new();
    let mut evidence: Vec<Evidence> = Vec::new();
    let mut missing: Vec<&'static str> = Vec::new();
    let mut product: Option<Product> = None;

    if route.is_self_trade() {
        reasons.push(Reason::SelfTrade);
    }
    match direction {
        Direction::Native => {
            // The existing peer-to-peer path. Auto Earn does not broker it.
            return RouteAssessment {
                route,
                direction,
                product: None,
                status: RouteStatus::Qualified,
                reasons: Vec::new(),
                permission_basis: "native c0mpute trading; not brokered by Auto Earn".to_string(),
                evidence: Vec::new(),
                missing_evidence: Vec::new(),
                evidence_date: crate::venue::EVIDENCE_DATE,
            };
        }
        Direction::Import => {
            if let Some(f) = facts(route.src) {
                product = Some(f.demand.product);
                reasons.extend_from_slice(f.demand.blockers);
                reasons.extend_from_slice(f.demand.caveats);
                evidence.extend_from_slice(f.demand.evidence);
                missing.extend_from_slice(f.demand.missing);
                if f.demand.product == Product::ObjectStorage {
                    // Buckets can be resold only as buckets, and c0mpute's
                    // storage market sells host disk: not the same product.
                    reasons.push(Reason::StorageIsNotCompute);
                }
            }
        }
        Direction::Export => {
            if let Some(f) = facts(route.dst) {
                product = Some(f.supply.product);
                reasons.extend_from_slice(f.supply.blockers);
                reasons.extend_from_slice(f.supply.caveats);
                evidence.extend_from_slice(f.supply.evidence);
                missing.extend_from_slice(f.supply.missing);
            }
        }
        Direction::CrossMarket => {
            if let (Some(a), Some(b)) = (facts(route.src), facts(route.dst)) {
                product = Some(b.supply.product);
                reasons.extend_from_slice(a.demand.blockers);
                reasons.extend_from_slice(b.supply.blockers);
                reasons.extend_from_slice(a.demand.caveats);
                reasons.extend_from_slice(b.supply.caveats);
                evidence.extend_from_slice(a.demand.evidence);
                evidence.extend_from_slice(b.supply.evidence);
                missing.extend_from_slice(a.demand.missing);
                missing.extend_from_slice(b.supply.missing);
                if b.supply_accepts_rented == Some(false) {
                    reasons.push(Reason::TermsRequireOwnedHardware);
                }
                if a.demand.product == Product::ObjectStorage
                    || b.supply.product == Product::ObjectStorage
                {
                    reasons.push(Reason::StorageIsNotCompute);
                } else if !can_host(a.demand_provides, b.supply_requires) {
                    reasons.push(Reason::TechnicallyIncompatible);
                }
            }
        }
    }

    reasons.sort_by_key(|r| (!r.is_hard_block(), *r));
    reasons.dedup();
    let blocked = reasons.iter().any(|r| r.is_hard_block());
    let status = if blocked {
        RouteStatus::Blocked
    } else if qualified {
        RouteStatus::Qualified
    } else {
        RouteStatus::Candidate
    };
    if !blocked && !qualified {
        reasons.push(Reason::NotQualified);
    }
    let permission_basis = permission_basis(&reasons);
    RouteAssessment {
        route,
        direction,
        product: if blocked {
            product.filter(|_| !route.is_self_trade())
        } else {
            product
        },
        status,
        reasons,
        permission_basis,
        evidence,
        missing_evidence: missing,
        evidence_date: crate::venue::EVIDENCE_DATE,
    }
}

/// Every route with an external venue on at least one end: 7 imports, 7
/// exports and 42 distinct external pairs, 56 in all.
pub fn all_routes() -> Vec<RouteKey> {
    let mut out = Vec::new();
    for v in Venue::EXTERNAL {
        out.push(RouteKey::new(v, Venue::C0mpute));
    }
    for v in Venue::EXTERNAL {
        out.push(RouteKey::new(Venue::C0mpute, v));
    }
    for a in Venue::EXTERNAL {
        for b in Venue::EXTERNAL {
            if a != b {
                out.push(RouteKey::new(a, b));
            }
        }
    }
    out
}

/// Canary evidence for one route, recorded by the operator after a separately
/// authorized run (PRD section 8, item 6). Nothing creates this automatically.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Qualification {
    pub route: RouteKey,
    pub qualified_at: i64,
    /// Hours observed unattended; at least 72.
    pub observed_hours: u64,
    pub external_order_refs: Vec<String>,
    pub receipt_ids: Vec<String>,
    pub payout_ref: String,
    pub fee_reconciled: bool,
    pub incremental_net_micros: i64,
    pub resource: String,
    pub released_and_verified: bool,
}

impl Qualification {
    /// What the PRD requires before a route may expand beyond its canary.
    pub fn problems(&self) -> Vec<&'static str> {
        let mut p = Vec::new();
        if self.observed_hours < 72 {
            p.push("observed for less than 72 hours");
        }
        if self.external_order_refs.is_empty() {
            p.push("no external order reference");
        }
        if self.receipt_ids.is_empty() || self.payout_ref.trim().is_empty() {
            p.push("no reconciled receipt and payout");
        }
        if !self.fee_reconciled {
            p.push("fee handling not reconciled");
        }
        if self.incremental_net_micros <= 0 {
            p.push("no positive incremental net");
        }
        if !self.released_and_verified {
            p.push("release and teardown not verified");
        }
        p
    }

    pub fn is_sufficient(&self) -> bool {
        self.problems().is_empty()
    }
}

/// Which mode a route actually runs in.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RouteMode {
    /// Not evaluated at all.
    Off,
    /// Evaluated and journaled; zero external writes.
    Shadow,
    /// Real writes, because the route is qualified and the broker is live.
    Live,
}

#[derive(Clone, Debug, Serialize)]
pub struct Activation {
    pub route: RouteKey,
    pub mode: RouteMode,
    pub reasons: Vec<Reason>,
}

/// The operator's switches, as the route gate needs them.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct RoutePolicy {
    pub enabled: bool,
    pub live: bool,
    pub enable_import: bool,
    pub enable_export: bool,
    pub enable_cross_market: bool,
    pub approved: Vec<RouteKey>,
    pub paused: Vec<Venue>,
    pub markets: Vec<Venue>,
    /// Venues whose permissionless-protocol caveat the operator acknowledged at setup.
    pub acknowledged: Vec<Venue>,
    /// Export routes the operator runs live to produce their first canary
    /// evidence. Selling only: an import or cross-market route here is ignored.
    pub canary: Vec<RouteKey>,
}

impl RoutePolicy {
    /// Is this route in its canary run? Only an export can be: it buys
    /// nothing, so the worst it can do is sell time at the asked price.
    pub fn is_canary(&self, route: RouteKey) -> bool {
        route.direction() == Direction::Export && self.canary.contains(&route)
    }

    fn direction_on(&self, d: Direction) -> bool {
        match d {
            Direction::Import => self.enable_import,
            Direction::Export => self.enable_export,
            Direction::CrossMarket => self.enable_cross_market,
            Direction::Native => true,
        }
    }
}

/// Decide how a route runs right now. Approval of `a->b` is looked up
/// exactly: the reverse route is a different key.
pub fn activation(
    route: RouteKey,
    policy: &RoutePolicy,
    qualifications: &BTreeMap<RouteKey, Qualification>,
) -> Activation {
    let q = qualifications.get(&route).filter(|q| q.is_sufficient());
    let a = assess(route, q.is_some());
    let mut reasons: Vec<Reason> = Vec::new();
    if route.direction() == Direction::Native {
        return Activation {
            route,
            mode: RouteMode::Live,
            reasons,
        };
    }
    if !policy.enabled || !policy.direction_on(a.direction) {
        reasons.push(Reason::DirectionDisabled);
    }
    if !policy.approved.contains(&route) {
        reasons.push(Reason::RouteNotApproved);
    }
    for v in [route.src, route.dst] {
        if v.is_external() && (policy.paused.contains(&v) || !policy.markets.contains(&v)) {
            reasons.push(Reason::MarketPaused);
        }
    }
    reasons.dedup();
    if !reasons.is_empty() {
        return Activation {
            route,
            mode: RouteMode::Off,
            reasons,
        };
    }
    let hard: Vec<Reason> = a
        .reasons
        .iter()
        .copied()
        .filter(|r| r.is_hard_block())
        .collect();
    if !hard.is_empty() {
        return Activation {
            route,
            mode: RouteMode::Off,
            reasons: hard,
        };
    }
    let mut soft: Vec<Reason> = a
        .reasons
        .iter()
        .copied()
        .filter(|r| !r.is_hard_block())
        .collect();
    soft.retain(|r| match r {
        Reason::NeedsOperatorAcknowledgement => [route.src, route.dst]
            .iter()
            .any(|v| v.is_external() && !policy.acknowledged.contains(v) && needs_ack(*v, route)),
        // A canary that produced paid work proves the account is verified
        // and economically eligible; the adapter's probe keeps checking both
        // on every pass and suspends the market if either lapses.
        Reason::IdentityVerificationRequired | Reason::EconomicEligibilityUnproven => q.is_none(),
        _ => true,
    });
    // A canary run is how evidence comes to exist: everything else about the
    // route must be in order, and only the missing evidence is waived.
    let canary = policy.is_canary(route) && soft.iter().all(|r| *r == Reason::NotQualified);
    let qualified = soft.is_empty() && a.status == RouteStatus::Qualified;
    if policy.live && (qualified || canary) {
        Activation {
            route,
            mode: RouteMode::Live,
            reasons: soft,
        }
    } else {
        Activation {
            route,
            mode: RouteMode::Shadow,
            reasons: soft,
        }
    }
}

fn needs_ack(v: Venue, route: RouteKey) -> bool {
    let Some(f) = facts(v) else {
        return false;
    };
    let side = if v == route.src { &f.demand } else { &f.supply };
    side.caveats.contains(&Reason::NeedsOperatorAcknowledgement)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn r(s: &str) -> RouteKey {
        RouteKey::parse(s).unwrap()
    }

    #[test]
    fn a_canary_runs_an_export_live_and_nothing_else() {
        let golem = r("c0mpute->golem");
        let vast = r("c0mpute->vast");
        let import = r("akash->c0mpute");
        let mut p = RoutePolicy {
            enabled: true,
            live: true,
            enable_import: true,
            enable_export: true,
            enable_cross_market: true,
            approved: vec![golem, vast, import],
            markets: Venue::EXTERNAL.to_vec(),
            canary: vec![golem, vast, import],
            ..RoutePolicy::default()
        };
        let none = BTreeMap::new();
        let mode = |p: &RoutePolicy, k| activation(k, p, &none).mode;
        // The caveat still has to be acknowledged first.
        assert_eq!(mode(&p, golem), RouteMode::Shadow);
        p.acknowledged = Venue::EXTERNAL.to_vec();
        assert_eq!(mode(&p, golem), RouteMode::Live);
        // Buying is never a canary, and an unverified account is not waived.
        assert_eq!(mode(&p, import), RouteMode::Shadow);
        assert_eq!(mode(&p, vast), RouteMode::Shadow);
        p.live = false;
        assert_eq!(mode(&p, golem), RouteMode::Shadow);
        p.live = true;
        p.canary.clear();
        assert_eq!(mode(&p, golem), RouteMode::Shadow);
    }

    #[test]
    fn routes_parse_print_and_know_their_direction() {
        assert_eq!(r("vast->c0mpute").direction(), Direction::Import);
        assert_eq!(r("c0mpute->vast").direction(), Direction::Export);
        assert_eq!(r("vast->akash").direction(), Direction::CrossMarket);
        assert_eq!(r("c0mpute->c0mpute").direction(), Direction::Native);
        assert_eq!(r(" Vast -> C0mpute ").to_string(), "vast->c0mpute");
        assert_eq!(r("vast->akash").reverse(), r("akash->vast"));
        assert!(RouteKey::parse("vast").is_err());
        assert!(RouteKey::parse("vast->moon").is_err());
        let json = serde_json::to_string(&r("akash->livepeer")).unwrap();
        assert_eq!(json, "\"akash->livepeer\"");
        assert_eq!(
            serde_json::from_str::<RouteKey>(&json).unwrap(),
            r("akash->livepeer")
        );
    }

    #[test]
    fn there_are_exactly_56_external_route_assessments() {
        let routes = all_routes();
        assert_eq!(routes.len(), 56);
        let imports = routes
            .iter()
            .filter(|x| x.direction() == Direction::Import)
            .count();
        let exports = routes
            .iter()
            .filter(|x| x.direction() == Direction::Export)
            .count();
        let cross = routes
            .iter()
            .filter(|x| x.direction() == Direction::CrossMarket)
            .count();
        assert_eq!((imports, exports, cross), (7, 7, 42));
        let mut seen = std::collections::BTreeSet::new();
        for route in &routes {
            assert!(seen.insert(*route), "{route} listed twice");
            assert!(!route.is_self_trade());
            let a = assess(*route, false);
            // Documentation alone never makes a route more than a candidate.
            assert_ne!(a.status, RouteStatus::Qualified, "{route}");
            assert!(
                !a.reasons.is_empty(),
                "{route}: an unqualified route must say why"
            );
            assert!(!a.evidence.is_empty(), "{route}: no evidence");
            if a.status == RouteStatus::Candidate {
                assert!(a.reasons.contains(&Reason::NotQualified));
                assert!(a.reasons.iter().all(|x| !x.is_hard_block()));
            } else {
                assert!(a.reasons.iter().any(|x| x.is_hard_block()), "{route}");
            }
        }
    }

    #[test]
    fn the_assessments_match_what_the_terms_say() {
        let status = |s: &str| assess(r(s), false).status;
        let reasons = |s: &str| assess(r(s), false).reasons;
        // Imports.
        assert_eq!(status("akash->c0mpute"), RouteStatus::Candidate);
        assert_eq!(status("livepeer->c0mpute"), RouteStatus::Candidate);
        assert!(reasons("vast->c0mpute").contains(&Reason::TermsProhibitServiceBureau));
        assert!(reasons("salad->c0mpute").contains(&Reason::TermsProhibitResale));
        assert!(reasons("storj->c0mpute").contains(&Reason::NoEnforceableSpendCap));
        assert!(reasons("storj->c0mpute").contains(&Reason::StorageIsNotCompute));
        assert!(reasons("render->c0mpute").contains(&Reason::EnrollmentGated));
        assert!(reasons("golem->c0mpute").contains(&Reason::TermsUnverified));
        // Exports.
        for s in [
            "c0mpute->livepeer",
            "c0mpute->golem",
            "c0mpute->vast",
            "c0mpute->akash",
            "c0mpute->storj",
        ] {
            assert_eq!(status(s), RouteStatus::Candidate, "{s}");
        }
        assert!(reasons("c0mpute->render").contains(&Reason::NoUnattendedControl));
        assert!(reasons("c0mpute->salad").contains(&Reason::NoCashPayout));
        // Cross-market: rented hardware may not be listed where the supplier must own it.
        assert!(reasons("akash->vast").contains(&Reason::TermsRequireOwnedHardware));
        assert!(reasons("akash->storj").contains(&Reason::StorageIsNotCompute));
        assert!(reasons("akash->golem").contains(&Reason::TechnicallyIncompatible));
        assert_eq!(status("akash->livepeer"), RouteStatus::Candidate);
        let cross_candidates: Vec<String> = all_routes()
            .into_iter()
            .filter(|x| {
                x.direction() == Direction::CrossMarket
                    && assess(*x, false).status == RouteStatus::Candidate
            })
            .map(|x| x.to_string())
            .collect();
        assert_eq!(cross_candidates, vec!["akash->livepeer".to_string()]);
    }

    #[test]
    fn a_blocked_route_cannot_be_qualified_into_existence() {
        let a = assess(r("vast->c0mpute"), true);
        assert_eq!(a.status, RouteStatus::Blocked);
        let a = assess(r("akash->c0mpute"), true);
        assert_eq!(a.status, RouteStatus::Qualified);
        assert!(
            assess(r("vast->vast"), true)
                .reasons
                .contains(&Reason::SelfTrade)
        );
        assert_eq!(assess(r("vast->vast"), true).status, RouteStatus::Blocked);
    }

    fn good_q(route: RouteKey) -> Qualification {
        Qualification {
            route,
            qualified_at: 0,
            observed_hours: 72,
            external_order_refs: vec!["dseq-1".to_string()],
            receipt_ids: vec!["r1".to_string()],
            payout_ref: "tx-1".to_string(),
            fee_reconciled: true,
            incremental_net_micros: 1,
            resource: "gpu:0".to_string(),
            released_and_verified: true,
        }
    }

    #[test]
    fn approval_never_implies_the_reverse_and_live_needs_qualification() {
        let export = r("c0mpute->akash");
        let import = r("akash->c0mpute");
        let mut policy = RoutePolicy {
            enabled: true,
            live: true,
            enable_import: true,
            enable_export: true,
            enable_cross_market: false,
            approved: vec![export],
            paused: vec![],
            markets: Venue::EXTERNAL.to_vec(),
            acknowledged: vec![],
            canary: vec![],
        };
        let none = BTreeMap::new();
        // Approved but unacknowledged and unqualified: shadow only.
        let a = activation(export, &policy, &none);
        assert_eq!(a.mode, RouteMode::Shadow);
        assert!(
            a.reasons.contains(&Reason::NotQualified)
                && a.reasons.contains(&Reason::NeedsOperatorAcknowledgement)
        );
        // The reverse was never approved.
        let a = activation(import, &policy, &none);
        assert_eq!(a.mode, RouteMode::Off);
        assert_eq!(a.reasons, vec![Reason::RouteNotApproved]);
        // Acknowledged and qualified: live.
        policy.acknowledged.push(Venue::Akash);
        let mut q = BTreeMap::new();
        q.insert(export, good_q(export));
        assert_eq!(activation(export, &policy, &q).mode, RouteMode::Live);
        // Thin evidence does not qualify.
        let mut thin = good_q(export);
        thin.observed_hours = 71;
        assert!(!thin.is_sufficient());
        q.insert(export, thin);
        assert_eq!(activation(export, &policy, &q).mode, RouteMode::Shadow);
        // Shadow broker mode never goes live, whatever the evidence.
        q.insert(export, good_q(export));
        policy.live = false;
        assert_eq!(activation(export, &policy, &q).mode, RouteMode::Shadow);
        // A paused market, a disabled direction and a blocked route are off.
        policy.live = true;
        policy.paused.push(Venue::Akash);
        assert_eq!(
            activation(export, &policy, &q).reasons,
            vec![Reason::MarketPaused]
        );
        policy.paused.clear();
        policy.enable_export = false;
        assert_eq!(
            activation(export, &policy, &q).reasons,
            vec![Reason::DirectionDisabled]
        );
        policy.enable_export = true;
        policy.approved.push(r("vast->c0mpute"));
        let blocked = activation(r("vast->c0mpute"), &policy, &q);
        assert_eq!(blocked.mode, RouteMode::Off);
        assert!(
            blocked
                .reasons
                .contains(&Reason::TermsProhibitServiceBureau)
        );
        // A setup caveat (identity verification) is cleared by qualification.
        let vast = r("c0mpute->vast");
        policy.approved.push(vast);
        assert_eq!(activation(vast, &policy, &q).mode, RouteMode::Shadow);
        q.insert(vast, good_q(vast));
        assert_eq!(activation(vast, &policy, &q).mode, RouteMode::Live);
        // Native is never gated.
        assert_eq!(
            activation(r("c0mpute->c0mpute"), &RoutePolicy::default(), &none).mode,
            RouteMode::Live
        );
    }
}
