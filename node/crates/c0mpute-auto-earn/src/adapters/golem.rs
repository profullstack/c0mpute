//! Golem adapter, written against yagna v0.18.2 (`golemsp`, ya-runtime-vm).
//! CPU capacity only: the adapter never advertises a GPU.
//!
//! Documentation read on 2026-12-22:
//! - <https://docs.golem.network/docs/providers/provider-installation>
//!   (`golemsp status` output, Docker and direct installs, `/dev/kvm`)
//! - <https://docs.golem.network/docs/providers/configuration/general>
//!   (`golemsp settings show` output, `golemsp settings set` options)
//! - <https://docs.golem.network/docs/providers/provider-faq> (a price change
//!   needs a provider restart and applies to new agreements only)
//! - <https://docs.golem.network/docs/providers/maintenance>
//! - <https://github.com/golemfactory/ya-client/blob/master/specs/payment-api.yaml>
//!   (invoices, payments, provider accounts; bearer app-key)
//! - <https://github.com/golemfactory/ya-client/blob/master/specs/market-api.yaml>
//!   (`GET /agreements`)
//! - <https://github.com/golemfactory/yagna/blob/master/.env-template>
//!   (the REST API listens on `http://127.0.0.1:7465` by default)
//!
//! Supply side only. Pricing is written with `golemsp settings set` and read
//! back with `golemsp settings show`; the adapter does not restart the
//! provider, because no graceful drain is documented, so a new price waits for
//! the operator's next restart. There is no documented way to stop offering
//! without stopping the provider, so withdraw and drain are unsupported.
//!
//! The demand side is blocked entirely: a requestor allocation is not an
//! enforced spending cap, and the resale clause of the User Interaction
//! Guidelines is unverified.

use std::collections::BTreeMap;

use serde_json::Value;

use crate::adapter::{
    AdapterError, Call, CapabilityMatrix, Ctx, DrainStatus, Enrollment, ExternalReceipt,
    ExternalReceiptKind, Health, Intent, InventoryItem, MarketAdapter, MarketSide, MatrixBuilder,
    Obligation, ObligationKind, Operation, Probe, Published, Quote, QuoteRequest, Reconciled,
    Reply, TransportError, Withdrawn, require_bounded,
};
use crate::adapters::util::{Fx, boolean, fresh_fx, json, safe_id, text, version_supported};
use crate::money::Micros;
use crate::tz::{DAY_SECS, Date};
use crate::venue::Venue;

const VENUE: Venue = Venue::Golem;

/// What `Published.reference` names: the provider's one price configuration.
pub const SETTINGS_REFERENCE: &str = "golemsp-settings";

/// The resource a Golem provider sells: the processor pool it was given.
pub const RESOURCE_ID: &str = "cpu";

/// The runtime preset the adapter sells and verifies.
const VM_PRESET: &str = "vm";

const ATTO: u128 = 1_000_000_000_000_000_000;
/// Prices are sent with six decimals of GLM, rounded up.
const PRICE_STEP: u128 = 1_000_000_000_000;
/// `golemsp settings show` prints binary floating point noise in the last digits.
const PRICE_TOLERANCE: u128 = 1_000_000_000;
const PAGE: usize = 100;
const MAX_PAGES: usize = 20;

const WHY_DEMAND: &str = "buying on Golem is blocked: a requestor allocation is not an enforced spending cap (only a dedicated wallet's \
balance bounds spend) and the resale clause of the User Interaction Guidelines is unverified";
const WHY_QUOTE: &str = "no documented interface returns other providers' prices: the provider docs point to the Golem Network Stats web \
page, whose API is not documented";
const WHY_WITHDRAW: &str = "no documented way to stop offering without stopping the provider; `golemsp stop` is not a graceful drain and is \
never called by the adapter";
const WHY_DRAIN: &str = "no graceful drain command is documented for a provider";
const RESTART_NOTE: &str = "the new price takes effect at the next provider restart and applies to new agreements only; the adapter does not \
restart the provider because no documented graceful drain exists";

#[derive(Clone, Debug)]
pub struct Config {
    /// The provider CLI.
    pub golemsp: String,
    /// The yagna REST API base (payment and market APIs).
    pub yagna_url: String,
    /// Name of the credential holding the yagna app-key (sent as a bearer token).
    pub app_key_credential: String,
    /// GLM/USD. Required, and fresh, to set a price; optional for reading.
    pub fx: Option<Fx>,
    /// The yagna version the adapter was written against.
    pub pinned_version: String,
    /// The longest an intent may run.
    pub max_hours: u64,
}

impl Default for Config {
    fn default() -> Self {
        Config {
            golemsp: "golemsp".to_string(),
            yagna_url: "http://127.0.0.1:7465".to_string(),
            app_key_credential: "golem_app_key".to_string(),
            fx: None,
            pinned_version: "0.18.2".to_string(),
            max_hours: 24,
        }
    }
}

pub struct Adapter {
    pub config: Config,
}

impl Adapter {
    pub fn new(config: Config) -> Self {
        Self { config }
    }

    fn api(&self, path_and_query: &str) -> Call {
        let url = format!(
            "{}{path_and_query}",
            self.config.yagna_url.trim_end_matches('/')
        );
        Call::get(VENUE, &url).with_credential(&self.config.app_key_credential)
    }

