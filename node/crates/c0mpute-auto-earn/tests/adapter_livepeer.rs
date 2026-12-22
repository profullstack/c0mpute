//! Contract tests for the Livepeer adapter (`livepeer/node` v1.0.14).
//!
//! Every reply comes from `tests/fixtures/livepeer/`, which is derived from the
//! documentation: nothing here was recorded from a live account.

use c0mpute_auto_earn::adapter::{
    AdapterError, Call, CallKind, Ctx, Enrollment, Intent, MarketAdapter, MarketSide,
    ObligationKind, OpStatus, Operation, QuoteRequest, Reply, ScriptedTransport, TransportError,
};
use c0mpute_auto_earn::adapters::livepeer::{Adapter, Config};
use c0mpute_auto_earn::adapters::util::Fx;
use c0mpute_auto_earn::tz::utc;
use c0mpute_auto_earn::venue::Venue;

const DISCOVERY_DOC: &str = include_str!("fixtures/livepeer/discovery_doc.json");
const SIGNER_DOC: &str = include_str!("fixtures/livepeer/discover_orchestrators_doc.json");
const LOCAL_ONCHAIN: &str = include_str!("fixtures/livepeer/discovery_local_onchain.json");
const LOCAL_OFFCHAIN: &str = include_str!("fixtures/livepeer/discovery_local_offchain.json");
const PEERS: &str = include_str!("fixtures/livepeer/discovery_peers.json");
const SIGNER_PRICED: &str = include_str!("fixtures/livepeer/discover_orchestrators_priced.json");
const METRICS_ORCH: &str = include_str!("fixtures/livepeer/metrics_orchestrator.prom");
const METRICS_SIGNER: &str = include_str!("fixtures/livepeer/metrics_signer.prom");

/// 2026-12-23 20:00 UTC.
const NOW: i64 = 1_798_056_000;
const OURS: &str = "0x2222222222222222222222222222222222222222";

const VERSION: &str = "exec livepeer version";
const ORCH_METRICS: &str = "GET http://127.0.0.1:8936/metrics";
const ORCH_HEALTHZ: &str = "GET http://127.0.0.1:8936/healthz";
const ORCH_READYZ: &str = "GET http://127.0.0.1:8936/readyz";
const ORCH_DISCOVERY: &str = "GET http://127.0.0.1:8935/discovery";
const PEER_DISCOVERY: &str = "GET http://127.0.0.1:8939/discovery";
const SIGNER_DISCOVERY: &str = "GET http://127.0.0.1:8937/discover-orchestrators";
const SIGNER_METRICS: &str = "GET http://127.0.0.1:8938/metrics";
const SIGNER_READYZ: &str = "GET http://127.0.0.1:8938/readyz";

fn eth(now: i64) -> Fx {
    Fx {
        usd_micros_per_unit: 3_000_000_000,
        observed_at: now - 60,
    }
}

fn adapter() -> Adapter {
    Adapter::new(Config {
        orchestrator_address: Some(OURS.to_string()),
        ..Config::default()
    })
}

fn healthy() -> ScriptedTransport {
    ScriptedTransport::new()
        .on(VERSION, Ok(Reply::ok("1.0.14\n")))
        .on(ORCH_METRICS, Ok(Reply::http(200, METRICS_ORCH)))
        .on(ORCH_HEALTHZ, Ok(Reply::http(200, "ok")))
        .on(ORCH_READYZ, Ok(Reply::http(200, "ready")))
        .on(ORCH_DISCOVERY, Ok(Reply::http(200, LOCAL_ONCHAIN)))
}

fn intent(side: MarketSide, external_id: Option<&str>) -> Intent {
    Intent {
        side,
        op_id: "op-1".to_string(),
        resource_id: "gpu-0".to_string(),
        external_id: external_id.map(str::to_string),
        ask_per_hour: Some(400_000),
        end_at: NOW + 3600,
        max_total: 5_000_000,
        workload: None,
    }
}

fn request(side: MarketSide) -> QuoteRequest {
    QuoteRequest {
        side,
        gpus: 1,
        min_vram_mib: 0,
        cpu_cores: 0,
        ram_mib: 0,
        disk_gb: 0,
        hours: 1,
    }
}

