//! Buyer side of the auction: publish a `JobOffer`, collect `JobBid`s,
//! pick a winner, publish `JobAccept`, wait for `JobReceipt`.
//!
//! Every auction is end-to-end encrypted ([`crate::job_e2e`], DIP-0032): the
//! offer carries only a public spec and a fresh buyer X25519 key, bids carry
//! signed worker keys, the accept carries no spec, and the winner alone
//! fetches the spec sealed to its key over request-response. The outcome
//! holds the key that opens the worker's sealed result.

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use anyhow::{Result, bail};
use c0mpute_net::topics::{JobAccept, JobBid, JobOffer, JobReceipt, JobStatus, job_topic};
use c0mpute_net::{GossipMessage, Libp2pNetwork};
use tokio::sync::broadcast;
use tokio::time::{Instant, sleep};
use tracing::{debug, info, warn};
use uuid::Uuid;

/// How long to keep collecting bids before picking a winner.
pub const DEFAULT_BID_WINDOW: Duration = Duration::from_secs(8);
/// How long to wait for the winner's receipt before giving up.
pub const DEFAULT_RECEIPT_TIMEOUT: Duration = Duration::from_secs(15 * 60);
/// Price cap on canary probes: high enough for any worker floor, and never paid
/// since a probe accepts no bid.
pub const PROBE_CAP_USD: f64 = 1.0;

// Rotate equally priced bids so a burst of parallel chunks does not keep
// selecting the same earliest bidder when several workers have equal prices.
static NEXT_EQUAL_PRICE_BID: AtomicUsize = AtomicUsize::new(0);

/// When each worker last won a job from this process, per workload (unix
/// ms). Routing gives comparable bids to whoever won least recently, so two
/// similar nodes share the work instead of one taking all of it.
static LAST_WON: std::sync::Mutex<Option<std::collections::HashMap<String, std::collections::HashMap<String, u64>>>> =
    std::sync::Mutex::new(None);
/// Past this many workers for one workload, wins older than a day are dropped.
const LAST_WON_PRUNE_AT: usize = 2048;

fn last_wins(workload: &str) -> std::collections::HashMap<String, u64> {
    LAST_WON
        .lock()
        .ok()
        .and_then(|g| g.as_ref().and_then(|m| m.get(workload).cloned()))
        .unwrap_or_default()
}

fn note_win(workload: &str, peer: &str, now_ms: u64) {
    let Ok(mut g) = LAST_WON.lock() else { return };
    let wins = g.get_or_insert_with(Default::default).entry(workload.to_string()).or_default();
    wins.insert(peer.to_string(), now_ms);
    if wins.len() > LAST_WON_PRUNE_AT {
        let day_ago = now_ms.saturating_sub(24 * 60 * 60 * 1000);
        wins.retain(|_, t| *t >= day_ago);
    }
}

/// Auction inputs the buyer assembles before publishing the offer.
pub struct JobAuction {
    pub workload_type: String,
    pub spec_inline: serde_json::Value,
    pub required_capabilities: Vec<String>,
    pub max_price_usd: f64,
    pub deadline: Duration,
    pub bid_window: Duration,
    pub receipt_timeout: Duration,
    /// When non-empty, only bids from these peer ids are considered (the
    /// buyer's trusted workers). Others are ignored, not rejected.
    pub allowed_bidders: Vec<String>,
    /// Bids from these peer ids are ignored. This is useful when retrying a
    /// job after a selected worker cannot return its output.
    pub excluded_bidders: Vec<String>,
    /// Bids from these peer ids are kept back and used only when nobody else
    /// bid: workers benched for an earlier failure. A bench deprioritizes; it
    /// must not turn an auction its only capable bidder could win into "no
    /// bids" (dev2's gateway, 2026-11-09: 114 bids from two benched nodes
    /// dropped in six minutes while image and song auctions failed).
    pub fallback_bidders: Vec<String>,
    /// Bidders to rank first among comparable bids (routing::Hints::preferred):
    /// the node that served a conversation's previous turn, whose prompt cache
    /// is warm. A preference, not a filter: anyone may still win.
    pub preferred_bidders: Vec<String>,
    /// The job's id in the system that bills it (Infernet job id, CoinPay
    /// invoice id). Carried on the offer, accept and receipt; billing keys
    /// on it, not on the per-auction `job_id` (see
    /// [`c0mpute_net::topics::JobOffer::external_ref`]). Reuse the same
    /// value when re-auctioning a job.
    pub external_ref: Option<String>,
    /// How the winner is chosen. Default: the most capable worker that is
    /// not overloaded ([`crate::routing`]).
    pub policy: crate::routing::SelectionPolicy,
    /// Told `(job_id, winning bid)` the moment the accept is published, for
    /// workloads that exchange more with the winner before its receipt
    /// (`webhook.deliver` seals its request to the winner's key).
    pub accept_notify: Option<tokio::sync::mpsc::UnboundedSender<(String, JobBid)>>,
    /// Require an attested TEE ([`c0mpute_net::topics::CONFIDENTIAL_TAG`]):
    /// only bids whose attestation verifies are considered, and the spec is
    /// sealed to the attested key only.
    pub confidential: bool,
    /// Told what to persist about the job the moment its accept is out
    /// ([`crate::job_e2e::InFlightJob`], no secrets), so a buyer that
    /// restarts can [`resume_auction`] instead of re-auctioning.
    pub on_accept: Option<Arc<dyn Fn(&crate::job_e2e::InFlightJob) + Send + Sync>>,
    /// Only bidders this accepts (by peer id) are considered. The gateway
    /// uses it for adult offers: a bid counts only from a peer whose own
    /// capability ad carries `c0mpute:adult`, on top of the worker-side tag
    /// check, so a modified worker that bids anyway is never awarded one.
    pub bidder_check: Option<Arc<dyn Fn(&str) -> bool + Send + Sync>>,
    /// Hand a failed or silent winner's job straight to the next bidder of
    /// this auction (default). Off for a caller with a queue (the jobs
    /// bridge): the failure comes back and the job goes through the queue
    /// again, so no hand-off skips the jobs waiting ahead of it.
    pub reawards: bool,
    /// While waiting for the receipt, ask the winner now and then whether it
    /// still holds the job (default). A worker that restarted or never got
    /// the accept says it does not know the job, and the wait ends then
    /// instead of at the receipt timeout.
    pub lease: bool,
}

impl JobAuction {
    pub fn new(workload_type: impl Into<String>, spec_inline: serde_json::Value) -> Self {
        Self {
            workload_type: workload_type.into(),
            spec_inline,
            required_capabilities: Vec::new(),
            max_price_usd: 1.0,
            deadline: Duration::from_secs(15 * 60),
            bid_window: DEFAULT_BID_WINDOW,
            receipt_timeout: DEFAULT_RECEIPT_TIMEOUT,
            allowed_bidders: Vec::new(),
            excluded_bidders: Vec::new(),
            fallback_bidders: Vec::new(),
            preferred_bidders: Vec::new(),
            external_ref: None,
            policy: crate::routing::SelectionPolicy::default(),
            accept_notify: None,
            confidential: false,
            on_accept: None,
            bidder_check: None,
            reawards: true,
            lease: true,
        }
    }

    pub fn with_lease(mut self, lease: bool) -> Self {
        self.lease = lease;
        self
    }

    pub fn with_reawards(mut self, reawards: bool) -> Self {
        self.reawards = reawards;
        self
    }

    pub fn with_bidder_check(mut self, check: Arc<dyn Fn(&str) -> bool + Send + Sync>) -> Self {
        self.bidder_check = Some(check);
        self
    }

    pub fn with_on_accept(mut self, f: Arc<dyn Fn(&crate::job_e2e::InFlightJob) + Send + Sync>) -> Self {
        self.on_accept = Some(f);
        self
    }

    pub fn with_confidential(mut self, confidential: bool) -> Self {
        self.confidential = confidential;
        self
    }

    pub fn with_accept_notify(
        mut self,
        tx: tokio::sync::mpsc::UnboundedSender<(String, JobBid)>,
    ) -> Self {
        self.accept_notify = Some(tx);
        self
    }

    pub fn with_policy(mut self, policy: crate::routing::SelectionPolicy) -> Self {
        self.policy = policy;
        self
    }

    pub fn with_external_ref(mut self, external_ref: Option<String>) -> Self {
        self.external_ref = external_ref;
        self
    }

