//! Scallion path lifecycle for the experimental SOCKS5 client: a persisted
//! guard set, passive measurement of the client's own circuits, and path
//! choice through the #383 planner ([`crate::scallion::rank_routes_with`]).
//!
//! **Measurement is passive.** The only inputs are the timings of handshake
//! steps the client sends anyway to build a circuit
//! ([`crate::scallion_link::ClientCircuit::build_measured`]), whether a build
//! step failed, and the bytes and duration of streams the user asked for. No
//! probe, ping or test stream is ever sent, so a relay cannot tell a
//! measuring client from any other. Measurements stay in this process's
//! memory, are never sent anywhere and are gone when the client stops.
//!
//! - Build step k is a round trip client -> hop 0 -> ... -> hop k and back,
//!   so `step[0]` estimates the client -> guard edge and `step[k] -
//!   step[k-1]` the edge from hop k-1 to hop k (floored at 1 ms). A step
//!   that does not answer counts as a failure (loss) on that edge.
//! - A stream that moved at least [`THROUGHPUT_MIN_BYTES`] gives a goodput
//!   sample, bytes over the stream's lifetime: a lower bound on what each of
//!   the circuit's three relays can carry, since idle time is included.
//!
//! **Guards** are pinned the way Tor pins them: a small set sampled at
//! random from relays advertising the guard role, each kept for a random
//! lifetime between [`GuardParams::lifetime_min`] and
//! [`GuardParams::lifetime_max`], persisted across restarts, used in the
//! order they were sampled. A guard that fails is retried after
//! [`GuardParams::retry_after`]; one that stays unlisted or failing for
//! [`GuardParams::drop_after_down`] is dropped, but stays behind as a
//! tombstone (persisted too) that still counts toward
//! [`GuardParams::max_sampled`] until its own lifetime would have ended or
//! [`GuardParams::tombstone_for`] passes, whichever is first. So an attacker
//! who knocks guards offline cannot make the client walk through more than
//! `max_sampled` guards in that window, only stall it.
//!
//! **Hop separation.** No two hops of a path are the same relay, the same
//! mutual family ([`RelayMeta`]: each relay's signed family declaration
//! lists the other) or, where the client knows dial addresses, the same
//! IPv4 /16 or IPv6 /32. The self-declared operator label is display only:
//! it used to separate hops, which let a guard copy the honest majority's
//! label and exclude every honest middle and exit.
//!
//! **Path choice.** With the guard fixed, the planner ranks middle and exit
//! pairs from fresh measurements, and one is chosen at random among those
//! within [`PathPolicy::slack_percent`] of the fastest. A share of circuits
//! ([`PathPolicy::explore_percent`]), and every circuit for which no ranked
//! path exists, use a uniformly random middle and exit instead; that is
//! also how unmeasured relays get measured. Since the guard is pinned, the
//! client -> guard edge is the same on every candidate route and the
//! ranking depends only on guard -> middle -> exit.
//!
//! **Relays that went quiet or just failed.** The directory keeps a relay
//! for five minutes after its last ad; the client leaves it out of path
//! choice sooner, once it has not been heard for [`RELAY_QUIET_AFTER`] (the
//! caller filters the relay list by that). A middle or exit that did not
//! answer its extend is not picked again behind the same guard for
//! [`HOP_RETRY_AFTER`] ([`HopBackoff`]). A relay cannot use this to steer
//! paths far: the table is keyed by guard, at least half of the middles and
//! half of the exits behind a guard always stay selectable, the relay that
//! reported the failure sits out with the one it reported, and a backoff
//! never leaves the client without a path it would otherwise have. What is
//! left of the risk is in the threat model ("Relay liveness and backoff").
//!
//! Relays are told nothing new by any of this. What the choice itself
//! reveals is in docs/protocol/scallion-threat-model.md ("Path measurement
//! and guards"). EXPERIMENTAL: unreviewed, not a VPN, no anonymity claim.

use std::collections::{HashMap, HashSet};
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{Context, Result};
use rand::Rng;
use rand::seq::SliceRandom;
use serde::{Deserialize, Serialize};
use tracing::warn;

use crate::scallion::{CLIENT, Diversity, LinkSample, RelayCandidate, choose_near_fastest, rank_routes_with};
use crate::scallion_handshake::{HOPS, VerifiedRelay};

const DAY_MS: u64 = 86_400_000;

/// A stream that moved fewer bytes than this gives no throughput sample:
/// it says more about the application than about the relays.
pub const THROUGHPUT_MIN_BYTES: u64 = 64 * 1024;

/// What an unmeasured relay is assumed to carry. Only used when
/// [`PathPolicy::payload_hint_kib`] is not zero; a neutral prior, not a
/// claim about any relay.
pub const UNMEASURED_CAPACITY_KBPS: u64 = 10_000;

/// Edges remembered at most; the oldest go first.
pub const MAX_EDGES: usize = 4096;
/// Relays with a throughput estimate remembered at most.
pub const MAX_CAPACITIES: usize = 1024;

/// A relay not heard advertising for this long is left out of path choice
/// (the caller filters on [`crate::scallion_participation::RelayRecord::last_seen_ms`]).
/// The directory still keeps the entry until its own prune rule (five
/// minutes without an ad) removes it, so a relay heard again in between is
/// used again at once and never had to be listed anew.
///
/// Why 150 s: relays advertise every 60 s. Two and a half intervals lets a
/// relay miss one ad outright (gossip is best effort) and deliver the next
/// one up to 30 s late before it is set aside, and still halves the time a
/// dead relay stays a candidate (300 s before). Shorter than two intervals
/// would set aside healthy relays on a single lost ad.
pub const RELAY_QUIET_AFTER: Duration = Duration::from_secs(150);

/// A middle or exit that did not answer its extend is not picked again
/// behind the same guard for this long. Equal to [`RELAY_QUIET_AFTER`] on
/// purpose: a relay that really died stopped advertising before the build
/// failed, so by the time its backoff ends it has also gone quiet and is
/// filtered for that reason. A relay that was only unreachable for a moment
/// is tried again after two and a half minutes. Not persisted.
pub const HOP_RETRY_AFTER: Duration = RELAY_QUIET_AFTER;

