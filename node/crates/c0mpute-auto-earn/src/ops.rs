//! What the `c0mpute markets` commands do, as plain functions over the
//! config and the persisted state. The CLI binary only parses arguments,
//! loads and saves files, and prints what these return.
//!
//! Every command has a text form for people and a JSON form (`--json`) for
//! scripts. None of them prompts.

use std::collections::BTreeMap;

use serde::Serialize;
use serde_json::{Value, json};

use crate::adapter::{CapabilityMatrix, Health, MarketSide, OpStatus, Operation, Probe};
use crate::broker::BrokerState;
use crate::budget::BudgetStatus;
use crate::config::AutoEarnConfig;
use crate::money::{format_bps, format_signed, format_usd, parse_usd};
use crate::routes::{
    Direction, Qualification, RouteKey, RouteMode, RouteStatus, activation, all_routes, assess,
};
use crate::sim::{SimReport, run_standard};
use crate::tz::{Date, Weekday, Zone};
use crate::venue::{Venue, facts};

/// A command's result: what to print, and the same thing as JSON.
#[derive(Clone, Debug)]
pub struct Output {
    pub text: String,
    pub json: Value,
}

impl Output {
    pub fn render(&self, as_json: bool) -> String {
        if as_json {
            serde_json::to_string_pretty(&self.json).unwrap_or_else(|_| "{}".to_string())
        } else {
            self.text.clone()
        }
    }
}

fn to_value<T: Serialize>(v: &T) -> Value {
    serde_json::to_value(v).unwrap_or(Value::Null)
}

fn local_time(zone: &Zone, utc: i64) -> String {
    let local = utc + zone.offset_at(utc);
    let d = Date::from_days(local.div_euclid(86_400));
    let secs = local.rem_euclid(86_400);
    format!(
        "{d} {:02}:{:02} {}",
        secs / 3600,
        (secs % 3600) / 60,
        zone.name()
    )
}

fn qmap(qualifications: &[Qualification]) -> BTreeMap<RouteKey, Qualification> {
    qualifications
        .iter()
        .filter(|q| q.is_sufficient())
        .map(|q| (q.route, q.clone()))
        .collect()
}

fn side_summary(m: &CapabilityMatrix, side: MarketSide) -> String {
    let count = |s: OpStatus| {
        m.entries
            .iter()
            .filter(|e| e.side == side && e.status == s)
            .count()
    };
    format!(
        "{} live, {} observe-only, {} disabled, {} blocked",
        count(OpStatus::Live),
        count(OpStatus::ObserveOnly),
        count(OpStatus::Disabled),
        count(OpStatus::Blocked)
    )
}

/// `c0mpute markets list`: the seven markets, what each adapter can do, and
/// whether anything about it has been verified.
pub fn list(cfg: &AutoEarnConfig, matrices: &[CapabilityMatrix]) -> Output {
    let mut text = String::new();
    let mut items = Vec::new();
    for v in Venue::EXTERNAL {
        let Some(f) = facts(v) else {
            continue;
        };
        let m = matrices.iter().find(|m| m.venue == v);
        let enabled = cfg.markets.iter().any(|x| Venue::parse(x) == Some(v));
        let paused = cfg.paused.iter().any(|x| Venue::parse(x) == Some(v));
        let state = if !enabled {
            "not in [auto_earn] markets"
        } else if paused {
            "paused"
        } else {
            "enabled"
        };
        text.push_str(&format!(
            "{v}  ({state})\n  pinned: {}\n  platform: {}\n",
            f.pinned, f.platform
        ));
        if let Some(m) = m {
            text.push_str(&format!(
                "  verified: {}\n",
                if m.verified {
                    "yes (canary evidence on record)"
                } else {
                    "no (unverified: no canary evidence)"
                }
            ));
            text.push_str(&format!(
                "  as supplier: {}\n  as buyer:    {}\n",
                side_summary(m, MarketSide::Supply),
                side_summary(m, MarketSide::Demand)
            ));
        }
        text.push_str(&format!("  payout: {}\n", f.supply.payout));
        items.push(json!({
            "market": v.as_str(),
            "state": state,
            "pinned": f.pinned,
            "platform": f.platform,
            "verified": m.map(|m| m.verified).unwrap_or(false),
            "payee": f.supply.payee,
            "payout": f.supply.payout,
            "pooling_permitted": f.pooling_permitted,
            "accepts_rented_hardware": f.supply_accepts_rented,
            "capabilities": m.map(to_value).unwrap_or(Value::Null),
        }));
    }
    Output {
        text,
        json: json!({ "markets": items, "evidence_date": crate::venue::EVIDENCE_DATE }),
    }
}

/// The capability matrix as a Markdown table (operator docs).
pub fn capability_markdown(matrices: &[CapabilityMatrix]) -> String {
    let mut out = String::new();
    for m in matrices {
        out.push_str(&format!(
            "### {} (`{}`)\n\nPinned: {}. {}\n\n",
            m.venue,
            m.venue,
            m.pinned,
            if m.verified {
                "Verified by canary."
            } else {
                "**Unverified**: no canary evidence."
            }
        ));
        out.push_str("| Operation | As supplier | As buyer |\n|---|---|---|\n");
        for op in Operation::ALL {
            let cell = |side: MarketSide| match m.status(side, op) {
                Some(c) => format!("{}: {}", c.status.as_str(), c.reason.replace('|', "/")),
                None => "blocked: not implemented".to_string(),
            };
            out.push_str(&format!(
                "| {} | {} | {} |\n",
                op.as_str(),
                cell(MarketSide::Supply),
                cell(MarketSide::Demand)
            ));
        }
        out.push('\n');
    }
    out
}

