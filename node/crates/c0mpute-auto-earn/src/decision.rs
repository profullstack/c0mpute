//! The decision engine: for one resource, compare every feasible use of it
//! (each approved export venue, native work, staying idle) and pick one.
//!
//! Pure and deterministic: candidates in, a [`Decision`] out, with the chosen
//! action and every rejected alternative with a reason code. Nothing here
//! talks to a market; the broker executes the decision and verifies it.
//!
//! The rules, from the PRD:
//!
//! * A listed ask is not a sale: receipts are expected values, win
//!   probability times billable utilization times the price.
//! * Reject nonpositive incremental profit and margins under the floor.
//!   `margin = operator net / gross`; for one percentage fee `f`, cost `C`
//!   and target `m` the gross floor is `C / (1 - f - m)`, rounded up to the
//!   tick. Never bid below the floor to win volume.
//! * Configurable prices pick the eligible tick with the highest expected
//!   net; fixed rewards only control admission.
//! * Native wins ties. Switch only when the improvement after transition
//!   costs exceeds the switch gain for two fresh samples and the dwell time
//!   has passed; withdrawing an unsafe uncommitted offer skips the dwell.
//! * Binding work is never interrupted.

use serde::{Deserialize, Serialize};

use crate::money::{
    BPS, Micros, bps_floor, gross_floor, margin_bps_rounded, margin_meets, operator_net,
};
use crate::routes::RouteKey;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct DecisionPolicy {
    pub min_net_margin_bps: u64,
    pub switch_gain_bps: u64,
    pub min_dwell_secs: i64,
    pub max_quote_age_secs: i64,
    pub native_wins_ties: bool,
    /// Fresh samples a better alternative must show before a switch.
    pub fresh_samples_to_switch: u32,
}

impl Default for DecisionPolicy {
    fn default() -> Self {
        Self {
            min_net_margin_bps: 1500,
            switch_gain_bps: 1000,
            min_dwell_secs: 900,
            max_quote_age_secs: 180,
            native_wins_ties: true,
            fresh_samples_to_switch: 2,
        }
    }
}

/// How a venue prices this resource.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Pricing {
    /// We set the ask. `peer_ask` is the comparable price seen on the venue;
    /// the fill chances are observed (or conservative) win probabilities.
    Configurable {
        tick: Micros,
        peer_ask: Option<Micros>,
        fill_at_or_below_peer_bps: u64,
        fill_above_peer_bps: u64,
    },
    /// The venue pays a set rate; we can only take it or leave it.
    FixedReward { rate_per_hour: Micros },
    /// Native c0mpute demand at the price the node's own listing earns.
    Native { rate_per_hour: Micros },
}

/// One possible use of the resource for the next term.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Candidate {
    pub route: RouteKey,
    pub pricing: Pricing,
    /// Share of an offered hour expected to be billable, in basis points.
    pub utilization_bps: u64,
    pub external_commission_bps: u64,
    /// The c0mpute fee, charged once and only where an authorized path collects it.
    pub c0mpute_fee_bps: u64,
    /// All-in cost of an hour under load over the binding term (electricity at
    /// the term's peak tariff, wear, rental allocation, transfer, gas, FX
    /// spread, failure risk).
    pub cost_per_hour: Micros,
    /// One-off cost of moving the resource onto this venue.
    pub transition_cost: Micros,
    pub term_hours: u64,
    /// When the price inputs were observed.
    pub quote_at: i64,
    pub low_confidence: bool,
    /// The reward is verified cash (or a liquid asset with a fresh
    /// conversion). Points, projected earnings and token rewards are not.
    pub cash: bool,
    /// A reason code that makes this candidate ineligible right now.
    pub blocked: Option<String>,
}

