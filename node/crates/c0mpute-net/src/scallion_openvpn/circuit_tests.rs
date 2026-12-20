//! The gateway's traffic side ([`GatewayShim`]) against the real Scallion
//! SOCKS5 client over real three-hop circuits: a client and three relays as
//! libp2p swarms in this process and a TCP echo server on loopback (the
//! world `scallion_socks::tests` builds). No mock SOCKS server here.
//!
//! What this does not cover: a stock `openvpn` server and client, the
//! network namespace, the TUN devices and the userspace TCP/IP stack. A
//! device is stood in for by its tunnel address and an in-memory stream,
//! which is what the stack hands the shim for each flow.

use std::collections::HashSet;
use std::sync::atomic::Ordering;

use tokio::io::DuplexStream;
use tokio::task::JoinHandle;

use super::*;
use crate::scallion_link::tests::TIMEOUT;
use crate::scallion_socks::SocksHandle;
use crate::scallion_socks::tests::{ECHO_HOST, World, eventually, world};

/// Two devices' tunnel addresses.
const DEVICE_A: IpAddr = IpAddr::V4(Ipv4Addr::new(10, 89, 0, 2));
const DEVICE_B: IpAddr = IpAddr::V4(Ipv4Addr::new(10, 89, 0, 3));

/// An `A` query for `name`, as a device's resolver sends it.
fn a_query(name: &str) -> Vec<u8> {
    let mut q = vec![0x51, 0x07, 0x01, 0x00, 0, 1, 0, 0, 0, 0, 0, 0];
    for label in name.split('.') {
        q.push(label.len() as u8);
        q.extend_from_slice(label.as_bytes());
    }
    q.push(0);
    q.extend_from_slice(&QTYPE_A.to_be_bytes());
    q.extend_from_slice(&QCLASS_IN.to_be_bytes());
    q
}

/// `device` looks `name` up at the gateway and gets a synthetic address.
fn lookup(shim: &GatewayShim, device: IpAddr, name: &str) -> Ipv4Addr {
    let reply = shim.answer(device, &a_query(name)).expect("a DNS answer");
    assert_eq!(u16::from_be_bytes([reply[6], reply[7]]), 1, "one answer");
    let n = reply.len();
    let ip = Ipv4Addr::new(reply[n - 4], reply[n - 3], reply[n - 2], reply[n - 1]);
    assert!(in_pool(ip), "{ip} is a synthetic address");
    ip
}

/// One TCP flow from `device` to `dst`, as the userspace stack hands it to
/// the shim. Returns the device's end and the task serving the flow.
fn open_flow(shim: &Arc<GatewayShim>, device: IpAddr, dst: SocketAddr) -> (DuplexStream, JoinHandle<()>) {
    let (app, flow) = tokio::io::duplex(64 * 1024);
    let shim = shim.clone();
    (app, tokio::spawn(async move { shim.serve_tcp(flow, device, dst).await }))
}

async fn echoes(app: &mut DuplexStream, payload: &[u8]) {
    app.write_all(payload).await.unwrap();
    let mut back = vec![0u8; payload.len()];
    tokio::time::timeout(TIMEOUT * 4, app.read_exact(&mut back)).await.expect("no echo through the gateway").unwrap();
    assert_eq!(back, payload);
}

/// The world's real SOCKS5 client with the limits a gateway for
/// `max_clients` devices starts it with, and a shim pointed at it.
async fn gateway(w: &World, max_clients: u16) -> (SocksHandle, Arc<GatewayShim>) {
    let socks = w.socks(gateway_socks_limits(max_clients)).await;
    let shim = GatewayShim::new(socks.local_addr(), ShimLimits::default()).unwrap();
    (socks, shim)
}

