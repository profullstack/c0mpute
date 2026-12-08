//! Authenticated HTTP bridge from applications to the c0mpute P2P speech jobs.
//!
//! Run this on a small buyer node near the application. Synthesis and
//! transcription execute on workers that advertise the requested CPU model.

use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result, bail};
use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, Path, Query, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use c0mpute_net::Libp2pNetwork;
use c0mpute_store::ChunkStore;
use serde::{Deserialize, Serialize};
use tokio::sync::Semaphore;
use tower_http::trace::TraceLayer;

use crate::{Config, JobAuction, Supervisor, run_auction};

const MAX_TTS_CHARS: usize = 6_000;
const MAX_CONCURRENT_SPEECH_JOBS: usize = 6;
const MAX_AUDIO_BYTES: usize = 25 * 1024 * 1024;
const MAX_WAV_BYTES: usize = 20 * 1024 * 1024;
const MAX_SPEECH_WORKER_ATTEMPTS: usize = 3;
const MAX_CONCURRENT_IMAGE_JOBS: usize = 4;
/// A healthy CPU worker draws an image in ~2 minutes. One that has not
/// answered in 6 is benched and the job goes to the next worker.
const IMAGE_RECEIPT_TIMEOUT: Duration = Duration::from_secs(6 * 60);
/// Songs in flight through one gateway; each holds a whole worker for minutes.
const MAX_CONCURRENT_MUSIC_JOBS: usize = 4;
/// Clips in flight through one gateway (their own queue, not the images').
const MAX_CONCURRENT_VIDEO_JOBS: usize = 2;
const MAX_CONCURRENT_OCR_JOBS: usize = 4;
const MAX_CONCURRENT_EMBED_JOBS: usize = 8;
const MAX_CONCURRENT_CAPTCHA_JOBS: usize = 16;
/// Screenshots in flight (each holds a worker's browser for a few seconds and
/// an image of up to 8 MiB here).
const MAX_CONCURRENT_SCREENSHOT_JOBS: usize = 16;
/// A screenshot is done in under a minute; a winner silent for two is benched.
const SCREENSHOT_RECEIPT_TIMEOUT: Duration = Duration::from_secs(2 * 60);

#[derive(Clone)]
struct GatewayState {
    net: Arc<Libp2pNetwork>,
    store: ChunkStore,
    token: Arc<str>,
    max_price_usd: f64,
    tts_slots: Arc<Semaphore>,
    stt_slots: Arc<Semaphore>,
    /// Image jobs in flight from this gateway (each holds a worker ~2 min).
    image_slots: Arc<Semaphore>,
    music_slots: Arc<Semaphore>,
    video_slots: Arc<Semaphore>,
    /// Queue limits (see `buyer_queue`).
    queue: Arc<crate::buyer_queue::QueueConfig>,
    /// Queued and running tracked requests, FIFO per workload.
    board: crate::buyer_queue::QueueBoard,
    /// Only the oldest queued request of a queue auctions (FIFO hand-out).
    turns: crate::buyer_queue::AuctionTurns,
    /// OCR jobs in flight (each holds an input of up to 32 MiB here).
    ocr_slots: Arc<Semaphore>,
    /// Embedding jobs in flight.
    embed_slots: Arc<Semaphore>,
    /// Captcha jobs in flight (each a few KiB and a second or two of CPU).
    captcha_slots: Arc<Semaphore>,
    /// Screenshot jobs in flight.
    screenshot_slots: Arc<Semaphore>,
    /// Warm, pinned sessions this node is holding (see `speech_session`).
    sessions: crate::speech_session::SessionStore,
    /// Workers that won and did not deliver, benched for a while.
    penalties: crate::penalty_box::PenaltyBox,
    /// Live stages of long requests (songs), by the caller's x-request-id.
    progress: crate::job_progress::ProgressBoard,
    /// Finished tracked requests, collectable at GET /v1/result/{id}.
    results: crate::job_progress::ResultStore,
    /// Unfinished tracked requests, re-run after a gateway restart.
    pending: crate::job_progress::PendingStore,
    /// Peers whose own capability ads carry `c0mpute:adult`; adult jobs are
    /// awarded only to them.
    adult_peers: AdultPeers,
    /// The task running each tracked request, so `DELETE /v1/result/{id}`
    /// can stop it (and its workload, to leave the queue board).
    tasks: TrackedTasks,
    /// Accounts' fine-tuned adapters stored here for `/v1/text/infer`.
    adapters: crate::text::AdapterBook,
}

/// Running tracked requests by request id: the task's abort handle and its workload.
type TrackedTasks = Arc<std::sync::Mutex<std::collections::HashMap<String, (tokio::task::AbortHandle, &'static str)>>>;

/// What `DELETE /v1/result/{id}` did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CancelOutcome {
    /// It was queued or running and is now stopped.
    Cancelled,
    /// A cancel for it already went through.
    AlreadyCancelled,
    /// It had already finished (or failed); nothing to stop.
    Finished,
    /// Unknown here.
    NotFound,
}

/// Stop a tracked request everywhere this gateway holds it: abort its task
/// (dropping its auction turn and queue slot), forget it on the pending store
/// (so a restart does not resume it) and the queue board, and record it as
/// cancelled for GET /v1/result and /v1/progress. Returns the job a worker
/// was already running for it, which the caller cancels on the network.
fn cancel_local(
    tasks: &TrackedTasks,
    results: &crate::job_progress::ResultStore,
    pending: &crate::job_progress::PendingStore,
    board: &crate::buyer_queue::QueueBoard,
    progress: &crate::job_progress::ProgressBoard,
    key: &str,
) -> (CancelOutcome, Option<crate::job_e2e::InFlightJob>) {
    use crate::job_progress::Stored;
    let running = tasks.lock().ok().and_then(|mut t| t.remove(key));
    match results.get(key) {
        Some(Stored::Failed { status: 410, .. }) => return (CancelOutcome::AlreadyCancelled, None),
        Some(_) => return (CancelOutcome::Finished, None),
        None => {}
    }
    let workload = running
        .as_ref()
        .map(|(_, w)| w.to_string())
        .or_else(|| board.position(key).map(|(w, _, _)| w));
    if running.is_none() && workload.is_none() && progress.snapshot(key).is_none() {
        return (CancelOutcome::NotFound, None);
    }
    if let Some((handle, _)) = &running {
        handle.abort();
    }
    let in_flight = pending.in_flight(key);
    pending.remove(key);
    if let Some(w) = workload {
        board.leave(&w, key);
    }
    progress.update(key, |p| {
        p.stage = "cancelled";
        p.worker = None;
        p.eta_s = None;
    });
    results.put(key, Stored::Failed { status: 410, message: "cancelled by the caller".into() });
    (CancelOutcome::Cancelled, in_flight)
}

static ADULT_BUYER: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Accept adult (18+) requests on this gateway (`[adult] buyer = true` or
/// `C0MPUTE_ADULT_BUYER=1`). Off by default. Set before serving.
pub fn set_adult_buyer(on: bool) {
    ADULT_BUYER.store(on, std::sync::atomic::Ordering::Relaxed);
}

fn adult_buyer() -> bool {
    ADULT_BUYER.load(std::sync::atomic::Ordering::Relaxed)
}

/// Peers seen advertising `c0mpute:adult`, by base58 peer id (the gossip
/// source of their capability ad, not a self-claimed field), with when.
#[derive(Clone, Default)]
pub struct AdultPeers(Arc<std::sync::Mutex<std::collections::HashMap<String, std::time::Instant>>>);

impl AdultPeers {
    /// Record one capability ad from `source`.
    pub fn observe(&self, source: &str, tags: &[String]) {
        let mut map = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if tags.iter().any(|t| t == crate::content_policy::ADULT_TAG) {
            map.insert(source.to_string(), std::time::Instant::now());
        } else {
            // An operator who turns adult off stops getting adult jobs at
            // its next ad, not when the old one expires.
            map.remove(source);
        }
    }

    /// `peer` advertised `c0mpute:adult` within the capability ad TTL.
    pub fn allows(&self, peer: &str) -> bool {
        let map = self.0.lock().unwrap_or_else(|e| e.into_inner());
        map.get(peer).is_some_and(|seen| seen.elapsed() <= crate::capabilities::MAX_AD_AGE)
    }

    fn watch(&self, net: Arc<Libp2pNetwork>) {
        let peers = self.clone();
        tokio::spawn(async move {
            if let Err(e) = net.subscribe(c0mpute_net::topics::CAPABILITY_TOPIC).await {
                tracing::debug!(err = %e, "gateway: capability topic subscribe failed");
            }
            let mut rx = net.messages();
            loop {
                match rx.recv().await {
                    Ok(msg) if msg.topic == c0mpute_net::topics::CAPABILITY_TOPIC => {
                        let (Some(source), Ok(ad)) = (
                            msg.source,
                            serde_json::from_slice::<c0mpute_net::topics::CapabilityAd>(&msg.data),
                        ) else {
                            continue;
                        };
                        peers.observe(&source.to_base58(), &ad.tags);
                    }
                    Ok(_) => {}
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                    Err(_) => return,
                }
            }
        });
    }
}

#[derive(Debug)]
struct ApiError(StatusCode, String);

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.0, Json(serde_json::json!({ "error": self.1 }))).into_response()
    }
}

type ApiResult<T> = std::result::Result<T, ApiError>;

#[derive(Debug, Deserialize)]
struct TtsRequest {
    text: String,
    engine: String,
    voice: String,
    #[serde(default = "default_locale")]
    locale: String,
    #[serde(default = "default_speed")]
    speed: f32,
    #[serde(default)]
    persona: String,
    /// Chatterbox only: emotional range, 0.25 to 1.5 (default 0.6).
    #[serde(default)]
    exaggeration: Option<f32>,
}

#[derive(Debug, Deserialize)]
struct SttQuery {
    #[serde(default = "default_stt_model")]
    model: String,
    language: Option<String>,
}

#[derive(Debug, Serialize)]
struct VoiceCatalog {
    engines: Vec<VoiceEngine>,
    agent_profiles: Vec<AgentVoice>,
}

#[derive(Debug, Serialize)]
struct VoiceEngine {
    id: &'static str,
    voices: Vec<VoiceItem>,
}

#[derive(Debug, Serialize)]
struct VoiceItem {
    id: &'static str,
    label: &'static str,
    presentation: &'static str,
}

#[derive(Debug, Serialize)]
struct AgentVoice {
    slug: &'static str,
    persona: &'static str,
    engine: &'static str,
    voice: &'static str,
    fallback_engine: &'static str,
    fallback_voice: &'static str,
    gpu_engine: &'static str,
    gpu_voice: &'static str,
    pocket_voice: &'static str,
    pocket_voice_gender: &'static str,
    language: &'static str,
    locale: &'static str,
    accent: &'static str,
    voice_gender: &'static str,
    openprofile: &'static str,
}

/// Start the buyer-side HTTP bridge. The token is required and never exposed
/// by any response; callers should keep this listener behind HTTPS or a
/// private network and configure the matching server-side application secret.
pub async fn serve(bind: std::net::SocketAddr, token: String, max_price_usd: f64) -> Result<()> {
    if token.len() < 24 || token.len() > 256 {
        bail!("C0MPUTE_SPEECH_TOKEN must be between 24 and 256 characters");
    }
    if !max_price_usd.is_finite() || max_price_usd < 0.0 {
        bail!("maximum job price must be a non-negative number");
    }

    // Only the `[adult]` section of the operator's config matters here.
    let file = Config::load_raw(&crate::config::default_config_path()).unwrap_or_default();
    set_adult_buyer(file.adult.buyer_enabled());
    tracing::info!(adult = adult_buyer(), "content policy: child-safety guard on; adult requests {}",
        if adult_buyer() { "accepted (verified callers only)" } else { "refused" });
    let supervisor = Supervisor::boot_buyer(Config::default()).await?;
    // Queued jobs wake when a node advertising their tags shows up.
    if let Err(e) = supervisor.libp2p.subscribe(c0mpute_net::topics::CAPABILITY_TOPIC).await {
        tracing::warn!(err = %e, "gateway: capability topic subscribe failed");
    }
    let penalties = crate::penalty_box::PenaltyBox::persistent(
        crate::config::data_dir()
            .unwrap_or_else(|| std::path::PathBuf::from("./c0mpute-data"))
            .join("gateway-penalties.json"),
    );
    // The served gateway keeps tracked jobs on disk, so a restart (an
    // auto-update) resumes them; the loopback tests use `router` in memory.
    let data_dir = crate::config::data_dir().unwrap_or_else(|| std::path::PathBuf::from("./c0mpute-data"));
    let app = router_with(supervisor.libp2p, supervisor.store, token, max_price_usd, penalties, Some(data_dir));
    let listener = tokio::net::TcpListener::bind(bind)
        .await
        .with_context(|| format!("bind c0mpute speech gateway at {bind}"))?;
    tracing::info!(%bind, "c0mpute speech gateway listening");
    let local = listener.local_addr().unwrap_or(bind);
    axum::serve(listener, c0mpute_gateway::host_guard::guard_loopback(app, local)).await?;
    Ok(())
}

/// The gateway's routes over an already booted buyer node. `serve` uses it;
/// so do the loopback end-to-end tests, with their own node and listener.
pub fn router(
    net: Arc<Libp2pNetwork>,
    store: ChunkStore,
    token: String,
    max_price_usd: f64,
    penalties: crate::penalty_box::PenaltyBox,
) -> Router {
    router_with(net, store, token, max_price_usd, penalties, None)
}

