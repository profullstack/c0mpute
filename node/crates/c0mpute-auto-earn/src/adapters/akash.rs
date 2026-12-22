//! Akash adapter: both sides, through the unified `akt` CLI with JSON
//! output, the provider's public status endpoint, and public chain
//! parameters. Never the managed Console API (its terms forbid resale).
//!
//! Written against the documentation as read on 2026-12-22 (akt 1.1.x,
//! provider 0.17.0, node 2.4.1):
//!
//! * Supply (we run a provider on Kubernetes). The bid price is a script
//!   or scale values applied by `helm upgrade akash-provider akash/provider
//!   ... --set bidpricescript=<base64>`: a cluster-level redeploy, not a
//!   per-offer call. `plan` returns that call; `publish` and `amend` are
//!   unsupported. Leases are read with `akt query market lease --by
//!   provider <addr> active`. An OPEN BID can be closed with `akt tx market
//!   bid close --owner --dseq --gseq --oseq --from --reason --yes`; the same
//!   command also ends a lease, so the bid's state is read first and an
//!   active lease is never closed.
//! * Demand (we deploy as a tenant from a self-custody wallet). `akt deploy
//!   <sdl> --deposit <coin> --bid-select ... --yes -o jsonl` runs create,
//!   bid selection, lease and manifest in one non-interactive workflow and
//!   reports one JSON line per step. `akt close <dseq>` returns the unused
//!   escrow.
//!
//! Things the documentation settles differently from what one might assume:
//!
//! * Deployments are priced and escrowed in `uact` (ACT, a USD-pegged
//!   credit); provider bid deposits are in `uakt`. The denomination is read
//!   from every record, and a USD figure is produced only with a fresh
//!   rate for that denomination (`Config::fx_act` for ACT, `Config::fx`
//!   for AKT).
//! * The escrow deposit bounds what providers can be paid, but the akt
//!   skill reference says plainly that "a deposit is escrow, not a total
//!   spending cap": transaction fees are paid on top, from the wallet. Keep
//!   the wallet itself small.
//! * A deployment carries no free-form label. `owner_op` is derived only
//!   from `Config::op_refs` (operation id -> dseq, recorded by this
//!   adapter); a deployment this adapter did not record has `owner_op:
//!   None` and is never torn down by the orphan sweeper.
//! * The docs site shows no sample of `akt query ... -o json`. The record
//!   fields parsed here (`leases[].lease.id`, `escrow_payment`,
//!   `deployments[].escrow_account`, `bids[].bid`) are the chain's own
//!   message definitions (akash-network/chain-sdk, market v1beta5,
//!   deployment v1beta4, escrow v1). A reply in another shape is a parse
//!   error, never a guess.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::Value;

use crate::adapter::{
    AdapterError, Call, CapabilityMatrix, Ctx, Enrollment, ExternalReceipt, ExternalReceiptKind,
    Health, Intent, InventoryItem, MarketAdapter, MarketSide, MatrixBuilder, Obligation,
    ObligationKind, Operation, Probe, Published, Reconciled, Withdrawn, require_bounded,
};
use crate::adapters::util::{
    Fx, fresh_fx, integer, json, list, numeric_id, safe_id, text, version_supported,
};
use crate::money::Micros;
use crate::venue::Venue;

/// Collateral an open provider bid locks, in uakt (`bid_min_deposit` in
/// the market parameters, read 2026-12-22 from
/// api.akashnet.net/akash/market/v1beta5/params). The broker reserves this
/// per open bid; it returns when the bid closes.
pub const BID_MIN_DEPOSIT_UAKT: u64 = 500_000;

/// Blocks per hour the documentation uses for cost arithmetic (6 s blocks).
pub const BLOCKS_PER_HOUR: u64 = 600;

pub const NO_REPRICE: &str =
    "price is set by redeploying the provider chart; no documented per-resource reprice call";
pub const NO_LEASE_CLOSE: &str = "an active lease is never closed automatically";
pub const NO_SUPPLY_QUOTE: &str = "no documented read of comparable bid prices: bids exist only per order (akt query market bid <dseq>), and the public price views (akt console gpu, the marketplace REST API) belong to the managed Console, which is not used";
pub const NO_DEMAND_QUOTE: &str = "bids for an order exist only after a deployment is created, which locks a deposit and pays fees: no free price read is documented outside the managed Console";
pub const NO_DRAIN: &str = "no documented provider setting stops bidding (cordon); the documented controls are price and attributes by helm upgrade";
pub const NO_DEMAND_AMEND: &str = "a lease's price is fixed when it is created; changing it means closing the deployment and deploying again";

#[derive(Clone, Debug)]
pub struct Config {
    /// The unified Akash CLI. A fixed program name.
    pub program: String,
    /// The Helm binary, used only by `plan` on the supply side.
    pub helm_program: String,
    /// The akt context (network, keyring, default account) to run under.
    pub context: String,
    /// Our provider address (supply side). Empty when we run no provider.
    pub provider_address: String,
    /// Our provider's public host name, for `https://<host>:8443/status`.
    pub provider_host: String,
    /// NAME of the provider key in the akt keyring (`--from`).
    pub provider_key: String,
    /// NAME of the keyring unlock secret in the node's secret store. Never the secret.
    pub credential: String,
    /// Public chain REST endpoint, for parameters only.
    pub api_base: String,
    /// AKT rate, for records denominated in uakt.
    pub fx: Option<Fx>,
    /// ACT rate, for records denominated in uact (deployment escrow and lease prices).
    pub fx_act: Option<Fx>,
    /// Denomination of the deployment deposit: `uact` or `uakt`.
    pub deposit_denom: String,
    /// `--bid-select`: `cheapest`, or `provider=<address>`.
    pub bid_select: String,
    /// `--bid-timeout` for the deploy workflow.
    pub bid_timeout: String,
    /// The longest tenant commitment this adapter will create, in hours.
    pub max_hours: u64,
    /// The akt version this adapter was written against.
    pub pinned_version: String,
    /// The provider release the supply side was read against.
    pub provider_version: String,
    pub helm_release: String,
    pub helm_chart: String,
    pub helm_namespace: String,
    pub helm_chart_version: String,
    /// Path of the provider values file passed to Helm.
    pub helm_values: String,
    /// Collateral per open bid, for the broker to reserve.
    pub bid_min_deposit_uakt: u64,
    /// Operation id -> reference (a dseq on the demand side, a bid tuple on
    /// the supply side), recorded by this adapter. The only link from an
    /// operation to chain state: nothing on chain carries a label.
    pub op_refs: BTreeMap<String, String>,
    /// Operation id -> the active deployments seen just before a deploy
    /// started. After an uncertain deploy the new dseq is found by
    /// difference (valid while one writer uses the wallet).
    pub baselines: BTreeMap<String, BTreeSet<String>>,
}

