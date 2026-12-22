//! Who holds an app and who runs it, decided the same way on every node from
//! the gossiped view alone. No leader, no coordinator, no vote.
//!
//! * **Holders.** Each app wants `replicas` holders. Nodes that already hold
//!   it keep it; the shortfall is filled by the highest-ranked live apps
//!   nodes with room (rendezvous hashing on app id + peer id). Above
//!   `replicas`, the lowest-ranked standby lets go.
//! * **Primary.** Exactly one holder runs the container. A live holder that
//!   claims primary keeps it (sticky: a new node joining never moves a running
//!   app). If two claim (a healed partition), the higher `(epoch, rank)` wins
//!   and the other stops. With no live claimant, the ready holder with the
//!   newest snapshot is elected at `epoch + 1`; the epoch fences the old
//!   primary should it come back.
//! * **Streaming copies** (DIP 0047 phase 2, [`WalPos`]). When every holder
//!   that could take over reports how much of the last primary's write-ahead
//!   log it has replayed, the one holding the most is elected instead, so a
//!   failover loses at most the replication lag, not a snapshot interval.

use std::collections::HashMap;

use c0mpute_proto::Hash;
use serde::{Deserialize, Serialize};

/// A holder's role for one app.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AppRole {
    Primary,
    Standby,
}

/// A snapshot of an app's state, ordered by `(epoch, n)`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SnapRef {
    /// blake3 (hex) of the snapshot manifest chunk.
    pub manifest: String,
    pub epoch: u64,
    /// Counter within the epoch.
    pub n: u64,
    /// Unix seconds.
    pub taken_at: u64,
}

impl SnapRef {
    pub fn order(&self) -> (u64, u64) {
        (self.epoch, self.n)
    }
}

/// What a node says about one app it holds.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct HeldApp {
    pub app_id: String,
    pub seq: u64,
    pub role: AppRole,
    /// The primary epoch this holder last served under (0 = never ran).
    pub epoch: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snapshot: Option<SnapRef>,
    /// Primary: the last health probe passed.
    #[serde(default)]
    pub healthy: bool,
    /// Holds the opened secrets (or the app needs none).
    #[serde(default)]
    pub has_secrets: bool,
    /// The image is loaded: it could start now.
    #[serde(default)]
    pub ready: bool,
    /// Streaming replication state (DIP 0047 phase 2): only from nodes that
    /// stream this app's state between holders. Older nodes neither send nor
    /// read it (serde ignores the unknown field).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wal: Option<WalPos>,
    /// The primary: what its write probe found wrong with the state
    /// directory at start (issue 924). Additive like `wal`: older nodes
    /// neither send nor read it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state_error: Option<String>,
    /// A standby: why its last attempt to take the newest snapshot failed
    /// (its storage is full, the pieces could not be fetched). Cleared by
    /// the next snapshot it does take. Additive, like `state_error`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snapshot_error: Option<String>,
    /// Primary: the snapshot its running state was restored from (absent
    /// when it started on an empty or its own kept volume, and from nodes
    /// older than this field). What [`contests`] compares against.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base: Option<SnapRef>,
    /// Primary: seconds it has held the role at this epoch, on its own clock
    /// (absent from older nodes).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tenure: Option<u64>,
}

/// A standby this far behind the newest snapshot it has heard of (by the
/// snapshots' own timestamps) waits before it promotes itself, and is
/// reported as behind in `apps status`: at least this, or three snapshot
/// intervals. Within it a failover loses what the design says it may (one
/// snapshot interval, give or take a transfer).
pub const STALE_LAG_SECS: u64 = 120;

/// [`STALE_LAG_SECS`] for an app that snapshots every `snapshot_secs`.
pub fn stale_lag(snapshot_secs: u64) -> u64 {
    STALE_LAG_SECS.max(snapshot_secs.saturating_mul(3))
}

/// How many seconds of the app's history `mine` lacks compared with
/// `newest` (0 when it is as new or newer). No snapshot at all lacks all of it.
pub fn behind_secs(mine: Option<&SnapRef>, newest: &SnapRef) -> u64 {
    match mine {
        Some(m) if m.order() >= newest.order() => 0,
        Some(m) => newest.taken_at.saturating_sub(m.taken_at).max(1),
        None => newest.taken_at.max(1),
    }
}

/// Should a running primary (`me`) refuse to step down to `other`, which
/// claims the app at a higher epoch, and claim it back one epoch above?
///
/// Yes only when stepping down would provably throw away more than it
/// keeps: `me` is running and healthy on a snapshot-replicated app,
/// `other` started from a snapshot older than the newest one `me` has taken
/// (so everything `me` wrote since is on `me` alone), `other` has held the
/// role for less time than that gap and less than `max_tenure` seconds, and
/// for less time than `me` (so two fresh primaries cannot contest each other
/// in turn). A claimant that says nothing about where it started (an older
/// node that has already snapshotted in its own epoch) is not contested.
/// The epoch rule is unchanged for everyone else: the loser of the contest
/// sees a higher epoch and stops.
pub fn contests(me: &HeldApp, running_healthy: bool, streams: bool, other: &HeldApp, max_tenure: u64) -> bool {
    if !running_healthy || streams || me.role != AppRole::Primary || other.role != AppRole::Primary {
        return false;
    }
    if other.epoch <= me.epoch {
        return false;
    }
    let Some(mine) = me.snapshot.as_ref() else {
        return false;
    };
    let own_epoch = other.snapshot.as_ref().is_some_and(|s| s.epoch >= other.epoch);
    if own_epoch && (other.base.is_none() || other.tenure.is_none()) {
        // An older node, already snapshotting in its own epoch: where its
        // state came from and how long it has run cannot be told.
        return false;
    }
    // Where the claimant's state comes from.
    let base: Option<&SnapRef> = other.base.as_ref().or(other.snapshot.as_ref());
    let tenure = other.tenure.unwrap_or(0);
    if tenure > max_tenure || me.tenure.unwrap_or(0) <= tenure {
        return false;
    }
    let lead = match base {
        Some(b) if b.order() >= mine.order() => return false,
        Some(b) => mine.taken_at.saturating_sub(b.taken_at),
        None => mine.taken_at,
    };
    lead > tenure
}