/// What must hold for every call any test lets through: nothing writes, an
/// argv never carries a shell string, and a credential is a name.
fn assert_clean(t: &ScriptedTransport) {
    for call in &t.calls {
        assert!(!call.write, "livepeer made a write: {}", call.signature());
        assert_eq!(call.venue, Venue::Livepeer);
        match &call.kind {
            CallKind::Exec { program, args } => {
                assert_eq!(program, "livepeer");
                for a in args {
                    assert!(
                        !a.is_empty()
                            && !a
                                .contains(|c: char| c.is_whitespace()
                                    || ";|&$`<>(){}*?!'\"\\".contains(c)),
                        "shell text in argv: {a:?}"
                    );
                }
            }
            CallKind::Http { method, url, body } => {
                assert_eq!(method, "GET");
                assert!(body.is_none());
                assert!(url.starts_with("http://127.0.0.1:"));
            }
        }
        if let Some(name) = &call.credential {
            assert_eq!(
                name, "livepeer_signer",
                "a credential must be a store name, never a value"
            );
        }
    }
}

fn unsupported(e: &AdapterError) -> &str {
    match e {
        AdapterError::Unsupported {
            venue: Venue::Livepeer,
            reason,
            ..
        } => {
            assert_eq!(e.code(), "unsupported_operation");
            reason
        }
        other => panic!("expected unsupported, got {other:?}"),
    }
}

// ---- capabilities ------------------------------------------------------------

#[test]
fn capabilities_cover_both_sides_and_nothing_is_live() {
    for qualified in [false, true] {
        let m = adapter().capabilities(qualified);
        assert_eq!(m.venue, Venue::Livepeer);
        assert_eq!(m.pinned, "livepeer/node v1.0.14");
        assert_eq!(m.entries.len(), 26);
        // The adapter has no write at all, so nothing can be live even once qualified.
        assert!(!m.any_live());
        for e in &m.entries {
            assert!(!e.reason.is_empty());
            assert_ne!(
                e.reason, "not implemented",
                "{:?} {:?} has no stated reason",
                e.side, e.operation
            );
            assert_ne!(e.status, OpStatus::Disabled);
        }
        let status = |side, op| m.status(side, op).map(|e| e.status);
        for op in [
            Operation::Probe,
            Operation::Capabilities,
            Operation::Health,
            Operation::Inventory,
            Operation::Quote,
            Operation::Obligations,
        ] {
            assert_eq!(
                status(MarketSide::Supply, op),
                Some(OpStatus::ObserveOnly),
                "{op:?}"
            );
        }
        for op in [
            Operation::Plan,
            Operation::Publish,
            Operation::Amend,
            Operation::Withdraw,
            Operation::Drain,
            Operation::Receipts,
            Operation::Reconcile,
        ] {
            assert_eq!(
                status(MarketSide::Supply, op),
                Some(OpStatus::Blocked),
                "{op:?}"
            );
        }
        for op in [
            Operation::Capabilities,
            Operation::Inventory,
            Operation::Quote,
        ] {
            assert_eq!(
                status(MarketSide::Demand, op),
                Some(OpStatus::ObserveOnly),
                "{op:?}"
            );
        }
        for op in [
            Operation::Probe,
            Operation::Health,
            Operation::Plan,
            Operation::Publish,
            Operation::Amend,
            Operation::Withdraw,
            Operation::Obligations,
            Operation::Drain,
            Operation::Receipts,
            Operation::Reconcile,
        ] {
            assert_eq!(
                status(MarketSide::Demand, op),
                Some(OpStatus::Blocked),
                "{op:?}"
            );
        }
        let publish = m.status(MarketSide::Supply, Operation::Publish).unwrap();
        assert!(publish.reason.contains("heartbeat"));
        let buy = m.status(MarketSide::Demand, Operation::Publish).unwrap();
        assert!(buy.reason.contains("Livepeer-Payment"));
    }
}

// ---- probe -------------------------------------------------------------------

