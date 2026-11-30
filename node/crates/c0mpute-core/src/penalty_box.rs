//! Buyer-side memory of workers that won and did not deliver.
//!
//! A worker that wins an auction and then fails the job, never sends a
//! receipt, or cannot be fetched from is benched for this gateway's
//! auctions: 30 minutes for the first strike, doubling per strike up to
//! 6 hours. A delivered job clears the record. Without this, a fast-bidding
//! worker that cannot deliver (behind NAT, too slow, broken runtime) wins
//! every auction and every caller waits out the full receipt timeout.
//!
//! Persisted to a small JSON file when one is configured: gateways restart
//! on every auto-update, and an in-memory bench handed the same broken
//! worker a fresh turn after each restart (seen live 2026-11-09).

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

pub const FIRST_BENCH: Duration = Duration::from_secs(30 * 60);
pub const MAX_BENCH: Duration = Duration::from_secs(6 * 60 * 60);

type Records = HashMap<String, (u64, u32)>; // peer -> (benched until, unix secs; strikes)

/// How long a worker whose runtime just timed out, dropped a chat or was
/// busy is left out of this gateway's auctions entirely, even as a fallback
/// (#503: vienna timed out 18 times in two hours and, as the only bidder,
/// kept winning as a benched fallback). After it, a bench still ranks the
/// worker last; a busy-but-up runtime is only cooled, never benched.
pub const RUNTIME_COOLDOWN: Duration = Duration::from_secs(90);

#[derive(Clone, Default)]
pub struct PenaltyBox {
    inner: Arc<Mutex<Records>>,
    file: Option<Arc<PathBuf>>,
    /// peer -> cooling until (unix secs). In memory only: it is short.
    cooling: Arc<Mutex<HashMap<String, u64>>>,
}

/// How long the `strikes`-th strike benches a worker.
pub fn bench_for(strikes: u32) -> Duration {
    let factor = 1u32.checked_shl(strikes.saturating_sub(1)).unwrap_or(u32::MAX);
    FIRST_BENCH.saturating_mul(factor).min(MAX_BENCH)
}

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

impl PenaltyBox {
    pub fn new() -> Self {
        Self::default()
    }

    /// A box that loads from and saves to `path` (best effort, never fatal).
    pub fn persistent(path: PathBuf) -> Self {
        let records: Records = std::fs::read_to_string(&path)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default();
        Self {
            inner: Arc::new(Mutex::new(records)),
            file: Some(Arc::new(path)),
            cooling: Arc::default(),
        }
    }

    fn save(&self, records: &Records) {
        let Some(path) = &self.file else { return };
        if let Ok(json) = serde_json::to_string(records) {
            let tmp = path.with_extension("tmp");
            if std::fs::write(&tmp, json).is_ok() {
                let _ = std::fs::rename(&tmp, path.as_ref());
            }
        }
    }

    /// Peers benched at `now` (unix seconds).
    pub fn benched_at(&self, now: u64) -> Vec<String> {
        let map = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        map.iter()
            .filter(|(_, (until, _))| *until > now)
            .map(|(peer, _)| peer.clone())
            .collect()
    }

    pub fn benched(&self) -> Vec<String> {
        self.benched_at(now_secs())
    }

    /// Record a non-delivery; returns how long the peer is benched.
    pub fn strike_at(&self, peer: &str, now: u64) -> Duration {
        let mut map = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let strikes = map.get(peer).map(|(_, s)| s + 1).unwrap_or(1);
        let bench = bench_for(strikes);
        map.insert(peer.to_string(), (now + bench.as_secs(), strikes));
        self.save(&map);
        bench
    }

    pub fn strike(&self, peer: &str) -> Duration {
        self.strike_at(peer, now_secs())
    }

    /// A delivered job wipes the record.
    pub fn clear(&self, peer: &str) {
        let mut map = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if map.remove(peer).is_some() {
            self.save(&map);
        }
        drop(map);
        self.cooling.lock().unwrap_or_else(|e| e.into_inner()).remove(peer);
    }

