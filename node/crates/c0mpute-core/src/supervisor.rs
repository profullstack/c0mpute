//! Long-running supervisor that owns the per-role tasks.

use std::sync::Arc;

use anyhow::Result;
use c0mpute_net::{ChunkSource, Libp2pNetwork, Network, NetworkConfig, bootstrap};

use crate::capabilities::{self, Registry};
use crate::dispatch;
use crate::runner;
use crate::speech;
use c0mpute_proto::Hash;
use c0mpute_store::ChunkStore;
use tracing::info;

use crate::{Config, config};

pub struct Supervisor {
    pub config: Config,
    pub store: ChunkStore,
    pub net: Arc<dyn Network>,
    pub libp2p: Arc<Libp2pNetwork>,
    pub registry: Registry,
    /// Reports chunks served over libp2p to the live-stream service, which
    /// meters the ones that belong to a live stream (`live::meter`).
    pub live_tap: Arc<crate::live::meter::Tap>,
}

impl Supervisor {
    /// Boot as this machine's worker: identity at `<config_dir>/identity.key`.
    pub async fn boot(config: Config) -> Result<Self> {
        let identity_dir = config::config_dir().unwrap_or_else(|| std::path::PathBuf::from("."));
        std::fs::create_dir_all(&identity_dir)?;
        crate::instance::claim(&identity_dir)?;
        let sup = Self::boot_with_identity(config, identity_dir.clone()).await?;
        crate::instance::spawn_runtime_heartbeat(identity_dir);
        Ok(sup)
    }

    /// Boot as a buyer (the speech and jobs bridges, one-shot submits) with
    /// its own identity at `<data_dir>/buyer/identity.key` (where private mode
    /// already looks for this machine's buyer identities, so a private node
    /// still trusts its own bridges).
    ///
    /// A buyer must not reuse the worker's key: two processes with one peer
    /// id on the same box make remote peers keep only one connection, and
    /// the buyer's auctions fail with `NoPeersSubscribedToTopic` while the
    /// network has plenty of workers on the topic.
    pub async fn boot_buyer(config: Config) -> Result<Self> {
        let base = config::data_dir()
            .unwrap_or_else(|| std::path::PathBuf::from("."))
            .join("buyer");
        // Nor may two buyers share one: a second one (a terminal publish
        // beside the publisher unit) gets its own network identity.
        let identity_dir = crate::instance::buyer_identity_dir(&base)?;
        Self::boot_with_identity(config, identity_dir).await
    }

    /// Boot with a libp2p identity kept in `identity_dir` (created if
    /// missing). Private storage uses a fresh throwaway directory per
    /// session, so its publishes are not tied to this machine's usual peer id.
    pub async fn boot_with_identity(config: Config, identity_dir: std::path::PathBuf) -> Result<Self> {
        Self::boot_net(config, identity_dir, None).await
    }

    /// Boot with `keypair` as the libp2p identity (never written to disk).
    /// An app owner joins as their account key this way, so holders see
    /// owner-only calls coming from the owner's peer on any machine.
    /// `state_dir` holds what else a network identity keeps (the job secret).
    pub async fn boot_with_keypair(
        config: Config,
        state_dir: std::path::PathBuf,
        keypair: c0mpute_net::libp2p::identity::Keypair,
    ) -> Result<Self> {
        Self::boot_net(config, state_dir, Some(keypair)).await
    }

    async fn boot_net(
        config: Config,
        identity_dir: std::path::PathBuf,
        keypair: Option<c0mpute_net::libp2p::identity::Keypair>,
    ) -> Result<Self> {
        std::fs::create_dir_all(&config.storage.root)?;
        let store = ChunkStore::open(&config.storage.root).await?;

        // Real libp2p network. The identity persists in `identity_dir`.

        let live_tap = Arc::new(crate::live::meter::Tap::default());
        let local_source: Arc<dyn ChunkSource> = Arc::new(MeteredSource {
            inner: StoreSource(store.clone()),
            tap: live_tap.clone(),
        });

        // Fetch bootstrap list from c0mpute.com (best-effort) and merge
        // with the hardcoded fallback list. mDNS handles LAN discovery
        // independently. Empty bootstrap is fine for a standalone /
        // first-on-network node.
        let bootstrap_addrs = bootstrap::fetch_or_fallback(
            bootstrap::DEFAULT_BOOTSTRAP_URL,
            bootstrap::default_seeds(),
        )
        .await;
        info!(count = bootstrap_addrs.len(), "bootstrap peers loaded");

        let mut net_cfg = NetworkConfig::for_dir(identity_dir)
            .with_local_source(local_source)
            .with_bootstrap(bootstrap_addrs);
        if let Some(k) = keypair {
            net_cfg = net_cfg.with_keypair(k);
        }
        // A fixed, firewall-opened port for nodes that must be dialable
        // (buyer gateways): C0MPUTE_P2P_LISTEN=/ip4/0.0.0.0/tcp/46341
        let listen =
            crate::reachability::listen_addrs(std::env::var("C0MPUTE_P2P_LISTEN").ok().as_deref());
        if !listen.is_empty() {
            info!(?listen, "libp2p listening on configured addresses");
            net_cfg = net_cfg.with_listen(listen);
        }

        let libp2p_net: Arc<Libp2pNetwork> = Arc::new(Libp2pNetwork::spawn(net_cfg).await?);
        info!(
            peer_id = %libp2p_net.peer_id(),
            "libp2p network up"
        );
        // Same Arc, two views: the dyn-Network trait object for the
        // gateway / chunk-fetch path, and the concrete Libp2pNetwork
        // for the pub/sub APIs that aren't on the trait.
        let net: Arc<dyn Network> = libp2p_net.clone() as Arc<dyn Network>;
        let registry = Registry::new();

        Ok(Self {
            config,
            store,
            net,
            libp2p: libp2p_net,
            registry,
            live_tap,
        })
    }

