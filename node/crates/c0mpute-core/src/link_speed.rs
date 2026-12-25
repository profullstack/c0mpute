//! How fast this node downloads, measured from the transfers it makes anyway
//! (model pulls, hosted-site chunks). No probe traffic is ever sent.
//!
//! Every received piece is counted, from every transfer at once, in windows of
//! [`WINDOW`]. A window with too little in it (the link was idle, or the other
//! side was slow) says nothing about the link and is dropped. What is reported
//! is the best window of the last day: a link is at least as fast as the
//! fastest it was seen to go, so the figure is a floor and not a guess.

use std::collections::VecDeque;
use std::sync::Mutex;
use std::time::{Duration, Instant};

const WINDOW: Duration = Duration::from_secs(5);
/// A window that took longer than this to close had a pause in it.
const WINDOW_MAX: Duration = Duration::from_secs(10);
/// Fewer bytes than this in a window measure nothing.
const MIN_BYTES: u64 = 4 * 1024 * 1024;
const KEEP: Duration = Duration::from_secs(24 * 60 * 60);
const MAX_SAMPLES: usize = 256;

#[derive(Default)]
struct Meter {
    /// The open window: when it began and the bytes in it.
    open: Option<(Instant, u64)>,
    /// Closed windows: when, bytes per second.
    samples: VecDeque<(Instant, u64)>,
}

impl Meter {
    fn record(&mut self, bytes: u64, now: Instant) {
        let Some((start, sum)) = self.open else {
            // The first piece opens the window; how long it took is unknown,
            // so its bytes are not counted.
            self.open = Some((now, 0));
            return;
        };
        let took = now.duration_since(start);
        if took > WINDOW_MAX {
            self.open = Some((now, 0));
            return;
        }
        let sum = sum.saturating_add(bytes);
        if took < WINDOW {
            self.open = Some((start, sum));
            return;
        }
        if sum >= MIN_BYTES {
            if self.samples.len() == MAX_SAMPLES {
                // Make room by dropping the slowest: the best one is what counts.
                if let Some(i) = (0..self.samples.len()).min_by_key(|&i| self.samples[i].1) {
                    self.samples.remove(i);
                }
            }
            self.samples.push_back((now, (sum as f64 / took.as_secs_f64()) as u64));
        }
        self.open = Some((now, 0));
    }

    fn best(&self, now: Instant) -> Option<u64> {
        self.samples.iter().filter(|(at, _)| now.duration_since(*at) < KEEP).map(|(_, r)| *r).max()
    }
}

/// What the link does now: the rate of the downloads this node itself pulls
/// (model weights from a CDN), slow ones included. [`Meter`] leaves slow
/// windows out, so the slowest links reported nothing at all and were taken
/// for ordinary ones (2026-12-25).
#[derive(Default)]
struct Live {
    /// The open window: when it began, its bytes, the last piece.
    open: Option<(Instant, u64, Instant)>,
    samples: VecDeque<(Instant, u64)>,
}

const LIVE_KEEP: Duration = Duration::from_secs(60 * 60);
const LIVE_SAMPLES: usize = 12;

impl Live {
    fn record(&mut self, bytes: u64, now: Instant) {
        // A pause means no download was running, which says nothing of the link.
        let (start, sum) = match self.open {
            Some((start, sum, last)) if now.duration_since(last) <= WINDOW_MAX => (start, sum + bytes),
            _ => {
                self.open = Some((now, 0, now));
                return;
            }
        };
        let took = now.duration_since(start);
        if took < WINDOW {
            self.open = Some((start, sum, now));
            return;
        }
        if self.samples.len() == LIVE_SAMPLES {
            self.samples.pop_front();
        }
        self.samples.push_back((now, (sum as f64 / took.as_secs_f64()) as u64));
        self.open = Some((now, 0, now));
    }

    /// The median of the last minutes of downloading, within the hour.
    fn rate(&self, now: Instant) -> Option<u64> {
        let mut v: Vec<u64> = self.samples.iter().filter(|(at, _)| now.duration_since(*at) < LIVE_KEEP).map(|(_, r)| *r).collect();
        v.sort_unstable();
        v.get(v.len() / 2).copied()
    }
}

