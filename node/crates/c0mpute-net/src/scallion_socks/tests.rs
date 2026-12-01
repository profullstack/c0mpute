//! The SOCKS5 client against a client and three relays as real libp2p
//! swarms in one process, and a TCP echo server on loopback.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

use async_trait::async_trait;
use libp2p::identity::Keypair;

use super::*;
use crate::scallion_exit::{ApprovedDestination, ExitPolicy};
use crate::scallion_handshake::{RelayDescriptor, RelayRoles, RelayStaticKey};
use crate::scallion_link::tests::{ALL_ROLES, GUARD_MIDDLE, TIMEOUT, TestRelay, mesh, node, start_with_ports};
use crate::scallion_stream::{ExitConnector, ExitIo, ExitService};

/// A public-looking name only the exit's resolver knows.
const ECHO_HOST: &str = "echo.scallion-socks.example";
/// A name the exit's resolver answers with a loopback address.
const LOOPBACK_HOST: &str = "loopback.scallion-socks.example";
/// A name the exit's resolver cannot resolve.
const UNKNOWN_HOST: &str = "nowhere.scallion-socks.example";
/// What the exit's resolver answers for `ECHO_HOST`: public, so the exit
/// policy approves it. The test connector then reaches the echo on loopback
/// instead, which a real exit never would.
const ECHO_V4: &str = "93.184.216.34";
const ECHO_V6: &str = "2606:4700:4700::1111";

/// The exit's resolver and connector. Records every name the exit was asked
/// to resolve, so a test can see the client sent the hostname, not an
/// address.
struct LocalEcho {
    echo: SocketAddr,
    resolved: Arc<Mutex<Vec<String>>>,
    connects: Arc<AtomicUsize>,
}

#[async_trait]
impl ExitConnector for LocalEcho {
    async fn resolve(&self, host: &str, _port: u16) -> Result<Vec<IpAddr>> {
        self.resolved.lock().unwrap().push(host.to_string());
        match host {
            ECHO_HOST => Ok(vec![ECHO_V4.parse()?]),
            LOOPBACK_HOST => Ok(vec!["127.0.0.1".parse()?]),
            ECHO_V4 | ECHO_V6 => Ok(vec![host.parse()?]),
            _ => bail!("no such host"),
        }
    }

    async fn connect(&self, _dest: &ApprovedDestination) -> Result<Box<dyn ExitIo>> {
        self.connects.fetch_add(1, Ordering::SeqCst);
        Ok(Box::new(TcpStream::connect(self.echo).await?))
    }
}

/// A TCP echo server on loopback, counting the connections it accepts.
async fn echo_server() -> (SocketAddr, Arc<AtomicUsize>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let accepted = Arc::new(AtomicUsize::new(0));
    let count = accepted.clone();
    tokio::spawn(async move {
        while let Ok((s, _)) = listener.accept().await {
            count.fetch_add(1, Ordering::SeqCst);
            tokio::spawn(async move {
                let (mut r, mut w) = s.into_split();
                let _ = tokio::io::copy(&mut r, &mut w).await;
            });
        }
    });
    (addr, accepted)
}

struct World {
    client: Arc<Libp2pNetwork>,
    _nets: Vec<Arc<Libp2pNetwork>>,
    relays: Vec<TestRelay>,
    echo: SocketAddr,
    echo_accepted: Arc<AtomicUsize>,
    resolved: Arc<Mutex<Vec<String>>>,
    connects: Arc<AtomicUsize>,
}

impl World {
    fn source(&self) -> RelaySource {
        let relays: Vec<VerifiedRelay> = self.relays.iter().map(|r| r.verified.clone()).collect();
        Arc::new(move || relays.clone())
    }

    async fn socks(&self, limits: SocksLimits) -> SocksHandle {
        socks_with(&self.client, limits, self.source()).await
    }
}

async fn socks_with(net: &Arc<Libp2pNetwork>, limits: SocksLimits, relays: RelaySource) -> SocksHandle {
    start_socks(net.clone(), SocksOptions { listen: "127.0.0.1:0".parse().unwrap(), limits, relays }).await.unwrap()
}

