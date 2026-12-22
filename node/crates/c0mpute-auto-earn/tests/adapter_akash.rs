//! Contract tests for the Akash adapter. Every reply comes from
//! `tests/fixtures/akash/`, which is derived from documentation and public
//! chain parameters: none was recorded from a live account.

use c0mpute_auto_earn::adapter::{
    AdapterError, CallKind, Ctx, Enrollment, ExternalReceiptKind, Intent, MarketAdapter,
    MarketSide, ObligationKind, OpStatus, Operation, QuoteRequest, Reply, ScriptedTransport,
    TransportError,
};
use c0mpute_auto_earn::adapters::akash::{
    Adapter, BID_MIN_DEPOSIT_UAKT, Config, NO_DEMAND_QUOTE, NO_LEASE_CLOSE, NO_REPRICE,
};
use c0mpute_auto_earn::adapters::util::Fx;

const VERSION: &str = include_str!("fixtures/akash/akt_version.txt");
const PROVIDER: &str = include_str!("fixtures/akash/provider_record.json");
const STATUS: &str = include_str!("fixtures/akash/provider_status.json");
const LEASES_ACTIVE: &str = include_str!("fixtures/akash/leases_active.json");
const LEASES_CLOSED: &str = include_str!("fixtures/akash/leases_closed.json");
const LEASES_NONE: &str = include_str!("fixtures/akash/leases_none.json");
const LEASE_FOR_DEPLOYMENT: &str = include_str!("fixtures/akash/lease_for_deployment.json");
const BIDS_OPEN: &str = include_str!("fixtures/akash/bids_open.json");
const BIDS_ACTIVE: &str = include_str!("fixtures/akash/bids_active.json");
const BIDS_CLOSED: &str = include_str!("fixtures/akash/bids_closed.json");
const DEPLOY: &str = include_str!("fixtures/akash/deploy.jsonl");
const DEPLOY_NO_BIDS: &str = include_str!("fixtures/akash/deploy_no_bids.jsonl");
const DEPLOY_REJECTED: &str = include_str!("fixtures/akash/deploy_rejected.jsonl");
const PARAMS: &str = include_str!("fixtures/akash/deployment_params.json");
const MARKET_PARAMS: &str = include_str!("fixtures/akash/market_params.json");
const BEFORE: &str = include_str!("fixtures/akash/deployments_before.json");
const AFTER: &str = include_str!("fixtures/akash/deployments_after.json");
const CLOSED_LIST: &str = include_str!("fixtures/akash/deployments_closed.json");
const DEPLOYMENT_ACTIVE: &str = include_str!("fixtures/akash/deployment_active.json");
const DEPLOYMENT_CLOSED: &str = include_str!("fixtures/akash/deployment_closed.json");

const NOW: i64 = 1_800_000_000;
const BID: &str = "akash1tenant/21299713/1/1";

const Q_VERSION: &str = "exec akt version";
const Q_PROVIDER: &str = "exec akt query provider akash1prov";
const Q_STATUS: &str = "GET https://provider.example.com:8443/status";
const Q_BIDS: &str = "exec akt query market bid akash1tenant/21299713";
const Q_PARAMS: &str = "GET https://api.akashnet.net/akash/deployment/v1beta4/params";
const Q_ACTIVE: &str = "exec akt query deployment active";
const Q_ONE: &str = "exec akt query deployment 12345";
const Q_LEASE: &str = "exec akt query market lease 12345 active";
const W_BID_CLOSE: &str = "exec akt tx market bid close";
const W_DEPLOY: &str = "exec akt deploy";
const W_CLOSE: &str = "exec akt close 12345";

fn ok(body: &str) -> Result<Reply, TransportError> {
    Ok(Reply::ok(body))
}

fn failed(body: &str) -> Result<Reply, TransportError> {
    Ok(Reply {
        status: 1,
        body: body.to_string(),
    })
}

fn fresh(usd_micros_per_unit: u64) -> Option<Fx> {
    Some(Fx {
        usd_micros_per_unit,
        observed_at: NOW - 60,
    })
}

fn adapter() -> Adapter {
    Adapter::new(Config {
        provider_address: "akash1prov".to_string(),
        provider_host: "provider.example.com".to_string(),
        fx_act: fresh(1_000_000),
        ..Config::default()
    })
}

/// Rent for at most 2.50 USD, to end in six hours.
fn rent() -> Intent {
    Intent {
        side: MarketSide::Demand,
        op_id: "op-1".to_string(),
        resource_id: "gpu:akash".to_string(),
        external_id: None,
        ask_per_hour: Some(400_000),
        end_at: NOW + 6 * 3600,
        max_total: 2_500_000,
        workload: Some("deploy/gpu.yaml".to_string()),
    }
}

fn argv(t: &ScriptedTransport, i: usize) -> Vec<String> {
    match &t.calls[i].kind {
        CallKind::Exec { program, args } => std::iter::once(program.clone())
            .chain(args.iter().cloned())
            .collect(),
        CallKind::Http { method, url, .. } => vec![method.clone(), url.clone()],
    }
}