/// Backoff entries remembered at most, all guards together; the oldest
/// failure goes first.
pub const MAX_HOP_BACKOFFS: usize = 64;

/// Version of the guard file format.
const GUARD_FILE_VERSION: u32 = 1;

/// How guards are sampled, kept and replaced. Defaults follow Tor's guard
/// specification in spirit (a few guards, kept for weeks), scaled down.
#[derive(Clone, Debug)]
pub struct GuardParams {
    /// Usable guards the client tries to have at once. Circuits use the
    /// first usable one in sampling order; the others are fallbacks.
    pub set_size: usize,
    /// Guards remembered at most, usable or not. New guards are only
    /// sampled while the set is below this.
    pub max_sampled: usize,
    /// Shortest time a guard is kept.
    pub lifetime_min: Duration,
    /// Longest time a guard is kept. Each guard's lifetime is uniform in
    /// `[lifetime_min, lifetime_max]`, so guards do not all rotate at once.
    pub lifetime_max: Duration,
    /// A guard that failed is not tried again for this long.
    pub retry_after: Duration,
    /// A guard unlisted or failing for this long, as seen by this run, is
    /// dropped.
    pub drop_after_down: Duration,
    /// A dropped guard still counts toward `max_sampled` for this long
    /// (never past its own lifetime), so dropping guards cannot reopen
    /// sampling. Tor removes unlisted guards after 20 days; same here.
    pub tombstone_for: Duration,
}

impl Default for GuardParams {
    fn default() -> Self {
        Self {
            set_size: 3,
            max_sampled: 6,
            lifetime_min: Duration::from_millis(30 * DAY_MS),
            lifetime_max: Duration::from_millis(60 * DAY_MS),
            retry_after: Duration::from_secs(10 * 60),
            drop_after_down: Duration::from_millis(DAY_MS),
            tombstone_for: Duration::from_millis(20 * DAY_MS),
        }
    }
}

/// How the client chooses and retires paths.
#[derive(Clone, Debug)]
pub struct PathPolicy {
    /// Rank middle and exit from measurements. Off: uniformly random middle
    /// and exit (the guard is pinned either way).
    pub ranking: bool,
    /// Share of circuits, in percent, built on a uniformly random middle and
    /// exit even when a ranked path exists.
    pub explore_percent: u8,
    /// A ranked path is chosen at random among those at most this many
    /// percent slower than the fastest.
    pub slack_percent: u8,
    /// Measurements older than this are ignored and forgotten.
    pub sample_max_age: Duration,
    /// Expected transfer size per stream, for the planner's bandwidth term.
    /// 0 ranks on latency and failures only.
    pub payload_hint_kib: u64,
    /// A circuit takes new streams for this long after it was built. Streams
    /// already on it are never cut; it closes when its last stream ends.
    pub circuit_lifetime: Duration,
    pub guards: GuardParams,
}

impl Default for PathPolicy {
    fn default() -> Self {
        Self {
            ranking: true,
            explore_percent: 20,
            slack_percent: 50,
            sample_max_age: Duration::from_secs(60 * 60),
            payload_hint_kib: 0,
            circuit_lifetime: Duration::from_secs(10 * 60),
            guards: GuardParams::default(),
        }
    }
}

fn ms(d: Duration) -> u64 {
    u64::try_from(d.as_millis()).unwrap_or(u64::MAX)
}

/// Milliseconds since the Unix epoch.
pub fn unix_now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| ms(d))
        .unwrap_or(0)
}

// ---------------------------------------------------------------------------
// Measurements
// ---------------------------------------------------------------------------

#[derive(Clone, Debug)]
struct Edge {
    /// Smoothed round trip, when at least one step answered.
    rtt_ms: Option<u64>,
    attempts: u32,
    failures: u32,
    measured_at_ms: u64,
}

impl Edge {
    fn loss_ppm(&self) -> u32 {
        if self.attempts == 0 {
            return 0;
        }
        ((self.failures as u64 * 1_000_000) / self.attempts as u64) as u32
    }

    /// Halve the counts now and then, so recent results weigh more.
    fn age_counts(&mut self) {
        if self.attempts > 32 {
            self.attempts /= 2;
            self.failures /= 2;
        }
    }
}

#[derive(Clone, Copy, Debug)]
struct Capacity {
    kbps: u64,
    measured_at_ms: u64,
}

/// Timings of the client's own circuits, in memory only.
#[derive(Default)]
pub struct Measurements {
    edges: HashMap<(String, String), Edge>,
    capacity: HashMap<String, Capacity>,
}

impl Measurements {
    fn edge_mut(&mut self, from: &str, to: &str, now_ms: u64, max_age_ms: u64) -> &mut Edge {
        let edge = self.edges.entry((from.to_string(), to.to_string())).or_insert(Edge {
            rtt_ms: None,
            attempts: 0,
            failures: 0,
            measured_at_ms: now_ms,
        });
        if now_ms.saturating_sub(edge.measured_at_ms) > max_age_ms {
            *edge = Edge { rtt_ms: None, attempts: 0, failures: 0, measured_at_ms: now_ms };
        }
        edge
    }

