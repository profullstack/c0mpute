//! `[auto_earn]`: the operator's one-time setup, in the node's config.toml.
//!
//! Everything defaults to off. A fresh or pre-existing install has
//! `enabled = false`, shadow mode, no approved routes, no direction switched
//! on and no budget: it lists nothing and buys nothing. Setup writes the
//! operator's explicit choices; the daemon only ever reads them.
//!
//! Amounts are decimal USD strings ("25", "0.50"), parsed strictly into
//! micro-USD. A malformed amount, an unknown zone or an unsupported option
//! does not fall back to a default: it disables purchases and is reported.

use serde::{Deserialize, Serialize};

use crate::budget::BudgetPolicy;
use crate::money::{Micros, parse_usd};
use crate::routes::{RouteKey, RoutePolicy};
use crate::tz::Weekday;
use crate::venue::Venue;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct AutoEarnConfig {
    /// The persisted opt-in. `c0mpute worker start --auto-earn` sets it for
    /// one run; `c0mpute markets setup` writes it.
    pub enabled: bool,
    pub markets: Vec<String>,
    pub refresh_seconds: u64,
    pub max_quote_age_seconds: u64,
    pub min_net_margin_bps: u64,
    pub switch_gain_bps: u64,
    pub min_dwell_seconds: u64,
    pub native_wins_ties: bool,
    pub max_locked_collateral_usd: String,
    pub max_external_lease_hours: u64,
    /// The pre-0.3.216 single daily limit. Read for migration only: it can
    /// lower the daily cap, never raise or create authority beyond itself.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub daily_budget_usd: Option<String>,
    /// Markets paused by `c0mpute markets pause <market>`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub paused: Vec<String>,
    /// Markets whose "permissionless protocol, no governing terms" caveat the
    /// operator acknowledged at setup.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub acknowledged: Vec<String>,
    pub broker: BrokerConfig,
    pub budget: BudgetConfig,
    pub costs: CostsConfig,
    pub storage: StorageConfig,
    /// Per-machine consent: which resource may be offered on which market.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub resources: Vec<ResourceConsent>,
    /// Secret references by credential name, never the secrets themselves:
    /// `vast-host = "file:~/.config/c0mpute/vast-host.key"` or
    /// `golem-appkey = "env:YAGNA_APPKEY"`. Resolved by the node at call time
    /// and redacted from every log.
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub credentials: std::collections::BTreeMap<String, String>,
}