/// `c0mpute markets routes`: all 56 directed routes, their status, why, and
/// the mode each one would run in under the current config.
pub fn routes(cfg: &AutoEarnConfig, qualifications: &[Qualification]) -> Output {
    let policy = cfg.route_policy();
    let q = qmap(qualifications);
    let mut text = String::new();
    let mut items = Vec::new();
    let mut counts: BTreeMap<&'static str, usize> = BTreeMap::new();
    for route in all_routes() {
        let a = assess(route, q.contains_key(&route));
        let act = activation(route, &policy, &q);
        let status = match a.status {
            RouteStatus::Qualified => "qualified",
            RouteStatus::Candidate => "candidate (unverified)",
            RouteStatus::Blocked => "blocked",
        };
        *counts.entry(status).or_insert(0) += 1;
        let mode = match act.mode {
            RouteMode::Off => "off",
            RouteMode::Shadow => "shadow",
            RouteMode::Live => "live",
        };
        let reasons: Vec<&str> = a.reasons.iter().map(|r| r.code()).collect();
        let gate: Vec<&str> = act.reasons.iter().map(|r| r.code()).collect();
        text.push_str(&format!(
            "{:<20} {:<12} {:<22} mode {:<7} {}\n",
            route.to_string(),
            a.direction.as_str(),
            status,
            mode,
            reasons.join(",")
        ));
        items.push(json!({
            "route": route.to_string(),
            "direction": a.direction.as_str(),
            "product": a.product,
            "status": status,
            "mode": mode,
            "reasons": reasons,
            "gate": gate,
            "approved": policy.approved.contains(&route),
            "permission_basis": a.permission_basis,
            "evidence": a.evidence,
            "missing_evidence": a.missing_evidence,
            "evidence_date": a.evidence_date,
        }));
    }
    let summary: Vec<String> = counts.iter().map(|(k, v)| format!("{v} {k}")).collect();
    text.push_str(&format!(
        "\n{} routes: {}. Approval of a route never approves its reverse.\n",
        items.len(),
        summary.join(", ")
    ));
    Output {
        text,
        json: json!({ "routes": items, "counts": counts }),
    }
}

/// `c0mpute markets budget status`.
pub fn budget_status(status: &BudgetStatus, zone: &Zone, authority: &str) -> Output {
    let mut text = String::new();
    text.push_str(&format!(
        "funding account: {}  (authority: {authority}, policy v{})\n",
        if status.funding_account.is_empty() {
            "-"
        } else {
            &status.funding_account
        },
        status.policy_version
    ));
    if status.purchases_enabled {
        text.push_str(&format!(
            "purchases: enabled; one order may spend up to {} right now\n",
            format_usd(status.remaining_authority.unwrap_or(0))
        ));
    } else {
        text.push_str(&format!(
            "purchases: DISABLED ({})\n",
            status.disabled_reason.clone().unwrap_or_default()
        ));
    }
    for p in &status.periods {
        let cap = p
            .cap
            .map(format_usd)
            .unwrap_or_else(|| "no limit".to_string());
        let remaining = p
            .remaining
            .map(format_usd)
            .unwrap_or_else(|| "-".to_string());
        text.push_str(&format!(
            "  {:<8} cap {:>10}  posted {:>10}  reserved {:>10}  remaining {:>10}  resets {}\n",
            p.period.as_str(),
            cap,
            format_usd(p.posted),
            format_usd(p.reserved),
            remaining,
            local_time(zone, p.next_reset_utc)
        ));
    }
    text.push_str(&format!(
        "active commitments: {} ({} awaiting provider confirmation); worst-case liability {}; collateral locked {}\n",
        status.open_holds,
        status.uncertain_holds,
        format_usd(status.worst_case_liability),
        format_usd(status.locked_collateral)
    ));
    Output {
        text,
        json: to_value(status),
    }
}

/// Readiness of one direction, shown separately for import, export and cross-market.
#[derive(Clone, Debug, Serialize)]
pub struct DirectionReadiness {
    pub direction: String,
    pub enabled: bool,
    pub approved_routes: Vec<String>,
    pub live_routes: Vec<String>,
    pub shadow_routes: Vec<String>,
    pub blocked: Vec<(String, Vec<String>)>,
    pub ready: bool,
    pub why_not: String,
}

pub fn readiness(
    cfg: &AutoEarnConfig,
    qualifications: &[Qualification],
) -> Vec<DirectionReadiness> {
    let policy = cfg.route_policy();
    let q = qmap(qualifications);
    let mut out = Vec::new();
    for (direction, enabled) in [
        (Direction::Import, cfg.broker.enable_import),
        (Direction::Export, cfg.broker.enable_export),
        (Direction::CrossMarket, cfg.broker.enable_cross_market),
    ] {
        let approved: Vec<RouteKey> = policy
            .approved
            .iter()
            .copied()
            .filter(|r| r.direction() == direction)
            .collect();
        let mut live = Vec::new();
        let mut shadow = Vec::new();
        let mut blocked = Vec::new();
        for r in &approved {
            let act = activation(*r, &policy, &q);
            match act.mode {
                RouteMode::Live => live.push(r.to_string()),
                RouteMode::Shadow => shadow.push(r.to_string()),
                RouteMode::Off => blocked.push((
                    r.to_string(),
                    act.reasons.iter().map(|x| x.code().to_string()).collect(),
                )),
            }
        }
        let why_not = if !cfg.enabled {
            "auto earn is off".to_string()
        } else if !enabled {
            "this direction is switched off".to_string()
        } else if approved.is_empty() {
            "no route is approved for this direction".to_string()
        } else if live.is_empty() && !cfg.is_live() {
            "shadow mode: decisions are journaled, nothing is written".to_string()
        } else if live.is_empty() {
            "no approved route has canary qualification".to_string()
        } else {
            String::new()
        };
        out.push(DirectionReadiness {
            direction: direction.as_str().to_string(),
            enabled: cfg.enabled && enabled,
            approved_routes: approved.iter().map(|r| r.to_string()).collect(),
            ready: !live.is_empty(),
            live_routes: live,
            shadow_routes: shadow,
            blocked,
            why_not,
        });
    }
    out
}

