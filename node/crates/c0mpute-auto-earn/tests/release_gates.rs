//! The independent release gates of PRD section 8.2, run against simulated
//! venues: import only, export only, both at once, native regression, and
//! shadow mode. The broker under test is the production broker.

mod common;

use c0mpute_auto_earn::broker::{DemandAnswer, ExportPhase, NativeAnswer};
use c0mpute_auto_earn::earnings::{Payee, ReceiptStatus};
use c0mpute_auto_earn::resource::ResourceState;
use c0mpute_auto_earn::sim::{HoldStatus, gpu};
use c0mpute_auto_earn::trade::TradeState;
use c0mpute_auto_earn::venue::Venue;

use common::*;

/// Shadow mode performs zero external writes, whatever it decides.
#[test]
fn shadow_mode_makes_zero_external_writes() {
    let mut cfg = base_cfg(&["c0mpute->vast", "c0mpute->akash", "akash->c0mpute"]);
    cfg.broker.mode = "shadow".to_string();
    cfg.broker.enable_import = true;
    cfg.broker.enable_export = true;
    let mut sim = node(&cfg, "n1", ledger_for(&cfg), true);
    sim.broker.add_resource(gpu("n1", "gpu:0"), T0);
    sim.venue(Venue::Vast).peer_ask = Some(usd("0.40"));
    sim.venue(Venue::Akash).peer_ask = Some(usd("0.38"));
    let mut now = T0;
    for i in 0..(24 * 60) {
        if i % 60 == 0 {
            // Prices move every hour; the supplier book refreshes.
            let p = 300_000 + (i as u64 * 7919 % 200_000) / 10_000 * 10_000;
            sim.venue(Venue::Vast).peer_ask = Some(p);
            sim.venue(Venue::Akash).asks = vec![ask(Venue::Akash, "bid-1", "0.20", "0.05", now)];
        }
        sim.tick(&inp(now));
        now += 60;
    }
    sim.venue(Venue::Akash).asks = vec![ask(Venue::Akash, "bid-2", "0.20", "0.05", now)];
    sim.payments.hold("hold-job-1", usd("0.70"), now + 900);
    let answer = sim
        .broker
        .submit_demand(demand("job-1", "0.70", 2, now), None, &inp(now));
    assert!(
        matches!(answer, DemandAnswer::WouldMatch { .. }),
        "{answer:?}"
    );

    assert_eq!(sim.external_writes(), 0, "shadow mode wrote to a provider");
    for v in Venue::EXTERNAL {
        let s = sim.venue(v);
        assert_eq!(s.writes, 0, "{v}");
        assert!(s.listings.is_empty() && s.rentals.is_empty(), "{v}");
    }
    assert_eq!(
        sim.broker.state.resources.get("gpu:0").unwrap().state,
        ResourceState::Free,
        "a shadow plan must not take the resource from native work"
    );
    let kinds: Vec<&str> = sim
        .broker
        .state
        .journal
        .iter()
        .map(|e| e.kind.as_str())
        .collect();
    assert!(
        kinds.contains(&"shadow_publish")
            && kinds.contains(&"shadow_reprice")
            && kinds.contains(&"shadow_trade"),
        "the journal must show what would have been done"
    );
    let b = sim.budget_status(now);
    assert_eq!((b.open_holds, b.reserved_total), (0, 0));
    assert!(sim.broker.state.trades.is_empty());
}

