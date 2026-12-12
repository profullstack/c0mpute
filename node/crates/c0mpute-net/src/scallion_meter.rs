//! Byte metering for the Scallion SOCKS5 client: what was carried, over which
//! circuit path, and how much the account may still carry.
//!
//! The client is billed by bandwidth (a free allowance a month, then per GB
//! from the account's balance; c0mpute.com `/api/v1/scallion/usage`). This
//! module only counts and gates: it adds every byte a stream moves to its
//! circuit path, takes the counted bytes out as a report, and refuses new
//! streams (and ends open ones) once the budget the server granted is spent.
//!
//! The budget is the server's last grant minus what was carried since. While
//! the server cannot be reached the client keeps spending what it was
//! granted and no more, so an outage never becomes free bandwidth and never
//! cuts off someone who still has allowance.

use std::collections::HashMap;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};

/// One circuit path (peer ids, guard first) and the bytes it carried.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PathBytes {
    pub path: Vec<String>,
    pub bytes: u64,
}

/// A report taken out of the meter and not yet acknowledged by the server.
/// Resent with the same id until it is, so a lost answer never counts twice.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PendingReport {
    pub id: String,
    pub circuits: Vec<PathBytes>,
}

impl PendingReport {
    pub fn bytes(&self) -> u64 {
        self.circuits.iter().map(|c| c.bytes).sum()
    }
}

#[derive(Debug)]
pub struct Meter {
    counted: Mutex<HashMap<Vec<String>, u64>>,
    pending: Mutex<Option<PendingReport>>,
    /// Bytes left to carry; may go below zero by what open streams moved
    /// before they noticed. Ignored when unlimited.
    budget: AtomicI64,
    unlimited: AtomicBool,
    /// Bytes counted and not yet in a report.
    unreported: AtomicU64,
    total: AtomicU64,
    id_prefix: String,
    next_id: AtomicU64,
}

impl Meter {
    /// A meter with no budget: nothing is carried until the server grants some.
    pub fn new(id_prefix: impl Into<String>) -> Self {
        Self {
            counted: Mutex::new(HashMap::new()),
            pending: Mutex::new(None),
            budget: AtomicI64::new(0),
            unlimited: AtomicBool::new(false),
            unreported: AtomicU64::new(0),
            total: AtomicU64::new(0),
            id_prefix: id_prefix.into(),
            next_id: AtomicU64::new(1),
        }
    }

    /// May a stream open or keep moving bytes?
    pub fn allowed(&self) -> bool {
        self.unlimited.load(Ordering::Relaxed) || self.budget.load(Ordering::Relaxed) > 0
    }

    /// Count `n` bytes moved over `path`.
    pub fn add(&self, path: &[String], n: u64) {
        if n == 0 {
            return;
        }
        *self.counted.lock().unwrap_or_else(|e| e.into_inner()).entry(path.to_vec()).or_insert(0) += n;
        self.unreported.fetch_add(n, Ordering::Relaxed);
        self.total.fetch_add(n, Ordering::Relaxed);
        self.budget.fetch_sub(i64::try_from(n).unwrap_or(i64::MAX), Ordering::Relaxed);
    }

    /// Take the report to send now: the unacknowledged one if there is one,
    /// otherwise everything counted since the last report (None when nothing
    /// was carried).
    pub fn take_report(&self) -> Option<PendingReport> {
        let mut pending = self.pending.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(p) = pending.as_ref() {
            return Some(p.clone());
        }
        let mut counted = self.counted.lock().unwrap_or_else(|e| e.into_inner());
        if counted.is_empty() {
            return None;
        }
        let mut circuits: Vec<PathBytes> = counted.drain().map(|(path, bytes)| PathBytes { path, bytes }).collect();
        circuits.sort_by(|a, b| b.bytes.cmp(&a.bytes));
        let report = PendingReport { id: format!("{}-{}", self.id_prefix, self.next_id.fetch_add(1, Ordering::Relaxed)), circuits };
        self.unreported.fetch_sub(report.bytes(), Ordering::Relaxed);
        *pending = Some(report.clone());
        Some(report)
    }