    /// Record one circuit build: `path` guard first, `steps` the step times
    /// that answered ([`crate::scallion_link::ClientCircuit::build_measured`]),
    /// `ok` whether the circuit completed. A failed build charges a failure
    /// to the edge toward the first hop that did not answer.
    pub fn record_build(&mut self, path: &[&str], steps: &[Duration], ok: bool, now_ms: u64, max_age_ms: u64) {
        let mut previous = 0u64;
        for (k, step) in steps.iter().enumerate().take(path.len()) {
            let total = ms(*step);
            let rtt = total.saturating_sub(previous).max(1);
            previous = total;
            let from = if k == 0 { CLIENT } else { path[k - 1] };
            let edge = self.edge_mut(from, path[k], now_ms, max_age_ms);
            edge.rtt_ms = Some(match edge.rtt_ms {
                // Smoothed: three parts old, one part new.
                Some(old) => (old.saturating_mul(3).saturating_add(rtt)) / 4,
                None => rtt,
            });
            edge.attempts = edge.attempts.saturating_add(1);
            edge.measured_at_ms = now_ms;
            edge.age_counts();
        }
        if !ok && steps.len() < path.len() {
            let k = steps.len();
            let from = if k == 0 { CLIENT } else { path[k - 1] };
            let edge = self.edge_mut(from, path[k], now_ms, max_age_ms);
            edge.attempts = edge.attempts.saturating_add(1);
            edge.failures = edge.failures.saturating_add(1);
            edge.measured_at_ms = now_ms;
            edge.age_counts();
        }
        self.prune(now_ms, max_age_ms);
    }

    /// Record a finished stream on a circuit through `path`: `bytes` both
    /// ways over `elapsed`. Short streams are ignored.
    pub fn record_throughput(&mut self, path: &[&str], bytes: u64, elapsed: Duration, now_ms: u64, max_age_ms: u64) {
        let elapsed_ms = ms(elapsed).max(1);
        if bytes < THROUGHPUT_MIN_BYTES {
            return;
        }
        // bits per millisecond is kilobits per second.
        let kbps = bytes.saturating_mul(8) / elapsed_ms;
        for peer in path {
            let entry = self.capacity.entry(peer.to_string()).or_insert(Capacity { kbps: 0, measured_at_ms: now_ms });
            // Every sample is a lower bound for every hop: keep the best
            // recent one.
            if now_ms.saturating_sub(entry.measured_at_ms) > max_age_ms {
                entry.kbps = 0;
            }
            entry.kbps = entry.kbps.max(kbps);
            entry.measured_at_ms = now_ms;
        }
        self.prune(now_ms, max_age_ms);
    }

    /// Fresh link samples, in the planner's form.
    pub fn samples(&self, now_ms: u64, max_age_ms: u64) -> Vec<LinkSample> {
        self.edges
            .iter()
            .filter(|(_, e)| now_ms.saturating_sub(e.measured_at_ms) <= max_age_ms)
            .map(|((from, to), e)| LinkSample {
                from: from.clone(),
                to: to.clone(),
                // An edge that never answered is fully lossy: the planner
                // drops it whatever the RTT says.
                rtt_ms: e.rtt_ms.unwrap_or(u64::MAX / 4),
                loss_ppm: if e.rtt_ms.is_none() { 1_000_000 } else { e.loss_ppm() },
                measured_at_ms: e.measured_at_ms,
            })
            .collect()
    }

    /// A relay's fresh throughput estimate, if any.
    pub fn capacity_kbps(&self, peer: &str, now_ms: u64, max_age_ms: u64) -> Option<u64> {
        self.capacity
            .get(peer)
            .filter(|c| now_ms.saturating_sub(c.measured_at_ms) <= max_age_ms && c.kbps > 0)
            .map(|c| c.kbps)
    }

    /// Edges with a fresh measurement.
    pub fn edges_measured(&self, now_ms: u64, max_age_ms: u64) -> usize {
        self.edges.values().filter(|e| now_ms.saturating_sub(e.measured_at_ms) <= max_age_ms).count()
    }