/// Export only: zero native demand and a zero rental budget. An idle node
/// takes a zero-upfront-cost external job: one allocation, no upstream
/// purchase, the right operator and resource on the receipt, a reconciled
/// payout, and the resource back in the native pool.
#[test]
fn export_only_gate() {
    let mut cfg = base_cfg(&["c0mpute->vast"]);
    cfg.broker.enable_export = true;
    cfg.budget.daily = Some("0".to_string());
    let ledger = ledger_for(&cfg);
    let mut sim = node(&cfg, "n1", ledger, false);
    sim.broker.add_resource(gpu("n1", "gpu:0"), T0);
    sim.venue(Venue::Vast).peer_ask = Some(usd("0.40"));

    sim.tick(&inp(T0));
    {
        let v = sim.venue(Venue::Vast);
        assert_eq!(v.listings.len(), 1, "one offer on the idle GPU");
        assert_eq!(v.listings.values().next().unwrap().ask, Some(usd("0.40")));
    }
    assert_eq!(
        sim.broker.state.resources.get("gpu:0").unwrap().state,
        ResourceState::Offered
    );

    // An outside buyer takes it.
    sim.venue(Venue::Vast).award("gpu:0", T0 + 60).unwrap();
    sim.tick(&inp(T0 + 60));
    assert_eq!(
        sim.broker.state.resources.get("gpu:0").unwrap().state,
        ResourceState::Running
    );
    assert_eq!(
        sim.broker.state.exports["gpu:0"].phase,
        ExportPhase::Committed
    );
    // While it runs, native demand for it is turned away: the award binds.
    assert_eq!(
        sim.broker.native_request("gpu:0", "native-early", T0 + 120),
        NativeAnswer::Unavailable {
            reason: "external_commitment".to_string()
        }
    );
    for i in 2..120 {
        sim.tick(&inp(T0 + i * 60));
    }
    assert_eq!(
        sim.venue(Venue::Vast).awards.len(),
        1,
        "the binding job was never interrupted"
    );

    // Two hours later the job ends; the venue pays the operator's account.
    let end = T0 + 60 + 7200;
    sim.venue(Venue::Vast)
        .finish("gpu:0", end, true, Some("wise-1"))
        .unwrap();
    sim.venue(Venue::Vast).pay_out("wise-1", usd("0.80"), end);
    sim.tick(&inp(end));

    let receipts: Vec<_> = sim.broker.state.earnings.receipts().cloned().collect();
    assert_eq!(receipts.len(), 1);
    let r = &receipts[0];
    assert_eq!(
        (r.node.as_str(), r.resource.as_str(), r.operator.as_str()),
        ("n1", "gpu:0", "sim-operator")
    );
    assert_eq!(r.route.to_string(), "c0mpute->vast");
    assert_eq!(r.gross, 800_000);
    assert_eq!(r.cost, 230_000, "two hours at 0.115 run cost");
    assert_eq!(r.operator_net, 570_000);
    assert_eq!(
        r.c0mpute_fee, 0,
        "operator-direct payout: no fee is booked that nobody can collect"
    );
    assert_eq!(r.payee, Payee::OperatorDirect);
    assert_eq!(r.status, ReceiptStatus::Paid);
    assert_eq!(r.payout_ref.as_deref(), Some("vast:wise-1"));
    assert!(
        sim.broker.state.earnings.payable().is_empty(),
        "an operator-direct receipt creates no payable"
    );
    assert!(sim.broker.state.earnings.unmatched().is_empty());

    // No upstream purchase of any kind.
    for v in Venue::EXTERNAL {
        assert!(sim.venue(v).rentals.is_empty(), "{v}");
    }
    let b = sim.budget_status(end);
    assert_eq!((b.open_holds, b.reserved_total), (0, 0));
    assert_eq!(lock_ledger(&sim).posted_total(), 0);
    assert!(sim.broker.state.resources.double_allocations().is_empty());

    // The resource went back to the free pool and was offered again on its own.
    assert_eq!(
        sim.broker.state.resources.get("gpu:0").unwrap().state,
        ResourceState::Offered
    );
    assert_eq!(sim.venue(Venue::Vast).listings.len(), 1);
    // Native availability is restored: a native job gets it after a confirmed withdrawal.
    assert_eq!(
        sim.broker.native_request("gpu:0", "native-1", end + 60),
        NativeAnswer::Assigned
    );
    assert!(sim.venue(Venue::Vast).listings.is_empty());
    assert!(
        sim.broker.state.alerts.is_empty(),
        "{:?}",
        sim.broker.state.alerts
    );
}