impl Default for Config {
    fn default() -> Self {
        Config {
            program: "akt".to_string(),
            helm_program: "helm".to_string(),
            context: "auto-earn".to_string(),
            provider_address: String::new(),
            provider_host: String::new(),
            provider_key: "provider".to_string(),
            credential: "akash_keyring_passphrase".to_string(),
            api_base: "https://api.akashnet.net".to_string(),
            fx: None,
            fx_act: None,
            deposit_denom: "uact".to_string(),
            bid_select: "cheapest".to_string(),
            bid_timeout: "5m".to_string(),
            max_hours: 24,
            pinned_version: "1.1.1".to_string(),
            provider_version: "0.17.0".to_string(),
            helm_release: "akash-provider".to_string(),
            helm_chart: "akash/provider".to_string(),
            helm_namespace: "akash-services".to_string(),
            helm_chart_version: "20.0.0".to_string(),
            helm_values: "provider.yaml".to_string(),
            bid_min_deposit_uakt: BID_MIN_DEPOSIT_UAKT,
            op_refs: BTreeMap::new(),
            baselines: BTreeMap::new(),
        }
    }
}

pub struct Adapter {
    pub config: Config,
}

fn unsupported<T>(operation: Operation, side: MarketSide, reason: &str) -> Result<T, AdapterError> {
    Err(AdapterError::Unsupported {
        venue: Venue::Akash,
        operation,
        side,
        reason: reason.to_string(),
    })
}

fn parse_err<T>(detail: &str) -> Result<T, AdapterError> {
    Err(AdapterError::Parse {
        detail: detail.to_string(),
    })
}

/// A file path used as an argument: plain characters, never a flag, never climbing.
fn safe_path(s: &str) -> Result<&str, AdapterError> {
    let ok = !s.is_empty()
        && s.len() <= 256
        && !s.starts_with('-')
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '.' | '_' | '-'))
        && !s.split('/').any(|part| part == "..");
    if ok {
        Ok(s)
    } else {
        Err(AdapterError::Unsafe {
            detail: format!("refusing to use {s:?} as a file path"),
        })
    }
}

/// Standard base64, for the bid price script Helm takes.
fn base64(input: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b = [
            chunk[0],
            *chunk.get(1).unwrap_or(&0),
            *chunk.get(2).unwrap_or(&0),
        ];
        let n = (u32::from(b[0]) << 16) | (u32::from(b[1]) << 8) | u32::from(b[2]);
        out.push(T[(n >> 18) as usize & 63] as char);
        out.push(T[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 {
            T[(n >> 6) as usize & 63] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            T[n as usize & 63] as char
        } else {
            '='
        });
    }
    out
}

/// A `{denom, amount}` coin as it stands in a record.
fn coin(v: &Value) -> Option<(String, String)> {
    Some((text(v, &["denom"])?, text(v, &["amount"])?))
}

/// The record itself, or the record nested under `key` (list replies wrap
/// each lease, bid and deployment together with its escrow).
fn inner<'a>(row: &'a Value, key: &str) -> &'a Value {
    row.get(key).unwrap_or(row)
}

/// A supply-side bid reference: `owner/dseq/gseq/oseq`.
struct BidRef {
    owner: String,
    dseq: String,
    gseq: String,
    oseq: String,
}

impl BidRef {
    fn parse(reference: &str) -> Result<BidRef, AdapterError> {
        let parts: Vec<&str> = reference.split('/').collect();
        if parts.len() != 4 {
            return Err(AdapterError::Unsafe {
                detail: format!("{reference:?} is not an owner/dseq/gseq/oseq reference"),
            });
        }
        let owner = safe_id(parts[0])?;
        if !owner.starts_with("akash1") || owner.contains(':') {
            return Err(AdapterError::Unsafe {
                detail: format!("{owner:?} is not an Akash address"),
            });
        }
        Ok(BidRef {
            owner: owner.to_string(),
            dseq: numeric_id(parts[1])?.to_string(),
            gseq: numeric_id(parts[2])?.to_string(),
            oseq: numeric_id(parts[3])?.to_string(),
        })
    }
}

/// One step line of a workflow run with `-o jsonl`.
struct Workflow {
    dseq: Option<String>,
    /// The first step that did not complete, with its errors.
    failed: Option<String>,
    created: bool,
    hashes: Vec<String>,
}

fn parse_workflow(body: &str) -> Workflow {
    let mut w = Workflow {
        dseq: None,
        failed: None,
        created: false,
        hashes: Vec::new(),
    };
    for line in body.lines().map(str::trim).filter(|l| !l.is_empty()) {
        let Ok(v) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        let step = text(&v, &["step"]).unwrap_or_default();
        let done = text(&v, &["result"]).as_deref() == Some("completed");
        if done && step == "create-deployment" {
            w.created = true;
        }
        if !done && w.failed.is_none() {
            let errors = v.get("errors").map(|e| e.to_string()).unwrap_or_default();
            w.failed = Some(format!("{step}: {errors}"));
        }
        if let Some(txs) = v.get("txs").and_then(Value::as_array) {
            w.hashes
                .extend(txs.iter().filter_map(|t| text(t, &["hash"])));
        }
        if w.dseq.is_none() {
            w.dseq = v
                .get("outputs")
                .and_then(|o| text(o, &["dseq"]))
                .filter(|d| numeric_id(d).is_ok());
        }
    }
    w
}

/// What the chain says about one deployment.
struct Deployment {
    dseq: String,
    state: String,
    escrow_state: Option<String>,
    funds: Vec<(String, String)>,
    transferred: Vec<(String, String)>,
}

