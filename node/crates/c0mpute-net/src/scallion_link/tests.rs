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
    let msg = LinkMsg::Destroy { link: [7; 16] };
    let mut buf = futures::io::Cursor::new(Vec::new());
    write_frame(&mut buf, &msg).await.unwrap();
    let mut r = futures::io::Cursor::new(buf.into_inner());
    assert_eq!(read_frame(&mut r).await.unwrap(), Some(msg));
    assert_eq!(read_frame(&mut r).await.unwrap(), None, "clean end of stream");

    let mut over = ((MAX_FRAME + 1) as u32).to_be_bytes().to_vec();
    over.extend_from_slice(&[0u8; 16]);
    assert!(read_frame(&mut futures::io::Cursor::new(over)).await.is_err());
    let zero = 0u32.to_be_bytes().to_vec();
    assert!(read_frame(&mut futures::io::Cursor::new(zero)).await.is_err());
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
    assert_eq!(circuit.next_event().await.unwrap(), ClientEvent::Closed);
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