    fn show_call(&self) -> Call {
        Call::exec(VENUE, &self.config.golemsp, &["settings", "show"])
    }

    /// `golemsp settings set` for an hourly ask. The whole ask goes on the
    /// duration price (`--env-per-hour`): it is charged per hour an activity
    /// runs, whatever the CPU use, so the hourly ask is never undercut.
    fn set_call(&self, intent: &Intent, fx: Fx) -> Result<(Call, u128), AdapterError> {
        let Some(ask) = intent.ask_per_hour else {
            return Err(AdapterError::Unsafe {
                detail: "a price change needs an ask".to_string(),
            });
        };
        let glm = usd_to_glm_atto(ask, fx)?;
        let amount = glm_arg(glm);
        let call = Call::exec(
            VENUE,
            &self.config.golemsp,
            &[
                "settings",
                "set",
                "--starting-fee",
                "0",
                "--env-per-hour",
                &amount,
                "--cpu-per-hour",
                "0",
            ],
        )
        .writing(&intent.op_id);
        Ok((call, glm))
    }

    fn set_price(
        &mut self,
        cx: &mut Ctx<'_>,
        intent: &Intent,
        operation: Operation,
    ) -> Result<Published, AdapterError> {
        if intent.side != MarketSide::Supply {
            return unsupported(operation, intent.side, WHY_DEMAND);
        }
        if !cx.write_enabled {
            return Err(AdapterError::WriteDisabled {
                venue: VENUE,
                operation,
            });
        }
        require_bounded(intent, cx.now, self.config.max_hours)?;
        if let Some(id) = &intent.external_id {
            safe_id(id)?;
        }
        safe_id(&intent.op_id)?;
        let fx = fresh_fx(self.config.fx, "GLM", cx.now)?;
        let (call, glm) = self.set_call(intent, fx)?;
        // A timeout here propagates: the outcome is unknown and the broker reconciles.
        cx.call_ok(&call)?;

        let (verified, seen) = match cx.call(&self.show_call()) {
            Ok(reply) if reply.succeeded() => match parse_settings(&reply.body) {
                Ok(settings) => (
                    settings.vm_price_is(glm),
                    "read back with `golemsp settings show`".to_string(),
                ),
                Err(_) => (
                    false,
                    "`golemsp settings show` answered in an unrecognized shape".to_string(),
                ),
            },
            Ok(reply) => (
                false,
                format!("`golemsp settings show` exited with {}", reply.status),
            ),
            Err(e) => (false, format!("the read-back failed ({e})")),
        };
        let state = if verified {
            "price set and confirmed"
        } else {
            "price sent but not confirmed"
        };
        Ok(Published {
            reference: SETTINGS_REFERENCE.to_string(),
            verified,
            ask_per_hour: Some(glm_atto_to_usd(glm, fx)),
            note: format!(
                "{state}: {} GLM per hour, 0 GLM per cpu hour, 0 GLM for start ({seen}); {RESTART_NOTE}; \
                 golemsp has no end date for an offer, so the intent's end is enforced by the broker only",
                glm_arg(glm)
            ),
        })
    }

    fn status(&self, cx: &mut Ctx<'_>) -> Result<Reply, AdapterError> {
        cx.call(&Call::exec(VENUE, &self.config.golemsp, &["status"]))
    }

    /// Fetch every page of a list ordered by creation time.
    fn list(
        &self,
        cx: &mut Ctx<'_>,
        path: &str,
        limit_param: &str,
        since: i64,
        id_key: &str,
    ) -> Result<Vec<Value>, AdapterError> {
        let mut out: Vec<Value> = Vec::new();
        let mut seen: Vec<String> = Vec::new();
        let mut after = if since > 0 {
            Some(rfc3339_utc(since))
        } else {
            None
        };
        for _ in 0..MAX_PAGES {
            let mut url = format!(
                "{path}{}{limit_param}={PAGE}",
                if path.contains('?') { '&' } else { '?' }
            );
            if let Some(a) = &after {
                url.push_str(&format!("&afterTimestamp={}", query_timestamp(a)?));
            }
            let reply = cx.call_ok(&self.api(&url))?;
            let Value::Array(page) = json(&reply)? else {
                return Err(AdapterError::Parse {
                    detail: format!("{path} did not return a list"),
                });
            };
            let full = page.len() >= PAGE;
            let mut newest: Option<(i64, String)> = None;
            let mut fresh = 0;
            for item in page {
                let Some(id) = text(&item, &[id_key]) else {
                    return Err(AdapterError::Parse {
                        detail: format!("{path} item without {id_key}"),
                    });
                };
                if let Some(ts) = text(&item, &["timestamp"])
                    && let Some(at) = rfc3339(&ts)
                    && newest.as_ref().is_none_or(|(n, _)| at > *n)
                {
                    newest = Some((at, ts));
                }
                if !seen.contains(&id) {
                    seen.push(id);
                    out.push(item);
                    fresh += 1;
                }
            }
            match newest {
                Some((_, ts)) if full && fresh > 0 => after = Some(ts),
                _ => break,
            }
        }
        Ok(out)
    }
}

fn unsupported<T>(operation: Operation, side: MarketSide, reason: &str) -> Result<T, AdapterError> {
    Err(AdapterError::Unsupported {
        venue: VENUE,
        operation,
        side,
        reason: reason.to_string(),
    })
}

