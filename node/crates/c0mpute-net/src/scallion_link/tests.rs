//! Multi-node tests: real libp2p swarms on loopback, one process.

use std::net::IpAddr;
use std::path::PathBuf;

use async_trait::async_trait;
use libp2p::Multiaddr;
use libp2p::multiaddr::Protocol;

use super::*;
use crate::NetworkConfig;
use crate::scallion_exit::{ApprovedDestination, ExitPolicy};
use crate::scallion_handshake::{RelayDescriptor, RelayRoles};
use crate::scallion_stream::{ExitConnector, ExitIo};

pub(crate) const TIMEOUT: Duration = Duration::from_secs(10);
pub(crate) const GUARD_MIDDLE: RelayRoles = RelayRoles { guard: true, middle: true, exit: false };
pub(crate) const ALL_ROLES: RelayRoles = RelayRoles { guard: true, middle: true, exit: true };

fn tempdir(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "c0mpute-scallion-link-{name}-{}-{:016x}",
        std::process::id(),
        rand::random::<u64>()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as u64
}

pub(crate) async fn node(name: &str) -> Arc<Libp2pNetwork> {
    let net = Libp2pNetwork::spawn(
        NetworkConfig::for_dir(tempdir(name)).with_listen(vec!["/ip4/127.0.0.1/tcp/0".parse().unwrap()]),
    )
    .await
    .unwrap();
    Arc::new(net)
}

