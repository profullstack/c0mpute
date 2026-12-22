//! Contract tests for the Storj adapter, replayed from fixtures built from
//! the storage node's open-source response structs (tests/fixtures/storj).
//! None of the fixtures was recorded from a live node.

use c0mpute_auto_earn::adapter::{
    AdapterError, CallKind, Ctx, Enrollment, ExternalReceipt, ExternalReceiptKind, Intent,
    MarketAdapter, MarketSide, ObligationKind, OpStatus, Operation, QuoteRequest, Reply,
    ScriptedTransport, TransportError,
};
use c0mpute_auto_earn::adapters::storj::{self, Adapter, Config};
use c0mpute_auto_earn::venue::Venue;

const DASHBOARD: &str = include_str!("fixtures/storj/dashboard.json");
const DASHBOARD_DISQUALIFIED: &str = include_str!("fixtures/storj/dashboard_disqualified.json");
const DASHBOARD_NEW_NODE: &str = include_str!("fixtures/storj/dashboard_new_node.json");
const SATELLITE_US1: &str = include_str!("fixtures/storj/satellite_us1.json");
const SATELLITE_EU1: &str = include_str!("fixtures/storj/satellite_eu1.json");
const SATELLITE_EMPTY: &str = include_str!("fixtures/storj/satellite_empty.json");
const PRICING: &str = include_str!("fixtures/storj/pricing.json");
const ESTIMATED: &str = include_str!("fixtures/storj/estimated_payout.json");
const PAYSTUBS: &str = include_str!("fixtures/storj/paystubs.json");
const PERIODS: &str = include_str!("fixtures/storj/periods.json");
const PAYOUTS_OCT: &str = include_str!("fixtures/storj/payout_history_2026-10.json");
const PAYOUTS_NOV: &str = include_str!("fixtures/storj/payout_history_2026-11.json");
const HELD_HISTORY: &str = include_str!("fixtures/storj/held_history.json");

const BASE: &str = "GET http://127.0.0.1:14002";
const NODE: &str = "1AutoEarnFixtureNodeNotARealStorjNodeId11111111111";
const US1: &str = "12EayRS2V1kEsWESU9QMRseFhdxYxKicsiFmxrsLZHeLUtdps3S";
const EU1: &str = "12L9ZFwhzVpuEKMUNUqkaTLGzwY9G24tbiigLiXpmZWKwmcNDDs";

/// 2026-12-22T12:00:00Z. The fixtures' lastPinged is 100 s earlier.
const NOW: i64 = 1_797_940_800;

fn ok(body: &str) -> Result<Reply, TransportError> {
    Ok(Reply::http(200, body))
}

fn node(dashboard: &str) -> ScriptedTransport {
    node_with(dashboard, &[])
}

/// The scripted node, with some replies replaced. `path` is matched as a
/// prefix after the base URL; an override with a path already scripted
/// replaces that reply instead of queueing behind it.
fn node_with(dashboard: &str, overrides: &[(&str, &str)]) -> ScriptedTransport {
    let mut replies: Vec<(String, String)> = vec![
        ("/api/sno/".to_string(), dashboard.to_string()),
        (
            format!("/api/sno/satellite/{US1}"),
            SATELLITE_US1.to_string(),
        ),
        (
            format!("/api/sno/satellite/{EU1}"),
            SATELLITE_EU1.to_string(),
        ),
        ("/api/sno/satellites/".to_string(), PRICING.to_string()),
        (
            "/api/sno/estimated-payout".to_string(),
            ESTIMATED.to_string(),
        ),
        (
            "/api/heldamount/paystubs/".to_string(),
            PAYSTUBS.to_string(),
        ),
        ("/api/heldamount/periods".to_string(), PERIODS.to_string()),
        (
            "/api/heldamount/payout-history/2026-10".to_string(),
            PAYOUTS_OCT.to_string(),
        ),
        (
            "/api/heldamount/payout-history/2026-11".to_string(),
            PAYOUTS_NOV.to_string(),
        ),
        (
            "/api/heldamount/held-history".to_string(),
            HELD_HISTORY.to_string(),
        ),
    ];
    for (path, body) in overrides {
        replies.retain(|(p, _)| p != path);
        replies.push((path.to_string(), body.to_string()));
    }
    replies
        .into_iter()
        .fold(ScriptedTransport::new(), |t, (path, body)| {
            t.on(&format!("{BASE}{path}"), ok(&body))
        })
}