fn deployments(v: &Value) -> Result<Vec<Deployment>, AdapterError> {
    let rows: Vec<&Value> = match list(v, &["deployments"]) {
        Some(rows) => rows.iter().collect(),
        None if v.get("deployment").is_some() => vec![v],
        None => {
            return parse_err("the deployment reply carries neither deployments nor deployment");
        }
    };
    let mut out = Vec::new();
    for row in rows {
        let dep = inner(row, "deployment");
        let Some(id) = dep.get("id") else {
            return parse_err("a deployment has no id");
        };
        let Some(dseq) = text(id, &["dseq"]).filter(|d| numeric_id(d).is_ok()) else {
            return parse_err("a deployment has no numeric dseq");
        };
        let escrow = row.get("escrow_account").and_then(|a| a.get("state"));
        let coins = |key: &str| {
            escrow
                .and_then(|e| e.get(key))
                .and_then(Value::as_array)
                .map(|a| a.iter().filter_map(coin).collect())
                .unwrap_or_default()
        };
        out.push(Deployment {
            dseq,
            state: text(dep, &["state"]).unwrap_or_default(),
            escrow_state: escrow.and_then(|e| text(e, &["state"])),
            funds: coins("funds"),
            transferred: coins("transferred"),
        });
    }
    Ok(out)
}

impl Adapter {
    pub fn new(config: Config) -> Self {
        Self { config }
    }

    /// An akt call under the configured context with JSON output.
    fn akt(&self, args: &[&str], output: &str) -> Call {
        let mut all: Vec<&str> = args.to_vec();
        if !self.config.context.is_empty() {
            all.push("--context");
            all.push(&self.config.context);
        }
        all.push("-o");
        all.push(output);
        Call::exec(Venue::Akash, &self.config.program, &all)
    }

    fn rate_for(&self, denom: &str) -> (Option<Fx>, &'static str) {
        match denom {
            "uact" => (self.config.fx_act, "ACT"),
            "uakt" => (self.config.fx, "AKT"),
            _ => (None, "unknown"),
        }
    }

    /// Micro-USD for an amount of micro-units, only with a fresh rate for
    /// that denomination.
    fn usd(&self, denom: &str, amount: &str, now: i64) -> Option<Micros> {
        let (fx, asset) = self.rate_for(denom);
        let fx = fresh_fx(fx, asset, now).ok()?;
        let units: f64 = amount.trim().parse().ok()?;
        if !units.is_finite() || units < 0.0 {
            return None;
        }
        Some((units * fx.usd_micros_per_unit as f64 / 1_000_000.0).round() as Micros)
    }

    fn status_url(&self) -> Result<String, AdapterError> {
        let host = safe_id(&self.config.provider_host)?;
        if host.contains(':') {
            return Err(AdapterError::Unsafe {
                detail: "the provider host must be a bare host name".to_string(),
            });
        }
        Ok(format!("https://{host}:8443/status"))
    }

    fn status(&self, cx: &mut Ctx<'_>) -> Result<Value, AdapterError> {
        let reply = cx.call_ok(&Call::get(Venue::Akash, &self.status_url()?))?;
        let v = json(&reply)?;
        if v.get("cluster").is_none() {
            return parse_err("the provider status carries no cluster section");
        }
        Ok(v)
    }

    fn provider_address(&self) -> Result<&str, AdapterError> {
        let a = safe_id(&self.config.provider_address).map_err(|_| AdapterError::Unsafe {
            detail: "no provider address is configured".to_string(),
        })?;
        if a.starts_with("akash1") && !a.contains(':') {
            Ok(a)
        } else {
            Err(AdapterError::Unsafe {
                detail: "the configured provider address is not an Akash address".to_string(),
            })
        }
    }

    fn leases_call(&self, state: &str) -> Result<Call, AdapterError> {
        Ok(self.akt(
            &[
                "query",
                "market",
                "lease",
                "--by",
                "provider",
                self.provider_address()?,
                state,
                "--page",
                "1",
                "--limit",
                "500",
            ],
            "json",
        ))
    }

    fn bids_call(&self, bid: &BidRef) -> Call {
        let filter = format!("{}/{}", bid.owner, bid.dseq);
        self.akt(&["query", "market", "bid", &filter], "json")
    }

    /// The state of our bid on an order, if we have one.
    fn bid_state(&self, cx: &mut Ctx<'_>, bid: &BidRef) -> Result<Option<String>, AdapterError> {
        let ours = self.provider_address()?.to_string();
        let reply = cx.call_ok(&self.bids_call(bid))?;
        let v = json(&reply)?;
        let Some(rows) = list(&v, &["bids"]) else {
            return parse_err("the bid reply carries no bids list");
        };
        for row in rows {
            let b = inner(row, "bid");
            let Some(id) = b.get("id") else { continue };
            if text(id, &["provider"]).as_deref() == Some(ours.as_str())
                && text(id, &["gseq"]).as_deref() == Some(bid.gseq.as_str())
                && text(id, &["oseq"]).as_deref() == Some(bid.oseq.as_str())
            {
                return Ok(text(b, &["state"]));
            }
        }
        Ok(None)
    }

    fn bid_close_call(&self, bid: &BidRef, op_id: &str) -> Result<Call, AdapterError> {
        let key = safe_id(&self.config.provider_key)?;
        // Reason 10002: "Unspecified provider reason".
        let args = [
            "tx", "market", "bid", "close", "--owner", &bid.owner, "--dseq", &bid.dseq, "--gseq",
            &bid.gseq, "--oseq", &bid.oseq, "--from", key, "--reason", "10002", "--yes",
        ];
        Ok(self
            .akt(&args, "json")
            .writing(op_id)
            .with_credential(&self.config.credential))
    }

    fn deployment_call(&self, filter: &str) -> Call {
        self.akt(&["query", "deployment", filter], "json")
    }

    fn active_dseqs(&self, cx: &mut Ctx<'_>) -> Result<BTreeSet<String>, AdapterError> {
        let reply = cx.call_ok(&self.deployment_call("active"))?;
        Ok(deployments(&json(&reply)?)?
            .into_iter()
            .map(|d| d.dseq)
            .collect())
    }

    fn deployment(&self, cx: &mut Ctx<'_>, dseq: &str) -> Result<Option<Deployment>, AdapterError> {
        let reply = cx.call_ok(&self.deployment_call(dseq))?;
        Ok(deployments(&json(&reply)?)?
            .into_iter()
            .find(|d| d.dseq == dseq))
    }