#[test]
fn probe_is_eligible_only_when_on_chain_and_ready() {
    let mut t = healthy();
    let p = adapter().probe(&mut Ctx::read_only(&mut t, NOW)).unwrap();
    assert!(p.installed);
    assert_eq!(p.version.as_deref(), Some("1.0.14"));
    assert!(p.version_supported);
    assert_eq!(p.enrollment, Enrollment::Approved);
    assert_eq!(p.account.as_deref(), Some(OURS));
    assert!(p.blockers.is_empty(), "{:?}", p.blockers);
    assert!(p.eligible);
    let sigs: Vec<String> = t.calls.iter().map(Call::signature).collect();
    assert_eq!(
        sigs,
        [
            VERSION,
            ORCH_METRICS,
            ORCH_HEALTHZ,
            ORCH_READYZ,
            ORCH_DISCOVERY
        ]
    );
    assert_clean(&t);
}

#[test]
fn probe_reports_a_missing_binary() {
    let mut t = ScriptedTransport::new().on(
        VERSION,
        Err(TransportError::NotInstalled {
            program: "livepeer".to_string(),
        }),
    );
    let p = adapter().probe(&mut Ctx::read_only(&mut t, NOW)).unwrap();
    assert!(!p.installed && !p.eligible);
    assert_eq!(p.blockers, ["livepeer is not installed"]);
    assert_eq!(t.calls.len(), 1);
    assert_clean(&t);
}

#[test]
fn probe_reports_an_orchestrator_that_is_not_running() {
    // Nothing is scripted for the metrics listener, so it is unreachable.
    let mut t = ScriptedTransport::new().on(VERSION, Ok(Reply::ok("livepeer version 1.0.14\n")));
    let p = adapter().probe(&mut Ctx::read_only(&mut t, NOW)).unwrap();
    assert!(p.installed && !p.eligible);
    assert_eq!(p.version.as_deref(), Some("1.0.14"));
    assert_eq!(p.enrollment, Enrollment::Unknown);
    assert!(
        p.blockers.iter().any(|b| b.contains("not running")),
        "{:?}",
        p.blockers
    );
    assert!(
        p.notes
            .iter()
            .any(|n| n.contains("format is not documented"))
    );
    assert_clean(&t);
}

#[test]
fn probe_refuses_an_unsupported_version() {
    let old = METRICS_ORCH.replace("version=\"1.0.14\"", "version=\"0.9.3\"");
    let mut t2 = ScriptedTransport::new()
        .on(VERSION, Ok(Reply::ok("1.0.14\n")))
        .on(ORCH_METRICS, Ok(Reply::http(200, &old)))
        .on(ORCH_HEALTHZ, Ok(Reply::http(200, "ok")))
        .on(ORCH_READYZ, Ok(Reply::http(200, "ready")))
        .on(ORCH_DISCOVERY, Ok(Reply::http(200, LOCAL_ONCHAIN)));
    let p = adapter().probe(&mut Ctx::read_only(&mut t2, NOW)).unwrap();
    // The running process, not the binary on disk, is what counts.
    assert_eq!(p.version.as_deref(), Some("0.9.3"));
    assert!(!p.version_supported && !p.eligible);
    assert!(p.blockers.iter().any(|b| b.contains("0.9.3")));
    // A newer major line is not supported either.
    let v2 = METRICS_ORCH.replace("version=\"1.0.14\"", "version=\"2.0.0\"");
    let mut t3 = ScriptedTransport::new()
        .on(VERSION, Ok(Reply::ok("2.0.0\n")))
        .on(ORCH_METRICS, Ok(Reply::http(200, &v2)))
        .on(ORCH_HEALTHZ, Ok(Reply::http(200, "ok")))
        .on(ORCH_READYZ, Ok(Reply::http(200, "ready")))
        .on(ORCH_DISCOVERY, Ok(Reply::http(200, LOCAL_ONCHAIN)));
    assert!(
        !adapter()
            .probe(&mut Ctx::read_only(&mut t3, NOW))
            .unwrap()
            .eligible
    );
    assert_clean(&t2);
}