/// `router`, optionally keeping tracked jobs and results under `persist`.
pub fn router_with(
    net: Arc<Libp2pNetwork>,
    store: ChunkStore,
    token: String,
    max_price_usd: f64,
    penalties: crate::penalty_box::PenaltyBox,
    persist: Option<std::path::PathBuf>,
) -> Router {
    let (results, pending) = match &persist {
        Some(dir) => (
            crate::job_progress::ResultStore::persistent(dir.join("gateway-results")),
            crate::job_progress::PendingStore::persistent(dir.join("gateway-jobs")),
        ),
        None => Default::default(),
    };
    let state = GatewayState {
        net,
        store,
        token: Arc::from(token),
        max_price_usd,
        // Let one multi-chunk readback fan out across up to six network
        // workers instead of serializing most of its synthesis jobs here.
        tts_slots: Arc::new(Semaphore::new(MAX_CONCURRENT_SPEECH_JOBS)),
        stt_slots: Arc::new(Semaphore::new(2)),
        image_slots: Arc::new(Semaphore::new(MAX_CONCURRENT_IMAGE_JOBS)),
        music_slots: Arc::new(Semaphore::new(MAX_CONCURRENT_MUSIC_JOBS)),
        video_slots: Arc::new(Semaphore::new(MAX_CONCURRENT_VIDEO_JOBS)),
        queue: Arc::new(crate::buyer_queue::QueueConfig::from_env()),
        board: crate::buyer_queue::QueueBoard::default(),
        turns: crate::buyer_queue::AuctionTurns::default(),
        ocr_slots: Arc::new(Semaphore::new(MAX_CONCURRENT_OCR_JOBS)),
        embed_slots: Arc::new(Semaphore::new(MAX_CONCURRENT_EMBED_JOBS)),
        captcha_slots: Arc::new(Semaphore::new(MAX_CONCURRENT_CAPTCHA_JOBS)),
        screenshot_slots: Arc::new(Semaphore::new(MAX_CONCURRENT_SCREENSHOT_JOBS)),
        sessions: crate::speech_session::SessionStore::new(),
        progress: crate::job_progress::ProgressBoard::default(),
        results,
        pending,
        penalties,
        adult_peers: AdultPeers::default(),
        tasks: TrackedTasks::default(),
        adapters: crate::text::AdapterBook::default(),
    };
    state.adult_peers.watch(state.net.clone());
    // Token-streamed adapter answers come back to this node on their own
    // protocol (crate::text_stream); one accept per swarm.
    if tokio::runtime::Handle::try_current().is_ok()
        && let Err(e) = crate::text_stream::serve(state.net.clone())
    {
        tracing::debug!(err = %format!("{e:#}"), "text: answer streams not accepted here");
    }
    resume_pending(&state);
    Router::new()
        .route("/healthz", get(healthz))
        // Per-workload auction outcomes over the last hour (no secrets).
        .route("/v1/auctions", get(auction_stats))
        // Content-policy refusals by reason code since start (no prompts).
        .route("/v1/policy", get(policy_stats))
        .route("/v1/voices", get(voices))
        .route("/v1/tts", post(synthesize))
        .route("/v1/stt", post(transcribe))
        .route("/v1/images", post(generate_image))
        .route("/v1/music", post(generate_music))
        .route("/v1/progress/{request}", get(job_progress))
        .route("/v1/result/{request}", get(job_result).delete(cancel_request))
        .route("/v1/videos", post(generate_video))
        // OCR takes a 32 MiB document, above the router-wide audio limit.
        .route(
            "/v1/ocr",
            post(ocr_extract).layer(DefaultBodyLimit::max(crate::ocr::MAX_INPUT_BYTES)),
        )
        .route("/v1/embeddings", post(embeddings))
        .route("/v1/captcha", post(captcha_solve))
        .route("/v1/screenshot", post(screenshot))
        // A fine-tuned LoRA adapter's answer (DIP 0056): the adapter files
        // ride the first request only (base64 JSON, up to 128 MiB raw).
        .route(
            "/v1/text/infer",
            post(text_infer).layer(DefaultBodyLimit::max(TEXT_INFER_MAX_BODY)),
        )
        // Warm, pinned sessions: open once per call, then say a sentence at a
        // time with no auction and no model reload in the way.
        .route("/v1/sessions", post(open_session).get(list_sessions))
        .route("/v1/sessions/{session}/say", post(say_on_session))
        .route("/v1/sessions/{session}", delete(close_session))
        .layer(DefaultBodyLimit::max(MAX_AUDIO_BYTES))
        .layer(TraceLayer::new_for_http())
        .with_state(state)
}

async fn policy_stats() -> Json<serde_json::Value> {
    Json(serde_json::json!({
        "adult_buyer": adult_buyer(),
        "refusals": crate::content_policy::counts_json(),
    }))
}

/// Who is asking, for hashed refusal logs: the app's own end-user id when it
/// sends one (`x-c0mpute-requester`), else the bearer token. Only a short
/// SHA-256 prefix is ever logged.
fn requester(headers: &HeaderMap) -> Option<String> {
    headers
        .get("x-c0mpute-requester")
        .or_else(|| headers.get(header::AUTHORIZATION))
        .and_then(|v| v.to_str().ok())
        .map(str::to_string)
}

/// The content policy at the gateway, before anything is auctioned:
/// adult requests need this gateway to opt in, and every request passes the
/// child-safety guard (always on) and the SFW / adult rules. A refusal never
/// reaches a worker.
fn policy_gate(headers: &HeaderMap, req: &crate::content_policy::PolicyRequest<'_>) -> ApiResult<()> {
    use crate::content_policy::{Refusal, check, record};
    let who = requester(headers);
    let refusal = if req.adult && !adult_buyer() {
        Some(Refusal::AdultNotEnabled)
    } else {
        check(req).err()
    };
    match refusal {
        None => Ok(()),
        Some(r) => {
            record(r, "gateway", who.as_deref());
            let status = if r == Refusal::AdultNotEnabled {
                StatusCode::FORBIDDEN
            } else {
                StatusCode::UNPROCESSABLE_ENTITY
            };
            Err(ApiError(status, r.message().into()))
        }
    }
}

/// The required tags plus `c0mpute:adult` for an adult job.
fn with_adult_tag(mut required: Vec<String>, adult: bool) -> Vec<String> {
    if adult && !required.iter().any(|t| t == crate::content_policy::ADULT_TAG) {
        required.push(crate::content_policy::ADULT_TAG.to_string());
    }
    required
}

async fn auction_stats() -> Json<serde_json::Value> {
    Json(crate::auction_stats::snapshot_json())
}

/// How long a bid window an auction for `workload` gets. Speech answers in
/// seconds and sits in front of a caller; images, songs and clips take
/// minutes, so a slightly longer window that catches a slow bid is cheap.
fn bid_window_for(workload: &str) -> Duration {
    if is_video(workload)
        || workload == crate::diffusion::WORKLOAD_TXT2IMG
        || workload == crate::music::WORKLOAD_TXT2MUSIC
    {
        Duration::from_secs(6)
    } else {
        Duration::from_secs(4)
    }
}

async fn healthz() -> Json<serde_json::Value> {
    Json(serde_json::json!({ "service": "c0mpute-speech", "status": "ok" }))
}

async fn voices() -> Json<VoiceCatalog> {
    Json(VoiceCatalog {
        engines: vec![
            VoiceEngine {
                id: "kokoro",
                voices: vec![
                    VoiceItem {
                        id: "af_sarah",
                        label: "Sarah",
                        presentation: "feminine",
                    },
                    VoiceItem {
                        id: "af_bella",
                        label: "Bella",
                        presentation: "feminine",
                    },
                    VoiceItem {
                        id: "af_nicole",
                        label: "Nicole",
                        presentation: "feminine",
                    },
                    VoiceItem {
                        id: "am_onyx",
                        label: "Onyx",
                        presentation: "masculine",
                    },
                    VoiceItem {
                        id: "am_michael",
                        label: "Michael",
                        presentation: "masculine",
                    },
                    VoiceItem {
                        id: "am_echo",
                        label: "Echo",
                        presentation: "masculine",
                    },
                ],
            },
            VoiceEngine {
                id: "piper",
                voices: vec![
                    VoiceItem {
                        id: "en_US-joe-medium",
                        label: "Joe",
                        presentation: "masculine",
                    },
                    VoiceItem {
                        id: "en_US-norman-medium",
                        label: "Norman",
                        presentation: "masculine",
                    },
                ],
            },
            VoiceEngine {
                id: "pocket",
                voices: vec![
                    VoiceItem {
                        id: "alba",
                        label: "Alba · CC-BY-4.0",
                        presentation: "feminine",
                    },
                    VoiceItem {
                        id: "anna",
                        label: "Anna · CC-BY-4.0",
                        presentation: "feminine",
                    },
                    VoiceItem {
                        id: "caro_davy",
                        label: "Caro Davy",
                        presentation: "feminine",
                    },
                    VoiceItem {
                        id: "marius",
                        label: "Marius",
                        presentation: "masculine",
                    },
                    VoiceItem {
                        id: "javert",
                        label: "Javert",
                        presentation: "masculine",
                    },
                    VoiceItem {
                        id: "bill_boerst",
                        label: "Bill Boerst",
                        presentation: "masculine",
                    },
                    VoiceItem {
                        id: "peter_yearsley",
                        label: "Peter Yearsley",
                        presentation: "masculine",
                    },
                    VoiceItem {
                        id: "stuart_bell",
                        label: "Stuart Bell",
                        presentation: "masculine",
                    },
                ],
            },
            // GPU nodes only: expressive, cloned per agent from clean clips.
            VoiceEngine {
                id: "chatterbox",
                voices: vec![
                    VoiceItem { id: "riotcoder", label: "RiotCoder · GPU", presentation: "masculine" },
                    VoiceItem { id: "cha0spunk", label: "Chaospunk · GPU", presentation: "feminine" },
                    VoiceItem { id: "rootkey", label: "Rootkey · GPU", presentation: "masculine" },
                    VoiceItem { id: "knox", label: "Knox · GPU", presentation: "masculine" },
                    VoiceItem { id: "coinpay", label: "CoinPay · GPU", presentation: "masculine" },
                    VoiceItem { id: "nora", label: "Nora · GPU", presentation: "feminine" },
                    VoiceItem { id: "quill", label: "Quill · GPU", presentation: "masculine" },
                ],
            },
            // GPU nodes only: Qwen3-TTS, ten languages (the locale picks it).
            VoiceEngine {
                id: "qwen3",
                voices: vec![
                    VoiceItem { id: "qwen3-vivian", label: "Vivian · Qwen3 GPU", presentation: "feminine" },
                    VoiceItem { id: "qwen3-serena", label: "Serena · Qwen3 GPU", presentation: "feminine" },
                    VoiceItem { id: "qwen3-uncle-fu", label: "Uncle Fu · Qwen3 GPU", presentation: "masculine" },
                    VoiceItem { id: "qwen3-dylan", label: "Dylan · Qwen3 GPU", presentation: "masculine" },
                    VoiceItem { id: "qwen3-eric", label: "Eric · Qwen3 GPU", presentation: "masculine" },
                    VoiceItem { id: "qwen3-ryan", label: "Ryan · Qwen3 GPU", presentation: "masculine" },
                    VoiceItem { id: "qwen3-aiden", label: "Aiden · Qwen3 GPU", presentation: "masculine" },
                    VoiceItem { id: "qwen3-ono-anna", label: "Ono Anna · Qwen3 GPU", presentation: "feminine" },
                    VoiceItem { id: "qwen3-sohee", label: "Sohee · Qwen3 GPU", presentation: "feminine" },
                ],
            },
        ],
        agent_profiles: crate::speech_profiles::AGENTS
            .iter()
            .map(|p| AgentVoice {
                slug: p.slug,
                persona: p.persona,
                engine: p.engine,
                voice: p.voice,
                fallback_engine: p.fallback_engine,
                fallback_voice: p.fallback_voice,
                gpu_engine: "chatterbox",
                gpu_voice: p.gpu_voice,
                pocket_voice: p.pocket_voice,
                pocket_voice_gender: p.pocket_voice_gender,
                language: p.language,
                locale: p.locale,
                accent: p.accent,
                voice_gender: p.voice_gender,
                openprofile: p.openprofile,
            })
            .collect(),
    })
}

async fn synthesize(
    State(state): State<GatewayState>,
    headers: HeaderMap,
    Json(input): Json<TtsRequest>,
) -> ApiResult<Response> {
    authenticate(&state, &headers)?;
    if input.text.trim().is_empty() || input.text.chars().count() > MAX_TTS_CHARS {
        return Err(ApiError(
            StatusCode::BAD_REQUEST,
            format!("text must contain 1 to {MAX_TTS_CHARS} characters"),
        ));
    }
    if !valid_tts_voice(&input.engine, &input.voice) {
        return Err(ApiError(
            StatusCode::BAD_REQUEST,
            "unknown TTS engine or voice".into(),
        ));
    }
    if !(0.65..=1.5).contains(&input.speed) {
        return Err(ApiError(
            StatusCode::BAD_REQUEST,
            "speed must be between 0.65 and 1.5".into(),
        ));
    }
    if input.locale.len() > 32
        || !input
            .locale
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-')
    {
        return Err(ApiError(
            StatusCode::BAD_REQUEST,
            "locale must be a short BCP-47 tag".into(),
        ));
    }
    if input.persona.len() > 500 {
        return Err(ApiError(
            StatusCode::BAD_REQUEST,
            "persona must be at most 500 characters".into(),
        ));
    }

    let _slot = state.tts_slots.clone().acquire_owned().await.map_err(|_| {
        ApiError(
            StatusCode::SERVICE_UNAVAILABLE,
            "speech queue is unavailable".into(),
        )
    })?;
    let spec = serde_json::json!({
        "text": input.text,
        "engine": input.engine,
        "voice": input.voice,
        "locale": input.locale,
        "speed": input.speed,
        "persona": input.persona,
        "exaggeration": input.exaggeration,
    });
    let (outcome, bytes) = run_speech_job(
        &state,
        "tts.synthesize",
        spec,
        vec![
            "c0mpute:role:tts".to_string(),
            format!("c0mpute:tts:engine:{}", input.engine),
        ],
        MAX_WAV_BYTES,
    )
    .await?;
    if bytes.len() < 44 || &bytes[..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return Err(ApiError(
            StatusCode::BAD_GATEWAY,
            "worker returned invalid WAV audio".into(),
        ));
    }
    Ok(audio_response(
        bytes,
        &outcome.job_id,
        &outcome.accepted_bid.bidder_peer_id,
    ))
}

