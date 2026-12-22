//! Storj storage node adapter: observe-only.
//!
//! A storage node is a long-lived operator commitment, not a spot market.
//! Storj sets the payout rates, there is nothing to bid or price, and data a
//! satellite entrusted to the node is never deleted and the disk is never
//! rotated to other work. So this adapter only reads: the node's own local
//! console API, served on the dashboard port (default 127.0.0.1:14002).
//!
//! That API is not in the Storj documentation. Every path and field read
//! here was taken from the open-source server (github.com/storj/storj, read
//! on 2026-12-22):
//!
//! | endpoint                                 | Go source of the reply                                         |
//! |------------------------------------------|----------------------------------------------------------------|
//! | `GET /api/sno/`                          | `storagenode/console/service.go` `Dashboard`, `SatelliteInfo`; `storagenode/console/diskspace.go` `DiskSpaceInfo` |
//! | `GET /api/sno/satellite/{id}`            | `storagenode/console/service.go` `Satellite`, `PriceModel`     |
//! | `GET /api/sno/satellites/{id}/pricing`   | `storagenode/pricing/pricing.go` `Pricing`                     |
//! | `GET /api/sno/estimated-payout`          | `storagenode/payouts/estimatedpayouts/estimatedpayouts.go`     |
//! | `GET /api/heldamount/paystubs/{a}/{b}`   | `storagenode/payouts/payouts.go` `PayStub`                     |
//! | `GET /api/heldamount/periods`            | `storagenode/payouts/service.go` `AllPeriods` (`[]string`)     |
//! | `GET /api/heldamount/payout-history/{p}` | `storagenode/payouts/payouts.go` `SatellitePayoutForPeriod`    |
//! | `GET /api/heldamount/held-history`       | `storagenode/payouts/payouts.go` `SatelliteHeldHistory`        |
//!
//! Routes: `storagenode/console/consoleserver/server.go`.
//!
//! Units, also from source:
//! * Paystub, payout-history and held-history amounts are integers in
//!   micro-USD. The node's own web client divides them by 10000 "to convert
//!   payout amounts to cents" (`web/storagenode/src/storagenode/payouts/payouts.ts`,
//!   `PRICE_DIVIDER`). They map one to one onto `Micros`.
//! * Pricing is integer cents per TB (per TB-month for disk space), and the
//!   estimated payout is fractional cents: `estimatedpayouts.go` computes
//!   `bytes * price / 10^12`, and the web client prints the result with
//!   `centsToDollars`. A month is 720 hours there (`DiskSpace /= 720`).
//!
//! None of this was recorded from a live node. The fixtures in
//! `tests/fixtures/storj/` are constructed from the Go structs.

use serde_json::Value;

use crate::adapter::{
    AdapterError, Call, CapabilityMatrix, Ctx, DrainStatus, Enrollment, ExternalReceipt,
    ExternalReceiptKind, Health, Intent, InventoryItem, MarketAdapter, MarketSide, MatrixBuilder,
    Obligation, ObligationKind, Operation, Probe, Published, Quote, QuoteRequest, Reconciled,
    TransportError, Withdrawn,
};
use crate::adapters::util::{
    boolean, integer, json, list, micros_arg, number, safe_id, text, usd_to_micros,
    version_supported,
};
use crate::money::Micros;
use crate::venue::Venue;

pub const NO_PRICE_CONTROL: &str = "payout rates are set by Storj; there is no price or bidding interface; enrolling a disk is a separate long-term operator opt-in done at node setup, not an automatic action";
pub const NO_AUTOMATIC_EXIT: &str = "leaving Storj means graceful exit, which takes about 30 days, cannot be cancelled and needs a minimum node age; it is run only by an explicit operator exit policy, never automatically, and occupied disk is never deleted";
pub const NO_DRAIN: &str = "a storage node has no drain: pausing or disabling Auto Earn keeps the node serving its stored data; leaving Storj means graceful exit, which takes about 30 days, cannot be cancelled and needs a minimum node age; it is run only by an explicit operator exit policy, never automatically, and occupied disk is never deleted";
pub const NO_RECONCILE: &str = "enrolling a storage node is a one-time operator setup; Auto Earn writes nothing to Storj, so there is no operation to reconcile";
pub const DEMAND_BLOCKED: &str = "Storj object storage is billed in arrears with no customer-set hard spending cap, and reselling it requires a partner agreement; object storage is never offered as host disk";

/// Hours in a month as the storage node counts them (`payout.DiskSpace /= 720`
/// in `storagenode/payouts/estimatedpayouts/service.go`).
const HOURS_PER_MONTH: u128 = 720;
const BYTES_PER_TB: u128 = 1_000_000_000_000;
const MICROS_PER_CENT: u128 = 10_000;