static LIVE: Mutex<Live> = Mutex::new(Live { open: None, samples: VecDeque::new() });

/// `bytes` of a download this node is pulling as fast as it can.
pub fn pulled(bytes: usize) {
    received(bytes);
    if let Ok(mut m) = LIVE.lock() {
        m.record(bytes as u64, Instant::now());
    }
}

/// Bytes per second this node downloads at now: measured in the last hour,
/// else the best of the last day. `None`: never measured.
pub fn live_bytes_per_s() -> Option<u64> {
    LIVE.lock().ok().and_then(|m| m.rate(Instant::now())).or_else(down_bytes_per_s)
}

static DOWN: Mutex<Meter> = Mutex::new(Meter { open: None, samples: VecDeque::new() });

/// `bytes` just arrived from the network.
pub fn received(bytes: usize) {
    if let Ok(mut m) = DOWN.lock() {
        m.record(bytes as u64, Instant::now());
    }
}

/// The fastest this node was seen downloading in the last day, bytes per
/// second. `None` until a transfer was big enough to measure.
pub fn down_bytes_per_s() -> Option<u64> {
    DOWN.lock().ok().and_then(|m| m.best(Instant::now()))
}

#[cfg(test)]
mod tests {
    use super::*;

    const MIB: u64 = 1024 * 1024;

    #[test]
    fn a_steady_transfer_is_measured_and_the_best_window_wins() {
        let t0 = Instant::now();
        let mut m = Meter::default();
        // 2 MiB every second, then 10 MiB every second.
        for s in 0..=10u64 {
            m.record(2 * MIB, t0 + Duration::from_secs(s));
        }
        assert_eq!(m.best(t0 + Duration::from_secs(10)), Some(2 * MIB));
        for s in 11..=20u64 {
            m.record(10 * MIB, t0 + Duration::from_secs(s));
        }
        assert_eq!(m.best(t0 + Duration::from_secs(20)), Some(10 * MIB));
    }

    #[test]
    fn the_live_rate_counts_slow_downloads_and_follows_the_link() {
        let t0 = Instant::now();
        let at = |s: u64| t0 + Duration::from_secs(s);
        let mut m = Live::default();
        assert_eq!(m.rate(t0), None);
        // 100 KB every second: a slow link says so.
        for s in 0..=30u64 {
            m.record(100_000, at(s));
        }
        assert_eq!(m.rate(at(30)), Some(100_000));
        // It got faster: the last windows win over the old ones.
        for s in 31..=120u64 {
            m.record(5_000_000, at(s));
        }
        assert_eq!(m.rate(at(120)), Some(5_000_000));
        // Idle for ten minutes, then one piece: the gap is not a slow link.
        m.record(1, at(720));
        assert_eq!(m.rate(at(720)), Some(5_000_000));
        // An hour on, it is no longer news.
        assert_eq!(m.rate(at(120 + 3600)), None);
    }

    #[test]
    fn small_or_paused_transfers_measure_nothing() {
        let t0 = Instant::now();
        let mut m = Meter::default();
        for s in 0..=20u64 {
            m.record(1024, t0 + Duration::from_secs(s));
        }
        assert_eq!(m.best(t0 + Duration::from_secs(20)), None);
        // One big piece a minute: the pauses are not a slow link.
        for k in 1..6u64 {
            m.record(50 * MIB, t0 + Duration::from_secs(60 * k));
        }
        assert_eq!(m.best(t0 + Duration::from_secs(400)), None);
    }

    #[test]
    fn samples_age_out_and_are_bounded() {
        let t0 = Instant::now();
        let mut m = Meter::default();
        for s in 0..=(5 * (MAX_SAMPLES as u64 + 20)) {
            m.record(2 * MIB, t0 + Duration::from_secs(s));
        }
        assert_eq!(m.samples.len(), MAX_SAMPLES);
        assert_eq!(m.best(t0 + KEEP + Duration::from_secs(3 * 60 * 60)), None);
    }
}
