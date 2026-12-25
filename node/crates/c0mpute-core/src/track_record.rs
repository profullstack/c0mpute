//! What nodes actually did, from the jobs this buyer gave them: trust the
//! numbers a node publishes ([`crate::capacity`]) and its bid, and check them
//! against real work.
//!
//! - How long a job took from award to receipt, against the ETA the node bid.
//! - Whether it finished the job.
//! - How fast its results came down: its upload speed, seen from here.
//!
//! No job is run and no message sent for this. It writes down times the buyer
//! has anyway: a short lock around a map lookup, taken after the work is done
//! or once per auction, and nothing on the way of a job waits on disk or
//! network. [`correct`] then turns a node's promised ETA into the one its
//! record supports, so a node that overstates itself wins less and one that is
//! too modest wins more.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use c0mpute_net::topics::JobBid;
use serde_json::{Value, json};

/// Jobs before a node's record counts for or against it.
const MIN_JOBS: u32 = 3;
/// Weight of the newest job. A node that got faster or slower shows it soon.
const NEWEST: f64 = 0.25;
/// One odd job (a sleeping laptop, a clock jump) cannot swing a record further.
const RATIO: std::ops::RangeInclusive<f64> = 0.05..=20.0;
/// Smaller transfers measure latency, not speed.
const MIN_TRANSFER: usize = 256 * 1024;
const MAX_NODES: usize = 20_000;
const MAX_OPEN: usize = 20_000;
/// A record not touched for this long is dropped when room is needed.
const STALE: Duration = Duration::from_secs(7 * 24 * 60 * 60);
const OPEN_FOR: Duration = Duration::from_secs(3 * 60 * 60);

#[derive(Clone, Copy, Debug)]
struct Record {
    done: u32,
    failed: u32,
    /// Moving average of actual time over promised time. 1.0 keeps its word.
    ratio: f64,
    /// Moving average of actual seconds.
    secs: f64,
    at: Instant,
}

struct Open {
    workload: String,
    promised: u64,
    at: Instant,
}

#[derive(Default)]
struct Book {
    /// (workload, peer) -> what it did.
    records: HashMap<(String, String), Record>,
    /// (job, peer) -> an award that has not ended.
    open: HashMap<(String, String), Open>,
    /// peer -> upload speed seen here, bytes per second, and when.
    up: HashMap<String, (u64, Instant)>,
}

impl Book {
    fn award(&mut self, job: &str, peer: &str, workload: &str, promised: u64, now: Instant) {
        if self.open.len() >= MAX_OPEN {
            self.open.retain(|_, o| now.duration_since(o.at) < OPEN_FOR);
            if self.open.len() >= MAX_OPEN {
                return;
            }
        }
        self.open.insert((job.into(), peer.into()), Open { workload: workload.into(), promised, at: now });
    }

    fn finish(&mut self, job: &str, peer: &str, ok: bool, now: Instant) {
        let Some(o) = self.open.remove(&(job.to_string(), peer.to_string())) else { return };
        if self.records.len() >= MAX_NODES {
            self.records.retain(|_, r| now.duration_since(r.at) < STALE);
            if self.records.len() >= MAX_NODES {
                return;
            }
        }
        let r = self
            .records
            .entry((o.workload, peer.to_string()))
            .or_insert(Record { done: 0, failed: 0, ratio: 1.0, secs: 0.0, at: now });
        r.at = now;
        if !ok {
            // How long a failure took says nothing about its speed.
            r.failed = r.failed.saturating_add(1);
            return;
        }
        let secs = now.duration_since(o.at).as_secs_f64();
        // ETAs are whole seconds: one is the least a node can promise.
        let ratio = (secs / o.promised.max(1) as f64).clamp(*RATIO.start(), *RATIO.end());
        if r.done == 0 {
            (r.ratio, r.secs) = (ratio, secs);
        } else {
            r.ratio += (ratio - r.ratio) * NEWEST;
            r.secs += (secs - r.secs) * NEWEST;
        }
        r.done = r.done.saturating_add(1);
    }