    /// Does the deployment hold an active lease?
    fn has_active_lease(&self, cx: &mut Ctx<'_>, dseq: &str) -> Result<bool, AdapterError> {
        let reply = cx.call_ok(&self.akt(&["query", "market", "lease", dseq, "active"], "json"))?;
        let v = json(&reply)?;
        let Some(rows) = list(&v, &["leases"]) else {
            return parse_err("the lease reply carries no leases list");
        };
        Ok(rows
            .iter()
            .any(|r| text(inner(r, "lease"), &["state"]).as_deref() == Some("active")))
    }

    fn deposit_denom(&self) -> Result<&str, AdapterError> {
        match self.config.deposit_denom.as_str() {
            d @ ("uact" | "uakt") => Ok(d),
            other => Err(AdapterError::Unsafe {
                detail: format!("deposit denomination {other:?} is not uact or uakt"),
            }),
        }
    }

    /// The deposit in micro-units: the spending cap converted at `fx`,
    /// rounded down so the deposit never exceeds the cap.
    fn deposit_units(max_total: Micros, fx: Fx) -> u64 {
        let units = u128::from(max_total) * 1_000_000 / u128::from(fx.usd_micros_per_unit.max(1));
        u64::try_from(units).unwrap_or(u64::MAX)
    }

    fn deploy_call(&self, sdl: &str, units: u64, op_id: &str) -> Result<Call, AdapterError> {
        let denom = self.deposit_denom()?;
        let select = self.config.bid_select.as_str();
        let select_ok = select == "cheapest"
            || select
                .strip_prefix("provider=")
                .is_some_and(|a| a.starts_with("akash1") && !a.contains(':') && safe_id(a).is_ok());
        if !select_ok {
            return Err(AdapterError::Unsafe { detail: "bid selection must be cheapest or provider=<address>: interactive selection cannot run unattended".to_string() });
        }
        let deposit = format!("{units}{denom}");
        let timeout = safe_id(&self.config.bid_timeout)?;
        // --no-wait-active: return once the manifest is accepted; readiness is read back separately.
        let args = [
            "deploy",
            sdl,
            "--deposit",
            &deposit,
            "--bid-select",
            select,
            "--bid-timeout",
            timeout,
            "--no-wait-active",
            "--yes",
        ];
        Ok(self
            .akt(&args, "jsonl")
            .writing(op_id)
            .with_credential(&self.config.credential))
    }

