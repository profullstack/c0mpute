//! Job dispatch over gossipsub.
//!
//! Workers subscribe to `c0mpute/jobs/<workload-type>` for each
//! workload they support. On an inbound `JobOffer`:
//!
//!   1. Reject if older than `MAX_OFFER_AGE`.
//!   2. Reject if any `required_capabilities` aren't in our advertised
//!      tag set.
//!   3. Reject if the deadline can't be met.
//!   4. Reject if we are full: no runner, runner queue full, no free
//!      compute slot, or already holding as many open bids as we have free
//!      capacity (each open bid is a job we could be handed).
//!   5. Private mode ([`crate::private`]): reject unless the signed
//!      publisher is the offer's buyer and that buyer is trusted.
//!   6. Otherwise: send a `JobBid` straight to the buyer
//!      ([`Libp2pNetwork::send_direct`]) and publish it on the same topic,
//!      with an ETA from queue depth x recent job time and an `expires_at_ms`.
//!      Either path reaching the buyer is enough; the gossip mesh alone lost
//!      every bid from NAT'd workers while it re-formed (bonita, 2026-11-09:
//!      57 of 57 bids published, 0 received).
//!
//! A worker that is draining for an update ([`c0mpute_update::draining`])
//! does not bid at all.
//!
//! End-to-end encrypted offers ([`crate::job_e2e`], DIP-0032) carry only a
//! public spec: filters judge that at bid time, and the bid carries a fresh
//! X25519 key signed by this node's identity. On winning, the worker fetches
//! the sealed spec from the buyer point to point, opens it, checks it
//! against the offer's commitment and public spec, runs the workload's filter
//! again on the whole spec, and only then hands the job to the runner (with
//! the key its result is sealed back under).
//!
//! The buyer side (publishing offers + collecting bids + accepting one)
//! lives in `c0mpute job submit` and is not part of the worker daemon.

use std::sync::Arc;
use std::time::Duration;

use c0mpute_net::topics::{JobAccept, JobBid, JobOffer, job_topic};
use c0mpute_net::{GossipMessage, Libp2pNetwork};
use tokio::sync::{broadcast, mpsc};
use tracing::{debug, info, warn};

use crate::pricing::{MarketLearner, PricingConfig};
use crate::runner::{AcceptedJob, WorkerLoad};

/// Reject job offers older than this — replay protection + freshness
/// guard.
pub const MAX_OFFER_AGE: Duration = Duration::from_secs(5 * 60);
/// How far ahead of our clock a peer's timestamp may be. Past this it is not
/// skew: a far-future time would never go stale.
pub const MAX_CLOCK_SKEW: Duration = Duration::from_secs(2 * 60);

/// Whether an offer published at `published_at_ms` (the buyer's clock) is
/// neither too old nor dated in the future.
pub(crate) fn offer_is_fresh(published_at_ms: u64, now_ms: u64) -> bool {
    now_ms.saturating_sub(published_at_ms) <= MAX_OFFER_AGE.as_millis() as u64
        && published_at_ms.saturating_sub(now_ms) <= MAX_CLOCK_SKEW.as_millis() as u64
}

/// Open bids remembered for learning the clearing price; reset when full
/// (auctions that never accept would otherwise pile up).
const MAX_OPEN_BIDS: usize = 1024;

/// How long a bid stands. The buyer picks a winner when its bid window
/// closes (8 s by default) and ignores bids past `expires_at_ms`; until
/// then the bid holds a unit of our capacity.
pub const BID_TTL: Duration = Duration::from_secs(60);

/// Clock-skew allowance: an accept that names us up to this long after our
/// bid expired is still honoured (the buyer judged expiry on its clock).
const ACCEPT_GRACE_MS: u64 = 10_000;

/// How long past the buyer's bid window a bid keeps reserving capacity. The
/// buyer picks its winner when the window closes; after that a bid we never
/// heard back on is almost certainly lost, and holding the slot for the full
/// [`BID_TTL`] stopped nodes bidding at all ("at capacity" with every slot
/// free). A late accept is still honoured; the runner queues it.
const RESERVE_GRACE_MS: u64 = 10_000;

/// Bid window assumed for offers from buyers that do not state one.
const DEFAULT_OFFER_WINDOW_MS: u64 = 8_000;

/// Longest a bid waits on its direct delivery to the buyer.
const DIRECT_BID_TIMEOUT: Duration = Duration::from_secs(3);

/// Accepts already handed to the runner, remembered so the same accept
/// arriving twice (direct and over gossip) runs once.
const MAX_SEEN_ACCEPTS: usize = 256;

/// ETA quoted before this workload has completed any job.
pub const DEFAULT_ETA_SECS: u64 = 60;
/// A job-time average not refreshed for this long no longer stops a bid.
pub const STALE_ESTIMATE: Duration = Duration::from_secs(15 * 60);

/// Upper bound on a quoted ETA.
const MAX_ETA_SECS: u64 = 24 * 60 * 60;

/// Spawn a per-workload subscriber. Listens on
/// `c0mpute/jobs/<workload_type>`:
///   - bids on every offer we're capable of fulfilling
///   - watches for accepts naming this peer-id, and forwards the
///     accepted job to `runner_tx` for execution.
pub fn run_worker_subscriber(
    net: Arc<Libp2pNetwork>,
    workload_type: String,
    advertised_tags: Vec<String>,
    runner_tx: Option<mpsc::Sender<AcceptedJob>>,
) {
    run_worker_subscriber_filtered(net, workload_type, advertised_tags, runner_tx, None)
}

/// Extra per-workload eligibility, checked after the capability tags and
/// before bidding (spec validation, "busy", etc.). `false` = don't bid.
pub type OfferFilter = Arc<dyn Fn(&JobOffer) -> bool + Send + Sync>;

/// [`run_worker_subscriber`] with an [`OfferFilter`].
pub fn run_worker_subscriber_filtered(
    net: Arc<Libp2pNetwork>,
    workload_type: String,
    advertised_tags: Vec<String>,
    runner_tx: Option<mpsc::Sender<AcceptedJob>>,
    filter: Option<OfferFilter>,
) {
    run_worker_subscriber_priced(net, workload_type, advertised_tags, runner_tx, filter, None)
}

/// [`run_worker_subscriber_filtered`] that bids with the operator's
/// [`PricingConfig`] (dynamic with a floor, or fixed) instead of the buyer's
/// cap. `None` keeps the cap-price bid.
pub fn run_worker_subscriber_priced(
    net: Arc<Libp2pNetwork>,
    workload_type: String,
    advertised_tags: Vec<String>,
    runner_tx: Option<mpsc::Sender<AcceptedJob>>,
    filter: Option<OfferFilter>,
    pricing: Option<PricingConfig>,
) {
    run_worker_subscriber_with_load(
        net,
        workload_type,
        advertised_tags,
        runner_tx,
        filter,
        pricing,
        None,
    )
}