impl MarketAdapter for Adapter {
    fn venue(&self) -> Venue {
        VENUE
    }

    fn capabilities(&self, qualified: bool) -> CapabilityMatrix {
        let pinned = format!("yagna v{}", self.config.pinned_version);
        MatrixBuilder::new(VENUE, &pinned, qualified)
            .observe(MarketSide::Supply, Operation::Probe, "golemsp status: service, version, VM, driver, wallet and payment network")
            .observe(MarketSide::Supply, Operation::Capabilities, "static, from the Golem provider documentation")
            .observe(MarketSide::Supply, Operation::Health, "golemsp status: Service is running, VM valid, Driver Ok")
            .observe(MarketSide::Supply, Operation::Inventory, "golemsp settings show: shared cores, memory, disk and the price per preset")
            .observe(MarketSide::Supply, Operation::Plan, "the golemsp settings set argv a price change would run")
            .write(
                MarketSide::Supply,
                Operation::Publish,
                "golemsp settings set --starting-fee --env-per-hour --cpu-per-hour, read back with golemsp settings show; \
                 applies at the next provider restart",
            )
            .write(
                MarketSide::Supply,
                Operation::Amend,
                "golemsp settings set --starting-fee --env-per-hour --cpu-per-hour, read back with golemsp settings show; \
                 applies at the next provider restart, to new agreements only",
            )
            .observe(MarketSide::Supply, Operation::Obligations, "GET /market-api/v1/agreements?state=Approved")
            .observe(MarketSide::Supply, Operation::Receipts, "GET /payment-api/v1/invoices, /payments and /providerAccounts")
            .observe(MarketSide::Supply, Operation::Reconcile, "golemsp settings show: the current price (settings carry no operation id)")
            .blocked(MarketSide::Supply, Operation::Quote, WHY_QUOTE)
            .blocked(MarketSide::Supply, Operation::Withdraw, WHY_WITHDRAW)
            .blocked(MarketSide::Supply, Operation::Drain, WHY_DRAIN)
            .block_rest(MarketSide::Demand, WHY_DEMAND)
            .build()
    }

    fn set_rate(&mut self, asset: &str, fx: Fx) {
        if asset == "GLM" {
            self.config.fx = Some(fx);
        }
    }

    fn probe(&mut self, cx: &mut Ctx<'_>) -> Result<Probe, AdapterError> {
        let mut probe = Probe {
            venue: VENUE,
            installed: false,
            version: None,
            version_supported: false,
            enrollment: Enrollment::Unknown,
            account: None,
            eligible: false,
            blockers: Vec::new(),
            notes: vec![
                "the VM runtime needs /dev/kvm on the host; providing it is the operator's step, and `VM valid` in golemsp status is the documented sign that it works"
                    .to_string(),
                "CPU capacity only: the adapter never advertises a GPU on Golem".to_string(),
            ],
        };
        let reply = match self.status(cx) {
            Ok(reply) => reply,
            Err(AdapterError::Transport {
                error: TransportError::NotInstalled { .. },
            }) => {
                probe
                    .blockers
                    .push(format!("{} is not installed", self.config.golemsp));
                return Ok(probe);
            }
            Err(e) => return Err(e),
        };
        probe.installed = true;
        if !reply.succeeded() {
            probe
                .blockers
                .push(format!("golemsp status exited with {}", reply.status));
            return Ok(probe);
        }
        let status = parse_status(&reply.body);
        probe.version = status.version.clone();
        match &status.version {
            Some(v) => {
                probe.version_supported = version_supported(v, &self.config.pinned_version);
                if !probe.version_supported {
                    probe.blockers.push(format!(
                        "yagna {v} is not the supported line (pinned {})",
                        self.config.pinned_version
                    ));
                }
            }
            None => probe
                .blockers
                .push("golemsp status shows no Version".to_string()),
        }
        probe.account = status.wallet.clone();
        if let Some(n) = &status.network {
            probe.notes.push(format!("payment network: {n}"));
        }
        probe.blockers.extend(status.problems());
        match status.network.as_deref() {
            Some("mainnet") => {}
            Some(other) => probe.blockers.push(format!(
                "the provider is paid on {other}: only mainnet GLM has value"
            )),
            None => probe
                .blockers
                .push("golemsp status shows no payment network".to_string()),
        }
        if status.wallet.is_none() {
            probe
                .blockers
                .push("golemsp status shows no wallet address".to_string());
        }
        // Golem has no enrollment step: a running provider with a wallet is in.
        if status.running() && status.wallet.is_some() {
            probe.enrollment = Enrollment::Approved;
        }
        probe.eligible = probe.blockers.is_empty();
        Ok(probe)
    }

    fn health(&mut self, cx: &mut Ctx<'_>) -> Result<Health, AdapterError> {
        let reply = self.status(cx)?;
        if !reply.succeeded() {
            return Ok(Health {
                ok: false,
                detail: format!("golemsp status exited with {}", reply.status),
            });
        }
        let problems = parse_status(&reply.body).problems();
        if problems.is_empty() {
            Ok(Health {
                ok: true,
                detail: "Service is running, VM valid, Driver Ok".to_string(),
            })
        } else {
            Ok(Health {
                ok: false,
                detail: problems.join("; "),
            })
        }
    }