impl Default for AutoEarnConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            markets: Venue::EXTERNAL
                .iter()
                .map(|v| v.as_str().to_string())
                .collect(),
            refresh_seconds: 60,
            max_quote_age_seconds: 180,
            min_net_margin_bps: 1500,
            switch_gain_bps: 1000,
            min_dwell_seconds: 900,
            native_wins_ties: true,
            max_locked_collateral_usd: "0.00".to_string(),
            max_external_lease_hours: 24,
            daily_budget_usd: None,
            paused: Vec::new(),
            acknowledged: Vec::new(),
            broker: BrokerConfig::default(),
            budget: BudgetConfig::default(),
            costs: CostsConfig::default(),
            storage: StorageConfig::default(),
            resources: Vec::new(),
            credentials: std::collections::BTreeMap::new(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct BrokerConfig {
    /// "shadow" (evaluate and journal, zero external writes) or "live".
    pub mode: String,
    /// Directed routes the operator approved ("c0mpute->vast"). Approving a
    /// route never approves its reverse.
    pub approved_routes: Vec<String>,
    /// Export routes that may run live before any canary evidence exists, to
    /// produce it. Needs `mode = "live"` and the route approved as well.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub canary_routes: Vec<String>,
    pub enable_import: bool,
    pub enable_export: bool,
    pub enable_cross_market: bool,
    pub require_backed_demand: bool,
    pub allow_speculative_rentals: bool,
    pub allow_automatic_renewal: bool,
}

impl Default for BrokerConfig {
    fn default() -> Self {
        Self {
            mode: "shadow".to_string(),
            approved_routes: Vec::new(),
            canary_routes: Vec::new(),
            enable_import: false,
            enable_export: false,
            enable_cross_market: false,
            require_backed_demand: true,
            allow_speculative_rentals: false,
            allow_automatic_renewal: false,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct BudgetConfig {
    pub currency: String,
    pub timezone: String,
    pub week_starts: String,
    /// Omitted: no additional limit. "0": no new spend. All three omitted:
    /// purchases disabled.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub daily: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub weekly: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub monthly: Option<String>,
    pub carry_forward: bool,
    pub reinvest_revenue: bool,
    /// Who enforces the caps: "account" (c0mpute.com, shared by every node on
    /// the account; the default) or "local" (this node alone, for a funding
    /// account no other spender can draw on).
    pub authority: String,
}

impl Default for BudgetConfig {
    fn default() -> Self {
        Self {
            currency: "USD".to_string(),
            timezone: "America/Los_Angeles".to_string(),
            week_starts: "monday".to_string(),
            daily: None,
            weekly: None,
            monthly: None,
            carry_forward: false,
            reinvest_revenue: false,
            authority: "account".to_string(),
        }
    }
}

/// One tariff window in local hours, `from_hour` inclusive to `to_hour`
/// exclusive (wrapping past midnight when `from_hour > to_hour`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TariffWindow {
    pub from_hour: u8,
    pub to_hour: u8,
    pub usd_per_kwh: String,
}

/// The operator's cost inputs. Nothing here has a default value: a missing
/// required input makes the resource ineligible. Free power is never assumed;
/// an operator with free power writes `power_usd_per_kwh = "0"`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct CostsConfig {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub power_usd_per_kwh: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub tariff: Vec<TariffWindow>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub idle_watts: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub load_watts: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bandwidth_usd_per_gb: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wear_usd_per_hour: Option<String>,
    /// What this machine itself costs to rent, if it is rented.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rental_usd_per_hour: Option<String>,
    /// The rental price already includes electricity: power is not charged twice.
    pub rental_includes_power: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CostModel {
    pub flat_per_kwh: Option<Micros>,
    /// (from_hour, to_hour, price per kWh).
    pub windows: Vec<(u8, u8, Micros)>,
    pub idle_watts: u32,
    pub load_watts: u32,
    pub bandwidth_per_gb: Micros,
    pub wear_per_hour: Micros,
    pub rental_per_hour: Micros,
    pub rental_includes_power: bool,
}

impl CostModel {
    /// The price of a kWh at a local hour of day.
    pub fn price_at(&self, local_hour: u8) -> Micros {
        let h = local_hour % 24;
        for (from, to, price) in &self.windows {
            let inside = if from <= to {
                h >= *from && h < *to
            } else {
                h >= *from || h < *to
            };
            if inside {
                return *price;
            }
        }
        self.flat_per_kwh.unwrap_or(0)
    }

    /// The highest tariff over a term starting at `local_hour` and lasting
    /// `hours`: a binding offer is priced for the worst hour it covers.
    pub fn peak_price(&self, local_hour: u8, hours: u64) -> Micros {
        let span = hours.clamp(1, 24);
        (0..span)
            .map(|i| self.price_at(((local_hour as u64 + i) % 24) as u8))
            .max()
            .unwrap_or(0)
    }

    fn power_cost(&self, watts: u32, per_kwh: Micros) -> Micros {
        if self.rental_includes_power {
            return 0;
        }
        // watts / 1000 kWh per hour, rounded up.
        (watts as u64 * per_kwh).div_ceil(1000)
    }

    /// All-in cost of an hour under load: electricity at the term's peak
    /// tariff, wear and the rental allocation.
    pub fn run_cost_per_hour(&self, local_hour: u8, term_hours: u64) -> Micros {
        self.power_cost(self.load_watts, self.peak_price(local_hour, term_hours))
            + self.wear_per_hour
            + self.rental_per_hour
    }

    /// Cost of an hour doing nothing.
    pub fn idle_cost_per_hour(&self, local_hour: u8) -> Micros {
        self.power_cost(self.idle_watts, self.price_at(local_hour)) + self.rental_per_hour
    }
}

impl CostsConfig {
    /// The cost model, or the list of required inputs that are missing or
    /// unreadable. Missing inputs make every resource ineligible.
    pub fn model(&self) -> Result<CostModel, Vec<String>> {
        let mut missing: Vec<String> = Vec::new();
        let mut amount = |name: &str, v: &Option<String>, required: bool| -> Micros {
            match v {
                Some(s) => match parse_usd(s) {
                    Ok(m) => m,
                    Err(e) => {
                        missing.push(format!("{name}: {e}"));
                        0
                    }
                },
                None => {
                    if required {
                        missing.push(format!("{name} is not set"));
                    }
                    0
                }
            }
        };
        let rental = amount("rental_usd_per_hour", &self.rental_usd_per_hour, false);
        let includes_power = self.rental_includes_power && self.rental_usd_per_hour.is_some();
        let has_tariff = !self.tariff.is_empty();
        let flat = if self.power_usd_per_kwh.is_some() || (!has_tariff && !includes_power) {
            Some(amount(
                "power_usd_per_kwh",
                &self.power_usd_per_kwh,
                !has_tariff && !includes_power,
            ))
        } else {
            None
        };
        let wear = amount("wear_usd_per_hour", &self.wear_usd_per_hour, true);
        let bandwidth = amount("bandwidth_usd_per_gb", &self.bandwidth_usd_per_gb, true);
        let mut windows = Vec::new();
        for w in &self.tariff {
            match parse_usd(&w.usd_per_kwh) {
                Ok(p) if w.from_hour < 24 && w.to_hour <= 24 => {
                    windows.push((w.from_hour, w.to_hour, p))
                }
                Ok(_) => missing.push(format!(
                    "tariff window {}-{}: hours must be 0-23",
                    w.from_hour, w.to_hour
                )),
                Err(e) => missing.push(format!("tariff window {}-{}: {e}", w.from_hour, w.to_hour)),
            }
        }
        if has_tariff && flat.is_none() {
            // A schedule must cover the whole day unless a flat rate backs it.
            for h in 0u8..24 {
                let covered = windows.iter().any(|(f, t, _)| {
                    if f <= t {
                        h >= *f && h < *t
                    } else {
                        h >= *f || h < *t
                    }
                });
                if !covered {
                    missing.push(format!(
                        "tariff schedule has no price for hour {h} and power_usd_per_kwh is not set"
                    ));
                    break;
                }
            }
        }
        let (idle, load) = if includes_power {
            (self.idle_watts.unwrap_or(0), self.load_watts.unwrap_or(0))
        } else {
            if self.idle_watts.is_none() {
                missing
                    .push("idle_watts is not set (measured or a conservative bound)".to_string());
            }
            if self.load_watts.is_none() {
                missing
                    .push("load_watts is not set (measured or a conservative bound)".to_string());
            }
            (self.idle_watts.unwrap_or(0), self.load_watts.unwrap_or(0))
        };
        if load < idle {
            missing.push("load_watts is lower than idle_watts".to_string());
        }
        if !missing.is_empty() {
            return Err(missing);
        }
        Ok(CostModel {
            flat_per_kwh: flat,
            windows,
            idle_watts: idle,
            load_watts: load,
            bandwidth_per_gb: bandwidth,
            wear_per_hour: wear,
            rental_per_hour: rental,
            rental_includes_power: includes_power,
        })
    }
}

/// Durable storage is a separate, long-term opt-in with its own policy.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct StorageConfig {
    /// Enroll dedicated persistent disk (Storj). Off unless set here.
    pub enabled: bool,
    /// Allow a supported graceful exit when the operator disables storage.
    /// Without it, disable keeps the node serving and never deletes data.
    pub allow_graceful_exit: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub disk: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct ResourceConsent {
    /// "gpu:0", "cpu", "disk:/mnt/storj".
    pub id: String,
    /// Markets this machine may be offered on.
    pub markets: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub min_payout_usd_per_hour: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_commitment_hours: Option<u64>,
    /// Keep this resource for native c0mpute work only.
    pub native_only: bool,
    /// The provider's own id for this machine, per market ("vast" = "41523"),
    /// found by setup. A market with no id here cannot list the machine.
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub external_ids: std::collections::BTreeMap<String, String>,
}

/// What a config check found. `blocks_purchases` issues stop all buying;
/// the rest are reported and the affected piece stays off.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct ConfigIssue {
    pub field: String,
    pub message: String,
    pub blocks_purchases: bool,
}

impl AutoEarnConfig {
    pub fn is_live(&self) -> bool {
        self.broker.mode.trim().eq_ignore_ascii_case("live")
    }

    /// The budget policy this config authorizes, or why it authorizes none.
    /// The legacy `daily_budget_usd` only ever lowers the daily cap.
    pub fn budget_policy(&self, funding_account: &str) -> Result<BudgetPolicy, String> {
        let b = &self.budget;
        if !b.currency.trim().eq_ignore_ascii_case("USD") {
            return Err(format!(
                "budget currency {:?} is not supported (USD only)",
                b.currency
            ));
        }
        if b.carry_forward {
            return Err(
                "budget.carry_forward is not supported: unused budget never carries over"
                    .to_string(),
            );
        }
        if b.reinvest_revenue {
            return Err(
                "budget.reinvest_revenue is not supported: earnings never raise a limit"
                    .to_string(),
            );
        }
        let week_starts = Weekday::parse(&b.week_starts)
            .ok_or_else(|| format!("budget.week_starts {:?} is not a weekday", b.week_starts))?;
        let parse = |name: &str, v: &Option<String>| -> Result<Option<Micros>, String> {
            match v {
                None => Ok(None),
                Some(s) => parse_usd(s)
                    .map(Some)
                    .map_err(|e| format!("budget.{name}: {e}")),
            }
        };
        let mut daily = parse("daily", &b.daily)?;
        let weekly = parse("weekly", &b.weekly)?;
        let monthly = parse("monthly", &b.monthly)?;
        if let Some(legacy) = &self.daily_budget_usd {
            let legacy = parse_usd(legacy).map_err(|e| format!("daily_budget_usd: {e}"))?;
            daily = Some(match daily {
                Some(d) => d.min(legacy),
                None => legacy,
            });
        }
        let collateral = parse_usd(&self.max_locked_collateral_usd)
            .map_err(|e| format!("max_locked_collateral_usd: {e}"))?;
        if funding_account.trim().is_empty() {
            return Err("no funding account: link this node to an account or set budget.authority = \"local\"".to_string());
        }
        Ok(BudgetPolicy {
            version: 1,
            funding_account: funding_account.to_string(),
            currency: "USD".to_string(),
            timezone: b.timezone.clone(),
            week_starts,
            daily,
            weekly,
            monthly,
            max_locked_collateral: collateral,
        })
    }

    /// The route gate's view of this config. Unknown markets and unreadable
    /// routes are dropped (and reported by [`validate`]), never guessed.
    pub fn route_policy(&self) -> RoutePolicy {
        let venues = |list: &[String]| -> Vec<Venue> {
            list.iter()
                .filter_map(|s| Venue::parse(s))
                .filter(|v| v.is_external())
                .collect()
        };
        RoutePolicy {
            enabled: self.enabled,
            live: self.is_live(),
            enable_import: self.broker.enable_import,
            enable_export: self.broker.enable_export,
            enable_cross_market: self.broker.enable_cross_market,
            approved: self
                .broker
                .approved_routes
                .iter()
                .filter_map(|s| RouteKey::parse(s).ok())
                .collect(),
            paused: venues(&self.paused),
            markets: venues(&self.markets),
            acknowledged: venues(&self.acknowledged),
            canary: self
                .broker
                .canary_routes
                .iter()
                .filter_map(|s| RouteKey::parse(s).ok())
                .collect(),
        }
    }

    pub fn validate(&self, funding_account: &str) -> Vec<ConfigIssue> {
        let mut out = Vec::new();
        let mut push = |field: &str, message: String, blocks: bool| {
            out.push(ConfigIssue {
                field: field.to_string(),
                message,
                blocks_purchases: blocks,
            });
        };
        let mode = self.broker.mode.trim().to_ascii_lowercase();
        if mode != "shadow" && mode != "live" {
            push(
                "broker.mode",
                format!(
                    "{:?} is neither \"shadow\" nor \"live\"; treated as shadow",
                    self.broker.mode
                ),
                false,
            );
        }
        for m in self
            .markets
            .iter()
            .chain(&self.paused)
            .chain(&self.acknowledged)
        {
            match Venue::parse(m) {
                Some(v) if v.is_external() => {}
                _ => push("markets", format!("unknown market {m:?}"), false),
            }
        }
        for r in &self.broker.approved_routes {
            match RouteKey::parse(r) {
                Ok(k) if k.is_self_trade() => push(
                    "broker.approved_routes",
                    format!("{r}: a market cannot trade with itself"),
                    false,
                ),
                Ok(_) => {}
                Err(e) => push("broker.approved_routes", e.to_string(), false),
            }
        }
        if let Err(e) = self.budget_policy(funding_account) {
            push("budget", e, true);
        } else if self.budget.daily.is_none()
            && self.budget.weekly.is_none()
            && self.budget.monthly.is_none()
            && self.daily_budget_usd.is_none()
        {
            push(
                "budget",
                "no daily, weekly or monthly limit is set: purchases are disabled".to_string(),
                true,
            );
        }
        if crate::tz::Zone::load(&self.budget.timezone).is_err() {
            push(
                "budget.timezone",
                format!(
                    "unknown time zone {:?}: purchases are disabled",
                    self.budget.timezone
                ),
                true,
            );
        }
        let authority = self.budget.authority.trim().to_ascii_lowercase();
        if authority != "account" && authority != "local" {
            push(
                "budget.authority",
                format!(
                    "{:?} is neither \"account\" nor \"local\": purchases are disabled",
                    self.budget.authority
                ),
                true,
            );
        }
        if self.broker.allow_speculative_rentals {
            push(
                "broker.allow_speculative_rentals",
                "speculative rentals are not implemented: every rental needs backed demand"
                    .to_string(),
                false,
            );
        }
        if self.broker.allow_automatic_renewal {
            push(
                "broker.allow_automatic_renewal",
                "automatic renewal is not implemented: every extension is a new trade decision"
                    .to_string(),
                false,
            );
        }
        if !self.broker.require_backed_demand {
            push(
                "broker.require_backed_demand",
                "cannot be turned off: a rental without backed demand is refused".to_string(),
                false,
            );
        }
        if let Err(missing) = self.costs.model() {
            for m in missing {
                push(
                    "costs",
                    format!("{m}: resources are ineligible until this is set"),
                    false,
                );
            }
        }
        if self.refresh_seconds == 0 {
            push("refresh_seconds", "must be at least 1".to_string(), false);
        }
        for r in &self.resources {
            if r.id.trim().is_empty() {
                push(
                    "resources",
                    "a resource consent has no id".to_string(),
                    false,
                );
            }
            if let Some(p) = &r.min_payout_usd_per_hour {
                if let Err(e) = parse_usd(p) {
                    push(
                        "resources",
                        format!("{}: min_payout_usd_per_hour: {e}", r.id),
                        false,
                    );
                }
            }
        }
        out
    }

    /// Markets the operator consented to for one resource. No consent entry
    /// means no market.
    pub fn consent_for(&self, resource_id: &str) -> Vec<Venue> {
        self.resources
            .iter()
            .filter(|r| r.id == resource_id && !r.native_only)
            .flat_map(|r| r.markets.iter().filter_map(|m| Venue::parse(m)))
            .filter(|v| v.is_external())
            .collect()
    }
}

/// The config example the operator docs and `c0mpute markets setup` print.
pub const EXAMPLE_TOML: &str = r#"[auto_earn]
enabled = false
markets = ["livepeer", "vast", "akash", "golem", "render", "storj", "salad"]
refresh_seconds = 60
max_quote_age_seconds = 180
min_net_margin_bps = 1500
switch_gain_bps = 1000
min_dwell_seconds = 900
native_wins_ties = true
max_locked_collateral_usd = "0.00"
max_external_lease_hours = 24

[auto_earn.broker]
mode = "shadow"
approved_routes = []
enable_import = false
enable_export = false
enable_cross_market = false
require_backed_demand = true
allow_speculative_rentals = false
allow_automatic_renewal = false

[auto_earn.budget]
currency = "USD"
timezone = "America/Los_Angeles"
week_starts = "monday"
daily = "0.00"
# weekly = "0.00"
# monthly = "0.00"
carry_forward = false
reinvest_revenue = false
authority = "account"

[auto_earn.costs]
# Required before any resource is eligible. Free power is never assumed.
# power_usd_per_kwh = "0.31"
# idle_watts = 60
# load_watts = 320
# wear_usd_per_hour = "0.01"
# bandwidth_usd_per_gb = "0"

[auto_earn.storage]
enabled = false
allow_graceful_exit = false
"#;

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Deserialize)]
    struct Wrapper {
        #[serde(default)]
        auto_earn: AutoEarnConfig,
    }

    fn costs() -> CostsConfig {
        CostsConfig {
            power_usd_per_kwh: Some("0.30".to_string()),
            tariff: vec![],
            idle_watts: Some(50),
            load_watts: Some(350),
            bandwidth_usd_per_gb: Some("0".to_string()),
            wear_usd_per_hour: Some("0.01".to_string()),
            rental_usd_per_hour: None,
            rental_includes_power: false,
        }
    }

    #[test]
    fn defaults_are_off_shadow_and_buy_nothing() {
        let c = AutoEarnConfig::default();
        assert!(!c.enabled && !c.is_live());
        assert!(
            !c.broker.enable_import && !c.broker.enable_export && !c.broker.enable_cross_market
        );
        assert!(c.broker.approved_routes.is_empty());
        assert!(
            c.broker.require_backed_demand
                && !c.broker.allow_speculative_rentals
                && !c.broker.allow_automatic_renewal
        );
        assert_eq!(c.markets.len(), 7);
        let p = c.budget_policy("acct").unwrap();
        assert!(!p.has_any_cap());
        assert!(c.validate("acct").iter().any(|i| i.blocks_purchases));
        let rp = c.route_policy();
        assert!(!rp.enabled && !rp.live && rp.approved.is_empty());
        // An old config file with no [auto_earn] section at all loads as the default.
        let json = serde_json::json!({});
        let w: Wrapper = serde_json::from_value(json).unwrap();
        assert_eq!(w.auto_earn, AutoEarnConfig::default());
    }

    #[test]
    fn an_omitted_period_is_no_limit_and_zero_forbids() {
        let mut c = AutoEarnConfig::default();
        c.budget.weekly = Some("100".to_string());
        let p = c.budget_policy("acct").unwrap();
        assert_eq!(
            (p.daily, p.weekly, p.monthly),
            (None, Some(100_000_000), None)
        );
        c.budget.daily = Some("0.00".to_string());
        assert_eq!(c.budget_policy("acct").unwrap().daily, Some(0));
        c.budget.monthly = Some("12,5".to_string());
        assert!(
            c.budget_policy("acct")
                .unwrap_err()
                .contains("budget.monthly")
        );
        assert!(
            c.validate("acct")
                .iter()
                .any(|i| i.field == "budget" && i.blocks_purchases)
        );
    }

    #[test]
    fn the_legacy_daily_field_migrates_without_expanding_authority() {
        let mut c = AutoEarnConfig::default();
        c.daily_budget_usd = Some("10".to_string());
        assert_eq!(c.budget_policy("acct").unwrap().daily, Some(10_000_000));
        c.budget.daily = Some("25".to_string());
        assert_eq!(
            c.budget_policy("acct").unwrap().daily,
            Some(10_000_000),
            "the old limit still binds"
        );
        c.budget.daily = Some("5".to_string());
        assert_eq!(c.budget_policy("acct").unwrap().daily, Some(5_000_000));
        // It creates no weekly or monthly authority.
        let p = c.budget_policy("acct").unwrap();
        assert_eq!((p.weekly, p.monthly), (None, None));
        c.daily_budget_usd = Some("lots".to_string());
        assert!(c.budget_policy("acct").is_err());
    }

    #[test]
    fn unsupported_budget_options_disable_purchases() {
        let mut c = AutoEarnConfig::default();
        c.budget.daily = Some("25".to_string());
        c.budget.carry_forward = true;
        assert!(c.budget_policy("acct").is_err());
        c.budget.carry_forward = false;
        c.budget.reinvest_revenue = true;
        assert!(c.budget_policy("acct").is_err());
        c.budget.reinvest_revenue = false;
        c.budget.currency = "EUR".to_string();
        assert!(c.budget_policy("acct").is_err());
        c.budget.currency = "USD".to_string();
        assert!(c.budget_policy("").is_err());
        c.budget.timezone = "Mars/Olympus".to_string();
        assert!(
            c.validate("acct")
                .iter()
                .any(|i| i.field == "budget.timezone" && i.blocks_purchases)
        );
    }

    #[test]
    fn missing_cost_inputs_make_resources_ineligible() {
        assert!(CostsConfig::default().model().is_err());
        let mut c = costs();
        assert!(c.model().is_ok());
        c.power_usd_per_kwh = None;
        let missing = c.model().unwrap_err();
        assert!(
            missing.iter().any(|m| m.contains("power_usd_per_kwh")),
            "free power is never assumed: {missing:?}"
        );
        c.power_usd_per_kwh = Some("0".to_string());
        assert_eq!(
            c.model().unwrap().run_cost_per_hour(12, 1),
            10_000,
            "explicit zero power leaves only wear"
        );
        c.load_watts = None;
        assert!(c.model().is_err());
    }

    #[test]
    fn costs_use_the_peak_tariff_of_the_binding_term() {
        let mut c = costs();
        c.tariff = vec![TariffWindow {
            from_hour: 16,
            to_hour: 21,
            usd_per_kwh: "0.60".to_string(),
        }];
        let m = c.model().unwrap();
        assert_eq!(m.price_at(12), 300_000);
        assert_eq!(m.price_at(16), 600_000);
        assert_eq!(m.price_at(21), 300_000);
        // 350 W at 0.30 is 0.105 an hour, plus 0.01 wear.
        assert_eq!(m.run_cost_per_hour(12, 1), 105_000 + 10_000);
        // A four-hour term from 14:00 reaches the 16:00 peak: priced at 0.60.
        assert_eq!(m.run_cost_per_hour(14, 4), 210_000 + 10_000);
        assert_eq!(m.idle_cost_per_hour(12), 15_000);
        // A rental that includes electricity is not charged for power again.
        let mut r = costs();
        r.rental_usd_per_hour = Some("0.20".to_string());
        r.rental_includes_power = true;
        r.power_usd_per_kwh = None;
        let m = r.model().unwrap();
        assert_eq!(m.run_cost_per_hour(18, 2), 200_000 + 10_000);
        // A schedule with a hole and no flat rate is incomplete.
        let mut holed = costs();
        holed.power_usd_per_kwh = None;
        holed.tariff = vec![TariffWindow {
            from_hour: 0,
            to_hour: 12,
            usd_per_kwh: "0.20".to_string(),
        }];
        assert!(holed.model().is_err());
        holed.tariff.push(TariffWindow {
            from_hour: 12,
            to_hour: 0,
            usd_per_kwh: "0.40".to_string(),
        });
        assert_eq!(holed.model().unwrap().price_at(23), 400_000);
    }

    #[test]
    fn route_policy_reads_only_what_parses_and_consent_is_per_machine() {
        let mut c = AutoEarnConfig::default();
        c.enabled = true;
        c.broker.enable_export = true;
        c.broker.approved_routes = vec![
            "c0mpute->vast".to_string(),
            "nonsense".to_string(),
            "vast->moon".to_string(),
        ];
        c.paused = vec!["golem".to_string()];
        let rp = c.route_policy();
        assert_eq!(rp.approved.len(), 1);
        assert_eq!(rp.paused, vec![Venue::Golem]);
        assert!(
            c.validate("acct")
                .iter()
                .filter(|i| i.field == "broker.approved_routes")
                .count()
                == 2
        );
        assert!(
            c.consent_for("gpu:0").is_empty(),
            "no consent entry means no market"
        );
        c.resources = vec![
            ResourceConsent {
                id: "gpu:0".to_string(),
                markets: vec!["vast".to_string(), "livepeer".to_string()],
                ..Default::default()
            },
            ResourceConsent {
                id: "gpu:1".to_string(),
                markets: vec!["vast".to_string()],
                native_only: true,
                ..Default::default()
            },
        ];
        assert_eq!(c.consent_for("gpu:0"), vec![Venue::Vast, Venue::Livepeer]);
        assert!(c.consent_for("gpu:1").is_empty());
    }

    #[test]
    fn the_example_config_is_the_default_plus_an_explicit_zero_daily_cap() {
        // The crate has no TOML parser of its own; c0mpute-core parses the
        // same text in its tests. Here: the example names every default key.
        for key in [
            "refresh_seconds = 60",
            "max_quote_age_seconds = 180",
            "min_net_margin_bps = 1500",
            "switch_gain_bps = 1000",
            "min_dwell_seconds = 900",
            "mode = \"shadow\"",
            "daily = \"0.00\"",
            "enable_import = false",
            "enable_export = false",
            "enable_cross_market = false",
        ] {
            assert!(EXAMPLE_TOML.contains(key), "{key}");
        }
    }
}
