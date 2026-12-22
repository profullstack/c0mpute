//! Vast.ai adapter: supply side only, through the official `vastai` CLI with
//! `--raw` JSON output, on a separate, identity-verified host account whose
//! API key is scoped to `machine_read` and `machine_write`.
//!
//! Written against the documentation as read on 2026-12-22 (CLI 1.15.1):
//!
//! * `vastai list machine ID --price_gpu --price_disk --price_inetu
//!   --price_inetd --price_min_bid --min_chunk --end_date`
//!   (docs.vast.ai/host/cli/list-machine.md). `--end_date` takes a "unix
//!   float timestamp or MM/DD/YYYY"; this adapter always sends unix seconds,
//!   because the CLI parses the calendar form in the local time zone of the
//!   box it runs on. The reply is `{success, extended, msg}`
//!   (docs.vast.ai/api-reference/machines/list-machine.md).
//! * `vastai unlist machine <id>`: reply `{success, machine_id, user_id}`.
//! * `vastai show machines --raw`: the documented reply is
//!   `{machines: [{id, name}]}` and nothing else. Listing state, price, end
//!   date and rentals are NOT in that schema, so they are read the way the
//!   hosting guide tells hosts to check a listing:
//!   `vastai search offers 'machine_id=ID verified=any'`
//!   (docs.vast.ai/host/hosting-overview.md), with `rentable=any` added so
//!   chunks that are not currently rentable are returned too.
//! * `vastai show earnings` and `vastai show invoices-v1 --invoices`, whose
//!   reply fields are documented in the billing API reference.
//!
//! What the documentation does not give, and what this adapter therefore
//! does not pretend to know:
//!
//! * No documented field states that a rental is running on a machine. An
//!   offer the search returns with `rentable: false` ("is the instance
//!   currently rentable") is treated as a running rental. That is the
//!   conservative reading: an offline machine reads the same way.
//! * No documented field carries a rental contract's own end date. The
//!   hosting guide says a contract takes the offer end date at the moment
//!   it is rented, so the offer's `end_date` is reported as the bound.
//! * Rentals are invisible once the machine is unlisted (the offers are
//!   gone). The adapter remembers what it saw just before unlisting in
//!   `Config::rental_holds` and keeps reporting it as a binding obligation
//!   until that end date. The memory does not survive a restart unless the
//!   caller persists `Config`.
//! * A listing carries no free-form label, so `Obligation::owner_op` is
//!   always `None` for Vast and reconciliation goes by machine id.
//!
//! Vast has no host-side eviction: a rental contract is served to its end
//! date. Nothing here ever tries to end one.
//!
//! Sending a later end date at the same or a lower price EXTENDS every
//! existing rental contract on the machine (the reply counts them in
//! `extended`). The count is reported in `Published::note`.

use std::collections::BTreeMap;

use serde_json::Value;

use crate::adapter::{
    AdapterError, Call, CapabilityMatrix, Ctx, DrainStatus, Enrollment, ExternalReceipt,
    ExternalReceiptKind, Health, Intent, InventoryItem, MarketAdapter, MarketSide, MatrixBuilder,
    Obligation, ObligationKind, Operation, Probe, Published, Quote, QuoteRequest, Reconciled,
    Withdrawn, require_bounded,
};
use crate::adapters::util::{
    boolean, integer, json, list, micros_arg, number, numeric_id, text, usd_to_micros,
    version_supported,
};
use crate::money::Micros;
use crate::venue::Venue;

/// Why the whole demand side is blocked.
pub const DEMAND_BLOCKED: &str = "Vast.ai terms (2026-09-01) limit use to internal business purposes, forbid service-bureau use and require a written agreement for automated access; no enforceable spending cap";

/// The blocker reported when no documented field proves a machine verified.
pub const VERIFICATION_UNDOCUMENTED: &str = "verification status is not in the documented response";

