//! PRD sections 8.1, 8.3 and 8.4: what a month away from the keyboard
//! meets. Every test drives the production broker against simulated venues
//! and ends by checking that nothing was allocated, charged or spent twice.

mod common;

use c0mpute_auto_earn::adapter::Enrollment;
use c0mpute_auto_earn::broker::{DemandAnswer, ExportPhase, NativeAnswer};
use c0mpute_auto_earn::budget::BudgetAuthority;
use c0mpute_auto_earn::config::CostsConfig;
use c0mpute_auto_earn::decision::Action;
use c0mpute_auto_earn::earnings::{EntryKind, ReceiptStatus};
use c0mpute_auto_earn::money::format_bps;
use c0mpute_auto_earn::resource::{ResourceKind, ResourceSpec, ResourceState};
use c0mpute_auto_earn::routes::{Direction, RouteKey, RouteStatus, all_routes, assess};
use c0mpute_auto_earn::sim::{HoldStatus, Sim, SimRental, gpu, run_standard};
use c0mpute_auto_earn::trade::TradeState;
use c0mpute_auto_earn::venue::Venue;

use common::*;

fn import_node(daily: &str) -> Sim {
    let mut cfg = base_cfg(&["akash->c0mpute"]);
    cfg.broker.enable_import = true;
    cfg.budget.daily = Some(daily.to_string());
    let mut sim = node(&cfg, "n1", ledger_for(&cfg), false);
    sim.venue(Venue::Akash).asks = vec![ask(Venue::Akash, "bid-1", "0.20", "0.05", T0)];
    sim.tick(&inp(T0));
    sim
}

fn open_trade(sim: &mut Sim, job: &str, at: i64) -> String {
    sim.payments
        .hold(&format!("hold-{job}"), usd("0.70"), at + 900);
    match sim
        .broker
        .submit_demand(demand(job, "0.70", 2, at), None, &inp(at))
    {
        DemandAnswer::Matched { trade_id, .. } => trade_id,
        other => panic!("expected a match, got {other:?}"),
    }
}

fn kinds(sim: &Sim) -> Vec<String> {
    sim.broker
        .state
        .journal
        .iter()
        .map(|e| e.kind.clone())
        .collect()
}

fn alerts(sim: &Sim, key_prefix: &str) -> usize {
    sim.broker
        .state
        .alerts
        .iter()
        .filter(|a| a.key.starts_with(key_prefix))
        .count()
}

/// PRD 8.1: two hours at 0.20 plus 0.05 mandatory charges for a backed 0.70
/// sale with a 0.07 fee. Reserve 0.45 gross; 0.18 net, 25.71%, one fee. When
/// the quote rises to 0.25 before purchase, 0.08 and 11.43%: rejected at the
/// 15% threshold with nobody asked.
#[test]
fn the_prd_resale_numbers_end_to_end() {
    let mut sim = import_node("25");
    sim.broker.settings.trade.fee_bps = 1000;
    let id = open_trade(&mut sim, "job-1", T0);
    {
        let t = &sim.broker.state.trades[&id];
        assert_eq!(t.plan.supplier_cost, usd("0.45"));
        assert_eq!(t.plan.expected_net, 180_000);
        assert_eq!(format_bps(t.plan.margin_bps), "25.71%");
    }
    assert_eq!(sim.budget_status(T0).reserved_total, usd("0.45"));
    sim.tick(&inp(T0 + 60));
    sim.tick(&inp(T0 + 120));
    lock_dest(&sim).done.insert("job-1".to_string(), true);
    sim.tick(&inp(T0 + 7200));
    let t = sim.broker.state.trades[&id].clone();
    assert_eq!(t.state, TradeState::Closed);
    let r = sim
        .broker
        .state
        .earnings
        .get(t.receipt_id.as_deref().unwrap())
        .unwrap();
    assert_eq!(
        (r.gross, r.c0mpute_fee, r.cost, r.operator_net),
        (700_000, 70_000, 450_000, 180_000)
    );
    assert_eq!(
        sim.broker
            .state
            .earnings
            .receipts()
            .filter(|x| x.c0mpute_fee != 0)
            .count(),
        1,
        "one fee"
    );

    // The same trade at 0.25 an hour is never opened.
    let mut cfg = base_cfg(&["akash->c0mpute"]);
    cfg.broker.enable_import = true;
    let mut sim = node(&cfg, "n1", ledger_for(&cfg), false);
    sim.broker.settings.trade.fee_bps = 1000;
    sim.venue(Venue::Akash).asks = vec![ask(Venue::Akash, "bid-1", "0.25", "0.05", T0)];
    sim.tick(&inp(T0));
    sim.payments.hold("hold-job-1", usd("0.70"), T0 + 900);
    let DemandAnswer::NoFill { reasons } =
        sim.broker
            .submit_demand(demand("job-1", "0.70", 2, T0), None, &inp(T0))
    else {
        panic!("expected no fill");
    };
    assert!(
        reasons.contains(&(
            "akash->c0mpute".to_string(),
            "below_margin_floor".to_string()
        )),
        "{reasons:?}"
    );
    assert!(sim.venue(Venue::Akash).rentals.is_empty());
    assert_eq!(
        lock_pay(&sim).status("hold-job-1"),
        Some(HoldStatus::Released)
    );
    assert_eq!(sim.external_writes(), 0);
}

#[test]
fn a_lost_acknowledgment_never_funds_a_second_rental() {
    // The rental was created, the answer was lost.
    let mut sim = import_node("25");
    let id = open_trade(&mut sim, "job-1", T0);
    sim.venue(Venue::Akash).lose_next_ack = true;
    sim.tick(&inp(T0 + 60));
    assert_eq!(
        sim.broker.state.trades[&id].state,
        TradeState::SupplierUncertain
    );
    let b = sim.budget_status(T0 + 60);
    assert_eq!(
        (b.uncertain_holds, b.reserved_total),
        (1, usd("0.45")),
        "the hold persists through the timeout"
    );
    sim.tick(&inp(T0 + 120));
    assert_eq!(
        sim.broker.state.trades[&id].state,
        TradeState::SupplierBound,
        "reconciled by operation id, not retried"
    );
    assert_eq!(sim.venue(Venue::Akash).rentals.len(), 1);
    sim.tick(&inp(T0 + 180));
    lock_dest(&sim).done.insert("job-1".to_string(), true);
    sim.tick(&inp(T0 + 7200));
    assert_eq!(sim.broker.state.trades[&id].state, TradeState::Closed);
    assert_eq!(
        sim.venue(Venue::Akash).rentals.len(),
        1,
        "exactly one rental was ever funded"
    );
    assert_eq!(lock_pay(&sim).charges.len(), 1);

    // The call timed out before anything was created.
    let mut sim = import_node("25");
    let id = open_trade(&mut sim, "job-1", T0);
    sim.venue(Venue::Akash).drop_next_write = true;
    sim.tick(&inp(T0 + 60));
    assert_eq!(
        sim.broker.state.trades[&id].state,
        TradeState::SupplierUncertain
    );
    sim.tick(&inp(T0 + 120));
    let t = &sim.broker.state.trades[&id];
    assert_eq!(t.state, TradeState::Unwound);
    assert_eq!(t.history.last().unwrap().note, "reconciled_not_created");
    assert!(sim.venue(Venue::Akash).rentals.is_empty());
    assert_eq!(
        sim.budget_status(T0 + 120).reserved_total,
        0,
        "released only once the provider confirmed nothing exists"
    );
    assert_eq!(
        lock_pay(&sim).status("hold-job-1"),
        Some(HoldStatus::Released)
    );
    assert!(lock_pay(&sim).charges.is_empty());
}

