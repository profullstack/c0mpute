//! On-disk node configuration.

use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use c0mpute_proto::Role;
use directories::ProjectDirs;
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Config {
    // Each section defaults, so a partial config.toml that sets only what the
    // operator cares about (e.g. just `[storage] root`) loads cleanly instead
    // of erroring on the sections they left out.
    #[serde(default)]
    pub api: ApiConfig,
    #[serde(default)]
    pub storage: StorageConfig,
    #[serde(default)]
    pub gateway: GatewayConfig,
    /// Base roles. Absent from a config file means the built-in defaults
    /// ([`default_roles`]), not none: before 0.3.95 a config.toml written
    /// only to set e.g. `[hosting] max_bytes` silently dropped gateway and
    /// verifier.
    #[serde(default = "default_roles")]
    pub roles: Vec<Role>,
    /// Run `roles` (or `--roles`) and nothing else: no default role joins,
    /// not GPU speech on an NVIDIA card nor storage, hosting or live relay.
    /// For a machine whose GPU already holds a model that must stay loaded.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub roles_only: bool,
    #[serde(default = "default_update_channel")]
    pub update_channel: String,
    #[serde(default = "default_auto_update")]
    pub update_auto: bool,
    /// Retained for compatibility with existing config files. Update checks
    /// use a fixed 60-second cadence.
    #[serde(default = "default_update_interval_secs")]
    pub update_interval_secs: u64,
    /// Override the release-feed URL.
    #[serde(default)]
    pub update_feed_url: Option<String>,
    /// The operator's listing: dynamic or fixed price per job, with a floor.
    #[serde(default)]
    pub pricing: crate::pricing::PricingConfig,
    /// Private mode: serve only your own buyers, stay off the public list.
    #[serde(default)]
    pub private: crate::private::PrivateConfig,
    /// CPU speech (TTS) provisioning. Every node serves text-to-speech by
    /// default; this is where an operator turns that off.
    #[serde(default)]
    pub speech: SpeechConfig,
    /// CPU image generation (`diffusion.txt2img`) provisioning and gates.
    #[serde(default)]
    pub diffusion: DiffusionConfig,
    /// Music generation (`music.txt2music`, ACE-Step 1.5) provisioning and gates.
    #[serde(default)]
    pub music: MusicConfig,
    /// Video generation. The GPU path needs nothing here; this is the CPU
    /// path (Wan 2.1 1.3B through stable-diffusion.cpp, opt-in).
    #[serde(default)]
    pub video: VideoConfig,
    /// Static-site hosting: how much this node holds for the network.
    #[serde(default)]
    pub hosting: HostingConfig,
    /// Live streams: relay them (and earn per GB served). On by default.
    #[serde(default)]
    pub live: LiveConfig,
    /// CPU text embeddings (`embed.text`) provisioning.
    #[serde(default)]
    pub embed: EmbedConfig,
    /// The model host (`models.encode` / `models.score` / `models.load`, DIP 0058):
    /// its RAM cap, weights cache, gateways and gates.
    #[serde(default)]
    pub models: crate::model_host::ModelsConfig,
    /// Captcha solving (`captcha.solve`, ddddocr) provisioning.
    #[serde(default)]
    pub captcha: CaptchaConfig,
    /// The house LLM runtime (`infernet.inference`): a prebuilt llama.cpp
    /// `llama-server` plus a small Qwen GGUF, for nodes without their own
    /// Ollama or llama-server.
    #[serde(default)]
    pub inference: InferenceConfig,
    /// Ads: gateways serve VAST/VMAP and podcast ad insertion from the
    /// gossiped campaign index.
    #[serde(default)]
    pub ads: AdsConfig,
    /// Game server rentals (`gameserver` role, opt-in).
    #[serde(default)]
    pub gameserver: GameserverConfig,
    /// Apps (`apps` role, opt-in): how many backends this node runs for the
    /// network and how much memory they may take together.
    #[serde(default)]
    pub apps: AppsConfig,
    /// `container.run` (`containers` role, opt-in; DIP 0033): builds and
    /// container jobs for trusted buyers, and the builders this machine
    /// sends `c0mpute build` / `c0mpute run` to.
    #[serde(default)]
    pub containers: crate::container_run::ContainersConfig,
    /// Rent-a-shell / rent-a-desktop (`rent` role, opt-in; DIP 0038): boxes
    /// c0mpute.com sells by the day, run here behind the egress guard.
    #[serde(default)]
    pub rent: crate::rent::RentConfig,
    /// Exec on the network (`exec` role, opt-in; DIP 0040): one shell command
    /// per job, c0mpute.com sells it per execution, run here in a sandbox.
    #[serde(default)]
    pub exec: crate::exec::ExecConfig,
    /// dbml on the network (`dbml` role, on by default; DIP 0046): schema
    /// validate/review/convert calls c0mpute.com sells per call.
    #[serde(default)]
    pub dbml: crate::dbml::DbmlConfig,
    /// TURN/STUN relay for calls (`rtc-relay` role, opt-in; DIP 0053).
    #[serde(default)]
    pub rtc_relay: crate::rtc_relay::RtcRelayConfig,
    /// Money movement (hosting settlement; ads billing later). Off unless
    /// `enabled = true` and the rail's key is in the environment.
    #[serde(default)]
    pub payments: crate::payments::PaymentsConfig,
    /// Donate idle compute to CrowdGPT (`crowdgpt` plugin). Off by default;
    /// earns nothing; stops the moment paid work arrives.
    #[serde(default)]
    pub crowdgpt: crate::crowdgpt::CrowdgptConfig,
    /// Mine crypto on idle GPU/CPU to the house pool, settled through the
    /// earnings ledger minus the 5% house fee (`mine` plugin). Off by default;
    /// idle-only; preempted by paid work.
    #[serde(default)]
    pub mine: crate::mine::MineConfig,
    /// Serve authorized offline password-recovery / hash-audit jobs (`crack`
    /// plugin). Off by default; every job carries a signed authorization
    /// assertion and runs with no network.
    #[serde(default)]
    pub crack: crate::crack::CrackConfig,
    /// Serve authorized reverse-engineering jobs with rea-agents (`rea`
    /// plugin). Off by default; every job carries a signed authorization
    /// assertion; the model is this node's own inference.
    #[serde(default)]
    pub rea: crate::rea::ReaConfig,
    /// Charge AI training crawlers for hosted files over x402, settled by
    /// CoinPay to the operator's wallet (`x402` plugin). Off by default.
    #[serde(default)]
    pub x402: crate::x402::X402Config,
    /// DIP-0036 operator policy: refuse (or warn on) hosted files a chosen
    /// labeler flagged, at the gateway, and with the hosting role refuse to
    /// hold copies of sites that have such a file (`refuse_replicas = false`
    /// keeps it to the gateway). Off by default (no labelers).
    #[serde(default)]
    pub moderation: crate::moderation::ModerationConfig,
    /// Write the gateway access log ThreatCrush tails (`threatcrush`
    /// plugin). Off by default.
    #[serde(default)]
    pub threatcrush: crate::threatcrush::ThreatcrushConfig,
    /// Adult (18+) jobs: every worker serves them (there is no per-node
    /// switch; jobs are end-to-end encrypted); gateways accept them only with
    /// `[adult] buyer`. The child-safety guard in `content_policy` always runs.
    #[serde(default)]
    pub adult: AdultConfig,
    /// Agent swarms (DIP 0034): on by default on every node. Joins the
    /// public lobby, syncs swarm logs, works paid tasks with the local model
    /// and pays bounties this node owes.
    #[serde(default)]
    pub swarm: crate::agent_swarm::SwarmConfig,
    /// Blender renders (`render` role): whether Blender runs inside a
    /// bubblewrap sandbox (`sandbox = "auto" | "off" | "require"`).
    #[serde(default)]
    pub render: crate::render::RenderConfig,
    /// Workspaces: file CRUD and commands from the linked account, run only
    /// inside a devvm or Kata VM on this node (`[workspace]`, docs/workspaces.md).
    #[serde(default)]
    pub workspace: crate::workspace::WorkspaceConfig,
    /// Text fine-tunes (`c0mpute infernet text serve`): the base models this
    /// node downloads and runs for buyers, and the free disk it keeps.
    #[serde(default)]
    pub text: crate::text::TextConfig,
    /// Scallion relay participation: which relay roles this node advertises.
    /// Guard and middle are on by default on every worker; exit is off
    /// until the operator opts in. Carrying circuits (`carry`) is a separate,
    /// experimental opt-in, off by default.
    #[serde(default)]
    pub scallion: crate::scallion_node::ScallionConfig,
    /// Seeding: seed the torrents c0mpute publishes (a signed list the node
    /// verifies), within a disk cap and an upload cap. Off until the
    /// operator opts in.
    #[serde(default)]
    pub seeding: crate::seeding_node::SeedingConfig,
    /// How much of this machine's disk the network may use, all together
    /// (`c0mpute disk share 500GiB`). Unset: storage, hosting and seeding
    /// each follow their own setting or the disk.
    #[serde(default, skip_serializing_if = "DiskConfig::is_unset")]
    pub disk: DiskConfig,
    /// Auto Earn: the two-sided compute broker (import, export, cross-market
    /// resale; docs/auto-earn.md). Off by default: a config without the
    /// section lists nothing and buys nothing.
    #[serde(default)]
    pub auto_earn: c0mpute_auto_earn::config::AutoEarnConfig,
    /// Jobs at once per role, overriding what the node's resource budget
    /// derives (`crate::budget`): `[capacity] diffusion = 2`, `tts = 8`.
    /// Keys: transcode, tts, stt, workflow, crawl, screenshot, video, diffusion, music,
    /// ocr, gameserver, embed, captcha, render, containers, webhook.
    /// `C0MPUTE_<ROLE>_CONCURRENCY` wins over it; 0 = derive. Inference has
    /// its own (`[inference] concurrency`, `C0MPUTE_INFERENCE_CONCURRENCY`).
    #[serde(default)]
    pub capacity: std::collections::BTreeMap<String, usize>,
}