#[test]
fn probe_reports_not_ready_off_chain_no_runner_and_a_foreign_address() {
    let base = || {
        ScriptedTransport::new()
            .on(VERSION, Ok(Reply::ok("1.0.14\n")))
            .on(ORCH_METRICS, Ok(Reply::http(200, METRICS_ORCH)))
            .on(ORCH_HEALTHZ, Ok(Reply::http(200, "ok")))
    };

    let mut t = base()
        .on(ORCH_READYZ, Ok(Reply::http(503, "not ready")))
        .on(ORCH_DISCOVERY, Ok(Reply::http(200, LOCAL_ONCHAIN)));
    let p = adapter().probe(&mut Ctx::read_only(&mut t, NOW)).unwrap();
    assert!(!p.eligible);
    assert_ne!(p.enrollment, Enrollment::Approved);
    assert!(
        p.blockers.iter().any(|b| b.contains("/readyz 503")),
        "{:?}",
        p.blockers
    );
    assert_clean(&t);

    let mut t = base()
        .on(ORCH_READYZ, Ok(Reply::http(200, "ready")))
        .on(ORCH_DISCOVERY, Ok(Reply::http(200, LOCAL_OFFCHAIN)));
    let p = adapter().probe(&mut Ctx::read_only(&mut t, NOW)).unwrap();
    // Off chain, /readyz only reports listener health: it proves nothing about the active set.
    assert!(!p.eligible);
    assert_eq!(p.enrollment, Enrollment::NotEnrolled);
    assert_eq!(p.account, None);
    assert!(
        p.blockers.iter().any(|b| b.contains("off chain")),
        "{:?}",
        p.blockers
    );

    let mut t = base()
        .on(ORCH_READYZ, Ok(Reply::http(200, "ready")))
        .on(ORCH_DISCOVERY, Ok(Reply::http(200, "[]")));
    let p = adapter().probe(&mut Ctx::read_only(&mut t, NOW)).unwrap();
    assert!(!p.eligible);
    assert_eq!(p.enrollment, Enrollment::Unknown);
    assert!(
        p.blockers.iter().any(|b| b.contains("no ready runner")),
        "{:?}",
        p.blockers
    );

    let mut t = base()
        .on(ORCH_READYZ, Ok(Reply::http(200, "ready")))
        .on(ORCH_DISCOVERY, Ok(Reply::http(200, LOCAL_ONCHAIN)));
    let mut a = Adapter::new(Config {
        orchestrator_address: Some("0x9999999999999999999999999999999999999999".to_string()),
        ..Config::default()
    });
    let p = a.probe(&mut Ctx::read_only(&mut t, NOW)).unwrap();
    assert!(!p.eligible);
    assert!(
        p.blockers.iter().any(|b| b.contains("not the configured")),
        "{:?}",
        p.blockers
    );

    let mut t = base().on(ORCH_HEALTHZ, Ok(Reply::http(200, "ok")));
    let mut t_unhealthy = ScriptedTransport::new()
        .on(VERSION, Ok(Reply::ok("1.0.14\n")))
        .on(ORCH_METRICS, Ok(Reply::http(200, METRICS_ORCH)))
        .on(ORCH_HEALTHZ, Ok(Reply::http(500, "")))
        .on(ORCH_READYZ, Ok(Reply::http(200, "ready")))
        .on(ORCH_DISCOVERY, Ok(Reply::http(200, LOCAL_ONCHAIN)));
    let p = adapter()
        .probe(&mut Ctx::read_only(&mut t_unhealthy, NOW))
        .unwrap();
    assert!(!p.eligible);
    assert!(
        p.blockers.iter().any(|b| b.contains("/healthz")),
        "{:?}",
        p.blockers
    );
    // A timeout is not a blocker: it propagates.
    t = t.on(ORCH_READYZ, Err(TransportError::Timeout));
    let e = adapter()
        .probe(&mut Ctx::read_only(&mut t, NOW))
        .unwrap_err();
    assert!(e.is_uncertain());
}

// ---- health ------------------------------------------------------------------