#[test]
fn export_needs_the_operators_consent_per_machine() {
    // Opted out: the route is approved but this machine has no consent entry.
    let mut cfg = base_cfg(&["c0mpute->vast"]);
    cfg.broker.enable_export = true;
    cfg.resources.clear();
    let mut sim = node(&cfg, "n1", ledger_for(&cfg), false);
    sim.broker.add_resource(gpu("n1", "gpu:0"), T0);
    sim.venue(Venue::Vast).peer_ask = Some(usd("0.40"));
    for i in 0..30 {
        sim.tick(&inp(T0 + i * 60));
    }
    assert!(sim.venue(Venue::Vast).listings.is_empty());
    assert_eq!(sim.external_writes(), 0);

    // Native-only: consent names the market, but the machine is reserved for native work.
    let mut cfg = base_cfg(&["c0mpute->vast"]);
    cfg.broker.enable_export = true;
    for r in cfg.resources.iter_mut() {
        r.native_only = true;
    }
    let mut sim = node(&cfg, "n1", ledger_for(&cfg), false);
    sim.broker.add_resource(gpu("n1", "gpu:0"), T0);
    sim.venue(Venue::Vast).peer_ask = Some(usd("0.40"));
    sim.tick(&inp(T0));
    assert!(sim.venue(Venue::Vast).listings.is_empty());

    // The export switch off: approved and consented, still nothing.
    let cfg = base_cfg(&["c0mpute->vast"]);
    let mut sim = node(&cfg, "n1", ledger_for(&cfg), false);
    sim.broker.add_resource(gpu("n1", "gpu:0"), T0);
    sim.venue(Venue::Vast).peer_ask = Some(usd("0.40"));
    sim.tick(&inp(T0));
    assert!(sim.venue(Venue::Vast).listings.is_empty());
    assert_eq!(
        sim.broker.explain("gpu:0").unwrap().rejected[0].code,
        "direction_disabled"
    );
}

/// Import only: zero local GPUs. A buyer accepts a capped price for an
/// external quote and receives verified output: one funded rental, one
/// buyer charge, the fee once, confirmed teardown.
#[test]
fn import_only_gate() {
    let mut cfg = base_cfg(&["akash->c0mpute"]);
    cfg.broker.enable_import = true;
    let mut sim = node(&cfg, "n1", ledger_for(&cfg), false);
    sim.venue(Venue::Akash).asks = vec![ask(Venue::Akash, "bid-1", "0.20", "0.05", T0)];
    sim.tick(&inp(T0));

    sim.payments.hold("hold-job-1", usd("0.70"), T0 + 900);
    let answer = sim
        .broker
        .submit_demand(demand("job-1", "0.70", 2, T0), None, &inp(T0));
    let DemandAnswer::Matched { trade_id, route } = answer else {
        panic!("expected a match, got {answer:?}");
    };
    assert_eq!(route.to_string(), "akash->c0mpute");
    // The worst case is held before anything is rented.
    assert_eq!(sim.budget_status(T0).reserved_total, usd("0.45"));
    assert!(sim.venue(Venue::Akash).rentals.is_empty());

    sim.tick(&inp(T0 + 60));
    assert_eq!(
        sim.broker.state.trades[&trade_id].state,
        TradeState::SupplierBound
    );
    sim.tick(&inp(T0 + 120));
    assert_eq!(
        sim.broker.state.trades[&trade_id].state,
        TradeState::Running
    );
    assert_eq!(
        lock_dest(&sim).bound.get("job-1").map(String::as_str),
        sim.broker.state.trades[&trade_id].supplier_ref.as_deref()
    );

    lock_dest(&sim).done.insert("job-1".to_string(), true);
    sim.tick(&inp(T0 + 7200));
    let t = sim.broker.state.trades[&trade_id].clone();
    assert_eq!(t.state, TradeState::Closed);
    assert!(t.buyer_charged && t.torn_down);

    // One funded rental, torn down.
    {
        let a = sim.venue(Venue::Akash);
        assert_eq!(a.rentals.len(), 1);
        assert_eq!(a.open_rentals(), 0);
    }
    // One buyer charge, at the price the buyer accepted.
    {
        let p = lock_pay(&sim);
        assert_eq!(p.charges.len(), 1);
        assert_eq!(p.charges[0].2, usd("0.70"));
        assert_eq!(p.status("hold-job-1"), Some(HoldStatus::Charged));
    }
    // The existing 5% fee, once.
    let r = sim
        .broker
        .state
        .earnings
        .get(t.receipt_id.as_deref().unwrap())
        .unwrap()
        .clone();
    assert_eq!(
        (r.gross, r.c0mpute_fee, r.cost, r.operator_net),
        (700_000, 35_000, 450_000, 215_000)
    );
    assert_eq!(r.status, ReceiptStatus::Confirmed);
    assert_eq!(r.payee, Payee::Pooled);
    assert_eq!(
        sim.broker
            .state
            .earnings
            .summary(0, i64::MAX)
            .total
            .realized_platform_fee,
        35_000
    );
    // The supplier bill is posted spend; nothing is left held.
    let b = sim.budget_status(T0 + 7200);
    assert_eq!((b.open_holds, b.reserved_total), (0, 0));
    assert_eq!(lock_ledger(&sim).posted_total(), usd("0.45"));
    // More passes change nothing: no second charge, no second rental.
    for i in 0..30 {
        sim.tick(&inp(T0 + 7260 + i * 60));
    }
    assert_eq!(lock_pay(&sim).charges.len(), 1);
    assert_eq!(sim.venue(Venue::Akash).rentals.len(), 1);
    // The same job id is never brokered twice.
    sim.payments.hold("hold-again", usd("0.70"), T0 + 99_999);
    let mut again = demand("job-1", "0.70", 2, T0 + 9000);
    again.hold_ref = Some("hold-again".to_string());
    assert!(matches!(
        sim.broker.submit_demand(again, None, &inp(T0 + 9000)),
        DemandAnswer::NoFill { .. }
    ));
}