/// A client and three relays, meshed. With `exit`, the third is an exit
/// allowing only the echo server's port; without, all three are guard and
/// middle only.
async fn world(name: &str, exit: bool) -> World {
    let (echo, echo_accepted) = echo_server().await;
    let client = node(&format!("socks-{name}-client")).await;
    let guard = node(&format!("socks-{name}-guard")).await;
    let middle = node(&format!("socks-{name}-middle")).await;
    let last = node(&format!("socks-{name}-exit")).await;
    mesh(&[&client, &guard, &middle, &last]).await;
    let resolved = Arc::new(Mutex::new(Vec::new()));
    let connects = Arc::new(AtomicUsize::new(0));
    let connector = LocalEcho { echo, resolved: resolved.clone(), connects: connects.clone() };
    let service = ExitService {
        policy: ExitPolicy::opt_in([echo.port()]).unwrap(),
        connector: Arc::new(connector),
        open_timeout: Duration::from_secs(5),
    };
    let third = if exit {
        start_with_ports(&last, ALL_ROLES, vec![echo.port()], Some(service), LinkLimits::default())
    } else {
        start_with_ports(&last, GUARD_MIDDLE, vec![], None, LinkLimits::default())
    };
    let relays = vec![
        start_with_ports(&guard, GUARD_MIDDLE, vec![], None, LinkLimits::default()),
        start_with_ports(&middle, GUARD_MIDDLE, vec![], None, LinkLimits::default()),
        third,
    ];
    World { client, _nets: vec![guard, middle, last], relays, echo, echo_accepted, resolved, connects }
}

enum Dest<'a> {
    Name(&'a str),
    V4(Ipv4Addr),
    V6(Ipv6Addr),
}

/// Greet, send one request, return the connection and the reply code.
async fn socks_request(proxy: SocketAddr, cmd: u8, dest: Dest<'_>, port: u16) -> (TcpStream, u8) {
    let mut s = TcpStream::connect(proxy).await.unwrap();
    s.write_all(&[5, 1, 0]).await.unwrap();
    let mut method = [0u8; 2];
    s.read_exact(&mut method).await.unwrap();
    assert_eq!(method, [5, 0]);
    let mut req = vec![5, cmd, 0];
    match dest {
        Dest::Name(n) => {
            req.push(3);
            req.push(n.len() as u8);
            req.extend_from_slice(n.as_bytes());
        }
        Dest::V4(ip) => {
            req.push(1);
            req.extend_from_slice(&ip.octets());
        }
        Dest::V6(ip) => {
            req.push(4);
            req.extend_from_slice(&ip.octets());
        }
    }
    req.extend_from_slice(&port.to_be_bytes());
    s.write_all(&req).await.unwrap();
    let mut reply = [0u8; 10];
    tokio::time::timeout(TIMEOUT * 4, s.read_exact(&mut reply)).await.expect("no SOCKS reply").unwrap();
    assert_eq!(reply[0], 5);
    (s, reply[1])
}

async fn connect(proxy: SocketAddr, dest: Dest<'_>, port: u16) -> (TcpStream, u8) {
    socks_request(proxy, 1, dest, port).await
}

async fn echoes(s: &mut TcpStream, payload: &[u8]) {
    s.write_all(payload).await.unwrap();
    let mut back = vec![0u8; payload.len()];
    tokio::time::timeout(TIMEOUT, s.read_exact(&mut back)).await.expect("no echo").unwrap();
    assert_eq!(back, payload);
}