    fn ratio(&self, workload: &str, peer: &str) -> Option<f64> {
        self.records.get(&(workload.to_string(), peer.to_string())).filter(|r| r.done >= MIN_JOBS).map(|r| r.ratio)
    }

    fn transfer(&mut self, peer: &str, bytes: usize, took: Duration, now: Instant) {
        if bytes < MIN_TRANSFER || took.is_zero() {
            return;
        }
        let rate = (bytes as f64 / took.as_secs_f64()) as u64;
        if self.up.len() >= MAX_NODES && !self.up.contains_key(peer) {
            self.up.retain(|_, (_, at)| now.duration_since(*at) < STALE);
            if self.up.len() >= MAX_NODES {
                return;
            }
        }
        // Pieces come several at a time and share the link, so one piece's
        // rate is a floor. Keep the best, fading, so a slower link shows.
        let e = self.up.entry(peer.to_string()).or_insert((rate, now));
        *e = (rate.max(e.0 - e.0 / 50), now);
    }

    fn snapshot(&self) -> Value {
        let mut nodes: HashMap<&str, (u32, u32, f64, serde_json::Map<String, Value>)> = HashMap::new();
        for ((workload, peer), r) in &self.records {
            let n = nodes.entry(peer).or_default();
            n.0 += r.done;
            n.1 += r.failed;
            n.2 += r.ratio * f64::from(r.done);
            if r.done > 0 {
                n.3.insert(workload.clone(), json!({ "jobs": r.done, "failed": r.failed, "avg_s": round(r.secs), "vs_promise": round(r.ratio) }));
            }
        }
        let mut out = serde_json::Map::new();
        for (peer, (done, failed, sum, by)) in nodes {
            let mut v = json!({ "jobs": done, "failed": failed, "by_type": by });
            if done >= MIN_JOBS {
                v["vs_promise"] = json!(round(sum / f64::from(done)));
            }
            out.insert(peer.to_string(), v);
        }
        for (peer, (rate, _)) in &self.up {
            let v = out.entry(peer.clone()).or_insert_with(|| json!({ "jobs": 0, "failed": 0, "by_type": {} }));
            v["up_bytes_per_s"] = json!(rate);
        }
        Value::Object(out)
    }
}

fn round(x: f64) -> f64 {
    (x * 100.0).round() / 100.0
}

static BOOK: Mutex<Option<Book>> = Mutex::new(None);

fn with<T>(f: impl FnOnce(&mut Book) -> T) -> Option<T> {
    BOOK.lock().ok().map(|mut b| f(b.get_or_insert_with(Book::default)))
}

/// `peer` was given `job`, having bid an ETA of `promised` seconds.
pub fn awarded(job: &str, peer: &str, workload: &str, promised: u64) {
    with(|b| b.award(job, peer, workload, promised, Instant::now()));
}

/// The job ended on `peer`. Ignored when the award was not noted.
pub fn finished(job: &str, peer: &str, ok: bool) {
    with(|b| b.finish(job, peer, ok, Instant::now()));
}

/// `bytes` came from `peer` in one request.
pub fn received(peer: &str, bytes: usize, took: Duration) {
    if bytes >= MIN_TRANSFER {
        with(|b| b.transfer(peer, bytes, took, Instant::now()));
    }
}

/// Replace each bid's ETA by what the bidder's record says that promise is
/// worth. Returns what they promised, to judge the winner by.
pub fn correct(workload: &str, bids: &mut [JobBid]) -> HashMap<String, u64> {
    with(|b| {
        bids.iter_mut()
            .map(|bid| {
                let promised = bid.eta_seconds;
                if let Some(r) = b.ratio(workload, &bid.bidder_peer_id) {
                    bid.eta_seconds = corrected(promised, r);
                }
                (bid.bidder_peer_id.clone(), promised)
            })
            .collect()
    })
    .unwrap_or_default()
}