/// A device resolves a name at the gateway and connects to the synthetic
/// address: the flow goes gateway, real SOCKS5 client, guard, middle, exit,
/// and the exit (not the gateway, not the SOCKS5 client) resolves the name.
#[tokio::test]
async fn tcp_by_name_goes_gateway_socks_three_hops_exit_to_the_echo() {
    let w = world("gw-echo", true).await;
    let (socks, shim) = gateway(&w, 8).await;
    let ip = lookup(&shim, DEVICE_A, ECHO_HOST);
    assert!(w.resolved.lock().unwrap().is_empty(), "the lookup itself resolved nothing anywhere");
    let (mut app, task) = open_flow(&shim, DEVICE_A, SocketAddr::new(ip.into(), w.echo.port()));
    echoes(&mut app, b"through the gateway and three hops").await;

    assert_eq!(*w.resolved.lock().unwrap(), vec![ECHO_HOST.to_string()], "the exit resolved the name it was sent");
    assert_eq!(w.connects.load(Ordering::SeqCst), 1, "one connection, made by the exit");
    assert_eq!(w.echo_accepted.load(Ordering::SeqCst), 1);
    let status = socks.status();
    assert_eq!((status.circuits_built, status.streams_opened), (1, 1), "{status:?}");
    let circuit = &status.circuits[0];
    assert_eq!((circuit.hops, circuit.streams), (3, 1));
    assert!(circuit.isolated, "a device's circuit belongs to its isolation key");
    let relay_ids: Vec<String> = w.relays.iter().map(|r| r.verified.peer_id().to_string()).collect();
    let hops: HashSet<&String> = circuit.path.iter().collect();
    assert_eq!(hops.len(), 3, "three distinct hops");
    assert!(circuit.path.iter().all(|p| relay_ids.contains(p)));
    assert_eq!(circuit.path[2], relay_ids[2], "the exit is the only exit");
    assert!(!circuit.path.contains(&w.client.peer_id().to_string()));
    for r in &w.relays {
        assert_eq!(r.handle.stats().circuits_built, 1, "every relay carried the circuit");
    }
    assert_eq!(w.relays[2].handle.stats().exit_streams_opened, 1);
    let st = shim.status();
    assert_eq!((st.tcp_opened, st.tcp_socks_failed), (1, 0));
    assert!(!st.direct_fallback);
    // Neither status names the device.
    let shown = format!("{} {}", serde_json::to_string(&status).unwrap(), serde_json::to_string(&st).unwrap());
    assert!(!shown.contains("10.89.0."), "{shown}");

    // A larger transfer survives the stream window in both directions.
    let mut payload = vec![0u8; 96 * 1024];
    rand::Rng::fill(&mut rand::thread_rng(), &mut payload[..]);
    let (mut rd, mut wr) = tokio::io::split(app);
    let sent = payload.clone();
    let writer = tokio::spawn(async move {
        wr.write_all(&sent).await.unwrap();
        wr
    });
    let mut back = vec![0u8; payload.len()];
    tokio::time::timeout(TIMEOUT * 6, rd.read_exact(&mut back)).await.expect("the large echo").unwrap();
    assert_eq!(back, payload);
    drop(rd);
    drop(writer.await.unwrap());
    tokio::time::timeout(TIMEOUT, task).await.expect("the flow ends when the device closes").unwrap();
    eventually("the closed flow still counts as a stream", || socks.status().streams == 0).await;
}

