//! Smart routing: which bid wins an auction.
//!
//! The default policy sends a job to the most capable worker that is not
//! overloaded, instead of simply the cheapest bid:
//!
//!   1. Overloaded bids go last: a queue load at or above
//!      [`OVERLOAD_THRESHOLD`], or an ETA the deadline cannot absorb. If
//!      every bid is overloaded, the least loaded wins.
//!   2. A smaller alternative model waits while an idle worker offers the
//!      asked-for model or a better one. An upgrade (the GPU 9B answering a
//!      chat for the 4B default) is not a smaller alternative: before
//!      0.3.112 it waited too, so an idle CPU node at ~67 s a chat beat an
//!      idle GPU at ~15 s (2026-11-23).
//!   3. A GPU with room goes before every CPU bid.
//!   4. Then the fastest ETA. ETAs within 1.5x of the fastest share a
//!      bucket. The ETA is measured (recent job time times queue depth), so
//!      it already says how fast the box runs under its real load; a
//!      synthetic CPU benchmark does not. 2026-11-14 a node at load 32/16
//!      with eta 301 s beat one with eta 60 s on its higher bench score,
//!      and the job waited a minute for nothing.
//!   5. Among those, the bidder that won from this buyer least recently:
//!      comparable nodes share the work. Before 0.3.112 the higher CPU bench
//!      score took every job, also between two GPUs, where it says nothing.
//!   6. Then the highest benchmark score (scores within about 10% of each
//!      other share a bucket), then the lower ETA, then the lower price,
//!      then the earlier bid.
//!
//! The buyer then draws the award among the near-best ([`spread_pick`]):
//! bids not overloaded whose ETA is within 1.5x of the top bid's, weighted by
//! 1/ETA times free capacity, so comparable nodes share one-at-a-time jobs
//! instead of the top-ranked one taking all of them. Otherwise exact ties are
//! rotated by the caller so parallel chunks spread out.
//! Bids from workers older than 0.2.49 carry no score or load: they count
//! as unbenchmarked and unloaded, so they still win when nothing better
//! bids. `SelectionPolicy::Cheapest` keeps the old lowest-price auction.
//!
//! Scores and load are self-reported in the bid (the same numbers the
//! worker gossips in its capability ad); a worker that lies wins jobs it
//! then runs slowly. Verified benchmarks belong to the reputation layer.

use std::cmp::Ordering;
use std::collections::HashMap;

use c0mpute_net::topics::JobBid;

/// Queue load (0.0 empty .. 1.0 full) at which a worker counts as overloaded.
pub const OVERLOAD_THRESHOLD: f32 = 0.85;

/// Benchmark scores within this ratio share a bucket.
const BENCH_BUCKET_RATIO: f64 = 1.10;

/// ETAs within this ratio of the fastest share a bucket.
const ETA_BUCKET_RATIO: f64 = 1.5;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum SelectionPolicy {
    /// Most capable worker that is not overloaded (the default).
    #[default]
    Smart,
    /// Lowest price wins (the pre-0.2.49 auction).
    Cheapest,
}

impl std::str::FromStr for SelectionPolicy {
    type Err = String;
    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim().to_ascii_lowercase().as_str() {
            "smart" | "capable" | "best" => Ok(Self::Smart),
            "cheapest" | "price" | "lowest-price" => Ok(Self::Cheapest),
            other => Err(format!("unknown selection policy `{other}` (smart|cheapest)")),
        }
    }
}

fn load_of(bid: &JobBid) -> f32 {
    bid.load
        .filter(|l| l.is_finite())
        .map(|l| l.clamp(0.0, 1.0))
        .unwrap_or(0.0)
}

/// True when the bid should only win if nothing better is on offer.
pub fn is_overloaded(bid: &JobBid, deadline_secs: u64) -> bool {
    load_of(bid) >= OVERLOAD_THRESHOLD || bid.eta_seconds > deadline_secs
}

/// Distance from the best score among the bids, in ~10% steps: 0 is within
/// 10% of the top score, 1 within 21%, ... Unbenchmarked bids rank last.
fn bench_bucket(bid: &JobBid, best: u32) -> i64 {
    match bid.bench_score {
        Some(s) if s > 0 && best > 0 => {
            let ratio = (best as f64 / s as f64).max(1.0);
            (ratio.ln() / BENCH_BUCKET_RATIO.ln()).floor() as i64
        }
        _ => i64::MAX,
    }
}

/// Distance from the fastest ETA among the bids, in 1.5x steps: 0 is within
/// 1.5x of the fastest.
fn eta_bucket(bid: &JobBid, fastest: u64) -> i64 {
    let ratio = (bid.eta_seconds.max(1) as f64 / fastest.max(1) as f64).max(1.0);
    (ratio.ln() / ETA_BUCKET_RATIO.ln()).floor() as i64
}

/// Fastest ETA among the bids (0 when there are none).
pub fn fastest_eta(bids: &[JobBid]) -> u64 {
    bids.iter().map(|b| b.eta_seconds).min().unwrap_or(0)
}

/// Highest bench score among the bids (0 when none is benchmarked).
pub fn best_bench(bids: &[JobBid]) -> u32 {
    bids.iter().filter_map(|b| b.bench_score).max().unwrap_or(0)
}

fn price_cmp(a: &JobBid, b: &JobBid) -> Ordering {
    a.price_usd.partial_cmp(&b.price_usd).unwrap_or(Ordering::Equal)
}