/// `c0mpute markets status`.
pub fn status(
    cfg: &AutoEarnConfig,
    state: Option<&BrokerState>,
    budget: &BudgetStatus,
    qualifications: &[Qualification],
    now: i64,
) -> Output {
    let ready = readiness(cfg, qualifications);
    let mut text = String::new();
    let mode = if !cfg.enabled {
        "off"
    } else if cfg.is_live() {
        "live"
    } else {
        "shadow"
    };
    text.push_str(&format!("auto earn: {mode}\n"));
    for r in &ready {
        let state = if r.ready {
            "READY".to_string()
        } else {
            format!("not ready ({})", r.why_not)
        };
        text.push_str(&format!(
            "  {:<13} {state}; approved {}, live {}, shadow {}, blocked {}\n",
            r.direction,
            r.approved_routes.len(),
            r.live_routes.len(),
            r.shadow_routes.len(),
            r.blocked.len()
        ));
    }
    text.push_str("  native        unaffected: existing peer-to-peer jobs, pricing and settlement run independently\n");
    if budget.purchases_enabled {
        text.push_str(&format!(
            "budget: {} available to one order; {} held; {} commitments\n",
            format_usd(budget.remaining_authority.unwrap_or(0)),
            format_usd(budget.reserved_total),
            budget.open_holds
        ));
    } else {
        text.push_str(&format!(
            "budget: purchases disabled ({})\n",
            budget.disabled_reason.clone().unwrap_or_default()
        ));
    }
    let mut venues = Vec::new();
    let mut commitments = Vec::new();
    let mut alerts = Vec::new();
    let mut last_decisions = Vec::new();
    match state {
        None => text.push_str("daemon: no state yet (start the worker with --auto-earn, or set [auto_earn] enabled = true)\n"),
        Some(s) => {
            for (v, rt) in &s.venues {
                let stale = now - rt.last_ok;
                let health = if rt.reconciled == 0 && rt.last_ok == 0 {
                    "never reconciled".to_string()
                } else if rt.backoff.may_work() {
                    format!("ok, {stale} s ago")
                } else {
                    format!("failing ({}); next retry in {} s", rt.backoff.last_error.clone().unwrap_or_default(), (rt.backoff.next_attempt_at - now).max(0))
                };
                let suspended = rt.suspended.clone().map(|w| format!("; new work suspended: {w}")).unwrap_or_default();
                text.push_str(&format!("  {v:<9} {health}{suspended}\n"));
                venues.push(json!({ "market": v.as_str(), "last_ok": rt.last_ok, "stale_secs": stale, "failures": rt.backoff.failures, "next_retry_at": rt.backoff.next_attempt_at, "last_error": rt.backoff.last_error, "suspended": rt.suspended }));
            }
            for e in s.exports.values().filter(|e| e.route.direction() != Direction::Native) {
                let what = if e.shadow { "shadow plan".to_string() } else { format!("{:?}", e.phase).to_lowercase() };
                text.push_str(&format!("  {:<12} {} {what} at {}\n", e.resource, e.route, e.ask_per_hour.map(format_usd).unwrap_or_else(|| "-".to_string())));
                commitments.push(to_value(e));
            }
            for t in s.trades.values().filter(|t| !t.state.is_terminal()) {
                text.push_str(&format!("  {:<12} {} {} (worst case {})\n", t.id, t.plan.route, t.state.as_str(), format_usd(t.plan.supplier_cost)));
                commitments.push(json!({ "trade": t.id, "route": t.plan.route.to_string(), "state": t.state.as_str(), "worst_case": t.plan.supplier_cost, "rent_until": t.plan.rent_until }));
            }
            for a in s.alerts.iter().filter(|a| s.active_alerts.contains(&a.key)) {
                text.push_str(&format!("  ALERT {}\n", a.message));
                alerts.push(to_value(a));
            }
            let mut seen = std::collections::BTreeSet::new();
            for d in s.decisions.iter().rev() {
                if seen.insert(d.resource.clone()) {
                    text.push_str(&format!("  last decision {:<10} {} ({})\n", d.resource, action_text(&d.action), d.reason));
                    last_decisions.push(json!({ "resource": d.resource, "at": d.at, "action": d.action, "reason": d.reason }));
                }
            }
        }
    }
    Output {
        text,
        json: json!({
            "mode": mode,
            "directions": ready,
            "native": "independent",
            "budget": budget,
            "markets": venues,
            "commitments": commitments,
            "alerts": alerts,
            "last_decisions": last_decisions,
            "stopped": state.map(|s| s.stopped).unwrap_or(false),
        }),
    }
}

fn action_text(a: &crate::decision::Action) -> String {
    use crate::decision::Action;
    let price = |p: &Option<u64>| p.map(format_usd).unwrap_or_else(|| "-".to_string());
    match a {
        Action::Idle => "idle".to_string(),
        Action::Keep { route } => format!("keep {route}"),
        Action::Offer {
            route,
            ask_per_hour,
        } => format!("offer on {route} at {}", price(ask_per_hour)),
        Action::Reprice {
            route,
            ask_per_hour,
        } => format!("reprice {route} to {}", format_usd(*ask_per_hour)),
        Action::Withdraw { route } => format!("withdraw from {route}"),
        Action::Switch {
            from,
            to,
            ask_per_hour,
        } => format!("switch {from} to {to} at {}", price(ask_per_hour)),
    }
}