    pub fn with_allowed_bidders(mut self, peers: Vec<String>) -> Self {
        self.allowed_bidders = peers;
        self
    }

    pub fn with_fallback_bidders(mut self, peers: Vec<String>) -> Self {
        self.fallback_bidders = peers;
        self
    }

    pub fn with_preferred_bidders(mut self, peers: Vec<String>) -> Self {
        self.preferred_bidders = peers;
        self
    }

    pub fn with_excluded_bidders(mut self, peers: Vec<String>) -> Self {
        self.excluded_bidders = peers;
        self
    }

    pub fn with_receipt_timeout(mut self, d: Duration) -> Self {
        self.receipt_timeout = d;
        self
    }

    pub fn with_required_capabilities(mut self, caps: Vec<String>) -> Self {
        self.required_capabilities = caps;
        self
    }

    pub fn with_max_price_usd(mut self, max: f64) -> Self {
        self.max_price_usd = max;
        self
    }

    pub fn with_deadline(mut self, d: Duration) -> Self {
        self.deadline = d;
        self
    }

    pub fn with_bid_window(mut self, d: Duration) -> Self {
        self.bid_window = d;
        self
    }
}

/// Why an auction ended without a result, for callers that map the outcome
/// to a status (the jobs bridge answers 503 for [`Self::NoBids`] and 504 for
/// [`Self::NoReceipt`]). Recover it with `err.downcast_ref::<AuctionFailure>()`.
#[derive(Debug, Clone)]
pub enum AuctionFailure {
    /// No usable bid arrived inside the bid window.
    NoBids(String),
    /// A winner was accepted but its receipt did not arrive in time.
    NoReceipt(String),
}

impl std::fmt::Display for AuctionFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NoBids(m) | Self::NoReceipt(m) => f.write_str(m),
        }
    }
}

impl std::error::Error for AuctionFailure {}

pub struct AuctionOutcome {
    pub job_id: String,
    pub accepted_bid: JobBid,
    pub receipt: JobReceipt,
    /// The auction's `external_ref`, as the buyer set it. Use this rather
    /// than `receipt.external_ref`, which workers older than 0.2.49 omit.
    pub external_ref: Option<String>,
    /// Opens the result the worker sealed to us (the chunk the receipt's
    /// `output_hash` names is ciphertext). Never leaves this process.
    pub result_key: c0mpute_net::topics::JobKey,
    /// Workers that won this auction earlier and failed the job or sent no
    /// receipt in time (it was re-awarded past them). Callers bench them.
    pub failed_workers: Vec<String>,
    /// The bids the auction weighed, best ranked first, with which ones
    /// shared the draw and which won (`c0mpute chat --debug`, Infernet's
    /// route info). Empty for a resumed job.
    pub considered: Vec<BidSummary>,
}

/// One bid as the auction weighed it. Nothing secret: peer ids, prices and
/// self-reported load are gossiped in the open anyway.
#[derive(Clone, Debug, serde::Serialize)]
pub struct BidSummary {
    pub worker: String,
    pub price: f64,
    pub eta_s: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub load: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bench: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gpu: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// Position after ranking (0 = best).
    pub rank: usize,
    /// Shared the weighted draw with the top bid.
    pub near_best: bool,
    /// Won the award.
    pub chosen: bool,
}

/// Most bids reported per auction.
const MAX_BID_SUMMARIES: usize = 16;

/// [`BidSummary`]s for ranked `bids`, `pool` the near-best indexes, `chosen` the drawn one.
fn summarize_bids(bids: &[JobBid], pool: &[usize], chosen: usize) -> Vec<BidSummary> {
    bids.iter()
        .enumerate()
        .take(MAX_BID_SUMMARIES)
        .map(|(i, b)| BidSummary {
            worker: b.bidder_peer_id.clone(),
            price: b.price_usd,
            eta_s: b.eta_seconds,
            load: b.load.filter(|l| l.is_finite()),
            bench: b.bench_score,
            gpu: b.gpu,
            model: b.model.clone(),
            rank: i,
            near_best: pool.contains(&i),
            chosen: i == chosen,
        })
        .collect()
}

impl AuctionOutcome {
    /// Open the sealed result bytes fetched by the receipt's hash.
    pub fn open_result(&self, sealed: &[u8]) -> Result<Vec<u8>> {
        crate::job_e2e::open_blob(&self.result_key, sealed)
    }

    /// Open a sealed result fetched to a file, in place.
    pub async fn open_result_file(&self, path: &std::path::Path) -> Result<u64> {
        crate::job_e2e::open_file_in_place(&self.result_key, path).await
    }
}

/// The offer's required tags: the caller's, plus the e2e tag (so pre-e2e
/// workers never bid) and the TEE tag for confidential work.
fn e2e_required_capabilities(caps: &[String], confidential: bool) -> Vec<String> {
    let mut caps = caps.to_vec();
    let mut want = vec![c0mpute_net::topics::JOB_E2E_TAG];
    if confidential {
        want.push(c0mpute_net::topics::CONFIDENTIAL_TAG);
    }
    for t in want {
        if !caps.iter().any(|c| c == t) {
            caps.push(t.to_string());
        }
    }
    caps
}

/// Run the full buyer-side auction synchronously: subscribe → publish
/// offer → collect bids → publish accept → wait for receipt.
///
/// Returns once the receipt arrives (or the timeout expires). The caller
/// is responsible for any further verification of `output_hash`.
pub async fn run_auction(net: Arc<Libp2pNetwork>, auction: JobAuction) -> Result<AuctionOutcome> {
    let done = auction_inner(net, auction).await;
    if let Ok(o) = &done {
        for w in &o.failed_workers {
            crate::track_record::finished(&o.job_id, w, false);
        }
        let ok = o.receipt.status == JobStatus::Completed;
        crate::track_record::finished(&o.job_id, &o.accepted_bid.bidder_peer_id, ok);
    }
    done
}