/// What the buyer knows beyond the bids themselves.
#[derive(Clone, Debug, Default)]
pub struct Hints {
    /// Models at least as good as the asked-for one (the GPU 9B for the 4B
    /// house default). A bid answering with one is an upgrade, not a smaller
    /// alternative: it never waits behind the asked-for model.
    pub upgrades: Vec<String>,
    /// When each bidder last won a job from this buyer (unix ms). A bidder
    /// that is absent never won.
    pub last_won_ms: HashMap<String, u64>,
    /// Bidders the caller would rather have (the node that served the
    /// conversation's previous turn, so its prompt cache is warm). A preferred
    /// bid wins over its peers when it is not overloaded, answers with the
    /// asked-for model (or better) and is as GPU as the best of them; when the
    /// preferred node does not bid, nothing changes.
    pub preferred: Vec<String>,
    /// Nobody is waiting on this job by the second (speech, images, music,
    /// crawls, embeddings, transcodes: everything but a chat turn). Its award
    /// is shared among bids up to [`PATIENT_ETA_RATIO`] slower than the top
    /// one instead of [`NEAR_BEST_ETA_RATIO`], so the fastest node does not
    /// take every such job while the others sit idle.
    pub patient: bool,
    /// The time of the auction (unix ms), for [`probe_pick`]; 0 = no probes.
    pub now_ms: u64,
}

/// A bid from a preferred bidder that is not a smaller alternative.
fn is_preferred(bid: &JobBid, hints: &Hints) -> bool {
    !hints.preferred.is_empty() && hints.preferred.contains(&bid.bidder_peer_id) && !is_downgrade(bid, hints)
}

/// A smaller alternative to the asked-for model (an upgrade is not one).
fn is_downgrade(bid: &JobBid, hints: &Hints) -> bool {
    bid.fallback == Some(true) && !bid.model.as_ref().is_some_and(|m| hints.upgrades.contains(m))
}

/// True when some bid for the asked-for model or better (not a smaller
/// alternative) comes from an idle worker: smaller alternatives then wait
/// their turn.
pub fn preferred_idle(bids: &[JobBid], deadline_secs: u64, hints: &Hints) -> bool {
    bids.iter()
        .any(|b| !is_downgrade(b, hints) && load_of(b) == 0.0 && !is_overloaded(b, deadline_secs))
}

/// A smaller-model bid while an idle worker offers the asked-for model.
fn yields(bid: &JobBid, preferred_idle: bool, hints: &Hints) -> bool {
    preferred_idle && is_downgrade(bid, hints)
}

/// The bid does not answer from a GPU (false sorts first). Workers older
/// than 0.3.112 do not say, and count as CPU.
fn not_gpu(bid: &JobBid) -> bool {
    bid.gpu != Some(true)
}

/// The bid's worker would have to load the model first (false sorts first).
/// Only told apart when some bid says it is warm: other workloads and older
/// workers never do, and are all alike.
fn not_warm(bid: &JobBid) -> bool {
    bid.warm != Some(true)
}

/// What a bid that must load its model first keeps of its draw weight next
/// to one that has it in memory. A load is seconds to a minute the ETA does
/// not show (the ETA is the average of recent jobs); it tilts the draw, it
/// does not shut a cold node out, or no second node would ever warm up.
const COLD_WEIGHT: f64 = 0.5;

fn last_won(bid: &JobBid, hints: &Hints) -> u64 {
    hints.last_won_ms.get(&bid.bidder_peer_id).copied().unwrap_or(0)
}

/// Order two bids under `policy`, ignoring publish time (the tie-breaker).
/// `preferred_idle` is [`preferred_idle`] over all the bids.
#[allow(clippy::too_many_arguments)]
pub fn compare_with(
    a: &JobBid,
    b: &JobBid,
    policy: SelectionPolicy,
    deadline_secs: u64,
    best: u32,
    fastest: u64,
    preferred_idle: bool,
    hints: &Hints,
) -> Ordering {
    match policy {
        SelectionPolicy::Cheapest => price_cmp(a, b),
        SelectionPolicy::Smart => {
            let (oa, ob) = (is_overloaded(a, deadline_secs), is_overloaded(b, deadline_secs));
            oa.cmp(&ob)
                .then_with(|| {
                    if oa && ob {
                        load_of(a).partial_cmp(&load_of(b)).unwrap_or(Ordering::Equal)
                    } else {
                        Ordering::Equal
                    }
                })
                .then_with(|| yields(a, preferred_idle, hints).cmp(&yields(b, preferred_idle, hints)))
                .then_with(|| not_gpu(a).cmp(&not_gpu(b)))
                // A warm prompt cache saves more than an ETA bucket is worth
                // (re-reading a long history is most of a chat turn's time).
                .then_with(|| is_preferred(b, hints).cmp(&is_preferred(a, hints)))
                // The model already in memory beats an ETA bucket for the
                // same reason: the load is not in the ETA.
                .then_with(|| not_warm(a).cmp(&not_warm(b)))
                .then_with(|| eta_bucket(a, fastest).cmp(&eta_bucket(b, fastest)))
                .then_with(|| last_won(a, hints).cmp(&last_won(b, hints)))
                .then_with(|| bench_bucket(a, best).cmp(&bench_bucket(b, best)))
                .then_with(|| a.eta_seconds.cmp(&b.eta_seconds))
                .then_with(|| price_cmp(a, b))
        }
    }
}

/// [`rank_with`] for a buyer that knows nothing beyond the bids.
pub fn rank(bids: &mut [JobBid], policy: SelectionPolicy, deadline_secs: u64) -> usize {
    rank_with(bids, policy, deadline_secs, &Hints::default())
}

/// Sort `bids` best first and return how many share the top spot exactly
/// (so the caller can rotate among them).
pub fn rank_with(bids: &mut [JobBid], policy: SelectionPolicy, deadline_secs: u64, hints: &Hints) -> usize {
    let best = best_bench(bids);
    let fastest = fastest_eta(bids);
    let idle = preferred_idle(bids, deadline_secs, hints);
    bids.sort_by(|a, b| {
        compare_with(a, b, policy, deadline_secs, best, fastest, idle, hints)
            .then(a.published_at_ms.cmp(&b.published_at_ms))
    });
    match bids.first() {
        None => 0,
        Some(top) => bids
            .iter()
            .take_while(|b| compare_with(b, top, policy, deadline_secs, best, fastest, idle, hints) == Ordering::Equal)
            .count(),
    }
}