#[test]
fn an_upstream_outage_during_shutdown_is_retried_and_the_buyer_is_charged_once() {
    let mut sim = import_node("25");
    let id = open_trade(&mut sim, "job-1", T0);
    sim.tick(&inp(T0 + 60));
    sim.tick(&inp(T0 + 120));
    lock_dest(&sim).done.insert("job-1".to_string(), true);
    sim.venue(Venue::Akash).teardown_fails = true;
    for i in 0..30 {
        sim.tick(&inp(T0 + 7200 + i * 60));
    }
    let t = sim.broker.state.trades[&id].clone();
    assert_eq!(
        t.state,
        TradeState::Delivered,
        "the trade stays open while the rental may still be running"
    );
    assert!(t.buyer_charged && !t.torn_down);
    assert_eq!(
        lock_pay(&sim).charges.len(),
        1,
        "retries never charge the buyer again"
    );
    assert_eq!(
        alerts(&sim, "teardown:"),
        1,
        "one alert for the stuck teardown"
    );
    assert_eq!(sim.venue(Venue::Akash).open_rentals(), 1);
    assert_eq!(sim.broker.unresolved().len(), 1);
    // The provider comes back; nobody does anything.
    sim.venue(Venue::Akash).teardown_fails = false;
    let mut now = T0 + 7200 + 30 * 60;
    for _ in 0..90 {
        sim.tick(&inp(now));
        now += 60;
    }
    assert_eq!(sim.broker.state.trades[&id].state, TradeState::Closed);
    assert_eq!(sim.venue(Venue::Akash).open_rentals(), 0);
    assert_eq!(lock_pay(&sim).charges.len(), 1);
    assert_eq!(lock_ledger(&sim).posted_total(), usd("0.45"));
    assert_eq!(sim.budget_status(now).reserved_total, 0);
    assert!(sim.broker.unresolved().is_empty());
}

#[test]
fn a_late_charge_after_teardown_keeps_its_original_period_and_corrects_the_books() {
    let mut sim = import_node("25");
    let id = open_trade(&mut sim, "job-1", T0);
    sim.tick(&inp(T0 + 60));
    sim.tick(&inp(T0 + 120));
    lock_dest(&sim).done.insert("job-1".to_string(), true);
    sim.tick(&inp(T0 + 7200));
    assert_eq!(sim.broker.state.trades[&id].state, TradeState::Closed);
    let reference = sim.broker.state.trades[&id].supplier_ref.clone().unwrap();

    // Two days later a volume that kept billing shows up on an invoice.
    let later = T0 + 2 * 86_400;
    sim.tick(&inp(later - 60));
    sim.venue(Venue::Akash)
        .late_charge(&reference, "volume-tail-1", usd("0.03"), later);
    sim.tick(&inp(later));
    sim.tick(&inp(later + 60));
    assert_eq!(
        lock_ledger(&sim).posted_total(),
        usd("0.48"),
        "the charge is real spend"
    );
    let today = sim.budget_status(later + 60);
    assert_eq!(
        today.periods[0].posted, 0,
        "it is booked in the trade's original day, not today's"
    );
    assert_eq!(
        sim.budget_status(T0 + 3600).periods[0].key,
        today.periods[0].key,
        "the status clock never goes back"
    );
    let day_one: u64 = lock_ledger(&sim)
        .posted_entries()
        .iter()
        .filter(|e| e.at_utc < T0 + 86_400 - 12 * 3600)
        .map(|e| e.amount)
        .sum();
    assert_eq!(day_one, usd("0.48"));
    let s = sim.broker.state.earnings.summary(0, i64::MAX);
    assert_eq!(s.total.realized_cost, 480_000);
    assert_eq!(s.total.realized_net, 215_000 - 30_000);
    assert_eq!(
        sim.broker
            .state
            .earnings
            .receipts()
            .filter(|r| r.kind == EntryKind::Correction)
            .count(),
        1
    );
    assert_eq!(alerts(&sim, "late:"), 1);
    // Delivered again, it changes nothing.
    sim.tick(&inp(later + 120));
    assert_eq!(lock_ledger(&sim).posted_total(), usd("0.48"));
}

#[test]
fn a_destination_refusal_unwinds_and_accounts_for_what_it_cost() {
    let mut sim = import_node("25");
    lock_dest(&sim).refuse.insert("job-1".to_string());
    sim.venue(Venue::Akash).bill_bps = 1000;
    let id = open_trade(&mut sim, "job-1", T0);
    sim.tick(&inp(T0 + 60));
    sim.tick(&inp(T0 + 120));
    assert_eq!(sim.broker.state.trades[&id].state, TradeState::Unwinding);
    sim.tick(&inp(T0 + 180));
    let t = sim.broker.state.trades[&id].clone();
    assert_eq!(t.state, TradeState::Unwound);
    assert!(t.torn_down && !t.buyer_charged);
    assert_eq!(
        sim.venue(Venue::Akash).open_rentals(),
        0,
        "stranded capacity was terminated"
    );
    assert!(
        lock_pay(&sim).charges.is_empty(),
        "the buyer pays nothing for a job that never ran"
    );
    assert_eq!(
        lock_pay(&sim).status("hold-job-1"),
        Some(HoldStatus::Released)
    );
    assert_eq!(
        lock_ledger(&sim).posted_total(),
        usd("0.045"),
        "the few minutes the supplier billed are posted"
    );
    assert_eq!(sim.budget_status(T0 + 180).reserved_total, 0);
    let s = sim.broker.state.earnings.summary(0, i64::MAX);
    assert_eq!(
        s.total.realized_net, -45_000,
        "the loss is on the books, not hidden"
    );
    assert_eq!(s.total.realized_platform_fee, 0);
}