    fn prune(&mut self, now_ms: u64, max_age_ms: u64) {
        self.edges.retain(|_, e| now_ms.saturating_sub(e.measured_at_ms) <= max_age_ms);
        self.capacity.retain(|_, c| now_ms.saturating_sub(c.measured_at_ms) <= max_age_ms);
        // Over the cap, drop the oldest down to 7/8 of it, so the sort runs
        // rarely rather than on every record.
        if self.edges.len() > MAX_EDGES {
            let mut ages: Vec<_> = self.edges.iter().map(|(k, e)| (e.measured_at_ms, k.clone())).collect();
            ages.sort();
            for (_, key) in ages.into_iter().take(self.edges.len() - MAX_EDGES * 7 / 8) {
                self.edges.remove(&key);
            }
        }
        if self.capacity.len() > MAX_CAPACITIES {
            let mut ages: Vec<_> = self.capacity.iter().map(|(k, c)| (c.measured_at_ms, k.clone())).collect();
            ages.sort();
            for (_, key) in ages.into_iter().take(self.capacity.len() - MAX_CAPACITIES * 7 / 8) {
                self.capacity.remove(&key);
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Guards
// ---------------------------------------------------------------------------

/// One pinned guard. Only the peer id and the two times are persisted.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct GuardEntry {
    pub peer_id: String,
    pub added_ms: u64,
    pub expires_ms: u64,
    /// Not tried before this time after a failure.
    #[serde(skip)]
    pub retry_at_ms: u64,
    /// When this run first saw it missing from the relay list.
    #[serde(skip)]
    pub unlisted_since_ms: Option<u64>,
    /// When it started failing, until it next succeeds.
    #[serde(skip)]
    pub failing_since_ms: Option<u64>,
}

/// A guard dropped for being unlisted or failing. It is never used and
/// never sampled again while it lasts, and it still counts toward
/// [`GuardParams::max_sampled`] until `until_ms`.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct GuardTombstone {
    pub peer_id: String,
    pub until_ms: u64,
}

#[derive(Serialize, Deserialize)]
struct GuardFile {
    version: u32,
    guards: Vec<GuardEntry>,
    /// Absent in files written before tombstones existed: none.
    #[serde(default)]
    dropped: Vec<GuardTombstone>,
}

/// A guard as `c0mpute scallion status` shows it.
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
pub struct GuardStatus {
    pub peer_id: String,
    pub added_ms: u64,
    pub expires_ms: u64,
    pub listed: bool,
    /// Usable now: listed and not waiting out a failure.
    pub usable: bool,
}

/// The pinned guard set, persisted to `path` when one is given.
pub struct GuardSet {
    params: GuardParams,
    entries: Vec<GuardEntry>,
    dropped: Vec<GuardTombstone>,
    path: Option<PathBuf>,
    /// Peer ids listed as guards at the last [`Self::usable`].
    listed: HashSet<String>,
}

impl GuardSet {
    /// Load the set from `path` (missing: empty). A file that does not
    /// parse is set aside as `<path>.bad` and the set starts empty.
    pub fn load(path: Option<PathBuf>, params: GuardParams) -> Self {
        let mut entries = Vec::new();
        let mut dropped = Vec::new();
        if let Some(p) = &path {
            match std::fs::read(p) {
                Ok(raw) => match serde_json::from_slice::<GuardFile>(&raw) {
                    Ok(file) if file.version == GUARD_FILE_VERSION => {
                        entries = file.guards;
                        dropped = file.dropped;
                    }
                    _ => {
                        warn!(path = %p.display(), "scallion: guard file unreadable; starting a new guard set");
                        let _ = std::fs::rename(p, p.with_extension("json.bad"));
                    }
                },
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => warn!(path = %p.display(), err = %e, "scallion: could not read the guard file"),
            }
        }
        // Live guards first; tombstones fill what is left of the cap. A
        // tombstone beyond the cap could not change anything: the set is
        // already full.
        entries.truncate(params.max_sampled);
        dropped.truncate(params.max_sampled - entries.len());
        Self { params, entries, dropped, path, listed: HashSet::new() }
    }

    pub fn entries(&self) -> &[GuardEntry] {
        &self.entries
    }

    /// Dropped guards still counting toward the cap.
    pub fn dropped(&self) -> &[GuardTombstone] {
        &self.dropped
    }

    fn save(&self) {
        let Some(path) = &self.path else { return };
        if let Err(e) = write_guard_file(path, &self.entries, &self.dropped) {
            warn!(path = %path.display(), err = %format!("{e:#}"), "scallion: could not save the guard set");
        }
    }

    /// Bring the set up to date against the relays heard now and return the
    /// usable guards, in the order to try them. Expired guards are removed;
    /// guards unlisted or failing for too long become tombstones. New ones
    /// are sampled at random from listed guards (never a tombstoned one)
    /// while fewer than `set_size` are usable and guards plus tombstones are
    /// below `max_sampled`.
    pub fn usable(&mut self, relays: &[VerifiedRelay], local: &str, now_ms: u64) -> Vec<String> {
        let p = &self.params;
        let drop_after = ms(p.drop_after_down);
        self.listed = relays
            .iter()
            .filter(|r| r.roles().guard && r.peer_id() != local)
            .map(|r| r.peer_id().to_string())
            .collect();
        let before = self.entries.clone();
        // An empty list means nothing is heard yet (start up, network down),
        // not that every guard left: unlisted time only runs while some
        // relays are heard.
        let hearing = !relays.is_empty();
        for e in &mut self.entries {
            if self.listed.contains(&e.peer_id) {
                e.unlisted_since_ms = None;
            } else if hearing {
                e.unlisted_since_ms.get_or_insert(now_ms);
            }
        }
        let before_dropped = self.dropped.clone();
        self.dropped.retain(|t| t.until_ms > now_ms);
        let tombstone_for = ms(p.tombstone_for);
        let mut kept = Vec::with_capacity(self.entries.len());
        for e in std::mem::take(&mut self.entries) {
            let down = e.unlisted_since_ms.is_some_and(|t| now_ms.saturating_sub(t) >= drop_after)
                || e.failing_since_ms.is_some_and(|t| now_ms.saturating_sub(t) >= drop_after);
            if e.expires_ms <= now_ms || e.peer_id == local {
                // Its lifetime ended (ordinary rotation) or it is this node:
                // gone, and its slot is free.
            } else if down {
                // Dropped for being unreachable: the slot stays taken, or an
                // attacker who knocks guards offline could walk the client
                // through as many guards as it likes.
                let until = e.expires_ms.min(now_ms.saturating_add(tombstone_for));
                if until > now_ms {
                    self.dropped.push(GuardTombstone { peer_id: e.peer_id, until_ms: until });
                }
            } else {
                kept.push(e);
            }
        }
        self.entries = kept;
        let usable_now = |e: &GuardEntry, listed: &HashSet<String>| listed.contains(&e.peer_id) && e.retry_at_ms <= now_ms;
        let mut rng = rand::thread_rng();
        loop {
            let usable = self.entries.iter().filter(|e| usable_now(e, &self.listed)).count();
            if usable >= p.set_size || self.entries.len() + self.dropped.len() >= p.max_sampled {
                break;
            }
            let fresh: Vec<&String> = self
                .listed
                .iter()
                .filter(|id| {
                    !self.entries.iter().any(|e| &e.peer_id == *id) && !self.dropped.iter().any(|t| &t.peer_id == *id)
                })
                .collect();
            let Some(id) = fresh.choose(&mut rng) else { break };
            let lo = ms(p.lifetime_min);
            let hi = ms(p.lifetime_max).max(lo);
            let lifetime = rng.gen_range(lo..=hi);
            self.entries.push(GuardEntry {
                peer_id: (*id).clone(),
                added_ms: now_ms,
                expires_ms: now_ms.saturating_add(lifetime),
                retry_at_ms: 0,
                unlisted_since_ms: None,
                failing_since_ms: None,
            });
        }
        let persisted = |v: &[GuardEntry]| v.iter().map(|e| (e.peer_id.clone(), e.added_ms, e.expires_ms)).collect::<Vec<_>>();
        if persisted(&before) != persisted(&self.entries) || before_dropped != self.dropped {
            self.save();
        }
        self.entries.iter().filter(|e| usable_now(e, &self.listed)).map(|e| e.peer_id.clone()).collect()
    }

    /// Pinned guards that are listed but waiting out
    /// [`GuardParams::retry_after`], the one that failed longest ago first.
    /// For when no guard is usable: one failure can be a connection that had
    /// gone stale, and refusing every request until a wait ends would leave
    /// the client offline for minutes. These guards are pinned already, so
    /// trying one early shows the client to no new relay.
    pub fn resting(&self, now_ms: u64) -> Vec<String> {
        let mut waiting: Vec<&GuardEntry> =
            self.entries.iter().filter(|e| e.retry_at_ms > now_ms && self.listed.contains(&e.peer_id)).collect();
        waiting.sort_by_key(|e| e.retry_at_ms);
        waiting.into_iter().map(|e| e.peer_id.clone()).collect()
    }

    /// Record whether a circuit's first hop answered through `guard`.
    pub fn record(&mut self, guard: &str, ok: bool, now_ms: u64) {
        let retry = ms(self.params.retry_after);
        if let Some(e) = self.entries.iter_mut().find(|e| e.peer_id == guard) {
            if ok {
                e.retry_at_ms = 0;
                e.failing_since_ms = None;
            } else {
                e.retry_at_ms = now_ms.saturating_add(retry);
                e.failing_since_ms.get_or_insert(now_ms);
            }
        }
    }

    pub fn status(&self, now_ms: u64) -> Vec<GuardStatus> {
        self.entries
            .iter()
            .map(|e| {
                let listed = self.listed.contains(&e.peer_id);
                GuardStatus {
                    peer_id: e.peer_id.clone(),
                    added_ms: e.added_ms,
                    expires_ms: e.expires_ms,
                    listed,
                    usable: listed && e.retry_at_ms <= now_ms,
                }
            })
            .collect()
    }
}

/// Write the guard file atomically, readable by its owner only.
fn write_guard_file(path: &Path, entries: &[GuardEntry], dropped: &[GuardTombstone]) -> Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).with_context(|| format!("create {}", dir.display()))?;
    }
    let body = serde_json::to_vec_pretty(&GuardFile {
        version: GUARD_FILE_VERSION,
        guards: entries.to_vec(),
        dropped: dropped.to_vec(),
    })?;
    let tmp = path.with_extension("json.tmp");
    {
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut f = opts.open(&tmp).with_context(|| format!("write {}", tmp.display()))?;
        std::io::Write::write_all(&mut f, &body)?;
        f.sync_all()?;
    }
    std::fs::rename(&tmp, path).with_context(|| format!("write {}", path.display()))?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Hop separation