fn live<'a>(t: &'a mut ScriptedTransport) -> Ctx<'a> {
    Ctx {
        transport: t,
        now: NOW,
        write_enabled: true,
    }
}

fn deploy_script() -> ScriptedTransport {
    ScriptedTransport::new()
        .on(Q_PARAMS, ok(PARAMS))
        .on(Q_ACTIVE, ok(BEFORE))
        .on(Q_ONE, ok(DEPLOYMENT_ACTIVE))
        .on(Q_LEASE, ok(LEASE_FOR_DEPLOYMENT))
}

#[test]
fn capabilities_name_every_operation_and_block_what_is_undocumented() {
    use MarketSide::{Demand, Supply};
    let m = adapter().capabilities(false);
    assert_eq!(m.entries.len(), 26);
    assert!(!m.any_live());
    assert!(m.pinned.contains("1.1.1") && m.pinned.contains("0.17.0"));
    for e in &m.entries {
        assert!(!e.reason.is_empty());
        assert_ne!(e.reason, "not implemented");
    }
    let status = |side, op| m.status(side, op).unwrap().status;
    for (side, op) in [
        (Supply, Operation::Quote),
        (Supply, Operation::Publish),
        (Supply, Operation::Amend),
        (Supply, Operation::Drain),
    ] {
        assert_eq!(status(side, op), OpStatus::Blocked);
    }
    for (side, op) in [
        (Demand, Operation::Quote),
        (Demand, Operation::Amend),
        (Demand, Operation::Inventory),
        (Demand, Operation::Drain),
    ] {
        assert_eq!(status(side, op), OpStatus::Blocked);
    }
    assert_eq!(
        m.status(Supply, Operation::Publish).unwrap().reason,
        NO_REPRICE
    );
    assert_eq!(
        m.status(Demand, Operation::Quote).unwrap().reason,
        NO_DEMAND_QUOTE
    );
    for (side, op) in [
        (Supply, Operation::Withdraw),
        (Demand, Operation::Publish),
        (Demand, Operation::Withdraw),
    ] {
        assert_eq!(status(side, op), OpStatus::Disabled);
    }
    for (side, op) in [
        (Supply, Operation::Obligations),
        (Supply, Operation::Inventory),
        (Supply, Operation::Plan),
        (Demand, Operation::Obligations),
        (Demand, Operation::Receipts),
        (Demand, Operation::Reconcile),
    ] {
        assert_eq!(status(side, op), OpStatus::ObserveOnly);
    }
    let q = adapter().capabilities(true);
    assert_eq!(
        q.status(Demand, Operation::Publish).unwrap().status,
        OpStatus::Live
    );
    assert_eq!(
        q.status(Supply, Operation::Publish).unwrap().status,
        OpStatus::Blocked
    );
}

#[test]
fn the_bid_collateral_matches_the_public_chain_parameter() {
    let v: serde_json::Value = serde_json::from_str(MARKET_PARAMS).unwrap();
    assert_eq!(v["params"]["bid_min_deposit"]["denom"], "uakt");
    assert_eq!(
        v["params"]["bid_min_deposit"]["amount"],
        BID_MIN_DEPOSIT_UAKT.to_string().as_str()
    );
    assert_eq!(Config::default().bid_min_deposit_uakt, 500_000);
}

#[test]
fn probe_happy_path() {
    let mut t = ScriptedTransport::new()
        .on(Q_VERSION, ok(VERSION))
        .on(Q_PROVIDER, ok(PROVIDER))
        .on(Q_STATUS, ok(STATUS));
    let p = adapter().probe(&mut Ctx::read_only(&mut t, NOW)).unwrap();
    assert!(p.installed);
    assert_eq!(p.version.as_deref(), Some("1.1.3"));
    assert!(p.version_supported);
    assert_eq!(p.enrollment, Enrollment::Approved);
    assert_eq!(p.account.as_deref(), Some("akash1prov"));
    assert!(p.eligible);
    assert!(p.blockers.is_empty());
    assert_eq!(
        argv(&t, 1),
        [
            "akt",
            "query",
            "provider",
            "akash1prov",
            "--context",
            "auto-earn",
            "-o",
            "json"
        ]
    );
    assert_eq!(
        argv(&t, 2),
        ["GET", "https://provider.example.com:8443/status"]
    );
    assert!(t.writes().is_empty());
}

