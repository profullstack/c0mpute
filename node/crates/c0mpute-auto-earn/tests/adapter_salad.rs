//! Contract tests for the Salad adapter. Salad documents no CLI or API for
//! its earning client, so the adapter calls nothing and there are no reply
//! fixtures: everything it reports is the operator's own record in `Config`.

use c0mpute_auto_earn::adapter::{
    AdapterError, Ctx, Enrollment, ExternalReceiptKind, Intent, MarketAdapter, MarketSide,
    OpStatus, Operation, QuoteRequest, Reply, ScriptedTransport,
};
use c0mpute_auto_earn::adapters::salad::{
    self, Adapter, BalanceSnapshot, Config, Estimate, Redemption,
};
use c0mpute_auto_earn::venue::Venue;

const NOW: i64 = 1_797_940_800;

/// A transport that would answer anything, so a stray call cannot hide behind an error.
fn open_transport() -> ScriptedTransport {
    ScriptedTransport::new().on("", Ok(Reply::ok("{}")))
}

fn intent(side: MarketSide) -> Intent {
    Intent {
        side,
        op_id: "op-1".to_string(),
        resource_id: "gpu:0".to_string(),
        external_id: None,
        ask_per_hour: Some(400_000),
        end_at: NOW + 3600,
        max_total: 1_000_000,
        workload: Some("container_jobs".to_string()),
    }
}

fn quote(side: MarketSide) -> QuoteRequest {
    QuoteRequest {
        side,
        gpus: 1,
        min_vram_mib: 8192,
        cpu_cores: 4,
        ram_mib: 16_384,
        disk_gb: 50,
        hours: 1,
    }
}

fn reason(e: AdapterError) -> String {
    match e {
        AdapterError::Unsupported { venue, reason, .. } => {
            assert_eq!(venue, Venue::Salad);
            reason
        }
        other => panic!("expected Unsupported, got {other:?}"),
    }
}

fn recorded() -> Config {
    Config {
        client_installed: true,
        client_version: Some("1.9.32".to_string()),
        enrollment: Some(Enrollment::Approved),
        account: Some("operator".to_string()),
        estimate: Some(Estimate {
            micro_points_per_hour: 123_400,
            observed_at: NOW - 600,
        }),
        balance_snapshots: vec![
            BalanceSnapshot {
                at: NOW - 86_400,
                micro_points: 4_250_000,
            },
            BalanceSnapshot {
                at: NOW - 60,
                micro_points: 5_120_000,
            },
        ],
        redemptions: vec![
            Redemption {
                at: NOW - 7200,
                reference: "paypal-7781".to_string(),
                usd: 5_000_000,
                verified_cash: true,
            },
            Redemption {
                at: NOW - 7100,
                reference: "giftcard-12".to_string(),
                usd: 10_000_000,
                verified_cash: false,
            },
        ],
        ..Config::default()
    }
}

#[test]
fn capabilities_are_observe_only_and_never_live() {
    for qualified in [false, true] {
        let m = Adapter::new(Config::default()).capabilities(qualified);
        assert_eq!(m.venue, Venue::Salad);
        assert_eq!(m.entries.len(), 26);
        assert!(!m.any_live(), "nothing is live even when qualified");
        assert!(m.pinned.contains("1.9.32"));
        for e in &m.entries {
            assert!(!e.reason.is_empty());
            assert_ne!(
                e.reason, "not implemented",
                "{:?} {:?}",
                e.side, e.operation
            );
            assert_ne!(e.status, OpStatus::Disabled);
            if e.side == MarketSide::Demand {
                assert_eq!(e.status, OpStatus::Blocked);
                assert_eq!(e.reason, salad::DEMAND_BLOCKED);
            }
        }
        let supply = |op| m.status(MarketSide::Supply, op).unwrap();
        for op in [
            Operation::Probe,
            Operation::Capabilities,
            Operation::Quote,
            Operation::Receipts,
        ] {
            assert_eq!(supply(op).status, OpStatus::ObserveOnly, "{op:?}");
        }
        for op in [
            Operation::Health,
            Operation::Inventory,
            Operation::Obligations,
            Operation::Reconcile,
        ] {
            assert_eq!(supply(op).status, OpStatus::Blocked);
            assert_eq!(supply(op).reason, salad::NO_READS);
        }
        for op in [
            Operation::Plan,
            Operation::Publish,
            Operation::Amend,
            Operation::Withdraw,
            Operation::Drain,
        ] {
            assert_eq!(supply(op).status, OpStatus::Blocked);
            assert_eq!(
                supply(op).reason,
                "the Salad client has no documented CLI or API; automating its GUI is unsupported automation and the Chef terms forbid commercial or third-party use"
            );
        }
    }
    assert_eq!(
        salad::DEMAND_BLOCKED,
        "SaladCloud terms forbid reselling raw compute; the prepaid balance is not a hard cap (overage is invoiced); nodes are interruptible"
    );
}