async fn transcribe(
    State(state): State<GatewayState>,
    headers: HeaderMap,
    axum::extract::Query(query): axum::extract::Query<SttQuery>,
    body: Bytes,
) -> ApiResult<Response> {
    authenticate(&state, &headers)?;
    if body.is_empty() || body.len() > MAX_AUDIO_BYTES {
        return Err(ApiError(
            StatusCode::BAD_REQUEST,
            "audio must be between 1 byte and 25 MiB".into(),
        ));
    }
    if query.model != "base" {
        return Err(ApiError(
            StatusCode::BAD_REQUEST,
            "supported STT model: base".into(),
        ));
    }
    if query
        .language
        .as_ref()
        .is_some_and(|s| s.len() > 16 || !s.chars().all(|c| c.is_ascii_alphabetic() || c == '-'))
    {
        return Err(ApiError(
            StatusCode::BAD_REQUEST,
            "language must be a short BCP-47 tag".into(),
        ));
    }
    let format = audio_format(&headers)?;
    let _slot = state.stt_slots.clone().acquire_owned().await.map_err(|_| {
        ApiError(
            StatusCode::SERVICE_UNAVAILABLE,
            "speech queue is unavailable".into(),
        )
    })?;
    // One network message carries ~5 MiB at most: store the audio in pieces.
    // Sealed under a fresh key that only the winning worker learns.
    let (audio, audio_key) = crate::pieces::put_bytes_pieces_sealed(
        &state.net,
        &state.store,
        &body,
        crate::pieces::INPUT_PIECE_BYTES,
    )
    .await
    .map_err(gateway_failure)?;
    let mut spec = serde_json::json!({
        "audio_provider_peer_id": state.net.peer_id().to_string(),
        "audio_format": format,
        "model": query.model,
        "language": query.language,
    });
    spec.as_object_mut()
        .expect("spec is an object")
        .extend(audio.sealed_spec_fields("audio", &audio_key));
    let (outcome, bytes) = run_speech_job(
        &state,
        "stt.transcribe",
        spec,
        vec![
            "c0mpute:role:stt".to_string(),
            "c0mpute:stt:engine:faster-whisper".to_string(),
        ],
        10 * 1024 * 1024,
    )
    .await?;
    let mut payload: serde_json::Value = serde_json::from_slice(&bytes).map_err(|_| {
        ApiError(
            StatusCode::BAD_GATEWAY,
            "worker returned invalid transcript JSON".into(),
        )
    })?;
    payload["job_id"] = serde_json::Value::String(outcome.job_id.clone());
    payload["worker_peer_id"] =
        serde_json::Value::String(outcome.accepted_bid.bidder_peer_id.clone());
    let mut response = Json(payload).into_response();
    set_job_headers(
        response.headers_mut(),
        &outcome.job_id,
        &outcome.accepted_bid.bidder_peer_id,
    );
    Ok(response)
}

/// A song's worker-side limit, from the length in its spec (the longest when
/// the spec does not say).
fn music_timeout(spec: &serde_json::Value) -> Duration {
    spec.get("duration")
        .and_then(serde_json::Value::as_u64)
        .and_then(|d| u32::try_from(d).ok())
        .map_or(crate::music::JOB_TIMEOUT, crate::music::job_timeout)
}

/// How long a worker gets to deliver a `workload` job's receipt.
fn receipt_timeout_for(workload: &str, spec: &serde_json::Value) -> Duration {
    if is_video(workload) {
        crate::video::JOB_TIMEOUT
    } else if workload == crate::diffusion::WORKLOAD_TXT2IMG {
        IMAGE_RECEIPT_TIMEOUT
    } else if workload == crate::music::WORKLOAD_TXT2MUSIC {
        music_timeout(spec)
    } else if workload == crate::screenshot::WORKLOAD {
        SCREENSHOT_RECEIPT_TIMEOUT
    } else {
        Duration::from_secs(15 * 60)
    }
}

async fn run_speech_auction(
    state: &GatewayState,
    workload: &str,
    spec: serde_json::Value,
    required: Vec<String>,
    excluded_bidders: &[String],
    fallback_bidders: &[String],
    turn: &mut Option<crate::buyer_queue::AuctionTurn>,
) -> Result<crate::AuctionOutcome, (ApiError, Option<String>)> {
    let adult_offer = required.iter().any(|t| t == crate::content_policy::ADULT_TAG);
    // Learn the winner as soon as it is chosen, so a winner that then goes
    // silent can be benched and the job re-auctioned.
    let (winner_tx, mut winner_rx) = tokio::sync::mpsc::unbounded_channel();
    let receipt_timeout = receipt_timeout_for(workload, &spec);
    let auction = JobAuction::new(workload, spec)
        .with_accept_notify(winner_tx)
        .with_required_capabilities(required)
        .with_excluded_bidders(excluded_bidders.to_vec())
        .with_fallback_bidders(fallback_bidders.to_vec())
        .with_max_price_usd(state.max_price_usd)
        .with_bid_window(bid_window_for(workload))
        .with_deadline(if is_video(workload) {
            crate::video::JOB_TIMEOUT + Duration::from_secs(5 * 60)
        } else if workload == crate::diffusion::WORKLOAD_TXT2IMG {
            IMAGE_RECEIPT_TIMEOUT + Duration::from_secs(60)
        } else if workload == crate::music::WORKLOAD_TXT2MUSIC {
            receipt_timeout + Duration::from_secs(60)
        } else {
            Duration::from_secs(20 * 60)
        })
        .with_receipt_timeout(receipt_timeout);
    // Adult offers: only peers whose own capability ad says c0mpute:adult.
    let auction = if adult_offer {
        let peers = state.adult_peers.clone();
        auction.with_bidder_check(Arc::new(move |peer: &str| peers.allows(peer)))
    } else {
        auction
    };
    // A tracked request records the job it awarded, so a restart collects it
    // from the worker instead of auctioning it again (DIP-0032).
    let auction = match crate::job_progress::current_key() {
        Some(key) => {
            let pending = state.pending.clone();
            auction.with_on_accept(Arc::new(move |job| pending.set_in_flight(&key, Some(job.clone()))))
        }
        None => auction,
    };
    // Read the winner as soon as it is chosen (not only on failure), so a
    // caller polling /v1/progress sees which node is working and its ETA.
    let auction_run = run_auction(state.net.clone(), auction);
    tokio::pin!(auction_run);
    let mut winner_seen: Option<String> = None;
    let result = loop {
        tokio::select! {
            result = &mut auction_run => break result,
            Some((job_id, bid)) = winner_rx.recv() => {
                // A worker accepted: hand the queue's auction turn to the next
                // request now, not when this job's receipt arrives. Holding it
                // through the render made the queue strictly one job at a
                // time: 2026-11-15/18 every song behind one won by a CPU node
                // (~12 min) waited, while other workers sat idle.
                turn.take();
                crate::job_progress::set_stage("rendering");
                crate::job_progress::report(|p| {
                    p.worker = Some(bid.bidder_peer_id.clone());
                    p.job_id = Some(job_id);
                    p.eta_s = Some(bid.eta_seconds);
                });
                winner_seen = Some(bid.bidder_peer_id);
            }
        }
    };
    result
        .map_err(|error| {
            let winner = winner_seen
                .or_else(|| winner_rx.try_recv().ok().map(|(_, bid)| bid.bidder_peer_id));
            tracing::warn!(workload, err = %error, winner = ?winner, "speech auction failed");
            // A winner that never delivered may still be working: tell it to
            // stop before the job goes to someone else.
            if let Some(job) = crate::job_progress::current_key().and_then(|k| state.pending.in_flight(&k)) {
                let net = state.net.clone();
                tokio::spawn(async move { crate::buyer::cancel_job(&net, &job).await });
            }
            (
                ApiError(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "no c0mpute worker completed the speech job".into(),
                ),
                winner,
            )
        })
}

/// Run a speech job and retrieve its output. If the worker completed the job
/// but cannot be reached to return the result, re-auction the same work on a
/// different peer. Speech jobs are idempotent and the configured bid ceiling
/// still applies on each attempt.
async fn run_speech_job(
    state: &GatewayState,
    workload: &str,
    spec: serde_json::Value,
    required: Vec<String>,
    max_bytes: usize,
) -> ApiResult<(crate::AuctionOutcome, Vec<u8>)> {
    run_checked_job(state, workload, spec, required, max_bytes, &|bytes| {
        valid_speech_result(workload, bytes)
    })
    .await
}

/// [`run_speech_job`] with the caller's own result check (embeddings need
/// the request to know how many vectors are due). A result that fails it
/// strikes the worker and the job goes to the next one.
async fn run_checked_job(
    state: &GatewayState,
    workload: &str,
    spec: serde_json::Value,
    required: Vec<String>,
    max_bytes: usize,
    valid: &(dyn Fn(&[u8]) -> bool + Send + Sync),
) -> ApiResult<(crate::AuctionOutcome, Vec<u8>)> {
    // Workers benched for not delivering earlier stay out of the auction.
    // Workers that failed this request are out; workers benched for earlier
    // failures are only a fallback when nobody else bids.
    let mut excluded_bidders: Vec<String> = Vec::new();
    let mut last_error = None;
    // The queue limit and when this request was first queued: from the
    // tracked request (kept across a restart), else from now.
    let ctx = crate::job_progress::queue_ctx();
    let max_wait = ctx.map(|c| c.max_wait).unwrap_or_else(|| state.queue.max_wait_for(workload, None));
    let queued_at_ms = ctx.map(|c| c.queued_at_ms).unwrap_or_else(crate::job_progress::now_ms_pub);
    let waited = || Duration::from_millis(crate::job_progress::now_ms_pub().saturating_sub(queued_at_ms));
    crate::job_progress::report(|p| p.max_wait_s = Some(max_wait.as_secs()));
    let mut attempt = 0;
    let mut no_bid_rounds = 0u32;
    // Tracked (queued) requests auction one at a time per queue, oldest
    // first; see `AuctionTurns`. Untracked ones (voice, chat) never wait.
    let turn_key = ctx.and_then(|c| crate::job_progress::current_key().map(|k| (k, c.queued_at_ms)));
    let turn_queue = crate::buyer_queue::AuctionTurns::queue_of(workload, &required);
    let mut turn: Option<crate::buyer_queue::AuctionTurn> = None;
    // Resumed after a restart with the auction already awarded: collect that
    // job from its worker (same derived key, no second run). Only if the
    // worker no longer has it is the work auctioned again.
    let mut resumed = None;
    if let Some(job) = crate::job_progress::take_resume() {
        crate::job_progress::set_stage("rendering");
        crate::job_progress::report(|p| {
            p.worker = Some(job.winner_peer.clone());
            p.job_id = Some(job.job_id.clone());
        });
        match crate::buyer::resume_auction(state.net.clone(), &job, receipt_timeout_for(workload, &spec)).await {
            Ok(outcome) => {
                tracing::info!(workload, job_id = %job.job_id, worker = %job.winner_peer, "resumed the in-flight job after a restart");
                resumed = Some(outcome);
            }
            Err(e) => {
                tracing::warn!(workload, job_id = %job.job_id, err = %format!("{e:#}"), "could not resume the in-flight job; auctioning it again");
                let net = state.net.clone();
                tokio::spawn(async move { crate::buyer::cancel_job(&net, &job).await });
                if let Some(key) = crate::job_progress::current_key() {
                    state.pending.set_in_flight(&key, None);
                }
            }
        }
    }
    // An update waits for this request instead of killing it mid-flight.
    // Tracked requests are on disk and resume after a restart, so they never
    // pin an update; an untracked one dies with the process, so it does.
    let _long_job = crate::job_progress::queue_ctx().is_none().then(c0mpute_update::LongJob::start);

    while attempt < MAX_SPEECH_WORKER_ATTEMPTS {
        attempt += 1;
        crate::job_progress::report(|p| {
            p.attempt = attempt as u32;
            p.worker = None;
            p.eta_s = None;
        });
        crate::job_progress::report(|p| {
            if p.stage != "queued" {
                p.stage = "finding_worker";
            }
        });
        if resumed.is_none()
            && turn.is_none()
            && let Some((key, queued_at)) = turn_key.as_ref()
        {
            let left = max_wait.saturating_sub(waited());
            match tokio::time::timeout(left, state.turns.acquire(&turn_queue, key, *queued_at)).await {
                Ok(t) => turn = Some(t),
                Err(_) => {
                    let model = crate::buyer_queue::model_of(&spec, &required);
                    return Err(ApiError(
                        StatusCode::SERVICE_UNAVAILABLE,
                        crate::buyer_queue::expired_message(workload, model.as_deref(), max_wait),
                    ));
                }
            }
        }
        let outcome = if let Some(outcome) = resumed.take() {
            outcome
        } else { match run_speech_auction(
            state,
            workload,
            spec.clone(),
            required.clone(),
            &excluded_bidders,
            &state
                .penalties
                .benched()
                .into_iter()
                .filter(|p| !excluded_bidders.contains(p))
                .collect::<Vec<_>>(),
            &mut turn,
        )
        .await
        {
            Ok(outcome) => outcome,
            // A winner was chosen and then never answered: bench it and try
            // the next worker instead of failing the caller.
            Err((error, Some(winner))) => {
                let bench = state.penalties.strike(&winner);
                tracing::warn!(workload, attempt, worker = %winner, bench_secs = bench.as_secs(),
                    "winner never delivered; benched, trying another worker");
                excluded_bidders.push(winner);
                last_error = Some(error);
                continue;
            }
            // Nobody bid: every worker busy (an image holds one ~2 min), one
            // restarting into an update, or a bid lost in transit. Re-auction
            // with backoff instead of failing, without spending one of the
            // real attempts, for as long as this workload is worth waiting.
            Err((error, None)) if waited() < max_wait => {
                // Nobody else bid, so let the workers that failed this request
                // try again. Otherwise a request whose only capable worker
                // failed it once (dev2's one image worker, SIGTERMed by
                // earlyoom on 2026-11-10) holds the oldest-first auction turn
                // with no possible bidder for its whole 2 h wait, and every
                // image queued behind it waits too. Real attempts stay capped
                // by MAX_SPEECH_WORKER_ATTEMPTS.
                if !excluded_bidders.is_empty() {
                    tracing::info!(workload, excluded = excluded_bidders.len(),
                        "no other worker bid; letting workers that failed this request retry");
                    excluded_bidders.clear();
                }
                let pause = state.queue.backoff(no_bid_rounds, max_wait.saturating_sub(waited()));
                no_bid_rounds += 1;
                tracing::info!(workload, waited_secs = waited().as_secs(), max_wait_secs = max_wait.as_secs(),
                    round = no_bid_rounds, "no free worker yet; queued");
                crate::job_progress::set_stage("queued");
                attempt -= 1;
                last_error.get_or_insert(error);
                wait_for_capable(&state.net, &required, pause, state.queue.min_pause).await;
                continue;
            }
            // Waited the whole limit without a single bid.
            Err((_, None)) if last_error.as_ref().is_none_or(|e| e.0 == StatusCode::SERVICE_UNAVAILABLE) => {
                let model = crate::buyer_queue::model_of(&spec, &required);
                return Err(ApiError(
                    StatusCode::SERVICE_UNAVAILABLE,
                    crate::buyer_queue::expired_message(workload, model.as_deref(), max_wait),
                ));
            }
            Err((error, None)) => return Err(last_error.unwrap_or(error)),
        } };
        // Normally handed on when the winner accepted (run_speech_auction);
        // this covers a resumed job, which never auctioned.
        turn = None;
        let worker = outcome.accepted_bid.bidder_peer_id.clone();
        crate::job_progress::set_stage("fetching_result");
        let result = if outcome.receipt.status != c0mpute_net::topics::JobStatus::Completed {
            Err(ApiError(
                StatusCode::BAD_GATEWAY,
                format!("c0mpute worker failed the {workload} job"),
            ))
        } else if outcome.receipt.output_hash.is_some() {
            match fetch_result(state, &outcome, max_bytes).await {
                Ok(bytes) if valid(&bytes) => Ok(bytes),
                Ok(_) => Err(ApiError(
                    StatusCode::BAD_GATEWAY,
                    "worker returned an invalid speech result".into(),
                )),
                Err(error) => Err(error),
            }
        } else {
            Err(ApiError(
                StatusCode::BAD_GATEWAY,
                "worker returned no speech result".into(),
            ))
        };

        match result {
            Ok(bytes) => {
                state.penalties.clear(&worker);
                return Ok((outcome, bytes));
            }
            Err(error) => {
                state.penalties.strike(&worker);
                let why = error.1.clone();
                crate::job_progress::set_stage("retrying");
                crate::job_progress::report(|p| p.detail = Some(why));
                tracing::warn!(
                    workload,
                    attempt,
                    worker = %worker,
                    err = %error.1,
                    "speech worker failed to return a usable result; trying another worker"
                );
                excluded_bidders.push(worker);
                last_error = Some(error);
            }
        }
    }

    Err(last_error.unwrap_or_else(|| {
        ApiError(
            StatusCode::SERVICE_UNAVAILABLE,
            "no c0mpute worker completed the speech job".into(),
        )
    }))
}