#[test]
fn probe_reports_each_blocker() {
    let mut t = ScriptedTransport::new().on(
        Q_VERSION,
        Err(TransportError::NotInstalled {
            program: "akt".to_string(),
        }),
    );
    let p = adapter().probe(&mut Ctx::read_only(&mut t, NOW)).unwrap();
    assert!(!p.installed && !p.eligible && p.blockers.len() == 1);

    let mut t = ScriptedTransport::new()
        .on(Q_VERSION, ok("v0.1.9"))
        .on(Q_PROVIDER, ok(PROVIDER))
        .on(Q_STATUS, ok(STATUS));
    let p = adapter().probe(&mut Ctx::read_only(&mut t, NOW)).unwrap();
    assert!(p.installed && !p.version_supported && !p.eligible);

    // No provider address configured.
    let mut t = ScriptedTransport::new().on(Q_VERSION, ok(VERSION));
    let p = Adapter::new(Config::default())
        .probe(&mut Ctx::read_only(&mut t, NOW))
        .unwrap();
    assert_eq!(p.enrollment, Enrollment::Unknown);
    assert!(!p.eligible && p.blockers[0].contains("no provider address"));

    // Not registered on chain.
    let mut t = ScriptedTransport::new()
        .on(Q_VERSION, ok(VERSION))
        .on(Q_PROVIDER, failed("provider not found"));
    let p = adapter().probe(&mut Ctx::read_only(&mut t, NOW)).unwrap();
    assert_eq!(p.enrollment, Enrollment::NotEnrolled);
    assert!(!p.eligible);

    // Registered, but the status endpoint does not answer.
    let mut t = ScriptedTransport::new()
        .on(Q_VERSION, ok(VERSION))
        .on(Q_PROVIDER, ok(PROVIDER))
        .on(
            Q_STATUS,
            Err(TransportError::Unreachable {
                detail: "refused".to_string(),
            }),
        );
    let p = adapter().probe(&mut Ctx::read_only(&mut t, NOW)).unwrap();
    assert_eq!(p.enrollment, Enrollment::Approved);
    assert!(!p.eligible);
    assert!(p.blockers.iter().any(|b| b.contains("status endpoint")));
}

#[test]
fn health_and_inventory_read_the_documented_status() {
    let mut a = adapter();
    let mut t = ScriptedTransport::new().on(Q_STATUS, ok(STATUS));
    let h = a.health(&mut Ctx::read_only(&mut t, NOW)).unwrap();
    assert!(h.ok && h.detail.contains("3 active lease(s)"));
    let inv = a
        .inventory(&mut Ctx::read_only(&mut t, NOW), MarketSide::Supply)
        .unwrap();
    assert_eq!(inv.len(), 2);
    assert_eq!(inv[0].external_id, "node-0");
    assert!(inv[0].label.contains("provider.example.com"));
    assert!(
        inv[0].detail.contains("cpu 111495 millicores")
            && inv[0].detail.contains("memory 466163988480 bytes")
    );
    assert!(inv[1].detail.contains("7760751097705"));
    assert!(inv[0].occupied);
    assert_eq!(inv[0].ask_per_hour, None);
    assert_eq!(
        a.inventory(&mut Ctx::read_only(&mut t, NOW), MarketSide::Demand)
            .unwrap_err()
            .code(),
        "unsupported_operation"
    );

    let mut t = ScriptedTransport::new().on(Q_STATUS, ok("<html>bad gateway</html>"));
    assert_eq!(
        a.health(&mut Ctx::read_only(&mut t, NOW))
            .unwrap_err()
            .code(),
        "provider_answer_unrecognized"
    );
}

#[test]
fn quotes_are_unsupported_on_both_sides_with_the_reason() {
    let mut a = adapter();
    let mut t = ScriptedTransport::new();
    for side in [MarketSide::Supply, MarketSide::Demand] {
        let req = QuoteRequest {
            side,
            gpus: 1,
            min_vram_mib: 24_000,
            cpu_cores: 4,
            ram_mib: 16_384,
            disk_gb: 50,
            hours: 6,
        };
        assert_eq!(
            a.quote(&mut Ctx::read_only(&mut t, NOW), &req)
                .unwrap_err()
                .code(),
            "unsupported_operation"
        );
    }
    assert!(t.calls.is_empty());
}

#[test]
fn supply_price_changes_are_a_plan_only() {
    let mut a = adapter();
    let list = Intent {
        side: MarketSide::Supply,
        op_id: "op-s".to_string(),
        resource_id: "gpu:0".to_string(),
        external_id: None,
        ask_per_hour: Some(5_100_000),
        end_at: NOW + 3600,
        max_total: 0,
        workload: None,
    };
    let plan = a.plan(&list).unwrap();
    assert_eq!(plan.len(), 1);
    assert!(plan[0].write);
    match &plan[0].kind {
        CallKind::Exec { program, args } => {
            assert_eq!(program, "helm");
            // 5.10 USD an hour at 1 USD per ACT is 8500 uact a block (600 blocks an hour).
            assert_eq!(
                args,
                &[
                    "upgrade",
                    "akash-provider",
                    "akash/provider",
                    "-n",
                    "akash-services",
                    "--version",
                    "20.0.0",
                    "-f",
                    "provider.yaml",
                    "--set",
                    "bidpricescript=IyEvYmluL3NoCiMgZmxhdCBwcmljZSBpbiB1YWN0IHBlciBibG9jaywgd3JpdHRlbiBieSBjMG1wdXRlIGF1dG8gZWFybgplY2hvIDg1MDAK"
                ]
            );
        }
        other => panic!("{other:?}"),
    }
    let mut t = ScriptedTransport::new();
    for e in [
        a.publish(&mut live(&mut t), &list).unwrap_err(),
        a.amend(&mut live(&mut t), "x", &list).unwrap_err(),
    ] {
        match e {
            AdapterError::Unsupported { reason, .. } => assert_eq!(reason, NO_REPRICE),
            other => panic!("{other:?}"),
        }
    }
    assert_eq!(
        a.drain(&mut live(&mut t), MarketSide::Supply, "op-d")
            .unwrap_err()
            .code(),
        "unsupported_operation"
    );
    assert!(t.calls.is_empty());
    // A price in a token needs a rate.
    a.config.fx_act = None;
    assert_eq!(a.plan(&list).unwrap_err().code(), "unsafe_request");
}