    fn inventory(
        &mut self,
        cx: &mut Ctx<'_>,
        side: MarketSide,
    ) -> Result<Vec<InventoryItem>, AdapterError> {
        if side == MarketSide::Demand {
            return unsupported(Operation::Inventory, side, WHY_DEMAND);
        }
        let settings = parse_settings(&cx.call_ok(&self.show_call())?.body)?;
        let status_reply = self.status(cx)?;
        let status = if status_reply.succeeded() {
            parse_status(&status_reply.body)
        } else {
            Status::default()
        };
        let vm = settings.presets.iter().find(|p| p.name == VM_PRESET);
        // The hourly figure is the duration price alone; CPU time is extra and depends on use.
        let ask_per_hour = match (vm, fresh_fx(self.config.fx, "GLM", cx.now)) {
            (Some(p), Ok(fx)) => Some(glm_atto_to_usd(p.per_hour, fx)),
            _ => None,
        };
        let prices: Vec<String> = settings
            .presets
            .iter()
            .map(|p| {
                format!(
                    "{}: {} GLM per cpu hour, {} GLM per hour, {} GLM for start",
                    p.name,
                    glm_arg(p.per_cpu_hour),
                    glm_arg(p.per_hour),
                    glm_arg(p.for_start)
                )
            })
            .collect();
        let name = settings
            .node_name
            .clone()
            .or(status.node_name.clone())
            .unwrap_or_else(|| "golem-provider".to_string());
        Ok(vec![InventoryItem {
            external_id: name.clone(),
            label: name,
            listed: status.running(),
            ask_per_hour,
            occupied: status.in_progress.unwrap_or(0) > 0,
            end_at: None,
            detail: format!(
                "cores {}, memory {}, disk {}; {}",
                settings.cores.as_deref().unwrap_or("?"),
                settings.memory.as_deref().unwrap_or("?"),
                settings.disk.as_deref().unwrap_or("?"),
                prices.join("; ")
            ),
        }])
    }

    fn quote(&mut self, _cx: &mut Ctx<'_>, req: &QuoteRequest) -> Result<Vec<Quote>, AdapterError> {
        match req.side {
            MarketSide::Supply => unsupported(Operation::Quote, req.side, WHY_QUOTE),
            MarketSide::Demand => unsupported(Operation::Quote, req.side, WHY_DEMAND),
        }
    }

    /// The calls `publish` would make. `plan` has no clock, so it needs a
    /// configured GLM rate but cannot check its age; `publish` does.
    fn plan(&self, intent: &Intent) -> Result<Vec<Call>, AdapterError> {
        if intent.side != MarketSide::Supply {
            return unsupported(Operation::Plan, intent.side, WHY_DEMAND);
        }
        if let Some(id) = &intent.external_id {
            safe_id(id)?;
        }
        safe_id(&intent.op_id)?;
        let observed_at = self.config.fx.map(|f| f.observed_at).unwrap_or(0);
        let fx = fresh_fx(self.config.fx, "GLM", observed_at)?;
        let (call, _) = self.set_call(intent, fx)?;
        Ok(vec![call, self.show_call()])
    }

    fn publish(&mut self, cx: &mut Ctx<'_>, intent: &Intent) -> Result<Published, AdapterError> {
        self.set_price(cx, intent, Operation::Publish)
    }

    fn amend(
        &mut self,
        cx: &mut Ctx<'_>,
        reference: &str,
        intent: &Intent,
    ) -> Result<Published, AdapterError> {
        if intent.side == MarketSide::Supply && reference != SETTINGS_REFERENCE {
            return Err(AdapterError::Unsafe {
                detail: format!("{reference:?} is not the provider's price configuration"),
            });
        }
        self.set_price(cx, intent, Operation::Amend)
    }

    fn withdraw(
        &mut self,
        _cx: &mut Ctx<'_>,
        side: MarketSide,
        _reference: &str,
        _op_id: &str,
    ) -> Result<Withdrawn, AdapterError> {
        match side {
            MarketSide::Supply => unsupported(Operation::Withdraw, side, WHY_WITHDRAW),
            MarketSide::Demand => unsupported(Operation::Withdraw, side, WHY_DEMAND),
        }
    }