#[derive(Clone, Debug)]
pub struct Config {
    /// The official CLI. A fixed program name; never built from market data.
    pub program: String,
    /// NAME of the host API key in the node's secret store (scoped to
    /// machine_read and machine_write). Never the key itself.
    pub credential: String,
    /// The CLI version this adapter was written against.
    pub pinned_version: String,
    /// The longest listing this adapter will publish, in hours.
    pub max_hours: u64,
    /// Storage price in USD per GB per month (`--price_disk`), if set.
    pub price_disk: Option<Micros>,
    /// Upload price in USD per GB (`--price_inetu`), if set.
    pub price_inetu: Option<Micros>,
    /// Download price in USD per GB (`--price_inetd`), if set.
    pub price_inetd: Option<Micros>,
    /// Per-GPU floor for interruptible bids in USD per hour (`--price_min_bid`), if set.
    pub price_min_bid: Option<Micros>,
    /// Smallest GPU chunk rented together (`--min_chunk`), if set.
    pub min_chunk: Option<u32>,
    /// How many comparable offers a quote asks for.
    pub quote_limit: u32,
    /// How long a comparable price is treated as current, in seconds.
    pub quote_ttl_secs: i64,
    /// Operation id -> machine id, recorded just before each write. A
    /// listing carries no label, so this is the only link from an operation
    /// to a machine. The broker may seed it from its own journal.
    pub op_refs: BTreeMap<String, String>,
    /// Machine id -> end of the rentals seen on it just before it was
    /// unlisted. Reported as binding obligations until that instant.
    pub rental_holds: BTreeMap<String, i64>,
}

impl Default for Config {
    fn default() -> Self {
        Config {
            program: "vastai".to_string(),
            credential: "vast_host_api_key".to_string(),
            pinned_version: "1.15.1".to_string(),
            max_hours: 168,
            price_disk: None,
            price_inetu: None,
            price_inetd: None,
            price_min_bid: None,
            min_chunk: None,
            quote_limit: 20,
            quote_ttl_secs: 300,
            op_refs: BTreeMap::new(),
            rental_holds: BTreeMap::new(),
        }
    }
}

pub struct Adapter {
    pub config: Config,
}

/// What the offers search says about one machine.
#[derive(Clone, Debug, Default)]
struct MachineState {
    /// Offers that can be rented now: the machine is listed.
    rentable: usize,
    /// Offers that cannot be rented now: read as running rentals.
    busy: usize,
    /// Latest end date over the rentable offers.
    offer_end: Option<i64>,
    /// Latest end date over the offers that are not rentable.
    busy_end: Option<i64>,
    /// `dph_total` of the rentable offer with the most GPUs.
    price: Option<Micros>,
    /// A documented field says the machine is verified.
    verified: Option<bool>,
}

fn unsupported<T>(operation: Operation, side: MarketSide, reason: &str) -> Result<T, AdapterError> {
    Err(AdapterError::Unsupported {
        venue: Venue::Vast,
        operation,
        side,
        reason: reason.to_string(),
    })
}

fn supply_only(operation: Operation, side: MarketSide) -> Result<(), AdapterError> {
    match side {
        MarketSide::Supply => Ok(()),
        MarketSide::Demand => unsupported(operation, side, DEMAND_BLOCKED),
    }
}

/// The rows of an offers reply. The CLI prints the array; the API wraps it
/// in `offers`, and the API reference's own example shows a single object
/// there, so all three shapes are accepted.
fn offer_rows(v: &Value) -> Result<Vec<&Value>, AdapterError> {
    if let Some(rows) = list(v, &["offers"]) {
        return Ok(rows.iter().collect());
    }
    match v.get("offers") {
        Some(o @ Value::Object(_)) => Ok(vec![o]),
        _ => Err(AdapterError::Parse {
            detail: "the offers reply carries no offers list".to_string(),
        }),
    }
}

/// `YYYY-MM-DD` (UTC) for a unix time: the date form `show invoices-v1`
/// documents and `show earnings` accepts.
fn ymd(ts: i64) -> String {
    let days = ts.max(0).div_euclid(86_400);
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + if month <= 2 { 1 } else { 0 };
    format!("{year:04}-{month:02}-{day:02}")
}

impl Adapter {
    pub fn new(config: Config) -> Self {
        Self { config }
    }

    fn exec(&self, args: &[&str]) -> Call {
        Call::exec(Venue::Vast, &self.config.program, args).with_credential(&self.config.credential)
    }

    fn machines_call(&self) -> Call {
        self.exec(&["show", "machines", "--raw"])
    }

    /// The documented listing check, widened to chunks that are not rentable now.
    fn offers_call(&self, id: &str) -> Call {
        let query = format!("machine_id={id} verified=any rentable=any");
        self.exec(&["search", "offers", &query, "--raw"])
    }

