//! Contract tests for the Vast.ai adapter. Every reply comes from
//! `tests/fixtures/vast/`, which is derived from documentation: none was
//! recorded from a live account.

use c0mpute_auto_earn::adapter::{
    AdapterError, CallKind, Ctx, Enrollment, ExternalReceiptKind, Intent, MarketAdapter,
    MarketSide, ObligationKind, OpStatus, Operation, QuoteRequest, Reply, ScriptedTransport,
    TransportError,
};
use c0mpute_auto_earn::adapters::vast::{
    Adapter, Config, DEMAND_BLOCKED, VERIFICATION_UNDOCUMENTED,
};

const MACHINES: &str = include_str!("fixtures/vast/show_machines.json");
const OFFER: &str = include_str!("fixtures/vast/search_offers_example.json");
const RENTED: &str = include_str!("fixtures/vast/search_offers_rented.json");
const RENTED_ONLY: &str = include_str!("fixtures/vast/search_offers_rented_only.json");
const UNVERIFIED: &str = include_str!("fixtures/vast/search_offers_unverified.json");
const EMPTY: &str = include_str!("fixtures/vast/search_offers_empty.json");
const LIST_OK: &str = include_str!("fixtures/vast/list_machine_ok.json");
const LIST_REFUSED: &str = include_str!("fixtures/vast/list_machine_refused.json");
const UNLIST_OK: &str = include_str!("fixtures/vast/unlist_machine_ok.json");
const EARNINGS: &str = include_str!("fixtures/vast/show_earnings.json");
const INVOICES: &str = include_str!("fixtures/vast/show_invoices_example.json");
const PAYOUT: &str = include_str!("fixtures/vast/show_invoices_payout.json");

/// The offer end date in the documentation's example (2030-01-01 UTC).
const END: i64 = 1_893_456_000;
/// 100 hours before it.
const NOW: i64 = END - 100 * 3600;

const SEARCH: &str = "exec vastai search offers machine_id=88888";
const LIST: &str = "exec vastai list machine";
const UNLIST: &str = "exec vastai unlist machine";

fn ok(body: &str) -> Result<Reply, TransportError> {
    Ok(Reply::ok(body))
}

fn adapter() -> Adapter {
    Adapter::new(Config::default())
}

fn intent(external_id: &str) -> Intent {
    Intent {
        side: MarketSide::Supply,
        op_id: "op-1".to_string(),
        resource_id: "gpu:0".to_string(),
        external_id: Some(external_id.to_string()),
        ask_per_hour: Some(400_000),
        end_at: END,
        max_total: 0,
        workload: None,
    }
}

fn argv(t: &ScriptedTransport, i: usize) -> Vec<String> {
    match &t.calls[i].kind {
        CallKind::Exec { program, args } => std::iter::once(program.clone())
            .chain(args.iter().cloned())
            .collect(),
        CallKind::Http { .. } => panic!("the Vast adapter makes no HTTP call"),
    }
}

#[test]
fn capabilities_are_supply_only_and_never_live_unqualified() {
    let m = adapter().capabilities(false);
    assert_eq!(m.entries.len(), 26);
    assert!(!m.any_live());
    assert!(!m.verified);
    assert!(m.pinned.contains("1.15.1"));
    for e in &m.entries {
        assert!(!e.reason.is_empty(), "{:?} has no reason", e.operation);
        if e.side == MarketSide::Demand {
            assert_eq!(e.status, OpStatus::Blocked);
            assert_eq!(e.reason, DEMAND_BLOCKED);
        }
    }
    for op in [
        Operation::Publish,
        Operation::Amend,
        Operation::Withdraw,
        Operation::Drain,
    ] {
        let e = m.status(MarketSide::Supply, op).unwrap();
        assert_eq!(e.status, OpStatus::Disabled);
        assert!(
            e.reason
                .ends_with("disabled until a canary qualifies this market")
        );
    }
    for op in [
        Operation::Probe,
        Operation::Inventory,
        Operation::Quote,
        Operation::Obligations,
        Operation::Receipts,
        Operation::Reconcile,
        Operation::Health,
    ] {
        assert_eq!(
            m.status(MarketSide::Supply, op).unwrap().status,
            OpStatus::ObserveOnly
        );
    }
    let q = adapter().capabilities(true);
    assert_eq!(
        q.status(MarketSide::Supply, Operation::Publish)
            .unwrap()
            .status,
        OpStatus::Live
    );
    assert_eq!(
        q.status(MarketSide::Demand, Operation::Publish)
            .unwrap()
            .status,
        OpStatus::Blocked
    );
}