#[test]
fn import_refuses_without_an_unauthorized_rental_or_a_stranded_hold() {
    let mut cfg = base_cfg(&["akash->c0mpute"]);
    cfg.broker.enable_import = true;

    // Expired supply: the only offer lapsed before the buyer came.
    let mut sim = node(&cfg, "n1", ledger_for(&cfg), false);
    let mut gone = ask(Venue::Akash, "bid-1", "0.20", "0.05", T0);
    gone.expires_at = T0 + 30;
    sim.venue(Venue::Akash).asks = vec![gone];
    sim.tick(&inp(T0 + 60));
    sim.payments.hold("hold-job-1", usd("0.70"), T0 + 900);
    let answer = sim
        .broker
        .submit_demand(demand("job-1", "0.70", 2, T0 + 60), None, &inp(T0 + 60));
    assert!(matches!(answer, DemandAnswer::NoFill { .. }), "{answer:?}");
    assert_eq!(
        lock_pay(&sim).status("hold-job-1"),
        Some(HoldStatus::Released)
    );
    assert!(sim.venue(Venue::Akash).rentals.is_empty());

    // A price spike between the match and the binding call.
    let mut sim = node(&cfg, "n1", ledger_for(&cfg), false);
    sim.venue(Venue::Akash).asks = vec![ask(Venue::Akash, "bid-1", "0.20", "0.05", T0)];
    sim.tick(&inp(T0));
    sim.payments.hold("hold-job-1", usd("0.70"), T0 + 900);
    let DemandAnswer::Matched { trade_id, .. } =
        sim.broker
            .submit_demand(demand("job-1", "0.70", 2, T0), None, &inp(T0))
    else {
        panic!("expected a match");
    };
    sim.venue(Venue::Akash).asks = vec![ask(Venue::Akash, "bid-1", "0.25", "0.05", T0)];
    sim.tick(&inp(T0 + 60));
    let t = &sim.broker.state.trades[&trade_id];
    assert_eq!(t.state, TradeState::Unwound);
    assert_eq!(
        t.history.last().unwrap().note,
        "slippage_exceeds_hold",
        "the rise is never passed on to the buyer and never bought"
    );
    assert!(sim.venue(Venue::Akash).rentals.is_empty());
    assert_eq!(
        lock_pay(&sim).status("hold-job-1"),
        Some(HoldStatus::Released)
    );
    assert!(lock_pay(&sim).charges.is_empty());
    let b = sim.budget_status(T0 + 60);
    assert_eq!((b.open_holds, b.reserved_total), (0, 0));
    assert_eq!(lock_ledger(&sim).posted_total(), 0);

    // A rematch inside the original constraints: another offer still fits.
    let mut sim = node(&cfg, "n1", ledger_for(&cfg), false);
    sim.venue(Venue::Akash).asks = vec![ask(Venue::Akash, "bid-1", "0.20", "0.05", T0)];
    sim.tick(&inp(T0));
    sim.payments.hold("hold-job-1", usd("0.70"), T0 + 900);
    let DemandAnswer::Matched { trade_id, .. } =
        sim.broker
            .submit_demand(demand("job-1", "0.70", 2, T0), None, &inp(T0))
    else {
        panic!("expected a match");
    };
    sim.venue(Venue::Akash).asks = vec![
        ask(Venue::Akash, "bid-1", "0.25", "0.05", T0),
        ask(Venue::Akash, "bid-2", "0.19", "0.05", T0),
    ];
    sim.tick(&inp(T0 + 60));
    assert_eq!(
        sim.broker.state.trades[&trade_id].state,
        TradeState::SupplierBound
    );
    assert_eq!(
        sim.broker.state.trades[&trade_id].quote.external_id,
        "bid-2"
    );

    // An exhausted budget: no rental, the buyer's hold is released.
    let mut tight = cfg.clone();
    tight.budget.daily = Some("0.40".to_string());
    let mut sim = node(&tight, "n1", ledger_for(&tight), false);
    sim.venue(Venue::Akash).asks = vec![ask(Venue::Akash, "bid-1", "0.20", "0.05", T0)];
    sim.tick(&inp(T0));
    sim.payments.hold("hold-job-1", usd("0.70"), T0 + 900);
    let answer = sim
        .broker
        .submit_demand(demand("job-1", "0.70", 2, T0), None, &inp(T0));
    let DemandAnswer::NoFill { reasons } = answer else {
        panic!("expected no fill");
    };
    assert!(
        reasons
            .iter()
            .any(|(_, code)| code == "budget_daily_exhausted"),
        "{reasons:?}"
    );
    assert!(sim.venue(Venue::Akash).rentals.is_empty());
    assert_eq!(
        lock_pay(&sim).status("hold-job-1"),
        Some(HoldStatus::Released)
    );

    // A native-only request stays local and is never brokered.
    let mut sim = node(&cfg, "n1", ledger_for(&cfg), false);
    sim.venue(Venue::Akash).asks = vec![ask(Venue::Akash, "bid-1", "0.20", "0.05", T0)];
    sim.tick(&inp(T0));
    sim.payments.hold("hold-job-1", usd("0.70"), T0 + 900);
    let mut local = demand("job-1", "0.70", 2, T0);
    local.native_only = true;
    assert_eq!(
        sim.broker.submit_demand(local, None, &inp(T0)),
        DemandAnswer::NativePreferred
    );
    assert!(sim.broker.state.trades.is_empty());
    assert_eq!(
        lock_pay(&sim).status("hold-job-1"),
        Some(HoldStatus::Held),
        "the native path still owns that hold"
    );
    // Native supply at the same price wins the tie.
    sim.payments.hold("hold-job-2", usd("0.70"), T0 + 900);
    assert_eq!(
        sim.broker
            .submit_demand(demand("job-2", "0.70", 2, T0), Some(usd("0.70")), &inp(T0)),
        DemandAnswer::NativePreferred
    );
    assert_eq!(sim.external_writes(), 0);
}