/// [`run_worker_subscriber_priced`] that also knows the node's compute
/// slots and recent job times ([`WorkerLoad`]), so it stops bidding when no
/// slot is free and quotes a measured ETA. Without a load it still caps
/// open bids to the runner queue's free places.
pub fn run_worker_subscriber_with_load(
    net: Arc<Libp2pNetwork>,
    workload_type: String,
    advertised_tags: Vec<String>,
    runner_tx: Option<mpsc::Sender<AcceptedJob>>,
    filter: Option<OfferFilter>,
    pricing: Option<PricingConfig>,
    load: Option<WorkerLoad>,
) {
    tokio::spawn(async move {
        let topic = job_topic(&workload_type);
        if let Err(e) = net.subscribe(&topic).await {
            warn!(err = %e, %topic, "dispatch: subscribe failed");
            return;
        }
        info!(%topic, "dispatch: subscribed for workload");
        crate::job_control::serve(&net);

        let our_peer_id = net.peer_id().to_base58();
        // This node's bench score rides on every bid for smart routing;
        // re-read every 10 minutes so a fresh `c0mpute bench` shows up.
        let mut bench = BenchCache::default();
        let mut rx = net.messages();
        // What the market clears at, learned from accepts on auctions we
        // bid in, plus our open bids keyed by job_id. An accept is only
        // honoured when it matches a bid we actually placed.
        let mut market = MarketLearner::default();
        let mut open_bids: std::collections::HashMap<String, OpenBid> =
            std::collections::HashMap::new();
        let mut seen_accepts: std::collections::VecDeque<String> =
            std::collections::VecDeque::new();
        let mut twin_yielding = false;
        loop {
            let msg: GossipMessage = match rx.recv().await {
                Ok(m) => m,
                Err(broadcast::error::RecvError::Lagged(n)) => {
                    warn!(skipped = n, "dispatch: broadcast lagged");
                    continue;
                }
                Err(_) => return,
            };
            if msg.topic != topic {
                continue;
            }
            // Try parse as JobOffer first, then JobAccept. (Bids and
            // receipts also flow on this topic; we ignore them — bids
            // are what we PUBLISH, receipts are for the buyer.)
            if let Ok(offer) = serde_json::from_slice::<JobOffer>(&msg.data) {
                if offer.workload_type != workload_type {
                    continue;
                }
                // A job id is a UUID, as every buyer mints it. Runners build
                // paths and container names from it, so nothing else gets a bid.
                if !crate::runner::valid_job_id(&offer.job_id) {
                    debug!(buyer = %offer.buyer_peer_id, "dispatch: offer's job id is not a UUID, not bidding");
                    continue;
                }
                // Plaintext offers are served for one release more (DIP-0032).
                if offer.e2e.is_none() && !crate::job_e2e::serves_plaintext_offers() {
                    debug!(job_id = %offer.job_id, "dispatch: plaintext offer refused (e2e only)");
                    continue;
                }
                // Private mode: only trusted buyers (by signed publisher).
                if !crate::private::current().admits(&msg, &offer, &our_peer_id) {
                    debug!(job_id = %offer.job_id, buyer = %offer.buyer_peer_id, "dispatch: private mode, buyer not trusted");
                    continue;
                }
                // Builds run the buyer's Dockerfile: trusted buyers only
                // unless the operator opened the role ([containers] open).
                if offer.workload_type == crate::container_run::WORKLOAD
                    && !crate::container_run::admits_buyer(&msg, &offer, &our_peer_id)
                {
                    debug!(job_id = %offer.job_id, buyer = %offer.buyer_peer_id, "dispatch: container.run buyer not trusted");
                    continue;
                }
                if let Some(f) = &filter {
                    if !f(&offer) {
                        debug!(job_id = %offer.job_id, "dispatch: offer filtered out");
                        continue;
                    }
                }
                // No runner means nothing could execute a win: don't bid.
                let Some(tx) = runner_tx.as_ref() else {
                    debug!(job_id = %offer.job_id, "dispatch: no runner wired, not bidding");
                    continue;
                };
                // Nowhere to put a result: winning would only waste the work.
                if crate::activity::no_room_for_results() {
                    debug!(job_id = %offer.job_id, "dispatch: the disk is too full to keep a result, not bidding");
                    continue;
                }
                // This node's recent jobs of this workload failed: let other
                // nodes take it for a while (see `activity::note_outcome`).
                if let Some(left) = crate::activity::bid_paused(&workload_type) {
                    debug!(job_id = %offer.job_id, left_secs = left.as_secs(), "dispatch: recent jobs failed here, backing off");
                    continue;
                }
                // The buyer cannot be charged for this job (no account, or no
                // money): do not work for it. See `payable`.
                if !crate::payable::may_bid(&offer, &our_peer_id) {
                    debug!(job_id = %offer.job_id, buyer = %offer.buyer_peer_id, "dispatch: buyer cannot pay for this job, not bidding");
                    continue;
                }
                // Another process runs this identity and is newer: let it
                // take the work, so no job is split between the two.
                crate::twin::log_resume_if_cleared(net.instance_id(), &mut twin_yielding);
                if twin_yielding {
                    debug!(job_id = %offer.job_id, "dispatch: a newer twin runs this identity, not bidding");
                    continue;
                }
                // Paused from the operator's fleet (c0mpute.com, `c0mpute fleet pause`).
                if crate::fleet_pause::paused() {
                    debug!(job_id = %offer.job_id, "dispatch: paused by the operator's fleet, not bidding");
                    continue;
                }
                // Restarting into an update: finish what we hold, take nothing new.
                if c0mpute_update::draining() {
                    debug!(job_id = %offer.job_id, "dispatch: draining for an update, not bidding");
                    continue;
                }
                let now = unix_ms();
                open_bids.retain(|_, b| b.honourable(now));
                // The buyer re-sent an offer we already bid on (it heard
                // nothing): re-send the same bid, without reserving more.
                if let Some(bid) = open_bids.get(&offer.job_id) {
                    if bid.reserves(now) {
                        if let Some(payload) = bid.payload.clone() {
                            spawn_deliver_bid(net.clone(), topic.clone(), &offer, payload);
                        }
                        continue;
                    }
                }
                let reserving = open_bids.values().filter(|b| b.reserves(now)).count();
                let capacity = Capacity::of(tx, load.as_ref());
                if !capacity.can_bid(reserving) {
                    debug!(
                        job_id = %offer.job_id,
                        open_bids = reserving,
                        ?capacity,
                        "dispatch: at capacity, not bidding"
                    );
                    continue;
                }
                // Jobs already running share this box with the new one.
                let busy = capacity
                    .free_slots
                    .map(|free| capacity.total_slots.saturating_sub(free))
                    .unwrap_or(0);
                // Inference offers may accept alternatives: which model we
                // would answer with, and whether it is one (see routing).
                let pick = if offer.workload_type == crate::inference::WORKLOAD {
                    crate::inference::bid_model(&offer)
                } else {
                    None
                };
                let mut eta = eta_seconds_busy(
                    capacity.queued,
                    busy,
                    capacity.total_slots,
                    load.as_ref().and_then(WorkerLoad::recent_job_duration),
                );
                // The whole host, not only our slots (#503): a box whose load
                // average is over its cores, that is swapping, that runs a CPU
                // render on the same cores, or whose runtime just timed out
                // does not bid; a busy one says so and quotes a longer ETA.
                let mut host_load = 0.0f32;
                let mut eta_factor = 1.0f64;
                if offer.workload_type == crate::inference::WORKLOAD {
                    let host = crate::host_pressure::HostPressure::probe(crate::inference::answers_on_gpu());
                    match host.verdict() {
                        crate::host_pressure::Verdict::Decline(why) => {
                            debug!(job_id = %offer.job_id, load_1m = host.load_1m, cpus = host.cpus, why, "dispatch: host too busy for a chat, not bidding");
                            continue;
                        }
                        crate::host_pressure::Verdict::Bid { load, eta_factor: f } => {
                            host_load = load;
                            eta_factor = f;
                        }
                    }
                }
                // Any other CPU job shares the cores with whatever the box is
                // doing, ours or not: say how full it is and how much longer
                // that makes the job. It ranks bids; it never refuses one.
                if offer.workload_type != crate::inference::WORKLOAD && !runs_on_gpu(&offer.workload_type) {
                    let (load, factor) = crate::capacity::bid_pressure(crate::capacity::load_per_cpu());
                    host_load = load;
                    eta = stretch_eta(eta, factor);
                }
                // A chat must fit the generation timeout once it reaches the
                // runtime, including requests other local users have queued
                // there; a node that cannot answer in time does not bid.
                if offer.workload_type == crate::inference::WORKLOAD {
                    eta = stretch_eta(eta, eta_factor);
                    let per_job = load
                        .as_ref()
                        .and_then(WorkerLoad::recent_job_duration)
                        .map(|d| d.as_secs_f64())
                        .unwrap_or(DEFAULT_ETA_SECS as f64)
                        * eta_factor;
                    let (wait, fits) = crate::inference::runtime_eta(crate::inference::external_busy(), capacity.total_slots, per_job);
                    // The average only moves when a job finishes here, so an
                    // over-limit one would refuse every offer forever (and is
                    // kept across restarts). Once it is stale, bid anyway with
                    // the slow ETA: routing ranks it below every faster node,
                    // so it only wins when nobody quicker is free, and that job
                    // measures the box again. Repeated failures still pause
                    // bidding (`activity::bid_paused`).
                    let stale = load.as_ref().is_some_and(|l| l.estimate_stale(STALE_ESTIMATE));
                    if !fits && stale && wait == 0 {
                        debug!(job_id = %offer.job_id, per_job_secs = per_job as u64, "dispatch: slow job-time estimate is stale, bidding to re-measure");
                    } else if !fits {
                        debug!(job_id = %offer.job_id, per_job_secs = per_job as u64, local_queue_secs = wait,
                            max = crate::inference::MAX_BID_RUNTIME_SECS, "dispatch: this runtime would not answer in time, not bidding");
                        continue;
                    }
                    eta = eta.saturating_add(wait).min(MAX_ETA_SECS);
                }
                // Tags that appear after boot (inference models) are read
                // live, not from the snapshot this subscriber started with.
                let live = live_tags(&workload_type, &advertised_tags, &crate::inference::ready_models());
                if let Some((price, expires_at_ms, payload, session)) = handle_offer(
                    &net,
                    &topic,
                    &offer,
                    &live,
                    pricing.as_ref(),
                    queue_load(tx),
                    &market,
                    eta,
                    bench.get(),
                    bid_load(capacity.load_fraction(queue_load(tx)), host_load),
                    pick,
                )
                .await
                {
                    // Idle-donation workloads stand down while a bid stands.
                    crate::activity::note_bid(expires_at_ms);
                    if open_bids.len() >= MAX_OPEN_BIDS {
                        open_bids.clear();
                    }
                    open_bids.insert(
                        offer.job_id.clone(),
                        OpenBid {
                            cap: offer.max_price_usd,
                            price,
                            buyer_peer_id: offer.buyer_peer_id.clone(),
                            spec_inline: offer.spec_inline.clone(),
                            external_ref: offer.external_ref.clone(),
                            expires_at_ms,
                            reserve_until_ms: reserve_until(&offer, now, expires_at_ms),
                            payload: Some(payload),
                            e2e: session.map(|s| (Arc::new(s), Arc::new(offer.clone()))),
                        },
                    );
                }
                continue;
            }
            if let Ok(accept) = serde_json::from_slice::<JobAccept>(&msg.data) {
                if accept.workload_type != workload_type {
                    continue;
                }
                if !crate::runner::valid_job_id(&accept.job_id) {
                    continue;
                }
                // Only the buyer that published the offer may accept it.
                // Gossipsub runs Signed + Strict, so `msg.source` is the
                // authenticated publisher and cannot be spoofed.
                if !crate::buyer::source_matches_claim(&msg, &accept.buyer_peer_id) {
                    warn!(job_id = %accept.job_id, "dispatch: discarding accept, gossip source is not the claimed buyer");
                    continue;
                }
                let won = accept.winning_bidder_peer_id == our_peer_id;
                // The same accept arrives directly and over gossip. A job can
                // be accepted twice: re-awarded to the next bidder when the
                // first winner's twin answered (see `buyer`).
                let accept_key = format!("{}/{}", accept.job_id, accept.winning_bidder_peer_id);
                if seen_accepts.contains(&accept_key) {
                    continue;
                }
                let Some(bid) = open_bids.get(&accept.job_id) else {
                    if won {
                        warn!(job_id = %accept.job_id, "dispatch: discarding accept for a job we never bid on");
                    }
                    continue;
                };
                if let Err(reason) = bid.matches(&accept, unix_ms()) {
                    warn!(job_id = %accept.job_id, reason, "dispatch: discarding accept that does not match our bid");
                    continue;
                }
                if seen_accepts.len() >= MAX_SEEN_ACCEPTS {
                    seen_accepts.pop_front();
                }
                seen_accepts.push_back(accept_key);
                if !won {
                    // Lost: the bid stops holding capacity, but stays
                    // honourable for a re-award until it expires.
                    if let Some(bid) = open_bids.get_mut(&accept.job_id)
                        && bid.reserve_until_ms != 0
                    {
                        bid.reserve_until_ms = 0;
                        market.observe(bid.cap, bid.price, accept.agreed_price_usd, false);
                    }
                    debug!(
                        job_id = %accept.job_id,
                        winner = %accept.winning_bidder_peer_id,
                        "dispatch: accept for someone else"
                    );
                    continue;
                }
                if !bid.pays(&accept) {
                    warn!(job_id = %accept.job_id, bid = bid.price, agreed = accept.agreed_price_usd, "dispatch: discarding accept that pays less than our bid");
                    continue;
                }
                let Some(bid) = open_bids.remove(&accept.job_id) else { continue };
                market.observe(bid.cap, bid.price, accept.agreed_price_usd, true);
                debug!(job_id = %accept.job_id, cleared = accept.agreed_price_usd, share = market.share, "dispatch: market price learned");
                // The buyer kept another process's bid under our peer id:
                // that process runs the job, not this one. Say so at once, so
                // the buyer re-awards instead of waiting or failing the job.
                if let Some(theirs) = accept.winning_instance.as_deref()
                    && theirs != net.instance_id()
                {
                    crate::twin::note(net.instance_id(), Some(theirs), "accept named another instance");
                    warn!(job_id = %accept.job_id, twin = theirs, "dispatch: accept is for a twin running this identity, not running it");
                    crate::runner::publish_twin_fault(&net, &accept).await;
                    continue;
                }
                let Some(tx) = runner_tx.as_ref() else {
                    warn!(
                        job_id = %accept.job_id,
                        "dispatch: won bid but no runner wired for this workload"
                    );
                    continue;
                };
                info!(
                    job_id = %accept.job_id,
                    "dispatch: we won — forwarding to runner"
                );
                crate::activity::job_started(&accept.job_id);
                // Its buyer can ask where it stands (or cancel it) after a
                // restart (`job_control`).
                crate::job_control::running(&accept.job_id, &accept.buyer_peer_id);
                if let Some((session, offer)) = bid.e2e {
                    // Fetching the sealed spec takes a round trip to the
                    // buyer: never in the loop that reads offers.
                    spawn_open_e2e(net.clone(), tx.clone(), filter.clone(), session, offer, accept);
                    continue;
                }
                if let Err(e) = tx.send(AcceptedJob { accept }).await {
                    warn!(err = %e, "dispatch: runner channel closed");
                }
                continue;
            }
        }
    });
}