    fn obligations(
        &mut self,
        cx: &mut Ctx<'_>,
        side: MarketSide,
    ) -> Result<Vec<Obligation>, AdapterError> {
        if side == MarketSide::Demand {
            return unsupported(Operation::Obligations, side, WHY_DEMAND);
        }
        let reply = cx.call_ok(&self.api("/market-api/v1/agreements?state=Approved"))?;
        let Value::Array(items) = json(&reply)? else {
            return Err(AdapterError::Parse {
                detail: "the agreement list is not a list".to_string(),
            });
        };
        let mut out = Vec::new();
        for item in &items {
            let Some(id) = text(item, &["id"]) else {
                return Err(AdapterError::Parse {
                    detail: "agreement without an id".to_string(),
                });
            };
            let approved = text(item, &["approveTs", "approvedDate"]).and_then(|t| rfc3339(&t));
            let created = text(item, &["creationTs", "timestamp"]).and_then(|t| rfc3339(&t));
            let role = text(item, &["role"]).unwrap_or_else(|| "unknown".to_string());
            out.push(Obligation {
                reference: id,
                kind: ObligationKind::Agreement,
                side: MarketSide::Supply,
                // One provider sells one pool, so every agreement is on it.
                external_id: Some(RESOURCE_ID.to_string()),
                binding: true,
                started_at: approved.or(created),
                ends_at: None,
                rate_per_hour: None,
                // golemsp cannot label an agreement with our operation id.
                owner_op: None,
                detail: format!(
                    "approved agreement, our role: {role}; it keeps the price it was agreed at"
                ),
            });
        }
        // A running provider offers its price configuration to every
        // requestor: that standing offer is what `publish` created.
        let settings = parse_settings(&cx.call_ok(&self.show_call())?.body)?;
        if let Some(vm) = settings.presets.iter().find(|p| p.name == VM_PRESET) {
            out.push(Obligation {
                reference: SETTINGS_REFERENCE.to_string(),
                kind: ObligationKind::Offer,
                side: MarketSide::Supply,
                external_id: Some(RESOURCE_ID.to_string()),
                binding: false,
                started_at: None,
                ends_at: None,
                rate_per_hour: fresh_fx(self.config.fx, "GLM", cx.now)
                    .ok()
                    .map(|fx| glm_atto_to_usd(vm.per_hour, fx)),
                owner_op: None,
                detail: "the provider's standing offer at its configured price".to_string(),
            });
        }
        Ok(out)
    }

    fn drain(
        &mut self,
        _cx: &mut Ctx<'_>,
        side: MarketSide,
        _op_id: &str,
    ) -> Result<DrainStatus, AdapterError> {
        match side {
            MarketSide::Supply => unsupported(Operation::Drain, side, WHY_DRAIN),
            MarketSide::Demand => unsupported(Operation::Drain, side, WHY_DEMAND),
        }
    }

    fn receipts(
        &mut self,
        cx: &mut Ctx<'_>,
        side: MarketSide,
        since: i64,
    ) -> Result<Vec<ExternalReceipt>, AdapterError> {
        if side == MarketSide::Demand {
            return unsupported(Operation::Receipts, side, WHY_DEMAND);
        }
        // Which token each payment platform settles in: only real GLM is given a USD value.
        let accounts_reply = cx.call_ok(&self.api("/payment-api/v1/providerAccounts"))?;
        let Value::Array(accounts) = json(&accounts_reply)? else {
            return Err(AdapterError::Parse {
                detail: "the provider account list is not a list".to_string(),
            });
        };
        let mut tokens: BTreeMap<String, String> = BTreeMap::new();
        for a in &accounts {
            if let (Some(platform), Some(token)) = (text(a, &["platform"]), text(a, &["token"]))
                && boolean(a, &["receive"]) != Some(false)
            {
                tokens.insert(platform, token);
            }
        }
        let fx = fresh_fx(self.config.fx, "GLM", cx.now).ok();
        let now = cx.now;
        let value = |platform: &str, amount: &str| -> (String, Option<Micros>, Option<i64>) {
            match tokens.get(platform) {
                Some(token) if token == "GLM" => match (fx, parse_glm(amount)) {
                    (Some(fx), Some(atto)) => (
                        "GLM".to_string(),
                        Some(glm_atto_to_usd(atto, fx)),
                        Some(now),
                    ),
                    _ => ("GLM".to_string(), None, None),
                },
                Some(token) => (token.clone(), None, None),
                None => (platform.to_string(), None, None),
            }
        };

        let mut out = Vec::new();
        for inv in self.list(
            cx,
            "/payment-api/v1/invoices",
            "maxItems",
            since,
            "invoiceId",
        )? {
            let field = |k: &str| {
                text(&inv, &[k]).ok_or_else(|| AdapterError::Parse {
                    detail: format!("invoice without {k}"),
                })
            };
            let (id, agreement, amount, status) = (
                field("invoiceId")?,
                field("agreementId")?,
                field("amount")?,
                field("status")?,
            );
            let platform = field("paymentPlatform")?;
            let at = rfc3339(&field("timestamp")?).ok_or_else(|| AdapterError::Parse {
                detail: "invoice timestamp is not RFC 3339".to_string(),
            })?;
            let settled = match status.as_str() {
                "SETTLED" => true,
                "ISSUED" | "RECEIVED" | "ACCEPTED" | "REJECTED" | "FAILED" => false,
                // A cancelled invoice is void: nothing is owed.
                "CANCELLED" => continue,
                other => {
                    return Err(AdapterError::Parse {
                        detail: format!("unknown invoice status {other:?}"),
                    });
                }
            };
            if parse_glm(&amount).is_none() {
                return Err(AdapterError::Parse {
                    detail: format!("invoice amount {amount:?} is not a decimal"),
                });
            }
            let (asset, usd, converted_at) = value(&platform, &amount);
            out.push(ExternalReceipt {
                id: format!("golem:invoice:{id}"),
                venue: VENUE,
                kind: ExternalReceiptKind::Earning,
                reference: agreement,
                asset,
                amount_raw: amount,
                usd,
                converted_at,
                at,
                billable_secs: 0,
                settled,
                payout_ref: None,
            });
        }
        for pay in self.list(
            cx,
            "/payment-api/v1/payments?timeout=0",
            "maxEvents",
            since,
            "paymentId",
        )? {
            let field = |k: &str| {
                text(&pay, &[k]).ok_or_else(|| AdapterError::Parse {
                    detail: format!("payment without {k}"),
                })
            };
            let (id, amount, platform) = (
                field("paymentId")?,
                field("amount")?,
                field("paymentPlatform")?,
            );
            let at = rfc3339(&field("timestamp")?).ok_or_else(|| AdapterError::Parse {
                detail: "payment timestamp is not RFC 3339".to_string(),
            })?;
            if parse_glm(&amount).is_none() {
                return Err(AdapterError::Parse {
                    detail: format!("payment amount {amount:?} is not a decimal"),
                });
            }
            let agreement = pay
                .get("agreementPayments")
                .and_then(Value::as_array)
                .and_then(|a| a.iter().find_map(|p| text(p, &["agreementId"])))
                .unwrap_or_else(|| id.clone());
            let (asset, usd, converted_at) = value(&platform, &amount);
            out.push(ExternalReceipt {
                id: format!("golem:payment:{id}"),
                venue: VENUE,
                kind: ExternalReceiptKind::Payout,
                reference: agreement,
                asset,
                amount_raw: amount,
                usd,
                converted_at,
                at,
                billable_secs: 0,
                settled: true,
                payout_ref: Some(id),
            });
        }
        Ok(out)
    }