/// Per-device circuits: one device's flows share its circuit, another
/// device's flows are on a different circuit, and both circuits start at
/// the same pinned guard.
#[tokio::test]
async fn two_devices_get_different_circuits_and_one_device_shares_its_own() {
    let w = world("gw-isolate", true).await;
    let (socks, shim) = gateway(&w, 8).await;
    let port = w.echo.port();
    let a_ip = lookup(&shim, DEVICE_A, ECHO_HOST);
    let b_ip = lookup(&shim, DEVICE_B, ECHO_HOST);
    let circuit_ids = || -> Vec<u64> { socks.status().circuits.iter().map(|c| c.id).collect() };

    let (mut a1, _t1) = open_flow(&shim, DEVICE_A, SocketAddr::new(a_ip.into(), port));
    echoes(&mut a1, b"device a, first flow").await;
    let after_a1 = circuit_ids();
    assert_eq!(after_a1.len(), 1);
    let a_circuit = after_a1[0];

    // The same device again: the circuit it already has.
    let (mut a2, _t2) = open_flow(&shim, DEVICE_A, SocketAddr::new(a_ip.into(), port));
    echoes(&mut a2, b"device a, second flow").await;
    let status = socks.status();
    assert_eq!(status.circuits_built, 1, "one device's flows share its circuit: {status:?}");
    assert_eq!(status.circuits[0].streams, 2);

    // Another device: a circuit of its own, though A's has six free slots.
    let (mut b1, _t3) = open_flow(&shim, DEVICE_B, SocketAddr::new(b_ip.into(), port));
    echoes(&mut b1, b"device b, first flow").await;
    let status = socks.status();
    assert_eq!(status.circuits_built, 2, "a second device got its own circuit: {status:?}");
    assert_eq!((status.circuits.len(), status.isolation_keys), (2, 2));
    let a = status.circuits.iter().find(|c| c.id == a_circuit).unwrap();
    let b = status.circuits.iter().find(|c| c.id != a_circuit).unwrap();
    assert_eq!((a.streams, b.streams), (2, 1), "B's flow is not on A's circuit");
    assert!(a.isolated && b.isolated);
    assert_eq!(a.path[0], b.path[0], "guard pinning is shared by every device");
    for r in &w.relays {
        assert_eq!(r.handle.stats().circuits_built, 2, "two separate circuits at every relay");
    }

    // B again, then A again: each lands on its own circuit.
    let (mut b2, _t4) = open_flow(&shim, DEVICE_B, SocketAddr::new(b_ip.into(), port));
    echoes(&mut b2, b"device b, second flow").await;
    let (mut a3, _t5) = open_flow(&shim, DEVICE_A, SocketAddr::new(a_ip.into(), port));
    echoes(&mut a3, b"device a, third flow").await;
    let status = socks.status();
    assert_eq!(status.circuits_built, 2, "{status:?}");
    let a = status.circuits.iter().find(|c| c.id == a_circuit).unwrap();
    let b = status.circuits.iter().find(|c| c.id != a_circuit).unwrap();
    assert_eq!((a.streams, b.streams), (3, 2));
    // B cannot use the synthetic address A was given: per-device DNS holds
    // in front of the real client too.
    if a_ip != b_ip {
        let (mut wrong, t) = open_flow(&shim, DEVICE_B, SocketAddr::new(a_ip.into(), port));
        let mut buf = [0u8; 1];
        assert_eq!(wrong.read(&mut buf).await.unwrap(), 0, "refused");
        t.await.unwrap();
        assert_eq!(socks.status().streams_opened, 5, "nothing reached the SOCKS5 client");
    }
    for s in [&mut a1, &mut a2, &mut a3, &mut b1, &mut b2] {
        echoes(s, b"still up").await;
    }
    assert_eq!(w.echo_accepted.load(Ordering::SeqCst), 5);
}