/// Adult mode on the buyer side. Workers advertise `c0mpute:adult` for
/// guarded image/video jobs; adult page fetches need the separate
/// `c0mpute:crawl:adult` opt-in below. A gateway accepts adult requests only with `buyer = true` (or
/// `C0MPUTE_ADULT_BUYER=1`) and awards them only to workers advertising that
/// tag, i.e. workers new enough to run the child-safety guard. Adult jobs are
/// text-only and always pass that guard.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct AdultConfig {
    #[serde(default)]
    pub buyer: bool,
    /// Accept 18+ crawl.fetch and crawl.screenshot jobs. Off unless the
    /// operator explicitly opts in.
    #[serde(default)]
    pub crawl: bool,
}

impl AdultConfig {
    /// This gateway accepts adult requests: the config and
    /// `C0MPUTE_ADULT_BUYER` agree.
    pub fn buyer_enabled(&self) -> bool {
        env_switch("C0MPUTE_ADULT_BUYER", self.buyer)
    }
}

/// Ads on a gateway (`ads-manager`, `ctv-ads`, `podcast-ads`). Every gateway
/// keeps the campaign index; `serve = false` stops it answering ad requests
/// (VAST stays empty, podcast episodes are always served clean).
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct AdsConfig {
    #[serde(default = "default_true")]
    pub serve: bool,
    /// Splice ads into opted-in podcast episodes (needs ffmpeg + ffprobe).
    #[serde(default = "default_true")]
    pub podcast_insertion: bool,
    /// Gateway: where this gateway is paid for ads it serves on billed
    /// campaigns, `<COIN>:<address>` (e.g. "SOL:9xQe..."). Without it the
    /// gateway serves and signs receipts but never claims payment.
    #[serde(default)]
    pub payout: Option<String>,
    /// Gateway: smallest claim worth making, USD.
    #[serde(default = "default_min_claim_usd")]
    pub min_claim_usd: String,
    /// Advertiser: let `c0mpute ads settle --pay` send real money through
    /// the node's payment rail (also needs `[payments] enabled = true`). Off
    /// by default: settle only reports what it would pay.
    #[serde(default)]
    pub payouts: bool,
    /// Advertiser: where the 5% network fee is sent, `<COIN>:<address>`.
    /// Without it the fee is recorded as owed and not sent.
    #[serde(default)]
    pub fee_payout: Option<String>,
}

fn default_min_claim_usd() -> String {
    "1.00".into()
}

impl Default for AdsConfig {
    fn default() -> Self {
        Self {
            serve: true,
            podcast_insertion: true,
            payout: None,
            min_claim_usd: default_min_claim_usd(),
            payouts: false,
            fee_payout: None,
        }
    }
}

/// Game server rentals (`gameserver` role). Opt-in: a rented server holds a
/// port and RAM for hours. Players connect to `public_host:<port>`, so the
/// operator must open `port_min..=port_max` (TCP and UDP) in the firewall.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct GameserverConfig {
    /// Address players use (a public IP or DNS name). Default: the gateway's
    /// announce host, else `C0MPUTE_P2P_EXTERNAL`. No public address, no role.
    pub public_host: Option<String>,
    pub port_min: u16,
    pub port_max: u16,
    /// Servers running at once.
    pub max_servers: u32,
    /// RAM all rented servers may reserve together; 0 = half the box.
    pub max_total_ram_gb: u32,
    /// Longest reservation this node takes (capped at 72).
    pub max_hours: u32,
    /// Lowest price per GB of RAM per hour; offers capped below it are skipped.
    pub min_usd_per_gb_hour: f64,
    pub games: Vec<crate::gameserver::Game>,
}

/// `[apps]`: limits for the apps this node runs (`apps` role).
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct AppsConfig {
    /// Maximum held apps (primary or standby). Zero leaves the count uncapped.
    pub max_apps: usize,
    /// Aggregate MiB ceiling. Zero sizes from host memory and current availability.
    pub max_memory_mb: u32,
    /// Run only apps signed by these owner keys (hex ed25519, as `c0mpute
    /// apps status` shows them). Empty = anyone's apps.
    pub owners: Vec<String>,
    /// Keep app containers off private, loopback, link-local (metadata) and
    /// CGNAT addresses and off this host, with the iptables guard
    /// `container.run` uses (needs root; without it apps stay on docker's
    /// default bridge and the node says so at start).
    pub egress_guard: bool,
    /// Refuse unguarded container network access by default. Operators must
    /// explicitly accept LAN/host/metadata exposure to opt out, and should
    /// then restrict owners to trusted identities.
    pub require_egress_guard: bool,
    /// How apps are kept apart from this host: "auto" (default) runs each
    /// app in its own KVM virtual machine when docker has a VM runtime (Kata
    /// Containers) and as a plain container otherwise; "vm" runs apps only in
    /// a VM (none without a VM runtime); "container" never uses one.
    pub isolation: String,
    /// The docker runtime to use for "vm"/"auto" (its name in daemon.json);
    /// blank = the first Kata runtime docker has.
    pub vm_runtime: String,
    /// Most disk one app may use, MiB: its state volume plus what it writes
    /// inside its container. Zero (the default) leaves only the host reserve.
    pub max_disk_mb: u64,
    /// What this node charges for the apps it runs, USD (blank = the house
    /// default): per CPU-hour ("0.01"), per GiB-hour of RAM ("0.002"), per
    /// GiB-month of disk ("0.004") and per GiB sent out ("0.01"). Metered
    /// hourly and shown to owners on every gateway (`/apps/v1/usage`).
    pub price_cpu_hour: String,
    pub price_ram_gib_hour: String,
    pub price_disk_gib_month: String,
    pub price_egress_gib: String,
}

impl Default for AppsConfig {
    fn default() -> Self {
        Self {
            max_apps: 0,
            max_memory_mb: 0,
            owners: Vec::new(),
            egress_guard: true,
            require_egress_guard: true,
            isolation: "auto".into(),
            vm_runtime: String::new(),
            max_disk_mb: crate::apps::DEFAULT_MAX_DISK_MB,
            price_cpu_hour: String::new(),
            price_ram_gib_hour: String::new(),
            price_disk_gib_month: String::new(),
            price_egress_gib: String::new(),
        }
    }
}

impl Default for GameserverConfig {
    fn default() -> Self {
        Self {
            public_host: None,
            port_min: 27500,
            port_max: 27599,
            max_servers: 2,
            max_total_ram_gb: 0,
            max_hours: 24,
            min_usd_per_gb_hour: 0.0,
            games: crate::gameserver::Game::ALL.to_vec(),
        }
    }
}

/// Static-site hosting (`hosting` role). A hosting node holds copies of
/// sites so the network keeps three of each; every gateway serves them.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct HostingConfig {
    /// Hold sites for the network. On by default on every node, whatever
    /// `roles` lists; `false` (or `C0MPUTE_HOSTING=0`, or `worker start
    /// --no-hosting`) is the opt-out.
    #[serde(default = "default_true")]
    pub enabled: bool,
    /// Most bytes of other people's sites this node will hold. `0` (the
    /// default) follows the disk: all of the space that is not the
    /// 20 GiB reserve and not used by anything else (see
    /// `hosting::auto_budget`), or `[disk] share_bytes` when set. A node holding more than
    /// a value set here gives copies back until it is under it.
    #[serde(default = "default_hosting_max_bytes")]
    pub max_bytes: u64,
    /// Delete the chunks of sites this node does not hold, once the network
    /// has its copies of them elsewhere (leftovers of copies that never
    /// finished or were let go of across a restart). On by default; see
    /// `hosting::upkeep`.
    #[serde(default = "default_true")]
    pub sweep: bool,
    /// Count another node's copy of a site only after it has answered a
    /// storage challenge, and rely on it before giving a copy up only once
    /// it has answered several over hours. Off by default: an announcement
    /// counts, as before 0.3.65 (`C0MPUTE_HOSTING_REQUIRE_PROOFS=1` also
    /// turns it on).
    #[serde(default)]
    pub require_proofs: bool,
    /// What this node asks to be a preferred (paid) host, USD per GiB-month.
    /// Published in the OpenDisk descriptor and in hosting gossip; a site
    /// offering less does not count this node as preferred.
    #[serde(default = "default_hosting_price")]
    pub price_usd_per_gib_month: f64,
    /// Where marketplace payments for holding sites go (a wallet address on
    /// `payout_coin`'s chain). Without it this node can still be preferred,
    /// but nobody can pay it.
    #[serde(default)]
    pub payout_wallet: Option<String>,
    #[serde(default = "crate::payments::default_coin")]
    pub payout_coin: String,
    /// Which sites this node challenges for proof of storage: `own` (sites
    /// its publisher key owns or pays for), `all` (also a sample of everyone
    /// else's, as a gateway might), or `off`.
    #[serde(default = "default_challenge")]
    pub challenge: String,
    /// Seconds between challenge rounds.
    #[serde(default = "default_challenge_every")]
    pub challenge_every_secs: u64,
    /// Identity directories (holding `identity.key`, like `<data_dir>/buyer`)
    /// of other owners on this machine whose sites this node challenges too:
    /// a site published with another HOME is otherwise never challenged, so
    /// its holders are never owed anything.
    #[serde(default)]
    pub extra_challengers: Vec<std::path::PathBuf>,
    /// Seconds between settlement rounds (paying preferred holders of the
    /// sites this node pays for). Payments only move when `[payments]` is on.
    #[serde(default = "default_settle_every")]
    pub settle_every_secs: u64,
    /// Accept `git push` over HTTP on this gateway (`POST /git/v1/repos/...`,
    /// owner-signed, within `max_bytes`). Reads and clones are always served.
    #[serde(default = "default_git_pushes")]
    pub git_pushes: bool,
    /// Take sealed (private-storage) objects that apps upload for c0mpute.com
    /// accounts (`/storage/v1/sealed/...`, see `docs/private-storage.md`).
    /// The value is the hex ed25519 public key that signs upload tickets
    /// (c0mpute.com's); empty (the default) leaves it off.
    /// `C0MPUTE_SEALED_INGEST_ISSUER` overrides it.
    #[serde(default)]
    pub sealed_ingest_issuer: String,
}