fn corrected(promised: u64, ratio: f64) -> u64 {
    // An ETA no node can mean stays as it is.
    if promised > 7 * 24 * 60 * 60 {
        return promised;
    }
    ((promised.max(1) as f64 * ratio).round() as u64).max(1)
}

/// Every node's record, by peer id.
pub fn snapshot() -> Value {
    with(|b| b.snapshot()).unwrap_or_else(|| json!({}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_node_is_judged_by_what_it_did() {
        let t0 = Instant::now();
        let at = |s: u64| t0 + Duration::from_secs(s);
        let mut b = Book::default();
        // It says 10 s and takes 40.
        for k in 0..3u64 {
            assert_eq!(b.ratio("models.run", "slow"), None, "not judged on {k} jobs");
            b.award(&format!("j{k}"), "slow", "models.run", 10, at(k * 100));
            b.finish(&format!("j{k}"), "slow", true, at(k * 100 + 40));
        }
        assert_eq!(b.ratio("models.run", "slow"), Some(4.0));
        assert_eq!(corrected(10, 4.0), 40);
        // Another kind of job is another record.
        assert_eq!(b.ratio("crawl.fetch", "slow"), None);
        // It gets better, and the record follows.
        for k in 10..30u64 {
            b.award(&format!("j{k}"), "slow", "models.run", 10, at(k * 100));
            b.finish(&format!("j{k}"), "slow", true, at(k * 100 + 10));
        }
        assert!(b.ratio("models.run", "slow").unwrap() < 1.05);
        // A failure counts, and its time does not.
        b.award("f", "slow", "models.run", 10, at(5000));
        b.finish("f", "slow", false, at(9000));
        let r = b.records[&("models.run".to_string(), "slow".to_string())];
        assert_eq!((r.done, r.failed), (23, 1));
        assert!(r.ratio < 1.05);
        // Ended twice, or never awarded: nothing.
        b.finish("f", "slow", true, at(9001));
        b.finish("x", "ghost", true, at(9001));
        assert_eq!(b.records.len(), 1);
        assert!(b.open.is_empty());
    }

    #[test]
    fn odd_jobs_and_odd_promises_are_bounded() {
        let t0 = Instant::now();
        let mut b = Book::default();
        for k in 0..3 {
            b.award(&k.to_string(), "p", "w", 0, t0);
            b.finish(&k.to_string(), "p", true, t0 + Duration::from_secs(100_000));
        }
        assert_eq!(b.ratio("w", "p"), Some(20.0));
        assert_eq!(corrected(0, 0.05), 1);
        assert_eq!(corrected(u64::MAX, 20.0), u64::MAX);
    }

    #[test]
    fn upload_speed_is_seen_from_the_results() {
        let t0 = Instant::now();
        let mut b = Book::default();
        b.transfer("p", 1000, Duration::from_millis(1), t0); // too small to say
        assert!(b.up.is_empty());
        b.transfer("p", 4_000_000, Duration::from_secs(1), t0);
        b.transfer("p", 1_000_000, Duration::from_secs(1), t0);
        assert_eq!(b.up["p"].0, 3_920_000);
        let s = b.snapshot();
        assert_eq!(s["p"]["up_bytes_per_s"], 3_920_000);
        assert_eq!(s["p"]["jobs"], 0);
        assert!(s["p"].get("vs_promise").is_none());
    }

    #[test]
    fn it_costs_a_job_next_to_nothing() {
        // 20,000 awards, results and lookups with a full book, well under a
        // tenth of a millisecond each even on a loaded CI box.
        let mut b = Book::default();
        let t0 = Instant::now();
        for k in 0..20_000u32 {
            let (j, p) = (k.to_string(), format!("p{}", k % 5000));
            b.award(&j, &p, "w", 5, t0);
            b.finish(&j, &p, true, t0 + Duration::from_secs(5));
            b.ratio("w", &p);
        }
        assert!(t0.elapsed() < Duration::from_secs(2), "{:?}", t0.elapsed());
        assert_eq!(b.records.len(), 5000);
    }
}