#[test]
fn health_reads_both_probes() {
    let mut t = healthy();
    let h = adapter().health(&mut Ctx::read_only(&mut t, NOW)).unwrap();
    assert!(h.ok);
    let sigs: Vec<String> = t.calls.iter().map(Call::signature).collect();
    assert_eq!(sigs, [ORCH_HEALTHZ, ORCH_READYZ]);
    assert_clean(&t);

    let mut t = ScriptedTransport::new()
        .on(ORCH_HEALTHZ, Ok(Reply::http(200, "ok")))
        .on(ORCH_READYZ, Ok(Reply::http(503, "")));
    let h = adapter().health(&mut Ctx::read_only(&mut t, NOW)).unwrap();
    assert!(!h.ok);
    assert!(h.detail.contains("503"));

    let mut t = ScriptedTransport::new().on(ORCH_HEALTHZ, Err(TransportError::Timeout));
    let e = adapter()
        .health(&mut Ctx::read_only(&mut t, NOW))
        .unwrap_err();
    assert_eq!(e.code(), "provider_timeout");
}

// ---- inventory ---------------------------------------------------------------

#[test]
fn supply_inventory_lists_local_runners_with_their_price() {
    let mut t = healthy();
    let items = adapter()
        .inventory(&mut Ctx::read_only(&mut t, NOW), MarketSide::Supply)
        .unwrap();
    assert_eq!(items.len(), 2);
    assert_eq!(items[0].external_id, "sdxl-1");
    assert_eq!(items[0].label, "sdxl");
    assert!(items[0].listed && items[0].occupied);
    // 0.0001 USD per second is 0.36 USD per hour.
    assert_eq!(items[0].ask_per_hour, Some(360_000));
    assert!(items[0].detail.contains("NVIDIA GeForce RTX 3060"));
    assert!(items[0].detail.contains("33333333333 wei/seconds"));
    assert_eq!(items[1].external_id, "caption-1");
    // A fixed per-request price is not an hourly price.
    assert_eq!(items[1].ask_per_hour, None);
    assert!(!items[1].occupied);
    assert_eq!(t.calls.len(), 1);
    assert_eq!(t.calls[0].signature(), ORCH_DISCOVERY);
    assert_clean(&t);
}

#[test]
fn the_documented_discovery_sample_parses() {
    let mut t = ScriptedTransport::new().on(ORCH_DISCOVERY, Ok(Reply::http(200, DISCOVERY_DOC)));
    let items = adapter()
        .inventory(&mut Ctx::read_only(&mut t, NOW), MarketSide::Supply)
        .unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].external_id, "a1");
    assert_eq!(items[0].label, "example");
    assert_eq!(items[0].ask_per_hour, None);

    for bad in ["<html>", "{\"runners\": []}"] {
        let mut t = ScriptedTransport::new().on(ORCH_DISCOVERY, Ok(Reply::http(200, bad)));
        let e = adapter()
            .inventory(&mut Ctx::read_only(&mut t, NOW), MarketSide::Supply)
            .unwrap_err();
        assert_eq!(e.code(), "provider_answer_unrecognized");
    }
}

#[test]
fn demand_inventory_is_the_ticketbroker_ceiling() {
    let mut t = ScriptedTransport::new()
        .on(SIGNER_READYZ, Ok(Reply::http(200, "ready")))
        .on(SIGNER_METRICS, Ok(Reply::http(200, METRICS_SIGNER)));
    let items = adapter()
        .inventory(&mut Ctx::read_only(&mut t, NOW), MarketSide::Demand)
        .unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].external_id, "ticketbroker");
    assert!(items[0].listed);
    assert!(
        items[0]
            .detail
            .contains("deposit 0.25 ETH, reserve 0.05 ETH")
    );
    assert!(items[0].detail.contains("never funded or withdrawn"));
    assert_clean(&t);

    let mut t = ScriptedTransport::new()
        .on(SIGNER_READYZ, Ok(Reply::http(503, "")))
        .on(SIGNER_METRICS, Ok(Reply::http(200, METRICS_SIGNER)));
    let items = adapter()
        .inventory(&mut Ctx::read_only(&mut t, NOW), MarketSide::Demand)
        .unwrap();
    assert!(!items[0].listed);
    assert!(items[0].detail.contains("not ready"));

    let mut t = ScriptedTransport::new()
        .on(SIGNER_READYZ, Ok(Reply::http(200, "ready")))
        .on(SIGNER_METRICS, Ok(Reply::http(200, METRICS_ORCH)));
    let e = adapter()
        .inventory(&mut Ctx::read_only(&mut t, NOW), MarketSide::Demand)
        .unwrap_err();
    assert_eq!(e.code(), "provider_answer_unrecognized");
}

