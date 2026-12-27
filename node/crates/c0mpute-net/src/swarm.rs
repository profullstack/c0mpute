//! libp2p swarm for c0mpute.
//!
//! Phase 1 surface:
//!   - tcp + noise + yamux transport
//!   - kad DHT under `/c0mpute/kad/1.0.0` for peer + content discovery
//!   - identify + ping for housekeeping
//!   - request/response under `/c0mpute/chunk-fetch/1.0.0` for chunk bytes
//!   - request/response under `/c0mpute/rpc/1.0.0`: small named-service
//!     calls between peers (secure-chat mailboxes use it); services register
//!     an [`RpcHandler`] with [`Libp2pNetwork::register_rpc`]
//!   - NAT traversal on every node: AutoNAT (am I dialable?), circuit relay
//!     v2 server (a publicly reachable node relays for others) and client (a
//!     node behind NAT reserves a slot on up to [`MAX_RELAY_RESERVATIONS`]
//!     public relays and is reachable at `<relay>/p2p/<relay>/p2p-circuit/p2p/<us>`),
//!     and DCUtR, which upgrades a relayed connection to a direct one by hole
//!     punching. See docs/protocol/relay.md.
//!
//! The swarm runs on a tokio task; the `Network` trait impl talks to it
//! through mpsc channels.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail};
use async_trait::async_trait;
use c0mpute_proto::{ChunkRequest, Hash};
use futures::StreamExt;
use libp2p::{
    Multiaddr, PeerId, StreamProtocol, autonat, connection_limits, dcutr, gossipsub, identify,
    identity, kad, mdns,
    multiaddr::Protocol, ping, relay, request_response,
    core::transport::ListenerId,
    swarm::{
        ConnectionId, NetworkBehaviour, SwarmEvent,
        dial_opts::{DialOpts, PeerCondition},
    },
};
use tokio::sync::{Mutex, broadcast, mpsc, oneshot, watch};
use tracing::{debug, info, warn};

use crate::{ChunkSource, Network, identity as id_mod};

const KAD_PROTOCOL: StreamProtocol = StreamProtocol::new("/c0mpute/kad/1.0.0");
/// How many chunks this node announces as their provider. libp2p's default
/// is 1024 and nothing ever stops providing, so a node that hosts apps and
/// sites filled it within a day and every later `announce` failed, which
/// failed every chat answer after it was generated ("the store cannot contain
/// any more provider records") and put inference into its failure backoff
/// (inference.vienna 2026-12-14/15: zero chat bids network-wide).
const KAD_MAX_PROVIDED_KEYS: usize = 65_536;
const FETCH_PROTOCOL: StreamProtocol = StreamProtocol::new("/c0mpute/chunk-fetch/1.0.0");
/// Same request, but the chunk travels as a CBOR byte string. Version 1 sends
/// it as an array of integers: about 1.9x the bytes on the wire and slow to
/// decode, which halved every chunk transfer. Peers that do not speak 2 are
/// asked over 1.
const FETCH2_PROTOCOL: StreamProtocol = StreamProtocol::new("/c0mpute/chunk-fetch/2.0.0");
const RPC_PROTOCOL: StreamProtocol = StreamProtocol::new("/c0mpute/rpc/1.0.0");
/// Largest RPC request body accepted.
pub const RPC_MAX_REQUEST: u64 = 1024 * 1024;
/// Largest RPC response body accepted.
pub const RPC_MAX_RESPONSE: u64 = 8 * 1024 * 1024;

/// Serves one named RPC service (see [`Libp2pNetwork::register_rpc`]).
#[async_trait]
pub trait RpcHandler: Send + Sync + 'static {
    /// Answer a request from `peer`. `Err` is sent back as an error string.
    async fn handle(&self, peer: PeerId, body: Vec<u8>) -> std::result::Result<Vec<u8>, String>;
}

type RpcHandlers = Arc<std::sync::RwLock<HashMap<String, Arc<dyn RpcHandler>>>>;

/// RPC service that hands one pubsub message straight to a peer, which
/// delivers it to its own subscribers exactly as if it had arrived on the
/// gossip mesh, attributed to the (authenticated) calling peer. Auction
/// traffic between a buyer and a bidder (bids, accepts, receipts) goes this
/// way as well as over gossipsub: the mesh drops messages while it re-forms
/// (every restart, every mDNS flap), and a lost bid is a failed auction.
pub const DIRECT_SERVICE: &str = "c0mpute.direct.v1";

/// Only job-dispatch topics may be delivered directly: everything else stays
/// gossip-only.
pub const DIRECT_TOPIC_PREFIX: &str = "c0mpute/jobs/";

fn mdns_disabled() -> bool {
    std::env::var("C0MPUTE_DISABLE_MDNS").is_ok_and(|v| !v.is_empty() && v != "0")
}

/// `C0MPUTE_DISABLE_RELAY=1` stops this node from reserving relay slots
/// (tests that want only direct connections). The relay server, DCUtR and
/// AutoNAT stay on: every node offers them.
fn relay_client_disabled() -> bool {
    std::env::var("C0MPUTE_DISABLE_RELAY").is_ok_and(|v| !v.is_empty() && v != "0")
}

/// `C0MPUTE_RELAY_ALLOW_PRIVATE=1` lets a node reserve on a relay that has
/// only private or loopback addresses. Tests only: on a real network a
/// private relay address is unreachable for everyone else.
fn relay_allow_private() -> bool {
    std::env::var("C0MPUTE_RELAY_ALLOW_PRIVATE").is_ok_and(|v| !v.is_empty() && v != "0")
}

/// Relays a node behind NAT reserves a slot on at once. Two, so losing one
/// relay never leaves the node unreachable.
pub const MAX_RELAY_RESERVATIONS: usize = 2;

/// Relay server limits. libp2p's defaults (2 min, 128 KiB per circuit) fit
/// hole-punch coordination only; a job result has to be able to cross a
/// relayed connection when hole punching fails.
/// Relay server limits. `ready` is true while this node has a confirmed
/// external address: a reservation hands the client our external addresses,
/// so with none it is useless (the client fails with
/// `NoAddressesInReservation`) and is refused up front instead.
fn relay_server_config(ready: Arc<std::sync::atomic::AtomicBool>) -> relay::Config {
    let mut cfg = relay::Config {
        max_reservations: 256,
        max_reservations_per_peer: 4,
        reservation_duration: Duration::from_secs(60 * 60),
        max_circuits: 64,
        max_circuits_per_peer: 8,
        max_circuit_duration: Duration::from_secs(10 * 60),
        max_circuit_bytes: 32 * 1024 * 1024,
        ..relay::Config::default()
    };
    cfg.reservation_rate_limiters.push(Box::new(
        // web_time::Instant is std's Instant off wasm.
        move |_peer: PeerId, _addr: &Multiaddr, _now: std::time::Instant| {
            ready.load(std::sync::atomic::Ordering::Relaxed)
        },
    ));
    cfg
}

/// After AutoNAT last said Public, a Private verdict is trusted only once
/// this long has passed: one probe server that cannot dial back (it sits
/// behind NAT itself) flipped public nodes to Private and set them
/// reserving relays they did not need.
pub const PUBLIC_GRACE: Duration = Duration::from_secs(30 * 60);

/// Whether this node counts as publicly reachable: an operator-declared
/// external address, AutoNAT's current verdict, or a Public verdict within
/// [`PUBLIC_GRACE`].
pub fn effectively_public(declared: bool, nat_public: bool, since_last_public: Option<Duration>) -> bool {
    declared || nat_public || since_last_public.is_some_and(|d| d < PUBLIC_GRACE)
}

/// How long to leave a relay alone after its reservation closed with
/// `reason` (its Debug text). A relay with no external address will not get
/// one soon: hours, not minutes.
pub fn relay_backoff(reason: &str) -> Duration {
    if reason.contains("NoAddressesInReservation") {
        Duration::from_secs(6 * 60 * 60)
    } else {
        RELAY_RETRY_AFTER
    }
}

/// Whether `addr` names a globally routable IP: not loopback, private,
/// link-local, CGNAT, unspecified, documentation or unique-local. DNS names
/// count as public. A relay is only worth a reservation if others can dial it.
pub fn is_public_addr(addr: &Multiaddr) -> bool {
    for p in addr.iter() {
        match p {
            Protocol::Ip4(ip) => {
                let o = ip.octets();
                let cgnat = o[0] == 100 && (o[1] & 0xc0) == 64;
                let bench = o[0] == 198 && (o[1] == 18 || o[1] == 19);
                return !(ip.is_loopback()
                    || ip.is_private()
                    || ip.is_link_local()
                    || ip.is_unspecified()
                    || ip.is_broadcast()
                    || ip.is_documentation()
                    || ip.is_multicast()
                    || cgnat
                    || bench
                    || o[0] == 0);
            }
            Protocol::Ip6(ip) => {
                let seg = ip.segments();
                let unique_local = (seg[0] & 0xfe00) == 0xfc00;
                let link_local = (seg[0] & 0xffc0) == 0xfe80;
                let doc = seg[0] == 0x2001 && seg[1] == 0x0db8;
                return !(ip.is_loopback() || ip.is_unspecified() || ip.is_multicast() || unique_local || link_local || doc);
            }
            Protocol::Dns(_) | Protocol::Dns4(_) | Protocol::Dns6(_) | Protocol::Dnsaddr(_) => return true,
            _ => {}
        }
    }
    false
}

/// `addr` as a plain dialable TCP address, `/ip4|ip6|dns*/../tcp/<port>`,
/// or None for anything else (a circuit address, QUIC, a bare IP). A
/// trailing `/p2p/<id>` is dropped.
pub fn plain_tcp_addr(addr: &Multiaddr) -> Option<Multiaddr> {
    let mut parts = addr.iter();
    let host = parts.next()?;
    if !matches!(host, Protocol::Ip4(_) | Protocol::Ip6(_) | Protocol::Dns(_) | Protocol::Dns4(_) | Protocol::Dns6(_)) {
        return None;
    }
    let port = parts.next()?;
    if !matches!(port, Protocol::Tcp(_)) {
        return None;
    }
    // Only a trailing `/p2p/<id>` may follow; anything else (a circuit,
    // a websocket) is not a plain TCP address of this peer.
    match (parts.next(), parts.next()) {
        (None, _) | (Some(Protocol::P2p(_)), None) => Some(Multiaddr::empty().with(host).with(port)),
        _ => None,
    }
}

/// Whether a node should reserve a slot on one more relay: relaying is not
/// turned off, AutoNAT has not shown us publicly reachable, and we hold fewer
/// than [`MAX_RELAY_RESERVATIONS`] (pending ones included).
pub fn wants_relay_reservation(disabled: bool, nat_public: bool, held: usize) -> bool {
    !disabled && !nat_public && held < MAX_RELAY_RESERVATIONS
}

/// Public addresses from a `C0MPUTE_P2P_EXTERNAL`-style list
/// (comma-separated multiaddrs), any `/p2p/<id>` suffix dropped. Private or
/// unparsable entries are ignored.
pub fn external_from_env(raw: Option<&str>) -> Vec<Multiaddr> {
    raw.unwrap_or("")
        .split(',')
        .map(str::trim)
        .filter_map(|s| s.parse::<Multiaddr>().ok())
        .filter(is_public_addr)
        .filter_map(|a| plain_tcp_addr(&a))
        .collect()
}

/// Whether any of a node's external addresses reaches it directly. A circuit
/// address (`.../p2p-circuit`, confirmed when our own relay reservation is
/// accepted) does not count: a firewalled node holding only that would open
/// its relay to reservations nobody can dial.
pub fn has_direct_external<'a>(addrs: impl IntoIterator<Item = &'a Multiaddr>) -> bool {
    addrs.into_iter().any(|a| !a.iter().any(|p| p == Protocol::P2pCircuit))
}

/// The circuit listen address that reserves a slot on `relay` at `relay_addr`.
pub fn circuit_listen_addr(relay_addr: &Multiaddr, relay: PeerId) -> Multiaddr {
    relay_addr.clone().with(Protocol::P2p(relay)).with(Protocol::P2pCircuit)
}

/// `[u16 BE topic length][topic][payload]`.
fn encode_direct(topic: &str, payload: &[u8]) -> Vec<u8> {
    let t = topic.as_bytes();
    let mut out = Vec::with_capacity(2 + t.len() + payload.len());
    out.extend_from_slice(&(t.len().min(u16::MAX as usize) as u16).to_be_bytes());
    out.extend_from_slice(&t[..t.len().min(u16::MAX as usize)]);
    out.extend_from_slice(payload);
    out
}

fn decode_direct(body: &[u8]) -> Option<(String, Vec<u8>)> {
    let len = u16::from_be_bytes([*body.first()?, *body.get(1)?]) as usize;
    let topic = std::str::from_utf8(body.get(2..2 + len)?).ok()?.to_string();
    Some((topic, body[2 + len..].to_vec()))
}

/// Serves [`DIRECT_SERVICE`]: re-emits the message on the local gossip
/// stream with `source` = the peer that sent it. The peer id comes from the
/// noise handshake, so it is as authenticated as a signed gossip source.
struct DirectHandler {
    gossip_tx: broadcast::Sender<GossipMessage>,
}

#[async_trait]
impl RpcHandler for DirectHandler {
    async fn handle(&self, peer: PeerId, body: Vec<u8>) -> std::result::Result<Vec<u8>, String> {
        let (topic, data) = decode_direct(&body).ok_or("malformed direct message")?;
        if !topic.starts_with(DIRECT_TOPIC_PREFIX) {
            return Err(format!("{topic}: not deliverable directly"));
        }
        let _ = self.gossip_tx.send(GossipMessage {
            topic,
            source: Some(peer),
            data,
        });
        Ok(Vec::new())
    }
}
const IDENTIFY_PROTOCOL: &str = "/c0mpute/id/1.0.0";

/// Most connections kept open to one peer. One direct connection is the
/// norm; a relayed one beside it while DCUtR upgrades, and a simultaneous
/// dial from each side, still fit. Without a cap a worker that re-dialed its
/// buyer after every job held 1010 sockets to the infernet gateway and ran out
/// of file descriptors (Vast 3060, 2026-12-01).
pub const MAX_CONNECTIONS_PER_PEER: u32 = 4;
/// Most established connections in total.
pub const MAX_CONNECTIONS_TOTAL: u32 = 4096;
/// Most connections being set up at once, each way.
pub const MAX_PENDING_CONNECTIONS: u32 = 256;

fn connection_limits() -> connection_limits::ConnectionLimits {
    connection_limits::ConnectionLimits::default()
        .with_max_established_per_peer(Some(MAX_CONNECTIONS_PER_PEER))
        .with_max_established(Some(MAX_CONNECTIONS_TOTAL))
        .with_max_pending_incoming(Some(MAX_PENDING_CONNECTIONS))
        .with_max_pending_outgoing(Some(MAX_PENDING_CONNECTIONS))
}