#[test]
fn unsafe_unapproved_or_unsupported_supply_is_refused_with_a_reason() {
    let reasons_for = |setup: &dyn Fn(&mut Sim),
                       tweak: &dyn Fn(&mut c0mpute_auto_earn::trade::Demand),
                       fx_stale: bool| {
        let mut cfg = base_cfg(&["akash->c0mpute", "vast->c0mpute"]);
        cfg.broker.enable_import = true;
        let mut sim = node(&cfg, "n1", ledger_for(&cfg), false);
        sim.venue(Venue::Akash).asks = vec![ask(Venue::Akash, "bid-1", "0.20", "0.05", T0)];
        sim.venue(Venue::Vast).asks = vec![ask(Venue::Vast, "offer-1", "0.10", "0", T0)];
        sim.venue(Venue::Golem).asks = vec![ask(Venue::Golem, "g-1", "0.01", "0", T0)];
        setup(&mut sim);
        sim.tick(&inp(T0));
        sim.payments.hold("hold-job-1", usd("0.70"), T0 + 900);
        let mut d = demand("job-1", "0.70", 2, T0);
        tweak(&mut d);
        let mut input = inp(T0);
        input.fx_stale = fx_stale;
        let answer = sim.broker.submit_demand(d, None, &input);
        let rentals: usize = Venue::EXTERNAL
            .iter()
            .map(|v| sim.venue(*v).rentals.len())
            .sum();
        (
            answer,
            rentals,
            sim.external_writes(),
            lock_pay(&sim).status("hold-job-1"),
        )
    };
    let code = |answer: &DemandAnswer, route: &str| match answer {
        DemandAnswer::NoFill { reasons } => reasons
            .iter()
            .find(|(r, _)| r == route)
            .map(|(_, c)| c.clone())
            .unwrap_or_default(),
        other => panic!("expected no fill, got {other:?}"),
    };

    // Unapproved resale: a cheaper offer on a route nobody approved is not
    // taken, and a route the provider's terms forbid stays off even when the
    // operator approved it.
    let (answer, ..) = reasons_for(&|s| s.venue(Venue::Akash).asks.clear(), &|_| {}, false);
    assert_eq!(code(&answer, "golem->c0mpute"), "route_not_approved");
    assert_eq!(
        code(&answer, "vast->c0mpute"),
        "terms_prohibit_service_bureau"
    );
    assert_eq!(code(&answer, "akash->c0mpute"), "no_supply");

    // Stale FX: nothing priced in a token is bought on an old rate.
    let (answer, rentals, writes, hold) = reasons_for(
        &|s| s.venue(Venue::Akash).asks[0].asset = "AKT".to_string(),
        &|_| {},
        true,
    );
    assert_eq!(code(&answer, "akash->c0mpute"), "fx_stale");
    assert_eq!((rentals, writes, hold), (0, 0, Some(HoldStatus::Released)));

    // Unsupported API: the provider has no buying interface.
    let (answer, rentals, ..) = reasons_for(
        &|s| s.venue(Venue::Akash).demand_supported = false,
        &|_| {},
        false,
    );
    assert_eq!(code(&answer, "akash->c0mpute"), "adapter_blocked");
    assert_eq!(rentals, 0);

    // Unbounded egress: the supplier bills per GB and the job has no bound.
    let (answer, rentals, ..) = reasons_for(
        &|s| s.venue(Venue::Akash).asks[0].egress_per_gb = 10_000,
        &|_| {},
        false,
    );
    assert_eq!(code(&answer, "akash->c0mpute"), "unbounded_egress");
    assert_eq!(rentals, 0);

    // No provider-enforced expiry: a local timer is not enough.
    let (answer, ..) = reasons_for(
        &|s| s.venue(Venue::Akash).asks[0].hard_end_at = None,
        &|_| {},
        false,
    );
    assert_eq!(code(&answer, "akash->c0mpute"), "no_enforceable_expiry");

    // Interruptible supply for a firm delivery.
    let (answer, ..) = reasons_for(
        &|s| s.venue(Venue::Akash).asks[0].interruptible = true,
        &|_| {},
        false,
    );
    assert_eq!(code(&answer, "akash->c0mpute"), "interruptible_supply");

    // The buyer keeps the job on c0mpute.
    let (answer, ..) = reasons_for(&|_| {}, &|d| d.external_ok = false, false);
    assert_eq!(
        code(&answer, "akash->c0mpute"),
        "external_processing_not_allowed"
    );
}

#[test]
fn losing_budget_authority_stops_new_obligations_and_nothing_else() {
    let mut cfg = base_cfg(&["akash->c0mpute", "c0mpute->vast"]);
    cfg.broker.enable_import = true;
    cfg.broker.enable_export = true;
    let mut sim = node(&cfg, "n1", ledger_for(&cfg), false);
    sim.broker.add_resource(gpu("n1", "gpu:0"), T0);
    sim.broker.add_resource(gpu("n1", "gpu:1"), T0);
    sim.venue(Venue::Vast).peer_ask = Some(usd("0.40"));
    sim.tick(&inp(T0));
    assert_eq!(sim.venue(Venue::Vast).listings.len(), 2);
    sim.venue(Venue::Vast).award("gpu:0", T0 + 30).unwrap();
    sim.tick(&inp(T0 + 60));
    // A native job takes gpu:1, so its offer is gone when authority is lost.
    assert_eq!(
        sim.broker.native_request("gpu:1", "native-1", T0 + 90),
        NativeAnswer::Assigned
    );

    // The daemon is partitioned past its lease; a replacement takes over.
    let later = T0 + 600;
    lock_ledger(&sim)
        .acquire("n1#replacement", later, 86_400)
        .unwrap();
    sim.venue(Venue::Akash).asks = vec![ask(Venue::Akash, "bid-1", "0.20", "0.05", later)];
    sim.broker.native_done("gpu:1", later);
    sim.tick(&inp(later));
    assert_eq!(alerts(&sim, "authority"), 1);
    // No new purchase...
    sim.payments.hold("hold-job-1", usd("0.70"), later + 900);
    let DemandAnswer::NoFill { reasons } =
        sim.broker
            .submit_demand(demand("job-1", "0.70", 2, later), None, &inp(later))
    else {
        panic!("expected no fill");
    };
    assert!(
        reasons.iter().any(|(_, c)| c == "no_budget_authority"),
        "{reasons:?}"
    );
    assert!(sim.venue(Venue::Akash).rentals.is_empty());
    assert_eq!(
        lock_pay(&sim).status("hold-job-1"),
        Some(HoldStatus::Released)
    );
    // ...and no new offer for the freed GPU...
    for i in 1..10 {
        sim.tick(&inp(later + i * 60));
    }
    assert!(
        sim.venue(Venue::Vast).listings.is_empty(),
        "a fenced-out daemon lists nothing new"
    );
    assert!(kinds(&sim).contains(&"publish_skipped".to_string()));
    // ...while the obligation it already had is served to the end and accounted.
    let end = later + 3600;
    sim.venue(Venue::Vast)
        .finish("gpu:0", end, true, None)
        .unwrap();
    sim.tick(&inp(end));
    assert_eq!(sim.broker.state.earnings.receipts().count(), 1);
    assert_eq!(
        sim.broker.state.resources.get("gpu:0").unwrap().state,
        ResourceState::Free
    );
    assert_eq!(alerts(&sim, "authority"), 1, "reported once");
}

