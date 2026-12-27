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
pub(crate) const ECHO_HOST: &str = "echo.scallion-socks.example";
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

pub(crate) struct World {
    pub(crate) client: Arc<Libp2pNetwork>,
    _nets: Vec<Arc<Libp2pNetwork>>,
    pub(crate) relays: Vec<TestRelay>,
    pub(crate) echo: SocketAddr,
    pub(crate) echo_accepted: Arc<AtomicUsize>,
    pub(crate) resolved: Arc<Mutex<Vec<String>>>,
    pub(crate) connects: Arc<AtomicUsize>,
}

impl World {
    pub(crate) fn source(&self) -> RelaySource {
        let relays: Vec<VerifiedRelay> = self.relays.iter().map(|r| r.verified.clone()).collect();
        Arc::new(move || relays.clone())
    }

    pub(crate) async fn socks(&self, limits: SocksLimits) -> SocksHandle {
        socks_with(&self.client, limits, self.source()).await
    }
}

async fn socks_with(net: &Arc<Libp2pNetwork>, limits: SocksLimits, relays: RelaySource) -> SocksHandle {
    socks_paths(net, limits, relays, PathPolicy::default()).await
}

async fn socks_paths(net: &Arc<Libp2pNetwork>, limits: SocksLimits, relays: RelaySource, paths: PathPolicy) -> SocksHandle {
    let options = SocksOptions { listen: "127.0.0.1:0".parse().unwrap(), limits, relays, meta: None, paths, guard_file: None, meter: None };
    start_socks(net.clone(), options).await.unwrap()
}

/// A client and three relays, meshed. With `exit`, the third is an exit
/// allowing only the echo server's port; without, all three are guard and
/// middle only.
pub(crate) async fn world(name: &str, exit: bool) -> World {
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
    socks_request_as(proxy, None, cmd, dest, port).await
}

/// [`socks_request`], with a username and password (RFC 1929) when `creds`
/// is given: the app's stream isolation key.
async fn socks_request_as(proxy: SocketAddr, creds: Option<(&str, &str)>, cmd: u8, dest: Dest<'_>, port: u16) -> (TcpStream, u8) {
    let mut s = TcpStream::connect(proxy).await.unwrap();
    let mut method = [0u8; 2];
    match creds {
        None => {
            s.write_all(&[5, 1, 0]).await.unwrap();
            s.read_exact(&mut method).await.unwrap();
            assert_eq!(method, [5, 0]);
        }
        Some((user, pass)) => {
            // Offer both: username/password is preferred when offered.
            s.write_all(&[5, 2, 0, 2]).await.unwrap();
            s.read_exact(&mut method).await.unwrap();
            assert_eq!(method, [5, 2]);
            let mut auth = vec![1, user.len() as u8];
            auth.extend_from_slice(user.as_bytes());
            auth.push(pass.len() as u8);
            auth.extend_from_slice(pass.as_bytes());
            s.write_all(&auth).await.unwrap();
            let mut ok = [0u8; 2];
            s.read_exact(&mut ok).await.unwrap();
            assert_eq!(ok, [1, 0], "any credentials are accepted: they are a key, not a login");
        }
    }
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

async fn connect_as(proxy: SocketAddr, user: &str, pass: &str, dest: Dest<'_>, port: u16) -> (TcpStream, u8) {
    socks_request_as(proxy, Some((user, pass)), 1, dest, port).await
}

async fn echoes(s: &mut TcpStream, payload: &[u8]) {
    s.write_all(payload).await.unwrap();
    let mut back = vec![0u8; payload.len()];
    tokio::time::timeout(TIMEOUT, s.read_exact(&mut back)).await.expect("no echo").unwrap();
    assert_eq!(back, payload);
}

pub(crate) async fn eventually(what: &str, mut ok: impl FnMut() -> bool) {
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
            meta: None,
            paths: PathPolicy::default(),
            guard_file: None,
            meter: None,
        },
    )
    .await;
    let err = refused.err().expect("bound a non-loopback address").to_string();
    assert!(err.contains("loopback only"), "{err}");
}

/// UDP ASSOCIATE, BIND, unknown commands and address types are refused
/// before any path is chosen; an app without the no-auth method is turned
/// away at the greeting (username/password is accepted since stream
/// isolation, so the method offered here is one this client does not speak).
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
    // Neither no-auth nor username/password (GSSAPI only): no acceptable
    // method.
    let mut s = TcpStream::connect(proxy).await.unwrap();
    s.write_all(&[5, 1, 1]).await.unwrap();
    s.read_exact(&mut m).await.unwrap();
    assert_eq!(m, [5, 0xFF]);
    // A refused command is refused the same way after credentials.
    let (_s, code) = socks_request_as(proxy, Some(("app", "x")), 3, Dest::Name(ECHO_HOST), 443).await;
    assert_eq!(code, Reply::CommandNotSupported.code());

    let status = socks.status();
    assert_eq!(status.commands_refused, 5, "{status:?}");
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
        reachable: false,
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
    assert!(pick_path(&[], "me", 443, &none()).is_none());
    assert!(pick_path(&[g1.clone(), g2.clone(), relay(GUARD_MIDDLE, vec![], "")], "me", 443, &none()).is_none(), "no exit");
    let set = [exit.clone(), g1.clone(), g2.clone()];
    assert!(pick_path(&set, "me", 80, &none()).is_none(), "no exit for the port");
    assert!(pick_path(&set[..2], "me", 443, &none()).is_none(), "two peers");
    // This node is never a hop.
    assert!(pick_path(&set, g1.peer_id(), 443, &none()).is_none());
    for _ in 0..50 {
        let path = pick_path(&set, "me", 443, &none()).unwrap();
        assert_eq!(path[2].peer_id(), exit.peer_id());
        assert_ne!(path[0].peer_id(), path[1].peer_id());
        assert!(path.iter().all(|r| r.peer_id() != exit.peer_id() || r.roles().exit));
    }
    // Every peer can end up in every role it advertises.
    let exit2 = relay(ALL_ROLES, vec![443], "");
    let bigger = [exit.clone(), exit2.clone(), g1.clone(), g2.clone()];
    let mut exits = std::collections::HashSet::new();
    for _ in 0..200 {
        let p = pick_path(&bigger, "me", 443, &none()).unwrap();
        let ids: std::collections::HashSet<&str> = p.iter().map(|r| r.peer_id()).collect();
        assert_eq!(ids.len(), 3);
        exits.insert(p[2].peer_id().to_string());
    }
    assert_eq!(exits.len(), 2);
}