    pub async fn run(self) -> Result<()> {
        info!(
            roles = ?self.config.roles,
            store = %self.config.storage.root.display(),
            "supervisor up"
        );
        // A node that does not provide storage must not keep shard data: stale
        // shards from an earlier config or a reprovisioned rental can fill a
        // small disk and drop the node out of the job pool. Reclaim it on
        // startup, automatically, with no operator action.
        let freed = crate::volumes::reclaim_shards_if_no_storage(
            &self.config.storage.root,
            self.config.storage_enabled(),
        );
        if freed > 0 {
            info!(
                freed_gib = freed / (1024 * 1024 * 1024),
                "swept stale shards: this node is not a storage provider"
            );
        }

        // Every worker serves adult (18+) jobs; every generation runner still
        // runs the child-safety guard before a job (`content_policy`).
        crate::content_policy::set_worker_adult(true);
        // `[video] runner`: docker per job, or in-container (`local`).
        crate::video::set_configured_runner(self.config.video.runner);
        info!("adult jobs: served by every node (advertising c0mpute:adult); the child-safety guard stays on");

        // The network operator's kick/ban list (c0mpute.com): refuse listed
        // peers, ignore their bids. And after the swarm reconnects to the
        // seeds (a kick, a seed restart), re-advertise at once.
        crate::network_bans::start(self.libp2p.clone());
        crate::network_bans::reregister_on_reconnect(self.libp2p.clone());

        // Capability registry: subscribe to c0mpute/cap/v1 and keep a
        // map of seen peers + their advertised capabilities.
        self.registry.run(self.libp2p.clone());

        // Capability advertise loop: periodically publish our own ad.
        let tags = capabilities::tags_from_config(&self.config);
        let hardware = capabilities::hardware_blob(&self.config);
        let bench_score = capabilities::local_bench_score();
        let net = self.libp2p.clone();
        match bench_score {
            Some(score) => info!(?tags, score, "advertising capabilities"),
            None => info!(
                ?tags,
                "advertising capabilities (no bench score — run `c0mpute bench` to publish one)"
            ),
        }
        // Private mode keeps the node off the public listing: no ad.
        let policy = crate::private::current();
        if policy.advertises() {
            // Scallion: put this node's signed relay descriptor in the ad
            // (guard + middle by default, exit only when the operator opted
            // in). Carrying circuits is a separate opt-in (`[scallion] carry`),
            // off by default.
            let scallion = self.config.scallion.resolve(&crate::scallion_node::ScallionEnv::from_process(), false);
            crate::scallion_node::start(&self.libp2p, &scallion);
            // Live tags: TTS can appear a minute or two into the run, once
            // Kokoro finishes provisioning, and should be advertised then
            // rather than at the next restart.
            tokio::spawn(capabilities::advertise_loop_live(
                net.clone(),
                self.config.clone(),
                capabilities::detect_hardware_tag(),
                hardware,
                bench_score,
                capabilities::DEFAULT_ADVERTISE_INTERVAL,
            ));
        } else {
            info!(
                trusted_buyers = policy.trusted.len(),
                "private mode: serving trusted buyers only, not advertising"
            );
        }

        // Seeding (off unless the operator opted in): seed the torrents
        // c0mpute publishes, from a signed list verified against the pinned
        // release key, within the node's disk and upload caps.
        let seeding = self.config.seeding.resolve(
            &crate::seeding_node::SeedingEnv::from_process(),
            !policy.advertises(),
            &self.config.storage.root,
        );
        crate::seeding_node::start(&self.config.seeding, &seeding);

        // TURN/STUN relay for calls (opt-in `rtc-relay` role, DIP 0053):
        // supervise coturn, advertise health and capacity, sign receipts.
        if self.config.roles.contains(&c0mpute_proto::Role::RtcRelay) {
            crate::rtc_relay::start(net.clone(), self.config.clone());
        }

        // Job dispatch: subscribe to c0mpute/jobs/<workload> for each
        // workload our roles imply. Today: only ffmpeg.transcode if
        // the Transcode role is enabled.
        let cache_root = config::data_dir()
            .unwrap_or_else(|| std::path::PathBuf::from("./c0mpute-data"))
            .join("cache");
        // The node budget (CPU cores, RAM, VRAM) every role's jobs reserve
        // from; each role gets as many slots as its jobs fit (or the
        // operator's `[capacity]` / `C0MPUTE_<ROLE>_CONCURRENCY`), and bids
        // only while one more fits beside every other role's running jobs.
        crate::budget::configure(&self.config);
        info!(
            node = ?crate::budget::node().totals(),
            cpu_threads_per_job = crate::resources::cpu_threads_per_job(),
            cuda_devices_per_job = ?crate::resources::cuda_devices_per_job(),
            "node compute budget configured"
        );
        // Idle donation (crowdgpt plugin): off unless the operator turned it
        // on; runs only while no job holds the node budget and no bid is in
        // flight, and is stopped the moment one is. Watches the default
        // config file so `c0mpute crowdgpt on|off` applies without a restart.
        crate::crowdgpt::spawn_governor(config::default_config_path(), self.config.crowdgpt.clone(), None);
        // Idle mining (mine plugin): same idle-governor shape as crowdgpt, but
        // it earns the operator (house pool + ledger, 5% fee). Off unless the
        // operator turned it on; preempted the moment paid work arrives.
        crate::mine::spawn_governor(config::default_config_path(), self.config.mine.clone(), None);
        for workload_type in dispatch::workload_types_from_roles(&self.config.roles) {
            // Game servers: pull the pinned images, then subscribe to both
            // start and stop offers and run the expiry reaper.
            if workload_type == crate::gameserver::WORKLOAD_START {
                tokio::spawn(crate::gameserver::run_worker(
                    net.clone(),
                    self.store.clone(),
                    self.config.clone(),
                    cache_root.join("gameserver"),
                ));
                continue;
            }
            if workload_type == crate::gameserver::WORKLOAD_STOP {
                continue;
            }
            // Chat completions from the operator's own OpenAI-compatible
            // runtime, or, on a box without one, from the house llama-server
            // the worker installs and supervises (`inference_auto`). Probe it
            // now and every minute; bid only while it lists chat models (the
            // offer filter re-checks, plus load gates for the house runtime),
            // advertise likewise. Choosing may install in the background, so
            // it never blocks the other roles.
            if workload_type == crate::inference::WORKLOAD {
                let Some(operator) = crate::inference::runtime_url() else {
                    info!(%workload_type, "not subscribing: {} is off", crate::inference::RUNTIME_URL_ENV);
                    continue;
                };
                let net = net.clone();
                let store = self.store.clone();
                let config = self.config.clone();
                let tags = tags.clone();
                tokio::spawn(async move {
                    let base = crate::inference_auto::choose_runtime(operator, &config.inference).await;
                    tokio::spawn(crate::inference::refresh_loop(base.clone()));
                    // As many answers at once as the runtime runs in parallel
                    // (one on a CPU-only box), re-read every minute.
                    let slots = crate::inference::detect_slots(&base, &config.inference).await;
                    let load = crate::inference::worker_load(slots.n);
                    crate::inference::share_load(&load);
                    tokio::spawn(crate::inference::slots_loop(base.clone(), config.inference.clone(), load.clone()));
                    // How busy the runtime is with other local users, for the ETA.
                    tokio::spawn(crate::inference::busy_loop(base.clone(), load.clone()));
                    let runner_tx = crate::inference::spawn_inference_runner(net.clone(), store, base, load.clone());
                    info!(workload_type = crate::inference::WORKLOAD, "subscribing to job topic");
                    dispatch::run_worker_subscriber_with_load(
                        net,
                        crate::inference::WORKLOAD.to_string(),
                        tags,
                        Some(runner_tx),
                        Some(crate::inference::offer_filter()),
                        Some(config.pricing.clone()),
                        Some(load),
                    );
                });
                continue;
            }
            // Per-role slots drawn from the shared node budget, per-workload
            // job timing (kept across restarts): the dispatch loop reads this
            // to stop bidding when full and to quote an ETA. Inference and
            // game servers (above) build theirs from the same budget.
            let load = runner::WorkerLoad::for_role(&workload_type);
            // Speech is the one workload whose runtime we install ourselves.
            // Provision it first, in the background, then subscribe with the
            // tag set that install produced — a node advertising TTS it cannot
            // perform would win auctions only to fail them.
            if workload_type == "tts.synthesize" {
                let net = net.clone();
                let store = self.store.clone();
                let cache_root = cache_root.clone();
                let config = self.config.clone();
                tokio::spawn(async move {
                    if !speech::ensure_kokoro(&config.speech).await
                        && speech::available_tts_engines().is_empty()
                    {
                        info!("no TTS engine installed; not subscribing to tts.synthesize");
                        return;
                    }
                    let runner_tx =
                        runner::spawn_tts_runner(net.clone(), store, cache_root, load.clone());
                    info!(workload_type = "tts.synthesize", "subscribing to job topic");
                    dispatch::run_worker_subscriber_with_load(
                        net,
                        "tts.synthesize".to_string(),
                        capabilities::tags_from_config(&config),
                        Some(runner_tx),
                        None,
                        Some(config.pricing.clone()),
                        Some(load),
                    );
                });
                continue;
            }
            // Same shape for CPU diffusion: install in the background (6.7 GB,
            // only on boxes with the RAM and disk), subscribe once it works.
            // The role tag itself is gated per tick on free memory.
            if workload_type == crate::diffusion::WORKLOAD_TXT2IMG {
                let net = net.clone();
                let store = self.store.clone();
                let cache_root = cache_root.clone();
                let config = self.config.clone();
                tokio::spawn(async move {
                    if !crate::diffusion::ensure(&config.diffusion).await {
                        info!(
                            "diffusion not available on this node; not subscribing to diffusion.txt2img"
                        );
                        return;
                    }
                    // ChatrXL (~7 GB more) installs behind Z-Image without
                    // holding up image jobs; the offer filter below keeps
                    // this node off ChatrXL jobs until its files are here.
                    {
                        let gate = config.diffusion.clone();
                        tokio::spawn(async move {
                            crate::diffusion::ensure_chatrxl(&gate).await;
                        });
                    }
                    let runner_tx = crate::diffusion::spawn_diffusion_runner(
                        net.clone(),
                        store,
                        cache_root,
                        load.clone(),
                    );
                    info!(
                        workload_type = crate::diffusion::WORKLOAD_TXT2IMG,
                        "subscribing to job topic"
                    );
                    // Re-check free memory on every offer: the tag set is
                    // fixed at subscribe time, the box's load is not.
                    let gate = config.diffusion.clone();
                    let filter: dispatch::OfferFilter =
                        std::sync::Arc::new(move |offer| {
                            crate::diffusion::can_serve(&gate)
                                && crate::diffusion::offer_model_installed(&offer.required_capabilities)
                        });
                    dispatch::run_worker_subscriber_with_load(
                        net,
                        crate::diffusion::WORKLOAD_TXT2IMG.to_string(),
                        with_workload_tags(
                            capabilities::tags_from_config(&config),
                            &[
                                crate::diffusion::ROLE_TAG,
                                crate::diffusion::MODEL_TAG,
                                crate::diffusion::CHATRXL_MODEL_TAG,
                            ],
                        ),
                        Some(runner_tx),
                        Some(filter),
                        Some(config.pricing.clone()),
                        Some(load),
                    );
                });
                continue;
            }
            // Music: the same shape (ACE-Step 1.5, ~8 GB, only on boxes with
            // the RAM and disk), subscribe once it works.
            if workload_type == crate::music::WORKLOAD_TXT2MUSIC {
                let net = net.clone();
                let store = self.store.clone();
                let cache_root = cache_root.clone();
                let config = self.config.clone();
                tokio::spawn(async move {
                    if !crate::music::ensure(&config.music).await {
                        info!(
                            "music not available on this node; not subscribing to music.txt2music"
                        );
                        return;
                    }
                    let runner_tx = crate::music::spawn_music_runner(
                        net.clone(),
                        store,
                        cache_root,
                        load.clone(),
                    );
                    info!(
                        workload_type = crate::music::WORKLOAD_TXT2MUSIC,
                        "subscribing to job topic"
                    );
                    // Re-check free memory on every offer: the tag set is
                    // fixed at subscribe time, the box's load is not.
                    let gate = config.music.clone();
                    let filter: dispatch::OfferFilter =
                        std::sync::Arc::new(move |_offer| crate::music::can_serve(&gate));
                    dispatch::run_worker_subscriber_with_load(
                        net,
                        crate::music::WORKLOAD_TXT2MUSIC.to_string(),
                        with_workload_tags(
                            capabilities::tags_from_config(&config),
                            &[crate::music::ROLE_TAG, crate::music::MODEL_TAG],
                        ),
                        Some(runner_tx),
                        Some(filter),
                        Some(config.pricing.clone()),
                        Some(load),
                    );
                });
                continue;
            }
            // OCR runs the operator's own Tesseract: subscribe only where it
            // exists, and bid only on languages/formats this box has.
            if workload_type == crate::ocr::WORKLOAD {
                if !crate::ocr::runtime().ready() {
                    info!(
                        %workload_type,
                        "not subscribing: tesseract is not installed (apt install tesseract-ocr poppler-utils)"
                    );
                    continue;
                }
                let runner_tx = crate::ocr::spawn_ocr_runner(
                    net.clone(),
                    self.store.clone(),
                    cache_root.clone(),
                    load.clone(),
                );
                info!(%workload_type, "subscribing to job topic");
                dispatch::run_worker_subscriber_with_load(
                    net.clone(),
                    workload_type,
                    tags.clone(),
                    Some(runner_tx),
                    Some(crate::ocr::offer_filter()),
                    Some(self.config.pricing.clone()),
                    Some(load),
                );
                continue;
            }
            // container.run (DIP 0033): probe docker + buildx off the async
            // threads, then subscribe with its own job slots and the buyer
            // gate (trusted buyers only unless `[containers] open`).
            if workload_type == crate::container_run::WORKLOAD {
                let net = net.clone();
                let store = self.store.clone();
                let config = self.config.clone();
                tokio::spawn(async move {
                    let rt = tokio::task::spawn_blocking(|| crate::container_run::runtime().clone())
                        .await
                        .unwrap_or_default();
                    if !rt.ready() {
                        info!(
                            workload_type = crate::container_run::WORKLOAD,
                            reason = rt.reason.as_deref().unwrap_or("docker is not ready"),
                            "not subscribing"
                        );
                        return;
                    }
                    let cfg = config.containers.clone();
                    if let Err(e) = std::fs::create_dir_all(cfg.work_dir()) {
                        tracing::warn!(err = %e, dir = %cfg.work_dir().display(), "containers: cannot create the work dir; not subscribing");
                        return;
                    }
                    let policy = crate::container_run::BuyerPolicy::from_config(&cfg, crate::private::local_identities());
                    info!(open = policy.open, trusted_buyers = policy.trusted.len(), work_dir = %cfg.work_dir().display(), "containers: serving container.run");
                    crate::container_run::install_policy(policy);
                    let runner_tx =
                        crate::container_run::spawn_container_runner(net.clone(), store, cfg.clone(), load.clone());
                    dispatch::run_worker_subscriber_with_load(
                        net,
                        crate::container_run::WORKLOAD.to_string(),
                        with_workload_tags(
                            capabilities::tags_from_config(&config),
                            &[crate::container_run::ROLE_TAG],
                        ),
                        Some(runner_tx),
                        Some(crate::container_run::offer_filter(cfg)),
                        Some(config.pricing.clone()),
                        Some(load),
                    );
                });
                continue;
            }
            // Screenshots run the operator's own headless Chromium. Probe it
            // once (it launches the browser: a second or two) off the async
            // threads, then subscribe only if it starts with its sandbox.
            if workload_type == crate::screenshot::WORKLOAD {
                let net = net.clone();
                let store = self.store.clone();
                let config = self.config.clone();
                tokio::spawn(async move {
                    let rt = tokio::task::spawn_blocking(|| crate::screenshot::runtime().clone())
                        .await
                        .unwrap_or_default();
                    if !rt.ready() {
                        info!(
                            workload_type = crate::screenshot::WORKLOAD,
                            reason = rt.reason.as_deref().unwrap_or("no headless Chromium"),
                            "not subscribing"
                        );
                        return;
                    }
                    let runner_tx = crate::screenshot::spawn_screenshot_runner(net.clone(), store, load.clone());
                    info!(workload_type = crate::screenshot::WORKLOAD, "subscribing to job topic");
                    dispatch::run_worker_subscriber_with_load(
                        net,
                        crate::screenshot::WORKLOAD.to_string(),
                        with_workload_tags(
                            capabilities::tags_from_config(&config),
                            &[crate::screenshot::ROLE_TAG],
                        ),
                        Some(runner_tx),
                        None,
                        Some(config.pricing.clone()),
                        Some(load),
                    );
                });
                continue;
            }
            // Rendering runs the operator's own Blender. Probe it (a few
            // seconds: version, then which Cycles GPU backends it sees) off the
            // async threads, then subscribe only if it works.
            if workload_type == crate::render::WORKLOAD {
                let net = net.clone();
                let store = self.store.clone();
                let cache_root = cache_root.clone();
                let config = self.config.clone();
                tokio::spawn(async move {
                    let ready = tokio::task::spawn_blocking(|| crate::render::runtime().ready())
                        .await
                        .unwrap_or(false);
                    if !ready {
                        info!(
                            workload_type = crate::render::WORKLOAD,
                            "not subscribing: blender is not installed (apt install blender, or blender.org)"
                        );
                        return;
                    }
                    let runner_tx = crate::render::spawn_render_runner(
                        net.clone(),
                        store,
                        cache_root,
                        load.clone(),
                    );
                    info!(workload_type = crate::render::WORKLOAD, "subscribing to job topic");
                    dispatch::run_worker_subscriber_with_load(
                        net,
                        crate::render::WORKLOAD.to_string(),
                        capabilities::tags_from_config(&config),
                        Some(runner_tx),
                        Some(crate::render::offer_filter()),
                        Some(config.pricing.clone()),
                        Some(load),
                    );
                });
                continue;
            }
            // Authorized hash cracking (crack.run, DIP 0038): opt-in, off by
            // default. Subscribe only when the role is enabled, docker works
            // and the runner image is present (`c0mpute crack setup`); the
            // container runs with no network, offline hashes only.
            if workload_type == crate::crack::WORKLOAD_RUN {
                let net = net.clone();
                let store = self.store.clone();
                let cache_root = cache_root.clone();
                let config = self.config.clone();
                tokio::spawn(async move {
                    if !crate::crack::ready(&config.crack) {
                        info!(
                            workload_type = crate::crack::WORKLOAD_RUN,
                            reason = %crate::crack::blocked_reason(&config.crack).unwrap_or_default(),
                            "not subscribing to crack.run"
                        );
                        return;
                    }
                    let runner_tx = crate::crack::spawn_crack_runner(
                        net.clone(),
                        store,
                        cache_root,
                        config.crack.clone(),
                        load.clone(),
                    );
                    info!(workload_type = crate::crack::WORKLOAD_RUN, "subscribing to job topic (crack)");
                    dispatch::run_worker_subscriber_with_load(
                        net,
                        crate::crack::WORKLOAD_RUN.to_string(),
                        capabilities::tags_from_config(&config),
                        Some(runner_tx),
                        None,
                        Some(config.pricing.clone()),
                        Some(load),
                    );
                });
                continue;
            }
            // Embeddings: provision fastembed in the background (never blocks
            // the worker), subscribe once a model answers. Same shape as TTS.
            if workload_type == crate::embed::WORKLOAD {
                let net = net.clone();
                let store = self.store.clone();
                let config = self.config.clone();
                tokio::spawn(async move {
                    if !crate::embed::ensure(&config.embed).await {
                        info!("no embedding model installed; not subscribing to embed.text");
                        return;
                    }
                    let runner_tx = crate::embed::spawn_embed_runner(net.clone(), store, load.clone());
                    info!(workload_type = crate::embed::WORKLOAD, "subscribing to job topic");
                    dispatch::run_worker_subscriber_with_load(
                        net,
                        crate::embed::WORKLOAD.to_string(),
                        capabilities::tags_from_config(&config),
                        Some(runner_tx),
                        None,
                        Some(config.pricing.clone()),
                        Some(load),
                    );
                });
                continue;
            }
            // Model host (models.encode / models.score / models.load, DIP
            // 0058): install the runtime in the background (pinned venv) and
            // start the worker process; subscribe once it answers. The three
            // workloads share it; ensure() is serialized and backs off after
            // a failure.
            let model_task = crate::model_host::Task::from_workload(&workload_type);
            if model_task.is_some() || workload_type == crate::model_host::WORKLOAD_LOAD {
                let net = net.clone();
                let store = self.store.clone();
                let config = self.config.clone();
                tokio::spawn(async move {
                    if !config.models.enabled_now() {
                        info!(%workload_type, "not subscribing: the model host is turned off");
                        return;
                    }
                    while !crate::model_host::ensure(&config.models).await {
                        tokio::time::sleep(std::time::Duration::from_secs(30 * 60)).await;
                    }
                    // Model states, free RAM / disk on the gossip topic, and the default warm set.
                    crate::model_host::spawn_state_loop(net.clone());
                    let runner_tx = match model_task {
                        Some(task) => crate::model_host::spawn_runner(task, net.clone(), store, load.clone()),
                        None => crate::model_host::spawn_load_runner(net.clone(), store),
                    };
                    info!(%workload_type, "subscribing to job topic");
                    dispatch::run_worker_subscriber_with_load(
                        net,
                        workload_type.clone(),
                        capabilities::tags_from_config(&config),
                        Some(runner_tx),
                        None,
                        Some(config.pricing.clone()),
                        Some(load),
                    );
                });
                continue;
            }
            // Captchas: same shape as embeddings (provision ddddocr in the
            // background, subscribe once it loads).
            if workload_type == crate::captcha::WORKLOAD {
                let net = net.clone();
                let store = self.store.clone();
                let config = self.config.clone();
                tokio::spawn(async move {
                    if !crate::captcha::ensure(&config.captcha).await {
                        info!("captcha runtime not installed; not subscribing to captcha.solve");
                        return;
                    }
                    let runner_tx =
                        crate::captcha::spawn_captcha_runner(net.clone(), store, load.clone());
                    info!(workload_type = crate::captcha::WORKLOAD, "subscribing to job topic");
                    dispatch::run_worker_subscriber_with_load(
                        net,
                        crate::captcha::WORKLOAD.to_string(),
                        capabilities::tags_from_config(&config),
                        Some(runner_tx),
                        None,
                        Some(config.pricing.clone()),
                        Some(load),
                    );
                });
                continue;
            }
            // Video on a GPU box that has not installed the runner yet: install
            // it in the background (pull, or build from the public repo), then
            // subscribe. Every NVIDIA node serves video by default, like TTS
            // and music; `[video] gpu = false` / C0MPUTE_VIDEO_GPU=0 opts out.
            if (workload_type == crate::video::WORKLOAD_TXT2VID
                || workload_type == crate::video::WORKLOAD_IMG2VID)
                && crate::video::wants_gpu_install(&self.config.video)
            {
                let net = net.clone();
                let store = self.store.clone();
                let cache_root = cache_root.clone();
                let config = self.config.clone();
                tokio::spawn(async move {
                    if !crate::video::ensure_gpu(&config.video, &cache_root.join("video-setup")).await {
                        info!(%workload_type, "not subscribing: GPU video runner is not installed");
                        return;
                    }
                    let runner_tx = crate::video::spawn_video_runner(
                        net.clone(),
                        store,
                        cache_root,
                        workload_type.clone(),
                        crate::video::RUNNER_IMAGE.to_string(),
                        load.clone(),
                    );
                    info!(%workload_type, "subscribing to job topic (GPU video, installed at boot)");
                    dispatch::run_worker_subscriber_with_load(
                        net,
                        workload_type,
                        capabilities::tags_from_config(&config),
                        Some(runner_tx),
                        None,
                        Some(config.pricing.clone()),
                        Some(load),
                    );
                });
                continue;
            }
            // Video on a box with no usable GPU: CPU text-to-video (Wan 2.1
            // 1.3B on stable-diffusion.cpp) if the operator opted in. Same
            // shape as CPU images: provision in the background, subscribe
            // once it works, re-check RAM and load on every offer.
            if workload_type == crate::video::WORKLOAD_TXT2VID
                && crate::video::readiness(crate::video::RUNNER_IMAGE).is_some()
            {
                let net = net.clone();
                let store = self.store.clone();
                let cache_root = cache_root.clone();
                let config = self.config.clone();
                tokio::spawn(async move {
                    if !crate::video_cpu::ensure(&config.video).await {
                        info!(
                            "no GPU video and CPU video is not enabled; not subscribing to video.txt2vid \
                             (`c0mpute video setup --cpu` opts in)"
                        );
                        return;
                    }
                    let runner_tx = crate::video_cpu::spawn_cpu_video_runner(
                        net.clone(),
                        store,
                        cache_root,
                        load.clone(),
                    );
                    info!(
                        workload_type = crate::video::WORKLOAD_TXT2VID,
                        model = crate::video_cpu::MODEL_ID,
                        "subscribing to job topic (CPU video)"
                    );
                    let gate = config.video.clone();
                    let filter: dispatch::OfferFilter = std::sync::Arc::new(move |offer| {
                        // An e2e offer's prompt stays sealed: a stand-in lets
                        // the size checks run; the opened spec is checked again.
                        let spec = match crate::job_e2e::bid_spec(offer) {
                            Some(crate::job_e2e::BidSpec::Public(v)) => {
                                Some(crate::job_e2e::with_placeholders(v, &[("prompt", serde_json::json!("x"))]))
                            }
                            Some(crate::job_e2e::BidSpec::Full(v)) => Some(v.clone()),
                            None => None,
                        };
                        let fits = spec
                            .and_then(|spec| {
                                serde_json::from_value::<crate::video::VideoJobInline>(spec).ok()
                            })
                            .is_some_and(|job| {
                                crate::video_cpu::fits(&job, crate::video::WORKLOAD_TXT2VID).is_ok()
                            });
                        fits && crate::video_cpu::can_serve(&gate)
                    });
                    // The tag set is fixed at subscribe time and the box may
                    // have been busy then; the filter is the live gate.
                    let video_tags = crate::video_cpu::tags();
                    let video_tags: Vec<&str> = video_tags.iter().map(String::as_str).collect();
                    let tags =
                        with_workload_tags(capabilities::tags_from_config(&config), &video_tags);
                    dispatch::run_worker_subscriber_with_load(
                        net,
                        crate::video::WORKLOAD_TXT2VID.to_string(),
                        tags,
                        Some(runner_tx),
                        Some(filter),
                        Some(config.pricing.clone()),
                        Some(load),
                    );
                });
                continue;
            }
            info!(%workload_type, "subscribing to job topic");
            let runner_tx = match workload_type.as_str() {
                "ffmpeg.transcode" => {
                    let ffmpeg_bin = which_ffmpeg().unwrap_or_else(|| "ffmpeg".into());
                    Some(runner::spawn_transcode_runner(
                        net.clone(),
                        self.store.clone(),
                        cache_root.clone(),
                        ffmpeg_bin,
                        load.clone(),
                    ))
                }
                // tts.synthesize is handled above, after provisioning.
                "stt.transcribe" => Some(runner::spawn_stt_runner(
                    net.clone(),
                    self.store.clone(),
                    cache_root.clone(),
                    load.clone(),
                )),
                crate::workflow::WORKLOAD => Some(crate::workflow::spawn_workflow_runner(
                    net.clone(),
                    self.store.clone(),
                    load.clone(),
                )),
                crate::crawl::WORKLOAD => Some(crate::crawl::spawn_crawl_runner(
                    net.clone(),
                    self.store.clone(),
                    load.clone(),
                )),
                crate::video::WORKLOAD_TXT2VID | crate::video::WORKLOAD_IMG2VID => {
                    // The only container workload, so unlike the in-process
                    // runners it can be unservable on a box that configured
                    // the role: no GPU, no docker, or the image never pulled.
                    // Skip the subscription entirely in that case rather than
                    // bidding and failing.
                    if let Some(not_ready) = crate::video::readiness(crate::video::RUNNER_IMAGE) {
                        info!(
                            %workload_type,
                            reason = not_ready.reason(),
                            "not subscribing: this node cannot serve video"
                        );
                        continue;
                    }
                    Some(crate::video::spawn_video_runner(
                        net.clone(),
                        self.store.clone(),
                        cache_root.clone(),
                        workload_type.clone(),
                        crate::video::RUNNER_IMAGE.to_string(),
                        load.clone(),
                    ))
                }
                _ => None,
            };
            dispatch::run_worker_subscriber_with_load(
                net.clone(),
                workload_type,
                tags.clone(),
                runner_tx,
                None,
                Some(self.config.pricing.clone()),
                Some(load),
            );
        }

        // Hosting: `hosting` nodes hold copies; every gateway serves sites,
        // proxying from holders. Either role starts the service.
        let hosting = if self.config.roles.contains(&c0mpute_proto::Role::Hosting)
            || self.config.roles.contains(&c0mpute_proto::Role::Gateway)
        {
            match self.start_hosting().await {
                Ok(h) => Some(h),
                Err(e) => {
                    tracing::warn!(err = %e, "hosting: not started");
                    None
                }
            }
        } else {
            None
        };

        // Secure chat: mailbox nodes hold sealed messages for offline
        // recipients; any node (gateways included) receives direct messages
        // for this machine's own `c0mpute dm` user once it has a home record.
        let roles = &self.config.roles;
        let dm_mailbox = roles.contains(&c0mpute_proto::Role::Mailbox) || roles.contains(&c0mpute_proto::Role::Gateway);
        match crate::dm::Dm::start(
            self.libp2p.clone(),
            crate::dm::Options {
                serve_mailbox: dm_mailbox,
                paths: Some(crate::dm::Paths::under(&self.config.storage.root)),
                ..Default::default()
            },
        )
        .await
        {
            // Every node is reachable by DM at its own address (`c0mpute dm
            // send <node>`), read by its operator with `c0mpute dm read`.
            Ok(dm) if !self.config.private.enabled => {
                if let Some(dir) = crate::config::config_dir() {
                    crate::dm::serve_node_identity(dm, dir);
                }
            }
            Ok(_) => {}
            Err(e) => tracing::warn!(err = %e, "secure-chat: not started"),
        }

        // Agent swarms (DIP 0034): every node, whatever its roles.
        let swarm = crate::agent_swarm::start_for_node(self.libp2p.clone(), &self.config).await;

        // Ads: every node that runs hosting keeps the campaign index and
        // relays c0mpute/ads/v1 (gossipsub forwards only through subscribed
        // peers); only gateways answer ad requests.
        let gateway = self.config.roles.contains(&c0mpute_proto::Role::Gateway);
        let ads = match &hosting {
            Some(h) => match self.start_ads(h.clone(), gateway).await {
                Ok(a) => Some(a),
                Err(e) => {
                    tracing::warn!(err = %e, "ads: not started");
                    None
                }
            },
            None => None,
        };

        // Live streams: every `live-stream` node relays (verifies records,
        // holds and re-serves the segments it fetched); a gateway also serves
        // the playlists and segments over HTTP.
        let live = if self.config.roles.contains(&c0mpute_proto::Role::LiveStream) {
            match crate::live::LiveStream::start(
                self.libp2p.clone(),
                self.store.clone(),
                crate::live::Timing::default(),
            )
            .await
            {
                Ok(l) => {
                    // Chunks served to other nodes count toward relay pay.
                    l.attach_tap(&self.live_tap);
                    Some(l)
                }
                Err(e) => {
                    tracing::warn!(err = %e, "live-stream: not started");
                    None
                }
            }
        } else {
            None
        };

        // Apps: `apps` nodes run backends for the network; every gateway
        // routes to them (and serves their custom domains before sites).
        let apps = if self.config.roles.contains(&c0mpute_proto::Role::Apps)
            || self.config.roles.contains(&c0mpute_proto::Role::Gateway)
        {
            match self.start_apps(hosting.clone()).await {
                Ok(a) => {
                    if let Some(h) = &hosting {
                        h.set_host_hook(std::sync::Arc::new(a.clone()));
                    }
                    Some(a)
                }
                Err(e) => {
                    tracing::warn!(err = %e, "apps: not started");
                    None
                }
            }
        } else {
            None
        };

        // Every storage node lists its disk on d1sks with a signed heartbeat,
        // gateway or not, NAT or not (opt-outs in `Config::lists_on_d1sks`).
        crate::opendisk::spawn_listing(&self.config, self.libp2p.clone());

        if self.config.roles.contains(&c0mpute_proto::Role::Gateway) {
            crate::gateway_announce::spawn(&self.config);
            let bind: std::net::SocketAddr = self.config.gateway.bind.parse()?;
            let state = c0mpute_gateway::GatewayState {
                store: self.store.clone(),
                net: self.net.clone(),
            };
            let mut app = c0mpute_gateway::router(state);
            // x402: charge declared crawlers for hosted files and apps (off by default).
            let x402 = crate::x402::HostingGate::from_config(&self.config);
            if let Some(g) = &x402 {
                app = app.merge(crate::x402::sales_router(g.clone()));
            }
            if self.config.roles.contains(&c0mpute_proto::Role::Storage) {
                let mut s = self.storage_router();
                if let Some(g) = x402.as_ref().filter(|g| g.gate_storage) {
                    s = s.layer(axum::middleware::from_fn_with_state(g.clone(), crate::x402::gate));
                }
                app = app.merge(s);
            }
            if let Some(l) = &live {
                app = app.merge(l.router());
            }
            if let Some(a) = &ads {
                app = app.merge(a.router());
            }
            if let Some(a) = &apps {
                let mut r = a.router();
                // x402: apps are charged like hosted files (`gate_apps`,
                // on by default; `exclude_apps` is the per-app override).
                // `/apps/v1/` is the network's own API and stays open.
                if let Some(g) = &x402 {
                    r = r.layer(axum::middleware::from_fn_with_state(g.clone(), crate::x402::gate));
                }
                app = app.merge(r);
            }
            if let Some(s) = &swarm {
                app = app.merge(crate::agent_swarm::router(s.clone()));
            }
            // Scallion: the relay descriptors this node has heard and
            // verified (`c0mpute scallion relays`). A read-only listing.
            app = app.merge(crate::scallion_node::router(self.registry.clone()));
            // Seeding: what this node seeds (`c0mpute seeding list`). GET
            // only; no route adds a torrent.
            app = app.merge(crate::seeding_node::router());
            // Rented desktops: browsers reach them through this gateway
            // (WebSocket -> libp2p stream to the rent host).
            app = app.merge(crate::desktop::router(self.libp2p.clone()));
            // Browser sessions: the c0mpute.com/browse viewer's CDP bridge
            // (WebSocket -> libp2p stream to the rent host, DIP 0041).
            app = app.merge(crate::browse::router(self.libp2p.clone()));
            if let Some(h) = &hosting {
                let mut r = h.router();
                if let Some(g) = &x402 {
                    // Layers the custom-domain fallback too.
                    r = r.layer(axum::middleware::from_fn_with_state(g.clone(), crate::x402::gate));
                }
                // DIP-0036: refuse files a subscribed labeler flagged (off unless configured).
                // The same gate the hosting worker judges copies with, so
                // both read one cache of decisions.
                if let Some(m) = h.moderation() {
                    r = r.layer(axum::middleware::from_fn_with_state(m, crate::moderation::gate));
                }
                app = app.merge(r);
            }
            // ThreatCrush: one access-log line per request (off by default).
            if let Some(log) = crate::threatcrush::AccessLog::from_config(&self.config) {
                app = app.layer(axum::middleware::from_fn_with_state(log, crate::threatcrush::log));
            }
            tokio::spawn(async move {
                // A listener failure used to log one line and leave a
                // healthy-looking worker with no HTTP for days (the port still
                // held by the process being replaced, a stray instance). Keep
                // retrying so the gateway comes back as soon as the port is
                // free. The worker is not exited over it: a node sharing a
                // box with another gateway would otherwise take its own job
                // runners down every few minutes.
                let mut failures = 0u32;
                loop {
                    let started = std::time::Instant::now();
                    let result = c0mpute_gateway::serve_router(app.clone(), bind).await;
                    if started.elapsed() >= GATEWAY_HEALTHY_AFTER {
                        failures = 0;
                    }
                    let err = result.err().map(|e| format!("{e:#}")).unwrap_or_else(|| "server stopped".into());
                    let delay = gateway_retry_delay(failures);
                    if failures < GATEWAY_LOUD_AFTER {
                        tracing::warn!(%bind, err = %err, retry_secs = delay.as_secs(), "gateway listener failed; retrying");
                    } else {
                        tracing::error!(%bind, err = %err, retry_secs = delay.as_secs(), "gateway still cannot listen; this node serves no HTTP until the port is free");
                    }
                    tokio::time::sleep(delay).await;
                    failures = failures.saturating_add(1);
                }
            });
        }

        if c0mpute_update::auto_update_enabled(self.config.update_auto) {
            let feed = self
                .config
                .update_feed_url
                .clone()
                .unwrap_or_else(|| c0mpute_update::DEFAULT_RELEASE_FEED.to_string());
            let interval = std::time::Duration::from_secs(config::UPDATE_CHECK_INTERVAL_SECS);
            let current = env!("CARGO_PKG_VERSION").to_string();
            info!(
                interval_secs = interval.as_secs(),
                feed = %feed,
                "auto-upgrade poller starting"
            );
            // Never re-exec under a job we won: the poller drains (and the
            // dispatch loops stop bidding) until every receipt has gone out.
            c0mpute_update::set_busy_probe(crate::activity::running_jobs);
            tokio::spawn(c0mpute_update::poll_loop(current, feed, interval));
        }

        // Hold open until ctrl-c.
        tokio::signal::ctrl_c().await?;
        info!("ctrl-c received; shutting down");
        Ok(())
    }