// ---- quotes ------------------------------------------------------------------

#[test]
fn supply_quotes_are_other_orchestrators_hourly_prices() {
    let mut a = adapter();
    a.config.fx = Some(eth(NOW));
    let mut t = ScriptedTransport::new().on(PEER_DISCOVERY, Ok(Reply::http(200, PEERS)));
    let quotes = a
        .quote(
            &mut Ctx::read_only(&mut t, NOW),
            &request(MarketSide::Supply),
        )
        .unwrap();
    // Our own runner, the fixed-price runner and the malformed record are left out.
    assert_eq!(quotes.len(), 2);
    let q = &quotes[0];
    assert_eq!(q.external_id, "https://orch-a.example.com:8935/apps/a1/app");
    assert_eq!(q.side, MarketSide::Supply);
    assert_eq!(q.price_per_hour, 1_800_000);
    assert_eq!(q.observed_at, utc(2026, 12, 23, 19, 57) + 30);
    assert_eq!(q.expires_at, NOW + 300);
    assert_eq!(q.billing_increment_secs, 1);
    assert_eq!(q.asset, "ETH");
    assert!(q.raw_price.contains("166666666666 wei/seconds"));
    assert!(q.summary.contains("H100"));
    // No price_usd: 50 gwei per second at 3000 USD per ETH is 0.54 USD per hour.
    assert_eq!(
        quotes[1].external_id,
        "https://orch-c.example.com:8935/apps/c1/app"
    );
    assert_eq!(quotes[1].price_per_hour, 540_000);
    assert_eq!(t.calls.len(), 1);
    assert_eq!(t.calls[0].signature(), PEER_DISCOVERY);
    assert_clean(&t);

    let mut big = request(MarketSide::Supply);
    big.min_vram_mib = 24_000;
    let mut t = ScriptedTransport::new().on(PEER_DISCOVERY, Ok(Reply::http(200, PEERS)));
    let quotes = a.quote(&mut Ctx::read_only(&mut t, NOW), &big).unwrap();
    assert_eq!(quotes.len(), 1);
    assert!(quotes[0].summary.contains("H100"));

    big.gpus = 2;
    let mut t = ScriptedTransport::new().on(PEER_DISCOVERY, Ok(Reply::http(200, PEERS)));
    assert!(
        a.quote(&mut Ctx::read_only(&mut t, NOW), &big)
            .unwrap()
            .is_empty()
    );
}

#[test]
fn a_wei_price_needs_a_fresh_eth_rate() {
    let mut t = ScriptedTransport::new().on(PEER_DISCOVERY, Ok(Reply::http(200, PEERS)));
    let e = adapter()
        .quote(
            &mut Ctx::read_only(&mut t, NOW),
            &request(MarketSide::Supply),
        )
        .unwrap_err();
    assert_eq!(e.code(), "unsafe_request");
    assert!(e.to_string().contains("no ETH conversion rate"));

    let mut a = adapter();
    a.config.fx = Some(Fx {
        usd_micros_per_unit: 3_000_000_000,
        observed_at: NOW - 601,
    });
    let mut t = ScriptedTransport::new().on(PEER_DISCOVERY, Ok(Reply::http(200, PEERS)));
    let e = a
        .quote(
            &mut Ctx::read_only(&mut t, NOW),
            &request(MarketSide::Supply),
        )
        .unwrap_err();
    assert!(e.to_string().contains("stale"));
}