    /// Machine ids and names: the two documented fields of `show machines`.
    fn machines(&self, cx: &mut Ctx<'_>) -> Result<Vec<(String, String)>, AdapterError> {
        let reply = cx.call_ok(&self.machines_call())?;
        let v = json(&reply)?;
        let rows = list(&v, &["machines"]).ok_or_else(|| AdapterError::Parse {
            detail: "show machines carries no machines list".to_string(),
        })?;
        let mut out = Vec::new();
        for row in rows {
            let id = text(row, &["id"]).ok_or_else(|| AdapterError::Parse {
                detail: "a machine has no id".to_string(),
            })?;
            let id = numeric_id(&id)
                .map_err(|_| AdapterError::Parse {
                    detail: format!("machine id {id:?} is not numeric"),
                })?
                .to_string();
            let name = text(row, &["name"]).unwrap_or_default();
            out.push((id, name));
        }
        Ok(out)
    }

    fn machine_state(&self, cx: &mut Ctx<'_>, id: &str) -> Result<MachineState, AdapterError> {
        let reply = cx.call_ok(&self.offers_call(id))?;
        let v = json(&reply)?;
        let mut st = MachineState::default();
        let mut best_gpus = -1i64;
        for row in offer_rows(&v)? {
            // Defensive: only rows the provider says belong to this machine.
            if text(row, &["machine_id"]).as_deref() != Some(id) {
                continue;
            }
            let end = number(row, &["end_date"])
                .filter(|e| e.is_finite() && *e > 0.0)
                .map(|e| e as i64);
            if let Some(s) = text(row, &["verification"]) {
                st.verified = Some(st.verified.unwrap_or(false) || s == "verified");
            } else if let Some(b) = boolean(row, &["verified"]) {
                st.verified = Some(st.verified.unwrap_or(false) || b);
            }
            if boolean(row, &["rentable"]) == Some(false) {
                st.busy += 1;
                st.busy_end = st.busy_end.max(end);
            } else {
                st.rentable += 1;
                st.offer_end = st.offer_end.max(end);
                let gpus = integer(row, &["num_gpus"]).unwrap_or(0);
                if gpus > best_gpus {
                    best_gpus = gpus;
                    st.price = number(row, &["dph_total", "dph"]).and_then(usd_to_micros);
                }
            }
        }
        Ok(st)
    }