#[test]
fn supply_obligations_are_the_active_leases() {
    let mut a = adapter();
    let mut t = ScriptedTransport::new().on(
        "exec akt query market lease --by provider akash1prov active",
        ok(LEASES_ACTIVE),
    );
    let obs = a
        .obligations(&mut Ctx::read_only(&mut t, NOW), MarketSide::Supply)
        .unwrap();
    assert_eq!(
        argv(&t, 0),
        [
            "akt",
            "query",
            "market",
            "lease",
            "--by",
            "provider",
            "akash1prov",
            "active",
            "--page",
            "1",
            "--limit",
            "500",
            "--context",
            "auto-earn",
            "-o",
            "json"
        ]
    );
    assert_eq!(obs.len(), 1);
    assert_eq!(obs[0].reference, "akash1tenant/21299713/1/1");
    assert_eq!(obs[0].kind, ObligationKind::Lease);
    assert!(obs[0].binding);
    assert_eq!(obs[0].owner_op, None);
    assert_eq!(obs[0].ends_at, None);
    // 8500 uact a block, 600 blocks an hour, 1 USD per ACT.
    assert_eq!(obs[0].rate_per_hour, Some(5_100_000));
    assert!(obs[0].detail.contains("uact per block"));

    // Without a fresh rate for the record's denomination there is no USD figure.
    a.config.fx_act = Some(Fx {
        usd_micros_per_unit: 1_000_000,
        observed_at: NOW - 601,
    });
    let obs = a
        .obligations(&mut Ctx::read_only(&mut t, NOW), MarketSide::Supply)
        .unwrap();
    assert_eq!(obs[0].rate_per_hour, None);
}

#[test]
fn writes_are_refused_when_disabled_and_nothing_reaches_the_transport() {
    let mut a = adapter();
    let mut t = ScriptedTransport::new();
    let mut cx = Ctx {
        transport: &mut t,
        now: NOW,
        write_enabled: false,
    };
    assert_eq!(
        a.publish(&mut cx, &rent()).unwrap_err().code(),
        "write_disabled"
    );
    assert_eq!(
        a.withdraw(&mut cx, MarketSide::Demand, "12345", "op-2")
            .unwrap_err()
            .code(),
        "write_disabled"
    );
    assert_eq!(
        a.withdraw(&mut cx, MarketSide::Supply, BID, "op-3")
            .unwrap_err()
            .code(),
        "write_disabled"
    );
    assert!(t.calls.is_empty());
}

#[test]
fn closing_an_open_bid_sends_the_documented_command_and_reads_back() {
    let mut a = adapter();
    let mut t = ScriptedTransport::new()
        .on(Q_BIDS, ok(BIDS_OPEN))
        .on(Q_BIDS, ok(BIDS_CLOSED))
        .on(W_BID_CLOSE, ok("{}"));
    let w = a
        .withdraw(&mut live(&mut t), MarketSide::Supply, BID, "op-3")
        .unwrap();
    assert_eq!(
        argv(&t, 0),
        [
            "akt",
            "query",
            "market",
            "bid",
            "akash1tenant/21299713",
            "--context",
            "auto-earn",
            "-o",
            "json"
        ]
    );
    assert_eq!(
        argv(&t, 1),
        [
            "akt",
            "tx",
            "market",
            "bid",
            "close",
            "--owner",
            "akash1tenant",
            "--dseq",
            "21299713",
            "--gseq",
            "1",
            "--oseq",
            "1",
            "--from",
            "provider",
            "--reason",
            "10002",
            "--yes",
            "--context",
            "auto-earn",
            "-o",
            "json"
        ]
    );
    assert!(t.calls[1].write);
    assert_eq!(t.calls[1].op_id.as_deref(), Some("op-3"));
    assert_eq!(t.writes().len(), 1);
    assert!(w.confirmed);

    // Still open on read-back: not confirmed.
    let mut t = ScriptedTransport::new()
        .on(Q_BIDS, ok(BIDS_OPEN))
        .on(W_BID_CLOSE, ok("{}"));
    assert!(
        !a.withdraw(&mut live(&mut t), MarketSide::Supply, BID, "op-3")
            .unwrap()
            .confirmed
    );

    // Reconcile finds the bid by the tuple recorded for the operation.
    let mut t = ScriptedTransport::new().on(Q_BIDS, ok(BIDS_OPEN));
    let r = a
        .reconcile(&mut Ctx::read_only(&mut t, NOW), MarketSide::Supply, "op-3")
        .unwrap();
    assert!(r.exists);
    assert_eq!(r.reference.as_deref(), Some(BID));
    assert_eq!(r.state, "open");
    assert_eq!(
        a.reconcile(
            &mut Ctx::read_only(&mut t, NOW),
            MarketSide::Supply,
            "op-unknown"
        )
        .unwrap_err()
        .code(),
        "unsupported_operation"
    );
}