    /// Start the apps service. It runs apps only with the `apps` role and a
    /// working docker; otherwise it only routes (a gateway).
    pub async fn start_apps(&self, hosting: Option<crate::hosting::Hosting>) -> Result<crate::apps::Apps> {
        let wants = self.config.roles.contains(&c0mpute_proto::Role::Apps) && !self.config.private.enabled;
        let hosts = wants && crate::apps::runtime::available().await;
        if wants && !hosts {
            tracing::warn!("apps: role set but docker is not answering; routing only");
        }
        let cfg = &self.config.apps;
        crate::apps::Apps::start(
            self.libp2p.clone(),
            self.store.clone(),
            crate::apps::Options {
                hosts,
                max_apps: cfg.max_apps,
                max_memory_mb: cfg.max_memory_mb,
                owners: cfg.owners.clone(),
                dir: Some(self.config.storage.root.join("apps")),
                // Apps deployed from this machine: this worker hands their
                // secrets to holders that lack them and keeps their images,
                // after the deploying CLI has exited.
                owner_dir: Some(crate::apps::deploy::owner_dir()),
                hosting,
                registry: Some(self.registry.clone()),
                // From the config this node was started with, not the
                // default path (a node run with --config elsewhere).
                egress_guard: Some(cfg.egress_guard),
                require_egress_guard: Some(cfg.require_egress_guard),
                max_disk_mb: Some(cfg.max_disk_mb),
                isolation: Some(cfg.isolation.clone()),
                vm_runtime: Some(cfg.vm_runtime.clone()),
                ..Default::default()
            },
        )
        .await
    }

