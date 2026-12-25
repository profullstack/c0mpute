//! The node-side loop body: one [`Daemon::pass`] per refresh interval.
//!
//! The daemon owns a broker, the real adapters and the state directory. It
//! re-reads the operator's config on every pass (so `c0mpute markets pause`,
//! `resume`, `disable` and `budget set` take effect without a restart),
//! runs one broker pass and persists the result. It never prompts.
//!
//! It starts in shadow mode and stays there until both hold: the operator
//! set `[auto_earn.broker] mode = "live"`, and at least one route may write:
//! canary evidence for it is on file (`qualifications.json`), or it is an
//! export the operator listed in `canary_routes` to produce that evidence. In shadow mode every
//! transport is wrapped in the shadow guard, so no write can leave the node.

use std::collections::BTreeSet;

use crate::adapter::{MarketAdapter, ShadowGuard, Transport};
use crate::adapters;
use crate::broker::{
    Broker, BrokerSettings, BrokerState, BuyerPayments, Destination, TickInput, TickReport,
};
use crate::budget::{BudgetAuthority, NoAuthority};
use crate::config::AutoEarnConfig;
use crate::money::Micros;
use crate::resource::ResourceSpec;
use crate::routes::Qualification;
use crate::store::{FileLedger, QUALIFICATIONS_FILE, STATE_FILE, StateDir};
use crate::trade::Demand;
use crate::venue::Venue;

/// Buyer payments are not connected on a node: import demand reaches the
/// broker only through c0mpute.com's checkout, which this build does not
/// wire in. Every hold is invalid, so no import trade can start here.
pub struct NoPayments;

impl BuyerPayments for NoPayments {
    fn hold_is_valid(&self, _hold_ref: &str, _amount: Micros, _now: i64) -> bool {
        false
    }
    fn charge(
        &mut self,
        _hold_ref: &str,
        _amount: Micros,
        _idem_key: &str,
        _now: i64,
    ) -> Result<bool, String> {
        Err("buyer payments are not connected on this node".to_string())
    }
    fn release(&mut self, _hold_ref: &str, _now: i64) {}
}

pub struct NoDestination;

impl Destination for NoDestination {
    fn bind(
        &mut self,
        _demand: &Demand,
        _allocation_ref: &str,
        _now: i64,
    ) -> Result<String, String> {
        Err("job binding is not connected on this node".to_string())
    }
    fn delivered(&mut self, _demand_id: &str, _now: i64) -> Option<bool> {
        None
    }
}

/// Canary evidence on file, keeping only records that are sufficient.
pub fn load_qualifications(dir: &StateDir) -> Vec<Qualification> {
    match dir.read_json::<Vec<Qualification>>(QUALIFICATIONS_FILE) {
        Ok(Some(list)) => list.into_iter().filter(|q| q.is_sufficient()).collect(),
        _ => Vec::new(),
    }
}

/// The broker state as last persisted, if any.
pub fn load_state(dir: &StateDir) -> Option<BrokerState> {
    dir.read_json::<BrokerState>(STATE_FILE).ok().flatten()
}

/// Who enforces the budget for this node.
pub fn budget_authority(
    cfg: &AutoEarnConfig,
    dir: &StateDir,
    funding_account: &str,
    now: i64,
) -> (Box<dyn BudgetAuthority>, String) {
    let kind = cfg.budget.authority.trim().to_ascii_lowercase();
    if kind == "local" {
        let ledger = FileLedger::open(dir.clone());
        let note = match ledger.sync_policy(cfg.budget_policy(funding_account), now) {
            Ok(()) => "local ledger".to_string(),
            Err(e) => format!("local ledger; purchases disabled: {e}"),
        };
        (Box::new(ledger), note)
    } else {
        // The account authority lives on c0mpute.com (apps/web auto-earn
        // budget API). This build does not ship the node's client for it, so
        // a node on the account authority creates no purchase obligations.
        let reason = "the account budget authority is not connected on this node; set [auto_earn.budget] authority = \"local\" only if no other spender draws on this funding account".to_string();
        (
            Box::new(NoAuthority {
                reason: reason.clone(),
            }),
            reason,
        )
    }
}

pub struct Daemon {
    pub broker: Broker,
    pub dir: StateDir,
    pub shadow: bool,
    node: String,
    operator: String,
    paused: BTreeSet<Venue>,
    pub authority_note: String,
}

