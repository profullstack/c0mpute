//! Guard set, passive measurements and path choice, without a network.

use std::collections::HashSet;

use libp2p::identity::Keypair;

use super::*;
use crate::scallion_handshake::{RelayDescriptor, RelayRoles, RelayStaticKey};

const GUARD_MIDDLE: RelayRoles = RelayRoles { guard: true, middle: true, exit: false };
const MIDDLE: RelayRoles = RelayRoles { guard: false, middle: true, exit: false };
const EXIT: RelayRoles = RelayRoles { guard: false, middle: false, exit: true };
const HOUR: u64 = 3_600_000;
const T0: u64 = 1_000 * DAY_MS;

fn relay(roles: RelayRoles, exit_ports: Vec<u16>, operator: &str) -> VerifiedRelay {
    let id = Keypair::generate_ed25519();
    let now = unix_now_ms();
    RelayDescriptor {
        peer_id: id.public().to_peer_id().to_string(),
        noise_static: RelayStaticKey::generate().public(),
        roles,
        exit_ports,
        operator: operator.to_string(),
        issued_at_ms: now - 1000,
        expires_at_ms: now + HOUR,
    }
    .sign(&id)
    .unwrap()
    .verify(now)
    .unwrap()
}

fn d(ms: u64) -> Duration {
    Duration::from_millis(ms)
}

fn sample<'a>(samples: &'a [LinkSample], from: &str, to: &str) -> &'a LinkSample {
    samples.iter().find(|s| s.from == from && s.to == to).unwrap_or_else(|| panic!("no sample {from} -> {to}"))
}