#[derive(Clone, Debug)]
pub struct Config {
    /// Base URL of the node's local console API (the dashboard port).
    pub api_base: String,
    /// The storagenode version this adapter was written against.
    pub pinned_version: String,
    /// A last satellite contact older than this fails `health`. This is an
    /// operator threshold, not a Storj figure: the API reports only the time.
    pub max_last_contact_age_secs: i64,
    /// How many months before `since` paystubs are still asked for. A paystub
    /// for a month is issued in the following month, so the window must reach back.
    pub receipt_lookback_months: u32,
    /// The furthest back receipts are ever read, in months.
    pub max_receipt_months: u32,
    /// How long a quote built from the node's price model stays valid.
    pub quote_ttl_secs: i64,
    /// Used only by `graceful_exit_plan` (the documented docker form).
    pub docker_program: String,
    pub container: String,
    pub node_binary: String,
    pub config_dir: String,
    pub identity_dir: String,
}

impl Default for Config {
    fn default() -> Self {
        Config {
            api_base: "http://127.0.0.1:14002".to_string(),
            pinned_version: "1.168.0".to_string(),
            max_last_contact_age_secs: 7200,
            receipt_lookback_months: 2,
            max_receipt_months: 36,
            quote_ttl_secs: 3600,
            docker_program: "docker".to_string(),
            container: "storagenode".to_string(),
            node_binary: "/app/bin/storagenode".to_string(),
            config_dir: "/app/config".to_string(),
            identity_dir: "/app/identity".to_string(),
        }
    }
}

pub struct Adapter {
    pub config: Config,
}

/// What a satellite withholds from this node, from `/api/heldamount/held-history`.
/// A balance, not a receipt: it moves every month, so it is not fed to the
/// ledger (see `receipts`), only shown.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HeldBalance {
    pub satellite_id: String,
    pub satellite_name: String,
    /// Withheld in months 1 to 3, 4 to 6 and 7 to 9 of the node's life.
    pub held_first_period: Micros,
    pub held_second_period: Micros,
    pub held_third_period: Micros,
    pub total_held: Micros,
    /// Held money already returned to the operator.
    pub total_disposed: Micros,
    /// Still withheld: `total_held - total_disposed`, as the node's web client shows it.
    pub outstanding: Micros,
    pub joined_at: Option<i64>,
}

struct Satellite {
    id: String,
    url: String,
    disqualified: Option<String>,
    suspended: Option<String>,
    vetted: bool,
}

struct Disk {
    used: u64,
    available: u64,
    allocated: u64,
    trash: u64,
    overused: u64,
}

struct Dashboard {
    node_id: String,
    wallet: Option<String>,
    version: Option<String>,
    up_to_date: bool,
    last_pinged: Option<i64>,
    quic_status: Option<String>,
    satellites: Vec<Satellite>,
    disk: Disk,
}

struct SatelliteDetail {
    /// Month-to-date average of the bytes this satellite stores here.
    average_usage_bytes: u64,
    /// Month-to-date byte-hours.
    storage_summary: f64,
    joined_at: Option<i64>,
    /// Cents per TB-month, from the embedded price model.
    disk_price_cents: Option<u64>,
}

fn unsupported<T>(operation: Operation, side: MarketSide, reason: &str) -> Result<T, AdapterError> {
    Err(AdapterError::Unsupported {
        venue: Venue::Storj,
        operation,
        side,
        reason: reason.to_string(),
    })
}

fn parse<T>(detail: &str) -> Result<T, AdapterError> {
    Err(AdapterError::Parse {
        detail: detail.to_string(),
    })
}

/// The node's local API did not answer at all (as opposed to answering badly).
fn not_running(e: &AdapterError) -> bool {
    matches!(
        e,
        AdapterError::Transport {
            error: TransportError::Unreachable { .. } | TransportError::NotInstalled { .. }
        }
    )
}

fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// Months since year 0 for a Unix time: `year * 12 + (month - 1)`.
fn month_index(unix: i64) -> i64 {
    let z = unix.div_euclid(86_400) + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + if m <= 2 { 1 } else { 0 };
    y * 12 + (m - 1)
}

/// A period as the node spells it: `2006-01` (`private/date/utils.go` `PeriodToTime`).
fn period_of(index: i64) -> String {
    format!(
        "{:04}-{:02}",
        index.div_euclid(12),
        index.rem_euclid(12) + 1
    )
}

fn period_index(period: &str) -> Option<i64> {
    let (y, m) = period.split_once('-')?;
    if y.len() != 4 || m.len() != 2 {
        return None;
    }
    let (y, m) = (y.parse::<i64>().ok()?, m.parse::<i64>().ok()?);
    if (1..=12).contains(&m) {
        Some(y * 12 + (m - 1))
    } else {
        None
    }
}