    /// Start the hosting service: gossip, replica map, self-healing copies.
    pub async fn start_hosting(&self) -> Result<crate::hosting::Hosting> {
        let hosts = self.config.roles.contains(&c0mpute_proto::Role::Hosting);
        let dir = self.config.storage.root.join("hosting");
        let catalog_path = Some(dir.join("catalog.json"));
        let cfg = &self.config.hosting;
        // Receipts are signed with this machine's publisher key: the key that
        // owns (and pays for) the sites published from here.
        let challenge = crate::hosting::ChallengeScope::parse(&cfg.challenge);
        let challenger = if challenge == crate::hosting::ChallengeScope::Off || self.config.private.enabled {
            None
        } else {
            crate::hosting::publisher_keypair().ok()
        };
        let hosting = crate::hosting::Hosting::start(
            self.libp2p.clone(),
            self.store.clone(),
            crate::hosting::Options {
                hosts,
                max_bytes: cfg.max_bytes,
                require_proofs: cfg.require_proofs,
                catalog_path,
                // Only identities that exist: never create a key here.
                extra_challengers: if challenger.is_some() {
                    cfg.extra_challengers
                        .iter()
                        .filter_map(|d| match c0mpute_net::identity::existing_keypair(d) {
                            Some(k) => Some(k),
                            None => {
                                tracing::warn!(dir = %d.display(), "hosting: no identity in [hosting] extra_challengers dir; skipped");
                                None
                            }
                        })
                        .collect()
                } else {
                    Vec::new()
                },
                challenger,
                challenge,
                challenge_every: std::time::Duration::from_secs(cfg.challenge_every_secs.max(30)),
                price: Some(cfg.price_micros()),
                payout: cfg.payee(),
                receipts_path: Some(dir.join("receipts.jsonl")),
                // DIP-0036: `[moderation]` is this operator's policy for the
                // files its gateway serves and, with the hosting role, for
                // the copies it holds. Off unless labelers are configured.
                moderation: crate::moderation::Gate::from_config(&self.config),
                // The gateway listens only after this returns: never make it
                // wait for the held-sites check (an hour on a big disk).
                restore_in_background: true,
                // Chunks of sites this node does not hold are swept
                // (c0mpute#760); `[hosting] sweep = false` turns it off.
                sweep: (hosts && cfg.sweep).then(crate::hosting::upkeep::Sweep::default),
                ..Default::default()
            },
        )
        .await?;
        // Private mode: pushes only from this machine's own key.
        let only = if self.config.private.enabled {
            crate::hosting::publisher_keypair()
                .ok()
                .and_then(|k| crate::hosting::site::owner_hex(&k))
                .or(Some(String::new()))
        } else {
            None
        };
        crate::hosting::git::set_push_policy(cfg.git_pushes, only);
        let issuer = std::env::var("C0MPUTE_SEALED_INGEST_ISSUER")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| cfg.sealed_ingest_issuer.clone());
        if !issuer.trim().is_empty() && !self.config.private.enabled
            && !crate::hosting::sealed_ingest::configure(&issuer, dir.join("sealed-ingest"))
        {
            tracing::warn!("hosting: sealed_ingest_issuer is not a hex ed25519 key; app uploads stay off");
        }
        self.spawn_settlement(hosting.clone(), dir);
        Ok(hosting)
    }

    /// Settle with the preferred holders of the sites this machine pays for,
    /// once per `hosting.settle_every_secs`. With `[payments]` off (the
    /// default) it only logs what it would pay; nothing moves.
    fn spawn_settlement(&self, hosting: crate::hosting::Hosting, dir: std::path::PathBuf) {
        if hosting.challenger_key().is_none() {
            return;
        }
        let every = self.config.hosting.settle_every_secs.max(60);
        let payments = self.config.payments.clone();
        let rail = match crate::payments::rail_from_config(&payments) {
            Ok(r) => r,
            Err(e) => {
                tracing::warn!(err = %e, "payments: misconfigured, hosting settlement stays dry-run");
                None
            }
        };
        let ledger = std::sync::Arc::new(crate::payments::Ledger::open(dir.join("ledger.json")));
        let cursor_path = dir.join("settled-until");
        tokio::spawn(async move {
            use crate::hosting::settle;
            /// Most windows settled per wake (catching up after downtime).
            const MAX_WINDOWS: usize = 32;
            let save = |until: u64| crate::config::write_atomic(&cursor_path, until.to_string().as_bytes());
            loop {
                // Windows are fixed periods of `every` (see settle::windows),
                // so waking more often than that only shortens the wait
                // between a period ending and its settlement.
                tokio::time::sleep(std::time::Duration::from_secs(every.min(15 * 60))).await;
                let now = crate::payments::now_secs();
                let cursor = std::fs::read_to_string(&cursor_path)
                    .ok()
                    .and_then(|s| s.trim().parse::<u64>().ok());
                let start = settle::window_start(cursor, now, every);
                if cursor != Some(start) {
                    // First run (or a cursor from the future): the starting
                    // point has to be on disk before anything is settled
                    // from it, or the next wake would compute another one.
                    if let Err(e) = save(start) {
                        tracing::error!(err = %e, file = %cursor_path.display(), "hosting settlement: cannot write the cursor; nothing settled this round");
                        continue;
                    }
                }
                let mut budget = payments.round_cap();
                for (from, to) in settle::windows(start, now, every, MAX_WINDOWS) {
                    match &rail {
                        Some(rail) => {
                            let (dues, outcomes) = hosting.settle_round(rail.as_ref(), &ledger, from, to, budget).await;
                            for (t, o) in &outcomes {
                                tracing::info!(key = %t.key, amount = %crate::payments::format_usd(t.amount), wallet = %t.payee.wallet, outcome = ?o, "hosting settlement");
                                if matches!(o, crate::payments::Outcome::Paid(_)) {
                                    budget = budget.saturating_sub(t.amount);
                                }
                            }
                            tracing::debug!(dues = dues.len(), from, to, "hosting settlement round");
                            if ledger.usable().is_err() || ledger.stalled() {
                                // The ledger could not vouch for this window:
                                // leave the cursor, the same window (same
                                // keys) is settled again once it can.
                                tracing::error!(from, to, "hosting settlement: payments ledger unusable; window not settled, will retry");
                                break;
                            }
                        }
                        None => {
                            for d in hosting.dues(from, to).await.into_iter().filter(|d| d.amount > 0) {
                                tracing::info!(
                                    site = %d.site_id,
                                    holder = %d.holder,
                                    amount = %crate::payments::format_usd(d.amount),
                                    passed = d.passed,
                                    challenged = d.challenged,
                                    "hosting settlement (dry run: [payments] is off, nothing paid)"
                                );
                            }
                        }
                    }
                    // Move on past this window. Its keys are in the ledger,
                    // so a crash before this line pays nothing twice: the
                    // retry builds the same window and the same keys. A
                    // transfer the rail refused is logged above and not
                    // retried (an underpayment, never a double one).
                    if let Err(e) = save(to) {
                        tracing::error!(err = %e, file = %cursor_path.display(), "hosting settlement: cannot write the cursor; stopping this round");
                        break;
                    }
                }
            }
        });
    }

    /// Start the ads service on a gateway: campaign index, VAST/VMAP, and
    /// podcast ad insertion when ffmpeg is here.
    pub async fn start_ads(&self, hosting: crate::hosting::Hosting, gateway: bool) -> Result<crate::ads::Ads> {
        let identity_dir = config::config_dir().unwrap_or_else(|| std::path::PathBuf::from("."));
        let signer = c0mpute_net::identity::load_or_create(&identity_dir).ok();
        let cfg = &self.config.ads;
        let serve = gateway && cfg.serve;
        let (ffmpeg, ffprobe) = if serve && cfg.podcast_insertion {
            (crate::ads::stitch::find_tool("ffmpeg"), crate::ads::stitch::find_tool("ffprobe"))
        } else {
            (None, None)
        };
        let ads = crate::ads::Ads::start(
            self.libp2p.clone(),
            hosting,
            crate::ads::Options {
                signer,
                data_dir: Some(self.config.storage.root.join("ads")),
                serve,
                ffmpeg,
                ffprobe,
                public_origin: crate::opendisk::public_origin(&self.config),
                payout: cfg.payout.clone(),
                min_claim_micros: crate::ads::campaign::parse_usd_micros(&cfg.min_claim_usd)
                    .unwrap_or(crate::ads::billing::DEFAULT_MIN_CLAIM_MICROS),
                ..Default::default()
            },
        )
        .await?;
        if serve {
            // Without ffmpeg the hook still answers ?ads=1, with the clean
            // episode and an x-c0mpute-ads header saying why.
            ads.install_podcast_hook();
        }
        info!(
            serve,
            podcast_insertion = ads.can_stitch(),
            "ads: campaign index (gateways serve /ads/v1)"
        );
        Ok(ads)
    }

    /// The storage API (CIP-002) and this node's OpenDisk descriptor, served
    /// by the gateway on every node with the `storage` role.
    ///
    /// Reads are open: a blake3 hash is the capability, and private-tier
    /// objects are ciphertext. Writes must be signed by this node's own
    /// identity or a key the operator listed in `storage.trusted_writers`,
    /// so a stranger cannot fill the disk.
    fn storage_router(&self) -> axum::Router {
        use axum::routing::get;
        use c0mpute_gateway::auth::SignedEnvelope;
        use c0mpute_gateway::storage_api::{self, Limits, StorageApiState};

        let peer = self.libp2p.peer_id();
        let key_hex = c0mpute_net::identity::ed25519_public_hex(&peer);
        let mut writers: Vec<&str> = self
            .config
            .storage
            .trusted_writers
            .iter()
            .map(String::as_str)
            .collect();
        if let Some(own) = key_hex.as_deref() {
            writers.push(own);
        }
        let (auth, rejected) = SignedEnvelope::from_hex_keys(writers);
        for bad in rejected {
            tracing::warn!(key = %bad, "storage: ignoring trusted_writers entry that is not an ed25519 key");
        }
        let limits = Limits {
            disk_budget_bytes: self.config.storage.cap_bytes,
            auto_cap: Some(self.config.hosting.max_bytes),
            ..Limits::default()
        };
        let state = StorageApiState::new(
            c0mpute_store::Storage::new(self.store.clone()),
            Arc::new(auth),
            limits,
        );
        let budget = state.budget.clone();
        crate::opendisk::note_storage_cap(&self.config.storage, budget.limit(), budget.used());
        let mut app = storage_api::router(state);
        info!("storage API on the gateway: /storage/v1 (signed writes)");

        if self.config.storage.opendisk {
            let config = self.config.clone();
            let peer_id = peer.to_string();
            let origin = crate::opendisk::public_origin(&config);
            app = app.route(
                crate::opendisk::WELL_KNOWN_PATH,
                get(move || {
                    let config = config.clone();
                    let peer_id = peer_id.clone();
                    let key_hex = key_hex.clone();
                    let origin = origin.clone();
                    let budget = budget.clone();
                    async move {
                        let cap = crate::opendisk::capacity(&config.storage, budget.used());
                        let doc = crate::opendisk::descriptor(
                            &config,
                            &peer_id,
                            key_hex.as_deref(),
                            origin.as_deref(),
                            cap,
                        );
                        (
                            [(axum::http::header::CACHE_CONTROL, "public, max-age=300")],
                            axum::Json(doc),
                        )
                    }
                }),
            );
        }
        app
    }
}