async fn eventually(what: &str, mut ok: impl FnMut() -> bool) {
    for _ in 0..100 {
        if ok() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("{what}");
}

/// SOCKS5 by hostname through guard, middle and exit to a TCP echo: the
/// exit, not the client, resolves the name. IPv4 and IPv6 literals ride the
/// same circuit.
#[tokio::test]
async fn socks5_reaches_an_echo_by_hostname_over_three_relays() {
    let w = world("echo", true).await;
    let socks = w.socks(SocksLimits::default()).await;
    let proxy = socks.local_addr();
    assert!(proxy.ip().is_loopback());

    let (mut by_name, code) = connect(proxy, Dest::Name(ECHO_HOST), w.echo.port()).await;
    assert_eq!(code, Reply::Succeeded.code());
    echoes(&mut by_name, b"scallion socks5 by hostname").await;
    assert_eq!(*w.resolved.lock().unwrap(), vec![ECHO_HOST.to_string()], "the exit resolves the name it was sent");

    let status = socks.status();
    assert_eq!(status.circuits.len(), 1, "{status:?}");
    let circuit = &status.circuits[0];
    assert_eq!(circuit.hops, 3);
    assert_eq!(circuit.streams, 1);
    assert_eq!(status.streams, 1);
    let relay_ids: Vec<String> = w.relays.iter().map(|r| r.verified.peer_id().to_string()).collect();
    assert_eq!(circuit.path[2], relay_ids[2], "the exit is the only exit");
    let mut path = circuit.path.clone();
    path.sort();
    path.dedup();
    assert_eq!(path.len(), 3, "three distinct hops");
    assert!(path.iter().all(|p| relay_ids.contains(p)));
    assert!(!path.contains(&w.client.peer_id().to_string()));

    let v4: Ipv4Addr = ECHO_V4.parse().unwrap();
    let (mut by_v4, code) = connect(proxy, Dest::V4(v4), w.echo.port()).await;
    assert_eq!(code, Reply::Succeeded.code());
    echoes(&mut by_v4, b"by ipv4").await;
    let v6: Ipv6Addr = ECHO_V6.parse().unwrap();
    let (mut by_v6, code) = connect(proxy, Dest::V6(v6), w.echo.port()).await;
    assert_eq!(code, Reply::Succeeded.code());
    echoes(&mut by_v6, b"by ipv6").await;

    let status = socks.status();
    assert_eq!(status.circuits_built, 1, "{status:?}");
    assert_eq!(status.circuits[0].streams, 3);
    assert_eq!(status.streams_opened, 3);
    assert_eq!(w.echo_accepted.load(Ordering::SeqCst), 3);
    // The status carries peer ids and counters, no key material.
    let json = serde_json::to_string(&status).unwrap();
    assert!(!json.contains("noise") && !json.contains("secret"), "{json}");

    drop((by_name, by_v4, by_v6));
    eventually("closed connections still count as streams", || socks.status().streams == 0).await;
}

/// No exit in the directory: refused with "network unreachable", and
/// nothing is connected, resolved or built.
#[tokio::test]
async fn without_an_exit_nothing_is_connected_directly() {
    let w = world("noexit", false).await;
    let socks = w.socks(SocksLimits::default()).await;
    let (_s, code) = connect(socks.local_addr(), Dest::Name(ECHO_HOST), w.echo.port()).await;
    assert_eq!(code, Reply::NetworkUnreachable.code());
    let v4: Ipv4Addr = "127.0.0.1".parse().unwrap();
    let (_s, code) = connect(socks.local_addr(), Dest::V4(v4), w.echo.port()).await;
    assert_eq!(code, Reply::NetworkUnreachable.code());
    let status = socks.status();
    assert_eq!((status.no_path, status.circuits_built, status.streams_opened), (2, 0, 0), "{status:?}");
    assert_eq!(w.echo_accepted.load(Ordering::SeqCst), 0, "something connected to the destination");
    assert!(w.resolved.lock().unwrap().is_empty());
    for r in &w.relays {
        assert_eq!(r.handle.stats().circuits_built, 0);
    }
}

/// An exit that does not allow the port, or an empty directory: refused the
/// same way, never connected.
#[tokio::test]
async fn no_eligible_path_fails_closed() {
    let w = world("noport", true).await;
    let other_port = if w.echo.port() == u16::MAX { w.echo.port() - 1 } else { w.echo.port() + 1 };
    let socks = w.socks(SocksLimits::default()).await;
    let (_s, code) = connect(socks.local_addr(), Dest::Name(ECHO_HOST), other_port).await;
    assert_eq!(code, Reply::NetworkUnreachable.code());

    let empty = socks_with(&w.client, SocksLimits::default(), Arc::new(Vec::<VerifiedRelay>::new)).await;
    let (_s, code) = connect(empty.local_addr(), Dest::Name(ECHO_HOST), w.echo.port()).await;
    assert_eq!(code, Reply::NetworkUnreachable.code());

    assert_eq!(w.echo_accepted.load(Ordering::SeqCst), 0);
    assert_eq!(w.connects.load(Ordering::SeqCst), 0);
    assert!(w.resolved.lock().unwrap().is_empty());
}

#[tokio::test]
async fn non_loopback_binds_are_refused() {
    for addr in ["0.0.0.0:9150", "[::]:9150", "192.168.1.10:9150", "10.0.0.1:0", "93.184.216.34:9150"] {
        assert!(require_loopback(&addr.parse().unwrap()).is_err(), "{addr}");
    }
    for addr in ["127.0.0.1:9150", "[::1]:9150"] {
        assert!(require_loopback(&addr.parse().unwrap()).is_ok(), "{addr}");
    }
    let net = node("socks-bind").await;
    let refused = start_socks(
        net,
        SocksOptions {
            listen: "0.0.0.0:0".parse().unwrap(),
            limits: SocksLimits::default(),
            relays: Arc::new(Vec::<VerifiedRelay>::new),
        },
    )
    .await;
    let err = refused.err().expect("bound a non-loopback address").to_string();
    assert!(err.contains("loopback only"), "{err}");
}

/// UDP ASSOCIATE, BIND, unknown commands and address types are refused
/// before any path is chosen; an app without the no-auth method is turned
/// away at the greeting.
#[tokio::test]
async fn udp_associate_and_bind_are_refused() {
    let net = node("socks-cmds").await;
    let picked = Arc::new(AtomicUsize::new(0));
    let count = picked.clone();
    let relays: RelaySource = Arc::new(move || {
        count.fetch_add(1, Ordering::SeqCst);
        Vec::<VerifiedRelay>::new()
    });
    let socks = socks_with(&net, SocksLimits::default(), relays).await;
    let proxy = socks.local_addr();
    for cmd in [3u8, 2, 9] {
        let (_s, code) = socks_request(proxy, cmd, Dest::Name(ECHO_HOST), 443).await;
        assert_eq!(code, Reply::CommandNotSupported.code(), "command {cmd}");
    }
    // Unknown address type.
    let mut s = TcpStream::connect(proxy).await.unwrap();
    s.write_all(&[5, 1, 0]).await.unwrap();
    let mut m = [0u8; 2];
    s.read_exact(&mut m).await.unwrap();
    s.write_all(&[5, 1, 0, 9]).await.unwrap();
    let mut reply = [0u8; 10];
    s.read_exact(&mut reply).await.unwrap();
    assert_eq!(reply[1], Reply::AddressTypeNotSupported.code());
    // Username/password only: no acceptable method.
    let mut s = TcpStream::connect(proxy).await.unwrap();
    s.write_all(&[5, 1, 2]).await.unwrap();
    s.read_exact(&mut m).await.unwrap();
    assert_eq!(m, [5, 0xFF]);

    let status = socks.status();
    assert_eq!(status.commands_refused, 4, "{status:?}");
    assert_eq!((status.no_path, status.circuits_built), (0, 0));
    assert_eq!(picked.load(Ordering::SeqCst), 0, "a refused command reached path selection");
}

/// The exit's policy refusals and failures come back as the matching SOCKS
/// replies, and the circuit still carries a permitted stream afterwards.
#[tokio::test]
async fn exit_refusals_map_to_socks_replies() {
    let w = world("policy", true).await;
    let socks = w.socks(SocksLimits::default()).await;
    let proxy = socks.local_addr();
    let port = w.echo.port();
    let not_allowed = Reply::NotAllowed.code();
    assert_eq!(connect(proxy, Dest::Name(LOOPBACK_HOST), port).await.1, not_allowed, "name resolving to loopback");
    assert_eq!(connect(proxy, Dest::Name("localhost"), port).await.1, not_allowed);
    assert_eq!(connect(proxy, Dest::V4(Ipv4Addr::LOCALHOST), port).await.1, not_allowed);
    assert_eq!(connect(proxy, Dest::V6(Ipv6Addr::LOCALHOST), port).await.1, not_allowed);
    assert_eq!(connect(proxy, Dest::V4("169.254.169.254".parse().unwrap()), port).await.1, not_allowed);
    assert_eq!(connect(proxy, Dest::Name(UNKNOWN_HOST), port).await.1, Reply::HostUnreachable.code());
    assert_eq!(w.echo_accepted.load(Ordering::SeqCst), 0, "a refused destination was connected");

    let (mut ok, code) = connect(proxy, Dest::Name(ECHO_HOST), port).await;
    assert_eq!(code, Reply::Succeeded.code());
    echoes(&mut ok, b"still works").await;
    let status = socks.status();
    assert_eq!(status.streams_refused, 6, "{status:?}");
    assert_eq!(status.circuits_built, 1);
    assert_eq!(w.echo_accepted.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn the_stream_limit_is_enforced() {
    let w = world("limit", true).await;
    let socks = w.socks(SocksLimits { max_streams: 2, ..SocksLimits::default() }).await;
    let proxy = socks.local_addr();
    let port = w.echo.port();
    let (mut a, code) = connect(proxy, Dest::Name(ECHO_HOST), port).await;
    assert_eq!(code, 0);
    let (mut b, code) = connect(proxy, Dest::Name(ECHO_HOST), port).await;
    assert_eq!(code, 0);
    let (_c, code) = connect(proxy, Dest::Name(ECHO_HOST), port).await;
    assert_eq!(code, Reply::GeneralFailure.code(), "a third stream over the limit");
    let status = socks.status();
    assert_eq!((status.streams, status.streams_refused), (2, 1), "{status:?}");
    echoes(&mut a, b"a").await;
    echoes(&mut b, b"b").await;
    assert_eq!(w.echo_accepted.load(Ordering::SeqCst), 2);

    drop(a);
    eventually("closing a stream did not free its slot", || socks.status().streams == 1).await;
    let (mut d, code) = connect(proxy, Dest::Name(ECHO_HOST), port).await;
    assert_eq!(code, 0);
    echoes(&mut d, b"d").await;
}

#[test]
fn default_limits_bound_buffers_and_fit_relay_limits() {
    let l = SocksLimits::default();
    assert!(l.streams_per_circuit <= LinkLimits::default().max_streams_per_circuit);
    assert!(l.max_streams <= l.max_circuits * l.streams_per_circuit);
    assert!(l.max_buffered_bytes() <= 16 * 1024 * 1024, "{}", l.max_buffered_bytes());
}

#[test]
fn refusals_map_to_reply_codes() {
    let refused = |r: EndReason| reply_for(&anyhow::Error::new(StreamRefused(r)));
    assert_eq!(refused(EndReason::ExitPolicy), Reply::NotAllowed);
    assert_eq!(refused(EndReason::Unreachable), Reply::HostUnreachable);
    assert_eq!(refused(EndReason::Timeout), Reply::TtlExpired);
    assert_eq!(refused(EndReason::NotAnExit), Reply::GeneralFailure);
    assert_eq!(refused(EndReason::Limit), Reply::GeneralFailure);
    assert_eq!(reply_for(&anyhow!("the Scallion circuit is closed")), Reply::GeneralFailure);
}

#[tokio::test]
async fn requests_parse_without_resolving() {
    async fn parse(bytes: &[u8]) -> Request {
        let mut r = bytes;
        read_request(&mut r).await.unwrap()
    }
    let target = |host: &str, port: u16| Request::Connect(Target { host: host.to_string(), port });
    assert_eq!(parse(&[5, 1, 0, 1, 93, 184, 216, 34, 0, 80]).await, target("93.184.216.34", 80));
    let mut v6 = vec![5, 1, 0, 4];
    v6.extend_from_slice(&"2606:4700:4700::1111".parse::<Ipv6Addr>().unwrap().octets());
    v6.extend_from_slice(&443u16.to_be_bytes());
    assert_eq!(parse(&v6).await, target("2606:4700:4700::1111", 443));
    // A name stays a name, even one that looks resolvable locally.
    let mut name = vec![5, 1, 0, 3, 9];
    name.extend_from_slice(b"localhost");
    name.extend_from_slice(&[1, 187]);
    assert_eq!(parse(&name).await, target("localhost", 443));
    assert_eq!(parse(&[5, 1, 0, 3, 0, 0, 80]).await, Request::Refuse(Reply::GeneralFailure), "empty name");
    assert_eq!(parse(&[5, 1, 0, 3, 3, b'a', b' ', b'b', 0, 80]).await, Request::Refuse(Reply::GeneralFailure));
    assert_eq!(parse(&[5, 3, 0, 1, 0, 0, 0, 0, 0, 0]).await, Request::Refuse(Reply::CommandNotSupported));
    assert_eq!(parse(&[5, 2, 0, 1, 1, 2, 3, 4, 0, 80]).await, Request::Refuse(Reply::CommandNotSupported));
    assert_eq!(parse(&[5, 1, 0, 1, 1, 2, 3, 4, 0, 0]).await, Request::Refuse(Reply::GeneralFailure), "port 0");
    assert_eq!(parse(&[5, 1, 0, 7]).await, Request::Refuse(Reply::AddressTypeNotSupported));
    let mut r: &[u8] = &[4, 1, 0, 1];
    assert!(read_request(&mut r).await.is_err(), "SOCKS4");
}

fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as u64
}

fn relay(roles: RelayRoles, exit_ports: Vec<u16>, operator: &str) -> VerifiedRelay {
    let id = Keypair::generate_ed25519();
    let now = now_ms();
    RelayDescriptor {
        peer_id: id.public().to_peer_id().to_string(),
        noise_static: RelayStaticKey::generate().public(),
        roles,
        exit_ports,
        operator: operator.to_string(),
        issued_at_ms: now - 1000,
        expires_at_ms: now + 3_600_000,
    }
    .sign(&id)
    .unwrap()
    .verify(now)
    .unwrap()
}

#[test]
fn paths_are_three_distinct_peers_with_an_exit_for_the_port() {
    let exit = relay(ALL_ROLES, vec![443], "");
    let g1 = relay(GUARD_MIDDLE, vec![], "");
    let g2 = relay(GUARD_MIDDLE, vec![], "");
    assert!(pick_path(&[], "me", 443).is_none());
    assert!(pick_path(&[g1.clone(), g2.clone(), relay(GUARD_MIDDLE, vec![], "")], "me", 443).is_none(), "no exit");
    let set = [exit.clone(), g1.clone(), g2.clone()];
    assert!(pick_path(&set, "me", 80).is_none(), "no exit for the port");
    assert!(pick_path(&set[..2], "me", 443).is_none(), "two peers");
    // This node is never a hop.
    assert!(pick_path(&set, g1.peer_id(), 443).is_none());
    for _ in 0..50 {
        let path = pick_path(&set, "me", 443).unwrap();
        assert_eq!(path[2].peer_id(), exit.peer_id());
        assert_ne!(path[0].peer_id(), path[1].peer_id());
        assert!(path.iter().all(|r| r.peer_id() != exit.peer_id() || r.roles().exit));
    }
    // Every peer can end up in every role it advertises.
    let exit2 = relay(ALL_ROLES, vec![443], "");
    let bigger = [exit.clone(), exit2.clone(), g1.clone(), g2.clone()];
    let mut exits = std::collections::HashSet::new();
    for _ in 0..200 {
        let p = pick_path(&bigger, "me", 443).unwrap();
        let ids: std::collections::HashSet<&str> = p.iter().map(|r| r.peer_id()).collect();
        assert_eq!(ids.len(), 3);
        exits.insert(p[2].peer_id().to_string());
    }
    assert_eq!(exits.len(), 2);
}

#[test]
fn hops_never_share_a_declared_operator() {
    let exit = relay(ALL_ROLES, vec![443], "acme");
    let same = relay(GUARD_MIDDLE, vec![], "acme");
    let unlabeled = relay(GUARD_MIDDLE, vec![], "");
    assert!(pick_path(&[exit.clone(), same.clone(), unlabeled.clone()], "me", 443).is_none());
    let other = relay(GUARD_MIDDLE, vec![], "beta");
    for _ in 0..50 {
        let p = pick_path(&[exit.clone(), same.clone(), unlabeled.clone(), other.clone()], "me", 443).unwrap();
        assert!(p.iter().all(|r| r.peer_id() != same.peer_id()), "two hops declared one operator");
    }
}