    /// The machine an intent names, validated before it is used anywhere.
    fn intent_machine<'a>(
        &self,
        operation: Operation,
        intent: &'a Intent,
    ) -> Result<&'a str, AdapterError> {
        supply_only(operation, intent.side)?;
        let id = intent
            .external_id
            .as_deref()
            .ok_or_else(|| AdapterError::Unsafe {
                detail: "a Vast listing needs the machine id".to_string(),
            })?;
        numeric_id(id)
    }

    /// The argv of `vastai list machine`. An end date is always sent: an
    /// offer without one stays open indefinitely.
    fn list_args(&self, id: &str, intent: &Intent) -> Result<Vec<String>, AdapterError> {
        let ask = match intent.ask_per_hour {
            Some(a) if a > 0 => a,
            _ => {
                return Err(AdapterError::Unsafe {
                    detail: "a listing needs a price above zero".to_string(),
                });
            }
        };
        if intent.end_at <= 0 {
            return Err(AdapterError::Unsafe {
                detail: "a listing with no end date stays open indefinitely and is never sent"
                    .to_string(),
            });
        }
        let mut args: Vec<String> = vec![
            "list".into(),
            "machine".into(),
            id.to_string(),
            "--price_gpu".into(),
            micros_arg(ask),
        ];
        for (flag, value) in [
            ("--price_disk", self.config.price_disk),
            ("--price_inetu", self.config.price_inetu),
            ("--price_inetd", self.config.price_inetd),
            ("--price_min_bid", self.config.price_min_bid),
        ] {
            if let Some(v) = value {
                args.push(flag.to_string());
                args.push(micros_arg(v));
            }
        }
        if let Some(c) = self.config.min_chunk {
            args.push("--min_chunk".to_string());
            args.push(c.to_string());
        }
        args.push("--end_date".to_string());
        args.push(intent.end_at.to_string());
        args.push("--raw".to_string());
        Ok(args)
    }

    fn list_call(&self, id: &str, intent: &Intent) -> Result<Call, AdapterError> {
        let args = self.list_args(id, intent)?;
        let refs: Vec<&str> = args.iter().map(String::as_str).collect();
        Ok(self.exec(&refs).writing(&intent.op_id))
    }

    /// Create or update the listing, then read it back. Repricing never
    /// changes a rental contract that already exists.
    fn list_machine(
        &mut self,
        cx: &mut Ctx<'_>,
        operation: Operation,
        id: &str,
        intent: &Intent,
    ) -> Result<Published, AdapterError> {
        require_bounded(intent, cx.now, self.config.max_hours)?;
        let call = self.list_call(id, intent)?;
        if !cx.write_enabled {
            return Err(AdapterError::WriteDisabled {
                venue: Venue::Vast,
                operation,
            });
        }
        self.config
            .op_refs
            .insert(intent.op_id.clone(), id.to_string());
        // A timeout here propagates untouched: the broker reconciles.
        let reply = cx.call_ok(&call)?;
        let mut note = String::new();
        if let Ok(v) = json(&reply) {
            if boolean(&v, &["success"]) == Some(false) {
                return Err(AdapterError::Refused {
                    status: reply.status,
                    detail: text(&v, &["msg", "error"]).unwrap_or_default(),
                });
            }
            let extended = integer(&v, &["extended"]).unwrap_or(0);
            if extended > 0 {
                note = format!(
                    "{extended} existing rental contract(s) were extended to the new end date; "
                );
            }
        }
        let verified = match self.machine_state(cx, id) {
            Ok(st) => {
                let ends_match = st
                    .offer_end
                    .map(|e| (e - intent.end_at).abs() <= 1)
                    .unwrap_or(false);
                if st.rentable == 0 {
                    note.push_str("read back: no rentable offer is listed for the machine yet");
                } else if !ends_match {
                    note.push_str("read back: the listed end date does not match the one sent");
                } else {
                    note.push_str("read back: listed with the end date sent (the per-GPU price is not a documented offer field)");
                }
                st.rentable > 0 && ends_match
            }
            Err(e) => {
                note.push_str(&format!("the listing could not be read back: {e}"));
                false
            }
        };
        Ok(Published {
            reference: id.to_string(),
            verified,
            ask_per_hour: intent.ask_per_hour,
            note,
        })
    }

    /// Unlist one machine and read back. Rentals seen just before are
    /// remembered: they run to their end date whatever the host does.
    fn unlist(
        &mut self,
        cx: &mut Ctx<'_>,
        operation: Operation,
        id: &str,
        op_id: &str,
    ) -> Result<(Withdrawn, MachineState), AdapterError> {
        if !cx.write_enabled {
            return Err(AdapterError::WriteDisabled {
                venue: Venue::Vast,
                operation,
            });
        }
        let before = self.machine_state(cx, id)?;
        if before.busy > 0 {
            let until = before.busy_end.or(before.offer_end).unwrap_or(i64::MAX);
            let held = self
                .config
                .rental_holds
                .entry(id.to_string())
                .or_insert(until);
            *held = (*held).max(until);
        }
        self.config
            .op_refs
            .insert(op_id.to_string(), id.to_string());
        let reply = cx.call_ok(
            &self
                .exec(&["unlist", "machine", id, "--raw"])
                .writing(op_id),
        )?;
        if let Ok(v) = json(&reply) {
            if boolean(&v, &["success"]) == Some(false) {
                return Err(AdapterError::Refused {
                    status: reply.status,
                    detail: text(&v, &["msg", "error"]).unwrap_or_default(),
                });
            }
        }
        let confirmed = match self.machine_state(cx, id) {
            Ok(after) => after.rentable == 0,
            Err(_) => false,
        };
        let late_award = if before.busy > 0 {
            let until = match self.config.rental_holds.get(id) {
                Some(&e) if e != i64::MAX => format!("until {e} (unix)"),
                _ => "with no end date in the documented response".to_string(),
            };
            Some(format!(
                "machine {id}: {} offer(s) were not rentable before unlisting, read as running rentals; they continue {until}. Vast has no host eviction and none is attempted",
                before.busy
            ))
        } else {
            None
        };
        Ok((
            Withdrawn {
                confirmed,
                late_award,
            },
            before,
        ))
    }

    fn drop_expired_holds(&mut self, now: i64) {
        self.config.rental_holds.retain(|_, end| *end > now);
    }
}

impl MarketAdapter for Adapter {
    fn venue(&self) -> Venue {
        Venue::Vast
    }