fn none() -> RelayMeta {
    RelayMeta::default()
}

/// The project's own seed.vienna and inference.vienna: one IPv4 /16.
const SEED_VIENNA: &str = "152.53.47.37";
const INFERENCE_VIENNA: &str = "152.53.113.127";

#[test]
fn a_shared_operator_label_no_longer_excludes_hops_but_a_mutual_family_does() {
    let exit = relay(ALL_ROLES, vec![443], "acme");
    let same = relay(GUARD_MIDDLE, vec![], "acme");
    let unlabeled = relay(GUARD_MIDDLE, vec![], "");
    // The label is display only: a copied label excludes nobody.
    assert!(pick_path(&[exit.clone(), same.clone(), unlabeled.clone()], "me", 443, &none()).is_some());
    // A one-sided family claim excludes nobody either.
    let mut meta = RelayMeta::default();
    meta.declare_family(exit.peer_id(), [same.peer_id().to_string()]);
    assert!(pick_path(&[exit.clone(), same.clone(), unlabeled.clone()], "me", 443, &meta).is_some());
    // Mutual: never two hops of one path.
    meta.declare_family(same.peer_id(), [exit.peer_id().to_string()]);
    assert!(pick_path(&[exit.clone(), same.clone(), unlabeled.clone()], "me", 443, &meta).is_none());
    let other = relay(GUARD_MIDDLE, vec![], "beta");
    for _ in 0..50 {
        let p = pick_path(&[exit.clone(), same.clone(), unlabeled.clone(), other.clone()], "me", 443, &meta).unwrap();
        assert!(p.iter().all(|r| r.peer_id() != same.peer_id()), "two hops of one mutual family");
    }
}

#[test]
fn seed_and_inference_vienna_are_never_two_hops_of_one_path() {
    // Both of the project's Vienna relays could be guard, middle or exit;
    // a third relay elsewhere. With their dial addresses known they share
    // 152.53.0.0/16, so a path takes at most one of them.
    let seed = relay(ALL_ROLES, vec![443], "profullstack");
    let inference = relay(ALL_ROLES, vec![443], "profullstack");
    let elsewhere = relay(ALL_ROLES, vec![443], "");
    let other = relay(GUARD_MIDDLE, vec![], "");
    let mut meta = RelayMeta::default();
    meta.set_addresses(seed.peer_id(), [SEED_VIENNA.parse().unwrap()]);
    meta.set_addresses(inference.peer_id(), [INFERENCE_VIENNA.parse().unwrap()]);
    meta.set_addresses(elsewhere.peer_id(), ["198.100.1.1".parse().unwrap()]);
    assert!(meta.same_network(seed.peer_id(), inference.peer_id()));
    let set = [seed.clone(), inference.clone(), elsewhere.clone(), other.clone()];
    let vienna = [seed.peer_id(), inference.peer_id()];
    for _ in 0..200 {
        let p = pick_path(&set, "me", 443, &meta).unwrap();
        let n = p.iter().filter(|r| vienna.contains(&r.peer_id())).count();
        assert!(n <= 1, "both Vienna relays on one path");
    }
    // The planner the client actually uses applies the same rule.
    let mut planner = PathPlanner::new(PathPolicy::default(), None);
    planner.set_relay_meta(meta.clone());
    for _ in 0..200 {
        let p = planner.choose(&set, "me", 443, unix_now_ms()).unwrap();
        let n = p.relays.iter().filter(|r| vienna.contains(&r.peer_id())).count();
        assert!(n <= 1, "both Vienna relays on one planned path");
    }
    // Only the two Vienna relays and one more: no path, fail closed.
    assert!(pick_path(&[seed.clone(), inference.clone(), other.clone()], "me", 443, &meta).is_none());
}