#[test]
fn bandwidth_sharing_and_mining_are_never_approved() {
    let defaults = Config::default();
    assert_eq!(
        defaults.approved_workloads,
        vec!["container_jobs".to_string()]
    );
    assert!(!defaults.client_installed);
    for w in &defaults.approved_workloads {
        let w = w.to_lowercase();
        assert!(!w.contains("bandwidth") && !w.contains("mining"));
    }
    // Even an operator who lists them does not get them.
    let config = Config {
        client_installed: true,
        approved_workloads: [
            "container_jobs",
            "bandwidth_sharing",
            "Mining",
            "Bandwidth Sharing",
            "crypto-mining",
            " ",
        ]
        .map(String::from)
        .to_vec(),
        ..Config::default()
    };
    let mut a = Adapter::new(config);
    assert_eq!(a.approved_workloads(), vec!["container_jobs".to_string()]);
    let mut t = open_transport();
    let p = a.probe(&mut Ctx::read_only(&mut t, NOW)).unwrap();
    assert!(p.blockers.iter().any(|b| b.contains("bandwidth sharing and mining are never approved workload classes")), "{:?}", p.blockers);
    assert!(
        p.notes
            .contains(&"operator-approved workload classes: container_jobs".to_string())
    );
}

#[test]
fn probe_reports_the_operators_record_and_the_standing_blockers() {
    let mut t = open_transport();
    let p = Adapter::new(recorded())
        .probe(&mut Ctx::read_only(&mut t, NOW))
        .unwrap();
    assert_eq!(p.venue, Venue::Salad);
    assert!(p.installed && p.version_supported);
    assert_eq!(p.version.as_deref(), Some("1.9.32"));
    assert_eq!(p.enrollment, Enrollment::Approved);
    assert_eq!(p.account.as_deref(), Some("operator"));
    assert!(
        !p.eligible,
        "reward points are not earnings and nothing confirms the client's state"
    );
    assert_eq!(
        p.blockers,
        vec![
            salad::NO_UNATTENDED_CONTROL.to_string(),
            salad::NO_CASH_VALUE.to_string()
        ]
    );
    assert!(p.blockers[0].contains("no documented unattended control"));
    assert!(p.blockers[1].contains("Salad Balance has no cash value"));
    assert!(t.calls.is_empty(), "the probe reads nothing from Salad");
}

