//! The eight venues Auto Earn knows: c0mpute itself and the seven external
//! marketplaces, with what was verified about each side of each one.
//!
//! Every fact here carries the official page it was read from and the date.
//! Nothing in this file makes a route live: a route is at best a *candidate*
//! until a separately authorized canary has produced paid work and a
//! reconciled payout (see `routes::Qualification`).

use std::fmt;

use serde::{Deserialize, Serialize};

/// The date the provider documentation and terms below were read.
pub const EVIDENCE_DATE: &str = "2026-12-22";

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Venue {
    C0mpute,
    Livepeer,
    Vast,
    Akash,
    Golem,
    Render,
    Storj,
    Salad,
}

impl Venue {
    /// The seven external marketplaces, in the PRD's delivery order.
    pub const EXTERNAL: [Venue; 7] = [
        Venue::Livepeer,
        Venue::Vast,
        Venue::Akash,
        Venue::Golem,
        Venue::Render,
        Venue::Storj,
        Venue::Salad,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Venue::C0mpute => "c0mpute",
            Venue::Livepeer => "livepeer",
            Venue::Vast => "vast",
            Venue::Akash => "akash",
            Venue::Golem => "golem",
            Venue::Render => "render",
            Venue::Storj => "storj",
            Venue::Salad => "salad",
        }
    }

    pub fn parse(s: &str) -> Option<Venue> {
        match s.trim().to_ascii_lowercase().as_str() {
            "c0mpute" | "native" => Some(Venue::C0mpute),
            "livepeer" => Some(Venue::Livepeer),
            "vast" | "vast.ai" | "vastai" => Some(Venue::Vast),
            "akash" => Some(Venue::Akash),
            "golem" => Some(Venue::Golem),
            "render" | "rendernetwork" => Some(Venue::Render),
            "storj" => Some(Venue::Storj),
            "salad" => Some(Venue::Salad),
            _ => None,
        }
    }

    pub fn is_external(self) -> bool {
        self != Venue::C0mpute
    }
}

impl fmt::Display for Venue {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Exactly what changes hands. Permission for one never implies another.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Product {
    /// A machine, VM or container the buyer controls for a time.
    RawCapacity,
    /// The venue runs a workload class it chooses or brokers; the buyer gets sessions.
    ManagedExecution,
    /// Finished output of a job (rendered frames).
    OutputSale,
    /// Stored bytes behind an object API. Never a host disk.
    ObjectStorage,
}

/// What a purchase on a venue gives us to build on.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Provides {
    DockerGpuInstance,
    ContainerDeployment,
    VmCpuRuntime,
    ManagedSessions,
    RenderJobs,
    ObjectBuckets,
}

/// What selling on a venue requires of the machine behind the offer.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Requires {
    /// A dedicated host we install a daemon on (bare metal or a full VM with a GPU).
    DedicatedGpuHost,
    /// A Kubernetes cluster with a public domain and ingress ports.
    KubernetesCluster,
    /// x86-64 Linux with /dev/kvm.
    KvmHost,
    /// A Linux box with an NVIDIA GPU that can run a long-lived runner process.
    LinuxGpuRunner,
    /// A dedicated, persistent, non-SMR disk.
    PersistentDisk,
    /// A Windows desktop running the vendor's GUI client.
    WindowsDesktopClient,
}

/// How the most we can be charged on the buying side is enforced.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LiabilityBound {
    /// An on-chain escrow or deposit the provider cannot draw past.
    Escrow,
    /// A dedicated prepaid wallet: spend cannot exceed what was put in it.
    IsolatedPrepaidWallet,
    /// Prepaid credit, but the balance can go negative or overage is invoiced.
    PrepaidWithOverage,
    /// Billed in arrears with no customer-set hard cap.
    Postpaid,
    /// We are the supplier on this side: nothing is purchased.
    NotApplicable,
}

impl LiabilityBound {
    /// A provider-enforced hard maximum (PRD section 3.1). A local timer does not count.
    pub fn is_enforceable(self) -> bool {
        matches!(
            self,
            LiabilityBound::Escrow | LiabilityBound::IsolatedPrepaidWallet
        )
    }
}

/// The control surface the provider documents for unattended use.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Control {
    Api,
    SupportedCli,
    Daemon,
    /// A GUI client only: no documented unattended control.
    GuiOnly,
    /// An API exists but access is granted case by case.
    Gated,
}