/// The ffmpeg on PATH, if any. A node with one serves transcodes by default.
pub fn which_ffmpeg() -> Option<std::path::PathBuf> {
    use std::env;
    let path = env::var_os("PATH")?;
    for dir in env::split_paths(&path) {
        let p = dir.join("ffmpeg");
        if p.is_file() {
            return Some(p);
        }
    }
    None
}

/// Serves chunk fetches from a [`ChunkStore`].
pub struct StoreSource(pub ChunkStore);

#[async_trait::async_trait]
impl ChunkSource for StoreSource {
    async fn read_chunk(&self, hash: &Hash) -> Result<Vec<u8>> {
        match self.0.get(hash).await {
            Ok(bytes) => Ok(bytes),
            // A job result held in memory because the disk is at its floor.
            Err(_) if crate::pieces::pushed_chunk(hash).is_some() => {
                crate::pieces::pushed_chunk(hash).ok_or_else(|| anyhow::anyhow!("chunk expired"))
            }
            // A site being published is served straight from its files.
            Err(e) => crate::hosting::seed::read_async(hash).await.ok_or(e),
        }
    }
}

/// [`StoreSource`] that reports every chunk it serves to the live-stream
/// meter. Only chunks other peers fetch over libp2p pass through here.
pub struct MeteredSource {
    pub inner: StoreSource,
    pub tap: Arc<crate::live::meter::Tap>,
}