async fn auction_inner(net: Arc<Libp2pNetwork>, auction: JobAuction) -> Result<AuctionOutcome> {
    if let Some(r) = auction.external_ref.as_deref()
        && !c0mpute_net::topics::valid_external_ref(r)
    {
        bail!(
            "external_ref must be 1 to {} printable ASCII characters without spaces",
            c0mpute_net::topics::MAX_EXTERNAL_REF_LEN
        );
    }
    let topic = job_topic(&auction.workload_type);
    net.subscribe(&topic).await?;

    // Subscribe BEFORE publishing so we don't miss bids that arrive
    // during the publish round-trip.
    let mut rx: broadcast::Receiver<GossipMessage> = net.messages();

    let job_id = Uuid::new_v4().to_string();
    let now_ms = unix_ms();
    // The key is derived from this node's job secret and the job id, so a
    // restart can re-derive it and still collect the job (resume_auction).
    let session = crate::job_e2e::BuyerSession::for_job(&net, &job_id, &auction.spec_inline, auction.confidential)?;
    let offer = JobOffer {
        job_id: job_id.clone(),
        workload_type: auction.workload_type.clone(),
        buyer_peer_id: net.peer_id().to_base58(),
        buyer_did: None,
        // A salted commitment: says nothing about the spec to observers.
        spec_hash: session.spec_hash(),
        spec_inline: None,
        required_capabilities: e2e_required_capabilities(&auction.required_capabilities, auction.confidential),
        max_price_usd: auction.max_price_usd,
        deadline_unix_ms: now_ms + auction.deadline.as_millis() as u64,
        published_at_ms: now_ms,
        external_ref: auction.external_ref.clone(),
        // Workers deliver bids straight to us over one of these as well as
        // on the gossip mesh, which drops them while it re-forms.
        buyer_addrs: offer_buyer_addrs(&net).await,
        bid_window_ms: Some(auction.bid_window.as_millis() as u64),
        e2e: Some(session.offer_part(&auction.workload_type, &auction.spec_inline, crate::reachability::own_hint_addrs(&net).await)),
    };

    info!(
        %job_id,
        workload = %auction.workload_type,
        "buyer: publishing offer"
    );
    // An offer no peer could hear is an auction nobody bid on: report it the
    // same way, so a queued caller waits and re-offers instead of failing.
    if let Err(e) = publish_json(&net, &topic, &offer).await {
        crate::auction_stats::record_auction(&auction.workload_type, 0);
        return Err(AuctionFailure::NoBids(format!("the offer reached no peer: {e}")).into());
    }

    // ── collect bids ────────────────────────────────────────────────
    let deadline = Instant::now() + auction.bid_window;
    // Halfway through a silent window, publish the offer once more: a worker
    // that missed it (mesh re-forming) gets a second chance, and one that bid
    // re-sends the same bid without reserving more capacity.
    let mut republish_at = Some(Instant::now() + auction.bid_window / 2);
    let mut bids: Vec<JobBid> = Vec::new();
    let mut fallback: Vec<JobBid> = Vec::new();
    while Instant::now() < deadline {
        if let Some(at) = republish_at
            && bids.is_empty()
            && Instant::now() >= at
        {
            republish_at = None;
            debug!(%job_id, "buyer: no bids yet, re-publishing the offer");
            if let Err(e) = publish_json(&net, &topic, &offer).await {
                debug!(%job_id, err = %e, "buyer: offer re-publish failed");
            }
        }
        let until = match republish_at {
            Some(at) if bids.is_empty() => at.min(deadline),
            _ => deadline,
        };
        let remaining = until.saturating_duration_since(Instant::now());
        match tokio::time::timeout(remaining, rx.recv()).await {
            Ok(Ok(msg)) if msg.topic == topic => {
                if let Ok(bid) = serde_json::from_slice::<JobBid>(&msg.data) {
                    if bid.job_id == job_id && bid.bidder_peer_id != offer.buyer_peer_id {
                        if !auction.allowed_bidders.is_empty()
                            && !auction.allowed_bidders.contains(&bid.bidder_peer_id)
                        {
                            debug!(%job_id, bidder = %bid.bidder_peer_id, "buyer: bid from a worker outside the allowlist ignored");
                            continue;
                        }
                        if auction.bidder_check.as_ref().is_some_and(|ok| !ok(&bid.bidder_peer_id)) {
                            debug!(%job_id, bidder = %bid.bidder_peer_id, "buyer: bid from a worker that fails the bidder check ignored");
                            continue;
                        }
                        if crate::network_bans::is_banned(&bid.bidder_peer_id) {
                            debug!(%job_id, bidder = %bid.bidder_peer_id, "buyer: bid from a node the network operator banned ignored");
                            continue;
                        }
                        if auction.excluded_bidders.contains(&bid.bidder_peer_id) {
                            debug!(%job_id, bidder = %bid.bidder_peer_id, "buyer: bid from an excluded worker ignored");
                            continue;
                        }
                        if !bid.price_usd.is_finite()
                            || bid.price_usd < 0.0
                            || bid.price_usd > offer.max_price_usd
                        {
                            warn!(%job_id, bidder = %bid.bidder_peer_id, price = bid.price_usd, cap = offer.max_price_usd, "buyer: discarding bid outside the offer cap");
                            continue;
                        }
                        if !bid.is_live(unix_ms()) {
                            debug!(%job_id, bidder = %bid.bidder_peer_id, "buyer: bid already expired, ignored");
                            continue;
                        }
                        if !source_matches_claim(&msg, &bid.bidder_peer_id) {
                            warn!(
                                %job_id,
                                claimed = %bid.bidder_peer_id,
                                "buyer: discarding bid, gossip source does not match claimed bidder_peer_id"
                            );
                            continue;
                        }
                        // The same bid arrives directly and over gossip. A
                        // second bid under one peer id with another instance
                        // id is a twin (one identity running twice): keep the
                        // newer process's bid, the older one stops bidding.
                        if let Some(held) = bids
                            .iter_mut()
                            .chain(fallback.iter_mut())
                            .find(|b| b.bidder_peer_id == bid.bidder_peer_id)
                        {
                            if is_twin_bid(held, &bid) {
                                warn!(
                                    %job_id,
                                    bidder = %bid.bidder_peer_id,
                                    held = ?held.instance,
                                    other = ?bid.instance,
                                    "buyer: two processes bid under one peer id (duplicate identity); keeping the newer"
                                );
                                if bid.instance > held.instance
                                    && session
                                        .check_bid(&job_id, &auction.workload_type, &offer.buyer_peer_id, &bid)
                                        .is_ok()
                                {
                                    *held = bid;
                                }
                            }
                            continue;
                        }
                        // Only a key the bidder signed for this job (and, for
                        // confidential work, attested) may receive the spec.
                        // Checked before a bid is kept at all: a benched
                        // worker's bid can still win when nobody else bids.
                        if let Err(e) = session.check_bid(&job_id, &auction.workload_type, &offer.buyer_peer_id, &bid) {
                            debug!(%job_id, bidder = %bid.bidder_peer_id, err = %e, "buyer: bid without a usable e2e key ignored");
                            continue;
                        }
                        if auction.fallback_bidders.contains(&bid.bidder_peer_id)
                            || identity_faulty(&bid.bidder_peer_id)
                        {
                            debug!(%job_id, bidder = %bid.bidder_peer_id, "buyer: bid from a benched worker kept as a fallback");
                            fallback.push(bid);
                            continue;
                        }
                        debug!(
                            %job_id,
                            bidder = %bid.bidder_peer_id,
                            price = bid.price_usd,
                            eta = bid.eta_seconds,
                            load = ?bid.load,
                            bench = ?bid.bench_score,
                            gpu = ?bid.gpu,
                            model = ?bid.model,
                            "buyer: bid received"
                        );
                        bids.push(bid);
                    }
                }
            }
            Ok(Ok(_)) => continue,
            Ok(Err(broadcast::error::RecvError::Lagged(n))) => {
                warn!(skipped = n, "buyer: bid stream lagged");
            }
            Ok(Err(_)) => break,
            // Timeout: the window closed, or it is time to re-publish.
            Err(_) => continue,
        }
    }

    // A fetch worker already at this buyer's ceiling cannot win. Prefer
    // another live bid. The actual reservation is atomic at award time.
    if auction.workload_type == crate::crawl::WORKLOAD {
        bids.retain(|b| crate::buyer_queue::FetchPermit::available(&b.bidder_peer_id));
        fallback.retain(|b| crate::buyer_queue::FetchPermit::available(&b.bidder_peer_id));
    }
    // Nobody else bid: a benched worker beats no worker at all.
    if bids.is_empty() && !fallback.is_empty() {
        info!(%job_id, count = fallback.len(), "buyer: only benched workers bid; using them");
        bids = fallback;
    }
    let received = bids.len();
    // A bid that expired while the window was open is no longer backed by
    // the worker's capacity; accepting it would overbook that worker.
    retain_live_bids(&mut bids, unix_ms());
    crate::auction_stats::record_auction(&auction.workload_type, bids.len());
    info!(%job_id, count = bids.len(), expired = received - bids.len(), "buyer: bid window closed");
    if bids.is_empty() {
        if received > 0 {
            return Err(AuctionFailure::NoBids(format!(
                "all {received} bids expired before the {:?} bid window closed",
                auction.bid_window
            ))
            .into());
        }
        return Err(AuctionFailure::NoBids(format!(
            "no bids received within {:?}",
            auction.bid_window
        ))
        .into());
    }

    // ── pick winner: smart routing (most capable, not overloaded) or
    //    cheapest, per auction.policy; exact ties rotate across chunks. ─
    let hints = crate::routing::Hints {
        upgrades: if auction.workload_type == crate::inference::WORKLOAD {
            crate::inference::upgrades_for(auction.spec_inline.get("model").and_then(|m| m.as_str()))
        } else {
            Vec::new()
        },
        last_won_ms: last_wins(&auction.workload_type),
        preferred: auction.preferred_bidders.clone(),
        // Only a chat turn has someone watching the seconds.
        patient: auction.workload_type != crate::inference::WORKLOAD,
        now_ms: unix_ms(),
    };
    // Trust, but verify: an ETA is worth what this worker's past ones were.
    let promised = crate::track_record::correct(&auction.workload_type, &mut bids);
    let tied = crate::routing::rank_with(&mut bids, auction.policy, auction.deadline.as_secs(), &hints);
    // Comparable bids share the work: a weighted draw among the near-best
    // (routing::spread_pick), so one chat at a time no longer always goes to
    // the top-ranked node. Otherwise exact ties rotate across chunks.
    let pool = crate::routing::near_best(&bids, auction.policy, auction.deadline.as_secs(), &hints);
    let probe = crate::routing::probe_pick(&bids, auction.policy, auction.deadline.as_secs(), &hints, rand::random::<f64>);
    let chosen = if let Some(i) = probe {
        i
    } else if pool.len() > 1 {
        crate::routing::spread_pick(&bids, auction.policy, auction.deadline.as_secs(), &hints, rand::random::<f64>)
    } else if tied > 1 {
        NEXT_EQUAL_PRICE_BID.fetch_add(1, Ordering::Relaxed) % tied
    } else {
        0
    };
    let considered = summarize_bids(&bids, &pool, chosen);
    for b in &considered {
        debug!(%job_id, worker = %b.worker, rank = b.rank, eta = b.eta_s, load = ?b.load, gpu = ?b.gpu, price = b.price, near_best = b.near_best, chosen = b.chosen, "buyer: ranked bid");
    }
    if chosen > 0 {
        // The drawn bid first; the rest keep their rank for re-awards.
        bids[..=chosen].rotate_right(1);
    }
    info!(%job_id, bids = bids.len(), near_best = pool.len(), rank = chosen, "buyer: award drawn");
    let mut winner = bids.remove(0);
    // Not the same peer as the winner: a twin of it can never stand in.
    bids.retain(|b| b.bidder_peer_id != winner.bidder_peer_id);

    // ── award: seal the spec to the winner alone, publish the accept ──
    let note = |b: &JobBid| {
        let eta = promised.get(&b.bidder_peer_id).copied().unwrap_or(b.eta_seconds);
        crate::track_record::awarded(&job_id, &b.bidder_peer_id, &auction.workload_type, eta);
    };
    let mut awards: Vec<Award> = vec![award(&net, &auction, &offer, &session, &topic, &job_id, &winner).await?];
    note(&winner);

    // ── wait for receipt ────────────────────────────────────────────
    // A twin fault (the accept reached another process running the winner's
    // identity) is not a result: the job goes to the next bidder at once, and
    // a valid receipt from any awarded worker ends the auction.
    let mut recv_deadline = Instant::now() + receipt_wait(auction.receipt_timeout, &winner);
    // A worker that fails the job (Failed/Timeout receipt) or never answers
    // hands it to the next bidder from this same auction, up to MAX_REAWARDS
    // times, instead of failing the whole job (2026-11-14: an outside node
    // fresh on a new model won every chat and failed each after ~60 s).
    let awarded_at = Instant::now();
    let mut reawards = 0usize;
    let mut failed_workers: Vec<String> = Vec::new();
    // The winner's lease on the job: it is asked over job control whether it
    // still holds it. The question runs in its own task and answers through
    // this channel, so the receipt stream is never left unread while a
    // worker is slow to answer.
    let (lease_tx, mut lease_rx) = tokio::sync::mpsc::unbounded_channel::<(String, Option<crate::job_control::Response>)>();
    let mut lease = Lease::start(&winner.bidder_peer_id);
    let mut lease_lost = false;
    'receipts: loop {
    while Instant::now() < recv_deadline {
        if auction.lease {
            if lease.peer != winner.bidder_peer_id {
                lease = Lease::start(&winner.bidder_peer_id);
            }
            while let Ok((peer, answer)) = lease_rx.try_recv() {
                if peer != lease.peer {
                    continue;
                }
                lease.asking = false;
                // The worker finished and still has the receipt: the copy sent
                // over gossip was lost on the way.
                let finished = answer
                    .as_ref()
                    .filter(|r| r.state == crate::job_control::State::Done)
                    .and_then(|r| r.receipt.clone())
                    .and_then(|v| serde_json::from_value::<JobReceipt>(v).ok())
                    .filter(|r| {
                        r.job_id == job_id
                            && r.worker_peer_id == lease.peer
                            && receipt_ref_matches(auction.external_ref.as_deref(), r.external_ref.as_deref())
                    });
                if let Some(receipt) = finished {
                    if receipt.status != JobStatus::Completed {
                        // It failed the job and the receipt saying so never arrived.
                        lease_lost = true;
                        continue;
                    }
                    if let Some(i) = awards.iter().position(|a| a.bid.bidder_peer_id == receipt.worker_peer_id)
                        && !is_twin_receipt(&receipt, &awards[i].bid)
                    {
                        let a = awards.swap_remove(i);
                        info!(%job_id, reawards, "buyer: receipt collected from the worker (the gossiped one was lost)");
                        return Ok(AuctionOutcome {
                            job_id,
                            accepted_bid: a.bid,
                            receipt,
                            external_ref: auction.external_ref.clone(),
                            result_key: a.result_key,
                            failed_workers: failed_workers.clone(),
                            considered: considered.clone(),
                        });
                    }
                    continue;
                }
                lease.strikes = lease_strikes(lease.strikes, answer.as_ref().map(|r| &r.state));
                if lease.strikes >= LEASE_LOST_AFTER {
                    lease_lost = true;
                }
            }
            if lease_lost {
                warn!(%job_id, worker = %lease.peer, "buyer: the winner no longer holds the job; not waiting out the receipt timeout");
                break;
            }
            if !lease.asking && Instant::now() >= lease.next_check {
                lease.next_check = Instant::now() + LEASE_POLL;
                if let Ok(peer) = lease.peer.parse::<c0mpute_net::PeerId>() {
                    lease.asking = true;
                    let (net, tx, id, name) = (net.clone(), lease_tx.clone(), job_id.clone(), lease.peer.clone());
                    tokio::spawn(async move {
                        let answer = tokio::time::timeout(LEASE_ASK_TIMEOUT, crate::job_control::ask(&net, peer, crate::job_control::Op::Status, &id))
                            .await
                            .ok()
                            .and_then(|r| r.ok());
                        let _ = tx.send((name, answer));
                    });
                }
            }
        }
        let mut remaining = recv_deadline.saturating_duration_since(Instant::now());
        if auction.lease {
            // Wake for the next question, or soon when an answer is on its way.
            let wake = if lease.asking { Duration::from_secs(1) } else { lease.next_check.saturating_duration_since(Instant::now()) };
            remaining = remaining.min(wake.max(Duration::from_millis(50)));
        }
        match tokio::time::timeout(remaining, rx.recv()).await {
            Ok(Ok(msg)) if msg.topic == topic => {
                let Ok(receipt) = serde_json::from_slice::<JobReceipt>(&msg.data) else {
                    continue;
                };
                if receipt.job_id != job_id {
                    continue;
                }
                let Some(i) = awards.iter().position(|a| a.bid.bidder_peer_id == receipt.worker_peer_id) else {
                    continue;
                };
                if !source_matches_claim(&msg, &receipt.worker_peer_id) {
                    warn!(
                        %job_id,
                        claimed = %receipt.worker_peer_id,
                        "buyer: discarding receipt, gossip source does not match claimed worker_peer_id"
                    );
                    continue;
                }
                if !receipt_ref_matches(auction.external_ref.as_deref(), receipt.external_ref.as_deref()) {
                    warn!(%job_id, "buyer: discarding receipt with a different external_ref");
                    continue;
                }
                if is_twin_receipt(&receipt, &awards[i].bid) {
                    // The same answer arrives directly and over gossip.
                    if awards[i].twin_reported {
                        continue;
                    }
                    awards[i].twin_reported = true;
                    let peer = receipt.worker_peer_id.clone();
                    let strikes = note_identity_fault(&peer);
                    warn!(
                        %job_id,
                        worker = %peer,
                        won = ?awards[i].bid.instance,
                        answered = ?receipt.instance,
                        strikes,
                        "buyer: the accept reached a twin of the winner (one identity running twice); not a compute fault, re-awarding"
                    );
                    retain_live_bids(&mut bids, unix_ms());
                    match bids.first().cloned() {
                        Some(next) => {
                            bids.remove(0);
                            info!(%job_id, winner = %next.bidder_peer_id, "buyer: job re-awarded to the next bidder");
                            match award(&net, &auction, &offer, &session, &topic, &job_id, &next).await {
                                Ok(a) => {
                                    recv_deadline =
                                        recv_deadline.max(Instant::now() + receipt_wait(auction.receipt_timeout, &next));
                                    note(&next);
                                    winner = next;
                                    awards.push(a);
                                }
                                Err(e) => warn!(%job_id, err = %e, "buyer: re-award failed"),
                            }
                        }
                        None => {
                            info!(%job_id, "buyer: no other bidder to re-award to; waiting for the process that holds the key")
                        }
                    }
                    continue;
                }
                // Only bids their workers still honour: a worker keeps its bid open for
                // BID_TTL, then discards an accept for it ("our bid expired before the
                // accept arrived") without a receipt, and the job sat out the whole
                // receipt wait (2.5x the bidder ETA, 34 min for a CPU song) before the
                // gateway auctioned it again. With no live bid left the failure returns
                // and the caller re-auctions at once.
                retain_live_bids(&mut bids, unix_ms());
                if receipt.status != JobStatus::Completed
                    && auction.reawards
                    && should_reaward(reawards, !bids.is_empty(), awarded_at.elapsed(), auction.deadline)
                {
                    let failed = awards.swap_remove(i);
                    let next = bids.remove(0);
                    bids.retain(|b| b.bidder_peer_id != next.bidder_peer_id);
                    warn!(
                        %job_id,
                        worker = %failed.bid.bidder_peer_id,
                        status = ?receipt.status,
                        next = %next.bidder_peer_id,
                        "buyer: worker failed the job; re-awarding to the next bidder"
                    );
                    failed_workers.push(failed.bid.bidder_peer_id.clone());
                    match award(&net, &auction, &offer, &session, &topic, &job_id, &next).await {
                        Ok(a) => {
                            reawards += 1;
                            recv_deadline = Instant::now() + receipt_wait(auction.receipt_timeout, &next);
                            note(&next);
                            winner = next;
                            awards.push(a);
                            continue;
                        }
                        Err(e) => {
                            warn!(%job_id, err = %e, "buyer: re-award failed; returning the failed receipt");
                            awards.push(failed);
                            let i = awards.len() - 1;
                            let a = awards.swap_remove(i);
                            return Ok(AuctionOutcome {
                                job_id,
                                accepted_bid: a.bid,
                                receipt,
                                external_ref: auction.external_ref.clone(),
                                result_key: a.result_key,
                                failed_workers: failed_workers.clone(),
                                considered: considered.clone(),
                            });
                        }
                    }
                }
                let a = awards.swap_remove(i);
                info!(
                    %job_id,
                    status = ?receipt.status,
                    output_hash = ?receipt.output_hash,
                    reawards,
                    "buyer: receipt received"
                );
                return Ok(AuctionOutcome {
                    job_id,
                    accepted_bid: a.bid,
                    receipt,
                    external_ref: auction.external_ref.clone(),
                    result_key: a.result_key,
                    failed_workers: failed_workers.clone(),
                    considered: considered.clone(),
                });
            }
            Ok(Ok(_)) => continue,
            Ok(Err(broadcast::error::RecvError::Lagged(n))) => {
                warn!(skipped = n, "buyer: receipt stream lagged");
            }
            Ok(Err(_)) => break 'receipts,
            // Woken for the lease, or the receipt wait is over.
            Err(_) => {
                if Instant::now() >= recv_deadline {
                    break;
                }
            }
        }
    }
    // No receipt in time from the current winner: the next bidder, if any,
    // while its bid is still live (see the failed-receipt path above).
    retain_live_bids(&mut bids, unix_ms());
    if auction.reawards && should_reaward(reawards, !bids.is_empty(), awarded_at.elapsed(), auction.deadline) {
        let next = bids.remove(0);
        bids.retain(|b| b.bidder_peer_id != next.bidder_peer_id);
        warn!(
            %job_id,
            worker = %winner.bidder_peer_id,
            next = %next.bidder_peer_id,
            "buyer: no receipt in time; re-awarding to the next bidder"
        );
        failed_workers.push(winner.bidder_peer_id.clone());
        match award(&net, &auction, &offer, &session, &topic, &job_id, &next).await {
            Ok(a) => {
                reawards += 1;
                recv_deadline = Instant::now() + receipt_wait(auction.receipt_timeout, &next);
                note(&next);
                winner = next;
                awards.push(a);
                lease_lost = false;
                continue 'receipts;
            }
            Err(e) => warn!(%job_id, err = %e, "buyer: re-award failed"),
        }
    }
    break 'receipts;
    }

    // Taking a job and going silent counts against a node as a failure does.
    crate::track_record::finished(&job_id, &winner.bidder_peer_id, false);
    for w in &failed_workers {
        crate::track_record::finished(&job_id, w, false);
    }
    if lease_lost {
        return Err(AuctionFailure::NoReceipt(format!(
            "winner {} no longer holds the job (it restarted, dropped it or failed it without a receipt)",
            winner.bidder_peer_id
        ))
        .into());
    }
    Err(AuctionFailure::NoReceipt(format!(
        "no receipt from winner {} within {:?}",
        winner.bidder_peer_id,
        receipt_wait(auction.receipt_timeout, &winner)
    ))
    .into())
}