    /// The server filed report `id` and granted `grant` bytes from then on
    /// (None: unlimited). Bytes carried since the report was taken come off.
    pub fn acknowledge(&self, id: &str, grant: Option<u64>) {
        let mut pending = self.pending.lock().unwrap_or_else(|e| e.into_inner());
        if pending.as_ref().is_some_and(|p| p.id == id) {
            *pending = None;
        }
        drop(pending);
        self.set_grant(grant);
    }

    /// Set the budget from a grant the server just made (an allowance read or
    /// a report answer). Bytes counted and not yet reported come off it.
    pub fn set_grant(&self, grant: Option<u64>) {
        match grant {
            None => self.unlimited.store(true, Ordering::Relaxed),
            Some(g) => {
                self.unlimited.store(false, Ordering::Relaxed);
                let unreported = self.unreported.load(Ordering::Relaxed);
                let pending = self.pending.lock().unwrap_or_else(|e| e.into_inner()).as_ref().map(|p| p.bytes()).unwrap_or(0);
                let left = i64::try_from(g).unwrap_or(i64::MAX).saturating_sub(i64::try_from(unreported + pending).unwrap_or(i64::MAX));
                self.budget.store(left, Ordering::Relaxed);
            }
        }
    }

    /// Bytes counted and not yet acknowledged by the server.
    pub fn unacknowledged(&self) -> u64 {
        self.unreported.load(Ordering::Relaxed) + self.pending.lock().unwrap_or_else(|e| e.into_inner()).as_ref().map(|p| p.bytes()).unwrap_or(0)
    }

    /// Bytes counted since the client started.
    pub fn total(&self) -> u64 {
        self.total.load(Ordering::Relaxed)
    }

    /// Bytes left (None: unlimited); 0 when spent.
    pub fn budget_left(&self) -> Option<u64> {
        if self.unlimited.load(Ordering::Relaxed) {
            None
        } else {
            Some(self.budget.load(Ordering::Relaxed).max(0) as u64)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(ids: &[&str]) -> Vec<String> {
        ids.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn nothing_is_carried_before_a_grant() {
        let m = Meter::new("t");
        assert!(!m.allowed());
        m.set_grant(Some(100));
        assert!(m.allowed());
        m.add(&p(&["g", "m", "x"]), 100);
        assert!(!m.allowed(), "the grant is spent");
        assert_eq!(m.budget_left(), Some(0));
    }

    #[test]
    fn unlimited_never_gates() {
        let m = Meter::new("t");
        m.set_grant(None);
        m.add(&p(&["g"]), u32::MAX as u64);
        assert!(m.allowed());
        assert_eq!(m.budget_left(), None);
    }

    #[test]
    fn a_report_groups_by_path_and_is_resent_until_acknowledged() {
        let m = Meter::new("t");
        m.set_grant(Some(1_000));
        m.add(&p(&["a", "b", "c"]), 10);
        m.add(&p(&["a", "b", "c"]), 5);
        m.add(&p(&["d", "e", "f"]), 7);
        let r = m.take_report().unwrap();
        assert_eq!(r.bytes(), 22);
        assert_eq!(r.circuits[0], PathBytes { path: p(&["a", "b", "c"]), bytes: 15 });
        // Not acknowledged: the same report again, new bytes wait.
        m.add(&p(&["a", "b", "c"]), 3);
        assert_eq!(m.take_report().unwrap(), r);
        assert_eq!(m.unacknowledged(), 25);
        // The server filed it and granted 500 from then on; the 3 since come off.
        m.acknowledge(&r.id, Some(500));
        assert_eq!(m.budget_left(), Some(497));
        let next = m.take_report().unwrap();
        assert_ne!(next.id, r.id);
        assert_eq!(next.bytes(), 3);
        assert_eq!(m.total(), 25);
    }

    #[test]
    fn nothing_carried_means_no_report() {
        let m = Meter::new("t");
        assert!(m.take_report().is_none());
    }
}
