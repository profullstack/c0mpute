//! The contract every marketplace adapter implements, and the only door to
//! the outside world.
//!
//! An adapter turns typed operations (probe, capabilities, inventory, quote,
//! plan, publish, amend, withdraw, obligations, drain, receipts, reconcile,
//! health) into calls on a [`Transport`]: an argv for a supported CLI, or an
//! HTTP request to a documented endpoint. Adapters never build shell strings,
//! and nothing read from a market ever becomes a program name or a flag
//! name: market data only ever fills argument *values* the adapter chose.
//!
//! Every call says whether it writes. Shadow mode wraps the transport in
//! [`ShadowGuard`], which refuses writes outright, so "zero external writes"
//! is enforced at the door and not by convention.
//!
//! An operation a provider does not support returns
//! [`AdapterError::Unsupported`] with the reason; it is never simulated.

use std::collections::BTreeMap;
use std::fmt;

use serde::{Deserialize, Serialize};

use crate::money::Micros;
use crate::venue::Venue;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Operation {
    Probe,
    Capabilities,
    Inventory,
    Quote,
    Plan,
    Publish,
    Amend,
    Withdraw,
    Obligations,
    Drain,
    Receipts,
    Reconcile,
    Health,
}

impl Operation {
    pub const ALL: [Operation; 13] = [
        Operation::Probe,
        Operation::Capabilities,
        Operation::Inventory,
        Operation::Quote,
        Operation::Plan,
        Operation::Publish,
        Operation::Amend,
        Operation::Withdraw,
        Operation::Obligations,
        Operation::Drain,
        Operation::Receipts,
        Operation::Reconcile,
        Operation::Health,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Operation::Probe => "probe",
            Operation::Capabilities => "capabilities",
            Operation::Inventory => "inventory",
            Operation::Quote => "quote",
            Operation::Plan => "plan",
            Operation::Publish => "publish",
            Operation::Amend => "amend",
            Operation::Withdraw => "withdraw",
            Operation::Obligations => "obligations",
            Operation::Drain => "drain",
            Operation::Receipts => "receipts",
            Operation::Reconcile => "reconcile",
            Operation::Health => "health",
        }
    }

    /// Does the operation change provider state?
    pub fn writes(self) -> bool {
        matches!(
            self,
            Operation::Publish | Operation::Amend | Operation::Withdraw | Operation::Drain
        )
    }
}

/// Which side of the venue an operation acts on.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MarketSide {
    /// We supply capacity (export destination).
    Supply,
    /// We buy capacity (import source).
    Demand,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OpStatus {
    /// Qualified by a canary and allowed to write.
    Live,
    /// Reads provider state; never writes.
    ObserveOnly,
    /// The provider has no supported way to do this, or its terms forbid it.
    Blocked,
    /// Implemented against the documented interface, switched off until the
    /// market is qualified.
    Disabled,
}

