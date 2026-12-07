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
//! [`GuardParams::drop_after_down`] is dropped. The set never holds more
//! than [`GuardParams::max_sampled`] entries, so an attacker who knocks
//! guards offline cannot make the client walk through many of them.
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
//! Relays are told nothing new by any of this. What the choice itself
//! reveals is in docs/protocol/scallion-threat-model.md ("Path measurement
//! and guards"). EXPERIMENTAL: unreviewed, not a VPN, no anonymity claim.

use std::collections::{HashMap, HashSet};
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

#[derive(Serialize, Deserialize)]
struct GuardFile {
    version: u32,
    guards: Vec<GuardEntry>,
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
    path: Option<PathBuf>,
    /// Peer ids listed as guards at the last [`Self::usable`].
    listed: HashSet<String>,
}

impl GuardSet {
    /// Load the set from `path` (missing: empty). A file that does not
    /// parse is set aside as `<path>.bad` and the set starts empty.
    pub fn load(path: Option<PathBuf>, params: GuardParams) -> Self {
        let mut entries = Vec::new();
        if let Some(p) = &path {
            match std::fs::read(p) {
                Ok(raw) => match serde_json::from_slice::<GuardFile>(&raw) {
                    Ok(file) if file.version == GUARD_FILE_VERSION => entries = file.guards,
                    _ => {
                        warn!(path = %p.display(), "scallion: guard file unreadable; starting a new guard set");
                        let _ = std::fs::rename(p, p.with_extension("json.bad"));
                    }
                },
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => warn!(path = %p.display(), err = %e, "scallion: could not read the guard file"),
            }
        }
        entries.truncate(params.max_sampled);
        Self { params, entries, path, listed: HashSet::new() }
    }

    pub fn entries(&self) -> &[GuardEntry] {
        &self.entries
    }

    fn save(&self) {
        let Some(path) = &self.path else { return };
        if let Err(e) = write_guard_file(path, &self.entries) {
            warn!(path = %path.display(), err = %format!("{e:#}"), "scallion: could not save the guard set");
        }
    }

    /// Bring the set up to date against the relays heard now and return the
    /// usable guards, in the order to try them. Expired guards and guards
    /// unlisted or failing for too long are dropped; new ones are sampled
    /// at random from listed guards while fewer than `set_size` are usable
    /// and the set is below `max_sampled`.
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
        self.entries.retain(|e| {
            e.expires_ms > now_ms
                && e.peer_id != local
                && e.unlisted_since_ms.is_none_or(|t| now_ms.saturating_sub(t) < drop_after)
                && e.failing_since_ms.is_none_or(|t| now_ms.saturating_sub(t) < drop_after)
        });
        let usable_now = |e: &GuardEntry, listed: &HashSet<String>| listed.contains(&e.peer_id) && e.retry_at_ms <= now_ms;
        let mut rng = rand::thread_rng();
        loop {
            let usable = self.entries.iter().filter(|e| usable_now(e, &self.listed)).count();
            if usable >= p.set_size || self.entries.len() >= p.max_sampled {
                break;
            }
            let fresh: Vec<&String> =
                self.listed.iter().filter(|id| !self.entries.iter().any(|e| &e.peer_id == *id)).collect();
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
        if persisted(&before) != persisted(&self.entries) {
            self.save();
        }
        self.entries.iter().filter(|e| usable_now(e, &self.listed)).map(|e| e.peer_id.clone()).collect()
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
fn write_guard_file(path: &Path, entries: &[GuardEntry]) -> Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).with_context(|| format!("create {}", dir.display()))?;
    }
    let body = serde_json::to_vec_pretty(&GuardFile { version: GUARD_FILE_VERSION, guards: entries.to_vec() })?;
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
}

impl PathPlanner {
    pub fn new(policy: PathPolicy, guard_file: Option<PathBuf>) -> Self {
        let guards = GuardSet::load(guard_file, policy.guards.clone());
        Self { policy, guards, measurements: Measurements::default() }
    }

    pub fn policy(&self) -> &PathPolicy {
        &self.policy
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

    /// Choose a three-hop path whose exit advertises `port`, never through
    /// `local`. The guard is the first usable pinned guard that can make a
    /// path for the port. `None` when there is none: the caller must fail
    /// closed.
    pub fn choose(&mut self, relays: &[VerifiedRelay], local: &str, port: u16, now_ms: u64) -> Option<ChosenPath> {
        let guards = self.guards.usable(relays, local, now_ms);
        let mut rng = rand::thread_rng();
        for guard_id in guards {
            let Some(guard) = relays.iter().find(|r| r.peer_id() == guard_id) else { continue };
            let explore = rng.gen_range(0..100u8) < self.policy.explore_percent;
            if self.policy.ranking && !explore {
                if let Some(path) = self.ranked(relays, local, port, guard, now_ms) {
                    return Some(ChosenPath { relays: path, how: Choice::Ranked });
                }
            }
            if let Some(path) = pick_with_guard(relays, local, port, guard) {
                let how = if self.policy.ranking { Choice::Explored } else { Choice::Uniform };
                return Some(ChosenPath { relays: path, how });
            }
        }
        None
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
                    operator_id: r.operator().to_string(),
                    family_id: r.operator().to_string(),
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
                }
            })
            .collect();
        let samples = self.measurements.samples(now_ms, max_age);
        let ranked = rank_routes_with(
            Diversity::DeclaredOperator,
            guard.peer_id(),
            &candidates,
            &samples,
            now_ms,
            max_age,
            self.policy.payload_hint_kib,
            0,
        );
        let plan = choose_near_fastest(&ranked, self.policy.slack_percent, rand::random::<u64>())?;
        let find = |id: &str| relays.iter().find(|r| r.peer_id() == id).cloned();
        Some([find(&plan.guard)?, find(&plan.middle)?, find(&plan.exit)?])
    }

    /// Record a circuit build through `path` ([`Measurements::record_build`]),
    /// and whether its guard answered.
    pub fn record_build(&mut self, path: &[VerifiedRelay; HOPS], steps: &[Duration], ok: bool, now_ms: u64) {
        let ids: Vec<&str> = path.iter().map(|r| r.peer_id()).collect();
        let max_age = self.max_age_ms();
        self.measurements.record_build(&ids, steps, ok, now_ms, max_age);
        self.guards.record(ids[0], !steps.is_empty(), now_ms);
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
        }
    }
}

/// A uniformly random middle and exit behind a fixed `guard`: three distinct
/// peers, none of them `local`, the exit advertising `port`, no two
/// declaring the same non-empty operator label.
pub fn pick_with_guard(
    relays: &[VerifiedRelay],
    local: &str,
    port: u16,
    guard: &VerifiedRelay,
) -> Option<[VerifiedRelay; HOPS]> {
    fn distinct(a: &VerifiedRelay, b: &VerifiedRelay) -> bool {
        a.peer_id() != b.peer_id() && (a.operator().is_empty() || a.operator() != b.operator())
    }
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