/// Both enabled: export one GPU while importing a different one for a
/// concurrent buyer; race a native booking against an external award; no
/// duplicate assignment, no routing loop, independent reconciliation, and
/// zero-spend exports keep running when the purchase cap is exhausted.
#[test]
fn both_directions_at_once() {
    let mut cfg = base_cfg(&["c0mpute->vast", "akash->c0mpute"]);
    cfg.broker.enable_import = true;
    cfg.broker.enable_export = true;
    cfg.budget.daily = Some("0.50".to_string());
    let mut sim = node(&cfg, "n1", ledger_for(&cfg), false);
    sim.broker.add_resource(gpu("n1", "gpu:0"), T0);
    sim.venue(Venue::Vast).peer_ask = Some(usd("0.40"));
    sim.venue(Venue::Akash).asks = vec![ask(Venue::Akash, "bid-1", "0.20", "0.05", T0)];
    sim.tick(&inp(T0));
    assert_eq!(sim.venue(Venue::Vast).listings.len(), 1);

    // A buyer imports a different GPU while ours is on offer outside.
    sim.payments.hold("hold-job-1", usd("0.70"), T0 + 900);
    let DemandAnswer::Matched { trade_id, .. } =
        sim.broker
            .submit_demand(demand("job-1", "0.70", 2, T0), None, &inp(T0))
    else {
        panic!("expected a match");
    };
    sim.tick(&inp(T0 + 60));
    sim.tick(&inp(T0 + 120));
    assert_eq!(
        sim.broker.state.trades[&trade_id].state,
        TradeState::Running
    );
    assert_eq!(
        sim.broker.state.resources.get("gpu:0").unwrap().state,
        ResourceState::Offered,
        "the import did not touch the exported GPU"
    );

    // Race: a native booking arrives as an outside buyer wins the offer.
    sim.venue(Venue::Vast).late_award_on_withdraw = true;
    let answer = sim.broker.native_request("gpu:0", "native-1", T0 + 180);
    assert_eq!(
        answer,
        NativeAnswer::Unavailable {
            reason: "external_award_binding".to_string()
        }
    );
    assert_eq!(
        sim.broker.state.resources.get("gpu:0").unwrap().state,
        ResourceState::Running
    );
    assert_eq!(
        sim.broker
            .state
            .resources
            .get("gpu:0")
            .unwrap()
            .owner
            .as_ref()
            .unwrap()
            .venue,
        Venue::Vast
    );
    assert!(
        sim.broker.state.resources.double_allocations().is_empty(),
        "one GPU, one owner"
    );
    assert_eq!(sim.venue(Venue::Vast).awards.len(), 1);

    // The purchase cap is now exhausted (0.45 of 0.50 held): a second import
    // is refused...
    sim.venue(Venue::Akash).asks = vec![ask(Venue::Akash, "bid-2", "0.20", "0.05", T0 + 240)];
    sim.payments.hold("hold-job-2", usd("0.70"), T0 + 1200);
    let mut second = demand("job-2", "0.70", 2, T0 + 240);
    second.hold_ref = Some("hold-job-2".to_string());
    let DemandAnswer::NoFill { reasons } = sim.broker.submit_demand(second, None, &inp(T0 + 240))
    else {
        panic!("expected no fill");
    };
    assert!(
        reasons.iter().any(|(_, c)| c == "budget_daily_exhausted"),
        "{reasons:?}"
    );
    // ...and a routing loop is refused whatever the budget says.
    sim.payments.hold("hold-job-3", usd("0.10"), T0 + 1200);
    let mut looped = demand("job-3", "0.10", 1, T0 + 240);
    looped.hold_ref = Some("hold-job-3".to_string());
    looped.hops = vec![Venue::Akash];
    assert!(matches!(
        sim.broker.submit_demand(looped, None, &inp(T0 + 240)),
        DemandAnswer::NoFill { .. }
    ));

    // ...while the zero-spend export keeps earning.
    let end = T0 + 180 + 3600;
    sim.venue(Venue::Vast)
        .finish("gpu:0", end, true, None)
        .unwrap();
    lock_dest(&sim).done.insert("job-1".to_string(), true);
    sim.tick(&inp(end));
    assert_eq!(sim.broker.state.trades[&trade_id].state, TradeState::Closed);
    assert_eq!(
        sim.broker.state.resources.get("gpu:0").unwrap().state,
        ResourceState::Offered,
        "exports continue with the purchase cap exhausted"
    );

    // Each direction reconciles on its own.
    let s = sim.broker.state.earnings.summary(0, i64::MAX);
    assert_eq!(s.by_direction["export"].entries, 1);
    assert_eq!(s.by_direction["import"].entries, 1);
    assert_eq!(s.by_direction["export"].realized_gross, 400_000);
    assert_eq!(s.by_direction["import"].realized_gross, 700_000);
    assert_eq!(s.by_direction["export"].realized_platform_fee, 0);
    assert_eq!(s.by_direction["import"].realized_platform_fee, 35_000);
    assert_eq!(lock_pay(&sim).charges.len(), 1);
    assert_eq!(
        lock_pay(&sim).status("hold-job-2"),
        Some(HoldStatus::Released)
    );
    assert!(lock_ledger(&sim).over_cap().is_empty());
}

