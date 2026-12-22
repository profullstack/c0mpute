//! Contract tests for the Render Network adapter. It is observe-only and
//! calls nothing: the only fixtures are the configuration snippets the
//! documentation shows (tests/fixtures/render). None was recorded from a
//! live account.

use c0mpute_auto_earn::adapter::{
    AdapterError, Ctx, Enrollment, Intent, MarketAdapter, MarketSide, OpStatus, Operation,
    QuoteRequest, Reply, ScriptedTransport,
};
use c0mpute_auto_earn::adapters::render::{
    self, Adapter, ClientConfig, Config, parse_client_config,
};
use c0mpute_auto_earn::venue::Venue;

const CLIENT_CONFIG: &str = include_str!("fixtures/render/rndr-config.ini");
const CLIENT_CONFIG_MINIMIZED: &str = include_str!("fixtures/render/rndr-config-minimized.ini");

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
        workload: None,
    }
}

fn quote(side: MarketSide) -> QuoteRequest {
    QuoteRequest {
        side,
        gpus: 1,
        min_vram_mib: 8192,
        cpu_cores: 4,
        ram_mib: 32_768,
        disk_gb: 100,
        hours: 1,
    }
}

fn reason(e: AdapterError) -> String {
    match e {
        AdapterError::Unsupported { venue, reason, .. } => {
            assert_eq!(venue, Venue::Render);
            reason
        }
        other => panic!("expected Unsupported, got {other:?}"),
    }
}

#[test]
fn capabilities_are_observe_only_and_never_live() {
    for qualified in [false, true] {
        let m = Adapter::new(Config::default()).capabilities(qualified);
        assert_eq!(m.venue, Venue::Render);
        assert_eq!(m.entries.len(), 26);
        assert!(!m.any_live(), "nothing is live even when qualified");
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
                "no write waits for a canary: there is no write"
            );
            if e.side == MarketSide::Demand {
                assert_eq!(e.status, OpStatus::Blocked);
                assert_eq!(e.reason, render::DEMAND_BLOCKED);
            }
        }
        let supply = |op| m.status(MarketSide::Supply, op).unwrap();
        assert_eq!(supply(Operation::Probe).status, OpStatus::ObserveOnly);
        assert_eq!(
            supply(Operation::Capabilities).status,
            OpStatus::ObserveOnly
        );
        let observed = m
            .entries
            .iter()
            .filter(|e| e.status == OpStatus::ObserveOnly)
            .count();
        assert_eq!(observed, 2, "only probe and capabilities");
        assert_eq!(supply(Operation::Health).reason, render::NO_HEALTH);
        assert_eq!(supply(Operation::Receipts).reason, render::NO_RECEIPTS);
        for op in [
            Operation::Inventory,
            Operation::Quote,
            Operation::Obligations,
            Operation::Reconcile,
        ] {
            assert_eq!(supply(op).reason, render::NO_OPERATOR_INTERFACE);
        }
        for op in [
            Operation::Plan,
            Operation::Publish,
            Operation::Amend,
            Operation::Withdraw,
            Operation::Drain,
        ] {
            let r = &supply(op).reason;
            assert!(r.contains("no documented node-operator API, CLI, bidding or availability interface; job price per tier is set by the network"));
            assert!(
                r.contains("automating the GUI client is unsupported automation and is not done")
            );
        }
    }
    assert!(
        render::DEMAND_BLOCKED
            .starts_with("job submission API access is granted by whitelist only")
    );
    assert!(render::NO_RECEIPTS.contains("block explorer"));
}

#[test]
fn the_documented_config_snippets_parse_and_nothing_else_is_read() {
    let c = parse_client_config(CLIENT_CONFIG);
    assert_eq!(
        c,
        ClientConfig {
            gpu_prefs: vec![(1, "rdt".to_string())],
            minimize_gui_on_startup: None,
            has_gpu_bus_ids: false,
            recognized: true
        }
    );
    let c = parse_client_config(CLIENT_CONFIG_MINIMIZED);
    assert_eq!(
        c,
        ClientConfig {
            gpu_prefs: vec![],
            minimize_gui_on_startup: Some(true),
            has_gpu_bus_ids: false,
            recognized: true
        }
    );

    let both = format!(
        "{CLIENT_CONFIG}\ngpu2_prefs = \"r\"\ngpu3_prefs = \"xyz\"\n{CLIENT_CONFIG_MINIMIZED}\n[gpu_pci_bus_ids]\nsomething = 01:00.0\n[wallet]\nid = 0xabc\n"
    );
    let c = parse_client_config(&both);
    assert_eq!(
        c.gpu_prefs,
        vec![(1, "rdt".to_string()), (2, "r".to_string())],
        "a value outside r, d, t is not accepted"
    );
    assert_eq!(c.minimize_gui_on_startup, Some(true));
    assert!(c.has_gpu_bus_ids && c.recognized);

    assert_eq!(
        parse_client_config("[wallet]\nid = 0xabc\n"),
        ClientConfig::default(),
        "an undocumented section is not interpreted"
    );
    assert_eq!(parse_client_config(""), ClientConfig::default());
}