impl Control {
    pub fn is_unattended(self) -> bool {
        matches!(self, Control::Api | Control::SupportedCli | Control::Daemon)
    }
}

/// Stable reason codes for why a route, an operation or a resource is not active.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Reason {
    SelfTrade,
    TermsProhibitResale,
    TermsProhibitServiceBureau,
    TermsRequireWrittenAgreement,
    TermsRequireOwnedHardware,
    TermsProhibitThirdPartyCompute,
    TermsProhibitCommercialUse,
    TermsUnverified,
    NoEnforceableSpendCap,
    NoUnattendedControl,
    EnrollmentGated,
    NoCashPayout,
    ProductMismatch,
    TechnicallyIncompatible,
    StorageIsNotCompute,
    InterruptibleSupply,
    /// A permissionless protocol with no governing terms: nothing prohibits
    /// the route, and nothing affirmatively grants it either. The operator
    /// must acknowledge that once at setup.
    NeedsOperatorAcknowledgement,
    /// No canary evidence yet: paid external work and a reconciled payout.
    NotQualified,
    EconomicEligibilityUnproven,
    /// The provider verifies the operator's identity before listing (a setup step, done once).
    IdentityVerificationRequired,
    DirectionDisabled,
    RouteNotApproved,
    MarketPaused,
    AdapterBlocked,
}

impl Reason {
    pub fn code(self) -> &'static str {
        match self {
            Reason::SelfTrade => "self_trade",
            Reason::TermsProhibitResale => "terms_prohibit_resale",
            Reason::TermsProhibitServiceBureau => "terms_prohibit_service_bureau",
            Reason::TermsRequireWrittenAgreement => "terms_require_written_agreement",
            Reason::TermsRequireOwnedHardware => "terms_require_owned_hardware",
            Reason::TermsProhibitThirdPartyCompute => "terms_prohibit_third_party_compute",
            Reason::TermsProhibitCommercialUse => "terms_prohibit_commercial_use",
            Reason::TermsUnverified => "terms_unverified",
            Reason::NoEnforceableSpendCap => "no_enforceable_spend_cap",
            Reason::NoUnattendedControl => "no_unattended_control",
            Reason::EnrollmentGated => "enrollment_gated",
            Reason::NoCashPayout => "no_cash_payout",
            Reason::ProductMismatch => "product_mismatch",
            Reason::TechnicallyIncompatible => "technically_incompatible",
            Reason::StorageIsNotCompute => "storage_is_not_compute",
            Reason::InterruptibleSupply => "interruptible_supply",
            Reason::NeedsOperatorAcknowledgement => "needs_operator_acknowledgement",
            Reason::NotQualified => "not_qualified",
            Reason::EconomicEligibilityUnproven => "economic_eligibility_unproven",
            Reason::IdentityVerificationRequired => "identity_verification_required",
            Reason::DirectionDisabled => "direction_disabled",
            Reason::RouteNotApproved => "route_not_approved",
            Reason::MarketPaused => "market_paused",
            Reason::AdapterBlocked => "adapter_blocked",
        }
    }

    /// A reason no setup step or canary can clear: the route stays blocked
    /// until the provider's terms or product change.
    pub fn is_hard_block(self) -> bool {
        !matches!(
            self,
            Reason::NeedsOperatorAcknowledgement
                | Reason::NotQualified
                | Reason::EconomicEligibilityUnproven
                | Reason::IdentityVerificationRequired
                | Reason::DirectionDisabled
                | Reason::RouteNotApproved
                | Reason::MarketPaused
        )
    }
}

impl fmt::Display for Reason {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.code())
    }
}

/// One thing read on an official page.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub struct Evidence {
    pub url: &'static str,
    pub finding: &'static str,
    /// Read on the page on [`EVIDENCE_DATE`]. False when the page was missing,
    /// silent or contradicted another official page.
    pub verified: bool,
}

const fn ev(url: &'static str, finding: &'static str) -> Evidence {
    Evidence {
        url,
        finding,
        verified: true,
    }
}

const fn unverified(url: &'static str, finding: &'static str) -> Evidence {
    Evidence {
        url,
        finding,
        verified: false,
    }
}

