//! Experimental Scallion link layer: circuits between real nodes, carried
//! over authenticated libp2p streams.
//!
//! The handshake (`scallion_handshake`) is a pure state machine; this module
//! moves its [`LinkMsg`]s between peers. Every link is a libp2p stream on the
//! dedicated protocol [`LINK_PROTOCOL`], inside a connection that libp2p
//! Noise already authenticates, so the peer id a message arrives from is the
//! peer that sent it. Each message is one length-prefixed frame of at most
//! [`MAX_FRAME`] bytes; a longer length closes the link before anything is
//! allocated. A length of zero is a keepalive: it carries nothing, and
//! each end of a link sends one when it has sent nothing else for
//! [`KEEPALIVE_INTERVAL`]. A link heard nothing from for
//! [`KEEPALIVE_TIMEOUT`] is closed, and its circuits are destroyed as for
//! any closed link, so a hop that vanishes without closing its connections
//! (power loss, a partition) is noticed in seconds, not when TCP gives up.
//!
//! Direction comes from who opened the stream: a stream a peer opened to us
//! carries messages from the client side of a circuit (`Create`, forward
//! cells), and a stream we opened to the next hop carries its answers. A
//! client opens its own stream to the guard for each circuit.
//!
//! The relay ([`start_relay`]) enforces bounds on everything a peer can make
//! it hold: links in total, inbound (with slots kept for outbound links) and
//! per peer, circuits in total and per peer, `Create`s per peer per window,
//! queued frames per link, exit streams per circuit, plus a handshake
//! timeout (a link that never creates a circuit, an extend that never
//! answers) and an idle timeout per circuit. A link queue that would
//! overflow destroys the circuit holding the most frames on it, rather than
//! buffering without bound or punishing whichever circuit sent next.
//!
//! Nothing here runs unless the operator turned relay carrying on: without
//! [`start_relay`] the protocol is not even advertised, and a relay without
//! an [`ExitService`] answers every exit request with `NotAnExit`.
//!
//! This is NOT a VPN and makes no anonymity claim. It has had no independent
//! security review; multi-host tests only on the project's own hosts. Spec:
//! docs/protocol/scallion-link.md. Threat model:
//! docs/protocol/scallion-threat-model.md.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::{Result, anyhow, bail, ensure};
use futures::io::{ReadHalf, WriteHalf};
use futures::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, StreamExt};
use libp2p::swarm::Stream;
use libp2p::{PeerId, StreamProtocol};
use libp2p_stream::IncomingStreams;
use serde::Serialize;
use tokio::sync::{Semaphore, mpsc, oneshot};
use tokio::task::JoinHandle;
use tokio::time::Instant;
use tracing::{debug, info, warn};

use crate::Libp2pNetwork;
use crate::scallion_handshake::{
    CircuitClient, ClientEvent, DestroyReason, HOPS, LinkId, LinkMsg, MAX_LINK_MSG, RelayAction, RelayCircuit,
    RelayStaticKey,
    VerifiedRelay,
};
use crate::scallion_stream::{
    CircuitKey, EndReason, ExitEvent, ExitReport, ExitService, ExitStream, MAX_STREAM_DATA, SENDME_EVERY,
    STREAM_WINDOW, StreamCell, StreamId, spawn_exit_stream,
};

/// The libp2p protocol Scallion link messages travel on.
/// v2 added the `early` flag on cells (bounded path length) and strict
/// in-order sequence numbers. v3 added the keepalive frame (a zero length),
/// which a v2 peer treats as a bad frame and closes the link on, so the two
/// do not negotiate each other.
pub const LINK_PROTOCOL: StreamProtocol = StreamProtocol::new("/c0mpute/scallion/link/3");

/// An end of a link that has sent nothing for this long sends a keepalive.
pub const KEEPALIVE_INTERVAL: Duration = Duration::from_secs(5);

/// A link nothing was heard on for this long (four keepalives' worth) is
/// taken for dead and closed. It has to outlast a stall on a bad path, not
/// only a healthy one: the first multi-host run used 2 s and 7 s, and a
/// transfer over a relayed link with round trips of 0.5 to 2.3 s stalled
/// for 6.3 s and was cut by its own relays, which had not vanished.
pub const KEEPALIVE_TIMEOUT: Duration = Duration::from_secs(20);

/// The client's keepalive timing on its link to the guard.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Keepalive {
    /// Send one after this long without writing to the guard.
    pub interval: Duration,
    /// End the circuit after this long without hearing from the guard.
    pub timeout: Duration,
}

impl Default for Keepalive {
    fn default() -> Self {
        Self { interval: KEEPALIVE_INTERVAL, timeout: KEEPALIVE_TIMEOUT }
    }
}

/// Largest frame body: one encoded [`LinkMsg`].
pub const MAX_FRAME: usize = MAX_LINK_MSG;

/// How often the relay checks its timeouts.
const TICK: Duration = Duration::from_millis(250);

/// Bounds a relay enforces. Every one is a cap on what a peer can make the
/// relay hold or wait for.
#[derive(Clone, Debug)]
pub struct LinkLimits {
    /// Open link streams, all peers together, inbound and outbound.
    pub max_links: usize,
    /// Link streams peers may open to us, all peers together. Kept below
    /// `max_links` so inbound links can never take the slots this relay
    /// needs to extend circuits to their next hop.
    pub max_inbound_links: usize,
    /// Link streams one peer may open to us.
    pub max_links_per_peer: usize,
    /// Circuits through this relay, all peers together.
    pub max_circuits: usize,
    /// Circuits one previous hop may hold here.
    pub max_circuits_per_peer: usize,
    /// `Create`s one peer may send per `create_window`. Each costs an X25519
    /// handshake; a refused one costs none.
    pub max_creates_per_peer: u32,
    pub create_window: Duration,
    /// Frames queued for sending on one link, all its circuits together.
    /// When a frame does not fit, the circuit holding the most frames on
    /// that link is destroyed (frames of a destroyed circuit are discarded,
    /// so up to twice this many can sit in the channel for a moment).
    pub link_queue: usize,
    /// Exit streams one circuit may hold open.
    pub max_streams_per_circuit: usize,
    /// A link that has created no circuit, an outbound link that is not
    /// open, or an extend that has not answered, within this, is dropped.
    pub handshake_timeout: Duration,
    /// A circuit with no traffic for this long is destroyed.
    pub idle_timeout: Duration,
    /// One frame that cannot be written within this closes the link.
    pub write_timeout: Duration,
    /// A link this relay has sent nothing on for this long gets a keepalive.
    pub keepalive_interval: Duration,
    /// An open link nothing arrived on for this long is closed. Its circuits
    /// are destroyed and their other neighbours told, as for any closed link.
    pub keepalive_timeout: Duration,
}

impl Default for LinkLimits {
    fn default() -> Self {
        Self {
            max_links: 64,
            max_inbound_links: 48,
            max_links_per_peer: 4,
            max_circuits: 512,
            max_circuits_per_peer: 16,
            max_creates_per_peer: 20,
            create_window: Duration::from_secs(10),
            link_queue: 96,
            max_streams_per_circuit: 8,
            handshake_timeout: Duration::from_secs(20),
            idle_timeout: Duration::from_secs(300),
            write_timeout: Duration::from_secs(30),
            keepalive_interval: KEEPALIVE_INTERVAL,
            keepalive_timeout: KEEPALIVE_TIMEOUT,
        }
    }
}

impl LinkLimits {
    /// The most frame bytes a relay can queue for sending, all links
    /// together. Per-circuit state on top of this is a few hundred bytes plus,
    /// at an exit, at most `max_streams_per_circuit` streams of
    /// [`STREAM_WINDOW`] cells each.
    pub fn max_queued_bytes(&self) -> usize {
        self.max_links * channel_capacity(self.link_queue) * (MAX_FRAME + 4)
    }
}

/// Frames a link's channel can hold: its counted queue plus room for frames
/// of circuits destroyed while their frames were still queued.
fn channel_capacity(link_queue: usize) -> usize {
    link_queue.max(1) * 2
}

/// Undeliverable cells (stream cells this hop cannot act on: data for a
/// stream it does not hold, a `Begin` at a relay that is not an exit,
/// garbage) one circuit may send before it is destroyed. Legitimate races
/// (data in flight when a stream ends) stay far below this.
const MAX_UNDELIVERABLE: u32 = 256;

/// Counters a running relay keeps, for status output and tests.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
pub struct RelayStats {
    pub links: usize,
    pub circuits: usize,
    pub circuits_built: u64,
    pub circuits_refused: u64,
    pub links_refused: u64,
    pub links_closed_bad_frame: u64,
    pub handshake_timeouts: u64,
    /// Links closed because nothing, not even a keepalive, arrived on them
    /// for the keepalive timeout.
    pub links_closed_silent: u64,
    pub idle_timeouts: u64,
    pub extend_failures: u64,
    pub cells_rejected: u64,
    pub circuits_dropped_full: u64,
    pub creates_rate_limited: u64,
    pub circuits_closed_misbehaving: u64,
    pub exit_streams_opened: u64,
    pub exit_streams_refused: u64,
}

