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
    let have = holders(app_id, nodes).len();
    if have >= replicas {
        return Vec::new();
    }
    let candidates = nodes
        .iter()
        .filter(|(_, n)| {
            n.hosts && n.accepts(owner) && !n.apps.contains_key(app_id) && n.free_mb >= memory_mb
        })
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
            None if n.hosts && n.accepts(owner) && n.free_mb >= memory_mb => r.eligible += 1,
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
        }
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
            state_error: None,
        }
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