/// One side of a venue: us as supplier (export destination) or as buyer (import source).
#[derive(Clone, Copy, Debug, Serialize)]
pub struct Side {
    pub product: Product,
    pub control: Control,
    pub bound: LiabilityBound,
    /// Reasons this side cannot be used at all.
    pub blockers: &'static [Reason],
    /// Caveats that do not block but must be cleared at setup or by a canary.
    pub caveats: &'static [Reason],
    pub payee: &'static str,
    pub payout: &'static str,
    pub evidence: &'static [Evidence],
    /// Facts still missing; each one keeps the side unverified.
    pub missing: &'static [&'static str],
}

#[derive(Clone, Copy, Debug, Serialize)]
pub struct VenueFacts {
    pub venue: Venue,
    /// The provider software version the adapter was written against.
    pub pinned: &'static str,
    pub platform: &'static str,
    /// Us as supplier.
    pub supply: Side,
    pub supply_requires: Requires,
    /// May capacity we rent elsewhere be offered here?
    pub supply_accepts_rented: Option<bool>,
    /// May one account pool third parties' machines?
    pub pooling_permitted: Option<bool>,
    /// Us as buyer.
    pub demand: Side,
    pub demand_provides: Provides,
}

pub const LIVEPEER: VenueFacts = VenueFacts {
    venue: Venue::Livepeer,
    pinned: "livepeer/node v1.0.14 (2026-12-22)",
    platform: "Linux amd64/arm64; NVIDIA only, 4 GB VRAM minimum, driver 525+, CUDA 12+",
    supply: Side {
        product: Product::ManagedExecution,
        control: Control::Daemon,
        bound: LiabilityBound::NotApplicable,
        blockers: &[],
        caveats: &[
            Reason::NeedsOperatorAcknowledgement,
            Reason::EconomicEligibilityUnproven,
        ],
        payee: "the operator's own orchestrator address (operator-direct)",
        payout: "ETH from winning probabilistic tickets redeemed on Arbitrum; LPT inflation rewards tracked apart and never counted as cash",
        evidence: &[
            ev(
                "https://github.com/livepeer/go-livepeer/releases/tag/v0.10.0",
                "go-livepeer is deprecated and no longer supported; security fixes ended on November 30, 2026. The adapter targets livepeer/node, not the go-livepeer orchestrator",
            ),
            ev(
                "https://github.com/livepeer/node/blob/master/docs/http-api.md",
                "per-runner price_info and capacity are set in RunnerConfig or POST /runners/heartbeat; prices are USD per hour or per fixed request",
            ),
            ev(
                "https://github.com/livepeer/node/blob/master/docs/orchestrator.md",
                "heartbeat and exchange-rate updates affect new sessions; existing sessions retain their initial price; DrainTimeout defaults to and is capped at 12 hours",
            ),
            ev(
                "https://github.com/livepeer/node/blob/master/docs/chain.md",
                "livepeer chain orchestrator|stake|ticketbroker ... --output json; transactions dry-run unless --submit",
            ),
            ev(
                "https://docs.livepeer.org/network/guides/orchestrator-activate",
                "active set is the top 100 by stake, no fixed minimum, 1 LPT self-bond, joins next round; the node does not call reward itself",
            ),
            ev(
                "https://www.livepeer.org/terms-of-service",
                "site terms only; no terms document governs protocol use; node repos are MIT",
            ),
        ],
        missing: &[
            "a documented way for an outside controller to change a runner's price or capacity: the heartbeat is the runner's own snapshot and a RunnerConfig change needs a restart that ends every session, so the adapter observes only; exporting to Livepeer needs c0mpute itself to act as a runner",
            "documented field names for `livepeer chain ... --output json` and an output format for redemptions (receipts cannot be read yet)",
            "measured paid sessions, ETH fees and ticket redemption cost on a canary orchestrator",
            "a documented pool or payout-split policy (none found): pooled third-party capacity stays unsupported",
        ],
    },
    supply_requires: Requires::LinuxGpuRunner,
    supply_accepts_rented: Some(true),
    pooling_permitted: None,
    demand: Side {
        product: Product::ManagedExecution,
        control: Control::SupportedCli,
        bound: LiabilityBound::Escrow,
        blockers: &[],
        caveats: &[Reason::NeedsOperatorAcknowledgement],
        payee: "orchestrators, paid in ETH tickets from our TicketBroker deposit",
        payout: "n/a (we pay)",
        evidence: &[
            ev(
                "https://github.com/livepeer/node/blob/master/docs/signer.md",
                "self-run signer funded with `livepeer chain ticketbroker fund --deposit --reserve`; per-request price limits do not cap cumulative spending; the on-chain deposit plus reserve is the ceiling",
            ),
            ev(
                "https://daydream.live/terms",
                "the hosted Daydream API forbids sharing, reselling or sublicensing API access and competing products: the import path uses a self-run signer only, never a hosted gateway",
            ),
            ev(
                "https://livepeer.studio/terms-of-service",
                "Livepeer Studio shut down in December 2026",
            ),
        ],
        missing: &["the TicketBroker unlock period (not on the protocol-parameters page)"],
    },
    demand_provides: Provides::ManagedSessions,
};

