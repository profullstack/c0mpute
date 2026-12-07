//! Getting back onto the network after losing it.
//!
//! A node that loses every connection to the bootstrap seeds (a network
//! operator kicked it, a seed restarted, the line dropped) redials them on
//! its own, with exponential backoff plus jitter: 1 s, doubling per attempt,
//! capped at 5 minutes. At the cap it keeps retrying at the capped interval
//! for as long as the process runs; it never gives up. The schedule starts
//! over once a seed connection has held for [`STABLE_AFTER`].
//!
//! A node whose seeds are all unreachable at start-up still starts, and this
//! same loop keeps trying.
//!
//! A banned node is refused on every attempt, so it rides the backoff up to
//! the cap and stays there: one line per attempt at most every 5 minutes,
//! never a spin.
//!
//! Each successful reconnect after a loss bumps
//! [`crate::Libp2pNetwork::reconnects`], which the worker watches to
//! re-register (capability ad, DM key) without a restart.

use std::time::Duration;

/// First wait after losing the seeds.
pub const START: Duration = Duration::from_secs(1);
/// Longest wait between attempts. Retries continue at this interval forever.
pub const CAP: Duration = Duration::from_secs(5 * 60);
/// A seed connection that has held this long resets the schedule.
pub const STABLE_AFTER: Duration = Duration::from_secs(60);

/// Exponential backoff with "equal jitter": attempt `n` (from 0) waits a
/// random time in `[base/2, base]` where `base = min(START * 2^n, CAP)`, so
/// waits grow, never pass the cap, and nodes kicked together do not all
/// redial in the same second.
#[derive(Clone, Debug)]
pub struct Backoff {
    start: Duration,
    cap: Duration,
    attempt: u32,
}

impl Default for Backoff {
    fn default() -> Self {
        Self::new(START, CAP)
    }
}

impl Backoff {
    pub fn new(start: Duration, cap: Duration) -> Self {
        Self { start, cap: cap.max(start), attempt: 0 }
    }

    /// The un-jittered wait for the next attempt.
    pub fn base(&self) -> Duration {
        let factor = 1u32.checked_shl(self.attempt.min(31)).unwrap_or(u32::MAX);
        self.start.saturating_mul(factor).min(self.cap)
    }

    /// The wait before the next attempt, given `unit` in `[0, 1)` (a random
    /// draw; tests pass fixed values). Advances the schedule.
    pub fn next_delay_with(&mut self, unit: f64) -> Duration {
        let base = self.base();
        let u = if unit.is_finite() { unit.clamp(0.0, 1.0) } else { 0.0 };
        let half = base / 2;
        let d = half + Duration::from_secs_f64((base - half).as_secs_f64() * u);
        // Stop counting once at the cap (keeps the shift bounded forever).
        if self.base() < self.cap {
            self.attempt = self.attempt.saturating_add(1);
        }
        d.min(self.cap)
    }

    /// [`Self::next_delay_with`] with a random draw.
    pub fn next_delay(&mut self) -> Duration {
        self.next_delay_with(rand::random::<f64>())
    }

    /// Attempts made since the last reset.
    pub fn attempt(&self) -> u32 {
        self.attempt
    }

    /// Back to the first step (after a stable connection).
    pub fn reset(&mut self) {
        self.attempt = 0;
    }
}

/// How long an attempt's dials get to land before the attempt is judged.
/// Also spaces attempts out, so the first few retries (1 s, 2 s, 4 s) never
/// pile up into a burst of connection attempts on one seed host.
pub const DIAL_SETTLE: Duration = Duration::from_secs(5);
/// The start-up dials get this long before the loop calls the seeds lost.
pub const STARTUP_GRACE: Duration = Duration::from_secs(10);

/// One bootstrap seed: its peer id (when its addresses name one) and its
/// addresses. Each reconnect attempt dials one of them, in turn.
#[derive(Clone, Debug)]
pub struct SeedGroup {
    pub peer: Option<libp2p::PeerId>,
    pub addrs: Vec<libp2p::Multiaddr>,
}