/// What a relay is started with.
pub struct RelayOptions {
    /// This relay's Noise static key: the one its descriptor advertises.
    pub key: RelayStaticKey,
    /// `Some` only when the operator opted in to the exit role.
    pub exit: Option<ExitService>,
    pub limits: LinkLimits,
}

/// A running relay. Dropping it stops the relay and unregisters the protocol.
pub struct RelayHandle {
    task: JoinHandle<()>,
    stats: Arc<Mutex<RelayStats>>,
    exit: bool,
    /// Test builds only: makes this relay misbehave on the wire
    /// ([`tests::Misbehaviour`]). The field does not exist in any other
    /// build, so no shipped relay can be switched to it.
    #[cfg(test)]
    pub(crate) hostile: tests::Hostile,
}

impl RelayHandle {
    pub fn stats(&self) -> RelayStats {
        *self.stats.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Whether this relay serves exit streams.
    pub fn is_exit(&self) -> bool {
        self.exit
    }

    pub fn is_running(&self) -> bool {
        !self.task.is_finished()
    }
}

impl Drop for RelayHandle {
    fn drop(&mut self) {
        self.task.abort();
    }
}

// ---------------------------------------------------------------------------
// Framing
// ---------------------------------------------------------------------------

/// Write one link message: a 4-byte big-endian length, then the message.
pub async fn write_frame<W: AsyncWrite + Unpin>(w: &mut W, msg: &LinkMsg) -> Result<()> {
    let bytes = msg.encode();
    ensure!(!bytes.is_empty() && bytes.len() <= MAX_FRAME, "Scallion frame too large");
    w.write_all(&(bytes.len() as u32).to_be_bytes()).await?;
    w.write_all(&bytes).await?;
    w.flush().await?;
    Ok(())
}

/// Write one keepalive: a length of zero and no body.
pub async fn write_keepalive<W: AsyncWrite + Unpin>(w: &mut W) -> Result<()> {
    w.write_all(&0u32.to_be_bytes()).await?;
    w.flush().await?;
    Ok(())
}

/// What one frame on a link is.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Frame {
    Msg(LinkMsg),
    /// The peer is there and has nothing to say.
    Keepalive,
}

/// Read one link message, skipping keepalives. `Ok(None)` at a clean end of
/// stream. A length above [`MAX_FRAME`] is an error, raised before reading
/// the body.
pub async fn read_frame<R: AsyncRead + Unpin>(r: &mut R) -> Result<Option<LinkMsg>> {
    loop {
        match read_any(r).await? {
            Some(Frame::Msg(msg)) => return Ok(Some(msg)),
            Some(Frame::Keepalive) => {}
            None => return Ok(None),
        }
    }
}

/// Read one frame, a message or a keepalive. `Ok(None)` at a clean end of
/// stream.
pub async fn read_any<R: AsyncRead + Unpin>(r: &mut R) -> Result<Option<Frame>> {
    let mut len = [0u8; 4];
    match r.read_exact(&mut len).await {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(e) => return Err(e.into()),
    }
    let len = u32::from_be_bytes(len) as usize;
    if len == 0 {
        return Ok(Some(Frame::Keepalive));
    }
    ensure!(len <= MAX_FRAME, "Scallion frame length {len} out of bounds");
    let mut buf = vec![0u8; len];
    r.read_exact(&mut buf).await?;
    Ok(Some(Frame::Msg(LinkMsg::decode(&buf)?)))
}

/// A queued frame (`None` is a keepalive) and the circuit it belongs to
/// (`None` for frames that are not counted against a circuit, such as
/// `Destroy`).
type Queued = (Option<LinkMsg>, Option<CircuitKey>);

/// How many frames each circuit has queued on one link. When the link is
/// full, the circuit holding the most frames there is destroyed, not
/// whichever circuit happened to send next, so one circuit flooding a shared
/// link cannot get the others destroyed.
#[derive(Default)]
struct QueueShare {
    per_circuit: HashMap<CircuitKey, usize>,
    total: usize,
}

impl QueueShare {
    /// Count one more frame for `owner`. When `cap` frames are already
    /// queued, nothing is counted and the circuit to destroy is returned:
    /// the one holding the most frames (`owner` itself on a tie).
    fn admit(&mut self, owner: CircuitKey, cap: usize) -> std::result::Result<(), CircuitKey> {
        if self.total >= cap {
            let mine = self.per_circuit.get(&owner).copied().unwrap_or(0);
            let top = self.per_circuit.iter().max_by_key(|(_, n)| **n).map(|(k, n)| (*k, *n));
            return Err(match top {
                Some((k, n)) if n > mine => k,
                _ => owner,
            });
        }
        *self.per_circuit.entry(owner).or_insert(0) += 1;
        self.total += 1;
        Ok(())
    }

    /// A frame of `owner` leaves the queue. False when the circuit was
    /// purged (destroyed): the frame must be discarded, not sent.
    fn take(&mut self, owner: &CircuitKey) -> bool {
        let Some(n) = self.per_circuit.get_mut(owner) else {
            return false;
        };
        *n -= 1;
        self.total -= 1;
        if *n == 0 {
            self.per_circuit.remove(owner);
        }
        true
    }

    /// Forget every frame of a destroyed circuit.
    fn purge(&mut self, owner: &CircuitKey) {
        if let Some(n) = self.per_circuit.remove(owner) {
            self.total -= n;
        }
    }
}

type Share = Arc<Mutex<QueueShare>>;

fn lock_share(share: &Share) -> std::sync::MutexGuard<'_, QueueShare> {
    share.lock().unwrap_or_else(|e| e.into_inner())
}

async fn write_loop(mut w: WriteHalf<Stream>, mut rx: mpsc::Receiver<Queued>, share: Share, write_timeout: Duration) {
    while let Some((msg, owner)) = rx.recv().await {
        if let Some(owner) = owner
            && !lock_share(&share).take(&owner)
        {
            continue;
        }
        let wrote = match &msg {
            Some(msg) => tokio::time::timeout(write_timeout, write_frame(&mut w, msg)).await,
            None => tokio::time::timeout(write_timeout, write_keepalive(&mut w)).await,
        };
        if !matches!(wrote, Ok(Ok(()))) {
            break;
        }
    }
    let _ = tokio::time::timeout(write_timeout, w.close()).await;
}

// ---------------------------------------------------------------------------
// Relay
// ---------------------------------------------------------------------------

type ConnId = u64;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Dir {
    /// The peer opened it: messages from the client side of its circuits.
    Inbound,
    /// We opened it to a next hop: that hop's answers.
    Outbound,
}

struct Link {
    peer: PeerId,
    dir: Dir,
    /// `None` while an outbound stream is still opening.
    tx: Option<mpsc::Sender<Queued>>,
    /// Frames queued while opening, at most the channel capacity.
    pending: Vec<Queued>,
    /// Frames each circuit has queued here, shared with the writer.
    share: Share,
    reader: Option<JoinHandle<()>>,
    /// When it opened, or last carried a circuit. A link with no circuit
    /// for a handshake timeout is closed, however much it sends.
    last_used: Instant,
    /// When anything last arrived on it, a keepalive included.
    last_heard: Instant,
    /// When this relay last queued anything on it, a keepalive included.
    last_sent: Instant,
}

impl Drop for Link {
    fn drop(&mut self) {
        if let Some(r) = self.reader.take() {
            r.abort();
        }
    }
}

struct Circ {
    circuit: RelayCircuit,
    prev: PeerId,
    prev_conn: ConnId,
    /// The next hop once an extend was sent: peer, link id, our outbound link.
    next: Option<(PeerId, LinkId, ConnId)>,
    /// Set while an extend waits for `Created`.
    extend_started: Option<Instant>,
    last_active: Instant,
    /// Exit streams, only ever filled at an opted-in exit.
    streams: HashMap<StreamId, ExitStream>,
    /// Stream cells this hop could not act on.
    undeliverable: u32,
}

enum LinkEvent {
    Frame { conn: ConnId, msg: LinkMsg },
    Keepalive { conn: ConnId },
    Closed { conn: ConnId, bad_frame: bool },
    Opened { conn: ConnId, result: std::result::Result<Stream, String> },
}

/// A byte log of every frame a relay received, for tests that check what a
/// hop can see. Never set outside tests.
type Tap = Arc<Mutex<Vec<u8>>>;

struct Relay {
    net: Arc<Libp2pNetwork>,
    control: libp2p_stream::Control,
    local: String,
    key: RelayStaticKey,
    exit: Option<ExitService>,
    limits: LinkLimits,
    links: HashMap<ConnId, Link>,
    out_by_peer: HashMap<PeerId, ConnId>,
    circuits: HashMap<CircuitKey, Circ>,
    by_next: HashMap<(PeerId, LinkId), CircuitKey>,
    /// Per peer: start of the current `Create` window and `Create`s in it.
    create_rate: HashMap<PeerId, (Instant, u32)>,
    next_conn: ConnId,
    /// When the timeouts were last checked. A check that comes late means
    /// this task was not running (a starved host), and silence measured
    /// across that gap says nothing about the peers.
    last_tick: Instant,
    events_tx: mpsc::Sender<LinkEvent>,
    exit_tx: mpsc::Sender<ExitEvent>,
    stats: Arc<Mutex<RelayStats>>,
    tap: Option<Tap>,
    /// Test builds only, see [`RelayHandle::hostile`].
    #[cfg(test)]
    hostile: tests::Hostile,
}