fn adapter() -> Adapter {
    Adapter::new(Config::default())
}

fn signatures(t: &ScriptedTransport) -> Vec<String> {
    t.calls.iter().map(|c| c.signature()).collect()
}

fn supply_quote() -> QuoteRequest {
    QuoteRequest {
        side: MarketSide::Supply,
        gpus: 0,
        min_vram_mib: 0,
        cpu_cores: 1,
        ram_mib: 0,
        disk_gb: 4000,
        hours: 720,
    }
}

fn intent(side: MarketSide) -> Intent {
    Intent {
        side,
        op_id: "op-1".to_string(),
        resource_id: "disk:0".to_string(),
        external_id: None,
        ask_per_hour: Some(1875),
        end_at: NOW + 3600,
        max_total: 1_000_000,
        workload: None,
    }
}

fn reason(e: AdapterError) -> String {
    match e {
        AdapterError::Unsupported { venue, reason, .. } => {
            assert_eq!(venue, Venue::Storj);
            reason
        }
        other => panic!("expected Unsupported, got {other:?}"),
    }
}

#[test]
fn capabilities_are_read_only_and_never_live() {
    for qualified in [false, true] {
        let m = adapter().capabilities(qualified);
        assert_eq!(m.venue, Venue::Storj);
        assert_eq!(m.entries.len(), 26);
        assert!(
            !m.any_live(),
            "nothing is live, qualified or not: the adapter has no write"
        );
        assert!(m.pinned.contains("1.168"));
        for e in &m.entries {
            assert!(!e.reason.is_empty());
            assert_ne!(
                e.reason, "not implemented",
                "{:?} {:?}",
                e.side, e.operation
            );
            assert_ne!(
                e.status,
                OpStatus::Disabled,
                "no write is waiting for a canary"
            );
            if e.side == MarketSide::Demand {
                assert_eq!(e.status, OpStatus::Blocked);
                assert_eq!(e.reason, storj::DEMAND_BLOCKED);
            }
        }
        let supply = |op| m.status(MarketSide::Supply, op).unwrap();
        for op in [
            Operation::Probe,
            Operation::Health,
            Operation::Inventory,
            Operation::Quote,
            Operation::Obligations,
            Operation::Receipts,
        ] {
            assert_eq!(supply(op).status, OpStatus::ObserveOnly, "{op:?}");
        }
        for op in [Operation::Plan, Operation::Publish, Operation::Amend] {
            assert_eq!(supply(op).status, OpStatus::Blocked);
            assert!(supply(op).reason.starts_with(
                "payout rates are set by Storj; there is no price or bidding interface"
            ));
        }
        assert_eq!(supply(Operation::Withdraw).status, OpStatus::Blocked);
        assert!(
            supply(Operation::Withdraw)
                .reason
                .contains("graceful exit, which takes about 30 days, cannot be cancelled")
        );
        assert_eq!(supply(Operation::Drain).status, OpStatus::Blocked);
        assert!(
            supply(Operation::Drain)
                .reason
                .contains("keeps the node serving")
        );
        assert_eq!(supply(Operation::Reconcile).status, OpStatus::Blocked);
    }
    assert!(storj::DEMAND_BLOCKED.starts_with(
        "Storj object storage is billed in arrears with no customer-set hard spending cap"
    ));
}

#[test]
fn probe_reads_the_dashboard() {
    let mut t = node(DASHBOARD);
    let p = adapter().probe(&mut Ctx::read_only(&mut t, NOW)).unwrap();
    assert!(p.installed && p.version_supported && p.eligible, "{p:?}");
    assert_eq!(p.version.as_deref(), Some("1.168.0"));
    assert_eq!(p.enrollment, Enrollment::Approved);
    assert_eq!(
        p.account.as_deref(),
        Some("0x00000000000000000000000000000000000000f1")
    );
    assert!(p.blockers.is_empty(), "{:?}", p.blockers);
    assert!(
        p.notes
            .iter()
            .any(|n| n.contains("not yet vetted on satellite eu1.storj.io:7777"))
    );
    assert_eq!(signatures(&t), vec![format!("{BASE}/api/sno/")]);
    assert!(t.writes().is_empty());
}