/// Bids whose ETA is within this ratio of the top bid's share the draw.
pub const NEAR_BEST_ETA_RATIO: f64 = 1.5;

/// The same, for a job nobody waits on by the second ([`Hints::patient`]).
pub const PATIENT_ETA_RATIO: f64 = 6.0;

/// GPUs whose ETA is within this many seconds of the top GPU's share chats
/// too, whatever the ratio. An ETA is the average of a node's recent jobs, so
/// the card that gets all the short ones quotes 2 s and a 1.5x ratio then
/// shuts out every other card: 1655 of 1849 chats went to one of four GPUs
/// (2026-12-24). The draw still weighs by speed, load and price.
pub const GPU_SHARE_SLACK_SECS: u64 = 15;

/// A bidder that has not won from this buyer for this long may be probed.
pub const PROBE_AFTER_MS: u64 = 10 * 60 * 1000;
/// Share of auctions that probe, while some bidder is due one.
pub const PROBE_CHANCE: f64 = 0.1;
/// An ETA up to this may be probed however short the deadline: it is what a
/// node that was never measured quotes, so it says nothing about its speed.
pub const PROBE_ETA_SECS: u64 = crate::dispatch::DEFAULT_ETA_SECS;

/// Now and then, a bidder the ETA keeps shutting out gets one job. Its ETA
/// is its own past: an old slow average, or the 60 s placeholder of a node
/// that never ran this workload. Without a job it is never measured again
/// (2026-12-24: one node bid 34,314 times at a stale 70 s and won 10). Only
/// jobs nobody waits on, never a loaded or smaller-model bid, the
/// longest-waiting bidder first, and never one that needs over half the
/// deadline or [`PROBE_ETA_SECS`], whichever is more: a page fetch is due in
/// 22 s, so half of that shut out every node quoting the placeholder or an
/// old average (2026-12-25: three nodes bid about 2,000 times each in 12
/// minutes and won none). A probe that does run late goes to the next bidder.
pub fn probe_pick(ranked: &[JobBid], policy: SelectionPolicy, deadline_secs: u64, hints: &Hints, mut rnd: impl FnMut() -> f64) -> Option<usize> {
    let top = ranked.first()?;
    if policy != SelectionPolicy::Smart || !hints.patient || hints.now_ms == 0 || is_preferred(top, hints) {
        return None;
    }
    let pool = near_best(ranked, policy, deadline_secs, hints);
    let due = (0..ranked.len())
        .filter(|i| !pool.contains(i))
        .filter(|&i| {
            let b = &ranked[i];
            load_of(b) < OVERLOAD_THRESHOLD
                && !is_downgrade(b, hints)
                && b.eta_seconds <= (deadline_secs / 2).max(PROBE_ETA_SECS)
                && hints.now_ms.saturating_sub(last_won(b, hints)) >= PROBE_AFTER_MS
        })
        .min_by_key(|&i| last_won(&ranked[i], hints))?;
    (rnd() < PROBE_CHANCE).then_some(due)
}

/// The least a pricier bid keeps of its draw weight next to the cheapest bid
/// in the draw: price moves the odds, it never shuts a bidder out.
const PRICE_WEIGHT_FLOOR: f64 = 0.25;

/// Weight kept by the near-best bidder that won from this buyer most
/// recently, so back-to-back jobs lean towards the others.
const RECENT_WINNER_WEIGHT: f64 = 0.5;

/// Indexes into `ranked` (sorted by [`rank_with`]) of the bids that may share
/// the award with the top one: under Smart, not overloaded, not a smaller
/// alternative the top bid is not, and an ETA within [`NEAR_BEST_ETA_RATIO`]
/// of the top bid's. A preferred top bid (warm prompt cache) or an overloaded
/// one keeps the job alone. Always contains 0 when `ranked` is not empty.
pub fn near_best(ranked: &[JobBid], policy: SelectionPolicy, deadline_secs: u64, hints: &Hints) -> Vec<usize> {
    let Some(top) = ranked.first() else { return Vec::new() };
    if policy != SelectionPolicy::Smart || is_overloaded(top, deadline_secs) || is_preferred(top, hints) {
        return vec![0];
    }
    let top_eta = top.eta_seconds.max(1) as f64;
    let top_down = is_downgrade(top, hints);
    let ratio = if hints.patient { PATIENT_ETA_RATIO } else { NEAR_BEST_ETA_RATIO };
    ranked
        .iter()
        .enumerate()
        .filter(|(i, b)| {
            *i == 0
                || (!is_overloaded(b, deadline_secs)
                    && (top_down || !is_downgrade(b, hints))
                    && (b.eta_seconds.max(1) as f64 <= top_eta * ratio
                        || (!not_gpu(top)
                            && !not_gpu(b)
                            && b.eta_seconds <= top.eta_seconds.saturating_add(GPU_SHARE_SLACK_SECS))))
        })
        .map(|(i, _)| i)
        .collect()
}

/// The draw weight of a near-best bid: faster and less loaded weigh more.
fn draw_weight(bid: &JobBid) -> f64 {
    let warmth = if not_warm(bid) { COLD_WEIGHT } else { 1.0 };
    (1.0 / bid.eta_seconds.max(1) as f64) * (1.0 - 0.8 * f64::from(load_of(bid))) * warmth
}