impl Daemon {
    /// Build the daemon. `transport_for` supplies the real transport for a
    /// market; in shadow mode each one is wrapped in the shadow guard here,
    /// not by the caller.
    pub fn start(
        cfg: &AutoEarnConfig,
        node: &str,
        operator: &str,
        dir: StateDir,
        resources: Vec<ResourceSpec>,
        transport_for: &mut dyn FnMut(Venue) -> Box<dyn Transport>,
        now: i64,
    ) -> Daemon {
        let qualifications = load_qualifications(&dir);
        let mut settings = BrokerSettings::from_config(cfg, node, operator);
        // The routes that may write: qualified ones, and an export the
        // operator put in its canary run.
        let writable: Vec<crate::routes::RouteKey> = qualifications
            .iter()
            .map(|q| q.route)
            .chain(settings.routes.canary.iter().copied())
            .filter(|r| {
                settings.routes.is_canary(*r) || qualifications.iter().any(|q| q.route == *r)
            })
            .collect();
        let shadow = !(cfg.is_live() && !writable.is_empty());
        for q in &qualifications {
            settings.qualifications.insert(q.route, q.clone());
        }
        if shadow {
            // Whatever the config says, nothing is live without evidence.
            settings.routes.live = false;
        }
        let state = load_state(&dir).unwrap_or_default();
        let (budget, authority_note) = budget_authority(cfg, &dir, operator, now);
        let mut broker = Broker::new(
            settings,
            state,
            budget,
            Box::new(NoPayments),
            Box::new(NoDestination),
        );
        for adapter in adapters::all() {
            let v = adapter.venue();
            let inner = transport_for(v);
            // A market no writable route touches keeps the guard, live or not.
            let touched = writable.iter().any(|r| r.src == v || r.dst == v);
            let transport: Box<dyn Transport> = if shadow || !touched {
                Box::new(ShadowGuard::new(inner))
            } else {
                inner
            };
            broker.add_venue(adapter, transport);
        }
        for spec in resources {
            broker.add_resource(spec, now);
        }
        let paused = broker.settings.routes.paused.iter().copied().collect();
        Daemon {
            broker,
            dir,
            shadow,
            node: node.to_string(),
            operator: operator.to_string(),
            paused,
            authority_note,
        }
    }

    /// Apply the operator's current config, run one broker pass, persist.
    pub fn pass(&mut self, cfg: &AutoEarnConfig, input: &TickInput) -> TickReport {
        let now = input.now;
        let qualifications = self.broker.settings.qualifications.clone();
        let mut settings = BrokerSettings::from_config(cfg, &self.node, &self.operator);
        settings.qualifications = qualifications;
        if self.shadow {
            settings.routes.live = false;
        }
        let now_paused: BTreeSet<Venue> = settings.routes.paused.iter().copied().collect();
        self.broker.settings = settings;
        for v in now_paused
            .difference(&self.paused)
            .copied()
            .collect::<Vec<_>>()
        {
            self.broker.pause(v, now);
        }
        for v in self
            .paused
            .difference(&now_paused)
            .copied()
            .collect::<Vec<_>>()
        {
            self.broker.resume(v, now);
        }
        self.paused = now_paused;
        if !cfg.enabled && !self.broker.state.stopped {
            self.broker.disable_all(now);
        } else if cfg.enabled && self.broker.state.stopped {
            self.broker.state.stopped = false;
        }
        let report = self.broker.tick(input);
        // The journal is an audit trail, not a growing liability: keep the
        // newest events in the state file.
        const JOURNAL_KEEP: usize = 20_000;
        let len = self.broker.state.journal.len();
        if len > JOURNAL_KEEP {
            self.broker.state.journal.drain(0..len - JOURNAL_KEEP);
        }
        if let Err(e) = self.dir.write_json(STATE_FILE, &self.broker.state) {
            self.broker.state.alerts.push(crate::broker::Alert {
                key: "state_write".to_string(),
                at: now,
                message: format!("could not persist state: {e}"),
            });
        }
        report
    }
}