#[test]
fn an_active_lease_is_never_closed() {
    let mut a = adapter();
    let mut t = ScriptedTransport::new().on(Q_BIDS, ok(BIDS_ACTIVE));
    match a
        .withdraw(&mut live(&mut t), MarketSide::Supply, BID, "op-3")
        .unwrap_err()
    {
        AdapterError::Unsupported { reason, .. } => assert_eq!(reason, NO_LEASE_CLOSE),
        other => panic!("{other:?}"),
    }
    assert!(t.writes().is_empty());

    // Already closed: confirmed without a write.
    let mut t = ScriptedTransport::new().on(Q_BIDS, ok(BIDS_CLOSED));
    assert!(
        a.withdraw(&mut live(&mut t), MarketSide::Supply, BID, "op-3")
            .unwrap()
            .confirmed
    );
    assert!(t.writes().is_empty());

    // The bid state cannot be read: nothing is written.
    let mut t = ScriptedTransport::new().on(Q_BIDS, Err(TransportError::Timeout));
    assert!(
        a.withdraw(&mut live(&mut t), MarketSide::Supply, BID, "op-3")
            .is_err()
    );
    assert!(t.writes().is_empty());

    // A timeout on the close itself is uncertain and is not retried.
    let mut t = ScriptedTransport::new()
        .on(Q_BIDS, ok(BIDS_OPEN))
        .on(W_BID_CLOSE, Err(TransportError::Timeout));
    assert!(
        a.withdraw(&mut live(&mut t), MarketSide::Supply, BID, "op-3")
            .unwrap_err()
            .is_uncertain()
    );
    assert_eq!(t.writes().len(), 1);
}

#[test]
fn deploy_sends_the_cap_as_the_deposit_and_verifies_by_read_back() {
    let mut a = adapter();
    let mut t = deploy_script().on(W_DEPLOY, ok(DEPLOY));
    let p = a.publish(&mut live(&mut t), &rent()).unwrap();
    assert_eq!(
        argv(&t, 0),
        [
            "GET",
            "https://api.akashnet.net/akash/deployment/v1beta4/params"
        ]
    );
    assert_eq!(
        argv(&t, 1),
        [
            "akt",
            "query",
            "deployment",
            "active",
            "--context",
            "auto-earn",
            "-o",
            "json"
        ]
    );
    // 2.50 USD at 1 USD per ACT is 2500000 uact: never more than the cap.
    assert_eq!(
        argv(&t, 2),
        [
            "akt",
            "deploy",
            "deploy/gpu.yaml",
            "--deposit",
            "2500000uact",
            "--bid-select",
            "cheapest",
            "--bid-timeout",
            "5m",
            "--no-wait-active",
            "--yes",
            "--context",
            "auto-earn",
            "-o",
            "jsonl"
        ]
    );
    assert!(t.calls[2].write);
    assert_eq!(t.calls[2].op_id.as_deref(), Some("op-1"));
    assert_eq!(t.writes().len(), 1);
    assert_eq!(argv(&t, 3)[..4], ["akt", "query", "deployment", "12345"]);
    assert_eq!(
        argv(&t, 4)[..6],
        ["akt", "query", "market", "lease", "12345", "active"]
    );
    assert_eq!(p.reference, "12345");
    assert!(p.verified);
    assert!(p.note.contains("2500000uact") && p.note.contains("fees are paid on top"));

    // The plan is the deploy call with the same deposit.
    let plan = a.plan(&rent()).unwrap();
    assert_eq!(plan[0], t.calls[2]);

    // A dearer token buys fewer units; the conversion rounds down.
    a.config.fx_act = fresh(1_000_003);
    let mut t = deploy_script().on(W_DEPLOY, ok(DEPLOY));
    a.publish(&mut live(&mut t), &rent()).unwrap();
    assert_eq!(argv(&t, 2)[4], "2499992uact");

    // Our deployment is ours only because this adapter recorded its dseq.
    let mut t = ScriptedTransport::new().on(Q_ACTIVE, ok(AFTER));
    let obs = a
        .obligations(&mut Ctx::read_only(&mut t, NOW), MarketSide::Demand)
        .unwrap();
    assert_eq!(obs.len(), 2);
    assert_eq!(
        obs.iter()
            .find(|o| o.reference == "12345")
            .unwrap()
            .owner_op
            .as_deref(),
        Some("op-1")
    );
    assert_eq!(
        obs.iter()
            .find(|o| o.reference == "11111")
            .unwrap()
            .owner_op,
        None
    );
    assert!(
        obs.iter()
            .all(|o| o.binding && o.side == MarketSide::Demand)
    );
}