fn default_git_pushes() -> bool {
    true
}

impl Default for HostingConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            max_bytes: default_hosting_max_bytes(),
            sweep: true,
            require_proofs: false,
            price_usd_per_gib_month: default_hosting_price(),
            payout_wallet: None,
            payout_coin: crate::payments::default_coin(),
            challenge: default_challenge(),
            challenge_every_secs: default_challenge_every(),
            extra_challengers: Vec::new(),
            settle_every_secs: default_settle_every(),
            git_pushes: default_git_pushes(),
            sealed_ingest_issuer: String::new(),
        }
    }
}

impl HostingConfig {
    /// The hosting price in micro-USD per GiB-month (the default when unusable).
    pub fn price_micros(&self) -> crate::payments::Micros {
        let p = if self.price_usd_per_gib_month.is_finite() && self.price_usd_per_gib_month >= 0.0 {
            self.price_usd_per_gib_month
        } else {
            default_hosting_price()
        };
        (p * crate::payments::MICROS_PER_USD as f64).round() as crate::payments::Micros
    }

    /// The payout address, when set and well formed.
    pub fn payee(&self) -> Option<crate::payments::Payee> {
        let p = crate::payments::Payee {
            wallet: self.payout_wallet.clone()?.trim().to_string(),
            coin: self.payout_coin.trim().to_string(),
        };
        p.valid().then_some(p)
    }
}

fn default_hosting_price() -> f64 {
    crate::opendisk::DEFAULT_PRICE_USD_PER_GIB_MONTH
}

fn default_challenge() -> String {
    "own".into()
}

fn default_challenge_every() -> u64 {
    600
}

fn default_settle_every() -> u64 {
    24 * 60 * 60
}

/// The roles a node runs when its config does not list any.
pub fn default_roles() -> Vec<Role> {
    vec![
        Role::Storage,
        Role::Gateway,
        Role::Verifier,
        Role::Tts,
        Role::Stt,
        Role::WorkflowStep,
        Role::Diffusion,
        Role::Music,
        // Subscribes only where it can serve: a ready GPU runner, or
        // CPU video the operator opted into.
        Role::Video,
        Role::Crawl,
        Role::Hosting,
        Role::Ocr,
        Role::Embed,
        Role::Captcha,
        Role::LiveStream,
        Role::Render,
        Role::Inference,
        Role::Mailbox,
        Role::Dbml,
        // Model host (DIP 0058): starts only where the box can hold it (8 GB
        // RAM, disk, Python); `[models] enabled = false` / C0MPUTE_MODELS=0 opts out.
        Role::ModelHost,
        // Distributed builds / CI (replaces GitHub Actions): advertises only
        // where the docker + buildx start-up probe passed, and stays closed to
        // buyers until the operator trusts one (`c0mpute containers allow`), so
        // a node without docker is a no-op. On by default; drop it from `roles`
        // to opt out.
        Role::Containers,
    ]
}

fn default_hosting_max_bytes() -> u64 {
    crate::hosting::DEFAULT_MAX_BYTES
}

/// CPU text embeddings: fastembed (ONNX Runtime) in a per-user virtualenv with
/// BAAI/bge-small-en-v1.5, about 130 MB of model. Small enough that every node
/// provisions it in the background by default. Opt out with
/// `C0MPUTE_EMBED_AUTO=0` or `auto_install = false`.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct EmbedConfig {
    #[serde(default = "default_true")]
    pub auto_install: bool,
    /// Skip provisioning when the disk has less than this much free.
    #[serde(default = "default_embed_min_free_disk_gb")]
    pub min_free_disk_gb: u64,
}

impl Default for EmbedConfig {
    fn default() -> Self {
        Self {
            auto_install: true,
            min_free_disk_gb: default_embed_min_free_disk_gb(),
        }
    }
}

fn default_embed_min_free_disk_gb() -> u64 {
    3
}

impl EmbedConfig {
    pub fn auto_install_enabled(&self) -> bool {
        auto_install_enabled_with(self.auto_install, std::env::var("C0MPUTE_EMBED_AUTO").ok())
    }
}

/// Captcha solving (`captcha.solve`): ddddocr (MIT, ONNX, CPU, ~150 MB of
/// wheels, models included) in a per-user virtualenv. On by default; opt out
/// with `C0MPUTE_CAPTCHA_AUTO=0` or `auto_install = false`.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct CaptchaConfig {
    #[serde(default = "default_true")]
    pub auto_install: bool,
    /// Skip provisioning when the disk has less than this much free.
    #[serde(default = "default_captcha_min_free_disk_gb")]
    pub min_free_disk_gb: u64,
}

impl Default for CaptchaConfig {
    fn default() -> Self {
        Self {
            auto_install: true,
            min_free_disk_gb: default_captcha_min_free_disk_gb(),
        }
    }
}

fn default_captcha_min_free_disk_gb() -> u64 {
    1
}

impl CaptchaConfig {
    pub fn auto_install_enabled(&self) -> bool {
        auto_install_enabled_with(self.auto_install, std::env::var("C0MPUTE_CAPTCHA_AUTO").ok())
    }
}

/// Chat completions (`infernet.inference`) on nodes that do not run their own
/// Ollama or llama-server: the worker downloads a pinned, prebuilt llama.cpp
/// `llama-server` and one house GGUF (Qwen2.5 7B Instruct with twice
/// `min_ram_gb`, 1.5B with `min_ram_gb`, else 0.5B) and runs it on loopback. On by default;
/// opt out with `C0MPUTE_INFERENCE_AUTO=0` or `auto_install = false`. A node
/// whose own runtime answers at the default address, or whose operator set
/// `C0MPUTE_INFERENCE_URL`, never installs it.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct InferenceConfig {
    #[serde(default = "default_true")]
    pub auto_install: bool,
    /// Total RAM for the 1.5B model; boxes with twice it get the 7B one, boxes
    /// with half of it the 0.5B one.
    #[serde(default = "default_inference_min_ram_gb")]
    pub min_ram_gb: u64,
    /// Available RAM needed to start the runtime (halved for the 0.5B model).
    #[serde(default = "default_inference_min_free_ram_gb")]
    pub min_free_ram_gb: u64,
    /// Free disk in the data dir needed before installing.
    #[serde(default = "default_inference_min_free_disk_gb")]
    pub min_free_disk_gb: u64,
    /// Busiest the box may be (1-minute load per logical CPU) and still bid.
    #[serde(default = "default_diffusion_max_load_per_cpu")]
    pub max_load_per_cpu: f64,
    /// Chat answers run at once. Unset (the default): what the runtime runs
    /// in parallel on a GPU, one on a CPU-only box (see `inference_slots`).
    /// `C0MPUTE_INFERENCE_CONCURRENCY` overrides it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_concurrent: Option<usize>,
    /// Your own OpenAI-compatible server (vLLM, llama-server, Ollama), e.g.
    /// `http://127.0.0.1:8000`, or `off`. The worker sends it requests and
    /// never loads, swaps or stops its model. `C0MPUTE_INFERENCE_URL` wins.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    /// File holding that server's API key (vLLM `--api-key`), sent as a
    /// bearer token. A path, so the key is never in config.toml or a status
    /// dump. `C0MPUTE_INFERENCE_API_KEY` wins.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key_file: Option<PathBuf>,
}

impl Default for InferenceConfig {
    fn default() -> Self {
        Self {
            auto_install: true,
            min_ram_gb: default_inference_min_ram_gb(),
            min_free_ram_gb: default_inference_min_free_ram_gb(),
            min_free_disk_gb: default_inference_min_free_disk_gb(),
            max_load_per_cpu: default_diffusion_max_load_per_cpu(),
            max_concurrent: None,
            url: None,
            api_key_file: None,
        }
    }
}

fn default_inference_min_ram_gb() -> u64 {
    8
}
fn default_inference_min_free_ram_gb() -> u64 {
    4
}
fn default_inference_min_free_disk_gb() -> u64 {
    5
}

impl InferenceConfig {
    /// The house runtime may install and run: config and env allow it, and
    /// the operator's fleet did not turn house models off.
    pub fn auto_install_enabled(&self) -> bool {
        auto_install_enabled_with(self.auto_install, std::env::var("C0MPUTE_INFERENCE_AUTO").ok())
            && crate::fleet_settings::current().house_models != Some(false)
    }
}

/// CPU image generation: stable-diffusion.cpp + Z-Image-Turbo, ~6.7 GB of
/// weights and ~9 GB of RAM per job. On by default, but a node installs it only
/// with `min_ram_gb` total RAM and `min_free_disk_gb` free disk, and bids only
/// while `min_free_ram_gb` is available. Opt out with `C0MPUTE_DIFFUSION_AUTO=0`
/// or `auto_install = false`.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct DiffusionConfig {
    #[serde(default = "default_true")]
    pub auto_install: bool,
    #[serde(default = "default_diffusion_min_ram_gb")]
    pub min_ram_gb: u64,
    #[serde(default = "default_diffusion_min_free_ram_gb")]
    pub min_free_ram_gb: u64,
    #[serde(default = "default_diffusion_min_free_disk_gb")]
    pub min_free_disk_gb: u64,
    /// Smallest per-job CPU thread budget (`resources::cpu_threads_per_job`,
    /// half the box by default) worth serving images with. At 8 threads a
    /// 768x512 image takes ~2-4 min; at 3 it passes the 15-minute job limit.
    #[serde(default = "default_diffusion_min_cpu_threads")]
    pub min_cpu_threads: usize,
    /// Busiest the box may be (1-minute load average per logical CPU) and
    /// still take a render. A low-priority container on a busy host can set
    /// this high: its renders only use idle CPU.
    #[serde(default = "default_diffusion_max_load_per_cpu")]
    pub max_load_per_cpu: f64,
    /// Also install ChatrXL Uncensored (SDXL, ~7 GB) once Z-Image-Turbo works
    /// and the disk has room. `C0MPUTE_DIFFUSION_CHATRXL=0` turns it off.
    #[serde(default = "default_true")]
    pub chatrxl: bool,
}