/// The live client: dial addresses from `SocksOptions::meta` reach the path
/// planner, so two relays in one /16 are never both hops of a built
/// circuit. The world has exactly three relays, so putting two of them in
/// the Vienna /16 leaves no path at all.
#[tokio::test]
async fn the_client_applies_network_separation_to_built_circuits() {
    let w = world("vienna", true).await;
    let ids: Vec<String> = w.relays.iter().map(|r| r.verified.peer_id().to_string()).collect();
    let meta_for = |second: &'static str| -> RelayMetaSource {
        let ids = ids.clone();
        Arc::new(move || {
            let mut m = RelayMeta::default();
            m.set_addresses(&ids[0], [SEED_VIENNA.parse().unwrap()]);
            m.set_addresses(&ids[1], [second.parse().unwrap()]);
            m.set_addresses(&ids[2], ["198.100.1.1".parse().unwrap()]);
            m
        })
    };
    let options = |meta| SocksOptions {
        listen: "127.0.0.1:0".parse().unwrap(),
        limits: SocksLimits::default(),
        relays: w.source(),
        meta: Some(meta),
        paths: PathPolicy::default(),
        guard_file: None,
        meter: None,
    };
    let same_block = start_socks(w.client.clone(), options(meta_for(INFERENCE_VIENNA))).await.unwrap();
    let (_s, code) = connect(same_block.local_addr(), Dest::Name(ECHO_HOST), w.echo.port()).await;
    assert_eq!(code, Reply::NetworkUnreachable.code(), "two relays in one /16 made a path");
    assert_eq!(same_block.status().circuits_built, 0);
    assert_eq!(w.echo_accepted.load(Ordering::SeqCst), 0);
    // The same relays in three different networks: the circuit builds.
    let apart = start_socks(w.client.clone(), options(meta_for("203.0.114.9"))).await.unwrap();
    let (mut s, code) = connect(apart.local_addr(), Dest::Name(ECHO_HOST), w.echo.port()).await;
    assert_eq!(code, Reply::Succeeded.code());
    s.write_all(b"ping").await.unwrap();
    let mut buf = [0u8; 4];
    tokio::time::timeout(TIMEOUT, s.read_exact(&mut buf)).await.unwrap().unwrap();
    assert_eq!(&buf, b"ping");
}

/// Circuit rotation: past its lifetime a circuit takes no new stream (the
/// next one builds a fresh circuit), the stream already on it keeps working,
/// and the retired circuit closes only after that stream ends.
#[tokio::test]
async fn retired_circuits_keep_their_streams_and_new_streams_get_fresh_circuits() {
    let w = world("rotate", true).await;
    let paths = PathPolicy { circuit_lifetime: Duration::from_millis(400), ..PathPolicy::default() };
    let socks = socks_paths(&w.client, SocksLimits::default(), w.source(), paths).await;
    let proxy = socks.local_addr();
    let port = w.echo.port();

    let (mut old, code) = connect(proxy, Dest::Name(ECHO_HOST), port).await;
    assert_eq!(code, 0);
    echoes(&mut old, b"before rotation").await;
    tokio::time::sleep(Duration::from_millis(600)).await;
    let status = socks.status();
    assert_eq!(status.circuits.len(), 1, "{status:?}");
    assert!(status.circuits[0].retired, "past its lifetime");

    let (mut new, code) = connect(proxy, Dest::Name(ECHO_HOST), port).await;
    assert_eq!(code, 0);
    echoes(&mut new, b"after rotation").await;
    let status = socks.status();
    assert_eq!(status.circuits_built, 2, "the new stream went on a fresh circuit: {status:?}");
    // The stream on the retired circuit was not cut.
    echoes(&mut old, b"still on the old circuit").await;
    assert_eq!(status.circuits_rotated, 0, "nothing closed while it has a stream");

    drop(old);
    eventually("the retired circuit closed after its last stream", || socks.status().circuits_rotated == 1).await;
    eventually("one circuit left", || socks.status().circuits.len() == 1).await;
    echoes(&mut new, b"unaffected").await;
}