#[test]
fn deploy_read_back_decides_verified() {
    // Deployed, but no lease is active yet.
    let mut t = ScriptedTransport::new()
        .on(Q_PARAMS, ok(PARAMS))
        .on(Q_ACTIVE, ok(BEFORE))
        .on(Q_ONE, ok(DEPLOYMENT_ACTIVE))
        .on(Q_LEASE, ok(LEASES_NONE))
        .on(W_DEPLOY, ok(DEPLOY));
    let p = adapter().publish(&mut live(&mut t), &rent()).unwrap();
    assert!(!p.verified);
    assert!(p.note.contains("no active lease"));

    // The read-back fails: the deployment stands, unverified.
    let mut t = ScriptedTransport::new()
        .on(Q_PARAMS, ok(PARAMS))
        .on(Q_ACTIVE, ok(BEFORE))
        .on(Q_ONE, Err(TransportError::Timeout))
        .on(Q_LEASE, ok(LEASE_FOR_DEPLOYMENT))
        .on(W_DEPLOY, ok(DEPLOY));
    let p = adapter().publish(&mut live(&mut t), &rent()).unwrap();
    assert!(!p.verified);
    assert_eq!(p.reference, "12345");

    // The workflow created the deployment and then found no bid. It names
    // no dseq, so the new deployment is found by difference, and reported
    // unverified: it holds escrow until it is closed.
    let mut a = adapter();
    let mut t = ScriptedTransport::new()
        .on(Q_PARAMS, ok(PARAMS))
        .on(Q_ACTIVE, ok(BEFORE))
        .on(Q_ACTIVE, ok(AFTER))
        .on(W_DEPLOY, failed(DEPLOY_NO_BIDS))
        .on(Q_ONE, ok(DEPLOYMENT_ACTIVE))
        .on(Q_LEASE, ok(LEASES_NONE));
    let p = a.publish(&mut live(&mut t), &rent()).unwrap();
    assert_eq!(p.reference, "12345");
    assert!(!p.verified);
    assert!(p.note.contains("wait-for-bids") && p.note.contains("holds escrow"));
    assert_eq!(t.writes().len(), 1);

    // Rejected before anything was created.
    let mut t = ScriptedTransport::new()
        .on(Q_PARAMS, ok(PARAMS))
        .on(Q_ACTIVE, ok(BEFORE))
        .on(W_DEPLOY, failed(DEPLOY_REJECTED));
    let e = adapter().publish(&mut live(&mut t), &rent()).unwrap_err();
    assert_eq!(e.code(), "provider_refused");
    assert!(e.to_string().contains("insufficient funds"));
}

#[test]
fn a_deploy_timeout_is_uncertain_and_reconciled_by_the_new_deployment() {
    let mut a = adapter();
    let mut t = ScriptedTransport::new()
        .on(Q_PARAMS, ok(PARAMS))
        .on(Q_ACTIVE, ok(BEFORE))
        .on(W_DEPLOY, Err(TransportError::Timeout));
    let e = a.publish(&mut live(&mut t), &rent()).unwrap_err();
    assert!(e.is_uncertain());
    assert_eq!(t.writes().len(), 1);
    assert_eq!(t.calls.len(), 3);

    // Nothing new on chain: the deploy did not happen.
    let mut t = ScriptedTransport::new().on(Q_ACTIVE, ok(BEFORE));
    let r = a
        .reconcile(&mut Ctx::read_only(&mut t, NOW), MarketSide::Demand, "op-1")
        .unwrap();
    assert!(!r.exists);
    // One new deployment: it is ours.
    let mut t = ScriptedTransport::new().on(Q_ACTIVE, ok(AFTER));
    let r = a
        .reconcile(&mut Ctx::read_only(&mut t, NOW), MarketSide::Demand, "op-1")
        .unwrap();
    assert!(r.exists);
    assert_eq!(r.reference.as_deref(), Some("12345"));
    // From then on it is read by dseq.
    let mut t = ScriptedTransport::new().on(Q_ONE, ok(DEPLOYMENT_CLOSED));
    let r = a
        .reconcile(&mut Ctx::read_only(&mut t, NOW), MarketSide::Demand, "op-1")
        .unwrap();
    assert!(!r.exists);
    assert_eq!(r.state, "closed");
    // An operation with no record and no baseline cannot be matched.
    assert_eq!(
        a.reconcile(
            &mut Ctx::read_only(&mut t, NOW),
            MarketSide::Demand,
            "op-unknown"
        )
        .unwrap_err()
        .code(),
        "unsupported_operation"
    );
}