/// `c0mpute markets explain --resource gpu:0`: the last decision, with every
/// alternative that was rejected and why, and the recent price timeline.
pub fn explain(state: Option<&BrokerState>, resource: &str) -> Output {
    let Some(s) = state else {
        return Output {
            text: "no decisions yet: the auto earn daemon has not run on this node\n".to_string(),
            json: json!({ "resource": resource, "decision": null }),
        };
    };
    let Some(d) = s.decisions.iter().rev().find(|d| d.resource == resource) else {
        let known: Vec<String> = s.resources.all().map(|r| r.spec.id.clone()).collect();
        return Output {
            text: format!(
                "no decision recorded for {resource}; known resources: {}\n",
                known.join(", ")
            ),
            json: json!({ "resource": resource, "decision": null, "known": known }),
        };
    };
    let mut text = format!(
        "{resource} at {}: {} ({})\n",
        d.at,
        action_text(&d.action),
        d.reason
    );
    if let Some(c) = &d.chosen {
        text.push_str(&format!(
            "  chosen {}: gross {} - commission {} - platform fee {} - cost {} = net {} per hour, margin {}; expected {} per offered hour{}\n",
            c.route,
            format_usd(c.gross_per_hour),
            format_usd(c.commission_per_hour),
            format_usd(c.platform_fee_per_hour),
            format_usd(c.cost_per_hour),
            format_signed(c.operator_net_per_hour),
            format_bps(c.margin_bps),
            format_signed(c.expected_net_per_hour),
            if c.low_confidence { " (low confidence)" } else { "" }
        ));
        if let Some(f) = c.floor_per_hour {
            text.push_str(&format!("  price floor {}\n", format_usd(f)));
        }
    }
    for c in d.considered.iter().filter(|c| {
        d.chosen
            .as_ref()
            .map(|x| x.route != c.route)
            .unwrap_or(true)
    }) {
        text.push_str(&format!(
            "  considered {}: expected {} per offered hour\n",
            c.route,
            format_signed(c.expected_net_per_hour)
        ));
    }
    for r in &d.rejected {
        text.push_str(&format!(
            "  rejected {}: {} {}\n",
            r.route, r.code, r.detail
        ));
    }
    // The price timeline: every decision for this resource that changed something.
    let timeline: Vec<Value> = s
        .decisions
        .iter()
        .filter(|x| {
            x.resource == resource
                && !matches!(
                    x.action,
                    crate::decision::Action::Keep { .. } | crate::decision::Action::Idle
                )
        })
        .rev()
        .take(20)
        .map(|x| json!({ "at": x.at, "action": x.action, "reason": x.reason }))
        .collect();
    if !timeline.is_empty() {
        text.push_str("  recent changes:\n");
        for t in &timeline {
            text.push_str(&format!(
                "    {} {} ({})\n",
                t["at"],
                t["action"]["action"].as_str().unwrap_or(""),
                t["reason"].as_str().unwrap_or("")
            ));
        }
    }
    Output {
        text,
        json: json!({ "resource": resource, "decision": d, "timeline": timeline }),
    }
}

/// "30d", "24h", "7d", "90m", or plain seconds.
pub fn parse_period(s: &str) -> Result<i64, String> {
    let t = s.trim();
    let (digits, unit) = match t.char_indices().find(|(_, c)| !c.is_ascii_digit()) {
        Some((i, _)) => (&t[..i], &t[i..]),
        None => (t, "s"),
    };
    let n: i64 = digits
        .parse()
        .map_err(|_| format!("{s:?} is not a period (try 30d, 24h, 90m)"))?;
    let mult = match unit {
        "s" => 1,
        "m" => 60,
        "h" => 3600,
        "d" => 86_400,
        "w" => 7 * 86_400,
        _ => return Err(format!("{s:?} is not a period (try 30d, 24h, 90m)")),
    };
    n.checked_mul(mult)
        .filter(|x| *x > 0)
        .ok_or_else(|| format!("{s:?} is not a positive period"))
}

/// `c0mpute markets earnings --period 30d`.
pub fn earnings(state: Option<&BrokerState>, period_secs: i64, now: i64) -> Output {
    let Some(s) = state else {
        return Output {
            text: "no earnings recorded: the auto earn daemon has not run on this node\n"
                .to_string(),
            json: json!({ "summary": null }),
        };
    };
    let sum = s.earnings.summary(now - period_secs, now + 1);
    let mut text = format!("last {} hours\n", period_secs / 3600);
    let line = |name: &str, t: &crate::earnings::Totals| {
        format!(
            "  {:<22} realized net {:>10}  (gross {:>10}, venue fees {:>9}, platform fee {:>9}, costs {:>10})  unpaid {:>9}  accrued {:>9}  held {:>9}  estimates {:>9}\n",
            name,
            format_signed(t.realized_net),
            format_signed(t.realized_gross),
            format_signed(t.realized_commission),
            format_signed(t.realized_platform_fee),
            format_signed(t.realized_cost),
            format_signed(t.unpaid_net),
            format_signed(t.accrued_net),
            format_signed(t.held_net),
            format_signed(t.estimated_net)
        )
    };
    text.push_str(&line("total", &sum.total));
    for (k, t) in &sum.by_direction {
        text.push_str(&line(&format!("direction {k}"), t));
    }
    for (k, t) in &sum.by_market {
        text.push_str(&line(&format!("market {k}"), t));
    }
    for (k, t) in &sum.by_node {
        text.push_str(&line(&format!("node {k}"), t));
    }
    if sum.unmatched_usd != 0 {
        text.push_str(&format!(
            "  unmatched funds {} (received and not attributed to any work)\n",
            format_signed(sum.unmatched_usd)
        ));
    }
    if let Some(i) = sum.incremental_net {
        text.push_str(&format!(
            "  incremental over a native-only replay: {}\n",
            format_signed(i)
        ));
    }
    text.push_str(
        "  estimates, accrued, held and claimable amounts are not income until confirmed or paid\n",
    );
    Output {
        text,
        json: to_value(&sum),
    }
}

pub fn earnings_csv(state: Option<&BrokerState>) -> String {
    state.map(|s| s.earnings.to_csv()).unwrap_or_default()
}

