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
        reachable: false,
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
        tombstone_for: d(20 * DAY_MS),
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
fn dropped_guards_stay_counted_so_unreachable_guards_cannot_reopen_sampling() {
    // Every guard the client picks is unreachable (an attacker knocks each
    // one offline). Guards are dropped a day after they start failing; the
    // client keeps asking for paths for the whole tombstone window.
    let file = tempfile("tombstones");
    let relays = guards(40);
    let p = params();
    let mut set = GuardSet::load(Some(file.clone()), p.clone());
    let mut seen = HashSet::new();
    let window = 20 * DAY_MS;
    let mut now = T0;
    while now < T0 + window - DAY_MS {
        for g in set.usable(&relays, "me", now) {
            seen.insert(g.clone());
            set.record(&g, false, now);
        }
        // Every guard ever sampled, usable or not, also counts.
        seen.extend(set.entries().iter().map(|e| e.peer_id.clone()));
        now += HOUR;
    }
    assert!(seen.len() <= p.max_sampled, "{} guards in the window", seen.len());
    assert_eq!(set.entries().len() + set.dropped().len(), p.max_sampled);
    assert!(!set.dropped().is_empty(), "failing guards became tombstones");
    // A restart does not forget them.
    let mut again = GuardSet::load(Some(file.clone()), p.clone());
    assert_eq!(again.dropped(), set.dropped());
    for g in again.usable(&relays, "me", now) {
        assert!(seen.contains(&g), "no new guard after a restart: {g}");
    }
    // After the window, tombstones expire and sampling resumes.
    let later = T0 + window + 3 * DAY_MS;
    let fresh = again.usable(&relays, "me", later);
    assert_eq!(fresh.len(), p.set_size, "new guards once the tombstones expire");
    assert!(again.dropped().is_empty());
    let _ = std::fs::remove_dir_all(file.parent().unwrap());
}

#[test]
fn a_guard_file_without_tombstones_still_loads() {
    let file = tempfile("old-format");
    let relays = guards(3);
    let id = relays[0].peer_id();
    let old = format!(
        r#"{{"version":1,"guards":[{{"peer_id":"{id}","added_ms":{T0},"expires_ms":{}}}]}}"#,
        T0 + 40 * DAY_MS
    );
    std::fs::write(&file, old).unwrap();
    let set = GuardSet::load(Some(file.clone()), params());
    assert_eq!(set.entries().len(), 1);
    assert!(set.dropped().is_empty());
    let _ = std::fs::remove_dir_all(file.parent().unwrap());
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
    measured_labels(policy, ["a", "b", "c", "d", "e"])
}