    fn demand_sdl<'a>(&self, intent: &'a Intent) -> Result<&'a str, AdapterError> {
        let sdl = intent
            .workload
            .as_deref()
            .ok_or_else(|| AdapterError::Unsafe {
                detail: "a deployment needs the path of its SDL file in the intent's workload"
                    .to_string(),
            })?;
        safe_path(sdl)
    }

    fn min_deposit(&self, cx: &mut Ctx<'_>, denom: &str) -> Result<u64, AdapterError> {
        let url = format!(
            "{}/akash/deployment/v1beta4/params",
            self.config.api_base.trim_end_matches('/')
        );
        let reply = cx.call_ok(&Call::get(Venue::Akash, &url))?;
        let v = json(&reply)?;
        let mins = v
            .get("params")
            .and_then(|p| p.get("min_deposits"))
            .and_then(Value::as_array);
        let Some(mins) = mins else {
            return parse_err("the deployment parameters carry no min_deposits");
        };
        for m in mins {
            if text(m, &["denom"]).as_deref() == Some(denom) {
                if let Some(a) = integer(m, &["amount"]).and_then(|a| u64::try_from(a).ok()) {
                    return Ok(a);
                }
            }
        }
        Err(AdapterError::Unsafe {
            detail: format!(
                "the chain lists no minimum deposit for {denom}: deposits in it are not accepted"
            ),
        })
    }

    fn publish_demand(
        &mut self,
        cx: &mut Ctx<'_>,
        intent: &Intent,
    ) -> Result<Published, AdapterError> {
        let sdl = self.demand_sdl(intent)?.to_string();
        require_bounded(intent, cx.now, self.config.max_hours)?;
        let denom = self.deposit_denom()?.to_string();
        let (rate, asset) = self.rate_for(&denom);
        let fx = fresh_fx(rate, asset, cx.now)?;
        let units = Self::deposit_units(intent.max_total, fx);
        let call = self.deploy_call(&sdl, units, &intent.op_id)?;
        if !cx.write_enabled {
            return Err(AdapterError::WriteDisabled {
                venue: Venue::Akash,
                operation: Operation::Publish,
            });
        }
        let min = self.min_deposit(cx, &denom)?;
        if units < min {
            return Err(AdapterError::Unsafe {
                detail: format!(
                    "the minimum deposit ({min}{denom}) exceeds the spending cap ({units}{denom}): not deployed"
                ),
            });
        }
        let before = self.active_dseqs(cx)?;
        self.config
            .baselines
            .insert(intent.op_id.clone(), before.clone());
        // A timeout here propagates untouched: the broker reconciles by the baseline.
        let reply = cx.call(&call)?;
        let wf = parse_workflow(&reply.body);
        let mut dseq = wf.dseq.clone();
        if dseq.is_none() && (wf.created || reply.succeeded()) {
            // The workflow created paid chain state and named no dseq: find it by difference.
            let now_active = self.active_dseqs(cx)?;
            let mut fresh: Vec<&String> = now_active.difference(&before).collect();
            if fresh.len() > 1 {
                return parse_err(
                    "more than one new deployment appeared during the deploy: cannot tell which is ours",
                );
            }
            dseq = fresh.pop().cloned();
        }
        let Some(dseq) = dseq else {
            let mut detail = wf.failed.unwrap_or_else(|| reply.body.clone());
            detail.truncate(300);
            return Err(AdapterError::Refused {
                status: reply.status,
                detail,
            });
        };
        self.config
            .op_refs
            .insert(intent.op_id.clone(), dseq.clone());
        self.config.baselines.remove(&intent.op_id);
        let mut note = format!(
            "deposit {units}{denom} in escrow (the cap on provider payments; transaction fees are paid on top from the wallet)"
        );
        if let Some(f) = &wf.failed {
            note.push_str(&format!("; the workflow stopped at {f}: the deployment exists and holds escrow until it is closed"));
        }
        let verified = match (self.deployment(cx, &dseq), self.has_active_lease(cx, &dseq)) {
            (Ok(Some(d)), Ok(leased)) => {
                if d.state != "active" {
                    note.push_str(&format!("; read back: deployment state is {:?}", d.state));
                } else if !leased {
                    note.push_str("; read back: no active lease yet");
                }
                d.state == "active" && leased && wf.failed.is_none()
            }
            _ => {
                note.push_str("; the deployment could not be read back");
                false
            }
        };
        Ok(Published {
            reference: dseq,
            verified,
            ask_per_hour: intent.ask_per_hour,
            note,
        })
    }

    fn withdraw_bid(
        &mut self,
        cx: &mut Ctx<'_>,
        reference: &str,
        op_id: &str,
    ) -> Result<Withdrawn, AdapterError> {
        let bid = BidRef::parse(reference)?;
        let call = self.bid_close_call(&bid, op_id)?;
        self.provider_address()?;
        if !cx.write_enabled {
            return Err(AdapterError::WriteDisabled {
                venue: Venue::Akash,
                operation: Operation::Withdraw,
            });
        }
        match self.bid_state(cx, &bid)?.as_deref() {
            Some("open") => {}
            // The close command would end the lease: never done on a price move.
            Some("active") => {
                return unsupported(Operation::Withdraw, MarketSide::Supply, NO_LEASE_CLOSE);
            }
            Some("closed") | Some("lost") => {
                return Ok(Withdrawn {
                    confirmed: true,
                    late_award: None,
                });
            }
            Some(other) => {
                return parse_err(&format!(
                    "the bid is in state {other:?}, which this adapter does not know"
                ));
            }
            None => {
                return Err(AdapterError::Unsafe {
                    detail: format!("we hold no bid on {reference}"),
                });
            }
        }
        self.config
            .op_refs
            .insert(op_id.to_string(), reference.to_string());
        cx.call_ok(&call)?;
        let confirmed = matches!(self.bid_state(cx, &bid), Ok(Some(s)) if s == "closed");
        Ok(Withdrawn {
            confirmed,
            late_award: None,
        })
    }

    fn withdraw_deployment(
        &mut self,
        cx: &mut Ctx<'_>,
        reference: &str,
        op_id: &str,
    ) -> Result<Withdrawn, AdapterError> {
        let dseq = numeric_id(reference)?.to_string();
        if !cx.write_enabled {
            return Err(AdapterError::WriteDisabled {
                venue: Venue::Akash,
                operation: Operation::Withdraw,
            });
        }
        self.config
            .op_refs
            .entry(op_id.to_string())
            .or_insert_with(|| dseq.clone());
        let call = self
            .akt(&["close", &dseq, "--yes"], "jsonl")
            .writing(op_id)
            .with_credential(&self.config.credential);
        // akt close exits nonzero on an already closed deployment, so the
        // read-back decides, not the exit status.
        let reply = cx.call(&call)?;
        match self.deployment(cx, &dseq) {
            // Closed, and the escrow account is closed too: the unused deposit is back.
            Ok(Some(d)) if d.state == "closed" => Ok(Withdrawn {
                confirmed: d.escrow_state.as_deref() == Some("closed"),
                late_award: None,
            }),
            Ok(_) if !reply.succeeded() => {
                let mut detail = reply.body.clone();
                detail.truncate(300);
                Err(AdapterError::Refused {
                    status: reply.status,
                    detail,
                })
            }
            _ => Ok(Withdrawn {
                confirmed: false,
                late_award: None,
            }),
        }
    }

    /// The flat bid price script for one intent: what `plan` hands to Helm.
    /// It answers every order with the same price per block, so it only
    /// suits a provider that offers a single resource.
    fn price_script(&self, intent: &Intent) -> Result<String, AdapterError> {
        let ask = intent
            .ask_per_hour
            .filter(|a| *a > 0)
            .ok_or_else(|| AdapterError::Unsafe {
                detail: "a bid price needs an ask above zero".to_string(),
            })?;
        // `plan` has no clock: the rate must exist, and its age is judged
        // when something is actually sent.
        let fx = match self.config.fx_act {
            Some(f) => fresh_fx(Some(f), "ACT", f.observed_at)?,
            None => fresh_fx(None, "ACT", 0)?,
        };
        let per_hour_uact = u128::from(ask) * 1_000_000 / u128::from(fx.usd_micros_per_unit.max(1));
        let per_block = (per_hour_uact / u128::from(BLOCKS_PER_HOUR)).max(1);
        Ok(format!(
            "#!/bin/sh\n# flat price in uact per block, written by c0mpute auto earn\necho {per_block}\n"
        ))
    }
}

impl MarketAdapter for Adapter {
    fn venue(&self) -> Venue {
        Venue::Akash
    }

    fn capabilities(&self, qualified: bool) -> CapabilityMatrix {
        use MarketSide::{Demand, Supply};
        use Operation::*;
        let pinned = format!(
            "akt {}, provider {}",
            self.config.pinned_version, self.config.provider_version
        );
        MatrixBuilder::new(Venue::Akash, &pinned, qualified)
            .observe(Supply, Probe, "akt version, akt query provider <addr>, GET https://<host>:8443/status")
            .observe(Supply, Capabilities, "static, from the documentation read on 2026-12-22")
            .observe(Supply, Inventory, "cluster capacity from the provider status JSON")
            .blocked(Supply, Quote, NO_SUPPLY_QUOTE)
            .observe(Supply, Plan, "the helm upgrade ... --set bidpricescript=<base64> call, not executed")
            .blocked(Supply, Publish, NO_REPRICE)
            .blocked(Supply, Amend, NO_REPRICE)
            .write(Supply, Withdraw, "akt tx market bid close for an open bid only; an active lease is never closed automatically")
            .observe(Supply, Obligations, "akt query market lease --by provider <addr> active")
            .blocked(Supply, Drain, NO_DRAIN)
            .observe(Supply, Receipts, "withdrawn amounts of closed leases; the denomination is read from each record")
            .observe(Supply, Reconcile, "bid state by owner/dseq/gseq/oseq")
            .observe(Supply, Health, "GET https://<host>:8443/status")
            .observe(Demand, Probe, "akt version")
            .observe(Demand, Capabilities, "static, from the documentation read on 2026-12-22")
            .blocked(Demand, Inventory, "a tenant holds no inventory on Akash")
            .blocked(Demand, Quote, NO_DEMAND_QUOTE)
            .observe(Demand, Plan, "the akt deploy call with its deposit, not executed")
            .write(Demand, Publish, "akt deploy <sdl> --deposit <cap> --bid-select ... --yes -o jsonl; the escrow deposit bounds provider payments")
            .blocked(Demand, Amend, NO_DEMAND_AMEND)
            .write(Demand, Withdraw, "akt close <dseq>, then read back that the deployment and its escrow are closed")
            .observe(Demand, Obligations, "akt query deployment active")
            .blocked(Demand, Drain, "nothing to drain as a tenant: a deployment is closed with withdraw")
            .observe(Demand, Receipts, "escrow transferred on closed deployments; the denomination is read from each record")
            .observe(Demand, Reconcile, "by dseq; after an uncertain deploy, by the new active deployment")
            .observe(Demand, Health, "akt version answers")
            .build()
    }