/// `c0mpute markets doctor`: per market, what is installed, enrolled and
/// eligible, plus the config problems that keep things off.
pub fn doctor(
    cfg: &AutoEarnConfig,
    funding_account: &str,
    probes: &[(Venue, Result<Probe, String>, Result<Health, String>)],
) -> Output {
    let mut text = String::new();
    let issues = cfg.validate(funding_account);
    if issues.is_empty() {
        text.push_str("config: ok\n");
    }
    for i in &issues {
        text.push_str(&format!(
            "config: {}: {}{}\n",
            i.field,
            i.message,
            if i.blocks_purchases {
                " [purchases disabled]"
            } else {
                ""
            }
        ));
    }
    let mut items = Vec::new();
    for (v, probe, health) in probes {
        match probe {
            Ok(p) => {
                text.push_str(&format!(
                    "{v}: {}; version {}{}; enrollment {:?}; {}\n",
                    if p.installed {
                        "installed"
                    } else {
                        "not installed"
                    },
                    p.version.clone().unwrap_or_else(|| "unknown".to_string()),
                    if p.version_supported {
                        ""
                    } else {
                        " (not the pinned version)"
                    },
                    p.enrollment,
                    if p.eligible {
                        "eligible"
                    } else {
                        "not eligible"
                    }
                ));
                for b in &p.blockers {
                    text.push_str(&format!("  blocker: {b}\n"));
                }
                for n in &p.notes {
                    text.push_str(&format!("  note: {n}\n"));
                }
            }
            Err(e) => text.push_str(&format!("{v}: probe failed: {e}\n")),
        }
        match health {
            Ok(h) if h.ok => text.push_str("  health: ok\n"),
            Ok(h) => text.push_str(&format!("  health: {}\n", h.detail)),
            Err(e) => text.push_str(&format!("  health: {e}\n")),
        }
        items.push(json!({
            "market": v.as_str(),
            "probe": probe.as_ref().map(to_value).unwrap_or_else(|e| json!({ "error": e })),
            "health": health.as_ref().map(to_value).unwrap_or_else(|e| json!({ "error": e })),
        }));
    }
    Output {
        text,
        json: json!({ "config_issues": issues, "markets": items }),
    }
}

// ---- commands that change the config ---------------------------------------

/// What `c0mpute markets setup` was asked to save. Everything is explicit:
/// setup writes exactly what is named here and nothing else.
#[derive(Clone, Debug, Default)]
pub struct SetupRequest {
    pub enable: bool,
    pub approve_routes: Vec<String>,
    pub revoke_routes: Vec<String>,
    pub enable_import: Option<bool>,
    pub enable_export: Option<bool>,
    pub enable_cross_market: Option<bool>,
    /// "gpu:0=vast,livepeer"
    pub resources: Vec<String>,
    /// "gpu:0=vast:41523"
    pub external_ids: Vec<String>,
    pub acknowledge: Vec<String>,
    /// "vast-host=file:~/.config/c0mpute/vast-host.key"
    pub credentials: Vec<String>,
    pub power_usd_per_kwh: Option<String>,
    pub idle_watts: Option<u32>,
    pub load_watts: Option<u32>,
    pub wear_usd_per_hour: Option<String>,
    pub bandwidth_usd_per_gb: Option<String>,
    pub all_candidates: bool,
}