/// A bid we published and are waiting to hear back on.
#[derive(Clone, Debug)]
pub(crate) struct OpenBid {
    pub cap: f64,
    pub price: f64,
    pub buyer_peer_id: String,
    pub spec_inline: Option<serde_json::Value>,
    pub external_ref: Option<String>,
    pub expires_at_ms: u64,
    /// Until when this bid counts against our capacity (see
    /// [`RESERVE_GRACE_MS`]); never past `expires_at_ms + ACCEPT_GRACE_MS`.
    pub reserve_until_ms: u64,
    /// The serialized bid, re-sent if the buyer re-sends its offer.
    pub payload: Option<Vec<u8>>,
    /// For a bid on an e2e offer: our X25519 secret for it and the offer.
    pub e2e: Option<(Arc<crate::job_e2e::WorkerSession>, Arc<JobOffer>)>,
}

impl OpenBid {
    /// Whether an accept for this bid would still be honoured.
    pub(crate) fn honourable(&self, now_ms: u64) -> bool {
        now_ms <= self.expires_at_ms.saturating_add(ACCEPT_GRACE_MS)
    }

    /// Whether this bid still counts against our capacity.
    pub(crate) fn reserves(&self, now_ms: u64) -> bool {
        now_ms <= self.reserve_until_ms && self.honourable(now_ms)
    }