/// A Go `time.Time` as JSON (RFC 3339, optional fraction, `Z` or an offset)
/// as Unix seconds. The zero time (`0001-01-01T00:00:00Z`) means "never".
fn rfc3339_to_unix(s: &str) -> Option<i64> {
    let b = s.as_bytes();
    if b.len() < 20
        || b[4] != b'-'
        || b[7] != b'-'
        || !matches!(b[10], b'T' | b't')
        || b[13] != b':'
        || b[16] != b':'
    {
        return None;
    }
    let num = |from: usize, to: usize| -> Option<i64> {
        let part = s.get(from..to)?;
        if part.bytes().all(|c| c.is_ascii_digit()) {
            part.parse::<i64>().ok()
        } else {
            None
        }
    };
    let (y, mo, d) = (num(0, 4)?, num(5, 7)?, num(8, 10)?);
    let (h, mi, sec) = (num(11, 13)?, num(14, 16)?, num(17, 19)?);
    if !(1..=12).contains(&mo) || !(1..=31).contains(&d) || h > 23 || mi > 59 || sec > 60 {
        return None;
    }
    let mut rest = s.get(19..)?;
    if let Some(frac) = rest.strip_prefix('.') {
        rest = frac.trim_start_matches(|c: char| c.is_ascii_digit());
    }
    let offset = match rest {
        "Z" | "z" => 0,
        _ => {
            let sign = match rest.as_bytes().first() {
                Some(b'+') => 1,
                Some(b'-') => -1,
                _ => return None,
            };
            if rest.len() != 6 || rest.as_bytes()[3] != b':' {
                return None;
            }
            let oh = rest.get(1..3)?.parse::<i64>().ok()?;
            let om = rest.get(4..6)?.parse::<i64>().ok()?;
            sign * (oh * 3600 + om * 60)
        }
    };
    let unix = days_from_civil(y, mo, d) * 86_400 + h * 3600 + mi * 60 + sec - offset;
    if unix > 0 { Some(unix) } else { None }
}

fn time_field(v: &Value, key: &str) -> Option<i64> {
    v.get(key).and_then(Value::as_str).and_then(rfc3339_to_unix)
}

/// A non-negative integer amount. Missing or negative is a parse error:
/// money is never guessed.
fn amount(v: &Value, key: &str) -> Result<u64, AdapterError> {
    match integer(v, &[key]) {
        Some(n) if n >= 0 => Ok(n as u64),
        Some(n) => parse(&format!("{key} is negative ({n})")),
        None => parse(&format!("{key} is missing or not a number")),
    }
}

/// What Storj pays per hour for `stored_bytes` at `cents_per_tb_month`,
/// rounded down to a whole micro-USD.
///
/// The conversion and what it assumes:
/// * the rate is integer cents per TB-month and a TB is 10^12 bytes, exactly
///   as `estimatedpayouts.go` uses it (`DiskSpace * price / 10^12`);
/// * a month is 720 hours, as the node itself divides byte-hours;
/// * only storage is counted. Egress and audit or repair traffic are paid per
///   TB moved and cannot be forecast, so they are stated on the quote and
///   left out of the hourly figure;
/// * it is gross: the held-back share of a young node's earnings is not deducted.
///
/// At 135 cents (1.35 USD per TB-month, the documented rate since
/// 2026-09-01) one TB earns 1875 micro-USD an hour.
pub fn storage_reward_per_hour(stored_bytes: u64, cents_per_tb_month: u64) -> Micros {
    // Two u64 factors fit a u128; the third is saturated so absurd input cannot overflow.
    let micros = (stored_bytes as u128 * cents_per_tb_month as u128)
        .saturating_mul(MICROS_PER_CENT)
        / (BYTES_PER_TB * HOURS_PER_MONTH);
    micros.min(u64::MAX as u128) as Micros
}

fn usd_receipt(
    id: String,
    kind: ExternalReceiptKind,
    reference: String,
    micros: Micros,
    at: i64,
    settled: bool,
    payout_ref: Option<String>,
) -> ExternalReceipt {
    ExternalReceipt {
        id,
        venue: Venue::Storj,
        kind,
        reference,
        asset: "USD".to_string(),
        amount_raw: micros_arg(micros),
        usd: Some(micros),
        converted_at: None,
        at,
        billable_secs: 0,
        settled,
        payout_ref,
    }
}

impl Adapter {
    pub fn new(config: Config) -> Self {
        Self { config }
    }

    fn get(&self, cx: &mut Ctx<'_>, path: &str) -> Result<Value, AdapterError> {
        let url = format!("{}{}", self.config.api_base.trim_end_matches('/'), path);
        let reply = cx.call_ok(&Call::get(Venue::Storj, &url))?;
        json(&reply)
    }

    fn dashboard(&self, cx: &mut Ctx<'_>) -> Result<Dashboard, AdapterError> {
        let v = self.get(cx, "/api/sno/")?;
        let Some(node_id) = text(&v, &["nodeID"]).filter(|s| !s.is_empty()) else {
            return parse("the dashboard reply has no nodeID");
        };
        let Some(disk) = v.get("diskSpace").filter(|d| d.is_object()) else {
            return parse("the dashboard reply has no diskSpace");
        };
        let disk = Disk {
            used: amount(disk, "used")?,
            available: amount(disk, "available")?,
            allocated: amount(disk, "allocated")?,
            trash: integer(disk, &["trash"]).unwrap_or(0).max(0) as u64,
            overused: integer(disk, &["overused"]).unwrap_or(0).max(0) as u64,
        };
        let mut satellites = Vec::new();
        // A node no satellite has rated yet encodes the list as null.
        for s in list(&v, &["satellites"])
            .map(|l| l.as_slice())
            .unwrap_or(&[])
        {
            let Some(id) = text(s, &["id"]).filter(|s| !s.is_empty()) else {
                return parse("a satellite entry has no id");
            };
            satellites.push(Satellite {
                url: text(s, &["url"]).unwrap_or_default(),
                disqualified: s
                    .get("disqualified")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                suspended: s
                    .get("suspended")
                    .and_then(Value::as_str)
                    .map(str::to_string),
                vetted: s.get("vettedAt").and_then(Value::as_str).is_some(),
                id,
            });
        }
        Ok(Dashboard {
            node_id,
            wallet: text(&v, &["wallet"]).filter(|s| !s.is_empty()),
            version: text(&v, &["version"]).filter(|s| !s.is_empty()),
            up_to_date: boolean(&v, &["upToDate"]).unwrap_or(false),
            last_pinged: time_field(&v, "lastPinged"),
            quic_status: text(&v, &["quicStatus"]).filter(|s| !s.is_empty()),
            satellites,
            disk,
        })
    }