/// Apply a setup request. Returns what changed, or every problem found; on
/// problems the config is left exactly as it was. Setup never switches the
/// broker to live and never posts an offer.
pub fn apply_setup(
    cfg: &mut AutoEarnConfig,
    req: &SetupRequest,
) -> Result<Vec<String>, Vec<String>> {
    let mut next = cfg.clone();
    let mut changes = Vec::new();
    let mut errors = Vec::new();
    let mut approve: Vec<RouteKey> = Vec::new();
    for r in &req.approve_routes {
        match RouteKey::parse(r) {
            Ok(k) if k.is_self_trade() || k.direction() == Direction::Native => {
                errors.push(format!("{r}: not a brokered route"))
            }
            Ok(k) => approve.push(k),
            Err(e) => errors.push(e.to_string()),
        }
    }
    if req.all_candidates {
        // "Authorize all qualifying routes within an explicit scope": every
        // route that is not blocked, in the directions being enabled.
        for route in all_routes() {
            let on = match route.direction() {
                Direction::Import => req.enable_import == Some(true) || next.broker.enable_import,
                Direction::Export => req.enable_export == Some(true) || next.broker.enable_export,
                Direction::CrossMarket => {
                    req.enable_cross_market == Some(true) || next.broker.enable_cross_market
                }
                Direction::Native => false,
            };
            if on && !assess(route, false).is_blocked() {
                approve.push(route);
            }
        }
    }
    for k in approve {
        let a = assess(k, false);
        if a.is_blocked() {
            let why: Vec<&str> = a
                .reasons
                .iter()
                .filter(|x| x.is_hard_block())
                .map(|x| x.code())
                .collect();
            errors.push(format!(
                "{k}: blocked ({}); it cannot be approved",
                why.join(", ")
            ));
            continue;
        }
        let s = k.to_string();
        if !next
            .broker
            .approved_routes
            .iter()
            .any(|x| RouteKey::parse(x).ok() == Some(k))
        {
            next.broker.approved_routes.push(s.clone());
            changes.push(format!("approved route {s} (its reverse is not approved)"));
        }
    }
    for r in &req.revoke_routes {
        match RouteKey::parse(r) {
            Ok(k) => {
                let before = next.broker.approved_routes.len();
                next.broker
                    .approved_routes
                    .retain(|x| RouteKey::parse(x).ok() != Some(k));
                if next.broker.approved_routes.len() != before {
                    changes.push(format!("revoked route {k}"));
                }
            }
            Err(e) => errors.push(e.to_string()),
        }
    }
    for (name, want, slot) in [
        ("import", req.enable_import, &mut next.broker.enable_import),
        ("export", req.enable_export, &mut next.broker.enable_export),
        (
            "cross-market",
            req.enable_cross_market,
            &mut next.broker.enable_cross_market,
        ),
    ] {
        if let Some(v) = want {
            if *slot != v {
                *slot = v;
                changes.push(format!(
                    "{name} {}",
                    if v {
                        "enabled"
                    } else {
                        "disabled (existing commitments drain)"
                    }
                ));
            }
        }
    }
    for spec in &req.resources {
        let Some((id, markets)) = spec.split_once('=') else {
            errors.push(format!("{spec:?}: write a resource as id=market,market"));
            continue;
        };
        let mut list = Vec::new();
        for m in markets.split(',').filter(|m| !m.trim().is_empty()) {
            match Venue::parse(m) {
                Some(v) if v.is_external() => list.push(v.as_str().to_string()),
                _ => errors.push(format!("{spec:?}: unknown market {m:?}")),
            }
        }
        let id = id.trim();
        match next.resources.iter_mut().find(|r| r.id == id) {
            Some(r) => r.markets = list.clone(),
            None => next.resources.push(crate::config::ResourceConsent {
                id: id.to_string(),
                markets: list.clone(),
                ..Default::default()
            }),
        }
        changes.push(format!(
            "{id} may be offered on: {}",
            if list.is_empty() {
                "nothing".to_string()
            } else {
                list.join(", ")
            }
        ));
    }
    for spec in &req.external_ids {
        let parsed = spec.split_once('=').and_then(|(id, rest)| {
            rest.split_once(':')
                .map(|(m, ext)| (id.trim(), m.trim(), ext.trim()))
        });
        match parsed {
            Some((id, m, ext))
                if Venue::parse(m).map(|v| v.is_external()).unwrap_or(false) && !ext.is_empty() =>
            {
                let market = Venue::parse(m)
                    .map(|v| v.as_str().to_string())
                    .unwrap_or_default();
                match next.resources.iter_mut().find(|r| r.id == id) {
                    Some(r) => {
                        r.external_ids.insert(market.clone(), ext.to_string());
                        changes.push(format!("{id} is {ext} on {market}"));
                    }
                    None => errors.push(format!(
                        "{spec:?}: no consent entry for {id}; add --resource {id}=<markets> first"
                    )),
                }
            }
            _ => errors.push(format!(
                "{spec:?}: write an external id as resource=market:id"
            )),
        }
    }
    for m in &req.acknowledge {
        match Venue::parse(m) {
            Some(v) if v.is_external() => {
                if !next.acknowledged.iter().any(|x| Venue::parse(x) == Some(v)) {
                    next.acknowledged.push(v.as_str().to_string());
                    changes.push(format!(
                        "acknowledged: {v} is a permissionless protocol with no governing terms"
                    ));
                }
            }
            _ => errors.push(format!("unknown market {m:?}")),
        }
    }
    for c in &req.credentials {
        match c.split_once('=') {
            Some((name, reference)) if !name.trim().is_empty() && (reference.starts_with("file:") || reference.starts_with("env:")) => {
                next.credentials.insert(name.trim().to_string(), reference.trim().to_string());
                changes.push(format!("credential {} is read from {}", name.trim(), reference.split_once(':').map(|x| x.0).unwrap_or("")));
            }
            _ => errors.push(format!("{c:?}: write a credential as name=file:<path> or name=env:<VARIABLE>; never the secret itself")),
        }
    }
    for (name, value, slot) in [
        (
            "power_usd_per_kwh",
            &req.power_usd_per_kwh,
            &mut next.costs.power_usd_per_kwh,
        ),
        (
            "wear_usd_per_hour",
            &req.wear_usd_per_hour,
            &mut next.costs.wear_usd_per_hour,
        ),
        (
            "bandwidth_usd_per_gb",
            &req.bandwidth_usd_per_gb,
            &mut next.costs.bandwidth_usd_per_gb,
        ),
    ] {
        if let Some(v) = value {
            match parse_usd(v) {
                Ok(_) => {
                    *slot = Some(v.trim().to_string());
                    changes.push(format!("costs.{name} = {}", v.trim()));
                }
                Err(e) => errors.push(format!("{name}: {e}")),
            }
        }
    }
    if let Some(w) = req.idle_watts {
        next.costs.idle_watts = Some(w);
        changes.push(format!("costs.idle_watts = {w}"));
    }
    if let Some(w) = req.load_watts {
        next.costs.load_watts = Some(w);
        changes.push(format!("costs.load_watts = {w}"));
    }
    if req.enable && !next.enabled {
        next.enabled = true;
        changes.push("auto earn enabled (shadow mode until a route is qualified and broker.mode is set to live)".to_string());
    }
    if !errors.is_empty() {
        return Err(errors);
    }
    *cfg = next;
    Ok(changes)
}

/// `c0mpute markets budget set`. `None` leaves a period as it is; an empty
/// string removes its limit; "0" forbids new spend.
pub fn set_budget(
    cfg: &mut AutoEarnConfig,
    daily: Option<&str>,
    weekly: Option<&str>,
    monthly: Option<&str>,
    timezone: Option<&str>,
    week_starts: Option<&str>,
    funding_account: &str,
) -> Result<Vec<String>, Vec<String>> {
    let mut next = cfg.clone();
    let mut changes = Vec::new();
    for (name, value, slot) in [
        ("daily", daily, &mut next.budget.daily),
        ("weekly", weekly, &mut next.budget.weekly),
        ("monthly", monthly, &mut next.budget.monthly),
    ] {
        if let Some(v) = value {
            let v = v.trim();
            if v.is_empty() || v.eq_ignore_ascii_case("none") {
                *slot = None;
                changes.push(format!("{name}: no limit"));
            } else {
                *slot = Some(v.to_string());
                changes.push(format!("{name}: {v}"));
            }
        }
    }
    if let Some(tz) = timezone {
        next.budget.timezone = tz.trim().to_string();
        changes.push(format!("timezone: {}", tz.trim()));
    }
    if let Some(w) = week_starts {
        next.budget.week_starts = w.trim().to_ascii_lowercase();
        changes.push(format!("week starts: {}", w.trim()));
    }
    let mut errors = Vec::new();
    if let Err(e) = next.budget_policy(funding_account) {
        errors.push(e);
    }
    if Zone::load(&next.budget.timezone).is_err() {
        errors.push(format!("unknown time zone {:?}", next.budget.timezone));
    }
    if Weekday::parse(&next.budget.week_starts).is_none() {
        errors.push(format!("{:?} is not a weekday", next.budget.week_starts));
    }
    if !errors.is_empty() {
        return Err(errors);
    }
    *cfg = next;
    Ok(changes)
}

