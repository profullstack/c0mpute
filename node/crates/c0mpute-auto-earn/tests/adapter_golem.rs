//! Contract tests for the Golem adapter (yagna v0.18.2, golemsp).
//!
//! Every reply comes from `tests/fixtures/golem/`, which is derived from the
//! documentation: nothing here was recorded from a live account.

use c0mpute_auto_earn::adapter::{
    AdapterError, Call, CallKind, Ctx, Enrollment, ExternalReceiptKind, Intent, MarketAdapter,
    MarketSide, ObligationKind, OpStatus, Operation, QuoteRequest, Reply, ScriptedTransport,
    TransportError,
};
use c0mpute_auto_earn::adapters::golem::{Adapter, Config, SETTINGS_REFERENCE};
use c0mpute_auto_earn::adapters::util::Fx;
use c0mpute_auto_earn::tz::utc;
use c0mpute_auto_earn::venue::Venue;

const STATUS_DOC: &str = include_str!("fixtures/golem/status_doc.txt");
const STATUS_MAINTENANCE: &str = include_str!("fixtures/golem/status_doc_maintenance.txt");
const SETTINGS_DOC: &str = include_str!("fixtures/golem/settings_show_doc.txt");
const SETTINGS_VM: &str = include_str!("fixtures/golem/settings_show_vm.txt");
const ACCOUNTS_JSON: &str = include_str!("fixtures/golem/provider_accounts.json");
const INVOICES_JSON: &str = include_str!("fixtures/golem/invoices.json");
const PAYMENTS_JSON: &str = include_str!("fixtures/golem/payments.json");
const AGREEMENTS_JSON: &str = include_str!("fixtures/golem/agreements.json");

/// 2026-12-23 20:00 UTC.
const NOW: i64 = 1_798_056_000;
const WALLET: &str = "0x2a14f8ae0272bd4c38ed1b40c66e88ed719dab69";

const STATUS: &str = "exec golemsp status";
const SHOW: &str = "exec golemsp settings show";
const SET: &str = "exec golemsp settings set";
const AGREEMENTS: &str = "GET http://127.0.0.1:7465/market-api/v1/agreements?state=Approved";
const ACCOUNTS: &str = "GET http://127.0.0.1:7465/payment-api/v1/providerAccounts";
const INVOICES: &str = "GET http://127.0.0.1:7465/payment-api/v1/invoices";
const PAYMENTS: &str = "GET http://127.0.0.1:7465/payment-api/v1/payments";

/// 0.25 USD per GLM, observed a minute ago.
fn glm() -> Fx {
    Fx {
        usd_micros_per_unit: 250_000,
        observed_at: NOW - 60,
    }
}

fn adapter() -> Adapter {
    Adapter::new(Config {
        fx: Some(glm()),
        ..Config::default()
    })
}

/// The documented status box, at the pinned version.
fn status_ok() -> String {
    STATUS_DOC.replace("0.17.9", "0.18.2")
}

fn intent(external_id: Option<&str>) -> Intent {
    Intent {
        side: MarketSide::Supply,
        op_id: "op-1".to_string(),
        resource_id: "cpu-0".to_string(),
        external_id: external_id.map(str::to_string),
        // 0.10 USD an hour is 0.4 GLM an hour at 0.25 USD per GLM.
        ask_per_hour: Some(100_000),
        end_at: NOW + 6 * 3600,
        max_total: 0,
        workload: None,
    }
}

fn live(t: &mut ScriptedTransport) -> Ctx<'_> {
    Ctx {
        transport: t,
        now: NOW,
        write_enabled: true,
    }
}

fn argv(call: &Call) -> Vec<&str> {
    match &call.kind {
        CallKind::Exec { program, args } => {
            assert_eq!(program, "golemsp");
            args.iter().map(String::as_str).collect()
        }
        other => panic!("expected an exec, got {other:?}"),
    }
}

/// What must hold for every call any test lets through: an argv never carries
/// a shell string, only `settings set` writes, and a credential is a name.
fn assert_clean(t: &ScriptedTransport) {
    for call in &t.calls {
        assert_eq!(call.venue, Venue::Golem);
        match &call.kind {
            CallKind::Exec { program, args } => {
                assert_eq!(program, "golemsp");
                for a in args {
                    assert!(
                        !a.is_empty()
                            && !a
                                .contains(|c: char| c.is_whitespace()
                                    || ";|&$`<>(){}*?!'\"\\".contains(c)),
                        "shell text in argv: {a:?}"
                    );
                }
                let words: Vec<&str> = args.iter().map(String::as_str).collect();
                assert_eq!(
                    call.write,
                    words.starts_with(&["settings", "set"]),
                    "{}",
                    call.signature()
                );
                assert!(
                    !words.contains(&"stop") && !words.contains(&"run"),
                    "the adapter must not stop or start the provider"
                );
                assert_eq!(call.credential, None);
            }
            CallKind::Http { method, url, body } => {
                assert_eq!(method, "GET");
                assert!(body.is_none() && !call.write);
                assert!(url.starts_with("http://127.0.0.1:7465/"));
                assert_eq!(
                    call.credential.as_deref(),
                    Some("golem_app_key"),
                    "a credential must be a store name, never a value"
                );
            }
        }
        if call.write {
            assert_eq!(call.op_id.as_deref(), Some("op-1"));
        }
    }
}