fn tempfile(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("c0mpute-scallion-paths-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir.join("guards.json")
}

#[test]
fn build_steps_become_per_edge_round_trips() {
    let mut m = Measurements::default();
    let path = ["g", "m", "e"];
    // Each step is a round trip from the client through one more hop.
    m.record_build(&path, &[d(20), d(50), d(90)], true, T0, HOUR);
    let s = m.samples(T0, HOUR);
    assert_eq!(s.len(), 3);
    assert_eq!(sample(&s, CLIENT, "g").rtt_ms, 20);
    assert_eq!(sample(&s, "g", "m").rtt_ms, 30);
    assert_eq!(sample(&s, "m", "e").rtt_ms, 40);
    assert!(s.iter().all(|x| x.loss_ppm == 0));

    // Smoothed, not replaced: one slow reading moves the estimate a quarter.
    m.record_build(&path, &[d(20), d(50), d(170)], true, T0 + 1, HOUR);
    assert_eq!(sample(&m.samples(T0 + 1, HOUR), "m", "e").rtt_ms, 60);

    // A step faster than the one before it (jitter) is floored, not negative.
    let mut m = Measurements::default();
    m.record_build(&path, &[d(40), d(30), d(31)], true, T0, HOUR);
    let s = m.samples(T0, HOUR);
    assert_eq!(sample(&s, "g", "m").rtt_ms, 1);
    assert_eq!(sample(&s, "m", "e").rtt_ms, 1);
}

#[test]
fn a_hop_that_does_not_answer_is_loss_on_its_edge_only() {
    let mut m = Measurements::default();
    m.record_build(&["g", "m", "e"], &[d(20), d(50)], false, T0, HOUR);
    let s = m.samples(T0, HOUR);
    assert_eq!(sample(&s, "g", "m").loss_ppm, 0);
    let dead = sample(&s, "m", "e");
    assert_eq!(dead.loss_ppm, 1_000_000, "never answered: fully lossy");
    // One success later: half the attempts failed.
    m.record_build(&["g", "m", "e"], &[d(20), d(50), d(90)], true, T0 + 1, HOUR);
    assert_eq!(sample(&m.samples(T0 + 1, HOUR), "m", "e").loss_ppm, 500_000);
    // The guard not answering charges the client -> guard edge.
    m.record_build(&["g2", "m", "e"], &[], false, T0 + 2, HOUR);
    assert_eq!(sample(&m.samples(T0 + 2, HOUR), CLIENT, "g2").loss_ppm, 1_000_000);
}

#[test]
fn stale_measurements_are_ignored_then_forgotten() {
    let mut m = Measurements::default();
    m.record_build(&["g", "m", "e"], &[d(20), d(50), d(90)], true, T0, HOUR);
    assert_eq!(m.samples(T0 + HOUR + 1, HOUR).len(), 0);
    assert_eq!(m.edges_measured(T0 + HOUR + 1, HOUR), 0);
    // A later record prunes them.
    m.record_build(&["x", "y", "z"], &[d(1)], false, T0 + HOUR + 1, HOUR);
    assert_eq!(m.edges.len(), 2);
}

#[test]
fn measurements_stay_bounded() {
    let mut m = Measurements::default();
    for i in 0..(MAX_EDGES as u64 + 100) {
        let g = format!("g{i}");
        m.record_build(&[g.as_str(), "m", "e"], &[d(5)], false, T0 + i, u64::MAX / 2);
    }
    assert!(m.edges.len() <= MAX_EDGES);
    for i in 0..(MAX_CAPACITIES as u64 + 10) {
        let g = format!("g{i}");
        m.record_throughput(&[g.as_str()], THROUGHPUT_MIN_BYTES, d(10), T0 + i, u64::MAX / 2);
    }
    assert!(m.capacity.len() <= MAX_CAPACITIES);
}

#[test]
fn only_long_streams_give_a_throughput_lower_bound_for_every_hop() {
    let mut m = Measurements::default();
    m.record_throughput(&["g", "m", "e"], 1024, d(10), T0, HOUR);
    assert_eq!(m.capacity_kbps("g", T0, HOUR), None, "a short stream says nothing");
    // 1 MiB in 1 s: 8388 kbps.
    m.record_throughput(&["g", "m", "e"], 1 << 20, d(1000), T0, HOUR);
    for hop in ["g", "m", "e"] {
        assert_eq!(m.capacity_kbps(hop, T0, HOUR), Some(8388));
    }
    // A slower stream later does not lower the bound; it is still a lower bound.
    m.record_throughput(&["g", "m", "x"], 1 << 20, d(4000), T0 + 1, HOUR);
    assert_eq!(m.capacity_kbps("g", T0 + 1, HOUR), Some(8388));
    assert_eq!(m.capacity_kbps("x", T0 + 1, HOUR), Some(2097));
    assert_eq!(m.capacity_kbps("g", T0 + 2 * HOUR, HOUR), None, "stale");
}

fn params() -> GuardParams {
    GuardParams {
        set_size: 2,
        max_sampled: 4,
        lifetime_min: d(30 * DAY_MS),
        lifetime_max: d(60 * DAY_MS),
        retry_after: d(10 * 60_000),
        drop_after_down: d(DAY_MS),
    }
}

fn guards(n: usize) -> Vec<VerifiedRelay> {
    (0..n).map(|_| relay(GUARD_MIDDLE, vec![], "")).collect()
}

#[test]
fn guards_are_sampled_from_listed_guards_and_persist_across_restarts() {
    let file = tempfile("persist");
    let mut relays = guards(5);
    relays.push(relay(MIDDLE, vec![], ""));
    relays.push(relay(EXIT, vec![443], ""));
    let local = relays[0].peer_id().to_string();
    let mut set = GuardSet::load(Some(file.clone()), params());
    let first = set.usable(&relays, &local, T0);
    assert_eq!(first.len(), 2);
    assert!(!first.contains(&local), "never this node");
    for g in &first {
        let r = relays.iter().find(|r| r.peer_id() == g).unwrap();
        assert!(r.roles().guard, "only relays advertising the guard role");
    }
    for e in set.entries() {
        assert!((T0 + 30 * DAY_MS..=T0 + 60 * DAY_MS).contains(&e.expires_ms), "{e:?}");
    }
    // The same guards, in the same order, on every later call and restart.
    assert_eq!(set.usable(&relays, &local, T0 + HOUR), first);
    let raw = std::fs::read_to_string(&file).unwrap();
    assert!(!raw.contains("retry") && !raw.contains("failing"), "only ids and times are persisted: {raw}");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(&file).unwrap().permissions().mode() & 0o777, 0o600);
    }
    let mut again = GuardSet::load(Some(file.clone()), params());
    assert_eq!(again.usable(&relays, &local, T0 + 2 * HOUR), first);
    let _ = std::fs::remove_dir_all(file.parent().unwrap());
}

#[test]
fn guards_rotate_when_their_lifetime_ends() {
    let relays = guards(6);
    let mut set = GuardSet::load(None, params());
    let first: HashSet<String> = set.usable(&relays, "me", T0).into_iter().collect();
    let latest = set.entries().iter().map(|e| e.expires_ms).max().unwrap();
    let later: HashSet<String> = set.usable(&relays, "me", latest).into_iter().collect();
    assert_eq!(later.len(), 2);
    assert!(set.entries().iter().all(|e| e.expires_ms > latest && e.added_ms == latest), "all replaced");
    // Rotation draws again from everything listed, so it may repeat; the
    // entries are new either way.
    let _ = first;
}