#[test]
fn a_disqualified_satellite_makes_the_node_ineligible() {
    let mut t = node(DASHBOARD_DISQUALIFIED);
    let p = adapter().probe(&mut Ctx::read_only(&mut t, NOW)).unwrap();
    assert!(p.installed && !p.eligible);
    assert!(
        p.blockers.contains(
            &"disqualified on satellite eu1.storj.io:7777 since 2026-12-01T03:04:05Z".to_string()
        ),
        "{:?}",
        p.blockers
    );
    assert!(
        p.blockers.contains(
            &"suspended on satellite ap1.storj.io:7777 since 2026-12-10T00:00:00Z".to_string()
        ),
        "{:?}",
        p.blockers
    );
    assert_eq!(p.blockers.len(), 2);
}

#[test]
fn every_other_probe_blocker() {
    // Nothing answers on the dashboard port.
    let mut t = ScriptedTransport::new();
    let p = adapter().probe(&mut Ctx::read_only(&mut t, NOW)).unwrap();
    assert!(!p.installed && !p.eligible && !p.version_supported);
    assert_eq!(p.enrollment, Enrollment::Unknown);
    assert!(
        p.blockers[0].contains("did not answer at http://127.0.0.1:14002"),
        "{:?}",
        p.blockers
    );

    // Below the minimum version Storj allows.
    let mut t = node(&DASHBOARD.replace("\"upToDate\": true", "\"upToDate\": false"));
    let p = adapter().probe(&mut Ctx::read_only(&mut t, NOW)).unwrap();
    assert!(!p.eligible);
    assert!(
        p.blockers.iter().any(|b| b.contains("upToDate is false")),
        "{:?}",
        p.blockers
    );

    // Older than the pinned line, and a different major line.
    for version in ["1.150.2", "2.0.0"] {
        let mut t = node(&DASHBOARD.replace(
            "\"version\": \"1.168.0\"",
            &format!("\"version\": \"{version}\""),
        ));
        let p = adapter().probe(&mut Ctx::read_only(&mut t, NOW)).unwrap();
        assert!(!p.eligible && !p.version_supported, "{version}");
        assert!(
            p.blockers
                .iter()
                .any(|b| b.contains(&format!("storagenode {version} is not the supported line"))),
            "{:?}",
            p.blockers
        );
    }
    // A newer release of the same line is accepted.
    let mut t = node(&DASHBOARD.replace("\"version\": \"1.168.0\"", "\"version\": \"1.169.4\""));
    assert!(
        adapter()
            .probe(&mut Ctx::read_only(&mut t, NOW))
            .unwrap()
            .eligible
    );

    // A node no satellite has rated yet: `satellites` is null.
    let mut t = node(DASHBOARD_NEW_NODE);
    let p = adapter().probe(&mut Ctx::read_only(&mut t, NOW)).unwrap();
    assert_eq!(p.enrollment, Enrollment::Pending);
    assert!(p.installed && !p.eligible);
    assert!(
        p.blockers
            .contains(&"no satellite has rated this node yet".to_string())
    );

    // No payout wallet.
    let mut t = node(&DASHBOARD.replace("0x00000000000000000000000000000000000000f1", ""));
    let p = adapter().probe(&mut Ctx::read_only(&mut t, NOW)).unwrap();
    assert!(!p.eligible && p.account.is_none());
    assert!(
        p.blockers
            .contains(&"the node has no payout wallet configured".to_string())
    );
}