#[test]
fn stranded_rentals_are_swept_and_anything_else_on_the_account_is_left_alone() {
    let mut sim = import_node("25");
    let rental = |reference: &str, op: &str| SimRental {
        reference: reference.to_string(),
        op_id: op.to_string(),
        quote_id: "bid-x".to_string(),
        max_total: usd("0.45"),
        started_at: T0,
        end_at: T0 + 7200,
        torn_down: false,
    };
    {
        let mut a = sim.venue(Venue::Akash);
        // Ours by label, with no trade behind it (a crash between rent and record).
        a.rentals.insert(
            "akash-R90".to_string(),
            rental("akash-R90", "trade-n1-90:rent"),
        );
        // Another node's rental on the same account.
        a.rentals.insert(
            "akash-R91".to_string(),
            rental("akash-R91", "trade-n2-7:rent"),
        );
        // Something the operator started by hand.
        a.rentals
            .insert("akash-R92".to_string(), rental("akash-R92", ""));
    }
    for i in 1..6 {
        sim.tick(&inp(T0 + i * 60));
    }
    let a = sim.venue(Venue::Akash);
    assert!(
        a.rentals["akash-R90"].torn_down,
        "the stranded rental was terminated"
    );
    assert!(
        !a.rentals["akash-R91"].torn_down,
        "another node's rental is not ours to end"
    );
    assert!(
        !a.rentals["akash-R92"].torn_down,
        "an unlabeled resource is never touched"
    );
    drop(a);
    assert_eq!(alerts(&sim, "orphan:"), 1);
    assert_eq!(
        kinds(&sim)
            .iter()
            .filter(|k| *k == "unrecognized_obligation")
            .count(),
        1,
        "reported once, not every pass"
    );
    // What the orphan cost is posted as spend even though no trade explains it.
    assert_eq!(lock_ledger(&sim).posted_total(), usd("0.45"));
    assert_eq!(alerts(&sim, "charge:"), 1);
}

#[test]
fn two_nodes_on_one_budget_cannot_both_spend_what_only_one_can() {
    let mut cfg = base_cfg(&["akash->c0mpute"]);
    cfg.broker.enable_import = true;
    cfg.budget.daily = Some("0.50".to_string());
    let ledger = ledger_for(&cfg);
    let mut a = node(&cfg, "n1", ledger.clone(), false);
    let mut b = node(&cfg, "n2", ledger.clone(), false);
    for sim in [&mut a, &mut b] {
        sim.venue(Venue::Akash).asks = vec![ask(Venue::Akash, "bid-1", "0.20", "0.05", T0)];
        sim.tick(&inp(T0));
        sim.payments.hold("hold-job-1", usd("0.70"), T0 + 900);
    }
    let first = a
        .broker
        .submit_demand(demand("job-1", "0.70", 2, T0), None, &inp(T0));
    let second = b
        .broker
        .submit_demand(demand("job-1", "0.70", 2, T0), None, &inp(T0));
    assert!(matches!(first, DemandAnswer::Matched { .. }));
    let DemandAnswer::NoFill { reasons } = second else {
        panic!("the second node must be refused");
    };
    assert!(
        reasons.iter().any(|(_, c)| c == "budget_daily_exhausted"),
        "{reasons:?}"
    );
    assert_eq!(ledger.status(T0).reserved_total, usd("0.45"));
    assert_eq!(
        ledger.status(T0).authorities.len(),
        2,
        "each node has its own lease on the one ledger"
    );
    assert!(b.venue(Venue::Akash).rentals.is_empty());
}

fn storage_costs() -> CostsConfig {
    CostsConfig {
        power_usd_per_kwh: Some("0".to_string()),
        tariff: vec![],
        idle_watts: Some(0),
        load_watts: Some(0),
        bandwidth_usd_per_gb: Some("0".to_string()),
        wear_usd_per_hour: Some("0.001".to_string()),
        rental_usd_per_hour: None,
        rental_includes_power: false,
    }
}

/// Storj: occupied disk is never rotated into spot work, and pause or
/// disable keeps the node serving with its data and identity intact.
#[test]
fn storj_data_is_preserved_through_pause_and_disable() {
    let mut cfg = base_cfg(&["c0mpute->storj", "c0mpute->vast"]);
    cfg.broker.enable_export = true;
    cfg.costs = storage_costs();
    cfg.resources.clear();
    cfg.resources
        .push(c0mpute_auto_earn::config::ResourceConsent {
            id: "disk:/mnt/storj".to_string(),
            markets: vec!["storj".to_string(), "vast".to_string()],
            ..Default::default()
        });
    let mut sim = node(&cfg, "n1", ledger_for(&cfg), false);
    sim.broker.add_resource(
        ResourceSpec {
            id: "disk:/mnt/storj".to_string(),
            node: "n1".to_string(),
            kind: ResourceKind::Disk,
            gpu_uuid: None,
            vram_mib: 0,
            cpu_milli: 0,
            ram_mib: 0,
            disk_gb: 4000,
        },
        T0,
    );
    {
        let mut s = sim.venue(Venue::Storj);
        s.peer_ask = Some(usd("0.005"));
        s.fixed_reward = true;
    }
    sim.tick(&inp(T0));
    assert_eq!(
        sim.venue(Venue::Storj).listings.len(),
        1,
        "the fixed reward clears the margin floor, so the disk is enrolled"
    );
    // Satellites start storing data on it.
    sim.venue(Venue::Storj)
        .award("disk:/mnt/storj", T0 + 60)
        .unwrap();
    sim.tick(&inp(T0 + 60));
    assert_eq!(
        sim.broker.state.exports["disk:/mnt/storj"].phase,
        ExportPhase::Committed
    );
    // A much better spot price appears elsewhere: the occupied disk stays put.
    sim.venue(Venue::Vast).peer_ask = Some(usd("5.00"));
    for i in 2..40 {
        let r = sim.tick(&inp(T0 + i * 60));
        assert!(
            r.decisions
                .iter()
                .all(|d| matches!(d.action, Action::Keep { .. })),
            "{:?}",
            r.decisions.iter().map(|d| &d.action).collect::<Vec<_>>()
        );
    }
    assert!(sim.venue(Venue::Vast).listings.is_empty());
    // Pause, then the global stop: the node keeps serving.
    sim.broker.pause(Venue::Storj, T0 + 3000);
    sim.broker.disable_all(T0 + 3060);
    for i in 0..20 {
        sim.tick(&inp(T0 + 3120 + i * 60));
    }
    assert_eq!(
        sim.venue(Venue::Storj).awards.len(),
        1,
        "entrusted data is still being served"
    );
    assert_eq!(
        sim.broker
            .state
            .resources
            .get("disk:/mnt/storj")
            .unwrap()
            .state,
        ResourceState::Running
    );
    let unresolved = sim.broker.unresolved();
    assert_eq!(
        unresolved.len(),
        1,
        "the standing obligation is surfaced: {unresolved:?}"
    );
    let destroys = sim
        .transport
        .calls
        .lock()
        .unwrap()
        .iter()
        .filter(|c| c.signature().contains("withdraw") || c.signature().contains("destroy"))
        .count();
    assert_eq!(
        destroys, 0,
        "nothing was withdrawn or destroyed to chase yield"
    );
}