    fn reconcile(
        &mut self,
        cx: &mut Ctx<'_>,
        side: MarketSide,
        _op_id: &str,
    ) -> Result<Reconciled, AdapterError> {
        if side == MarketSide::Demand {
            return unsupported(Operation::Reconcile, side, WHY_DEMAND);
        }
        let settings = parse_settings(&cx.call_ok(&self.show_call())?.body)?;
        let price = match settings.presets.iter().find(|p| p.name == VM_PRESET) {
            Some(p) => format!(
                "vm preset: {} GLM per hour, {} GLM per cpu hour, {} GLM for start",
                glm_arg(p.per_hour),
                glm_arg(p.per_cpu_hour),
                glm_arg(p.for_start)
            ),
            None => "no vm preset is configured".to_string(),
        };
        Ok(Reconciled {
            // golemsp settings carry no operation id, so no write can be attributed.
            exists: false,
            reference: Some(SETTINGS_REFERENCE.to_string()),
            state: format!(
                "{price}; settings set writes absolute values, so sending it again is safe"
            ),
        })
    }
}

// ---- golemsp status ---------------------------------------------------------

/// The fields of the `golemsp status` box the provider docs show.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct Status {
    service: Option<String>,
    version: Option<String>,
    node_name: Option<String>,
    vm: Option<String>,
    driver: Option<String>,
    wallet: Option<String>,
    network: Option<String>,
    in_progress: Option<i64>,
}

impl Status {
    fn running(&self) -> bool {
        self.service.as_deref() == Some("is running")
    }

    /// The docs: "A healthy node reports Service is running, VM valid and Driver Ok".
    fn problems(&self) -> Vec<String> {
        let mut out = Vec::new();
        let mut check = |label: &str, found: &Option<String>, want: &str| {
            if found.as_deref() != Some(want) {
                out.push(match found {
                    Some(f) => format!("golemsp status: {label} {f} (expected {want})"),
                    None => format!("golemsp status shows no {label} line"),
                });
            }
        };
        check("Service", &self.service, "is running");
        check("VM", &self.vm, "valid");
        check("Driver", &self.driver, "Ok");
        out
    }
}

fn parse_status(body: &str) -> Status {
    let mut s = Status::default();
    for line in body.lines() {
        for cell in line.split(['│', '┌', '┐', '└', '┘', '├', '┤', '┬', '┴', '┼', '─', '|'])
        {
            let cell = cell.trim();
            if cell.is_empty() {
                continue;
            }
            let field = |key: &str| -> Option<String> {
                let rest = cell.strip_prefix(key)?;
                if !rest.starts_with(char::is_whitespace) {
                    return None;
                }
                let rest = rest.trim();
                if rest.is_empty() {
                    None
                } else {
                    Some(rest.to_string())
                }
            };
            if let Some(v) = field("Service") {
                s.service = Some(v);
            } else if let Some(v) = field("Version") {
                s.version = Some(v);
            } else if let Some(v) = field("Node Name") {
                s.node_name = Some(v);
            } else if let Some(v) = field("VM") {
                s.vm = Some(v);
            } else if let Some(v) = field("Driver") {
                s.driver = Some(v);
            } else if let Some(v) = field("network") {
                s.network = Some(v);
            } else if let Some(v) = field("last 1h in progress") {
                s.in_progress = v.parse::<i64>().ok();
            } else if cell.len() == 42
                && cell.starts_with("0x")
                && cell.chars().skip(2).all(|c| c.is_ascii_hexdigit())
            {
                s.wallet = Some(cell.to_string());
            }
        }
    }
    s
}

// ---- golemsp settings show --------------------------------------------------