    /// An accept is only honoured when it comes from the offer's buyer,
    /// carries exactly the spec and `external_ref` we bid on, stays within
    /// the cap, and arrives while the bid stands.
    pub(crate) fn matches(&self, accept: &JobAccept, now_ms: u64) -> Result<(), &'static str> {
        if accept.buyer_peer_id != self.buyer_peer_id {
            return Err("buyer differs from the offer");
        }
        if self.e2e.is_some() {
            // The spec comes sealed after the accept, never on it.
            if accept.e2e != Some(c0mpute_net::topics::JOB_E2E_VERSION) || accept.spec_inline.is_some() {
                return Err("e2e offer answered by a plaintext accept");
            }
        } else if accept.spec_inline != self.spec_inline {
            return Err("spec differs from the offer we bid on");
        }
        if accept.external_ref != self.external_ref {
            return Err("external_ref differs from the offer we bid on");
        }
        if !self.honourable(now_ms) {
            return Err("our bid expired before the accept arrived");
        }
        if !accept.agreed_price_usd.is_finite()
            || accept.agreed_price_usd < 0.0
            || accept.agreed_price_usd > self.cap
        {
            return Err("agreed price outside the offer cap");
        }
        Ok(())
    }

    /// Whether an accept that names us pays what we asked. A buyer may pay
    /// more than the bid, never less: the bid is the price we agreed to.
    pub(crate) fn pays(&self, accept: &JobAccept) -> bool {
        accept.agreed_price_usd + 1e-9 >= self.price
    }
}

/// How full the runner's queue is: 0.0 empty, 1.0 full.
fn queue_load(tx: &mpsc::Sender<AcceptedJob>) -> f64 {
    let max = tx.max_capacity();
    if max == 0 {
        return 0.0;
    }
    (max - tx.capacity()) as f64 / max as f64
}

/// The local `c0mpute bench` score, read from disk at most every 10 minutes.
#[derive(Default)]
struct BenchCache {
    score: Option<u32>,
    read_at: Option<std::time::Instant>,
}

impl BenchCache {
    fn get(&mut self) -> Option<u32> {
        let stale = self
            .read_at
            .is_none_or(|t| t.elapsed() > Duration::from_secs(600));
        if stale {
            self.score = crate::capabilities::local_bench_score();
            self.read_at = Some(std::time::Instant::now());
        }
        self.score
    }
}

/// What this workload can take on right now.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Capacity {
    /// Accepted jobs waiting in the runner channel for a compute slot.
    pub queued: usize,
    /// Free places in the runner channel.
    pub queue_free: usize,
    /// Free node-wide compute slots; `None` when this subscriber has no
    /// slot accounting (the queue alone then bounds it).
    pub free_slots: Option<usize>,
    pub total_slots: usize,
}

impl Capacity {
    fn of(tx: &mpsc::Sender<AcceptedJob>, load: Option<&WorkerLoad>) -> Self {
        let queue_free = tx.capacity();
        Self {
            queued: tx.max_capacity().saturating_sub(queue_free),
            queue_free,
            free_slots: load.map(WorkerLoad::free_slots),
            total_slots: load.map(WorkerLoad::total_slots).unwrap_or(1),
        }
    }

    /// How many jobs we could start now without overbooking: free slots not
    /// already spoken for by queued jobs, never more than the queue holds.
    pub fn budget(&self) -> usize {
        let idle = self
            .free_slots
            .map(|free| free.saturating_sub(self.queued))
            .unwrap_or(usize::MAX);
        idle.min(self.queue_free)
    }

    /// How busy this workload's node is, 0.0 idle .. 1.0 saturated, for
    /// smart routing on the buyer: busy slots plus queued jobs over total
    /// slots, or the runner queue's fill when there is no slot accounting.
    pub fn load_fraction(&self, queue_fill: f64) -> f32 {
        match self.free_slots {
            Some(free) if self.total_slots > 0 => {
                let busy = self.total_slots.saturating_sub(free) + self.queued;
                (busy as f32 / self.total_slots as f32).clamp(0.0, 1.0)
            }
            _ => (queue_fill as f32).clamp(0.0, 1.0),
        }
    }

    /// Bid only while open bids (each a job we could be handed) stay under
    /// the budget.
    pub fn can_bid(&self, open_bids: usize) -> bool {
        open_bids < self.budget()
    }
}

/// Seconds until a job won now would finish: the queue ahead of it drains
/// `total_slots` at a time, then it runs, each wave taking about the recent
/// average job time ([`DEFAULT_ETA_SECS`] before any job has completed).
pub(crate) fn eta_seconds(queued: usize, total_slots: usize, recent: Option<Duration>) -> u64 {
    eta_seconds_busy(queued, 0, total_slots, recent)
}

/// [`eta_seconds`] on a node already running `busy` jobs: they share the box
/// with the new one, so each running job stretches it by 1/`total_slots`
/// (an idle node quotes its plain recent time, a half-busy one 1.5x). Before
/// this a working node quoted the same ETA as an idle one and kept winning.
pub(crate) fn eta_seconds_busy(queued: usize, busy: usize, total_slots: usize, recent: Option<Duration>) -> u64 {
    let slots = total_slots.max(1);
    let contention = 1.0 + busy.min(slots) as f64 / slots as f64;
    let plain = eta_plain(queued, total_slots, recent);
    ((plain as f64 * contention).ceil() as u64).clamp(1, MAX_ETA_SECS)
}

fn eta_plain(queued: usize, total_slots: usize, recent: Option<Duration>) -> u64 {
    let per_job = recent
        .map(|d| d.as_secs_f64())
        .filter(|s| *s > 0.0)
        .unwrap_or(DEFAULT_ETA_SECS as f64);
    let waves = (queued / total_slots.max(1)) as f64 + 1.0;
    ((per_job * waves).ceil() as u64).clamp(1, MAX_ETA_SECS)
}

/// `eta` on a host whose load slows every job by `factor` (>= 1.0).
pub(crate) fn stretch_eta(eta: u64, factor: f64) -> u64 {
    if !factor.is_finite() || factor <= 1.0 {
        return eta;
    }
    ((eta as f64 * factor).ceil() as u64).clamp(1, MAX_ETA_SECS)
}

/// Workloads that mostly run on a GPU, where the CPU's load says little.
fn runs_on_gpu(workload: &str) -> bool {
    matches!(workload, "video.txt2vid" | "video.img2vid" | "music.txt2music")
}

/// The load a bid states: the busier of this workload's slots and the host as
/// a whole. vienna bid `load=0.0` at a load average of 22 on 16 cores (#503).
pub(crate) fn bid_load(slots: f32, host: f32) -> f32 {
    slots.max(host).clamp(0.0, 1.0)
}