/// How much of its draw weight a bid keeps for its price: all of it for the
/// cheapest bid in the draw, `cheapest / price` for a dearer one, never under
/// [`PRICE_WEIGHT_FLOOR`]. Free bids count as the cheapest.
///
/// Before 2026-12-07 price was only the last tie-breaker, after ETA to the
/// second, so a node that lowered its price to win work (the market learner
/// in `pricing`) won nothing more for it.
fn price_weight(bid: &JobBid, cheapest: f64) -> f64 {
    if !bid.price_usd.is_finite() || bid.price_usd <= 0.0 || cheapest <= 0.0 || bid.price_usd <= cheapest {
        return 1.0;
    }
    (cheapest / bid.price_usd).clamp(PRICE_WEIGHT_FLOOR, 1.0)
}

/// Which ranked bid to award: a weighted draw among [`near_best`] (weight
/// 1/ETA times free capacity times [`price_weight`], halved for the most
/// recent winner among them). `rnd` returns uniform numbers in [0, 1).
///
/// Before 2026-11-30 the top-ranked bid always won, so with one chat at a
/// time every qwen2.5:0.5b job went to the single GPU bidder (eta 6-12 s)
/// while two idle CPU nodes bidding comparable ETAs never got one.
pub fn spread_pick(ranked: &[JobBid], policy: SelectionPolicy, deadline_secs: u64, hints: &Hints, mut rnd: impl FnMut() -> f64) -> usize {
    let pool = near_best(ranked, policy, deadline_secs, hints);
    if pool.len() <= 1 {
        return 0;
    }
    let recent = pool
        .iter()
        .copied()
        .filter(|&i| last_won(&ranked[i], hints) > 0)
        .max_by_key(|&i| last_won(&ranked[i], hints));
    let cheapest = pool
        .iter()
        .map(|&i| ranked[i].price_usd)
        .filter(|p| p.is_finite() && *p >= 0.0)
        .fold(f64::INFINITY, f64::min);
    let cheapest = if cheapest.is_finite() { cheapest } else { 0.0 };
    let mut chosen = 0;
    let mut best = f64::NEG_INFINITY;
    for &i in &pool {
        let mut w = draw_weight(&ranked[i]) * price_weight(&ranked[i], cheapest);
        if Some(i) == recent {
            w *= RECENT_WINNER_WEIGHT;
        }
        if w.is_nan() || w <= 0.0 {
            continue;
        }
        // Efraimidis-Spirakis: the largest u^(1/w) wins, i.e. ln(u)/w.
        let u = rnd().clamp(1e-12, 1.0 - 1e-12);
        let key = u.ln() / w;
        if key > best {
            best = key;
            chosen = i;
        }
    }
    chosen
}

#[cfg(test)]
mod spread_tests {
    use super::*;

    fn bid(peer: &str, eta: u64, gpu: Option<bool>, load: Option<f32>) -> JobBid {
        JobBid {
            job_id: "j".into(),
            bidder_peer_id: peer.into(),
            bidder_did: None,
            price_usd: 0.006,
            eta_seconds: eta,
            published_at_ms: 0,
            expires_at_ms: None,
            bench_score: Some(5_000),
            load,
            e2e: None,
            instance: None,
            model: None,
            fallback: None,
            gpu,
            warm: None,
        }
    }

    /// A small deterministic generator, so the tests do not depend on rand.
    fn lcg(mut seed: u64) -> impl FnMut() -> f64 {
        move || {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            (seed >> 11) as f64 / (1u64 << 53) as f64
        }
    }

    fn tally(bids: Vec<JobBid>, rounds: usize, hints: &Hints) -> HashMap<String, usize> {
        let mut rnd = lcg(42);
        let mut wins = HashMap::new();
        for _ in 0..rounds {
            let mut b = bids.clone();
            rank_with(&mut b, SelectionPolicy::Smart, 600, hints);
            let i = spread_pick(&b, SelectionPolicy::Smart, 600, hints, &mut rnd);
            *wins.entry(b[i].bidder_peer_id.clone()).or_insert(0) += 1;
        }
        wins
    }

    #[test]
    fn the_2026_11_30_qwen05b_auction_spreads_over_comparable_bids() {
        // The GPU bid ranks first (rule 3) but two idle CPU nodes bid ETAs
        // within 1.5x: all three get work, the fastest the most.
        let bids = vec![bid("gpu", 8, Some(true), Some(0.0)), bid("cpu-a", 10, None, Some(0.0)), bid("cpu-b", 11, None, Some(0.0))];
        let wins = tally(bids, 600, &Hints::default());
        for peer in ["gpu", "cpu-a", "cpu-b"] {
            assert!(wins.get(peer).copied().unwrap_or(0) > 100, "{peer} got {wins:?}");
        }
        assert!(wins["gpu"] > wins["cpu-b"], "{wins:?}");
    }

    #[test]
    fn a_warm_bid_ranks_first_among_its_kind_and_tilts_the_draw() {
        let warm = |peer: &str, eta: u64, gpu: Option<bool>| JobBid { warm: Some(true), ..bid(peer, eta, gpu, Some(0.0)) };
        // Same class, comparable ETAs: the warm one is on top although slower.
        let mut b = vec![bid("cold", 10, None, Some(0.0)), warm("warm", 12, None)];
        rank_with(&mut b, SelectionPolicy::Smart, 600, &Hints::default());
        assert_eq!(b[0].bidder_peer_id, "warm");
        // A GPU still comes before a warm CPU.
        let mut b = vec![warm("warm-cpu", 10, None), bid("cold-gpu", 10, Some(true), Some(0.0))];
        rank_with(&mut b, SelectionPolicy::Smart, 600, &Hints::default());
        assert_eq!(b[0].bidder_peer_id, "cold-gpu");
        // Equal bids but for warmth: the warm one wins about twice as often, the cold one still wins.
        let wins = tally(vec![warm("warm", 10, None), bid("cold", 10, None, Some(0.0))], 900, &Hints::default());
        assert!(wins["cold"] > 200, "{wins:?}");
        assert!(wins["warm"] > wins["cold"] + 150, "{wins:?}");
        // Nobody warm (another workload, older workers): nothing changes.
        let wins = tally(vec![bid("a", 10, None, Some(0.0)), bid("b", 10, None, Some(0.0))], 900, &Hints::default());
        assert!(wins["a"] > 350 && wins["b"] > 350, "{wins:?}");
    }