#[test]
fn probe_blockers_for_a_missing_client_old_version_and_no_workloads() {
    let mut t = open_transport();
    let p = Adapter::new(Config::default())
        .probe(&mut Ctx::read_only(&mut t, NOW))
        .unwrap();
    assert!(!p.installed && !p.eligible && !p.version_supported);
    assert_eq!(p.enrollment, Enrollment::NotEnrolled);
    assert!(
        p.blockers
            .iter()
            .any(|b| b.contains("no documented unattended control"))
    );
    assert!(
        p.blockers
            .iter()
            .any(|b| b.contains("Salad Balance has no cash value"))
    );
    assert!(
        p.blockers
            .iter()
            .any(|b| b.contains("has not recorded a Salad client")),
        "{:?}",
        p.blockers
    );

    let p = Adapter::new(Config {
        client_installed: true,
        ..Config::default()
    })
    .probe(&mut Ctx::read_only(&mut t, NOW))
    .unwrap();
    assert_eq!(
        p.enrollment,
        Enrollment::Unknown,
        "installed, but the operator recorded no account state"
    );

    let old = Config {
        client_version: Some("1.8.0".to_string()),
        ..recorded()
    };
    assert!(
        !Adapter::new(old)
            .probe(&mut Ctx::read_only(&mut t, NOW))
            .unwrap()
            .version_supported
    );

    let none = Config {
        approved_workloads: vec![],
        ..recorded()
    };
    let p = Adapter::new(none)
        .probe(&mut Ctx::read_only(&mut t, NOW))
        .unwrap();
    assert!(
        p.blockers
            .contains(&"the operator has approved no workload class".to_string())
    );
    assert!(t.calls.is_empty());
}

#[test]
fn a_quote_is_the_operators_estimate_in_points() {
    let mut t = open_transport();
    let mut a = Adapter::new(recorded());
    let quotes = a
        .quote(&mut Ctx::read_only(&mut t, NOW), &quote(MarketSide::Supply))
        .unwrap();
    assert_eq!(quotes.len(), 1);
    let q = &quotes[0];
    assert!(q.fixed_reward, "Salad sets the rate");
    assert_eq!(q.asset, "points");
    assert_eq!(q.asset, salad::POINTS);
    assert_eq!(q.price_per_hour, 123_400);
    assert_eq!(q.raw_price, "0.1234 points/h (estimated)");
    assert_eq!((q.observed_at, q.expires_at), (NOW - 600, NOW + 3000));
    assert!(q.interruptible);
    assert_eq!((q.venue, q.side), (Venue::Salad, MarketSide::Supply));

    // No estimate, or a stale one: nothing is invented.
    let mut none = Adapter::new(Config {
        estimate: None,
        ..recorded()
    });
    assert_eq!(
        reason(
            none.quote(&mut Ctx::read_only(&mut t, NOW), &quote(MarketSide::Supply))
                .unwrap_err()
        ),
        salad::NO_ESTIMATE
    );
    let stale = Estimate {
        micro_points_per_hour: 123_400,
        observed_at: NOW - 3600,
    };
    let mut stale = Adapter::new(Config {
        estimate: Some(stale),
        ..recorded()
    });
    assert_eq!(
        reason(
            stale
                .quote(&mut Ctx::read_only(&mut t, NOW), &quote(MarketSide::Supply))
                .unwrap_err()
        ),
        salad::NO_ESTIMATE
    );
    assert_eq!(
        reason(
            a.quote(&mut Ctx::read_only(&mut t, NOW), &quote(MarketSide::Demand))
                .unwrap_err()
        ),
        salad::DEMAND_BLOCKED
    );
    assert!(t.calls.is_empty());
}