pub fn pause(cfg: &mut AutoEarnConfig, market: &str) -> Result<String, String> {
    let v = Venue::parse(market)
        .filter(|v| v.is_external())
        .ok_or_else(|| format!("unknown market {market:?}"))?;
    if !cfg.paused.iter().any(|x| Venue::parse(x) == Some(v)) {
        cfg.paused.push(v.as_str().to_string());
    }
    Ok(format!(
        "{v} paused: no new work there; open offers are withdrawn and commitments drain. Other markets keep running."
    ))
}

pub fn resume(cfg: &mut AutoEarnConfig, market: &str) -> Result<String, String> {
    let v = Venue::parse(market)
        .filter(|v| v.is_external())
        .ok_or_else(|| format!("unknown market {market:?}"))?;
    cfg.paused.retain(|x| Venue::parse(x) != Some(v));
    Ok(format!("{v} resumed"))
}

pub fn disable_all(cfg: &mut AutoEarnConfig) -> String {
    cfg.enabled = false;
    "auto earn disabled: new offers are withdrawn, commitments and storage service run to their end, accounting continues. Nothing is deleted.".to_string()
}

/// `c0mpute markets simulate`.
#[derive(Clone, Debug, Default)]
pub struct SimulateRequest {
    pub hours: u64,
    pub daily: Option<String>,
    pub weekly: Option<String>,
    pub monthly: Option<String>,
    /// Run the approved candidate routes live against the simulated venues.
    /// Without it the replay is the shadow mode a real node starts in.
    pub assume_qualified: bool,
    pub start_utc: i64,
}