impl Default for DiffusionConfig {
    fn default() -> Self {
        Self {
            auto_install: true,
            min_ram_gb: default_diffusion_min_ram_gb(),
            min_free_ram_gb: default_diffusion_min_free_ram_gb(),
            min_free_disk_gb: default_diffusion_min_free_disk_gb(),
            min_cpu_threads: default_diffusion_min_cpu_threads(),
            max_load_per_cpu: default_diffusion_max_load_per_cpu(),
            chatrxl: true,
        }
    }
}

fn default_true() -> bool {
    true
}
fn default_diffusion_min_ram_gb() -> u64 {
    16
}
fn default_diffusion_min_free_ram_gb() -> u64 {
    // A job peaks at ~4 GB with --params-backend disk; keep ~4 GB spare.
    8
}
fn default_diffusion_min_free_disk_gb() -> u64 {
    25
}
fn default_diffusion_min_cpu_threads() -> usize {
    8
}
fn default_diffusion_max_load_per_cpu() -> f64 {
    crate::diffusion::MAX_LOAD_PER_CPU
}

impl DiffusionConfig {
    pub fn auto_install_enabled(&self) -> bool {
        auto_install_enabled_with(
            self.auto_install,
            std::env::var("C0MPUTE_DIFFUSION_AUTO").ok(),
        )
    }

    /// ChatrXL on top of Z-Image-Turbo: needs diffusion itself enabled.
    pub fn chatrxl_enabled(&self) -> bool {
        self.auto_install_enabled()
            && auto_install_enabled_with(self.chatrxl, std::env::var("C0MPUTE_DIFFUSION_CHATRXL").ok())
    }
}

/// Music generation: ACE-Step 1.5 (CPU, or CUDA on an NVIDIA GPU), ~8 GB on disk and ~7-9 GB of RAM per
/// song (bf16 on CPU). On by default, installed only with `min_ram_gb` total
/// RAM and `min_free_disk_gb` free disk; bids only while `min_free_ram_gb` is
/// available. Opt out with `C0MPUTE_MUSIC_AUTO=0` or `auto_install = false`.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct MusicConfig {
    #[serde(default = "default_true")]
    pub auto_install: bool,
    #[serde(default = "default_music_min_ram_gb")]
    pub min_ram_gb: u64,
    #[serde(default = "default_music_min_free_ram_gb")]
    pub min_free_ram_gb: u64,
    #[serde(default = "default_music_min_free_disk_gb")]
    pub min_free_disk_gb: u64,
    /// Smallest per-job CPU thread budget worth serving songs with.
    #[serde(default = "default_diffusion_min_cpu_threads")]
    pub min_cpu_threads: usize,
    /// Busiest the box may be (1-minute load per logical CPU) and still take a song.
    #[serde(default = "default_diffusion_max_load_per_cpu")]
    pub max_load_per_cpu: f64,
    /// On an NVIDIA node the model sits in VRAM, so the CPU-sized RAM floors
    /// above do not apply; these do instead (plus `min_vram_gb`).
    #[serde(default = "default_music_gpu_min_ram_gb")]
    pub gpu_min_ram_gb: u64,
    #[serde(default = "default_music_gpu_min_free_ram_gb")]
    pub gpu_min_free_ram_gb: u64,
    #[serde(default = "default_music_min_vram_gb")]
    pub min_vram_gb: u64,
}

impl Default for MusicConfig {
    fn default() -> Self {
        Self {
            auto_install: true,
            min_ram_gb: default_music_min_ram_gb(),
            min_free_ram_gb: default_music_min_free_ram_gb(),
            min_free_disk_gb: default_music_min_free_disk_gb(),
            min_cpu_threads: default_diffusion_min_cpu_threads(),
            max_load_per_cpu: default_diffusion_max_load_per_cpu(),
            gpu_min_ram_gb: default_music_gpu_min_ram_gb(),
            gpu_min_free_ram_gb: default_music_gpu_min_free_ram_gb(),
            min_vram_gb: default_music_min_vram_gb(),
        }
    }
}

fn default_music_min_ram_gb() -> u64 {
    // A CPU song peaks at 8.5 GB RSS; 16 GB boxes qualify (most gaming PCs).
    16
}
fn default_music_min_free_ram_gb() -> u64 {
    // A bf16 DiT-only song peaked at 8.5 GB RSS (measured 2026-11-09).
    10
}
fn default_music_min_free_disk_gb() -> u64 {
    30
}
fn default_music_gpu_min_ram_gb() -> u64 {
    // On CUDA the weights load to the card; the process keeps a few GB of
    // host RAM. 8 GB boxes (most small GPU rigs) qualify.
    8
}
fn default_music_gpu_min_free_ram_gb() -> u64 {
    4
}
fn default_music_min_vram_gb() -> u64 {
    // ACE-Step 1.5 in bf16 fits a 6 GB card; a smaller one fails its first
    // song and the buyer benches it.
    6
}

impl MusicConfig {
    pub fn auto_install_enabled(&self) -> bool {
        auto_install_enabled_with(self.auto_install, std::env::var("C0MPUTE_MUSIC_AUTO").ok())
    }
}

/// CPU video (`video_cpu`): Wan 2.1 T2V 1.3B on stable-diffusion.cpp.
///
/// Opt-in, because a 33-frame clip holds 16 threads for many minutes:
/// - `cpu` unset (the default): serve only if an operator installed it with
///   `c0mpute video setup --cpu`; never download anything on its own.
/// - `cpu = true` (or `C0MPUTE_VIDEO_CPU=1`): install in the background on a
///   box that passes the gates, then serve.
/// - `cpu = false` (or `C0MPUTE_VIDEO_CPU=0`): never serve, even if installed.
///
/// GPU video installs itself: on a box with an NVIDIA card and a container
/// runtime that has the NVIDIA runtime, the worker pulls (or builds) the
/// runner image in the background at boot and starts serving, the same way
/// TTS and music provision themselves. `gpu = false` (or
/// `C0MPUTE_VIDEO_GPU=0`) turns that off; an image installed by hand with
/// `c0mpute video setup` is still served. `min_free_disk_gpu_gb` is the
/// free space the install needs (image plus the first model's weights).
///
/// `runner` picks how GPU clips run: `"docker"` (the default) starts the
/// runner image per job; `"local"` execs `runner.py` in this environment,
/// for a node that itself runs inside the runner image (a rented GPU
/// container such as Salad has no docker inside). `C0MPUTE_VIDEO_RUNNER`
/// wins over the file.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct VideoConfig {
    #[serde(default)]
    pub cpu: Option<bool>,
    /// Install the GPU runner on a capable box by default (`None` = yes).
    #[serde(default)]
    pub gpu: Option<bool>,
    #[serde(default = "default_video_min_free_disk_gpu_gb")]
    pub min_free_disk_gpu_gb: u64,
    #[serde(default)]
    pub runner: VideoRunner,
    #[serde(default = "default_video_min_ram_gb")]
    pub min_ram_gb: u64,
    #[serde(default = "default_video_min_free_ram_gb")]
    pub min_free_ram_gb: u64,
    #[serde(default = "default_video_min_free_disk_gb")]
    pub min_free_disk_gb: u64,
    /// Smallest per-job CPU thread budget worth serving clips with.
    #[serde(default = "default_video_min_cpu_threads")]
    pub min_cpu_threads: usize,
    /// Busiest the box may be (1-minute load per logical CPU) and still take a clip.
    #[serde(default = "default_diffusion_max_load_per_cpu")]
    pub max_load_per_cpu: f64,
}

impl Default for VideoConfig {
    fn default() -> Self {
        Self {
            cpu: None,
            gpu: None,
            min_free_disk_gpu_gb: default_video_min_free_disk_gpu_gb(),
            runner: VideoRunner::default(),
            min_ram_gb: default_video_min_ram_gb(),
            min_free_ram_gb: default_video_min_free_ram_gb(),
            min_free_disk_gb: default_video_min_free_disk_gb(),
            min_cpu_threads: default_video_min_cpu_threads(),
            max_load_per_cpu: default_diffusion_max_load_per_cpu(),
        }
    }
}

/// How GPU video jobs are dispatched (`[video] runner`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum VideoRunner {
    /// `docker run` the runner image per job (the node is on the host).
    #[default]
    Docker,
    /// Exec `runner.py` directly: the node already runs inside the runner
    /// image, with python, torch and the GPU but no docker.
    Local,
}

impl VideoRunner {
    /// `docker` / `local` (case-insensitive); anything else is `None`.
    pub fn parse(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "docker" | "container" => Some(Self::Docker),
            "local" | "native" | "in-container" => Some(Self::Local),
            _ => None,
        }
    }
}

fn default_video_min_ram_gb() -> u64 {
    16
}
fn default_video_min_free_ram_gb() -> u64 {
    // sd-cli holds ~1.8 GB RSS with the encoder and VAE streamed from disk
    // (cgroup peak 4.8 GB with page cache; dev2, 2026-11-09). The headroom
    // is for the host: a clip runs for ~25 minutes, and on a box that dips
    // low in that window an OOM guard kills it.
    8
}
fn default_video_min_free_disk_gb() -> u64 {
    // 5.4 GB of weights on top of the sd.cpp runtime, plus frames.
    12
}
fn default_video_min_free_disk_gpu_gb() -> u64 {
    // The runner image is ~15 GB; Wan 2.2 5B pulls 32 GB of weights on its
    // first clip (2026-11-06) and the 1.3B another ~29 GB with its encoder.
    80
}
fn default_video_min_cpu_threads() -> usize {
    // The per-job budget is half the box (`resources::cpu_threads_per_job`),
    // so 16 here demanded a 32-core machine and a 16-core box that runs the
    // CPU clip fine (bonita, 2026-11-09) never bid. Same floor as images.
    8
}