/// Render: enrollment may be queued. Salad: balance is not cash.
#[test]
fn pending_enrollment_and_noncash_balances() {
    // A pending enrollment suspends only that market, is reported once and
    // clears on its own.
    let mut cfg = base_cfg(&[
        "c0mpute->vast",
        "c0mpute->render",
        "c0mpute->salad",
        "c0mpute->akash",
    ]);
    cfg.broker.enable_export = true;
    for r in cfg.resources.iter_mut() {
        r.markets = if r.id == "gpu:0" {
            vec![
                "vast".to_string(),
                "render".to_string(),
                "salad".to_string(),
            ]
        } else {
            vec!["akash".to_string()]
        };
    }
    let mut sim = node(&cfg, "n1", ledger_for(&cfg), false);
    sim.broker.add_resource(gpu("n1", "gpu:0"), T0);
    sim.broker.add_resource(gpu("n1", "gpu:1"), T0);
    sim.venue(Venue::Vast).peer_ask = Some(usd("0.40"));
    sim.venue(Venue::Vast).enrollment = Enrollment::Pending;
    sim.venue(Venue::Akash).peer_ask = Some(usd("0.38"));
    sim.venue(Venue::Render).peer_ask = Some(usd("9.00"));
    sim.venue(Venue::Salad).peer_ask = Some(usd("9.00"));
    sim.venue(Venue::Salad).asset = "points".to_string();
    for i in 0..120 {
        sim.tick(&inp(T0 + i * 60));
    }
    assert!(
        sim.venue(Venue::Vast).listings.is_empty(),
        "nothing is listed while identity verification is pending"
    );
    assert_eq!(
        sim.venue(Venue::Akash).listings.len(),
        1,
        "other markets are unaffected"
    );
    assert_eq!(
        alerts(&sim, "enrollment:vast"),
        1,
        "the blocker is reported once in two hours"
    );
    let d = sim.broker.explain("gpu:0").unwrap().clone();
    assert_eq!(d.action, Action::Idle);
    let code = |route: &str| {
        d.rejected
            .iter()
            .find(|r| r.route.to_string() == route)
            .map(|r| r.code.clone())
            .unwrap_or_default()
    };
    assert_eq!(code("c0mpute->vast"), "enrollment_pending");
    // Render and Salad never get a bid, whatever they appear to pay.
    assert_eq!(
        code("c0mpute->render"),
        "terms_prohibit_third_party_compute"
    );
    assert_eq!(code("c0mpute->salad"), "terms_prohibit_commercial_use");
    assert!(
        sim.venue(Venue::Render).listings.is_empty() && sim.venue(Venue::Salad).listings.is_empty()
    );
    assert_eq!(
        sim.venue(Venue::Render).writes + sim.venue(Venue::Salad).writes,
        0
    );
    // Verification clears; the market resumes with nobody touching it.
    sim.venue(Venue::Vast).enrollment = Enrollment::Approved;
    sim.tick(&inp(T0 + 7200));
    sim.tick(&inp(T0 + 7260));
    assert_eq!(sim.venue(Venue::Vast).listings.len(), 1);
    assert!(
        sim.broker
            .state
            .journal
            .iter()
            .any(|e| e.kind == "market_resumed" && e.subject == "vast")
    );

    // Salad Balance and projected earnings are recorded apart and never
    // counted as realized income.
    use c0mpute_auto_earn::adapter::{ExternalReceipt, ExternalReceiptKind};
    sim.venue(Venue::Salad)
        .receipts_supply
        .push(ExternalReceipt {
            id: "salad-balance-1".to_string(),
            venue: Venue::Salad,
            kind: ExternalReceiptKind::Reward,
            reference: "chopping".to_string(),
            asset: "points".to_string(),
            amount_raw: "1250 Salad Balance (projected)".to_string(),
            usd: Some(usd("12.50")),
            converted_at: None,
            at: T0 + 7300,
            billable_secs: 3600,
            settled: false,
            payout_ref: None,
        });
    sim.tick(&inp(T0 + 7320));
    let r = sim
        .broker
        .state
        .earnings
        .get("salad:salad-balance-1")
        .unwrap();
    assert_eq!(r.status, ReceiptStatus::Estimate);
    assert_eq!(r.gross, 0, "no cash value is inferred");
    assert_eq!(r.amount_raw, "1250 Salad Balance (projected)");
    assert_eq!(
        sim.broker.state.earnings.summary(0, i64::MAX).by_market["salad"].realized_net,
        0
    );
}

/// Every price change is decided within one refresh interval, confirmed at
/// the next provider write, and near-equal venues never oscillate.
#[test]
fn price_changes_are_decided_within_one_refresh_without_oscillation() {
    let mut cfg = base_cfg(&["c0mpute->vast", "c0mpute->akash"]);
    cfg.broker.enable_export = true;
    let mut sim = node(&cfg, "n1", ledger_for(&cfg), false);
    sim.broker.add_resource(gpu("n1", "gpu:0"), T0);
    sim.venue(Venue::Vast).peer_ask = Some(usd("0.40"));
    sim.venue(Venue::Akash).peer_ask = Some(usd("0.39"));
    sim.tick(&inp(T0));
    assert_eq!(
        sim.venue(Venue::Vast).listings.values().next().unwrap().ask,
        Some(usd("0.40"))
    );

    // The market moves; the very next pass reprices, and reads it back.
    sim.venue(Venue::Vast).peer_ask = Some(usd("0.44"));
    let r = sim.tick(&inp(T0 + 60));
    assert_eq!(
        r.decisions[0].action,
        Action::Reprice {
            route: RouteKey::parse("c0mpute->vast").unwrap(),
            ask_per_hour: usd("0.44")
        }
    );
    assert_eq!(r.decisions[0].at, T0 + 60);
    assert_eq!(
        sim.venue(Venue::Vast).listings.values().next().unwrap().ask,
        Some(usd("0.44"))
    );
    assert!(!sim.broker.state.exports["gpu:0"].unconfirmed_write);

    // A write the provider does not show yet is flagged, then cleared once it reads back.
    sim.venue(Venue::Vast).publish_unverified = true;
    sim.venue(Venue::Vast).peer_ask = Some(usd("0.45"));
    sim.tick(&inp(T0 + 120));
    assert!(sim.broker.state.exports["gpu:0"].unconfirmed_write);
    assert!(kinds(&sim).contains(&"delayed_confirmation".to_string()));
    sim.venue(Venue::Vast).publish_unverified = false;
    sim.tick(&inp(T0 + 180));
    assert!(
        !sim.broker.state.exports["gpu:0"].unconfirmed_write,
        "confirmed at the next read"
    );

    // Two venues trade places by a cent every pass for five hours: the offer never moves.
    let before = kinds(&sim)
        .iter()
        .filter(|k| *k == "export_withdrawn")
        .count();
    for i in 0..300 {
        let (v, a) = if i % 2 == 0 {
            ("0.45", "0.46")
        } else {
            ("0.46", "0.45")
        };
        sim.venue(Venue::Vast).peer_ask = Some(usd(v));
        sim.venue(Venue::Akash).peer_ask = Some(usd(a));
        sim.tick(&inp(T0 + 240 + i * 60));
    }
    assert_eq!(
        kinds(&sim)
            .iter()
            .filter(|k| *k == "export_withdrawn")
            .count(),
        before,
        "no oscillation between near-equal venues"
    );
    assert_eq!(sim.venue(Venue::Vast).listings.len(), 1);
    assert!(sim.venue(Venue::Akash).listings.is_empty());
    // A real, lasting improvement does move it, after the dwell time and two samples.
    sim.venue(Venue::Akash).peer_ask = Some(usd("0.90"));
    sim.tick(&inp(T0 + 240 + 300 * 60));
    assert!(
        sim.venue(Venue::Akash).listings.is_empty(),
        "one sample is not enough"
    );
    sim.tick(&inp(T0 + 240 + 301 * 60));
    assert_eq!(sim.venue(Venue::Akash).listings.len(), 1);
    assert!(sim.venue(Venue::Vast).listings.is_empty());
    assert!(sim.broker.state.resources.double_allocations().is_empty());
}