/// The small Wan model is served on CPU, whose workers take at most
/// `video_cpu::MAX_FRAMES` frames, `MAX_STEPS` steps and 480x272. A request
/// with the GPU-sized defaults (81 frames, 30 steps, 1280x704) was refused by
/// every CPU node's offer filter, so it never got a bid. Clip it to what they
/// take, keeping the orientation, as songs are clipped to their model.
///
/// Not when the buyer named `frames` itself: a GPU node with 8 GiB+ serves the
/// same model at full size (Infernet's /video shots are 81 frames of 832x480 on
/// the Vast 3060), and clipping those gave 2 s shots (2026-11-30). CPU nodes'
/// offer filter still refuses what they cannot take, so only a GPU bids.
fn clip_for_cpu_video(job: &mut crate::video::VideoJobInline, workload: &str, explicit_size: bool) {
    if explicit_size || workload != crate::video::WORKLOAD_TXT2VID || job.model != crate::video_cpu::MODEL_ID {
        return;
    }
    job.frames = job.frames.min(crate::video_cpu::MAX_FRAMES);
    job.steps = job.steps.min(crate::video_cpu::MAX_STEPS);
    if job.width.saturating_mul(job.height) > crate::video_cpu::MAX_PIXELS {
        (job.width, job.height) = if job.height > job.width { (272, 480) } else { (480, 272) };
    }
}

fn is_video(workload: &str) -> bool {
    workload == crate::video::WORKLOAD_TXT2VID || workload == crate::video::WORKLOAD_IMG2VID
}

fn valid_speech_result(workload: &str, bytes: &[u8]) -> bool {
    match workload {
        w if is_video(w) => crate::video::is_mp4(bytes),
        "tts.synthesize" => bytes.len() >= 44 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WAVE",
        crate::diffusion::WORKLOAD_TXT2IMG => crate::diffusion::is_png(bytes),
        crate::music::WORKLOAD_TXT2MUSIC => crate::music::audio_content_type(bytes).is_some(),
        "stt.transcribe" => {
            serde_json::from_slice::<serde_json::Value>(bytes).is_ok_and(|value| value.is_object())
        }
        crate::ocr::WORKLOAD => serde_json::from_slice::<serde_json::Value>(bytes)
            .is_ok_and(|value| crate::ocr::valid_result(&value)),
        _ => true,
    }
}

/// How long a result may take to arrive. The receipt's chunk gets at most
/// 20 s of it (a worker that never answers fails as fast as before); the
/// rest is for the 1 MiB pieces of a large result (a 20 MiB WAV, a
/// hundreds-of-MB video), about 3 s per MiB of the cap, at most 10 min.
fn result_fetch_budget(max_bytes: usize) -> Duration {
    let mib = (max_bytes / (1024 * 1024)) as u64;
    Duration::from_secs((20 + 3 * mib).min(10 * 60))
}

async fn fetch_result(
    state: &GatewayState,
    outcome: &crate::AuctionOutcome,
    max_bytes: usize,
) -> ApiResult<Vec<u8>> {
    use crate::gateway_util::FetchError;
    match crate::gateway_util::fetch_result(
        &state.net,
        outcome,
        max_bytes,
        result_fetch_budget(max_bytes),
    )
    .await
    {
        Ok(bytes) => Ok(bytes),
        Err(FetchError::Invalid(message)) => Err(ApiError(StatusCode::BAD_GATEWAY, message.into())),
        Err(FetchError::Timeout(last_error)) => {
            tracing::warn!(err = %last_error, "timed out fetching c0mpute speech result");
            Err(ApiError(
                StatusCode::GATEWAY_TIMEOUT,
                "timed out fetching the c0mpute result".into(),
            ))
        }
    }
}

// ---- warm, pinned sessions ----------------------------------------------
//
// The one-shot /v1/tts path pays a 4 second bid window and a Kokoro model load
// on every request. These endpoints pay both once per call instead: `open`
// pins a warm worker on this node, `say` speaks one sentence on it, `close`
// lets the model go. See `speech_session` for the measured numbers, and for
// why a caller should send a sentence at a time rather than a paragraph.

#[derive(Debug, Deserialize)]
struct OpenSessionRequest {
    /// A kokoro voice this node serves; defaults to riotcoder's.
    #[serde(default = "default_session_voice")]
    voice: String,
}

fn default_session_voice() -> String {
    "am_michael".into()
}

#[derive(Debug, Deserialize)]
struct SayRequest {
    text: String,
    #[serde(default = "default_locale")]
    locale: String,
    #[serde(default = "default_speed")]
    speed: f32,
    /// Chatterbox only: emotional range, 0.25 to 1.5 (default 0.6).
    #[serde(default)]
    exaggeration: Option<f32>,
}

async fn open_session(
    State(state): State<GatewayState>,
    headers: HeaderMap,
    Json(input): Json<OpenSessionRequest>,
) -> ApiResult<Response> {
    authenticate(&state, &headers)?;
    let opened = state
        .sessions
        .open(&input.voice)
        .await
        .map_err(|error| ApiError(StatusCode::SERVICE_UNAVAILABLE, format!("{error:#}")))?;
    Ok((StatusCode::CREATED, Json(opened)).into_response())
}

async fn list_sessions(
    State(state): State<GatewayState>,
    headers: HeaderMap,
) -> ApiResult<Response> {
    authenticate(&state, &headers)?;
    let sessions = state.sessions.list().await;
    Ok(Json(serde_json::json!({ "sessions": sessions })).into_response())
}

async fn say_on_session(
    State(state): State<GatewayState>,
    Path(session): Path<String>,
    headers: HeaderMap,
    Json(input): Json<SayRequest>,
) -> ApiResult<Response> {
    authenticate(&state, &headers)?;
    if input.text.trim().is_empty() || input.text.chars().count() > MAX_TTS_CHARS {
        return Err(ApiError(
            StatusCode::BAD_REQUEST,
            format!("text must contain 1 to {MAX_TTS_CHARS} characters"),
        ));
    }
    if !(0.65..=1.5).contains(&input.speed) {
        return Err(ApiError(
            StatusCode::BAD_REQUEST,
            "speed must be between 0.65 and 1.5".into(),
        ));
    }

    let spoken = state
        .sessions
        .say(
            &session,
            input.text.trim(),
            &input.locale,
            input.speed,
            input.exaggeration,
        )
        .await
        .map_err(|error| {
            let message = format!("{error:#}");
            let status = if message.contains("no warm speech session") {
                StatusCode::NOT_FOUND
            } else {
                StatusCode::BAD_GATEWAY
            };
            ApiError(status, message)
        })?;

    // The caller is about to play this down a phone line, so the timings ride
    // in headers: it can watch its realtime factor without parsing the body.
    let mut response = (StatusCode::OK, spoken.wav).into_response();
    let out = response.headers_mut();
    out.insert(header::CONTENT_TYPE, HeaderValue::from_static("audio/wav"));
    if let Ok(value) = HeaderValue::from_str(&spoken.synth_ms.to_string()) {
        out.insert("x-c0mpute-synth-ms", value);
    }
    if let Ok(value) = HeaderValue::from_str(&format!("{:.3}", spoken.seconds)) {
        out.insert("x-c0mpute-audio-seconds", value);
    }
    Ok(response)
}

async fn close_session(
    State(state): State<GatewayState>,
    Path(session): Path<String>,
    headers: HeaderMap,
) -> ApiResult<Response> {
    authenticate(&state, &headers)?;
    let closed = state.sessions.close(&session).await;
    Ok(Json(serde_json::json!({ "closed": closed })).into_response())
}

fn authenticate(state: &GatewayState, headers: &HeaderMap) -> ApiResult<()> {
    use crate::gateway_util::{BearerCheck, check_bearer};
    match check_bearer(headers, &state.token) {
        BearerCheck::Ok => Ok(()),
        BearerCheck::Missing => Err(ApiError(
            StatusCode::UNAUTHORIZED,
            "bearer token required".into(),
        )),
        BearerCheck::Invalid => Err(ApiError(
            StatusCode::UNAUTHORIZED,
            "invalid bearer token".into(),
        )),
    }
}

fn valid_tts_voice(engine: &str, voice: &str) -> bool {
    match engine {
        "kokoro" => [
            "af_sarah",
            "af_bella",
            "af_nicole",
            "am_onyx",
            "am_michael",
            "am_echo",
        ]
        .contains(&voice),
        "piper" => ["en_US-joe-medium", "en_US-norman-medium"].contains(&voice),
        "pocket" => [
            "alba",
            "anna",
            "caro_davy",
            "marius",
            "javert",
            "bill_boerst",
            "peter_yearsley",
            "stuart_bell",
        ]
        .contains(&voice),
        "chatterbox" => crate::speech::CHATTERBOX_VOICES.contains(&voice),
        "qwen3" => crate::speech::QWEN3_VOICES.contains(&voice),
        _ => false,
    }
}

fn audio_format(headers: &HeaderMap) -> ApiResult<&'static str> {
    let raw = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let mime = raw
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    match mime.as_str() {
        "audio/webm" | "video/webm" => Ok("webm"),
        "audio/wav" | "audio/x-wav" => Ok("wav"),
        "audio/ogg" => Ok("ogg"),
        "audio/mp4" | "audio/x-m4a" => Ok("m4a"),
        "audio/mpeg" | "audio/mp3" => Ok("mp3"),
        _ => Err(ApiError(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "send WebM, WAV, Ogg, M4A, or MP3 audio".into(),
        )),
    }
}

/// `POST /v1/images`: CPU txt2img on a c0mpute worker (`diffusion.txt2img`).
/// Body: `{prompt, width?, height?, steps?, seed?}` (see `diffusion::Txt2ImgSpec`).
/// Returns `image/png`. Expect ~90-150 s.
/// `POST /v1/videos`: a video job (Wan 2.2 / 2.1, LTX-2.3) as a JSON body of
/// [`crate::video::VideoJobInline`] fields. Send `image_base64` for
/// image-to-video; this gateway stores and serves the image to the worker
/// itself. Answers `video/mp4`.
#[derive(Debug, Deserialize)]
struct VideoRequest {
    #[serde(flatten)]
    job: crate::video::VideoJobInline,
    #[serde(default)]
    image_base64: Option<String>,
}