/// How long a winner has after the award before it is first asked whether it
/// holds the job: the accept travels over gossip and the worker registers the
/// job when it arrives.
const LEASE_GRACE: Duration = Duration::from_secs(30);
/// How often the winner is asked after that.
const LEASE_POLL: Duration = Duration::from_secs(20);
const LEASE_ASK_TIMEOUT: Duration = Duration::from_secs(8);
/// This many answers in a row of "I do not have that job" end the wait.
const LEASE_LOST_AFTER: u32 = 2;

/// The current winner's hold on the job, as the buyer knows it.
struct Lease {
    peer: String,
    strikes: u32,
    next_check: Instant,
    asking: bool,
}

impl Lease {
    fn start(peer: &str) -> Self {
        Self { peer: peer.to_string(), strikes: 0, next_check: Instant::now() + LEASE_GRACE, asking: false }
    }
}

/// Strikes against a lease after one answer. Only a worker that answers and
/// says it does not have the job (or that it was cancelled) counts: that is
/// a restart or a lost accept. A worker that cannot be reached proves
/// nothing (it may sit behind NAT, or be too busy to answer), so the count
/// stays where it is and the receipt timeout remains the limit.
pub(crate) fn lease_strikes(strikes: u32, state: Option<&crate::job_control::State>) -> u32 {
    use crate::job_control::State;
    match state {
        Some(State::Unknown | State::Cancelled) => strikes.saturating_add(1),
        Some(State::Running | State::Done) => 0,
        None => strikes,
    }
}