/// Guard pinning and measurement over live circuits: every circuit uses the
/// same guard, each build reports three step timings, the planner hears
/// them (later circuits are ranked) and the guard set is saved.
#[tokio::test]
async fn circuits_pin_one_guard_and_feed_their_timings_to_the_planner() {
    let w = world("pin", true).await;
    let dir = std::env::temp_dir().join(format!("c0mpute-scallion-pin-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let guard_file = dir.join("guards.json");
    let paths = PathPolicy {
        circuit_lifetime: Duration::from_millis(1),
        explore_percent: 0,
        ..PathPolicy::default()
    };
    let options = SocksOptions {
        listen: "127.0.0.1:0".parse().unwrap(),
        limits: SocksLimits::default(),
        relays: w.source(),
        meta: None,
        paths,
        guard_file: Some(guard_file.clone()),
        meter: None,
    };
    let socks = start_socks(w.client.clone(), options).await.unwrap();
    let proxy = socks.local_addr();
    let mut guards = std::collections::HashSet::new();
    let mut payload = vec![0u8; 80 * 1024];
    rand::Rng::fill(&mut rand::thread_rng(), &mut payload[..]);
    for i in 0..4 {
        let (mut s, code) = connect(proxy, Dest::Name(ECHO_HOST), w.echo.port()).await;
        assert_eq!(code, 0, "stream {i}");
        let status = socks.status();
        let c = status.circuits.iter().max_by_key(|c| c.id).unwrap();
        assert_eq!(c.build_ms.len(), 3, "{c:?}");
        guards.insert(c.path[0].clone());
        if i == 0 {
            // Enough bytes for a throughput sample.
            echoes(&mut s, &payload).await;
        }
        drop(s);
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let status = socks.status();
    assert_eq!(guards.len(), 1, "one pinned guard for every circuit: {guards:?}");
    assert!(status.circuits_built >= 4, "{status:?}");
    assert!(status.circuits_ranked >= 3, "circuits after the first are ranked from measurements: {status:?}");
    assert!(status.paths.edges_measured >= 3, "{status:?}");
    assert_eq!(status.paths.selection, "ranked");
    let guard = guards.into_iter().next().unwrap();
    assert!(status.paths.guards.iter().any(|g| g.peer_id == guard && g.usable));
    eventually("the first stream's throughput was recorded", || {
        let now = unix_now_ms();
        let planner = socks.shared.lock_paths();
        planner.measurements().capacity_kbps(&guard, now, 3_600_000).is_some()
    })
    .await;
    let saved = std::fs::read_to_string(&guard_file).unwrap();
    assert!(saved.contains(&guard), "the guard set is persisted: {saved}");
    // Measurements stay in memory: only the guard set is written.
    assert!(!saved.contains("rtt") && !saved.contains("kbps"), "{saved}");
    let _ = std::fs::remove_dir_all(&dir);
}

/// A relay that dies in the middle of a stream (its process gone: relay
/// stopped and swarm dropped, so its connections close) ends the app's
/// connection promptly, whichever hop it was, and nothing is reconnected
/// outside a circuit. A regression guard: in one process this passed before
/// the stream-first teardown too; the ~20 s hang it addresses showed only
/// across real hosts (multi-host chaos test, issue #386).
#[tokio::test]
async fn a_relay_dying_mid_stream_ends_the_app_connection_promptly() {
    for (hop, role) in ["guard", "middle", "exit"].into_iter().enumerate() {
        let mut w = world(&format!("dies-{role}"), true).await;
        let socks = w.socks(SocksLimits::default()).await;
        let (mut s, code) = connect(socks.local_addr(), Dest::Name(ECHO_HOST), w.echo.port()).await;
        assert_eq!(code, Reply::Succeeded.code());
        echoes(&mut s, b"before the relay dies").await;
        let victim_peer = socks.status().circuits[0].path[hop].clone();
        let i = w.relays.iter().position(|r| r.verified.peer_id() == victim_peer).unwrap();
        let relay = w.relays.remove(i);
        let net = w._nets.remove(i);
        drop(relay);
        drop(net);
        let connects = w.connects.load(Ordering::SeqCst);
        // Well under the 20 s build step and 30 s exit timeouts.
        let mut buf = [0u8; 64];
        let ended = tokio::time::timeout(Duration::from_secs(8), async {
            loop {
                let _ = s.write_all(b"still there?").await;
                match s.read(&mut buf).await {
                    Ok(0) | Err(_) => return,
                    Ok(_) => tokio::time::sleep(Duration::from_millis(100)).await,
                }
            }
        })
        .await;
        assert!(ended.is_ok(), "{role} died: the app connection stayed open");
        assert_eq!(w.connects.load(Ordering::SeqCst), connects, "{role} died: something reconnected");
    }
}

/// Bandwidth billing: with no grant nothing is connected (and nothing goes
/// direct); with one, every byte is counted to the circuit's path, and once
/// the grant is spent new streams are refused.
#[tokio::test]
async fn the_meter_gates_streams_and_counts_bytes_to_their_path() {
    use crate::scallion_meter::Meter;
    let w = world("meter", true).await;
    let meter = Arc::new(Meter::new("test"));
    let options = SocksOptions {
        listen: "127.0.0.1:0".parse().unwrap(),
        limits: SocksLimits::default(),
        relays: w.source(),
        meta: None,
        paths: PathPolicy::default(),
        guard_file: None,
        meter: Some(meter.clone()),
    };
    let socks = start_socks(w.client.clone(), options).await.unwrap();
    let proxy = socks.local_addr();

    let (_s, code) = connect(proxy, Dest::Name(ECHO_HOST), w.echo.port()).await;
    assert_eq!(code, Reply::GeneralFailure.code(), "no grant yet");
    assert_eq!(socks.status().over_allowance, 1);
    assert_eq!(w.connects.load(Ordering::SeqCst), 0, "nothing reached the exit, nothing went direct");

    meter.set_grant(Some(1 << 20));
    let (mut s, code) = connect(proxy, Dest::Name(ECHO_HOST), w.echo.port()).await;
    assert_eq!(code, Reply::Succeeded.code());
    echoes(&mut s, &[7u8; 4096]).await;
    eventually("both directions metered", || meter.unacknowledged() >= 8192).await;
    let path = socks.status().circuits[0].path.clone();
    let report = meter.take_report().unwrap();
    assert_eq!(report.circuits.len(), 1);
    assert_eq!(report.circuits[0].path, path, "billed to the circuit's own relays, guard first");
    assert_eq!(report.bytes(), 8192);

    meter.acknowledge(&report.id, Some(0));
    assert!(!meter.allowed());
    let (_t, code) = connect(proxy, Dest::Name(ECHO_HOST), w.echo.port()).await;
    assert_eq!(code, Reply::GeneralFailure.code(), "the grant is spent");
    assert_eq!(socks.status().over_allowance, 2);
}

/// Stream isolation: streams with different SOCKS credentials never share a
/// circuit, streams with the same credentials do, and apps that send none
/// share one key of their own. Every circuit still starts at the one
/// pinned guard.
#[tokio::test]
async fn different_socks_credentials_never_share_a_circuit() {
    let w = world("isolate", true).await;
    let socks = w.socks(SocksLimits::default()).await;
    let proxy = socks.local_addr();
    let port = w.echo.port();
    let by_id = |id: u64| socks.status().circuits.into_iter().find(|c| c.id == id).unwrap();
    let newest = || socks.status().circuits.into_iter().max_by_key(|c| c.id).unwrap();

    let (mut a1, code) = connect_as(proxy, "alice", "one", Dest::Name(ECHO_HOST), port).await;
    assert_eq!(code, 0);
    let alice = newest().id;
    let (mut b1, code) = connect_as(proxy, "bob", "one", Dest::Name(ECHO_HOST), port).await;
    assert_eq!(code, 0);
    let bob = newest().id;
    assert_ne!(alice, bob, "a different username is a different circuit");
    // Same username, different password: a different key too.
    let (mut a_other, code) = connect_as(proxy, "alice", "two", Dest::Name(ECHO_HOST), port).await;
    assert_eq!(code, 0);
    let alice_two = newest().id;
    assert!(alice_two != alice && alice_two != bob);
    // No credentials: the shared key, a circuit of its own.
    let (mut plain1, code) = connect(proxy, Dest::Name(ECHO_HOST), port).await;
    assert_eq!(code, 0);
    let shared = newest().id;
    assert!(![alice, bob, alice_two].contains(&shared));
    assert_eq!(socks.status().circuits_built, 4);

    // The same key again: the circuit it already has, nothing new built.
    let (mut a2, code) = connect_as(proxy, "alice", "one", Dest::Name(ECHO_HOST), port).await;
    assert_eq!(code, 0);
    let (mut plain2, code) = connect(proxy, Dest::Name(ECHO_HOST), port).await;
    assert_eq!(code, 0);
    let status = socks.status();
    assert_eq!(status.circuits_built, 4, "{status:?}");
    assert_eq!(status.isolation_keys, 4);
    assert_eq!((by_id(alice).streams, by_id(bob).streams, by_id(alice_two).streams, by_id(shared).streams), (2, 1, 1, 2));
    assert!(by_id(alice).isolated && by_id(bob).isolated && !by_id(shared).isolated);
    // Guard pinning is shared by every key.
    let guards: std::collections::HashSet<String> = status.circuits.iter().map(|c| c.path[0].clone()).collect();
    assert_eq!(guards.len(), 1, "{guards:?}");
    for s in [&mut a1, &mut b1, &mut a_other, &mut plain1, &mut a2, &mut plain2] {
        echoes(s, b"isolated").await;
    }
    // The credentials are in no status field and no debug output.
    let json = serde_json::to_string(&status).unwrap();
    for secret in ["alice", "bob", "\"one\"", "\"two\""] {
        assert!(!json.contains(secret), "{json}");
    }
    let key = Isolation::from_credentials(b"alice", b"one");
    assert_eq!(format!("{key:?}"), "Isolation::Key(..)");
    assert_ne!(Isolation::from_credentials(b"ab", b"c"), Isolation::from_credentials(b"a", b"bc"));
    assert_ne!(Isolation::from_credentials(b"", b""), Isolation::Shared);
}

/// The circuit limits with isolation keys: a key at its own limit is
/// refused rather than put on another key's circuit that has room, the
/// total holds however many keys are presented, and an idle circuit makes
/// way for a key that has none.
#[tokio::test]
async fn circuit_limits_hold_per_key_and_in_total_and_fail_closed() {
    let w = world("isocap", true).await;
    let limits = SocksLimits { max_circuits: 2, max_circuits_per_key: 1, streams_per_circuit: 2, ..SocksLimits::default() };
    let socks = w.socks(limits).await;
    let proxy = socks.local_addr();
    let port = w.echo.port();
    let general_failure = Reply::GeneralFailure.code();

    // k1 fills its one circuit; k2 has a circuit with a free slot.
    let (mut k1a, code) = connect_as(proxy, "k1", "", Dest::Name(ECHO_HOST), port).await;
    assert_eq!(code, 0);
    let (mut k1b, code) = connect_as(proxy, "k1", "", Dest::Name(ECHO_HOST), port).await;
    assert_eq!(code, 0);
    let (mut k2a, code) = connect_as(proxy, "k2", "", Dest::Name(ECHO_HOST), port).await;
    assert_eq!(code, 0);
    let status = socks.status();
    assert_eq!((status.circuits_built, status.circuits.len()), (2, 2), "{status:?}");
    let mut loads: Vec<usize> = status.circuits.iter().map(|c| c.streams).collect();
    loads.sort();
    assert_eq!(loads, [1, 2]);

    // k1 is at its limit with no idle circuit: refused, although k2's
    // circuit has room. Nothing is built, nothing reaches the destination.
    let accepted = w.echo_accepted.load(Ordering::SeqCst);
    let (_s, code) = connect_as(proxy, "k1", "", Dest::Name(ECHO_HOST), port).await;
    assert_eq!(code, general_failure, "over the per-key limit");
    // A third and a fourth key, and the shared key: the pool is full and
    // every circuit is busy, so each is refused.
    for user in ["k3", "k4"] {
        let (_s, code) = connect_as(proxy, user, "", Dest::Name(ECHO_HOST), port).await;
        assert_eq!(code, general_failure, "{user}: over the total");
    }
    let (_s, code) = connect(proxy, Dest::Name(ECHO_HOST), port).await;
    assert_eq!(code, general_failure, "the shared key gets no slot on a keyed circuit");
    let status = socks.status();
    assert_eq!((status.circuits_built, status.circuits.len()), (2, 2), "{status:?}");
    assert_eq!(status.streams_refused, 4);
    let mut loads: Vec<usize> = status.circuits.iter().map(|c| c.streams).collect();
    loads.sort();
    assert_eq!(loads, [1, 2], "no refused stream landed on another key's circuit");
    assert_eq!(w.echo_accepted.load(Ordering::SeqCst), accepted, "a refused stream reached the destination");
    for r in &w.relays {
        assert_eq!(r.handle.stats().circuits_built, 2, "many keys built no more circuits at a relay");
    }

    // k2 goes idle: its circuit makes way for k3.
    echoes(&mut k2a, b"k2").await;
    drop(k2a);
    eventually("k2's stream ended", || socks.status().streams == 2).await;
    let (mut k3, code) = connect_as(proxy, "k3", "", Dest::Name(ECHO_HOST), port).await;
    assert_eq!(code, 0, "an idle circuit of another key is replaced");
    let status = socks.status();
    assert_eq!((status.circuits_built, status.circuits.len()), (3, 2), "{status:?}");
    echoes(&mut k3, b"k3").await;
    echoes(&mut k1a, b"k1a").await;
    echoes(&mut k1b, b"k1b").await;
}

#[test]
fn default_circuit_limits_fit_what_one_guard_allows_a_peer() {
    // Every circuit of a client starts at its pinned guard, whatever the
    // isolation key, so the total must fit the guard's per-peer limit.
    let l = SocksLimits::default();
    assert!(l.max_circuits_per_key >= 1 && l.max_circuits_per_key <= l.max_circuits);
    assert!(l.max_circuits <= LinkLimits::default().max_circuits_per_peer);
}

/// A username/password exchange with a bad version byte is refused and
/// nothing is carried.
#[tokio::test]
async fn a_malformed_credentials_exchange_is_refused() {
    let net = node("socks-badauth").await;
    let socks = socks_with(&net, SocksLimits::default(), Arc::new(Vec::<VerifiedRelay>::new)).await;
    let mut s = TcpStream::connect(socks.local_addr()).await.unwrap();
    s.write_all(&[5, 1, 2]).await.unwrap();
    let mut m = [0u8; 2];
    s.read_exact(&mut m).await.unwrap();
    assert_eq!(m, [5, 2]);
    s.write_all(&[5, 1, b'a', 1, b'b']).await.unwrap();
    s.read_exact(&mut m).await.unwrap();
    assert_eq!(m, [1, 1], "failure status");
    let mut rest = Vec::new();
    let _ = tokio::time::timeout(TIMEOUT, s.read_to_end(&mut rest)).await.expect("closed");
    assert!(rest.is_empty());
    assert_eq!(socks.status().no_path, 0, "never reached path selection");
}

// ---------------------------------------------------------------------------
// Issue #386: a hostile relay in a real swarm, and more than one exit
// ---------------------------------------------------------------------------

const GUARD_ONLY: RelayRoles = RelayRoles { guard: true, middle: false, exit: false };
const MIDDLE_ONLY: RelayRoles = RelayRoles { guard: false, middle: true, exit: false };
const EXIT_ONLY: RelayRoles = RelayRoles { guard: false, middle: false, exit: true };

/// A client, `guards` guard-only relays, one middle-only relay and `exits`
/// exit-only relays (each an exit to the echo server), all meshed. Every
/// relay has one role, so a test knows which position a relay takes.
/// `relays` and `_nets` are in that order: guards, the middle, exits.
async fn role_world(name: &str, guards: usize, exits: usize) -> World {
    refusing_world(name, guards, exits, 0).await
}

/// [`role_world`], where the first `refusing` exits advertise the echo
/// port but their policy refuses it.
async fn refusing_world(name: &str, guards: usize, exits: usize, refusing: usize) -> World {
    let (echo, echo_accepted) = echo_server().await;
    let client = node(&format!("socks-{name}-client")).await;
    let mut nets = Vec::new();
    for i in 0..guards + 1 + exits {
        nets.push(node(&format!("socks-{name}-relay{i}")).await);
    }
    let mut all: Vec<&Arc<Libp2pNetwork>> = vec![&client];
    all.extend(nets.iter());
    mesh(&all).await;
    let resolved = Arc::new(Mutex::new(Vec::new()));
    let connects = Arc::new(AtomicUsize::new(0));
    let mut relays = Vec::new();
    for (i, net) in nets.iter().enumerate() {
        relays.push(if i < guards {
            start_with_ports(net, GUARD_ONLY, vec![], None, LinkLimits::default())
        } else if i == guards {
            start_with_ports(net, MIDDLE_ONLY, vec![], None, LinkLimits::default())
        } else {
            let connector = LocalEcho { echo, resolved: resolved.clone(), connects: connects.clone() };
            let service = ExitService {
                policy: ExitPolicy::opt_in([if i - guards - 1 < refusing { 1 } else { echo.port() }]).unwrap(),
                connector: Arc::new(connector),
                open_timeout: Duration::from_secs(5),
            };
            start_with_ports(net, EXIT_ONLY, vec![echo.port()], Some(service), LinkLimits::default())
        });
    }
    World { client, _nets: nets, relays, echo, echo_accepted, resolved, connects }
}

/// The SOCKS5 client with a hostile middle in a real three-relay circuit.
/// For each way of tampering with one cell (drop, reorder, alter; toward
/// the exit or toward the client), after the stream has carried data: the
/// application's connection ends, what it received is an exact prefix of
/// what it sent through the echo, the destination saw no connection that
/// did not come from the exit (nothing went direct, nothing was retried
/// outside a circuit), and the next request builds a new circuit.
#[tokio::test]
async fn a_hostile_middle_ends_the_socks_stream_without_corrupt_data_or_a_direct_connection() {
    use crate::scallion_link::tests::{Misbehaviour::*, pattern};
    for mode in [DropForward, DropBackward, ReorderForward, ReorderBackward, AlterForward, AlterBackward] {
        let case = format!("{mode:?}");
        let w = role_world(&format!("hostile-{mode:?}"), 1, 1).await;
        let socks = w.socks(SocksLimits::default()).await;
        let proxy = socks.local_addr();
        let (mut s, code) = connect(proxy, Dest::Name(ECHO_HOST), w.echo.port()).await;
        assert_eq!(code, Reply::Succeeded.code(), "{case}");
        echoes(&mut s, b"before the relay turns hostile").await;
        let middle = w.relays[1].verified.peer_id().to_string();
        assert_eq!(socks.status().circuits[0].path[1], middle, "{case}: the hostile relay is the middle");

        let hostile = w.relays[1].handle.hostile.clone();
        hostile.set(mode, 2);
        let payload = pattern(6 * MAX_STREAM_DATA);
        let (mut rd, mut wr) = s.into_split();
        let sending = payload.clone();
        // Keeps the sending half open: the stream must end because the
        // circuit failed, not because the application closed.
        let writing = tokio::spawn(async move {
            let _ = wr.write_all(&sending).await;
            wr
        });
        let mut got = Vec::new();
        let ended = tokio::time::timeout(TIMEOUT, rd.read_to_end(&mut got)).await;
        assert!(ended.is_ok(), "{case}: the application's connection stayed open");
        assert_eq!(hostile.acted(), 1, "{case}: the relay never misbehaved, the test proves nothing");
        assert!(got.len() < payload.len(), "{case}: the whole payload arrived");
        assert!(got == payload[..got.len()], "{case}: the application received bytes it did not send in that order");
        assert_eq!(w.echo_accepted.load(Ordering::SeqCst), 1, "{case}: something else connected to the destination");
        assert_eq!(w.connects.load(Ordering::SeqCst), 1, "{case}: the stream was retried");

        // The relay is honest again (a cell mode acts once): a new request
        // gets a new circuit, still through the relays.
        eventually("the failed circuit was dropped", || socks.status().circuits.is_empty()).await;
        let (mut again, code) = connect(proxy, Dest::Name(ECHO_HOST), w.echo.port()).await;
        assert_eq!(code, Reply::Succeeded.code(), "{case}");
        echoes(&mut again, b"a new circuit").await;
        let status = socks.status();
        assert_eq!(status.circuits_built, 2, "{case}: {status:?}");
        let accepted = w.echo_accepted.load(Ordering::SeqCst);
        assert_eq!((accepted, w.connects.load(Ordering::SeqCst)), (2, 2), "{case}: a connection not made by the exit");
        writing.abort();
    }
}

/// The SOCKS5 client behind a hostile guard that breaks the extend to the
/// middle: it never answers, it sends the `Create` to another relay, or it
/// answers with a reply it made up. Each time the request is refused with a
/// general failure, no circuit and no stream exist, nothing is resolved or
/// connected anywhere, and the guard stays pinned. Once the guard behaves,
/// the same path works (the backoff on the only middle is not allowed to
/// leave the client without a path).
#[tokio::test]
async fn a_hostile_guard_that_breaks_extends_gets_no_stream_and_nothing_goes_direct() {
    use crate::scallion_link::tests::Misbehaviour;
    for case in ["ignore", "redirect", "forge"] {
        let w = role_world(&format!("extend-{case}"), 1, 1).await;
        let exit_peer: libp2p::PeerId = w.relays[2].verified.peer_id().parse().unwrap();
        let mode = match case {
            "ignore" => Misbehaviour::IgnoreExtend,
            "redirect" => Misbehaviour::RedirectExtend(exit_peer),
            _ => Misbehaviour::ForgeExtended,
        };
        let hostile = w.relays[0].handle.hostile.clone();
        hostile.set(mode, 0);
        // The client's build timeout ends each attempt; the relays keep
        // their default timeouts.
        let limits = SocksLimits { build_timeout: Duration::from_secs(6), ..SocksLimits::default() };
        let socks = w.socks(limits).await;
        let proxy = socks.local_addr();
        let (_s, code) = connect(proxy, Dest::Name(ECHO_HOST), w.echo.port()).await;
        assert_eq!(code, Reply::GeneralFailure.code(), "{case}");
        assert_eq!(hostile.acted(), 1, "{case}: the guard never misbehaved");
        let status = socks.status();
        assert_eq!((status.circuits_built, status.circuit_failures, status.streams_opened), (0, 1, 0), "{case}: {status:?}");
        assert!(status.circuits.is_empty(), "{case}: {status:?}");
        assert_eq!(status.paths.hops_backed_off, 1, "{case}: the middle that did not answer, behind this guard");
        assert_eq!(w.echo_accepted.load(Ordering::SeqCst), 0, "{case}: something connected to the destination");
        assert_eq!(w.connects.load(Ordering::SeqCst), 0, "{case}");
        assert!(w.resolved.lock().unwrap().is_empty(), "{case}: a name was resolved");
        assert_eq!(w.relays[1].handle.stats().circuits_built, 0, "{case}: the middle was reached");
        let guard = w.relays[0].verified.peer_id();
        assert!(status.paths.guards.iter().any(|g| g.peer_id == guard && g.usable), "{case}: {status:?}");

        hostile.clear();
        let (mut ok, code) = connect(proxy, Dest::Name(ECHO_HOST), w.echo.port()).await;
        assert_eq!(code, Reply::Succeeded.code(), "{case}: the only path was withheld");
        echoes(&mut ok, b"honest again").await;
        let status = socks.status();
        assert_eq!(status.paths.hops_backed_off, 0, "{case}: a completed build clears the backoff");
        assert_eq!((w.echo_accepted.load(Ordering::SeqCst), w.connects.load(Ordering::SeqCst)), (1, 1), "{case}");
    }
}

/// More than one exit. The exit a circuit used dies (relay stopped, swarm
/// dropped) while the relay list still names it, as the directory does for
/// a while after a relay's last ad. Twelve further requests, each on a
/// fresh circuit with a uniformly random exit: all of them succeed through
/// the surviving exit. At most one circuit build walks into the dead exit
/// (which puts it in backoff) and that request is tried again on another
/// path. Every circuit before and after uses the same pinned guard.
#[tokio::test]
async fn when_the_exit_in_use_dies_new_streams_use_the_other_exit_behind_the_same_guard() {
    let mut w = role_world("two-exits", 2, 2).await;
    let paths = PathPolicy { ranking: false, circuit_lifetime: Duration::from_millis(1), ..PathPolicy::default() };
    // A build that walks into the dead exit ends at this timeout: the
    // middle keeps trying to reach the dead peer for longer.
    let limits = SocksLimits { build_timeout: Duration::from_secs(8), ..SocksLimits::default() };
    let socks = socks_paths(&w.client, limits, w.source(), paths).await;
    let proxy = socks.local_addr();
    let port = w.echo.port();

    let (mut s, code) = connect(proxy, Dest::Name(ECHO_HOST), port).await;
    assert_eq!(code, Reply::Succeeded.code());
    echoes(&mut s, b"through the first exit").await;
    let first = socks.status().circuits[0].path.clone();
    let (guard, dead_exit) = (first[0].clone(), first[2].clone());
    drop(s);
    eventually("the first stream ended", || socks.status().streams == 0).await;

    // The exit dies. `w.source()` was taken before, so it still lists it.
    let i = w.relays.iter().position(|r| r.verified.peer_id() == dead_exit).unwrap();
    drop(w.relays.remove(i));
    drop(w._nets.remove(i));

    for n in 0..12 {
        let (mut s, code) = connect(proxy, Dest::Name(ECHO_HOST), port).await;
        assert_eq!(code, Reply::Succeeded.code(), "request {n}");
        echoes(&mut s, b"through the other exit").await;
        let status = socks.status();
        let c = status.circuits.iter().max_by_key(|c| c.id).unwrap();
        assert_eq!(c.path[0], guard, "request {n}: the guard changed");
        assert_ne!(c.path[2], dead_exit, "request {n}");
        drop(s);
        eventually("the stream ended", || socks.status().streams == 0).await;
    }
    let status = socks.status();
    assert!(status.circuit_failures <= 1, "more than one build walked into the dead exit: {status:?}");
    assert_eq!(status.no_path, 0, "a path through the other exit always existed: {status:?}");
    assert_eq!(status.streams_opened, 13, "{status:?}");
    assert!(status.paths.guards.iter().any(|g| g.peer_id == guard && g.usable), "{status:?}");
    // Every connection the destination saw was made by an exit.
    assert_eq!(w.echo_accepted.load(Ordering::SeqCst), w.connects.load(Ordering::SeqCst));
    assert_eq!(w.connects.load(Ordering::SeqCst), 13);
}

/// An exit whose policy refuses the destination is not the end: the request
/// goes to another exit on a new circuit before the app is answered, and
/// never twice to the exit that refused.
#[tokio::test]
async fn a_stream_one_exit_refuses_is_opened_through_another() {
    let w = refusing_world("one-refuses", 1, 2, 1).await;
    let paths = PathPolicy { ranking: false, circuit_lifetime: Duration::from_millis(1), ..PathPolicy::default() };
    let socks = socks_paths(&w.client, SocksLimits::default(), w.source(), paths).await;
    for n in 0..8 {
        let (mut s, code) = connect(socks.local_addr(), Dest::Name(ECHO_HOST), w.echo.port()).await;
        assert_eq!(code, Reply::Succeeded.code(), "request {n}");
        echoes(&mut s, b"through the exit that allows it").await;
        drop(s);
        eventually("the stream ended", || socks.status().streams == 0).await;
    }
    let status = socks.status();
    assert_eq!((status.streams_opened, status.streams_refused, status.no_path), (8, 0, 0), "{status:?}");
    assert_eq!((w.connects.load(Ordering::SeqCst), w.echo_accepted.load(Ordering::SeqCst)), (8, 8), "something went direct");
}

/// When every exit refuses, the app gets the refusal, after at most
/// [`MAX_OPEN_ATTEMPTS`] exits, and nothing is connected anywhere.
#[tokio::test]
async fn retries_stop_after_a_few_exits_and_fail_closed() {
    let w = refusing_world("all-refuse", 1, 4, 4).await;
    let socks = w.socks(SocksLimits::default()).await;
    let (_s, code) = connect(socks.local_addr(), Dest::Name(ECHO_HOST), w.echo.port()).await;
    assert_eq!(code, Reply::NotAllowed.code());
    let status = socks.status();
    assert_eq!(status.circuits_built, MAX_OPEN_ATTEMPTS as u64, "{status:?}");
    assert_eq!((status.streams_opened, status.streams_refused), (0, 1), "{status:?}");
    let exits: std::collections::HashSet<&String> = status.circuits.iter().map(|c| &c.path[2]).collect();
    assert_eq!(exits.len(), status.circuits.len(), "an exit that refused was asked again: {status:?}");
    assert_eq!((w.connects.load(Ordering::SeqCst), w.echo_accepted.load(Ordering::SeqCst)), (0, 0));
}

/// Only answers that say nothing about other exits are tried again.
#[test]
fn only_exit_specific_failures_are_tried_again() {
    let refused = |r| anyhow::Error::new(StreamRefused(r));
    for again in [EndReason::ExitPolicy, EndReason::NotAnExit, EndReason::Limit] {
        assert!(worth_another_exit(&refused(again)));
    }
    for last in [EndReason::Unreachable, EndReason::Timeout, EndReason::Protocol, EndReason::Done] {
        assert!(!worth_another_exit(&refused(last)));
    }
    assert!(worth_another_exit(&anyhow!("the Scallion circuit is closed")));
}