#[test]
fn a_cap_below_the_minimum_deposit_is_refused() {
    let mut cheap = rent();
    cheap.max_total = 400_000;
    let mut t = ScriptedTransport::new().on(Q_PARAMS, ok(PARAMS));
    let e = adapter().publish(&mut live(&mut t), &cheap).unwrap_err();
    assert_eq!(e.code(), "unsafe_request");
    assert!(e.to_string().contains("500000uact"));
    assert!(t.writes().is_empty());
}

#[test]
fn missing_or_stale_rates_refuse_a_token_priced_deploy() {
    let mut t = ScriptedTransport::new();
    let mut a = adapter();
    a.config.fx_act = None;
    assert_eq!(
        a.publish(&mut live(&mut t), &rent()).unwrap_err().code(),
        "unsafe_request"
    );
    assert!(a.plan(&rent()).is_err());
    a.config.fx_act = Some(Fx {
        usd_micros_per_unit: 1_000_000,
        observed_at: NOW - 601,
    });
    assert_eq!(
        a.publish(&mut live(&mut t), &rent()).unwrap_err().code(),
        "unsafe_request"
    );
    // An AKT rate does not stand in for the ACT rate.
    a.config.fx_act = None;
    a.config.fx = fresh(500_000);
    assert_eq!(
        a.publish(&mut live(&mut t), &rent()).unwrap_err().code(),
        "unsafe_request"
    );
    // A deposit in uakt uses the AKT rate.
    a.config.deposit_denom = "uakt".to_string();
    let plan = a.plan(&rent()).unwrap();
    assert!(plan[0].signature().contains("--deposit 5000000uakt"));
    a.config.deposit_denom = "ibc/usdc".to_string();
    assert_eq!(
        a.publish(&mut live(&mut t), &rent()).unwrap_err().code(),
        "unsafe_request"
    );
    assert!(t.calls.is_empty());
}

#[test]
fn unbounded_or_hostile_requests_are_refused_before_any_call() {
    let mut a = adapter();
    let mut t = ScriptedTransport::new();
    let mut no_end = rent();
    no_end.end_at = 0;
    assert_eq!(
        a.publish(&mut live(&mut t), &no_end).unwrap_err().code(),
        "unsafe_request"
    );
    let mut long = rent();
    long.end_at = NOW + 25 * 3600;
    assert_eq!(
        a.publish(&mut live(&mut t), &long).unwrap_err().code(),
        "unsafe_request"
    );
    let mut uncapped = rent();
    uncapped.max_total = 0;
    assert_eq!(
        a.publish(&mut live(&mut t), &uncapped).unwrap_err().code(),
        "unsafe_request"
    );
    for bad in ["--help", "1; rm -rf /", "../../etc/passwd", ""] {
        let mut i = rent();
        i.workload = Some(bad.to_string());
        assert_eq!(
            a.publish(&mut live(&mut t), &i).unwrap_err().code(),
            "unsafe_request",
            "{bad:?}"
        );
        assert!(a.plan(&i).is_err());
        assert_eq!(
            a.withdraw(&mut live(&mut t), MarketSide::Demand, bad, "op-2")
                .unwrap_err()
                .code(),
            "unsafe_request",
            "{bad:?}"
        );
        assert_eq!(
            a.withdraw(&mut live(&mut t), MarketSide::Supply, bad, "op-3")
                .unwrap_err()
                .code(),
            "unsafe_request",
            "{bad:?}"
        );
    }
    for bad in [
        "akash1tenant/--help/1/1",
        "akash1tenant/1/1",
        "--owner/1/1/1",
        "cosmos1x/1/1/1",
        "akash1tenant/1/1/1; rm -rf /",
    ] {
        assert_eq!(
            a.withdraw(&mut live(&mut t), MarketSide::Supply, bad, "op-3")
                .unwrap_err()
                .code(),
            "unsafe_request",
            "{bad:?}"
        );
    }
    let mut none = rent();
    none.workload = None;
    assert_eq!(
        a.publish(&mut live(&mut t), &none).unwrap_err().code(),
        "unsafe_request"
    );
    // Interactive bid selection cannot run unattended.
    a.config.bid_select = "interactive".to_string();
    assert_eq!(
        a.publish(&mut live(&mut t), &rent()).unwrap_err().code(),
        "unsafe_request"
    );
    a.config.bid_select = "provider=akash1chosen".to_string();
    assert!(
        a.plan(&rent()).unwrap()[0]
            .signature()
            .contains("--bid-select provider=akash1chosen")
    );
    assert!(t.calls.is_empty());
}