#[test]
fn an_unrecognized_or_refused_answer_is_an_error_not_a_guess() {
    let mut t = ScriptedTransport::new().on(BASE, ok("<html>dashboard</html>"));
    assert_eq!(
        adapter()
            .probe(&mut Ctx::read_only(&mut t, NOW))
            .unwrap_err()
            .code(),
        "provider_answer_unrecognized"
    );
    let mut t = ScriptedTransport::new().on(BASE, ok("{\"wallet\": \"0x1\"}"));
    assert_eq!(
        adapter()
            .probe(&mut Ctx::read_only(&mut t, NOW))
            .unwrap_err()
            .code(),
        "provider_answer_unrecognized"
    );
    let mut t = ScriptedTransport::new().on(
        BASE,
        Ok(Reply::http(
            500,
            "{\"error\":\"console: database is locked\"}",
        )),
    );
    assert_eq!(
        adapter()
            .health(&mut Ctx::read_only(&mut t, NOW))
            .unwrap_err()
            .code(),
        "provider_refused"
    );
    let mut t = ScriptedTransport::new().on(BASE, Err(TransportError::Timeout));
    assert_eq!(
        adapter()
            .probe(&mut Ctx::read_only(&mut t, NOW))
            .unwrap_err()
            .code(),
        "provider_timeout"
    );
    // A satellite whose usage cannot be read fails obligations outright.
    let mut t = node_with(
        DASHBOARD,
        &[(&format!("/api/sno/satellite/{EU1}"), "{\"id\": \"x\"}")],
    );
    assert_eq!(
        adapter()
            .obligations(&mut Ctx::read_only(&mut t, NOW), MarketSide::Supply)
            .unwrap_err()
            .code(),
        "provider_answer_unrecognized"
    );
}

#[test]
fn health_follows_reachability_version_and_last_contact() {
    let mut t = node(DASHBOARD);
    let h = adapter().health(&mut Ctx::read_only(&mut t, NOW)).unwrap();
    assert!(h.ok, "{}", h.detail);
    assert_eq!(
        h.detail,
        "online; last satellite contact 100 s ago; version 1.168.0"
    );

    // Two hours and one second after the last contact.
    let mut t = node(DASHBOARD);
    let h = adapter()
        .health(&mut Ctx::read_only(&mut t, NOW - 100 + 7201))
        .unwrap();
    assert!(!h.ok);
    assert_eq!(
        h.detail,
        "offline: the last satellite contact was 7201 s ago (limit 7200 s)"
    );

    // Never contacted: the Go zero time.
    let mut t = node(&DASHBOARD.replace(
        "\"lastPinged\": \"2026-12-22T11:58:20.123456789Z\"",
        "\"lastPinged\": \"0001-01-01T00:00:00Z\"",
    ));
    let h = adapter().health(&mut Ctx::read_only(&mut t, NOW)).unwrap();
    assert!(
        !h.ok && h.detail.contains("lastPinged is unset"),
        "{}",
        h.detail
    );

    let mut t = node(DASHBOARD_DISQUALIFIED);
    let h = adapter().health(&mut Ctx::read_only(&mut t, NOW)).unwrap();
    assert!(
        !h.ok && h.detail.contains("disqualified on 1 of 3 satellites"),
        "{}",
        h.detail
    );

    let mut t = ScriptedTransport::new();
    let h = adapter().health(&mut Ctx::read_only(&mut t, NOW)).unwrap();
    assert!(!h.ok && h.detail.contains("did not answer"), "{}", h.detail);
}

#[test]
fn inventory_reports_the_disk_and_each_satellite() {
    let mut t = node(DASHBOARD);
    let items = adapter()
        .inventory(&mut Ctx::read_only(&mut t, NOW), MarketSide::Supply)
        .unwrap();
    assert_eq!(items.len(), 3);
    assert_eq!(items[0].external_id, NODE);
    assert!(items[0].listed && items[0].occupied);
    assert_eq!(
        items[0].ask_per_hour, None,
        "there is no ask: Storj sets the rate"
    );
    assert_eq!(items[0].end_at, None);
    assert_eq!(
        items[0].detail,
        "allocated 4000000000000 bytes; used 2500000000000; available 1400000000000; trash 100000000000; overused 0"
    );
    assert_eq!(items[1].external_id, US1);
    assert_eq!(items[1].label, "satellite us1.storj.io:7777");
    assert!(items[1].occupied);
    assert!(
        items[1]
            .detail
            .starts_with("stores 2000000000000 bytes on average this month")
    );
    assert_eq!(items[2].external_id, EU1);
    assert!(items[2].detail.starts_with("stores 500000000000 bytes"));
    assert_eq!(
        signatures(&t),
        vec![
            format!("{BASE}/api/sno/"),
            format!("{BASE}/api/sno/satellite/{US1}"),
            format!("{BASE}/api/sno/satellite/{EU1}")
        ]
    );
}