/// Until when a bid placed at `now_ms` on `offer` reserves capacity: the
/// buyer's bid window (as stated on the offer, else the default) plus
/// [`RESERVE_GRACE_MS`], never past the bid's own honour period.
pub(crate) fn reserve_until(offer: &JobOffer, now_ms: u64, expires_at_ms: u64) -> u64 {
    let window = offer
        .bid_window_ms
        .unwrap_or(DEFAULT_OFFER_WINDOW_MS)
        .min(BID_TTL.as_millis() as u64);
    // The window runs from when the buyer published, not from when we saw it.
    // A publish time ahead of our clock (the buyer's word) never stretches it.
    let window_end = offer.published_at_ms.min(now_ms).max(now_ms.saturating_sub(window)).saturating_add(window);
    window_end.saturating_add(RESERVE_GRACE_MS).min(expires_at_ms.saturating_add(ACCEPT_GRACE_MS))
}

/// Send a bid to the buyer over both paths, in the background so the offer
/// loop never waits on a slow dial: straight to the buyer (dialing one of the
/// public addresses it put on the offer, else by peer id), and on the gossip
/// topic. Logs which path worked.
fn spawn_deliver_bid(net: Arc<Libp2pNetwork>, topic: String, offer: &JobOffer, payload: Vec<u8>) {
    let job_id = offer.job_id.clone();
    let buyer = offer.buyer_peer_id.parse::<c0mpute_net::PeerId>().ok();
    let addrs = crate::reachability::dialable_buyer_addrs(&offer.buyer_addrs, &offer.buyer_peer_id);
    tokio::spawn(async move {
        let gossip = net.publish(&topic, payload.clone()).await;
        let mut direct = Err(anyhow::anyhow!("buyer peer id does not parse"));
        if let Some(buyer) = buyer {
            for addr in addrs {
                net.add_peer_address(buyer, without_p2p(addr)).await;
            }
            for attempt in 0..2 {
                let started = std::time::Instant::now();
                direct = net
                    .send_direct(buyer, &topic, &payload, DIRECT_BID_TIMEOUT)
                    .await;
                // A quick failure (dial refused, no route yet) is worth one
                // more try inside the buyer's window; a timeout is not.
                if direct.is_ok() || attempt == 1 || started.elapsed() > Duration::from_secs(1) {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(300)).await;
            }
        }
        match (&gossip, &direct) {
            (_, Ok(())) => info!(%job_id, gossip = gossip.is_ok(), "dispatch: bid delivered to the buyer"),
            (Ok(()), Err(e)) => info!(%job_id, direct_err = %e, "dispatch: bid published on gossip only"),
            (Err(g), Err(d)) => warn!(%job_id, gossip_err = %g, direct_err = %d, "dispatch: bid not delivered on either path"),
        }
    });
}

/// A multiaddr without its trailing `/p2p/<id>` (Kad keys addresses by peer).
fn without_p2p(mut addr: c0mpute_net::Multiaddr) -> c0mpute_net::Multiaddr {
    if matches!(addr.iter().last(), Some(c0mpute_net::Protocol::P2p(_))) {
        addr.pop();
    }
    addr
}

fn unix_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// The tag set an offer is matched against: the subscriber's boot snapshot,
/// with the inference role and model tags replaced by what the runtime lists
/// now. The runtime is probed after the subscriber starts (and the house
/// llama-server may install later still), so the snapshot never had them and
/// every inference offer was refused as missing capabilities.
pub(crate) fn live_tags(workload_type: &str, advertised: &[String], inference_models: &[String]) -> Vec<String> {
    let mut tags = advertised.to_vec();
    // Model host: bid only while the runtime answers, with the models it holds now.
    if crate::model_host::Task::from_workload(workload_type).is_some() || workload_type == crate::model_host::WORKLOAD_LOAD {
        tags.retain(|t| {
            t.as_str() != crate::model_host::ROLE_TAG
                && !t.starts_with(crate::model_host::TASK_TAG_PREFIX)
                && !t.starts_with(crate::model_host::WARM_TAG_PREFIX)
                && !t.starts_with(crate::model_host::CACHED_TAG_PREFIX)
        });
        tags.extend(crate::model_host::role_tags());
    }
    if workload_type == crate::inference::WORKLOAD {
        let role = crate::inference::ROLE_TAG;
        let model_prefix = crate::inference::model_tag("");
        tags.retain(|t| t.as_str() != role && !t.starts_with(&model_prefix));
        tags.retain(|t| t.as_str() != crate::inference::ACCEPT_TAG && t.as_str() != crate::inference::BIG_PROMPT_TAG);
        if !inference_models.is_empty() {
            tags.push(role.to_string());
            // Offers that accept alternative models require this tag (0.3.71).
            // It has to be added here: the boot snapshot predates the runtime's
            // model list, so it never carried it and widened offers got no bids.
            tags.push(crate::inference::ACCEPT_TAG.to_string());
            tags.push(crate::inference::BIG_PROMPT_TAG.to_string());
            tags.extend(inference_models.iter().map(|m| crate::inference::model_tag(m)));
        }
    }
    tags
}

/// The offer's required tags this worker does not advertise. Empty: eligible.
pub(crate) fn missing_capabilities<'a>(offer: &'a JobOffer, advertised_tags: &[String]) -> Vec<&'a String> {
    offer
        .required_capabilities
        .iter()
        .filter(|c| !crate::job_e2e::implicit_tag(c) && !advertised_tags.iter().any(|a| a == *c))
        .collect()
}

async fn handle_offer(
    net: &Arc<Libp2pNetwork>,
    topic: &str,
    offer: &JobOffer,
    advertised_tags: &[String],
    pricing: Option<&PricingConfig>,
    load: f64,
    market: &MarketLearner,
    eta_seconds: u64,
    bench_score: Option<u32>,
    bid_load: f32,
    pick: Option<(String, bool)>,
) -> Option<(f64, u64, Vec<u8>, Option<crate::job_e2e::WorkerSession>)> {
    let now_ms = unix_ms();
    if !offer_is_fresh(offer.published_at_ms, now_ms) {
        debug!(job_id = %offer.job_id, "dispatch: ignoring stale or future-dated offer");
        return None;
    }
    if offer.deadline_unix_ms < now_ms {
        debug!(job_id = %offer.job_id, "dispatch: deadline already passed");
        return None;
    }
    if offer
        .external_ref
        .as_deref()
        .is_some_and(|r| !c0mpute_net::topics::valid_external_ref(r))
    {
        debug!(job_id = %offer.job_id, "dispatch: malformed external_ref, not bidding");
        return None;
    }
    // Capability check (an adult offer requires `c0mpute:adult`, which only
    // an opted-in worker advertises).
    let missing = missing_capabilities(offer, advertised_tags);
    if !missing.is_empty() {
        debug!(
            job_id = %offer.job_id,
            ?missing,
            "dispatch: not eligible (missing capabilities)"
        );
        return None;
    }

    // The operator's listing prices the bid (dynamic by queue load, never
    // under their floor); without one, bid the buyer's cap.
    let price_usd = match pricing {
        Some(p) => match p.quote_in_market(offer.max_price_usd, load, market) {
            Some(price) => price,
            None => {
                debug!(job_id = %offer.job_id, cap = offer.max_price_usd, min = p.min_usd, "dispatch: cap under our floor, not bidding");
                return None;
            }
        },
        None => offer.max_price_usd,
    };
    // A fresh X25519 key for this one job, signed by our identity.
    let (session, e2e) = match offer.e2e.as_ref() {
        Some(_) => match crate::job_e2e::WorkerSession::for_offer(net, offer) {
            Ok((s, mut e)) => {
                // So the buyer can push the sealed spec to us directly.
                e.addrs = crate::reachability::own_hint_addrs(net).await;
                (Some(s), Some(e))
            }
            Err(e) => {
                debug!(job_id = %offer.job_id, err = %e, "dispatch: cannot bid on this e2e offer");
                return None;
            }
        },
        None => (None, None),
    };
    let expires_at_ms = now_ms + BID_TTL.as_millis() as u64;
    let bid = JobBid {
        job_id: offer.job_id.clone(),
        bidder_peer_id: net.peer_id().to_base58(),
        bidder_did: None,
        price_usd,
        eta_seconds,
        published_at_ms: now_ms,
        expires_at_ms: Some(expires_at_ms),
        bench_score,
        load: Some(bid_load),
        e2e,
        instance: Some(net.instance_id().to_string()),
        model: pick.as_ref().map(|(m, _)| m.clone()),
        fallback: pick.as_ref().map(|(_, f)| *f),
        gpu: (offer.workload_type == crate::inference::WORKLOAD && crate::inference::answers_on_gpu()).then_some(true),
        warm: (offer.workload_type == crate::inference::WORKLOAD && pick.as_ref().is_some_and(|(m, _)| crate::inference::is_warm(m))).then_some(true),
    };
    let payload = match serde_json::to_vec(&bid) {
        Ok(b) => b,
        Err(e) => {
            warn!(err = %e, "dispatch: serialize bid");
            return None;
        }
    };
    info!(
        job_id = %offer.job_id,
        price = bid.price_usd,
        eta_s = bid.eta_seconds,
        "dispatch: bid placed"
    );
    spawn_deliver_bid(net.clone(), topic.to_string(), offer, payload.clone());
    Some((price_usd, expires_at_ms, payload, session))
}