    fn capabilities(&self, qualified: bool) -> CapabilityMatrix {
        use MarketSide::Supply;
        use Operation::*;
        MatrixBuilder::new(Venue::Vast, &format!("vastai CLI {}", self.config.pinned_version), qualified)
            .observe(Supply, Probe, "vastai --version, show machines --raw, search offers per machine")
            .observe(Supply, Capabilities, "static, from the documentation read on 2026-12-22")
            .observe(Supply, Inventory, "show machines --raw (id, name) plus search offers 'machine_id=ID verified=any rentable=any'")
            .observe(Supply, Quote, "search offers with documented query fields; price field dph")
            .observe(Supply, Plan, "the list machine argv, not executed")
            .write(Supply, Publish, "vastai list machine ID --price_gpu ... --end_date <unix>, then read back")
            .write(Supply, Amend, "vastai list machine ID again; existing rental contracts keep their terms")
            .write(Supply, Withdraw, "vastai unlist machine ID, then read back; running rentals are reported, never evicted")
            .observe(Supply, Obligations, "open listing (non-binding) and offers not rentable (binding) from search offers")
            .write(Supply, Drain, "vastai unlist machine ID for machines this adapter listed; rentals run to their end")
            .observe(Supply, Receipts, "show earnings (per_day) and show invoices-v1 --invoices (payouts)")
            .observe(Supply, Reconcile, "read back by machine id; a listing carries no operation label")
            .observe(Supply, Health, "show machines --raw answers")
            .block_rest(MarketSide::Demand, DEMAND_BLOCKED)
            .build()
    }