#[test]
fn receipts_are_point_rewards_with_no_usd_and_verified_cash_redemptions() {
    let mut t = open_transport();
    let mut a = Adapter::new(recorded());
    let rs = a
        .receipts(&mut Ctx::read_only(&mut t, NOW), MarketSide::Supply, 0)
        .unwrap();
    assert_eq!(rs.len(), 3, "two snapshots and the one verified redemption");

    let rewards: Vec<_> = rs
        .iter()
        .filter(|r| r.kind == ExternalReceiptKind::Reward)
        .collect();
    assert_eq!(rewards.len(), 2);
    for r in &rewards {
        assert_eq!(r.usd, None, "points have no cash value");
        assert!(!r.settled);
        assert_eq!(r.asset, "points");
        assert_eq!(
            (r.converted_at, r.payout_ref.clone(), r.billable_secs),
            (None, None, 0)
        );
        assert_eq!(r.venue, Venue::Salad);
    }
    assert_eq!(
        (
            rewards[0].id.as_str(),
            rewards[0].amount_raw.as_str(),
            rewards[0].at
        ),
        (
            format!("salad:balance:{}", NOW - 86_400).as_str(),
            "4.25",
            NOW - 86_400
        )
    );
    assert_eq!(
        (rewards[1].amount_raw.as_str(), rewards[1].at),
        ("5.12", NOW - 60)
    );

    let payouts: Vec<_> = rs
        .iter()
        .filter(|r| r.kind == ExternalReceiptKind::Payout)
        .collect();
    assert_eq!(
        payouts.len(),
        1,
        "an unverified redemption or a gift card is not cash"
    );
    let p = payouts[0];
    assert_eq!(p.id, "salad:redemption:paypal-7781");
    assert_eq!(
        (p.usd, p.asset.as_str(), p.amount_raw.as_str()),
        (Some(5_000_000), "USD", "5")
    );
    assert!(p.settled);
    assert_eq!(p.payout_ref.as_deref(), Some("paypal-7781"));
    assert_eq!(p.at, NOW - 7200);

    // `since` selects by time.
    let recent = a
        .receipts(
            &mut Ctx::read_only(&mut t, NOW),
            MarketSide::Supply,
            NOW - 3600,
        )
        .unwrap();
    assert_eq!(recent.len(), 1);
    assert_eq!(recent[0].amount_raw, "5.12");

    // Nothing recorded: an empty list, not an error and not a fetch.
    let mut empty = Adapter::new(Config::default());
    assert!(
        empty
            .receipts(&mut Ctx::read_only(&mut t, NOW), MarketSide::Supply, 0)
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        reason(
            a.receipts(&mut Ctx::read_only(&mut t, NOW), MarketSide::Demand, 0)
                .unwrap_err()
        ),
        salad::DEMAND_BLOCKED
    );
    assert!(t.calls.is_empty());
}

#[test]
fn no_operation_ever_reaches_the_transport() {
    let mut t = open_transport();
    let mut a = Adapter::new(recorded());
    {
        let mut cx = Ctx {
            transport: &mut t,
            now: NOW,
            write_enabled: true,
        };
        a.probe(&mut cx).unwrap();
        a.quote(&mut cx, &quote(MarketSide::Supply)).unwrap();
        a.receipts(&mut cx, MarketSide::Supply, 0).unwrap();
        assert_eq!(reason(a.health(&mut cx).unwrap_err()), salad::NO_READS);
        for side in [MarketSide::Supply, MarketSide::Demand] {
            let i = intent(side);
            let reads = vec![
                reason(a.inventory(&mut cx, side).unwrap_err()),
                reason(a.obligations(&mut cx, side).unwrap_err()),
                reason(a.reconcile(&mut cx, side, "op-1").unwrap_err()),
            ];
            let writes = vec![
                reason(a.plan(&i).unwrap_err()),
                reason(a.publish(&mut cx, &i).unwrap_err()),
                reason(a.amend(&mut cx, "ref", &i).unwrap_err()),
                reason(a.withdraw(&mut cx, side, "ref", "op-2").unwrap_err()),
                reason(a.drain(&mut cx, side, "op-3").unwrap_err()),
            ];
            if side == MarketSide::Demand {
                assert!(
                    reads
                        .iter()
                        .chain(&writes)
                        .all(|r| r == salad::DEMAND_BLOCKED)
                );
            } else {
                assert!(reads.iter().all(|r| r == salad::NO_READS), "{reads:?}");
                assert!(writes.iter().all(|r| r == salad::NO_WRITES), "{writes:?}");
            }
        }
        assert_eq!(
            a.publish(&mut cx, &intent(MarketSide::Supply))
                .unwrap_err()
                .code(),
            "unsupported_operation"
        );
    }
    assert!(
        t.calls.is_empty(),
        "nothing was read and nothing was written"
    );
    assert!(t.writes().is_empty());
}