    fn probe(&mut self, cx: &mut Ctx<'_>) -> Result<Probe, AdapterError> {
        let mut p = Probe {
            venue: Venue::Akash,
            installed: false,
            version: None,
            version_supported: false,
            enrollment: Enrollment::Unknown,
            account: None,
            eligible: false,
            blockers: Vec::new(),
            notes: vec![format!(
                "an open bid locks {} uakt of collateral",
                self.config.bid_min_deposit_uakt
            )],
        };
        match cx.call(&Call::exec(
            Venue::Akash,
            &self.config.program,
            &["version"],
        )) {
            Ok(reply) if reply.succeeded() => {
                p.installed = true;
                p.version = reply
                    .body
                    .split(|c: char| c.is_whitespace() || c == ',')
                    .map(|t| t.trim_start_matches('v'))
                    .find(|t| {
                        t.contains('.') && t.chars().next().is_some_and(|c| c.is_ascii_digit())
                    })
                    .map(str::to_string);
            }
            Ok(reply) => {
                p.blockers
                    .push(format!("akt version failed with status {}", reply.status));
                return Ok(p);
            }
            Err(e) => {
                p.blockers.push(format!("the akt CLI is not usable: {e}"));
                return Ok(p);
            }
        }
        p.version_supported = p
            .version
            .as_deref()
            .map(|v| version_supported(v, &self.config.pinned_version))
            .unwrap_or(false);
        if !p.version_supported {
            p.blockers.push(format!(
                "akt {} is not the supported line (pinned {})",
                p.version.clone().unwrap_or_default(),
                self.config.pinned_version
            ));
        }
        let address = match self.provider_address() {
            Ok(a) => a.to_string(),
            Err(_) => {
                p.blockers
                    .push("no provider address is configured".to_string());
                return Ok(p);
            }
        };
        p.account = Some(address.clone());
        let registered = match cx.call(&self.akt(&["query", "provider", &address], "json")) {
            Ok(reply) if reply.succeeded() => match json(&reply) {
                Ok(v) => {
                    text(inner(&v, "provider"), &["owner"]).as_deref() == Some(address.as_str())
                }
                Err(_) => false,
            },
            Ok(_) => false,
            Err(e) => {
                p.blockers
                    .push(format!("the provider record could not be read: {e}"));
                return Ok(p);
            }
        };
        if !registered {
            p.enrollment = Enrollment::NotEnrolled;
            p.blockers
                .push(format!("provider {address} is not registered on chain"));
            return Ok(p);
        }
        p.enrollment = Enrollment::Approved;
        let reachable = match self.status(cx) {
            Ok(_) => true,
            Err(e) => {
                p.blockers
                    .push(format!("the provider status endpoint does not answer: {e}"));
                false
            }
        };
        p.eligible = p.version_supported && reachable;
        Ok(p)
    }

    fn health(&mut self, cx: &mut Ctx<'_>) -> Result<Health, AdapterError> {
        if self.config.provider_host.is_empty() {
            cx.call_ok(&Call::exec(
                Venue::Akash,
                &self.config.program,
                &["version"],
            ))?;
            return Ok(Health {
                ok: true,
                detail: "akt answers; no provider host is configured".to_string(),
            });
        }
        let v = self.status(cx)?;
        let leases = v
            .get("cluster")
            .and_then(|c| integer(c, &["leases"]))
            .unwrap_or(0);
        let orders = v
            .get("bidengine")
            .and_then(|b| integer(b, &["orders"]))
            .unwrap_or(0);
        Ok(Health {
            ok: true,
            detail: format!("{leases} active lease(s), {orders} order(s) in the bid engine"),
        })
    }

    fn inventory(
        &mut self,
        cx: &mut Ctx<'_>,
        side: MarketSide,
    ) -> Result<Vec<InventoryItem>, AdapterError> {
        if side == MarketSide::Demand {
            return unsupported(
                Operation::Inventory,
                side,
                "a tenant holds no inventory on Akash",
            );
        }
        let v = self.status(cx)?;
        let cluster = v.get("cluster");
        let leases = cluster.and_then(|c| integer(c, &["leases"])).unwrap_or(0);
        let nodes = cluster
            .and_then(|c| c.get("inventory"))
            .and_then(|i| i.get("available"))
            .and_then(|a| a.get("nodes"))
            .and_then(Value::as_array);
        let Some(nodes) = nodes else {
            return parse_err("the provider status carries no cluster.inventory.available.nodes");
        };
        let host = text(&v, &["cluster_public_hostname"]).unwrap_or_default();
        Ok(nodes
            .iter()
            .enumerate()
            .map(|(i, n)| InventoryItem {
                external_id: format!("node-{i}"),
                label: format!("{host} node {i}"),
                // A provider bids on matching orders by itself; there is no per-node listing.
                listed: true,
                ask_per_hour: None,
                occupied: leases > 0,
                end_at: None,
                detail: format!(
                    "available: cpu {} millicores, memory {} bytes, ephemeral storage {} bytes; {leases} active lease(s) on the cluster; the documented status sample shows no GPU field and no per-node price",
                    integer(n, &["cpu"]).unwrap_or(0),
                    integer(n, &["memory"]).unwrap_or(0),
                    integer(n, &["storage_ephemeral"]).unwrap_or(0)
                ),
            })
            .collect())
    }