    #[test]
    fn the_2026_12_24_gpus_share_chats() {
        // The 3060 (all the short jobs, so eta 2) against a P4000 at 15 and
        // a card far past the slack; the CPU node still gets no chat.
        let priced = |p: &str, eta, gpu, load, price| JobBid { price_usd: price, ..bid(p, eta, gpu, Some(load)) };
        let bids = vec![
            priced("3060", 2, Some(true), 0.12, 0.0067),
            priced("p4000", 15, Some(true), 0.04, 0.0029),
            priced("slow-gpu", 40, Some(true), 0.03, 0.0031),
            priced("cpu", 77, None, 0.09, 0.0029),
        ];
        let wins = tally(bids, 1000, &Hints::default());
        assert!(wins["p4000"] > 150, "{wins:?}");
        assert!(wins["3060"] > wins["p4000"], "the faster card still leads: {wins:?}");
        assert_eq!((wins.get("slow-gpu"), wins.get("cpu")), (None, None), "{wins:?}");
    }

    #[test]
    fn a_shut_out_node_is_probed_now_and_then() {
        let now = 100 * PROBE_AFTER_MS;
        let mut b = vec![bid("fast", 3, None, Some(0.0)), bid("stale", 70, None, Some(0.0)), bid("busy", 70, None, Some(0.95))];
        let mut h = Hints { patient: true, now_ms: now, ..Hints::default() };
        rank_with(&mut b, SelectionPolicy::Smart, 600, &h);
        let probe = |h: &Hints, r: f64| probe_pick(&b, SelectionPolicy::Smart, 600, h, || r).map(|i| b[i].bidder_peer_id.clone());
        assert_eq!(probe(&h, 0.01).as_deref(), Some("stale"));
        assert_eq!(probe(&h, 0.5), None, "most auctions do not probe");
        h.last_won_ms.insert("stale".into(), now - 1000);
        assert_eq!(probe(&h, 0.01), None, "it was just measured");
        h.last_won_ms.clear();
        h.patient = false;
        assert_eq!(probe(&h, 0.01), None, "never a chat somebody waits on");
        // A 70 s node cannot take a job due in 100 s.
        h.patient = true;
        assert_eq!(probe_pick(&b, SelectionPolicy::Smart, 100, &h, || 0.01), None);
    }

    #[test]
    fn a_short_deadline_still_probes_unmeasured_nodes() {
        // 2026-12-25: page fetches due in 22 s, nodes quoting 27, 30 and the
        // 60 s placeholder. None was ever tried, so none was ever measured.
        let now = 100 * PROBE_AFTER_MS;
        let mut b = vec![
            bid("fast", 7, None, Some(0.0)),
            bid("old-average", 27, None, Some(0.0)),
            bid("unmeasured", 60, None, Some(0.0)),
            bid("too-slow", 61, None, Some(0.0)),
            bid("loaded", 30, None, Some(0.95)),
        ];
        let mut h = Hints { patient: true, now_ms: now, ..Hints::default() };
        h.last_won_ms.insert("fast".into(), now - 1000);
        rank_with(&mut b, SelectionPolicy::Smart, 22, &h);
        let mut tried = Vec::new();
        while let Some(i) = probe_pick(&b, SelectionPolicy::Smart, 22, &h, || 0.01) {
            let peer = b[i].bidder_peer_id.clone();
            h.last_won_ms.insert(peer.clone(), now);
            tried.push(peer);
        }
        tried.sort();
        assert_eq!(tried, ["old-average", "unmeasured"], "each is tried once, then waits its turn");
    }

    #[test]
    fn a_much_slower_bid_never_shares() {
        let bids = vec![bid("gpu", 8, Some(true), Some(0.0)), bid("cpu", 60, None, Some(0.0))];
        assert_eq!(tally(bids, 200, &Hints::default()).get("cpu"), None);
    }

    #[test]
    fn a_job_nobody_waits_on_is_shared_with_slower_nodes_too() {
        // 8 s against 40 s: a chat turn stays with the fast node, a patient
        // job (speech, an image, a crawl) is shared, the fast node most.
        let bids = || vec![bid("gpu", 8, Some(true), Some(0.0)), bid("cpu-a", 40, None, Some(0.0)), bid("cpu-b", 45, None, Some(0.0))];
        assert_eq!(tally(bids(), 300, &Hints::default()).len(), 1, "a chat turn is not sent to a node five times slower");
        let patient = Hints { patient: true, ..Hints::default() };
        let wins = tally(bids(), 3000, &patient);
        for peer in ["gpu", "cpu-a", "cpu-b"] {
            assert!(wins.get(peer).copied().unwrap_or(0) > 100, "{peer} got {wins:?}");
        }
        assert!(wins["gpu"] > wins["cpu-a"], "{wins:?}");
        // Past the patient ratio a bid still does not share.
        let far = vec![bid("gpu", 8, Some(true), Some(0.0)), bid("cpu", 60, None, Some(0.0))];
        assert_eq!(tally(far, 300, &patient).get("cpu"), None);
    }

    #[test]
    fn a_cheaper_bid_wins_more_of_the_draw_and_a_dearer_one_is_never_shut_out() {
        // Same ETA, same load: only the price differs.
        let mut cheap = bid("cheap", 10, None, Some(0.0));
        cheap.price_usd = 0.003;
        let mut dear = bid("dear", 10, None, Some(0.0));
        dear.price_usd = 0.006;
        let wins = tally(vec![dear.clone(), cheap.clone()], 3000, &Hints::default());
        assert!(wins["cheap"] > wins["dear"] + 500, "half the price, about twice the jobs: {wins:?}");
        assert!(wins["dear"] > 500, "{wins:?}");
        // A hundred times dearer keeps the floor share, not zero.
        dear.price_usd = 0.3;
        let wins = tally(vec![dear, cheap], 3000, &Hints::default());
        assert!(wins.get("dear").copied().unwrap_or(0) > 300, "{wins:?}");
        assert_eq!(price_weight(&bid("free", 10, None, None), 0.0), 1.0);
    }