/// Drop from `retired` (superseded snapshots a primary still keeps so a
/// standby in the middle of fetching one can finish) those taken more than
/// `keep_secs` before `now`, and the oldest beyond `max`. Returns the dropped
/// ones, whose pieces may now be deleted.
pub fn expire_retired(retired: &mut Vec<SnapRef>, now: u64, keep_secs: u64, max: usize) -> Vec<SnapRef> {
    retired.sort_by_key(|s| s.order());
    let mut gone = Vec::new();
    while retired.len() > max {
        gone.push(retired.remove(0));
    }
    let (old, keep): (Vec<SnapRef>, Vec<SnapRef>) =
        std::mem::take(retired).into_iter().partition(|s| s.taken_at.saturating_add(keep_secs) < now);
    *retired = keep;
    gone.extend(old);
    gone
}

/// How far one copy of a streaming app is, in the primary's write-ahead log.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct WalPos {
    /// The primary epoch this WAL belongs to: the epoch a standby last
    /// streamed from, or the epoch the primary runs at.
    pub epoch: u64,
    /// The last WAL position written (primary) or replayed (standby), as the
    /// 64-bit LSN (`0/3000060` is `0x3000060`).
    pub lsn: u64,
    /// A standby: receiving WAL from the primary right now.
    #[serde(default)]
    pub streaming: bool,
    /// Unix seconds this standby last received WAL from the primary of
    /// `epoch` (0 = never). A standby that stopped long before the newest
    /// snapshot was taken is not trusted over that snapshot.
    #[serde(default)]
    pub streamed_at: u64,
    /// Primary: the standbys connected to it, as Postgres sees them.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub standbys: Vec<StandbyLag>,
    /// Primary: commits wait for a standby ("on", "strict"), or "off", or
    /// "degraded" (sync asked for, no standby streaming, commits go async).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sync: Option<String>,
}

/// One standby as the primary's Postgres reports it (`pg_stat_replication`).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct StandbyLag {
    /// The standby's tag ([`standby_tag`] of its peer id).
    pub tag: String,
    /// WAL replayed there.
    pub lsn: u64,
    /// Bytes of WAL the primary has written that the standby has not replayed.
    pub lag_bytes: u64,
    /// Postgres' replay lag (time for a commit to be replayed there), ms.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lag_ms: Option<u64>,
    /// `sync`, `quorum`, `potential` or `async`.
    #[serde(default)]
    pub sync_state: String,
}

/// The name a standby of `peer` uses toward the primary (its Postgres
/// `application_name`, and the name in `synchronous_standby_names`): stable,
/// short, and not the peer id itself.
pub fn standby_tag(peer: &str) -> String {
    let h = Hash::of(format!("c0mpute-pg-standby\n{peer}").as_bytes()).to_hex();
    format!("c0_{}", &h[..12])
}

/// Slack for clocks between nodes when a standby's last streamed time is
/// compared with a snapshot's time ([`WalPos::streamed_at`]).
pub const STREAM_CLOCK_SLACK_SECS: u64 = 30;

/// Among `candidates` (ready holders that could run the app), the one holding
/// the most WAL of the last primary (epoch `last_epoch`), when that choice is
/// safe to make: every candidate reports a [`WalPos`] (an older node does not,
/// and it elects by snapshot, so everyone must), and the winner streamed from
/// that primary no earlier than the newest snapshot was taken. `None` falls
/// back to the snapshot rule.
pub fn elect_by_wal<'a>(
    app_id: &str,
    candidates: &[(&'a String, &'a HeldApp)],
    last_epoch: u64,
    newest_snapshot_at: u64,
) -> Option<&'a String> {
    if candidates.is_empty() || candidates.iter().any(|(_, a)| a.wal.is_none()) {
        return None;
    }
    candidates
        .iter()
        .filter(|(_, a)| {
            a.wal.as_ref().is_some_and(|w| {
                w.epoch == last_epoch && w.lsn > 0
                    && w.streamed_at > 0
                    && w.streamed_at.saturating_add(STREAM_CLOCK_SLACK_SECS) >= newest_snapshot_at
            })
        })
        .max_by(|a, b| {
            let wa = a.1.wal.as_ref().map(|w| w.lsn).unwrap_or(0);
            let wb = b.1.wal.as_ref().map(|w| w.lsn).unwrap_or(0);
            let sa = a.1.snapshot.as_ref().map(|s| s.order()).unwrap_or((0, 0));
            let sb = b.1.snapshot.as_ref().map(|s| s.order()).unwrap_or((0, 0));
            wa.cmp(&wb)
                .then(sa.cmp(&sb))
                .then(score(app_id, a.0).cmp(&score(app_id, b.0)))
        })
        .map(|(p, _)| *p)
}

/// One live apps node, as last heard.
#[derive(Clone, Debug, Default)]
pub struct NodeView {
    pub free_mb: u32,
    /// Its long-lived X25519 key (hex), for sealing secrets to it.
    pub x25519: String,
    pub apps: HashMap<String, HeldApp>,
    /// Takes new apps (false for an owner's CLI or a full node).
    pub hosts: bool,
    /// Owner keys (hex) whose apps it runs; empty = anyone's.
    pub owners: Vec<String>,
    /// Serves streamed requests (WebSockets, SSE) on `apps::stream::PROTOCOL`.
    pub streams: bool,
    /// Its storage is at its free-space floor: it cannot store a snapshot,
    /// so it takes no new copy of an app that keeps state (a standby that
    /// can hold no state is redundancy on paper only). Absent (false) from
    /// older nodes.
    pub no_state_room: bool,
}