/// One awarded worker: its bid, the key its result opens with, and its
/// sealed spec held for it to fetch until the auction ends.
struct Award {
    _fetch: Option<crate::buyer_queue::FetchPermit>,
    bid: JobBid,
    result_key: c0mpute_net::topics::JobKey,
    _payload: crate::job_e2e::PayloadGuard,
    /// Its twin already answered; a second copy of that answer is ignored.
    twin_reported: bool,
}

/// Seal the spec to `winner` alone and tell it (directly and on the topic).
async fn award(
    net: &Arc<Libp2pNetwork>,
    auction: &JobAuction,
    offer: &JobOffer,
    session: &crate::job_e2e::BuyerSession,
    topic: &str,
    job_id: &str,
    winner: &JobBid,
) -> Result<Award> {
    let fetch = if auction.workload_type == crate::crawl::WORKLOAD {
        Some(crate::buyer_queue::FetchPermit::reserve(&winner.bidder_peer_id)
            .ok_or_else(|| AuctionFailure::NoBids("fetch worker is busy".into()))?)
    } else {
        None
    };
    info!(
        %job_id,
        winner = %winner.bidder_peer_id,
        price = winner.price_usd,
        bench = ?winner.bench_score,
        load = ?winner.load,
        eta = winner.eta_seconds,
        gpu = ?winner.gpu,
        model = ?winner.model,
        policy = ?auction.policy,
        "buyer: winner chosen"
    );
    note_win(&auction.workload_type, &winner.bidder_peer_id, unix_ms());
    let winner_peer: c0mpute_net::PeerId = winner
        .bidder_peer_id
        .parse()
        .map_err(|e| anyhow::anyhow!("winner peer id: {e}"))?;
    let (sealed, result_key) = session.seal_for(job_id, &auction.workload_type, &offer.buyer_peer_id, winner)?;
    // Pushed on the direct accept when it fits one request; also held until
    // the auction ends (receipt or timeout) for the winner to fetch over
    // request-response. Never on gossip.
    let sealed_b64 = (sealed.len() <= crate::job_e2e::MAX_PUSHED_SPEC)
        .then(|| base64::Engine::encode(&base64::engine::general_purpose::STANDARD, &sealed));
    let payload = crate::job_e2e::hold_payload(net, job_id, winner_peer, sealed);

    let accept = JobAccept {
        job_id: job_id.to_string(),
        buyer_peer_id: offer.buyer_peer_id.clone(),
        winning_bidder_peer_id: winner.bidder_peer_id.clone(),
        agreed_price_usd: winner.price_usd,
        workload_type: auction.workload_type.clone(),
        spec_inline: None,
        published_at_ms: unix_ms(),
        external_ref: auction.external_ref.clone(),
        buyer_addrs: crate::reachability::buyer_external_addrs(
            std::env::var("C0MPUTE_P2P_EXTERNAL").ok().as_deref(),
            &offer.buyer_peer_id,
        ),
        e2e: Some(c0mpute_net::topics::JOB_E2E_VERSION),
        sealed_spec: None,
        result_key: None,
        // A twin (another process with this peer id) that hears the accept
        // knows from this that the job is not its own.
        winning_instance: winner.instance.clone(),
    };
    // Tell the winner directly as well as on the topic: an accept lost on
    // the mesh used to leave the buyer waiting out the whole receipt timeout.
    // The direct accept carries the sealed spec, so the winner starts without
    // a round trip back (and without having to dial us at all); it goes
    // first, so it is normally the one the winner acts on.
    let mut direct_accept = accept.clone();
    direct_accept.sealed_spec = sealed_b64;
    let accept_bytes = serde_json::to_vec(&direct_accept)?;
    // A winner whose bid reached us only over gossip may have no address we
    // know: take the addresses its bid gave (same host or LAN), else look it
    // up in the DHT, before the direct send.
    if let Some(e) = &winner.e2e {
        let own = net.listen_addrs().await.unwrap_or_default();
        for a in crate::reachability::hint_addrs(&e.addrs, &own) {
            net.add_peer_address(winner_peer, a).await;
        }
    }
    if let Err(e) = net.reach(winner_peer, DIRECT_ACCEPT_TIMEOUT).await {
        debug!(%job_id, err = %e, "buyer: winner not reachable directly yet");
    }
    let direct = net
        .send_direct(winner_peer, topic, &accept_bytes, DIRECT_ACCEPT_TIMEOUT)
        .await;
    let gossip = publish_json(net, topic, &accept).await;
    match (&direct, gossip) {
        (Ok(()), _) => debug!(%job_id, "buyer: accept delivered to the winner"),
        (Err(e), Ok(())) => debug!(%job_id, err = %e, "buyer: accept on gossip only"),
        (Err(e), Err(g)) => {
            warn!(%job_id, direct_err = %e, gossip_err = %g, "buyer: accept not delivered");
            return Err(g);
        }
    }
    if let Some(tx) = &auction.accept_notify {
        let _ = tx.send((job_id.to_string(), winner.clone()));
    }
    if let (Some(f), Some(e)) = (&auction.on_accept, &winner.e2e) {
        f(&crate::job_e2e::InFlightJob {
            job_id: job_id.to_string(),
            workload: auction.workload_type.clone(),
            buyer_peer: offer.buyer_peer_id.clone(),
            winner_peer: winner.bidder_peer_id.clone(),
            worker_key: e.worker_key.clone(),
            price_usd: winner.price_usd,
            external_ref: auction.external_ref.clone(),
            accepted_at_ms: unix_ms(),
        });
    }
    Ok(Award {
        _fetch: fetch,
        bid: winner.clone(),
        result_key,
        _payload: payload,
        twin_reported: false,
    })
}