/// Start carrying Scallion circuits on this node: accept link streams,
/// forward cells, and (only with `options.exit`) open exit streams under the
/// operator's exit policy. Runs until the handle is dropped.
pub fn start_relay(net: Arc<Libp2pNetwork>, options: RelayOptions) -> Result<RelayHandle> {
    spawn_relay(net, options, None)
}

fn spawn_relay(net: Arc<Libp2pNetwork>, options: RelayOptions, tap: Option<Tap>) -> Result<RelayHandle> {
    let mut control = net.stream_control();
    let incoming = control
        .accept(LINK_PROTOCOL)
        .map_err(|e| anyhow!("Scallion link protocol already served on this node: {e}"))?;
    let (events_tx, events_rx) = mpsc::channel(1024);
    let (exit_tx, exit_rx) = mpsc::channel(1024);
    let stats = Arc::new(Mutex::new(RelayStats::default()));
    let exit = options.exit.is_some();
    #[cfg(test)]
    let hostile = tests::Hostile::default();
    let relay = Relay {
        local: net.peer_id().to_string(),
        net,
        control,
        key: options.key,
        exit: options.exit,
        limits: options.limits,
        links: HashMap::new(),
        out_by_peer: HashMap::new(),
        circuits: HashMap::new(),
        by_next: HashMap::new(),
        create_rate: HashMap::new(),
        next_conn: 1,
        last_tick: Instant::now(),
        events_tx,
        exit_tx,
        stats: stats.clone(),
        tap,
        #[cfg(test)]
        hostile: hostile.clone(),
    };
    info!(exit, "scallion: relay carrying circuits on {LINK_PROTOCOL} (experimental, not reviewed)");
    let task = tokio::spawn(relay.run(incoming, events_rx, exit_rx));
    Ok(RelayHandle {
        task,
        stats,
        exit,
        #[cfg(test)]
        hostile,
    })
}