#[test]
fn the_quote_is_the_fixed_storj_rate_for_the_stored_bytes() {
    let mut t = node(DASHBOARD);
    let quotes = adapter()
        .quote(&mut Ctx::read_only(&mut t, NOW), &supply_quote())
        .unwrap();
    assert_eq!(quotes.len(), 2);
    let us1 = &quotes[0];
    assert_eq!(us1.external_id, US1);
    assert!(us1.fixed_reward && !us1.interruptible);
    assert_eq!(us1.asset, "USD");
    // 2 TB at 135 cents per TB-month over 720 hours: 0.00375 USD an hour.
    assert_eq!(us1.price_per_hour, 3750);
    assert_eq!(us1.price_per_hour * 720, 2_700_000);
    // 100 cents per TB of egress is 0.001 USD per GB.
    assert_eq!(us1.egress_per_gb, 1000);
    assert_eq!((us1.setup, us1.storage_per_hour), (0, 0));
    assert_eq!(
        us1.raw_price,
        "135 cents/TB-month stored; 100 cents/TB egress; 100 cents/TB audit; 100 cents/TB repair"
    );
    assert_eq!(
        (us1.observed_at, us1.expires_at, us1.hard_end_at),
        (NOW, NOW + 3600, None)
    );
    assert_eq!(us1.region, "us1.storj.io:7777");
    // 0.5 TB: 937.5 micro-USD an hour, rounded down.
    assert_eq!(quotes[1].price_per_hour, 937);
    assert!(signatures(&t).contains(&format!("{BASE}/api/sno/satellites/{US1}/pricing")));
    assert!(signatures(&t).contains(&format!("{BASE}/api/sno/satellites/{EU1}/pricing")));

    // A disqualified satellite pays nothing and is not quoted.
    let mut t = node_with(
        DASHBOARD_DISQUALIFIED,
        &[("/api/sno/satellite/", SATELLITE_EMPTY)],
    );
    let quotes = adapter()
        .quote(&mut Ctx::read_only(&mut t, NOW), &supply_quote())
        .unwrap();
    assert!(quotes.iter().all(|q| q.external_id != EU1));
    assert_eq!(quotes.len(), 2);
    assert_eq!(storj::storage_reward_per_hour(1_000_000_000_000, 135), 1875);
}

#[test]
fn stored_data_is_a_binding_obligation_with_no_end() {
    let mut t = node(DASHBOARD);
    let obs = adapter()
        .obligations(&mut Ctx::read_only(&mut t, NOW), MarketSide::Supply)
        .unwrap();
    assert_eq!(obs.len(), 2, "one per satellite holding data");
    for o in &obs {
        assert_eq!(o.kind, ObligationKind::StoredData);
        assert_eq!(o.side, MarketSide::Supply);
        assert!(o.binding);
        assert_eq!(o.ends_at, None, "entrusted data never expires");
        assert_eq!(
            o.owner_op, None,
            "the operator enrolled the node, not Auto Earn"
        );
        assert_eq!(o.started_at, Some(1_741_564_800));
    }
    assert_eq!(obs[0].reference, format!("storj:{NODE}:{US1}"));
    assert_eq!(obs[0].external_id.as_deref(), Some(US1));
    assert_eq!(obs[0].rate_per_hour, Some(3750));
    assert_eq!(obs[1].reference, format!("storj:{NODE}:{EU1}"));
    assert_eq!(obs[1].rate_per_hour, Some(937));

    // A satellite that stores nothing here is not an obligation.
    let mut t = node_with(
        DASHBOARD,
        &[(&format!("/api/sno/satellite/{EU1}"), SATELLITE_EMPTY)],
    );
    let obs = adapter()
        .obligations(&mut Ctx::read_only(&mut t, NOW), MarketSide::Supply)
        .unwrap();
    assert_eq!(obs.len(), 1);
    assert_eq!(obs[0].external_id.as_deref(), Some(US1));

    // Pieces on disk that no satellite summary accounts for are still an obligation.
    let mut t = node_with(
        DASHBOARD,
        &[
            (&format!("/api/sno/satellite/{US1}"), SATELLITE_EMPTY),
            (&format!("/api/sno/satellite/{EU1}"), SATELLITE_EMPTY),
        ],
    );
    let obs = adapter()
        .obligations(&mut Ctx::read_only(&mut t, NOW), MarketSide::Supply)
        .unwrap();
    assert_eq!(obs.len(), 1);
    assert_eq!(obs[0].reference, format!("storj:{NODE}"));
    assert!(
        obs[0].binding && obs[0].ends_at.is_none() && obs[0].kind == ObligationKind::StoredData
    );
}