/// PRD 8.3: twenty-four hours unattended with a tariff spike, an FX crash,
/// a competitor undercut, a native job, an outage, rate limiting, a lost
/// acknowledgment, a reboot, a duplicated payout, a reversal and expired
/// credentials.
#[test]
fn twenty_four_hours_unattended() {
    let mut cfg = base_cfg(&[
        "c0mpute->vast",
        "c0mpute->akash",
        "c0mpute->livepeer",
        "akash->c0mpute",
    ]);
    cfg.broker.enable_export = true;
    cfg.broker.enable_import = true;
    for r in cfg.resources.iter_mut() {
        r.markets = if r.id == "gpu:0" {
            vec!["vast".to_string(), "akash".to_string()]
        } else {
            vec!["livepeer".to_string()]
        };
    }
    let mut sim = node(&cfg, "n1", ledger_for(&cfg), false);
    sim.broker.settings.fill_bps = (5000, 0);
    sim.broker.add_resource(gpu("n1", "gpu:0"), T0);
    sim.broker.add_resource(gpu("n1", "gpu:1"), T0);
    sim.venue(Venue::Vast).peer_ask = Some(usd("0.40"));
    sim.venue(Venue::Akash).peer_ask = Some(usd("0.38"));
    {
        let mut l = sim.venue(Venue::Livepeer);
        l.peer_ask = Some(usd("0.30"));
        l.asset = "ETH".to_string();
    }
    let normal_costs = sim.broker.settings.costs.clone();
    let at = |m: i64| T0 + m * 60;
    let listed = |sim: &Sim, v: Venue| sim.venue(v).listings.len();
    let mut imports: Vec<String> = Vec::new();
    let mut earning_id = String::new();

    for m in 0..1440i64 {
        let now = at(m);
        let mut input = inp(now);
        match m {
            // A buyer imports a GPU three times during the day.
            30 | 500 | 1000 => {
                sim.venue(Venue::Akash).asks =
                    vec![ask(Venue::Akash, &format!("bid-{m}"), "0.20", "0.05", now)];
                let job = format!("job-{m}");
                imports.push(open_trade(&mut sim, &job, now));
                lock_dest(&sim).done.insert(job, true);
            }
            // A competitor undercuts on Vast.
            60 => sim.venue(Venue::Vast).peer_ask = Some(usd("0.30")),
            // A tariff spike: nothing clears the floor any more.
            120 => {
                let mut spike = cfg.costs.clone();
                spike.power_usd_per_kwh = Some("3.00".to_string());
                sim.broker.settings.costs = spike.model().ok();
            }
            180 => sim.broker.settings.costs = normal_costs.clone(),
            // A native job takes gpu:0 for an hour.
            300 => assert_eq!(
                sim.broker.native_request("gpu:0", "native-1", now),
                NativeAnswer::Assigned
            ),
            360 => sim.broker.native_done("gpu:0", now),
            // Akash goes down for half an hour.
            420 => sim.venue(Venue::Akash).outage = true,
            450 => sim.venue(Venue::Akash).outage = false,
            // Vast rate limits us and asks for ten minutes.
            540 => sim.venue(Venue::Vast).rate_limited = Some(600),
            545 => sim.venue(Venue::Vast).rate_limited = None,
            // The next publish on Akash loses its answer.
            600 => {
                assert_eq!(
                    sim.broker.native_request("gpu:0", "native-2", now),
                    NativeAnswer::Assigned
                );
                sim.venue(Venue::Akash).lose_next_ack = true;
                sim.broker.native_done("gpu:0", now);
            }
            // An outside buyer rents gpu:0 for two hours; the payout arrives twice.
            660 => {
                sim.venue(Venue::Akash)
                    .award("gpu:0", now)
                    .expect("an open offer to award");
            }
            780 => {
                earning_id = sim
                    .venue(Venue::Akash)
                    .finish("gpu:0", now, true, Some("payout-1"))
                    .unwrap();
                sim.venue(Venue::Akash)
                    .pay_out("payout-1", usd("0.76"), now);
                sim.venue(Venue::Akash)
                    .pay_out("payout-1", usd("0.76"), now);
            }
            // The venue later reverses that payment.
            840 => sim.venue(Venue::Akash).reverse(&earning_id, now),
            // Credentials expire on Akash for twenty minutes.
            900 => sim.venue(Venue::Akash).auth_expired = true,
            920 => sim.venue(Venue::Akash).auth_expired = false,
            // The box reboots.
            960 => sim = sim.reboot().unwrap(),
            _ => {}
        }
        // The FX feed is stale for half an hour.
        input.fx_stale = (240..270).contains(&m);
        let report = sim.tick(&input);

        match m {
            0 => {
                assert_eq!(
                    (listed(&sim, Venue::Vast), listed(&sim, Venue::Livepeer)),
                    (1, 1)
                );
            }
            // The undercut is decided on the first pass after it was seen.
            60 => {
                assert!(report.decisions.iter().any(|d| matches!(d.action, Action::Reprice { ask_per_hour, .. } if ask_per_hour == usd("0.30"))), "{:?}", report.decisions.iter().map(|d| (&d.action, &d.reason)).collect::<Vec<_>>());
                assert_eq!(
                    sim.venue(Venue::Vast).listings.values().next().unwrap().ask,
                    Some(usd("0.30"))
                );
            }
            // Two fresh samples later it has moved to the better venue.
            62 => assert_eq!(
                (listed(&sim, Venue::Vast), listed(&sim, Venue::Akash)),
                (0, 1)
            ),
            // The spike withdraws every uncommitted offer at once, without a prompt.
            120 => {
                assert_eq!(
                    listed(&sim, Venue::Vast)
                        + listed(&sim, Venue::Akash)
                        + listed(&sim, Venue::Livepeer),
                    0
                );
                assert!(
                    report
                        .decisions
                        .iter()
                        .all(|d| matches!(d.action, Action::Withdraw { .. }))
                );
            }
            181 => assert_eq!(
                (listed(&sim, Venue::Akash), listed(&sim, Venue::Livepeer)),
                (1, 1)
            ),
            // Stale FX: the ETH-priced offer comes down, the USD one stays.
            241 => assert_eq!(
                (listed(&sim, Venue::Akash), listed(&sim, Venue::Livepeer)),
                (1, 0)
            ),
            272 => assert_eq!(listed(&sim, Venue::Livepeer), 1),
            301 => assert_eq!(
                sim.broker.state.resources.get("gpu:0").unwrap().state,
                ResourceState::Running
            ),
            362 => assert_eq!(listed(&sim, Venue::Akash), 1),
            // During the outage the offer's state is unknown: nobody schedules that GPU.
            425 => assert_eq!(
                sim.broker.state.resources.get("gpu:0").unwrap().state,
                ResourceState::Quarantined
            ),
            500 => assert_eq!(
                sim.broker.state.resources.get("gpu:0").unwrap().state,
                ResourceState::Offered,
                "back by itself after the outage"
            ),
            541 => {
                let next = sim.broker.state.venues[&Venue::Vast]
                    .backoff
                    .next_attempt_at;
                assert!(
                    next >= at(540) + 600,
                    "the provider's retry-after is honored"
                );
            }
            // The lost acknowledgment is reconciled: one offer, not two.
            605 => assert_eq!(listed(&sim, Venue::Akash), 1),
            700 => {
                assert_eq!(
                    sim.venue(Venue::Akash).awards.len(),
                    1,
                    "the binding job runs undisturbed"
                );
                assert_eq!(
                    sim.broker.state.resources.get("gpu:0").unwrap().state,
                    ResourceState::Running
                );
            }
            781 => {
                let r = sim
                    .broker
                    .state
                    .earnings
                    .get(&format!("akash:{earning_id}"))
                    .unwrap();
                assert_eq!(r.status, ReceiptStatus::Paid);
                assert_eq!(r.gross, 760_000);
                assert!(
                    sim.broker.state.earnings.unmatched().is_empty(),
                    "the duplicated payout was counted once"
                );
                assert_eq!(sim.broker.state.earnings.payouts().count(), 1);
            }
            841 => {
                let s = sim.broker.state.earnings.summary(0, i64::MAX);
                assert_eq!(
                    s.by_direction["export"].realized_net, 0,
                    "the reversal is a compensating entry"
                );
                assert_eq!(s.by_direction["export"].entries, 2);
            }
            // After the reboot provider truth is read before anything is scheduled.
            965 => {
                assert_eq!(
                    listed(&sim, Venue::Akash) + listed(&sim, Venue::Vast),
                    1,
                    "no duplicate offer after a restart"
                );
                assert_eq!(listed(&sim, Venue::Livepeer), 1);
            }
            _ => {}
        }
    }

    // The day ends clean.
    for id in &imports {
        assert_eq!(
            sim.broker.state.trades[id].state,
            TradeState::Closed,
            "{id}"
        );
    }
    assert!(
        sim.broker.state.resources.double_allocations().is_empty(),
        "no duplicate allocation"
    );
    {
        let p = lock_pay(&sim);
        assert_eq!(p.charges.len(), 3);
        let mut holds: Vec<&String> = p.charges.iter().map(|c| &c.1).collect();
        holds.sort();
        holds.dedup();
        assert_eq!(holds.len(), 3, "no buyer was charged twice");
        assert!(p.stranded().is_empty(), "no stranded hold");
    }
    assert_eq!(
        lock_ledger(&sim).posted_total(),
        usd("1.35"),
        "three rentals at 0.45, nothing else"
    );
    assert!(
        lock_ledger(&sim).over_cap().is_empty(),
        "no unauthorized spend"
    );
    assert_eq!(sim.budget_status(at(1440)).reserved_total, 0);
    for v in Venue::EXTERNAL {
        assert_eq!(
            sim.venue(v).open_rentals(),
            0,
            "{v}: a rental was left running"
        );
    }
    // Each blocker raised one alert when it happened, not one per pass.
    assert_eq!(
        alerts(&sim, "market:akash"),
        2,
        "the outage and the expired credentials"
    );
    assert_eq!(alerts(&sim, "market:vast"), 1, "the rate limit");
    assert_eq!(
        sim.broker.state.alerts.len(),
        3,
        "{:?}",
        sim.broker.state.alerts
    );
    let resumed = sim
        .broker
        .state
        .journal
        .iter()
        .filter(|e| e.kind == "market_resumed")
        .count();
    assert!(resumed >= 3, "every failed market resumed on its own");
}