    fn satellite(&self, cx: &mut Ctx<'_>, id: &str) -> Result<SatelliteDetail, AdapterError> {
        let v = self.get(cx, &format!("/api/sno/satellite/{}", safe_id(id)?))?;
        let avg = match number(&v, &["averageUsageBytes"]) {
            Some(f) if f.is_finite() && f >= 0.0 => f as u64,
            _ => return parse("the satellite reply has no usable averageUsageBytes"),
        };
        // `PriceModel` has no JSON tags in source, so its keys are capitalized.
        let disk_price_cents = v
            .get("priceModel")
            .and_then(|p| integer(p, &["DiskSpace"]))
            .filter(|c| *c >= 0)
            .map(|c| c as u64);
        Ok(SatelliteDetail {
            average_usage_bytes: avg,
            storage_summary: number(&v, &["storageSummary"])
                .filter(|f| f.is_finite() && *f >= 0.0)
                .unwrap_or(0.0),
            joined_at: time_field(&v, "nodeJoinedAt"),
            disk_price_cents,
        })
    }

    /// What each satellite withholds, from `/api/heldamount/held-history`.
    pub fn held_balances(&self, cx: &mut Ctx<'_>) -> Result<Vec<HeldBalance>, AdapterError> {
        let v = self.get(cx, "/api/heldamount/held-history")?;
        let mut out = Vec::new();
        for h in list(&v, &[]).map(|l| l.as_slice()).unwrap_or(&[]) {
            let Some(satellite_id) = text(h, &["satelliteID"]).filter(|s| !s.is_empty()) else {
                return parse("a held-history entry has no satelliteID");
            };
            let total_held = amount(h, "totalHeld")?;
            let total_disposed = amount(h, "totalDisposed")?;
            out.push(HeldBalance {
                satellite_id,
                satellite_name: text(h, &["satelliteName"]).unwrap_or_default(),
                held_first_period: amount(h, "holdForFirstPeriod")?,
                held_second_period: amount(h, "holdForSecondPeriod")?,
                held_third_period: amount(h, "holdForThirdPeriod")?,
                total_held,
                total_disposed,
                outstanding: total_held.saturating_sub(total_disposed),
                joined_at: time_field(h, "joinedAt"),
            });
        }
        Ok(out)
    }

    /// The documented commands for an operator-initiated graceful exit from
    /// one satellite: `storagenode exit-satellite` to start it, then
    /// `storagenode exit-status` to follow it (the docker form from
    /// <https://storj.dev/node/faq/graceful-exit-guide>).
    ///
    /// This is a plan for the operator and is never invoked by the broker:
    /// `withdraw` and `drain` are blocked. A graceful exit takes about 30
    /// days, cannot be cancelled, needs a minimum node age (15 months,
    /// temporarily 6) and forfeits the held amount if it fails.
    ///
    /// `exit-satellite` is interactive. It asks for confirmation and then for
    /// the satellite's domain name on standard input; neither the
    /// documentation nor `cmd/storagenode/cmd_gracefulexit.go` has a flag
    /// that names the satellite. So `satellite_id` is validated and labels
    /// the plan's operation id, and the operator types the choice.
    pub fn graceful_exit_plan(&self, satellite_id: &str) -> Result<Vec<Call>, AdapterError> {
        let id = safe_id(satellite_id)?;
        if !id.chars().all(|c| c.is_ascii_alphanumeric()) {
            return Err(AdapterError::Unsafe {
                detail: format!("{id:?} is not a satellite id"),
            });
        }
        let c = &self.config;
        let start = Call::exec(
            Venue::Storj,
            &c.docker_program,
            &[
                "exec",
                "-it",
                &c.container,
                &c.node_binary,
                "exit-satellite",
                "--config-dir",
                &c.config_dir,
            ],
        )
        .writing(&format!("operator-graceful-exit:{id}"));
        let status = Call::exec(
            Venue::Storj,
            &c.docker_program,
            &[
                "exec",
                "-it",
                &c.container,
                &c.node_binary,
                "exit-status",
                "--config-dir",
                &c.config_dir,
                "--identity-dir",
                &c.identity_dir,
            ],
        );
        Ok(vec![start, status])
    }
}

impl MarketAdapter for Adapter {
    fn venue(&self) -> Venue {
        Venue::Storj
    }