fn find<'a>(rs: &'a [ExternalReceipt], id: &str) -> &'a ExternalReceipt {
    rs.iter().find(|r| r.id == id).unwrap_or_else(|| {
        panic!(
            "no receipt {id} in {:?}",
            rs.iter().map(|r| &r.id).collect::<Vec<_>>()
        )
    })
}

#[test]
fn receipts_map_paystubs_held_amounts_payouts_and_the_estimate() {
    let mut t = node(DASHBOARD);
    let rs = adapter()
        .receipts(
            &mut Ctx::read_only(&mut t, NOW),
            MarketSide::Supply,
            NOW - 3600,
        )
        .unwrap();
    assert_eq!(
        rs.len(),
        7,
        "{:?}",
        rs.iter().map(|r| &r.id).collect::<Vec<_>>()
    );
    assert!(
        rs.iter()
            .all(|r| r.venue == Venue::Storj && r.asset == "USD" && r.billable_secs == 0)
    );

    // November on us1: paid in full, nothing held, already distributed.
    let e = find(&rs, &format!("storj:paystub:{US1}:2026-11"));
    assert_eq!(e.kind, ExternalReceiptKind::Earning);
    assert_eq!((e.usd, e.amount_raw.as_str()), (Some(2_746_000), "2.746"));
    assert_eq!(e.at, 1_796_376_600, "the paystub's created time");
    assert!(e.settled);
    assert_eq!(e.payout_ref, Some(format!("storj:payout:{US1}:2026-11")));

    // November on eu1, a young node: 0.80 earned, 0.60 held back, 0.20 owed and not yet sent.
    let e = find(&rs, &format!("storj:paystub:{EU1}:2026-11"));
    assert_eq!(
        (e.kind, e.usd, e.settled),
        (ExternalReceiptKind::Earning, Some(200_000), false)
    );
    let h = find(&rs, &format!("storj:held:{EU1}:2026-11"));
    assert_eq!(
        (h.kind, h.usd, h.settled),
        (ExternalReceiptKind::Held, Some(600_000), false)
    );
    assert_eq!(h.amount_raw, "0.6");
    assert_eq!(h.payout_ref, None);

    // October on us1: 2.65 paid, of which 0.15 was held money coming back.
    let e = find(&rs, &format!("storj:paystub:{US1}:2026-10"));
    assert_eq!(
        (e.usd, e.at, e.settled),
        (Some(2_500_000), 1_793_871_000, true)
    );

    // Payouts carry the transaction reference, and their id is the one the earning named.
    let p = find(&rs, &format!("storj:payout:{US1}:2026-11"));
    assert_eq!(
        (p.kind, p.usd, p.settled),
        (ExternalReceiptKind::Payout, Some(2_746_000), true)
    );
    assert_eq!(
        p.payout_ref.as_deref(),
        Some("eth:0x1111111111111111111111111111111111111111111111111111111111111111")
    );
    assert_eq!(
        p.reference,
        "eth:0x1111111111111111111111111111111111111111111111111111111111111111"
    );
    assert_eq!(
        p.at, NOW,
        "dated when first seen: the API gives no payout time"
    );
    let p = find(&rs, &format!("storj:payout:{US1}:2026-10"));
    assert_eq!(p.usd, Some(2_650_000));
    assert_eq!(
        p.payout_ref.as_deref(),
        Some("eth:0x2222222222222222222222222222222222222222222222222222222222222222")
    );
    assert!(
        !rs.iter()
            .any(|r| r.id == format!("storj:payout:{EU1}:2026-11")),
        "no transaction, no payout"
    );

    // The running month: 236.25 + 3 + 0.5 cents, an estimate with no USD value.
    let est = find(&rs, "storj:estimate:2026-12");
    assert_eq!(
        (est.kind, est.settled, est.usd),
        (ExternalReceiptKind::Earning, false, None)
    );
    assert_eq!(est.amount_raw, "2.3975");
    assert_eq!(est.at, NOW);

    let sigs = signatures(&t);
    assert_eq!(
        sigs,
        vec![
            format!("{BASE}/api/heldamount/paystubs/2026-10/2026-12"),
            format!("{BASE}/api/heldamount/periods"),
            format!("{BASE}/api/heldamount/payout-history/2026-10"),
            format!("{BASE}/api/heldamount/payout-history/2026-11"),
            format!("{BASE}/api/sno/estimated-payout"),
        ],
        "September is outside the window and is not fetched"
    );
    assert!(t.writes().is_empty());

    // From the beginning: the window is capped at max_receipt_months.
    let mut t = node_with(
        DASHBOARD,
        &[("/api/heldamount/payout-history/2026-09", "null")],
    );
    adapter()
        .receipts(&mut Ctx::read_only(&mut t, NOW), MarketSide::Supply, 0)
        .unwrap();
    assert_eq!(
        signatures(&t)[0],
        format!("{BASE}/api/heldamount/paystubs/2023-12/2026-12")
    );

    // A negative amount is refused, not clamped.
    let mut t = node_with(
        DASHBOARD,
        &[(
            "/api/heldamount/paystubs/",
            &PAYSTUBS.replace("\"held\": 600000", "\"held\": -600000"),
        )],
    );
    let err = adapter()
        .receipts(&mut Ctx::read_only(&mut t, NOW), MarketSide::Supply, NOW)
        .unwrap_err();
    assert_eq!(err.code(), "provider_answer_unrecognized");
}