async fn generate_video(
    State(state): State<GatewayState>,
    headers: HeaderMap,
    Query(query): Query<QueueQuery>,
    Json(mut raw): Json<serde_json::Value>,
) -> ApiResult<Response> {
    use base64::Engine;
    authenticate(&state, &headers)?;
    // A buyer who names only the model gets that model's own defaults (the
    // small Wan 2.1 model is 33 frames of 480x272, not 81 of 1280x704).
    let explicit_size = raw.get("frames").is_some_and(|v| !v.is_null());
    crate::video::apply_model_defaults(&mut raw);
    let input: VideoRequest = serde_json::from_value(raw)
        .map_err(|error| ApiError(StatusCode::BAD_REQUEST, format!("invalid video request: {error}")))?;
    let mut job = input.job;
    {
        let mut policy = job.policy();
        policy.has_image_input |= input.image_base64.is_some();
        policy_gate(&headers, &policy)?;
    }
    if crate::video::manifest_model(&job.model).is_none() {
        let known: Vec<&str> = crate::video::manifest_models().iter().map(|m| m.id.as_str()).collect();
        return Err(ApiError(
            StatusCode::BAD_REQUEST,
            format!("unknown video model {}; have {}", job.model, known.join(", ")),
        ));
    }
    let workload = match input.image_base64.as_deref() {
        Some(b64) => {
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(b64.trim())
                .map_err(|_| ApiError(StatusCode::BAD_REQUEST, "image_base64 is not base64".into()))?;
            if bytes.is_empty() || bytes.len() > crate::video::MAX_IMAGE_BYTES {
                return Err(ApiError(
                    StatusCode::BAD_REQUEST,
                    "image must be 1 byte to 32 MiB".into(),
                ));
            }
            let (image, image_key) = crate::pieces::put_bytes_pieces_sealed(
                &state.net,
                &state.store,
                &bytes,
                crate::pieces::INPUT_PIECE_BYTES,
            )
            .await
            .map_err(gateway_failure)?;
            job.image_key = Some(crate::job_e2e::key_to_hex(&image_key));
            job.image_hash = Some(image.hash.clone());
            if image.pieces.len() > 1 {
                job.image_size = Some(image.size);
                job.image_pieces = Some(image.pieces);
            }
            job.image_provider_peer_id = Some(state.net.peer_id().to_base58());
            crate::video::WORKLOAD_IMG2VID
        }
        None => crate::video::WORKLOAD_TXT2VID,
    };
    clip_for_cpu_video(&mut job, workload, explicit_size);
    job.validate(workload)
        .map_err(|message| ApiError(StatusCode::BAD_REQUEST, message))?;
    let spec = serde_json::to_value(&job).map_err(|error| gateway_failure(error.into()))?;
    run_tracked(
        &state,
        &headers,
        &query,
        state.video_slots.clone(),
        workload,
        spec,
        // The model tag: only a node that can run this model (a big enough
        // card, or CPU video for the small one) is eligible.
        with_adult_tag(
            vec![crate::video::ROLE_TAG.to_string(), crate::video::model_tag(&job.model)],
            job.adult,
        ),
        crate::video::MAX_RESULT_BYTES,
        |_| "video/mp4",
    )
    .await
}

/// `POST /v1/music`: a song on a c0mpute worker (`music.txt2music`, ACE-Step
/// 1.5). Body: `{prompt, lyrics?, duration?, steps?, seed?}` (see
/// `music::Txt2MusicSpec`); empty lyrics = instrumental. Answers `audio/mpeg`
/// (or `audio/flac` from a worker without ffmpeg). Expect minutes on CPU.
async fn generate_music(
    State(state): State<GatewayState>,
    headers: HeaderMap,
    Query(query): Query<QueueQuery>,
    Json(input): Json<crate::music::Txt2MusicSpec>,
) -> ApiResult<Response> {
    authenticate(&state, &headers)?;
    input
        .validate()
        .map_err(|message| ApiError(StatusCode::BAD_REQUEST, message))?;
    let spec = serde_json::to_value(input.clip_for_model())
        .map_err(|error| gateway_failure(error.into()))?;
    run_tracked(
        &state,
        &headers,
        &query,
        state.music_slots.clone(),
        crate::music::WORKLOAD_TXT2MUSIC,
        spec,
        vec![
            crate::music::ROLE_TAG.to_string(),
            crate::music::MODEL_TAG.to_string(),
        ],
        crate::music::MAX_RESULT_BYTES,
        |bytes| crate::music::audio_content_type(bytes).unwrap_or("audio/mpeg"),
    )
    .await
}

/// The caller's `x-request-id`, when it is short and URL-safe.
fn request_id(headers: &HeaderMap) -> Option<String> {
    headers
        .get("x-request-id")
        .and_then(|v| v.to_str().ok())
        .filter(|k| crate::job_progress::valid_key(k))
        .map(str::to_string)
}

/// `?max_wait=<secs>` on the long-job endpoints.
#[derive(Debug, Default, Deserialize)]
struct QueueQuery {
    max_wait: Option<String>,
}

/// Run a long job (song, image, clip) as a tracked, queued request.
///
/// It runs DETACHED from the HTTP request under the caller's `x-request-id`
/// (one is minted when absent), is on disk until it finishes (a gateway
/// restart or auto-update resumes it), and waits in its workload's FIFO queue
/// for a worker for up to its max wait (`buyer_queue`). The caller gets the
/// result if it is ready within the sync window (`Prefer: wait=N`,
/// `Prefer: respond-async`, default 5 min), else `202` with the request id
/// and where to poll: `GET /v1/progress/{id}` and `GET /v1/result/{id}`.
#[allow(clippy::too_many_arguments)]
async fn run_tracked(
    state: &GatewayState,
    headers: &HeaderMap,
    query: &QueueQuery,
    slots: Arc<Semaphore>,
    workload: &'static str,
    spec: serde_json::Value,
    required: Vec<String>,
    max_bytes: usize,
    content_type: fn(&[u8]) -> &'static str,
) -> ApiResult<Response> {
    use crate::buyer_queue::{requested_max_wait, sync_wait_from_prefer};
    use crate::job_progress::Stored;
    let key = request_id(headers).unwrap_or_else(|| format!("q-{}", uuid::Uuid::new_v4().simple()));
    // The same request posted again while it waits: report, do not queue twice.
    if state.board.position(&key).is_some() {
        return Ok(accepted_response(state, &key));
    }
    let header = |name: &str| headers.get(name).and_then(|v| v.to_str().ok());
    let max_wait = state
        .queue
        .max_wait_for(workload, requested_max_wait(header("x-max-wait"), query.max_wait.as_deref()));
    let sync_wait = sync_wait_from_prefer(header("prefer"), state.queue.sync_wait);
    let now = crate::job_progress::now_ms_pub();
    if !state.board.enter(workload, &key, now, state.queue.max_jobs) {
        return Err(ApiError(
            StatusCode::TOO_MANY_REQUESTS,
            format!(
                "the {workload} queue is full ({} waiting); try again later",
                state.board.len(workload)
            ),
        ));
    }
    state.progress.start(&key);
    state.pending.save(
        &key,
        &crate::job_progress::PendingJob {
            workload: workload.to_string(),
            spec: spec.clone(),
            required: required.clone(),
            max_bytes,
            started_at_ms: now,
            max_wait_ms: Some(max_wait.as_millis() as u64),
            in_flight: None,
        },
    );
    let task = spawn_tracked(
        state.clone(),
        key.clone(),
        slots,
        workload,
        spec,
        required,
        max_bytes,
        content_type,
        crate::job_progress::QueueCtx { max_wait, queued_at_ms: now },
        None,
    );
    match tokio::time::timeout(sync_wait, task).await {
        Ok(Ok(Stored::Failed { status, message })) => Err(ApiError(
            StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY),
            message,
        )),
        Ok(Ok(done)) => Ok(stored_response(done)),
        Ok(Err(error)) => Err(ApiError(StatusCode::BAD_GATEWAY, format!("job task failed: {error}"))),
        // Still queued or rendering: answer now, keep working.
        Err(_) => Ok(accepted_response(state, &key)),
    }
}

/// Run one tracked request to its end on its own task: wait for a slot in
/// its workload's queue, auction (re-offering while nobody bids, up to its
/// max wait), fetch the result, store it for `GET /v1/result/{id}`.
#[allow(clippy::too_many_arguments)]
fn spawn_tracked(
    st: GatewayState,
    key: String,
    slots: Arc<Semaphore>,
    workload: &'static str,
    spec: serde_json::Value,
    required: Vec<String>,
    max_bytes: usize,
    content_type: fn(&[u8]) -> &'static str,
    ctx: crate::job_progress::QueueCtx,
    resume: Option<crate::job_e2e::InFlightJob>,
) -> tokio::task::JoinHandle<crate::job_progress::Stored> {
    use crate::job_progress::Stored;
    st.board.enter(workload, &key, ctx.queued_at_ms, usize::MAX);
    st.progress.update(&key, |p| {
        p.max_wait_s = Some(ctx.max_wait.as_secs());
        p.started_at_ms = ctx.queued_at_ms;
    });
    let scope = (st.progress.clone(), key.clone());
    let tasks = st.tasks.clone();
    let task_key = key.clone();
    let handle = tokio::spawn(crate::job_progress::CURRENT.scope(
        scope,
        crate::job_progress::QUEUE.scope(ctx, crate::job_progress::RESUME.scope(std::sync::Mutex::new(resume), async move {
            crate::job_progress::set_stage("queued");
            let result = match slots.acquire_owned().await {
                Ok(_slot) => run_speech_job(&st, workload, spec, required, max_bytes).await,
                Err(_) => Err(ApiError(StatusCode::SERVICE_UNAVAILABLE, "queue closed".into())),
            };
            crate::job_progress::set_stage(if result.is_ok() { "done" } else { "failed" });
            let stored = match result {
                Ok((outcome, bytes)) => Stored::Done {
                    content_type: content_type(&bytes),
                    bytes: Arc::new(bytes),
                    job_id: outcome.job_id,
                    worker: outcome.accepted_bid.bidder_peer_id,
                },
                Err(ApiError(status, message)) => Stored::Failed { status: status.as_u16(), message },
            };
            st.results.put(&key, stored.clone());
            st.pending.remove(&key);
            st.board.leave(workload, &key);
            if let Ok(mut t) = st.tasks.lock() {
                t.remove(&key);
            }
            stored
        })),
    ));
    if !handle.is_finished()
        && let Ok(mut t) = tasks.lock()
    {
        t.insert(task_key, (handle.abort_handle(), workload));
    }
    handle
}

/// `202 Accepted` for a request still queued or running: its id, stage,
/// queue position and where to poll.
fn accepted_response(state: &GatewayState, key: &str) -> Response {
    let mut body = state
        .progress
        .snapshot(key)
        .unwrap_or_else(|| serde_json::json!({ "stage": "queued" }));
    enrich_progress(state, key, &mut body);
    body["request_id"] = key.into();
    body["status_url"] = format!("/v1/progress/{key}").into();
    body["result_url"] = format!("/v1/result/{key}").into();
    let mut response = (StatusCode::ACCEPTED, Json(body)).into_response();
    if let Ok(v) = HeaderValue::from_str(&format!("/v1/result/{key}")) {
        response.headers_mut().insert(header::LOCATION, v);
    }
    if let Ok(v) = HeaderValue::from_str(key) {
        response.headers_mut().insert("x-request-id", v);
    }
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

/// Add queue position, length and a one-line status to a progress snapshot.
fn enrich_progress(state: &GatewayState, key: &str, body: &mut serde_json::Value) {
    let waited = body.get("elapsed_s").and_then(|v| v.as_u64()).unwrap_or(0);
    if let Some((workload, position, length)) = state.board.position(key) {
        body["workload"] = workload.into();
        body["queue_position"] = position.into();
        body["queue_length"] = length.into();
    }
    if body.get("stage").and_then(|v| v.as_str()) == Some("queued") {
        body["detail"] = format!(
            "queued, waiting for a worker ({})",
            crate::buyer_queue::human(Duration::from_secs(waited))
        )
        .into();
    }
}

/// After a restart: run again every tracked request that had not finished,
/// under the same request id and queue clock, so `GET /v1/result/{id}` still
/// delivers it and its max wait counts from when it was first queued.
fn resume_pending(state: &GatewayState) {
    for (key, job) in state.pending.take_resumable() {
        let (workload, slots, content_type): ResumeTarget = match job.workload.as_str() {
            crate::music::WORKLOAD_TXT2MUSIC => (
                crate::music::WORKLOAD_TXT2MUSIC,
                state.music_slots.clone(),
                |b| crate::music::audio_content_type(b).unwrap_or("audio/mpeg"),
            ),
            crate::diffusion::WORKLOAD_TXT2IMG => {
                (crate::diffusion::WORKLOAD_TXT2IMG, state.image_slots.clone(), |_| "image/png")
            }
            crate::video::WORKLOAD_TXT2VID => {
                (crate::video::WORKLOAD_TXT2VID, state.video_slots.clone(), |_| "video/mp4")
            }
            crate::video::WORKLOAD_IMG2VID => {
                (crate::video::WORKLOAD_IMG2VID, state.video_slots.clone(), |_| "video/mp4")
            }
            _ => {
                state.pending.remove(&key);
                continue;
            }
        };
        let max_wait = job
            .max_wait_ms
            .map(Duration::from_millis)
            .unwrap_or_else(|| state.queue.max_wait_for(workload, None));
        tracing::info!(%key, workload, queued_secs = crate::job_progress::now_ms_pub().saturating_sub(job.started_at_ms) / 1000,
            "resuming a tracked request after a restart");
        state.progress.start(&key);
        drop(spawn_tracked(
            state.clone(),
            key,
            slots,
            workload,
            job.spec,
            job.required,
            job.max_bytes,
            content_type,
            crate::job_progress::QueueCtx { max_wait, queued_at_ms: job.started_at_ms },
            // The job a worker was running for it, if the auction was
            // already awarded: collected, not re-auctioned.
            job.in_flight,
        ));
    }
}

/// What a resumed request needs: its workload, its queue and its content type.
type ResumeTarget = (&'static str, Arc<Semaphore>, fn(&[u8]) -> &'static str);

/// Sleep up to `pause` (at least `min`), waking early when a node advertising
/// every one of `required` shows up: a worker that just freed up (busy image
/// and song workers withdraw their role tags) or a new one joining.
pub(crate) async fn wait_for_capable(net: &Libp2pNetwork, required: &[String], pause: Duration, min: Duration) {
    let start = tokio::time::Instant::now();
    let deadline = start + pause;
    let earliest = start + min.min(pause);
    let mut rx = net.messages();
    loop {
        match tokio::time::timeout_at(deadline, rx.recv()).await {
            Err(_) => return,
            Ok(Err(tokio::sync::broadcast::error::RecvError::Lagged(_))) => continue,
            Ok(Err(_)) => {
                tokio::time::sleep_until(deadline).await;
                return;
            }
            Ok(Ok(msg)) => {
                if msg.topic != c0mpute_net::topics::CAPABILITY_TOPIC {
                    continue;
                }
                let capable = serde_json::from_slice::<c0mpute_net::topics::CapabilityAd>(&msg.data)
                    .is_ok_and(|ad| required.iter().all(|t| ad.tags.contains(t)));
                if capable {
                    tokio::time::sleep_until(earliest).await;
                    return;
                }
            }
        }
    }
}

/// 200 with the bytes, their type and the job headers.
fn stored_response(done: crate::job_progress::Stored) -> Response {
    let crate::job_progress::Stored::Done { bytes, content_type, job_id, worker } = done else {
        return (StatusCode::BAD_GATEWAY, "job failed").into_response();
    };
    let mut response = (StatusCode::OK, (*bytes).clone()).into_response();
    response
        .headers_mut()
        .insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type));
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    set_job_headers(response.headers_mut(), &job_id, &worker);
    response
}