/// Two bids under one peer id from different processes (instance ids).
pub(crate) fn is_twin_bid(held: &JobBid, new: &JobBid) -> bool {
    matches!((&held.instance, &new.instance), (Some(a), Some(b)) if a != b)
}

/// A receipt that is not the awarded process's answer: marked as a twin
/// fault, or from another instance than the bid that won.
pub(crate) fn is_twin_receipt(receipt: &JobReceipt, won: &JobBid) -> bool {
    receipt.fault.as_deref() == Some(c0mpute_net::topics::FAULT_IDENTITY_TWIN)
        || matches!((&receipt.instance, &won.instance), (Some(a), Some(b)) if a != b)
}

/// Twin faults per peer within [`IDENTITY_FAULT_WINDOW`]. One is a duplicate
/// that the older twin resolves by itself; [`IDENTITY_FAULT_BENCH`] of them
/// means it keeps happening, and the peer's bids are kept back like a
/// benched worker's until the window passes.
pub const IDENTITY_FAULT_WINDOW: Duration = Duration::from_secs(60 * 60);
pub const IDENTITY_FAULT_BENCH: usize = 3;

fn identity_faults() -> &'static std::sync::Mutex<std::collections::HashMap<String, Vec<std::time::Instant>>> {
    static F: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<String, Vec<std::time::Instant>>>> =
        std::sync::OnceLock::new();
    F.get_or_init(Default::default)
}

/// Record a twin fault for `peer`; returns how many it has in the window.
pub fn note_identity_fault(peer: &str) -> usize {
    let mut m = identity_faults().lock().unwrap_or_else(|e| e.into_inner());
    let v = m.entry(peer.to_string()).or_default();
    v.retain(|t| t.elapsed() < IDENTITY_FAULT_WINDOW);
    v.push(std::time::Instant::now());
    v.len()
}

/// Whether `peer` keeps answering through a twin ([`IDENTITY_FAULT_BENCH`]
/// faults within the window).
pub fn identity_faulty(peer: &str) -> bool {
    let m = identity_faults().lock().unwrap_or_else(|e| e.into_inner());
    m.get(peer)
        .is_some_and(|v| v.iter().filter(|t| t.elapsed() < IDENTITY_FAULT_WINDOW).count() >= IDENTITY_FAULT_BENCH)
}

/// Why [`resume_auction`] could not collect a job: the caller re-auctions.
#[derive(Debug)]
pub enum ResumeFailure {
    /// The worker does not know the job (restarted, or never got it), it
    /// was cancelled, or it cannot be reached.
    Gone(String),
    /// The worker still runs it but no receipt came within the time left.
    NoReceipt(String),
}

impl std::fmt::Display for ResumeFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Gone(m) => write!(f, "job gone: {m}"),
            Self::NoReceipt(m) => write!(f, "no receipt: {m}"),
        }
    }
}

impl std::error::Error for ResumeFailure {}

/// How often a resumed job asks its worker where it stands while waiting.
const RESUME_POLL: Duration = Duration::from_secs(20);

/// After a restart: collect a job a worker is still running for us (or has
/// finished) instead of auctioning it again. The result key is re-derived
/// from this node's job secret and the job id
/// ([`crate::job_e2e::resume_result_key`]); the worker is asked over
/// `c0mpute.job.control.v1`. A worker that does not know the job (or cannot
/// be reached) yields [`ResumeFailure::Gone`].
pub async fn resume_auction(
    net: Arc<Libp2pNetwork>,
    job: &crate::job_e2e::InFlightJob,
    receipt_timeout: Duration,
) -> Result<AuctionOutcome> {
    use crate::job_control::{Op, State};
    let result_key = crate::job_e2e::resume_result_key(&net, job)?;
    let worker: c0mpute_net::PeerId =
        job.winner_peer.parse().map_err(|e| anyhow::anyhow!("winner peer id: {e}"))?;
    let topic = job_topic(&job.workload);
    net.subscribe(&topic).await?;
    let mut rx = net.messages();
    let outcome = |receipt: JobReceipt, key: c0mpute_net::topics::JobKey| AuctionOutcome {
        job_id: job.job_id.clone(),
        accepted_bid: JobBid {
            job_id: job.job_id.clone(),
            bidder_peer_id: job.winner_peer.clone(),
            bidder_did: None,
            price_usd: job.price_usd,
            eta_seconds: 0,
            published_at_ms: job.accepted_at_ms,
            expires_at_ms: None,
            bench_score: None,
            load: None,
            e2e: None,
            instance: None,
            model: None,
            fallback: None,
            gpu: None,
            warm: None,
        },
        receipt,
        external_ref: job.external_ref.clone(),
        result_key: key,
        failed_workers: Vec::new(),
        considered: Vec::new(),
    };
    // A receipt is only taken from the winner itself, for this job.
    let valid = |r: &JobReceipt| r.job_id == job.job_id && r.worker_peer_id == job.winner_peer;
    let deadline = Instant::now() + receipt_timeout;
    loop {
        if let Err(e) = net.reach(worker, Duration::from_secs(10)).await {
            debug!(job_id = %job.job_id, err = %e, "buyer: resumed job's worker not reachable yet");
        }
        let status = crate::job_control::ask(&net, worker, Op::Status, &job.job_id).await;
        match status {
            Ok(r) if r.state == State::Done => {
                let receipt: JobReceipt = r
                    .receipt
                    .and_then(|v| serde_json::from_value(v).ok())
                    .ok_or_else(|| ResumeFailure::Gone("worker reported done without a receipt".into()))?;
                if !valid(&receipt) {
                    return Err(ResumeFailure::Gone("worker returned another job's receipt".into()).into());
                }
                info!(job_id = %job.job_id, status = ?receipt.status, "buyer: resumed job had finished");
                return Ok(outcome(receipt, result_key));
            }
            Ok(r) if r.state == State::Running => {
                debug!(job_id = %job.job_id, "buyer: resumed job still running on its worker");
            }
            Ok(r) => return Err(ResumeFailure::Gone(format!("worker reports {:?}", r.state)).into()),
            Err(e) => return Err(ResumeFailure::Gone(format!("worker not reachable: {e:#}")).into()),
        }
        // Still running: wait for its receipt, asking again now and then in
        // case the receipt is lost.
        let until = (Instant::now() + RESUME_POLL).min(deadline);
        while Instant::now() < until {
            match tokio::time::timeout(until.saturating_duration_since(Instant::now()), rx.recv()).await {
                Ok(Ok(msg)) if msg.topic == topic => {
                    if let Ok(receipt) = serde_json::from_slice::<JobReceipt>(&msg.data)
                        && valid(&receipt)
                        && source_matches_claim(&msg, &receipt.worker_peer_id)
                    {
                        info!(job_id = %job.job_id, status = ?receipt.status, "buyer: resumed job's receipt received");
                        return Ok(outcome(receipt, result_key));
                    }
                }
                Ok(Ok(_)) | Ok(Err(broadcast::error::RecvError::Lagged(_))) => {}
                Ok(Err(_)) => break,
                Err(_) => break,
            }
        }
        if Instant::now() >= deadline {
            return Err(ResumeFailure::NoReceipt(format!("no receipt within {receipt_timeout:?}")).into());
        }
    }
}