    #[test]
    fn overloaded_and_downgrade_bids_stay_out() {
        let mut down = bid("small", 5, None, Some(0.0));
        down.fallback = Some(true);
        down.model = Some("qwen3:4b".into());
        let bids = vec![bid("asked", 8, None, Some(0.0)), bid("busy", 8, None, Some(0.95)), down];
        let wins = tally(bids, 200, &Hints::default());
        assert_eq!(wins.get("asked"), Some(&200), "{wins:?}");
    }

    #[test]
    fn a_preferred_top_bid_keeps_the_job() {
        let hints = Hints { preferred: vec!["warm".into()], ..Hints::default() };
        let bids = vec![bid("warm", 9, None, Some(0.0)), bid("other", 8, None, Some(0.0))];
        assert_eq!(tally(bids, 100, &hints).get("warm"), Some(&100));
    }

    #[test]
    fn cheapest_policy_is_untouched() {
        let mut b = vec![bid("a", 8, None, Some(0.0)), bid("b", 8, None, Some(0.0))];
        rank_with(&mut b, SelectionPolicy::Cheapest, 600, &Hints::default());
        assert_eq!(near_best(&b, SelectionPolicy::Cheapest, 600, &Hints::default()), vec![0]);
        assert_eq!(spread_pick(&b, SelectionPolicy::Cheapest, 600, &Hints::default(), lcg(1)), 0);
    }

    #[test]
    fn the_last_winner_weighs_less() {
        let mut last_won_ms = HashMap::new();
        last_won_ms.insert("a".to_string(), 2_000);
        last_won_ms.insert("b".to_string(), 1_000);
        let hints = Hints { last_won_ms, ..Hints::default() };
        let bids = vec![bid("a", 8, None, Some(0.0)), bid("b", 8, None, Some(0.0))];
        let wins = tally(bids, 600, &hints);
        assert!(wins["b"] > wins["a"], "{wins:?}");
    }