#[test]
fn probe_on_a_host_that_cannot_read_the_client_config() {
    let mut t = open_transport();
    let p = Adapter::new(Config::default())
        .probe(&mut Ctx::read_only(&mut t, NOW))
        .unwrap();
    assert_eq!(p.venue, Venue::Render);
    assert!(!p.installed && !p.eligible && !p.version_supported);
    assert_eq!(p.version, None);
    assert_eq!(p.enrollment, Enrollment::Unknown);
    assert!(
        p.blockers.iter().any(
            |b| b.contains("%localappdata%\\OtoyRndrNetwork\\rndr-config.ini")
                && b.contains("was not supplied")
        ),
        "{:?}",
        p.blockers
    );
    assert!(
        p.blockers
            .iter()
            .any(|b| b.contains("has not recorded an enrollment state"))
    );
    assert!(
        p.blockers
            .contains(&render::NO_OPERATOR_INTERFACE.to_string())
    );
    assert!(p.blockers.contains(&render::NO_GUI_AUTOMATION.to_string()));
    assert!(t.calls.is_empty(), "the probe reads nothing from Render");
}

#[test]
fn pending_enrollment_is_reported_as_pending() {
    let mut t = open_transport();
    let config = Config {
        enrollment: Some(Enrollment::Pending),
        ..Config::default()
    };
    let p = Adapter::new(config)
        .probe(&mut Ctx::read_only(&mut t, NOW))
        .unwrap();
    assert_eq!(p.enrollment, Enrollment::Pending);
    assert!(!p.eligible);
    assert!(
        p.blockers
            .iter()
            .any(|b| b.contains("awaits onboarding by the Render team")),
        "{:?}",
        p.blockers
    );
    assert!(t.calls.is_empty());
}

#[test]
fn probe_with_the_client_config_and_each_recorded_state() {
    let mut t = open_transport();
    let config = Config {
        client_config_text: Some(CLIENT_CONFIG.to_string()),
        enrollment: Some(Enrollment::Approved),
        ..Config::default()
    };
    let p = Adapter::new(config)
        .probe(&mut Ctx::read_only(&mut t, NOW))
        .unwrap();
    assert!(p.installed);
    assert_eq!(p.enrollment, Enrollment::Approved);
    assert!(
        !p.eligible,
        "an operator's record is not provider state: eligibility is never assumed"
    );
    assert!(
        p.notes.iter().any(|n| n.starts_with("gpu1 roles: rdt")),
        "{:?}",
        p.notes
    );
    assert!(
        p.notes
            .iter()
            .any(|n| n.contains("nothing read from Render confirms it"))
    );
    assert_eq!(
        p.blockers,
        vec![
            render::NO_OPERATOR_INTERFACE.to_string(),
            render::NO_GUI_AUTOMATION.to_string()
        ]
    );

    let config = Config {
        enrollment: Some(Enrollment::NotEnrolled),
        ..Config::default()
    };
    let p = Adapter::new(config)
        .probe(&mut Ctx::read_only(&mut t, NOW))
        .unwrap();
    assert_eq!(p.enrollment, Enrollment::NotEnrolled);
    assert!(p.blockers.iter().any(|b| b.contains("interest form")));

    // Text that is not the documented file does not count as an installed client.
    let config = Config {
        client_config_text: Some("hello = world\n".to_string()),
        ..Config::default()
    };
    let p = Adapter::new(config)
        .probe(&mut Ctx::read_only(&mut t, NOW))
        .unwrap();
    assert!(!p.installed);
    assert!(
        p.blockers
            .iter()
            .any(|b| b.contains("none of the sections documented")),
        "{:?}",
        p.blockers
    );
    assert!(t.calls.is_empty());
}

#[test]
fn no_operation_ever_reaches_the_transport() {
    let mut t = open_transport();
    let config = Config {
        client_config_text: Some(CLIENT_CONFIG.to_string()),
        enrollment: Some(Enrollment::Approved),
        ..Config::default()
    };
    let mut a = Adapter::new(config);
    {
        let mut cx = Ctx {
            transport: &mut t,
            now: NOW,
            write_enabled: true,
        };
        a.probe(&mut cx).unwrap();
        assert_eq!(reason(a.health(&mut cx).unwrap_err()), render::NO_HEALTH);
        for side in [MarketSide::Supply, MarketSide::Demand] {
            let i = intent(side);
            let all = vec![
                reason(a.inventory(&mut cx, side).unwrap_err()),
                reason(a.quote(&mut cx, &quote(side)).unwrap_err()),
                reason(a.obligations(&mut cx, side).unwrap_err()),
                reason(a.reconcile(&mut cx, side, "op-1").unwrap_err()),
                reason(a.receipts(&mut cx, side, 0).unwrap_err()),
                reason(a.plan(&i).unwrap_err()),
                reason(a.publish(&mut cx, &i).unwrap_err()),
                reason(a.amend(&mut cx, "ref", &i).unwrap_err()),
                reason(a.withdraw(&mut cx, side, "ref", "op-2").unwrap_err()),
                reason(a.drain(&mut cx, side, "op-3").unwrap_err()),
            ];
            if side == MarketSide::Demand {
                assert!(all.iter().all(|r| r == render::DEMAND_BLOCKED), "{all:?}");
            } else {
                assert!(
                    all[..4].iter().all(|r| r == render::NO_OPERATOR_INTERFACE),
                    "{all:?}"
                );
                assert_eq!(all[4], render::NO_RECEIPTS);
                assert!(
                    all[5..]
                        .iter()
                        .all(|r| r.contains(render::NO_OPERATOR_INTERFACE)
                            && r.contains(render::NO_GUI_AUTOMATION)),
                    "{all:?}"
                );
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