impl VideoConfig {
    /// `Some(true)`: install and serve; `Some(false)`: never; `None`: serve
    /// only what an operator installed by hand. The environment wins.
    pub fn cpu_setting(&self) -> Option<bool> {
        match std::env::var("C0MPUTE_VIDEO_CPU") {
            Ok(value) if !value.trim().is_empty() => {
                Some(auto_install_enabled_with(true, Some(value)))
            }
            _ => self.cpu,
        }
    }

    /// Install the GPU runner on its own? On unless `gpu = false` or
    /// `C0MPUTE_VIDEO_GPU=0`; the environment wins.
    pub fn gpu_auto_install(&self) -> bool {
        auto_install_enabled_with(self.gpu.unwrap_or(true), std::env::var("C0MPUTE_VIDEO_GPU").ok())
    }
}

/// CPU text-to-speech provisioning.
///
/// Kokoro is small enough — the full-precision ONNX export of hexgrad/Kokoro-82M,
/// about 355 MB of model plus voices, CPU-only — that every node can serve speech,
/// so `auto_install` is on by default and a worker provisions it in the
/// background on first start. Operators opt out with `c0mpute tts auto off`,
/// `C0MPUTE_TTS_AUTO=0`, or this section.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SpeechConfig {
    #[serde(default = "default_speech_auto_install")]
    pub auto_install: bool,
    /// Skip provisioning when the disk has less than this much free.
    #[serde(default = "default_speech_min_free_disk_gb")]
    pub min_free_disk_gb: u64,
}

impl Default for SpeechConfig {
    fn default() -> Self {
        Self {
            auto_install: default_speech_auto_install(),
            min_free_disk_gb: default_speech_min_free_disk_gb(),
        }
    }
}

fn default_speech_auto_install() -> bool {
    true
}

fn default_speech_min_free_disk_gb() -> u64 {
    5
}

impl SpeechConfig {
    /// The config value, with `C0MPUTE_TTS_AUTO=0` (or `false`/`no`/`off`)
    /// winning over it so an operator can turn provisioning off without
    /// editing TOML.
    pub fn auto_install_enabled(&self) -> bool {
        auto_install_enabled_with(self.auto_install, std::env::var("C0MPUTE_TTS_AUTO").ok())
    }
}

/// Resolve the auto-install decision from the config value and the raw
/// environment override. Split out so it is testable without touching the
/// process environment.
pub(crate) fn auto_install_enabled_with(configured: bool, env_override: Option<String>) -> bool {
    match env_override {
        Some(value) => !matches!(
            value.trim().to_ascii_lowercase().as_str(),
            "0" | "false" | "no" | "off"
        ),
        None => configured,
    }
}

impl Default for Config {
    fn default() -> Self {
        Self {
            api: ApiConfig::default(),
            storage: StorageConfig::default(),
            gateway: GatewayConfig::default(),
            roles: default_roles(),
            roles_only: false,
            update_channel: default_update_channel(),
            update_auto: default_auto_update(),
            update_interval_secs: default_update_interval_secs(),
            update_feed_url: None,
            pricing: Default::default(),
            private: Default::default(),
            speech: SpeechConfig::default(),
            diffusion: DiffusionConfig::default(),
            music: MusicConfig::default(),
            video: VideoConfig::default(),
            hosting: HostingConfig::default(),
            live: LiveConfig::default(),
            ads: AdsConfig::default(),
            embed: EmbedConfig::default(),
            models: Default::default(),
            captcha: CaptchaConfig::default(),
            inference: InferenceConfig::default(),
            gameserver: GameserverConfig::default(),
            apps: AppsConfig::default(),
            containers: Default::default(),
            rent: Default::default(),
            exec: Default::default(),
            dbml: Default::default(),
            rtc_relay: Default::default(),
            payments: Default::default(),
            crowdgpt: Default::default(),
            mine: Default::default(),
            crack: Default::default(),
            rea: Default::default(),
            x402: Default::default(),
            moderation: Default::default(),
            threatcrush: Default::default(),
            adult: Default::default(),
            swarm: Default::default(),
            render: Default::default(),
            workspace: Default::default(),
            text: Default::default(),
            scallion: Default::default(),
            seeding: Default::default(),
            disk: Default::default(),
            auto_earn: Default::default(),
            capacity: Default::default(),
        }
    }
}

/// `[disk]`: the operator's allotment of disk for the network.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiskConfig {
    /// The most bytes this node keeps for other people, everything together:
    /// storage shards, hosted sites (they live with the shards) and seeded
    /// torrents. A worker starting with it set caps each of those inside it
    /// ([`Config::apply_disk_share`]); a smaller `[storage] cap_bytes`,
    /// `[hosting] max_bytes` or `[seeding] max_bytes` still wins, and the
    /// free-disk floor still applies. Unset or 0: no allotment.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub share_bytes: Option<u64>,
}

impl DiskConfig {
    fn is_unset(&self) -> bool {
        self.share_bytes.is_none()
    }

    /// The allotment in force, if any (0 counts as none).
    pub fn share(&self) -> Option<u64> {
        self.share_bytes.filter(|b| *b > 0)
    }
}

/// How an allotment of `share` bytes is divided: (storage and hosting,
/// seeding). Seeding, when on, takes its own cap but at most a quarter of
/// the allotment; the rest is for storage, which hosted sites count toward.
pub fn split_disk_share(share: u64, seeding_on: bool, seeding_max: u64) -> (u64, u64) {
    if !seeding_on {
        return (share, 0);
    }
    let seed = seeding_max.min(share / 4);
    (share - seed, seed)
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ApiConfig {
    /// Coordinator base URL — defaults to the production deployment.
    pub base_url: String,
    pub token: Option<String>,
}

impl Default for ApiConfig {
    fn default() -> Self {
        Self {
            base_url: "https://c0mpute.com/".into(),
            token: None,
        }
    }
}

/// Live streams (`live-stream` role): relay other people's streams, serve
/// them on a gateway, and earn per GB served of paid ones.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct LiveConfig {
    /// Relay live streams. On by default on every node, whatever `roles`
    /// lists; `false` (or `C0MPUTE_LIVE=0`, or `worker start --no-live`) is
    /// the opt-out.
    #[serde(default = "default_true")]
    pub enabled: bool,
}

impl Default for LiveConfig {
    fn default() -> Self {
        Self { enabled: true }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct StorageConfig {
    /// Be a disk provider: store shards for the network and offer this disk
    /// on d1sks. On by default on every node, whatever `roles` lists; `false`
    /// (or `C0MPUTE_STORAGE=0`, or `worker start --no-storage`) is the opt-out.
    #[serde(default = "default_true")]
    pub enabled: bool,
    /// Where the node keeps what it stores. Left at the data dir (the
    /// default), a node with a large attached volume keeps it there instead
    /// (see [`crate::volumes`]); any other path is the operator's choice
    /// and is used as written.
    #[serde(default = "default_storage_root")]
    pub root: PathBuf,
    /// Move a node that holds nothing yet to a large attached volume
    /// (`/mnt/vdb`, `/data`, a second disk) when one has more room than the
    /// data dir's disk. On by default; `false` or `C0MPUTE_VOLUMES=0` keeps
    /// the node on the data dir.
    #[serde(default = "default_true")]
    pub auto_volume: bool,
    /// The most this node keeps under `shards/` before its storage API
    /// refuses new objects. Unset (the default): the node works one out
    /// from the disk each time it starts, what is there plus all the free
    /// space above the 20 GiB reserve (see `c0mpute_store::default_cap`),
    /// or `[disk] share_bytes` when set.
    /// Sites held by the hosting role are in the same directory and count
    /// toward it; their own limit is `[hosting] max_bytes`.
    pub cap_bytes: Option<u64>,
    /// The price this node asks to hold data, per GiB-month in USD. Published
    /// in its OpenDisk descriptor (`/.well-known/opendisk.json`).
    #[serde(default = "default_storage_price")]
    pub price_usd_per_gib_month: f64,
    /// Hex ed25519 public keys allowed to write to this node's storage API,
    /// besides the node's own identity. Reads are open (a blake3 hash is the
    /// capability); writes are signed so a stranger cannot fill the disk.
    #[serde(default)]
    pub trusted_writers: Vec<String>,
    /// Experimental: `c0mpute storage mount` takes a write lease, so one
    /// volume can be mounted in several places at once (one writer, any
    /// number of `--read-only` mounts that follow it). Off by default until
    /// it has been proven; `c0mpute storage mount --shared` or
    /// `C0MPUTE_SHARED_MOUNTS=1` turn it on for one mount.
    #[serde(default)]
    pub shared_mounts: bool,
    /// Serve `/.well-known/opendisk.json` and list this disk on d1sks when
    /// the gateway announces a public https origin. On by default.
    #[serde(default = "default_true")]
    pub opendisk: bool,
    /// The OpenDisk marketplace this node registers with.
    #[serde(default = "default_d1sks_url")]
    pub d1sks_url: String,
    /// List this disk on d1sks with a signed heartbeat (every few minutes,
    /// expiring when the node goes quiet), NAT or not. On by default;
    /// `false` or `C0MPUTE_D1SKS=0` keeps the disk off the marketplace while
    /// it still stores for the network. Private mode never lists.
    #[serde(default = "default_true")]
    pub list_on_d1sks: bool,
    /// ISO 3166-1 alpha-2 country this disk is in, published in the listing
    /// so publishers can pick hosts by country (`C0MPUTE_COUNTRY` wins).
    #[serde(default)]
    pub country: Option<String>,
}

fn default_storage_root() -> PathBuf {
    data_dir().unwrap_or_else(|| PathBuf::from("./c0mpute-data"))
}

fn default_storage_price() -> f64 {
    crate::opendisk::DEFAULT_PRICE_USD_PER_GIB_MONTH
}

fn default_d1sks_url() -> String {
    crate::opendisk::DEFAULT_D1SKS_URL.to_string()
}

impl Default for StorageConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            root: default_storage_root(),
            auto_volume: true,
            cap_bytes: None,
            price_usd_per_gib_month: default_storage_price(),
            trusted_writers: Vec::new(),
            shared_mounts: false,
            opendisk: true,
            d1sks_url: default_d1sks_url(),
            list_on_d1sks: true,
            country: None,
        }
    }
}