/// `GET /v1/result/{request}`: a tracked request's result (200 with the
/// bytes), its live progress while it runs (202 JSON), or 404. Lets a caller
/// that restarted mid-job collect it.
async fn job_result(
    State(state): State<GatewayState>,
    headers: HeaderMap,
    Path(request): Path<String>,
) -> ApiResult<Response> {
    authenticate(&state, &headers)?;
    if !crate::job_progress::valid_key(&request) {
        return Err(ApiError(StatusCode::BAD_REQUEST, "bad request id".into()));
    }
    match state.results.get(&request) {
        Some(crate::job_progress::Stored::Failed { status, message }) => Err(ApiError(
            StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY),
            message,
        )),
        Some(done) => Ok(stored_response(done)),
        None => {
            if state.progress.snapshot(&request).is_none() {
                return Err(ApiError(StatusCode::NOT_FOUND, "no such request".into()));
            }
            Ok(accepted_response(&state, &request))
        }
    }
}

/// `DELETE /v1/result/{request}`: cancel a tracked request (queued, being
/// auctioned or rendering). 200 `{"cancelled":true}`, also when it was
/// already cancelled (idempotent); 409 once it has finished; 404 if unknown.
/// A job a worker already won is cancelled on that worker too.
async fn cancel_request(
    State(state): State<GatewayState>,
    headers: HeaderMap,
    Path(request): Path<String>,
) -> ApiResult<Response> {
    authenticate(&state, &headers)?;
    if !crate::job_progress::valid_key(&request) {
        return Err(ApiError(StatusCode::BAD_REQUEST, "bad request id".into()));
    }
    let (outcome, in_flight) =
        cancel_local(&state.tasks, &state.results, &state.pending, &state.board, &state.progress, &request);
    if let Some(job) = in_flight {
        let net = state.net.clone();
        tokio::spawn(async move { crate::buyer::cancel_job(&net, &job).await });
    }
    match outcome {
        CancelOutcome::Cancelled | CancelOutcome::AlreadyCancelled => {
            tracing::info!(request = %request, already = outcome == CancelOutcome::AlreadyCancelled, "tracked request cancelled by the caller");
            Ok(Json(serde_json::json!({ "request_id": request, "cancelled": true })).into_response())
        }
        CancelOutcome::Finished => Err(ApiError(StatusCode::CONFLICT, "already finished".into())),
        CancelOutcome::NotFound => Err(ApiError(StatusCode::NOT_FOUND, "no such request".into())),
    }
}

/// `GET /v1/progress/{request}`: the live stage of a request sent with that
/// `x-request-id` (see `job_progress`). 404 until it starts and 30 min after.
async fn job_progress(
    State(state): State<GatewayState>,
    headers: HeaderMap,
    Path(request): Path<String>,
) -> ApiResult<Response> {
    authenticate(&state, &headers)?;
    if !crate::job_progress::valid_key(&request) {
        return Err(ApiError(StatusCode::BAD_REQUEST, "bad request id".into()));
    }
    let mut snapshot = state
        .progress
        .snapshot(&request)
        .ok_or_else(|| ApiError(StatusCode::NOT_FOUND, "no such request".into()))?;
    enrich_progress(&state, &request, &mut snapshot);
    let mut response = Json(snapshot).into_response();
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    Ok(response)
}

async fn generate_image(
    State(state): State<GatewayState>,
    headers: HeaderMap,
    Query(query): Query<QueueQuery>,
    Json(input): Json<crate::diffusion::Txt2ImgSpec>,
) -> ApiResult<Response> {
    authenticate(&state, &headers)?;
    policy_gate(&headers, &input.policy())?;
    input
        .validate()
        .map_err(|message| ApiError(StatusCode::BAD_REQUEST, message))?;
    let spec = serde_json::to_value(&input).map_err(|error| gateway_failure(error.into()))?;
    run_tracked(
        &state,
        &headers,
        &query,
        state.image_slots.clone(),
        crate::diffusion::WORKLOAD_TXT2IMG,
        spec,
        with_adult_tag(
            vec![
                crate::diffusion::ROLE_TAG.to_string(),
                // validate() above admits only models with a tag.
                crate::diffusion::model_tag(&input.model)
                    .unwrap_or(crate::diffusion::MODEL_TAG)
                    .to_string(),
            ],
            input.adult,
        ),
        crate::diffusion::MAX_IMAGE_BYTES,
        |_| "image/png",
    )
    .await
}

#[derive(Debug, Deserialize)]
struct OcrQuery {
    #[serde(default = "default_ocr_lang")]
    lang: String,
}

fn default_ocr_lang() -> String {
    crate::ocr::DEFAULT_LANG.into()
}

/// `POST /v1/ocr?lang=eng`: the raw image (PNG, JPEG, TIFF, WebP) or PDF as
/// the body. Answers the worker's JSON: `{v, ok, text, pages:[{page, text}],
/// engine, lang}` plus `job_id` and `worker_peer_id`.
async fn ocr_extract(
    State(state): State<GatewayState>,
    headers: HeaderMap,
    axum::extract::Query(query): axum::extract::Query<OcrQuery>,
    body: Bytes,
) -> ApiResult<Response> {
    authenticate(&state, &headers)?;
    if body.is_empty() || body.len() > crate::ocr::MAX_INPUT_BYTES {
        return Err(ApiError(
            StatusCode::BAD_REQUEST,
            "document must be between 1 byte and 32 MiB".into(),
        ));
    }
    if !crate::ocr::valid_lang(&query.lang) {
        return Err(ApiError(
            StatusCode::BAD_REQUEST,
            "lang must match [a-z_+]{3,32}, e.g. eng or eng+deu".into(),
        ));
    }
    let Some(format) = crate::ocr::detect_format(&body) else {
        return Err(ApiError(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "send a PNG, JPEG, TIFF, WebP image or a PDF".into(),
        ));
    };
    let _slot = state.ocr_slots.clone().acquire_owned().await.map_err(|_| {
        ApiError(StatusCode::SERVICE_UNAVAILABLE, "OCR queue is unavailable".into())
    })?;
    // One network message carries ~5 MiB at most: store the document in pieces.
    let (input, input_key) = crate::pieces::put_bytes_pieces_sealed(
        &state.net,
        &state.store,
        &body,
        crate::pieces::INPUT_PIECE_BYTES,
    )
    .await
    .map_err(gateway_failure)?;
    let mut spec = serde_json::json!({
        "v": 1,
        "input_provider_peer_id": state.net.peer_id().to_base58(),
        "format": format,
        "lang": query.lang,
    });
    spec.as_object_mut()
        .expect("spec is an object")
        .extend(input.sealed_spec_fields("input", &input_key));
    let (outcome, bytes) = run_speech_job(
        &state,
        crate::ocr::WORKLOAD,
        spec,
        vec![crate::ocr::ROLE_TAG.to_string()],
        crate::ocr::MAX_RESULT_BYTES,
    )
    .await?;
    json_job_response(&bytes, &outcome)
}

/// `POST /v1/captcha`: solve one captcha.
///
/// Body: `{type, image?, background?, charset?, case?, length?, audio?,
/// audio_format?, question?}` where `type` is `image` (default), `slider`,
/// `gap`, `detect` (ddddocr on a worker), `audio` (whisper on a worker, then
/// spoken digits/letters normalized) or `math` (answered here). Images and
/// audio are base64 or `data:` URLs. Answers `{v, ok, kind, text | x,y |
/// boxes, confidence?, ...}` plus `job_id` and `worker_peer_id` when a worker
/// ran it. Token captchas (reCAPTCHA, hCaptcha, Turnstile) get a 501.
async fn captcha_solve(
    State(state): State<GatewayState>,
    headers: HeaderMap,
    Json(req): Json<CaptchaRequest>,
) -> ApiResult<Response> {
    use crate::captcha;
    authenticate(&state, &headers)?;
    let kind = match req.kind.as_deref() {
        Some(k) => k.trim().to_ascii_lowercase(),
        None if req.audio.is_some() => "audio".into(),
        None if req.question.is_some() => "math".into(),
        None => "image".into(),
    };
    let case = req.case.as_deref();
    if case.is_some_and(|c| !matches!(c, "lower" | "upper" | "any")) {
        return Err(ApiError(
            StatusCode::BAD_REQUEST,
            "case must be lower, upper or any".into(),
        ));
    }
    let finish = |mut payload: serde_json::Value| -> serde_json::Value {
        if let Some(text) = payload.get("text").and_then(|t| t.as_str()) {
            let text = captcha::apply_case(text, case);
            if let Some(len) = req.length {
                payload["length_ok"] = serde_json::json!(text.chars().count() == len);
            }
            payload["text"] = serde_json::json!(text);
        }
        payload
    };
    match kind.as_str() {
        "math" => {
            let question = req.question.as_deref().unwrap_or("");
            if question.is_empty() || question.chars().count() > captcha::MAX_QUESTION_CHARS {
                return Err(ApiError(
                    StatusCode::BAD_REQUEST,
                    "math needs a question of 1 to 256 characters".into(),
                ));
            }
            let Some(answer) = captcha::solve_math(question) else {
                return Err(ApiError(
                    StatusCode::UNPROCESSABLE_ENTITY,
                    "no arithmetic found in the question".into(),
                ));
            };
            Ok(Json(finish(serde_json::json!({
                "v": 1, "ok": true, "kind": "math", "text": answer, "engine": "local",
            })))
            .into_response())
        }
        "audio" => {
            use base64::Engine as _;
            let raw = req.audio.as_deref().unwrap_or("");
            let audio = base64::engine::general_purpose::STANDARD
                .decode(captcha::strip_data_url(raw))
                .map_err(|_| ApiError(StatusCode::BAD_REQUEST, "audio is not valid base64".into()))?;
            if audio.is_empty() || audio.len() > captcha::MAX_AUDIO_BYTES {
                return Err(ApiError(
                    StatusCode::BAD_REQUEST,
                    "audio must be between 1 byte and 2 MiB".into(),
                ));
            }
            let format = req
                .audio_format
                .as_deref()
                .and_then(|f| ["wav", "mp3", "ogg", "webm", "m4a"].into_iter().find(|k| *k == f))
                .or_else(|| sniff_audio(&audio))
                .ok_or_else(|| {
                    ApiError(
                        StatusCode::UNSUPPORTED_MEDIA_TYPE,
                        "send WAV, MP3, Ogg, WebM or M4A audio".into(),
                    )
                })?;
            let _slot = state.stt_slots.clone().acquire_owned().await.map_err(|_| {
                ApiError(StatusCode::SERVICE_UNAVAILABLE, "speech queue is unavailable".into())
            })?;
            let (pieces, audio_key) = crate::pieces::put_bytes_pieces_sealed(
                &state.net,
                &state.store,
                &audio,
                crate::pieces::INPUT_PIECE_BYTES,
            )
            .await
            .map_err(gateway_failure)?;
            let mut spec = serde_json::json!({
                "audio_provider_peer_id": state.net.peer_id().to_string(),
                "audio_format": format,
                "model": "base",
                "language": "en",
            });
            spec.as_object_mut()
                .expect("spec is an object")
                .extend(pieces.sealed_spec_fields("audio", &audio_key));
            let (outcome, bytes) = run_speech_job(
                &state,
                "stt.transcribe",
                spec,
                vec![
                    "c0mpute:role:stt".to_string(),
                    "c0mpute:stt:engine:faster-whisper".to_string(),
                ],
                10 * 1024 * 1024,
            )
            .await?;
            let transcript: serde_json::Value = serde_json::from_slice(&bytes).map_err(|_| {
                ApiError(StatusCode::BAD_GATEWAY, "worker returned invalid transcript JSON".into())
            })?;
            let heard = transcript
                .get("text")
                .and_then(|t| t.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            let payload = finish(serde_json::json!({
                "v": 1,
                "ok": true,
                "kind": "audio",
                "text": captcha::normalize_spoken(&heard),
                "transcript": heard,
                "engine": "faster-whisper",
                "job_id": outcome.job_id,
                "worker_peer_id": outcome.accepted_bid.bidder_peer_id,
            }));
            let mut response = Json(payload).into_response();
            set_job_headers(
                response.headers_mut(),
                &outcome.job_id,
                &outcome.accepted_bid.bidder_peer_id,
            );
            Ok(response)
        }
        k if captcha::WORKER_KINDS.contains(&k) => {
            let mut spec = serde_json::json!({
                "v": 1,
                "kind": k,
                "image": captcha::strip_data_url(req.image.as_deref().unwrap_or("")),
            });
            if let Some(bg) = req.background.as_deref() {
                spec["background"] = serde_json::json!(captcha::strip_data_url(bg));
            }
            if let Some(cs) = req.charset.as_deref() {
                spec["charset"] = serde_json::json!(cs);
            }
            let parsed =
                captcha::parse_spec(&spec).map_err(|m| ApiError(StatusCode::BAD_REQUEST, m))?;
            // Hand workers the resolved charset, not the preset name.
            if let Some(cs) = parsed.charset.as_deref() {
                spec["charset"] = serde_json::json!(cs);
            }
            let _slot = state.captcha_slots.clone().acquire_owned().await.map_err(|_| {
                ApiError(StatusCode::SERVICE_UNAVAILABLE, "captcha queue is unavailable".into())
            })?;
            // The spec (up to two 256 KiB images) never rides the gossip
            // offer: it is sealed to the winner and fetched point to point
            // (DIP-0032), so it is never stored here as a plaintext chunk.
            let offer_spec = spec;
            let expected = parsed.kind.clone();
            let (outcome, bytes) = run_checked_job(
                &state,
                captcha::WORKLOAD,
                offer_spec,
                vec![captcha::ROLE_TAG.to_string()],
                captcha::MAX_RESULT_BYTES,
                &move |bytes| {
                    serde_json::from_slice::<serde_json::Value>(bytes)
                        .is_ok_and(|v| captcha::valid_result(&expected, &v))
                },
            )
            .await?;
            let payload: serde_json::Value = serde_json::from_slice(&bytes).map_err(|_| {
                ApiError(StatusCode::BAD_GATEWAY, "worker returned invalid JSON".into())
            })?;
            let rewritten =
                serde_json::to_vec(&finish(payload)).map_err(|error| gateway_failure(error.into()))?;
            json_job_response(&rewritten, &outcome)
        }
        other => Err(ApiError(
            StatusCode::NOT_IMPLEMENTED,
            captcha::unsupported_kind_message(other),
        )),
    }
}

/// `POST /v1/screenshot`: a screenshot of one public page, taken by a
/// worker's headless Chromium (`crawl.screenshot`).
///
/// Body: `{url, width?, height?, full_page?, format?: png|jpeg|webp,
/// quality?, wait_ms?, timeout_ms?, user_agent?, ignore_robots?, adult?}`.
/// Answers JSON `{v, ok: true, url, final_url, status, title, format, mime,
/// width, height, full_page, size, sha256, image_base64, load_event, timing,
/// bytes_transferred, browser, duration_ms, job_id, worker_peer_id}`; with
/// `Accept: image/*` (or `"response": "image"`) the image bytes themselves,
/// with the page facts in `x-c0mpute-*` headers. A page the worker could not
/// shoot (robots.txt, refused address, navigation error) is a 422 with
/// `{ok: false, error}`.
async fn screenshot(
    State(state): State<GatewayState>,
    headers: HeaderMap,
    Json(mut req): Json<serde_json::Value>,
) -> ApiResult<Response> {
    use crate::screenshot as shot;
    authenticate(&state, &headers)?;
    let want_image = req.get("response").and_then(|v| v.as_str()) == Some("image")
        || headers
            .get(header::ACCEPT)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|a| a.starts_with("image/"));
    let Some(obj) = req.as_object_mut() else {
        return Err(ApiError(StatusCode::BAD_REQUEST, "body must be a JSON object".into()));
    };
    obj.remove("response");
    obj.insert("v".into(), serde_json::json!(1));
    if let Some(f) = obj.get("format").and_then(|f| f.as_str()) {
        let parsed = shot::Format::parse(f).ok_or_else(|| {
            ApiError(StatusCode::BAD_REQUEST, "format must be png, jpeg or webp".into())
        })?;
        obj.insert("format".into(), serde_json::json!(parsed.name()));
    }
    let parsed = shot::parse_spec(&req).map_err(|m| ApiError(StatusCode::BAD_REQUEST, m))?;
    let _slot = state.screenshot_slots.clone().acquire_owned().await.map_err(|_| {
        ApiError(StatusCode::SERVICE_UNAVAILABLE, "screenshot queue is unavailable".into())
    })?;
    // The URL is sealed to the winner (DIP-0032); only sizes and the format
    // ride the gossip offer.
    let check = parsed.clone();
    let required = shot::required_capabilities(&req);
    let (outcome, bytes) = run_checked_job(
        &state,
        shot::WORKLOAD,
        req,
        required,
        shot::MAX_RESULT_BYTES,
        &move |bytes| {
            serde_json::from_slice::<serde_json::Value>(bytes).is_ok_and(|v| shot::valid_result(&check, &v))
        },
    )
    .await?;
    let result: serde_json::Value = serde_json::from_slice(&bytes)
        .map_err(|_| ApiError(StatusCode::BAD_GATEWAY, "worker returned invalid JSON".into()))?;
    let job_id = outcome.job_id.clone();
    let worker = outcome.accepted_bid.bidder_peer_id.clone();
    if result["ok"] != serde_json::json!(true) {
        let body = serde_json::json!({
            "v": 1,
            "ok": false,
            "error": result["error"],
            "duration_ms": result["duration_ms"],
            "job_id": job_id,
            "worker_peer_id": worker,
        });
        let mut response = (StatusCode::UNPROCESSABLE_ENTITY, Json(body)).into_response();
        set_job_headers(response.headers_mut(), &job_id, &worker);
        return Ok(response);
    }
    let out = &result["output"];
    if want_image {
        let image = shot::result_image(&parsed, &result).map_err(|e| {
            ApiError(StatusCode::BAD_GATEWAY, format!("worker image failed checks: {e:#}"))
        })?;
        let mut response = (StatusCode::OK, image).into_response();
        let h = response.headers_mut();
        h.insert(header::CONTENT_TYPE, HeaderValue::from_static(parsed.format.mime()));
        h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        let facts = [
            ("x-c0mpute-final-url", out["final_url"].as_str().unwrap_or("").to_string()),
            ("x-c0mpute-status", out["status"].as_u64().map(|s| s.to_string()).unwrap_or_default()),
            ("x-c0mpute-sha256", out["sha256"].as_str().unwrap_or("").to_string()),
            // Header-safe: ASCII printable only, cut at 200.
            (
                "x-c0mpute-title",
                out["title"]
                    .as_str()
                    .unwrap_or("")
                    .chars()
                    .filter(|c| *c == ' ' || c.is_ascii_graphic())
                    .take(200)
                    .collect(),
            ),
        ];
        for (name, value) in facts {
            if let Ok(v) = HeaderValue::from_str(&value) {
                h.insert(name, v);
            }
        }
        set_job_headers(response.headers_mut(), &job_id, &worker);
        return Ok(response);
    }
    let mut body = out.clone();
    body["v"] = serde_json::json!(1);
    body["ok"] = serde_json::json!(true);
    body["duration_ms"] = result["duration_ms"].clone();
    body["job_id"] = serde_json::json!(job_id);
    body["worker_peer_id"] = serde_json::json!(worker);
    let mut response = Json(body).into_response();
    set_job_headers(response.headers_mut(), &job_id, &worker);
    Ok(response)
}