    /// Leave `peer` out of every auction until `now + for_` (an earlier,
    /// longer cool-down is kept).
    pub fn cool_at(&self, peer: &str, now: u64, for_: Duration) {
        let mut map = self.cooling.lock().unwrap_or_else(|e| e.into_inner());
        map.retain(|_, until| *until > now);
        let until = now.saturating_add(for_.as_secs());
        let entry = map.entry(peer.to_string()).or_insert(0);
        *entry = (*entry).max(until);
    }

    pub fn cool(&self, peer: &str, for_: Duration) {
        self.cool_at(peer, now_secs(), for_)
    }

    /// Peers cooling down at `now`: excluded from auctions, not even a fallback.
    pub fn cooling_at(&self, now: u64) -> Vec<String> {
        let map = self.cooling.lock().unwrap_or_else(|e| e.into_inner());
        map.iter().filter(|(_, until)| **until > now).map(|(p, _)| p.clone()).collect()
    }

    pub fn cooling(&self) -> Vec<String> {
        self.cooling_at(now_secs())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bench_doubles_and_caps() {
        assert_eq!(bench_for(1), Duration::from_secs(30 * 60));
        assert_eq!(bench_for(2), Duration::from_secs(60 * 60));
        assert_eq!(bench_for(3), Duration::from_secs(120 * 60));
        assert_eq!(bench_for(10), MAX_BENCH);
        assert_eq!(bench_for(100), MAX_BENCH);
    }

    #[test]
    fn struck_peers_are_benched_until_expiry_and_cleared_on_delivery() {
        let pb = PenaltyBox::new();
        let t0 = 1_000_000;
        pb.strike_at("a", t0);
        assert_eq!(pb.benched_at(t0 + 60), vec!["a".to_string()]);
        assert!(pb.benched_at(t0 + FIRST_BENCH.as_secs() + 1).is_empty());
        assert_eq!(pb.strike_at("a", t0), Duration::from_secs(60 * 60), "second strike doubles");
        pb.clear("a");
        assert!(pb.benched_at(t0).is_empty());
    }

    #[test]
    fn a_runtime_timeout_cools_the_worker_for_a_window() {
        // #503: the node that just timed out must not win the next chat.
        let pb = PenaltyBox::new();
        let t0 = 2_000_000;
        pb.cool_at("vienna", t0, RUNTIME_COOLDOWN);
        assert_eq!(pb.cooling_at(t0 + 1), vec!["vienna".to_string()]);
        assert_eq!(pb.cooling_at(t0 + RUNTIME_COOLDOWN.as_secs() - 1), vec!["vienna".to_string()]);
        assert!(pb.cooling_at(t0 + RUNTIME_COOLDOWN.as_secs()).is_empty(), "back in the auctions after the window");
        // A shorter cool-down never cuts a longer one short.
        pb.cool_at("vienna", t0, Duration::from_secs(600));
        pb.cool_at("vienna", t0, Duration::from_secs(5));
        assert_eq!(pb.cooling_at(t0 + 300), vec!["vienna".to_string()]);
        // Cooling is not a bench, and a delivery ends both.
        assert!(pb.benched_at(t0 + 1).is_empty());
        pb.strike_at("vienna", t0);
        pb.clear("vienna");
        assert!(pb.cooling_at(t0 + 1).is_empty());
        assert!(pb.benched_at(t0 + 1).is_empty());
    }

    #[test]
    fn the_bench_survives_a_restart() {
        let dir = std::env::temp_dir().join(format!("c0-penalty-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join("penalties.json");
        let _ = std::fs::remove_file(&path);
        let now = now_secs();
        PenaltyBox::persistent(path.clone()).strike_at("broken-peer", now);
        let reloaded = PenaltyBox::persistent(path.clone());
        assert_eq!(reloaded.benched_at(now + 1), vec!["broken-peer".to_string()]);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