// Storage root is XDG-standard `~/.local/share/c0mpute`. install.sh may
// symlink this to a larger volume (e.g. `/mnt/data/c0mpute`) at install
// time when one is detected — see `detect_storage_volume` in install.sh,
// modelled on infernet's relocate flow. The Rust side stays unaware of
// the symlink: same path, bigger disk underneath.

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct GatewayConfig {
    pub bind: String,
    pub announce: Option<String>,
    /// With no `announce`, find this node's public IPv4 and announce
    /// `http://<ip>:<port>` once the gateway answers there
    /// (`gateway_announce`). Opt out: false, or `C0MPUTE_GATEWAY_AUTO=0`.
    #[serde(default = "default_true")]
    pub auto_announce: bool,
    /// Give every hosted site its own web origin: with
    /// `site_host_suffix = "sites.example.com"`, `<site_id>.sites.example.com`
    /// serves that site at `/` and nothing else, and a browser opening
    /// `/s/<site_id>/...` is sent there. Needs wildcard DNS and TLS for
    /// `*.<suffix>` (docs/hosting.md). Unset (the default): sites are served
    /// under `/s/` only. `C0MPUTE_SITE_HOST_SUFFIX` overrides it.
    #[serde(default)]
    pub site_host_suffix: Option<String>,
    /// Pages served under the shared `/s/<site_id>/` path are sandboxed
    /// (`Content-Security-Policy: sandbox ...`), so one site's scripts cannot
    /// read another site's storage or call this gateway's APIs as the same
    /// origin. Pages that need localStorage, cookies or a service worker
    /// work on a custom domain or a per-site host instead. On by default;
    /// `C0MPUTE_SANDBOX_SHARED_SITES=0` also turns it off.
    #[serde(default = "default_true")]
    pub sandbox_shared_sites: bool,
}

impl Default for GatewayConfig {
    fn default() -> Self {
        Self {
            bind: "0.0.0.0:7777".into(),
            announce: None,
            auto_announce: true,
            site_host_suffix: None,
            sandbox_shared_sites: true,
        }
    }
}

fn default_update_channel() -> String {
    "stable".into()
}
fn default_auto_update() -> bool {
    true
}
fn default_update_interval_secs() -> u64 {
    UPDATE_CHECK_INTERVAL_SECS
}

pub const UPDATE_CHECK_INTERVAL_SECS: u64 = 60;

pub fn config_dir() -> Option<PathBuf> {
    // ~/.config/c0mpute on Linux, equivalent on macOS. Mirrors the install
    // layout (~/.c0mpute/bin per DIP-0005).
    ProjectDirs::from("com", "c0mpute", "c0mpute").map(|d| d.config_dir().to_path_buf())
}

pub fn data_dir() -> Option<PathBuf> {
    ProjectDirs::from("com", "c0mpute", "c0mpute").map(|d| d.data_dir().to_path_buf())
}

pub fn default_config_path() -> PathBuf {
    config_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("config.toml")
}

/// An on/off switch from the environment: `0`/`false`/`no`/`off` is off,
/// anything else set is on, unset keeps `configured`.
pub(crate) fn env_switch(name: &str, configured: bool) -> bool {
    auto_install_enabled_with(configured, std::env::var(name).ok().filter(|v| !v.trim().is_empty()))
}

impl Config {
    /// Storage (disk provider) is on: the config and `C0MPUTE_STORAGE` agree.
    pub fn storage_enabled(&self) -> bool {
        env_switch("C0MPUTE_STORAGE", self.storage.enabled)
    }

    /// Hosting (holding sites) is on: the config and `C0MPUTE_HOSTING` agree.
    pub fn hosting_enabled(&self) -> bool {
        env_switch("C0MPUTE_HOSTING", self.hosting.enabled)
    }

    /// Live-stream relaying is on: the config and `C0MPUTE_LIVE` agree.
    pub fn live_enabled(&self) -> bool {
        env_switch("C0MPUTE_LIVE", self.live.enabled)
    }

    /// [`Config::live_enabled`] for a given `C0MPUTE_LIVE` value (`None`:
    /// unset), so the rule can be checked without touching the environment.
    pub fn live_enabled_with(&self, env: Option<&str>) -> bool {
        auto_install_enabled_with(self.live.enabled, env.map(str::to_string).filter(|v| !v.trim().is_empty()))
    }

    /// This disk goes on d1sks: storage on, OpenDisk on, listing on,
    /// `C0MPUTE_D1SKS` not off, and not private mode.
    pub fn lists_on_d1sks(&self) -> bool {
        self.roles.contains(&Role::Storage)
            && self.storage.opendisk
            && env_switch("C0MPUTE_D1SKS", self.storage.list_on_d1sks)
            && !self.private.enabled
    }

    /// The country to publish: `C0MPUTE_COUNTRY`, else `[storage] country`,
    /// when it is a two-letter code.
    pub fn country(&self) -> Option<String> {
        let raw = std::env::var("C0MPUTE_COUNTRY").ok().or_else(|| self.storage.country.clone())?;
        let c = raw.trim().to_ascii_uppercase();
        (c.len() == 2 && c.chars().all(|ch| ch.is_ascii_uppercase())).then_some(c)
    }

    /// Every node is a disk provider and a live-stream relay: `storage`,
    /// `hosting` and `live-stream` join the roles even when `roles` (or
    /// `--roles`) lists others, unless the operator turned them off
    /// (`enabled = false` or the env switch), which also takes them out of an
    /// explicit list. Private mode adds nothing: a private node keeps exactly
    /// the roles it asked for.
    pub fn apply_disk_provider_defaults(&mut self) {
        let live = self.live_enabled();
        self.apply_default_roles(self.storage_enabled(), self.hosting_enabled(), live);
    }

    /// A rent-a-mac host (DIP 0044): `roles = ["rent"]` and `[rent] kinds =
    /// ["mac"]`, nothing else. Apple's SLA 3A(iii) gives the lessee the whole
    /// Mac, so no default role may join it (`rent::mac_dedicated` refuses to
    /// host otherwise, and the Mac would never be offered), unless the operator
    /// set `[rent.mac] shared = true`.
    pub fn dedicated_mac_host(&self) -> bool {
        self.roles == [Role::Rent] && self.rent.kinds == [crate::rent::Kind::Mac] && !self.rent.mac.shared
    }

    /// [`Config::apply_disk_provider_defaults`] with each switch given.
    pub fn apply_default_roles(&mut self, storage: bool, hosting: bool, live: bool) {
        if self.roles_only || self.dedicated_mac_host() {
            return;
        }
        let wanted = [
            (Role::Storage, storage),
            (Role::Hosting, hosting),
            (Role::LiveStream, live),
        ];
        for (role, on) in wanted {
            if !on {
                self.roles.retain(|r| *r != role);
            } else if !self.private.enabled && !self.roles.contains(&role) {
                self.roles.push(role);
            }
        }
    }

    /// Fit storage, hosting and seeding inside `[disk] share_bytes`. Only
    /// the worker calls this, on its own copy at start: the values it sets
    /// must never be saved back over the operator's own settings.
    pub fn apply_disk_share(&mut self) {
        let Some(share) = self.disk.share() else { return };
        let (store, seed) = split_disk_share(share, self.seeding.enabled, self.seeding.max_bytes);
        self.storage.cap_bytes = Some(self.storage.cap_bytes.map_or(store, |c| c.min(store)));
        if self.hosting.max_bytes == 0 || self.hosting.max_bytes > store {
            self.hosting.max_bytes = store;
        }
        if self.seeding.enabled {
            self.seeding.max_bytes = seed;
        }
    }

    /// Drop every size cap so the node shares all its disk but the 20 GiB
    /// reserve (the fleet's `disk --share all`). Like
    /// [`Config::apply_disk_share`], only on the worker's own copy.
    pub fn share_whole_disk(&mut self) {
        self.disk.share_bytes = None;
        self.storage.cap_bytes = None;
        self.hosting.max_bytes = 0;
    }

    pub fn load_or_default(path: &Path) -> Result<Self> {
        let mut cfg = Self::load_raw(path)?;
        cfg.apply_disk_provider_defaults();
        cfg.apply_chosen_volume();
        Ok(cfg)
    }

    /// The storage root is the node's to pick: attached volumes are on, and
    /// `[storage] root` is the data dir (unset, or written out as that by
    /// the operator script).
    pub fn storage_root_is_automatic(&self) -> bool {
        self.storage.auto_volume && crate::volumes::env_enabled() && self.storage.root == default_storage_root()
    }

    /// Point the storage root at the attached volume this node chose
    /// earlier (`<data dir>/storage-volume.json`), when it is mounted. Reads
    /// only: choosing happens when a worker starts
    /// ([`Config::adopt_attached_volume`]) or with `c0mpute disk volume use`.
    pub fn apply_chosen_volume(&mut self) {
        if !self.storage_root_is_automatic() {
            return;
        }
        let data_dir = default_storage_root();
        // No choice on record is the common case: do not list the disks for it.
        if crate::volumes::read_choice(&data_dir).is_none() {
            return;
        }
        if let Some(root) = crate::volumes::chosen(&data_dir, &crate::volumes::mounts()) {
            self.storage.root = root;
        }
    }

    /// At worker start: move a node that holds nothing yet to the roomiest
    /// large attached volume and record it, then use it. Returns what
    /// happened when there was a volume to consider.
    pub fn adopt_attached_volume(&mut self) -> Option<crate::volumes::Outcome> {
        if !self.storage_root_is_automatic() {
            return None;
        }
        let out = crate::volumes::adopt(&default_storage_root(), &crate::volumes::mounts());
        if let Some(crate::volumes::Outcome::Adopted { root, .. }) = &out {
            self.storage.root = root.clone();
        }
        out
    }