impl NodeView {
    /// Would this node run an app signed by `owner`?
    pub fn accepts(&self, owner: &str) -> bool {
        self.owners.is_empty() || self.owners.iter().any(|o| o == owner)
    }
}

/// Rendezvous score: higher ranks first.
pub fn score(app_id: &str, peer: &str) -> [u8; 32] {
    Hash::of(format!("c0mpute-apps-rank\n{app_id}\n{peer}").as_bytes()).0
}

fn by_rank<'a>(app_id: &str, peers: impl Iterator<Item = &'a String>) -> Vec<String> {
    let mut v: Vec<(&String, [u8; 32])> = peers.map(|p| (p, score(app_id, p))).collect();
    v.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(b.0)));
    v.into_iter().map(|(p, _)| p.clone()).collect()
}

/// Live nodes that hold `app_id`, best-ranked first.
pub fn holders(app_id: &str, nodes: &HashMap<String, NodeView>) -> Vec<String> {
    by_rank(
        app_id,
        nodes
            .iter()
            .filter(|(_, n)| n.apps.contains_key(app_id))
            .map(|(p, _)| p),
    )
}

/// Nodes that should take a copy now (empty when there are enough).
pub fn fill(
    app_id: &str,
    owner: &str,
    replicas: usize,
    memory_mb: u32,
    nodes: &HashMap<String, NodeView>,
) -> Vec<String> {
    fill_for(app_id, owner, replicas, memory_mb, false, nodes)
}

/// Could `n` take a new copy of an app of `owner` needing `memory_mb`?
/// `stateful`: the app keeps state, so the node must be able to store its
/// snapshots ([`NodeView::no_state_room`]).
fn can_take(n: &NodeView, owner: &str, memory_mb: u32, stateful: bool) -> bool {
    n.hosts && n.accepts(owner) && n.free_mb >= memory_mb && !(stateful && n.no_state_room)
}

/// [`fill`] for an app that keeps state (`stateful`) or not.
pub fn fill_for(
    app_id: &str,
    owner: &str,
    replicas: usize,
    memory_mb: u32,
    stateful: bool,
    nodes: &HashMap<String, NodeView>,
) -> Vec<String> {
    let have = holders(app_id, nodes).len();
    if have >= replicas {
        return Vec::new();
    }
    let candidates = nodes
        .iter()
        .filter(|(_, n)| !n.apps.contains_key(app_id) && can_take(n, owner, memory_mb, stateful))
        .map(|(p, _)| p);
    by_rank(app_id, candidates)
        .into_iter()
        .take(replicas - have)
        .collect()
}

/// With more than `replicas` holders, the lowest-ranked standby that lets go.
pub fn surplus(app_id: &str, replicas: usize, nodes: &HashMap<String, NodeView>) -> Option<String> {
    let h = holders(app_id, nodes);
    if h.len() <= replicas {
        return None;
    }
    h.into_iter().rev().find(|p| {
        nodes
            .get(p)
            .and_then(|n| n.apps.get(app_id))
            .map(|a| a.role)
            == Some(AppRole::Standby)
    })
}

/// Who runs the app.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Primary {
    /// A live holder claims it and wins any tie.
    Running { peer: String, epoch: u64 },
    /// Nobody claims it: `peer` should start at `epoch`.
    Elect { peer: String, epoch: u64 },
    /// Nobody can run it yet (no holder has the image and the secrets).
    None,
}

impl Primary {
    pub fn peer(&self) -> Option<&str> {
        match self {
            Primary::Running { peer, .. } | Primary::Elect { peer, .. } => Some(peer),
            Primary::None => None,
        }
    }
}

/// Decide the primary for `app_id` from the live view.
pub fn primary(app_id: &str, needs_secrets: bool, nodes: &HashMap<String, NodeView>) -> Primary {
    let held: Vec<(&String, &HeldApp)> = nodes
        .iter()
        .filter_map(|(p, n)| n.apps.get(app_id).map(|a| (p, a)))
        .collect();
    let claim = held
        .iter()
        .filter(|(_, a)| a.role == AppRole::Primary)
        .max_by(|a, b| {
            a.1.epoch
                .cmp(&b.1.epoch)
                .then(score(app_id, a.0).cmp(&score(app_id, b.0)))
        });
    if let Some((p, a)) = claim {
        return Primary::Running {
            peer: (*p).clone(),
            epoch: a.epoch,
        };
    }
    let top_epoch = held
        .iter()
        .map(|(_, a)| {
            a.epoch
                .max(a.snapshot.as_ref().map(|s| s.epoch).unwrap_or(0))
                .max(a.wal.as_ref().map(|w| w.epoch).unwrap_or(0))
        })
        .max()
        .unwrap_or(0);
    let candidates: Vec<(&String, &HeldApp)> = held
        .iter()
        .filter(|(_, a)| a.ready && (a.has_secrets || !needs_secrets))
        .copied()
        .collect();
    let newest_snapshot_at = held
        .iter()
        .filter_map(|(_, a)| a.snapshot.as_ref())
        .max_by_key(|s| s.order())
        .map(|s| s.taken_at)
        .unwrap_or(0);
    if let Some(p) = elect_by_wal(app_id, &candidates, top_epoch, newest_snapshot_at) {
        return Primary::Elect {
            peer: p.clone(),
            epoch: top_epoch + 1,
        };
    }
    let best = candidates.iter().max_by(|a, b| {
        let sa = a.1.snapshot.as_ref().map(|s| s.order()).unwrap_or((0, 0));
        let sb = b.1.snapshot.as_ref().map(|s| s.order()).unwrap_or((0, 0));
        sa.cmp(&sb)
            .then(score(app_id, a.0).cmp(&score(app_id, b.0)))
    });
    match best {
        Some((p, _)) => Primary::Elect {
            peer: (*p).clone(),
            epoch: top_epoch + 1,
        },
        None => Primary::None,
    }
}