// ---------------------------------------------------------------------------

/// The network a relay address counts as for hop separation: an IPv4 /16 or
/// an IPv6 /32 (IPv4-mapped IPv6 counts as IPv4). `None` for loopback,
/// private, link-local and other non-public addresses: their prefix says
/// nothing about who runs the relay, and every relay on one LAN shares it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum NetBlock {
    V4([u8; 2]),
    V6([u16; 2]),
}

pub fn net_block(ip: IpAddr) -> Option<NetBlock> {
    let ip = match ip {
        IpAddr::V6(v6) => v6.to_ipv4_mapped().map(IpAddr::V4).unwrap_or(ip),
        v4 => v4,
    };
    if !crate::scallion_exit::public_ip(ip) {
        return None;
    }
    Some(match ip {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            NetBlock::V4([o[0], o[1]])
        }
        IpAddr::V6(v6) => {
            let s = v6.segments();
            NetBlock::V6([s[0], s[1]])
        }
    })
}

/// The IP addresses in `addrs` that reach the peer itself: `/ip4` or `/ip6`
/// addresses, skipping relayed (`/p2p-circuit`) ones, whose IP is the
/// relay's, and unspecified ones (`0.0.0.0` listeners).
pub fn multiaddr_ips(addrs: &[libp2p::Multiaddr]) -> Vec<IpAddr> {
    use libp2p::multiaddr::Protocol;
    let mut out: Vec<IpAddr> = addrs
        .iter()
        .filter(|a| !a.iter().any(|p| matches!(p, Protocol::P2pCircuit)))
        .filter_map(|a| {
            a.iter().find_map(|p| match p {
                Protocol::Ip4(ip) => Some(IpAddr::V4(ip)),
                Protocol::Ip6(ip) => Some(IpAddr::V6(ip)),
                _ => None,
            })
        })
        .filter(|ip| !ip.is_unspecified())
        .collect();
    out.sort();
    out.dedup();
    out
}

/// What the client knows about relays beyond their descriptors, for keeping
/// the hops of one path apart: family declarations that verified
/// ([`crate::scallion_participation::RelayFamily`]) and the addresses the
/// client would dial. Both are optional: a relay with no declaration has no
/// family, and a relay whose addresses are unknown is only kept apart from
/// the others by peer id and family.
#[derive(Clone, Debug, Default)]
pub struct RelayMeta {
    families: HashMap<String, HashSet<String>>,
    blocks: HashMap<String, HashSet<NetBlock>>,
}

impl RelayMeta {
    /// Build from directory records: their verified family declarations.
    pub fn from_records(records: &[crate::scallion_participation::RelayRecord]) -> Self {
        let mut meta = Self::default();
        for r in records {
            meta.declare_family(r.relay.peer_id(), r.family.iter().cloned());
        }
        meta
    }

    /// `peer` declares `members` as its family (from a verified declaration).
    pub fn declare_family(&mut self, peer: &str, members: impl IntoIterator<Item = String>) {
        let members: HashSet<String> = members.into_iter().filter(|m| m != peer).collect();
        if members.is_empty() {
            self.families.remove(peer);
        } else {
            self.families.insert(peer.to_string(), members);
        }
    }

    /// The addresses the client would dial `peer` at.
    pub fn set_addresses(&mut self, peer: &str, addrs: impl IntoIterator<Item = IpAddr>) {
        let blocks: HashSet<NetBlock> = addrs.into_iter().filter_map(net_block).collect();
        if blocks.is_empty() {
            self.blocks.remove(peer);
        } else {
            self.blocks.insert(peer.to_string(), blocks);
        }
    }