pub const VAST: VenueFacts = VenueFacts {
    venue: Venue::Vast,
    pinned: "vastai CLI 1.15.1 (2026-12-17); host daemon version unpublished",
    platform: "Ubuntu Server 22.04 or 24.04; NVIDIA GPUs over 7 GB VRAM, same model; 500 Mbps; public IPv4 with 5 ports per GPU",
    supply: Side {
        product: Product::RawCapacity,
        control: Control::SupportedCli,
        bound: LiabilityBound::NotApplicable,
        blockers: &[],
        caveats: &[Reason::IdentityVerificationRequired],
        payee: "the operator's own, separate, identity-verified host account (operator-direct)",
        payout: "weekly invoices on Fridays, at least 20 USD, by Wise, PayPal or Stripe",
        evidence: &[
            ev(
                "https://docs.vast.ai/host/cli/list-machine.md",
                "vastai list machine ID --price_gpu --price_disk --price_inetu --price_inetd --price_min_bid --min_chunk --end_date; unlist machine; --raw JSON",
            ),
            ev(
                "https://docs.vast.ai/host/hosting-overview.md",
                "changing the price does not change the rate on any existing rental contract; services must be provided until each contract's end date; an offer without an end date remains open indefinitely",
            ),
            ev(
                "https://cloud.vast.ai/host/agreement",
                "provider warrants it is the sole owner of the hardware; hardware stays at the provider; host accounts must be separate from client accounts; KYC is mandatory",
            ),
            ev(
                "https://docs.vast.ai/api-reference/permissions.md",
                "API keys can be scoped to machine_read and machine_write only",
            ),
            ev(
                "https://docs.vast.ai/host/payment.md",
                "payout cadence, minimum and methods",
            ),
            unverified(
                "https://vast.ai/terms",
                "item 18 bars automated access except as authorized in a separate written agreement, while the host CLI and API are officially documented: confirm in writing that host automation through the official CLI is authorized",
            ),
        ],
        missing: &[
            "the host service fee percentage (not published)",
            "whether a listing is hidden while the host daemon is offline",
            "the effect of unlisting on running rentals",
        ],
    },
    supply_requires: Requires::DedicatedGpuHost,
    supply_accepts_rented: Some(false),
    pooling_permitted: Some(false),
    demand: Side {
        product: Product::RawCapacity,
        control: Control::Api,
        bound: LiabilityBound::PrepaidWithOverage,
        blockers: &[
            Reason::TermsProhibitServiceBureau,
            Reason::TermsRequireWrittenAgreement,
            Reason::NoEnforceableSpendCap,
        ],
        caveats: &[],
        payee: "Vast.ai, from prepaid credit",
        payout: "n/a (we pay)",
        evidence: &[
            ev(
                "https://vast.ai/terms",
                "licence is solely for internal business purposes; using the services to provide services as a service bureau is prohibited; automated access needs a separate written agreement (version 2026-09-01)",
            ),
            ev(
                "https://docs.vast.ai/guides/reference/billing.md",
                "prepaid credits; instances stop at zero but a short grace period lets the balance go negative and stopped instances keep accruing storage",
            ),
            ev(
                "https://docs.vast.ai/guides/instances/manage-instances.md",
                "stopped instances continue incurring storage charges; destroy to end billing",
            ),
        ],
        missing: &["a written reseller agreement with Vast.ai"],
    },
    demand_provides: Provides::DockerGpuInstance,
};