impl Relay {
    async fn run(
        mut self,
        mut incoming: IncomingStreams,
        mut events: mpsc::Receiver<LinkEvent>,
        mut exits: mpsc::Receiver<ExitEvent>,
    ) {
        let mut tick = tokio::time::interval(TICK);
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            // A test relay can stop dead: it handles nothing and sends
            // nothing more, and its connections stay open. No other build
            // has this.
            #[cfg(test)]
            {
                if self.hostile.frozen() {
                    std::future::pending::<()>().await;
                }
            }
            tokio::select! {
                next = incoming.next() => match next {
                    Some((peer, stream)) => self.on_inbound(peer, stream),
                    None => {
                        warn!("scallion: link protocol handle closed; relay stopping");
                        return;
                    }
                },
                Some(ev) = events.recv() => self.on_link_event(ev),
                Some(ev) = exits.recv() => self.on_exit_event(ev),
                _ = tick.tick() => self.on_tick(),
            }
        }
    }

    /// Test tap: every byte this relay receives, forwards or has delivered.
    fn record(&self, bytes: &[u8]) {
        if let Some(tap) = &self.tap {
            tap.lock().unwrap_or_else(|e| e.into_inner()).extend_from_slice(bytes);
        }
    }

    fn stat(&self, f: impl FnOnce(&mut RelayStats)) {
        f(&mut self.stats.lock().unwrap_or_else(|e| e.into_inner()));
    }

    fn new_conn(&mut self) -> ConnId {
        let id = self.next_conn;
        self.next_conn += 1;
        id
    }

    /// Split a stream and start its reader and writer tasks.
    fn attach(&self, conn: ConnId, stream: Stream, share: Share) -> (mpsc::Sender<Queued>, JoinHandle<()>) {
        let (r, w) = stream.split();
        let (tx, rx) = mpsc::channel(channel_capacity(self.limits.link_queue));
        tokio::spawn(write_loop(w, rx, share, self.limits.write_timeout));
        let events = self.events_tx.clone();
        let reader = tokio::spawn(read_loop(r, conn, events));
        (tx, reader)
    }

    fn on_inbound(&mut self, peer: PeerId, stream: Stream) {
        let inbound = self.links.values().filter(|l| l.dir == Dir::Inbound).count();
        let from_peer = self.links.values().filter(|l| l.peer == peer && l.dir == Dir::Inbound).count();
        // The inbound cap is below the total, so slots for outbound links
        // (extending circuits) stay free however many peers connect.
        if self.links.len() >= self.limits.max_links
            || inbound >= self.limits.max_inbound_links
            || from_peer >= self.limits.max_links_per_peer
        {
            debug!(%peer, "scallion: link refused (limit)");
            self.stat(|s| s.links_refused += 1);
            return; // dropping the stream resets it
        }
        let conn = self.new_conn();
        let share = Share::default();
        let (tx, reader) = self.attach(conn, stream, share.clone());
        let now = Instant::now();
        self.links.insert(
            conn,
            Link {
                peer,
                dir: Dir::Inbound,
                tx: Some(tx),
                pending: Vec::new(),
                share,
                reader: Some(reader),
                last_used: now,
                last_heard: now,
                last_sent: now,
            },
        );
    }

    /// Queue `msg` on a link, counted against circuit `owner` (if any).
    /// False when the link is gone or `owner` must be destroyed because it
    /// holds the most frames on a full link. When another circuit holds the
    /// most, that one is destroyed instead and `msg` is queued.
    fn send(&mut self, conn: ConnId, msg: LinkMsg, owner: Option<CircuitKey>) -> bool {
        let cap = self.limits.link_queue.max(1);
        // A Destroy is never counted against its circuit: the circuit is
        // removed right after, and purging its frames must not discard the
        // Destroy that tells the neighbour.
        let owner = if matches!(msg, LinkMsg::Destroy { .. }) { None } else { owner };
        if let Some(owner) = owner {
            let Some(link) = self.links.get(&conn) else {
                return false;
            };
            let verdict = lock_share(&link.share).admit(owner, cap);
            if let Err(victim) = verdict {
                if victim == owner {
                    return false;
                }
                debug!("scallion: link queue full; destroying the circuit holding the most frames");
                self.stat(|s| s.circuits_dropped_full += 1);
                self.kill(victim, true, DestroyReason::QueueFull);
                let Some(link) = self.links.get(&conn) else {
                    return false;
                };
                if lock_share(&link.share).admit(owner, cap).is_err() {
                    return false;
                }
            }
        }
        let Some(link) = self.links.get_mut(&conn) else {
            return false;
        };
        let queued = match &link.tx {
            Some(tx) => tx.try_send((Some(msg), owner)).is_ok(),
            None if link.pending.len() < channel_capacity(cap) => {
                link.pending.push((Some(msg), owner));
                true
            }
            None => false,
        };
        if queued {
            link.last_sent = Instant::now();
        } else if let Some(owner) = owner {
            lock_share(&link.share).take(&owner);
        }
        queued
    }

    /// Forget a destroyed circuit's queued frames on both its links, so the
    /// writers discard them and the slots are free at once.
    fn purge_queued(&self, key: &CircuitKey, circ: &Circ) {
        let next_conn = circ.next.map(|n| n.2);
        for conn in std::iter::once(circ.prev_conn).chain(next_conn) {
            if let Some(link) = self.links.get(&conn) {
                lock_share(&link.share).purge(key);
            }
        }
    }

    /// Count a `Create` from `peer` against its window. False when over.
    fn allow_create(&mut self, peer: PeerId) -> bool {
        let now = Instant::now();
        let window = self.limits.create_window;
        let slot = self.create_rate.entry(peer).or_insert((now, 0));
        if now.duration_since(slot.0) >= window {
            *slot = (now, 0);
        }
        if slot.1 >= self.limits.max_creates_per_peer {
            return false;
        }
        slot.1 += 1;
        true
    }

    /// Our outbound link to `peer`, opening one if there is none.
    fn out_link(&mut self, peer: PeerId) -> Option<ConnId> {
        if let Some(conn) = self.out_by_peer.get(&peer) {
            return Some(*conn);
        }
        if self.links.len() >= self.limits.max_links {
            return None;
        }
        let conn = self.new_conn();
        let now = Instant::now();
        self.links.insert(
            conn,
            Link {
                peer,
                dir: Dir::Outbound,
                tx: None,
                pending: Vec::new(),
                share: Share::default(),
                reader: None,
                last_used: now,
                last_heard: now,
                last_sent: now,
            },
        );
        self.out_by_peer.insert(peer, conn);
        let net = self.net.clone();
        let mut control = self.control.clone();
        let events = self.events_tx.clone();
        let timeout = self.limits.handshake_timeout;
        tokio::spawn(async move {
            let open = async {
                net.reach(peer, timeout).await?;
                control.open_stream(peer, LINK_PROTOCOL).await.map_err(|e| anyhow!("{e}"))
            };
            let result = match tokio::time::timeout(timeout, open).await {
                Ok(Ok(stream)) => Ok(stream),
                Ok(Err(e)) => Err(format!("{e:#}")),
                Err(_) => Err("timed out".to_string()),
            };
            let _ = events.send(LinkEvent::Opened { conn, result }).await;
        });
        Some(conn)
    }

    fn on_link_event(&mut self, ev: LinkEvent) {
        match ev {
            LinkEvent::Frame { conn, msg } => {
                if let Some(link) = self.links.get_mut(&conn) {
                    link.last_heard = Instant::now();
                }
                self.on_frame(conn, msg);
            }
            // A keepalive says the peer is there and nothing else: it does
            // not count as use of the link or of any circuit on it.
            LinkEvent::Keepalive { conn } => {
                if let Some(link) = self.links.get_mut(&conn) {
                    link.last_heard = Instant::now();
                }
            }
            LinkEvent::Closed { conn, bad_frame } => {
                if bad_frame {
                    self.stat(|s| s.links_closed_bad_frame += 1);
                }
                self.close_link(conn);
            }
            LinkEvent::Opened { conn, result } => {
                let attach_ok = matches!(self.links.get(&conn), Some(l) if l.tx.is_none());
                match result {
                    Ok(stream) if attach_ok => {
                        let share = self.links[&conn].share.clone();
                        let (tx, reader) = self.attach(conn, stream, share);
                        let link = self.links.get_mut(&conn).expect("checked above");
                        for queued in link.pending.drain(..) {
                            // The channel is new and as large as the pending cap.
                            let _ = tx.try_send(queued);
                        }
                        link.tx = Some(tx);
                        link.reader = Some(reader);
                        // The keepalive clock starts when the link opens.
                        let now = Instant::now();
                        link.last_heard = now;
                        link.last_sent = now;
                    }
                    Ok(_) => {}
                    Err(e) => {
                        debug!(conn, err = %e, "scallion: could not open a link to the next hop");
                        self.close_link(conn);
                    }
                }
            }
        }
    }

    fn on_frame(&mut self, conn: ConnId, msg: LinkMsg) {
        let Some(link) = self.links.get(&conn) else {
            return;
        };
        let (peer, dir) = (link.peer, link.dir);
        self.record(&msg.encode());
        match dir {
            Dir::Inbound => self.from_prev(conn, peer, msg),
            Dir::Outbound => self.from_next(conn, peer, msg),
        }
    }

    fn from_prev(&mut self, conn: ConnId, peer: PeerId, msg: LinkMsg) {
        let key = (peer, msg.link());
        if matches!(msg, LinkMsg::Create { .. }) {
            // Rate first: a refused Create costs no handshake.
            if !self.allow_create(peer) {
                debug!(%peer, "scallion: create refused (rate)");
                self.stat(|s| {
                    s.circuits_refused += 1;
                    s.creates_rate_limited += 1;
                });
                self.send(conn, LinkMsg::Destroy { link: key.1, reason: DestroyReason::Refused }, None);
                return;
            }
            let per_peer = self.circuits.values().filter(|c| c.prev == peer).count();
            if self.circuits.contains_key(&key)
                || self.circuits.len() >= self.limits.max_circuits
                || per_peer >= self.limits.max_circuits_per_peer
            {
                self.stat(|s| s.circuits_refused += 1);
                self.send(conn, LinkMsg::Destroy { link: key.1, reason: DestroyReason::Refused }, None);
                return;
            }
            match RelayCircuit::accept(&self.key, &self.local, &peer.to_string(), &msg) {
                Ok((circuit, created)) => {
                    let now = Instant::now();
                    self.circuits.insert(
                        key,
                        Circ {
                            circuit,
                            prev: peer,
                            prev_conn: conn,
                            next: None,
                            extend_started: None,
                            last_active: now,
                            streams: HashMap::new(),
                            undeliverable: 0,
                        },
                    );
                    self.stat(|s| s.circuits_built += 1);
                    if !self.send(conn, created, Some(key)) {
                        self.kill(key, false, DestroyReason::QueueFull);
                    }
                }
                Err(e) => {
                    debug!(%peer, err = %e, "scallion: create refused");
                    self.stat(|s| s.circuits_refused += 1);
                    self.send(conn, LinkMsg::Destroy { link: key.1, reason: DestroyReason::Refused }, None);
                }
            }
            return;
        }
        let Some(circ) = self.circuits.get_mut(&key) else {
            return;
        };
        if circ.prev_conn != conn {
            return;
        }
        match circ.circuit.handle_prev(&msg) {
            Ok(actions) => {
                // Only an authenticated message keeps the circuit alive.
                circ.last_active = Instant::now();
                self.apply(key, actions);
            }
            Err(e) => {
                debug!(err = %e, "scallion: cell from the previous hop rejected");
                self.stat(|s| s.cells_rejected += 1);
                self.kill_if_closed(key);
            }
        }
    }

    /// The handshake layer closed the circuit (a hop dropped or reordered
    /// cells, or a path longer than three hops): tear it down both ways.
    fn kill_if_closed(&mut self, key: CircuitKey) {
        if self.circuits.get(&key).is_some_and(|c| c.circuit.is_closed()) {
            self.stat(|s| s.circuits_closed_misbehaving += 1);
            self.kill(key, true, DestroyReason::Misbehaving);
        }
    }

    fn from_next(&mut self, conn: ConnId, peer: PeerId, msg: LinkMsg) {
        // A test relay may drop, reorder or alter what the next hop sent
        // before handling it. Every other build handles exactly `msg`.
        #[cfg(test)]
        let arrived = self.hostile.backward(msg);
        #[cfg(not(test))]
        let arrived = [msg];
        for msg in arrived {
            self.handle_from_next(conn, peer, msg);
        }
    }

    fn handle_from_next(&mut self, conn: ConnId, peer: PeerId, msg: LinkMsg) {
        if matches!(msg, LinkMsg::Create { .. }) {
            // A Create belongs on a stream the peer opens, never on ours.
            self.stat(|s| s.cells_rejected += 1);
            return;
        }
        let Some(key) = self.by_next.get(&(peer, msg.link())).copied() else {
            return;
        };
        let Some(circ) = self.circuits.get_mut(&key) else {
            self.by_next.remove(&(peer, msg.link()));
            return;
        };
        if circ.next.map(|n| n.2) != Some(conn) {
            return;
        }
        match circ.circuit.handle_next(&peer.to_string(), &msg) {
            Ok(actions) => {
                circ.last_active = Instant::now();
                if matches!(msg, LinkMsg::Created { .. }) {
                    circ.extend_started = None;
                }
                self.apply(key, actions);
            }
            Err(e) => {
                debug!(err = %e, "scallion: message from the next hop rejected");
                self.stat(|s| s.cells_rejected += 1);
                self.kill_if_closed(key);
            }
        }
    }

    fn apply(&mut self, key: CircuitKey, actions: Vec<RelayAction>) {
        for action in actions {
            if !self.circuits.contains_key(&key) {
                return;
            }
            match action {
                RelayAction::ToPrev(msg) => {
                    let conn = self.circuits[&key].prev_conn;
                    if !self.send(conn, msg, Some(key)) {
                        self.stat(|s| s.circuits_dropped_full += 1);
                        self.kill(key, true, DestroyReason::QueueFull);
                        return;
                    }
                }
                RelayAction::ToNext { peer_id, msg } => {
                    // A test relay may drop, reorder, alter or misdirect
                    // what it forwards. Every other build forwards exactly
                    // this one message.
                    #[cfg(test)]
                    let forwarded = self.hostile_forward(key, peer_id, msg);
                    #[cfg(not(test))]
                    let forwarded = [(peer_id, msg)];
                    for (peer_id, msg) in forwarded {
                        if !self.to_next(key, peer_id, msg) {
                            return;
                        }
                    }
                }
                RelayAction::Deliver(payload) => {
                    self.record(&payload);
                    self.deliver(key, payload);
                }
                RelayAction::Closed => self.remove(key),
            }
        }
    }

    /// Send `msg` away from the client on circuit `key`: a `Create` opens
    /// (or reuses) the link to `peer_id` first. False when the circuit was
    /// destroyed on the way and nothing more may be applied to it.
    fn to_next(&mut self, key: CircuitKey, peer_id: String, msg: LinkMsg) -> bool {
        if !self.circuits.contains_key(&key) {
            return false;
        }
        self.record(&msg.encode());
        if let LinkMsg::Create { link, .. } = &msg {
            let link = *link;
            let Ok(peer) = peer_id.parse::<PeerId>() else {
                self.fail_extend(key);
                return true;
            };
            // A link id another circuit already uses toward this peer would
            // let one circuit capture the other's answers.
            if self.by_next.contains_key(&(peer, link)) {
                self.fail_extend(key);
                return true;
            }
            let Some(conn) = self.out_link(peer) else {
                self.fail_extend(key);
                return true;
            };
            let circ = self.circuits.get_mut(&key).expect("checked above");
            circ.next = Some((peer, link, conn));
            circ.extend_started = Some(Instant::now());
            self.by_next.insert((peer, link), key);
            if !self.send(conn, msg, Some(key)) {
                self.fail_extend(key);
            }
        } else {
            let Some((_, _, conn)) = self.circuits[&key].next else {
                return true;
            };
            if !self.send(conn, msg, Some(key)) {
                self.stat(|s| s.circuits_dropped_full += 1);
                self.kill(key, true, DestroyReason::QueueFull);
                return false;
            }
        }
        true
    }

    /// The pending extend failed: tell the client, keep the circuit.
    fn fail_extend(&mut self, key: CircuitKey) {
        self.stat(|s| s.extend_failures += 1);
        let Some(circ) = self.circuits.get_mut(&key) else {
            return;
        };
        if let Some((peer, link, _)) = circ.next.take() {
            self.by_next.remove(&(peer, link));
        }
        circ.extend_started = None;
        match circ.circuit.extend_failed() {
            Ok(cell) => {
                let conn = circ.prev_conn;
                if !self.send(conn, cell, Some(key)) {
                    self.kill(key, true, DestroyReason::QueueFull);
                }
            }
            Err(_) => self.kill(key, true, DestroyReason::Misbehaving),
        }
    }

    /// Drop a circuit's state without telling anyone.
    fn remove(&mut self, key: CircuitKey) {
        if let Some(circ) = self.circuits.remove(&key) {
            self.purge_queued(&key, &circ);
            if let Some((peer, link, _)) = circ.next {
                self.by_next.remove(&(peer, link));
            }
        }
    }

    /// Destroy a circuit: tell both neighbours (best effort) and drop it.
    /// `reason` is carried in the `Destroy` to each neighbour so they, and
    /// the client beyond them, can log why.
    fn kill(&mut self, key: CircuitKey, notify_prev: bool, reason: DestroyReason) {
        let Some(circ) = self.circuits.remove(&key) else {
            return;
        };
        self.purge_queued(&key, &circ);
        if let Some((peer, link, conn)) = circ.next {
            self.by_next.remove(&(peer, link));
            self.send(conn, LinkMsg::Destroy { link, reason }, None);
        }
        if notify_prev {
            self.send(circ.prev_conn, LinkMsg::Destroy { link: key.1, reason }, None);
        }
    }

    fn close_link(&mut self, conn: ConnId) {
        let Some(link) = self.links.remove(&conn) else {
            return;
        };
        if link.dir == Dir::Outbound && self.out_by_peer.get(&link.peer) == Some(&conn) {
            self.out_by_peer.remove(&link.peer);
        }
        let affected: Vec<(CircuitKey, bool)> = self
            .circuits
            .iter()
            .filter_map(|(k, c)| {
                if c.prev_conn == conn {
                    Some((*k, false))
                } else if c.next.map(|n| n.2) == Some(conn) {
                    Some((*k, true))
                } else {
                    None
                }
            })
            .collect();
        for (key, via_next) in affected {
            let pending = self.circuits.get(&key).is_some_and(|c| c.extend_started.is_some());
            if via_next && pending {
                self.fail_extend(key);
            } else if via_next {
                // The far side is gone: the client must hear about it.
                if let Some(circ) = self.circuits.get_mut(&key) {
                    circ.next = None;
                }
                self.kill(key, true, DestroyReason::LinkClosed);
            } else {
                // The client side is gone: tear down toward the exit.
                self.kill(key, false, DestroyReason::LinkClosed);
            }
        }
        // Dropping `link` drops its sender, which ends the writer; its reader
        // is aborted.
    }

    fn on_tick(&mut self) {
        let now = Instant::now();
        let hs = self.limits.handshake_timeout;
        let idle = self.limits.idle_timeout;
        let mut stalled = Vec::new();
        let mut idle_keys = Vec::new();
        for (key, c) in &self.circuits {
            if now.duration_since(c.last_active) >= idle {
                idle_keys.push(*key);
            } else if let Some(t) = c.extend_started
                && now.duration_since(t) >= hs
            {
                stalled.push(*key);
            }
        }
        for key in stalled {
            self.stat(|s| s.handshake_timeouts += 1);
            if let Some((_, link, conn)) = self.circuits.get(&key).and_then(|c| c.next) {
                self.send(conn, LinkMsg::Destroy { link, reason: DestroyReason::ExtendTimeout }, None);
            }
            self.fail_extend(key);
        }
        for key in idle_keys {
            self.stat(|s| s.idle_timeouts += 1);
            self.kill(key, true, DestroyReason::Idle);
        }
        let window = self.limits.create_window;
        self.create_rate.retain(|_, (start, _)| now.duration_since(*start) < window);
        // Links: one that carries no circuit (never created one, never
        // opened, or its circuits are gone) is closed after the handshake
        // timeout.
        let mut in_use = std::collections::HashSet::new();
        for c in self.circuits.values() {
            in_use.insert(c.prev_conn);
            if let Some((_, _, conn)) = c.next {
                in_use.insert(conn);
            }
        }
        let mut expired = Vec::new();
        for (conn, link) in self.links.iter_mut() {
            if in_use.contains(conn) {
                link.last_used = now;
            } else if now.duration_since(link.last_used) >= hs {
                expired.push(*conn);
            }
        }
        for conn in expired {
            self.stat(|s| s.handshake_timeouts += 1);
            self.close_link(conn);
        }
        // Keepalives: say something on every open link that has been quiet
        // from our side, and close the ones the peer has been silent on. A
        // late check means this task did not run for a while, so whatever
        // the peers sent meanwhile is still waiting to be read: every link
        // gets a fresh window instead of being judged across the gap.
        let late = now.duration_since(self.last_tick) > TICK * 4;
        self.last_tick = now;
        let (every, silence) = (self.limits.keepalive_interval, self.limits.keepalive_timeout);
        let mut silent = Vec::new();
        for (conn, link) in self.links.iter_mut() {
            if link.tx.is_none() {
                continue; // still opening: the handshake timeout covers it
            }
            if late {
                link.last_heard = now;
            }
            if now.duration_since(link.last_heard) >= silence {
                silent.push(*conn);
            } else if now.duration_since(link.last_sent) >= every {
                link.last_sent = now;
                // A full queue means frames are waiting to go out anyway.
                if let Some(tx) = &link.tx {
                    let _ = tx.try_send((None, None));
                }
            }
        }
        for conn in silent {
            debug!(conn, "scallion: nothing heard on a link for the keepalive timeout; closing it");
            self.stat(|s| s.links_closed_silent += 1);
            self.close_link(conn);
        }
        let (links, circuits) = (self.links.len(), self.circuits.len());
        self.stat(|s| {
            s.links = links;
            s.circuits = circuits;
        });
    }

    // -- exit ---------------------------------------------------------------

    /// Send a stream cell from this hop back to the client.
    fn send_back(&mut self, key: CircuitKey, cell: &StreamCell) {
        let Some(circ) = self.circuits.get_mut(&key) else {
            return;
        };
        match circ.circuit.send_data(&cell.encode()) {
            Ok(msg) => {
                let conn = circ.prev_conn;
                if !self.send(conn, msg, Some(key)) {
                    self.stat(|s| s.circuits_dropped_full += 1);
                    self.kill(key, true, DestroyReason::QueueFull);
                }
            }
            Err(_) => self.kill(key, true, DestroyReason::Misbehaving),
        }
    }

    /// A stream cell this hop cannot act on. Counted per circuit; a circuit
    /// that sends too many is destroyed, so traffic addressed to a hop that
    /// drops it is not free.
    fn undeliverable(&mut self, key: CircuitKey) -> bool {
        self.stat(|s| s.cells_rejected += 1);
        let Some(circ) = self.circuits.get_mut(&key) else {
            return false;
        };
        circ.undeliverable += 1;
        if circ.undeliverable > MAX_UNDELIVERABLE {
            self.stat(|s| s.circuits_closed_misbehaving += 1);
            self.kill(key, true, DestroyReason::Misbehaving);
            return false;
        }
        true
    }

    fn end_stream(&mut self, key: CircuitKey, stream: StreamId, reason: EndReason) {
        if let Some(circ) = self.circuits.get_mut(&key) {
            circ.streams.remove(&stream);
        }
        self.send_back(key, &StreamCell::End { stream, reason });
    }

    /// A payload the client addressed to this hop.
    fn deliver(&mut self, key: CircuitKey, payload: Vec<u8>) {
        let Ok(cell) = StreamCell::decode(&payload) else {
            self.undeliverable(key);
            return;
        };
        let limit = self.limits.max_streams_per_circuit;
        match cell {
            StreamCell::Begin { stream, host, port } => {
                let Some(service) = self.exit.clone() else {
                    self.stat(|s| s.exit_streams_refused += 1);
                    if self.undeliverable(key) {
                        self.send_back(key, &StreamCell::End { stream, reason: EndReason::NotAnExit });
                    }
                    return;
                };
                let Some(circ) = self.circuits.get(&key) else {
                    return;
                };
                if circ.streams.contains_key(&stream) || circ.streams.len() >= limit {
                    self.stat(|s| s.exit_streams_refused += 1);
                    self.send_back(key, &StreamCell::End { stream, reason: EndReason::Limit });
                    return;
                }
                let exit_stream = spawn_exit_stream(&service, key, stream, host, port, self.exit_tx.clone());
                if let Some(circ) = self.circuits.get_mut(&key) {
                    circ.streams.insert(stream, exit_stream);
                }
            }
            StreamCell::Data { stream, data } => {
                let Some(s) = self.circuits.get(&key).and_then(|c| c.streams.get(&stream)) else {
                    self.undeliverable(key);
                    return;
                };
                if s.to_target.try_send(data).is_err() {
                    // The client sent past its window (or the task is gone).
                    self.end_stream(key, stream, EndReason::Protocol);
                }
            }
            StreamCell::End { stream, .. } => {
                if let Some(circ) = self.circuits.get_mut(&key) {
                    circ.streams.remove(&stream);
                }
            }
            StreamCell::SendMe { stream, cells } => {
                let Some(s) = self.circuits.get(&key).and_then(|c| c.streams.get(&stream)) else {
                    self.undeliverable(key);
                    return;
                };
                if s.credits.available_permits() + usize::from(cells) > STREAM_WINDOW as usize {
                    self.end_stream(key, stream, EndReason::Protocol);
                } else {
                    s.credits.add_permits(usize::from(cells));
                }
            }
            StreamCell::Connected { .. } => {
                self.undeliverable(key);
            }
        }
    }

    fn on_exit_event(&mut self, ev: ExitEvent) {
        let ExitEvent { circuit: key, stream, report } = ev;
        let live = self.circuits.get(&key).is_some_and(|c| c.streams.contains_key(&stream));
        if !live {
            return;
        }
        if let Some(circ) = self.circuits.get_mut(&key) {
            circ.last_active = Instant::now();
        }
        match report {
            ExitReport::Connected => {
                self.stat(|s| s.exit_streams_opened += 1);
                self.send_back(key, &StreamCell::Connected { stream });
            }
            ExitReport::Data(data) => self.send_back(key, &StreamCell::Data { stream, data }),
            ExitReport::SendMe(cells) => self.send_back(key, &StreamCell::SendMe { stream, cells }),
            ExitReport::Ended(reason) => {
                if matches!(reason, EndReason::ExitPolicy | EndReason::Timeout | EndReason::Unreachable) {
                    self.stat(|s| s.exit_streams_refused += 1);
                }
                self.end_stream(key, stream, reason);
            }
        }
    }
}