/// A candidate with its numbers worked out.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Scored {
    pub route: RouteKey,
    /// The ask to post, for a configurable price.
    pub ask_per_hour: Option<Micros>,
    pub floor_per_hour: Option<Micros>,
    /// Per billable hour, if filled.
    pub gross_per_hour: Micros,
    pub commission_per_hour: Micros,
    pub platform_fee_per_hour: Micros,
    pub cost_per_hour: Micros,
    pub operator_net_per_hour: i64,
    pub margin_bps: i64,
    /// Operator net per offered hour after win chance and utilization.
    pub expected_net_per_hour: i64,
    pub fill_bps: u64,
    pub low_confidence: bool,
    pub quote_at: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum Action {
    /// No eligible opportunity: stay idle and keep watching.
    Idle,
    Keep {
        route: RouteKey,
    },
    Offer {
        route: RouteKey,
        ask_per_hour: Option<Micros>,
    },
    Reprice {
        route: RouteKey,
        ask_per_hour: Micros,
    },
    /// Take an uncommitted offer down (it became unsafe or unprofitable).
    Withdraw {
        route: RouteKey,
    },
    Switch {
        from: RouteKey,
        to: RouteKey,
        ask_per_hour: Option<Micros>,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Rejected {
    pub route: RouteKey,
    pub code: String,
    pub detail: String,
}

/// What the resource is doing now.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Current {
    pub route: RouteKey,
    pub ask_per_hour: Option<Micros>,
    pub since: i64,
    /// A binding contract holds the resource: honor it, do not move.
    pub committed: bool,
}

/// What the engine remembers between evaluations of one resource.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SwitchMemory {
    pub challenger: Option<RouteKey>,
    pub fresh_samples: u32,
    pub last_quote_at: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Decision {
    pub resource: String,
    pub at: i64,
    pub action: Action,
    pub reason: String,
    pub chosen: Option<Scored>,
    pub rejected: Vec<Rejected>,
    pub considered: Vec<Scored>,
    pub inputs: Vec<Candidate>,
}

fn reject(route: RouteKey, code: &str, detail: String) -> Rejected {
    Rejected {
        route,
        code: code.to_string(),
        detail,
    }
}

fn expected(net_if_filled: i64, fill_bps: u64, utilization_bps: u64) -> i64 {
    let n = net_if_filled as i128 * fill_bps as i128 * utilization_bps as i128;
    (n / (BPS as i128 * BPS as i128)) as i64
}

fn score_at(
    c: &Candidate,
    gross: Micros,
    ask: Option<Micros>,
    floor: Option<Micros>,
    fill_bps: u64,
) -> Scored {
    let commission = bps_floor(gross, c.external_commission_bps);
    let fee = bps_floor(gross, c.c0mpute_fee_bps);
    let net = operator_net(gross, commission + fee, c.cost_per_hour);
    Scored {
        route: c.route,
        ask_per_hour: ask,
        floor_per_hour: floor,
        gross_per_hour: gross,
        commission_per_hour: commission,
        platform_fee_per_hour: fee,
        cost_per_hour: c.cost_per_hour,
        operator_net_per_hour: net,
        margin_bps: margin_bps_rounded(net, gross),
        expected_net_per_hour: expected(net, fill_bps, c.utilization_bps),
        fill_bps,
        low_confidence: c.low_confidence,
        quote_at: c.quote_at,
    }
}

/// Work out one candidate, or say why it is out.
pub fn score(c: &Candidate, policy: &DecisionPolicy, now: i64) -> Result<Scored, Rejected> {
    if let Some(code) = &c.blocked {
        return Err(reject(c.route, code, "ineligible".to_string()));
    }
    if now - c.quote_at > policy.max_quote_age_secs {
        return Err(reject(
            c.route,
            "quote_stale",
            format!("quote is {} s old", now - c.quote_at),
        ));
    }
    if !c.cash {
        return Err(reject(
            c.route,
            "no_cash_value",
            "reward is not verified cash; excluded from cash optimization".to_string(),
        ));
    }
    let fees = c.external_commission_bps + c.c0mpute_fee_bps;
    match &c.pricing {
        Pricing::Configurable {
            tick,
            peer_ask,
            fill_at_or_below_peer_bps,
            fill_above_peer_bps,
        } => {
            let floor = match gross_floor(c.cost_per_hour, fees, policy.min_net_margin_bps, *tick) {
                Ok(f) => f,
                Err(e) => return Err(reject(c.route, "invalid_denominator", e.to_string())),
            };
            // Eligible ticks: the floor, the peer price, and one tick under the peer.
            let mut asks: Vec<(Micros, u64)> = Vec::new();
            match peer_ask {
                Some(peer) => {
                    asks.push((
                        floor,
                        if floor <= *peer {
                            *fill_at_or_below_peer_bps
                        } else {
                            *fill_above_peer_bps
                        },
                    ));
                    if *peer >= floor {
                        asks.push((*peer, *fill_at_or_below_peer_bps));
                    }
                    if peer.saturating_sub(*tick) >= floor && *tick > 0 {
                        asks.push((peer - tick, *fill_at_or_below_peer_bps));
                    }
                }
                None => asks.push((floor, *fill_above_peer_bps)),
            }
            let mut best: Option<Scored> = None;
            for (ask, fill) in asks {
                let s = score_at(c, ask, Some(ask), Some(floor), fill);
                let better = match &best {
                    None => true,
                    Some(b) => {
                        s.expected_net_per_hour > b.expected_net_per_hour
                            || (s.expected_net_per_hour == b.expected_net_per_hour
                                && s.gross_per_hour > b.gross_per_hour)
                    }
                };
                if better {
                    best = Some(s);
                }
            }
            let s = match best {
                Some(s) => s,
                None => return Err(reject(c.route, "no_eligible_tick", String::new())),
            };
            if s.operator_net_per_hour <= 0 || s.expected_net_per_hour <= 0 {
                return Err(reject(
                    c.route,
                    "nonpositive_profit",
                    format!("expected net {} per hour", s.expected_net_per_hour),
                ));
            }
            Ok(s)
        }
        Pricing::FixedReward { rate_per_hour } | Pricing::Native { rate_per_hour } => {
            let s = score_at(c, *rate_per_hour, None, None, BPS);
            if s.operator_net_per_hour <= 0 {
                return Err(reject(
                    c.route,
                    "nonpositive_profit",
                    format!("net {} per hour", s.operator_net_per_hour),
                ));
            }
            if !margin_meets(
                s.operator_net_per_hour,
                s.gross_per_hour,
                policy.min_net_margin_bps,
            ) {
                return Err(reject(
                    c.route,
                    "below_margin_floor",
                    format!(
                        "margin {} bps under the {} bps floor",
                        s.margin_bps, policy.min_net_margin_bps
                    ),
                ));
            }
            Ok(s)
        }
    }
}

fn is_native(route: RouteKey) -> bool {
    !route.src.is_external() && !route.dst.is_external()
}

/// Decide what one resource should do next.
pub fn decide(
    resource: &str,
    candidates: &[Candidate],
    current: Option<&Current>,
    memory: &mut SwitchMemory,
    policy: &DecisionPolicy,
    now: i64,
) -> Decision {
    let mut considered: Vec<Scored> = Vec::new();
    let mut rejected: Vec<Rejected> = Vec::new();
    for c in candidates {
        match score(c, policy, now) {
            Ok(s) => considered.push(s),
            Err(r) => rejected.push(r),
        }
    }
    // Highest expected net first; native wins a tie; then a stable route order.
    considered.sort_by(|a, b| {
        b.expected_net_per_hour
            .cmp(&a.expected_net_per_hour)
            .then_with(|| {
                if policy.native_wins_ties {
                    is_native(b.route).cmp(&is_native(a.route))
                } else {
                    std::cmp::Ordering::Equal
                }
            })
            .then_with(|| a.route.cmp(&b.route))
    });
    let best = considered.first().cloned();
    let transition_cost = |route: RouteKey| {
        candidates
            .iter()
            .find(|c| c.route == route)
            .map(|c| (c.transition_cost, c.term_hours.max(1)))
    };

    let make = |action: Action,
                reason: &str,
                chosen: Option<Scored>,
                considered: Vec<Scored>,
                rejected: Vec<Rejected>| Decision {
        resource: resource.to_string(),
        at: now,
        action,
        reason: reason.to_string(),
        chosen,
        rejected,
        considered,
        inputs: candidates.to_vec(),
    };

    let Some(cur) = current else {
        memory.challenger = None;
        memory.fresh_samples = 0;
        return match best {
            Some(b) => {
                let action = Action::Offer {
                    route: b.route,
                    ask_per_hour: b.ask_per_hour,
                };
                make(action, "best_expected_net", Some(b), considered, rejected)
            }
            None => make(
                Action::Idle,
                "no_eligible_opportunity",
                None,
                considered,
                rejected,
            ),
        };
    };

    let cur_scored = considered.iter().find(|s| s.route == cur.route).cloned();

    if cur.committed {
        // Existing fixed contracts continue whatever the numbers say now.
        memory.challenger = None;
        memory.fresh_samples = 0;
        let reason = if cur_scored.is_some() {
            "committed_honor_obligation"
        } else {
            "committed_unprofitable_no_renewal"
        };
        return make(
            Action::Keep { route: cur.route },
            reason,
            cur_scored,
            considered,
            rejected,
        );
    }

    let Some(cur_s) = cur_scored else {
        // The current uncommitted offer is no longer safe or profitable:
        // withdraw it now, without waiting out the dwell time.
        memory.challenger = None;
        memory.fresh_samples = 0;
        return make(
            Action::Withdraw { route: cur.route },
            "current_offer_no_longer_eligible",
            None,
            considered,
            rejected,
        );
    };

    let Some(b) = best else {
        return make(
            Action::Withdraw { route: cur.route },
            "no_eligible_opportunity",
            None,
            considered,
            rejected,
        );
    };

    if b.route == cur.route {
        memory.challenger = None;
        memory.fresh_samples = 0;
        return match (b.ask_per_hour, cur.ask_per_hour) {
            (Some(new), Some(old)) if new != old => make(
                Action::Reprice {
                    route: cur.route,
                    ask_per_hour: new,
                },
                "price_inputs_changed",
                Some(b),
                considered,
                rejected,
            ),
            (Some(new), None) => make(
                Action::Reprice {
                    route: cur.route,
                    ask_per_hour: new,
                },
                "price_inputs_changed",
                Some(b),
                considered,
                rejected,
            ),
            _ => make(
                Action::Keep { route: cur.route },
                "still_best",
                Some(b),
                considered,
                rejected,
            ),
        };
    }

    // A different venue looks better. Count fresh samples of the same challenger.
    if memory.challenger == Some(b.route) {
        if b.quote_at > memory.last_quote_at {
            memory.fresh_samples += 1;
            memory.last_quote_at = b.quote_at;
        }
    } else {
        memory.challenger = Some(b.route);
        memory.fresh_samples = 1;
        memory.last_quote_at = b.quote_at;
    }

    let (t_cost, t_hours) = transition_cost(b.route).unwrap_or((0, 1));
    let amortized = (t_cost / t_hours) as i64;
    let gain = b.expected_net_per_hour - amortized - cur_s.expected_net_per_hour;
    let needed = (cur_s.expected_net_per_hour.max(0) as i128 * policy.switch_gain_bps as i128
        / BPS as i128) as i64;
    let keep = |reason: &str, considered: Vec<Scored>, rejected: Vec<Rejected>| {
        // Staying put, but the ask may still need to follow the market.
        match (cur_s.ask_per_hour, cur.ask_per_hour) {
            (Some(new), Some(old)) if new != old => make(
                Action::Reprice {
                    route: cur.route,
                    ask_per_hour: new,
                },
                reason,
                Some(cur_s.clone()),
                considered,
                rejected,
            ),
            _ => make(
                Action::Keep { route: cur.route },
                reason,
                Some(cur_s.clone()),
                considered,
                rejected,
            ),
        }
    };
    if gain <= needed {
        return keep("switch_gain_below_threshold", considered, rejected);
    }
    if memory.fresh_samples < policy.fresh_samples_to_switch {
        return keep("awaiting_second_fresh_sample", considered, rejected);
    }
    if now - cur.since < policy.min_dwell_secs {
        return keep("dwell_time_not_elapsed", considered, rejected);
    }
    memory.challenger = None;
    memory.fresh_samples = 0;
    let action = Action::Switch {
        from: cur.route,
        to: b.route,
        ask_per_hour: b.ask_per_hour,
    };
    make(
        action,
        "better_after_transition_costs",
        Some(b),
        considered,
        rejected,
    )
}

/// Rank funded resale opportunities: expected incremental net per budget
/// dollar, then per occupied resource-hour. Worst-case liability is checked
/// by the budget, independently of this ranking.
pub fn rank_resale(mut ops: Vec<ResaleOpportunity>) -> Vec<ResaleOpportunity> {
    ops.retain(|o| o.expected_net > 0 && o.budget_cost > 0);
    ops.sort_by(|a, b| {
        let lhs = a.expected_net as i128 * b.budget_cost as i128;
        let rhs = b.expected_net as i128 * a.budget_cost as i128;
        rhs.cmp(&lhs)
            .then_with(|| {
                let l = a.expected_net as i128 * b.resource_hours.max(1) as i128;
                let r = b.expected_net as i128 * a.resource_hours.max(1) as i128;
                r.cmp(&l)
            })
            .then_with(|| a.id.cmp(&b.id))
    });
    ops
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResaleOpportunity {
    pub id: String,
    pub route: RouteKey,
    pub expected_net: i64,
    /// Gross spend the budget must hold for it.
    pub budget_cost: Micros,
    pub resource_hours: u64,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::money::parse_usd;

    fn usd(s: &str) -> Micros {
        parse_usd(s).unwrap()
    }

    fn r(s: &str) -> RouteKey {
        RouteKey::parse(s).unwrap()
    }

    fn vast(cost: &str, peer: &str, at: i64) -> Candidate {
        Candidate {
            route: r("c0mpute->vast"),
            pricing: Pricing::Configurable {
                tick: 10_000,
                peer_ask: Some(usd(peer)),
                fill_at_or_below_peer_bps: 8000,
                fill_above_peer_bps: 1000,
            },
            utilization_bps: 10_000,
            external_commission_bps: 500,
            c0mpute_fee_bps: 500,
            cost_per_hour: usd(cost),
            transition_cost: 0,
            term_hours: 1,
            quote_at: at,
            low_confidence: false,
            cash: true,
            blocked: None,
        }
    }

    fn native(rate: &str, cost: &str, at: i64) -> Candidate {
        Candidate {
            route: r("c0mpute->c0mpute"),
            pricing: Pricing::Native {
                rate_per_hour: usd(rate),
            },
            utilization_bps: 10_000,
            external_commission_bps: 0,
            c0mpute_fee_bps: 500,
            cost_per_hour: usd(cost),
            transition_cost: 0,
            term_hours: 1,
            quote_at: at,
            low_confidence: false,
            cash: true,
            blocked: None,
        }
    }

    /// PRD section 5: 0.40 gross, 10% combined fee, 0.28 cost: floor 0.38 at
    /// a 15% target. When costs rise to 0.34 the floor is 0.46: reprice, or
    /// withdraw when the market will not pay it. A fixed contract continues.
    #[test]
    fn the_prd_floor_fixture_reprices_or_withdraws_without_prompting() {
        let p = DecisionPolicy::default();
        let mut mem = SwitchMemory::default();
        let d = decide(
            "gpu:0",
            &[vast("0.28", "0.40", 100)],
            None,
            &mut mem,
            &p,
            100,
        );
        let s = d.chosen.clone().unwrap();
        assert_eq!(s.floor_per_hour, Some(usd("0.38")));
        // Undercutting the 0.40 peer by a tick wins on expected net? No: same
        // fill chance at or below the peer, so the higher ask (the peer price) wins.
        assert_eq!(
            d.action,
            Action::Offer {
                route: r("c0mpute->vast"),
                ask_per_hour: Some(usd("0.40"))
            }
        );
        assert_eq!(s.operator_net_per_hour, 80_000);
        assert_eq!(s.margin_bps, 2000);

        // Costs rise to 0.34: the floor is 0.46, above the 0.40 peer.
        let cur = Current {
            route: r("c0mpute->vast"),
            ask_per_hour: Some(usd("0.40")),
            since: 100,
            committed: false,
        };
        let d = decide(
            "gpu:0",
            &[vast("0.34", "0.40", 160)],
            Some(&cur),
            &mut mem,
            &p,
            160,
        );
        assert_eq!(d.chosen.as_ref().unwrap().floor_per_hour, Some(usd("0.46")));
        assert_eq!(
            d.action,
            Action::Reprice {
                route: r("c0mpute->vast"),
                ask_per_hour: usd("0.46")
            }
        );

        // With a tariff spike to 0.60 the floor is above anything that fills: withdraw.
        let mut spike = vast("0.60", "0.40", 220);
        if let Pricing::Configurable {
            fill_above_peer_bps,
            ..
        } = &mut spike.pricing
        {
            *fill_above_peer_bps = 0;
        }
        let d = decide("gpu:0", &[spike.clone()], Some(&cur), &mut mem, &p, 220);
        assert_eq!(
            d.action,
            Action::Withdraw {
                route: r("c0mpute->vast")
            }
        );
        assert_eq!(d.rejected[0].code, "nonpositive_profit");

        // The same spike under a binding contract: the contract continues.
        let committed = Current {
            committed: true,
            ..cur.clone()
        };
        let d = decide("gpu:0", &[spike], Some(&committed), &mut mem, &p, 220);
        assert_eq!(
            d.action,
            Action::Keep {
                route: r("c0mpute->vast")
            }
        );
        assert_eq!(d.reason, "committed_unprofitable_no_renewal");
    }

    #[test]
    fn never_bids_below_the_floor_to_win_volume() {
        let p = DecisionPolicy::default();
        let mut mem = SwitchMemory::default();
        // Peers sell at 0.30, under our 0.38 floor: we ask the floor or nothing.
        let d = decide("gpu:0", &[vast("0.28", "0.30", 0)], None, &mut mem, &p, 0);
        match d.action {
            Action::Offer {
                ask_per_hour: Some(ask),
                ..
            } => assert!(ask >= usd("0.38")),
            other => panic!("unexpected {other:?}"),
        }
        for s in &d.considered {
            assert!(s.ask_per_hour.unwrap() >= s.floor_per_hour.unwrap());
        }
    }

    #[test]
    fn stale_quotes_points_and_blocked_venues_are_rejected_with_codes() {
        let p = DecisionPolicy::default();
        let mut mem = SwitchMemory::default();
        let mut salad = vast("0.10", "0.40", 1000);
        salad.route = r("c0mpute->salad");
        salad.cash = false;
        let mut render = vast("0.10", "0.40", 1000);
        render.route = r("c0mpute->render");
        render.blocked = Some("enrollment_gated".to_string());
        let stale = vast("0.10", "0.40", 1000 - 181);
        let d = decide("gpu:0", &[salad, render, stale], None, &mut mem, &p, 1000);
        assert_eq!(d.action, Action::Idle);
        assert_eq!(d.reason, "no_eligible_opportunity");
        let codes: Vec<&str> = d.rejected.iter().map(|x| x.code.as_str()).collect();
        assert_eq!(
            codes,
            vec!["no_cash_value", "enrollment_gated", "quote_stale"]
        );
    }

    #[test]
    fn native_wins_ties_and_fixed_rewards_only_control_admission() {
        let p = DecisionPolicy::default();
        let mut mem = SwitchMemory::default();
        let mut storj = native("0.40", "0.28", 0);
        storj.route = r("c0mpute->storj");
        storj.pricing = Pricing::FixedReward {
            rate_per_hour: usd("0.40"),
        };
        let d = decide(
            "disk",
            &[storj.clone(), native("0.40", "0.28", 0)],
            None,
            &mut mem,
            &p,
            0,
        );
        assert_eq!(
            d.action,
            Action::Offer {
                route: r("c0mpute->c0mpute"),
                ask_per_hour: None
            }
        );
        // A fixed reward under the margin floor is not admitted.
        let mut thin = storj;
        thin.cost_per_hour = usd("0.34");
        let d = decide("disk", &[thin], None, &mut mem, &p, 0);
        assert_eq!(d.action, Action::Idle);
        assert_eq!(d.rejected[0].code, "below_margin_floor");
    }

    #[test]
    fn switching_needs_the_gain_two_fresh_samples_and_the_dwell_time() {
        let p = DecisionPolicy::default();
        let mut mem = SwitchMemory::default();
        let cur = Current {
            route: r("c0mpute->c0mpute"),
            ask_per_hour: None,
            since: 0,
            committed: false,
        };
        let nat = |at| native("0.40", "0.28", at);
        // Vast would net more than 10% above native: 0.50 peer.
        let better = |at| vast("0.28", "0.50", at);
        // First sample: not yet.
        let d = decide(
            "gpu:0",
            &[nat(1000), better(1000)],
            Some(&cur),
            &mut mem,
            &p,
            1000,
        );
        assert_eq!(
            d.action,
            Action::Keep {
                route: r("c0mpute->c0mpute")
            }
        );
        assert_eq!(d.reason, "awaiting_second_fresh_sample");
        // The same quote seen again is not a fresh sample.
        let d = decide(
            "gpu:0",
            &[nat(1030), better(1000)],
            Some(&cur),
            &mut mem,
            &p,
            1030,
        );
        assert_eq!(d.reason, "awaiting_second_fresh_sample");
        // A second fresh sample, and the dwell time (900 s since 0) has passed: switch.
        let d = decide(
            "gpu:0",
            &[nat(1060), better(1060)],
            Some(&cur),
            &mut mem,
            &p,
            1060,
        );
        assert_eq!(
            d.action,
            Action::Switch {
                from: r("c0mpute->c0mpute"),
                to: r("c0mpute->vast"),
                ask_per_hour: Some(usd("0.50"))
            }
        );

        // Inside the dwell time nothing moves, however good it looks.
        let mut mem = SwitchMemory::default();
        let young = Current {
            since: 900,
            ..cur.clone()
        };
        decide(
            "gpu:0",
            &[nat(1000), better(1000)],
            Some(&young),
            &mut mem,
            &p,
            1000,
        );
        let d = decide(
            "gpu:0",
            &[nat(1060), better(1060)],
            Some(&young),
            &mut mem,
            &p,
            1060,
        );
        assert_eq!(d.reason, "dwell_time_not_elapsed");

        // A gain under 10% never switches: no oscillation between near-equals.
        let mut mem = SwitchMemory::default();
        let slight = |at| vast("0.28", "0.46", at);
        for at in [2000, 2060, 2120, 2180] {
            let d = decide(
                "gpu:0",
                &[nat(at), slight(at)],
                Some(&cur),
                &mut mem,
                &p,
                at,
            );
            assert_eq!(
                d.action,
                Action::Keep {
                    route: r("c0mpute->c0mpute")
                }
            );
            assert_eq!(d.reason, "switch_gain_below_threshold");
        }
    }

    #[test]
    fn transition_costs_count_against_a_switch() {
        let p = DecisionPolicy::default();
        let cur = Current {
            route: r("c0mpute->c0mpute"),
            ask_per_hour: None,
            since: 0,
            committed: false,
        };
        let mut mem = SwitchMemory::default();
        let mut pricey = vast("0.28", "0.50", 5000);
        pricey.transition_cost = usd("0.20");
        decide(
            "gpu:0",
            &[native("0.40", "0.28", 5000), pricey.clone()],
            Some(&cur),
            &mut mem,
            &p,
            5000,
        );
        pricey.quote_at = 5060;
        let d = decide(
            "gpu:0",
            &[native("0.40", "0.28", 5060), pricey],
            Some(&cur),
            &mut mem,
            &p,
            5060,
        );
        assert_eq!(d.reason, "switch_gain_below_threshold");
    }

    #[test]
    fn every_decision_records_its_inputs_and_alternatives() {
        let p = DecisionPolicy::default();
        let mut mem = SwitchMemory::default();
        let d = decide(
            "gpu:0",
            &[native("0.40", "0.28", 0), vast("0.28", "0.40", 0)],
            None,
            &mut mem,
            &p,
            0,
        );
        assert_eq!(d.inputs.len(), 2);
        assert_eq!(d.considered.len(), 2);
        let json = serde_json::to_string(&d).unwrap();
        let back: Decision = serde_json::from_str(&json).unwrap();
        assert_eq!(back, d);
    }

    #[test]
    fn resale_ranks_by_net_per_budget_dollar() {
        let op = |id: &str, net: i64, cost: &str, hours: u64| ResaleOpportunity {
            id: id.to_string(),
            route: r("akash->c0mpute"),
            expected_net: net,
            budget_cost: usd(cost),
            resource_hours: hours,
        };
        let ranked = rank_resale(vec![
            op("a", 180_000, "0.45", 2),
            op("b", 300_000, "2.00", 2),
            op("c", -1, "0.10", 1),
            op("d", 180_000, "0.45", 1),
        ]);
        let ids: Vec<&str> = ranked.iter().map(|o| o.id.as_str()).collect();
        assert_eq!(ids, vec!["d", "a", "b"]);
    }
}