/// PRD 8.1: a deterministic demo for every direction and all 56 route
/// assessments. A candidate route trades in simulation; a blocked route does
/// nothing and says which evidence blocks it.
#[test]
fn every_one_of_the_56_routes_has_a_deterministic_demo() {
    let mut traded: Vec<String> = Vec::new();
    for route in all_routes() {
        let a = assess(route, false);
        let name = route.to_string();
        let mut cfg = base_cfg(&[name.as_str()]);
        cfg.broker.enable_import = true;
        cfg.broker.enable_export = true;
        cfg.broker.enable_cross_market = true;
        let mut sim = node(&cfg, "n1", ledger_for(&cfg), false);
        sim.broker.add_resource(gpu("n1", "gpu:0"), T0);
        for v in Venue::EXTERNAL {
            let mut s = sim.venue(v);
            s.peer_ask = Some(usd("0.40"));
            s.asks = vec![ask(v, &format!("{v}-offer"), "0.20", "0.05", T0)];
        }
        sim.tick(&inp(T0));
        let first_block = a
            .reasons
            .iter()
            .find(|r| r.is_hard_block())
            .map(|r| r.code().to_string());
        let did_trade = match route.direction() {
            Direction::Export => {
                let listed = sim.venue(route.dst).listings.len() == 1;
                if !listed {
                    let d = sim.broker.explain("gpu:0").unwrap();
                    assert_eq!(
                        d.rejected
                            .iter()
                            .find(|r| r.route == route)
                            .map(|r| r.code.clone()),
                        first_block,
                        "{name}"
                    );
                }
                listed
            }
            Direction::Import | Direction::CrossMarket => {
                sim.payments.hold("hold-job-1", usd("0.70"), T0 + 900);
                let mut d = demand("job-1", "0.70", 2, T0);
                d.venue = route.dst;
                match sim.broker.submit_demand(d, None, &inp(T0)) {
                    DemandAnswer::Matched { route: r, .. } => {
                        assert_eq!(r, route);
                        sim.tick(&inp(T0 + 60));
                        sim.tick(&inp(T0 + 120));
                        lock_dest(&sim).done.insert("job-1".to_string(), true);
                        sim.tick(&inp(T0 + 7200));
                        assert_eq!(
                            sim.broker.state.trades.values().next().unwrap().state,
                            TradeState::Closed,
                            "{name}"
                        );
                        assert_eq!(sim.venue(route.src).open_rentals(), 0, "{name}: teardown");
                        true
                    }
                    DemandAnswer::NoFill { reasons } => {
                        let code = reasons
                            .iter()
                            .find(|(r, _)| *r == name)
                            .map(|(_, c)| c.clone());
                        assert_eq!(code, first_block, "{name}: {reasons:?}");
                        false
                    }
                    other => panic!("{name}: {other:?}"),
                }
            }
            Direction::Native => unreachable!(),
        };
        assert_eq!(
            did_trade,
            a.status == RouteStatus::Candidate,
            "{name}: status {:?}, reasons {:?}",
            a.status,
            a.reasons
        );
        if !did_trade {
            assert_eq!(
                sim.external_writes(),
                0,
                "{name}: a blocked route wrote to a provider"
            );
            assert!(!a.evidence.is_empty(), "{name}: blocked without evidence");
        } else {
            traded.push(name);
        }
        assert!(sim.broker.state.resources.double_allocations().is_empty());
    }
    traded.sort();
    assert_eq!(
        traded,
        vec![
            "akash->c0mpute",
            "akash->livepeer",
            "c0mpute->akash",
            "c0mpute->golem",
            "c0mpute->livepeer",
            "c0mpute->storj",
            "c0mpute->vast",
            "livepeer->c0mpute"
        ],
        "exactly the candidate routes trade in simulation; every other route is blocked with evidence"
    );
}