#[test]
fn a_failing_guard_waits_then_is_retried_and_dropped_after_a_day() {
    let relays = guards(3);
    let mut set = GuardSet::load(None, params());
    let first = set.usable(&relays, "me", T0);
    let primary = first[0].clone();
    set.record(&primary, false, T0);
    let now = set.usable(&relays, "me", T0 + 1);
    assert!(!now.contains(&primary), "waiting out its failure");
    assert_eq!(now.len(), 2, "a third guard was sampled to keep two usable");
    assert_eq!(set.entries().len(), 3);
    // Retried after the wait, still first in order.
    let retry = T0 + 10 * 60_000;
    assert_eq!(set.usable(&relays, "me", retry)[0], primary);
    set.record(&primary, true, retry);
    // Failing continuously for a day drops it.
    set.record(&primary, false, retry + 1);
    set.usable(&relays, "me", retry + DAY_MS + 2);
    assert!(set.entries().iter().all(|e| e.peer_id != primary));
}

#[test]
fn knocking_guards_offline_cannot_walk_the_client_through_many() {
    let relays = guards(20);
    let mut set = GuardSet::load(None, params());
    let mut seen = HashSet::new();
    for i in 0..50 {
        for g in set.usable(&relays, "me", T0 + i) {
            seen.insert(g.clone());
            set.record(&g, false, T0 + i);
        }
    }
    assert!(seen.len() <= params().max_sampled, "{} guards tried", seen.len());
    assert!(set.usable(&relays, "me", T0 + 60).is_empty(), "fails closed rather than sampling more");
}

#[test]
fn hearing_no_relays_does_not_drop_guards() {
    let relays = guards(3);
    let mut set = GuardSet::load(None, params());
    let first = set.usable(&relays, "me", T0);
    // Nothing heard for two days (start up, network down): guards stay.
    assert!(set.usable(&[], "me", T0 + 2 * DAY_MS).is_empty());
    assert_eq!(set.usable(&relays, "me", T0 + 2 * DAY_MS + 1), first);
    // Heard relays without them for a day: dropped and replaced.
    let others = guards(3);
    set.usable(&others, "me", T0 + 3 * DAY_MS);
    let after = set.usable(&others, "me", T0 + 4 * DAY_MS + 1);
    assert!(after.iter().all(|g| !first.contains(g)), "{after:?}");
}

#[test]
fn a_corrupt_guard_file_is_set_aside() {
    let file = tempfile("corrupt");
    std::fs::write(&file, b"{not json").unwrap();
    let mut set = GuardSet::load(Some(file.clone()), params());
    assert!(set.entries().is_empty());
    assert!(file.with_extension("json.bad").exists());
    set.usable(&guards(3), "me", T0);
    assert_eq!(GuardSet::load(Some(file.clone()), params()).entries().len(), 2);
    let _ = std::fs::remove_dir_all(file.parent().unwrap());
}

/// A guard, two middles and two exits; measurements make guard -> m1 -> e1
/// the fastest combination.
fn measured(policy: PathPolicy) -> (PathPlanner, Vec<VerifiedRelay>, u64) {
    let g = relay(RelayRoles { guard: true, middle: false, exit: false }, vec![], "a");
    let m1 = relay(MIDDLE, vec![], "b");
    let m2 = relay(MIDDLE, vec![], "c");
    let e1 = relay(EXIT, vec![443], "d");
    let e2 = relay(EXIT, vec![443], "e");
    let now = unix_now_ms();
    let mut planner = PathPlanner::new(policy, None);
    let ids = |a: &VerifiedRelay, b: &VerifiedRelay, c: &VerifiedRelay| {
        [a.clone(), b.clone(), c.clone()]
    };
    // Estimated paths: m1/e1 30 ms, m1/e2 40, m2/e1 40, m2/e2 60.
    planner.record_build(&ids(&g, &m1, &e1), &[d(10), d(20), d(30)], true, now);
    planner.record_build(&ids(&g, &m1, &e2), &[d(10), d(20), d(40)], true, now);
    planner.record_build(&ids(&g, &m2, &e1), &[d(10), d(30), d(40)], true, now);
    planner.record_build(&ids(&g, &m2, &e2), &[d(10), d(30), d(60)], true, now);
    (planner, vec![g, m1, m2, e1, e2], now)
}

#[test]
fn ranked_paths_follow_the_client_s_own_measurements() {
    let policy = PathPolicy { explore_percent: 0, slack_percent: 0, ..PathPolicy::default() };
    let (mut planner, r, now) = measured(policy);
    for _ in 0..20 {
        let p = planner.choose(&r, "me", 443, now).unwrap();
        assert_eq!(p.how, Choice::Ranked);
        let ids: Vec<&str> = p.relays.iter().map(|x| x.peer_id()).collect();
        assert_eq!(ids, [r[0].peer_id(), r[1].peer_id(), r[3].peer_id()]);
    }
    assert!(planner.choose(&r, "me", 80, now).is_none(), "no exit for the port: fail closed");
    assert!(planner.choose(&r, r[0].peer_id(), 443, now).is_none(), "the only guard is this node");
}