#[test]
fn held_balances_come_from_the_held_history() {
    let mut t = node(DASHBOARD);
    let held = adapter()
        .held_balances(&mut Ctx::read_only(&mut t, NOW))
        .unwrap();
    assert_eq!(held.len(), 2);
    assert_eq!(held[0].satellite_id, US1);
    assert_eq!(held[0].satellite_name, "us1.storj.io:7777");
    assert_eq!(
        (
            held[0].held_first_period,
            held[0].held_second_period,
            held[0].held_third_period
        ),
        (150_000, 100_000, 50_000)
    );
    assert_eq!(
        (
            held[0].total_held,
            held[0].total_disposed,
            held[0].outstanding
        ),
        (300_000, 150_000, 150_000)
    );
    assert_eq!(held[0].joined_at, Some(1_741_564_800));
    assert_eq!(
        (held[1].total_held, held[1].outstanding),
        (900_000, 900_000)
    );
    assert_eq!(
        signatures(&t),
        vec![format!("{BASE}/api/heldamount/held-history")]
    );
}

#[test]
fn writes_are_unsupported_and_reach_nothing_even_when_enabled() {
    let mut t = node(DASHBOARD);
    let mut a = adapter();
    {
        let mut cx = Ctx {
            transport: &mut t,
            now: NOW,
            write_enabled: true,
        };
        let i = intent(MarketSide::Supply);
        assert_eq!(reason(a.plan(&i).unwrap_err()), storj::NO_PRICE_CONTROL);
        assert_eq!(
            reason(a.publish(&mut cx, &i).unwrap_err()),
            storj::NO_PRICE_CONTROL
        );
        assert_eq!(
            reason(a.amend(&mut cx, "ref", &i).unwrap_err()),
            storj::NO_PRICE_CONTROL
        );
        assert_eq!(
            reason(
                a.withdraw(&mut cx, MarketSide::Supply, "ref", "op-2")
                    .unwrap_err()
            ),
            storj::NO_AUTOMATIC_EXIT
        );
        assert_eq!(
            reason(a.drain(&mut cx, MarketSide::Supply, "op-3").unwrap_err()),
            storj::NO_DRAIN
        );
        assert_eq!(
            reason(
                a.reconcile(&mut cx, MarketSide::Supply, "op-1")
                    .unwrap_err()
            ),
            storj::NO_RECONCILE
        );
        assert_eq!(
            a.publish(&mut cx, &i).unwrap_err().code(),
            "unsupported_operation"
        );
    }
    assert!(
        t.calls.is_empty(),
        "no call of any kind: {:?}",
        signatures(&t)
    );
}