/// What [`Libp2pNetwork::dial`] does with an address.
#[derive(Debug, PartialEq, Eq)]
enum DialPlan {
    /// Already connected well enough: dial nothing.
    Skip,
    /// Dial it; `Some(peer)` when the address names the peer, so the swarm
    /// does not start a second dial to a peer it is already dialing.
    Dial(Option<PeerId>),
}

/// The peer an address ends in (`.../p2p/<peer>`, also after `/p2p-circuit`).
fn addr_peer(addr: &Multiaddr) -> Option<PeerId> {
    match addr.iter().last() {
        Some(Protocol::P2p(peer)) => Some(peer),
        _ => None,
    }
}

/// Decide a dial to `addr` given the connections open to the peer it names
/// (connection id -> relayed). A peer we already hold a direct connection to
/// is not dialed again, nor is a relayed address to a peer we are connected
/// to at all; only a direct address to a peer reached through a relay is
/// worth a second connection. Before this every finished job dialed each of
/// the buyer's addresses, opening two more connections to a buyer it was
/// already connected to; nothing ever closed them (gossipsub and Kad keep
/// every connection busy), so they piled up at ~250/hour.
fn dial_plan(addr: &Multiaddr, open: Option<&HashMap<ConnectionId, bool>>) -> DialPlan {
    let Some(peer) = addr_peer(addr) else {
        return DialPlan::Dial(None);
    };
    let open = open.filter(|o| !o.is_empty());
    let Some(open) = open else {
        return DialPlan::Dial(Some(peer));
    };
    let has_direct = open.values().any(|relayed| !relayed);
    let addr_relayed = addr.iter().any(|p| matches!(p, Protocol::P2pCircuit));
    if has_direct || addr_relayed {
        DialPlan::Skip
    } else {
        DialPlan::Dial(Some(peer))
    }
}

/// The relayed connections to close once a peer is also reached directly
/// (connection id -> relayed). libp2p-stream opens a stream on a random
/// connection to the peer, so a relayed one left beside the direct one
/// carried about half of all desktop and shell sessions over a circuit with
/// seconds of round trip that ends after 10 minutes or 32 MiB (issue #799).
/// Nothing when there is no direct connection: the relay is the only way.
fn redundant_relayed(open: &HashMap<ConnectionId, bool>) -> Vec<ConnectionId> {
    if !open.values().any(|relayed| !relayed) {
        return Vec::new();
    }
    let mut ids: Vec<ConnectionId> = open.iter().filter(|(_, relayed)| **relayed).map(|(id, _)| *id).collect();
    ids.sort_unstable();
    ids
}