/// A device that has used up its own circuits is refused. Its flow is
/// closed: it is not put on another device's circuit that has room, and it
/// is not connected directly.
#[tokio::test]
async fn a_device_out_of_circuits_is_refused_not_put_on_another_devices_circuit() {
    let w = world("gw-cap", true).await;
    // 16 devices: one circuit a device.
    let limits = SocksLimits { streams_per_circuit: 2, ..gateway_socks_limits(16) };
    assert_eq!(limits.max_circuits_per_key, 1);
    let socks = w.socks(limits).await;
    let shim = GatewayShim::new(socks.local_addr(), ShimLimits::default()).unwrap();
    let port = w.echo.port();
    let a_ip = lookup(&shim, DEVICE_A, ECHO_HOST);
    let b_ip = lookup(&shim, DEVICE_B, ECHO_HOST);

    let (mut a1, _t1) = open_flow(&shim, DEVICE_A, SocketAddr::new(a_ip.into(), port));
    echoes(&mut a1, b"a1").await;
    let (mut a2, _t2) = open_flow(&shim, DEVICE_A, SocketAddr::new(a_ip.into(), port));
    echoes(&mut a2, b"a2").await;
    let (mut b1, _t3) = open_flow(&shim, DEVICE_B, SocketAddr::new(b_ip.into(), port));
    echoes(&mut b1, b"b1").await;
    assert_eq!(socks.status().circuits_built, 2);

    let (mut a3, t) = open_flow(&shim, DEVICE_A, SocketAddr::new(a_ip.into(), port));
    let mut buf = [0u8; 1];
    assert_eq!(a3.read(&mut buf).await.unwrap(), 0, "the flow over the limit is closed");
    t.await.unwrap();
    let status = socks.status();
    assert_eq!((status.circuits_built, status.streams_opened, status.streams_refused), (2, 3, 1), "{status:?}");
    let mut loads: Vec<usize> = status.circuits.iter().map(|c| c.streams).collect();
    loads.sort();
    assert_eq!(loads, [1, 2], "B's circuit still carries only B's flow");
    assert_eq!(shim.status().tcp_socks_failed, 1);
    assert_eq!(w.echo_accepted.load(Ordering::SeqCst), 3, "the refused flow reached nothing");
    assert_eq!(w.connects.load(Ordering::SeqCst), 3);
    // B is unaffected and can still open a flow of its own.
    let (mut b2, _t4) = open_flow(&shim, DEVICE_B, SocketAddr::new(b_ip.into(), port));
    echoes(&mut b2, b"b2").await;
    echoes(&mut a1, b"a1 again").await;
}

/// No eligible exit: the device's flow is closed, and nothing is resolved,
/// built or connected anywhere, least of all directly.
#[tokio::test]
async fn with_no_eligible_exit_the_flow_is_refused_and_nothing_connects_directly() {
    let w = world("gw-noexit", false).await;
    let (socks, shim) = gateway(&w, 8).await;
    let ip = lookup(&shim, DEVICE_A, ECHO_HOST);
    // By name (a synthetic address) and by a public IP literal.
    let by_literal: SocketAddr = SocketAddr::new("93.184.216.34".parse().unwrap(), w.echo.port());
    for dst in [SocketAddr::new(ip.into(), w.echo.port()), by_literal] {
        let (mut app, task) = open_flow(&shim, DEVICE_A, dst);
        let mut buf = [0u8; 1];
        let n = tokio::time::timeout(TIMEOUT * 4, app.read(&mut buf)).await.expect("the flow is closed").unwrap();
        assert_eq!(n, 0, "nothing came back");
        task.await.unwrap();
    }
    let st = shim.status();
    assert_eq!((st.tcp_opened, st.tcp_socks_failed), (0, 2), "{st:?}");
    assert!(!st.direct_fallback);
    let status = socks.status();
    assert_eq!((status.no_path, status.circuits_built, status.streams_opened), (2, 0, 0), "{status:?}");
    assert_eq!(w.echo_accepted.load(Ordering::SeqCst), 0, "something connected to the destination");
    assert_eq!(w.connects.load(Ordering::SeqCst), 0);
    assert!(w.resolved.lock().unwrap().is_empty(), "something resolved the name");
    for r in &w.relays {
        assert_eq!(r.handle.stats().circuits_built, 0);
    }

    // An exit that does not allow the port: refused the same way.
    let w = world("gw-noport", true).await;
    let (socks, shim) = gateway(&w, 8).await;
    let other_port = if w.echo.port() == u16::MAX { w.echo.port() - 1 } else { w.echo.port() + 1 };
    let ip = lookup(&shim, DEVICE_A, ECHO_HOST);
    let (mut app, task) = open_flow(&shim, DEVICE_A, SocketAddr::new(ip.into(), other_port));
    let mut buf = [0u8; 1];
    assert_eq!(tokio::time::timeout(TIMEOUT * 4, app.read(&mut buf)).await.expect("closed").unwrap(), 0);
    task.await.unwrap();
    assert_eq!((socks.status().no_path, socks.status().circuits_built), (1, 0));
    assert_eq!(w.echo_accepted.load(Ordering::SeqCst), 0);
    assert_eq!(w.connects.load(Ordering::SeqCst), 0);
}