    fn plan(&self, intent: &Intent) -> Result<Vec<Call>, AdapterError> {
        match intent.side {
            MarketSide::Supply => {
                let script = base64(self.price_script(intent)?.as_bytes());
                let set = format!("bidpricescript={script}");
                let args = [
                    "upgrade",
                    safe_id(&self.config.helm_release)?,
                    safe_path(&self.config.helm_chart)?,
                    "-n",
                    safe_id(&self.config.helm_namespace)?,
                    "--version",
                    safe_id(&self.config.helm_chart_version)?,
                    "-f",
                    safe_path(&self.config.helm_values)?,
                    "--set",
                    &set,
                ];
                Ok(vec![
                    Call::exec(Venue::Akash, &self.config.helm_program, &args)
                        .writing(&intent.op_id),
                ])
            }
            MarketSide::Demand => {
                let sdl = self.demand_sdl(intent)?;
                if intent.end_at <= 0 || intent.max_total == 0 {
                    return Err(AdapterError::Unsafe {
                        detail: "a deployment needs an end and a spending cap".to_string(),
                    });
                }
                let (rate, asset) = self.rate_for(self.deposit_denom()?);
                // `plan` has no clock: the rate must exist; its age is checked by `publish`.
                let fx = match rate {
                    Some(f) => fresh_fx(Some(f), asset, f.observed_at)?,
                    None => fresh_fx(None, asset, 0)?,
                };
                let units = Self::deposit_units(intent.max_total, fx);
                Ok(vec![
                    self.deploy_call(sdl, units, &intent.op_id)?,
                    self.deployment_call("active"),
                ])
            }
        }
    }

    fn publish(&mut self, cx: &mut Ctx<'_>, intent: &Intent) -> Result<Published, AdapterError> {
        match intent.side {
            MarketSide::Supply => unsupported(Operation::Publish, intent.side, NO_REPRICE),
            MarketSide::Demand => self.publish_demand(cx, intent),
        }
    }

    fn amend(
        &mut self,
        _cx: &mut Ctx<'_>,
        _reference: &str,
        intent: &Intent,
    ) -> Result<Published, AdapterError> {
        match intent.side {
            MarketSide::Supply => unsupported(Operation::Amend, intent.side, NO_REPRICE),
            MarketSide::Demand => unsupported(Operation::Amend, intent.side, NO_DEMAND_AMEND),
        }
    }

    fn withdraw(
        &mut self,
        cx: &mut Ctx<'_>,
        side: MarketSide,
        reference: &str,
        op_id: &str,
    ) -> Result<Withdrawn, AdapterError> {
        match side {
            MarketSide::Supply => self.withdraw_bid(cx, reference, op_id),
            MarketSide::Demand => self.withdraw_deployment(cx, reference, op_id),
        }
    }

    fn obligations(
        &mut self,
        cx: &mut Ctx<'_>,
        side: MarketSide,
    ) -> Result<Vec<Obligation>, AdapterError> {
        match side {
            MarketSide::Supply => {
                // Active leases only. Our open bids cannot be listed: the
                // provider-perspective filter is documented for leases, not bids.
                let reply = cx.call_ok(&self.leases_call("active")?)?;
                let v = json(&reply)?;
                let Some(rows) = list(&v, &["leases"]) else {
                    return parse_err("the lease reply carries no leases list");
                };
                let mut out = Vec::new();
                for row in rows {
                    let lease = inner(row, "lease");
                    let Some(id) = lease.get("id") else {
                        return parse_err("a lease has no id");
                    };
                    let part = |k: &str| {
                        text(id, &[k]).ok_or_else(|| AdapterError::Parse {
                            detail: format!("a lease id has no {k}"),
                        })
                    };
                    let reference = format!(
                        "{}/{}/{}/{}",
                        part("owner")?,
                        part("dseq")?,
                        part("gseq")?,
                        part("oseq")?
                    );
                    let price = lease.get("price").and_then(coin);
                    let rate_per_hour = price.as_ref().and_then(|(denom, amount)| {
                        let per_block: f64 = amount.trim().parse().ok()?;
                        self.usd(
                            denom,
                            &format!("{}", per_block * BLOCKS_PER_HOUR as f64),
                            cx.now,
                        )
                    });
                    out.push(Obligation {
                        reference: reference.clone(),
                        kind: ObligationKind::Lease,
                        side: MarketSide::Supply,
                        external_id: Some(reference),
                        binding: true,
                        // created_at is a block height, not a time.
                        started_at: None,
                        // A lease runs until it is closed or its escrow is empty.
                        ends_at: None,
                        rate_per_hour,
                        // A lease carries no label of ours.
                        owner_op: None,
                        detail: match price {
                            Some((denom, amount)) => format!(
                                "state {}; {amount} {denom} per block",
                                text(lease, &["state"]).unwrap_or_default()
                            ),
                            None => format!(
                                "state {}; no price in the record",
                                text(lease, &["state"]).unwrap_or_default()
                            ),
                        },
                    });
                }
                Ok(out)
            }
            MarketSide::Demand => {
                let reply = cx.call_ok(&self.deployment_call("active"))?;
                let by_dseq: BTreeMap<&String, &String> =
                    self.config.op_refs.iter().map(|(op, r)| (r, op)).collect();
                Ok(deployments(&json(&reply)?)?
                    .into_iter()
                    .map(|d| Obligation {
                        reference: d.dseq.clone(),
                        kind: ObligationKind::Lease,
                        side: MarketSide::Demand,
                        external_id: Some(d.dseq.clone()),
                        binding: true,
                        started_at: None,
                        ends_at: None,
                        rate_per_hour: None,
                        // A deployment carries no label: ours only if this
                        // adapter recorded the dseq for an operation.
                        owner_op: by_dseq.get(&d.dseq).map(|op| (*op).clone()),
                        detail: format!(
                            "state {}; escrow funds {}",
                            d.state,
                            d.funds
                                .iter()
                                .map(|(denom, amount)| format!("{amount} {denom}"))
                                .collect::<Vec<_>>()
                                .join(", ")
                        ),
                    })
                    .collect())
            }
        }
    }