/// Keep the node on the network: when it holds no connection to any
/// bootstrap seed, redial them on [`crate::reconnect::Backoff`] (1 s
/// doubling to 5 min, jittered; at the cap it keeps retrying every ~5 min
/// for as long as the node runs). Each attempt dials ONE address per seed,
/// only when no dial to that seed is already under way (a stale dial is
/// never stacked), then waits [`crate::reconnect::DIAL_SETTLE`] for it to
/// land: a few SYNs per seed host per minute at most, far below what an IDS
/// counts as a flood or a scan. A reconnect after a loss bumps `reconnects`.
async fn reconnect_loop(
    cmd: mpsc::WeakSender<Cmd>,
    seeds: Vec<crate::reconnect::SeedGroup>,
    reconnects: Arc<watch::Sender<u64>>,
    ban_note: Arc<std::sync::Mutex<Option<String>>>,
) {
    use crate::reconnect::{Backoff, DIAL_SETTLE, STABLE_AFTER, STARTUP_GRACE, human};
    async fn connected(tx: &mpsc::Sender<Cmd>, seeds: &[crate::reconnect::SeedGroup]) -> bool {
        let named: Vec<PeerId> = seeds.iter().filter_map(|s| s.peer).collect();
        if named.is_empty() {
            let (r, rx) = oneshot::channel();
            if tx.send(Cmd::ConnectedPeers { reply: r }).await.is_err() {
                return false;
            }
            return rx.await.map(|v| !v.is_empty()).unwrap_or(false);
        }
        for peer in named {
            let (r, rx) = oneshot::channel();
            if tx.send(Cmd::IsConnected { peer, reply: r }).await.is_err() {
                return false;
            }
            if rx.await.unwrap_or(false) {
                return true;
            }
        }
        false
    }

    // The start-up dials get a moment before the loop calls them lost.
    tokio::time::sleep(STARTUP_GRACE).await;
    let mut backoff = Backoff::default();
    let mut up_since: Option<tokio::time::Instant> = None;
    let mut lost = false;
    let mut round: usize = 0;
    loop {
        let Some(tx) = cmd.upgrade() else { return };
        if connected(&tx, &seeds).await {
            let since = *up_since.get_or_insert_with(tokio::time::Instant::now);
            if lost {
                lost = false;
                reconnects.send_modify(|n| *n += 1);
                info!(attempts = backoff.attempt(), "reconnected to the network seeds; re-registering");
            }
            if since.elapsed() >= STABLE_AFTER {
                backoff.reset();
            }
            drop(tx);
            tokio::time::sleep(Duration::from_secs(2)).await;
            continue;
        }
        up_since = None;
        if !lost {
            info!("no connection to any network seed; reconnecting with backoff");
            lost = true;
        }
        let wait = backoff.next_delay();
        let note = ban_note.lock().ok().and_then(|n| n.clone());
        match note {
            Some(reason) => warn!("banned by network operator: {reason}, retrying in {}", human(wait)),
            None => info!(attempt = backoff.attempt(), "network seeds unreachable, retrying in {}", human(wait)),
        }
        drop(tx);
        tokio::time::sleep(wait).await;
        let Some(tx) = cmd.upgrade() else { return };
        for seed in &seeds {
            let Some(addr) = seed.pick(round) else { continue };
            let (r, rx) = oneshot::channel();
            if tx.send(Cmd::Dial { addr: addr.clone(), reply: r }).await.is_err() {
                return;
            }
            if let Ok(Err(e)) = rx.await {
                debug!(%addr, err = %e, "reconnect: seed dial not started");
            }
        }
        round = round.wrapping_add(1);
        // Let the dials land before judging the attempt.
        let settle = tokio::time::Instant::now() + DIAL_SETTLE;
        while tokio::time::Instant::now() < settle {
            if connected(&tx, &seeds).await {
                break;
            }
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
    }
}

/// What the swarm task accepts from the public API.
enum Cmd {
    Listen {
        addr: Multiaddr,
        reply: oneshot::Sender<Result<()>>,
    },
    Dial {
        addr: Multiaddr,
        reply: oneshot::Sender<Result<()>>,
    },
    /// Make sure there is a connection to `peer`, dialing it by id (Kad and
    /// identify supply its addresses).
    Connect {
        peer: PeerId,
        reply: oneshot::Sender<Result<()>>,
    },
    IsConnected {
        peer: PeerId,
        reply: oneshot::Sender<bool>,
    },
    /// Whether a direct (not relayed) connection to `peer` is open.
    HasDirect {
        peer: PeerId,
        reply: oneshot::Sender<bool>,
    },
    /// How many connections are open to `peer`.
    ConnectionCount {
        peer: PeerId,
        reply: oneshot::Sender<usize>,
    },
    PeerAddrs {
        peer: PeerId,
        reply: oneshot::Sender<Vec<Multiaddr>>,
    },
    ConnectedAddrs {
        reply: oneshot::Sender<HashMap<PeerId, Vec<Multiaddr>>>,
    },
    /// Teach Kad an address for `peer` (learned from gossip), so a later
    /// dial or fetch by peer id can reach it.
    AddAddress {
        peer: PeerId,
        addr: Multiaddr,
    },
    /// Declare `addr` a confirmed public address of ours (an operator-set
    /// external address): relays serve from it and we stop reserving relays.
    AddExternal {
        addr: Multiaddr,
    },
    /// Our own dialable addresses: confirmed external ones, then listeners.
    Advertised {
        reply: oneshot::Sender<Vec<Multiaddr>>,
    },
    Announce {
        hash: Hash,
        reply: oneshot::Sender<Result<()>>,
    },
    Fetch {
        req: ChunkRequest,
        reply: oneshot::Sender<Result<Vec<u8>>>,
    },
    FetchFrom {
        peer: PeerId,
        req: ChunkRequest,
        reply: oneshot::Sender<Result<Vec<u8>>>,
    },
    Addrs {
        reply: oneshot::Sender<Vec<Multiaddr>>,
    },
    Rpc {
        peer: PeerId,
        service: String,
        body: Vec<u8>,
        reply: oneshot::Sender<Result<Vec<u8>>>,
    },
    RpcRespond {
        channel: request_response::ResponseChannel<RpcResponse>,
        resp: RpcResponse,
    },
    FetchRespond {
        channel: request_response::ResponseChannel<FetchResponse>,
        resp: FetchResponse,
    },
    Fetch2Respond {
        channel: request_response::ResponseChannel<FetchResponse2>,
        resp: FetchResponse2,
    },
    ConnectedPeers {
        reply: oneshot::Sender<Vec<PeerId>>,
    },
    Publish {
        topic: String,
        payload: Vec<u8>,
        reply: oneshot::Sender<Result<()>>,
    },
    Subscribe {
        topic: String,
        reply: oneshot::Sender<Result<()>>,
    },
    /// DHT crawl primitive: ask Kad for peers closest to `key`, used
    /// by the status aggregator to actively walk the keyspace and
    /// surface peers that haven't recently published on subscribed
    /// gossipsub topics. Bitmagnet-style.
    KadFindNode {
        key: Vec<u8>,
        reply: oneshot::Sender<()>,
    },
    /// Look `peer` up in the DHT and learn its addresses.
    FindPeer {
        peer: PeerId,
        reply: oneshot::Sender<Vec<Multiaddr>>,
    },
    /// Replace the network operator's ban/kick list (peer ids or 8-character
    /// board ids). Matching peers are disconnected now and on every new
    /// connection; their gossip is dropped. Replies with how many connected
    /// peers were dropped.
    SetBans {
        patterns: Vec<String>,
        reply: oneshot::Sender<usize>,
    },
}

/// A gossipsub message delivered to a subscribed topic.
#[derive(Clone, Debug)]
pub struct GossipMessage {
    pub topic: String,
    pub source: Option<PeerId>,
    pub data: Vec<u8>,
}

/// Public configuration knobs.
#[derive(Clone)]
pub struct NetworkConfig {
    /// Directory holding the persistent identity key.
    pub identity_dir: PathBuf,
    /// Join as this key instead of the one in `identity_dir` (which then
    /// only holds the job secret). For a caller whose peer id must be a key
    /// it derives, like an app owner's account key.
    pub keypair: Option<identity::Keypair>,
    /// Bootstrap peers to dial on startup.
    pub bootstrap: Vec<Multiaddr>,
    /// libp2p listen addresses. Default: `/ip4/0.0.0.0/tcp/0` (random port).
    pub listen: Vec<Multiaddr>,
    /// Optional local chunk source — when peers request a chunk we hold,
    /// we serve it from here. None = serve nothing (read-only client).
    pub local_source: Option<Arc<dyn ChunkSource>>,
    /// Reserve slots on circuit relays when not publicly reachable, so
    /// peers can dial us through them (on by default; also off with
    /// `C0MPUTE_DISABLE_RELAY=1`). A node that only dials out, like the
    /// Scallion SOCKS5 client, turns it off: a reservation would make it
    /// reachable, and listed, at a public circuit address.
    pub relay_reservations: bool,
}

impl NetworkConfig {
    pub fn for_dir(identity_dir: impl Into<PathBuf>) -> Self {
        Self {
            identity_dir: identity_dir.into(),
            keypair: None,
            bootstrap: vec![],
            listen: vec!["/ip4/0.0.0.0/tcp/0".parse().unwrap()],
            local_source: None,
            relay_reservations: true,
        }
    }

    /// Never reserve a relay slot (see [`Self::relay_reservations`]).
    pub fn without_relay_reservations(mut self) -> Self {
        self.relay_reservations = false;
        self
    }

    pub fn with_keypair(mut self, keypair: identity::Keypair) -> Self {
        self.keypair = Some(keypair);
        self
    }

    pub fn with_bootstrap(mut self, addrs: Vec<Multiaddr>) -> Self {
        self.bootstrap = addrs;
        self
    }

    pub fn with_listen(mut self, addrs: Vec<Multiaddr>) -> Self {
        self.listen = addrs;
        self
    }

    pub fn with_local_source(mut self, src: Arc<dyn ChunkSource>) -> Self {
        self.local_source = Some(src);
        self
    }
}

/// `Network` trait impl backed by a real libp2p Swarm.
pub struct Libp2pNetwork {
    cmd_tx: mpsc::Sender<Cmd>,
    gossip_tx: broadcast::Sender<GossipMessage>,
    peer_id: PeerId,
    rpc_handlers: RpcHandlers,
    /// The node identity, kept to sign statements other peers check against
    /// our peer id ([`Self::sign`]).
    keypair: identity::Keypair,
    /// Root of the per-job keys this node derives as a buyer
    /// ([`Self::derive_job_secret`]). Never leaves this struct.
    job_secret: Arc<zeroize::Zeroizing<[u8; 32]>>,
    /// This swarm's random instance id ([`Self::instance_id`]).
    instance_id: String,
    /// Where this node's key material lives (the Scallion relay key is
    /// loaded from here on demand).
    identity_dir: PathBuf,
    /// Opens and accepts raw protocol streams ([`Self::stream_control`]).
    stream_control: libp2p_stream::Control,
    /// Bumped on every reconnect to the seeds after losing them
    /// ([`Self::reconnects`]).
    reconnects: Arc<watch::Sender<u64>>,
    /// Why the network operator banned this node, when it is banned
    /// ([`Self::set_ban_note`]); the reconnect loop says so in its log line.
    ban_note: Arc<std::sync::Mutex<Option<String>>>,
    /// The swarm task's "confirmed direct external address" flag ([`Self::directly_dialable`]).
    directly_dialable: Arc<std::sync::atomic::AtomicBool>,
}

/// A fresh instance id: zero-padded unix-ms start time, `-`, 8 random hex
/// digits. Ordering two ids as strings orders them by start time first, so
/// "the newer process" is simply the larger id.
pub fn new_instance_id() -> String {
    let ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    format!("{ms:013}-{:08x}", rand::random::<u32>())
}

/// The start time (unix ms) an instance id from [`new_instance_id`] carries.
pub fn instance_started_ms(id: &str) -> Option<u64> {
    id.split('-').next()?.parse().ok()
}

impl Libp2pNetwork {
    /// Spawn the swarm task and return a handle. The task runs until the
    /// returned `Libp2pNetwork` is dropped.
    pub async fn spawn(config: NetworkConfig) -> Result<Self> {
        let keypair = match config.keypair.clone() {
            Some(k) => k,
            None => id_mod::load_or_create(&config.identity_dir)?,
        };
        let job_secret = Arc::new(id_mod::load_or_create_job_secret(&config.identity_dir)?);
        let peer_id = keypair.public().to_peer_id();
        let identity_dir = config.identity_dir.clone();

        let (cmd_tx, cmd_rx) = mpsc::channel::<Cmd>(64);
        let (gossip_tx, _) = broadcast::channel::<GossipMessage>(256);

        let rpc_handlers: RpcHandlers = Arc::new(std::sync::RwLock::new(HashMap::new()));
        let mut task = SwarmTask::new(
            keypair.clone(),
            config.local_source,
            gossip_tx.clone(),
            rpc_handlers.clone(),
            cmd_tx.downgrade(),
        )
        .await?;
        // An operator-declared public address (`C0MPUTE_P2P_EXTERNAL`, set
        // on gateways with a fixed open port) is confirmed at once: the node
        // relays for others from the first minute and never reserves a relay
        // itself. Everyone else learns it from AutoNAT.
        let declared = external_from_env(std::env::var("C0MPUTE_P2P_EXTERNAL").ok().as_deref());
        if !declared.is_empty() {
            let mut sw = task.swarm.lock().await;
            for a in &declared {
                sw.add_external_address(a.clone());
            }
            task.nat_public = true;
            task.declared_public = true;
            task.relay_ready.store(true, std::sync::atomic::Ordering::Relaxed);
        }
        task.no_relay_reservations = !config.relay_reservations;
        for addr in &config.listen {
            task.swarm
                .lock()
                .await
                .listen_on(addr.clone())
                .with_context(|| format!("listen on {addr}"))?;
        }
        // One dial per bootstrap address. A seed that cannot be dialed now is
        // never fatal: the node starts anyway and the reconnect loop below
        // keeps trying on its backoff.
        for addr in &config.bootstrap {
            if let Err(e) = task.swarm.lock().await.dial(addr.clone()) {
                warn!(%addr, err = %e, "bootstrap seed not dialed now; retrying on the reconnect backoff");
            }
        }

        let stream_control = task.swarm.lock().await.behaviour().stream.new_control();
        let directly_dialable = task.relay_ready.clone();
        let reconnects = Arc::new(watch::channel(0u64).0);
        let ban_note: Arc<std::sync::Mutex<Option<String>>> = Arc::default();
        let seeds = crate::reconnect::seed_groups(&config.bootstrap, peer_id);
        if !seeds.is_empty() {
            tokio::spawn(reconnect_loop(cmd_tx.downgrade(), seeds, reconnects.clone(), ban_note.clone()));
        }
        tokio::spawn(task.run(cmd_rx));

        if let Ok(mut h) = rpc_handlers.write() {
            h.insert(
                DIRECT_SERVICE.to_string(),
                Arc::new(DirectHandler {
                    gossip_tx: gossip_tx.clone(),
                }),
            );
        }

        Ok(Self {
            cmd_tx,
            gossip_tx,
            peer_id,
            rpc_handlers,
            keypair,
            job_secret,
            instance_id: new_instance_id(),
            identity_dir,
            stream_control,
            reconnects,
            ban_note,
            directly_dialable,
        })
    }

    /// A random id for this running swarm, new on every start. The peer id
    /// says who a node is; the instance id says which process: two with the
    /// same peer id and different instance ids are twins (one identity
    /// running twice), which buyers and the node board detect from bids,
    /// accepts and capability ads.
    pub fn instance_id(&self) -> &str {
        &self.instance_id
    }

    /// A 32-byte secret for `context`, derived from this node's job-key
    /// secret with HKDF-SHA256 (domain `c0mpute/job-secret/v1`). The same
    /// node and context always give the same bytes, across restarts; nothing
    /// about the root secret can be learned from them.
    pub fn derive_job_secret(&self, context: &[u8]) -> zeroize::Zeroizing<[u8; 32]> {
        let hk = hkdf::Hkdf::<sha2::Sha256>::new(Some(b"c0mpute/job-secret/v1"), &**self.job_secret);
        let mut out = zeroize::Zeroizing::new([0u8; 32]);
        hk.expand(context, &mut *out).expect("32-byte okm");
        out
    }

    /// Sign `msg` with this node's identity key. Anyone can check it against
    /// our peer id with [`crate::identity::verify_peer_signature`].
    pub fn sign(&self, msg: &[u8]) -> Result<Vec<u8>> {
        self.keypair.sign(msg).map_err(|e| anyhow!("sign: {e}"))
    }

    /// A handle for raw protocol streams on this swarm: open one to a peer
    /// (dialing it if needed) or accept a protocol. A protocol is only
    /// advertised to peers while something holds its `accept` handle.
    pub fn stream_control(&self) -> libp2p_stream::Control {
        self.stream_control.clone()
    }

    /// This node's persisted Scallion relay static key, created on first
    /// use beside the identity key (mode 600).
    pub fn scallion_relay_key(&self) -> Result<crate::scallion_handshake::RelayStaticKey> {
        let bytes = id_mod::load_or_create_scallion_relay_key(&self.identity_dir)?;
        Ok(crate::scallion_handshake::RelayStaticKey::from_bytes(*bytes))
    }

    /// Sign a Scallion relay descriptor with this node's identity key. Fails
    /// unless the descriptor names this node's peer id.
    pub fn sign_relay_descriptor(
        &self,
        descriptor: &crate::scallion_handshake::RelayDescriptor,
    ) -> Result<crate::scallion_handshake::SignedRelayDescriptor> {
        descriptor.sign(&self.keypair)
    }

    /// Sign the v2 form of a Scallion relay descriptor (carrying the
    /// reachability byte), for dual publish alongside [`Self::sign_relay_descriptor`].
    pub fn sign_relay_descriptor_v2(
        &self,
        descriptor: &crate::scallion_handshake::RelayDescriptor,
    ) -> Result<crate::scallion_handshake::SignedRelayDescriptor> {
        descriptor.sign_v2(&self.keypair)
    }

    /// Sign a Scallion relay family declaration with this node's identity
    /// key. Fails unless the declaration names this node's peer id.
    pub fn sign_relay_family(
        &self,
        family: &crate::scallion_participation::RelayFamily,
    ) -> Result<crate::scallion_participation::SignedRelayFamily> {
        family.sign(&self.keypair)
    }

    /// Serve `service` over `/c0mpute/rpc/1.0.0`. Replaces any handler
    /// already registered under the name.
    pub fn register_rpc(&self, service: &str, handler: Arc<dyn RpcHandler>) {
        if let Ok(mut h) = self.rpc_handlers.write() {
            h.insert(service.to_string(), handler);
        }
    }

    /// Call `service` on `peer` (dialing it if needed) and wait for the
    /// answer. The request times out after 20 s.
    pub async fn rpc(&self, peer: PeerId, service: &str, body: Vec<u8>) -> Result<Vec<u8>> {
        if peer == self.peer_id {
            let handler = self.rpc_handlers.read().ok().and_then(|h| h.get(service).cloned());
            return match handler {
                Some(h) => h.handle(peer, body).await.map_err(|e| anyhow!("{e}")),
                None => Err(anyhow!("{service}: not served here")),
            };
        }
        let (tx, rx) = oneshot::channel();
        self.cmd_tx
            .send(Cmd::Rpc {
                peer,
                service: service.to_string(),
                body,
                reply: tx,
            })
            .await
            .map_err(|_| anyhow!("swarm task closed"))?;
        rx.await.map_err(|_| anyhow!("swarm task closed"))?
    }

    /// Deliver `payload` on `topic` straight to `peer` ([`DIRECT_SERVICE`]),
    /// dialing it if needed, and wait up to `timeout` for it to confirm.
    /// `peer` hands it to its local subscribers as if it came over gossip
    /// from us. Only `c0mpute/jobs/*` topics; never to ourselves (gossipsub
    /// does not deliver our own messages to us either).
    pub async fn send_direct(
        &self,
        peer: PeerId,
        topic: &str,
        payload: &[u8],
        timeout: Duration,
    ) -> Result<()> {
        if peer == self.peer_id {
            return Err(anyhow!("direct send to ourselves"));
        }
        if !topic.starts_with(DIRECT_TOPIC_PREFIX) {
            return Err(anyhow!("{topic}: not deliverable directly"));
        }
        let body = encode_direct(topic, payload);
        tokio::time::timeout(timeout, self.rpc(peer, DIRECT_SERVICE, body))
            .await
            .map_err(|_| anyhow!("direct send to {peer} timed out after {timeout:?}"))??;
        Ok(())
    }

    /// Peers with an open connection now.
    pub async fn connected_peers(&self) -> Vec<PeerId> {
        let (tx, rx) = oneshot::channel();
        if self.cmd_tx.send(Cmd::ConnectedPeers { reply: tx }).await.is_err() {
            return Vec::new();
        }
        rx.await.unwrap_or_default()
    }

    /// Counts reconnects to the bootstrap seeds after the node lost them (a
    /// kick, a seed restart, a network blip). Watch it to re-register:
    /// re-advertise capabilities, re-publish keys. Starts at 0.
    pub fn reconnects(&self) -> watch::Receiver<u64> {
        self.reconnects.subscribe()
    }

    /// Record that the network operator banned this node (`Some(reason)`) or
    /// lifted it (`None`). Only changes what the reconnect loop logs.
    pub fn set_ban_note(&self, note: Option<String>) {
        if let Ok(mut n) = self.ban_note.lock() {
            *n = note;
        }
    }

    /// Replace the network operator's ban/kick list: peer ids or the
    /// 8-character ids c0mpute.com/nodes shows (the last 8 characters of the
    /// peer id). Matching peers are disconnected now and refused on every
    /// new connection, and their gossip is dropped. Returns how many
    /// connected peers were dropped.
    pub async fn set_bans(&self, patterns: Vec<String>) -> usize {
        let (tx, rx) = oneshot::channel();
        if self.cmd_tx.send(Cmd::SetBans { patterns, reply: tx }).await.is_err() {
            return 0;
        }
        rx.await.unwrap_or(0)
    }

    /// Publish bytes to a gossipsub topic. The topic must have been
    /// `subscribe`d first (libp2p subscribes-to-publish to participate
    /// in the mesh).
    pub async fn publish(&self, topic: &str, payload: Vec<u8>) -> Result<()> {
        let (tx, rx) = oneshot::channel();
        self.cmd_tx
            .send(Cmd::Publish {
                topic: topic.to_string(),
                payload,
                reply: tx,
            })
            .await
            .map_err(|_| anyhow!("swarm task closed"))?;
        rx.await.map_err(|_| anyhow!("swarm task closed"))?
    }

    /// Subscribe to a gossipsub topic. Use `messages()` to receive
    /// delivered payloads on the broadcast stream.
    pub async fn subscribe(&self, topic: &str) -> Result<()> {
        let (tx, rx) = oneshot::channel();
        self.cmd_tx
            .send(Cmd::Subscribe {
                topic: topic.to_string(),
                reply: tx,
            })
            .await
            .map_err(|_| anyhow!("swarm task closed"))?;
        rx.await.map_err(|_| anyhow!("swarm task closed"))?
    }

    /// Receive gossipsub messages delivered to any subscribed topic.
    /// Messages predating the call are not replayed; this is a live
    /// stream from the moment of subscription.
    pub fn messages(&self) -> broadcast::Receiver<GossipMessage> {
        self.gossip_tx.subscribe()
    }

    /// Kick the Kad routing table by querying for peers close to a
    /// random key. Used by the status aggregator's DHT crawler to
    /// surface peers we haven't heard from on gossipsub. The query
    /// runs asynchronously inside the swarm; results show up in the
    /// routing table for subsequent lookups.
    pub async fn kad_find_node(&self, key: Vec<u8>) -> Result<()> {
        let (tx, rx) = oneshot::channel();
        self.cmd_tx
            .send(Cmd::KadFindNode { key, reply: tx })
            .await
            .map_err(|_| anyhow!("swarm task closed"))?;
        rx.await.map_err(|_| anyhow!("swarm task closed"))?;
        Ok(())
    }

    pub fn peer_id(&self) -> PeerId {
        self.peer_id
    }

    /// Ask the DHT for `peer`'s addresses (a Kademlia lookup of its id) and
    /// teach them to the routing table, so a dial by peer id works for a peer
    /// we only ever heard of through gossip relayed by others. Returns the
    /// addresses found (empty when the lookup found none within `timeout`).
    pub async fn find_peer(&self, peer: PeerId, timeout: Duration) -> Vec<Multiaddr> {
        let (tx, rx) = oneshot::channel();
        if self.cmd_tx.send(Cmd::FindPeer { peer, reply: tx }).await.is_err() {
            return Vec::new();
        }
        tokio::time::timeout(timeout, rx).await.ok().and_then(|r| r.ok()).unwrap_or_default()
    }

    /// Make sure there is a connection to `peer`: already connected, or a
    /// dial with the addresses we know, or a DHT lookup for its addresses and
    /// a dial with those. Used before point-to-point exchanges with a peer
    /// heard of only through gossip.
    pub async fn reach(&self, peer: PeerId, timeout: Duration) -> Result<()> {
        if peer == self.peer_id || self.is_connected(peer).await {
            return Ok(());
        }
        let deadline = tokio::time::Instant::now() + timeout;
        let wait_connected = |deadline: tokio::time::Instant| async move {
            while tokio::time::Instant::now() < deadline {
                if self.is_connected(peer).await {
                    return true;
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            false
        };
        // Dial with what we know; failing that, ask the DHT (a routing table
        // still filling right after start may need another round) and dial
        // again, until the deadline.
        loop {
            let dialed = self.connect(peer).await;
            debug!(%peer, dial = ?dialed.as_ref().err(), "reach: dial by peer id");
            let step = (tokio::time::Instant::now() + Duration::from_millis(1500)).min(deadline);
            if dialed.is_ok() && wait_connected(step).await {
                return Ok(());
            }
            let left = deadline.saturating_duration_since(tokio::time::Instant::now());
            if left.is_zero() {
                bail!("could not reach {peer} within {timeout:?}");
            }
            if self.find_peer(peer, left.min(Duration::from_secs(3))).await.is_empty() {
                tokio::time::sleep(Duration::from_millis(500).min(left)).await;
            }
            if tokio::time::Instant::now() >= deadline {
                bail!("could not reach {peer} within {timeout:?}");
            }
        }
    }

    /// Fetch a chunk directly from a peer already identified by a job offer
    /// or receipt. This avoids waiting for a DHT provider record to propagate.
    pub async fn fetch_from_peer(&self, peer: PeerId, req: &ChunkRequest) -> Result<Vec<u8>> {
        let (tx, rx) = oneshot::channel();
        self.cmd_tx
            .send(Cmd::FetchFrom {
                peer,
                req: req.clone(),
                reply: tx,
            })
            .await
            .map_err(|_| anyhow!("swarm task closed"))?;
        rx.await.map_err(|_| anyhow!("swarm task closed"))?
    }

    pub async fn listen_addrs(&self) -> Result<Vec<Multiaddr>> {
        let (tx, rx) = oneshot::channel();
        self.cmd_tx
            .send(Cmd::Addrs { reply: tx })
            .await
            .map_err(|_| anyhow!("swarm task closed"))?;
        rx.await.map_err(|_| anyhow!("swarm task closed"))
    }

    pub async fn listen_on(&self, addr: Multiaddr) -> Result<()> {
        let (tx, rx) = oneshot::channel();
        self.cmd_tx
            .send(Cmd::Listen { addr, reply: tx })
            .await
            .map_err(|_| anyhow!("swarm task closed"))?;
        rx.await.map_err(|_| anyhow!("swarm task closed"))?
    }

    /// Open (or reuse) a connection to `peer` by id. A worker uses this to
    /// reach its buyer before publishing a result: a worker behind NAT can
    /// dial out, and the buyer's result fetch then rides that connection.
    /// Returns once the dial is issued.
    pub async fn connect(&self, peer: PeerId) -> Result<()> {
        let (tx, rx) = oneshot::channel();
        self.cmd_tx
            .send(Cmd::Connect { peer, reply: tx })
            .await
            .map_err(|_| anyhow!("swarm task closed"))?;
        rx.await.map_err(|_| anyhow!("swarm task closed"))?
    }

    /// Teach the routing table an address for `peer`.
    pub async fn add_peer_address(&self, peer: PeerId, addr: Multiaddr) {
        let _ = self.cmd_tx.send(Cmd::AddAddress { peer, addr }).await;
    }

    /// Declare `addr` one of our confirmed public addresses (as
    /// `C0MPUTE_P2P_EXTERNAL` does at start): the relay server hands it out
    /// in reservations, and this node stops reserving relays for itself.
    pub async fn add_external_address(&self, addr: Multiaddr) {
        let _ = self.cmd_tx.send(Cmd::AddExternal { addr }).await;
    }

    /// This node's dialable addresses (external first, then listeners).
    pub async fn advertised_addrs(&self) -> Vec<Multiaddr> {
        let (tx, rx) = oneshot::channel();
        if self.cmd_tx.send(Cmd::Advertised { reply: tx }).await.is_err() {
            return Vec::new();
        }
        rx.await.unwrap_or_default()
    }

    /// Addresses seen for `peer` on this swarm: the remote end of each
    /// connection to it, and what it listed via identify. Empty for a peer we
    /// have not connected to.
    pub async fn peer_addrs(&self, peer: PeerId) -> Vec<Multiaddr> {
        let (tx, rx) = oneshot::channel();
        if self.cmd_tx.send(Cmd::PeerAddrs { peer, reply: tx }).await.is_err() {
            return Vec::new();
        }
        rx.await.unwrap_or_default()
    }

    /// For every peer, the remote ends of direct (not relayed) connections
    /// this swarm has had with it: addresses where the peer was actually
    /// reached, its identity proven by the connection's Noise handshake.
    /// Unlike [`Self::peer_addrs`] nothing the peer merely claims (identify
    /// listen addresses) is in here.
    pub async fn connected_addrs(&self) -> HashMap<PeerId, Vec<Multiaddr>> {
        let (tx, rx) = oneshot::channel();
        if self.cmd_tx.send(Cmd::ConnectedAddrs { reply: tx }).await.is_err() {
            return HashMap::new();
        }
        rx.await.unwrap_or_default()
    }

    /// Whether a connection to `peer` is open now.
    pub async fn is_connected(&self, peer: PeerId) -> bool {
        let (tx, rx) = oneshot::channel();
        if self
            .cmd_tx
            .send(Cmd::IsConnected { peer, reply: tx })
            .await
            .is_err()
        {
            return false;
        }
        rx.await.unwrap_or(false)
    }

    /// Whether a direct (not relayed) connection to `peer` is open now.
    pub async fn has_direct_connection(&self, peer: PeerId) -> bool {
        let (tx, rx) = oneshot::channel();
        if self.cmd_tx.send(Cmd::HasDirect { peer, reply: tx }).await.is_err() {
            return false;
        }
        rx.await.unwrap_or(false)
    }

    /// Whether peers can dial this node directly: it has a confirmed direct
    /// external address (or declared one). False behind NAT, where peers
    /// reach it through a relay until hole punching upgrades the connection.
    pub fn directly_dialable(&self) -> bool {
        self.directly_dialable.load(std::sync::atomic::Ordering::Relaxed)
    }

    /// Open connections to `peer` (0 when the swarm task is gone).
    pub async fn connection_count(&self, peer: PeerId) -> usize {
        let (tx, rx) = oneshot::channel();
        if self.cmd_tx.send(Cmd::ConnectionCount { peer, reply: tx }).await.is_err() {
            return 0;
        }
        rx.await.unwrap_or(0)
    }

    /// Dial `addr`. An address ending in `/p2p/<peer>` is not dialed when a
    /// connection to that peer already serves (see [`dial_plan`]), so callers
    /// may "make sure we can reach X" as often as they like.
    pub async fn dial(&self, addr: Multiaddr) -> Result<()> {
        let (tx, rx) = oneshot::channel();
        self.cmd_tx
            .send(Cmd::Dial { addr, reply: tx })
            .await
            .map_err(|_| anyhow!("swarm task closed"))?;
        rx.await.map_err(|_| anyhow!("swarm task closed"))?
    }
}

#[async_trait]
impl Network for Libp2pNetwork {
    async fn announce(&self, hash: &Hash) -> Result<()> {
        let (tx, rx) = oneshot::channel();
        self.cmd_tx
            .send(Cmd::Announce {
                hash: *hash,
                reply: tx,
            })
            .await
            .map_err(|_| anyhow!("swarm task closed"))?;
        rx.await.map_err(|_| anyhow!("swarm task closed"))?
    }

    async fn fetch(&self, req: &ChunkRequest) -> Result<Vec<u8>> {
        let (tx, rx) = oneshot::channel();
        self.cmd_tx
            .send(Cmd::Fetch {
                req: req.clone(),
                reply: tx,
            })
            .await
            .map_err(|_| anyhow!("swarm task closed"))?;
        rx.await.map_err(|_| anyhow!("swarm task closed"))?
    }
}

// ────────────────────────────────────────────────────────────────────────
// Behaviour
// ────────────────────────────────────────────────────────────────────────

#[derive(NetworkBehaviour)]
struct C0mputeBehaviour {
    /// Caps connections per peer and in total ([`connection_limits`]), so one
    /// peer can never take the whole file-descriptor table.
    limits: connection_limits::Behaviour,
    kad: kad::Behaviour<kad::store::MemoryStore>,
    identify: identify::Behaviour,
    ping: ping::Behaviour,
    fetch: request_response::cbor::Behaviour<FetchRequest, FetchResponse>,
    fetch2: request_response::cbor::Behaviour<FetchRequest, FetchResponse2>,
    rpc: request_response::Behaviour<request_response::cbor::codec::Codec<RpcRequest, RpcResponse>>,
    gossipsub: gossipsub::Behaviour,
    mdns: libp2p::swarm::behaviour::toggle::Toggle<mdns::tokio::Behaviour>,
    /// Circuit relay v2 server: relays for peers that cannot be dialed.
    relay: relay::Behaviour,
    /// Circuit relay v2 client: reservations on other nodes' relays.
    relay_client: relay::client::Behaviour,
    /// Hole punching over a relayed connection.
    dcutr: dcutr::Behaviour,
    /// Whether we are publicly dialable; confirms external addresses.
    autonat: autonat::Behaviour,
    /// Raw protocol streams. Inert until a service calls
    /// `Control::accept` for its protocol: nothing is advertised or accepted
    /// before that. The Scallion link layer (`scallion_link`) uses it, and
    /// only when the operator turned relay carrying on.
    stream: libp2p_stream::Behaviour,
}

#[derive(serde::Serialize, serde::Deserialize, Debug, Clone)]
struct FetchRequest {
    chunk_hash: Hash,
}

#[derive(serde::Serialize, serde::Deserialize, Debug, Clone)]
enum FetchResponse {
    Ok { bytes: Vec<u8> },
    NotFound,
}

#[derive(serde::Serialize, serde::Deserialize, Debug, Clone)]
enum FetchResponse2 {
    Ok {
        #[serde(with = "cbor_bytes")]
        bytes: Vec<u8>,
    },
    NotFound,
}

#[derive(serde::Serialize, serde::Deserialize, Debug, Clone)]
struct RpcRequest {
    service: String,
    #[serde(with = "cbor_bytes")]
    body: Vec<u8>,
}

#[derive(serde::Serialize, serde::Deserialize, Debug, Clone)]
enum RpcResponse {
    Ok {
        #[serde(with = "cbor_bytes")]
        body: Vec<u8>,
    },
    Err {
        msg: String,
    },
}

/// Encode `Vec<u8>` as a CBOR byte string (serde's default is an array of
/// integers, up to twice the size).
mod cbor_bytes {
    use serde::{Deserializer, Serializer, de};

    pub fn serialize<S: Serializer>(b: &[u8], s: S) -> Result<S::Ok, S::Error> {
        s.serialize_bytes(b)
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<Vec<u8>, D::Error> {
        struct V;
        impl<'de> de::Visitor<'de> for V {
            type Value = Vec<u8>;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("bytes")
            }
            fn visit_bytes<E: de::Error>(self, v: &[u8]) -> Result<Vec<u8>, E> {
                Ok(v.to_vec())
            }
            fn visit_byte_buf<E: de::Error>(self, v: Vec<u8>) -> Result<Vec<u8>, E> {
                Ok(v)
            }
            fn visit_seq<A: de::SeqAccess<'de>>(self, mut seq: A) -> Result<Vec<u8>, A::Error> {
                let mut out = Vec::new();
                while let Some(b) = seq.next_element::<u8>()? {
                    out.push(b);
                }
                Ok(out)
            }
        }
        d.deserialize_byte_buf(V)
    }
}

// ────────────────────────────────────────────────────────────────────────
// Swarm task
// ────────────────────────────────────────────────────────────────────────

type Swarm = libp2p::Swarm<C0mputeBehaviour>;

struct SwarmTask {
    swarm: Arc<Mutex<Swarm>>,
    local_source: Option<Arc<dyn ChunkSource>>,
    /// Pending `fetch` calls awaiting Kad provider lookups.
    pending_kad_lookups: HashMap<kad::QueryId, oneshot::Sender<Result<Vec<u8>>>>,
    /// Pending request-response calls.
    pending_fetches: HashMap<request_response::OutboundRequestId, oneshot::Sender<Result<Vec<u8>>>>,
    /// Addresses seen per peer (connection remote ends, identify listen
    /// addrs), for [`Libp2pNetwork::peer_addrs`]. Bounded per peer.
    peer_addrs: HashMap<PeerId, Vec<Multiaddr>>,
    /// Remote ends of direct connections only, for
    /// [`Libp2pNetwork::connected_addrs`]. Same bounds as `peer_addrs`.
    connected_addrs: HashMap<PeerId, Vec<Multiaddr>>,
    /// Track which chunk a fetch is for, so we can re-issue against another
    /// provider if the first one says NotFound.
    fetch_targets: HashMap<request_response::OutboundRequestId, Hash>,
    /// Version-2 fetches in flight: who was asked, so a peer that does not
    /// speak version 2 can be asked again over version 1.
    pending_fetches2: HashMap<request_response::OutboundRequestId, (PeerId, Hash, oneshot::Sender<Result<Vec<u8>>>)>,
    /// Peers that answered "unsupported protocol" to version 2.
    fetch_v1_only: std::collections::HashSet<PeerId>,
    /// Pending outbound RPC calls.
    pending_rpcs: HashMap<request_response::OutboundRequestId, oneshot::Sender<Result<Vec<u8>>>>,
    /// Pending `find_peer` lookups: the peer sought and who to tell.
    pending_find_peers: HashMap<kad::QueryId, (PeerId, oneshot::Sender<Vec<Multiaddr>>)>,
    rpc_handlers: RpcHandlers,
    /// For handler tasks to hand their answer back to the swarm loop (weak,
    /// so the loop still ends when the last `Libp2pNetwork` drops).
    cmd_weak: mpsc::WeakSender<Cmd>,
    /// Broadcast channel for gossipsub messages delivered to subscribed
    /// topics. Senders are upstream consumers that called `messages()`.
    gossip_tx: broadcast::Sender<GossipMessage>,
    /// Consecutive gossipsub heartbeats on which each peer dropped messages
    /// (its send queue was full), and when the last one was reported.
    slow_peers: HashMap<PeerId, (u32, std::time::Instant)>,
    /// Relay reservations we asked for: relay peer -> circuit listener.
    relay_listeners: HashMap<PeerId, ListenerId>,
    /// Relays whose reservation failed, and when: not asked again for
    /// [`RELAY_RETRY_AFTER`] (identify re-runs every few minutes).
    relay_failed: HashMap<PeerId, (std::time::Instant, Duration)>,
    /// AutoNAT's latest verdict: true once it has seen us dialed back.
    nat_public: bool,
    /// The operator declared a public address (`C0MPUTE_P2P_EXTERNAL` or
    /// [`Libp2pNetwork::add_external_address`]): public whatever AutoNAT says.
    declared_public: bool,
    /// The caller turned relay reservations off
    /// ([`NetworkConfig::relay_reservations`]).
    no_relay_reservations: bool,
    /// When AutoNAT last said Public ([`PUBLIC_GRACE`]).
    last_public: Option<std::time::Instant>,
    /// Shared with the relay server's reservation gate: true while we hold
    /// a confirmed external address.
    relay_ready: Arc<std::sync::atomic::AtomicBool>,
    /// Open connections per peer: connection id -> relayed.
    conns: HashMap<PeerId, HashMap<ConnectionId, bool>>,
    /// The network operator's ban/kick list ([`Cmd::SetBans`]).
    bans: Vec<String>,
    /// Peers we put on gossipsub's blacklist for a ban, to take back off.
    blacklisted: std::collections::HashSet<PeerId>,
}

/// How long a relay that refused or dropped our reservation is left alone.
const RELAY_RETRY_AFTER: Duration = Duration::from_secs(10 * 60);

/// Heartbeats in a row a peer may fail to drain its gossipsub send queue
/// before we close its connections. A stuck connection never drains: every
/// message to it is dropped with a "Send Queue full" WARN until it closes,
/// so it was flooding logs while losing offers and bids. Closing it makes
/// the peer redial with an empty queue (mDNS/kad rediscover it).
const SLOW_PEER_HEARTBEATS: u32 = 5;

/// Remember `addrs` for `peer` in `map`: newest last, at most 16 per peer
/// and at most 4096 peers.
fn note_bounded(map: &mut HashMap<PeerId, Vec<Multiaddr>>, peer: PeerId, addrs: impl IntoIterator<Item = Multiaddr>) {
    if !map.contains_key(&peer) && map.len() >= 4096 {
        return;
    }
    let known = map.entry(peer).or_default();
    for a in addrs {
        known.retain(|k| *k != a);
        known.push(a);
    }
    let over = known.len().saturating_sub(16);
    known.drain(..over);
}

impl SwarmTask {
    /// Remember addresses seen for `peer` (newest last, at most 16, and at
    /// most 4096 peers so a busy node does not grow without bound).
    fn note_addrs(&mut self, peer: PeerId, addrs: impl IntoIterator<Item = Multiaddr>) {
        note_bounded(&mut self.peer_addrs, peer, addrs);
    }

    async fn new(
        keypair: identity::Keypair,
        local_source: Option<Arc<dyn ChunkSource>>,
        gossip_tx: broadcast::Sender<GossipMessage>,
        rpc_handlers: RpcHandlers,
        cmd_weak: mpsc::WeakSender<Cmd>,
    ) -> Result<Self> {
        let relay_ready = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let relay_ready_cfg = relay_ready.clone();
        let swarm = libp2p::SwarmBuilder::with_existing_identity(keypair.clone())
            .with_tokio()
            .with_tcp(
                libp2p::tcp::Config::default(),
                libp2p::noise::Config::new,
                libp2p::yamux::Config::default,
            )?
            .with_relay_client(libp2p::noise::Config::new, libp2p::yamux::Config::default)?
            .with_behaviour(|key, relay_client| {
                let local_peer_id = key.public().to_peer_id();
                let store = kad::store::MemoryStore::with_config(
                    local_peer_id,
                    kad::store::MemoryStoreConfig {
                        max_provided_keys: KAD_MAX_PROVIDED_KEYS,
                        ..Default::default()
                    },
                );
                let mut kad_cfg = kad::Config::new(KAD_PROTOCOL);
                kad_cfg.set_query_timeout(Duration::from_secs(60));
                let mut kad = kad::Behaviour::with_config(local_peer_id, store, kad_cfg);
                kad.set_mode(Some(kad::Mode::Server));

                // Push listen-address changes at once: a relay reservation
                // (a new `/p2p-circuit` address) must reach peers now, not at
                // the next periodic identify.
                let identify = identify::Behaviour::new(
                    identify::Config::new(IDENTIFY_PROTOCOL.into(), key.public())
                        .with_push_listen_addr_updates(true),
                );
                let ping = ping::Behaviour::default();
                let fetch = request_response::cbor::Behaviour::<FetchRequest, FetchResponse>::new(
                    [(FETCH_PROTOCOL, request_response::ProtocolSupport::Full)],
                    request_response::Config::default(),
                );
                let fetch2 = request_response::cbor::Behaviour::<FetchRequest, FetchResponse2>::new(
                    [(FETCH2_PROTOCOL, request_response::ProtocolSupport::Full)],
                    request_response::Config::default(),
                );
                let rpc = request_response::Behaviour::with_codec(
                    request_response::cbor::codec::Codec::<RpcRequest, RpcResponse>::default()
                        .set_request_size_maximum(RPC_MAX_REQUEST)
                        .set_response_size_maximum(RPC_MAX_RESPONSE),
                    [(RPC_PROTOCOL, request_response::ProtocolSupport::Full)],
                    request_response::Config::default().with_request_timeout(Duration::from_secs(20)),
                );
                let gossipsub_cfg = gossipsub::ConfigBuilder::default()
                    .heartbeat_interval(Duration::from_secs(1))
                    // Publish to every connected peer subscribed to the
                    // topic, not only the mesh: a bid must reach the buyer
                    // even while the mesh is still forming after a restart.
                    .flood_publish(true)
                    .validation_mode(gossipsub::ValidationMode::Strict)
                    .build()
                    .map_err(|e| std::io::Error::other(format!("gossipsub config: {e}")))?;
                let gossipsub = gossipsub::Behaviour::new(
                    gossipsub::MessageAuthenticity::Signed(key.clone()),
                    gossipsub_cfg,
                )
                .map_err(|e| std::io::Error::other(format!("gossipsub behaviour: {e}")))?;
                // `C0MPUTE_DISABLE_MDNS=1` keeps a node off LAN discovery:
                // tests run on a box beside live workers set it, or their
                // offers reach (and are won by) the real network.
                let mdns = if mdns_disabled() {
                    None
                } else {
                    Some(mdns::tokio::Behaviour::new(mdns::Config::default(), local_peer_id)?)
                };
                let mdns = libp2p::swarm::behaviour::toggle::Toggle::from(mdns);
                let relay = relay::Behaviour::new(local_peer_id, relay_server_config(relay_ready_cfg.clone()));
                let dcutr = dcutr::Behaviour::new(local_peer_id);
                let autonat = autonat::Behaviour::new(
                    local_peer_id,
                    autonat::Config {
                        // Probe soon after start: a node learns it is public
                        // (and stops reserving relays) only from a probe.
                        boot_delay: Duration::from_secs(10),
                        retry_interval: Duration::from_secs(90),
                        refresh_interval: Duration::from_secs(15 * 60),
                        only_global_ips: true,
                        ..autonat::Config::default()
                    },
                );
                Ok(C0mputeBehaviour {
                    limits: connection_limits::Behaviour::new(connection_limits()),
                    stream: libp2p_stream::Behaviour::new(),
                    kad,
                    identify,
                    ping,
                    fetch,
                    fetch2,
                    rpc,
                    gossipsub,
                    mdns,
                    relay,
                    relay_client,
                    dcutr,
                    autonat,
                })
            })
            .map_err(|e| anyhow!("build behaviour: {e}"))?
            .with_swarm_config(|cfg| cfg.with_idle_connection_timeout(Duration::from_secs(60)))
            .build();

        Ok(Self {
            swarm: Arc::new(Mutex::new(swarm)),
            local_source,
            pending_kad_lookups: HashMap::new(),
            pending_fetches: HashMap::new(),
            peer_addrs: HashMap::new(),
            connected_addrs: HashMap::new(),
            fetch_targets: HashMap::new(),
            pending_fetches2: HashMap::new(),
            fetch_v1_only: std::collections::HashSet::new(),
            pending_rpcs: HashMap::new(),
            pending_find_peers: HashMap::new(),
            rpc_handlers,
            cmd_weak,
            gossip_tx,
            slow_peers: HashMap::new(),
            relay_listeners: HashMap::new(),
            relay_failed: HashMap::new(),
            nat_public: false,
            declared_public: false,
            no_relay_reservations: false,
            last_public: None,
            relay_ready,
            conns: HashMap::new(),
            bans: Vec::new(),
            blacklisted: std::collections::HashSet::new(),
        })
    }

    /// Is `peer` on the network operator's ban/kick list?
    fn is_banned(&self, peer: &PeerId) -> bool {
        if self.bans.is_empty() {
            return false;
        }
        let id = peer.to_base58();
        self.bans.iter().any(|p| crate::reconnect::ban_matches(p, &id))
    }

    /// Drop every connection to a banned `peer` and ignore its gossip.
    async fn refuse(&mut self, peer: PeerId) {
        let mut sw = self.swarm.lock().await;
        sw.behaviour_mut().gossipsub.blacklist_peer(&peer);
        let _ = sw.disconnect_peer_id(peer);
        drop(sw);
        self.blacklisted.insert(peer);
    }

    async fn run(mut self, mut cmd_rx: mpsc::Receiver<Cmd>) {
        info!("c0mpute-net swarm task running");
        loop {
            // Drive both: incoming swarm events AND command-channel input.
            // Holding the lock briefly for next_event then yielding lets
            // other tasks call into the channel.
            let event_or_cmd = {
                let mut swarm = self.swarm.lock().await;
                tokio::select! {
                    event = swarm.select_next_some() => Some(EventOrCmd::Event(event)),
                    maybe_cmd = cmd_rx.recv() => {
                        match maybe_cmd {
                            Some(c) => Some(EventOrCmd::Cmd(c)),
                            None => None,
                        }
                    }
                }
            };
            match event_or_cmd {
                Some(EventOrCmd::Event(e)) => self.handle_event(e).await,
                Some(EventOrCmd::Cmd(c)) => self.handle_cmd(c).await,
                None => {
                    info!("swarm command channel closed; exiting");
                    return;
                }
            }
        }
    }

    async fn handle_cmd(&mut self, cmd: Cmd) {
        match cmd {
            Cmd::Listen { addr, reply } => {
                let r = self
                    .swarm
                    .lock()
                    .await
                    .listen_on(addr)
                    .map(|_| ())
                    .map_err(Into::into);
                let _ = reply.send(r);
            }
            Cmd::Dial { addr, reply } => {
                let r = match dial_plan(&addr, addr_peer(&addr).and_then(|p| self.conns.get(&p))) {
                    DialPlan::Skip => Ok(()),
                    DialPlan::Dial(None) => self.swarm.lock().await.dial(addr).map_err(Into::into),
                    DialPlan::Dial(Some(peer)) => {
                        let opts = DialOpts::peer_id(peer)
                            .addresses(vec![addr])
                            .condition(PeerCondition::NotDialing)
                            .build();
                        match self.swarm.lock().await.dial(opts) {
                            // A dial to it is already under way.
                            Err(libp2p::swarm::DialError::DialPeerConditionFalse(_)) => Ok(()),
                            r => r.map_err(Into::into),
                        }
                    }
                };
                let _ = reply.send(r);
            }
            Cmd::ConnectionCount { peer, reply } => {
                let _ = reply.send(self.conns.get(&peer).map_or(0, |c| c.len()));
            }
            Cmd::HasDirect { peer, reply } => {
                let _ = reply.send(self.conns.get(&peer).is_some_and(|c| c.values().any(|relayed| !relayed)));
            }
            Cmd::AddAddress { peer, addr } => {
                self.swarm.lock().await.behaviour_mut().kad.add_address(&peer, addr);
            }
            Cmd::AddExternal { addr } => {
                self.swarm.lock().await.add_external_address(addr);
                self.nat_public = true;
                self.declared_public = true;
                self.relay_ready.store(true, std::sync::atomic::Ordering::Relaxed);
            }
            Cmd::Advertised { reply } => {
                let swarm = self.swarm.lock().await;
                let mut addrs: Vec<Multiaddr> = swarm.external_addresses().cloned().collect();
                for a in swarm.listeners() {
                    if !addrs.contains(a) {
                        addrs.push(a.clone());
                    }
                }
                let _ = reply.send(addrs);
            }
            Cmd::IsConnected { peer, reply } => {
                let _ = reply.send(self.swarm.lock().await.is_connected(&peer));
            }
            Cmd::PeerAddrs { peer, reply } => {
                let _ = reply.send(self.peer_addrs.get(&peer).cloned().unwrap_or_default());
            }
            Cmd::ConnectedAddrs { reply } => {
                let _ = reply.send(self.connected_addrs.clone());
            }
            Cmd::Connect { peer, reply } => {
                let mut swarm = self.swarm.lock().await;
                let r = if swarm.is_connected(&peer) {
                    Ok(())
                } else {
                    swarm.dial(peer).map_err(Into::into)
                };
                let _ = reply.send(r);
            }
            Cmd::Addrs { reply } => {
                let addrs: Vec<Multiaddr> = self.swarm.lock().await.listeners().cloned().collect();
                let _ = reply.send(addrs);
            }
            Cmd::Announce { hash, reply } => {
                // Tell the DHT we provide this chunk.
                let key = kad::RecordKey::new(&hash.0);
                let r = match self.swarm.lock().await.behaviour_mut().kad.start_providing(key) {
                    Ok(_) => Ok(()),
                    // The chunk is stored and served; only the DHT pointer to
                    // it is missing. Results reach buyers by push or by a
                    // direct fetch from this peer, so a full provider table
                    // must not fail a finished job.
                    Err(kad::store::Error::MaxProvidedKeys) => {
                        warn!(chunk = %hash, cap = KAD_MAX_PROVIDED_KEYS, "provider table full; chunk stored but not announced in the DHT");
                        Ok(())
                    }
                    Err(e) => Err(anyhow!("start_providing: {e}")),
                };
                let _ = reply.send(r);
            }
            Cmd::Fetch { req, reply } => {
                let key = kad::RecordKey::new(&req.chunk_hash.0);
                let qid = self
                    .swarm
                    .lock()
                    .await
                    .behaviour_mut()
                    .kad
                    .get_providers(key);
                self.pending_kad_lookups.insert(qid, reply);
                debug!(chunk = %req.chunk_hash, "kad get_providers issued");
            }
            Cmd::FetchFrom { peer, req, reply } if !self.fetch_v1_only.contains(&peer) => {
                let request_id = self.swarm.lock().await.behaviour_mut().fetch2.send_request(
                    &peer,
                    FetchRequest {
                        chunk_hash: req.chunk_hash,
                    },
                );
                self.pending_fetches2.insert(request_id, (peer, req.chunk_hash, reply));
                debug!(%peer, chunk = %req.chunk_hash, "direct chunk fetch issued (v2)");
            }
            Cmd::FetchFrom { peer, req, reply } => {
                let request_id = self.swarm.lock().await.behaviour_mut().fetch.send_request(
                    &peer,
                    FetchRequest {
                        chunk_hash: req.chunk_hash,
                    },
                );
                self.pending_fetches.insert(request_id, reply);
                self.fetch_targets.insert(request_id, req.chunk_hash);
                debug!(%peer, chunk = %req.chunk_hash, "direct chunk fetch issued");
            }
            Cmd::Rpc {
                peer,
                service,
                body,
                reply,
            } => {
                let id = self
                    .swarm
                    .lock()
                    .await
                    .behaviour_mut()
                    .rpc
                    .send_request(&peer, RpcRequest { service, body });
                self.pending_rpcs.insert(id, reply);
            }
            Cmd::RpcRespond { channel, resp } => {
                let _ = self.swarm.lock().await.behaviour_mut().rpc.send_response(channel, resp);
            }
            Cmd::FetchRespond { channel, resp } => {
                let _ = self.swarm.lock().await.behaviour_mut().fetch.send_response(channel, resp);
            }
            Cmd::Fetch2Respond { channel, resp } => {
                let _ = self.swarm.lock().await.behaviour_mut().fetch2.send_response(channel, resp);
            }
            Cmd::ConnectedPeers { reply } => {
                let peers = self.swarm.lock().await.connected_peers().copied().collect();
                let _ = reply.send(peers);
            }
            Cmd::Publish {
                topic,
                payload,
                reply,
            } => {
                let t = gossipsub::IdentTopic::new(&topic);
                let r = self
                    .swarm
                    .lock()
                    .await
                    .behaviour_mut()
                    .gossipsub
                    .publish(t, payload)
                    .map(|_| ())
                    .map_err(|e| anyhow!("gossipsub publish: {e}"));
                let _ = reply.send(r);
            }
            Cmd::Subscribe { topic, reply } => {
                let t = gossipsub::IdentTopic::new(&topic);
                let r = self
                    .swarm
                    .lock()
                    .await
                    .behaviour_mut()
                    .gossipsub
                    .subscribe(&t)
                    .map(|_| ())
                    .map_err(|e| anyhow!("gossipsub subscribe: {e}"));
                let _ = reply.send(r);
            }
            Cmd::FindPeer { peer, reply } => {
                let id = self.swarm.lock().await.behaviour_mut().kad.get_closest_peers(peer);
                self.pending_find_peers.insert(id, (peer, reply));
            }
            Cmd::SetBans { patterns, reply } => {
                let me = self.swarm.lock().await.local_peer_id().to_base58();
                // Never ourselves, whatever the list says.
                self.bans = patterns
                    .into_iter()
                    .map(|p| p.trim().to_string())
                    .filter(|p| !p.is_empty() && !crate::reconnect::ban_matches(p, &me))
                    .collect();
                // Lifted or expired: off gossipsub's blacklist again.
                let lifted: Vec<PeerId> = self.blacklisted.iter().filter(|p| !self.is_banned(p)).copied().collect();
                if !lifted.is_empty() {
                    let mut sw = self.swarm.lock().await;
                    for p in &lifted {
                        sw.behaviour_mut().gossipsub.remove_blacklisted_peer(p);
                        self.blacklisted.remove(p);
                    }
                }
                let connected: Vec<PeerId> = self.conns.keys().filter(|p| self.is_banned(p)).copied().collect();
                for p in &connected {
                    info!(peer = %p, "network operator ban/kick: disconnecting");
                    self.refuse(*p).await;
                }
                let _ = reply.send(connected.len());
            }
            Cmd::KadFindNode { key, reply } => {
                let _ = self
                    .swarm
                    .lock()
                    .await
                    .behaviour_mut()
                    .kad
                    .get_closest_peers(key);
                let _ = reply.send(());
            }
        }
    }

    async fn handle_event(&mut self, event: SwarmEvent<C0mputeBehaviourEvent>) {
        match event {
            SwarmEvent::NewListenAddr { address, .. } => {
                info!(%address, "listening");
            }
            SwarmEvent::ConnectionEstablished { peer_id, connection_id, endpoint, .. } => {
                let open = self.conns.entry(peer_id).or_default();
                open.insert(connection_id, endpoint.is_relayed());
                debug!(%peer_id, open = open.len(), relayed = endpoint.is_relayed(), "connection established");
                // Reached directly now (hole punch, or a dial either way): drop the
                // relayed connections so new streams cannot land on the circuit.
                let redundant = redundant_relayed(open);
                if !redundant.is_empty() {
                    debug!(%peer_id, closing = redundant.len(), "direct connection open: closing relayed ones");
                    let mut sw = self.swarm.lock().await;
                    for id in redundant {
                        sw.close_connection(id);
                    }
                }
                self.note_addrs(peer_id, [endpoint.get_remote_address().clone()]);
                if !endpoint.is_relayed() {
                    note_bounded(&mut self.connected_addrs, peer_id, [endpoint.get_remote_address().clone()]);
                }
                // The network operator's connection gate: a banned or kicked
                // peer is dropped as soon as it connects.
                if self.is_banned(&peer_id) {
                    debug!(%peer_id, "network operator ban/kick: refusing connection");
                    self.refuse(peer_id).await;
                }
            }
            SwarmEvent::Behaviour(C0mputeBehaviourEvent::Identify(identify::Event::Received {
                peer_id,
                info,
                ..
            })) => {
                // Add the peer's listen addrs to Kad so it can be routed to.
                self.note_addrs(peer_id, info.listen_addrs.iter().cloned());
                let is_relay = info.protocols.iter().any(|p| *p == relay::HOP_PROTOCOL_NAME);
                {
                    let mut sw = self.swarm.lock().await;
                    for addr in &info.listen_addrs {
                        sw.behaviour_mut().kad.add_address(&peer_id, addr.clone());
                    }
                }
                if is_relay {
                    self.maybe_reserve_relay(peer_id, &info.listen_addrs).await;
                }
            }
            SwarmEvent::Behaviour(C0mputeBehaviourEvent::RelayClient(ev)) => match ev {
                relay::client::Event::ReservationReqAccepted {
                    relay_peer_id, renewal, ..
                } => {
                    if !renewal {
                        info!(relay = %relay_peer_id, "relay: reservation accepted; reachable through it");
                    }
                }
                other => debug!(?other, "relay client"),
            },
            SwarmEvent::Behaviour(C0mputeBehaviourEvent::Relay(ev)) => {
                debug!(?ev, "relay server");
            }
            SwarmEvent::Behaviour(C0mputeBehaviourEvent::Dcutr(ev)) => match ev.result {
                Ok(_) => info!(peer = %ev.remote_peer_id, "dcutr: hole punch succeeded; direct connection"),
                Err(e) => debug!(peer = %ev.remote_peer_id, err = %e, "dcutr: hole punch failed; staying relayed"),
            },
            SwarmEvent::ExternalAddrConfirmed { .. } | SwarmEvent::ExternalAddrExpired { .. } => {
                let has = has_direct_external(self.swarm.lock().await.external_addresses());
                let was = self.relay_ready.swap(has, std::sync::atomic::Ordering::Relaxed);
                if has != was {
                    info!(relaying = has, "relay server: {}", if has { "external address confirmed; accepting reservations" } else { "no external address; refusing reservations" });
                }
            }
            SwarmEvent::Behaviour(C0mputeBehaviourEvent::Autonat(autonat::Event::StatusChanged { old, new })) => {
                info!(?old, ?new, "autonat: reachability changed");
                self.nat_public = new.is_public();
                if self.nat_public {
                    self.last_public = Some(std::time::Instant::now());
                }
                if effectively_public(self.declared_public, self.nat_public, self.last_public.map(|t| t.elapsed())) {
                    // Dialable directly: give the relay slots back.
                    let held: Vec<(PeerId, ListenerId)> = self.relay_listeners.drain().collect();
                    let mut sw = self.swarm.lock().await;
                    for (relay, id) in held {
                        debug!(%relay, "relay: releasing reservation, we are public");
                        sw.remove_listener(id);
                    }
                }
            }
            SwarmEvent::Behaviour(C0mputeBehaviourEvent::Autonat(ev)) => {
                debug!(?ev, "autonat");
            }
            SwarmEvent::ListenerClosed {
                listener_id, reason, ..
            } => {
                let relay = self.relay_listeners.iter().find(|(_, id)| **id == listener_id).map(|(p, _)| *p);
                if let Some(relay) = relay {
                    self.relay_listeners.remove(&relay);
                    if reason.is_err() {
                        let backoff = relay_backoff(&format!("{reason:?}"));
                        self.relay_failed.insert(relay, (std::time::Instant::now(), backoff));
                    }
                    info!(%relay, ?reason, "relay: reservation closed");
                }
            }
            SwarmEvent::Behaviour(C0mputeBehaviourEvent::Kad(
                kad::Event::OutboundQueryProgressed { id, result, .. },
            )) => {
                self.handle_kad_progress(id, result).await;
            }
            SwarmEvent::Behaviour(C0mputeBehaviourEvent::Fetch(
                request_response::Event::Message { peer, message, .. },
            )) => {
                self.handle_fetch_message(peer, message).await;
            }
            SwarmEvent::Behaviour(C0mputeBehaviourEvent::Fetch(
                request_response::Event::OutboundFailure {
                    request_id, error, ..
                },
            )) => {
                if let Some(reply) = self.pending_fetches.remove(&request_id) {
                    self.fetch_targets.remove(&request_id);
                    let _ = reply.send(Err(anyhow!("fetch failed: {error}")));
                }
            }
            SwarmEvent::Behaviour(C0mputeBehaviourEvent::Fetch2(request_response::Event::Message {
                message, ..
            })) => match message {
                request_response::Message::Request { request, channel, .. } => {
                    // Read off the event loop: a disk read per chunk inline
                    // here stalled every other peer's traffic behind it.
                    let src = self.local_source.clone();
                    let weak = self.cmd_weak.clone();
                    tokio::spawn(async move {
                        let resp = match src {
                            Some(src) => match src.read_chunk(&request.chunk_hash).await {
                                Ok(bytes) => FetchResponse2::Ok { bytes },
                                Err(_) => FetchResponse2::NotFound,
                            },
                            None => FetchResponse2::NotFound,
                        };
                        if let Some(tx) = weak.upgrade() {
                            let _ = tx.send(Cmd::Fetch2Respond { channel, resp }).await;
                        }
                    });
                }
                request_response::Message::Response {
                    request_id, response, ..
                } => {
                    if let Some((_, _, reply)) = self.pending_fetches2.remove(&request_id) {
                        let _ = reply.send(match response {
                            FetchResponse2::Ok { bytes } => Ok(bytes),
                            FetchResponse2::NotFound => Err(anyhow!("provider returned NotFound for chunk")),
                        });
                    }
                }
            },
            SwarmEvent::Behaviour(C0mputeBehaviourEvent::Fetch2(request_response::Event::OutboundFailure {
                request_id,
                error,
                ..
            })) => {
                if let Some((peer, hash, reply)) = self.pending_fetches2.remove(&request_id) {
                    if matches!(error, request_response::OutboundFailure::UnsupportedProtocols) {
                        // An older peer: ask again over version 1, and
                        // remember not to try version 2 with it.
                        self.fetch_v1_only.insert(peer);
                        let id = self
                            .swarm
                            .lock()
                            .await
                            .behaviour_mut()
                            .fetch
                            .send_request(&peer, FetchRequest { chunk_hash: hash });
                        self.pending_fetches.insert(id, reply);
                        self.fetch_targets.insert(id, hash);
                    } else {
                        let _ = reply.send(Err(anyhow!("fetch failed: {error}")));
                    }
                }
            }
            SwarmEvent::Behaviour(C0mputeBehaviourEvent::Rpc(request_response::Event::Message {
                peer, message, ..
            })) => match message {
                request_response::Message::Request { request, channel, .. } => {
                    let handler = self
                        .rpc_handlers
                        .read()
                        .ok()
                        .and_then(|h| h.get(&request.service).cloned());
                    match handler {
                        Some(h) => {
                            let weak = self.cmd_weak.clone();
                            tokio::spawn(async move {
                                let resp = match h.handle(peer, request.body).await {
                                    Ok(body) => RpcResponse::Ok { body },
                                    Err(msg) => RpcResponse::Err { msg },
                                };
                                if let Some(tx) = weak.upgrade() {
                                    let _ = tx.send(Cmd::RpcRespond { channel, resp }).await;
                                }
                            });
                        }
                        None => {
                            let resp = RpcResponse::Err {
                                msg: format!("{}: not served here", request.service),
                            };
                            let _ = self.swarm.lock().await.behaviour_mut().rpc.send_response(channel, resp);
                        }
                    }
                }
                request_response::Message::Response {
                    request_id, response, ..
                } => {
                    if let Some(reply) = self.pending_rpcs.remove(&request_id) {
                        let _ = reply.send(match response {
                            RpcResponse::Ok { body } => Ok(body),
                            RpcResponse::Err { msg } => Err(anyhow!("{msg}")),
                        });
                    }
                }
            },
            SwarmEvent::Behaviour(C0mputeBehaviourEvent::Rpc(request_response::Event::OutboundFailure {
                request_id,
                error,
                ..
            })) => {
                if let Some(reply) = self.pending_rpcs.remove(&request_id) {
                    let _ = reply.send(Err(anyhow!("rpc failed: {error}")));
                }
            }
            SwarmEvent::Behaviour(C0mputeBehaviourEvent::Gossipsub(
                gossipsub::Event::Message {
                    propagation_source,
                    message,
                    ..
                },
            )) => {
                let msg = GossipMessage {
                    topic: message.topic.into_string(),
                    source: message.source.or(Some(propagation_source)),
                    data: message.data,
                };
                // Send to upstream consumers; ignore errors (no
                // subscribers is fine — the buffer is bounded so this
                // never blocks).
                let _ = self.gossip_tx.send(msg);
            }
            SwarmEvent::Behaviour(C0mputeBehaviourEvent::Gossipsub(gossipsub::Event::SlowPeer {
                peer_id,
                failed_messages,
            })) => {
                let now = std::time::Instant::now();
                let entry = self.slow_peers.entry(peer_id).or_insert((0, now));
                // Heartbeat is 1 s; a gap longer than ~3 s means it recovered.
                entry.0 = if now.duration_since(entry.1) <= Duration::from_secs(3) {
                    entry.0 + 1
                } else {
                    1
                };
                entry.1 = now;
                if entry.0 >= SLOW_PEER_HEARTBEATS {
                    self.slow_peers.remove(&peer_id);
                    warn!(
                        %peer_id,
                        ?failed_messages,
                        "gossipsub send queue stuck for {SLOW_PEER_HEARTBEATS} heartbeats; closing connection"
                    );
                    let _ = self.swarm.lock().await.disconnect_peer_id(peer_id);
                }
            }
            SwarmEvent::Behaviour(C0mputeBehaviourEvent::Mdns(mdns::Event::Discovered(peers))) => {
                let mut sw = self.swarm.lock().await;
                for (peer_id, addr) in peers {
                    debug!(%peer_id, %addr, "mDNS discovered peer");
                    sw.behaviour_mut().kad.add_address(&peer_id, addr.clone());
                    // A LAN neighbour: gossipsub forwards every message on a
                    // shared topic to explicit peers, mesh or not.
                    sw.behaviour_mut().gossipsub.add_explicit_peer(&peer_id);
                }
            }
            // An mDNS record expiring does not mean the peer left: docker
            // bridge peers expire and are rediscovered every few seconds
            // (2,194 discoveries and 1,530 expiries in 20 minutes on dev2's
            // seed, 2026-11-09). Dropping explicit status on every expiry
            // left the peer neither explicit nor meshed (gossipsub ignores
            // GRAFTs from explicit peers) until the next discovery, and
            // messages forwarded meanwhile were lost. The peer stays explicit
            // until its last connection actually closes.
            SwarmEvent::Behaviour(C0mputeBehaviourEvent::Mdns(mdns::Event::Expired(peers))) => {
                for (peer_id, _addr) in peers {
                    debug!(%peer_id, "mDNS peer expired");
                }
            }
            SwarmEvent::ConnectionClosed { peer_id, connection_id, num_established, .. } => {
                if let Some(open) = self.conns.get_mut(&peer_id) {
                    open.remove(&connection_id);
                    if open.is_empty() {
                        self.conns.remove(&peer_id);
                    }
                }
                if num_established > 0 {
                    return;
                }
                self.slow_peers.remove(&peer_id);
                self.swarm
                    .lock()
                    .await
                    .behaviour_mut()
                    .gossipsub
                    .remove_explicit_peer(&peer_id);
            }
            _ => {}
        }
    }

    /// Reserve a slot on `relay` when we want another one and it has a public
    /// TCP address. The circuit listener's address joins our listen
    /// addresses, so identify and Kad hand it to peers like any other.
    async fn maybe_reserve_relay(&mut self, relay: PeerId, listen_addrs: &[Multiaddr]) {
        if self.relay_failed.get(&relay).is_some_and(|(t, wait)| t.elapsed() < *wait) {
            return;
        }
        let public = effectively_public(self.declared_public, self.nat_public, self.last_public.map(|t| t.elapsed()));
        if self.relay_listeners.contains_key(&relay)
            || !wants_relay_reservation(
                relay_client_disabled() || self.no_relay_reservations,
                public,
                self.relay_listeners.len(),
            )
        {
            return;
        }
        let any = relay_allow_private();
        let Some(base) = listen_addrs.iter().filter(|a| any || is_public_addr(a)).find_map(plain_tcp_addr) else {
            return;
        };
        let addr = circuit_listen_addr(&base, relay);
        let r = self.swarm.lock().await.listen_on(addr.clone());
        match r {
            Ok(id) => {
                info!(%relay, %addr, "relay: requesting a reservation");
                self.relay_listeners.insert(relay, id);
            }
            Err(e) => debug!(%relay, err = %e, "relay: listen on circuit failed"),
        }
    }

    async fn handle_kad_progress(&mut self, id: kad::QueryId, result: kad::QueryResult) {
        if let kad::QueryResult::GetClosestPeers(r) = &result
            && let Some((target, reply)) = self.pending_find_peers.remove(&id)
        {
            let peers = match r {
                Ok(ok) => &ok.peers,
                Err(kad::GetClosestPeersError::Timeout { peers, .. }) => peers,
            };
            let addrs: Vec<Multiaddr> = peers
                .iter()
                .filter(|p| p.peer_id == target)
                .flat_map(|p| p.addrs.iter().cloned())
                .collect();
            let mut sw = self.swarm.lock().await;
            for a in &addrs {
                sw.behaviour_mut().kad.add_address(&target, a.clone());
            }
            let table: usize = sw.behaviour_mut().kad.kbuckets().map(|b| b.num_entries()).sum();
            debug!(%target, found = addrs.len(), peers_seen = peers.len(), routing_table = table, ok = r.is_ok(), "find_peer: DHT lookup done");
            let _ = reply.send(addrs);
            return;
        }
        match result {
            kad::QueryResult::GetProviders(Ok(kad::GetProvidersOk::FoundProviders {
                key,
                providers,
            })) => {
                let Some(reply) = self.pending_kad_lookups.remove(&id) else {
                    return;
                };
                let chunk_hash = match Hash::from_hex(&hex::encode(key.as_ref())) {
                    Ok(h) => h,
                    Err(_) => {
                        let _ = reply.send(Err(anyhow!("kad returned key wasn't a valid hash")));
                        return;
                    }
                };
                if providers.is_empty() {
                    let _ = reply.send(Err(anyhow!("no providers for {}", chunk_hash)));
                    return;
                }
                let provider = *providers.iter().next().unwrap();
                let req_id = self
                    .swarm
                    .lock()
                    .await
                    .behaviour_mut()
                    .fetch
                    .send_request(&provider, FetchRequest { chunk_hash });
                self.pending_fetches.insert(req_id, reply);
                self.fetch_targets.insert(req_id, chunk_hash);
            }
            kad::QueryResult::GetProviders(Ok(
                kad::GetProvidersOk::FinishedWithNoAdditionalRecord { .. },
            )) => {
                if let Some(reply) = self.pending_kad_lookups.remove(&id) {
                    let _ = reply.send(Err(anyhow!("kad lookup finished with no providers")));
                }
            }
            kad::QueryResult::GetProviders(Err(e)) => {
                if let Some(reply) = self.pending_kad_lookups.remove(&id) {
                    let _ = reply.send(Err(anyhow!("kad get_providers error: {e}")));
                }
            }
            _ => {}
        }
    }

    async fn handle_fetch_message(
        &mut self,
        _peer: PeerId,
        message: request_response::Message<FetchRequest, FetchResponse>,
    ) {
        match message {
            request_response::Message::Request {
                request, channel, ..
            } => {
                let src = self.local_source.clone();
                let weak = self.cmd_weak.clone();
                tokio::spawn(async move {
                    let resp = match src {
                        Some(src) => match src.read_chunk(&request.chunk_hash).await {
                            Ok(bytes) => FetchResponse::Ok { bytes },
                            Err(_) => FetchResponse::NotFound,
                        },
                        None => FetchResponse::NotFound,
                    };
                    if let Some(tx) = weak.upgrade() {
                        let _ = tx.send(Cmd::FetchRespond { channel, resp }).await;
                    }
                });
            }
            request_response::Message::Response {
                request_id,
                response,
                ..
            } => {
                if let Some(reply) = self.pending_fetches.remove(&request_id) {
                    self.fetch_targets.remove(&request_id);
                    match response {
                        FetchResponse::Ok { bytes } => {
                            let _ = reply.send(Ok(bytes));
                        }
                        FetchResponse::NotFound => {
                            let _ =
                                reply.send(Err(anyhow!("provider returned NotFound for chunk")));
                        }
                    }
                }
            }
        }
    }
}

enum EventOrCmd {
    Event(SwarmEvent<C0mputeBehaviourEvent>),
    Cmd(Cmd),
}

// hex helper since we use it in handle_kad_progress
mod hex {
    pub fn encode(bytes: &[u8]) -> String {
        let mut s = String::with_capacity(bytes.len() * 2);
        for b in bytes {
            s.push_str(&format!("{:02x}", b));
        }
        s
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    struct InMemSource {
        bytes: Vec<u8>,
        hash: Hash,
    }

    #[async_trait]
    impl ChunkSource for InMemSource {
        async fn read_chunk(&self, hash: &Hash) -> Result<Vec<u8>> {
            if *hash == self.hash {
                Ok(self.bytes.clone())
            } else {
                Err(anyhow!("not found"))
            }
        }
    }

    fn tempdir(name: &str) -> std::path::PathBuf {
        let p = std::env::temp_dir().join(format!(
            "c0mpute-net-test-{}-{}",
            name,
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&p).unwrap();
        p
    }

    /// End-to-end: two libp2p swarms find each other, host A announces a
    /// chunk, host B fetches it via Kad provider lookup + request/response.
    #[tokio::test]
    async fn two_node_announce_fetch_roundtrip() {
        let _ = tracing_subscriber::fmt()
            .with_env_filter("c0mpute_net=info,libp2p_kad=warn")
            .with_test_writer()
            .try_init();

        let payload = b"hello c0mpute libp2p".to_vec();
        let h = Hash::of(&payload);

        // Node A: holds the data, will announce + serve.
        let src_a = Arc::new(InMemSource {
            bytes: payload.clone(),
            hash: h,
        });
        let net_a = Libp2pNetwork::spawn(
            NetworkConfig::for_dir(tempdir("a"))
                .with_listen(vec!["/ip4/127.0.0.1/tcp/0".parse().unwrap()])
                .with_local_source(src_a),
        )
        .await
        .unwrap();

        // Wait for A to actually be listening, then grab its listen addr.
        let a_addr = wait_for_listen(&net_a).await;
        let a_full = a_addr.with(libp2p::multiaddr::Protocol::P2p(net_a.peer_id()));

        // Node B: read-only client. Dials A using its full listen addr.
        let net_b = Libp2pNetwork::spawn(
            NetworkConfig::for_dir(tempdir("b"))
                .with_listen(vec!["/ip4/127.0.0.1/tcp/0".parse().unwrap()])
                .with_bootstrap(vec![a_full.clone()]),
        )
        .await
        .unwrap();

        // Distinct peers, sanity.
        assert_ne!(net_a.peer_id(), net_b.peer_id());

        // A announces it provides the chunk.
        net_a.announce(&h).await.unwrap();

        // Give the connection + identify exchange time to complete +
        // populate B's Kad routing table with A's address.
        tokio::time::sleep(Duration::from_millis(800)).await;

        // B fetches the chunk via Kad provider lookup → request/response.
        let bytes = net_b
            .fetch(&ChunkRequest {
                chunk_hash: h,
                shard_index: None,
            })
            .await
            .expect("fetch should succeed");
        assert_eq!(bytes, payload);
    }

    #[test]
    fn dial_plan_skips_a_peer_already_connected_directly() {
        let peer = PeerId::random();
        let direct: Multiaddr = format!("/ip4/23.95.228.174/tcp/31352/p2p/{peer}").parse().unwrap();
        let other: Multiaddr = format!("/ip4/23.95.228.174/tcp/8443/p2p/{peer}").parse().unwrap();
        let relay = PeerId::random();
        let circuit: Multiaddr =
            format!("/ip4/1.2.3.4/tcp/7777/p2p/{relay}/p2p-circuit/p2p/{peer}").parse().unwrap();
        // Nothing open: dial, by peer so a second dial in flight is not doubled.
        assert_eq!(dial_plan(&direct, None), DialPlan::Dial(Some(peer)));
        assert_eq!(dial_plan(&direct, Some(&HashMap::new())), DialPlan::Dial(Some(peer)));
        // A direct connection is open: neither of its addresses is dialed again.
        let open_direct = HashMap::from([(ConnectionId::new_unchecked(1), false)]);
        assert_eq!(dial_plan(&direct, Some(&open_direct)), DialPlan::Skip);
        assert_eq!(dial_plan(&other, Some(&open_direct)), DialPlan::Skip);
        assert_eq!(dial_plan(&circuit, Some(&open_direct)), DialPlan::Skip);
        // Only a relayed one: a direct address is still worth trying, another
        // relayed one is not.
        let open_relayed = HashMap::from([(ConnectionId::new_unchecked(2), true)]);
        assert_eq!(dial_plan(&direct, Some(&open_relayed)), DialPlan::Dial(Some(peer)));
        assert_eq!(dial_plan(&circuit, Some(&open_relayed)), DialPlan::Skip);
        // Issue #799: a relayed connection is closed only once a direct one is open.
        assert!(redundant_relayed(&open_relayed).is_empty(), "the relay is the only way: keep it");
        let mixed = HashMap::from([
            (ConnectionId::new_unchecked(1), false),
            (ConnectionId::new_unchecked(2), true),
            (ConnectionId::new_unchecked(3), true),
        ]);
        assert_eq!(redundant_relayed(&mixed), vec![ConnectionId::new_unchecked(2), ConnectionId::new_unchecked(3)]);
        assert!(redundant_relayed(&HashMap::from([(ConnectionId::new_unchecked(1), false)])).is_empty());
        assert!(redundant_relayed(&HashMap::new()).is_empty());
        // An address without a peer id cannot be matched: dialed as given.
        let bare: Multiaddr = "/ip4/23.95.228.174/tcp/31352".parse().unwrap();
        assert_eq!(dial_plan(&bare, Some(&open_direct)), DialPlan::Dial(None));
    }

    /// Dialing a connected peer again and again (what every finished job did
    /// to its buyer) keeps one connection, not one per dial.
    #[tokio::test]
    async fn repeated_dials_to_a_connected_peer_open_no_new_connections() {
        let net_a = Libp2pNetwork::spawn(
            NetworkConfig::for_dir(tempdir("redial-a")).with_listen(vec!["/ip4/127.0.0.1/tcp/0".parse().unwrap()]),
        )
        .await
        .unwrap();
        let a_full = wait_for_listen(&net_a)
            .await
            .with(libp2p::multiaddr::Protocol::P2p(net_a.peer_id()));
        let net_b = Libp2pNetwork::spawn(
            NetworkConfig::for_dir(tempdir("redial-b")).with_listen(vec!["/ip4/127.0.0.1/tcp/0".parse().unwrap()]),
        )
        .await
        .unwrap();
        net_b.dial(a_full.clone()).await.unwrap();
        for _ in 0..50 {
            if net_b.connection_count(net_a.peer_id()).await > 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert_eq!(net_b.connection_count(net_a.peer_id()).await, 1);
        for _ in 0..20 {
            net_b.dial(a_full.clone()).await.unwrap();
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
        assert_eq!(net_b.connection_count(net_a.peer_id()).await, 1);
        assert_eq!(net_a.connection_count(net_b.peer_id()).await, 1);
    }

    /// The per-peer cap holds even against a peer that dials without asking
    /// whether it is connected (an older worker, or a raw swarm dial).
    #[tokio::test]
    async fn a_peer_cannot_open_more_than_the_per_peer_cap() {
        let net_a = Libp2pNetwork::spawn(
            NetworkConfig::for_dir(tempdir("cap-a")).with_listen(vec!["/ip4/127.0.0.1/tcp/0".parse().unwrap()]),
        )
        .await
        .unwrap();
        let a_addr = wait_for_listen(&net_a).await;
        let net_b = Libp2pNetwork::spawn(
            NetworkConfig::for_dir(tempdir("cap-b")).with_listen(vec!["/ip4/127.0.0.1/tcp/0".parse().unwrap()]),
        )
        .await
        .unwrap();
        // A bare address carries no peer id, so each of these really dials.
        for _ in 0..(MAX_CONNECTIONS_PER_PEER * 3) {
            let _ = net_b.dial(a_addr.clone()).await;
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
        tokio::time::sleep(Duration::from_millis(800)).await;
        let n = net_a.connection_count(net_b.peer_id()).await;
        assert!(n >= 1 && n <= MAX_CONNECTIONS_PER_PEER as usize, "A holds {n} connections to B");
        let n = net_b.connection_count(net_a.peer_id()).await;
        assert!(n >= 1 && n <= MAX_CONNECTIONS_PER_PEER as usize, "B holds {n} connections to A");
    }

    async fn wait_for_listen(net: &Libp2pNetwork) -> Multiaddr {
        for _ in 0..50 {
            let addrs = net.listen_addrs().await.unwrap_or_default();
            if let Some(a) = addrs.into_iter().next() {
                return a;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("node never bound a listen addr");
    }

    struct Echo;

    #[async_trait]
    impl RpcHandler for Echo {
        async fn handle(&self, _peer: PeerId, body: Vec<u8>) -> std::result::Result<Vec<u8>, String> {
            if body == b"fail" {
                return Err("asked to fail".into());
            }
            let mut out = b"echo:".to_vec();
            out.extend(body);
            Ok(out)
        }
    }

    /// Named-service RPC between two nodes: answers, errors, unknown service.
    #[tokio::test]
    async fn two_node_rpc_roundtrip() {
        let net_a = Libp2pNetwork::spawn(
            NetworkConfig::for_dir(tempdir("rpc-a")).with_listen(vec!["/ip4/127.0.0.1/tcp/0".parse().unwrap()]),
        )
        .await
        .unwrap();
        net_a.register_rpc("echo", Arc::new(Echo));
        let a_full = wait_for_listen(&net_a)
            .await
            .with(libp2p::multiaddr::Protocol::P2p(net_a.peer_id()));
        let net_b = Libp2pNetwork::spawn(
            NetworkConfig::for_dir(tempdir("rpc-b"))
                .with_listen(vec!["/ip4/127.0.0.1/tcp/0".parse().unwrap()])
                .with_bootstrap(vec![a_full]),
        )
        .await
        .unwrap();
        let big = vec![7u8; 200_000];
        let got = net_b.rpc(net_a.peer_id(), "echo", big.clone()).await.unwrap();
        assert_eq!(&got[..5], b"echo:");
        assert_eq!(&got[5..], &big[..]);
        let err = net_b.rpc(net_a.peer_id(), "echo", b"fail".to_vec()).await.unwrap_err();
        assert!(err.to_string().contains("asked to fail"), "{err}");
        let err = net_b.rpc(net_a.peer_id(), "nope", vec![]).await.unwrap_err();
        assert!(err.to_string().contains("not served"), "{err}");
        assert!(net_b.connected_peers().await.contains(&net_a.peer_id()));
        // Calling yourself runs the local handler.
        assert_eq!(net_a.rpc(net_a.peer_id(), "echo", b"x".to_vec()).await.unwrap(), b"echo:x");
    }

    /// gossipsub publish/subscribe across two nodes.
    #[tokio::test]
    async fn two_node_gossipsub_publish_receive() {
        let _ = tracing_subscriber::fmt()
            .with_env_filter("c0mpute_net=info,libp2p_gossipsub=warn")
            .with_test_writer()
            .try_init();

        let net_a = Libp2pNetwork::spawn(
            NetworkConfig::for_dir(tempdir("gs-a"))
                .with_listen(vec!["/ip4/127.0.0.1/tcp/0".parse().unwrap()]),
        )
        .await
        .unwrap();
        let a_addr = wait_for_listen(&net_a).await;
        let a_full = a_addr.with(libp2p::multiaddr::Protocol::P2p(net_a.peer_id()));

        let net_b = Libp2pNetwork::spawn(
            NetworkConfig::for_dir(tempdir("gs-b"))
                .with_listen(vec!["/ip4/127.0.0.1/tcp/0".parse().unwrap()])
                .with_bootstrap(vec![a_full]),
        )
        .await
        .unwrap();

        // Both nodes subscribe to the same topic, then A publishes a
        // payload and B should receive it.
        let topic = "c0mpute/test/v1";
        net_a.subscribe(topic).await.unwrap();
        net_b.subscribe(topic).await.unwrap();

        // gossipsub needs a moment for the mesh to connect.
        tokio::time::sleep(Duration::from_millis(800)).await;

        let mut rx = net_b.messages();
        let payload = b"hello gossipsub from a".to_vec();
        net_a.publish(topic, payload.clone()).await.unwrap();

        // Wait up to 3s for delivery.
        let received = tokio::time::timeout(Duration::from_secs(3), rx.recv())
            .await
            .expect("gossipsub message should arrive within 3s")
            .expect("broadcast channel should not be closed");

        assert_eq!(received.topic, topic);
        assert_eq!(received.data, payload);
        assert_eq!(received.source, Some(net_a.peer_id()));
    }
    #[test]
    fn public_addr_classification() {
        let p = |s: &str| is_public_addr(&s.parse::<Multiaddr>().unwrap());
        assert!(p("/ip4/8.8.8.8/tcp/4001"));
        assert!(p("/ip6/2606:4700::1111/tcp/4001"));
        assert!(p("/dns4/gateway.c0mpute.com/tcp/4001"));
        for private in [
            "/ip4/127.0.0.1/tcp/1",
            "/ip4/10.1.2.3/tcp/1",
            "/ip4/192.168.1.5/tcp/1",
            "/ip4/172.17.0.2/tcp/1",
            "/ip4/100.64.0.1/tcp/1",
            "/ip4/169.254.1.1/tcp/1",
            "/ip4/0.0.0.0/tcp/1",
            "/ip6/::1/tcp/1",
            "/ip6/fd00::1/tcp/1",
            "/ip6/fe80::1/tcp/1",
        ] {
            assert!(!p(private), "{private} is not public");
        }
    }

    #[test]
    fn public_grace_and_relay_backoff() {
        assert!(effectively_public(true, false, None), "declared address wins");
        assert!(effectively_public(false, true, None));
        assert!(effectively_public(false, false, Some(Duration::from_secs(60))), "one Private right after Public is noise");
        assert!(!effectively_public(false, false, Some(PUBLIC_GRACE)), "grace runs out");
        assert!(!effectively_public(false, false, None));
        assert_eq!(
            relay_backoff("Err(Custom { kind: Other, error: Other(Left(Left(Left(Reservation(Protocol(NoAddressesInReservation)))))) })"),
            Duration::from_secs(6 * 60 * 60)
        );
        assert_eq!(relay_backoff("Err(Io(ConnectionReset))"), RELAY_RETRY_AFTER);
    }

    #[test]
    fn relay_server_refuses_reservations_without_an_external_address() {
        let ready = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let mut cfg = relay_server_config(ready.clone());
        let addr: Multiaddr = "/ip4/8.8.8.8/tcp/1".parse().unwrap();
        let ours = cfg.reservation_rate_limiters.last_mut().unwrap();
        assert!(!ours.try_next(PeerId::random(), &addr, std::time::Instant::now()));
        ready.store(true, std::sync::atomic::Ordering::Relaxed);
        assert!(ours.try_next(PeerId::random(), &addr, std::time::Instant::now()));

        // What flips `ready`: a direct external address, never our own slot
        // on someone else's relay.
        let relay = PeerId::random();
        let circuit: Multiaddr = format!("/ip4/8.8.8.8/tcp/4001/p2p/{relay}/p2p-circuit").parse().unwrap();
        let quic: Multiaddr = "/ip4/9.9.9.9/udp/4001/quic-v1".parse().unwrap();
        let none: [Multiaddr; 0] = [];
        assert!(!has_direct_external(&none));
        assert!(!has_direct_external(&[circuit.clone()]), "a circuit address alone is not reachable");
        assert!(has_direct_external(&[addr.clone()]));
        assert!(has_direct_external(&[circuit, quic]));
    }

    #[test]
    fn relay_reservation_decision_and_addrs() {
        assert!(wants_relay_reservation(false, false, 0));
        assert!(wants_relay_reservation(false, false, MAX_RELAY_RESERVATIONS - 1));
        assert!(!wants_relay_reservation(false, false, MAX_RELAY_RESERVATIONS));
        assert!(!wants_relay_reservation(false, true, 0), "a public node never reserves");
        assert!(!wants_relay_reservation(true, false, 0), "C0MPUTE_DISABLE_RELAY wins");

        let peer = PeerId::random();
        let plain = plain_tcp_addr(&format!("/ip4/8.8.8.8/tcp/4001/p2p/{peer}").parse().unwrap()).unwrap();
        assert_eq!(plain.to_string(), "/ip4/8.8.8.8/tcp/4001");
        assert!(plain_tcp_addr(&"/ip4/8.8.8.8/udp/4001/quic-v1".parse().unwrap()).is_none());
        assert!(
            plain_tcp_addr(&format!("/ip4/8.8.8.8/tcp/1/p2p/{peer}/p2p-circuit").parse().unwrap()).is_none(),
            "a circuit address is not a relay's own address"
        );
        let c = circuit_listen_addr(&plain, peer);
        assert_eq!(c.to_string(), format!("/ip4/8.8.8.8/tcp/4001/p2p/{peer}/p2p-circuit"));

        let ext = external_from_env(Some(" /ip4/8.8.8.8/tcp/7000 , /ip4/10.0.0.1/tcp/7000,junk,/dns4/x.example/tcp/1"));
        let ext: Vec<String> = ext.iter().map(ToString::to_string).collect();
        assert_eq!(ext, vec!["/ip4/8.8.8.8/tcp/7000", "/dns4/x.example/tcp/1"]);
        assert!(external_from_env(None).is_empty());
    }

    /// A node that cannot be dialed directly reserves a slot on a public
    /// relay and is reached through `/p2p-circuit`: a third node that never
    /// learned its real address dials the circuit and an RPC goes through.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn unreachable_node_is_reached_through_a_relay() {
        let _ = tracing_subscriber::fmt()
            .with_env_filter(tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "c0mpute_net=info".into()))
            .with_test_writer()
            .try_init();
        // SAFETY: set before any node starts; the test owns its process env.
        unsafe {
            std::env::set_var("C0MPUTE_DISABLE_MDNS", "1");
        }
        let relay = Libp2pNetwork::spawn(
            NetworkConfig::for_dir(tempdir("relay-r")).with_listen(vec!["/ip4/127.0.0.1/tcp/0".parse().unwrap()]),
        )
        .await
        .unwrap();
        let r_addr = wait_for_listen(&relay).await;
        // Loopback stands in for the relay's public address.
        relay.add_external_address(r_addr.clone()).await;

        // `hidden` listens nowhere: the only way in is the circuit.
        let hidden = Libp2pNetwork::spawn(NetworkConfig::for_dir(tempdir("relay-hidden")).with_listen(vec![]))
            .await
            .unwrap();
        struct Echo;
        #[async_trait]
        impl RpcHandler for Echo {
            async fn handle(&self, _peer: PeerId, body: Vec<u8>) -> std::result::Result<Vec<u8>, String> {
                Ok(body)
            }
        }
        hidden.register_rpc("test.echo", Arc::new(Echo));
        let circuit = circuit_listen_addr(&r_addr, relay.peer_id());
        hidden.dial(r_addr.clone().with(Protocol::P2p(relay.peer_id()))).await.unwrap();
        // Reserve over an open connection, as a node does after identify (a
        // reservation asked while the first dial is in flight is dropped).
        for _ in 0..50 {
            if hidden.is_connected(relay.peer_id()).await {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        hidden.listen_on(circuit.clone()).await.unwrap();

        // Wait for the reservation: the circuit address shows up as a listener.
        let mut reserved = false;
        for _ in 0..100 {
            if hidden.listen_addrs().await.unwrap().iter().any(|a| a.iter().any(|p| p == Protocol::P2pCircuit)) {
                reserved = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        assert!(reserved, "hidden node got a relay reservation");

        let client = Libp2pNetwork::spawn(
            NetworkConfig::for_dir(tempdir("relay-client")).with_listen(vec!["/ip4/127.0.0.1/tcp/0".parse().unwrap()]),
        )
        .await
        .unwrap();
        client.dial(circuit.with(Protocol::P2p(hidden.peer_id()))).await.unwrap();
        let mut answer = None;
        for _ in 0..50 {
            if client.is_connected(hidden.peer_id()).await {
                answer = Some(client.rpc(hidden.peer_id(), "test.echo", b"through the relay".to_vec()).await);
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        let answer = answer.expect("client connected to the hidden node through the relay");
        assert_eq!(answer.unwrap(), b"through the relay");
    }

    /// A direct send arrives on the receiver's gossip stream, attributed to
    /// the sender, with no topic subscription or mesh at all; non-job topics
    /// and sends to ourselves are refused.
    /// Two peers that only share a third (both bootstrapped to it, never
    /// told each other's address) find and reach each other through the DHT.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn peers_known_only_through_a_third_reach_each_other() {
        // SAFETY: set before any node starts; the test owns its process env.
        unsafe { std::env::set_var("C0MPUTE_DISABLE_MDNS", "1") };
        let hub = Libp2pNetwork::spawn(
            NetworkConfig::for_dir(tempdir("reach-hub")).with_listen(vec!["/ip4/127.0.0.1/tcp/0".parse().unwrap()]),
        )
        .await
        .unwrap();
        let hub_addr = wait_for_listen(&hub).await.with(libp2p::multiaddr::Protocol::P2p(hub.peer_id()));
        let mk = |name: &'static str, boot: Multiaddr| async move {
            Libp2pNetwork::spawn(
                NetworkConfig::for_dir(tempdir(name))
                    .with_listen(vec!["/ip4/127.0.0.1/tcp/0".parse().unwrap()])
                    .with_bootstrap(vec![boot]),
            )
            .await
            .unwrap()
        };
        let a = mk("reach-a", hub_addr.clone()).await;
        let b = mk("reach-b", hub_addr).await;
        tokio::time::sleep(Duration::from_secs(1)).await;
        // The hub's routing table knows b: a DHT lookup from a finds it.
        let found = a.find_peer(b.peer_id(), Duration::from_secs(10)).await;
        assert!(!found.is_empty(), "find_peer found b's addresses through the hub");
        a.reach(b.peer_id(), Duration::from_secs(10)).await.expect("a reaches b through the hub's routing table");
        assert!(a.is_connected(b.peer_id()).await);
        let topic = "c0mpute/jobs/diffusion.txt2img";
        b.reach(a.peer_id(), Duration::from_secs(10)).await.unwrap();
        a.send_direct(b.peer_id(), topic, b"x", Duration::from_secs(5)).await.unwrap();
    }

    #[tokio::test]
    async fn direct_send_reaches_the_peer_without_a_mesh() {
        let net_a = Libp2pNetwork::spawn(
            NetworkConfig::for_dir(tempdir("direct-a"))
                .with_listen(vec!["/ip4/127.0.0.1/tcp/0".parse().unwrap()]),
        )
        .await
        .unwrap();
        let a_addr = wait_for_listen(&net_a).await;
        let net_b = Libp2pNetwork::spawn(
            NetworkConfig::for_dir(tempdir("direct-b"))
                .with_listen(vec!["/ip4/127.0.0.1/tcp/0".parse().unwrap()]),
        )
        .await
        .unwrap();
        net_b.add_peer_address(net_a.peer_id(), a_addr).await;

        let mut rx = net_a.messages();
        let topic = "c0mpute/jobs/diffusion.txt2img";
        net_b
            .send_direct(net_a.peer_id(), topic, b"bid", Duration::from_secs(10))
            .await
            .unwrap();
        let got = tokio::time::timeout(Duration::from_secs(3), rx.recv())
            .await
            .expect("direct message should arrive")
            .unwrap();
        assert_eq!(got.topic, topic);
        assert_eq!(got.data, b"bid");
        assert_eq!(got.source, Some(net_b.peer_id()));

        assert!(
            net_b
                .send_direct(net_a.peer_id(), "c0mpute/cap/v1", b"x", Duration::from_secs(5))
                .await
                .is_err()
        );
        assert!(
            net_b
                .send_direct(net_b.peer_id(), topic, b"x", Duration::from_secs(5))
                .await
                .is_err()
        );
    }

    #[test]
    fn direct_body_round_trips() {
        let body = encode_direct("c0mpute/jobs/x", b"payload");
        assert_eq!(
            decode_direct(&body),
            Some(("c0mpute/jobs/x".to_string(), b"payload".to_vec()))
        );
        assert_eq!(decode_direct(&[0]), None);
        assert_eq!(decode_direct(&[0, 9, b'a']), None);
    }
}