/// Won an e2e job: fetch and open the sealed spec, check it, re-run the
/// workload's filter on the whole spec, then hand the job to the runner with
/// its result key. Any failure ends the job with a Failed receipt, so the
/// buyer re-auctions at once instead of waiting out its timeout. Nothing
/// about the spec's content is logged.
fn spawn_open_e2e(
    net: Arc<Libp2pNetwork>,
    tx: mpsc::Sender<AcceptedJob>,
    filter: Option<OfferFilter>,
    session: Arc<crate::job_e2e::WorkerSession>,
    offer: Arc<JobOffer>,
    mut accept: JobAccept,
) {
    tokio::spawn(async move {
        let opened = session.open_accept(&net, &offer, &accept).await;
        drop(session);
        let refused = match opened {
            Ok((spec, key)) => {
                let full = crate::job_e2e::opened_offer(&offer, spec);
                if filter.as_ref().is_none_or(|f| f(&full)) {
                    accept.spec_inline = full.spec_inline;
                    accept.result_key = Some(key);
                    if let Err(e) = tx.send(AcceptedJob { accept }).await {
                        warn!(err = %e, "dispatch: runner channel closed");
                    }
                    return;
                }
                "the sealed spec does not pass this workload's checks".to_string()
            }
            Err(e) => {
                let reason = format!("{e:#}");
                // Sealed to a key this process never made: a twin with our
                // peer id bid too and the buyer kept its bid. Not our job and
                // not a compute fault. Old buyers name no instance on the
                // accept: stay silent so they wait for the twin's receipt
                // rather than take ours as the result.
                if crate::job_e2e::is_key_mismatch(&reason) {
                    crate::twin::note(net.instance_id(), accept.winning_instance.as_deref(), "sealed spec did not open");
                    warn!(job_id = %accept.job_id, "dispatch: sealed spec is for another process with this identity (twin); not running it");
                    if accept.winning_instance.is_some() {
                        crate::runner::publish_twin_fault(&net, &accept).await;
                    } else {
                        crate::activity::job_finished(&accept.job_id);
                        crate::job_control::forget(&accept.job_id);
                    }
                    return;
                }
                reason
            }
        };
        warn!(job_id = %accept.job_id, reason = %refused, "dispatch: won e2e job refused");
        if crate::job_e2e::is_unreachable_buyer(&refused) {
            crate::runner::publish_unreachable_refusal(&net, &accept).await;
        } else {
            crate::runner::publish_receipt(&net, &accept, None, c0mpute_net::topics::JobStatus::Failed).await;
        }
    });
}