    fn drain(
        &mut self,
        _cx: &mut Ctx<'_>,
        side: MarketSide,
        _op_id: &str,
    ) -> Result<crate::adapter::DrainStatus, AdapterError> {
        match side {
            MarketSide::Supply => unsupported(Operation::Drain, side, NO_DRAIN),
            MarketSide::Demand => unsupported(
                Operation::Drain,
                side,
                "nothing to drain as a tenant: a deployment is closed with withdraw",
            ),
        }
    }

    /// Final amounts only: what a closed lease paid us, what a closed
    /// deployment paid out. Neither record carries a time, so `at` is the
    /// time of reading and `since` cannot filter; ids are stable.
    fn receipts(
        &mut self,
        cx: &mut Ctx<'_>,
        side: MarketSide,
        _since: i64,
    ) -> Result<Vec<ExternalReceipt>, AdapterError> {
        let mut out = Vec::new();
        match side {
            MarketSide::Supply => {
                let reply = cx.call_ok(&self.leases_call("closed")?)?;
                let v = json(&reply)?;
                let Some(rows) = list(&v, &["leases"]) else {
                    return parse_err("the lease reply carries no leases list");
                };
                for row in rows {
                    let Some(id) = inner(row, "lease").get("id") else {
                        continue;
                    };
                    let (Some(owner), Some(dseq), Some(gseq), Some(oseq)) = (
                        text(id, &["owner"]),
                        text(id, &["dseq"]),
                        text(id, &["gseq"]),
                        text(id, &["oseq"]),
                    ) else {
                        continue;
                    };
                    let withdrawn = row
                        .get("escrow_payment")
                        .and_then(|p| p.get("state"))
                        .and_then(|s| s.get("withdrawn"))
                        .and_then(coin);
                    let Some((denom, amount)) = withdrawn else {
                        continue;
                    };
                    let reference = format!("{owner}/{dseq}/{gseq}/{oseq}");
                    out.push(ExternalReceipt {
                        id: format!("akash:lease:{reference}:withdrawn"),
                        venue: Venue::Akash,
                        kind: ExternalReceiptKind::Earning,
                        reference,
                        usd: self.usd(&denom, &amount, cx.now),
                        converted_at: self.usd(&denom, &amount, cx.now).map(|_| cx.now),
                        asset: denom,
                        amount_raw: amount,
                        at: cx.now,
                        billable_secs: 0,
                        settled: true,
                        payout_ref: None,
                    });
                }
            }
            MarketSide::Demand => {
                let reply = cx.call_ok(&self.deployment_call("closed"))?;
                for d in deployments(&json(&reply)?)? {
                    for (denom, amount) in d.transferred {
                        let usd = self.usd(&denom, &amount, cx.now);
                        out.push(ExternalReceipt {
                            id: format!("akash:deployment:{}:{denom}:spent", d.dseq),
                            venue: Venue::Akash,
                            kind: ExternalReceiptKind::Charge,
                            reference: d.dseq.clone(),
                            asset: denom,
                            amount_raw: amount,
                            usd,
                            converted_at: usd.map(|_| cx.now),
                            at: cx.now,
                            billable_secs: 0,
                            settled: true,
                            payout_ref: None,
                        });
                    }
                }
            }
        }
        Ok(out)
    }

    fn reconcile(
        &mut self,
        cx: &mut Ctx<'_>,
        side: MarketSide,
        op_id: &str,
    ) -> Result<Reconciled, AdapterError> {
        let known = self.config.op_refs.get(op_id).cloned();
        match side {
            MarketSide::Supply => {
                let Some(reference) = known else {
                    return unsupported(
                        Operation::Reconcile,
                        side,
                        "a bid carries no operation label and this operation id is not in Config::op_refs",
                    );
                };
                let state = self.bid_state(cx, &BidRef::parse(&reference)?)?;
                let exists = matches!(state.as_deref(), Some("open") | Some("active"));
                Ok(Reconciled {
                    exists,
                    reference: Some(reference),
                    state: state.unwrap_or_else(|| "no bid of ours".to_string()),
                })
            }
            MarketSide::Demand => {
                if let Some(dseq) = known {
                    let dseq = numeric_id(&dseq)?.to_string();
                    let d = self.deployment(cx, &dseq)?;
                    let state = d
                        .as_ref()
                        .map(|d| d.state.clone())
                        .unwrap_or_else(|| "not found".to_string());
                    return Ok(Reconciled {
                        exists: state == "active",
                        reference: Some(dseq),
                        state,
                    });
                }
                // A deployment carries no label. After an uncertain deploy
                // the only evidence is a deployment that was not there before.
                let Some(before) = self.config.baselines.get(op_id).cloned() else {
                    return unsupported(
                        Operation::Reconcile,
                        side,
                        "a deployment carries no operation label and this operation id has neither a recorded dseq nor a baseline in Config",
                    );
                };
                let now_active = self.active_dseqs(cx)?;
                let fresh: Vec<&String> = now_active.difference(&before).collect();
                match fresh.as_slice() {
                    [] => Ok(Reconciled {
                        exists: false,
                        reference: None,
                        state: "no new deployment since the deploy started".to_string(),
                    }),
                    [one] => {
                        let dseq = (*one).clone();
                        self.config.op_refs.insert(op_id.to_string(), dseq.clone());
                        self.config.baselines.remove(op_id);
                        Ok(Reconciled {
                            exists: true,
                            reference: Some(dseq),
                            state:
                                "active; found as the one new deployment since the deploy started"
                                    .to_string(),
                        })
                    }
                    _ => parse_err(
                        "more than one new deployment appeared since the deploy started: cannot tell which is ours",
                    ),
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_matches_the_standard_vectors() {
        assert_eq!(base64(b""), "");
        assert_eq!(base64(b"f"), "Zg==");
        assert_eq!(base64(b"fo"), "Zm8=");
        assert_eq!(base64(b"foobar"), "Zm9vYmFy");
    }

    #[test]
    fn paths_and_references_are_strict() {
        assert!(safe_path("deploy/gpu.yaml").is_ok());
        assert!(safe_path("--help").is_err());
        assert!(safe_path("../etc/passwd").is_err());
        assert!(safe_path("a b").is_err());
        assert!(BidRef::parse("akash1tenant/12345/1/1").is_ok());
        assert!(BidRef::parse("--help").is_err());
        assert!(BidRef::parse("akash1tenant/1; rm -rf //1/1").is_err());
    }
}