/// The holders serving version `seq` of a stateless app right now (running
/// it and passing their health probe), sorted by peer id: what a gateway
/// round-robins over. A stateless app keeps no state to diverge, so every
/// holder runs it at once instead of one primary with standbys.
pub fn serving(app_id: &str, seq: u64, nodes: &HashMap<String, NodeView>) -> Vec<String> {
    let mut v: Vec<String> = nodes
        .iter()
        .filter(|(_, n)| {
            n.apps
                .get(app_id)
                .is_some_and(|a| a.role == AppRole::Primary && a.healthy && a.seq == seq)
        })
        .map(|(p, _)| p.clone())
        .collect();
    v.sort();
    v
}

/// `peers` rotated to start at `turn` (modulo its length): round-robin order
/// with the rest kept behind as failover.
pub fn rotated(peers: &[String], turn: usize) -> Vec<String> {
    if peers.is_empty() {
        return Vec::new();
    }
    let r = turn % peers.len();
    peers[r..].iter().chain(peers[..r].iter()).cloned().collect()
}

/// `peers` in rendezvous order for one visitor (`key`: their address): the
/// same visitor always starts on the same holder, different visitors spread
/// over all of them, and a holder leaving moves only its own visitors.
pub fn affine(app_id: &str, key: &str, peers: &[String]) -> Vec<String> {
    let mut v: Vec<(String, String)> = peers
        .iter()
        .map(|p| (Hash::of(format!("{app_id}\n{key}\n{p}").as_bytes()).to_hex(), p.clone()))
        .collect();
    v.sort();
    v.into_iter().rev().map(|(_, p)| p).collect()
}

/// How much redundancy an app really has in the (allowlist-scoped) view.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Redundancy {
    /// Copies the record asks for.
    pub replicas: usize,
    /// Live nodes holding a copy.
    pub holders: usize,
    /// Holders on the current version with the image loaded and the secrets
    /// (or an app that needs none): each could run it right now.
    pub runnable: usize,
    /// Holders without the current secrets: they cannot be elected until one
    /// is sealed to them.
    pub missing_secrets: usize,
    /// Nodes that hold it or could take a copy (hosting, accept the owner,
    /// room for its memory): the most copies placement can reach.
    pub eligible: usize,
}

impl Redundancy {
    /// What an operator should hear about this app, worst first. Empty when
    /// it has the copies it asked for.
    pub fn warnings(&self, hosts_listed: usize) -> Vec<String> {
        let mut w = Vec::new();
        if self.missing_secrets > 0 {
            w.push(format!(
                "{} holder(s) lack the current secrets and cannot run the app until a holder or the owner seals them (`c0mpute apps reseal <app>` from the owner's machine)",
                self.missing_secrets
            ));
        }
        if self.eligible < self.replicas {
            let scope = if hosts_listed > 0 {
                format!("of the {hosts_listed} peer(s) on its host list, ")
            } else {
                String::new()
            };
            w.push(format!(
                "only {} node(s) can hold this app ({scope}live apps nodes with room that accept its owner); it asks for {} copies",
                self.eligible, self.replicas
            ));
        }
        if self.runnable <= 1 && self.replicas > 1 {
            w.push(match self.runnable {
                0 => "no holder can run the app right now (image or secrets missing): it is down until one can".to_string(),
                _ => "runs on one holder that can run it: no failover if that node goes down".to_string(),
            });
        }
        w
    }
}

/// [`Redundancy`] of `app_id` (version `seq`) in `nodes` (already scoped to
/// the app's host list).
pub fn redundancy(
    app_id: &str,
    owner: &str,
    seq: u64,
    replicas: usize,
    memory_mb: u32,
    needs_secrets: bool,
    nodes: &HashMap<String, NodeView>,
) -> Redundancy {
    redundancy_for(app_id, owner, seq, replicas, memory_mb, needs_secrets, false, nodes)
}

/// [`redundancy`] for an app that keeps state (`stateful`) or not: a node
/// that cannot store snapshots is not eligible for a new copy of one that does.
#[allow(clippy::too_many_arguments)]
pub fn redundancy_for(
    app_id: &str,
    owner: &str,
    seq: u64,
    replicas: usize,
    memory_mb: u32,
    needs_secrets: bool,
    stateful: bool,
    nodes: &HashMap<String, NodeView>,
) -> Redundancy {
    let mut r = Redundancy {
        replicas,
        ..Default::default()
    };
    for n in nodes.values() {
        match n.apps.get(app_id) {
            Some(a) => {
                r.holders += 1;
                r.eligible += 1;
                let secrets_ok = a.has_secrets || !needs_secrets;
                if !secrets_ok {
                    r.missing_secrets += 1;
                }
                if a.seq == seq && a.ready && secrets_ok {
                    r.runnable += 1;
                }
            }
            None if can_take(n, owner, memory_mb, stateful) => r.eligible += 1,
            None => {}
        }
    }
    r
}