    fn capabilities(&self, qualified: bool) -> CapabilityMatrix {
        use MarketSide::Supply;
        MatrixBuilder::new(Venue::Storj, crate::venue::STORJ.pinned, qualified)
            .observe(Supply, Operation::Probe, "GET /api/sno/ on the node's local console API (read from the open-source server; not in the documentation)")
            .observe(Supply, Operation::Capabilities, "static: read-only against the node's local console API")
            .observe(Supply, Operation::Health, "GET /api/sno/: reachable, up to date and a recent lastPinged")
            .observe(Supply, Operation::Inventory, "GET /api/sno/ diskSpace and GET /api/sno/satellite/{id}")
            .observe(Supply, Operation::Quote, "GET /api/sno/satellites/{id}/pricing: the fixed payout rates, converted to an hourly figure for the stored bytes")
            .observe(Supply, Operation::Obligations, "GET /api/sno/satellite/{id}: one stored-data obligation per satellite holding data")
            .observe(Supply, Operation::Receipts, "GET /api/heldamount/paystubs, /periods, /payout-history and /api/sno/estimated-payout")
            .blocked(Supply, Operation::Plan, NO_PRICE_CONTROL)
            .blocked(Supply, Operation::Publish, NO_PRICE_CONTROL)
            .blocked(Supply, Operation::Amend, NO_PRICE_CONTROL)
            .blocked(Supply, Operation::Withdraw, NO_AUTOMATIC_EXIT)
            .blocked(Supply, Operation::Drain, NO_DRAIN)
            .blocked(Supply, Operation::Reconcile, NO_RECONCILE)
            .block_rest(MarketSide::Demand, DEMAND_BLOCKED)
            .build()
    }

    fn probe(&mut self, cx: &mut Ctx<'_>) -> Result<Probe, AdapterError> {
        let d = match self.dashboard(cx) {
            Ok(d) => d,
            Err(e) if not_running(&e) => {
                return Ok(Probe {
                    venue: Venue::Storj,
                    installed: false,
                    version: None,
                    version_supported: false,
                    enrollment: Enrollment::Unknown,
                    account: None,
                    eligible: false,
                    blockers: vec![format!("the storage node's local API did not answer at {}: {e}", self.config.api_base)],
                    notes: vec!["setting up a storage node is a one-time operator step (identity, wallet, dedicated disk); it is never done automatically".to_string()],
                });
            }
            Err(e) => return Err(e),
        };
        let mut blockers = Vec::new();
        let mut notes = Vec::new();
        let supported = d
            .version
            .as_deref()
            .map(|v| version_supported(v, &self.config.pinned_version))
            .unwrap_or(false);
        match &d.version {
            Some(v) if !supported => blockers.push(format!(
                "storagenode {v} is not the supported line (written against {})",
                self.config.pinned_version
            )),
            None => blockers.push("the node did not report its version".to_string()),
            _ => {}
        }
        if !d.up_to_date {
            blockers.push(
                "the node reports it is below the minimum version Storj allows (upToDate is false)"
                    .to_string(),
            );
        }
        for s in &d.satellites {
            let name = if s.url.is_empty() {
                s.id.as_str()
            } else {
                s.url.as_str()
            };
            if let Some(at) = &s.disqualified {
                blockers.push(format!("disqualified on satellite {name} since {at}"));
            }
            if let Some(at) = &s.suspended {
                blockers.push(format!("suspended on satellite {name} since {at}"));
            }
            if !s.vetted {
                notes.push(format!("not yet vetted on satellite {name}: it sends only a small share of uploads until then"));
            }
        }
        let enrollment = if d.satellites.is_empty() {
            blockers.push("no satellite has rated this node yet".to_string());
            Enrollment::Pending
        } else {
            Enrollment::Approved
        };
        if d.wallet.is_none() {
            blockers.push("the node has no payout wallet configured".to_string());
        }
        notes.push(format!(
            "node {}; {} satellites; {} of {} allocated bytes used",
            d.node_id,
            d.satellites.len(),
            d.disk.used,
            d.disk.allocated
        ));
        if let Some(q) = &d.quic_status {
            notes.push(format!("QUIC: {q}"));
        }
        Ok(Probe {
            venue: Venue::Storj,
            installed: true,
            version: d.version,
            version_supported: supported,
            enrollment,
            account: d.wallet,
            eligible: blockers.is_empty(),
            blockers,
            notes,
        })
    }