    fn probe(&mut self, cx: &mut Ctx<'_>) -> Result<Probe, AdapterError> {
        let mut p = Probe {
            venue: Venue::Vast,
            installed: false,
            version: None,
            version_supported: false,
            enrollment: Enrollment::Unknown,
            account: None,
            eligible: false,
            blockers: Vec::new(),
            notes: vec![
                "host identity verification (KYC) is not exposed by any documented response"
                    .to_string(),
            ],
        };
        match cx.call(&Call::exec(
            Venue::Vast,
            &self.config.program,
            &["--version"],
        )) {
            Ok(reply) if reply.succeeded() => {
                p.installed = true;
                p.version = reply.body.split_whitespace().last().map(str::to_string);
            }
            Ok(reply) => {
                p.blockers.push(format!(
                    "{} --version failed with status {}",
                    self.config.program, reply.status
                ));
                return Ok(p);
            }
            Err(e) => {
                p.blockers
                    .push(format!("the vastai CLI is not usable: {e}"));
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
                "vastai {} is not the supported line (pinned {})",
                p.version.clone().unwrap_or_default(),
                self.config.pinned_version
            ));
        }
        let machines = match self.machines(cx) {
            Ok(m) => m,
            Err(e) => {
                p.blockers.push(format!("show machines failed: {e}"));
                return Ok(p);
            }
        };
        if machines.is_empty() {
            p.enrollment = Enrollment::Pending;
            p.blockers
                .push("no machine is registered on this host account".to_string());
            return Ok(p);
        }
        // The host commands answered and machines exist: this is a hosting account.
        p.enrollment = Enrollment::Approved;
        let mut any_verified = false;
        for (id, _) in &machines {
            match self.machine_state(cx, id) {
                Ok(st) if st.verified == Some(true) => any_verified = true,
                Ok(st) if st.verified == Some(false) => p.blockers.push(format!("machine {id} is not verified")),
                Ok(_) => p.blockers.push(format!("machine {id}: {VERIFICATION_UNDOCUMENTED} (show machines documents only id and name, and no offer is listed to read it from)")),
                Err(e) => p.blockers.push(format!("machine {id}: offers could not be read: {e}")),
            }
        }
        p.eligible = p.version_supported && any_verified;
        Ok(p)
    }

    fn health(&mut self, cx: &mut Ctx<'_>) -> Result<Health, AdapterError> {
        let machines = self.machines(cx)?;
        Ok(Health {
            ok: true,
            detail: format!("{} machine(s) on the host account", machines.len()),
        })
    }

    fn inventory(
        &mut self,
        cx: &mut Ctx<'_>,
        side: MarketSide,
    ) -> Result<Vec<InventoryItem>, AdapterError> {
        supply_only(Operation::Inventory, side)?;
        let mut out = Vec::new();
        for (id, name) in self.machines(cx)? {
            let st = self.machine_state(cx, &id)?;
            let mut detail = format!(
                "{} rentable offer(s), {} not rentable; price is dph_total of the largest rentable offer (includes the default storage allowance); listing state and rentals come from search offers because show machines documents only id and name",
                st.rentable, st.busy
            );
            if st.busy > 0 {
                detail.push_str("; an offer that is not rentable is read as a running rental (an offline machine reads the same)");
            }
            out.push(InventoryItem {
                external_id: id.clone(),
                label: if name.is_empty() {
                    format!("machine {id}")
                } else {
                    name
                },
                listed: st.rentable > 0,
                ask_per_hour: st.price,
                occupied: st.busy > 0,
                end_at: st.offer_end.or(st.busy_end),
                detail,
            });
        }
        Ok(out)
    }

    /// Supply-side comparables: what peers ask for similar machines.
    fn quote(&mut self, cx: &mut Ctx<'_>, req: &QuoteRequest) -> Result<Vec<Quote>, AdapterError> {
        supply_only(Operation::Quote, req.side)?;
        let mut query = String::from("verified=true rentable=true");
        if req.gpus > 0 {
            query.push_str(&format!(" num_gpus={}", req.gpus));
        }
        if req.min_vram_mib >= 1024 {
            // The CLI takes gpu_ram in GB.
            query.push_str(&format!(" gpu_ram>={}", req.min_vram_mib / 1024));
        }
        if req.cpu_cores > 0 {
            query.push_str(&format!(" cpu_cores>={}", req.cpu_cores));
        }
        if req.ram_mib >= 1024 {
            query.push_str(&format!(" cpu_ram>={}", req.ram_mib / 1024));
        }
        if req.disk_gb > 0 {
            query.push_str(&format!(" disk_space>={}", req.disk_gb));
        }
        let limit = self.config.quote_limit.max(1).to_string();
        let reply = cx.call_ok(&self.exec(&[
            "search",
            "offers",
            &query,
            "--type",
            "on-demand",
            "--limit",
            &limit,
            "-o",
            "dph",
            "--raw",
        ]))?;
        let v = json(&reply)?;
        let mut out = Vec::new();
        for row in offer_rows(&v)? {
            let Some(id) = text(row, &["id"]) else {
                continue;
            };
            let Some(dph) = number(row, &["dph_total", "dph"]) else {
                continue;
            };
            let Some(price) = usd_to_micros(dph) else {
                continue;
            };
            out.push(Quote {
                venue: Venue::Vast,
                side: MarketSide::Supply,
                external_id: id,
                price_per_hour: price,
                setup: 0,
                // dph_total already includes the search's storage allowance.
                storage_per_hour: 0,
                egress_per_gb: number(row, &["inet_up_cost"])
                    .and_then(usd_to_micros)
                    .unwrap_or(0),
                // Not stated in the documented offer fields.
                billing_increment_secs: 0,
                hard_end_at: number(row, &["end_date"])
                    .filter(|e| e.is_finite() && *e > 0.0)
                    .map(|e| e as i64),
                expires_at: cx.now + self.config.quote_ttl_secs,
                observed_at: cx.now,
                interruptible: false,
                fixed_reward: false,
                region: text(row, &["geolocation"]).unwrap_or_default(),
                summary: format!(
                    "{} x {} on machine {}",
                    integer(row, &["num_gpus"]).unwrap_or(0),
                    text(row, &["gpu_name"]).unwrap_or_default(),
                    text(row, &["machine_id"]).unwrap_or_default()
                ),
                raw_price: format!("{dph} USD/h"),
                asset: "USD".to_string(),
            });
        }
        Ok(out)
    }

    fn plan(&self, intent: &Intent) -> Result<Vec<Call>, AdapterError> {
        let id = self.intent_machine(Operation::Plan, intent)?;
        Ok(vec![self.list_call(id, intent)?, self.offers_call(id)])
    }

    fn publish(&mut self, cx: &mut Ctx<'_>, intent: &Intent) -> Result<Published, AdapterError> {
        let id = self.intent_machine(Operation::Publish, intent)?.to_string();
        self.list_machine(cx, Operation::Publish, &id, intent)
    }

    fn amend(
        &mut self,
        cx: &mut Ctx<'_>,
        reference: &str,
        intent: &Intent,
    ) -> Result<Published, AdapterError> {
        supply_only(Operation::Amend, intent.side)?;
        let id = numeric_id(reference)?.to_string();
        if let Some(ext) = intent.external_id.as_deref() {
            if ext != id {
                return Err(AdapterError::Unsafe {
                    detail: "the intent names a different machine than the listing being amended"
                        .to_string(),
                });
            }
        }
        self.list_machine(cx, Operation::Amend, &id, intent)
    }

    fn withdraw(
        &mut self,
        cx: &mut Ctx<'_>,
        side: MarketSide,
        reference: &str,
        op_id: &str,
    ) -> Result<Withdrawn, AdapterError> {
        supply_only(Operation::Withdraw, side)?;
        let id = numeric_id(reference)?.to_string();
        Ok(self.unlist(cx, Operation::Withdraw, &id, op_id)?.0)
    }

    fn obligations(
        &mut self,
        cx: &mut Ctx<'_>,
        side: MarketSide,
    ) -> Result<Vec<Obligation>, AdapterError> {
        supply_only(Operation::Obligations, side)?;
        self.drop_expired_holds(cx.now);
        let mut out = Vec::new();
        let mut rented: Vec<String> = Vec::new();
        for (id, _) in self.machines(cx)? {
            let st = self.machine_state(cx, &id)?;
            // The offer and the rentals share the machine id as reference: a
            // listing has no id of its own in the documented responses, and
            // owner_op is None because a listing carries no label.
            if st.rentable > 0 {
                out.push(Obligation {
                    reference: id.clone(),
                    kind: ObligationKind::Offer,
                    side: MarketSide::Supply,
                    external_id: Some(id.clone()),
                    binding: false,
                    started_at: None,
                    ends_at: st.offer_end,
                    rate_per_hour: st.price,
                    owner_op: None,
                    detail: format!(
                        "{} rentable offer(s); open until the offer end date",
                        st.rentable
                    ),
                });
            }
            if st.busy > 0 {
                rented.push(id.clone());
                out.push(Obligation {
                    reference: id.clone(),
                    kind: ObligationKind::Rental,
                    side: MarketSide::Supply,
                    external_id: Some(id.clone()),
                    binding: true,
                    started_at: None,
                    ends_at: st.busy_end,
                    rate_per_hour: None,
                    owner_op: None,
                    detail: format!("{} offer(s) not rentable, read as running rentals; the contract rate and its own end date are not in the documented response", st.busy),
                });
            }
        }
        for (id, end) in &self.config.rental_holds {
            if rented.contains(id) {
                continue;
            }
            out.push(Obligation {
                reference: id.clone(),
                kind: ObligationKind::Rental,
                side: MarketSide::Supply,
                external_id: Some(id.clone()),
                binding: true,
                started_at: None,
                ends_at: if *end == i64::MAX { None } else { Some(*end) },
                rate_per_hour: None,
                owner_op: None,
                detail: "remembered from just before the machine was unlisted: rentals are not visible once the offers are gone, and they run to their end date".to_string(),
            });
        }
        Ok(out)
    }

    /// Stop new rentals on every machine this adapter listed. Existing
    /// rentals run to their end.
    fn drain(
        &mut self,
        cx: &mut Ctx<'_>,
        side: MarketSide,
        op_id: &str,
    ) -> Result<DrainStatus, AdapterError> {
        supply_only(Operation::Drain, side)?;
        if !cx.write_enabled {
            return Err(AdapterError::WriteDisabled {
                venue: Venue::Vast,
                operation: Operation::Drain,
            });
        }
        self.drop_expired_holds(cx.now);
        let mut ours: Vec<String> = self.config.op_refs.values().cloned().collect();
        ours.sort();
        ours.dedup();
        for id in ours {
            let id = numeric_id(&id)?.to_string();
            self.unlist(cx, Operation::Drain, &id, op_id)?;
        }
        let remaining = self.config.rental_holds.len();
        let earliest_release = self
            .config
            .rental_holds
            .values()
            .filter(|e| **e != i64::MAX)
            .min()
            .copied();
        Ok(DrainStatus {
            draining: true,
            remaining,
            earliest_release,
        })
    }

    fn receipts(
        &mut self,
        cx: &mut Ctx<'_>,
        side: MarketSide,
        since: i64,
    ) -> Result<Vec<ExternalReceipt>, AdapterError> {
        supply_only(Operation::Receipts, side)?;
        let (from, to) = (ymd(since), ymd(cx.now));
        let mut out = Vec::new();

        // Earnings per day. `day` counts days since the unix epoch (the CLI
        // sends sday and eday as time / 86400). Only finished days are
        // reported, so an id never has to change its amount.
        let reply =
            cx.call_ok(&self.exec(&["show", "earnings", "-s", &from, "-e", &to, "--raw"]))?;
        let v = json(&reply)?;
        let per_day =
            v.get("per_day")
                .and_then(Value::as_array)
                .ok_or_else(|| AdapterError::Parse {
                    detail: "show earnings carries no per_day list".to_string(),
                })?;
        for row in per_day {
            let Some(day) = integer(row, &["day"]) else {
                continue;
            };
            let end_of_day = (day + 1) * 86_400;
            if end_of_day > cx.now || end_of_day <= since {
                continue;
            }
            let total: f64 = ["gpu_earn", "sto_earn", "bwu_earn", "bwd_earn"]
                .iter()
                .filter_map(|k| number(row, &[k]))
                .sum();
            out.push(ExternalReceipt {
                id: format!("vast:earnings:{day}"),
                venue: Venue::Vast,
                kind: ExternalReceiptKind::Earning,
                reference: format!("day {day}"),
                asset: "USD".to_string(),
                amount_raw: format!("{total}"),
                usd: usd_to_micros(total),
                converted_at: Some(cx.now),
                at: end_of_day,
                billable_secs: 0,
                // Earned, not yet paid out; the host service fee is not published.
                settled: false,
                payout_ref: None,
            });
        }

        // Payouts from the invoice list, following next_token for a few pages.
        let mut token: Option<String> = None;
        for _ in 0..5 {
            let mut args = vec![
                "show",
                "invoices-v1",
                "--invoices",
                "-s",
                from.as_str(),
                "-e",
                to.as_str(),
                "-l",
                "100",
            ];
            if let Some(t) = token.as_deref() {
                args.push("--next-token");
                args.push(t);
            }
            args.push("--raw");
            let reply = cx.call_ok(&self.exec(&args))?;
            let v = json(&reply)?;
            if boolean(&v, &["success"]) == Some(false) {
                return Err(AdapterError::Refused {
                    status: reply.status,
                    detail: text(&v, &["error", "msg"]).unwrap_or_default(),
                });
            }
            let rows = list(&v, &["results"]).ok_or_else(|| AdapterError::Parse {
                detail: "show invoices-v1 carries no results list".to_string(),
            })?;
            for row in rows {
                if text(row, &["type"]).as_deref() != Some("payout") {
                    continue;
                }
                let Some(invoice) = row.get("metadata").and_then(|m| text(m, &["invoice_id"]))
                else {
                    continue;
                };
                let Some(amount) = number(row, &["amount"]) else {
                    continue;
                };
                let paid = number(row, &["end"]).map(|e| e as i64);
                let at = paid
                    .or_else(|| number(row, &["start"]).map(|s| s as i64))
                    .unwrap_or(cx.now);
                if at < since {
                    continue;
                }
                out.push(ExternalReceipt {
                    id: format!("vast:invoice:{invoice}"),
                    venue: Venue::Vast,
                    kind: ExternalReceiptKind::Payout,
                    reference: text(row, &["description"]).unwrap_or_default(),
                    asset: "USD".to_string(),
                    amount_raw: text(row, &["amount"]).unwrap_or_default(),
                    usd: usd_to_micros(amount.abs()),
                    converted_at: Some(cx.now),
                    at,
                    billable_secs: 0,
                    settled: paid.is_some(),
                    payout_ref: Some(invoice),
                });
            }
            // The token is passed back as a value only if it is a plain token.
            token = text(&v, &["next_token"]).filter(|t| {
                !t.is_empty()
                    && !t.starts_with('-')
                    && t.chars().all(|c| {
                        c.is_ascii_alphanumeric() || matches!(c, '=' | '+' | '/' | '_' | '-')
                    })
            });
            if token.is_none() {
                break;
            }
        }
        Ok(out)
    }

    /// A listing carries no operation label, so the provider cannot be asked
    /// "what exists for this op id". The machine the operation acted on
    /// (`Intent::external_id`, remembered in `Config::op_refs` just before
    /// the write) is read back instead.
    fn reconcile(
        &mut self,
        cx: &mut Ctx<'_>,
        side: MarketSide,
        op_id: &str,
    ) -> Result<Reconciled, AdapterError> {
        supply_only(Operation::Reconcile, side)?;
        let Some(id) = self.config.op_refs.get(op_id).cloned() else {
            return unsupported(
                Operation::Reconcile,
                side,
                "a Vast listing carries no operation label and this operation id is not in Config::op_refs (the map is in memory unless the caller persists it): reconcile by reading the machine named in the intent",
            );
        };
        let id = numeric_id(&id)?.to_string();
        let st = self.machine_state(cx, &id)?;
        let state = format!(
            "{} rentable offer(s), {} not rentable, offer end {:?}",
            st.rentable, st.busy, st.offer_end
        );
        Ok(Reconciled {
            exists: st.rentable > 0 || st.busy > 0,
            reference: Some(id),
            state,
        })
    }
}