#[test]
fn closing_a_deployment_reads_back_that_the_escrow_is_closed() {
    let mut a = adapter();
    let mut t = ScriptedTransport::new()
        .on(W_CLOSE, ok(""))
        .on(Q_ONE, ok(DEPLOYMENT_CLOSED));
    let w = a
        .withdraw(&mut live(&mut t), MarketSide::Demand, "12345", "op-2")
        .unwrap();
    assert_eq!(
        argv(&t, 0),
        [
            "akt",
            "close",
            "12345",
            "--yes",
            "--context",
            "auto-earn",
            "-o",
            "jsonl"
        ]
    );
    assert!(t.calls[0].write);
    assert_eq!(t.calls[0].op_id.as_deref(), Some("op-2"));
    assert_eq!(t.writes().len(), 1);
    assert!(w.confirmed);
    assert_eq!(w.late_award, None);

    // Still active on read-back: not confirmed.
    let mut t = ScriptedTransport::new()
        .on(W_CLOSE, ok(""))
        .on(Q_ONE, ok(DEPLOYMENT_ACTIVE));
    assert!(
        !a.withdraw(&mut live(&mut t), MarketSide::Demand, "12345", "op-2")
            .unwrap()
            .confirmed
    );

    // akt close exits nonzero on an already closed deployment: the read-back decides.
    let mut t = ScriptedTransport::new()
        .on(W_CLOSE, failed("already closed"))
        .on(Q_ONE, ok(DEPLOYMENT_CLOSED));
    assert!(
        a.withdraw(&mut live(&mut t), MarketSide::Demand, "12345", "op-2")
            .unwrap()
            .confirmed
    );

    // It failed and the deployment is still there.
    let mut t = ScriptedTransport::new()
        .on(W_CLOSE, failed("out of gas"))
        .on(Q_ONE, ok(DEPLOYMENT_ACTIVE));
    assert_eq!(
        a.withdraw(&mut live(&mut t), MarketSide::Demand, "12345", "op-2")
            .unwrap_err()
            .code(),
        "provider_refused"
    );

    let mut t = ScriptedTransport::new().on(W_CLOSE, Err(TransportError::Timeout));
    assert!(
        a.withdraw(&mut live(&mut t), MarketSide::Demand, "12345", "op-2")
            .unwrap_err()
            .is_uncertain()
    );
    assert_eq!(t.calls.len(), 1);
}

#[test]
fn receipts_read_the_denomination_from_each_record() {
    let mut a = adapter();
    let mut t = ScriptedTransport::new()
        .on(
            "exec akt query market lease --by provider akash1prov closed",
            ok(LEASES_CLOSED),
        )
        .on("exec akt query deployment closed", ok(CLOSED_LIST));
    let earned = a
        .receipts(&mut Ctx::read_only(&mut t, NOW), MarketSide::Supply, 0)
        .unwrap();
    assert_eq!(earned.len(), 2);
    assert!(
        earned
            .iter()
            .all(|r| r.kind == ExternalReceiptKind::Earning && r.settled)
    );
    let act = earned.iter().find(|r| r.asset == "uact").unwrap();
    assert_eq!(act.id, "akash:lease:akash1tenant/21200000/1/1:withdrawn");
    assert_eq!(act.amount_raw, "42500000");
    assert_eq!(act.usd, Some(42_500_000));
    assert_eq!(act.converted_at, Some(NOW));
    // No AKT rate is configured: the uakt record keeps its raw amount and gets no USD figure.
    let akt = earned.iter().find(|r| r.asset == "uakt").unwrap();
    assert_eq!(akt.amount_raw, "21000");
    assert_eq!(akt.usd, None);
    assert_eq!(akt.converted_at, None);
    a.config.fx = fresh(500_000);
    let earned = a
        .receipts(&mut Ctx::read_only(&mut t, NOW), MarketSide::Supply, 0)
        .unwrap();
    assert_eq!(
        earned.iter().find(|r| r.asset == "uakt").unwrap().usd,
        Some(10_500)
    );

    let spent = a
        .receipts(&mut Ctx::read_only(&mut t, NOW), MarketSide::Demand, 0)
        .unwrap();
    assert_eq!(spent.len(), 1);
    assert_eq!(spent[0].kind, ExternalReceiptKind::Charge);
    assert_eq!(spent[0].id, "akash:deployment:12000:uact:spent");
    assert_eq!(spent[0].asset, "uact");
    assert_eq!(spent[0].usd, Some(1_250_000));
    assert!(t.writes().is_empty());
}

#[test]
fn credentials_appear_only_as_names() {
    let mut a = adapter();
    let mut t = deploy_script()
        .on(W_DEPLOY, ok(DEPLOY))
        .on(W_CLOSE, ok(""))
        .on(Q_BIDS, ok(BIDS_OPEN))
        .on(W_BID_CLOSE, ok("{}"));
    a.publish(&mut live(&mut t), &rent()).unwrap();
    a.withdraw(&mut live(&mut t), MarketSide::Demand, "12345", "op-2")
        .unwrap();
    a.withdraw(&mut live(&mut t), MarketSide::Supply, BID, "op-3")
        .unwrap();
    assert_eq!(t.writes().len(), 3);
    for c in &t.calls {
        let sig = c.signature();
        for word in ["passphrase", "mnemonic", "--api-key", "console"] {
            assert!(!sig.contains(word), "{sig}");
        }
        if c.write {
            assert_eq!(c.credential.as_deref(), Some("akash_keyring_passphrase"));
        }
    }
    // Only names in the configuration; the Console API is never called.
    assert_eq!(a.config.credential, "akash_keyring_passphrase");
    assert_eq!(a.config.provider_key, "provider");
}