#[test]
fn probe_happy_path_proves_eligibility_from_a_documented_field() {
    let mut t = ScriptedTransport::new()
        .on("exec vastai --version", ok("1.15.1\n"))
        .on("exec vastai show machines", ok(MACHINES))
        .on(SEARCH, ok(OFFER));
    let p = adapter().probe(&mut Ctx::read_only(&mut t, NOW)).unwrap();
    assert!(p.installed);
    assert_eq!(p.version.as_deref(), Some("1.15.1"));
    assert!(p.version_supported);
    assert_eq!(p.enrollment, Enrollment::Approved);
    assert!(p.eligible);
    assert!(p.blockers.is_empty());
    assert!(t.writes().is_empty());
}

#[test]
fn probe_reports_each_blocker() {
    // Not installed.
    let mut t = ScriptedTransport::new().on(
        "exec vastai --version",
        Err(TransportError::NotInstalled {
            program: "vastai".to_string(),
        }),
    );
    let p = adapter().probe(&mut Ctx::read_only(&mut t, NOW)).unwrap();
    assert!(!p.installed && !p.eligible);
    assert_eq!(p.blockers.len(), 1);

    // Wrong version line.
    let mut t = ScriptedTransport::new()
        .on("exec vastai --version", ok("0.9.0"))
        .on("exec vastai show machines", ok(MACHINES))
        .on(SEARCH, ok(OFFER));
    let p = adapter().probe(&mut Ctx::read_only(&mut t, NOW)).unwrap();
    assert!(p.installed && !p.version_supported && !p.eligible);

    // Credentials rejected.
    let mut t = ScriptedTransport::new()
        .on("exec vastai --version", ok("1.15.1"))
        .on(
            "exec vastai show machines",
            Err(TransportError::Auth {
                detail: "bad key".to_string(),
            }),
        );
    let p = adapter().probe(&mut Ctx::read_only(&mut t, NOW)).unwrap();
    assert_eq!(p.enrollment, Enrollment::Unknown);
    assert!(!p.eligible && p.blockers[0].contains("show machines failed"));

    // No machine registered.
    let mut t = ScriptedTransport::new()
        .on("exec vastai --version", ok("1.15.1"))
        .on("exec vastai show machines", ok(r#"{"machines": []}"#));
    let p = adapter().probe(&mut Ctx::read_only(&mut t, NOW)).unwrap();
    assert_eq!(p.enrollment, Enrollment::Pending);
    assert!(!p.eligible);

    // Nothing listed: the documented machines reply says nothing about verification.
    let mut t = ScriptedTransport::new()
        .on("exec vastai --version", ok("1.15.1"))
        .on("exec vastai show machines", ok(MACHINES))
        .on(SEARCH, ok(EMPTY));
    let p = adapter().probe(&mut Ctx::read_only(&mut t, NOW)).unwrap();
    assert_eq!(p.enrollment, Enrollment::Approved);
    assert!(!p.eligible);
    assert!(
        p.blockers
            .iter()
            .any(|b| b.contains(VERIFICATION_UNDOCUMENTED))
    );

    // Listed but not verified.
    let mut t = ScriptedTransport::new()
        .on("exec vastai --version", ok("1.15.1"))
        .on("exec vastai show machines", ok(MACHINES))
        .on(SEARCH, ok(UNVERIFIED));
    let p = adapter().probe(&mut Ctx::read_only(&mut t, NOW)).unwrap();
    assert!(!p.eligible);
    assert!(p.blockers.iter().any(|b| b.contains("not verified")));
}

#[test]
fn health_and_inventory_parse_the_fixtures() {
    let mut t = ScriptedTransport::new()
        .on("exec vastai show machines", ok(MACHINES))
        .on(SEARCH, ok(OFFER));
    let mut a = adapter();
    assert!(a.health(&mut Ctx::read_only(&mut t, NOW)).unwrap().ok);
    let inv = a
        .inventory(&mut Ctx::read_only(&mut t, NOW), MarketSide::Supply)
        .unwrap();
    assert_eq!(inv.len(), 1);
    assert_eq!(inv[0].external_id, "88888");
    assert_eq!(inv[0].label, "rig-a");
    assert!(inv[0].listed && !inv[0].occupied);
    assert_eq!(inv[0].ask_per_hour, Some(234_567));
    assert_eq!(inv[0].end_at, Some(END));
    assert!(
        inv[0]
            .detail
            .contains("show machines documents only id and name")
    );
    assert_eq!(
        argv(&t, 2),
        [
            "vastai",
            "search",
            "offers",
            "machine_id=88888 verified=any rentable=any",
            "--raw"
        ]
    );

    // A chunk that is not rentable reads as occupied.
    let mut t = ScriptedTransport::new()
        .on("exec vastai show machines", ok(MACHINES))
        .on(SEARCH, ok(RENTED));
    let inv = a
        .inventory(&mut Ctx::read_only(&mut t, NOW), MarketSide::Supply)
        .unwrap();
    assert!(inv[0].listed && inv[0].occupied);

    assert_eq!(
        a.inventory(&mut Ctx::read_only(&mut t, NOW), MarketSide::Demand)
            .unwrap_err()
            .code(),
        "unsupported_operation"
    );
    // A reply that is not JSON is a parse error, never a guess.
    let mut t = ScriptedTransport::new().on("exec vastai show machines", ok("<html>"));
    assert_eq!(
        a.inventory(&mut Ctx::read_only(&mut t, NOW), MarketSide::Supply)
            .unwrap_err()
            .code(),
        "provider_answer_unrecognized"
    );
}

#[test]
fn quote_reads_supply_side_comparables() {
    let mut t = ScriptedTransport::new().on("exec vastai search offers verified=true", ok(OFFER));
    let req = QuoteRequest {
        side: MarketSide::Supply,
        gpus: 4,
        min_vram_mib: 24_576,
        cpu_cores: 8,
        ram_mib: 32_768,
        disk_gb: 100,
        hours: 24,
    };
    let mut a = adapter();
    let q = a.quote(&mut Ctx::read_only(&mut t, NOW), &req).unwrap();
    assert_eq!(
        argv(&t, 0),
        [
            "vastai",
            "search",
            "offers",
            "verified=true rentable=true num_gpus=4 gpu_ram>=24 cpu_cores>=8 cpu_ram>=32 disk_space>=100",
            "--type",
            "on-demand",
            "--limit",
            "20",
            "-o",
            "dph",
            "--raw"
        ]
    );
    assert_eq!(q.len(), 1);
    assert_eq!(q[0].external_id, "12345678");
    assert_eq!(q[0].price_per_hour, 234_567);
    assert_eq!(q[0].egress_per_gb, 4_560);
    assert_eq!(q[0].hard_end_at, Some(END));
    assert_eq!(q[0].asset, "USD");
    assert_eq!(q[0].side, MarketSide::Supply);
    assert_eq!(q[0].observed_at, NOW);

    let demand = QuoteRequest {
        side: MarketSide::Demand,
        ..req
    };
    match a
        .quote(&mut Ctx::read_only(&mut t, NOW), &demand)
        .unwrap_err()
    {
        AdapterError::Unsupported { reason, .. } => assert_eq!(reason, DEMAND_BLOCKED),
        other => panic!("{other:?}"),
    }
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
        a.publish(&mut cx, &intent("88888")).unwrap_err().code(),
        "write_disabled"
    );
    assert_eq!(
        a.amend(&mut cx, "88888", &intent("88888"))
            .unwrap_err()
            .code(),
        "write_disabled"
    );
    assert_eq!(
        a.withdraw(&mut cx, MarketSide::Supply, "88888", "op-2")
            .unwrap_err()
            .code(),
        "write_disabled"
    );
    assert_eq!(
        a.drain(&mut cx, MarketSide::Supply, "op-3")
            .unwrap_err()
            .code(),
        "write_disabled"
    );
    assert!(t.calls.is_empty());
}

#[test]
fn publish_sends_the_exact_argv_and_verifies_by_read_back() {
    let mut a = adapter();
    a.config.price_disk = Some(100_000);
    a.config.price_inetu = Some(5_000);
    a.config.price_inetd = Some(5_000);
    a.config.price_min_bid = Some(200_000);
    a.config.min_chunk = Some(1);
    let mut t = ScriptedTransport::new()
        .on(LIST, ok(LIST_OK))
        .on(SEARCH, ok(OFFER));
    let p = a
        .publish(
            &mut Ctx {
                transport: &mut t,
                now: NOW,
                write_enabled: true,
            },
            &intent("88888"),
        )
        .unwrap();
    assert_eq!(
        argv(&t, 0),
        [
            "vastai",
            "list",
            "machine",
            "88888",
            "--price_gpu",
            "0.4",
            "--price_disk",
            "0.1",
            "--price_inetu",
            "0.005",
            "--price_inetd",
            "0.005",
            "--price_min_bid",
            "0.2",
            "--min_chunk",
            "1",
            "--end_date",
            "1893456000",
            "--raw"
        ]
    );
    assert!(t.calls[0].write);
    assert_eq!(t.calls[0].op_id.as_deref(), Some("op-1"));
    assert!(!t.calls[1].write);
    assert_eq!(t.writes().len(), 1);
    assert_eq!(p.reference, "88888");
    assert!(p.verified);
    assert_eq!(p.ask_per_hour, Some(400_000));
    // The documented reply counts rental contracts the new end date extended.
    assert!(
        p.note
            .contains("2 existing rental contract(s) were extended")
    );

    // The plan is the same two calls, not executed.
    let plan = a.plan(&intent("88888")).unwrap();
    assert_eq!(plan.len(), 2);
    assert_eq!(plan[0], t.calls[0]);
    assert_eq!(plan[1], t.calls[1]);
}

#[test]
fn publish_read_back_decides_verified() {
    // Not visible yet.
    let mut t = ScriptedTransport::new()
        .on(LIST, ok(LIST_OK))
        .on(SEARCH, ok(EMPTY));
    let p = adapter()
        .publish(
            &mut Ctx {
                transport: &mut t,
                now: NOW,
                write_enabled: true,
            },
            &intent("88888"),
        )
        .unwrap();
    assert!(!p.verified);

    // Listed, with a different end date than the one sent.
    let mut i = intent("88888");
    i.end_at = END - 3600;
    let mut t = ScriptedTransport::new()
        .on(LIST, ok(LIST_OK))
        .on(SEARCH, ok(OFFER));
    let p = adapter()
        .publish(
            &mut Ctx {
                transport: &mut t,
                now: NOW,
                write_enabled: true,
            },
            &i,
        )
        .unwrap();
    assert!(!p.verified);
    assert!(p.note.contains("does not match"));

    // The read-back itself fails: the write stands, unverified.
    let mut t = ScriptedTransport::new()
        .on(LIST, ok(LIST_OK))
        .on(SEARCH, Err(TransportError::Timeout));
    let p = adapter()
        .publish(
            &mut Ctx {
                transport: &mut t,
                now: NOW,
                write_enabled: true,
            },
            &intent("88888"),
        )
        .unwrap();
    assert!(!p.verified);
    assert_eq!(p.reference, "88888");

    // The provider says no.
    let mut t = ScriptedTransport::new().on(LIST, ok(LIST_REFUSED));
    let e = adapter()
        .publish(
            &mut Ctx {
                transport: &mut t,
                now: NOW,
                write_enabled: true,
            },
            &intent("88888"),
        )
        .unwrap_err();
    assert_eq!(e.code(), "provider_refused");
    assert_eq!(t.calls.len(), 1);
}

#[test]
fn a_timeout_on_the_write_propagates_as_uncertain_and_reconcile_reads_the_machine() {
    let mut a = adapter();
    let mut t = ScriptedTransport::new().on(LIST, Err(TransportError::Timeout));
    let e = a
        .publish(
            &mut Ctx {
                transport: &mut t,
                now: NOW,
                write_enabled: true,
            },
            &intent("88888"),
        )
        .unwrap_err();
    assert!(e.is_uncertain());
    // One attempt, never retried inside the adapter.
    assert_eq!(t.calls.len(), 1);

    // The listing carries no label: reconcile goes by the machine the operation named.
    let mut t = ScriptedTransport::new().on(SEARCH, ok(OFFER));
    let r = a
        .reconcile(&mut Ctx::read_only(&mut t, NOW), MarketSide::Supply, "op-1")
        .unwrap();
    assert!(r.exists);
    assert_eq!(r.reference.as_deref(), Some("88888"));
    let mut t = ScriptedTransport::new().on(SEARCH, ok(EMPTY));
    assert!(
        !a.reconcile(&mut Ctx::read_only(&mut t, NOW), MarketSide::Supply, "op-1")
            .unwrap()
            .exists
    );
    // An operation this adapter never saw cannot be matched to anything.
    let mut t = ScriptedTransport::new();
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
    assert!(t.calls.is_empty());

    let mut t = ScriptedTransport::new()
        .on(SEARCH, ok(EMPTY))
        .on(UNLIST, Err(TransportError::Timeout));
    let e = a
        .withdraw(
            &mut Ctx {
                transport: &mut t,
                now: NOW,
                write_enabled: true,
            },
            MarketSide::Supply,
            "88888",
            "op-2",
        )
        .unwrap_err();
    assert!(e.is_uncertain());
    assert_eq!(t.writes().len(), 1);
}

#[test]
fn hostile_ids_are_refused_before_any_call() {
    let mut a = adapter();
    for bad in [
        "--help",
        "1; rm -rf /",
        "",
        "12a",
        "-1",
        "88888 --price_gpu 0",
    ] {
        let mut t = ScriptedTransport::new();
        let mut cx = Ctx {
            transport: &mut t,
            now: NOW,
            write_enabled: true,
        };
        assert_eq!(
            a.publish(&mut cx, &intent(bad)).unwrap_err().code(),
            "unsafe_request",
            "{bad:?}"
        );
        assert_eq!(
            a.amend(&mut cx, bad, &intent("88888")).unwrap_err().code(),
            "unsafe_request",
            "{bad:?}"
        );
        assert_eq!(
            a.withdraw(&mut cx, MarketSide::Supply, bad, "op-2")
                .unwrap_err()
                .code(),
            "unsafe_request",
            "{bad:?}"
        );
        assert!(a.plan(&intent(bad)).is_err());
        assert!(t.calls.is_empty(), "{bad:?}");
    }
    // An intent with no machine at all.
    let mut i = intent("88888");
    i.external_id = None;
    let mut t = ScriptedTransport::new();
    assert_eq!(
        a.publish(
            &mut Ctx {
                transport: &mut t,
                now: NOW,
                write_enabled: true
            },
            &i
        )
        .unwrap_err()
        .code(),
        "unsafe_request"
    );
    // Amending one machine with an intent that names another.
    assert_eq!(
        a.amend(
            &mut Ctx {
                transport: &mut t,
                now: NOW,
                write_enabled: true
            },
            "77777",
            &intent("88888")
        )
        .unwrap_err()
        .code(),
        "unsafe_request"
    );
    assert!(t.calls.is_empty());
}

#[test]
fn an_unbounded_or_overlong_listing_is_refused() {
    let mut a = adapter();
    let mut t = ScriptedTransport::new();
    let mut cx = Ctx {
        transport: &mut t,
        now: NOW,
        write_enabled: true,
    };
    let mut no_end = intent("88888");
    no_end.end_at = 0;
    assert_eq!(
        a.publish(&mut cx, &no_end).unwrap_err().code(),
        "unsafe_request"
    );
    assert!(a.plan(&no_end).is_err());
    let mut past = intent("88888");
    past.end_at = NOW - 1;
    assert_eq!(
        a.publish(&mut cx, &past).unwrap_err().code(),
        "unsafe_request"
    );
    let mut long = intent("88888");
    long.end_at = NOW + 169 * 3600;
    assert_eq!(
        a.publish(&mut cx, &long).unwrap_err().code(),
        "unsafe_request"
    );
    assert_eq!(
        a.amend(&mut cx, "88888", &long).unwrap_err().code(),
        "unsafe_request"
    );
    let mut free = intent("88888");
    free.ask_per_hour = None;
    assert_eq!(
        a.publish(&mut cx, &free).unwrap_err().code(),
        "unsafe_request"
    );
    // The demand side is blocked outright.
    let mut rent = intent("88888");
    rent.side = MarketSide::Demand;
    rent.max_total = 1_000_000;
    assert_eq!(
        a.publish(&mut cx, &rent).unwrap_err().code(),
        "unsupported_operation"
    );
    assert_eq!(
        a.withdraw(&mut cx, MarketSide::Demand, "88888", "op-9")
            .unwrap_err()
            .code(),
        "unsupported_operation"
    );
    assert!(t.calls.is_empty());
}

#[test]
fn amend_relists_the_same_machine() {
    let mut a = adapter();
    let mut i = intent("88888");
    i.ask_per_hour = Some(550_000);
    let mut t = ScriptedTransport::new()
        .on(LIST, ok(r#"{"success": true, "extended": 0}"#))
        .on(SEARCH, ok(OFFER));
    let p = a
        .amend(
            &mut Ctx {
                transport: &mut t,
                now: NOW,
                write_enabled: true,
            },
            "88888",
            &i,
        )
        .unwrap();
    assert_eq!(
        argv(&t, 0),
        [
            "vastai",
            "list",
            "machine",
            "88888",
            "--price_gpu",
            "0.55",
            "--end_date",
            "1893456000",
            "--raw"
        ]
    );
    assert!(p.verified);
    assert!(!p.note.contains("extended"));
}

#[test]
fn withdraw_unlists_and_confirms_by_read_back() {
    let mut a = adapter();
    let mut t = ScriptedTransport::new()
        .on(SEARCH, ok(OFFER))
        .on(SEARCH, ok(EMPTY))
        .on(UNLIST, ok(UNLIST_OK));
    let w = a
        .withdraw(
            &mut Ctx {
                transport: &mut t,
                now: NOW,
                write_enabled: true,
            },
            MarketSide::Supply,
            "88888",
            "op-2",
        )
        .unwrap();
    assert_eq!(
        argv(&t, 1),
        ["vastai", "unlist", "machine", "88888", "--raw"]
    );
    assert!(t.calls[1].write);
    assert_eq!(t.calls[1].op_id.as_deref(), Some("op-2"));
    assert_eq!(t.writes().len(), 1);
    assert!(w.confirmed);
    assert_eq!(w.late_award, None);

    // Still listed after the call: not confirmed.
    let mut t = ScriptedTransport::new()
        .on(SEARCH, ok(OFFER))
        .on(UNLIST, ok(UNLIST_OK));
    let w = a
        .withdraw(
            &mut Ctx {
                transport: &mut t,
                now: NOW,
                write_enabled: true,
            },
            MarketSide::Supply,
            "88888",
            "op-2",
        )
        .unwrap();
    assert!(!w.confirmed);
}

#[test]
fn unlisting_with_a_rental_running_reports_it_and_never_evicts() {
    let mut a = adapter();
    let mut t = ScriptedTransport::new()
        .on(SEARCH, ok(RENTED))
        .on(SEARCH, ok(RENTED_ONLY))
        .on(UNLIST, ok(UNLIST_OK));
    let w = a
        .withdraw(
            &mut Ctx {
                transport: &mut t,
                now: NOW,
                write_enabled: true,
            },
            MarketSide::Supply,
            "88888",
            "op-2",
        )
        .unwrap();
    // No new rentals can start, and the running one is reported.
    assert!(w.confirmed);
    let award = w.late_award.expect("the running rental is reported");
    assert!(
        award.contains("88888")
            && award.contains("1893456000")
            && award.contains("no host eviction")
    );
    // Exactly one write, the unlist: nothing touches an instance or a contract.
    assert_eq!(t.writes().len(), 1);
    for c in &t.calls {
        let sig = c.signature();
        assert!(sig.starts_with(SEARCH) || sig.starts_with(UNLIST), "{sig}");
        for word in ["destroy", "delete", "stop", "cleanup", "instance"] {
            assert!(!sig.contains(word), "{sig}");
        }
    }

    // Once unlisted the offers are gone, but the rental stays a binding
    // obligation until the end date seen before unlisting.
    let mut t = ScriptedTransport::new()
        .on("exec vastai show machines", ok(MACHINES))
        .on(SEARCH, ok(EMPTY));
    let obs = a
        .obligations(&mut Ctx::read_only(&mut t, NOW), MarketSide::Supply)
        .unwrap();
    assert_eq!(obs.len(), 1);
    assert_eq!(obs[0].kind, ObligationKind::Rental);
    assert!(obs[0].binding);
    assert_eq!(obs[0].ends_at, Some(END));
    assert_eq!(obs[0].owner_op, None);
    // After the end date it is released.
    let obs = a
        .obligations(&mut Ctx::read_only(&mut t, END + 1), MarketSide::Supply)
        .unwrap();
    assert!(obs.is_empty());
}

#[test]
fn obligations_separate_the_open_listing_from_running_rentals() {
    let mut a = adapter();
    let mut t = ScriptedTransport::new()
        .on("exec vastai show machines", ok(MACHINES))
        .on(SEARCH, ok(RENTED));
    let obs = a
        .obligations(&mut Ctx::read_only(&mut t, NOW), MarketSide::Supply)
        .unwrap();
    assert_eq!(obs.len(), 2);
    let offer = obs
        .iter()
        .find(|o| o.kind == ObligationKind::Offer)
        .unwrap();
    assert!(!offer.binding);
    assert_eq!(offer.reference, "88888");
    assert_eq!(offer.ends_at, Some(END));
    assert_eq!(offer.owner_op, None);
    let rental = obs
        .iter()
        .find(|o| o.kind == ObligationKind::Rental)
        .unwrap();
    assert!(rental.binding);
    assert_eq!(rental.ends_at, Some(END));
    assert_eq!(rental.owner_op, None);
    assert!(t.writes().is_empty());
}

#[test]
fn drain_unlists_only_machines_this_adapter_listed() {
    let mut a = adapter();
    // Nothing listed by us: nothing is written.
    let mut t = ScriptedTransport::new();
    let d = a
        .drain(
            &mut Ctx {
                transport: &mut t,
                now: NOW,
                write_enabled: true,
            },
            MarketSide::Supply,
            "op-3",
        )
        .unwrap();
    assert!(d.draining);
    assert_eq!(d.remaining, 0);
    assert!(t.calls.is_empty());

    a.config
        .op_refs
        .insert("op-1".to_string(), "88888".to_string());
    let mut t = ScriptedTransport::new()
        .on(SEARCH, ok(RENTED))
        .on(SEARCH, ok(RENTED_ONLY))
        .on(UNLIST, ok(UNLIST_OK));
    let d = a
        .drain(
            &mut Ctx {
                transport: &mut t,
                now: NOW,
                write_enabled: true,
            },
            MarketSide::Supply,
            "op-3",
        )
        .unwrap();
    assert_eq!(t.writes().len(), 1);
    assert_eq!(
        argv(&t, 1),
        ["vastai", "unlist", "machine", "88888", "--raw"]
    );
    assert_eq!(d.remaining, 1);
    assert_eq!(d.earliest_release, Some(END));
}

#[test]
fn receipts_come_from_earnings_and_payout_invoices() {
    let mut a = adapter();
    let mut t = ScriptedTransport::new()
        .on("exec vastai show earnings", ok(EARNINGS))
        .on("exec vastai show invoices-v1", ok(PAYOUT));
    let r = a
        .receipts(
            &mut Ctx::read_only(&mut t, NOW),
            MarketSide::Supply,
            NOW - 7 * 86_400,
        )
        .unwrap();
    assert_eq!(
        argv(&t, 0),
        [
            "vastai",
            "show",
            "earnings",
            "-s",
            "2029-12-20",
            "-e",
            "2029-12-27",
            "--raw"
        ]
    );
    assert_eq!(
        argv(&t, 1),
        [
            "vastai",
            "show",
            "invoices-v1",
            "--invoices",
            "-s",
            "2029-12-20",
            "-e",
            "2029-12-27",
            "-l",
            "100",
            "--raw"
        ]
    );
    // Day 21909 is finished; day 21910 is still running and is left for later.
    let earned: Vec<_> = r
        .iter()
        .filter(|x| x.kind == ExternalReceiptKind::Earning)
        .collect();
    assert_eq!(earned.len(), 1);
    assert_eq!(earned[0].id, "vast:earnings:21909");
    assert_eq!(earned[0].usd, Some(2_200_000));
    assert_eq!(earned[0].at, 21_910 * 86_400);
    assert!(!earned[0].settled);
    let paid: Vec<_> = r
        .iter()
        .filter(|x| x.kind == ExternalReceiptKind::Payout)
        .collect();
    assert_eq!(paid.len(), 1);
    assert_eq!(paid[0].id, "vast:invoice:2672597");
    assert_eq!(paid[0].usd, Some(41_500_000));
    assert_eq!(paid[0].payout_ref.as_deref(), Some("2672597"));
    assert!(paid[0].settled);
    assert_eq!(paid[0].asset, "USD");

    // The documentation's own example holds a card top-up, not a payout,
    // and a next_token that is followed with the documented flag.
    let mut t = ScriptedTransport::new()
        .on("exec vastai show earnings", ok(EARNINGS))
        .on("exec vastai show invoices-v1", ok(INVOICES))
        .on("exec vastai show invoices-v1", ok(PAYOUT));
    let r = a
        .receipts(&mut Ctx::read_only(&mut t, NOW), MarketSide::Supply, 0)
        .unwrap();
    assert_eq!(
        r.iter()
            .filter(|x| x.kind == ExternalReceiptKind::Payout)
            .count(),
        1
    );
    let second = argv(&t, 2);
    let at = second.iter().position(|s| s == "--next-token").unwrap();
    assert_eq!(
        second[at + 1],
        "eyJ2YWx1ZXMiOiB7ImlkIjogMjE4OTM4N30sICJvc19wYWdlIjogMH0="
    );
    assert_eq!(second[3], "--invoices");
    assert_eq!(second[5], "1970-01-01");

    assert_eq!(
        a.receipts(&mut Ctx::read_only(&mut t, NOW), MarketSide::Demand, 0)
            .unwrap_err()
            .code(),
        "unsupported_operation"
    );
}

#[test]
fn credentials_appear_only_as_names() {
    let mut a = adapter();
    let mut t = ScriptedTransport::new()
        .on("exec vastai --version", ok("1.15.1"))
        .on("exec vastai show machines", ok(MACHINES))
        .on(SEARCH, ok(OFFER))
        .on(LIST, ok(LIST_OK))
        .on(UNLIST, ok(UNLIST_OK));
    let mut cx = Ctx {
        transport: &mut t,
        now: NOW,
        write_enabled: true,
    };
    a.probe(&mut cx).unwrap();
    a.publish(&mut cx, &intent("88888")).unwrap();
    a.withdraw(&mut cx, MarketSide::Supply, "88888", "op-2")
        .unwrap();
    assert!(t.calls.len() >= 6);
    for c in &t.calls {
        let sig = c.signature();
        assert!(
            !sig.contains("--api-key") && !sig.contains("api_key"),
            "{sig}"
        );
        if let Some(name) = &c.credential {
            assert_eq!(name, "vast_host_api_key");
        }
        if c.write {
            assert_eq!(c.credential.as_deref(), Some("vast_host_api_key"));
        }
    }
    // The configuration holds a name, never a value.
    let shown = format!("{:?}", a.config);
    assert!(shown.contains("vast_host_api_key"));
}