impl SeedGroup {
    /// The address attempt `round` dials (rotating through them).
    pub fn pick(&self, round: usize) -> Option<&libp2p::Multiaddr> {
        if self.addrs.is_empty() { None } else { self.addrs.get(round % self.addrs.len()) }
    }
}

/// Group bootstrap addresses by the seed they name, leaving out our own.
/// Addresses without a `/p2p/` id are each their own group.
pub fn seed_groups(addrs: &[libp2p::Multiaddr], me: libp2p::PeerId) -> Vec<SeedGroup> {
    let mut out: Vec<SeedGroup> = Vec::new();
    for a in addrs {
        let peer = match a.iter().last() {
            Some(libp2p::multiaddr::Protocol::P2p(p)) => Some(p),
            _ => None,
        };
        if peer == Some(me) {
            continue;
        }
        match out.iter_mut().find(|g| peer.is_some() && g.peer == peer) {
            Some(g) => {
                if !g.addrs.contains(a) {
                    g.addrs.push(a.clone());
                }
            }
            None => out.push(SeedGroup { peer, addrs: vec![a.clone()] }),
        }
    }
    out
}

/// Does a network-operator ban entry match peer id `peer` (base58)? An
/// entry is a full peer id (exact) or the 8-character id c0mpute.com/nodes
/// shows (the peer id's last 8 characters). Anything shorter than 8
/// characters matches nothing, so a typo cannot ban half the network.
pub fn ban_matches(entry: &str, peer: &str) -> bool {
    let e = entry.trim();
    if e.len() < 8 {
        return false;
    }
    if e.len() == 8 { peer.ends_with(e) } else { peer == e }
}

/// The start times of the first `n` reconnect attempts after a loss at time
/// zero, for jitter draw `unit` (every draw the same). Each attempt sleeps
/// its backoff, dials, then waits up to [`DIAL_SETTLE`] (the worst case for
/// a seed host is a refused dial that settles fast, so `settle` is what the
/// caller assumes it took).
pub fn attempt_times(n: usize, unit: f64, settle: Duration) -> Vec<Duration> {
    let mut b = Backoff::default();
    let mut t = Duration::ZERO;
    let mut out = Vec::with_capacity(n);
    for _ in 0..n {
        t += b.next_delay_with(unit);
        out.push(t);
        t += settle;
    }
    out
}