pub const AKASH: VenueFacts = VenueFacts {
    venue: Venue::Akash,
    pinned: "akash provider v0.17.0 (2026-12-08), node v2.4.1 (2026-12-16), akt CLI",
    platform: "Kubernetes 1.36 cluster (Ubuntu 24.04 or 26.04), a domain, ports 80/443/8443/8444/30000-32767",
    supply: Side {
        product: Product::RawCapacity,
        control: Control::Daemon,
        bound: LiabilityBound::NotApplicable,
        blockers: &[],
        caveats: &[Reason::NeedsOperatorAcknowledgement],
        payee: "the operator's own provider address (operator-direct)",
        payout: "per-block lease settlement on chain; bid deposit of 500000 uakt per open bid is collateral",
        evidence: &[
            ev(
                "https://akash.network/docs/providers/architecture/bid-engine",
                "bid price by shell script (JSON order in, price per block out) or scale values; biddeposit 500000uakt; bidtimeout 5m",
            ),
            ev(
                "https://akash.network/docs/providers/operations/lease-management",
                "akt query market lease --by provider; akt tx market bid close --owner --dseq --gseq --oseq",
            ),
            ev(
                "https://akash.network/docs/learn/core-concepts/deployments/",
                "a lease runs until its escrow is empty; there is no provider-side maximum duration other than closing the lease",
            ),
            ev(
                "https://akash.network/docs/getting-started/should-i-run-a-provider",
                "spare compute may be physical or cloud",
            ),
            unverified(
                "https://akash.network/roadmap/aep-76/",
                "the settlement asset is stated as ACT in the docs and AKT in AEP-76: read it from chain state before pricing",
            ),
        ],
        missing: &[
            "the documented provider withdraw command and how bid deposits return",
            "the settlement asset (docs and AEP-76 disagree)",
        ],
    },
    supply_requires: Requires::KubernetesCluster,
    supply_accepts_rented: Some(true),
    pooling_permitted: None,
    demand: Side {
        product: Product::RawCapacity,
        control: Control::SupportedCli,
        bound: LiabilityBound::Escrow,
        blockers: &[],
        caveats: &[Reason::NeedsOperatorAcknowledgement],
        payee: "the chosen provider, drawn per block from the deployment escrow",
        payout: "n/a (we pay); unused escrow returns on close",
        evidence: &[
            ev(
                "https://akash.network/docs/developers/deployment/akt/deployments/",
                "akt deploy --deposit --bid-select; akt tx market lease create; akt provider send-manifest; akt close; unused escrow is returned",
            ),
            ev(
                "https://raw.githubusercontent.com/akash-network/console/main/apps/deploy-web/src/pages/terms-of-service/index.tsx",
                "the managed Console forbids resale and service-bureau use: the import path uses a self-custody wallet on chain, never the Console API",
            ),
            ev(
                "https://akash.network/llms.txt",
                "no terms page governs direct chain use",
            ),
        ],
        missing: &[
            "the Akash Console Air terms for self-custody use (not fetched)",
            "transaction fees are paid on top of the escrow deposit (the deposit caps lease payments, not total spend): each fee must be inside the reserved worst case",
        ],
    },
    demand_provides: Provides::ContainerDeployment,
};