/// Base64 of the largest adapter bundle plus the request around it.
const TEXT_INFER_MAX_BODY: usize = 180 * 1024 * 1024;

/// `POST /v1/text/infer`: one answer from an account's fine-tuned LoRA
/// adapter (`infernet.text.infer`, sealed to the winning worker). Body:
/// `{adapter_hash, adapter_digest, base_model, messages, max_new_tokens,
/// adapter_files?, timeout_ms?}`. 409 `adapter_unknown` asks the caller to
/// resend with `adapter_files`; 503 `no_adapter_worker` means no worker
/// serving the workload for this base model bid.
///
/// With `Accept: application/x-ndjson` the answer is token-streamed when the
/// worker can ([`crate::text_stream`]): `{"type":"delta","text"}` lines as
/// the model writes, then `{"type":"done", ...the JSON answer}` (or
/// `{"type":"error","status","error","detail"}`). Until the first text
/// arrives nothing is committed, so a request that fails before it (or a
/// worker that cannot stream) gets exactly the plain JSON answer or error.
async fn text_infer(State(state): State<GatewayState>, headers: HeaderMap, body: Bytes) -> ApiResult<Response> {
    authenticate(&state, &headers)?;
    let req: crate::text::GatewayInferRequest = match serde_json::from_slice(&body) {
        Ok(r) => r,
        Err(e) => return Ok(text_infer_fail(StatusCode::BAD_REQUEST, "bad_request", format!("invalid request: {e}"))),
    };
    let streamed = headers.get(header::ACCEPT).and_then(|v| v.to_str().ok()).is_some_and(|a| a.contains("application/x-ndjson"));
    if streamed {
        return Ok(text_infer_streamed(state, req).await);
    }
    let _long_job = c0mpute_update::LongJob::start();
    Ok(text_infer_whole(state.adapters.infer(&state.net, &state.store, req, state.max_price_usd).await))
}

fn text_infer_fail(status: StatusCode, code: &str, detail: String) -> Response {
    (status, Json(serde_json::json!({ "ok": false, "error": code, "detail": detail }))).into_response()
}

fn text_infer_error(e: crate::text::GatewayInferError) -> (StatusCode, &'static str, String) {
    use crate::text::GatewayInferError as E;
    match e {
        E::Bad(m) => (StatusCode::BAD_REQUEST, "bad_request", m),
        E::AdapterUnknown => (StatusCode::CONFLICT, "adapter_unknown", "this gateway does not hold that adapter; resend with adapter_files".into()),
        E::NoWorker(m) => (StatusCode::SERVICE_UNAVAILABLE, "no_adapter_worker", m),
        E::Failed(m) => (StatusCode::BAD_GATEWAY, "adapter_infer_failed", m),
    }
}

fn text_infer_whole(r: Result<serde_json::Value, crate::text::GatewayInferError>) -> Response {
    match r {
        Ok(v) => {
            let job = v["job_id"].as_str().unwrap_or("").to_string();
            let worker = v["worker_peer_id"].as_str().unwrap_or("").to_string();
            let mut response = Json(v).into_response();
            set_job_headers(response.headers_mut(), &job, &worker);
            response
        }
        Err(e) => {
            let (status, code, detail) = text_infer_error(e);
            text_infer_fail(status, code, detail)
        }
    }
}

fn ndjson_line(v: &serde_json::Value) -> Bytes {
    let mut b = serde_json::to_vec(v).unwrap_or_default();
    b.push(b'\n');
    Bytes::from(b)
}

/// The NDJSON lines after the answer: what the deltas missed of its text
/// (a frame lost or late), then `done` with the answer, or the error.
fn text_infer_tail(emitted: &str, r: Result<serde_json::Value, crate::text::GatewayInferError>) -> Vec<serde_json::Value> {
    match r {
        Ok(mut v) => {
            let mut out = Vec::new();
            if let Some(rest) = v["text"].as_str().and_then(|t| t.strip_prefix(emitted))
                && !rest.is_empty()
            {
                out.push(serde_json::json!({"type": "delta", "text": rest}));
            }
            v["type"] = serde_json::json!("done");
            out.push(v);
            out
        }
        Err(e) => {
            let (status, code, detail) = text_infer_error(e);
            vec![serde_json::json!({"type": "error", "ok": false, "status": status.as_u16(), "error": code, "detail": detail})]
        }
    }
}

async fn text_infer_streamed(state: GatewayState, req: crate::text::GatewayInferRequest) -> Response {
    use crate::text::GatewayInferError as E;
    let (dtx, mut drx) = tokio::sync::mpsc::unbounded_channel::<String>();
    let (rtx, mut rrx) = tokio::sync::oneshot::channel();
    let st = state;
    tokio::spawn(async move {
        let _long_job = c0mpute_update::LongJob::start();
        let r = st.adapters.infer_with(&st.net, &st.store, req, st.max_price_usd, Some(dtx)).await;
        let _ = rtx.send(r);
    });
    let gone = || Err(E::Failed("the gateway lost the request".into()));
    // Nothing is committed until the first text: an early failure (409
    // adapter_unknown, 503 no worker) keeps its status, and a worker that
    // cannot stream gets the plain JSON answer.
    let first = tokio::select! {
        d = drx.recv() => match d {
            Some(d) => d,
            None => return text_infer_whole((&mut rrx).await.unwrap_or_else(|_| gone())),
        },
        r = &mut rrx => return text_infer_whole(r.unwrap_or_else(|_| gone())),
    };
    let (otx, orx) = tokio::sync::mpsc::channel::<Bytes>(256);
    tokio::spawn(async move {
        let mut emitted = first.clone();
        if otx.send(ndjson_line(&serde_json::json!({"type": "delta", "text": first}))).await.is_err() {
            return;
        }
        let result = loop {
            tokio::select! {
                d = drx.recv() => match d {
                    Some(d) => {
                        emitted.push_str(&d);
                        if otx.send(ndjson_line(&serde_json::json!({"type": "delta", "text": d}))).await.is_err() {
                            return;
                        }
                    }
                    None => break (&mut rrx).await.unwrap_or_else(|_| gone()),
                },
                r = &mut rrx => break r.unwrap_or_else(|_| gone()),
            }
        };
        while let Ok(d) = drx.try_recv() {
            emitted.push_str(&d);
            if otx.send(ndjson_line(&serde_json::json!({"type": "delta", "text": d}))).await.is_err() {
                return;
            }
        }
        for line in text_infer_tail(&emitted, result) {
            if otx.send(ndjson_line(&line)).await.is_err() {
                return;
            }
        }
    });
    let body = axum::body::Body::from_stream(futures::stream::unfold(orx, |mut rx| async move { rx.recv().await.map(|b| (Ok::<_, std::convert::Infallible>(b), rx)) }));
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "application/x-ndjson")
        .header(header::CACHE_CONTROL, "no-store")
        .header("x-accel-buffering", "no")
        .body(body)
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

#[derive(Debug, Deserialize)]
struct CaptchaRequest {
    #[serde(default, alias = "type")]
    kind: Option<String>,
    #[serde(default)]
    image: Option<String>,
    #[serde(default)]
    background: Option<String>,
    #[serde(default)]
    charset: Option<String>,
    #[serde(default)]
    case: Option<String>,
    #[serde(default)]
    length: Option<usize>,
    #[serde(default)]
    audio: Option<String>,
    #[serde(default)]
    audio_format: Option<String>,
    #[serde(default)]
    question: Option<String>,
}

/// Audio container by magic bytes.
fn sniff_audio(bytes: &[u8]) -> Option<&'static str> {
    if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WAVE" {
        Some("wav")
    } else if bytes.starts_with(b"ID3") || (bytes.len() > 1 && bytes[0] == 0xFF && bytes[1] & 0xE0 == 0xE0) {
        Some("mp3")
    } else if bytes.starts_with(b"OggS") {
        Some("ogg")
    } else if bytes.starts_with(&[0x1A, 0x45, 0xDF, 0xA3]) {
        Some("webm")
    } else if bytes.len() >= 8 && &bytes[4..8] == b"ftyp" {
        Some("m4a")
    } else {
        None
    }
}