/// Workload types this worker should listen for, derived from its
/// configured roles. Each modality maps to a separate job topic.
/// `infernet.inference` is served natively from the box's own
/// OpenAI-compatible runtime ([`crate::inference`]).
pub fn workload_types_from_roles(roles: &[c0mpute_proto::Role]) -> Vec<String> {
    let mut types = Vec::new();
    if roles.contains(&c0mpute_proto::Role::Transcode) {
        types.push("ffmpeg.transcode".to_string());
    }
    if roles.contains(&c0mpute_proto::Role::Tts) {
        types.push("tts.synthesize".to_string());
    }
    if roles.contains(&c0mpute_proto::Role::Stt) {
        types.push("stt.transcribe".to_string());
    }
    if roles.contains(&c0mpute_proto::Role::WorkflowStep) {
        types.push(crate::workflow::WORKLOAD.to_string());
    }
    if roles.contains(&c0mpute_proto::Role::Video) {
        types.push(crate::video::WORKLOAD_TXT2VID.to_string());
        types.push(crate::video::WORKLOAD_IMG2VID.to_string());
    }
    if roles.contains(&c0mpute_proto::Role::Diffusion) {
        types.push(crate::diffusion::WORKLOAD_TXT2IMG.to_string());
    }
    if roles.contains(&c0mpute_proto::Role::Music) {
        types.push(crate::music::WORKLOAD_TXT2MUSIC.to_string());
    }
    if roles.contains(&c0mpute_proto::Role::Crawl) {
        types.push(crate::crawl::WORKLOAD.to_string());
        // Subscribed only where the Chromium probe passes (supervisor).
        types.push(crate::screenshot::WORKLOAD.to_string());
    }
    if roles.contains(&c0mpute_proto::Role::Ocr) {
        types.push(crate::ocr::WORKLOAD.to_string());
    }
    if roles.contains(&c0mpute_proto::Role::Gameserver) {
        types.push(crate::gameserver::WORKLOAD_START.to_string());
        types.push(crate::gameserver::WORKLOAD_STOP.to_string());
    }
    if roles.contains(&c0mpute_proto::Role::Embed) {
        types.push(crate::embed::WORKLOAD.to_string());
    }
    if roles.contains(&c0mpute_proto::Role::Captcha) {
        types.push(crate::captcha::WORKLOAD.to_string());
    }
    if roles.contains(&c0mpute_proto::Role::ModelHost) {
        types.extend(crate::model_host::WORKLOADS.iter().map(|w| w.to_string()));
    }
    if roles.contains(&c0mpute_proto::Role::Inference) {
        types.push(crate::inference::WORKLOAD.to_string());
    }
    if roles.contains(&c0mpute_proto::Role::Render) {
        types.push(crate::render::WORKLOAD.to_string());
    }
    if roles.contains(&c0mpute_proto::Role::Containers) {
        types.push(crate::container_run::WORKLOAD.to_string());
    }
    if roles.contains(&c0mpute_proto::Role::Crack) {
        types.push(crate::crack::WORKLOAD_RUN.to_string());
    }
    types
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bid() -> OpenBid {
        OpenBid {
            cap: 1.0,
            price: 0.6,
            buyer_peer_id: "buyer".into(),
            spec_inline: Some(serde_json::json!({"input_url": "https://example.com/a.mp4"})),
            external_ref: Some("infernet:job_42".into()),
            expires_at_ms: NOW + 60_000,
            reserve_until_ms: NOW + 18_000,
            payload: None,
            e2e: None,
        }
    }

    const NOW: u64 = 1_000_000;

    fn accept() -> JobAccept {
        JobAccept {
            job_id: "j".into(),
            buyer_peer_id: "buyer".into(),
            winning_bidder_peer_id: "us".into(),
            agreed_price_usd: 0.6,
            workload_type: "ffmpeg.transcode".into(),
            spec_inline: Some(serde_json::json!({"input_url": "https://example.com/a.mp4"})),
            published_at_ms: 0,
            external_ref: Some("infernet:job_42".into()),
            buyer_addrs: Vec::new(),
            e2e: None,
            sealed_spec: None,
            result_key: None,
            winning_instance: None,
        }
    }

    #[test]
    fn matching_accept_is_honoured() {
        assert!(bid().matches(&accept(), NOW).is_ok());
    }

    #[test]
    fn accept_below_our_bid_does_not_pay() {
        let mut a = accept();
        assert!(bid().pays(&a));
        a.agreed_price_usd = 0.9;
        assert!(bid().pays(&a), "more than the bid is fine");
        a.agreed_price_usd = 0.0;
        assert!(bid().matches(&a, NOW).is_ok(), "within the cap");
        assert!(!bid().pays(&a));
        a.agreed_price_usd = 0.59;
        assert!(!bid().pays(&a));
    }

    #[test]
    fn accept_from_another_buyer_is_rejected() {
        let mut a = accept();
        a.buyer_peer_id = "mallory".into();
        assert!(bid().matches(&a, NOW).is_err());
    }

    #[test]
    fn accept_with_swapped_spec_is_rejected() {
        let mut a = accept();
        a.spec_inline = Some(serde_json::json!({"input_url": "http://169.254.169.254/"}));
        assert!(bid().matches(&a, NOW).is_err());
    }

    #[test]
    fn e2e_bids_take_only_e2e_accepts_without_a_spec() {
        let mut b = bid();
        b.spec_inline = None;
        let offer = offer_at(NOW, None);
        // A session is only needed as a marker here.
        let session = std::sync::Arc::new(test_session());
        b.e2e = Some((session, std::sync::Arc::new(offer)));
        let mut a = accept();
        // A plaintext accept for an e2e bid (a downgrade) is refused.
        assert!(b.matches(&a, NOW).is_err());
        a.spec_inline = None;
        assert!(b.matches(&a, NOW).is_err(), "missing e2e version");
        a.e2e = Some(c0mpute_net::topics::JOB_E2E_VERSION);
        assert!(b.matches(&a, NOW).is_ok());
        // Any spec on an e2e accept is refused, even with the version set.
        a.spec_inline = Some(serde_json::json!({"x": 1}));
        assert!(b.matches(&a, NOW).is_err());
    }

    fn test_session() -> crate::job_e2e::WorkerSession {
        crate::job_e2e::WorkerSession::for_tests()
    }

    #[test]
    fn accept_over_cap_or_nan_is_rejected() {
        let mut a = accept();
        a.agreed_price_usd = 1.5;
        assert!(bid().matches(&a, NOW).is_err());
        a.agreed_price_usd = f64::NAN;
        assert!(bid().matches(&a, NOW).is_err());
    }

    #[test]
    fn accept_with_other_external_ref_is_rejected() {
        let mut a = accept();
        a.external_ref = Some("infernet:job_43".into());
        assert!(bid().matches(&a, NOW).is_err());
        a.external_ref = None;
        assert!(bid().matches(&a, NOW).is_err());
    }

    #[test]
    fn accept_after_bid_expiry_is_rejected() {
        let b = bid();
        assert!(
            b.matches(&accept(), b.expires_at_ms + ACCEPT_GRACE_MS)
                .is_ok()
        );
        assert!(
            b.matches(&accept(), b.expires_at_ms + ACCEPT_GRACE_MS + 1)
                .is_err()
        );
        assert!(!b.honourable(b.expires_at_ms + ACCEPT_GRACE_MS + 1));
    }

    #[test]
    fn a_bid_stops_reserving_capacity_after_the_buyers_window() {
        let b = bid();
        assert!(b.reserves(NOW));
        assert!(b.reserves(b.reserve_until_ms));
        assert!(!b.reserves(b.reserve_until_ms + 1));
        // ...but an accept arriving later is still honoured (the runner
        // queues it).
        assert!(b.matches(&accept(), b.reserve_until_ms + 1).is_ok());
    }

    #[test]
    fn a_future_dated_offer_is_not_fresh_and_cannot_stretch_the_reserve() {
        let skew = MAX_CLOCK_SKEW.as_millis() as u64;
        assert!(offer_is_fresh(NOW, NOW));
        assert!(offer_is_fresh(NOW + skew, NOW), "honest skew");
        assert!(!offer_is_fresh(NOW + skew + 1, NOW));
        assert!(!offer_is_fresh(u64::MAX, NOW));
        assert!(!offer_is_fresh(0, NOW + MAX_OFFER_AGE.as_millis() as u64 + 1));
        // No overflow, and the reserve ends where an offer published now would.
        let honest = reserve_until(&offer_at(NOW, None), NOW, NOW + 60_000);
        assert_eq!(reserve_until(&offer_at(u64::MAX, None), NOW, NOW + 60_000), honest);
        assert_eq!(
            reserve_until(&offer_at(NOW, Some(u64::MAX)), NOW, u64::MAX),
            reserve_until(&offer_at(NOW, Some(BID_TTL.as_millis() as u64)), NOW, u64::MAX)
        );
    }

    fn offer_at(published_at_ms: u64, window: Option<u64>) -> JobOffer {
        JobOffer {
            job_id: "j".into(),
            workload_type: "diffusion.txt2img".into(),
            buyer_peer_id: "buyer".into(),
            buyer_did: None,
            spec_hash: String::new(),
            spec_inline: None,
            required_capabilities: vec![],
            max_price_usd: 1.0,
            deadline_unix_ms: u64::MAX,
            published_at_ms,
            external_ref: None,
            buyer_addrs: Vec::new(),
            bid_window_ms: window,
            e2e: None,
        }
    }

    #[test]
    fn inference_models_that_appear_after_boot_make_the_worker_eligible() {
        let mut offer = offer_at(NOW, None);
        offer.workload_type = crate::inference::WORKLOAD.into();
        offer.required_capabilities = crate::inference::required_capabilities(
            &serde_json::json!({"v": 1, "model": "qwen2.5:0.5b", "messages": [{"role": "user", "content": "hi"}]}),
        );
        // The boot snapshot: taken before the runtime listed any model.
        let boot = vec!["c0mpute:cpu".to_string()];
        let w = crate::inference::WORKLOAD;
        assert_eq!(missing_capabilities(&offer, &live_tags(w, &boot, &[])).len(), 2);
        let models = vec!["qwen2.5:0.5b".to_string(), "qwen2.5:7b".to_string()];
        assert!(missing_capabilities(&offer, &live_tags(w, &boot, &models)).is_empty());
        // A model the runtime does not list is still refused.
        offer.required_capabilities.push(crate::inference::model_tag("llama3:70b"));
        assert_eq!(missing_capabilities(&offer, &live_tags(w, &boot, &models)).len(), 1);
        // A model the runtime dropped stops matching even if the snapshot had it.
        let stale = live_tags(w, &live_tags(w, &boot, &models), &["qwen2.5:7b".to_string()]);
        assert!(!stale.contains(&crate::inference::model_tag("qwen2.5:0.5b")));
        // Other workloads keep their snapshot untouched.
        assert_eq!(live_tags("diffusion.txt2img", &boot, &models), boot);
        // An offer that accepts alternatives needs the accept tag, which only
        // the live set has (the boot snapshot predates the model list).
        let mut widened = offer_at(NOW, None);
        widened.workload_type = crate::inference::WORKLOAD.into();
        widened.required_capabilities = crate::inference::required_capabilities(&serde_json::json!({
            "v": 1, "model": "qwen2.5:7b", "accept_models": ["qwen3:4b"], "messages": [{"role": "user", "content": "hi"}]
        }));
        assert!(missing_capabilities(&widened, &live_tags(w, &boot, &models)).is_empty());
        assert_eq!(missing_capabilities(&widened, &live_tags(w, &boot, &[])).len(), 2, "no models served: neither tag");
    }

    #[test]
    fn an_adult_offer_is_never_bid_on_by_a_worker_that_did_not_opt_in() {
        let adult = crate::content_policy::ADULT_TAG.to_string();
        let mut offer = offer_at(NOW, None);
        offer.required_capabilities = vec![crate::diffusion::ROLE_TAG.to_string(), adult.clone()];
        let ordinary = vec![crate::diffusion::ROLE_TAG.to_string(), crate::diffusion::MODEL_TAG.to_string()];
        assert_eq!(missing_capabilities(&offer, &ordinary), vec![&adult]);
        let mut opted_in = ordinary.clone();
        opted_in.push(adult.clone());
        assert!(missing_capabilities(&offer, &opted_in).is_empty());
        // An SFW offer is open to both.
        offer.required_capabilities = vec![crate::diffusion::ROLE_TAG.to_string()];
        assert!(missing_capabilities(&offer, &ordinary).is_empty());
    }

    #[test]
    fn reservation_follows_the_offers_bid_window() {
        let expires = NOW + BID_TTL.as_millis() as u64;
        // Stated 4 s window, seen 1 s after publishing: reserved until the
        // window closes plus the grace.
        assert_eq!(
            reserve_until(&offer_at(NOW - 1_000, Some(4_000)), NOW, expires),
            NOW + 3_000 + RESERVE_GRACE_MS
        );
        // Old buyers state none: the default window.
        assert_eq!(
            reserve_until(&offer_at(NOW, None), NOW, expires),
            NOW + DEFAULT_OFFER_WINDOW_MS + RESERVE_GRACE_MS
        );
        // An absurd window never reserves past the bid's own honour period.
        assert_eq!(
            reserve_until(&offer_at(NOW, Some(u64::MAX)), NOW, expires),
            expires + ACCEPT_GRACE_MS
        );
        // A future publish time counts as published now: the buyer's clock
        // does not stretch the window.
        assert_eq!(
            reserve_until(&offer_at(u64::MAX / 2, Some(4_000)), NOW, expires),
            NOW + 4_000 + RESERVE_GRACE_MS
        );
    }

    #[test]
    fn p2p_suffix_is_stripped_for_kad() {
        let a: c0mpute_net::Multiaddr = "/ip4/1.2.3.4/tcp/5/p2p/12D3KooWS79f5QBjruwxK97TpSBiwTZ9gG7LoVUAeybDT9ic7cgu"
            .parse()
            .unwrap();
        assert_eq!(without_p2p(a).to_string(), "/ip4/1.2.3.4/tcp/5");
        let b: c0mpute_net::Multiaddr = "/ip4/1.2.3.4/tcp/5".parse().unwrap();
        assert_eq!(without_p2p(b.clone()), b);
    }

    fn cap(queued: usize, queue_free: usize, free_slots: Option<usize>) -> Capacity {
        Capacity {
            queued,
            queue_free,
            free_slots,
            total_slots: 4,
        }
    }

    #[test]
    fn no_bid_when_no_compute_slot_is_free() {
        assert!(!cap(0, 16, Some(0)).can_bid(0));
        // Two slots free, but two jobs already queued for them.
        assert!(!cap(2, 14, Some(2)).can_bid(0));
    }

    #[test]
    fn no_bid_when_runner_queue_is_full() {
        assert!(!cap(16, 0, Some(4)).can_bid(0));
        assert!(!cap(8, 0, None).can_bid(0));
    }

    #[test]
    fn open_bids_are_capped_to_free_capacity() {
        let c = cap(0, 16, Some(3));
        assert_eq!(c.budget(), 3);
        assert!(c.can_bid(2));
        assert!(
            !c.can_bid(3),
            "three open bids already cover three free slots"
        );
        // Without slot accounting the queue alone caps it.
        let q = cap(5, 3, None);
        assert!(q.can_bid(2));
        assert!(!q.can_bid(3));
    }

    #[test]
    fn eta_scales_with_queue_depth_and_recent_job_time() {
        assert_eq!(eta_seconds(0, 4, None), DEFAULT_ETA_SECS);
        assert_eq!(eta_seconds(0, 4, Some(Duration::from_secs(12))), 12);
        // Four slots: 4 queued jobs are one wave ahead of this one.
        assert_eq!(eta_seconds(4, 4, Some(Duration::from_secs(12))), 24);
        assert_eq!(eta_seconds(9, 4, Some(Duration::from_secs(10))), 30);
        assert_eq!(eta_seconds(3, 1, None), 4 * DEFAULT_ETA_SECS);
        assert_eq!(eta_seconds(0, 0, Some(Duration::from_millis(1))), 1);
        assert_eq!(eta_seconds(usize::MAX, 1, None), MAX_ETA_SECS);
        // A node already running jobs says so in its ETA.
        assert_eq!(eta_seconds_busy(0, 0, 2, Some(Duration::from_secs(87))), 87);
        assert_eq!(eta_seconds_busy(0, 1, 2, Some(Duration::from_secs(87))), 131);
        assert_eq!(eta_seconds_busy(0, 2, 2, Some(Duration::from_secs(10))), 20);
        assert_eq!(eta_seconds_busy(0, 9, 2, Some(Duration::from_secs(10))), 20, "busy is capped at the slot count");
    }

    #[test]
    fn a_loaded_host_bids_its_real_load_and_a_longer_eta() {
        // #503: vienna's slots were free (load 0.0) while the host ran at 22/16.
        assert_eq!(bid_load(0.0, 1.0), 1.0);
        assert_eq!(bid_load(0.5, 0.25), 0.5);
        assert_eq!(bid_load(0.0, 0.0), 0.0);
        assert_eq!(bid_load(2.0, -1.0), 1.0);
        assert_eq!(stretch_eta(131, 1.0), 131);
        assert_eq!(stretch_eta(131, 0.5), 131, "never shortened");
        assert_eq!(stretch_eta(100, 1.5), 150);
        assert_eq!(stretch_eta(100, f64::NAN), 100);
        assert_eq!(stretch_eta(MAX_ETA_SECS, 2.0), MAX_ETA_SECS);
        // A host verdict feeds both: a busy host's bid is no longer "idle".
        let busy = crate::host_pressure::HostPressure {
            load_1m: 12.0,
            cpus: 16,
            mem_total: 0,
            mem_available: 0,
            heavy_local_job: false,
            runtime_stalled: false,
            on_gpu: false,
            max_load_per_cpu: Some(crate::host_pressure::DEFAULT_MAX_LOAD_PER_CPU),
        };
        let crate::host_pressure::Verdict::Bid { load, eta_factor } = busy.verdict() else { panic!("a 0.75 load still bids") };
        assert_eq!(bid_load(0.0, load), 0.75);
        assert_eq!(stretch_eta(100, eta_factor), 125);
    }
}