pub const GOLEM: VenueFacts = VenueFacts {
    venue: Venue::Golem,
    pinned: "yagna v0.18.2 (2026-11-30), ya-runtime-vm v0.6.0, ya-runtime-wasi v0.4.1",
    platform: "x86-64 Linux with /dev/kvm; CPU workloads only (the NVIDIA runtime is experimental and live-USB only)",
    supply: Side {
        product: Product::RawCapacity,
        control: Control::SupportedCli,
        bound: LiabilityBound::NotApplicable,
        blockers: &[],
        caveats: &[Reason::NeedsOperatorAcknowledgement],
        payee: "the operator's own node account (YA_ACCOUNT, operator-direct)",
        payout: "GLM on Polygon; the requestor pays after the agreement ends, or at negotiated intervals",
        evidence: &[
            ev(
                "https://docs.golem.network/docs/providers/configuration/general",
                "golemsp settings show; golemsp settings set --starting-fee --env-per-hour --cpu-per-hour --cores --memory --disk",
            ),
            ev(
                "https://docs.golem.network/docs/providers/provider-faq",
                "a price change needs a restart and applies only to new agreements: drain before changing",
            ),
            ev(
                "https://github.com/golemfactory/ya-client/blob/master/specs/payment-api.yaml",
                "REST /payment-api/v1 exposes invoices, debitNotes, payments and allocations behind an app-key",
            ),
            ev(
                "https://www.golem.network/uig",
                "the contractual relationship arises only between the Provider and the Requestor",
            ),
        ],
        missing: &[
            "golemsp has no documented JSON output; status parsing is text and unverified",
            "ya-provider shutdown (graceful drain) is in source only, not in the docs",
        ],
    },
    supply_requires: Requires::KvmHost,
    supply_accepts_rented: None,
    pooling_permitted: None,
    demand: Side {
        product: Product::RawCapacity,
        control: Control::SupportedCli,
        bound: LiabilityBound::IsolatedPrepaidWallet,
        blockers: &[Reason::TermsUnverified],
        caveats: &[Reason::NeedsOperatorAcknowledgement],
        payee: "providers, in GLM from the requestor wallet",
        payout: "n/a (we pay)",
        evidence: &[
            ev(
                "https://github.com/golemfactory/ya-client/blob/master/specs/payment-api.yaml",
                "allocations are purely virtual objects in the requestor's database and their timeout is ignored: only a dedicated wallet's balance bounds spend",
            ),
            ev(
                "https://www.golem.network/disclaimer",
                "outputs are fully owned by the Requestor",
            ),
            unverified(
                "https://www.golem.network/uig",
                "a clause about using, processing or distributing digital resources received from the network was seen only in a summary: read the original before any resale",
            ),
        ],
        missing: &[
            "the full text of the User Interaction Guidelines clause on distributing received resources",
        ],
    },
    demand_provides: Provides::VmCpuRuntime,
};

pub const RENDER: VenueFacts = VenueFacts {
    venue: Venue::Render,
    pinned: "Render Network node client (version unpublished; sent by the Render team after approval)",
    platform: "CUDA NVIDIA GPU, driver 566.36+, 6 GB VRAM minimum, 32 GB RAM; the client path implies Windows",
    supply: Side {
        product: Product::OutputSale,
        control: Control::GuiOnly,
        bound: LiabilityBound::NotApplicable,
        blockers: &[
            Reason::EnrollmentGated,
            Reason::NoUnattendedControl,
            Reason::TermsProhibitThirdPartyCompute,
        ],
        caveats: &[],
        payee: "the operator's own wallet",
        payout: "RENDER per epoch (about a week); the price per tier is set by the network",
        evidence: &[
            ev(
                "https://know.rendernetwork.com/general-render-network/what-role-am-i/how-to-get-started-1",
                "operators join through an interest form and are onboarded by the Render team when a slot opens",
            ),
            ev(
                "https://renderfoundation.com/faq",
                "jobs are priced at a fixed OctaneBench rate per tier; no operator price control or bidding interface is documented",
            ),
            ev(
                "https://dispersed.com/node-operator-terms-of-service",
                "no virtual machines or third-party compute without authorisation; no other work on the node while a compute job is in process; only waitlist-approved nodes",
            ),
        ],
        missing: &[
            "any documented node-operator API or CLI for availability, jobs or rewards",
            "the Render Network terms and conditions (page returned no text)",
        ],
    },
    supply_requires: Requires::WindowsDesktopClient,
    supply_accepts_rented: Some(false),
    pooling_permitted: Some(false),
    demand: Side {
        product: Product::OutputSale,
        control: Control::Gated,
        bound: LiabilityBound::IsolatedPrepaidWallet,
        blockers: &[
            Reason::EnrollmentGated,
            Reason::TermsUnverified,
            Reason::TermsProhibitResale,
        ],
        caveats: &[],
        payee: "the Render Network, in prepaid Render Credits (1 EUR each, not withdrawable)",
        payout: "n/a (we pay)",
        evidence: &[
            ev(
                "https://know.rendernetwork.com/the-render-network-api.md",
                "job submission by API exists only once an account is whitelisted for API access",
            ),
            ev(
                "https://dispersed.com/user-terms-of-service",
                "users may not permit access by any third party or use the network for any commercial purpose except as expressly contemplated",
            ),
        ],
        missing: &[
            "API whitelisting",
            "the Render Network terms and conditions",
        ],
    },
    demand_provides: Provides::RenderJobs,
};

