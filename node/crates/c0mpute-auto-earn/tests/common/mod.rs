//! Shared setup for the acceptance tests.
#![allow(dead_code)]

use std::sync::MutexGuard;

use c0mpute_auto_earn::adapter::{MarketSide, Quote};
use c0mpute_auto_earn::broker::{NativeView, TickInput};
use c0mpute_auto_earn::budget::{BudgetLedger, SharedLedger};
use c0mpute_auto_earn::config::{AutoEarnConfig, CostsConfig, ResourceConsent};
use c0mpute_auto_earn::money::{Micros, parse_usd};
use c0mpute_auto_earn::sim::{DestinationState, PaymentsState, Sim, sim_settings};
use c0mpute_auto_earn::trade::Demand;
use c0mpute_auto_earn::tz::{Zone, utc};
use c0mpute_auto_earn::venue::Venue;

/// Wednesday 2026-12-23, noon in Los Angeles.
pub const T0: i64 = 1_798_056_000;

pub fn usd(s: &str) -> Micros {
    parse_usd(s).unwrap()
}

/// Auto Earn on, live mode, explicit costs (350 W under load at 0.30 a kWh
/// plus 0.01 wear: 0.115 an hour), both GPUs consented to every market, a
/// 25 a day rental budget. Directions stay off until a test turns one on.
pub fn base_cfg(routes: &[&str]) -> AutoEarnConfig {
    assert_eq!(T0, utc(2026, 12, 23, 20, 0));
    let mut c = AutoEarnConfig::default();
    c.enabled = true;
    c.broker.mode = "live".to_string();
    c.broker.approved_routes = routes.iter().map(|r| r.to_string()).collect();
    c.costs = CostsConfig {
        power_usd_per_kwh: Some("0.30".to_string()),
        tariff: vec![],
        idle_watts: Some(50),
        load_watts: Some(350),
        bandwidth_usd_per_gb: Some("0".to_string()),
        wear_usd_per_hour: Some("0.01".to_string()),
        rental_usd_per_hour: None,
        rental_includes_power: false,
    };
    c.budget.daily = Some("25".to_string());
    for id in ["gpu:0", "gpu:1"] {
        c.resources.push(ResourceConsent {
            id: id.to_string(),
            markets: c.markets.clone(),
            ..Default::default()
        });
    }
    c
}

pub fn ledger_for(cfg: &AutoEarnConfig) -> SharedLedger {
    let zone = Zone::builtin(&cfg.budget.timezone).unwrap();
    match cfg.budget_policy("sim-operator") {
        Ok(p) => SharedLedger::new(BudgetLedger::new(p, zone)),
        Err(e) => SharedLedger::new(BudgetLedger::disabled(&e)),
    }
}

/// One simulated node. Live nodes get simulated canary evidence for their
/// approved candidate routes; shadow nodes get none and a write guard.
pub fn node(cfg: &AutoEarnConfig, name: &str, ledger: SharedLedger, shadow: bool) -> Sim {
    let mut s = sim_settings(cfg, name, !shadow);
    for v in Venue::EXTERNAL {
        s.commission_bps.insert(v, 0);
    }
    Sim::new(s, ledger, shadow)
}

pub fn inp(now: i64) -> TickInput {
    TickInput {
        now,
        available_cash: Some(usd("1000")),
        ..TickInput::default()
    }
}

/// A pass with native demand visible on one resource (0.40 an hour, 30% busy).
pub fn native_inp(now: i64, resource: &str) -> TickInput {
    let mut i = inp(now);
    i.native.insert(
        resource.to_string(),
        NativeView {
            rate_per_hour: usd("0.40"),
            utilization_bps: 3000,
        },
    );
    i
}

pub fn demand(id: &str, price: &str, hours: u64, now: i64) -> Demand {
    Demand {
        id: id.to_string(),
        venue: Venue::C0mpute,
        buyer: "buyer-1".to_string(),
        gpus: 1,
        min_vram_mib: 16_000,
        hours,
        accepted_price: usd(price),
        hold_ref: Some(format!("hold-{id}")),
        hold_expires_at: now + 900,
        deliver_by: now + (hours as i64 + 2) * 3600,
        external_ok: true,
        native_only: false,
        region: None,
        max_egress_gb: None,
        firm: true,
        hops: vec![],
    }
}

pub fn ask(venue: Venue, id: &str, per_hour: &str, setup: &str, now: i64) -> Quote {
    Quote {
        venue,
        side: MarketSide::Demand,
        external_id: id.to_string(),
        price_per_hour: usd(per_hour),
        setup: usd(setup),
        storage_per_hour: 0,
        egress_per_gb: 0,
        billing_increment_secs: 3600,
        hard_end_at: Some(now + 48 * 3600),
        expires_at: now + 600,
        observed_at: now,
        interruptible: false,
        fixed_reward: false,
        region: String::new(),
        summary: "1x 24 GB".to_string(),
        raw_price: format!("{per_hour} USD/h"),
        asset: "USD".to_string(),
    }
}

fn lock<T>(m: &std::sync::Mutex<T>) -> MutexGuard<'_, T> {
    match m.lock() {
        Ok(g) => g,
        Err(p) => p.into_inner(),
    }
}

pub fn lock_ledger(sim: &Sim) -> MutexGuard<'_, BudgetLedger> {
    lock(&sim.ledger.0)
}

pub fn lock_pay(sim: &Sim) -> MutexGuard<'_, PaymentsState> {
    lock(&sim.payments.0)
}

pub fn lock_dest(sim: &Sim) -> MutexGuard<'_, DestinationState> {
    lock(&sim.destination.0)
}