pub fn simulate(
    cfg: &AutoEarnConfig,
    req: &SimulateRequest,
) -> Result<(Output, SimReport), Vec<String>> {
    let mut c = cfg.clone();
    // Amounts given here are test data for this run only.
    if req.daily.is_some() || req.weekly.is_some() || req.monthly.is_some() {
        c.budget.daily = req.daily.clone();
        c.budget.weekly = req.weekly.clone();
        c.budget.monthly = req.monthly.clone();
        c.daily_budget_usd = None;
    }
    if c.broker.approved_routes.is_empty() {
        // Nothing approved yet: show what every candidate route would do.
        c.broker.enable_import = true;
        c.broker.enable_export = true;
        c.broker.approved_routes = all_routes()
            .into_iter()
            .filter(|r| r.direction() != Direction::CrossMarket && !assess(*r, false).is_blocked())
            .map(|r| r.to_string())
            .collect();
    }
    if let Err(e) = c.budget_policy("sim-operator") {
        return Err(vec![e]);
    }
    let hours = req.hours.clamp(1, 24 * 366);
    let report = run_standard(&c, hours, req.start_utc, req.assume_qualified);
    let mut text = report.render();
    text.push_str("This is a simulation: the amounts are test data and authorize nothing. No provider was contacted.\n");
    Ok((
        Output {
            text,
            json: to_value(&report),
        },
        report,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::adapter::MatrixBuilder;
    use crate::tz::utc;

    #[test]
    fn periods_parse() {
        assert_eq!(parse_period("30d").unwrap(), 30 * 86_400);
        assert_eq!(parse_period("24h").unwrap(), 86_400);
        assert_eq!(parse_period("90m").unwrap(), 5400);
        assert_eq!(parse_period("45").unwrap(), 45);
        assert!(parse_period("soon").is_err());
        assert!(parse_period("0d").is_err());
        assert!(parse_period("3y").is_err());
    }

    #[test]
    fn setup_saves_exactly_what_was_asked_and_refuses_blocked_routes() {
        let mut cfg = AutoEarnConfig::default();
        let req = SetupRequest {
            enable: true,
            approve_routes: vec!["c0mpute->vast".to_string()],
            enable_export: Some(true),
            resources: vec!["gpu:0=vast,livepeer".to_string()],
            external_ids: vec!["gpu:0=vast:41523".to_string()],
            credentials: vec!["vast-host=file:~/.config/c0mpute/vast-host.key".to_string()],
            power_usd_per_kwh: Some("0.31".to_string()),
            idle_watts: Some(60),
            load_watts: Some(320),
            wear_usd_per_hour: Some("0.01".to_string()),
            bandwidth_usd_per_gb: Some("0".to_string()),
            ..Default::default()
        };
        let changes = apply_setup(&mut cfg, &req).unwrap();
        assert!(
            changes
                .iter()
                .any(|c| c.contains("its reverse is not approved"))
        );
        assert!(cfg.enabled && cfg.broker.enable_export && !cfg.broker.enable_import);
        assert_eq!(cfg.broker.mode, "shadow", "setup never switches to live");
        assert_eq!(cfg.broker.approved_routes, vec!["c0mpute->vast"]);
        assert_eq!(cfg.resources[0].external_ids["vast"], "41523");
        assert!(cfg.costs.model().is_ok());
        assert!(
            !cfg.route_policy()
                .approved
                .contains(&RouteKey::parse("vast->c0mpute").unwrap())
        );

        // A blocked route cannot be approved, and a failed request changes nothing.
        let before = cfg.clone();
        let bad = SetupRequest {
            approve_routes: vec!["vast->c0mpute".to_string()],
            credentials: vec!["vast-host=sk-live-123".to_string()],
            enable_import: Some(true),
            ..Default::default()
        };
        let errors = apply_setup(&mut cfg, &bad).unwrap_err();
        assert!(
            errors
                .iter()
                .any(|e| e.contains("terms_prohibit_service_bureau")),
            "{errors:?}"
        );
        assert!(
            errors.iter().any(|e| e.contains("never the secret itself")),
            "{errors:?}"
        );
        assert_eq!(cfg, before);

        // "All qualifying routes" within the enabled directions: candidates only.
        let all = SetupRequest {
            all_candidates: true,
            enable_import: Some(true),
            ..Default::default()
        };
        apply_setup(&mut cfg, &all).unwrap();
        let mut approved = cfg.broker.approved_routes.clone();
        approved.sort();
        assert_eq!(
            approved,
            vec![
                "akash->c0mpute",
                "c0mpute->akash",
                "c0mpute->golem",
                "c0mpute->livepeer",
                "c0mpute->storj",
                "c0mpute->vast",
                "livepeer->c0mpute"
            ]
        );
    }

    #[test]
    fn budget_set_validates_before_it_saves() {
        let mut cfg = AutoEarnConfig::default();
        let changes = set_budget(
            &mut cfg,
            Some("25"),
            Some("100"),
            Some("300"),
            Some("America/Los_Angeles"),
            None,
            "acct",
        )
        .unwrap();
        assert_eq!(changes.len(), 4);
        assert_eq!(cfg.budget.daily.as_deref(), Some("25"));
        let before = cfg.clone();
        assert!(set_budget(&mut cfg, Some("lots"), None, None, None, None, "acct").is_err());
        assert!(
            set_budget(
                &mut cfg,
                None,
                None,
                None,
                Some("Mars/Olympus"),
                None,
                "acct"
            )
            .is_err()
        );
        assert_eq!(cfg, before);
        set_budget(&mut cfg, Some(""), None, None, None, None, "acct").unwrap();
        assert_eq!(cfg.budget.daily, None, "an empty value removes the limit");
    }

    #[test]
    fn pause_resume_and_disable_only_touch_the_config() {
        let mut cfg = AutoEarnConfig::default();
        cfg.enabled = true;
        assert!(
            pause(&mut cfg, "vast")
                .unwrap()
                .contains("Other markets keep running")
        );
        pause(&mut cfg, "vast").unwrap();
        assert_eq!(cfg.paused, vec!["vast"]);
        assert!(pause(&mut cfg, "nasdaq").is_err());
        resume(&mut cfg, "vast").unwrap();
        assert!(cfg.paused.is_empty());
        assert!(disable_all(&mut cfg).contains("Nothing is deleted"));
        assert!(!cfg.enabled);
    }

    #[test]
    fn routes_and_readiness_report_each_direction_separately() {
        let mut cfg = AutoEarnConfig::default();
        cfg.enabled = true;
        cfg.broker.enable_export = true;
        cfg.broker.approved_routes =
            vec!["c0mpute->vast".to_string(), "akash->c0mpute".to_string()];
        let out = routes(&cfg, &[]);
        assert_eq!(out.json["routes"].as_array().unwrap().len(), 56);
        assert!(out.text.contains("56 routes"));
        let vast = out.json["routes"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["route"] == "c0mpute->vast")
            .unwrap()
            .clone();
        assert_eq!(vast["mode"], "shadow");
        assert_eq!(vast["approved"], true);
        let import = out.json["routes"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["route"] == "akash->c0mpute")
            .unwrap()
            .clone();
        assert_eq!(import["mode"], "off", "the import switch is off");
        assert!(!vast["evidence"].as_array().unwrap().is_empty());
        let r = readiness(&cfg, &[]);
        assert_eq!(r.len(), 3);
        let by = |d: &str| r.iter().find(|x| x.direction == d).unwrap().clone();
        assert!(by("export").enabled && !by("export").ready);
        assert_eq!(by("export").shadow_routes, vec!["c0mpute->vast"]);
        assert_eq!(by("import").why_not, "this direction is switched off");
        assert_eq!(by("cross_market").approved_routes.len(), 0);
    }

    #[test]
    fn status_explain_and_earnings_work_before_the_daemon_ever_ran() {
        let cfg = AutoEarnConfig::default();
        let budget =
            crate::budget::BudgetLedger::disabled("no budget policy has been set").status(0);
        let s = status(&cfg, None, &budget, &[], 0);
        assert!(s.text.starts_with("auto earn: off"));
        assert_eq!(s.json["mode"], "off");
        assert_eq!(s.json["directions"].as_array().unwrap().len(), 3);
        assert!(explain(None, "gpu:0").text.contains("no decisions yet"));
        assert!(
            earnings(None, 86_400, 0)
                .text
                .contains("no earnings recorded")
        );
        assert_eq!(earnings_csv(None), "");
        let b = budget_status(&budget, &Zone::utc(), "local");
        assert!(b.text.contains("purchases: DISABLED"));
    }

    #[test]
    fn list_and_the_capability_table_cover_all_seven_markets() {
        let cfg = AutoEarnConfig::default();
        let matrices: Vec<CapabilityMatrix> = Venue::EXTERNAL
            .iter()
            .map(|v| MatrixBuilder::new(*v, "x", false).build())
            .collect();
        let out = list(&cfg, &matrices);
        assert_eq!(out.json["markets"].as_array().unwrap().len(), 7);
        assert!(out.text.contains("unverified"));
        let md = capability_markdown(&matrices);
        assert_eq!(md.matches("| Operation |").count(), 7);
        assert_eq!(md.matches("| publish |").count(), 7);
    }

    #[test]
    fn simulate_runs_the_standard_replay_with_test_amounts() {
        let cfg = AutoEarnConfig::default();
        let req = SimulateRequest {
            hours: 48,
            daily: Some("25".to_string()),
            weekly: Some("100".to_string()),
            monthly: Some("300".to_string()),
            assume_qualified: true,
            start_utc: utc(2026, 12, 23, 20, 0),
        };
        let (out, report) = simulate(&cfg, &req).unwrap();
        assert!(report.violations().is_empty(), "{}", out.text);
        assert!(out.text.contains("authorize nothing"));
        assert_eq!(report.routes.len(), 56);
        // The operator's real config was not changed by the test amounts.
        assert_eq!(cfg.budget.daily, None);
        let bad = SimulateRequest {
            hours: 1,
            daily: Some("x".to_string()),
            ..Default::default()
        };
        assert!(simulate(&cfg, &bad).is_err());
    }
}