#[test]
fn demand_quotes_come_from_our_own_signer() {
    let mut a = adapter();
    a.config.demand_app = Some("sdxl".to_string());
    a.config.signer_credential = Some("livepeer_signer".to_string());
    let mut t = ScriptedTransport::new().on(SIGNER_DISCOVERY, Ok(Reply::http(200, SIGNER_PRICED)));
    let quotes = a
        .quote(
            &mut Ctx::read_only(&mut t, NOW),
            &request(MarketSide::Demand),
        )
        .unwrap();
    // The full runner (no capacity available) and our own orchestrator are left out,
    // so no ETH rate was needed.
    assert_eq!(quotes.len(), 1);
    assert_eq!(quotes[0].side, MarketSide::Demand);
    assert_eq!(quotes[0].price_per_hour, 1_800_000);
    assert_eq!(t.calls.len(), 1);
    assert_eq!(
        t.calls[0].signature(),
        "GET http://127.0.0.1:8937/discover-orchestrators?app=sdxl"
    );
    assert_eq!(t.calls[0].credential.as_deref(), Some("livepeer_signer"));
    assert_clean(&t);

    // The documented sample carries no price: nothing can be quoted from it.
    let mut t = ScriptedTransport::new().on(SIGNER_DISCOVERY, Ok(Reply::http(200, SIGNER_DOC)));
    let mut plain = adapter();
    let mut any = request(MarketSide::Demand);
    any.gpus = 0;
    assert!(
        plain
            .quote(&mut Ctx::read_only(&mut t, NOW), &any)
            .unwrap()
            .is_empty()
    );
    assert_eq!(t.calls[0].signature(), SIGNER_DISCOVERY);
    assert_eq!(t.calls[0].credential, None);

    // No usable cache on the signer.
    let mut t = ScriptedTransport::new().on(SIGNER_DISCOVERY, Ok(Reply::http(503, "")));
    let e = plain
        .quote(&mut Ctx::read_only(&mut t, NOW), &any)
        .unwrap_err();
    assert_eq!(e.code(), "provider_refused");
}

#[test]
fn a_hostile_app_filter_never_reaches_the_signer() {
    for hostile in ["--help", "1; rm -rf /", "sdxl&orchestrator=0x0", ""] {
        let mut a = adapter();
        a.config.demand_app = Some(hostile.to_string());
        let mut t =
            ScriptedTransport::new().on(SIGNER_DISCOVERY, Ok(Reply::http(200, SIGNER_PRICED)));
        let e = a
            .quote(
                &mut Ctx::read_only(&mut t, NOW),
                &request(MarketSide::Demand),
            )
            .unwrap_err();
        assert_eq!(e.code(), "unsafe_request", "{hostile:?}");
        assert!(t.calls.is_empty());
    }
}

// ---- obligations -------------------------------------------------------------

#[test]
fn obligations_are_the_sessions_each_app_holds() {
    let mut t = healthy();
    let obs = adapter()
        .obligations(&mut Ctx::read_only(&mut t, NOW), MarketSide::Supply)
        .unwrap();
    assert_eq!(obs.len(), 2);
    assert_eq!(obs[0].reference, "sdxl-1");
    assert_eq!(obs[0].kind, ObligationKind::Session);
    assert_eq!(obs[0].external_id.as_deref(), Some("runner-1"));
    assert!(obs[0].binding);
    assert_eq!(obs[0].owner_op, None);
    assert!(obs[0].detail.contains("2 active and 1 pending"));
    // A reservation still waiting for payment is reported but binds nobody yet.
    assert_eq!(obs[1].reference, "upscale-1");
    assert!(!obs[1].binding);
    assert_eq!(t.calls[0].signature(), ORCH_METRICS);
    assert_clean(&t);

    let odd = METRICS_ORCH.replace("state=\"pending\"", "state=\"zombie\"");
    let mut t = ScriptedTransport::new().on(ORCH_METRICS, Ok(Reply::http(200, &odd)));
    let e = adapter()
        .obligations(&mut Ctx::read_only(&mut t, NOW), MarketSide::Supply)
        .unwrap_err();
    assert_eq!(e.code(), "provider_answer_unrecognized");

    let mut t = ScriptedTransport::new();
    let e = adapter()
        .obligations(&mut Ctx::read_only(&mut t, NOW), MarketSide::Demand)
        .unwrap_err();
    assert!(unsupported(&e).contains("no documented endpoint"));
    assert!(t.calls.is_empty());
}