    /// The file as written, without the disk-provider defaults applied.
    pub fn load_raw(path: &Path) -> Result<Self> {
        if !path.exists() {
            return Ok(Self::default());
        }

        // Canonicalize path to resolve symlinks and ".." components, preventing
        // path traversal attacks.
        let canonical = path
            .canonicalize()
            .with_context(|| format!("canonicalize config path {}", path.display()))?;

        // Validate the canonical path is within the expected config directory.
        if let Some(cfg_dir) = config_dir() {
            if let Ok(canonical_cfg_dir) = cfg_dir.canonicalize() {
                if !canonical.starts_with(&canonical_cfg_dir) {
                    anyhow::bail!(
                        "config path {} is outside allowed directory {}",
                        canonical.display(),
                        canonical_cfg_dir.display()
                    );
                }
            }
        }

        let text = std::fs::read_to_string(&canonical)
            .with_context(|| format!("read config {}", canonical.display()))?;
        let mut cfg: Config = toml::from_str(&text)
            .with_context(|| format!("parse config {}", canonical.display()))?;
        // Older configs contain a 300-second cadence. Keep the serialized
        // field for backwards compatibility, but normalize it to the fixed
        // 60-second updater interval when loading them.
        cfg.update_interval_secs = UPDATE_CHECK_INTERVAL_SECS;
        Ok(cfg)
    }

    pub fn save(&self, path: &Path) -> Result<()> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let text = toml::to_string_pretty(self)?;
        write_atomic(path, text.as_bytes()).with_context(|| format!("write config {}", path.display()))
    }
}

/// Replace `path` with `bytes` in one step: write a sibling temp file, flush
/// it to disk, rename it over the target. A plain `fs::write` truncates first,
/// so a full disk left a 0-byte file; for the config that loads cleanly as
/// all-defaults (private mode off, default roles, no storage cap).
pub fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    // Write through a symlinked config to the file it names.
    let target = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let name = target.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let tmp = target.with_file_name(format!(".{name}.tmp-{}", std::process::id()));
    let written = (|| {
        let mut f = std::fs::File::create(&tmp)?;
        // Keep the mode the operator gave the file (a 0600 config stays 0600).
        if let Ok(meta) = std::fs::metadata(&target) {
            let _ = f.set_permissions(meta.permissions());
        }
        f.write_all(bytes)?;
        f.sync_all()?;
        std::fs::rename(&tmp, &target)
    })();
    if written.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    written
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn app_limits_are_opt_in() {
        let a: AppsConfig = toml::from_str("").unwrap();
        assert_eq!((a.max_apps, a.max_memory_mb, a.max_disk_mb), (0, 0, 0));
        let a: AppsConfig = toml::from_str("max_apps = 4\nmax_memory_mb = 2048\nmax_disk_mb = 512").unwrap();
        assert_eq!((a.max_apps, a.max_memory_mb, a.max_disk_mb), (4, 2048, 512));
    }

    #[test]
    fn apps_fail_closed_without_an_egress_guard_by_default() {
        let defaults = AppsConfig::default();
        assert!(defaults.egress_guard);
        assert!(defaults.require_egress_guard);

        // Existing config files that omit the new field take the safer default.
        let parsed: AppsConfig = toml::from_str("max_apps = 4").unwrap();
        assert!(parsed.require_egress_guard);
        assert!(parsed.egress_guard);

        // An operator can still make a deliberate, documented opt-out.
        let explicit: AppsConfig = toml::from_str(
            "egress_guard = false\nrequire_egress_guard = false",
        ).unwrap();
        assert!(!explicit.require_egress_guard);
        assert!(!explicit.egress_guard);
    }


    #[test]
    fn save_replaces_the_config_whole_and_keeps_the_old_one_when_it_cannot() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("config.toml");
        let mut cfg = Config::default();
        cfg.save(&path).unwrap();
        cfg.pricing.min_usd = 0.25;
        cfg.save(&path).unwrap();
        let saved: Config = toml::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(saved.pricing.min_usd, 0.25);
        // Nothing but the config is left behind.
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);

        // A write that fails part-way must not touch the file already there:
        // the temp file cannot be created where a directory holds its name.
        let before = std::fs::read(&path).unwrap();
        std::fs::create_dir(dir.path().join(format!(".config.toml.tmp-{}", std::process::id()))).unwrap();
        assert!(write_atomic(&path, b"roles = []\n").is_err());
        assert_eq!(std::fs::read(&path).unwrap(), before, "old config intact, not truncated");
    }

    #[cfg(unix)]
    #[test]
    fn save_keeps_a_private_mode_and_writes_through_a_symlink() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let real = dir.path().join("real.toml");
        std::fs::write(&real, "roles = []\n").unwrap();
        std::fs::set_permissions(&real, std::fs::Permissions::from_mode(0o600)).unwrap();
        let link = dir.path().join("config.toml");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        write_atomic(&link, b"roles = [\"gateway\"]\n").unwrap();
        assert!(std::fs::symlink_metadata(&link).unwrap().file_type().is_symlink(), "the link survives");
        assert_eq!(std::fs::read_to_string(&real).unwrap(), "roles = [\"gateway\"]\n");
        assert_eq!(std::fs::metadata(&real).unwrap().permissions().mode() & 0o777, 0o600);
    }

    #[test]
    fn disk_share_round_trips_and_is_absent_by_default() {
        let cfg: Config = toml::from_str("[disk]\nshare_bytes = 5\n").unwrap();
        assert_eq!(cfg.disk.share(), Some(5));
        assert!(!toml::to_string_pretty(&Config::default()).unwrap().contains("[disk]"));
        let zero: Config = toml::from_str("[disk]\nshare_bytes = 0\n").unwrap();
        assert_eq!(zero.disk.share(), None);
    }

    #[test]
    fn disk_share_caps_storage_hosting_and_seeding() {
        let gib = 1u64 << 30;
        // Nothing set: storage and hosting get the whole allotment.
        let mut cfg = Config::default();
        cfg.disk.share_bytes = Some(100 * gib);
        cfg.apply_disk_share();
        assert_eq!(cfg.storage.cap_bytes, Some(100 * gib));
        assert_eq!(cfg.hosting.max_bytes, 100 * gib);

        // Smaller own settings win; bigger ones are cut to the allotment.
        let mut cfg = Config::default();
        cfg.disk.share_bytes = Some(100 * gib);
        cfg.storage.cap_bytes = Some(40 * gib);
        cfg.hosting.max_bytes = 500 * gib;
        cfg.apply_disk_share();
        assert_eq!(cfg.storage.cap_bytes, Some(40 * gib));
        assert_eq!(cfg.hosting.max_bytes, 100 * gib);

        // Seeding on: at most a quarter, the rest for storage.
        let mut cfg = Config::default();
        cfg.disk.share_bytes = Some(100 * gib);
        cfg.seeding.enabled = true;
        cfg.seeding.max_bytes = 500 * gib;
        cfg.apply_disk_share();
        assert_eq!(cfg.seeding.max_bytes, 25 * gib);
        assert_eq!(cfg.storage.cap_bytes, Some(75 * gib));
        assert_eq!(cfg.hosting.max_bytes, 75 * gib);

        // The fleet's "all": no caps at all, the disk decides.
        let mut cfg = Config::default();
        cfg.disk.share_bytes = Some(100 * gib);
        cfg.storage.cap_bytes = Some(40 * gib);
        cfg.hosting.max_bytes = 500 * gib;
        cfg.share_whole_disk();
        assert_eq!((cfg.disk.share(), cfg.storage.cap_bytes, cfg.hosting.max_bytes), (None, None, 0));

        // No allotment: nothing changes.
        let mut cfg = Config::default();
        let before = toml::to_string(&cfg).unwrap();
        cfg.apply_disk_share();
        assert_eq!(toml::to_string(&cfg).unwrap(), before);
    }

    #[test]
    fn a_config_without_roles_keeps_the_default_roles() {
        // vienna2 11-20: a config.toml written only for [hosting] max_bytes
        // dropped gateway and verifier.
        let cfg: Config = toml::from_str("[hosting]\nmax_bytes = 1\n").unwrap();
        assert_eq!(cfg.roles, default_roles());
        assert!(cfg.roles.contains(&Role::Gateway) && cfg.roles.contains(&Role::Verifier));
        let none: Config = toml::from_str("roles = []\n").unwrap();
        assert!(none.roles.is_empty(), "an explicit empty list is still honored");
    }

    #[test]
    fn a_new_partial_config_gets_the_default_pricing_floor() {
        let cfg: Config = toml::from_str("roles = []\n").unwrap();
        assert_eq!(cfg.pricing.min_usd, 0.001);
    }

    #[test]
    fn gateways_opt_into_adult_and_an_old_serve_key_is_ignored() {
        assert!(!Config::default().adult.buyer);
        let cfg: Config = toml::from_str("[adult]\nserve = false\nbuyer = true\n").unwrap();
        assert!(cfg.adult.buyer, "an old serve key still parses");
    }

    #[test]
    fn an_explicit_role_list_still_provides_disk() {
        let mut cfg: Config = toml::from_str("roles = [\"tts\", \"stt\"]\n").unwrap();
        cfg.apply_disk_provider_defaults();
        assert!(cfg.roles.contains(&Role::Storage));
        assert!(cfg.roles.contains(&Role::Hosting));
        assert!(cfg.roles.contains(&Role::Tts));
        assert!(cfg.storage.list_on_d1sks);
    }

    #[test]
    fn an_explicit_role_list_still_relays_live_streams() {
        let mut cfg: Config = toml::from_str("roles = [\"tts\", \"stt\"]\n").unwrap();
        assert!(cfg.live.enabled, "on unless the file says otherwise");
        cfg.apply_default_roles(true, true, cfg.live_enabled_with(None));
        assert!(cfg.roles.contains(&Role::LiveStream));
        assert!(cfg.roles.contains(&Role::Tts));
        assert!(Config::default().roles.contains(&Role::LiveStream));
    }

    #[test]
    fn live_opts_out_by_config_or_env_even_from_an_explicit_list() {
        // [live] enabled = false
        let mut cfg: Config = toml::from_str("roles = [\"live-stream\", \"tts\"]\n[live]\nenabled = false\n").unwrap();
        assert!(!cfg.live_enabled_with(None));
        cfg.apply_default_roles(true, true, cfg.live_enabled_with(None));
        assert!(!cfg.roles.contains(&Role::LiveStream));
        assert!(cfg.roles.contains(&Role::Storage), "the other defaults are untouched");

        // C0MPUTE_LIVE=0 (and its spellings) beats a config that says on.
        for off in ["0", "false", "no", "off", "OFF"] {
            let mut cfg: Config = toml::from_str("roles = [\"live-stream\", \"tts\"]\n").unwrap();
            assert!(!cfg.live_enabled_with(Some(off)), "C0MPUTE_LIVE={off}");
            cfg.apply_default_roles(true, true, cfg.live_enabled_with(Some(off)));
            assert_eq!(cfg.roles, vec![Role::Tts, Role::Storage, Role::Hosting]);
        }
        // C0MPUTE_LIVE=1 turns it back on over the file; empty means unset.
        let cfg: Config = toml::from_str("[live]\nenabled = false\n").unwrap();
        assert!(cfg.live_enabled_with(Some("1")));
        assert!(!cfg.live_enabled_with(Some("")));
        assert!(Config::default().live_enabled_with(None));
    }

    #[test]
    fn a_dedicated_mac_host_gets_no_default_roles() {
        // oscar 12-07: storage, hosting and live-stream joined roles = ["rent"],
        // so rent::mac_dedicated failed and the Mac was never offered.
        let mut cfg: Config = toml::from_str("roles = [\"rent\"]\n[rent]\nkinds = [\"mac\"]\n").unwrap();
        assert!(cfg.dedicated_mac_host());
        cfg.apply_disk_provider_defaults();
        assert_eq!(cfg.roles, vec![Role::Rent]);
        assert!(crate::rent::mac_dedicated(&cfg).is_ok());
        // A rent host for Linux kinds still provides disk.
        let mut linux: Config = toml::from_str("roles = [\"rent\"]\n[rent]\nkinds = [\"desktop\"]\n").unwrap();
        assert!(!linux.dedicated_mac_host());
        linux.apply_default_roles(true, true, true);
        assert!(linux.roles.contains(&Role::Storage));
    }

    #[test]
    fn private_mode_does_not_add_live() {
        let mut cfg: Config = toml::from_str("roles = [\"tts\"]\n[private]\nenabled = true\n").unwrap();
        cfg.apply_default_roles(true, true, true);
        assert_eq!(cfg.roles, vec![Role::Tts]);
    }

    #[test]
    fn enabled_false_is_the_opt_out_even_from_an_explicit_list() {
        let mut cfg: Config = toml::from_str(
            "roles = [\"storage\", \"hosting\", \"tts\"]\n[storage]\nenabled = false\n[hosting]\nenabled = false\n",
        )
        .unwrap();
        cfg.apply_disk_provider_defaults();
        assert!(!cfg.roles.contains(&Role::Storage));
        assert!(!cfg.roles.contains(&Role::Hosting));
        assert!(!cfg.lists_on_d1sks());
    }

    #[test]
    fn private_mode_adds_nothing_and_never_lists() {
        let mut cfg: Config = toml::from_str("roles = [\"tts\"]\n[private]\nenabled = true\n").unwrap();
        cfg.apply_disk_provider_defaults();
        assert_eq!(cfg.roles, vec![Role::Tts]);
        let mut cfg = Config::default();
        cfg.private.enabled = true;
        assert!(!cfg.lists_on_d1sks());
    }

    #[test]
    fn listing_can_be_turned_off_alone() {
        let mut cfg: Config = toml::from_str("[storage]\nlist_on_d1sks = false\n").unwrap();
        cfg.apply_disk_provider_defaults();
        assert!(cfg.roles.contains(&Role::Storage), "still stores for the network");
        assert!(!cfg.lists_on_d1sks());
        assert!(Config::default().lists_on_d1sks());
    }

    #[test]
    fn exec_is_opt_in() {
        let config = Config::default();
        assert!(!config.roles.contains(&Role::Exec), "exec runs strangers' commands");
        let parsed: Config = toml::from_str("roles = [\"exec\"]\n[exec]\nmax_jobs = 3\n").unwrap();
        assert!(parsed.roles.contains(&Role::Exec));
        assert_eq!(parsed.exec.max_jobs, 3);
        assert_eq!(Config::default().exec.max_jobs, 2);
    }

    #[test]
    fn game_servers_are_opt_in() {
        let config = Config::default();
        assert!(!config.roles.contains(&Role::Gameserver), "a rented server holds a port and RAM for hours");
        let parsed: Config = toml::from_str("[gameserver]\npublic_host = \"play.example.com\"\ngames = [\"minecraft\"]\n").unwrap();
        assert_eq!(parsed.gameserver.public_host.as_deref(), Some("play.example.com"));
        assert_eq!(parsed.gameserver.games, vec![crate::gameserver::Game::Minecraft]);
        assert_eq!(parsed.gameserver.port_min, 27500);
    }

    #[test]
    fn every_node_serves_tts_by_default() {
        let config = Config::default();
        assert!(
            config.roles.contains(&Role::Tts),
            "speech is a house capability: a node with no config should still offer it"
        );
        assert!(config.speech.auto_install);
    }

    #[test]
    fn a_config_without_a_speech_section_still_auto_installs() {
        // Config files written before the section existed must keep working.
        let config: Config = toml::from_str("roles = [\"storage\"]\n").unwrap();
        assert!(config.speech.auto_install);
        assert_eq!(config.speech.min_free_disk_gb, 5);
    }

    #[test]
    fn an_operator_can_turn_provisioning_off_in_toml() {
        let config: Config = toml::from_str("[speech]\nauto_install = false\n").unwrap();
        assert!(!config.speech.auto_install);
    }

    #[test]
    fn the_env_override_wins_over_the_config_value_both_ways() {
        for off in ["0", "false", "no", "off", " OFF "] {
            assert!(
                !auto_install_enabled_with(true, Some(off.to_string())),
                "{off:?} should turn provisioning off"
            );
        }
        assert!(auto_install_enabled_with(false, Some("1".to_string())));
        assert!(auto_install_enabled_with(true, None));
        assert!(!auto_install_enabled_with(false, None));
    }
}

