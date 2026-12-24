//! Does this buyer pay? Asked before bidding on an auction job.
//!
//! Settlement charges a job's buyer only when the buying node is linked to an
//! account that can pay, and it can only find out after the work is done. On
//! 2026-12-24, 729,924 jobs ($740 at agreed prices) had been run for buyers it
//! could not charge, nearly all with no account at all. A worker now asks
//! c0mpute.com first (`GET /api/v1/market/payable`) and skips a buyer that
//! cannot pay.
//!
//! Answers are cached per buyer (payable 10 min, not payable 2 min). An offer
//! from a buyer not yet in the cache is bid on while the answer is fetched, and
//! so is every offer while the site cannot be reached: an outage must not stop
//! the network, and a buyer that cannot pay gets at most the jobs of the first
//! few seconds.
//!
//! Only jobs the auction settles are checked: chat and other bridged jobs
//! (an `external_ref` on the offer) are billed by Infernet, live relays per
//! stream. `C0MPUTE_SERVE_UNPAID=1` turns the check off (a node that wants to
//! work for free, a private test network).

use std::collections::{HashMap, HashSet};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use c0mpute_net::topics::JobOffer;
use tracing::debug;

const PAYABLE_TTL: Duration = Duration::from_secs(10 * 60);
const UNPAYABLE_TTL: Duration = Duration::from_secs(2 * 60);
const DEFAULT_URL: &str = "https://c0mpute.com";

#[derive(Default)]
struct State {
    answers: HashMap<String, (bool, Instant)>,
    asking: HashSet<String>,
}

fn state() -> &'static Mutex<State> {
    static S: OnceLock<Mutex<State>> = OnceLock::new();
    S.get_or_init(Default::default)
}

fn http() -> &'static reqwest::Client {
    static C: OnceLock<reqwest::Client> = OnceLock::new();
    C.get_or_init(|| {
        reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(5))
            .timeout(Duration::from_secs(10))
            .user_agent(concat!("c0mpute-worker/", env!("CARGO_PKG_VERSION")))
            .build()
            .expect("reqwest client")
    })
}

fn site() -> String {
    std::env::var("C0MPUTE_URL")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| DEFAULT_URL.into())
        .trim_end_matches('/')
        .to_string()
}

fn serves_unpaid() -> bool {
    matches!(std::env::var("C0MPUTE_SERVE_UNPAID").ok().as_deref().map(str::trim), Some("1" | "true" | "yes"))
}

/// Job types the auction does not settle (same list as the site's
/// `settledElsewhere`): live and call relays, and every `infernet.*` but the
/// adapter jobs.
pub fn settled_elsewhere(workload: &str) -> bool {
    workload == "live.relay"
        || workload == "call.relay"
        || (workload.starts_with("infernet.") && !workload.starts_with("infernet.text."))
}

/// Whether this offer is one settlement would charge its buyer for.
pub fn needs_payment(offer: &JobOffer, our_peer_id: &str) -> bool {
    offer.external_ref.is_none()
        && !settled_elsewhere(&offer.workload_type)
        && offer.max_price_usd > 0.0
        && offer.buyer_peer_id != our_peer_id
}

/// The cached answer for `buyer`, if fresh.
fn cached(buyer: &str, now: Instant) -> Option<bool> {
    let s = state().lock().unwrap_or_else(|e| e.into_inner());
    s.answers.get(buyer).and_then(|(ok, at)| {
        let ttl = if *ok { PAYABLE_TTL } else { UNPAYABLE_TTL };
        (now.duration_since(*at) < ttl).then_some(*ok)
    })
}

fn remember(buyer: &str, ok: bool, now: Instant) {
    let mut s = state().lock().unwrap_or_else(|e| e.into_inner());
    s.asking.remove(buyer);
    if s.answers.len() > 10_000 {
        s.answers.clear();
    }
    s.answers.insert(buyer.to_string(), (ok, now));
}