// ---- everything that would write is refused, with the reason ------------------

#[test]
fn every_write_is_unsupported_and_nothing_reaches_the_transport() {
    for write_enabled in [false, true] {
        for side in [MarketSide::Supply, MarketSide::Demand] {
            for external_id in [None, Some("sdxl-1"), Some("--help"), Some("1; rm -rf /")] {
                let mut t = healthy();
                let mut a = adapter();
                a.config.fx = Some(eth(NOW));
                let i = intent(side, external_id);
                let reference = external_id.unwrap_or("sdxl-1");
                let mut cx = Ctx {
                    transport: &mut t,
                    now: NOW,
                    write_enabled,
                };

                let e = a.publish(&mut cx, &i).unwrap_err();
                let why = unsupported(&e);
                assert!(if side == MarketSide::Supply {
                    why.contains("heartbeat")
                } else {
                    why.contains("Livepeer-Payer-Address")
                });
                unsupported(&a.amend(&mut cx, reference, &i).unwrap_err());
                let e = a.withdraw(&mut cx, side, reference, "op-2").unwrap_err();
                if side == MarketSide::Supply {
                    assert!(unsupported(&e).contains("unregister ends the runner's sessions"));
                }
                let e = a.drain(&mut cx, side, "op-3").unwrap_err();
                if side == MarketSide::Supply {
                    assert!(unsupported(&e).contains("DrainTimeout"));
                }
                unsupported(&a.plan(&i).unwrap_err());
                let e = a.receipts(&mut cx, side, 0).unwrap_err();
                if side == MarketSide::Supply {
                    assert!(unsupported(&e).contains("redemptions"));
                }
                unsupported(&a.reconcile(&mut cx, side, "op-1").unwrap_err());
                assert!(t.calls.is_empty(), "a refused operation made a call");
            }
        }
    }
}

#[test]
fn an_unbounded_intent_gets_the_same_refusal() {
    let mut t = healthy();
    let mut i = intent(MarketSide::Supply, Some("sdxl-1"));
    i.end_at = 0;
    let e = adapter()
        .publish(
            &mut Ctx {
                transport: &mut t,
                now: NOW,
                write_enabled: true,
            },
            &i,
        )
        .unwrap_err();
    unsupported(&e);
    assert!(t.calls.is_empty());
}

#[test]
fn reads_never_write_and_never_fund_or_stake() {
    let mut t = healthy()
        .on(PEER_DISCOVERY, Ok(Reply::http(200, PEERS)))
        .on(SIGNER_DISCOVERY, Ok(Reply::http(200, SIGNER_PRICED)))
        .on(SIGNER_READYZ, Ok(Reply::http(200, "ready")))
        .on(SIGNER_METRICS, Ok(Reply::http(200, METRICS_SIGNER)));
    let mut a = adapter();
    a.config.fx = Some(eth(NOW));
    let mut cx = Ctx {
        transport: &mut t,
        now: NOW,
        write_enabled: true,
    };
    a.probe(&mut cx).unwrap();
    a.health(&mut cx).unwrap();
    a.inventory(&mut cx, MarketSide::Supply).unwrap();
    a.inventory(&mut cx, MarketSide::Demand).unwrap();
    a.quote(&mut cx, &request(MarketSide::Supply)).unwrap();
    a.quote(&mut cx, &request(MarketSide::Demand)).unwrap();
    a.obligations(&mut cx, MarketSide::Supply).unwrap();
    assert!(t.writes().is_empty());
    assert_clean(&t);
    for call in &t.calls {
        let sig = call.signature();
        for forbidden in [
            "ticketbroker",
            "stake",
            "bond",
            "--submit",
            "unregister",
            "heartbeat",
        ] {
            assert!(!sig.contains(forbidden), "{sig}");
        }
    }
}