    /// Each of `a` and `b` declares the other. One side alone means nothing:
    /// anyone can name an honest relay in its own declaration.
    pub fn same_family(&self, a: &str, b: &str) -> bool {
        let lists = |x: &str, y: &str| self.families.get(x).is_some_and(|m| m.contains(y));
        a != b && lists(a, b) && lists(b, a)
    }

    /// `a` and `b` have a known address in the same /16 (IPv4) or /32 (IPv6).
    pub fn same_network(&self, a: &str, b: &str) -> bool {
        match (self.blocks.get(a), self.blocks.get(b)) {
            (Some(x), Some(y)) => !x.is_disjoint(y),
            _ => false,
        }
    }

    /// Whether this client has reached `peer` directly at a public address.
    /// False for a relay it only reaches through a libp2p circuit relay.
    pub fn reached_directly(&self, peer: &str) -> bool {
        self.blocks.contains_key(peer)
    }

    /// Whether `a` and `b` may be two hops of one path: different relays,
    /// not one mutual family, not one known network. The operator label is
    /// never consulted: it is a self-declared claim, and copying another
    /// operator's label must not exclude that operator's relays.
    pub fn separate(&self, a: &str, b: &str) -> bool {
        a != b && !self.same_family(a, b) && !self.same_network(a, b)
    }
}

// ---------------------------------------------------------------------------
// Backoff for a middle or exit that just failed
// ---------------------------------------------------------------------------

#[derive(Clone, Copy, Debug)]
struct HopFailure {
    failed_at_ms: u64,
    until_ms: u64,
    /// This relay is the hop that did not answer. False for the relay
    /// before it on the failed edge, which only reported the failure.
    unanswered: bool,
}

/// Middles and exits that recently failed a circuit build, per guard.
///
/// A failed extend is one observation made through one guard, and any relay
/// on the way can cause it: the hop that did not answer may be dead, or the
/// relay before it may have refused to extend to it. So an entry is keyed by
/// (guard, relay) and only affects paths behind that guard, it lasts
/// [`HOP_RETRY_AFTER`], the table holds at most [`MAX_HOP_BACKOFFS`]
/// entries, and [`PathPlanner::choose`] honours it only within the floor
/// described there. In memory only.
#[derive(Default)]
pub struct HopBackoff {
    entries: HashMap<(String, String), HopFailure>,
}

impl HopBackoff {
    fn prune(&mut self, now_ms: u64) {
        self.entries.retain(|_, f| f.until_ms > now_ms);
    }

    fn fail(&mut self, guard: &str, relay: &str, unanswered: bool, now_ms: u64) {
        self.prune(now_ms);
        let failure =
            HopFailure { failed_at_ms: now_ms, until_ms: now_ms.saturating_add(ms(HOP_RETRY_AFTER)), unanswered };
        self.entries.insert((guard.to_string(), relay.to_string()), failure);
        while self.entries.len() > MAX_HOP_BACKOFFS {
            let Some(oldest) = self.entries.iter().min_by_key(|(k, f)| (f.failed_at_ms, (*k).clone())).map(|(k, _)| k.clone())
            else {
                break;
            };
            self.entries.remove(&oldest);
        }
    }

    fn clear(&mut self, guard: &str, relay: &str) {
        self.entries.remove(&(guard.to_string(), relay.to_string()));
    }

    /// Relays in backoff behind `guard` at `now_ms`, the ones to honour
    /// first in front: the latest failure first, and at equal times the hop
    /// that did not answer before the relay that reported it.
    fn behind(&self, guard: &str, now_ms: u64) -> Vec<&str> {
        let mut out: Vec<(&str, &HopFailure)> = self
            .entries
            .iter()
            .filter(|((g, _), f)| g == guard && f.until_ms > now_ms)
            .map(|((_, relay), f)| (relay.as_str(), f))
            .collect();
        out.sort_by(|(ra, a), (rb, b)| {
            (b.failed_at_ms, b.unanswered).cmp(&(a.failed_at_ms, a.unanswered)).then_with(|| ra.cmp(rb))
        });
        out.into_iter().map(|(relay, _)| relay).collect()
    }

    /// Entries still running at `now_ms`, all guards together.
    pub fn len(&self, now_ms: u64) -> usize {
        self.entries.values().filter(|f| f.until_ms > now_ms).count()
    }

    pub fn is_empty(&self, now_ms: u64) -> bool {
        self.len(now_ms) == 0
    }
}

// ---------------------------------------------------------------------------
// Path choice
// ---------------------------------------------------------------------------

/// How a path was chosen.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Choice {
    /// From the planner's ranking, within the slack of the fastest.
    Ranked,
    /// Uniformly random middle and exit, to explore or for lack of a
    /// ranked path.
    Explored,
    /// Uniformly random middle and exit because ranking is off.
    Uniform,
}

/// A chosen path, guard first.
pub struct ChosenPath {
    pub relays: [VerifiedRelay; HOPS],
    pub how: Choice,
}

/// Guards, measurements and policy together.
pub struct PathPlanner {
    policy: PathPolicy,
    guards: GuardSet,
    measurements: Measurements,
    meta: RelayMeta,
    backoff: HopBackoff,
}

/// The path state `c0mpute scallion status` shows. No measurements leave
/// the process except this summary, written to the client's own status file.
#[derive(Clone, Debug, Default, Serialize, PartialEq, Eq)]
pub struct PathStatus {
    /// "ranked" or "uniform".
    pub selection: String,
    pub guards: Vec<GuardStatus>,
    pub edges_measured: usize,
    pub circuit_lifetime_secs: u64,
    /// Middle and exit relays waiting out a failed build, counted per
    /// guard ([`HopBackoff`]).
    pub hops_backed_off: usize,
}

impl PathPlanner {
    pub fn new(policy: PathPolicy, guard_file: Option<PathBuf>) -> Self {
        let guards = GuardSet::load(guard_file, policy.guards.clone());
        Self {
            policy,
            guards,
            measurements: Measurements::default(),
            meta: RelayMeta::default(),
            backoff: HopBackoff::default(),
        }
    }