/// The newest snapshot any live holder has, and who has it.
pub fn newest_snapshot(
    app_id: &str,
    nodes: &HashMap<String, NodeView>,
) -> Option<(String, SnapRef)> {
    nodes
        .iter()
        .filter_map(|(p, n)| {
            n.apps
                .get(app_id)
                .and_then(|a| a.snapshot.clone())
                .map(|s| (p.clone(), s))
        })
        .max_by(|a, b| a.1.order().cmp(&b.1.order()).then(b.0.cmp(&a.0)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    fn node(free: u32) -> NodeView {
        NodeView {
            free_mb: free,
            x25519: "00".repeat(32),
            apps: HashMap::new(),
            hosts: true,
            owners: vec![],
            streams: false,
            no_state_room: false,
        }
    }

    /// #896: a standby under its storage floor refused every snapshot and
    /// the app looked redundant all the same.
    #[test]
    fn a_node_that_cannot_store_snapshots_takes_no_new_copy_of_a_stateful_app() {
        let mut nodes = view(3);
        nodes.get_mut("peer0").unwrap().apps.insert("a".into(), held("a", AppRole::Primary, 1, Some((1, 1)), true));
        for p in ["peer1", "peer2"] {
            nodes.get_mut(p).unwrap().no_state_room = true;
        }
        // A stateless app still goes anywhere.
        assert_eq!(fill_for("a", "o", 3, 256, false, &nodes).len(), 2);
        assert_eq!(redundancy_for("a", "o", 1, 3, 256, false, false, &nodes).eligible, 3);
        // A stateful one is not placed on them, and the shortfall shows.
        assert!(fill_for("a", "o", 3, 256, true, &nodes).is_empty());
        let r = redundancy_for("a", "o", 1, 3, 256, false, true, &nodes);
        assert_eq!((r.holders, r.eligible), (1, 1));
        assert!(r.warnings(0).iter().any(|w| w.contains("only 1 node(s) can hold this app")), "{:?}", r.warnings(0));
        // One of them gets room back: it is the one that takes the copy.
        nodes.get_mut("peer2").unwrap().no_state_room = false;
        assert_eq!(fill_for("a", "o", 3, 256, true, &nodes), vec!["peer2".to_string()]);
        // A node that already holds the app keeps counting as a holder.
        nodes.get_mut("peer1").unwrap().apps.insert("a".into(), held("a", AppRole::Standby, 1, None, true));
        assert_eq!(redundancy_for("a", "o", 1, 3, 256, false, true, &nodes).holders, 2);
    }

    fn held(
        app: &str,
        role: AppRole,
        epoch: u64,
        snap: Option<(u64, u64)>,
        ready: bool,
    ) -> HeldApp {
        HeldApp {
            app_id: app.into(),
            seq: 1,
            role,
            epoch,
            snapshot: snap.map(|(e, n)| SnapRef {
                manifest: format!("{e}-{n}"),
                epoch: e,
                n,
                taken_at: 0,
            }),
            healthy: true,
            has_secrets: true,
            ready,
            wal: None,
            base: None,
            tenure: None,
            state_error: None,
            snapshot_error: None,
        }
    }

    fn snap(epoch: u64, n: u64, taken_at: u64) -> SnapRef {
        SnapRef { manifest: format!("{epoch}-{n}"), epoch, n, taken_at }
    }

    /// The 2026-12-20 failover (#896): the primary at epoch 76 had taken
    /// snapshot 257; a standby that only had snapshot 64 promoted itself at
    /// epoch 77 while the primary was alive.
    fn incident() -> (HeldApp, HeldApp) {
        let mut old = held("a", AppRole::Primary, 76, None, true);
        old.snapshot = Some(snap(76, 257, 10_000));
        old.tenure = Some(4_800);
        let mut new = held("a", AppRole::Primary, 77, None, true);
        new.snapshot = Some(snap(76, 64, 7_000));
        new.base = Some(snap(76, 64, 7_000));
        new.tenure = Some(40);
        (old, new)
    }

    #[test]
    fn a_live_primary_does_not_step_down_to_a_claimant_that_started_from_older_state() {
        let (old, new) = incident();
        assert!(contests(&old, true, false, &new, 280));
        // The claimant, seeing the old primary claim epoch 78, does not contest back.
        let mut back = old.clone();
        back.epoch = 78;
        assert!(!contests(&new, true, false, &back, 280));
        // An older node says neither base nor tenure: before its first own
        // snapshot its announced snapshot is what it restored from.
        let mut legacy = new.clone();
        legacy.base = None;
        legacy.tenure = None;
        assert!(contests(&old, true, false, &legacy, 280));
        legacy.snapshot = Some(snap(77, 3, 10_050));
        assert!(!contests(&old, true, false, &legacy, 280), "its origin can no longer be told");
    }

    #[test]
    fn the_epoch_rule_still_decides_every_other_case() {
        let (old, new) = incident();
        assert!(!contests(&old, false, false, &new, 280), "an unhealthy primary gives way");
        assert!(!contests(&old, true, true, &new, 280), "a streaming database is fenced by its epoch");
        // A claimant that restored the primary's newest snapshot lost nothing.
        let mut caught_up = new.clone();
        caught_up.base = Some(snap(76, 257, 10_000));
        assert!(!contests(&old, true, false, &caught_up, 280));
        // A claimant that has served for a long time (a real partition) keeps the app.
        let mut long = new.clone();
        long.tenure = Some(3_600);
        long.snapshot = Some(snap(77, 200, 13_000));
        assert!(!contests(&old, true, false, &long, 280));
        // It served longer than the state it lacks spans.
        let mut close = new.clone();
        close.base = Some(snap(76, 256, 9_984));
        close.tenure = Some(60);
        assert!(!contests(&old, true, false, &close, 280));
        // A primary that came back after the claimant took over has the shorter tenure.
        let mut returned = old.clone();
        returned.tenure = Some(5);
        assert!(!contests(&returned, true, false, &new, 280));
        // Not a higher epoch: the ordinary tie rule applies.
        let mut same = new.clone();
        same.epoch = 76;
        assert!(!contests(&old, true, false, &same, 280));
        // A standby is never contested.
        let mut standby = new.clone();
        standby.role = AppRole::Standby;
        assert!(!contests(&old, true, false, &standby, 280));
    }

    #[test]
    fn behind_is_measured_by_the_snapshots_own_times() {
        let newest = snap(76, 257, 10_000);
        assert_eq!(behind_secs(Some(&snap(76, 257, 10_000)), &newest), 0);
        assert_eq!(behind_secs(Some(&snap(77, 1, 9_000)), &newest), 0, "a later epoch is newer");
        assert_eq!(behind_secs(Some(&snap(76, 64, 7_000)), &newest), 3_000);
        assert_eq!(behind_secs(Some(&snap(76, 256, 10_000)), &newest), 1, "older, same second");
        assert_eq!(behind_secs(None, &newest), 10_000);
        assert_eq!(stale_lag(10), STALE_LAG_SECS);
        assert_eq!(stale_lag(600), 1_800);
    }

    #[test]
    fn superseded_snapshots_are_kept_for_a_while_and_bounded() {
        let mut r = vec![snap(3, 3, 300), snap(3, 1, 100), snap(3, 2, 200)];
        assert!(expire_retired(&mut r, 350, 300, 8).is_empty());
        assert_eq!(r.len(), 3);
        let gone = expire_retired(&mut r, 520, 300, 8);
        assert_eq!(gone.iter().map(|s| s.n).collect::<Vec<_>>(), vec![1, 2]);
        assert_eq!(r.iter().map(|s| s.n).collect::<Vec<_>>(), vec![3]);
        let mut many: Vec<SnapRef> = (1..=10).map(|n| snap(3, n, 1_000)).collect();
        let gone = expire_retired(&mut many, 1_001, 300, 4);
        assert_eq!(gone.iter().map(|s| s.n).collect::<Vec<_>>(), vec![1, 2, 3, 4, 5, 6]);
        assert_eq!(many.len(), 4);
    }

    fn view(n: usize) -> HashMap<String, NodeView> {
        (0..n).map(|i| (format!("peer{i}"), node(4096))).collect()
    }

    #[test]
    fn serving_is_every_healthy_holder_on_the_current_version() {
        let mut nodes = view(5);
        let put = |nodes: &mut HashMap<String, NodeView>, p: &str, a: HeldApp| {
            nodes.get_mut(p).unwrap().apps.insert("app1".into(), a);
        };
        put(&mut nodes, "peer0", held("app1", AppRole::Primary, 1, None, true));
        put(&mut nodes, "peer2", held("app1", AppRole::Primary, 1, None, true));
        put(&mut nodes, "peer1", held("app1", AppRole::Primary, 1, None, true));
        let mut sick = held("app1", AppRole::Primary, 1, None, true);
        sick.healthy = false;
        put(&mut nodes, "peer3", sick);
        let mut old = held("app1", AppRole::Primary, 1, None, true);
        old.seq = 0;
        put(&mut nodes, "peer4", old);
        assert_eq!(
            serving("app1", 1, &nodes),
            vec!["peer0".to_string(), "peer1".into(), "peer2".into()],
            "sorted; an unhealthy holder and one on an older version are left out"
        );
        assert!(serving("app2", 1, &nodes).is_empty());
        nodes.get_mut("peer1").unwrap().apps.get_mut("app1").unwrap().role = AppRole::Standby;
        assert_eq!(serving("app1", 1, &nodes).len(), 2, "a standby serves nothing");
    }

    #[test]
    fn rotated_round_robins_and_keeps_the_rest_as_failover() {
        let p: Vec<String> = ["a", "b", "c"].iter().map(|s| s.to_string()).collect();
        let firsts: Vec<String> = (0..6).map(|t| rotated(&p, t)[0].clone()).collect();
        assert_eq!(firsts, ["a", "b", "c", "a", "b", "c"]);
        assert_eq!(rotated(&p, 1), vec!["b", "c", "a"]);
        assert!(rotated(&[], 7).is_empty());
    }

    #[test]
    fn affine_is_stable_per_visitor_and_spreads_visitors() {
        let p: Vec<String> = ["a", "b", "c"].iter().map(|s| s.to_string()).collect();
        let first = affine("app1", "203.0.113.9", &p);
        assert_eq!(first.len(), 3);
        assert_eq!(first, affine("app1", "203.0.113.9", &p), "same visitor, same order");
        let firsts: HashSet<String> = (0..60)
            .map(|i| affine("app1", &format!("198.51.100.{i}"), &p)[0].clone())
            .collect();
        assert_eq!(firsts.len(), 3, "visitors land on every holder");
        // A holder leaving moves only the visitors it had.
        let without_c: Vec<String> = vec!["a".into(), "b".into()];
        for i in 0..60 {
            let k = format!("198.51.100.{i}");
            let before = affine("app1", &k, &p)[0].clone();
            if before != "c" {
                assert_eq!(affine("app1", &k, &without_c)[0], before);
            }
        }
    }

    #[test]
    fn fill_is_deterministic_and_stops_at_replicas() {
        let nodes = view(8);
        let a = fill("app1", "o", 3, 256, &nodes);
        let b = fill("app1", "o", 3, 256, &nodes);
        assert_eq!(a.len(), 3);
        assert_eq!(a, b, "every node computes the same holders");
        let mut nodes = nodes;
        for p in &a {
            nodes
                .get_mut(p)
                .unwrap()
                .apps
                .insert("app1".into(), held("app1", AppRole::Standby, 0, None, true));
        }
        assert!(fill("app1", "o", 3, 256, &nodes).is_empty());
    }

    #[test]
    fn fill_skips_full_and_non_hosting_nodes() {
        let mut nodes = view(4);
        nodes.get_mut("peer0").unwrap().free_mb = 100;
        nodes.get_mut("peer1").unwrap().hosts = false;
        let f = fill("app1", "o", 3, 256, &nodes);
        assert!(!f.contains(&"peer0".to_string()) && !f.contains(&"peer1".to_string()));
        assert_eq!(f.len(), 2, "only two nodes have room");
    }

    #[test]
    fn fill_respects_owner_allowlists() {
        let mut nodes = view(4);
        for p in ["peer0", "peer1"] {
            nodes.get_mut(p).unwrap().owners = vec!["alice".into()];
        }
        let f = fill("app1", "bob", 3, 256, &nodes);
        assert_eq!(
            f.len(),
            2,
            "nodes that only run alice's apps never take bob's"
        );
        assert!(f.iter().all(|p| p == "peer2" || p == "peer3"));
        assert_eq!(fill("app1", "alice", 3, 256, &nodes).len(), 3);
    }

    #[test]
    fn primary_is_sticky_then_fenced_by_epoch() {
        let mut nodes = view(3);
        nodes
            .get_mut("peer0")
            .unwrap()
            .apps
            .insert("a".into(), held("a", AppRole::Standby, 0, None, true));
        nodes.get_mut("peer1").unwrap().apps.insert(
            "a".into(),
            held("a", AppRole::Primary, 2, Some((2, 7)), true),
        );
        nodes.get_mut("peer2").unwrap().apps.insert(
            "a".into(),
            held("a", AppRole::Standby, 0, Some((2, 6)), true),
        );
        assert_eq!(
            primary("a", true, &nodes),
            Primary::Running {
                peer: "peer1".into(),
                epoch: 2
            }
        );
        // Two claimants after a partition heals: the higher epoch wins.
        nodes.get_mut("peer0").unwrap().apps.insert(
            "a".into(),
            held("a", AppRole::Primary, 3, Some((3, 1)), true),
        );
        assert_eq!(
            primary("a", true, &nodes),
            Primary::Running {
                peer: "peer0".into(),
                epoch: 3
            }
        );
    }

    #[test]
    fn failover_elects_the_newest_snapshot_at_a_higher_epoch() {
        let mut nodes = view(3);
        // peer1 (the old primary at epoch 4) is gone from the view.
        nodes.remove("peer1");
        nodes.get_mut("peer0").unwrap().apps.insert(
            "a".into(),
            held("a", AppRole::Standby, 0, Some((4, 9)), true),
        );
        nodes.get_mut("peer2").unwrap().apps.insert(
            "a".into(),
            held("a", AppRole::Standby, 0, Some((4, 8)), true),
        );
        assert_eq!(
            primary("a", true, &nodes),
            Primary::Elect {
                peer: "peer0".into(),
                epoch: 5
            }
        );
        // A holder whose image is not loaded is never elected.
        nodes
            .get_mut("peer0")
            .unwrap()
            .apps
            .get_mut("a")
            .unwrap()
            .ready = false;
        assert_eq!(
            primary("a", true, &nodes),
            Primary::Elect {
                peer: "peer2".into(),
                epoch: 5
            }
        );
        // Nor one without the secrets, when the app needs them.
        nodes
            .get_mut("peer2")
            .unwrap()
            .apps
            .get_mut("a")
            .unwrap()
            .has_secrets = false;
        assert_eq!(primary("a", true, &nodes), Primary::None);
        assert!(matches!(primary("a", false, &nodes), Primary::Elect { .. }));
    }

    fn streaming(epoch: u64, snap: (u64, u64), snap_at: u64, wal_epoch: u64, lsn: u64, streamed_at: u64) -> HeldApp {
        let mut h = held("a", AppRole::Standby, epoch, Some(snap), true);
        h.snapshot.as_mut().unwrap().taken_at = snap_at;
        h.wal = Some(WalPos { epoch: wal_epoch, lsn, streamed_at, streaming: true, ..Default::default() });
        h
    }

    #[test]
    fn failover_elects_the_standby_with_the_most_wal_not_the_newest_snapshot() {
        let mut nodes = view(3);
        nodes.remove("peer1"); // the primary at epoch 4 is gone
        // peer0 has the newer snapshot, peer2 replayed more of the primary's WAL.
        nodes.get_mut("peer0").unwrap().apps.insert("a".into(), streaming(0, (4, 9), 1000, 4, 0x3000000, 1010));
        nodes.get_mut("peer2").unwrap().apps.insert("a".into(), streaming(0, (4, 8), 990, 4, 0x3000400, 1010));
        assert_eq!(primary("a", true, &nodes), Primary::Elect { peer: "peer2".into(), epoch: 5 });
        // The same LSN: the newer snapshot, then rank, decide (every node the same way).
        nodes.get_mut("peer0").unwrap().apps.get_mut("a").unwrap().wal.as_mut().unwrap().lsn = 0x3000400;
        assert_eq!(primary("a", true, &nodes), Primary::Elect { peer: "peer0".into(), epoch: 5 });
    }

    #[test]
    fn wal_election_falls_back_to_snapshots_with_an_older_holder_or_a_stale_standby() {
        let mut nodes = view(3);
        nodes.remove("peer1");
        nodes.get_mut("peer0").unwrap().apps.insert("a".into(), held("a", AppRole::Standby, 0, Some((4, 9)), true));
        nodes.get_mut("peer2").unwrap().apps.insert("a".into(), streaming(0, (4, 8), 990, 4, 0x9000000, 1010));
        // peer0 is an older node (no WAL state): it elects by snapshot, so everyone must.
        assert_eq!(primary("a", true, &nodes), Primary::Elect { peer: "peer0".into(), epoch: 5 });
        // A candidate that is not ready does not count either way.
        nodes.get_mut("peer0").unwrap().apps.get_mut("a").unwrap().ready = false;
        assert_eq!(primary("a", true, &nodes), Primary::Elect { peer: "peer2".into(), epoch: 5 });

        // Both stream, but peer2 stopped receiving WAL long before the newest snapshot (taken at
        // 5000): its copy may be older than the snapshot, so the snapshot rule decides.
        let mut nodes = view(3);
        nodes.remove("peer1");
        nodes.get_mut("peer0").unwrap().apps.insert("a".into(), streaming(0, (4, 9), 5000, 4, 0x100, 4990));
        nodes.get_mut("peer2").unwrap().apps.insert("a".into(), streaming(0, (4, 8), 4000, 4, 0x9000000, 1000));
        assert_eq!(primary("a", true, &nodes), Primary::Elect { peer: "peer0".into(), epoch: 5 }, "only the fresh standby is trusted");
        nodes.get_mut("peer0").unwrap().apps.get_mut("a").unwrap().wal.as_mut().unwrap().streamed_at = 100;
        assert_eq!(primary("a", true, &nodes), Primary::Elect { peer: "peer0".into(), epoch: 5 }, "neither fresh: newest snapshot");
    }

    #[test]
    fn wal_from_an_older_primary_does_not_win_and_its_epoch_still_fences() {
        let mut nodes = view(3);
        nodes.remove("peer1");
        // peer0 streamed from the primary at epoch 6 (promoted before any snapshot of its own);
        // peer2 still holds WAL of epoch 5 with a bigger LSN: a different history.
        nodes.get_mut("peer0").unwrap().apps.insert("a".into(), streaming(0, (5, 3), 100, 6, 0x10, 200));
        nodes.get_mut("peer2").unwrap().apps.insert("a".into(), streaming(5, (5, 3), 100, 5, 0x99999, 200));
        assert_eq!(
            primary("a", true, &nodes),
            Primary::Elect { peer: "peer0".into(), epoch: 7 },
            "the WAL of the last primary wins, and the new epoch is above every epoch heard"
        );
    }

    #[test]
    fn standby_tags_are_stable_short_and_distinct() {
        let a = standby_tag("12D3KooWA");
        assert_eq!(a, standby_tag("12D3KooWA"));
        assert_ne!(a, standby_tag("12D3KooWB"));
        assert!(a.starts_with("c0_") && a.len() == 15);
        assert!(a[3..].chars().all(|c| c.is_ascii_hexdigit()));
    }

    #[test]
    fn redundancy_counts_what_can_really_run_and_warns() {
        let mut nodes = view(4);
        // peer0 at its max_apps cap (announces no room), peer3 not hosting.
        nodes.get_mut("peer0").unwrap().free_mb = 0;
        nodes.get_mut("peer3").unwrap().hosts = false;
        let mut lacking = held("a", AppRole::Standby, 2, None, true);
        lacking.has_secrets = false;
        nodes.get_mut("peer1").unwrap().apps.insert("a".into(), lacking);
        let r = redundancy("a", "o", 1, 3, 256, true, &nodes);
        assert_eq!(
            r,
            Redundancy {
                replicas: 3,
                holders: 1,
                runnable: 0,
                missing_secrets: 1,
                eligible: 2,
            },
            "peer1 holds (no secrets), peer2 could take a copy, peer0 is full, peer3 does not host"
        );
        let w = r.warnings(0);
        assert_eq!(w.len(), 3, "{w:?}");
        assert!(w[0].contains("lack the current secrets"));
        assert!(w[1].contains("only 2 node(s)"));
        assert!(w[2].contains("no holder can run"));
        // The same app without secrets to seal: one runnable copy, no failover.
        let r = redundancy("a", "o", 1, 3, 256, false, &nodes);
        assert_eq!((r.runnable, r.missing_secrets), (1, 0));
        let w = r.warnings(2);
        assert!(w.iter().any(|m| m.contains("one holder")), "{w:?}");
        assert!(w.iter().any(|m| m.contains("of the 2 peer(s) on its host list")), "{w:?}");
        // A holder on an older version or without its image does not count.
        nodes.get_mut("peer1").unwrap().apps.get_mut("a").unwrap().seq = 0;
        assert_eq!(redundancy("a", "o", 1, 3, 256, false, &nodes).runnable, 0);
        // Enough copies, all able to run: nothing to say.
        let mut nodes = view(3);
        for p in ["peer0", "peer1", "peer2"] {
            nodes.get_mut(p).unwrap().apps.insert("a".into(), held("a", AppRole::Standby, 1, None, true));
        }
        let r = redundancy("a", "o", 1, 3, 256, true, &nodes);
        assert_eq!((r.holders, r.runnable, r.eligible), (3, 3, 3));
        assert!(r.warnings(0).is_empty());
        // A single-copy app the owner asked for is not nagged about failover.
        let r = redundancy("a", "o", 1, 1, 256, true, &nodes);
        assert!(r.warnings(0).is_empty());
    }

    #[test]
    fn surplus_never_drops_the_primary() {
        let mut nodes = view(4);
        for (i, p) in ["peer0", "peer1", "peer2", "peer3"].iter().enumerate() {
            let role = if i == 0 {
                AppRole::Primary
            } else {
                AppRole::Standby
            };
            nodes
                .get_mut(*p)
                .unwrap()
                .apps
                .insert("a".into(), held("a", role, 1, None, true));
        }
        let s = surplus("a", 3, &nodes).unwrap();
        assert_ne!(s, "peer0");
        assert_eq!(
            s,
            *holders("a", &nodes)
                .iter()
                .rev()
                .find(|p| *p != "peer0")
                .unwrap()
        );
        assert!(surplus("a", 4, &nodes).is_none());
    }
}