#[derive(Clone, Debug, PartialEq, Eq)]
struct Preset {
    name: String,
    per_cpu_hour: u128,
    per_hour: u128,
    for_start: u128,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct Settings {
    node_name: Option<String>,
    cores: Option<String>,
    memory: Option<String>,
    disk: Option<String>,
    presets: Vec<Preset>,
}

impl Settings {
    /// The vm preset charges exactly `glm` per hour and nothing else.
    fn vm_price_is(&self, glm: u128) -> bool {
        let close = |a: u128, b: u128| a.abs_diff(b) <= PRICE_TOLERANCE;
        self.presets.iter().any(|p| {
            p.name == VM_PRESET
                && close(p.per_hour, glm)
                && close(p.per_cpu_hour, 0)
                && close(p.for_start, 0)
        })
    }
}

/// Parse the text the configuration page shows for `golemsp settings show`.
/// Anything else is a parse error: the format is documented by example only.
fn parse_settings(body: &str) -> Result<Settings, AdapterError> {
    let bad = |detail: String| AdapterError::Parse { detail };
    let mut s = Settings::default();
    let mut current: Option<(String, [Option<u128>; 3])> = None;
    let finish = |current: &mut Option<(String, [Option<u128>; 3])>,
                  s: &mut Settings|
     -> Result<(), AdapterError> {
        if let Some((name, [cpu, hour, start])) = current.take() {
            match (cpu, hour, start) {
                (Some(per_cpu_hour), Some(per_hour), Some(for_start)) => s.presets.push(Preset {
                    name,
                    per_cpu_hour,
                    per_hour,
                    for_start,
                }),
                _ => {
                    return Err(AdapterError::Parse {
                        detail: format!("pricing for preset {name:?} is incomplete"),
                    });
                }
            }
        }
        Ok(())
    };
    for line in body.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        if let Some(rest) = line.strip_prefix("Pricing for preset") {
            finish(&mut current, &mut s)?;
            let name = rest.trim().trim_end_matches(':').trim().trim_matches('"');
            if name.is_empty() {
                return Err(bad("a pricing block names no preset".to_string()));
            }
            current = Some((name.to_string(), [None, None, None]));
        } else if let Some((_, slots)) = current.as_mut() {
            let (amount, what) = line
                .split_once(" GLM ")
                .ok_or_else(|| bad(format!("unrecognized pricing line {line:?}")))?;
            let atto = parse_glm(amount.trim())
                .ok_or_else(|| bad(format!("{amount:?} is not a GLM amount")))?;
            let slot = match what.trim() {
                "per cpu hour" => 0,
                "per hour" => 1,
                "for start" => 2,
                other => return Err(bad(format!("unrecognized price kind {other:?}"))),
            };
            if let Some(v) = slots.get_mut(slot) {
                *v = Some(atto);
            }
        } else if let Some(v) = line.strip_prefix("node name:") {
            s.node_name = Some(v.trim().trim_matches('"').to_string());
        } else if let Some(v) = line.strip_prefix("cores:") {
            s.cores = Some(v.trim().to_string());
        } else if let Some(v) = line.strip_prefix("memory:") {
            s.memory = Some(v.trim().to_string());
        } else if let Some(v) = line.strip_prefix("disk:") {
            s.disk = Some(v.trim().to_string());
        }
    }
    finish(&mut current, &mut s)?;
    if s.presets.is_empty() {
        return Err(bad("golemsp settings show lists no pricing".to_string()));
    }
    Ok(s)
}

// ---- GLM amounts --------------------------------------------------------------

/// A non-negative decimal GLM amount as atto-GLM. Digits past the 18th are dropped.
fn parse_glm(s: &str) -> Option<u128> {
    let s = s.trim();
    let (whole, frac) = s.split_once('.').unwrap_or((s, ""));
    if whole.is_empty()
        || whole.len() > 18
        || !whole.chars().all(|c| c.is_ascii_digit())
        || !frac.chars().all(|c| c.is_ascii_digit())
    {
        return None;
    }
    let mut atto = whole.parse::<u128>().ok()?.checked_mul(ATTO)?;
    let mut scale = ATTO / 10;
    for c in frac.chars().take(18) {
        atto += c.to_digit(10)? as u128 * scale;
        scale /= 10;
    }
    Some(atto)
}

/// Atto-GLM as a plain decimal argument ("0.4", "12", "0.000001").
fn glm_arg(atto: u128) -> String {
    let whole = atto / ATTO;
    let frac = atto % ATTO;
    if frac == 0 {
        return whole.to_string();
    }
    let mut digits = format!("{frac:018}");
    while digits.ends_with('0') {
        digits.pop();
    }
    format!("{whole}.{digits}")
}

/// A USD hourly ask as GLM, rounded up to six decimals so the ask is never undercut.
fn usd_to_glm_atto(ask: Micros, fx: Fx) -> Result<u128, AdapterError> {
    if fx.usd_micros_per_unit == 0 {
        return Err(AdapterError::Unsafe {
            detail: "the GLM conversion rate is zero".to_string(),
        });
    }
    let rate = fx.usd_micros_per_unit as u128;
    let atto = (ask as u128 * ATTO).div_ceil(rate);
    Ok(atto.div_ceil(PRICE_STEP) * PRICE_STEP)
}

fn glm_atto_to_usd(atto: u128, fx: Fx) -> Micros {
    let micros = atto.saturating_mul(fx.usd_micros_per_unit as u128) / ATTO;
    Micros::try_from(micros).unwrap_or(Micros::MAX)
}