    pub fn policy(&self) -> &PathPolicy {
        &self.policy
    }

    /// Replace what the planner knows about relay families and addresses
    /// ([`RelayMeta`]). Until it is set, hops are kept apart by peer id only.
    pub fn set_relay_meta(&mut self, meta: RelayMeta) {
        self.meta = meta;
    }

    pub fn relay_meta(&self) -> &RelayMeta {
        &self.meta
    }

    pub fn guards(&self) -> &GuardSet {
        &self.guards
    }

    pub fn measurements(&self) -> &Measurements {
        &self.measurements
    }

    fn max_age_ms(&self) -> u64 {
        ms(self.policy.sample_max_age)
    }

    pub fn backoff(&self) -> &HopBackoff {
        &self.backoff
    }

    /// Choose a three-hop path whose exit advertises `port`, never through
    /// `local`. The guard is the first usable pinned guard that can make a
    /// path for the port. `None` when there is none: the caller must fail
    /// closed.
    ///
    /// Middles and exits in backoff behind the guard ([`HopBackoff`]) are
    /// left out, within [`Self::backed_off`]'s floor. When that leaves no
    /// path behind this guard, the choice is made again with them: a backoff
    /// never moves the client to another guard and never turns a path that
    /// exists into a refusal.
    ///
    /// Pinned guards this client reaches directly are tried before pinned
    /// guards it only reaches through a libp2p circuit relay: such a relayed
    /// connection is cut after a few minutes or megabytes, and every stream
    /// on the circuit with it. Only the order within the pinned set changes;
    /// no guard is added or dropped for it. When every pinned guard is
    /// waiting after a failure, they are tried early ([`GuardSet::resting`])
    /// rather than refusing every request until a wait ends.
    pub fn choose(&mut self, relays: &[VerifiedRelay], local: &str, port: u16, now_ms: u64) -> Option<ChosenPath> {
        self.choose_avoiding(relays, local, port, now_ms, &HashSet::new())
    }

    /// [`Self::choose`], leaving out the relays in `avoid` as middle and
    /// exit. The guard set does not see `avoid`: a relay left out here is
    /// not counted as unlisted.
    pub fn choose_avoiding(
        &mut self,
        relays: &[VerifiedRelay],
        local: &str,
        port: u16,
        now_ms: u64,
        avoid: &HashSet<String>,
    ) -> Option<ChosenPath> {
        let mut guards = self.guards.usable(relays, local, now_ms);
        // Stable: the pinned order holds within each half.
        guards.sort_by_key(|g| !self.meta.reached_directly(g));
        if guards.is_empty() {
            guards = self.guards.resting(now_ms);
        }
        let mut rng = rand::thread_rng();
        for guard_id in guards {
            let Some(guard) = relays.iter().find(|r| r.peer_id() == guard_id) else { continue };
            let allowed: Vec<VerifiedRelay> =
                relays.iter().filter(|r| r.peer_id() == guard_id || !avoid.contains(r.peer_id())).cloned().collect();
            let relays: &[VerifiedRelay] = &allowed;
            let explore = rng.gen_range(0..100u8) < self.policy.explore_percent;
            let skip = self.backed_off(relays, local, port, guard, now_ms);
            let without: Vec<VerifiedRelay> = relays.iter().filter(|r| !skip.contains(r.peer_id())).cloned().collect();
            let mut pools: Vec<&[VerifiedRelay]> = Vec::with_capacity(2);
            if !skip.is_empty() {
                pools.push(&without);
            }
            pools.push(relays);
            for pool in pools {
                if self.policy.ranking && !explore {
                    if let Some(path) = self.ranked(pool, local, port, guard, now_ms) {
                        return Some(ChosenPath { relays: path, how: Choice::Ranked });
                    }
                }
                if let Some(path) = pick_with_guard(pool, local, port, guard, &self.meta) {
                    let how = if self.policy.ranking { Choice::Explored } else { Choice::Uniform };
                    return Some(ChosenPath { relays: path, how });
                }
            }
        }
        None
    }

    /// The relays to leave out behind `guard` because a build through this
    /// guard just failed at them.
    ///
    /// The floor: of the relays that could be the exit for `port` behind
    /// this guard, and of those that could be the middle, at most half
    /// (rounded down) are left out at once, the latest failures first. With
    /// one candidate for a role nothing is left out. So whoever causes the
    /// failures (a dead relay, or a guard or middle that refuses extends to
    /// honest relays) can at most halve the set the client picks from, and
    /// only for circuits through the guard that saw them.
    fn backed_off(
        &self,
        relays: &[VerifiedRelay],
        local: &str,
        port: u16,
        guard: &VerifiedRelay,
        now_ms: u64,
    ) -> HashSet<String> {
        let mut skip = HashSet::new();
        let failed = self.backoff.behind(guard.peer_id(), now_ms);
        if failed.is_empty() {
            return skip;
        }
        let candidate = |r: &&VerifiedRelay| r.peer_id() != local && self.meta.separate(r.peer_id(), guard.peer_id());
        let exits_for_port = |r: &VerifiedRelay| r.roles().exit && r.exit_ports().contains(&port);
        let mut exits_left = relays.iter().filter(candidate).filter(|r| exits_for_port(r)).count() / 2;
        let mut middles_left = relays.iter().filter(candidate).filter(|r| r.roles().middle).count() / 2;
        for peer in failed {
            let Some(r) = relays.iter().filter(candidate).find(|r| r.peer_id() == peer) else { continue };
            let (as_exit, as_middle) = (exits_for_port(r), r.roles().middle);
            if !(as_exit || as_middle) || (as_exit && exits_left == 0) || (as_middle && middles_left == 0) {
                continue;
            }
            exits_left -= usize::from(as_exit);
            middles_left -= usize::from(as_middle);
            skip.insert(peer.to_string());
        }
        skip
    }