pub const STORJ: VenueFacts = VenueFacts {
    venue: Venue::Storj,
    pinned: "storagenode v1.168.0 (2026-12-15)",
    platform: "Linux preferred; one core and one dedicated non-SMR disk of 500 GB or more per node; 99.3% monthly uptime",
    supply: Side {
        product: Product::ObjectStorage,
        control: Control::Daemon,
        bound: LiabilityBound::NotApplicable,
        blockers: &[],
        caveats: &[],
        payee: "the operator's own wallet (operator-direct)",
        payout: "USDC on Ethereum, monthly; 75/50/25% held back in months 1-3/4-6/7-9, half returned at month 16, the rest on graceful exit",
        evidence: &[
            ev(
                "https://storj.dev/node/payouts",
                "rates are set by Storj: 1.35 USD per TB-month stored, 1.00 per TB egress, 1.00 per TB audit and repair (as of 2026-09-01); there is no price control",
            ),
            ev(
                "https://storj.dev/node/faq/held-back-amount",
                "held-back schedule and release",
            ),
            ev(
                "https://storj.dev/node/faq/graceful-exit-guide",
                "storagenode exit-satellite needs a node age of 15 months (temporarily 6), takes about 30 days and cannot be cancelled; a failed exit forfeits the held amount",
            ),
            ev(
                "https://www.storj.io/legal/supplier-terms-conditions",
                "one node per IP address; a node may not be shared or used by anyone other than the node operator; the operator owns or controls the device",
            ),
            unverified(
                "https://raw.githubusercontent.com/storj/storj/main/storagenode/console/consoleserver/server.go",
                "the local read-only API (/api/sno, /api/sno/satellites, /api/sno/estimated-payout, /api/heldamount/...) is in source, not in the documentation; response fields are unverified",
            ),
        ],
        missing: &[
            "documented response fields of the local node API",
            "whether new-node onboarding is open",
        ],
    },
    supply_requires: Requires::PersistentDisk,
    supply_accepts_rented: Some(false),
    pooling_permitted: Some(false),
    demand: Side {
        product: Product::ObjectStorage,
        control: Control::Api,
        bound: LiabilityBound::Postpaid,
        blockers: &[
            Reason::NoEnforceableSpendCap,
            Reason::TermsRequireWrittenAgreement,
        ],
        caveats: &[],
        payee: "Storj, billed monthly in arrears",
        payout: "n/a (we pay)",
        evidence: &[
            ev(
                "https://www.storj.io/legal/terms-of-service",
                "charged monthly on the prior month's usage; rights are non-sublicenseable; a Partner is anyone who buys storage for the purpose of reselling it",
            ),
            ev(
                "https://storj.dev/dcs/pricing/simplified",
                "7 USD per TB-month standard, 7 per TB egress, 5 USD minimum monthly fee, 30-day minimum retention",
            ),
        ],
        missing: &[
            "a customer-set hard spending cap",
            "a partner (reseller) agreement",
        ],
    },
    demand_provides: Provides::ObjectBuckets,
};