/// [`measured`] with the operator labels of g, m1, m2, e1, e2.
fn measured_labels(policy: PathPolicy, labels: [&str; 5]) -> (PathPlanner, Vec<VerifiedRelay>, u64) {
    let g = relay(RelayRoles { guard: true, middle: false, exit: false }, vec![], labels[0]);
    let m1 = relay(MIDDLE, vec![], labels[1]);
    let m2 = relay(MIDDLE, vec![], labels[2]);
    let e1 = relay(EXIT, vec![443], labels[3]);
    let e2 = relay(EXIT, vec![443], labels[4]);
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

/// With every pinned guard waiting after a failure the client still has a
/// path, through the guard that failed longest ago, and pins nothing new.
#[test]
fn when_every_guard_is_waiting_the_longest_rested_one_is_tried() {
    let mut relays = guards(2);
    relays.push(relay(EXIT, vec![443], ""));
    let now = unix_now_ms();
    let mut planner = PathPlanner::new(PathPolicy::default(), None);
    let first = planner.choose(&relays, "me", 443, now).unwrap().relays;
    planner.record_build(&first, &[], false, now);
    let second = planner.choose(&relays, "me", 443, now + 1).unwrap().relays;
    assert_ne!(second[0].peer_id(), first[0].peer_id());
    planner.record_build(&second, &[], false, now + 1);
    let third = planner.choose(&relays, "me", 443, now + 2).expect("not offline until a wait ends").relays;
    assert_eq!(third[0].peer_id(), first[0].peer_id());
    // It fails again: now the other one has rested longest.
    planner.record_build(&third, &[], false, now + 2);
    assert_eq!(planner.choose(&relays, "me", 443, now + 3).unwrap().relays[0].peer_id(), second[0].peer_id());
    assert_eq!(planner.guards().entries().len(), 2);
    // A guard no longer listed is not tried.
    assert!(planner.choose(&relays[2..], "me", 443, now + 4).is_none());
}

/// A pinned guard reached only through a libp2p circuit relay waits behind
/// one reached directly, the pinned set stays as it was, and avoided relays
/// are left out without counting as unlisted guards.
#[test]
fn directly_reached_pinned_guards_go_first() {
    let e = relay(EXIT, vec![443], "");
    let other = relay(EXIT, vec![443], "");
    let mut relays = guards(2);
    relays.extend([e.clone(), other.clone()]);
    let now = unix_now_ms();
    let mut planner = PathPlanner::new(PathPolicy::default(), None);
    let first = planner.choose(&relays, "me", 443, now).unwrap().relays[0].peer_id().to_string();
    let second = relays[..2].iter().find(|r| r.peer_id() != first).unwrap().peer_id().to_string();
    let pinned = |p: &PathPlanner| p.guards().entries().iter().map(|g| g.peer_id.clone()).collect::<Vec<_>>();
    let before = pinned(&planner);
    let mut meta = RelayMeta::default();
    meta.set_addresses(&second, ["203.0.114.10".parse().unwrap()]);
    planner.set_relay_meta(meta);
    let avoid = HashSet::from([e.peer_id().to_string(), second.clone()]);
    for _ in 0..20 {
        assert_eq!(planner.choose(&relays, "me", 443, now).unwrap().relays[0].peer_id(), second);
        // `second` is avoided as a middle or exit, not as the pinned guard.
        let path = planner.choose_avoiding(&relays, "me", 443, now, &avoid).unwrap().relays;
        assert_eq!((path[0].peer_id(), path[2].peer_id()), (second.as_str(), other.peer_id()));
    }
    assert_eq!(pinned(&planner), before, "ordering must not change the pinned set");
}

const GUARD: RelayRoles = RelayRoles { guard: true, middle: false, exit: false };

#[test]
fn a_guard_copying_the_honest_operator_label_cannot_funnel_paths() {
    // Ten honest middles and ten honest exits, all labelled "honest". The
    // attacker runs a guard labelled "honest" too, plus its own middle and
    // exit. Before the fix the copied label excluded every honest relay and
    // 200 of 200 paths behind the bad guard used the attacker's middle and exit.
    let bad_guard = relay(GUARD, vec![], "honest");
    let bad_middle = relay(MIDDLE, vec![], "evil");
    let bad_exit = relay(EXIT, vec![443], "evil");
    let mut relays = vec![bad_guard.clone(), bad_middle.clone(), bad_exit.clone()];
    for _ in 0..10 {
        relays.push(relay(MIDDLE, vec![], "honest"));
        relays.push(relay(EXIT, vec![443], "honest"));
    }
    let meta = RelayMeta::default();
    let mut funnelled = 0;
    let mut honest_hops = 0;
    for _ in 0..200 {
        let p = pick_with_guard(&relays, "me", 443, &bad_guard, &meta).unwrap();
        if p[1].peer_id() == bad_middle.peer_id() && p[2].peer_id() == bad_exit.peer_id() {
            funnelled += 1;
        }
        honest_hops += [&p[1], &p[2]].iter().filter(|r| r.operator() == "honest").count();
    }
    // Uniform over 11 middles and 11 exits: about 2 of 200 use both.
    assert!(funnelled < 30, "{funnelled} of 200 paths used the attacker's middle and exit");
    assert!(honest_hops > 200, "honest relays are used: {honest_hops} honest hops");

    // A one-sided family claim does not exclude anyone either: the attacker
    // guard declaring every honest relay as its family changes nothing.
    let mut meta = RelayMeta::default();
    meta.declare_family(bad_guard.peer_id(), relays.iter().skip(3).map(|r| r.peer_id().to_string()));
    let mut funnelled = 0;
    for _ in 0..200 {
        let p = pick_with_guard(&relays, "me", 443, &bad_guard, &meta).unwrap();
        if p[1].peer_id() == bad_middle.peer_id() && p[2].peer_id() == bad_exit.peer_id() {
            funnelled += 1;
        }
    }
    assert!(funnelled < 30, "{funnelled} of 200 paths funnelled by a one-sided family claim");
}

#[test]
fn a_mutual_family_never_shares_a_path() {
    // One honest operator runs a guard, a middle and an exit and declares
    // them as one family from every side. Another middle and exit exist.
    let g = relay(GUARD, vec![], "");
    let fm = relay(MIDDLE, vec![], "");
    let fe = relay(EXIT, vec![443], "");
    let m = relay(MIDDLE, vec![], "");
    let e = relay(EXIT, vec![443], "");
    let relays = vec![g.clone(), fm.clone(), fe.clone(), m.clone(), e.clone()];
    let family = [&g, &fm, &fe];
    let mut meta = RelayMeta::default();
    for r in family {
        meta.declare_family(r.peer_id(), family.iter().map(|x| x.peer_id().to_string()));
    }
    assert!(meta.same_family(g.peer_id(), fm.peer_id()));
    for _ in 0..100 {
        let p = pick_with_guard(&relays, "me", 443, &g, &meta).unwrap();
        assert_eq!(p[1].peer_id(), m.peer_id());
        assert_eq!(p[2].peer_id(), e.peer_id());
    }
    // With only family members to choose from there is no path: fail closed.
    let only_family = vec![g.clone(), fm.clone(), fe.clone()];
    assert!(pick_with_guard(&only_family, "me", 443, &g, &meta).is_none());
    // The same family, fed from directory records, applies to ranked paths.
    let policy = PathPolicy { explore_percent: 0, slack_percent: 100, ..PathPolicy::default() };
    let (mut planner, r, now) = measured(policy);
    let mut meta = RelayMeta::default();
    meta.declare_family(r[0].peer_id(), [r[1].peer_id().to_string()]);
    meta.declare_family(r[1].peer_id(), [r[0].peer_id().to_string()]);
    planner.set_relay_meta(meta);
    for _ in 0..100 {
        let p = planner.choose(&r, "me", 443, now).unwrap();
        assert_eq!(p.how, Choice::Ranked);
        assert_eq!(p.relays[1].peer_id(), r[2].peer_id(), "m1 is the guard's family");
    }
}

#[test]
fn a_copied_label_does_not_change_the_ranking() {
    // Guard, the fastest middle and the fastest exit all carry one label:
    // the fastest path is still chosen, the label is display only.
    let policy = PathPolicy { explore_percent: 0, slack_percent: 0, ..PathPolicy::default() };
    let (mut planner, r, now) = measured_labels(policy, ["x", "x", "c", "x", "e"]);
    for _ in 0..20 {
        let p = planner.choose(&r, "me", 443, now).unwrap();
        assert_eq!(p.how, Choice::Ranked);
        let ids: Vec<&str> = p.relays.iter().map(|x| x.peer_id()).collect();
        assert_eq!(ids, [r[0].peer_id(), r[1].peer_id(), r[3].peer_id()]);
    }
}

#[test]
fn relays_in_one_known_network_never_share_a_path() {
    let g = relay(GUARD, vec![], "");
    let near = relay(MIDDLE, vec![], "");
    let far = relay(MIDDLE, vec![], "");
    let e = relay(EXIT, vec![443], "");
    let relays = vec![g.clone(), near.clone(), far.clone(), e.clone()];
    let mut meta = RelayMeta::default();
    meta.set_addresses(g.peer_id(), ["203.0.114.10".parse().unwrap()]);
    meta.set_addresses(near.peer_id(), ["203.0.200.7".parse().unwrap()]); // same /16
    meta.set_addresses(far.peer_id(), ["198.100.1.1".parse().unwrap()]);
    meta.set_addresses(e.peer_id(), ["2a01:4f8:1::1".parse().unwrap()]);
    assert!(meta.same_network(g.peer_id(), near.peer_id()));
    for _ in 0..50 {
        let p = pick_with_guard(&relays, "me", 443, &g, &meta).unwrap();
        assert_eq!(p[1].peer_id(), far.peer_id());
    }
    // IPv6 compares /32s; IPv4-mapped IPv6 compares as IPv4.
    assert_eq!(net_block("2a01:4f8:1::1".parse().unwrap()), net_block("2a01:4f8:ffff::2".parse().unwrap()));
    assert_ne!(net_block("2a01:4f8::1".parse().unwrap()), net_block("2a01:4f9::1".parse().unwrap()));
    assert_eq!(net_block("::ffff:203.0.114.1".parse().unwrap()), net_block("203.0.1.1".parse().unwrap()));
    // Private and loopback addresses say nothing about the operator: ignored.
    assert_eq!(net_block("10.1.2.3".parse().unwrap()), None);
    assert_eq!(net_block("127.0.0.1".parse().unwrap()), None);
    let mut lan = RelayMeta::default();
    lan.set_addresses("a", ["192.168.1.2".parse().unwrap()]);
    lan.set_addresses("b", ["192.168.1.3".parse().unwrap()]);
    assert!(lan.separate("a", "b"));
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

// ---------------------------------------------------------------------------
// Backoff for a middle or exit that just failed (issue #386)
// ---------------------------------------------------------------------------

/// One guard, `middles` middles and `exits` exits for port 443, each relay
/// with one role, and a planner that picks uniformly.
fn backoff_world(middles: usize, exits: usize) -> (PathPlanner, VerifiedRelay, Vec<VerifiedRelay>, Vec<VerifiedRelay>) {
    let g = relay(GUARD, vec![], "");
    let m: Vec<VerifiedRelay> = (0..middles).map(|_| relay(MIDDLE, vec![], "")).collect();
    let e: Vec<VerifiedRelay> = (0..exits).map(|_| relay(EXIT, vec![443], "")).collect();
    let planner = PathPlanner::new(PathPolicy { ranking: false, ..PathPolicy::default() }, None);
    (planner, g, m, e)
}

fn all(g: &VerifiedRelay, m: &[VerifiedRelay], e: &[VerifiedRelay]) -> Vec<VerifiedRelay> {
    std::iter::once(g.clone()).chain(m.iter().cloned()).chain(e.iter().cloned()).collect()
}

/// The middles and exits chosen over `n` choices.
fn chosen(planner: &mut PathPlanner, relays: &[VerifiedRelay], now: u64, n: usize) -> (HashSet<String>, HashSet<String>) {
    let (mut middles, mut exits) = (HashSet::new(), HashSet::new());
    for _ in 0..n {
        let p = planner.choose(relays, "me", 443, now).expect("a path exists");
        middles.insert(p.relays[1].peer_id().to_string());
        exits.insert(p.relays[2].peer_id().to_string());
    }
    (middles, exits)
}

const RETRY: u64 = HOP_RETRY_AFTER.as_millis() as u64;

#[test]
fn an_exit_that_did_not_answer_is_skipped_until_the_retry_window_ends() {
    let (mut planner, g, m, e) = backoff_world(4, 2);
    let relays = all(&g, &m, &e);
    let (_, exits) = chosen(&mut planner, &relays, T0, 200);
    assert_eq!(exits.len(), 2, "both exits are used before anything failed");

    // The extend to e[0] through m[0] never answered.
    planner.record_build(&[g.clone(), m[0].clone(), e[0].clone()], &[d(10), d(20)], false, T0);
    assert_eq!(planner.status(T0).hops_backed_off, 2, "the exit and the middle that reported it");
    let (middles, exits) = chosen(&mut planner, &relays, T0 + 1, 300);
    assert!(!exits.contains(e[0].peer_id()), "the next builds walked into the exit that just failed");
    assert!(!middles.contains(m[0].peer_id()), "the middle that reported the failure sits out too");
    assert_eq!(middles.len(), 3, "every other middle is still used");

    // Still in force just before the window ends, over once it has.
    let (_, exits) = chosen(&mut planner, &relays, T0 + RETRY - 1, 200);
    assert!(!exits.contains(e[0].peer_id()));
    let (middles, exits) = chosen(&mut planner, &relays, T0 + RETRY, 400);
    assert!(exits.contains(e[0].peer_id()), "the exit is tried again after the window");
    assert!(middles.contains(m[0].peer_id()));
    assert_eq!(planner.status(T0 + RETRY).hops_backed_off, 0);
}

#[test]
fn a_middle_that_did_not_answer_is_skipped_and_the_guard_is_not_blamed() {
    let (mut planner, g, m, e) = backoff_world(4, 2);
    let relays = all(&g, &m, &e);
    planner.record_build(&[g.clone(), m[1].clone(), e[0].clone()], &[d(10)], false, T0);
    assert_eq!(planner.status(T0).hops_backed_off, 1, "only the middle: the exit was never asked");
    let (middles, exits) = chosen(&mut planner, &relays, T0 + 1, 300);
    assert!(!middles.contains(m[1].peer_id()));
    assert_eq!((middles.len(), exits.len()), (3, 2));
    // The guard answered its Create, so it stays usable and pinned.
    let status = planner.status(T0 + 1);
    assert!(status.guards.iter().all(|s| s.usable), "{status:?}");
    assert_eq!(planner.choose(&relays, "me", 443, T0 + 1).unwrap().relays[0].peer_id(), g.peer_id());
}

/// The steering bound. A guard (or middle) that fails extends toward honest
/// relays can make them look dead; at most half of the candidates for a role
/// are ever left out, the latest failures first.
#[test]
fn failures_never_leave_out_more_than_half_of_the_exits_or_middles() {
    let (mut planner, g, m, e) = backoff_world(5, 4);
    let relays = all(&g, &m, &e);
    // Every exit and every middle fails in turn, one millisecond apart.
    for (i, exit) in e.iter().enumerate() {
        planner.record_build(&[g.clone(), m[i].clone(), exit.clone()], &[d(10), d(20)], false, T0 + i as u64);
    }
    planner.record_build(&[g.clone(), m[4].clone(), e[0].clone()], &[d(10)], false, T0 + 10);
    let (middles, exits) = chosen(&mut planner, &relays, T0 + 11, 600);
    assert_eq!(exits.len(), 2, "half of four exits stay selectable: {exits:?}");
    assert!(exits.contains(e[0].peer_id()) && exits.contains(e[1].peer_id()), "the oldest failures are the ones forgiven");
    assert_eq!(middles.len(), 3, "five middles: at most two left out: {middles:?}");
    assert!(!middles.contains(m[4].peer_id()), "the latest failure is honoured first");
}

#[test]
fn a_backoff_never_removes_the_only_candidate_or_the_only_path() {
    // One exit, one middle: the failure is recorded and the same path is
    // still offered, since refusing would help nobody.
    let (mut planner, g, m, e) = backoff_world(1, 1);
    let relays = all(&g, &m, &e);
    planner.record_build(&[g.clone(), m[0].clone(), e[0].clone()], &[d(10), d(20)], false, T0);
    let p = planner.choose(&relays, "me", 443, T0 + 1).expect("the only path is still offered");
    assert_eq!(p.relays[2].peer_id(), e[0].peer_id());

    // Two exits, but the one not in backoff shares a family with the only
    // middle: leaving the failed exit out would leave no path, so it is
    // used after all. The separation rule itself is never relaxed.
    let (mut planner, g, m, e) = backoff_world(1, 2);
    let relays = all(&g, &m, &e);
    let mut meta = RelayMeta::default();
    meta.declare_family(m[0].peer_id(), [e[1].peer_id().to_string()]);
    meta.declare_family(e[1].peer_id(), [m[0].peer_id().to_string()]);
    planner.set_relay_meta(meta);
    planner.record_build(&[g.clone(), m[0].clone(), e[0].clone()], &[d(10), d(20)], false, T0);
    for _ in 0..50 {
        let p = planner.choose(&relays, "me", 443, T0 + 1).expect("a path exists");
        assert_eq!(p.relays[2].peer_id(), e[0].peer_id(), "the family member was put on the path");
    }
    // No exit for the port at all: still no path, whatever is in backoff.
    assert!(planner.choose(&relays, "me", 80, T0 + 1).is_none());
}

/// A failure seen through one guard says nothing about paths through
/// another: a hostile guard cannot spoil a relay for the client's other
/// guards.
#[test]
fn a_failure_seen_through_one_guard_does_not_exclude_the_relay_behind_another() {
    let g1 = relay(GUARD, vec![], "");
    let g2 = relay(GUARD, vec![], "");
    let m: Vec<VerifiedRelay> = (0..3).map(|_| relay(MIDDLE, vec![], "")).collect();
    let e: Vec<VerifiedRelay> = (0..2).map(|_| relay(EXIT, vec![443], "")).collect();
    let mut relays = vec![g1, g2];
    relays.extend(m.iter().cloned());
    relays.extend(e.iter().cloned());
    let mut planner = PathPlanner::new(PathPolicy { ranking: false, ..PathPolicy::default() }, None);
    let first = planner.choose(&relays, "me", 443, T0).unwrap().relays[0].clone();
    planner.record_build(&[first.clone(), m[0].clone(), e[0].clone()], &[d(10), d(20)], false, T0);
    let (_, exits) = chosen(&mut planner, &relays, T0 + 1, 200);
    assert!(!exits.contains(e[0].peer_id()), "skipped behind the guard that saw the failure");

    // That guard stops answering: circuits move to the other pinned guard.
    planner.record_build(&[first.clone(), m[1].clone(), e[1].clone()], &[], false, T0 + 2);
    let mut exits = HashSet::new();
    for _ in 0..200 {
        let p = planner.choose(&relays, "me", 443, T0 + 3).unwrap();
        assert_ne!(p.relays[0].peer_id(), first.peer_id());
        exits.insert(p.relays[2].peer_id().to_string());
    }
    assert!(exits.contains(e[0].peer_id()), "the other guard's circuits were steered by the first guard's failures");
}

#[test]
fn a_completed_build_clears_the_backoff_and_the_table_stays_bounded() {
    let (mut planner, g, m, e) = backoff_world(4, 2);
    let relays = all(&g, &m, &e);
    planner.record_build(&[g.clone(), m[0].clone(), e[0].clone()], &[d(10), d(20)], false, T0);
    assert_eq!(planner.status(T0).hops_backed_off, 2);
    planner.record_build(&[g.clone(), m[0].clone(), e[0].clone()], &[d(10), d(20), d(30)], true, T0 + 1);
    assert_eq!(planner.status(T0 + 1).hops_backed_off, 0);
    let (_, exits) = chosen(&mut planner, &relays, T0 + 2, 200);
    assert!(exits.contains(e[0].peer_id()));

    // More failing relays than the table holds: the oldest are forgotten.
    let many: Vec<VerifiedRelay> = (0..MAX_HOP_BACKOFFS + 20).map(|_| relay(MIDDLE, vec![], "")).collect();
    for (i, relay) in many.iter().enumerate() {
        planner.record_build(&[g.clone(), relay.clone(), e[0].clone()], &[d(10)], false, T0 + 10 + i as u64);
    }
    let now = T0 + 10 + many.len() as u64;
    assert_eq!(planner.status(now).hops_backed_off, MAX_HOP_BACKOFFS);
    assert!(planner.backoff().behind(g.peer_id(), now).contains(&many.last().unwrap().peer_id()));
    assert!(!planner.backoff().behind(g.peer_id(), now).contains(&many[0].peer_id()));
}

/// The ranked choice leaves out a relay in backoff as well, whatever its
/// measurements say.
#[test]
fn the_ranked_choice_skips_a_relay_in_backoff() {
    let policy = PathPolicy { explore_percent: 0, slack_percent: 0, ..PathPolicy::default() };
    let (mut planner, r, now) = measured(policy);
    // g -> m1 -> e1 is the fastest path. One failed extend to e1 does not
    // outweigh its good history in the ranking; the backoff still applies.
    planner.record_build(&[r[0].clone(), r[1].clone(), r[3].clone()], &[d(10), d(20)], false, now);
    for _ in 0..50 {
        let p = planner.choose(&r, "me", 443, now + 1).unwrap();
        assert_ne!(p.relays[2].peer_id(), r[3].peer_id(), "the exit that just failed was chosen");
    }
}

#[test]
fn the_liveness_and_backoff_windows_are_short_and_fit_the_directory_rule() {
    // Between two and three default advertise intervals (60 s each), and
    // below the five minutes after which the directory forgets a relay.
    assert!(RELAY_QUIET_AFTER >= Duration::from_secs(120) && RELAY_QUIET_AFTER <= Duration::from_secs(180));
    assert!(RELAY_QUIET_AFTER < Duration::from_secs(300));
    assert!(HOP_RETRY_AFTER <= RELAY_QUIET_AFTER, "a backoff does not outlast the liveness window");
    assert!(MAX_HOP_BACKOFFS <= 256);
}