fn unsupported(e: &AdapterError) -> &str {
    match e {
        AdapterError::Unsupported {
            venue: Venue::Golem,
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
fn capabilities_supply_only_and_writes_wait_for_a_canary() {
    let m = adapter().capabilities(false);
    assert_eq!(m.venue, Venue::Golem);
    assert_eq!(m.pinned, "yagna v0.18.2");
    assert_eq!(m.entries.len(), 26);
    assert!(!m.any_live() && !m.verified);
    for e in &m.entries {
        assert!(!e.reason.is_empty());
        assert_ne!(
            e.reason, "not implemented",
            "{:?} {:?} has no stated reason",
            e.side, e.operation
        );
    }
    let status = |side, op| m.status(side, op).map(|e| e.status);
    for op in [
        Operation::Probe,
        Operation::Capabilities,
        Operation::Health,
        Operation::Inventory,
        Operation::Plan,
        Operation::Obligations,
        Operation::Receipts,
        Operation::Reconcile,
    ] {
        assert_eq!(
            status(MarketSide::Supply, op),
            Some(OpStatus::ObserveOnly),
            "{op:?}"
        );
    }
    for op in [Operation::Publish, Operation::Amend] {
        let e = m.status(MarketSide::Supply, op).unwrap();
        assert_eq!(e.status, OpStatus::Disabled);
        assert!(e.reason.contains("golemsp settings set"));
        assert!(
            e.reason
                .contains("disabled until a canary qualifies this market")
        );
    }
    for (op, why) in [
        (Operation::Quote, "Golem Network Stats"),
        (Operation::Withdraw, "without stopping the provider"),
        (Operation::Drain, "drain"),
    ] {
        let e = m.status(MarketSide::Supply, op).unwrap();
        assert_eq!(e.status, OpStatus::Blocked, "{op:?}");
        assert!(e.reason.contains(why), "{op:?}: {}", e.reason);
    }
    // The demand side is blocked entirely.
    for op in Operation::ALL {
        let e = m.status(MarketSide::Demand, op).unwrap();
        assert_eq!(e.status, OpStatus::Blocked, "{op:?}");
        assert!(e.reason.contains("not an enforced spending cap"));
        assert!(e.reason.contains("User Interaction Guidelines"));
    }

    let q = adapter().capabilities(true);
    let live: Vec<Operation> = q
        .entries
        .iter()
        .filter(|e| e.status == OpStatus::Live)
        .map(|e| e.operation)
        .collect();
    assert_eq!(live, [Operation::Publish, Operation::Amend]);
    assert!(
        q.entries
            .iter()
            .filter(|e| e.status == OpStatus::Live)
            .all(|e| e.side == MarketSide::Supply)
    );
}

// ---- probe and health --------------------------------------------------------

#[test]
fn probe_is_eligible_when_running_valid_and_on_mainnet() {
    let mut t = ScriptedTransport::new().on(STATUS, Ok(Reply::ok(&status_ok())));
    let p = adapter().probe(&mut Ctx::read_only(&mut t, NOW)).unwrap();
    assert!(p.installed);
    assert_eq!(p.version.as_deref(), Some("0.18.2"));
    assert!(p.version_supported);
    assert_eq!(p.enrollment, Enrollment::Approved);
    assert_eq!(p.account.as_deref(), Some(WALLET));
    assert!(p.blockers.is_empty(), "{:?}", p.blockers);
    assert!(p.eligible);
    assert!(p.notes.iter().any(|n| n.contains("/dev/kvm")));
    assert!(p.notes.iter().any(|n| n == "payment network: mainnet"));
    assert_eq!(t.calls.len(), 1);
    assert_eq!(argv(&t.calls[0]), ["status"]);
    assert_clean(&t);
}

#[test]
fn probe_names_each_blocker() {
    let probe = |body: &str| {
        let mut t = ScriptedTransport::new().on(STATUS, Ok(Reply::ok(body)));
        adapter().probe(&mut Ctx::read_only(&mut t, NOW)).unwrap()
    };
    let has = |p: &c0mpute_auto_earn::adapter::Probe, needle: &str| {
        p.blockers.iter().any(|b| b.contains(needle))
    };

    // The documented sample itself is an older release.
    let p = probe(STATUS_DOC);
    assert_eq!(p.version.as_deref(), Some("0.17.9"));
    assert!(!p.version_supported && !p.eligible);
    assert!(has(&p, "0.17.9"), "{:?}", p.blockers);
    assert_eq!(p.blockers.len(), 1);

    let p = probe(&status_ok().replace("mainnet", "testnet"));
    assert!(!p.eligible && has(&p, "testnet"), "{:?}", p.blockers);

    let p = probe(&status_ok().replace("VM         valid", "VM         invalid"));
    assert!(!p.eligible && has(&p, "VM invalid"), "{:?}", p.blockers);

    let p = probe(&status_ok().replace("Driver     Ok", "Driver     Error"));
    assert!(!p.eligible && has(&p, "Driver Error"), "{:?}", p.blockers);

    let p = probe(&status_ok().replace("Service    is running", "Service    is not running"));
    assert!(
        !p.eligible && has(&p, "Service is not running"),
        "{:?}",
        p.blockers
    );
    assert_ne!(p.enrollment, Enrollment::Approved);

    // The older three-column layout parses too; it has no Driver line, which blocks.
    let p = probe(STATUS_MAINTENANCE);
    assert_eq!(p.version.as_deref(), Some("0.13.1-rc3"));
    assert_eq!(
        p.account.as_deref(),
        Some("0x9f5b6832e221585266836271a5023b6745aa9409")
    );
    assert!(
        !p.eligible && has(&p, "no Driver line") && has(&p, "0.13.1-rc3"),
        "{:?}",
        p.blockers
    );

    // Text that is not the documented box proves nothing.
    let p = probe("everything is fine\n");
    assert!(!p.eligible);
    assert!(
        has(&p, "no Version")
            && has(&p, "no Service line")
            && has(&p, "no payment network")
            && has(&p, "no wallet")
    );

    let mut t = ScriptedTransport::new().on(
        STATUS,
        Err(TransportError::NotInstalled {
            program: "golemsp".to_string(),
        }),
    );
    let p = adapter().probe(&mut Ctx::read_only(&mut t, NOW)).unwrap();
    assert!(!p.installed && !p.eligible);
    assert_eq!(p.blockers, ["golemsp is not installed"]);

    let mut t = ScriptedTransport::new().on(
        STATUS,
        Ok(Reply {
            status: 1,
            body: String::new(),
        }),
    );
    let p = adapter().probe(&mut Ctx::read_only(&mut t, NOW)).unwrap();
    assert!(p.installed && !p.eligible && has(&p, "exited with 1"));

    let mut t = ScriptedTransport::new().on(STATUS, Err(TransportError::Timeout));
    assert!(
        adapter()
            .probe(&mut Ctx::read_only(&mut t, NOW))
            .unwrap_err()
            .is_uncertain()
    );
}

#[test]
fn health_follows_the_documented_healthy_values() {
    let mut t = ScriptedTransport::new().on(STATUS, Ok(Reply::ok(&status_ok())));
    assert!(
        adapter()
            .health(&mut Ctx::read_only(&mut t, NOW))
            .unwrap()
            .ok
    );
    assert_clean(&t);

    let mut t = ScriptedTransport::new().on(
        STATUS,
        Ok(Reply::ok(
            &status_ok().replace("VM         valid", "VM         invalid"),
        )),
    );
    let h = adapter().health(&mut Ctx::read_only(&mut t, NOW)).unwrap();
    assert!(!h.ok && h.detail.contains("VM invalid"));
}

// ---- inventory ---------------------------------------------------------------

#[test]
fn inventory_is_the_node_and_its_price() {
    let mut t = ScriptedTransport::new()
        .on(SHOW, Ok(Reply::ok(SETTINGS_VM)))
        .on(STATUS, Ok(Reply::ok(&status_ok())));
    let items = adapter()
        .inventory(&mut Ctx::read_only(&mut t, NOW), MarketSide::Supply)
        .unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].external_id, "future-argument");
    assert!(items[0].listed && !items[0].occupied);
    // 0.4 GLM an hour at 0.25 USD per GLM.
    assert_eq!(items[0].ask_per_hour, Some(100_000));
    assert!(items[0].detail.contains("cores 3"));
    assert_clean(&t);

    // The documented sample has the wasmtime preset only: no vm price to report.
    let mut t = ScriptedTransport::new()
        .on(SHOW, Ok(Reply::ok(SETTINGS_DOC)))
        .on(STATUS, Ok(Reply::ok(&status_ok())));
    let items = adapter()
        .inventory(&mut Ctx::read_only(&mut t, NOW), MarketSide::Supply)
        .unwrap();
    assert_eq!(items[0].ask_per_hour, None);
    assert!(
        items[0].detail.contains(
            "wasmtime: 0.025000000000000001 GLM per cpu hour, 0.005 GLM per hour, 0 GLM for start"
        ),
        "{}",
        items[0].detail
    );
    assert!(items[0].detail.contains("memory 42.87843778729439 GiB"));

    // Without a GLM rate the price stays in GLM.
    let mut plain = Adapter::new(Config::default());
    let mut t = ScriptedTransport::new()
        .on(SHOW, Ok(Reply::ok(SETTINGS_VM)))
        .on(STATUS, Ok(Reply::ok(&status_ok())));
    assert_eq!(
        plain
            .inventory(&mut Ctx::read_only(&mut t, NOW), MarketSide::Supply)
            .unwrap()[0]
            .ask_per_hour,
        None
    );

    let mut t = ScriptedTransport::new().on(SHOW, Ok(Reply::ok("Error: something else\n")));
    let e = adapter()
        .inventory(&mut Ctx::read_only(&mut t, NOW), MarketSide::Supply)
        .unwrap_err();
    assert_eq!(e.code(), "provider_answer_unrecognized");
}

// ---- publish and amend -------------------------------------------------------

#[test]
fn a_write_is_refused_while_writes_are_disabled() {
    let mut t = ScriptedTransport::new()
        .on(SET, Ok(Reply::ok("")))
        .on(SHOW, Ok(Reply::ok(SETTINGS_VM)));
    let mut a = adapter();
    let e = a
        .publish(&mut Ctx::read_only(&mut t, NOW), &intent(None))
        .unwrap_err();
    assert_eq!(e.code(), "write_disabled");
    assert_eq!(
        e,
        AdapterError::WriteDisabled {
            venue: Venue::Golem,
            operation: Operation::Publish
        }
    );
    let e = a
        .amend(
            &mut Ctx::read_only(&mut t, NOW),
            SETTINGS_REFERENCE,
            &intent(None),
        )
        .unwrap_err();
    assert_eq!(
        e,
        AdapterError::WriteDisabled {
            venue: Venue::Golem,
            operation: Operation::Amend
        }
    );
    assert!(t.calls.is_empty());
}

#[test]
fn publish_sets_the_price_and_reads_it_back() {
    let mut t = ScriptedTransport::new()
        .on(SET, Ok(Reply::ok("")))
        .on(SHOW, Ok(Reply::ok(SETTINGS_VM)));
    let p = adapter()
        .publish(&mut live(&mut t), &intent(Some("future-argument")))
        .unwrap();
    assert_eq!(p.reference, SETTINGS_REFERENCE);
    assert!(p.verified);
    assert_eq!(p.ask_per_hour, Some(100_000));
    assert!(p.note.contains("takes effect at the next provider restart"));
    assert!(
        p.note
            .contains("does not restart the provider because no documented graceful drain exists")
    );
    assert!(p.note.contains("0.4 GLM per hour"));

    assert_eq!(t.calls.len(), 2);
    assert_eq!(
        argv(&t.calls[0]),
        [
            "settings",
            "set",
            "--starting-fee",
            "0",
            "--env-per-hour",
            "0.4",
            "--cpu-per-hour",
            "0"
        ]
    );
    assert!(t.calls[0].write);
    assert_eq!(t.calls[0].op_id.as_deref(), Some("op-1"));
    assert_eq!(argv(&t.calls[1]), ["settings", "show"]);
    assert!(!t.calls[1].write);
    assert_eq!(t.writes().len(), 1);
    assert_clean(&t);
}

#[test]
fn the_price_is_rounded_up_never_down() {
    let mut a = adapter();
    a.config.fx = Some(Fx {
        usd_micros_per_unit: 300_000,
        observed_at: NOW,
    });
    let mut t = ScriptedTransport::new()
        .on(SET, Ok(Reply::ok("")))
        .on(SHOW, Ok(Reply::ok(SETTINGS_VM)));
    let p = a.publish(&mut live(&mut t), &intent(None)).unwrap();
    assert_eq!(argv(&t.calls[0])[5], "0.333334");
    assert!(p.ask_per_hour.unwrap() >= 100_000);
    // The fixture shows 0.4 GLM, not what was just sent.
    assert!(!p.verified);
}

#[test]
fn the_read_back_decides_verified() {
    // A different price on read-back, or no vm preset at all.
    for seen in [
        SETTINGS_VM.replace("0.400000000000000022", "0.100000000000000000"),
        SETTINGS_DOC.to_string(),
    ] {
        let mut t = ScriptedTransport::new()
            .on(SET, Ok(Reply::ok("")))
            .on(SHOW, Ok(Reply::ok(&seen)));
        let p = adapter().publish(&mut live(&mut t), &intent(None)).unwrap();
        assert!(!p.verified);
        assert!(p.note.contains("not confirmed"));
        assert_eq!(t.calls.len(), 2);
    }
    // The read-back cannot be made, answers in another shape, or times out: sent, not verified.
    let cases: [Option<Result<Reply, TransportError>>; 4] = [
        None,
        Some(Ok(Reply::ok("garbage"))),
        Some(Ok(Reply {
            status: 1,
            body: String::new(),
        })),
        Some(Err(TransportError::Timeout)),
    ];
    for case in cases {
        let mut t = ScriptedTransport::new().on(SET, Ok(Reply::ok("")));
        if let Some(reply) = case {
            t = t.on(SHOW, reply);
        }
        let p = adapter().publish(&mut live(&mut t), &intent(None)).unwrap();
        assert!(!p.verified);
        assert_eq!(t.writes().len(), 1, "the write is never repeated");
        assert_clean(&t);
    }
}

#[test]
fn a_timeout_on_the_write_propagates_as_uncertain() {
    let mut t = ScriptedTransport::new()
        .on(SET, Err(TransportError::Timeout))
        .on(SHOW, Ok(Reply::ok(SETTINGS_VM)));
    let e = adapter()
        .publish(&mut live(&mut t), &intent(None))
        .unwrap_err();
    assert!(e.is_uncertain());
    assert_eq!(e.code(), "provider_timeout");
    // One attempt: no retry and no read-back inside the adapter.
    assert_eq!(t.calls.len(), 1);

    let mut t = ScriptedTransport::new().on(
        SET,
        Ok(Reply {
            status: 2,
            body: "error: invalid value".to_string(),
        }),
    );
    let e = adapter()
        .publish(&mut live(&mut t), &intent(None))
        .unwrap_err();
    assert_eq!(e.code(), "provider_refused");
    assert_eq!(t.calls.len(), 1);
}

#[test]
fn hostile_ids_are_refused_before_any_call() {
    for hostile in ["--help", "1; rm -rf /", "", "$(reboot)"] {
        let mut t = ScriptedTransport::new()
            .on(SET, Ok(Reply::ok("")))
            .on(SHOW, Ok(Reply::ok(SETTINGS_VM)));
        let mut a = adapter();
        let e = a
            .publish(&mut live(&mut t), &intent(Some(hostile)))
            .unwrap_err();
        assert_eq!(e.code(), "unsafe_request", "{hostile:?}");
        let e = a
            .amend(
                &mut live(&mut t),
                SETTINGS_REFERENCE,
                &intent(Some(hostile)),
            )
            .unwrap_err();
        assert_eq!(e.code(), "unsafe_request", "{hostile:?}");
        // A reference that is not the adapter's own is refused as well.
        let e = a
            .amend(&mut live(&mut t), hostile, &intent(None))
            .unwrap_err();
        assert_eq!(e.code(), "unsafe_request", "{hostile:?}");
        assert_eq!(
            a.plan(&intent(Some(hostile))).unwrap_err().code(),
            "unsafe_request"
        );
        let mut bad_op = intent(None);
        bad_op.op_id = hostile.to_string();
        assert_eq!(
            a.publish(&mut live(&mut t), &bad_op).unwrap_err().code(),
            "unsafe_request"
        );
        assert!(t.calls.is_empty());
    }
}

#[test]
fn a_token_price_needs_a_fresh_rate() {
    let mut t = ScriptedTransport::new()
        .on(SET, Ok(Reply::ok("")))
        .on(SHOW, Ok(Reply::ok(SETTINGS_VM)));
    let mut a = Adapter::new(Config::default());
    let e = a.publish(&mut live(&mut t), &intent(None)).unwrap_err();
    assert_eq!(e.code(), "unsafe_request");
    assert!(e.to_string().contains("no GLM conversion rate"));
    assert_eq!(a.plan(&intent(None)).unwrap_err().code(), "unsafe_request");

    a.config.fx = Some(Fx {
        usd_micros_per_unit: 250_000,
        observed_at: NOW - 601,
    });
    let e = a.publish(&mut live(&mut t), &intent(None)).unwrap_err();
    assert!(e.to_string().contains("stale"));
    let e = a
        .amend(&mut live(&mut t), SETTINGS_REFERENCE, &intent(None))
        .unwrap_err();
    assert!(e.to_string().contains("stale"));

    a.config.fx = Some(Fx {
        usd_micros_per_unit: 0,
        observed_at: NOW,
    });
    assert_eq!(
        a.publish(&mut live(&mut t), &intent(None))
            .unwrap_err()
            .code(),
        "unsafe_request"
    );
    assert!(t.calls.is_empty());
}

#[test]
fn an_unbounded_or_priceless_intent_is_refused() {
    let mut t = ScriptedTransport::new()
        .on(SET, Ok(Reply::ok("")))
        .on(SHOW, Ok(Reply::ok(SETTINGS_VM)));
    let mut a = adapter();
    for end_at in [0, NOW, NOW + 25 * 3600] {
        let mut i = intent(None);
        i.end_at = end_at;
        assert_eq!(
            a.publish(&mut live(&mut t), &i).unwrap_err().code(),
            "unsafe_request",
            "{end_at}"
        );
        assert_eq!(
            a.amend(&mut live(&mut t), SETTINGS_REFERENCE, &i)
                .unwrap_err()
                .code(),
            "unsafe_request"
        );
    }
    let mut i = intent(None);
    i.ask_per_hour = None;
    assert_eq!(
        a.publish(&mut live(&mut t), &i).unwrap_err().code(),
        "unsafe_request"
    );
    assert!(t.calls.is_empty());
}

#[test]
fn amend_is_the_same_write_and_plan_lists_it() {
    let mut t = ScriptedTransport::new()
        .on(SET, Ok(Reply::ok("")))
        .on(SHOW, Ok(Reply::ok(SETTINGS_VM)));
    let mut a = adapter();
    let p = a
        .amend(&mut live(&mut t), SETTINGS_REFERENCE, &intent(None))
        .unwrap();
    assert!(p.verified);
    assert!(p.note.contains("new agreements only"));
    assert_eq!(
        argv(&t.calls[0]),
        [
            "settings",
            "set",
            "--starting-fee",
            "0",
            "--env-per-hour",
            "0.4",
            "--cpu-per-hour",
            "0"
        ]
    );
    assert_clean(&t);

    let planned = a.plan(&intent(None)).unwrap();
    assert_eq!(planned.len(), 2);
    assert_eq!(planned[0], t.calls[0]);
    assert_eq!(planned[1], t.calls[1]);
    assert!(planned[0].write && !planned[1].write);
}

// ---- what Golem cannot do ----------------------------------------------------

#[test]
fn withdraw_drain_quote_and_the_whole_demand_side_are_unsupported() {
    let mut t = ScriptedTransport::new()
        .on(SET, Ok(Reply::ok("")))
        .on(SHOW, Ok(Reply::ok(SETTINGS_VM)))
        .on(STATUS, Ok(Reply::ok(&status_ok())));
    let mut a = adapter();
    let req = |side| QuoteRequest {
        side,
        gpus: 0,
        min_vram_mib: 0,
        cpu_cores: 2,
        ram_mib: 2048,
        disk_gb: 10,
        hours: 1,
    };
    for write_enabled in [false, true] {
        let mut cx = Ctx {
            transport: &mut t,
            now: NOW,
            write_enabled,
        };
        assert!(
            unsupported(
                &a.withdraw(&mut cx, MarketSide::Supply, SETTINGS_REFERENCE, "op-1")
                    .unwrap_err()
            )
            .contains("without stopping the provider")
        );
        assert!(
            unsupported(
                &a.withdraw(&mut cx, MarketSide::Supply, "--help", "op-1")
                    .unwrap_err()
            )
            .contains("golemsp stop")
        );
        assert!(
            unsupported(&a.drain(&mut cx, MarketSide::Supply, "op-1").unwrap_err())
                .contains("drain")
        );
        assert!(
            unsupported(&a.quote(&mut cx, &req(MarketSide::Supply)).unwrap_err())
                .contains("Golem Network Stats")
        );

        let mut buy = intent(None);
        buy.side = MarketSide::Demand;
        buy.max_total = 1_000_000;
        let cap = "not an enforced spending cap";
        assert!(unsupported(&a.publish(&mut cx, &buy).unwrap_err()).contains(cap));
        assert!(unsupported(&a.amend(&mut cx, "anything", &buy).unwrap_err()).contains(cap));
        assert!(unsupported(&a.plan(&buy).unwrap_err()).contains(cap));
        assert!(
            unsupported(
                &a.withdraw(&mut cx, MarketSide::Demand, "x", "op-1")
                    .unwrap_err()
            )
            .contains(cap)
        );
        assert!(
            unsupported(&a.drain(&mut cx, MarketSide::Demand, "op-1").unwrap_err()).contains(cap)
        );
        assert!(
            unsupported(&a.quote(&mut cx, &req(MarketSide::Demand)).unwrap_err()).contains(cap)
        );
        assert!(unsupported(&a.inventory(&mut cx, MarketSide::Demand).unwrap_err()).contains(cap));
        assert!(
            unsupported(&a.obligations(&mut cx, MarketSide::Demand).unwrap_err()).contains(cap)
        );
        assert!(
            unsupported(&a.receipts(&mut cx, MarketSide::Demand, 0).unwrap_err()).contains(cap)
        );
        assert!(
            unsupported(
                &a.reconcile(&mut cx, MarketSide::Demand, "op-1")
                    .unwrap_err()
            )
            .contains(cap)
        );
    }
    assert!(t.calls.is_empty());
}

// ---- obligations, receipts, reconcile ----------------------------------------

#[test]
fn obligations_are_the_approved_agreements() {
    let mut t = ScriptedTransport::new()
        .on(AGREEMENTS, Ok(Reply::http(200, AGREEMENTS_JSON)))
        .on(SHOW, Ok(Reply::ok(SETTINGS_VM)));
    let obs = adapter()
        .obligations(&mut Ctx::read_only(&mut t, NOW), MarketSide::Supply)
        .unwrap();
    assert_eq!(obs.len(), 3);
    assert_eq!(obs[0].external_id.as_deref(), Some("cpu"));
    // The standing offer, so the broker recognizes what it published.
    assert_eq!(obs[2].kind, ObligationKind::Offer);
    assert_eq!(obs[2].reference, "golemsp-settings");
    assert!(!obs[2].binding);
    assert_eq!(obs[0].reference, "agr-bbbb");
    assert_eq!(obs[0].kind, ObligationKind::Agreement);
    assert!(obs[0].binding);
    assert_eq!(obs[0].started_at, Some(utc(2026, 12, 23, 19, 0) + 5));
    assert_eq!(obs[0].owner_op, None);
    // The schema's own field names are read as well.
    assert_eq!(obs[1].reference, "agr-eeee");
    assert_eq!(obs[1].started_at, Some(utc(2026, 12, 23, 19, 50) + 2));
    assert_eq!(t.calls.len(), 2);
    assert_eq!(t.calls[0].signature(), AGREEMENTS);
    assert_clean(&t);

    let mut t = ScriptedTransport::new().on(AGREEMENTS, Ok(Reply::http(401, "")));
    let e = adapter()
        .obligations(&mut Ctx::read_only(&mut t, NOW), MarketSide::Supply)
        .unwrap_err();
    assert_eq!(e.code(), "credentials_expired");

    let mut t = ScriptedTransport::new().on(
        AGREEMENTS,
        Ok(Reply::http(200, "[{\"role\": \"Provider\"}]")),
    );
    let e = adapter()
        .obligations(&mut Ctx::read_only(&mut t, NOW), MarketSide::Supply)
        .unwrap_err();
    assert_eq!(e.code(), "provider_answer_unrecognized");
}

fn receipts_transport() -> ScriptedTransport {
    ScriptedTransport::new()
        .on(ACCOUNTS, Ok(Reply::http(200, ACCOUNTS_JSON)))
        .on(INVOICES, Ok(Reply::http(200, INVOICES_JSON)))
        .on(PAYMENTS, Ok(Reply::http(200, PAYMENTS_JSON)))
}

#[test]
fn receipts_are_invoices_and_payments() {
    let mut t = receipts_transport();
    let since = NOW - 86_400;
    let r = adapter()
        .receipts(&mut Ctx::read_only(&mut t, NOW), MarketSide::Supply, since)
        .unwrap();
    assert_eq!(r.len(), 4);

    assert_eq!(r[0].id, "golem:invoice:inv-0001");
    assert_eq!(r[0].kind, ExternalReceiptKind::Earning);
    assert_eq!(r[0].reference, "agr-aaaa");
    assert_eq!(r[0].asset, "GLM");
    assert_eq!(r[0].amount_raw, "1.250000000000000000");
    assert_eq!(r[0].usd, Some(312_500));
    assert_eq!(r[0].converted_at, Some(NOW));
    assert_eq!(r[0].at, utc(2026, 12, 23, 18, 0));
    assert!(r[0].settled);

    // Accepted is not settled.
    assert_eq!(r[1].id, "golem:invoice:inv-0002");
    assert!(!r[1].settled);
    assert_eq!(r[1].usd, Some(100_000));
    assert_eq!(r[1].at, utc(2026, 12, 23, 19, 30));

    // A test token is never given a USD value.
    assert_eq!(r[2].id, "golem:invoice:inv-0003");
    assert_eq!(r[2].asset, "tGLM");
    assert_eq!(r[2].amount_raw, "7");
    assert_eq!(r[2].usd, None);
    assert!(!r[2].settled);

    // The cancelled invoice (inv-0004) is void; the payment settles earlier earnings.
    assert_eq!(r[3].id, "golem:payment:pay-0001");
    assert_eq!(r[3].kind, ExternalReceiptKind::Payout);
    assert_eq!(r[3].reference, "agr-aaaa");
    assert_eq!(r[3].payout_ref.as_deref(), Some("pay-0001"));
    assert!(r[3].settled);
    assert_eq!(r[3].usd, Some(312_500));

    let sigs: Vec<String> = t.calls.iter().map(Call::signature).collect();
    assert_eq!(
        sigs,
        [
            ACCOUNTS.to_string(),
            format!("{INVOICES}?maxItems=100&afterTimestamp=2026-12-22T20%3A00%3A00Z"),
            format!("{PAYMENTS}?timeout=0&maxEvents=100&afterTimestamp=2026-12-22T20%3A00%3A00Z"),
        ]
    );
    assert_clean(&t);
}

#[test]
fn receipts_without_a_fresh_rate_stay_in_glm() {
    for fx in [
        None,
        Some(Fx {
            usd_micros_per_unit: 250_000,
            observed_at: NOW - 601,
        }),
    ] {
        let mut t = receipts_transport();
        let mut a = Adapter::new(Config {
            fx,
            ..Config::default()
        });
        let r = a
            .receipts(&mut Ctx::read_only(&mut t, NOW), MarketSide::Supply, 0)
            .unwrap();
        assert_eq!(r.len(), 4);
        assert!(
            r.iter()
                .all(|x| x.usd.is_none() && x.converted_at.is_none())
        );
        assert_eq!(r[0].amount_raw, "1.250000000000000000");
        // From the beginning: no timestamp filter.
        assert_eq!(t.calls[1].signature(), format!("{INVOICES}?maxItems=100"));
        assert_eq!(
            t.calls[2].signature(),
            format!("{PAYMENTS}?timeout=0&maxEvents=100")
        );
    }
}

#[test]
fn a_full_page_is_followed_by_the_next_one() {
    let invoice = |n: usize, minute: usize| {
        format!(
            "{{\"invoiceId\": \"inv-{n}\", \"paymentPlatform\": \"erc20-polygon-glm\", \"timestamp\": \"2026-12-23T10:{minute:02}:00Z\", \
             \"agreementId\": \"agr-{n}\", \"amount\": \"0.01\", \"status\": \"ISSUED\"}}"
        )
    };
    let page1: Vec<String> = (0..100).map(|n| invoice(n, n % 60)).collect();
    // The second page repeats one record and adds one.
    let page2 = [invoice(59, 59), invoice(100, 59)];
    let mut t = ScriptedTransport::new()
        .on(ACCOUNTS, Ok(Reply::http(200, ACCOUNTS_JSON)))
        .on(
            INVOICES,
            Ok(Reply::http(200, &format!("[{}]", page1.join(",")))),
        )
        .on(
            INVOICES,
            Ok(Reply::http(200, &format!("[{}]", page2.join(",")))),
        )
        .on(PAYMENTS, Ok(Reply::http(200, "[]")));
    let r = adapter()
        .receipts(&mut Ctx::read_only(&mut t, NOW), MarketSide::Supply, 0)
        .unwrap();
    assert_eq!(r.len(), 101);
    let mut ids: Vec<&str> = r.iter().map(|x| x.id.as_str()).collect();
    ids.sort_unstable();
    ids.dedup();
    assert_eq!(ids.len(), 101);
    assert_eq!(t.calls.len(), 4);
    assert_eq!(
        t.calls[2].signature(),
        format!("{INVOICES}?maxItems=100&afterTimestamp=2026-12-23T10%3A59%3A00Z")
    );
    assert_clean(&t);
}

#[test]
fn receipts_refuse_what_they_do_not_recognize() {
    let cases = [
        INVOICES_JSON.replace("\"ACCEPTED\"", "\"PAID\""),
        INVOICES_JSON.replace("\"0.4\"", "\"0.4 GLM\""),
        INVOICES_JSON.replace("2026-12-23T18:00:00Z", "yesterday"),
        INVOICES_JSON.replace("\"invoiceId\": \"inv-0001\", ", ""),
        "{\"invoices\": []}".to_string(),
    ];
    for bad in cases {
        let mut t = ScriptedTransport::new()
            .on(ACCOUNTS, Ok(Reply::http(200, ACCOUNTS_JSON)))
            .on(INVOICES, Ok(Reply::http(200, &bad)))
            .on(PAYMENTS, Ok(Reply::http(200, PAYMENTS_JSON)));
        let e = adapter()
            .receipts(&mut Ctx::read_only(&mut t, NOW), MarketSide::Supply, 0)
            .unwrap_err();
        assert_eq!(e.code(), "provider_answer_unrecognized");
    }
    let mut t = ScriptedTransport::new().on(ACCOUNTS, Ok(Reply::http(403, "")));
    let e = adapter()
        .receipts(&mut Ctx::read_only(&mut t, NOW), MarketSide::Supply, 0)
        .unwrap_err();
    assert_eq!(e.code(), "credentials_expired");
}

#[test]
fn reconcile_reports_the_current_price_and_attributes_nothing() {
    let mut t = ScriptedTransport::new().on(SHOW, Ok(Reply::ok(SETTINGS_VM)));
    let r = adapter()
        .reconcile(&mut Ctx::read_only(&mut t, NOW), MarketSide::Supply, "op-1")
        .unwrap();
    assert!(!r.exists);
    assert_eq!(r.reference.as_deref(), Some(SETTINGS_REFERENCE));
    assert!(
        r.state
            .contains("vm preset: 0.400000000000000022 GLM per hour"),
        "{}",
        r.state
    );
    assert_eq!(t.calls.len(), 1);
    assert_eq!(argv(&t.calls[0]), ["settings", "show"]);
    assert_clean(&t);

    let mut t = ScriptedTransport::new().on(SHOW, Ok(Reply::ok(SETTINGS_DOC)));
    let r = adapter()
        .reconcile(&mut Ctx::read_only(&mut t, NOW), MarketSide::Supply, "op-1")
        .unwrap();
    assert!(r.state.contains("no vm preset"));
}