/// Every real adapter, for commands that only read (`markets list`, `doctor`).
pub fn adapters() -> Vec<Box<dyn MarketAdapter>> {
    adapters::all()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::adapter::{Call, Reply, TransportError};
    use crate::resource::ResourceKind;
    use std::sync::{Arc, Mutex};

    #[derive(Clone, Default)]
    struct Recording(Arc<Mutex<Vec<Call>>>);

    impl Transport for Recording {
        fn call(&mut self, call: &Call) -> Result<Reply, TransportError> {
            self.0.lock().unwrap().push(call.clone());
            Err(TransportError::NotInstalled {
                program: "none".to_string(),
            })
        }
    }

    fn temp(name: &str) -> StateDir {
        let root = std::env::temp_dir().join(format!(
            "c0mpute-auto-earn-daemon-{}-{name}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        StateDir::new(root)
    }

    fn gpu() -> ResourceSpec {
        ResourceSpec {
            id: "gpu:0".to_string(),
            node: "n1".to_string(),
            kind: ResourceKind::Gpu,
            gpu_uuid: None,
            vram_mib: 24_000,
            cpu_milli: 0,
            ram_mib: 0,
            disk_gb: 0,
        }
    }

    #[test]
    fn a_fresh_node_runs_in_shadow_writes_nothing_and_persists_its_state() {
        let dir = temp("fresh");
        let mut cfg = AutoEarnConfig::default();
        cfg.enabled = true;
        cfg.broker.mode = "live".to_string();
        cfg.broker.enable_export = true;
        cfg.broker.approved_routes = vec!["c0mpute->vast".to_string()];
        let rec = Recording::default();
        let seen = rec.0.clone();
        let mut d = Daemon::start(
            &cfg,
            "n1",
            "acct",
            dir.clone(),
            vec![gpu()],
            &mut |_v| Box::new(rec.clone()),
            1000,
        );
        assert!(
            d.shadow,
            "live in the config is not enough: no canary evidence is on file"
        );
        for i in 0..5 {
            d.pass(
                &cfg,
                &TickInput {
                    now: 1000 + i * 60,
                    ..TickInput::default()
                },
            );
        }
        assert!(
            seen.lock().unwrap().iter().all(|c| !c.write),
            "a shadow daemon let a write through"
        );
        let state = load_state(&dir).expect("state persisted");
        assert_eq!(state.venues.len(), 7, "all seven adapters are attached");
        assert!(state.trades.is_empty());
        // The account authority is not connected: no purchase can be reserved.
        assert!(!d.broker.budget().status(2000).purchases_enabled);
        assert!(d.authority_note.contains("not connected"));
        // A restart picks the state back up.
        let d2 = Daemon::start(
            &cfg,
            "n1",
            "acct",
            dir.clone(),
            vec![gpu()],
            &mut |_v| Box::new(rec.clone()),
            3000,
        );
        assert_eq!(d2.broker.state.venues.len(), 7);
        let _ = std::fs::remove_dir_all(dir.root());
    }

    #[test]
    fn insufficient_canary_evidence_does_not_unlock_live_mode() {
        let dir = temp("thin");
        let route = crate::routes::RouteKey::parse("c0mpute->vast").unwrap();
        let mut thin = crate::sim::simulated_qualification(route);
        thin.observed_hours = 10;
        dir.write_json(QUALIFICATIONS_FILE, &vec![thin]).unwrap();
        assert!(load_qualifications(&dir).is_empty());
        let mut cfg = AutoEarnConfig::default();
        cfg.enabled = true;
        cfg.broker.mode = "live".to_string();
        let rec = Recording::default();
        let d = Daemon::start(
            &cfg,
            "n1",
            "acct",
            dir.clone(),
            vec![],
            &mut |_v| Box::new(rec.clone()),
            0,
        );
        assert!(d.shadow);
        let _ = std::fs::remove_dir_all(dir.root());
    }

    #[test]
    fn config_changes_apply_on_the_next_pass_without_a_restart() {
        let dir = temp("reload");
        let mut cfg = AutoEarnConfig::default();
        cfg.enabled = true;
        cfg.budget.authority = "local".to_string();
        cfg.budget.daily = Some("25".to_string());
        let rec = Recording::default();
        let mut d = Daemon::start(
            &cfg,
            "n1",
            "acct",
            dir.clone(),
            vec![gpu()],
            &mut |_v| Box::new(rec.clone()),
            1000,
        );
        d.pass(
            &cfg,
            &TickInput {
                now: 1000,
                ..TickInput::default()
            },
        );
        assert!(
            d.broker.budget().status(1000).purchases_enabled,
            "{}",
            d.authority_note
        );
        crate::ops::pause(&mut cfg, "golem").unwrap();
        d.pass(
            &cfg,
            &TickInput {
                now: 1060,
                ..TickInput::default()
            },
        );
        assert!(d.broker.settings.routes.paused.contains(&Venue::Golem));
        assert!(
            d.broker
                .state
                .journal
                .iter()
                .any(|e| e.kind == "market_paused" && e.subject == "golem")
        );
        crate::ops::disable_all(&mut cfg);
        d.pass(
            &cfg,
            &TickInput {
                now: 1120,
                ..TickInput::default()
            },
        );
        assert!(d.broker.state.stopped);
        cfg.enabled = true;
        d.pass(
            &cfg,
            &TickInput {
                now: 1180,
                ..TickInput::default()
            },
        );
        assert!(!d.broker.state.stopped);
        let _ = std::fs::remove_dir_all(dir.root());
    }
}