// ---- time ---------------------------------------------------------------------

/// Seconds since the epoch as an RFC 3339 UTC timestamp.
fn rfc3339_utc(t: i64) -> String {
    let days = t.div_euclid(DAY_SECS);
    let secs = t.rem_euclid(DAY_SECS);
    let d = Date::from_days(days);
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}Z",
        d.year,
        d.month,
        d.day,
        secs / 3600,
        secs % 3600 / 60,
        secs % 60
    )
}

/// A provider timestamp as a query value: refused unless it is a plain
/// RFC 3339 token, with `+` and `:` percent-encoded.
fn query_timestamp(ts: &str) -> Result<String, AdapterError> {
    if rfc3339(ts).is_none()
        || !ts
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | ':' | '.' | '+'))
    {
        return Err(AdapterError::Unsafe {
            detail: format!("refusing to use {ts:?} as a timestamp"),
        });
    }
    Ok(ts.replace('+', "%2B").replace(':', "%3A"))
}

/// An RFC 3339 timestamp as seconds since the epoch (fractions dropped).
fn rfc3339(s: &str) -> Option<i64> {
    let s = s.trim();
    let b = s.as_bytes();
    if b.len() < 20
        || b.get(4) != Some(&b'-')
        || b.get(7) != Some(&b'-')
        || b.get(13) != Some(&b':')
        || b.get(16) != Some(&b':')
    {
        return None;
    }
    if !matches!(b.get(10), Some(b'T') | Some(b't')) {
        return None;
    }
    let num = |from: usize, to: usize| s.get(from..to).and_then(|p| p.parse::<i64>().ok());
    let (year, month, day) = (num(0, 4)?, num(5, 7)?, num(8, 10)?);
    let (hour, minute, second) = (num(11, 13)?, num(14, 16)?, num(17, 19)?);
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || hour > 23
        || minute > 59
        || second > 60
    {
        return None;
    }
    let mut rest = s.get(19..)?;
    if let Some(frac) = rest.strip_prefix('.') {
        let digits = frac.chars().take_while(|c| c.is_ascii_digit()).count();
        if digits == 0 {
            return None;
        }
        rest = frac.get(digits..)?;
    }
    let offset = match rest {
        "Z" | "z" => 0,
        _ => {
            let sign = match rest.chars().next()? {
                '+' => 1,
                '-' => -1,
                _ => return None,
            };
            if rest.len() != 6 || rest.as_bytes().get(3) != Some(&b':') {
                return None;
            }
            let h = rest.get(1..3)?.parse::<i64>().ok()?;
            let m = rest.get(4..6)?.parse::<i64>().ok()?;
            sign * (h * 3600 + m * 60)
        }
    };
    let days = Date::new(year as i32, month as u32, day as u32).to_days();
    Some(days * DAY_SECS + hour * 3600 + minute * 60 + second - offset)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn glm_amounts_round_trip_and_round_up() {
        assert_eq!(
            parse_glm("0.025000000000000001"),
            Some(25_000_000_000_000_001)
        );
        assert_eq!(parse_glm("1"), Some(ATTO));
        assert_eq!(parse_glm("-1"), None);
        assert_eq!(parse_glm("1e3"), None);
        assert_eq!(parse_glm(""), None);
        assert_eq!(glm_arg(400_000_000_000_000_000), "0.4");
        assert_eq!(glm_arg(12 * ATTO), "12");
        let fx = Fx {
            usd_micros_per_unit: 250_000,
            observed_at: 0,
        };
        // 0.10 USD at 0.25 USD per GLM is 0.4 GLM.
        assert_eq!(glm_arg(usd_to_glm_atto(100_000, fx).unwrap()), "0.4");
        // 0.10 USD at 0.30 USD per GLM is 0.3333.. GLM: rounded up, never down.
        let fx = Fx {
            usd_micros_per_unit: 300_000,
            observed_at: 0,
        };
        let glm = usd_to_glm_atto(100_000, fx).unwrap();
        assert_eq!(glm_arg(glm), "0.333334");
        assert!(glm_atto_to_usd(glm, fx) >= 100_000);
    }

    #[test]
    fn timestamps_round_trip() {
        let t = crate::tz::utc(2026, 12, 22, 7, 11) + 17;
        assert_eq!(rfc3339_utc(t), "2026-12-22T07:11:17Z");
        assert_eq!(rfc3339(&rfc3339_utc(t)), Some(t));
        assert_eq!(rfc3339("2026-12-22T09:11:17.5+02:00"), Some(t));
        assert_eq!(
            query_timestamp("2026-12-22T09:11:17.5+02:00").unwrap(),
            "2026-12-22T09%3A11%3A17.5%2B02%3A00"
        );
        assert!(query_timestamp("2026-12-22T09:11:17Z&maxItems=1").is_err());
    }

    #[test]
    fn settings_text_outside_the_documented_shape_is_refused() {
        assert!(parse_settings("node name: \"x\"\n").is_err());
        assert!(parse_settings("Pricing for preset \"vm\":\n\n\t0.1 GLM per cpu hour\n").is_err());
        assert!(parse_settings("Pricing for preset \"vm\":\n\n\t0.1 GLM per gigabyte\n").is_err());
    }
}