#[async_trait::async_trait]
impl ChunkSource for MeteredSource {
    async fn read_chunk(&self, hash: &Hash) -> Result<Vec<u8>> {
        let bytes = self.inner.read_chunk(hash).await?;
        self.tap.served(hash, bytes.len());
        Ok(bytes)
    }
}

/// `tags` plus a workload's own role and model tags. Diffusion, music and
/// CPU video advertise those only while the box is idle right now, so a
/// subscriber that copied the live tag set while busy (a worker restarting
/// into an update mid-render, every few minutes on release days) refused
/// every offer as "missing capabilities" until its next restart: dev2's image
/// worker did for 50 minutes on 2026-11-09. The capability check is about
/// what the node can do; the subscriber's filter is the live gate.
pub(crate) fn with_workload_tags(mut tags: Vec<String>, workload: &[&str]) -> Vec<String> {
    for tag in workload {
        if !tags.iter().any(|t| t == tag) {
            tags.push((*tag).to_string());
        }
    }
    tags
}

/// A listener that served this long was healthy: a later failure starts the
/// retry count over.
const GATEWAY_HEALTHY_AFTER: std::time::Duration = std::time::Duration::from_secs(60);

/// After this many failures in a row the retry log line becomes an error.
const GATEWAY_LOUD_AFTER: u32 = 6;

/// How long to wait before listener attempt `failures + 1`: 1, 2, 4, 8, 16,
/// 32 s, then every 60 s for as long as it takes.
fn gateway_retry_delay(failures: u32) -> std::time::Duration {
    std::time::Duration::from_secs((1u64 << failures.min(6)).min(60))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gateway_listener_retries_with_backoff_and_never_gives_up() {
        let delays: Vec<u64> = (0..8).map(|n| gateway_retry_delay(n).as_secs()).collect();
        assert_eq!(delays, vec![1, 2, 4, 8, 16, 32, 60, 60]);
        assert_eq!(gateway_retry_delay(u32::MAX).as_secs(), 60);
    }

    #[test]
    fn workload_tags_are_added_once() {
        let tags = with_workload_tags(
            vec!["c0mpute:cpu".into(), crate::diffusion::ROLE_TAG.into()],
            &[crate::diffusion::ROLE_TAG, crate::diffusion::MODEL_TAG],
        );
        assert_eq!(
            tags,
            vec![
                "c0mpute:cpu".to_string(),
                crate::diffusion::ROLE_TAG.to_string(),
                crate::diffusion::MODEL_TAG.to_string(),
            ]
        );
    }


}