/// OpenAI-style embeddings request: `input` is one string or a list.
#[derive(Debug, Deserialize)]
struct EmbeddingsRequest {
    input: EmbeddingsInput,
    #[serde(default)]
    model: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum EmbeddingsInput {
    One(String),
    Many(Vec<String>),
}

/// `POST /v1/embeddings`: `{input: string | [string], model?}` in the OpenAI
/// shape, answered as `{object: "list", data: [{object: "embedding",
/// embedding, index}], model}`. Runs `embed.text` on a worker.
async fn embeddings(
    State(state): State<GatewayState>,
    headers: HeaderMap,
    Json(input): Json<EmbeddingsRequest>,
) -> ApiResult<Response> {
    authenticate(&state, &headers)?;
    let texts = match input.input {
        EmbeddingsInput::One(text) => vec![text],
        EmbeddingsInput::Many(texts) => texts,
    };
    let spec = serde_json::json!({ "v": 1, "model": input.model, "texts": texts });
    let (parsed, model) = crate::embed::parse_spec(&spec)
        .map_err(|message| ApiError(StatusCode::BAD_REQUEST, message))?;
    let expected = parsed.texts.len();
    let _slot = state.embed_slots.clone().acquire_owned().await.map_err(|_| {
        ApiError(StatusCode::SERVICE_UNAVAILABLE, "embeddings queue is unavailable".into())
    })?;
    // Up to 1 MiB of text, sealed to the winner and fetched point to point
    // (DIP-0032): never on gossip, never stored here as a plaintext chunk.
    let offer_spec = spec;
    let (outcome, bytes) = run_checked_job(
        &state,
        crate::embed::WORKLOAD,
        offer_spec,
        vec![
            crate::embed::ROLE_TAG.to_string(),
            crate::embed::model_tag(model),
        ],
        crate::embed::MAX_RESULT_BYTES,
        &|bytes| {
            serde_json::from_slice::<serde_json::Value>(bytes)
                .is_ok_and(|v| crate::embed::validate_result(&v, expected, model).is_ok())
        },
    )
    .await?;
    let result: serde_json::Value = serde_json::from_slice(&bytes).map_err(|_| {
        ApiError(StatusCode::BAD_GATEWAY, "worker returned invalid embeddings JSON".into())
    })?;
    let data: Vec<serde_json::Value> = result["vectors"]
        .as_array()
        .map(|vectors| {
            vectors
                .iter()
                .enumerate()
                .map(|(index, embedding)| {
                    serde_json::json!({ "object": "embedding", "embedding": embedding, "index": index })
                })
                .collect()
        })
        .unwrap_or_default();
    let mut response = Json(serde_json::json!({
        "object": "list",
        "data": data,
        "model": model.id,
        "dims": model.dims,
        "job_id": outcome.job_id,
        "worker_peer_id": outcome.accepted_bid.bidder_peer_id,
    }))
    .into_response();
    set_job_headers(
        response.headers_mut(),
        &outcome.job_id,
        &outcome.accepted_bid.bidder_peer_id,
    );
    Ok(response)
}

/// A worker's JSON result with the job id and worker peer id added.
fn json_job_response(bytes: &[u8], outcome: &crate::AuctionOutcome) -> ApiResult<Response> {
    let mut payload: serde_json::Value = serde_json::from_slice(bytes).map_err(|_| {
        ApiError(StatusCode::BAD_GATEWAY, "worker returned invalid JSON".into())
    })?;
    payload["job_id"] = serde_json::Value::String(outcome.job_id.clone());
    payload["worker_peer_id"] =
        serde_json::Value::String(outcome.accepted_bid.bidder_peer_id.clone());
    let mut response = Json(payload).into_response();
    set_job_headers(
        response.headers_mut(),
        &outcome.job_id,
        &outcome.accepted_bid.bidder_peer_id,
    );
    Ok(response)
}

fn audio_response(bytes: Vec<u8>, job_id: &str, worker: &str) -> Response {
    let mut response = (StatusCode::OK, bytes).into_response();
    response
        .headers_mut()
        .insert(header::CONTENT_TYPE, HeaderValue::from_static("audio/wav"));
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    set_job_headers(response.headers_mut(), job_id, worker);
    response
}

fn set_job_headers(headers: &mut HeaderMap, job_id: &str, worker: &str) {
    if let Ok(value) = HeaderValue::from_str(job_id) {
        headers.insert("x-c0mpute-job-id", value);
    }
    if let Ok(value) = HeaderValue::from_str(worker) {
        headers.insert("x-c0mpute-worker-peer-id", value);
    }
}

fn gateway_failure(error: anyhow::Error) -> ApiError {
    tracing::warn!(err = %error, "speech gateway operation failed");
    ApiError(
        StatusCode::INTERNAL_SERVER_ERROR,
        "speech gateway operation failed".into(),
    )
}

fn default_locale() -> String {
    "en-US".into()
}
fn default_speed() -> f32 {
    1.0
}
fn default_stt_model() -> String {
    "base".into()
}

#[cfg(test)]
mod tests {
    #[tokio::test]
    async fn cancel_stops_a_queued_request_once_and_leaves_finished_ones_alone() {
        use super::{CancelOutcome, TrackedTasks, cancel_local};
        use crate::job_progress::{PendingStore, ProgressBoard, ResultStore, Stored};
        let (tasks, results, pending, board, progress) =
            (TrackedTasks::default(), ResultStore::default(), PendingStore::default(), crate::buyer_queue::QueueBoard::default(), ProgressBoard::default());
        // A queued video that would wait forever.
        board.enter("video.txt2vid", "q-1", 1, 10);
        progress.start("q-1");
        let task = tokio::spawn(async { tokio::time::sleep(std::time::Duration::from_secs(3600)).await });
        tasks.lock().unwrap().insert("q-1".into(), (task.abort_handle(), "video.txt2vid"));

        let (out, in_flight) = cancel_local(&tasks, &results, &pending, &board, &progress, "q-1");
        assert_eq!(out, CancelOutcome::Cancelled);
        assert!(in_flight.is_none());
        assert!(task.await.unwrap_err().is_cancelled(), "its task is aborted");
        assert!(board.position("q-1").is_none(), "it leaves the queue");
        assert!(tasks.lock().unwrap().is_empty());
        assert!(matches!(results.get("q-1"), Some(Stored::Failed { status: 410, .. })));
        assert_eq!(progress.snapshot("q-1").unwrap()["stage"], "cancelled");

        // Idempotent.
        assert_eq!(cancel_local(&tasks, &results, &pending, &board, &progress, "q-1").0, CancelOutcome::AlreadyCancelled);
        // A finished one is not rewritten as cancelled.
        results.put("q-2", Stored::Failed { status: 503, message: "no worker".into() });
        assert_eq!(cancel_local(&tasks, &results, &pending, &board, &progress, "q-2").0, CancelOutcome::Finished);
        assert!(matches!(results.get("q-2"), Some(Stored::Failed { status: 503, .. })));
        // Unknown.
        assert_eq!(cancel_local(&tasks, &results, &pending, &board, &progress, "q-3").0, CancelOutcome::NotFound);
    }

    use super::*;

    #[test]
    fn streamed_text_infer_tail_fills_what_the_deltas_missed() {
        let ok = |t: &str| Ok(serde_json::json!({"ok": true, "text": t, "job_id": "j", "worker_peer_id": "w"}));
        // Every token arrived: only done.
        let lines = text_infer_tail("Charge for value.", ok("Charge for value."));
        assert_eq!(lines.len(), 1);
        assert_eq!(lines[0]["type"], "done");
        assert_eq!(lines[0]["text"], "Charge for value.");
        // The last frame was lost or late: the rest goes out before done.
        let lines = text_infer_tail("Charge ", ok("Charge for value."));
        assert_eq!(lines[0], serde_json::json!({"type": "delta", "text": "for value."}));
        assert_eq!(lines[1]["type"], "done");
        // A failure after some text: one error line with the HTTP status it would have had.
        let lines = text_infer_tail("Char", Err(crate::text::GatewayInferError::Failed("worker died".into())));
        assert_eq!(lines, vec![serde_json::json!({"type": "error", "ok": false, "status": 502, "error": "adapter_infer_failed", "detail": "worker died"})]);
    }

    #[test]
    fn adult_jobs_route_only_to_peers_advertising_the_adult_tag() {
        let peers = AdultPeers::default();
        let tags = |adult: bool| {
            let mut t = vec![crate::diffusion::ROLE_TAG.to_string()];
            if adult {
                t.push(crate::content_policy::ADULT_TAG.to_string());
            }
            t
        };
        peers.observe("opted-in", &tags(true));
        peers.observe("ordinary", &tags(false));
        assert!(peers.allows("opted-in"));
        assert!(!peers.allows("ordinary"));
        assert!(!peers.allows("never-seen"));
        // Turning adult off takes effect at the next ad.
        peers.observe("opted-in", &tags(false));
        assert!(!peers.allows("opted-in"));

        // The offer itself requires the tag, so a worker without it does not
        // bid (dispatch's capability check), and an SFW offer is unchanged.
        let base = vec![crate::diffusion::ROLE_TAG.to_string()];
        assert!(with_adult_tag(base.clone(), true).contains(&crate::content_policy::ADULT_TAG.to_string()));
        assert_eq!(with_adult_tag(base.clone(), false), base);
    }

    #[test]
    fn the_policy_gate_refuses_before_any_auction() {
        use crate::content_policy::PolicyRequest;
        let headers = HeaderMap::new();
        set_adult_buyer(false);
        let sfw = PolicyRequest { prompt: "a lighthouse at dusk", ..Default::default() };
        assert!(policy_gate(&headers, &sfw).is_ok());
        let adult = PolicyRequest { prompt: "a lighthouse at dusk", adult: true, ..Default::default() };
        assert_eq!(policy_gate(&headers, &adult).unwrap_err().0, StatusCode::FORBIDDEN, "gateway not opted in");
        let minor = PolicyRequest { prompt: "sexual content involving a minor", ..Default::default() };
        let err = policy_gate(&headers, &minor).unwrap_err();
        assert_eq!(err.0, StatusCode::UNPROCESSABLE_ENTITY);
        assert!(!err.1.contains("minor"), "the message is generic");
        set_adult_buyer(true);
        assert!(policy_gate(&headers, &adult).is_ok());
        let minor_adult = PolicyRequest { prompt: "sexual content involving a minor", adult: true, ..Default::default() };
        assert_eq!(policy_gate(&headers, &minor_adult).unwrap_err().0, StatusCode::UNPROCESSABLE_ENTITY);
        set_adult_buyer(false);
        let counts = crate::content_policy::counts_json();
        assert!(counts["minor_sexual"].as_u64().unwrap() >= 2);
    }

    #[test]
    fn cpu_video_requests_are_clipped_to_what_cpu_nodes_take() {
        let mut job: crate::video::VideoJobInline = serde_json::from_value(serde_json::json!({
            "model": crate::video_cpu::MODEL_ID,
            "prompt": "a cat",
        }))
        .unwrap();
        clip_for_cpu_video(&mut job, crate::video::WORKLOAD_TXT2VID, false);
        crate::video_cpu::fits(&job, crate::video::WORKLOAD_TXT2VID).unwrap();
        assert_eq!((job.width, job.height), (480, 272));
        // Portrait stays portrait; other models are left alone.
        let mut tall = job.clone();
        (tall.width, tall.height) = (704, 1280);
        clip_for_cpu_video(&mut tall, crate::video::WORKLOAD_TXT2VID, false);
        assert_eq!((tall.width, tall.height), (272, 480));
        let mut big: crate::video::VideoJobInline = serde_json::from_value(serde_json::json!({
            "model": "wan2.1-t2v-14b",
            "prompt": "a cat",
        }))
        .unwrap();
        let before = (big.frames, big.steps, big.width);
        clip_for_cpu_video(&mut big, crate::video::WORKLOAD_TXT2VID, false);
        assert_eq!((big.frames, big.steps, big.width), before);
        // A buyer who sized the shot (a GPU node runs it) keeps that size.
        let mut sized: crate::video::VideoJobInline = serde_json::from_value(serde_json::json!({
            "model": crate::video_cpu::MODEL_ID,
            "prompt": "a cat",
            "frames": 81, "fps": 16, "width": 832, "height": 480, "steps": 25,
        }))
        .unwrap();
        clip_for_cpu_video(&mut sized, crate::video::WORKLOAD_TXT2VID, true);
        assert_eq!((sized.frames, sized.width, sized.height, sized.steps), (81, 832, 480, 25));
    }

    #[test]
    fn slow_workloads_get_longer_windows() {
        assert_eq!(bid_window_for("tts.synthesize"), Duration::from_secs(4));
        assert_eq!(bid_window_for(crate::diffusion::WORKLOAD_TXT2IMG), Duration::from_secs(6));
    }

    #[test]
    fn ocr_results_are_checked() {
        assert!(valid_speech_result(
            crate::ocr::WORKLOAD,
            br#"{"v":1,"ok":true,"text":"hello","pages":[{"page":1,"text":"hello"}]}"#
        ));
        assert!(!valid_speech_result(crate::ocr::WORKLOAD, br#"{"v":1,"ok":true}"#));
        assert!(!valid_speech_result(crate::ocr::WORKLOAD, b"not json"));
    }

    #[test]
    fn embeddings_input_shapes() {
        let one: EmbeddingsRequest = serde_json::from_str(r#"{"input":"hi"}"#).unwrap();
        assert!(matches!(one.input, EmbeddingsInput::One(ref t) if t == "hi"));
        let many: EmbeddingsRequest =
            serde_json::from_str(r#"{"input":["a","b"],"model":"bge-small-en-v1.5"}"#).unwrap();
        assert!(matches!(many.input, EmbeddingsInput::Many(ref t) if t.len() == 2));
        assert!(serde_json::from_str::<EmbeddingsRequest>(r#"{"input":[1,2]}"#).is_err());
    }
}