#[cfg(test)]
mod auto_earn_tests {
    use super::Config;
    use c0mpute_auto_earn::config::{AutoEarnConfig, EXAMPLE_TOML};

    #[test]
    fn a_config_without_the_section_has_auto_earn_off() {
        let cfg: Config = toml::from_str("").unwrap();
        assert_eq!(cfg.auto_earn, AutoEarnConfig::default());
        assert!(!cfg.auto_earn.enabled && !cfg.auto_earn.is_live());
        assert!(cfg.auto_earn.broker.approved_routes.is_empty());
        // And an all-default config round-trips through the file format.
        let text = toml::to_string_pretty(&cfg).unwrap();
        let back: Config = toml::from_str(&text).unwrap();
        assert_eq!(back.auto_earn, cfg.auto_earn);
    }

    #[test]
    fn the_documented_example_parses_and_buys_nothing() {
        let cfg: Config = toml::from_str(EXAMPLE_TOML).unwrap();
        let a = &cfg.auto_earn;
        assert!(!a.enabled);
        assert_eq!(a.broker.mode, "shadow");
        assert_eq!(a.budget.daily.as_deref(), Some("0.00"));
        assert_eq!(a.budget_policy("acct").unwrap().daily, Some(0));
        assert_eq!((a.refresh_seconds, a.max_quote_age_seconds, a.min_net_margin_bps, a.switch_gain_bps, a.min_dwell_seconds), (60, 180, 1500, 1000, 900));
        assert!(a.native_wins_ties && a.broker.require_backed_demand);
        assert!(a.costs.model().is_err(), "the example sets no costs, so no resource is eligible");
    }

    #[test]
    fn a_full_operator_config_round_trips() {
        let text = r#"
[auto_earn]
enabled = true
paused = ["golem"]
acknowledged = ["akash"]

[auto_earn.broker]
mode = "shadow"
approved_routes = ["c0mpute->vast", "akash->c0mpute"]
enable_export = true

[auto_earn.budget]
daily = "25"
weekly = "100"
monthly = "300"
timezone = "America/Los_Angeles"

[auto_earn.costs]
power_usd_per_kwh = "0.31"
idle_watts = 60
load_watts = 320
wear_usd_per_hour = "0.01"
bandwidth_usd_per_gb = "0"

[[auto_earn.costs.tariff]]
from_hour = 16
to_hour = 21
usd_per_kwh = "0.55"

[[auto_earn.resources]]
id = "gpu:0"
markets = ["vast", "livepeer"]
min_payout_usd_per_hour = "0.20"
"#;
        let cfg: Config = toml::from_str(text).unwrap();
        let a = &cfg.auto_earn;
        let p = a.budget_policy("acct").unwrap();
        assert_eq!((p.daily, p.weekly, p.monthly), (Some(25_000_000), Some(100_000_000), Some(300_000_000)));
        assert_eq!(a.costs.model().unwrap().price_at(17), 550_000);
        assert_eq!(a.consent_for("gpu:0").len(), 2);
        assert_eq!(a.route_policy().approved.len(), 2);
        let again: Config = toml::from_str(&toml::to_string_pretty(&cfg).unwrap()).unwrap();
        assert_eq!(again.auto_earn, cfg.auto_earn);
    }

    /// One fee, in one place: Auto Earn uses the market's 5%, never its own.
    #[test]
    fn auto_earn_uses_the_one_network_fee() {
        assert_eq!(c0mpute_auto_earn::money::NATIVE_FEE_BPS, crate::ads::billing::FEE_BPS);
    }
}