impl OpStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            OpStatus::Live => "live",
            OpStatus::ObserveOnly => "observe-only",
            OpStatus::Blocked => "blocked",
            OpStatus::Disabled => "disabled",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct OpCapability {
    pub operation: Operation,
    pub side: MarketSide,
    pub status: OpStatus,
    pub reason: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CapabilityMatrix {
    pub venue: Venue,
    pub pinned: String,
    /// True only with canary evidence on record. Without it the market is
    /// labeled unverified whatever the per-operation status says.
    pub verified: bool,
    pub entries: Vec<OpCapability>,
}

impl CapabilityMatrix {
    pub fn status(&self, side: MarketSide, op: Operation) -> Option<&OpCapability> {
        self.entries
            .iter()
            .find(|e| e.side == side && e.operation == op)
    }

    pub fn any_live(&self) -> bool {
        self.entries.iter().any(|e| e.status == OpStatus::Live)
    }
}

/// Builds a capability matrix one side at a time. An operation that is not
/// named is blocked with "not implemented": a gap can never read as support.
pub struct MatrixBuilder {
    venue: Venue,
    pinned: String,
    qualified: bool,
    entries: BTreeMap<(MarketSide, Operation), (OpStatus, String)>,
}

impl MatrixBuilder {
    pub fn new(venue: Venue, pinned: &str, qualified: bool) -> Self {
        Self {
            venue,
            pinned: pinned.to_string(),
            qualified,
            entries: BTreeMap::new(),
        }
    }

    /// A read operation backed by a documented interface.
    pub fn observe(mut self, side: MarketSide, op: Operation, how: &str) -> Self {
        self.entries
            .insert((side, op), (OpStatus::ObserveOnly, how.to_string()));
        self
    }

    /// A write operation backed by a documented interface: live once the
    /// market is qualified, disabled until then.
    pub fn write(mut self, side: MarketSide, op: Operation, how: &str) -> Self {
        let (status, reason) = if self.qualified {
            (OpStatus::Live, how.to_string())
        } else {
            (
                OpStatus::Disabled,
                format!("{how}; disabled until a canary qualifies this market"),
            )
        };
        self.entries.insert((side, op), (status, reason));
        self
    }

    pub fn blocked(mut self, side: MarketSide, op: Operation, why: &str) -> Self {
        self.entries
            .insert((side, op), (OpStatus::Blocked, why.to_string()));
        self
    }

    /// Block every operation on a side that has not been set yet.
    pub fn block_rest(mut self, side: MarketSide, why: &str) -> Self {
        for op in Operation::ALL {
            self.entries
                .entry((side, op))
                .or_insert((OpStatus::Blocked, why.to_string()));
        }
        self
    }

    pub fn build(mut self) -> CapabilityMatrix {
        for side in [MarketSide::Supply, MarketSide::Demand] {
            for op in Operation::ALL {
                self.entries
                    .entry((side, op))
                    .or_insert((OpStatus::Blocked, "not implemented".to_string()));
            }
        }
        let entries = self
            .entries
            .into_iter()
            .map(|((side, operation), (status, reason))| OpCapability {
                operation,
                side,
                status,
                reason,
            })
            .collect();
        CapabilityMatrix {
            venue: self.venue,
            pinned: self.pinned,
            verified: self.qualified,
            entries,
        }
    }
}

// ---- transport -----------------------------------------------------------

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum CallKind {
    /// Run a supported CLI. `program` is a fixed name chosen by the adapter;
    /// `args` is an argv, never a shell string.
    Exec { program: String, args: Vec<String> },
    /// An HTTP request to a documented endpoint.
    Http {
        method: String,
        url: String,
        body: Option<String>,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Call {
    pub venue: Venue,
    pub kind: CallKind,
    /// Does this call change provider state?
    pub write: bool,
    /// The operation id persisted before the call, for idempotent reconciliation.
    pub op_id: Option<String>,
    /// Name of the credential to attach (a key in the node's secret store).
    /// Never the secret itself: the transport resolves and redacts it.
    pub credential: Option<String>,
}

impl Call {
    pub fn exec(venue: Venue, program: &str, args: &[&str]) -> Self {
        Call {
            venue,
            kind: CallKind::Exec {
                program: program.to_string(),
                args: args.iter().map(|a| a.to_string()).collect(),
            },
            write: false,
            op_id: None,
            credential: None,
        }
    }

    pub fn get(venue: Venue, url: &str) -> Self {
        Call {
            venue,
            kind: CallKind::Http {
                method: "GET".to_string(),
                url: url.to_string(),
                body: None,
            },
            write: false,
            op_id: None,
            credential: None,
        }
    }

    pub fn http(venue: Venue, method: &str, url: &str, body: Option<String>) -> Self {
        Call {
            venue,
            kind: CallKind::Http {
                method: method.to_string(),
                url: url.to_string(),
                body,
            },
            write: false,
            op_id: None,
            credential: None,
        }
    }

    pub fn writing(mut self, op_id: &str) -> Self {
        self.write = true;
        self.op_id = Some(op_id.to_string());
        self
    }

    pub fn with_credential(mut self, name: &str) -> Self {
        self.credential = Some(name.to_string());
        self
    }

    /// A stable one-line form for logs, fixtures and the audit trail. It
    /// carries no secret (credentials are names) and no request body.
    pub fn signature(&self) -> String {
        match &self.kind {
            CallKind::Exec { program, args } => format!("exec {program} {}", args.join(" ")),
            CallKind::Http { method, url, .. } => format!("{method} {url}"),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Reply {
    /// Process exit code, or HTTP status.
    pub status: i32,
    pub body: String,
}

impl Reply {
    pub fn ok(body: &str) -> Self {
        Reply {
            status: 0,
            body: body.to_string(),
        }
    }

    pub fn http(status: i32, body: &str) -> Self {
        Reply {
            status,
            body: body.to_string(),
        }
    }

    pub fn succeeded(&self) -> bool {
        self.status == 0 || (200..300).contains(&self.status)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum TransportError {
    /// No answer in time. For a write, the outcome is unknown: reconcile
    /// before any retry.
    Timeout,
    Unreachable {
        detail: String,
    },
    RateLimited {
        retry_after_secs: Option<u64>,
    },
    /// Credentials rejected or expired.
    Auth {
        detail: String,
    },
    /// A write was attempted in shadow mode. This is a bug in the caller.
    ShadowWriteBlocked,
    /// The program or host is not on the adapter's allowlist.
    NotAllowed {
        detail: String,
    },
    /// The program is not installed on this host.
    NotInstalled {
        program: String,
    },
}

impl fmt::Display for TransportError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            TransportError::Timeout => write!(f, "timed out"),
            TransportError::Unreachable { detail } => write!(f, "unreachable: {detail}"),
            TransportError::RateLimited { retry_after_secs } => match retry_after_secs {
                Some(s) => write!(f, "rate limited; retry after {s} s"),
                None => write!(f, "rate limited"),
            },
            TransportError::Auth { detail } => write!(f, "credentials rejected: {detail}"),
            TransportError::ShadowWriteBlocked => write!(f, "write refused: shadow mode"),
            TransportError::NotAllowed { detail } => write!(f, "not allowed: {detail}"),
            TransportError::NotInstalled { program } => write!(f, "{program} is not installed"),
        }
    }
}

impl std::error::Error for TransportError {}

impl TransportError {
    /// Worth retrying with backoff.
    pub fn is_transient(&self) -> bool {
        matches!(
            self,
            TransportError::Timeout
                | TransportError::Unreachable { .. }
                | TransportError::RateLimited { .. }
        )
    }
}

pub trait Transport {
    fn call(&mut self, call: &Call) -> Result<Reply, TransportError>;
}

impl Transport for Box<dyn Transport> {
    fn call(&mut self, call: &Call) -> Result<Reply, TransportError> {
        self.as_mut().call(call)
    }
}

/// Shadow mode's door: reads pass, writes are refused and counted.
pub struct ShadowGuard<T: Transport> {
    inner: T,
    pub refused_writes: u64,
    pub reads: u64,
}

impl<T: Transport> ShadowGuard<T> {
    pub fn new(inner: T) -> Self {
        Self {
            inner,
            refused_writes: 0,
            reads: 0,
        }
    }

    pub fn into_inner(self) -> T {
        self.inner
    }
}

impl<T: Transport> Transport for ShadowGuard<T> {
    fn call(&mut self, call: &Call) -> Result<Reply, TransportError> {
        if call.write {
            self.refused_writes += 1;
            return Err(TransportError::ShadowWriteBlocked);
        }
        self.reads += 1;
        self.inner.call(call)
    }
}

/// A transport that answers from a table and records every call: the test
/// double for contract tests, and the way fixtures are replayed.
#[derive(Clone, Debug, Default)]
pub struct ScriptedTransport {
    replies: BTreeMap<String, Vec<Result<Reply, TransportError>>>,
    pub calls: Vec<Call>,
}

impl ScriptedTransport {
    pub fn new() -> Self {
        Self::default()
    }

    /// Queue a reply for calls whose signature starts with `prefix`. Several
    /// replies for one prefix are served in order; the last one repeats.
    pub fn on(mut self, prefix: &str, reply: Result<Reply, TransportError>) -> Self {
        self.replies
            .entry(prefix.to_string())
            .or_default()
            .push(reply);
        self
    }

    pub fn writes(&self) -> Vec<&Call> {
        self.calls.iter().filter(|c| c.write).collect()
    }
}

impl Transport for ScriptedTransport {
    fn call(&mut self, call: &Call) -> Result<Reply, TransportError> {
        self.calls.push(call.clone());
        let sig = call.signature();
        // Longest matching prefix wins, so a specific script beats a general one.
        let key = self
            .replies
            .keys()
            .filter(|k| sig.starts_with(k.as_str()))
            .max_by_key(|k| k.len())
            .cloned();
        match key {
            Some(k) => {
                let queue = self.replies.get_mut(&k).expect("key exists");
                if queue.len() > 1 {
                    queue.remove(0)
                } else {
                    queue[0].clone()
                }
            }
            None => Err(TransportError::Unreachable {
                detail: format!("no scripted reply for: {sig}"),
            }),
        }
    }
}

// ---- adapter values --------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Enrollment {
    Approved,
    /// Applied, queued or awaiting verification: new work is suspended, the
    /// blocker is reported once and rechecked automatically.
    Pending,
    NotEnrolled,
    Unknown,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Probe {
    pub venue: Venue,
    pub installed: bool,
    pub version: Option<String>,
    /// The found version is the one the adapter was written against (or newer
    /// within the same major line).
    pub version_supported: bool,
    pub enrollment: Enrollment,
    pub account: Option<String>,
    /// Everything needed to earn is in place (registration, stake or active
    /// status, hardware). Never assumed: false until proven by provider state.
    pub eligible: bool,
    pub blockers: Vec<String>,
    pub notes: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct InventoryItem {
    /// The provider's id for the machine, runner, node or disk.
    pub external_id: String,
    pub label: String,
    pub listed: bool,
    pub ask_per_hour: Option<Micros>,
    /// Someone holds it right now.
    pub occupied: bool,
    pub end_at: Option<i64>,
    pub detail: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct QuoteRequest {
    pub side: MarketSide,
    pub gpus: u32,
    pub min_vram_mib: u64,
    pub cpu_cores: u32,
    pub ram_mib: u64,
    pub disk_gb: u64,
    pub hours: u64,
}

/// A price seen on a venue: a supplier's ask we could buy (demand side) or a
/// comparable peer price for what we sell (supply side).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Quote {
    pub venue: Venue,
    pub side: MarketSide,
    /// The upstream inventory identity (for deduplication across refreshes).
    pub external_id: String,
    pub price_per_hour: Micros,
    /// Mandatory one-off charges (setup, purchase fee).
    pub setup: Micros,
    pub storage_per_hour: Micros,
    pub egress_per_gb: Micros,
    pub billing_increment_secs: u64,
    /// The provider-enforced latest end, if any.
    pub hard_end_at: Option<i64>,
    pub expires_at: i64,
    pub observed_at: i64,
    pub interruptible: bool,
    /// The venue sets the rate: we can only admit or decline (no price control).
    pub fixed_reward: bool,
    pub region: String,
    pub summary: String,
    /// The price as the venue stated it ("0.2 USD/h", "0.03 uact/block").
    pub raw_price: String,
    pub asset: String,
}

/// What we want a venue to do: list or reprice (supply), or rent (demand).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Intent {
    pub side: MarketSide,
    pub op_id: String,
    pub resource_id: String,
    pub external_id: Option<String>,
    pub ask_per_hour: Option<Micros>,
    /// The latest instant the commitment may run to. Required: an offer or a
    /// rental with no end is never sent.
    pub end_at: i64,
    /// For a purchase: the most this action may cost in total.
    pub max_total: Micros,
    pub workload: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Published {
    pub reference: String,
    /// The write was read back from the provider and matches.
    pub verified: bool,
    pub ask_per_hour: Option<Micros>,
    pub note: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Withdrawn {
    /// The provider confirms the offer is gone.
    pub confirmed: bool,
    /// An award that landed before the withdrawal took effect.
    pub late_award: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ObligationKind {
    Offer,
    Rental,
    Lease,
    Agreement,
    Session,
    /// Entrusted data: never deleted, never rotated into spot work.
    StoredData,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Obligation {
    pub reference: String,
    pub kind: ObligationKind,
    pub side: MarketSide,
    pub external_id: Option<String>,
    /// An external party can hold us to it.
    pub binding: bool,
    pub started_at: Option<i64>,
    pub ends_at: Option<i64>,
    pub rate_per_hour: Option<Micros>,
    /// The Auto Earn operation id that created it, when the venue lets us
    /// label what we create. Only labeled resources are ever torn down by the
    /// orphan sweeper; anything else on the account is reported, not touched.
    pub owner_op: Option<String>,
    pub detail: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct DrainStatus {
    pub draining: bool,
    pub remaining: usize,
    pub earliest_release: Option<i64>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExternalReceiptKind {
    /// Money a venue owes or paid us for work.
    Earning,
    /// Money we owe or paid a venue.
    Charge,
    /// A transfer that settles earlier earnings.
    Payout,
    Reversal,
    /// Withheld by the venue (Storj held amount, a deposit).
    Held,
    /// A token or point reward that is not cash.
    Reward,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ExternalReceipt {
    /// Stable across restarts and repeated delivery.
    pub id: String,
    pub venue: Venue,
    pub kind: ExternalReceiptKind,
    pub reference: String,
    pub asset: String,
    /// The amount in the asset's own units, as stated by the venue.
    pub amount_raw: String,
    /// Converted at `converted_at`, if a fresh conversion exists.
    pub usd: Option<Micros>,
    pub converted_at: Option<i64>,
    pub at: i64,
    /// Seconds of work this receipt bills, when the venue states it (0 if not).
    pub billable_secs: u64,
    /// The venue reports it as final (paid out, confirmed on chain).
    pub settled: bool,
    pub payout_ref: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Reconciled {
    /// The provider holds an order, offer or rental for this operation id.
    pub exists: bool,
    pub reference: Option<String>,
    pub state: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Health {
    pub ok: bool,
    pub detail: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AdapterError {
    /// The provider has no supported way to do this.
    Unsupported {
        venue: Venue,
        operation: Operation,
        side: MarketSide,
        reason: String,
    },
    /// Writes are off for this market (shadow mode, paused, or not qualified).
    WriteDisabled {
        venue: Venue,
        operation: Operation,
    },
    Transport {
        error: TransportError,
    },
    /// The provider answered in a shape the adapter does not recognize. The
    /// affected resources are quarantined; nothing is guessed.
    Parse {
        detail: String,
    },
    /// The provider refused the request.
    Refused {
        status: i32,
        detail: String,
    },
    /// The intent itself is unsafe (no end date, no cap).
    Unsafe {
        detail: String,
    },
}

impl fmt::Display for AdapterError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            AdapterError::Unsupported {
                venue,
                operation,
                side,
                reason,
            } => {
                write!(
                    f,
                    "{venue} does not support {} ({side:?}): {reason}",
                    operation.as_str()
                )
            }
            AdapterError::WriteDisabled { venue, operation } => {
                write!(f, "{venue}: {} is disabled", operation.as_str())
            }
            AdapterError::Transport { error } => write!(f, "{error}"),
            AdapterError::Parse { detail } => write!(f, "unrecognized provider answer: {detail}"),
            AdapterError::Refused { status, detail } => {
                write!(f, "provider refused ({status}): {detail}")
            }
            AdapterError::Unsafe { detail } => write!(f, "unsafe request: {detail}"),
        }
    }
}

impl std::error::Error for AdapterError {}

impl From<TransportError> for AdapterError {
    fn from(error: TransportError) -> Self {
        AdapterError::Transport { error }
    }
}

impl AdapterError {
    pub fn code(&self) -> &'static str {
        match self {
            AdapterError::Unsupported { .. } => "unsupported_operation",
            AdapterError::WriteDisabled { .. } => "write_disabled",
            AdapterError::Transport { error } => match error {
                TransportError::Timeout => "provider_timeout",
                TransportError::Unreachable { .. } => "provider_unreachable",
                TransportError::RateLimited { .. } => "rate_limited",
                TransportError::Auth { .. } => "credentials_expired",
                TransportError::ShadowWriteBlocked => "shadow_write_blocked",
                TransportError::NotAllowed { .. } => "call_not_allowed",
                TransportError::NotInstalled { .. } => "provider_software_missing",
            },
            AdapterError::Parse { .. } => "provider_answer_unrecognized",
            AdapterError::Refused { .. } => "provider_refused",
            AdapterError::Unsafe { .. } => "unsafe_request",
        }
    }

    /// The outcome of a write is unknown: reconcile before retrying.
    pub fn is_uncertain(&self) -> bool {
        matches!(
            self,
            AdapterError::Transport {
                error: TransportError::Timeout
            }
        )
    }

    pub fn is_transient(&self) -> bool {
        matches!(self, AdapterError::Transport { error } if error.is_transient())
    }
}

/// What an adapter call runs with.
pub struct Ctx<'a> {
    pub transport: &'a mut dyn Transport,
    pub now: i64,
    /// False in shadow mode and for unqualified or paused markets. Adapters
    /// check it before building any write.
    pub write_enabled: bool,
}

impl<'a> Ctx<'a> {
    pub fn read_only(transport: &'a mut dyn Transport, now: i64) -> Self {
        Ctx {
            transport,
            now,
            write_enabled: false,
        }
    }

    pub fn call(&mut self, call: &Call) -> Result<Reply, AdapterError> {
        if call.write && !self.write_enabled {
            return Err(AdapterError::WriteDisabled {
                venue: call.venue,
                operation: Operation::Publish,
            });
        }
        Ok(self.transport.call(call)?)
    }

    /// Call and require success; a non-success status is a refusal.
    pub fn call_ok(&mut self, call: &Call) -> Result<Reply, AdapterError> {
        let reply = self.call(call)?;
        if reply.succeeded() {
            Ok(reply)
        } else if reply.status == 401 || reply.status == 403 {
            Err(AdapterError::Transport {
                error: TransportError::Auth {
                    detail: format!("status {}", reply.status),
                },
            })
        } else if reply.status == 429 {
            Err(AdapterError::Transport {
                error: TransportError::RateLimited {
                    retry_after_secs: None,
                },
            })
        } else {
            let mut detail = reply.body.clone();
            detail.truncate(200);
            Err(AdapterError::Refused {
                status: reply.status,
                detail,
            })
        }
    }
}

fn unsupported<T>(venue: Venue, operation: Operation, side: MarketSide) -> Result<T, AdapterError> {
    Err(AdapterError::Unsupported {
        venue,
        operation,
        side,
        reason: "not provided by this adapter".to_string(),
    })
}

/// One marketplace. Every method that is not overridden reports
/// `Unsupported`; an adapter overrides exactly what the provider documents.
pub trait MarketAdapter {
    fn venue(&self) -> Venue;

    /// What this adapter can do, per operation and side. `qualified` is
    /// whether canary evidence is on record for this market.
    fn capabilities(&self, qualified: bool) -> CapabilityMatrix;

    /// The latest USD rate of a token ("GLM", "AKT", "ETH"). An adapter that
    /// settles in it keeps the rate; every other adapter ignores the call.
    fn set_rate(&mut self, _asset: &str, _fx: crate::adapters::util::Fx) {}

    fn probe(&mut self, cx: &mut Ctx<'_>) -> Result<Probe, AdapterError>;

    fn health(&mut self, cx: &mut Ctx<'_>) -> Result<Health, AdapterError>;

    fn inventory(
        &mut self,
        _cx: &mut Ctx<'_>,
        side: MarketSide,
    ) -> Result<Vec<InventoryItem>, AdapterError> {
        unsupported(self.venue(), Operation::Inventory, side)
    }

    fn quote(&mut self, _cx: &mut Ctx<'_>, req: &QuoteRequest) -> Result<Vec<Quote>, AdapterError> {
        unsupported(self.venue(), Operation::Quote, req.side)
    }

    /// The exact calls `publish` would make, without making them. Shadow
    /// mode journals these.
    fn plan(&self, intent: &Intent) -> Result<Vec<Call>, AdapterError> {
        unsupported(self.venue(), Operation::Plan, intent.side)
    }

    fn publish(&mut self, _cx: &mut Ctx<'_>, intent: &Intent) -> Result<Published, AdapterError> {
        unsupported(self.venue(), Operation::Publish, intent.side)
    }

    fn amend(
        &mut self,
        _cx: &mut Ctx<'_>,
        _reference: &str,
        intent: &Intent,
    ) -> Result<Published, AdapterError> {
        unsupported(self.venue(), Operation::Amend, intent.side)
    }

    fn withdraw(
        &mut self,
        _cx: &mut Ctx<'_>,
        side: MarketSide,
        _reference: &str,
        _op_id: &str,
    ) -> Result<Withdrawn, AdapterError> {
        unsupported(self.venue(), Operation::Withdraw, side)
    }

    fn obligations(
        &mut self,
        _cx: &mut Ctx<'_>,
        side: MarketSide,
    ) -> Result<Vec<Obligation>, AdapterError> {
        unsupported(self.venue(), Operation::Obligations, side)
    }

    fn drain(
        &mut self,
        _cx: &mut Ctx<'_>,
        side: MarketSide,
        _op_id: &str,
    ) -> Result<DrainStatus, AdapterError> {
        unsupported(self.venue(), Operation::Drain, side)
    }

    fn receipts(
        &mut self,
        _cx: &mut Ctx<'_>,
        side: MarketSide,
        _since: i64,
    ) -> Result<Vec<ExternalReceipt>, AdapterError> {
        unsupported(self.venue(), Operation::Receipts, side)
    }

    /// After an uncertain write: does the provider hold anything for this
    /// operation id? Never retried blind.
    fn reconcile(
        &mut self,
        _cx: &mut Ctx<'_>,
        side: MarketSide,
        _op_id: &str,
    ) -> Result<Reconciled, AdapterError> {
        unsupported(self.venue(), Operation::Reconcile, side)
    }
}

/// Refuse an intent that would create an unbounded commitment.
pub fn require_bounded(intent: &Intent, now: i64, max_hours: u64) -> Result<(), AdapterError> {
    if intent.end_at <= now {
        return Err(AdapterError::Unsafe {
            detail: "the commitment has no end in the future".to_string(),
        });
    }
    if (intent.end_at - now) as u64 > max_hours * 3600 {
        return Err(AdapterError::Unsafe {
            detail: format!("the commitment runs past the {max_hours} hour limit"),
        });
    }
    if intent.side == MarketSide::Demand && intent.max_total == 0 {
        return Err(AdapterError::Unsafe {
            detail: "a purchase needs a spending cap".to_string(),
        });
    }
    Ok(())
}

/// Exponential backoff with deterministic jitter for one adapter.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Backoff {
    pub failures: u32,
    pub next_attempt_at: i64,
    /// Consecutive healthy reconciliations since the last failure.
    pub healthy: u32,
    pub last_error: Option<String>,
    /// The blocker was already reported once; do not alert again until it clears.
    pub reported: bool,
}

impl Backoff {
    pub const BASE_SECS: i64 = 30;
    pub const MAX_SECS: i64 = 3600;

    pub fn ready(&self, now: i64) -> bool {
        now >= self.next_attempt_at
    }

    /// Record a failure. `retry_after` (a provider's own header) wins when it
    /// is longer than our own delay. `seed` makes the jitter repeatable.
    pub fn fail(&mut self, now: i64, error: &str, retry_after: Option<u64>, seed: u64) -> i64 {
        self.failures = self.failures.saturating_add(1);
        self.healthy = 0;
        self.last_error = Some(error.to_string());
        let exp = Self::BASE_SECS.saturating_mul(1i64 << self.failures.min(10).saturating_sub(1));
        let capped = exp.min(Self::MAX_SECS);
        let jitter = (seed
            .wrapping_mul(6364136223846793005)
            .wrapping_add(self.failures as u64)
            % (capped as u64 / 4 + 1)) as i64;
        let mut delay = capped + jitter;
        if let Some(r) = retry_after {
            delay = delay.max(r as i64);
        }
        self.next_attempt_at = now + delay;
        delay
    }

    /// Record a healthy reconciliation. Work resumes after two in a row.
    pub fn succeed(&mut self) -> bool {
        self.healthy = self.healthy.saturating_add(1);
        if self.healthy >= 2 {
            self.failures = 0;
            self.next_attempt_at = 0;
            self.last_error = None;
            self.reported = false;
        }
        self.may_work()
    }

    /// New work is allowed: never failed, or two healthy reconciliations since.
    pub fn may_work(&self) -> bool {
        self.failures == 0
    }

    /// Should this failure raise an alert? Only the first time.
    pub fn should_report(&mut self) -> bool {
        if self.reported {
            false
        } else {
            self.reported = true;
            true
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shadow_guard_refuses_every_write_and_passes_reads() {
        let inner = ScriptedTransport::new().on("exec vastai show", Ok(Reply::ok("[]")));
        let mut guard = ShadowGuard::new(inner);
        let read = Call::exec(Venue::Vast, "vastai", &["show", "machines", "--raw"]);
        assert!(guard.call(&read).is_ok());
        let write = Call::exec(Venue::Vast, "vastai", &["list", "machine", "1"]).writing("op-1");
        assert_eq!(guard.call(&write), Err(TransportError::ShadowWriteBlocked));
        assert_eq!((guard.reads, guard.refused_writes), (1, 1));
        let inner = guard.into_inner();
        assert_eq!(
            inner.calls.len(),
            1,
            "the refused write never reached the provider"
        );
        assert!(inner.writes().is_empty());
    }

    #[test]
    fn a_read_only_context_refuses_writes_before_the_transport() {
        let mut t = ScriptedTransport::new().on("exec", Ok(Reply::ok("")));
        let mut cx = Ctx::read_only(&mut t, 0);
        let write = Call::exec(Venue::Golem, "golemsp", &["settings", "set"]).writing("op");
        assert_eq!(cx.call(&write).unwrap_err().code(), "write_disabled");
        assert!(t.calls.is_empty());
    }

    #[test]
    fn statuses_map_to_reason_codes() {
        let mut t = ScriptedTransport::new()
            .on("GET https://x/401", Ok(Reply::http(401, "")))
            .on("GET https://x/429", Ok(Reply::http(429, "")))
            .on("GET https://x/500", Ok(Reply::http(500, "boom")))
            .on("GET https://x/slow", Err(TransportError::Timeout));
        let mut cx = Ctx::read_only(&mut t, 0);
        assert_eq!(
            cx.call_ok(&Call::get(Venue::Salad, "https://x/401"))
                .unwrap_err()
                .code(),
            "credentials_expired"
        );
        assert_eq!(
            cx.call_ok(&Call::get(Venue::Salad, "https://x/429"))
                .unwrap_err()
                .code(),
            "rate_limited"
        );
        assert_eq!(
            cx.call_ok(&Call::get(Venue::Salad, "https://x/500"))
                .unwrap_err()
                .code(),
            "provider_refused"
        );
        let slow = cx
            .call_ok(&Call::get(Venue::Salad, "https://x/slow"))
            .unwrap_err();
        assert!(slow.is_uncertain() && slow.is_transient());
        assert_eq!(
            cx.call_ok(&Call::get(Venue::Salad, "https://x/none"))
                .unwrap_err()
                .code(),
            "provider_unreachable"
        );
    }

    #[test]
    fn an_unnamed_operation_is_blocked_and_writes_wait_for_qualification() {
        let m = MatrixBuilder::new(Venue::Vast, "vastai 1.15.1", false)
            .observe(
                MarketSide::Supply,
                Operation::Inventory,
                "vastai show machines --raw",
            )
            .write(
                MarketSide::Supply,
                Operation::Publish,
                "vastai list machine",
            )
            .block_rest(MarketSide::Demand, "terms prohibit resale")
            .build();
        assert_eq!(m.entries.len(), 26);
        assert_eq!(
            m.status(MarketSide::Supply, Operation::Inventory)
                .unwrap()
                .status,
            OpStatus::ObserveOnly
        );
        assert_eq!(
            m.status(MarketSide::Supply, Operation::Publish)
                .unwrap()
                .status,
            OpStatus::Disabled
        );
        assert_eq!(
            m.status(MarketSide::Supply, Operation::Amend)
                .unwrap()
                .status,
            OpStatus::Blocked
        );
        assert_eq!(
            m.status(MarketSide::Supply, Operation::Amend)
                .unwrap()
                .reason,
            "not implemented"
        );
        assert_eq!(
            m.status(MarketSide::Demand, Operation::Publish)
                .unwrap()
                .reason,
            "terms prohibit resale"
        );
        assert!(!m.verified && !m.any_live());
        let q = MatrixBuilder::new(Venue::Vast, "vastai 1.15.1", true)
            .write(
                MarketSide::Supply,
                Operation::Publish,
                "vastai list machine",
            )
            .build();
        assert!(q.verified && q.any_live());
    }

    #[test]
    fn unbounded_commitments_are_refused() {
        let mut intent = Intent {
            side: MarketSide::Supply,
            op_id: "op".to_string(),
            resource_id: "gpu:0".to_string(),
            external_id: None,
            ask_per_hour: Some(400_000),
            end_at: 0,
            max_total: 0,
            workload: None,
        };
        assert!(require_bounded(&intent, 100, 24).is_err());
        intent.end_at = 100 + 25 * 3600;
        assert!(require_bounded(&intent, 100, 24).is_err());
        intent.end_at = 100 + 24 * 3600;
        assert!(require_bounded(&intent, 100, 24).is_ok());
        intent.side = MarketSide::Demand;
        assert!(
            require_bounded(&intent, 100, 24).is_err(),
            "a purchase with no cap is refused"
        );
        intent.max_total = 450_000;
        assert!(require_bounded(&intent, 100, 24).is_ok());
    }

    #[test]
    fn backoff_grows_honors_retry_after_and_resumes_after_two_healthy_passes() {
        let mut b = Backoff::default();
        assert!(b.may_work() && b.ready(0));
        let d1 = b.fail(1000, "timeout", None, 7);
        let d2 = b.fail(1000 + d1, "timeout", None, 7);
        assert!(d1 >= 30 && d1 <= 38, "{d1}");
        assert!(d2 >= 60 && d2 <= 76, "{d2}");
        assert!(!b.ready(1000 + d1 + 1) && !b.may_work());
        let d3 = b.fail(5000, "429", Some(900), 7);
        assert_eq!(d3, 900, "a provider's retry-after wins when longer");
        assert!(b.should_report());
        assert!(!b.should_report(), "one alert per blocker");
        assert!(!b.succeed(), "one healthy pass is not enough");
        assert!(b.succeed());
        assert!(b.may_work() && b.ready(0));
        assert!(
            b.should_report(),
            "a new failure after recovery is reported again"
        );
        for i in 0..40 {
            b.fail(i, "x", None, i as u64);
        }
        assert!(b.next_attempt_at - 39 <= Backoff::MAX_SECS + Backoff::MAX_SECS / 4);
    }
}