#[test]
fn slack_and_exploration_spread_paths_beyond_the_fastest() {
    // Slack wide enough to take every measured path: all four appear.
    let policy = PathPolicy { explore_percent: 0, slack_percent: 100, ..PathPolicy::default() };
    let (mut planner, r, now) = measured(policy);
    let mut seen = HashSet::new();
    for _ in 0..400 {
        let p = planner.choose(&r, "me", 443, now).unwrap();
        seen.insert((p.relays[1].peer_id().to_string(), p.relays[2].peer_id().to_string()));
    }
    assert_eq!(seen.len(), 4);

    // Always exploring: uniformly random middle and exit, the guard pinned.
    let policy = PathPolicy { explore_percent: 100, ..PathPolicy::default() };
    let (mut planner, r, now) = measured(policy);
    let mut seen = HashSet::new();
    for _ in 0..400 {
        let p = planner.choose(&r, "me", 443, now).unwrap();
        assert_eq!(p.how, Choice::Explored);
        assert_eq!(p.relays[0].peer_id(), r[0].peer_id());
        seen.insert((p.relays[1].peer_id().to_string(), p.relays[2].peer_id().to_string()));
    }
    assert_eq!(seen.len(), 4);
}

#[test]
fn unmeasured_or_unranked_paths_are_explored_and_uniform_mode_never_ranks() {
    let g = relay(GUARD_MIDDLE, vec![], "");
    let m = relay(MIDDLE, vec![], "");
    let e = relay(EXIT, vec![443], "");
    let relays = vec![g.clone(), m.clone(), e.clone()];
    let now = unix_now_ms();
    let mut planner = PathPlanner::new(PathPolicy { explore_percent: 0, ..PathPolicy::default() }, None);
    let p = planner.choose(&relays, "me", 443, now).unwrap();
    assert_eq!(p.how, Choice::Explored, "nothing measured yet");

    let (mut uniform, r, now) = measured(PathPolicy { ranking: false, ..PathPolicy::default() });
    for _ in 0..20 {
        assert_eq!(uniform.choose(&r, "me", 443, now).unwrap().how, Choice::Uniform);
    }
    assert_eq!(uniform.status(now).selection, "uniform");
}

#[test]
fn a_lossy_edge_loses_its_rank() {
    let policy = PathPolicy { explore_percent: 0, slack_percent: 0, ..PathPolicy::default() };
    let (mut planner, r, now) = measured(policy);
    // g -> m1 -> e1 was fastest; e1 then mostly stops answering behind m1.
    let path = [r[0].clone(), r[1].clone(), r[3].clone()];
    for _ in 0..8 {
        planner.record_build(&path, &[d(10), d(20)], false, now);
    }
    let p = planner.choose(&r, "me", 443, now).unwrap();
    let ids: Vec<&str> = p.relays.iter().map(|x| x.peer_id()).collect();
    assert_ne!(ids, [r[0].peer_id(), r[1].peer_id(), r[3].peer_id()]);
}

#[test]
fn a_guard_that_fails_moves_circuits_to_the_next_pinned_guard() {
    let g1 = relay(GUARD_MIDDLE, vec![], "");
    let g2 = relay(GUARD_MIDDLE, vec![], "");
    let e = relay(EXIT, vec![443], "");
    let relays = vec![g1, g2, e];
    let now = unix_now_ms();
    let mut planner = PathPlanner::new(PathPolicy::default(), None);
    let first = planner.choose(&relays, "me", 443, now).unwrap();
    let primary = first.relays[0].peer_id().to_string();
    for _ in 0..10 {
        assert_eq!(planner.choose(&relays, "me", 443, now).unwrap().relays[0].peer_id(), primary, "pinned");
    }
    planner.record_build(&first.relays, &[], false, now);
    let next = planner.choose(&relays, "me", 443, now + 1).unwrap();
    assert_ne!(next.relays[0].peer_id(), primary);
    let status = planner.status(now + 1);
    assert_eq!(status.guards.len(), 2);
    assert!(status.guards.iter().any(|g| g.peer_id == primary && g.listed && !g.usable));
}

#[test]
fn default_policy_is_conservative() {
    let p = PathPolicy::default();
    assert!(p.ranking);
    assert!(p.explore_percent >= 10, "some circuits always ignore measurements");
    assert!(p.slack_percent >= 25, "never only the single fastest path");
    assert!(p.circuit_lifetime <= Duration::from_secs(30 * 60));
    let g = GuardParams::default();
    assert!(g.set_size <= 3 && g.max_sampled <= 2 * g.set_size);
    assert!(g.lifetime_min >= Duration::from_millis(30 * DAY_MS));
}