pub const SALAD: VenueFacts = VenueFacts {
    venue: Venue::Salad,
    pinned: "Salad app 1.9.32 (2026-12-15)",
    platform: "Windows 10 or 11, dedicated GPU with 4 GB VRAM or more, 16 GB RAM; Linux is a closed beta; no macOS",
    supply: Side {
        product: Product::ManagedExecution,
        control: Control::GuiOnly,
        bound: LiabilityBound::NotApplicable,
        blockers: &[
            Reason::NoUnattendedControl,
            Reason::NoCashPayout,
            Reason::TermsProhibitCommercialUse,
        ],
        caveats: &[],
        payee: "the operator's own Salad account",
        payout: "Salad Balance: reward points with no cash value, redeemable for gift cards, PayPal or prepaid cards within daily limits",
        evidence: &[
            ev(
                "https://salad.com/terms/chefs/",
                "reward points have no cash value; no use for any commercial purpose or for the benefit of any third party; no virtual machines or computers you do not own without written permission; one account per person",
            ),
            ev(
                "https://support.salad.com/faq/jobs/how-estimated-earnings-work",
                "estimated earnings are a projection from the last few minutes, not a promise",
            ),
            ev(
                "https://support.salad.com/guides/using-salad/how-to-enable-auto-start",
                "the only controls are GUI settings (auto start, pause, workload preferences); no CLI or API is documented",
            ),
        ],
        missing: &[
            "any documented unattended control",
            "a verified cash redemption path",
        ],
    },
    supply_requires: Requires::WindowsDesktopClient,
    supply_accepts_rented: Some(false),
    pooling_permitted: Some(false),
    demand: Side {
        product: Product::RawCapacity,
        control: Control::Api,
        bound: LiabilityBound::PrepaidWithOverage,
        blockers: &[
            Reason::TermsProhibitResale,
            Reason::NoEnforceableSpendCap,
            Reason::InterruptibleSupply,
        ],
        caveats: &[],
        payee: "SaladCloud, from prepaid credit",
        payout: "n/a (we pay)",
        evidence: &[
            ev(
                "https://salad.com/terms/saladcloud/",
                "operating a marketplace or service that resells raw SaladCloud compute is prohibited; selling your own applications, APIs and inference services that run on SaladCloud is permitted",
            ),
            ev(
                "https://docs.salad.com/general/explanation/billing.md",
                "prepaid, but at zero usage is shut down as soon as possible and overage is invoiced the following month: the balance is not a hard cap",
            ),
            ev(
                "https://docs.salad.com/container-engine/explanation/core-concepts/overview.md",
                "nodes are individually owned PCs; lower-priority instances can be replaced and restart with an empty disk",
            ),
        ],
        missing: &[
            "a provider-enforced spending cap",
            "a written agreement for any resale under our brand",
        ],
    },
    demand_provides: Provides::ContainerDeployment,
};

pub fn facts(venue: Venue) -> Option<&'static VenueFacts> {
    match venue {
        Venue::C0mpute => None,
        Venue::Livepeer => Some(&LIVEPEER),
        Venue::Vast => Some(&VAST),
        Venue::Akash => Some(&AKASH),
        Venue::Golem => Some(&GOLEM),
        Venue::Render => Some(&RENDER),
        Venue::Storj => Some(&STORJ),
        Venue::Salad => Some(&SALAD),
    }
}

/// Can something bought as `provides` be the machine a `requires` listing needs?
pub fn can_host(provides: Provides, requires: Requires) -> bool {
    matches!(
        (provides, requires),
        (Provides::DockerGpuInstance, Requires::LinuxGpuRunner)
            | (Provides::ContainerDeployment, Requires::LinuxGpuRunner)
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_external_venue_has_facts_with_evidence_on_both_sides() {
        for v in Venue::EXTERNAL {
            let f = facts(v).unwrap();
            assert_eq!(f.venue, v);
            assert!(!f.pinned.is_empty());
            assert!(
                !f.supply.evidence.is_empty(),
                "{v}: supply side has no evidence"
            );
            assert!(
                !f.demand.evidence.is_empty(),
                "{v}: demand side has no evidence"
            );
            for e in f.supply.evidence.iter().chain(f.demand.evidence) {
                assert!(e.url.starts_with("https://"), "{v}: {}", e.url);
                assert!(!e.finding.is_empty());
            }
            assert_eq!(Venue::parse(v.as_str()), Some(v));
        }
        assert!(facts(Venue::C0mpute).is_none());
        assert_eq!(Venue::parse("native"), Some(Venue::C0mpute));
        assert_eq!(Venue::parse("nope"), None);
    }

    #[test]
    fn a_side_we_buy_on_without_a_hard_cap_is_blocked_for_it() {
        for v in Venue::EXTERNAL {
            let d = &facts(v).unwrap().demand;
            if !d.bound.is_enforceable() {
                assert!(
                    d.blockers.contains(&Reason::NoEnforceableSpendCap),
                    "{v}: an uncapped buying side must be blocked"
                );
            }
            assert_eq!(
                facts(v).unwrap().supply.bound,
                LiabilityBound::NotApplicable
            );
        }
    }

    #[test]
    fn gui_only_clients_are_never_automated() {
        for v in Venue::EXTERNAL {
            let s = &facts(v).unwrap().supply;
            if !s.control.is_unattended() {
                assert!(s.blockers.contains(&Reason::NoUnattendedControl), "{v}");
            }
        }
    }
}