/// A human wait: "1s", "45s", "5m".
pub fn human(d: Duration) -> String {
    let s = d.as_secs().max(1);
    if s < 120 { format!("{s}s") } else { format!("{}m", s / 60) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn doubles_from_one_second_up_to_the_cap() {
        let mut b = Backoff::default();
        let bases: Vec<u64> = (0..12)
            .map(|_| {
                let base = b.base().as_secs();
                b.next_delay_with(1.0);
                base
            })
            .collect();
        assert_eq!(bases, vec![1, 2, 4, 8, 16, 32, 64, 128, 256, 300, 300, 300]);
    }

    #[test]
    fn at_the_cap_it_keeps_retrying_at_the_cap_forever() {
        let mut b = Backoff::default();
        for _ in 0..10_000 {
            b.next_delay_with(0.5);
        }
        assert_eq!(b.base(), CAP);
        let d = b.next_delay_with(1.0);
        assert_eq!(d, CAP);
        let d = b.next_delay_with(0.0);
        assert_eq!(d, CAP / 2);
    }

    #[test]
    fn jitter_stays_within_half_base_and_base() {
        for unit in [0.0, 0.1, 0.25, 0.5, 0.75, 0.999, 1.0, -3.0, 7.0, f64::NAN] {
            let mut b = Backoff::default();
            for _ in 0..20 {
                let base = b.base();
                let d = b.next_delay_with(unit);
                assert!(d >= base / 2, "{d:?} < {base:?}/2 (unit {unit})");
                assert!(d <= base, "{d:?} > {base:?} (unit {unit})");
                assert!(d <= CAP);
            }
        }
        // Random draws too.
        let mut b = Backoff::default();
        for _ in 0..200 {
            let base = b.base();
            let d = b.next_delay();
            assert!(d >= base / 2 && d <= base);
        }
    }

    #[test]
    fn reset_starts_over() {
        let mut b = Backoff::default();
        for _ in 0..6 {
            b.next_delay_with(1.0);
        }
        assert_eq!(b.base(), Duration::from_secs(64));
        b.reset();
        assert_eq!(b.attempt(), 0);
        assert_eq!(b.next_delay_with(1.0), START);
        assert_eq!(b.next_delay_with(1.0), Duration::from_secs(2));
    }

    /// ThreatCrush (our IDS on the seed hosts) bans an IP at 50 half-open
    /// connections in 10 s. A reconnecting node must stay far below that per
    /// seed host: one dial per seed per attempt, attempts spaced by backoff
    /// plus the settle wait. Worst case: the smallest jitter draw, and the
    /// settle wait cut short (the dial landed, then the seed dropped it at
    /// once, as it does for a banned node), plus the start-up dial to every
    /// address of the seed (at most 4).
    #[test]
    fn worst_case_dial_burst_per_seed_stays_far_below_the_ids_limit() {
        const START_UP_DIALS: usize = 4;
        for settle in [Duration::ZERO, Duration::from_millis(500), DIAL_SETTLE] {
            let times = attempt_times(200, 0.0, settle);
            let window = Duration::from_secs(10);
            let mut worst = 0;
            for (i, t0) in times.iter().enumerate() {
                let n = times[i..].iter().take_while(|t| **t < *t0 + window).count();
                worst = worst.max(n);
            }
            // The start-up dials happen at t=0, then STARTUP_GRACE passes.
            let first_window = times.iter().filter(|t| **t + STARTUP_GRACE < window).count() + START_UP_DIALS;
            worst = worst.max(first_window);
            assert!(worst < 10, "{worst} dials per seed in 10 s (settle {settle:?})");
        }
    }

    #[test]
    fn seeds_group_by_peer_and_skip_ourselves() {
        let me = libp2p::PeerId::random();
        let a = libp2p::PeerId::random();
        let addrs: Vec<libp2p::Multiaddr> = vec![
            format!("/ip4/1.2.3.4/tcp/4001/p2p/{a}").parse().unwrap(),
            format!("/ip6/::1/tcp/4001/p2p/{a}").parse().unwrap(),
            format!("/ip4/5.6.7.8/tcp/4001/p2p/{me}").parse().unwrap(),
            "/ip4/9.9.9.9/tcp/4001".parse().unwrap(),
        ];
        let g = seed_groups(&addrs, me);
        assert_eq!(g.len(), 2);
        assert_eq!(g[0].peer, Some(a));
        assert_eq!(g[0].addrs.len(), 2);
        assert_eq!(g[0].pick(0), Some(&addrs[0]));
        assert_eq!(g[0].pick(1), Some(&addrs[1]));
        assert_eq!(g[0].pick(2), Some(&addrs[0]));
        assert_eq!(g[1].peer, None);
    }

    #[test]
    fn ban_entries_match_full_ids_and_board_ids_only() {
        let id = "12D3KooWAbCdEfGhJkLmNoPqRsTuVwXyZ123456789abcdCeu2zLno";
        assert!(ban_matches("Ceu2zLno", id));
        assert!(ban_matches(id, id));
        assert!(ban_matches(" Ceu2zLno ", id));
        assert!(!ban_matches("ceu2zlno", id), "base58 is case sensitive");
        assert!(!ban_matches("zLno", id), "short entries match nothing");
        assert!(!ban_matches("", id));
        assert!(!ban_matches("12D3KooWAbCd", id), "a prefix is not a ban");
    }

    #[test]
    fn human_waits() {
        assert_eq!(human(Duration::from_millis(300)), "1s");
        assert_eq!(human(Duration::from_secs(45)), "45s");
        assert_eq!(human(Duration::from_secs(300)), "5m");
    }
}