/// PRD 8.1: cross-market resale is qualified on its own. In simulation the
/// one candidate pair closes with a supplier invoice, a downstream receipt,
/// the fee, a budget journal and a verified teardown. No real pair is
/// qualified: it stays labeled unverified.
#[test]
fn cross_market_resale_closes_in_simulation_and_stays_unverified_in_reality() {
    let mut cfg = base_cfg(&["akash->livepeer"]);
    cfg.broker.enable_cross_market = true;
    let mut sim = node(&cfg, "n1", ledger_for(&cfg), false);
    sim.venue(Venue::Akash).asks = vec![ask(Venue::Akash, "bid-1", "0.20", "0.05", T0)];
    sim.tick(&inp(T0));
    sim.payments.hold("hold-order-1", usd("0.70"), T0 + 900);
    let mut order = demand("order-1", "0.70", 2, T0);
    order.venue = Venue::Livepeer;
    let DemandAnswer::Matched { trade_id, route } = sim.broker.submit_demand(order, None, &inp(T0))
    else {
        panic!("expected a match");
    };
    assert_eq!(route.direction(), Direction::CrossMarket);
    sim.tick(&inp(T0 + 60));
    sim.tick(&inp(T0 + 120));
    lock_dest(&sim).done.insert("order-1".to_string(), true);
    sim.tick(&inp(T0 + 7200));
    let t = sim.broker.state.trades[&trade_id].clone();
    assert_eq!(t.state, TradeState::Closed);
    // Supplier invoice, downstream receipt, fee, budget journal, teardown.
    assert_eq!(t.supplier_charged, usd("0.45"));
    assert_eq!(lock_pay(&sim).charges.len(), 1);
    let s = sim.broker.state.earnings.summary(0, i64::MAX);
    assert_eq!(s.by_direction["cross_market"].realized_platform_fee, 35_000);
    assert_eq!(s.by_direction["cross_market"].realized_net, 215_000);
    let journal: Vec<String> = lock_ledger(&sim)
        .journal()
        .iter()
        .map(|j| j.kind.clone())
        .collect();
    assert!(
        journal.contains(&"reserved".to_string())
            && journal.contains(&"posted".to_string())
            && journal.contains(&"released".to_string())
    );
    assert_eq!(sim.venue(Venue::Akash).open_rentals(), 0);
    // An import or an export is not satisfied by this trade.
    assert!(!s.by_direction.contains_key("import") && !s.by_direction.contains_key("export"));
    // Nothing in the repository qualifies a real route.
    for route in all_routes() {
        assert_ne!(assess(route, false).status, RouteStatus::Qualified);
    }
}

/// `c0mpute markets simulate --hours 840`: thirty-five days, reproducible,
/// with every invariant intact in shadow and in simulated-live mode.
#[test]
fn the_standard_840_hour_replay_is_reproducible_and_clean() {
    let mut cfg = base_cfg(&[
        "c0mpute->vast",
        "c0mpute->akash",
        "c0mpute->golem",
        "c0mpute->livepeer",
        "akash->c0mpute",
        "vast->c0mpute",
    ]);
    cfg.broker.enable_import = true;
    cfg.broker.enable_export = true;
    cfg.budget.daily = Some("25".to_string());
    cfg.budget.weekly = Some("100".to_string());
    cfg.budget.monthly = Some("300".to_string());
    cfg.refresh_seconds = 300;
    let start = T0;
    let live = run_standard(&cfg, 840, start, true);
    assert!(
        live.violations().is_empty(),
        "{:?}\n{}",
        live.violations(),
        live.render()
    );
    assert!(live.trades_closed > 0, "{}", live.render());
    assert_eq!(live.trades_open, 0, "{}", live.render());
    assert_eq!(live.stranded_holds, 0, "{}", live.render());
    assert!(
        live.spend_posted > 0 && live.spend_reserved == 0,
        "{}",
        live.render()
    );
    assert!(live.realized_net > 0, "{}", live.render());
    // The blocked import route never traded even though it was approved.
    let vast_import = live
        .routes
        .iter()
        .find(|r| r.route == "vast->c0mpute")
        .unwrap();
    assert_eq!(
        (vast_import.status.as_str(), vast_import.entries),
        ("blocked", 0)
    );
    assert_eq!(live.routes.len(), 56);

    // The same inputs give the same journal, event for event.
    let again = run_standard(&cfg, 840, start, true);
    assert_eq!(again.journal_digest, live.journal_digest);
    assert_eq!(again, live);

    // Shadow mode: the same month, zero external writes.
    let shadow = run_standard(&cfg, 840, start, false);
    assert_eq!(shadow.mode, "shadow");
    assert_eq!(shadow.external_writes, 0);
    assert_eq!((shadow.trades_closed, shadow.spend_posted), (0, 0));
    assert!(shadow.violations().is_empty(), "{:?}", shadow.violations());
    assert!(shadow.decisions > 0);
}