    fn health(&mut self, cx: &mut Ctx<'_>) -> Result<Health, AdapterError> {
        let d = match self.dashboard(cx) {
            Ok(d) => d,
            Err(e) if not_running(&e) => {
                return Ok(Health {
                    ok: false,
                    detail: format!(
                        "the storage node's local API did not answer at {}: {e}",
                        self.config.api_base
                    ),
                });
            }
            Err(e) => return Err(e),
        };
        // The API has no "online" flag. Like the node's own dashboard, online
        // is read off the last time a satellite reached the node.
        let mut problems = Vec::new();
        let contact = match d.last_pinged {
            None => {
                problems
                    .push("no satellite has contacted the node (lastPinged is unset)".to_string());
                "no satellite contact".to_string()
            }
            Some(t) => {
                let age = (cx.now - t).max(0);
                if age > self.config.max_last_contact_age_secs {
                    problems.push(format!(
                        "offline: the last satellite contact was {age} s ago (limit {} s)",
                        self.config.max_last_contact_age_secs
                    ));
                }
                format!("last satellite contact {age} s ago")
            }
        };
        if !d.up_to_date {
            problems.push("below the minimum version Storj allows".to_string());
        }
        let disqualified = d
            .satellites
            .iter()
            .filter(|s| s.disqualified.is_some())
            .count();
        if disqualified > 0 {
            problems.push(format!(
                "disqualified on {disqualified} of {} satellites",
                d.satellites.len()
            ));
        }
        if problems.is_empty() {
            Ok(Health {
                ok: true,
                detail: format!(
                    "online; {contact}; version {}",
                    d.version.as_deref().unwrap_or("unknown")
                ),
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
            return unsupported(Operation::Inventory, side, DEMAND_BLOCKED);
        }
        let d = self.dashboard(cx)?;
        let mut items = vec![InventoryItem {
            external_id: d.node_id.clone(),
            label: "storage node disk".to_string(),
            listed: !d.satellites.is_empty(),
            ask_per_hour: None,
            occupied: d.disk.used > 0,
            end_at: None,
            detail: format!(
                "allocated {} bytes; used {}; available {}; trash {}; overused {}",
                d.disk.allocated, d.disk.used, d.disk.available, d.disk.trash, d.disk.overused
            ),
        }];
        for s in &d.satellites {
            let detail = self.satellite(cx, &s.id)?;
            items.push(InventoryItem {
                external_id: s.id.clone(),
                label: if s.url.is_empty() {
                    format!("satellite {}", s.id)
                } else {
                    format!("satellite {}", s.url)
                },
                listed: s.disqualified.is_none(),
                ask_per_hour: None,
                occupied: detail.average_usage_bytes > 0 || detail.storage_summary > 0.0,
                end_at: None,
                detail: format!(
                    "stores {} bytes on average this month ({} byte-hours)",
                    detail.average_usage_bytes, detail.storage_summary
                ),
            });
        }
        Ok(items)
    }

    fn quote(&mut self, cx: &mut Ctx<'_>, req: &QuoteRequest) -> Result<Vec<Quote>, AdapterError> {
        if req.side == MarketSide::Demand {
            return unsupported(Operation::Quote, req.side, DEMAND_BLOCKED);
        }
        let d = self.dashboard(cx)?;
        let mut quotes = Vec::new();
        for s in d.satellites.iter().filter(|s| s.disqualified.is_none()) {
            let id = safe_id(&s.id)?;
            let p = self.get(cx, &format!("/api/sno/satellites/{id}/pricing"))?;
            let (disk, egress) = (amount(&p, "diskSpace")?, amount(&p, "egressBandwidth")?);
            let (repair, audit) = (
                amount(&p, "repairBandwidth")?,
                amount(&p, "auditBandwidth")?,
            );
            let stored = self.satellite(cx, id)?.average_usage_bytes;
            quotes.push(Quote {
                venue: Venue::Storj,
                side: MarketSide::Supply,
                external_id: s.id.clone(),
                // See `storage_reward_per_hour` for the conversion and its assumptions.
                price_per_hour: storage_reward_per_hour(stored, disk),
                setup: 0,
                storage_per_hour: 0,
                // Cents per TB to micro-USD per GB: 10000 micro-USD a cent, 1000 GB a TB.
                egress_per_gb: egress.saturating_mul(10),
                billing_increment_secs: 3600,
                hard_end_at: None,
                expires_at: cx.now + self.config.quote_ttl_secs,
                observed_at: cx.now,
                interruptible: false,
                fixed_reward: true,
                region: s.url.clone(),
                summary: format!(
                    "fixed Storj payout for the {stored} bytes this satellite stores here on average this month; storage only, gross of any held-back share; egress and audit or repair traffic are paid per TB on top"
                ),
                raw_price: format!("{disk} cents/TB-month stored; {egress} cents/TB egress; {audit} cents/TB audit; {repair} cents/TB repair"),
                asset: "USD".to_string(),
            });
        }
        Ok(quotes)
    }

    fn plan(&self, intent: &Intent) -> Result<Vec<Call>, AdapterError> {
        unsupported(
            Operation::Plan,
            intent.side,
            if intent.side == MarketSide::Demand {
                DEMAND_BLOCKED
            } else {
                NO_PRICE_CONTROL
            },
        )
    }

    fn publish(&mut self, _cx: &mut Ctx<'_>, intent: &Intent) -> Result<Published, AdapterError> {
        unsupported(
            Operation::Publish,
            intent.side,
            if intent.side == MarketSide::Demand {
                DEMAND_BLOCKED
            } else {
                NO_PRICE_CONTROL
            },
        )
    }

    fn amend(
        &mut self,
        _cx: &mut Ctx<'_>,
        _reference: &str,
        intent: &Intent,
    ) -> Result<Published, AdapterError> {
        unsupported(
            Operation::Amend,
            intent.side,
            if intent.side == MarketSide::Demand {
                DEMAND_BLOCKED
            } else {
                NO_PRICE_CONTROL
            },
        )
    }

    fn withdraw(
        &mut self,
        _cx: &mut Ctx<'_>,
        side: MarketSide,
        _reference: &str,
        _op_id: &str,
    ) -> Result<Withdrawn, AdapterError> {
        unsupported(
            Operation::Withdraw,
            side,
            if side == MarketSide::Demand {
                DEMAND_BLOCKED
            } else {
                NO_AUTOMATIC_EXIT
            },
        )
    }

    fn obligations(
        &mut self,
        cx: &mut Ctx<'_>,
        side: MarketSide,
    ) -> Result<Vec<Obligation>, AdapterError> {
        if side == MarketSide::Demand {
            return unsupported(Operation::Obligations, side, DEMAND_BLOCKED);
        }
        let d = self.dashboard(cx)?;
        let mut out = Vec::new();
        for s in &d.satellites {
            // A satellite whose usage cannot be read fails the whole call: an
            // unreadable obligation is never reported as no obligation.
            let detail = self.satellite(cx, &s.id)?;
            if detail.average_usage_bytes == 0 && detail.storage_summary <= 0.0 {
                continue;
            }
            let name = if s.url.is_empty() {
                s.id.as_str()
            } else {
                s.url.as_str()
            };
            out.push(Obligation {
                reference: format!("storj:{}:{}", d.node_id, s.id),
                kind: ObligationKind::StoredData,
                side: MarketSide::Supply,
                external_id: Some(s.id.clone()),
                binding: true,
                started_at: detail.joined_at,
                // Entrusted data has no end: it is never deleted and the
                // disk is never rotated to other work.
                ends_at: None,
                rate_per_hour: detail.disk_price_cents.map(|c| storage_reward_per_hour(detail.average_usage_bytes, c)),
                // The operator enrolled the node; Auto Earn created nothing here.
                owner_op: None,
                detail: format!("satellite {name} stores {} bytes here on average this month; the data is never deleted", detail.average_usage_bytes),
            });
        }
        if out.is_empty() && d.disk.used > 0 {
            // The disk holds pieces no satellite summary accounts for yet
            // (the month has just turned, or a satellite left the list).
            out.push(Obligation {
                reference: format!("storj:{}", d.node_id),
                kind: ObligationKind::StoredData,
                side: MarketSide::Supply,
                external_id: Some(d.node_id.clone()),
                binding: true,
                started_at: None,
                ends_at: None,
                rate_per_hour: None,
                owner_op: None,
                detail: format!("the node holds {} bytes of stored pieces not yet attributed to a satellite; the data is never deleted", d.disk.used),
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
        unsupported(
            Operation::Drain,
            side,
            if side == MarketSide::Demand {
                DEMAND_BLOCKED
            } else {
                NO_DRAIN
            },
        )
    }

    /// Paystubs, payouts and the running estimate, all in USD.
    ///
    /// * One `Earning` per satellite and month from the paystub: what the
    ///   month paid after the hold-back (`paid - disposed`). It names the
    ///   payout that will settle it and is `settled` once the paystub shows
    ///   money distributed.
    /// * One `Held` per satellite and month: the paystub's `held`. Earning
    ///   plus Held is the month's gross (the web client's
    ///   `paid + held - disposed`), so nothing is counted twice.
    /// * One `Payout` per satellite and month once the payout history carries
    ///   a transaction receipt. It is dated when it is first seen: the API
    ///   gives no payout time. A payout can exceed the earning it settles
    ///   (rolled-over months, returned held money); the ledger records the
    ///   excess as unmatched funds.
    /// * The current month's estimate as an unsettled `Earning` with no USD
    ///   value: its figure is in `amount_raw` only, so the ledger shows it as
    ///   an estimate and the paystub that follows is not added on top of it.
    ///
    /// Receipts are selected by month, not by `at`: a paystub for a month
    /// arrives in the next one, so the window reaches back
    /// `receipt_lookback_months` before `since`. Ids are stable; repeated
    /// delivery is expected.
    fn receipts(
        &mut self,
        cx: &mut Ctx<'_>,
        side: MarketSide,
        since: i64,
    ) -> Result<Vec<ExternalReceipt>, AdapterError> {
        if side == MarketSide::Demand {
            return unsupported(Operation::Receipts, side, DEMAND_BLOCKED);
        }
        let end = month_index(cx.now);
        let floor = end - self.config.max_receipt_months as i64;
        let start = (month_index(since.max(0)) - self.config.receipt_lookback_months as i64)
            .clamp(floor, end);
        let mut out = Vec::new();

        let stubs = self.get(
            cx,
            &format!(
                "/api/heldamount/paystubs/{}/{}",
                period_of(start),
                period_of(end)
            ),
        )?;
        for p in list(&stubs, &[]).map(|l| l.as_slice()).unwrap_or(&[]) {
            let (Some(sat), Some(period)) = (text(p, &["satelliteId"]), text(p, &["period"]))
            else {
                return parse("a paystub has no satelliteId or period");
            };
            if period_index(&period).is_none() {
                return parse(&format!("paystub period {period:?} is not YYYY-MM"));
            }
            let Some(at) = time_field(p, "created") else {
                return parse("a paystub has no created time");
            };
            let (paid, held, disposed) = (
                amount(p, "paid")?,
                amount(p, "held")?,
                amount(p, "disposed")?,
            );
            let distributed = amount(p, "distributed")?;
            let key = format!("{sat}:{period}");
            out.push(usd_receipt(
                format!("storj:paystub:{key}"),
                ExternalReceiptKind::Earning,
                key.clone(),
                paid.saturating_sub(disposed),
                at,
                distributed > 0,
                Some(format!("storj:payout:{key}")),
            ));
            if held > 0 {
                out.push(usd_receipt(
                    format!("storj:held:{key}"),
                    ExternalReceiptKind::Held,
                    key,
                    held,
                    at,
                    false,
                    None,
                ));
            }
        }

        let periods = self.get(cx, "/api/heldamount/periods")?;
        for period in list(&periods, &[]).map(|l| l.as_slice()).unwrap_or(&[]) {
            let Some(period) = period.as_str() else {
                return parse("a payout period is not a string");
            };
            match period_index(period) {
                Some(i) if i >= start && i <= end => {}
                Some(_) => continue,
                None => return parse(&format!("payout period {period:?} is not YYYY-MM")),
            }
            let history = self.get(cx, &format!("/api/heldamount/payout-history/{period}"))?;
            for h in list(&history, &[]).map(|l| l.as_slice()).unwrap_or(&[]) {
                let Some(sat) = text(h, &["satelliteID"]) else {
                    return parse("a payout-history entry has no satelliteID");
                };
                let (paid, distributed) = (amount(h, "paid")?, amount(h, "distributed")?);
                let Some(receipt) = text(h, &["receipt"]).filter(|r| !r.is_empty()) else {
                    // No transaction yet: below the payout threshold, or not sent.
                    continue;
                };
                out.push(usd_receipt(
                    format!("storj:payout:{sat}:{period}"),
                    ExternalReceiptKind::Payout,
                    receipt.clone(),
                    if distributed > 0 { distributed } else { paid },
                    cx.now,
                    true,
                    Some(receipt),
                ));
            }
        }

        let estimate = self.get(cx, "/api/sno/estimated-payout")?;
        let Some(month) = estimate.get("currentMonth").filter(|m| m.is_object()) else {
            return parse("the estimated payout has no currentMonth");
        };
        let mut cents = 0.0;
        for key in [
            "diskSpacePayout",
            "egressBandwidthPayout",
            "egressRepairAuditPayout",
        ] {
            match number(month, &[key]) {
                Some(c) if c.is_finite() && c >= 0.0 => cents += c,
                _ => return parse(&format!("the estimated payout has no usable {key}")),
            }
        }
        // Fractional cents, each already rounded to two places by the node.
        let Some(micros) = usd_to_micros(cents / 100.0) else {
            return parse("the estimated payout is out of range");
        };
        if micros > 0 {
            let period = period_of(end);
            out.push(ExternalReceipt {
                id: format!("storj:estimate:{period}"),
                venue: Venue::Storj,
                kind: ExternalReceiptKind::Earning,
                reference: period,
                asset: "USD".to_string(),
                amount_raw: micros_arg(micros),
                usd: None,
                converted_at: None,
                at: cx.now,
                billable_secs: 0,
                settled: false,
                payout_ref: None,
            });
        }
        Ok(out)
    }

    fn reconcile(
        &mut self,
        _cx: &mut Ctx<'_>,
        side: MarketSide,
        _op_id: &str,
    ) -> Result<Reconciled, AdapterError> {
        unsupported(
            Operation::Reconcile,
            side,
            if side == MarketSide::Demand {
                DEMAND_BLOCKED
            } else {
                NO_RECONCILE
            },
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn go_times_and_periods() {
        assert_eq!(rfc3339_to_unix("1970-01-02T00:00:00Z"), Some(86_400));
        assert_eq!(
            rfc3339_to_unix("2026-12-22T10:15:30.123456789Z"),
            Some(1_797_934_530)
        );
        assert_eq!(
            rfc3339_to_unix("2026-12-22T11:15:30+01:00"),
            Some(1_797_934_530)
        );
        assert_eq!(
            rfc3339_to_unix("0001-01-01T00:00:00Z"),
            None,
            "the Go zero time means never"
        );
        assert_eq!(rfc3339_to_unix("yesterday"), None);
        assert_eq!(rfc3339_to_unix("2026-13-01T00:00:00Z"), None);
        assert_eq!(period_of(month_index(1_797_934_530)), "2026-12");
        assert_eq!(period_of(month_index(0)), "1970-01");
        assert_eq!(period_of(month_index(1_797_934_530) - 12), "2025-12");
        assert_eq!(period_index("2026-12"), Some(month_index(1_797_934_530)));
        assert_eq!(period_index("2026-1"), None);
        assert_eq!(period_index("2026-13"), None);
    }

    #[test]
    fn the_documented_rate_converts_exactly() {
        assert_eq!(storage_reward_per_hour(1_000_000_000_000, 135), 1875);
        assert_eq!(
            storage_reward_per_hour(1_000_000_000_000, 135) * 720,
            1_350_000
        );
        assert_eq!(storage_reward_per_hour(0, 135), 0);
        assert_eq!(storage_reward_per_hour(u64::MAX, u64::MAX), u64::MAX);
    }
}