/// Native regression: with every external adapter off a native job runs as
/// before; one failed provider does not stop another direction.
#[test]
fn native_regression_and_one_failed_provider() {
    // Auto Earn off: the broker does nothing at all.
    let mut cfg = base_cfg(&[]);
    cfg.enabled = false;
    let mut sim = node(&cfg, "n1", ledger_for(&cfg), false);
    sim.broker.add_resource(gpu("n1", "gpu:0"), T0);
    for v in Venue::EXTERNAL {
        sim.venue(v).peer_ask = Some(usd("9.99"));
    }
    for i in 0..30 {
        sim.tick(&native_inp(T0 + i * 60, "gpu:0"));
    }
    assert_eq!(sim.external_writes(), 0);
    assert!(sim.broker.state.trades.is_empty());
    assert!(
        sim.broker
            .state
            .exports
            .values()
            .all(|e| e.shadow && e.route.to_string() == "c0mpute->c0mpute")
    );
    assert_eq!(
        sim.broker.native_request("gpu:0", "native-1", T0 + 1800),
        NativeAnswer::Assigned
    );
    assert_eq!(
        sim.broker.state.resources.get("gpu:0").unwrap().state,
        ResourceState::Running
    );
    sim.broker.native_done("gpu:0", T0 + 5400);
    assert_eq!(
        sim.broker.state.resources.get("gpu:0").unwrap().state,
        ResourceState::Free
    );
    // Auto Earn booked nothing for the native job: its price, receipt and
    // payout stay with the existing path.
    assert_eq!(sim.broker.state.earnings.receipts().count(), 0);
    assert_eq!(lock_ledger(&sim).posted_total(), 0);

    // One provider fails; the other direction keeps going.
    let mut cfg = base_cfg(&["c0mpute->vast", "c0mpute->akash"]);
    cfg.broker.enable_export = true;
    for r in cfg.resources.iter_mut() {
        r.markets = if r.id == "gpu:0" {
            vec!["vast".to_string()]
        } else {
            vec!["akash".to_string()]
        };
    }
    let mut sim = node(&cfg, "n1", ledger_for(&cfg), false);
    sim.broker.add_resource(gpu("n1", "gpu:0"), T0);
    sim.broker.add_resource(gpu("n1", "gpu:1"), T0);
    sim.venue(Venue::Vast).peer_ask = Some(usd("0.40"));
    sim.venue(Venue::Akash).peer_ask = Some(usd("0.38"));
    sim.venue(Venue::Vast).outage = true;
    for i in 0..10 {
        sim.tick(&inp(T0 + i * 60));
    }
    assert!(sim.venue(Venue::Vast).listings.is_empty());
    assert_eq!(
        sim.venue(Venue::Akash).listings.len(),
        1,
        "akash is unaffected by vast being down"
    );
    assert_eq!(
        sim.broker
            .state
            .alerts
            .iter()
            .filter(|a| a.key == "market:vast")
            .count(),
        1,
        "one alert, not one per pass"
    );
    // It comes back and resumes with no one touching anything.
    sim.venue(Venue::Vast).outage = false;
    let mut now = T0 + 600;
    for _ in 0..120 {
        sim.tick(&inp(now));
        now += 60;
    }
    assert_eq!(
        sim.venue(Venue::Vast).listings.len(),
        1,
        "vast resumed on its own"
    );
    assert!(
        sim.broker
            .state
            .journal
            .iter()
            .any(|e| e.kind == "market_resumed" && e.subject == "vast")
    );
}