#[test]
fn the_demand_side_is_blocked_entirely() {
    let mut t = node(DASHBOARD);
    let mut a = adapter();
    {
        let mut cx = Ctx {
            transport: &mut t,
            now: NOW,
            write_enabled: true,
        };
        let i = intent(MarketSide::Demand);
        let demand = QuoteRequest {
            side: MarketSide::Demand,
            ..supply_quote()
        };
        let reasons = vec![
            reason(a.inventory(&mut cx, MarketSide::Demand).unwrap_err()),
            reason(a.quote(&mut cx, &demand).unwrap_err()),
            reason(a.plan(&i).unwrap_err()),
            reason(a.publish(&mut cx, &i).unwrap_err()),
            reason(a.amend(&mut cx, "ref", &i).unwrap_err()),
            reason(
                a.withdraw(&mut cx, MarketSide::Demand, "ref", "op")
                    .unwrap_err(),
            ),
            reason(a.obligations(&mut cx, MarketSide::Demand).unwrap_err()),
            reason(a.drain(&mut cx, MarketSide::Demand, "op").unwrap_err()),
            reason(a.receipts(&mut cx, MarketSide::Demand, 0).unwrap_err()),
            reason(a.reconcile(&mut cx, MarketSide::Demand, "op").unwrap_err()),
        ];
        assert!(
            reasons.iter().all(|r| r == storj::DEMAND_BLOCKED),
            "{reasons:?}"
        );
    }
    assert!(t.calls.is_empty());
}

#[test]
fn every_read_is_a_get_on_the_local_api_and_none_writes() {
    let mut t = node(DASHBOARD);
    let mut a = adapter();
    {
        let mut cx = Ctx {
            transport: &mut t,
            now: NOW,
            write_enabled: true,
        };
        a.probe(&mut cx).unwrap();
        a.health(&mut cx).unwrap();
        a.inventory(&mut cx, MarketSide::Supply).unwrap();
        a.quote(&mut cx, &supply_quote()).unwrap();
        a.obligations(&mut cx, MarketSide::Supply).unwrap();
        a.receipts(&mut cx, MarketSide::Supply, 0)
            .unwrap_or_default();
        a.held_balances(&mut cx).unwrap();
    }
    assert!(t.calls.len() > 10);
    for c in &t.calls {
        assert!(!c.write && c.op_id.is_none() && c.credential.is_none());
        match &c.kind {
            CallKind::Http { method, url, body } => {
                assert_eq!(method, "GET");
                assert!(url.starts_with("http://127.0.0.1:14002/api/"), "{url}");
                assert!(body.is_none());
            }
            other => panic!("unexpected call {other:?}"),
        }
    }
}

#[test]
fn the_graceful_exit_plan_is_the_documented_command_for_the_operator() {
    let a = adapter();
    let plan = a.graceful_exit_plan(US1).unwrap();
    assert_eq!(plan.len(), 2);
    assert_eq!(
        plan[0].signature(),
        "exec docker exec -it storagenode /app/bin/storagenode exit-satellite --config-dir /app/config"
    );
    assert!(plan[0].write);
    assert_eq!(plan[0].op_id, Some(format!("operator-graceful-exit:{US1}")));
    assert_eq!(plan[0].venue, Venue::Storj);
    assert_eq!(
        plan[1].signature(),
        "exec docker exec -it storagenode /app/bin/storagenode exit-status --config-dir /app/config --identity-dir /app/identity"
    );
    assert!(!plan[1].write, "following the exit is a read");

    for hostile in [
        "",
        "--help",
        "-rf",
        "us1.storj.io:7777; rm -rf /",
        "$(reboot)",
        "a b",
        "../../etc/passwd",
        "12Eay\nRS2",
    ] {
        let err = a.graceful_exit_plan(hostile).unwrap_err();
        assert_eq!(err.code(), "unsafe_request", "{hostile:?}");
    }
    // The satellite id never becomes an argument: the command asks for it itself.
    if let CallKind::Exec { args, .. } = &plan[0].kind {
        assert!(!args.iter().any(|a| a.contains(US1)));
    }

    // Planned, never run: a read-only context refuses the start outright.
    let mut t = ScriptedTransport::new().on("exec", Ok(Reply::ok("")));
    let mut cx = Ctx::read_only(&mut t, NOW);
    assert_eq!(cx.call(&plan[0]).unwrap_err().code(), "write_disabled");
    assert!(t.calls.is_empty());
}