/// Whether to bid on `offer` as far as payment goes. False only when the site
/// has said the buyer cannot pay; otherwise true, fetching the answer in the
/// background when it is missing or stale.
pub fn may_bid(offer: &JobOffer, our_peer_id: &str) -> bool {
    if serves_unpaid() || !needs_payment(offer, our_peer_id) {
        return true;
    }
    let buyer = offer.buyer_peer_id.clone();
    if let Some(ok) = cached(&buyer, Instant::now()) {
        return ok;
    }
    {
        let mut s = state().lock().unwrap_or_else(|e| e.into_inner());
        if !s.asking.insert(buyer.clone()) {
            return true;
        }
    }
    let worker = our_peer_id.to_string();
    tokio::spawn(async move {
        let url = format!("{}/api/v1/market/payable", site());
        let answer = async {
            let r = http().get(&url).query(&[("buyer", buyer.as_str()), ("worker", worker.as_str())]).send().await.ok()?;
            if !r.status().is_success() {
                return None;
            }
            let v: serde_json::Value = r.json().await.ok()?;
            match (v.get("payable").and_then(|p| p.as_bool()), v.get("reason").and_then(|r| r.as_str())) {
                // "unknown": the site could not ask billing. Try again next time.
                (_, Some("unknown")) | (None, _) => None,
                (Some(ok), reason) => {
                    debug!(%buyer, payable = ok, reason = reason.unwrap_or(""), "payable: buyer checked");
                    Some(ok)
                }
            }
        }
        .await;
        match answer {
            Some(ok) => remember(&buyer, ok, Instant::now()),
            None => {
                state().lock().unwrap_or_else(|e| e.into_inner()).asking.remove(&buyer);
            }
        }
    });
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    fn offer(workload: &str, buyer: &str, price: f64, external_ref: Option<&str>) -> JobOffer {
        let mut o: JobOffer = serde_json::from_value(serde_json::json!({
            "job_id": "0b0f6a1e-1111-4a4a-8888-123456789abc",
            "workload_type": workload,
            "buyer_peer_id": buyer,
            "spec_hash": "",
            "required_capabilities": [],
            "max_price_usd": price,
            "deadline_unix_ms": 0,
            "published_at_ms": 0,
        }))
        .expect("offer");
        o.external_ref = external_ref.map(str::to_string);
        o
    }

    #[test]
    fn only_jobs_settlement_charges_are_checked() {
        assert!(needs_payment(&offer("crawl.fetch", "buyer", 0.001, None), "me"));
        assert!(needs_payment(&offer("infernet.text.train", "buyer", 0.5, None), "me"));
        // Chat and bridged jobs are billed by Infernet.
        assert!(!needs_payment(&offer("infernet.inference", "buyer", 0.01, None), "me"));
        assert!(!needs_payment(&offer("tts.synthesize", "buyer", 0.01, Some("inf_job_1")), "me"));
        assert!(!needs_payment(&offer("live.relay", "buyer", 0.01, None), "me"));
        // Free offers and our own jobs.
        assert!(!needs_payment(&offer("crawl.fetch", "buyer", 0.0, None), "me"));
        assert!(!needs_payment(&offer("crawl.fetch", "me", 0.001, None), "me"));
    }

    #[test]
    fn a_buyer_that_cannot_pay_is_skipped_until_the_answer_expires() {
        let now = Instant::now();
        remember("broke-buyer", false, now);
        remember("paying-buyer", true, now);
        assert_eq!(cached("broke-buyer", now), Some(false));
        assert_eq!(cached("paying-buyer", now), Some(true));
        assert_eq!(cached("broke-buyer", now + UNPAYABLE_TTL), None, "asked again after 2 min");
        assert_eq!(cached("paying-buyer", now + UNPAYABLE_TTL), Some(true));
        assert_eq!(cached("never-seen", now), None);
    }
}