async fn listen_addr(net: &Libp2pNetwork) -> Multiaddr {
    for _ in 0..100 {
        if let Some(a) = net.listen_addrs().await.unwrap_or_default().into_iter().next() {
            return a.with(Protocol::P2p(net.peer_id()));
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("node never bound a listen address");
}

/// Connect every pair of nodes.
pub(crate) async fn mesh(nodes: &[&Arc<Libp2pNetwork>]) {
    let mut addrs = Vec::new();
    for n in nodes {
        addrs.push(listen_addr(n).await);
    }
    for (i, a) in nodes.iter().enumerate() {
        for (j, b) in nodes.iter().enumerate() {
            if i < j {
                a.dial(addrs[j].clone()).await.unwrap();
                let _ = b;
            }
        }
    }
    for (i, a) in nodes.iter().enumerate() {
        for (j, b) in nodes.iter().enumerate() {
            if i == j {
                continue;
            }
            let mut connected = false;
            for _ in 0..100 {
                if a.is_connected(b.peer_id()).await {
                    connected = true;
                    break;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            assert!(connected, "nodes {i} and {j} never connected");
        }
    }
}

/// Resolves names to fixed answers and connects every approved destination
/// to an in-process echo, so no test touches the real network. The policy
/// checks run in `open_exit`, outside the connector, exactly as in
/// production.
struct EchoConnector;

#[async_trait]
impl ExitConnector for EchoConnector {
    async fn resolve(&self, host: &str, _port: u16) -> Result<Vec<IpAddr>> {
        let ip = match host {
            "internal.example" => "10.0.0.7",
            "metadata.example" => "169.254.169.254",
            "loopback.example" => "127.0.0.1",
            _ => "8.8.8.8",
        };
        Ok(vec![ip.parse()?])
    }

    async fn connect(&self, _dest: &ApprovedDestination) -> Result<Box<dyn ExitIo>> {
        let (ours, theirs) = tokio::io::duplex(64 * 1024);
        tokio::spawn(async move {
            let (mut r, mut w) = tokio::io::split(theirs);
            let _ = tokio::io::copy(&mut r, &mut w).await;
        });
        Ok(Box::new(ours))
    }
}

fn echo_exit() -> ExitService {
    ExitService {
        policy: ExitPolicy::opt_in([443]).unwrap(),
        connector: Arc::new(EchoConnector),
        open_timeout: Duration::from_secs(5),
    }
}

pub(crate) struct TestRelay {
    pub(crate) handle: RelayHandle,
    pub(crate) verified: VerifiedRelay,
    tap: Tap,
}

impl TestRelay {
    fn seen(&self) -> Vec<u8> {
        self.tap.lock().unwrap().clone()
    }
}

/// A descriptor for `net`, signed by its identity, verified.
fn describe(net: &Libp2pNetwork, key: &RelayStaticKey, roles: RelayRoles) -> VerifiedRelay {
    describe_ports(net, key, roles, if roles.exit { vec![443] } else { vec![] })
}

/// [`describe`] with the exit ports the descriptor advertises.
fn describe_ports(net: &Libp2pNetwork, key: &RelayStaticKey, roles: RelayRoles, exit_ports: Vec<u16>) -> VerifiedRelay {
    let now = now_ms();
    let descriptor = RelayDescriptor {
        peer_id: net.peer_id().to_string(),
        noise_static: key.public(),
        roles,
        exit_ports,
        operator: String::new(),
        issued_at_ms: now - 1000,
        expires_at_ms: now + 3_600_000,
        reachable: false,
    };
    net.sign_relay_descriptor(&descriptor).unwrap().verify(now).unwrap()
}

fn start(net: &Arc<Libp2pNetwork>, roles: RelayRoles, exit: Option<ExitService>, limits: LinkLimits) -> TestRelay {
    let ports = if roles.exit { vec![443] } else { vec![] };
    start_with_ports(net, roles, ports, exit, limits)
}

/// A relay on `net` whose descriptor advertises `exit_ports`.
pub(crate) fn start_with_ports(
    net: &Arc<Libp2pNetwork>,
    roles: RelayRoles,
    exit_ports: Vec<u16>,
    exit: Option<ExitService>,
    limits: LinkLimits,
) -> TestRelay {
    let key = net.scallion_relay_key().unwrap();
    let verified = describe_ports(net, &key, roles, exit_ports);
    let tap: Tap = Arc::new(Mutex::new(Vec::new()));
    let handle = spawn_relay(net.clone(), RelayOptions { key, exit, limits }, Some(tap.clone())).unwrap();
    TestRelay { handle, verified, tap }
}

fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    haystack.windows(needle.len()).any(|w| w == needle)
}

struct World {
    client: Arc<Libp2pNetwork>,
    nets: [Arc<Libp2pNetwork>; 3],
    relays: [TestRelay; 3],
}

impl World {
    fn path(&self) -> [VerifiedRelay; 3] {
        [self.relays[0].verified.clone(), self.relays[1].verified.clone(), self.relays[2].verified.clone()]
    }
}

/// A client and three relays (the third an exit to an echo), all meshed.
async fn world(name: &str, guard_limits: LinkLimits) -> World {
    let client = node(&format!("{name}-client")).await;
    let guard = node(&format!("{name}-guard")).await;
    let middle = node(&format!("{name}-middle")).await;
    let exit = node(&format!("{name}-exit")).await;
    mesh(&[&client, &guard, &middle, &exit]).await;
    let relays = [
        start(&guard, GUARD_MIDDLE, None, guard_limits),
        start(&middle, GUARD_MIDDLE, None, LinkLimits::default()),
        start(&exit, ALL_ROLES, Some(echo_exit()), LinkLimits::default()),
    ];
    World { client, nets: [guard, middle, exit], relays }
}

#[tokio::test]
async fn frames_round_trip_and_oversized_lengths_are_refused() {
    let msg = LinkMsg::Destroy { link: [7; 16], reason: DestroyReason::Unspecified };
    let mut buf = futures::io::Cursor::new(Vec::new());
    write_frame(&mut buf, &msg).await.unwrap();
    let mut r = futures::io::Cursor::new(buf.into_inner());
    assert_eq!(read_frame(&mut r).await.unwrap(), Some(msg));
    assert_eq!(read_frame(&mut r).await.unwrap(), None, "clean end of stream");

    let mut over = ((MAX_FRAME + 1) as u32).to_be_bytes().to_vec();
    over.extend_from_slice(&[0u8; 16]);
    assert!(read_frame(&mut futures::io::Cursor::new(over)).await.is_err());
    // A length of zero is a keepalive: `read_any` reports it, `read_frame`
    // passes over it to the next message.
    let mut quiet = futures::io::Cursor::new(Vec::new());
    write_keepalive(&mut quiet).await.unwrap();
    write_keepalive(&mut quiet).await.unwrap();
    write_frame(&mut quiet, &LinkMsg::Destroy { link: [9; 16], reason: DestroyReason::Unspecified }).await.unwrap();
    let bytes = quiet.into_inner();
    assert_eq!(&bytes[..8], &[0u8; 8], "a keepalive is four zero bytes and nothing else");
    let mut r = futures::io::Cursor::new(bytes.clone());
    assert_eq!(read_any(&mut r).await.unwrap(), Some(Frame::Keepalive));
    assert_eq!(read_any(&mut r).await.unwrap(), Some(Frame::Keepalive));
    assert_eq!(read_any(&mut r).await.unwrap(), Some(Frame::Msg(LinkMsg::Destroy { link: [9; 16], reason: DestroyReason::Unspecified })));
    assert_eq!(read_any(&mut r).await.unwrap(), None);
    let mut r = futures::io::Cursor::new(bytes);
    assert_eq!(read_frame(&mut r).await.unwrap(), Some(LinkMsg::Destroy { link: [9; 16], reason: DestroyReason::Unspecified }));
    assert_eq!(read_frame(&mut r).await.unwrap(), None);
    let mut garbage = 5u32.to_be_bytes().to_vec();
    garbage.extend_from_slice(b"hello");
    assert!(read_frame(&mut futures::io::Cursor::new(garbage)).await.is_err());
}

#[test]
fn default_limits_bound_relay_memory() {
    let l = LinkLimits::default();
    assert!(l.max_queued_bytes() <= 256 * 1024 * 1024, "{}", l.max_queued_bytes());
    assert!(l.max_circuits_per_peer < l.max_circuits);
    assert!(l.max_links_per_peer < l.max_links);
}

/// The guard learns the middle and nothing else: neither the exit's peer
/// id nor the payload appears in anything it received, forwarded or had
/// delivered. The exit reads the payload, and never sees the guard or the
/// client.
#[tokio::test]
async fn circuit_builds_over_libp2p_streams_and_hides_the_exit_from_the_guard() {
    let w = world("build", LinkLimits::default()).await;
    let circuit = ClientCircuit::build(&w.client, &w.path(), TIMEOUT).await.unwrap();
    let ids: Vec<String> = w.nets.iter().map(|n| n.peer_id().to_string()).collect();
    assert_eq!(circuit.path(), ids);

    let session = circuit.into_session();
    let mut stream = session.open_stream("example.com", 443, TIMEOUT).await.unwrap();
    let secret = b"scallion-payload-only-the-exit-may-read-0123456789";
    stream.write(secret).await.unwrap();
    let mut echoed = Vec::new();
    while echoed.len() < secret.len() {
        echoed.extend(tokio::time::timeout(TIMEOUT, stream.read()).await.unwrap().unwrap());
    }
    assert_eq!(echoed, secret);

    let [guard, middle, exit] = &w.relays;
    let client_id = w.client.peer_id().to_string();
    let (g, m, e) = (guard.seen(), middle.seen(), exit.seen());
    // Positive control: the tap does capture what a hop reads.
    assert!(contains(&e, secret), "the exit should have read the payload");
    assert!(!contains(&g, secret), "the guard saw the payload");
    assert!(!contains(&m, secret), "the middle saw the payload");
    assert!(!contains(&g, ids[2].as_bytes()), "the guard saw the exit's peer id");
    assert!(!contains(&m, client_id.as_bytes()), "the middle saw the client's peer id");
    assert!(!contains(&e, client_id.as_bytes()), "the exit saw the client's peer id");
    assert!(!contains(&e, ids[0].as_bytes()), "the exit saw the guard's peer id");
    for r in &w.relays {
        let s = r.handle.stats();
        assert_eq!(s.circuits_built, 1, "{s:?}");
        assert_eq!(s.circuits_refused, 0, "{s:?}");
    }
    assert_eq!(exit.handle.stats().exit_streams_opened, 1);
    assert!(exit.handle.is_exit() && !guard.handle.is_exit());

    stream.close().await;
    session.close().await;
}

#[tokio::test]
async fn the_exit_enforces_its_policy_over_a_real_circuit() {
    let w = world("policy", LinkLimits::default()).await;
    let session = ClientCircuit::build(&w.client, &w.path(), TIMEOUT).await.unwrap().into_session();
    let refused = [
        ("localhost", 443),
        ("127.0.0.1", 443),
        ("169.254.169.254", 443),
        ("loopback.example", 443),
        ("internal.example", 443),
        ("metadata.example", 443),
        ("example.com", 22),
    ];
    for (host, port) in refused {
        let err = match session.open_stream(host, port, TIMEOUT).await {
            Ok(_) => panic!("{host}:{port} was allowed"),
            Err(e) => e.to_string(),
        };
        assert!(err.contains("exit policy"), "{host}:{port}: {err}");
    }
    assert_eq!(w.relays[2].handle.stats().exit_streams_refused, refused.len() as u64);
    // The same circuit still opens a permitted destination.
    let mut ok = session.open_stream("example.com", 443, TIMEOUT).await.unwrap();
    ok.write(b"ping").await.unwrap();
    assert_eq!(tokio::time::timeout(TIMEOUT, ok.read()).await.unwrap().unwrap(), b"ping");
}

#[tokio::test]
async fn a_relay_without_the_exit_opt_in_opens_no_streams() {
    let client = node("noexit-client").await;
    let guard = node("noexit-guard").await;
    let middle = node("noexit-middle").await;
    let last = node("noexit-last").await;
    mesh(&[&client, &guard, &middle, &last]).await;
    // `last` advertises the exit role but its relay was started without an
    // exit service: what it carries follows the operator's opt-in, not the
    // descriptor.
    let relays = [
        start(&guard, GUARD_MIDDLE, None, LinkLimits::default()),
        start(&middle, GUARD_MIDDLE, None, LinkLimits::default()),
        start(&last, ALL_ROLES, None, LinkLimits::default()),
    ];
    let path = [relays[0].verified.clone(), relays[1].verified.clone(), relays[2].verified.clone()];
    let session = ClientCircuit::build(&client, &path, TIMEOUT).await.unwrap().into_session();
    let err = match session.open_stream("example.com", 443, TIMEOUT).await {
        Ok(_) => panic!("a relay without exit opt-in opened a stream"),
        Err(e) => e.to_string(),
    };
    assert!(err.contains("not an opted-in exit"), "{err}");
    assert_eq!(relays[2].handle.stats().exit_streams_opened, 0);
    assert_eq!(relays[2].handle.stats().exit_streams_refused, 1);
}

#[tokio::test]
async fn nodes_that_did_not_turn_relaying_on_carry_nothing() {
    let client = node("off-client").await;
    let plain = node("off-plain").await;
    let guard = node("off-guard").await;
    let exit = node("off-exit").await;
    mesh(&[&client, &plain, &guard, &exit]).await;
    let g = start(&guard, GUARD_MIDDLE, None, LinkLimits::default());
    let e = start(&exit, ALL_ROLES, Some(echo_exit()), LinkLimits::default());
    // `plain` never started a relay. Even with a valid descriptor, it does
    // not speak the link protocol: not as guard, not as middle.
    let plain_key = plain.scallion_relay_key().unwrap();
    let plain_relay = describe(&plain, &plain_key, GUARD_MIDDLE);

    let as_guard = [plain_relay.clone(), g.verified.clone(), e.verified.clone()];
    assert!(ClientCircuit::build(&client, &as_guard, TIMEOUT).await.is_err());

    let as_middle = [g.verified.clone(), plain_relay, e.verified.clone()];
    let err = ClientCircuit::build(&client, &as_middle, TIMEOUT).await.err().unwrap().to_string();
    assert!(err.contains("could not extend"), "{err}");
    assert_eq!(g.handle.stats().extend_failures, 1);
    assert_eq!(e.handle.stats().circuits_built, 0);
}

#[tokio::test]
async fn a_guard_caps_circuits_per_peer() {
    let limits = LinkLimits { max_circuits_per_peer: 2, ..LinkLimits::default() };
    let w = world("cap", limits).await;
    let a = ClientCircuit::build(&w.client, &w.path(), TIMEOUT).await.unwrap();
    let b = ClientCircuit::build(&w.client, &w.path(), TIMEOUT).await.unwrap();
    let err = ClientCircuit::build(&w.client, &w.path(), TIMEOUT).await.err().unwrap().to_string();
    assert!(err.contains("refused or closed"), "{err}");
    let s = w.relays[0].handle.stats();
    assert_eq!(s.circuits_built, 2, "{s:?}");
    assert_eq!(s.circuits_refused, 1, "{s:?}");
    // Closing one frees a slot.
    a.close().await.unwrap();
    let mut freed = false;
    for _ in 0..40 {
        tokio::time::sleep(Duration::from_millis(100)).await;
        if ClientCircuit::build(&w.client, &w.path(), TIMEOUT).await.is_ok() {
            freed = true;
            break;
        }
    }
    assert!(freed, "closing a circuit did not free its slot");
    drop(b);
}

#[tokio::test]
async fn idle_circuits_are_destroyed_end_to_end() {
    let limits = LinkLimits { idle_timeout: Duration::from_millis(1500), ..LinkLimits::default() };
    let w = world("idle", limits).await;
    let mut circuit = ClientCircuit::build(&w.client, &w.path(), TIMEOUT).await.unwrap();
    // The guard's idle sweep tells the client why it tore the circuit down.
    assert_eq!(circuit.next_event().await.unwrap(), ClientEvent::Closed { reason: DestroyReason::Idle });
    assert!(w.relays[0].handle.stats().idle_timeouts >= 1);
    // The middle and the exit dropped their state too.
    for r in &w.relays[1..] {
        let mut gone = false;
        for _ in 0..40 {
            if r.handle.stats().circuits == 0 {
                gone = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        assert!(gone, "{:?}", r.handle.stats());
    }
}

#[tokio::test]
async fn silent_links_are_closed_after_the_handshake_timeout() {
    let client = node("silent-client").await;
    let guard = node("silent-guard").await;
    mesh(&[&client, &guard]).await;
    let limits = LinkLimits { handshake_timeout: Duration::from_millis(800), ..LinkLimits::default() };
    let g = start(&guard, GUARD_MIDDLE, None, limits);
    let stream = open_link(&client, guard.peer_id(), TIMEOUT).await.unwrap();
    let (mut r, _w) = stream.split();
    // Send nothing: the guard closes the link.
    let closed = tokio::time::timeout(Duration::from_secs(5), read_frame(&mut r)).await;
    assert!(matches!(closed, Ok(Ok(None)) | Ok(Err(_))), "the link stayed open");
    assert!(g.handle.stats().handshake_timeouts >= 1);
}

#[tokio::test]
async fn oversized_frames_close_the_link() {
    let client = node("big-client").await;
    let guard = node("big-guard").await;
    mesh(&[&client, &guard]).await;
    let g = start(&guard, GUARD_MIDDLE, None, LinkLimits::default());
    let stream = open_link(&client, guard.peer_id(), TIMEOUT).await.unwrap();
    let (mut r, mut w) = stream.split();
    w.write_all(&((MAX_FRAME + 1) as u32).to_be_bytes()).await.unwrap();
    w.write_all(&[0u8; 64]).await.unwrap();
    w.flush().await.unwrap();
    let closed = tokio::time::timeout(Duration::from_secs(5), read_frame(&mut r)).await;
    assert!(matches!(closed, Ok(Ok(None)) | Ok(Err(_))), "the link stayed open");
    assert_eq!(g.handle.stats().links_closed_bad_frame, 1);
}

#[tokio::test]
async fn an_extend_to_a_silent_peer_times_out() {
    let client = node("hole-client").await;
    let guard = node("hole-guard").await;
    let hole = node("hole-hole").await;
    let exit = node("hole-exit").await;
    mesh(&[&client, &guard, &hole, &exit]).await;
    let limits = LinkLimits { handshake_timeout: Duration::from_secs(1), ..LinkLimits::default() };
    let g = start(&guard, GUARD_MIDDLE, None, limits);
    let e = start(&exit, ALL_ROLES, Some(echo_exit()), LinkLimits::default());
    // `hole` accepts link streams and never answers.
    let mut control = hole.stream_control();
    let mut incoming = control.accept(LINK_PROTOCOL).unwrap();
    tokio::spawn(async move {
        let mut held = Vec::new();
        while let Some((_, s)) = incoming.next().await {
            held.push(s);
        }
    });
    let hole_key = hole.scallion_relay_key().unwrap();
    let path = [g.verified.clone(), describe(&hole, &hole_key, GUARD_MIDDLE), e.verified.clone()];
    let err = ClientCircuit::build(&client, &path, TIMEOUT).await.err().unwrap().to_string();
    assert!(err.contains("could not extend"), "{err}");
    let s = g.handle.stats();
    assert!(s.handshake_timeouts >= 1 && s.extend_failures >= 1, "{s:?}");
}

/// More data than one window each way: the stream only moves if SendMe
/// credit flows in both directions.
#[tokio::test]
async fn bulk_data_moves_under_flow_control() {
    let w = world("bulk", LinkLimits::default()).await;
    let session = ClientCircuit::build(&w.client, &w.path(), TIMEOUT).await.unwrap().into_session();
    let mut stream = session.open_stream("example.com", 443, TIMEOUT).await.unwrap();
    let chunk: Vec<u8> = (0..MAX_STREAM_DATA).map(|i| (i % 251) as u8).collect();
    let rounds = 3 * STREAM_WINDOW as usize;
    let (mut sent, mut received) = (0usize, Vec::new());
    for _ in 0..rounds {
        stream.write(&chunk).await.unwrap();
        sent += chunk.len();
        while received.len() < sent {
            received.extend(tokio::time::timeout(TIMEOUT, stream.read()).await.unwrap().unwrap());
        }
    }
    assert_eq!(received.len(), rounds * chunk.len());
    assert!(received.chunks(chunk.len()).all(|c| c == chunk.as_slice()));
    assert_eq!(w.relays.iter().map(|r| r.handle.stats().circuits_dropped_full).sum::<u64>(), 0);
}

#[test]
fn default_limits_keep_outbound_slots_and_rate_limit_creates() {
    let l = LinkLimits::default();
    assert!(l.max_inbound_links < l.max_links, "inbound links must leave outbound slots");
    assert!(l.max_links_per_peer <= l.max_inbound_links);
    assert_eq!((l.max_creates_per_peer, l.create_window), (20, Duration::from_secs(10)));
}

fn key(n: u8) -> CircuitKey {
    (PeerId::random(), [n; 16])
}

/// One circuit floods a shared link: when the queue is full it is the
/// flooder that is named for destruction, never the honest circuit that
/// happened to send next, and purging it frees its slots at once.
#[test]
fn a_full_link_queue_destroys_the_flooder_not_the_next_sender() {
    let (honest, flooder) = (key(1), key(2));
    let mut q = QueueShare::default();
    q.admit(honest, 8).unwrap();
    for _ in 0..7 {
        q.admit(flooder, 8).unwrap();
    }
    assert_eq!(q.admit(honest, 8), Err(flooder), "the honest sender must not be the victim");
    assert_eq!(q.admit(flooder, 8), Err(flooder));
    q.purge(&flooder);
    assert_eq!(q.total, 1);
    q.admit(honest, 8).unwrap();
    // The writer discards frames of a purged circuit and sends the rest.
    assert!(!q.take(&flooder));
    assert!(q.take(&honest) && q.take(&honest));
    assert_eq!(q.total, 0);
    // On a tie, the sender itself is refused.
    let (a, b) = (key(3), key(4));
    let mut q = QueueShare::default();
    q.admit(a, 2).unwrap();
    q.admit(b, 2).unwrap();
    assert_eq!(q.admit(a, 2), Err(a));
}

#[tokio::test]
async fn creates_are_rate_limited_per_peer() {
    let limits = LinkLimits { max_creates_per_peer: 2, create_window: Duration::from_secs(60), ..LinkLimits::default() };
    let w = world("rate", limits).await;
    let _a = ClientCircuit::build(&w.client, &w.path(), TIMEOUT).await.unwrap();
    let _b = ClientCircuit::build(&w.client, &w.path(), TIMEOUT).await.unwrap();
    let err = ClientCircuit::build(&w.client, &w.path(), TIMEOUT).await.err().unwrap().to_string();
    assert!(err.contains("refused or closed"), "{err}");
    let s = w.relays[0].handle.stats();
    assert_eq!((s.circuits_built, s.creates_rate_limited), (2, 1), "{s:?}");
}

/// Garbage on the guard link must not keep a circuit alive: only
/// authenticated cells refresh the idle timer.
#[tokio::test]
async fn unauthenticated_cells_do_not_refresh_the_idle_timer() {
    let limits = LinkLimits { idle_timeout: Duration::from_millis(1500), ..LinkLimits::default() };
    let w = world("garbage", limits).await;
    let mut circuit = ClientCircuit::build(&w.client, &w.path(), TIMEOUT).await.unwrap();
    for _ in 0..15 {
        let LinkMsg::Cell { link, seq, early, mut ciphertext } = circuit.client.seal_data(0, b"x").unwrap() else {
            unreachable!()
        };
        ciphertext[0] ^= 0x80;
        circuit.write(&LinkMsg::Cell { link, seq, early, ciphertext }).await.unwrap();
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    let s = w.relays[0].handle.stats();
    assert!(s.idle_timeouts >= 1, "{s:?}");
    assert!(s.cells_rejected >= 1, "{s:?}");
}

/// Two attacker identities fill every inbound slot a guard has left after
/// an honest client connected. The guard can still open its outbound link
/// to the middle, so the honest circuit completes.
#[tokio::test]
async fn inbound_links_cannot_take_the_slots_needed_to_extend() {
    let limits = LinkLimits { max_links: 4, max_inbound_links: 3, max_links_per_peer: 2, ..LinkLimits::default() };
    let client = node("slots-client").await;
    let guard = node("slots-guard").await;
    let middle = node("slots-middle").await;
    let exit = node("slots-exit").await;
    let mallory = node("slots-mallory").await;
    let trudy = node("slots-trudy").await;
    mesh(&[&client, &guard, &middle, &exit, &mallory, &trudy]).await;
    let relays = [
        start(&guard, GUARD_MIDDLE, None, limits),
        start(&middle, GUARD_MIDDLE, None, LinkLimits::default()),
        start(&exit, ALL_ROLES, Some(echo_exit()), LinkLimits::default()),
    ];
    let path = [relays[0].verified.clone(), relays[1].verified.clone(), relays[2].verified.clone()];

    // The honest client reaches the guard first.
    let stream = open_link(&client, guard.peer_id(), TIMEOUT).await.unwrap();
    let (reader, writer) = stream.split();
    let (cc, create) = CircuitClient::start(&path[0]).unwrap();
    let mut circuit = ClientCircuit { client: cc, reader, writer, timeout: TIMEOUT };
    circuit.write(&create).await.unwrap();
    circuit.expect_hop(1).await.unwrap();

    // Attackers open every link they are allowed and hold them.
    let mut held = Vec::new();
    for attacker in [&mallory, &mallory, &trudy, &trudy] {
        if let Ok(s) = open_link(attacker, guard.peer_id(), TIMEOUT).await {
            held.push(s);
        }
    }
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(relays[0].handle.stats().links_refused >= 1, "{:?}", relays[0].handle.stats());

    // The extends still go out on the reserved outbound slot.
    for (i, relay) in path[1..].iter().enumerate() {
        let cell = circuit.client.extend(relay).unwrap();
        circuit.write(&cell).await.unwrap();
        circuit.expect_hop(i + 2).await.unwrap();
    }
    assert!(circuit.client.is_complete());
    drop(held);
}

// ---------------------------------------------------------------------------
// A hostile relay in a real swarm (issue #386)
// ---------------------------------------------------------------------------
//
// Everything below exists in test builds only (this file is compiled under
// `cfg(test)`, and so are the two places in the relay that call into it).
// A test turns one relay of a real multi-swarm circuit hostile through its
// handle and checks what the client and the honest relays do about it.

/// What a hostile relay does to the traffic it carries.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Misbehaviour {
    /// Drop one cell on its way to the exit.
    DropForward,
    /// Drop one cell on its way back to the client.
    DropBackward,
    /// Send two cells toward the exit in the wrong order.
    ReorderForward,
    /// Send two cells toward the client in the wrong order.
    ReorderBackward,
    /// Flip one bit of a cell on its way to the exit.
    AlterForward,
    /// Flip one bit of a cell on its way back to the client.
    AlterBackward,
    /// Never answer an extend: the `Create` for the next hop is swallowed.
    IgnoreExtend,
    /// Send the `Create` for the next hop to another relay instead.
    RedirectExtend(PeerId),
    /// Never contact the next hop: answer the extend itself, with a reply
    /// it made up.
    ForgeExtended,
}

#[derive(Default)]
struct HostileState {
    mode: Option<Misbehaviour>,
    /// Cells to pass untouched before a cell mode acts.
    skip: u32,
    /// A cell held back for reordering.
    held: Option<LinkMsg>,
    /// Times the relay has misbehaved.
    acted: u32,
    /// The relay has stopped dead (see [`Hostile::freeze`]).
    frozen: bool,
}

/// A relay's misbehaviour switch. Honest until a test sets a mode. Cell
/// modes act once, on the first cell after `skip` cells passed, and then the
/// relay is honest again; extend modes stay on until cleared.
#[derive(Clone, Default)]
pub(crate) struct Hostile(Arc<Mutex<HostileState>>);

fn flip_a_bit(msg: &mut LinkMsg) {
    if let LinkMsg::Cell { ciphertext, .. } = msg {
        let mid = ciphertext.len() / 2;
        ciphertext[mid] ^= 0x01;
    }
}

impl Hostile {
    /// Misbehave as `mode`, after letting `skip` more cells through.
    pub(crate) fn set(&self, mode: Misbehaviour, skip: u32) {
        let mut s = self.0.lock().unwrap();
        s.mode = Some(mode);
        s.skip = skip;
        s.held = None;
    }

    /// Back to honest.
    pub(crate) fn clear(&self) {
        let mut s = self.0.lock().unwrap();
        s.mode = None;
        s.held = None;
    }

    /// Stop dead, for good: the relay handles nothing and sends nothing
    /// more, not even keepalives, while its connections stay open. This is
    /// what its neighbours see of a host that lost power or fell off the
    /// network, as far as the link layer can tell.
    pub(crate) fn freeze(&self) {
        self.0.lock().unwrap().frozen = true;
    }

    pub(super) fn frozen(&self) -> bool {
        self.0.lock().unwrap().frozen
    }

    /// How often the relay actually misbehaved.
    pub(crate) fn acted(&self) -> u32 {
        self.0.lock().unwrap().acted
    }

    fn mode(&self) -> Option<Misbehaviour> {
        self.0.lock().unwrap().mode
    }

    /// One cell passing in the direction `drop`/`reorder`/`alter` name.
    /// Returns what the relay passes on, in order.
    fn cell(&self, mut msg: LinkMsg, drop: Misbehaviour, reorder: Misbehaviour, alter: Misbehaviour) -> Vec<LinkMsg> {
        let mut s = self.0.lock().unwrap();
        let Some(mode) = s.mode else { return vec![msg] };
        if !matches!(msg, LinkMsg::Cell { .. }) || ![drop, reorder, alter].contains(&mode) {
            return vec![msg];
        }
        if let Some(held) = s.held.take() {
            // The second cell of a reordered pair: it goes first.
            s.mode = None;
            s.acted += 1;
            return vec![msg, held];
        }
        if s.skip > 0 {
            s.skip -= 1;
            return vec![msg];
        }
        if mode == reorder {
            s.held = Some(msg);
            return Vec::new();
        }
        s.mode = None;
        s.acted += 1;
        if mode == drop {
            return Vec::new();
        }
        flip_a_bit(&mut msg);
        vec![msg]
    }

    /// A message that arrived from the next hop, before the relay handles it.
    pub(super) fn backward(&self, msg: LinkMsg) -> Vec<LinkMsg> {
        self.cell(msg, Misbehaviour::DropBackward, Misbehaviour::ReorderBackward, Misbehaviour::AlterBackward)
    }
}

impl Relay {
    /// A message this relay is about to send away from the client: what a
    /// hostile relay sends instead, and to whom.
    pub(super) fn hostile_forward(&mut self, key: CircuitKey, peer_id: String, msg: LinkMsg) -> Vec<(String, LinkMsg)> {
        if let LinkMsg::Create { link, handshake } = &msg {
            let acted = |h: &Hostile| h.0.lock().unwrap().acted += 1;
            match self.hostile.mode() {
                Some(Misbehaviour::IgnoreExtend) => {
                    acted(&self.hostile);
                    return Vec::new();
                }
                Some(Misbehaviour::RedirectExtend(other)) => {
                    acted(&self.hostile);
                    return vec![(other.to_string(), msg)];
                }
                Some(Misbehaviour::ForgeExtended) => {
                    acted(&self.hostile);
                    // Pretend the next hop answered: feed our own circuit a
                    // made-up `Created`, which it wraps as `Extended`.
                    let forged = LinkMsg::Created { link: *link, handshake: vec![0x5a; handshake.len()] };
                    let actions = self.circuits.get_mut(&key).and_then(|c| c.circuit.handle_next(&peer_id, &forged).ok());
                    if let Some(actions) = actions {
                        self.apply(key, actions);
                    }
                    return Vec::new();
                }
                _ => return vec![(peer_id, msg)],
            }
        }
        self.hostile
            .cell(msg, Misbehaviour::DropForward, Misbehaviour::ReorderForward, Misbehaviour::AlterForward)
            .into_iter()
            .map(|m| (peer_id.clone(), m))
            .collect()
    }
}

/// Bytes that differ from position to position, so a missing, repeated or
/// altered stretch cannot compare equal to a prefix.
pub(crate) fn pattern(len: usize) -> Vec<u8> {
    (0..len).map(|i| ((i as u32).wrapping_mul(2_654_435_761) >> 24) as u8).collect()
}

async fn until(what: &str, mut ok: impl FnMut() -> bool) {
    let deadline = Instant::now() + TIMEOUT;
    while !ok() {
        assert!(Instant::now() < deadline, "{what}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// One relay (the guard or the middle) of a live three-hop circuit drops,
/// reorders or alters one cell in one direction, after the stream has
/// carried data honestly. In every case: the stream ends, what the
/// application received is an exact prefix of what it sent (nothing
/// missing in the middle, nothing altered, nothing out of order), the
/// circuit is closed and opens no further stream.
#[tokio::test]
async fn a_hostile_relay_tampering_with_cells_ends_the_stream_and_delivers_nothing_corrupted() {
    use Misbehaviour::*;
    for position in [0usize, 1] {
        for mode in [DropForward, DropBackward, ReorderForward, ReorderBackward, AlterForward, AlterBackward] {
            let case = format!("relay {position} {mode:?}");
            let w = world(&format!("hostile-{position}-{mode:?}"), LinkLimits::default()).await;
            let session = ClientCircuit::build(&w.client, &w.path(), TIMEOUT).await.unwrap().into_session();
            let stream = session.open_stream("example.com", 443, TIMEOUT).await.unwrap();
            let (mut reader, mut writer) = stream.split();
            // Honest so far: the echo answers.
            writer.write(b"before").await.unwrap();
            let mut warm = Vec::new();
            while warm.len() < 6 {
                warm.extend(tokio::time::timeout(TIMEOUT, reader.read()).await.unwrap().expect(&case));
            }
            assert_eq!(warm, b"before", "{case}");

            let hostile = w.relays[position].handle.hostile.clone();
            hostile.set(mode, 2);
            let payload = pattern(6 * MAX_STREAM_DATA);
            let sending = payload.clone();
            // The writer may fail or wait for window once the circuit is
            // gone; it runs on its own and is dropped with the test.
            let writing = tokio::spawn(async move {
                let _ = writer.write(&sending).await;
                writer
            });
            let mut got = Vec::new();
            let ended = tokio::time::timeout(TIMEOUT, async {
                while let Some(data) = reader.read().await {
                    got.extend(data);
                }
            })
            .await;
            assert!(ended.is_ok(), "{case}: the stream stayed open after the relay misbehaved");
            assert_eq!(hostile.acted(), 1, "{case}: the relay never misbehaved, the test proves nothing");
            assert!(got.len() < payload.len(), "{case}: the whole payload arrived");
            assert!(got == payload[..got.len()], "{case}: the application received bytes it did not send in that order");
            until(&format!("{case}: the circuit stayed open"), || !session.is_open()).await;
            assert!(session.open_stream("example.com", 443, TIMEOUT).await.is_err(), "{case}");
            // The honest relays dropped the circuit too.
            for (i, r) in w.relays.iter().enumerate() {
                until(&format!("{case}: relay {i} kept the circuit"), || r.handle.stats().circuits == 0).await;
            }
            writing.abort();
        }
    }
}

/// A relay that never answers an extend: the build fails at that hop
/// within the client's timeout, the hop after it is never contacted, and no
/// circuit exists afterwards.
#[tokio::test]
async fn a_hostile_relay_that_never_answers_an_extend_fails_the_build() {
    // Long enough for the honest steps on a loaded machine; the step that
    // is never answered takes all of it.
    let short = Duration::from_secs(5);
    for position in [0usize, 1] {
        let w = world(&format!("ignore-{position}"), LinkLimits::default()).await;
        w.relays[position].handle.hostile.set(Misbehaviour::IgnoreExtend, 0);
        let mut steps = Vec::new();
        let started = Instant::now();
        let built = ClientCircuit::build_measured(&w.client, &w.path(), short, &mut steps).await;
        let err = built.err().expect("a circuit was built through a relay that never extended").to_string();
        assert!(err.contains("timed out"), "relay {position}: {err}");
        assert!(started.elapsed() < short * 3, "relay {position}: took {:?}", started.elapsed());
        assert_eq!(steps.len(), position + 1, "the hop after the hostile relay is the one that did not answer");
        assert_eq!(w.relays[position].handle.hostile.acted(), 1);
        assert_eq!(w.relays[position + 1].handle.stats().circuits_built, 0, "the next hop was contacted");
    }
}

/// A guard that sends the `Create` meant for the middle to another relay:
/// that relay cannot answer a handshake made for the middle's key and peer
/// id, so it refuses, and the client's build fails. A guard that answers
/// the extend itself with a made-up reply fails the same way: the client
/// does not accept a hop that cannot prove it holds the key in the
/// descriptor. Neither gives the client a circuit.
#[tokio::test]
async fn a_hostile_guard_cannot_substitute_the_next_hop() {
    // The relays keep their default timeouts (a short one would also cut
    // honest steps on a loaded machine): the client's own timeout ends each
    // build.
    let short = Duration::from_secs(6);

    let w = world("redirect", LinkLimits::default()).await;
    let other = w.nets[2].peer_id();
    w.relays[0].handle.hostile.set(Misbehaviour::RedirectExtend(other), 0);
    let mut steps = Vec::new();
    let built = ClientCircuit::build_measured(&w.client, &w.path(), short, &mut steps).await;
    let err = built.err().expect("a circuit was built through the wrong middle").to_string();
    assert_eq!(steps.len(), 1, "only the guard answered: {err}");
    assert_eq!(w.relays[0].handle.hostile.acted(), 1);
    assert_eq!(w.relays[1].handle.stats().circuits_built, 0, "the real middle was never asked");
    let s = w.relays[2].handle.stats();
    assert_eq!((s.circuits_built, s.circuits_refused), (0, 1), "the other relay refused the misdirected Create: {s:?}");
    drop(w);

    let w = world("forge", LinkLimits::default()).await;
    w.relays[0].handle.hostile.set(Misbehaviour::ForgeExtended, 0);
    let mut steps = Vec::new();
    let built = ClientCircuit::build_measured(&w.client, &w.path(), short, &mut steps).await;
    let err = built.err().expect("the client accepted a hop the guard made up").to_string();
    assert_eq!(steps.len(), 1, "only the guard answered: {err}");
    assert_eq!(w.relays[0].handle.hostile.acted(), 1);
    for r in &w.relays[1..] {
        assert_eq!(r.handle.stats().circuits_built, 0);
    }
}

/// Keepalive timing short enough for a test, long enough for a loaded CI
/// runner: the same on the relays and on the client.
const TEST_KEEPALIVE: Keepalive = Keepalive { interval: Duration::from_secs(1), timeout: Duration::from_secs(4) };

fn quick_keepalive() -> LinkLimits {
    LinkLimits {
        keepalive_interval: TEST_KEEPALIVE.interval,
        keepalive_timeout: TEST_KEEPALIVE.timeout,
        ..LinkLimits::default()
    }
}

/// [`world`] with the same limits on all three relays.
async fn world_all(name: &str, limits: LinkLimits) -> World {
    let client = node(&format!("{name}-client")).await;
    let guard = node(&format!("{name}-guard")).await;
    let middle = node(&format!("{name}-middle")).await;
    let exit = node(&format!("{name}-exit")).await;
    mesh(&[&client, &guard, &middle, &exit]).await;
    let relays = [
        start(&guard, GUARD_MIDDLE, None, limits.clone()),
        start(&middle, GUARD_MIDDLE, None, limits.clone()),
        start(&exit, ALL_ROLES, Some(echo_exit()), limits),
    ];
    World { client, nets: [guard, middle, exit], relays }
}

#[test]
fn the_default_keepalive_outlasts_a_stall_on_a_bad_path() {
    let l = LinkLimits::default();
    assert_eq!((l.keepalive_interval, l.keepalive_timeout), (KEEPALIVE_INTERVAL, KEEPALIVE_TIMEOUT));
    assert_eq!(Keepalive::default(), Keepalive { interval: KEEPALIVE_INTERVAL, timeout: KEEPALIVE_TIMEOUT });
    // Several keepalives fit in the timeout, and the timeout is long enough
    // for a few lost packets in a row on a link with seconds of round trip
    // (a 6.3 s stall was seen across hosts on 2026-12-22).
    assert!(KEEPALIVE_TIMEOUT >= KEEPALIVE_INTERVAL * 3);
    assert!(KEEPALIVE_TIMEOUT >= Duration::from_secs(15));
    // A vanished hop is still noticed well before the idle timeout.
    assert!(KEEPALIVE_TIMEOUT < l.idle_timeout / 4);
}

/// A hop that vanishes without closing its connections (power loss, a
/// partition): the relay at each position in turn stops dead mid-stream,
/// with nothing in flight and the application writing nothing, which is the
/// case a download leaves the client in. Before keepalives nothing noticed
/// until a write timed out or the circuit idled out after five minutes.
/// Now the stream ends within the keepalive timeout, the circuit is gone
/// and takes no new stream, and the live relays drop their state.
#[tokio::test]
async fn a_hop_that_goes_silent_without_closing_is_noticed_by_keepalives() {
    let cases = (0usize..3).map(|position| async move {
        let case = format!("relay {position} silent");
        let w = world_all(&format!("vanish-{position}"), quick_keepalive()).await;
        let session =
            ClientCircuit::build(&w.client, &w.path(), TIMEOUT).await.unwrap().into_session_with(TEST_KEEPALIVE);
        let stream = session.open_stream("example.com", 443, TIMEOUT).await.unwrap();
        let (mut reader, mut writer) = stream.split();
        writer.write(b"before").await.unwrap();
        let mut warm = Vec::new();
        while warm.len() < 6 {
            warm.extend(tokio::time::timeout(TIMEOUT, reader.read()).await.unwrap().expect(&case));
        }
        assert_eq!(warm, b"before", "{case}");

        w.relays[position].handle.hostile.freeze();
        let frozen_at = Instant::now();
        // The application only reads from here on.
        let ended = tokio::time::timeout(TEST_KEEPALIVE.timeout + Duration::from_secs(8), async {
            let mut extra = 0usize;
            while let Some(data) = reader.read().await {
                extra += data.len();
            }
            extra
        })
        .await;
        let took = frozen_at.elapsed();
        assert_eq!(ended, Ok(0), "{case}: the stream stayed open, or delivered bytes nobody sent");
        assert!(took >= TEST_KEEPALIVE.interval, "{case}: ended after {took:?}, before a keepalive could have been missed");
        until(&format!("{case}: the circuit stayed open"), || !session.is_open()).await;
        assert!(session.open_stream("example.com", 443, TIMEOUT).await.is_err(), "{case}");
        // Each live neighbour of the silent relay closed its link to it for
        // silence, and no live relay holds the circuit any more.
        for (i, r) in w.relays.iter().enumerate() {
            if i == position {
                continue;
            }
            until(&format!("{case}: relay {i} kept the circuit"), || r.handle.stats().circuits == 0).await;
            if i + 1 == position || i == position + 1 {
                until(&format!("{case}: relay {i} never closed its silent link"), || {
                    r.handle.stats().links_closed_silent >= 1
                })
                .await;
            }
        }
        drop(writer);
    });
    futures::future::join_all(cases).await;
}

/// Keepalives keep a quiet link open and nothing else: a circuit that
/// carries no traffic for longer than the keepalive timeout still works,
/// no relay closes a link for silence, and a circuit past its idle timeout
/// is destroyed although keepalives are flowing on its links.
#[tokio::test]
async fn keepalives_keep_a_quiet_link_open_but_not_an_idle_circuit_alive() {
    let quiet = async {
        let w = world_all("quiet", quick_keepalive()).await;
        let session =
            ClientCircuit::build(&w.client, &w.path(), TIMEOUT).await.unwrap().into_session_with(TEST_KEEPALIVE);
        let mut stream = session.open_stream("example.com", 443, TIMEOUT).await.unwrap();
        tokio::time::sleep(TEST_KEEPALIVE.timeout + Duration::from_secs(3)).await;
        assert!(session.is_open(), "a quiet circuit was closed");
        stream.write(b"after the quiet").await.unwrap();
        let mut got = Vec::new();
        while got.len() < 15 {
            got.extend(tokio::time::timeout(TIMEOUT, stream.read()).await.unwrap().expect("the stream ended"));
        }
        assert_eq!(got, b"after the quiet");
        for (i, r) in w.relays.iter().enumerate() {
            assert_eq!(r.handle.stats().links_closed_silent, 0, "relay {i} closed a link that was only quiet");
        }
    };
    let idle = async {
        let idle_timeout = TEST_KEEPALIVE.interval * 3;
        let w = world_all("quiet-idle", LinkLimits { idle_timeout, ..quick_keepalive() }).await;
        let session =
            ClientCircuit::build(&w.client, &w.path(), TIMEOUT).await.unwrap().into_session_with(TEST_KEEPALIVE);
        // Only keepalives travel: the guard's idle timer is not refreshed.
        until("keepalives kept an idle circuit alive", || !session.is_open()).await;
        assert!(w.relays[0].handle.stats().idle_timeouts >= 1);
        assert_eq!(w.relays[0].handle.stats().links_closed_silent, 0);
    };
    futures::future::join(quiet, idle).await;
}