    #[test]
    fn empty_and_single() {
        assert!(near_best(&[], SelectionPolicy::Smart, 600, &Hints::default()).is_empty());
        let one = vec![bid("x", 8, None, None)];
        assert_eq!(spread_pick(&one, SelectionPolicy::Smart, 600, &Hints::default(), lcg(1)), 0);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn alt(mut b: JobBid, fallback: bool) -> JobBid {
        b.model = Some(if fallback { "qwen3:4b" } else { "qwen2.5:7b" }.into());
        b.fallback = Some(fallback);
        b
    }

    #[test]
    fn a_smaller_model_waits_while_an_idle_worker_serves_the_asked_for_one() {
        // Idle node with the asked-for model vs a much faster idle node with
        // an alternative: the asked-for model wins.
        let mut bids = vec![
            alt(bid("fast-small", 0.001, 10, Some(9000), Some(0.0)), true),
            alt(bid("idle-7b", 0.001, 90, Some(5000), Some(0.0)), false),
        ];
        rank(&mut bids, SelectionPolicy::Smart, 600);
        assert_eq!(bids[0].bidder_peer_id, "idle-7b");
    }

    #[test]
    fn a_free_smaller_model_beats_a_working_node_with_the_asked_for_one() {
        // Every 7b worker is busy (load 0.5, ETA stretched): the free node
        // with an alternative takes the plain-text prompt.
        let mut bids = vec![
            alt(bid("busy-7b", 0.001, 131, Some(12898), Some(0.5)), false),
            alt(bid("free-small", 0.001, 40, Some(4000), Some(0.0)), true),
        ];
        rank(&mut bids, SelectionPolicy::Smart, 600);
        assert_eq!(bids[0].bidder_peer_id, "free-small");
        // Old workers (no model fields) count as the asked-for model.
        let mut old = vec![bid("old-idle", 0.001, 90, Some(5000), Some(0.0)), alt(bid("free-small", 0.001, 10, Some(9000), Some(0.0)), true)];
        rank(&mut old, SelectionPolicy::Smart, 600);
        assert_eq!(old[0].bidder_peer_id, "old-idle");
    }

    fn bid(peer: &str, price: f64, eta: u64, bench: Option<u32>, load: Option<f32>) -> JobBid {
        JobBid {
            job_id: "j".into(),
            bidder_peer_id: peer.into(),
            bidder_did: None,
            price_usd: price,
            eta_seconds: eta,
            published_at_ms: 0,
            expires_at_ms: None,
            bench_score: bench,
            load,
            e2e: None,
            instance: None,
            model: None,
            fallback: None,
            gpu: None,
            warm: None,
        }
    }

    fn winner(mut bids: Vec<JobBid>, policy: SelectionPolicy) -> String {
        rank(&mut bids, policy, 900);
        bids[0].bidder_peer_id.clone()
    }

    #[test]
    fn most_capable_wins_over_cheaper() {
        let bids = vec![
            bid("slow-cheap", 0.10, 60, Some(5_000), Some(0.1)),
            bid("fast", 0.40, 60, Some(20_000), Some(0.1)),
        ];
        assert_eq!(winner(bids, SelectionPolicy::Smart), "fast");
    }

    #[test]
    fn measured_eta_beats_a_higher_bench_score() {
        // 2026-11-14: vienna (bench 4156, eta 301 s) beat bonita (bench 2452,
        // eta 60 s) and the job waited a minute before it moved.
        let bids = vec![
            bid("vienna", 0.006745, 301, Some(4_156), Some(0.0)),
            bid("bonita", 0.006, 60, Some(2_452), Some(0.0)),
        ];
        assert_eq!(winner(bids, SelectionPolicy::Smart), "bonita");
    }

    #[test]
    fn similar_etas_still_go_to_the_more_capable_node() {
        // 60 s vs 80 s is within 1.5x: the bench score decides.
        let bids = vec![
            bid("slow", 0.10, 60, Some(5_000), Some(0.1)),
            bid("fast", 0.40, 80, Some(20_000), Some(0.1)),
        ];
        assert_eq!(winner(bids, SelectionPolicy::Smart), "fast");
    }

    #[test]
    fn overloaded_capable_node_loses_to_free_one() {
        let bids = vec![
            bid("fast-busy", 0.20, 60, Some(20_000), Some(0.95)),
            bid("ok-free", 0.20, 60, Some(8_000), Some(0.2)),
        ];
        assert_eq!(winner(bids, SelectionPolicy::Smart), "ok-free");
    }

    #[test]
    fn eta_past_deadline_counts_as_overloaded() {
        let bids = vec![
            bid("fast-late", 0.20, 5_000, Some(20_000), Some(0.1)),
            bid("ok-on-time", 0.20, 120, Some(8_000), Some(0.1)),
        ];
        assert_eq!(winner(bids, SelectionPolicy::Smart), "ok-on-time");
    }

    #[test]
    fn all_overloaded_picks_least_loaded() {
        let bids = vec![
            bid("a", 0.20, 60, Some(20_000), Some(0.99)),
            bid("b", 0.20, 60, Some(5_000), Some(0.86)),
        ];
        assert_eq!(winner(bids, SelectionPolicy::Smart), "b");
    }

    #[test]
    fn near_equal_scores_fall_through_to_eta_then_price() {
        // 20_000 vs 20_500 is within 10%: same bucket, so ETA decides.
        let bids = vec![
            bid("a", 0.10, 300, Some(20_500), Some(0.1)),
            bid("b", 0.30, 60, Some(20_000), Some(0.1)),
        ];
        assert_eq!(winner(bids, SelectionPolicy::Smart), "b");
        let bids = vec![
            bid("a", 0.10, 60, Some(20_500), Some(0.1)),
            bid("b", 0.30, 60, Some(20_000), Some(0.1)),
        ];
        assert_eq!(winner(bids, SelectionPolicy::Smart), "a");
    }

    #[test]
    fn old_workers_without_fields_still_win_alone_and_rank_below_benchmarked() {
        assert_eq!(winner(vec![bid("old", 0.5, 60, None, None)], SelectionPolicy::Smart), "old");
        let bids = vec![bid("old", 0.1, 60, None, None), bid("new", 0.5, 60, Some(3_000), Some(0.0))];
        assert_eq!(winner(bids, SelectionPolicy::Smart), "new");
    }

    #[test]
    fn cheapest_policy_keeps_old_auction() {
        let bids = vec![
            bid("fast", 0.40, 60, Some(20_000), Some(0.1)),
            bid("cheap", 0.10, 60, Some(5_000), Some(0.99)),
        ];
        assert_eq!(winner(bids, SelectionPolicy::Cheapest), "cheap");
    }

    #[test]
    fn rank_counts_exact_ties_for_rotation() {
        let mut bids = vec![
            bid("a", 0.2, 60, Some(10_000), Some(0.1)),
            bid("b", 0.2, 60, Some(10_100), Some(0.1)),
            bid("c", 0.9, 60, Some(10_000), Some(0.1)),
        ];
        assert_eq!(rank(&mut bids, SelectionPolicy::Smart, 900), 2);
    }

    fn gpu(mut b: JobBid) -> JobBid {
        b.gpu = Some(true);
        b
    }

    fn hints(upgrades: &[&str], won: &[(&str, u64)]) -> Hints {
        Hints {
            upgrades: upgrades.iter().map(|m| m.to_string()).collect(),
            last_won_ms: won.iter().map(|(p, t)| (p.to_string(), *t)).collect(),
            preferred: Vec::new(),
            patient: false,
            now_ms: 0,
        }
    }

    fn prefer(peers: &[&str], won: &[(&str, u64)]) -> Hints {
        Hints { preferred: peers.iter().map(|p| p.to_string()).collect(), ..hints(&[], won) }
    }

    #[test]
    fn the_preferred_node_wins_over_its_peers_and_over_rotation() {
        // Two idle GPU nodes, same model. "warm" won most recently, so the
        // rotation would hand the job to "cold"; the preference keeps it warm.
        let warm = gpu(bid("warm", 0.002, 30, Some(1500), Some(0.0)));
        let cold = gpu(bid("cold", 0.001, 12, Some(1900), Some(0.0)));
        let h = prefer(&["warm"], &[("warm", 2_000), ("cold", 1_000)]);
        let mut bids = vec![cold.clone(), warm.clone()];
        let tied = rank_with(&mut bids, SelectionPolicy::Smart, 600, &h);
        assert_eq!(bids[0].bidder_peer_id, "warm");
        assert_eq!(tied, 1, "a preferred winner is never rotated away");
        // Without a preference the other one wins (rotation by last win).
        let mut bids = vec![warm.clone(), cold.clone()];
        rank_with(&mut bids, SelectionPolicy::Smart, 600, &hints(&[], &[("warm", 2_000), ("cold", 1_000)]));
        assert_eq!(bids[0].bidder_peer_id, "cold");
    }

    #[test]
    fn a_preference_never_beats_load_gpu_or_the_asked_for_model() {
        let h = prefer(&["warm"], &[]);
        // Overloaded preferred node: the free one wins.
        let mut bids = vec![gpu(bid("warm", 0.002, 30, Some(1500), Some(0.95))), gpu(bid("free", 0.002, 30, Some(1500), Some(0.0)))];
        rank_with(&mut bids, SelectionPolicy::Smart, 600, &h);
        assert_eq!(bids[0].bidder_peer_id, "free");
        // A preferred CPU node does not beat an idle GPU.
        let mut bids = vec![bid("warm", 0.001, 20, Some(9000), Some(0.0)), gpu(bid("gpu", 0.002, 25, Some(1400), Some(0.0)))];
        rank_with(&mut bids, SelectionPolicy::Smart, 600, &h);
        assert_eq!(bids[0].bidder_peer_id, "gpu");
        // A preferred node offering a smaller alternative is not preferred:
        // here only the preference could lift it over the rotation.
        let h = prefer(&["warm"], &[("warm", 2_000)]);
        let mut small = gpu(bid("warm", 0.002, 12, Some(1500), Some(0.2)));
        small.model = Some("small".into());
        small.fallback = Some(true);
        let mut exact = gpu(bid("exact", 0.002, 12, Some(1500), Some(0.2)));
        exact.model = Some("asked".into());
        exact.fallback = Some(false);
        let mut bids = vec![small, exact];
        rank_with(&mut bids, SelectionPolicy::Smart, 600, &h);
        assert_eq!(bids[0].bidder_peer_id, "exact");
    }

    #[test]
    fn an_idle_gpu_goes_before_cpu_bids() {
        // The CPU node has the better bench score and a similar ETA.
        let mut bids = vec![bid("cpu", 0.001, 20, Some(11264), Some(0.0)), gpu(bid("gpu", 0.002, 25, Some(1402), Some(0.0)))];
        rank(&mut bids, SelectionPolicy::Smart, 600);
        assert_eq!(bids[0].bidder_peer_id, "gpu");
        // Not when the GPU is overloaded.
        let mut bids = vec![bid("cpu", 0.001, 20, Some(11264), Some(0.0)), gpu(bid("gpu", 0.002, 25, Some(1402), Some(0.9)))];
        rank(&mut bids, SelectionPolicy::Smart, 600);
        assert_eq!(bids[0].bidder_peer_id, "cpu");
    }

    #[test]
    fn a_gpu_upgrade_does_not_wait_behind_an_idle_cpu_node() {
        // 2026-11-23: a chat for the 4B default. The CPU node serves the 4B,
        // the GPU answers with the 9B (flagged as an alternative).
        let mut cpu = bid("cpu-4b", 0.001, 67, Some(7254), Some(0.0));
        cpu.model = Some("4b".into());
        cpu.fallback = Some(false);
        let mut up = gpu(bid("gpu-9b", 0.002, 15, Some(1935), Some(0.0)));
        up.model = Some("9b".into());
        up.fallback = Some(true);
        let h = hints(&["9b"], &[]);
        let mut bids = vec![cpu.clone(), up.clone()];
        rank_with(&mut bids, SelectionPolicy::Smart, 600, &h);
        assert_eq!(bids[0].bidder_peer_id, "gpu-9b");
        // Without the hint the upgrade still waits (the old behaviour).
        let mut bids = vec![cpu.clone(), up.clone()];
        rank(&mut bids, SelectionPolicy::Smart, 600);
        assert_eq!(bids[0].bidder_peer_id, "cpu-4b");
        // A smaller model on a GPU still waits for the idle asked-for one,
        // and for an idle upgrade.
        let mut small = gpu(bid("gpu-1.5b", 0.001, 5, Some(1402), Some(0.0)));
        small.model = Some("1.5b".into());
        small.fallback = Some(true);
        let mut bids = vec![small.clone(), cpu];
        rank_with(&mut bids, SelectionPolicy::Smart, 600, &h);
        assert_eq!(bids[0].bidder_peer_id, "cpu-4b");
        let mut bids = vec![small, up];
        rank_with(&mut bids, SelectionPolicy::Smart, 600, &h);
        assert_eq!(bids[0].bidder_peer_id, "gpu-9b");
    }

    #[test]
    fn comparable_bids_take_turns() {
        // Two GPUs with similar ETAs: the higher bench score used to win
        // every job. Now the one that won longer ago goes first.
        let bids = || vec![gpu(bid("ours", 0.002, 20, Some(1935), Some(0.0))), gpu(bid("theirs", 0.002, 25, Some(1402), Some(0.0)))];
        let mut b = bids();
        rank_with(&mut b, SelectionPolicy::Smart, 600, &hints(&[], &[("ours", 2_000), ("theirs", 1_000)]));
        assert_eq!(b[0].bidder_peer_id, "theirs");
        let mut b = bids();
        rank_with(&mut b, SelectionPolicy::Smart, 600, &hints(&[], &[("ours", 2_000), ("theirs", 3_000)]));
        assert_eq!(b[0].bidder_peer_id, "ours");
        // A node that never won goes before one that has.
        let mut b = bids();
        rank_with(&mut b, SelectionPolicy::Smart, 600, &hints(&[], &[("ours", 2_000)]));
        assert_eq!(b[0].bidder_peer_id, "theirs");
        // A clearly faster node still wins whoever went last.
        let mut b = vec![bid("slow", 0.001, 90, Some(5000), Some(0.0)), bid("fast", 0.001, 20, Some(5000), Some(0.0))];
        rank_with(&mut b, SelectionPolicy::Smart, 600, &hints(&[], &[("fast", 9_000)]));
        assert_eq!(b[0].bidder_peer_id, "fast");
    }

    #[test]
    fn policy_parses() {
        assert_eq!("smart".parse::<SelectionPolicy>().unwrap(), SelectionPolicy::Smart);
        assert_eq!("cheapest".parse::<SelectionPolicy>().unwrap(), SelectionPolicy::Cheapest);
        assert!("nope".parse::<SelectionPolicy>().is_err());
    }
}