    fn ranked(
        &self,
        relays: &[VerifiedRelay],
        local: &str,
        port: u16,
        guard: &VerifiedRelay,
        now_ms: u64,
    ) -> Option<[VerifiedRelay; HOPS]> {
        let max_age = self.max_age_ms();
        let candidates: Vec<RelayCandidate> = relays
            .iter()
            .filter(|r| r.peer_id() != local)
            .map(|r| {
                let exit = r.roles().exit && r.exit_ports().contains(&port);
                RelayCandidate {
                    peer_id: r.peer_id().to_string(),
                    // Left empty so the planner separates by peer id only;
                    // family and network separation is applied to its
                    // ranking below. The operator label is not used.
                    operator_id: String::new(),
                    family_id: String::new(),
                    asn: 0,
                    // Heard now, with a verified, unexpired descriptor.
                    last_seen_ms: now_ms,
                    capacity_kbps: self
                        .measurements
                        .capacity_kbps(r.peer_id(), now_ms, max_age)
                        .unwrap_or(UNMEASURED_CAPACITY_KBPS),
                    can_guard: r.roles().guard,
                    can_middle: r.roles().middle,
                    can_exit: exit,
                    exit_opt_in: exit,
                    reachable: r.reachable(),
                }
            })
            .collect();
        let samples = self.measurements.samples(now_ms, max_age);
        let mut ranked = rank_routes_with(
            Diversity::DeclaredOperator,
            guard.peer_id(),
            &candidates,
            &samples,
            now_ms,
            max_age,
            self.policy.payload_hint_kib,
            0,
        );
        let sep = |a: &str, b: &str| self.meta.separate(a, b);
        ranked.retain(|p| sep(&p.guard, &p.middle) && sep(&p.guard, &p.exit) && sep(&p.middle, &p.exit));
        let plan = choose_near_fastest(&ranked, self.policy.slack_percent, rand::random::<u64>())?;
        let find = |id: &str| relays.iter().find(|r| r.peer_id() == id).cloned();
        Some([find(&plan.guard)?, find(&plan.middle)?, find(&plan.exit)?])
    }

    /// Record a circuit build through `path` ([`Measurements::record_build`]),
    /// and whether its guard answered.
    ///
    /// A build that failed past the guard (`steps.len()` is 1 or 2: the
    /// middle or the exit did not answer its extend, or the link to it
    /// failed) puts that hop in backoff behind this guard ([`HopBackoff`]).
    /// When the exit did not answer, the middle that was asked to extend to
    /// it goes in backoff too: the client cannot tell a dead exit from a
    /// middle that refused, so a middle gains nothing by reporting honest
    /// exits dead. A failed step toward the middle is not charged to the
    /// guard here; the guard is pinned, and its own failures are handled by
    /// [`GuardSet::record`]. A build that completes clears its hops.
    pub fn record_build(&mut self, path: &[VerifiedRelay; HOPS], steps: &[Duration], ok: bool, now_ms: u64) {
        let ids: Vec<&str> = path.iter().map(|r| r.peer_id()).collect();
        let max_age = self.max_age_ms();
        self.measurements.record_build(&ids, steps, ok, now_ms, max_age);
        self.guards.record(ids[0], !steps.is_empty(), now_ms);
        let failed_hop = steps.len();
        if ok {
            for relay in &ids[1..] {
                self.backoff.clear(ids[0], relay);
            }
        } else if (1..HOPS).contains(&failed_hop) {
            if failed_hop > 1 {
                self.backoff.fail(ids[0], ids[failed_hop - 1], false, now_ms);
            }
            self.backoff.fail(ids[0], ids[failed_hop], true, now_ms);
        }
    }

    /// Record a finished stream ([`Measurements::record_throughput`]).
    pub fn record_throughput(&mut self, path: &[String], bytes: u64, elapsed: Duration, now_ms: u64) {
        let ids: Vec<&str> = path.iter().map(String::as_str).collect();
        let max_age = self.max_age_ms();
        self.measurements.record_throughput(&ids, bytes, elapsed, now_ms, max_age);
    }

    pub fn status(&self, now_ms: u64) -> PathStatus {
        PathStatus {
            selection: if self.policy.ranking { "ranked" } else { "uniform" }.to_string(),
            guards: self.guards.status(now_ms),
            edges_measured: self.measurements.edges_measured(now_ms, self.max_age_ms()),
            circuit_lifetime_secs: self.policy.circuit_lifetime.as_secs(),
            hops_backed_off: self.backoff.len(now_ms),
        }
    }
}

/// A uniformly random middle and exit behind a fixed `guard`: three
/// distinct peers, none of them `local`, the exit advertising `port`, no two
/// in one mutual family or one known network ([`RelayMeta::separate`]). The
/// operator label is not consulted.
pub fn pick_with_guard(
    relays: &[VerifiedRelay],
    local: &str,
    port: u16,
    guard: &VerifiedRelay,
    meta: &RelayMeta,
) -> Option<[VerifiedRelay; HOPS]> {
    let distinct = |a: &VerifiedRelay, b: &VerifiedRelay| meta.separate(a.peer_id(), b.peer_id());
    if guard.peer_id() == local || !guard.roles().guard {
        return None;
    }
    let mut rng = rand::thread_rng();
    let usable: Vec<&VerifiedRelay> = relays.iter().filter(|r| r.peer_id() != local).collect();
    let mut exits: Vec<&VerifiedRelay> = usable
        .iter()
        .copied()
        .filter(|r| r.roles().exit && r.exit_ports().contains(&port) && distinct(r, guard))
        .collect();
    exits.shuffle(&mut rng);
    for exit in exits {
        let middles: Vec<&VerifiedRelay> =
            usable.iter().copied().filter(|r| r.roles().middle && distinct(r, exit) && distinct(r, guard)).collect();
        if let Some(middle) = middles.choose(&mut rng) {
            return Some([guard.clone(), (*middle).clone(), exit.clone()]);
        }
    }
    None
}

#[cfg(test)]
mod tests;