/// Tell the worker running `job` to stop: the buyer gave up on it (it is
/// being re-auctioned or the request was abandoned). Best effort.
pub async fn cancel_job(net: &Libp2pNetwork, job: &crate::job_e2e::InFlightJob) {
    let Ok(worker) = job.winner_peer.parse::<c0mpute_net::PeerId>() else { return };
    if net.reach(worker, Duration::from_secs(5)).await.is_err() {
        return;
    }
    match crate::job_control::ask(net, worker, crate::job_control::Op::Cancel, &job.job_id).await {
        Ok(r) => info!(job_id = %job.job_id, state = ?r.state, "buyer: cancelled an abandoned job"),
        Err(e) => debug!(job_id = %job.job_id, err = %e, "buyer: cancel not delivered"),
    }
}

/// [`run_auction`] that waits in a queue instead of failing when nobody
/// bids: re-offers with the gateway's backoff ([`crate::buyer_queue`], 5 s
/// doubling to 30 s) until a worker takes it or `max_wait` runs out, then
/// fails with `no worker for <workload> within <max_wait>`. `make` builds
/// each round's auction (a fresh job id each time); `on_wait` is told how
/// long it has waited before each pause, for a "queued" line.
pub async fn run_auction_queued(
    net: Arc<Libp2pNetwork>,
    make: impl Fn() -> JobAuction,
    max_wait: Duration,
    mut on_wait: impl FnMut(Duration),
) -> Result<AuctionOutcome> {
    let queue = crate::buyer_queue::QueueConfig::default();
    let started = Instant::now();
    let mut round = 0u32;
    loop {
        let auction = make();
        let workload = auction.workload_type.clone();
        match run_auction(net.clone(), auction).await {
            Err(e) if matches!(e.downcast_ref::<AuctionFailure>(), Some(AuctionFailure::NoBids(_))) => {
                let waited = started.elapsed();
                if waited >= max_wait {
                    bail!(crate::buyer_queue::expired_message(&workload, None, max_wait));
                }
                on_wait(waited);
                sleep(queue.backoff(round, max_wait - waited)).await;
                round += 1;
            }
            other => return other,
        }
    }
}

/// Canary probe: publish an offer for `workload` exactly as a buyer would,
/// count the distinct live bids that arrive within `window`, and accept none
/// (a bid reserves a worker only for the window plus a few seconds). Returns
/// the bid count; nothing runs anywhere.
pub async fn probe_auction(
    net: Arc<Libp2pNetwork>,
    workload: &str,
    spec_inline: serde_json::Value,
    required_capabilities: Vec<String>,
    window: Duration,
) -> Result<usize> {
    let topic = job_topic(workload);
    net.subscribe(&topic).await?;
    let mut rx = net.messages();
    let job_id = Uuid::new_v4().to_string();
    let now_ms = unix_ms();
    let session = crate::job_e2e::BuyerSession::new(&spec_inline, false)?;
    let offer = JobOffer {
        job_id: job_id.clone(),
        workload_type: workload.to_string(),
        buyer_peer_id: net.peer_id().to_base58(),
        buyer_did: None,
        spec_hash: session.spec_hash(),
        spec_inline: None,
        required_capabilities: e2e_required_capabilities(&required_capabilities, false),
        // Never accepted, so nothing is paid; a 0 cap made every worker with
        // a price floor skip the probe and the canary counted only free nodes.
        max_price_usd: PROBE_CAP_USD,
        deadline_unix_ms: now_ms + 10 * 60 * 1000,
        published_at_ms: now_ms,
        external_ref: None,
        buyer_addrs: offer_buyer_addrs(&net).await,
        bid_window_ms: Some(window.as_millis() as u64),
        e2e: Some(session.offer_part(workload, &spec_inline, Vec::new())),
    };
    publish_json(&net, &topic, &offer).await?;
    let deadline = Instant::now() + window;
    let mut bidders: Vec<String> = Vec::new();
    while let Ok(next) =
        tokio::time::timeout(deadline.saturating_duration_since(Instant::now()), rx.recv()).await
    {
        let msg = match next {
            Ok(m) => m,
            Err(broadcast::error::RecvError::Lagged(_)) => continue,
            Err(_) => break,
        };
        if msg.topic != topic {
            continue;
        }
        if let Ok(bid) = serde_json::from_slice::<JobBid>(&msg.data)
            && bid.job_id == job_id
            && bid.is_live(unix_ms())
            && source_matches_claim(&msg, &bid.bidder_peer_id)
            && !bidders.contains(&bid.bidder_peer_id)
        {
            bidders.push(bid.bidder_peer_id);
        }
    }
    debug!(%job_id, workload, bids = bidders.len(), "buyer: canary probe closed");
    Ok(bidders.len())
}

/// Longest the buyer waits on the direct delivery of its accept.
const DIRECT_ACCEPT_TIMEOUT: Duration = Duration::from_secs(5);

/// Public addresses a worker can dial us on: `C0MPUTE_P2P_EXTERNAL` plus the
/// addresses the swarm confirmed as external, each ending in our peer id.
/// Workers keep only public IPs from these (`reachability::dialable_buyer_addrs`).
async fn offer_buyer_addrs(net: &Libp2pNetwork) -> Vec<String> {
    let me = net.peer_id().to_base58();
    let mut addrs = crate::reachability::buyer_external_addrs(
        std::env::var("C0MPUTE_P2P_EXTERNAL").ok().as_deref(),
        &me,
    );
    for addr in net.advertised_addrs().await {
        let s = addr.to_string();
        let full = if s.contains("/p2p/") { s } else { format!("{s}/p2p/{me}") };
        if !addrs.contains(&full)
            && !crate::reachability::dialable_buyer_addrs(std::slice::from_ref(&full), &me).is_empty()
        {
            addrs.push(full);
        }
    }
    addrs.truncate(crate::reachability::MAX_BUYER_ADDRS);
    addrs
}

async fn publish_json<T: serde::Serialize>(
    net: &Libp2pNetwork,
    topic: &str,
    value: &T,
) -> Result<()> {
    let bytes = serde_json::to_vec(value)?;
    // First publish on a fresh topic can race the gossipsub mesh
    // forming. Retry briefly if no peers are subscribed yet.
    for attempt in 0..3 {
        match net.publish(topic, bytes.clone()).await {
            Ok(()) => return Ok(()),
            Err(e) => {
                debug!(attempt, err = %e, "publish retry");
                sleep(Duration::from_millis(200 * (attempt + 1))).await;
            }
        }
    }
    net.publish(topic, bytes).await
}