async fn read_loop(mut r: ReadHalf<Stream>, conn: ConnId, events: mpsc::Sender<LinkEvent>) {
    loop {
        match read_any(&mut r).await {
            Ok(Some(frame)) => {
                let ev = match frame {
                    Frame::Msg(msg) => LinkEvent::Frame { conn, msg },
                    Frame::Keepalive => LinkEvent::Keepalive { conn },
                };
                if events.send(ev).await.is_err() {
                    return;
                }
            }
            Ok(None) => {
                let _ = events.send(LinkEvent::Closed { conn, bad_frame: false }).await;
                return;
            }
            Err(e) => {
                let bad_frame = e.downcast_ref::<std::io::Error>().is_none();
                let _ = events.send(LinkEvent::Closed { conn, bad_frame }).await;
                return;
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

/// Open a link stream to `peer`, dialing it if needed, within `timeout`.
async fn open_link(net: &Libp2pNetwork, peer: PeerId, timeout: Duration) -> Result<Stream> {
    let open = async {
        net.reach(peer, timeout).await?;
        net.stream_control().open_stream(peer, LINK_PROTOCOL).await.map_err(|e| anyhow!("{e}"))
    };
    tokio::time::timeout(timeout, open)
        .await
        .map_err(|_| anyhow!("timed out opening a Scallion link to {peer}"))?
}

/// The client end of one circuit, over its own stream to the guard.
pub struct ClientCircuit {
    client: CircuitClient,
    reader: ReadHalf<Stream>,
    writer: WriteHalf<Stream>,
    timeout: Duration,
}

impl ClientCircuit {
    /// Build guard, middle, exit over real libp2p streams. Every handshake
    /// step must answer within `timeout`. The guard learns the middle's peer
    /// id and nothing about the exit.
    pub async fn build(net: &Libp2pNetwork, path: &[VerifiedRelay; HOPS], timeout: Duration) -> Result<Self> {
        Self::build_measured(net, path, timeout, &mut Vec::new()).await
    }

    /// [`Self::build`], timing each handshake step on the way. `steps[k]`
    /// is how long hop `k` took to answer: from sending `Create` (k = 0) or
    /// the `Extend` toward hop k (k = 1, 2) to the answer arriving. Opening
    /// the link to the guard (dialing) is not timed. Step k is a round trip
    /// from the client through hops 0..=k, so the difference of two steps
    /// estimates one inter-relay edge. Nothing is sent beyond the normal
    /// handshake: these are timings of the build itself, not probes. On
    /// failure, `steps.len()` is the hop that did not answer.
    pub async fn build_measured(
        net: &Libp2pNetwork,
        path: &[VerifiedRelay; HOPS],
        timeout: Duration,
        steps: &mut Vec<Duration>,
    ) -> Result<Self> {
        steps.clear();
        let guard: PeerId = path[0].peer_id().parse().map_err(|_| anyhow!("guard peer id is invalid"))?;
        ensure!(guard != net.peer_id(), "a node may not be its own Scallion guard");
        let stream = open_link(net, guard, timeout).await?;
        let (reader, writer) = stream.split();
        let (client, create) = CircuitClient::start(&path[0])?;
        let mut circuit = Self { client, reader, writer, timeout };
        let started = Instant::now();
        circuit.write(&create).await?;
        circuit.expect_hop(1).await?;
        steps.push(started.elapsed());
        for (i, relay) in path[1..].iter().enumerate() {
            let cell = circuit.client.extend(relay)?;
            let started = Instant::now();
            circuit.write(&cell).await?;
            circuit.expect_hop(i + 2).await?;
            steps.push(started.elapsed());
        }
        ensure!(circuit.client.is_complete(), "Scallion circuit did not complete");
        Ok(circuit)
    }

    async fn write(&mut self, msg: &LinkMsg) -> Result<()> {
        tokio::time::timeout(self.timeout, write_frame(&mut self.writer, msg))
            .await
            .map_err(|_| anyhow!("timed out writing to the Scallion guard"))?
    }

    async fn expect_hop(&mut self, hops: usize) -> Result<()> {
        match self.next_event().await? {
            ClientEvent::HopReady { hops: n } if n == hops => Ok(()),
            ClientEvent::ExtendFailed => bail!("Scallion relay could not extend the circuit to hop {hops}"),
            ClientEvent::Closed { reason } => {
                bail!("Scallion circuit was refused or closed while building hop {hops} ({reason:?})")
            }
            other => bail!("unexpected Scallion event while building hop {hops}: {other:?}"),
        }
    }

    /// The next event from the circuit, within the timeout. Messages that
    /// fail authentication are skipped. While it waits it sends the guard a
    /// keepalive every [`KEEPALIVE_INTERVAL`], so a slow build step does not
    /// look like a dead client. A circuit nobody is waiting on sends none
    /// and the guard closes its link after [`KEEPALIVE_TIMEOUT`]: hand it to
    /// [`Self::into_session`] to keep it.
    pub async fn next_event(&mut self) -> Result<ClientEvent> {
        let deadline = Instant::now() + self.timeout;
        let mut keepalive = tokio::time::interval_at(Instant::now() + KEEPALIVE_INTERVAL, KEEPALIVE_INTERVAL);
        loop {
            let msg = {
                // One read, kept across keepalives: a frame half read is not lost.
                let read = read_frame(&mut self.reader);
                tokio::pin!(read);
                loop {
                    tokio::select! {
                        got = tokio::time::timeout_at(deadline, &mut read) => {
                            break got
                                .map_err(|_| anyhow!("timed out waiting for the Scallion circuit"))??
                                .ok_or_else(|| anyhow!("the Scallion guard closed the link"))?;
                        }
                        _ = keepalive.tick() => {
                            tokio::time::timeout(self.timeout, write_keepalive(&mut self.writer))
                                .await
                                .map_err(|_| anyhow!("timed out writing to the Scallion guard"))??;
                        }
                    }
                }
            };
            match self.client.handle(&msg) {
                Ok(ev) => return Ok(ev),
                Err(e) if self.client.is_closed() => {
                    // A relay dropped, reordered or altered cells.
                    let destroy = self.client.destroy();
                    let _ = self.write(&destroy).await;
                    bail!("the Scallion circuit failed: {e:#}");
                }
                Err(e) => debug!(err = %e, "scallion: client skipped a message"),
            }
        }
    }

    /// Send `payload` to hop `hop` (0 guard, 2 exit).
    pub async fn send_data(&mut self, hop: usize, payload: &[u8]) -> Result<()> {
        let cell = self.client.seal_data(hop, payload)?;
        self.write(&cell).await
    }

    /// The circuit's relays, guard first.
    pub fn path(&self) -> Vec<String> {
        self.client.path().into_iter().map(str::to_string).collect()
    }

    /// Tear the circuit down.
    pub async fn close(mut self) -> Result<()> {
        let destroy = self.client.destroy();
        self.write(&destroy).await?;
        let _ = self.writer.close().await;
        Ok(())
    }

    /// Hand the circuit to a background task that multiplexes TCP streams
    /// through the exit ([`Session::open_stream`]).
    pub fn into_session(self) -> Session {
        self.into_session_with(Keepalive::default())
    }

    /// [`Self::into_session`] with keepalive timing of the caller's choice
    /// (tests use short ones; the guard's own timing is its `LinkLimits`).
    pub fn into_session_with(self, keepalive: Keepalive) -> Session {
        let (cmd_tx, cmd_rx) = mpsc::channel(256);
        let (frames_tx, frames_rx) = mpsc::channel(256);
        let Self { client, reader, writer, timeout } = self;
        let reader_task = tokio::spawn(client_read_loop(reader, frames_tx));
        let driver = Driver {
            client,
            writer,
            timeout,
            cmds: cmd_tx.downgrade(),
            streams: HashMap::new(),
            next_stream: 1,
            max_streams: LinkLimits::default().max_streams_per_circuit,
            failed: false,
            last_written: Instant::now(),
            keepalive,
        };
        let task = tokio::spawn(driver.run(cmd_rx, frames_rx, reader_task));
        Session { cmds: cmd_tx, task }
    }
}

async fn client_read_loop(mut reader: ReadHalf<Stream>, frames: mpsc::Sender<Frame>) {
    while let Ok(Some(frame)) = read_any(&mut reader).await {
        if frames.send(frame).await.is_err() {
            return;
        }
    }
}

enum SessionCmd {
    Open { host: String, port: u16, reply: oneshot::Sender<Result<ScallionStream>> },
    Data { stream: StreamId, data: Vec<u8> },
    SendMe { stream: StreamId },
    End { stream: StreamId },
    Close,
}

/// Streams through one circuit's exit. Dropping it stops the circuit's task.
pub struct Session {
    cmds: mpsc::Sender<SessionCmd>,
    task: JoinHandle<()>,
}

impl Session {
    /// Ask the exit to open a TCP stream to `host:port`. The exit resolves
    /// the name and applies its policy; nothing is resolved here and there
    /// is no direct fallback. Fails if the exit refuses.
    pub async fn open_stream(&self, host: &str, port: u16, timeout: Duration) -> Result<ScallionStream> {
        let (reply, answer) = oneshot::channel();
        self.cmds
            .send(SessionCmd::Open { host: host.to_string(), port, reply })
            .await
            .map_err(|_| anyhow!("the Scallion circuit is closed"))?;
        tokio::time::timeout(timeout, answer)
            .await
            .map_err(|_| anyhow!("timed out opening a Scallion stream"))?
            .map_err(|_| anyhow!("the Scallion circuit is closed"))?
    }

    /// Destroy the circuit.
    pub async fn close(self) {
        let _ = self.cmds.send(SessionCmd::Close).await;
    }

    pub fn is_open(&self) -> bool {
        !self.task.is_finished()
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        if self.cmds.try_send(SessionCmd::Close).is_err() {
            self.task.abort();
        }
    }
}

/// The exit (or a hop on the way) ended a stream before it connected, with
/// this reason. [`Session::open_stream`] returns it inside the
/// `anyhow::Error`, so a caller can map it (`err.downcast_ref`), for example
/// to a SOCKS reply code.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct StreamRefused(pub EndReason);

impl std::fmt::Display for StreamRefused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "the Scallion exit ended the stream: {}", self.0)
    }
}

impl std::error::Error for StreamRefused {}

/// One TCP stream through a circuit's exit.
pub struct ScallionStream {
    id: StreamId,
    cmds: Option<mpsc::Sender<SessionCmd>>,
    rx: mpsc::Receiver<Vec<u8>>,
    credits: Arc<Semaphore>,
    consumed: u32,
}

impl ScallionStream {
    pub fn id(&self) -> StreamId {
        self.id
    }

    /// Send bytes, waiting for window when the exit has not acknowledged
    /// enough of what was sent.
    pub async fn write(&mut self, data: &[u8]) -> Result<()> {
        let cmds = self.cmds.as_ref().ok_or_else(|| anyhow!("Scallion stream is closed"))?;
        for chunk in data.chunks(MAX_STREAM_DATA) {
            let permit = self.credits.acquire().await.map_err(|_| anyhow!("Scallion stream is closed"))?;
            permit.forget();
            cmds.send(SessionCmd::Data { stream: self.id, data: chunk.to_vec() })
                .await
                .map_err(|_| anyhow!("the Scallion circuit is closed"))?;
        }
        Ok(())
    }

    /// The next bytes from the destination; `None` once the stream ended.
    pub async fn read(&mut self) -> Option<Vec<u8>> {
        let data = self.rx.recv().await?;
        self.consumed += 1;
        if self.consumed >= SENDME_EVERY {
            self.consumed = 0;
            if let Some(cmds) = &self.cmds {
                let _ = cmds.send(SessionCmd::SendMe { stream: self.id }).await;
            }
        }
        Some(data)
    }

    /// Close the stream.
    pub async fn close(mut self) {
        if let Some(cmds) = self.cmds.take() {
            let _ = cmds.send(SessionCmd::End { stream: self.id }).await;
        }
    }

    /// Split into a reading and a writing half, so both directions can move
    /// at once. The stream ends when both halves are dropped.
    pub fn split(mut self) -> (ScallionReader, ScallionWriter) {
        let end = Arc::new(EndOnDrop { id: self.id, cmds: self.cmds.take() });
        let (_, closed) = mpsc::channel(1);
        let rx = std::mem::replace(&mut self.rx, closed);
        let reader = ScallionReader { rx, consumed: self.consumed, end: end.clone() };
        let writer = ScallionWriter { credits: self.credits.clone(), end };
        (reader, writer)
    }
}

/// Ends a split stream once its last half is dropped.
struct EndOnDrop {
    id: StreamId,
    cmds: Option<mpsc::Sender<SessionCmd>>,
}

impl Drop for EndOnDrop {
    fn drop(&mut self) {
        if let Some(cmds) = self.cmds.take() {
            let _ = cmds.try_send(SessionCmd::End { stream: self.id });
        }
    }
}

/// The reading half of a [`ScallionStream`].
pub struct ScallionReader {
    rx: mpsc::Receiver<Vec<u8>>,
    consumed: u32,
    end: Arc<EndOnDrop>,
}

impl ScallionReader {
    /// The next bytes from the destination; `None` once the stream ended.
    pub async fn read(&mut self) -> Option<Vec<u8>> {
        let data = self.rx.recv().await?;
        self.consumed += 1;
        if self.consumed >= SENDME_EVERY {
            self.consumed = 0;
            if let Some(cmds) = &self.end.cmds {
                let _ = cmds.send(SessionCmd::SendMe { stream: self.end.id }).await;
            }
        }
        Some(data)
    }
}

/// The writing half of a [`ScallionStream`].
pub struct ScallionWriter {
    credits: Arc<Semaphore>,
    end: Arc<EndOnDrop>,
}

impl ScallionWriter {
    /// Send bytes, waiting for window when the exit has not acknowledged
    /// enough of what was sent.
    pub async fn write(&mut self, data: &[u8]) -> Result<()> {
        let cmds = self.end.cmds.as_ref().ok_or_else(|| anyhow!("Scallion stream is closed"))?;
        for chunk in data.chunks(MAX_STREAM_DATA) {
            let permit = self.credits.acquire().await.map_err(|_| anyhow!("Scallion stream is closed"))?;
            permit.forget();
            cmds.send(SessionCmd::Data { stream: self.end.id, data: chunk.to_vec() })
                .await
                .map_err(|_| anyhow!("the Scallion circuit is closed"))?;
        }
        Ok(())
    }
}

impl Drop for ScallionStream {
    fn drop(&mut self) {
        if let Some(cmds) = self.cmds.take() {
            let _ = cmds.try_send(SessionCmd::End { stream: self.id });
        }
    }
}

struct ClientStream {
    to_app: mpsc::Sender<Vec<u8>>,
    credits: Arc<Semaphore>,
    opening: Option<(oneshot::Sender<Result<ScallionStream>>, ScallionStream)>,
}

impl Drop for ClientStream {
    fn drop(&mut self) {
        self.credits.close();
    }
}

struct Driver {
    client: CircuitClient,
    writer: WriteHalf<Stream>,
    timeout: Duration,
    cmds: mpsc::WeakSender<SessionCmd>,
    streams: HashMap<StreamId, ClientStream>,
    next_stream: StreamId,
    max_streams: usize,
    /// The circuit failed on our side (a relay dropped, reordered or altered
    /// cells): the guard still needs a `Destroy`.
    failed: bool,
    /// When anything was last written to the guard, a keepalive included.
    last_written: Instant,
    keepalive: Keepalive,
}

impl Driver {
    async fn run(
        mut self,
        mut cmds: mpsc::Receiver<SessionCmd>,
        mut frames: mpsc::Receiver<Frame>,
        reader_task: JoinHandle<()>,
    ) {
        let Keepalive { interval: every, timeout: silence } = self.keepalive;
        let mut keepalive = tokio::time::interval_at(Instant::now() + every, every);
        keepalive.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        // When anything last arrived from the guard, and when the keepalive
        // check last ran.
        let mut last_heard = Instant::now();
        let mut last_check = Instant::now();
        // Why the session ended, for the debug log only: when a hop dies the
        // interesting question is which of these the client saw, and when.
        let why = loop {
            let (keep_going, why) = tokio::select! {
                cmd = cmds.recv() => match cmd {
                    Some(cmd) => (self.on_cmd(cmd).await, "closed here, or a write to the guard failed or timed out"),
                    None => (false, "the session was dropped"),
                },
                frame = frames.recv() => match frame {
                    Some(frame) => {
                        last_heard = Instant::now();
                        (self.heard(frame).await, "a Destroy arrived, or a cell failed its checks")
                    }
                    None => (false, "the guard link closed (end of stream or error)"),
                },
                _ = keepalive.tick() => {
                    let now = Instant::now();
                    // A late check means this task did not run for a while
                    // (a starved host, or a write that waited): what the
                    // guard sent meanwhile may still be unread, so it gets a
                    // fresh window instead of being judged across the gap.
                    let late = now.duration_since(last_check) > every * 2;
                    last_check = now;
                    let mut ok = true;
                    if let Ok(frame) = frames.try_recv() {
                        // Something is waiting: the guard is not silent.
                        last_heard = now;
                        ok = self.heard(frame).await;
                    } else if late {
                        last_heard = now;
                    } else if now.duration_since(last_heard) >= silence {
                        ok = false;
                    }
                    if ok && now.duration_since(self.last_written) >= every {
                        ok = self.keepalive().await;
                    }
                    (ok, "nothing heard from the guard for the keepalive timeout, or a keepalive could not be written")
                }
            };
            if !keep_going {
                break why;
            }
        };
        debug!(why, streams = self.streams.len(), failed = self.failed, "scallion: client circuit ended");
        reader_task.abort();
        // Tell the streams first. Dropping each one's sender ends the app's
        // connection now; the goodbye to the guard below can take up to two
        // write timeouts when the guard link is the thing that died (seen in
        // multi-host chaos tests: apps hung ~20 s after a relay was killed).
        for (_, mut s) in self.streams.drain() {
            if let Some((reply, _)) = s.opening.take() {
                let _ = reply.send(Err(anyhow!("the Scallion circuit closed")));
            }
        }
        if !self.client.is_closed() || self.failed {
            let destroy = self.client.destroy();
            let _ = tokio::time::timeout(self.timeout, write_frame(&mut self.writer, &destroy)).await;
        }
        let _ = tokio::time::timeout(self.timeout, self.writer.close()).await;
    }

    /// Seal a stream cell for the exit and write it. False ends the session.
    async fn to_exit(&mut self, cell: &StreamCell) -> bool {
        let Ok(msg) = self.client.seal_data(HOPS - 1, &cell.encode()) else {
            return false;
        };
        self.last_written = Instant::now();
        matches!(tokio::time::timeout(self.timeout, write_frame(&mut self.writer, &msg)).await, Ok(Ok(())))
    }

    /// Tell the guard this end is still there. False ends the session.
    async fn keepalive(&mut self) -> bool {
        self.last_written = Instant::now();
        matches!(tokio::time::timeout(self.timeout, write_keepalive(&mut self.writer)).await, Ok(Ok(())))
    }

    /// One frame from the guard. False ends the session.
    async fn heard(&mut self, frame: Frame) -> bool {
        match frame {
            Frame::Msg(msg) => self.on_frame(msg).await,
            Frame::Keepalive => true,
        }
    }

    fn alloc_stream(&mut self) -> Option<StreamId> {
        for _ in 0..=u16::MAX {
            let id = self.next_stream;
            self.next_stream = self.next_stream.wrapping_add(1).max(1);
            if !self.streams.contains_key(&id) {
                return Some(id);
            }
        }
        None
    }

    async fn on_cmd(&mut self, cmd: SessionCmd) -> bool {
        match cmd {
            SessionCmd::Open { host, port, reply } => {
                if self.streams.len() >= self.max_streams {
                    let _ = reply.send(Err(anyhow!("too many Scallion streams on this circuit")));
                    return true;
                }
                let (Some(id), Some(cmds)) = (self.alloc_stream(), self.cmds.upgrade()) else {
                    let _ = reply.send(Err(anyhow!("no Scallion stream id available")));
                    return true;
                };
                let (to_app, rx) = mpsc::channel(STREAM_WINDOW as usize);
                let credits = Arc::new(Semaphore::new(STREAM_WINDOW as usize));
                let stream = ScallionStream { id, cmds: Some(cmds), rx, credits: credits.clone(), consumed: 0 };
                self.streams.insert(id, ClientStream { to_app, credits, opening: Some((reply, stream)) });
                self.to_exit(&StreamCell::Begin { stream: id, host, port }).await
            }
            SessionCmd::Data { stream, data } => {
                if self.streams.get(&stream).is_some_and(|s| s.opening.is_none()) {
                    return self.to_exit(&StreamCell::Data { stream, data }).await;
                }
                true
            }
            SessionCmd::SendMe { stream } => {
                if self.streams.contains_key(&stream) {
                    return self.to_exit(&StreamCell::SendMe { stream, cells: SENDME_EVERY as u16 }).await;
                }
                true
            }
            SessionCmd::End { stream } => {
                if self.streams.remove(&stream).is_some() {
                    return self.to_exit(&StreamCell::End { stream, reason: EndReason::Done }).await;
                }
                true
            }
            SessionCmd::Close => false,
        }
    }

    async fn on_frame(&mut self, msg: LinkMsg) -> bool {
        let payload = match self.client.handle(&msg) {
            Ok(ClientEvent::Data { hop, payload }) if hop == HOPS - 1 => payload,
            Ok(ClientEvent::Closed { reason }) => {
                debug!(?reason, "scallion: a hop destroyed the circuit");
                return false;
            }
            Ok(_) => return true,
            Err(e) => {
                debug!(err = %e, "scallion: client skipped a message");
                if self.client.is_closed() {
                    self.failed = true;
                    return false;
                }
                return true;
            }
        };
        let Ok(cell) = StreamCell::decode(&payload) else {
            return true;
        };
        let id = cell.stream();
        if !self.streams.contains_key(&id) {
            return true;
        }
        match cell {
            StreamCell::Connected { .. } => {
                let state = self.streams.get_mut(&id).expect("checked above");
                if let Some((reply, stream)) = state.opening.take()
                    && let Err(Ok(stream)) = reply.send(Ok(stream))
                {
                    // Nobody is waiting any more: dropping it ends the stream.
                    drop(stream);
                }
                true
            }
            StreamCell::Data { data, .. } => {
                let state = &self.streams[&id];
                if state.opening.is_some() {
                    return self.end(id, EndReason::Protocol).await;
                }
                match state.to_app.try_send(data) {
                    Ok(()) => true,
                    Err(mpsc::error::TrySendError::Full(_)) => self.end(id, EndReason::Protocol).await,
                    Err(mpsc::error::TrySendError::Closed(_)) => self.end(id, EndReason::Done).await,
                }
            }
            StreamCell::End { reason, .. } => {
                if let Some(mut state) = self.streams.remove(&id)
                    && let Some((reply, _)) = state.opening.take()
                {
                    let _ = reply.send(Err(anyhow::Error::new(StreamRefused(reason))));
                }
                true
            }
            StreamCell::SendMe { cells, .. } => {
                let state = &self.streams[&id];
                if state.credits.available_permits() + usize::from(cells) > STREAM_WINDOW as usize {
                    return self.end(id, EndReason::Protocol).await;
                }
                state.credits.add_permits(usize::from(cells));
                true
            }
            StreamCell::Begin { .. } => true,
        }
    }

    async fn end(&mut self, id: StreamId, reason: EndReason) -> bool {
        if let Some(mut state) = self.streams.remove(&id)
            && let Some((reply, _)) = state.opening.take()
        {
            let _ = reply.send(Err(anyhow!("Scallion stream ended: {reason}")));
        }
        self.to_exit(&StreamCell::End { stream: id, reason }).await
    }
}

#[cfg(test)]
pub(crate) mod tests;