/// Bench score a workload's receipt timeout is calibrated for (dev2's image
/// worker scores ~5,500 and draws a 512x512 image in ~2 min).
pub const REFERENCE_BENCH_SCORE: u32 = 5_000;

/// How long to wait for `winner`'s receipt: the auction's timeout, longer
/// for a winner that says it needs longer (2.5x its quoted ETA) or that
/// How many times one job moves to the next bidder after its worker failed it
/// (a Failed/Timeout receipt, or no receipt in time), on top of the first award.
pub const MAX_REAWARDS: usize = 2;

/// Should a job its worker could not finish go to the next bidder? Only while
/// there is one, re-awards are left, and the job is still inside its deadline:
/// a buyer waiting on the answer (Infernet chat) falls back on its own after.
pub(crate) fn should_reaward(reawards: usize, has_next: bool, elapsed: Duration, deadline: Duration) -> bool {
    has_next && reawards < MAX_REAWARDS && elapsed < deadline
}

/// benchmarks slower than [`REFERENCE_BENCH_SCORE`] (scaled by how much
/// slower), never more than 4x the timeout. A slow CPU node (bench 1,606)
/// needed ~7 min per image against a 6 min timeout: it was benched for
/// "never delivered", the job re-queued and went straight back to it.
pub fn receipt_wait(base: Duration, winner: &JobBid) -> Duration {
    let by_eta = Duration::from_secs(winner.eta_seconds.saturating_mul(5) / 2);
    let by_bench = match winner.bench_score {
        Some(score) if score > 0 && score < REFERENCE_BENCH_SCORE => {
            base.mul_f64(REFERENCE_BENCH_SCORE as f64 / score as f64)
        }
        _ => base,
    };
    base.max(by_eta).max(by_bench).min(base.saturating_mul(4))
}

/// Gossipsub gives us a cryptographically-authenticated `source: Option<PeerId>`
/// (see `c0mpute_net::GossipMessage`) that cannot be forged by another peer —
/// `capabilities.rs`'s ad registry already keys off it for the same reason.
/// `JobBid.bidder_peer_id` / `JobReceipt.worker_peer_id` are just self-reported
/// strings inside the signed-later-but-not-yet payload, so without this check
/// any peer can claim to be any other peer_id in a bid or completion receipt.
pub(crate) fn source_matches_claim(msg: &GossipMessage, claimed_peer_id: &str) -> bool {
    match &msg.source {
        Some(source) => source.to_base58() == claimed_peer_id,
        None => false,
    }
}

/// Drop bids whose `expires_at_ms` has passed (bids from old workers carry
/// none and never expire).
pub(crate) fn retain_live_bids(bids: &mut Vec<JobBid>, now_ms: u64) {
    bids.retain(|bid| bid.is_live(now_ms));
}

/// A receipt's `external_ref` must be ours when present; workers older than
/// 0.2.49 do not echo it, so absence is accepted.
pub(crate) fn receipt_ref_matches(ours: Option<&str>, theirs: Option<&str>) -> bool {
    theirs.is_none() || theirs == ours
}

fn unix_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

// Dummy use to suppress "unused" if `JobStatus` isn't referenced elsewhere
// in this module — it's part of the receipt we return.
#[allow(dead_code)]
fn _status_link(s: JobStatus) -> JobStatus {
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bid(peer: &str, expires_at_ms: Option<u64>) -> JobBid {
        JobBid {
            job_id: "j".into(),
            bidder_peer_id: peer.into(),
            bidder_did: None,
            price_usd: 0.1,
            eta_seconds: 60,
            published_at_ms: 0,
            expires_at_ms,
            bench_score: None,
            load: None,
            e2e: None,
            instance: None,
            model: None,
            fallback: None,
            gpu: None,
            warm: None,
        }
    }

    #[test]
    fn expired_bids_are_ignored() {
        let mut bids = vec![
            bid("old", None),
            bid("live", Some(2_000)),
            bid("stale", Some(1_000)),
        ];
        retain_live_bids(&mut bids, 1_500);
        let peers: Vec<_> = bids.iter().map(|b| b.bidder_peer_id.as_str()).collect();
        assert_eq!(peers, ["old", "live"]);
    }

    #[test]
    fn a_reaward_never_goes_to_an_expired_bid() {
        // 2026-11-15: two workers failed a song, then the third bid (placed
        // 70 s earlier, worker TTL 60 s) won the re-award; that worker
        // discarded the accept and the job hung 20 min. Prune first: with no
        // live bid left there is nothing to re-award, so the caller re-auctions.
        let mut bids = vec![bid("expired-runner-up", Some(60_000))];
        retain_live_bids(&mut bids, 70_000);
        assert!(!should_reaward(0, !bids.is_empty(), Duration::from_secs(70), Duration::from_secs(600)));
        let mut bids = vec![bid("live-runner-up", Some(80_000))];
        retain_live_bids(&mut bids, 70_000);
        assert!(should_reaward(0, !bids.is_empty(), Duration::from_secs(70), Duration::from_secs(600)));
    }

    #[test]
    fn receipt_external_ref_must_match_when_echoed() {
        assert!(receipt_ref_matches(Some("inf:1"), Some("inf:1")));
        assert!(receipt_ref_matches(Some("inf:1"), None), "old worker");
        assert!(receipt_ref_matches(None, None));
        assert!(!receipt_ref_matches(Some("inf:1"), Some("inf:2")));
        assert!(!receipt_ref_matches(None, Some("inf:2")));
    }

    #[test]
    fn external_ref_builder() {
        let a = JobAuction::new("ffmpeg.transcode", serde_json::json!({}))
            .with_external_ref(Some("coinpay:inv_9".into()));
        assert_eq!(a.external_ref.as_deref(), Some("coinpay:inv_9"));
        assert_eq!(
            JobAuction::new("x", serde_json::json!({})).external_ref,
            None
        );
    }

    #[test]
    fn slow_or_busy_winners_get_longer_to_deliver() {
        let base = Duration::from_secs(360);
        let mut b = bid("w", None);
        b.eta_seconds = 60;
        b.bench_score = Some(5_560);
        assert_eq!(receipt_wait(base, &b), base, "a reference-speed node: the plain timeout");
        b.bench_score = Some(1_606);
        let slow = receipt_wait(base, &b);
        assert!(slow > Duration::from_secs(1100) && slow < Duration::from_secs(1200), "{slow:?}");
        b.bench_score = None;
        b.eta_seconds = 400;
        assert_eq!(receipt_wait(base, &b), Duration::from_secs(1000), "2.5x its own ETA");
        b.eta_seconds = 1_000_000;
        assert_eq!(receipt_wait(base, &b), base * 4, "capped");
    }

}

#[cfg(test)]
mod reaward_tests {
    use super::*;

    #[test]
    fn reawards_only_with_a_next_bidder_budget_and_time() {
        let d = Duration::from_secs(300);
        assert!(should_reaward(0, true, Duration::from_secs(60), d));
        assert!(should_reaward(MAX_REAWARDS - 1, true, Duration::from_secs(60), d));
        assert!(!should_reaward(MAX_REAWARDS, true, Duration::from_secs(60), d), "budget spent");
        assert!(!should_reaward(0, false, Duration::from_secs(60), d), "nobody else bid");
        assert!(!should_reaward(0, true, Duration::from_secs(301), d), "past the job deadline");
    }

    #[test]
    fn a_lease_is_lost_only_on_the_workers_own_word() {
        use crate::job_control::State;
        // Two answers in a row of "unknown" lose it.
        let one = lease_strikes(0, Some(&State::Unknown));
        assert_eq!(one, 1);
        assert!(one < LEASE_LOST_AFTER);
        assert!(lease_strikes(one, Some(&State::Unknown)) >= LEASE_LOST_AFTER);
        assert_eq!(lease_strikes(1, Some(&State::Cancelled)), 2);
        // A worker that says it is running (or done) holds it again.
        assert_eq!(lease_strikes(1, Some(&State::Running)), 0);
        assert_eq!(lease_strikes(1, Some(&State::Done)), 0);
        // No answer at all changes nothing, however often.
        assert_eq!(lease_strikes(0, None), 0);
        assert_eq!(lease_strikes(1, None), 1);
        // The first question waits for the accept to arrive.
        assert!(Lease::start("12D3KooWx").next_check > Instant::now() + Duration::from_secs(20));
    }
}
