//! The traffic side of the EXPERIMENTAL Scallion OpenVPN entry gateway.
//!
//! An OpenVPN client (OpenVPN Connect, OpenVPN 2.x) cannot speak Scallion.
//! The gateway (`c0mpute scallion openvpn serve`, in `c0mpute-core`) runs a
//! stock `openvpn` server inside an isolated network namespace and hands
//! every IP packet a client sends to a userspace TCP/IP stack. This module
//! is what that stack hands each flow to, and it decides, per flow:
//!
//! - **TCP** becomes a SOCKS5 `CONNECT` to the loopback Scallion SOCKS5
//!   client, so it leaves through a three-hop circuit. If that fails the
//!   flow is closed. There is no other path: this module never opens a
//!   socket to anything but the loopback SOCKS5 address, checked when the
//!   shim is built (fail closed, no direct fallback).
//! - **Each device has its own circuits.** The gateway presents the
//!   device's tunnel address to the SOCKS5 client as the SOCKS username
//!   (RFC 1929), which that client treats as a stream isolation key: two
//!   tunnel addresses never share a circuit. The gateway offers no other
//!   SOCKS method, so a SOCKS5 client that cannot isolate refuses the flow
//!   instead of carrying it on a shared circuit. The address never leaves
//!   this host.
//! - **DNS** (UDP or TCP port 53, to any address) is answered here, never by
//!   the host resolver. A name gets a synthetic address from a reserved
//!   pool ([`FAKE_POOL`]); a TCP connection to that address is sent to the
//!   SOCKS5 client by NAME, so the name is resolved at the exit. `A` only;
//!   every other type gets an empty answer, local and reverse names
//!   NXDOMAIN. Each client (tunnel address) has its own name table with
//!   randomly chosen addresses ([`ClientDns`]), so one client can neither
//!   see, use nor evict another client's lookups.
//! - **UDP other than DNS** (QUIC, games, voice, NTP) is dropped and
//!   counted: Scallion circuits carry TCP streams only.
//! - **IPv6** is dropped: the profile and server push `block-ipv6`.
//! - **TCP to private, loopback, link-local or reserved addresses** is
//!   refused here before any circuit is used (the exit would refuse it too).
//!
//! Not a VPN product and no anonymity claim: the gateway sees each client's
//! IP address and every destination it connects to. Spec:
//! docs/protocol/scallion-openvpn-gateway.md.

use std::collections::{HashMap, VecDeque};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail, ensure};
use rand::Rng;
use serde::Serialize;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::Semaphore;

use crate::scallion_clients::OpenVpnTransport;
use crate::scallion_exit::public_ip;
use crate::scallion_link::LinkLimits;
use crate::scallion_socks::{SocksLimits, Target, require_loopback};

/// The address the gateway pushes as the clients' DNS server. Inside the
/// synthetic pool, so a client routes it into the tunnel; never allocated
/// to a name.
pub const GATEWAY_DNS: Ipv4Addr = Ipv4Addr::new(198, 18, 0, 1);
/// The synthetic address pool (198.18.0.0/15, reserved for benchmarking,
/// RFC 2544): one address per name looked up through the gateway.
pub const FAKE_POOL: (Ipv4Addr, u8) = (Ipv4Addr::new(198, 18, 0, 0), 15);
/// The tunnel subnet the OpenVPN server hands out (inside its namespace).
pub const VPN_SUBNET: (Ipv4Addr, Ipv4Addr) =
    (Ipv4Addr::new(10, 89, 0, 0), Ipv4Addr::new(255, 255, 255, 0));
/// The IPv6 tunnel subnet, only so clients can install their IPv6 routes
/// into the tunnel, where `block-ipv6` answers every IPv6 packet.
pub const VPN_SUBNET6: &str = "fd89:5ca1:1::/64";
/// TTL on synthetic answers: short, so apps look names up again.
pub const FAKE_TTL_SECS: u32 = 60;
/// Most names held at once in one table; the oldest is forgotten first.
pub const MAX_FAKE_NAMES: usize = 65_536;
/// Most names held at once for one client (tunnel address).
pub const MAX_FAKE_NAMES_PER_CLIENT: usize = 4_096;
/// Largest DNS message read (UDP or TCP).
pub const MAX_DNS_MESSAGE: usize = 4096;

/// Said wherever the gateway is shown.
pub const GATEWAY_NOTE: &str = "The Scallion OpenVPN entry gateway is EXPERIMENTAL, off by default and NOT production-ready: TCP leaves through three-hop Scallion circuits with DNS resolved at the exit and no direct fallback, UDP other than DNS is dropped and IPv6 is blocked. It is not a VPN product and makes no anonymity claim. The gateway sees every client's IP address and every destination it connects to. No independent security review; not tested with stock clients across hosts.";

// ---------------------------------------------------------------------------
// Synthetic DNS
// ---------------------------------------------------------------------------

const QTYPE_A: u16 = 1;
const QCLASS_IN: u16 = 1;
const RCODE_NOERROR: u16 = 0;
const RCODE_FORMERR: u16 = 1;
const RCODE_NXDOMAIN: u16 = 3;
const RCODE_NOTIMP: u16 = 4;
const RCODE_REFUSED: u16 = 5;

/// Suffixes never sent to an exit: local, private and reverse names.
const LOCAL_SUFFIXES: &[&str] = &[
    "localhost",
    "local",
    "internal",
    "lan",
    "home",
    "test",
    "invalid",
    "onion",
    "arpa",
    "localdomain",
    "corp",
];

fn in_pool(ip: Ipv4Addr) -> bool {
    let (base, len) = FAKE_POOL;
    let mask = u32::MAX << (32 - len);
    (u32::from(ip) & mask) == (u32::from(base) & mask)
}

/// Names and the synthetic addresses handed out for them, bounded. One
/// table per client; addresses are picked at random from the pool, so they
/// say nothing about the order or number of lookups.
pub struct FakeDns {
    by_name: HashMap<String, (Ipv4Addr, u64)>,
    by_ip: HashMap<Ipv4Addr, (String, u64)>,
    order: VecDeque<(Ipv4Addr, u64)>,
    generation: u64,
    capacity: usize,
}

impl Default for FakeDns {
    fn default() -> Self {
        Self::with_capacity(MAX_FAKE_NAMES)
    }
}

impl FakeDns {
    pub fn with_capacity(capacity: usize) -> Self {
        let (_, len) = FAKE_POOL;
        let pool = (1u64 << (32 - len)) as usize;
        Self {
            by_name: HashMap::new(),
            by_ip: HashMap::new(),
            order: VecDeque::new(),
            generation: 0,
            // At most half the pool, so a random pick finds a free address
            // in a couple of tries.
            capacity: capacity.clamp(1, pool / 2),
        }
    }

    /// The name a synthetic address stands for, if it is still held.
    pub fn name_for(&self, ip: Ipv4Addr) -> Option<&str> {
        self.by_ip.get(&ip).map(|(n, _)| n.as_str())
    }

    pub fn len(&self) -> usize {
        self.by_name.len()
    }

    pub fn is_empty(&self) -> bool {
        self.by_name.is_empty()
    }

    /// The synthetic address for `name` (already checked), allocating one.
    fn address_for(&mut self, name: &str) -> Ipv4Addr {
        self.generation += 1;
        let generation = self.generation;
        if let Some((ip, g)) = self.by_name.get_mut(name) {
            // Looked up again: keep the address, move it to the back.
            *g = generation;
            let ip = *ip;
            if let Some(entry) = self.by_ip.get_mut(&ip) {
                entry.1 = generation;
            }
            self.order.push_back((ip, generation));
            self.trim_order();
            return ip;
        }
        while self.by_name.len() >= self.capacity {
            self.evict_oldest();
        }
        let ip = self.next_free();
        self.by_name.insert(name.to_string(), (ip, generation));
        self.by_ip.insert(ip, (name.to_string(), generation));
        self.order.push_back((ip, generation));
        self.trim_order();
        ip
    }

    /// A random free address in the pool (never the network, gateway DNS
    /// or broadcast address). The table is at most half the pool, so this
    /// ends quickly.
    fn next_free(&mut self) -> Ipv4Addr {
        let (base, len) = FAKE_POOL;
        let first = u32::from(base) + 2;
        let last = u32::from(base) + (1u32 << (32 - len)) - 2;
        let mut rng = rand::thread_rng();
        loop {
            let ip = Ipv4Addr::from(rng.gen_range(first..=last));
            if ip != GATEWAY_DNS && !self.by_ip.contains_key(&ip) {
                return ip;
            }
        }
    }

    fn evict_oldest(&mut self) {
        while let Some((ip, generation)) = self.order.pop_front() {
            let current = self.by_ip.get(&ip).map(|(_, g)| *g);
            if current == Some(generation) {
                if let Some((name, _)) = self.by_ip.remove(&ip) {
                    self.by_name.remove(&name);
                }
                return;
            }
        }
    }

    /// Stale queue entries (re-lookups) are dropped lazily; keep the queue
    /// from growing without bound when one name is looked up repeatedly.
    fn trim_order(&mut self) {
        if self.order.len() > self.capacity.saturating_mul(4).max(64) {
            let by_ip = &self.by_ip;
            self.order
                .retain(|(ip, g)| by_ip.get(ip).map(|(_, cur)| cur == g).unwrap_or(false));
        }
    }

    /// Answer one DNS query message. `None`: not a query worth answering
    /// (too short, or a response), dropped.
    pub fn answer(&mut self, query: &[u8]) -> Option<Vec<u8>> {
        let q = match parse_query(query) {
            Ok(q) => q,
            Err(QueryError::Drop) => return None,
            Err(QueryError::Reply {
                id,
                flags_rd,
                rcode,
            }) => return Some(header_only(id, flags_rd, rcode)),
        };
        if q.qclass != QCLASS_IN {
            return Some(respond(&q, RCODE_NOTIMP, None));
        }
        let name = match normalize_name(&q.labels) {
            NameCheck::Ok(name) => name,
            NameCheck::Local => return Some(respond(&q, RCODE_NXDOMAIN, None)),
            NameCheck::Invalid => return Some(respond(&q, RCODE_REFUSED, None)),
        };
        if q.qtype != QTYPE_A {
            // AAAA (IPv6 is blocked), HTTPS/SVCB, MX, TXT, ...: no data, so
            // apps fall back to A. Nothing is looked up anywhere.
            return Some(respond(&q, RCODE_NOERROR, None));
        }
        let ip = self.address_for(&name);
        Some(respond(&q, RCODE_NOERROR, Some(ip)))
    }
}

/// The synthetic DNS tables, one per client tunnel address. A lookup, a
/// synthetic address and an eviction only ever touch the asking client's
/// own table. Only addresses in the tunnel subnet get a table, so the
/// number of tables is bounded by the subnet.
pub struct ClientDns {
    tables: HashMap<Ipv4Addr, FakeDns>,
    per_client: usize,
}

impl Default for ClientDns {
    fn default() -> Self {
        Self::with_per_client_capacity(MAX_FAKE_NAMES_PER_CLIENT)
    }
}

/// Whether `ip` is a tunnel address the OpenVPN server hands out.
pub fn in_vpn_subnet(ip: Ipv4Addr) -> bool {
    let (net, mask) = VPN_SUBNET;
    (u32::from(ip) & u32::from(mask)) == u32::from(net)
}

impl ClientDns {
    pub fn with_per_client_capacity(per_client: usize) -> Self {
        Self {
            tables: HashMap::new(),
            per_client,
        }
    }

    fn client_v4(client: IpAddr) -> Option<Ipv4Addr> {
        match client {
            IpAddr::V4(v4) if in_vpn_subnet(v4) => Some(v4),
            _ => None,
        }
    }

    /// Answer `query` from `client`'s own table. `None` (dropped) for a
    /// source outside the tunnel subnet or a message not worth answering.
    pub fn answer(&mut self, client: IpAddr, query: &[u8]) -> Option<Vec<u8>> {
        let v4 = Self::client_v4(client)?;
        let per_client = self.per_client;
        self.tables
            .entry(v4)
            .or_insert_with(|| FakeDns::with_capacity(per_client))
            .answer(query)
    }

    /// The name `client` looked up for synthetic address `ip`, if held.
    pub fn name_for(&self, client: IpAddr, ip: Ipv4Addr) -> Option<&str> {
        let v4 = Self::client_v4(client)?;
        self.tables.get(&v4)?.name_for(ip)
    }

    /// Names held across all clients.
    pub fn len(&self) -> usize {
        self.tables.values().map(FakeDns::len).sum()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

struct Query<'a> {
    id: u16,
    rd: bool,
    labels: Vec<&'a [u8]>,
    question: &'a [u8],
    qtype: u16,
    qclass: u16,
}

enum QueryError {
    Drop,
    Reply { id: u16, flags_rd: bool, rcode: u16 },
}

fn parse_query(msg: &[u8]) -> Result<Query<'_>, QueryError> {
    if msg.len() < 12 {
        return Err(QueryError::Drop);
    }
    let id = u16::from_be_bytes([msg[0], msg[1]]);
    let flags = u16::from_be_bytes([msg[2], msg[3]]);
    if flags & 0x8000 != 0 {
        return Err(QueryError::Drop);
    }
    let rd = flags & 0x0100 != 0;
    let opcode = (flags >> 11) & 0xF;
    if opcode != 0 {
        return Err(QueryError::Reply {
            id,
            flags_rd: rd,
            rcode: RCODE_NOTIMP,
        });
    }
    let qdcount = u16::from_be_bytes([msg[4], msg[5]]);
    if qdcount != 1 {
        return Err(QueryError::Reply {
            id,
            flags_rd: rd,
            rcode: RCODE_FORMERR,
        });
    }
    let formerr = QueryError::Reply {
        id,
        flags_rd: rd,
        rcode: RCODE_FORMERR,
    };
    let mut pos = 12;
    let mut labels = Vec::new();
    let mut name_len = 0usize;
    loop {
        let Some(&len) = msg.get(pos) else {
            return Err(formerr);
        };
        pos += 1;
        if len == 0 {
            break;
        }
        // Compression pointers have no place in a question.
        if len & 0xC0 != 0 || len > 63 {
            return Err(formerr);
        }
        let end = pos + len as usize;
        let Some(label) = msg.get(pos..end) else {
            return Err(formerr);
        };
        name_len += len as usize + 1;
        if name_len > 255 {
            return Err(formerr);
        }
        labels.push(label);
        pos = end;
    }
    let Some(tail) = msg.get(pos..pos + 4) else {
        return Err(formerr);
    };
    let qtype = u16::from_be_bytes([tail[0], tail[1]]);
    let qclass = u16::from_be_bytes([tail[2], tail[3]]);
    Ok(Query {
        id,
        rd,
        labels,
        question: &msg[12..pos + 4],
        qtype,
        qclass,
    })
}

enum NameCheck {
    Ok(String),
    Local,
    Invalid,
}

fn normalize_name(labels: &[&[u8]]) -> NameCheck {
    if labels.is_empty() {
        return NameCheck::Invalid;
    }
    let mut parts = Vec::with_capacity(labels.len());
    for label in labels {
        let ok = !label.is_empty()
            && label
                .iter()
                .all(|b| b.is_ascii_alphanumeric() || *b == b'-' || *b == b'_');
        if !ok {
            return NameCheck::Invalid;
        }
        parts.push(String::from_utf8_lossy(label).to_ascii_lowercase());
    }
    let tld = parts.last().map(String::as_str).unwrap_or("");
    // Single-label names, numeric "TLDs" (an IP literal asked as a name)
    // and local or reverse suffixes are never sent to an exit.
    if parts.len() < 2
        || !tld.bytes().any(|b| b.is_ascii_alphabetic())
        || LOCAL_SUFFIXES.contains(&tld)
    {
        return NameCheck::Local;
    }
    NameCheck::Ok(parts.join("."))
}

fn header_only(id: u16, rd: bool, rcode: u16) -> Vec<u8> {
    let flags: u16 = 0x8000 | if rd { 0x0100 } else { 0 } | 0x0080 | rcode;
    let mut out = Vec::with_capacity(12);
    out.extend_from_slice(&id.to_be_bytes());
    out.extend_from_slice(&flags.to_be_bytes());
    out.extend_from_slice(&[0, 0, 0, 0, 0, 0, 0, 0]);
    out
}

fn respond(q: &Query<'_>, rcode: u16, answer: Option<Ipv4Addr>) -> Vec<u8> {
    let flags: u16 = 0x8000 | if q.rd { 0x0100 } else { 0 } | 0x0080 | rcode;
    let mut out = Vec::with_capacity(12 + q.question.len() + 16);
    out.extend_from_slice(&q.id.to_be_bytes());
    out.extend_from_slice(&flags.to_be_bytes());
    out.extend_from_slice(&1u16.to_be_bytes());
    out.extend_from_slice(&(answer.is_some() as u16).to_be_bytes());
    out.extend_from_slice(&[0, 0, 0, 0]);
    out.extend_from_slice(q.question);
    if let Some(ip) = answer {
        out.extend_from_slice(&[0xC0, 0x0C]);
        out.extend_from_slice(&QTYPE_A.to_be_bytes());
        out.extend_from_slice(&QCLASS_IN.to_be_bytes());
        out.extend_from_slice(&FAKE_TTL_SECS.to_be_bytes());
        out.extend_from_slice(&4u16.to_be_bytes());
        out.extend_from_slice(&ip.octets());
    }
    out
}

// ---------------------------------------------------------------------------
// Per-flow decisions
// ---------------------------------------------------------------------------

/// Why a flow was not carried.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refusal {
    /// IPv6 is blocked (the profile and server push `block-ipv6`).
    Ipv6,
    /// A private, loopback, link-local, multicast or reserved destination.
    PrivateDestination,
    /// A synthetic address the gateway does not (or no longer) know.
    UnknownSyntheticAddress,
    /// Port 0.
    BadPort,
    /// UDP other than DNS: Scallion circuits carry TCP only.
    UdpNotCarried,
}

impl Refusal {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Ipv6 => "IPv6 is blocked",
            Self::PrivateDestination => "private or reserved destination",
            Self::UnknownSyntheticAddress => "unknown synthetic address (look the name up again)",
            Self::BadPort => "port 0",
            Self::UdpNotCarried => "UDP other than DNS is not carried",
        }
    }
}

/// What to do with a new TCP flow to `dst`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum TcpAction {
    /// DNS over TCP: answered by the gateway.
    Dns,
    /// SOCKS5 CONNECT to this target (a NAME for synthetic addresses).
    Connect(Target),
    Refuse(Refusal),
}

/// What to do with a new UDP flow to `dst`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum UdpAction {
    Dns,
    Drop(Refusal),
}

/// `client` is the flow's source (the client's tunnel address): a
/// synthetic address is looked up in that client's table only.
pub fn decide_tcp(client: IpAddr, dst: SocketAddr, dns: &ClientDns) -> TcpAction {
    let IpAddr::V4(ip) = dst.ip() else {
        return TcpAction::Refuse(Refusal::Ipv6);
    };
    if dst.port() == 0 {
        return TcpAction::Refuse(Refusal::BadPort);
    }
    if dst.port() == 53 {
        return TcpAction::Dns;
    }
    if in_pool(ip) {
        return match dns.name_for(client, ip) {
            Some(name) => TcpAction::Connect(Target {
                host: name.to_string(),
                port: dst.port(),
            }),
            None => TcpAction::Refuse(Refusal::UnknownSyntheticAddress),
        };
    }
    if !public_ip(IpAddr::V4(ip)) {
        return TcpAction::Refuse(Refusal::PrivateDestination);
    }
    TcpAction::Connect(Target {
        host: ip.to_string(),
        port: dst.port(),
    })
}

pub fn decide_udp(dst: SocketAddr) -> UdpAction {
    if dst.is_ipv6() {
        return UdpAction::Drop(Refusal::Ipv6);
    }
    if dst.port() == 53 {
        return UdpAction::Dns;
    }
    UdpAction::Drop(Refusal::UdpNotCarried)
}

// ---------------------------------------------------------------------------
// SOCKS5 connect (the only way out)
// ---------------------------------------------------------------------------

/// The SOCKS password the gateway sends next to a device's tunnel address.
/// It is not a secret and authenticates nothing: the Scallion SOCKS5
/// client hashes username and password together into an isolation key.
pub const ISOLATION_PASSWORD: &str = "scallion-openvpn-device";

/// The most circuits a gateway's own SOCKS5 client holds at once, all
/// devices together. Every circuit of one client starts at the same pinned
/// guard, and a relay lets one previous hop hold
/// [`LinkLimits::max_circuits_per_peer`] circuits, so this must not be
/// larger than that.
pub const GATEWAY_MAX_CIRCUITS: usize = 16;

/// The limits the gateway starts its own Scallion SOCKS5 client with, sized
/// for `max_clients` devices.
///
/// Each device (isolation key) may hold `GATEWAY_MAX_CIRCUITS / max_clients`
/// circuits, at least 1 and at most 4, and the total is that times
/// `max_clients`, at most [`GATEWAY_MAX_CIRCUITS`]. With the default of 8
/// devices that is 2 circuits a device and 16 in total, so no device can
/// take a circuit another device is entitled to. With more than 16 devices
/// the total stays 16 and each device may hold 1: when every circuit is
/// busy a further device's flows are refused until one is idle. A refused
/// flow is closed. It is never put on another device's circuit and never
/// connected directly. The stream limit follows the circuit total.
pub fn gateway_socks_limits(max_clients: u16) -> SocksLimits {
    let defaults = SocksLimits::default();
    let devices = (max_clients as usize).max(1);
    let total_cap = GATEWAY_MAX_CIRCUITS.min(LinkLimits::default().max_circuits_per_peer);
    let per_key = (total_cap / devices).clamp(1, 4);
    let max_circuits = (per_key * devices).min(total_cap);
    SocksLimits {
        max_streams: max_circuits * defaults.streams_per_circuit,
        max_circuits,
        max_circuits_per_key: per_key,
        ..defaults
    }
}

/// SOCKS5 `CONNECT` through the loopback Scallion client. A name is sent as
/// a name (ATYP 3), so the exit resolves it. `isolate`: see
/// [`socks5_handshake`].
pub async fn socks5_connect(
    proxy: SocketAddr,
    target: &Target,
    isolate: Option<&str>,
) -> Result<TcpStream> {
    require_loopback(&proxy)?;
    let mut s = TcpStream::connect(proxy)
        .await
        .with_context(|| format!("reach the Scallion SOCKS5 client at {proxy}"))?;
    socks5_handshake(&mut s, target, isolate).await?;
    Ok(s)
}

/// The client side of a SOCKS5 `CONNECT` on an open stream.
///
/// With `isolate`, only the username/password method (RFC 1929) is offered
/// and `isolate` is sent as the username with [`ISOLATION_PASSWORD`]: the
/// Scallion SOCKS5 client uses the pair as a stream isolation key. A proxy
/// that does not take that method refuses, and so does this function:
/// there is no fallback to the no-auth method, which would share circuits.
/// Without `isolate`, the no-auth method is used.
pub async fn socks5_handshake<S: AsyncRead + AsyncWrite + Unpin>(
    s: &mut S,
    target: &Target,
    isolate: Option<&str>,
) -> Result<()> {
    ensure!(target.port != 0, "port 0");
    let mut method = [0u8; 2];
    match isolate {
        None => {
            s.write_all(&[5, 1, 0]).await?;
            s.read_exact(&mut method).await?;
            ensure!(method == [5, 0], "SOCKS5 proxy refused the no-auth method");
        }
        Some(user) => {
            let (user, pass) = (user.as_bytes(), ISOLATION_PASSWORD.as_bytes());
            ensure!(
                !user.is_empty() && user.len() <= 255,
                "isolation name length"
            );
            s.write_all(&[5, 1, 2]).await?;
            s.read_exact(&mut method).await?;
            ensure!(
                method == [5, 2],
                "the SOCKS5 proxy does not take credentials, so it cannot isolate this device's streams; refused"
            );
            let mut auth = Vec::with_capacity(3 + user.len() + pass.len());
            auth.push(1);
            auth.push(user.len() as u8);
            auth.extend_from_slice(user);
            auth.push(pass.len() as u8);
            auth.extend_from_slice(pass);
            s.write_all(&auth).await?;
            let mut ok = [0u8; 2];
            s.read_exact(&mut ok).await?;
            ensure!(ok == [1, 0], "the SOCKS5 proxy refused the isolation credentials");
        }
    }
    let mut req = vec![5, 1, 0];
    if let Ok(v4) = target.host.parse::<Ipv4Addr>() {
        req.push(1);
        req.extend_from_slice(&v4.octets());
    } else if let Ok(v6) = target.host.parse::<Ipv6Addr>() {
        req.push(4);
        req.extend_from_slice(&v6.octets());
    } else {
        let name = target.host.as_bytes();
        ensure!(!name.is_empty() && name.len() <= 255, "host name length");
        req.push(3);
        req.push(name.len() as u8);
        req.extend_from_slice(name);
    }
    req.extend_from_slice(&target.port.to_be_bytes());
    s.write_all(&req).await?;
    let mut head = [0u8; 4];
    s.read_exact(&mut head).await?;
    ensure!(head[0] == 5, "bad SOCKS5 reply version");
    if head[1] != 0 {
        bail!("SOCKS5 CONNECT refused with reply {}", head[1]);
    }
    let skip = match head[3] {
        1 => 4,
        4 => 16,
        3 => {
            let mut l = [0u8; 1];
            s.read_exact(&mut l).await?;
            l[0] as usize
        }
        other => bail!("bad SOCKS5 reply address type {other}"),
    };
    let mut rest = vec![0u8; skip + 2];
    s.read_exact(&mut rest).await?;
    Ok(())
}

// ---------------------------------------------------------------------------
// The shim
// ---------------------------------------------------------------------------

/// Shut down a write half, polling again until it completes. The userspace
/// stack only sends its FIN from `poll_shutdown` once the connection is
/// established and all data is acknowledged, and does not wake the caller
/// when that happens, so a single `shutdown().await` can wait until the
/// client gives up (seen with close-delimited HTTP/1.0 responses, and with
/// refusals decided before the client's handshake ACK arrived). Re-polling
/// sends the FIN as soon as it can be sent.
async fn shutdown_retrying<W: AsyncWrite + Unpin>(w: &mut W) {
    for _ in 0..400 {
        if tokio::time::timeout(Duration::from_millis(25), w.shutdown())
            .await
            .is_ok()
        {
            return;
        }
    }
}

/// Copy both ways until both sides are done, passing each side's EOF on as
/// a half-close.
async fn relay<A, B>(client: A, upstream: B)
where
    A: AsyncRead + AsyncWrite + Unpin,
    B: AsyncRead + AsyncWrite + Unpin,
{
    let (mut cr, mut cw) = tokio::io::split(client);
    let (mut ur, mut uw) = tokio::io::split(upstream);
    let up = async {
        let _ = tokio::io::copy(&mut cr, &mut uw).await;
        let _ = uw.shutdown().await;
    };
    let down = async {
        let _ = tokio::io::copy(&mut ur, &mut cw).await;
        shutdown_retrying(&mut cw).await;
    };
    tokio::join!(up, down);
}

/// Bounds on what one gateway carries at once.
#[derive(Clone, Debug)]
pub struct ShimLimits {
    pub max_tcp_flows: usize,
    pub max_dns_flows: usize,
    /// TCP flows one client (tunnel address) may hold at once, so one
    /// device cannot take every slot.
    pub max_tcp_flows_per_client: usize,
    /// DNS flows one client may hold at once.
    pub max_dns_flows_per_client: usize,
    /// How long a SOCKS5 CONNECT (circuit build included) may take.
    pub connect_timeout: Duration,
    /// Idle time after which a DNS-over-TCP or DNS UDP flow is closed.
    pub dns_idle: Duration,
}

impl Default for ShimLimits {
    fn default() -> Self {
        Self {
            max_tcp_flows: 512,
            max_dns_flows: 128,
            max_tcp_flows_per_client: 128,
            max_dns_flows_per_client: 16,
            connect_timeout: Duration::from_secs(90),
            dns_idle: Duration::from_secs(30),
        }
    }
}

#[derive(Default)]
struct Counters {
    tcp_opened: AtomicU64,
    tcp_socks_failed: AtomicU64,
    tcp_refused: AtomicU64,
    tcp_over_limit: AtomicU64,
    dns_answered: AtomicU64,
    udp_dropped: AtomicU64,
    ipv6_dropped: AtomicU64,
    other_dropped: AtomicU64,
}

/// Counters for status output. No addresses, no names.
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
pub struct ShimStatus {
    pub socks: String,
    pub tcp_open: usize,
    pub max_tcp_flows: usize,
    pub tcp_opened: u64,
    pub tcp_socks_failed: u64,
    pub tcp_refused: u64,
    pub tcp_over_limit: u64,
    pub dns_answered: u64,
    pub dns_names_held: usize,
    pub udp_dropped: u64,
    pub ipv6_dropped: u64,
    pub other_dropped: u64,
    pub direct_fallback: bool,
}

fn bump(c: &AtomicU64) {
    c.fetch_add(1, Ordering::Relaxed);
}

/// Open flows per client address, capped. A [`ClientPermit`] gives its
/// slot back when dropped.
struct PerClient {
    open: Mutex<HashMap<IpAddr, usize>>,
    max: usize,
}

struct ClientPermit {
    owner: Arc<PerClient>,
    client: IpAddr,
}

impl PerClient {
    fn new(max: usize) -> Arc<Self> {
        Arc::new(Self {
            open: Mutex::new(HashMap::new()),
            max,
        })
    }

    fn try_acquire(self: &Arc<Self>, client: IpAddr) -> Option<ClientPermit> {
        let mut open = self.open.lock().unwrap_or_else(|e| e.into_inner());
        let n = open.entry(client).or_insert(0);
        if *n >= self.max {
            return None;
        }
        *n += 1;
        Some(ClientPermit {
            owner: self.clone(),
            client,
        })
    }
}

impl Drop for ClientPermit {
    fn drop(&mut self) {
        let mut open = self.owner.open.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(n) = open.get_mut(&self.client) {
            *n = n.saturating_sub(1);
            if *n == 0 {
                open.remove(&self.client);
            }
        }
    }
}

/// Hands each flow from the userspace stack to the SOCKS5 client, the
/// synthetic DNS, or nowhere.
pub struct GatewayShim {
    socks: SocketAddr,
    dns: Mutex<ClientDns>,
    tcp_flows: Arc<Semaphore>,
    dns_flows: Arc<Semaphore>,
    tcp_per_client: Arc<PerClient>,
    dns_per_client: Arc<PerClient>,
    limits: ShimLimits,
    counters: Counters,
}

impl GatewayShim {
    /// `socks` must be a loopback address: the only place this shim ever
    /// connects to.
    pub fn new(socks: SocketAddr, limits: ShimLimits) -> Result<Arc<Self>> {
        require_loopback(&socks)
            .context("the gateway only ever connects to a loopback SOCKS5 client")?;
        Ok(Arc::new(Self {
            socks,
            dns: Mutex::new(ClientDns::default()),
            tcp_flows: Arc::new(Semaphore::new(limits.max_tcp_flows)),
            dns_flows: Arc::new(Semaphore::new(limits.max_dns_flows)),
            tcp_per_client: PerClient::new(limits.max_tcp_flows_per_client),
            dns_per_client: PerClient::new(limits.max_dns_flows_per_client),
            limits,
            counters: Counters::default(),
        }))
    }

    pub fn socks_addr(&self) -> SocketAddr {
        self.socks
    }

    pub fn tcp_action(&self, client: IpAddr, dst: SocketAddr) -> TcpAction {
        decide_tcp(
            client,
            dst,
            &self.dns.lock().unwrap_or_else(|e| e.into_inner()),
        )
    }

    fn answer(&self, client: IpAddr, query: &[u8]) -> Option<Vec<u8>> {
        let reply = self
            .dns
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .answer(client, query);
        if reply.is_some() {
            bump(&self.counters.dns_answered);
        }
        reply
    }

    /// Serve one TCP flow the client at `client` (its tunnel address)
    /// opened to `dst`. Returns when it ends. A flow that cannot go through
    /// the SOCKS5 client is closed.
    pub async fn serve_tcp<S: AsyncRead + AsyncWrite + Unpin>(
        &self,
        mut flow: S,
        client: IpAddr,
        dst: SocketAddr,
    ) {
        match self.tcp_action(client, dst) {
            TcpAction::Refuse(why) => {
                if why == Refusal::Ipv6 {
                    bump(&self.counters.ipv6_dropped);
                } else {
                    bump(&self.counters.tcp_refused);
                }
                tracing::debug!(reason = why.as_str(), "scallion openvpn: tcp flow refused");
                shutdown_retrying(&mut flow).await;
            }
            TcpAction::Dns => {
                let Some(_mine) = self.dns_per_client.try_acquire(client) else {
                    bump(&self.counters.other_dropped);
                    shutdown_retrying(&mut flow).await;
                    return;
                };
                let Ok(_permit) = self.dns_flows.clone().try_acquire_owned() else {
                    bump(&self.counters.other_dropped);
                    shutdown_retrying(&mut flow).await;
                    return;
                };
                let _ = self.serve_dns_tcp(&mut flow, client).await;
                shutdown_retrying(&mut flow).await;
            }
            TcpAction::Connect(target) => {
                let Some(_mine) = self.tcp_per_client.try_acquire(client) else {
                    bump(&self.counters.tcp_over_limit);
                    shutdown_retrying(&mut flow).await;
                    return;
                };
                let Ok(_permit) = self.tcp_flows.clone().try_acquire_owned() else {
                    bump(&self.counters.tcp_over_limit);
                    shutdown_retrying(&mut flow).await;
                    return;
                };
                // The device's tunnel address is its isolation key at the
                // SOCKS5 client: this device's streams ride circuits no
                // other device's streams are on.
                let device = client.to_string();
                let connected = tokio::time::timeout(
                    self.limits.connect_timeout,
                    socks5_connect(self.socks, &target, Some(&device)),
                )
                .await;
                let upstream = match connected {
                    Ok(Ok(s)) => s,
                    Ok(Err(e)) => {
                        bump(&self.counters.tcp_socks_failed);
                        tracing::debug!(err = %format!("{e:#}"), "scallion openvpn: no circuit for a flow; closed (no direct fallback)");
                        shutdown_retrying(&mut flow).await;
                        return;
                    }
                    Err(_) => {
                        bump(&self.counters.tcp_socks_failed);
                        shutdown_retrying(&mut flow).await;
                        return;
                    }
                };
                bump(&self.counters.tcp_opened);
                relay(flow, upstream).await;
            }
        }
    }

    async fn serve_dns_tcp<S: AsyncRead + AsyncWrite + Unpin>(
        &self,
        flow: &mut S,
        client: IpAddr,
    ) -> Result<()> {
        loop {
            let mut len = [0u8; 2];
            match tokio::time::timeout(self.limits.dns_idle, flow.read_exact(&mut len)).await {
                Ok(Ok(_)) => {}
                _ => return Ok(()),
            }
            let len = u16::from_be_bytes(len) as usize;
            ensure!(len <= MAX_DNS_MESSAGE, "DNS message too large");
            let mut msg = vec![0u8; len];
            tokio::time::timeout(self.limits.dns_idle, flow.read_exact(&mut msg))
                .await
                .map_err(|_| anyhow!("dns read timeout"))??;
            let Some(reply) = self.answer(client, &msg) else {
                return Ok(());
            };
            let mut out = Vec::with_capacity(reply.len() + 2);
            out.extend_from_slice(&(reply.len() as u16).to_be_bytes());
            out.extend_from_slice(&reply);
            flow.write_all(&out).await?;
            flow.flush().await?;
        }
    }

    /// Serve one UDP flow (each read is one datagram, each write one reply,
    /// as the userspace stack's UDP streams behave). DNS is answered; every
    /// other datagram is dropped.
    pub async fn serve_udp<S: AsyncRead + AsyncWrite + Unpin>(
        &self,
        mut flow: S,
        client: IpAddr,
        dst: SocketAddr,
    ) {
        match decide_udp(dst) {
            UdpAction::Drop(Refusal::Ipv6) => bump(&self.counters.ipv6_dropped),
            UdpAction::Drop(_) => bump(&self.counters.udp_dropped),
            UdpAction::Dns => {
                let Some(_mine) = self.dns_per_client.try_acquire(client) else {
                    bump(&self.counters.other_dropped);
                    return;
                };
                let Ok(_permit) = self.dns_flows.clone().try_acquire_owned() else {
                    bump(&self.counters.other_dropped);
                    return;
                };
                let mut buf = vec![0u8; MAX_DNS_MESSAGE];
                loop {
                    let n = match tokio::time::timeout(self.limits.dns_idle, flow.read(&mut buf))
                        .await
                    {
                        Ok(Ok(n)) if n > 0 => n,
                        _ => break,
                    };
                    if let Some(reply) = self.answer(client, &buf[..n]) {
                        if flow.write_all(&reply).await.is_err() {
                            break;
                        }
                    }
                }
            }
        }
    }

    /// A packet that is neither TCP nor UDP (ICMP and the like): dropped.
    pub fn drop_other(&self, ipv6: bool) {
        if ipv6 {
            bump(&self.counters.ipv6_dropped);
        } else {
            bump(&self.counters.other_dropped);
        }
    }

    pub fn status(&self) -> ShimStatus {
        let c = &self.counters;
        let get = |a: &AtomicU64| a.load(Ordering::Relaxed);
        ShimStatus {
            socks: self.socks.to_string(),
            tcp_open: self.limits.max_tcp_flows - self.tcp_flows.available_permits(),
            max_tcp_flows: self.limits.max_tcp_flows,
            tcp_opened: get(&c.tcp_opened),
            tcp_socks_failed: get(&c.tcp_socks_failed),
            tcp_refused: get(&c.tcp_refused),
            tcp_over_limit: get(&c.tcp_over_limit),
            dns_answered: get(&c.dns_answered),
            dns_names_held: self.dns.lock().map(|d| d.len()).unwrap_or(0),
            udp_dropped: get(&c.udp_dropped),
            ipv6_dropped: get(&c.ipv6_dropped),
            other_dropped: get(&c.other_dropped),
            direct_fallback: false,
        }
    }
}

// ---------------------------------------------------------------------------
// OpenVPN server configuration
// ---------------------------------------------------------------------------

/// The TUN device `openvpn` creates in its namespace. Named explicitly so
/// the namespace's FIB rule (no client-to-client forwarding) matches it.
pub const OPENVPN_TUN: &str = "tun0";

/// The unprivileged user and group `openvpn` switches to after start-up
/// (root mode only: in a rootless user namespace only one uid is mapped,
/// so there is nobody to switch to).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RunAs {
    pub user: String,
    pub group: String,
}

impl RunAs {
    /// `nobody` and the matching group: `nogroup` where it exists (Debian,
    /// Ubuntu), `nobody` elsewhere. `group_exists` asks the system.
    pub fn nobody(group_exists: impl Fn(&str) -> bool) -> Self {
        let group = if group_exists("nogroup") {
            "nogroup"
        } else {
            "nobody"
        };
        Self {
            user: "nobody".into(),
            group: group.into(),
        }
    }
}

fn plain_account_name(name: &str) -> Result<&str> {
    ensure!(
        !name.is_empty()
            && name.len() <= 32
            && name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'),
        "bad user or group name {name:?}"
    );
    Ok(name)
}

/// Input for the server configuration the gateway hands `openvpn`. The
/// paths point into the gateway's openvpn directory, which holds only what
/// `openvpn` needs (never the CA key).
#[derive(Clone, Debug)]
pub struct ServerConfigInput<'a> {
    pub transport: OpenVpnTransport,
    /// The port `openvpn` listens on inside its namespace (on 127.0.0.1);
    /// the gateway relays the public port to it.
    pub inner_port: u16,
    pub max_clients: u16,
    pub ca: &'a Path,
    pub cert: &'a Path,
    pub key: &'a Path,
    /// The `tls-crypt` key: every control packet is authenticated and
    /// encrypted with it, so `openvpn` answers nothing without it.
    pub tls_crypt: &'a Path,
    /// The certificate revocation list (`crl-verify`). `openvpn` reads it
    /// again for each new connection, also after it dropped privileges, so
    /// the file must stay readable by the user it runs as.
    pub crl: &'a Path,
    /// Drop to this user and group after start-up (root mode).
    pub run_as: Option<RunAs>,
    /// OpenVPN's management interface on a Unix socket at this path, so the
    /// gateway's owner can end one device's session (`revoke`). Never a TCP
    /// port. `None`: no management interface at all.
    pub management: Option<&'a Path>,
}

/// Longest management socket path accepted: a Unix socket address holds 108
/// bytes on Linux, with the terminator.
pub const MANAGEMENT_PATH_MAX: usize = 100;

fn quoted_path(p: &Path) -> Result<String> {
    let s = p
        .to_str()
        .ok_or_else(|| anyhow!("non-UTF-8 path {}", p.display()))?;
    ensure!(p.is_absolute(), "path must be absolute: {s}");
    ensure!(
        !s.chars().any(|c| c.is_control() || c == '"' || c == '\\'),
        "path has characters OpenVPN would misread: {s}"
    );
    Ok(format!("\"{s}\""))
}

/// The `openvpn` server configuration. No scripts (`script-security 1`),
/// no password checking, client certificates required and checked against
/// the revocation list (`crl-verify`), `tls-crypt` on the control channel,
/// IPv6 blocked, every client's default route and DNS
/// pushed into the tunnel, privileges dropped after start-up when root.
pub fn openvpn_server_config(input: &ServerConfigInput<'_>) -> Result<String> {
    ensure!(input.inner_port != 0, "inner port must be non-zero");
    ensure!(
        (1..=256).contains(&input.max_clients),
        "max clients must be 1..=256"
    );
    let proto = match input.transport {
        OpenVpnTransport::Udp => "udp",
        OpenVpnTransport::Tcp => "tcp-server",
    };
    let (net, mask) = VPN_SUBNET;
    let exit_notify = match input.transport {
        OpenVpnTransport::Udp => "explicit-exit-notify 1\n",
        OpenVpnTransport::Tcp => "",
    };
    let drop_privileges = match &input.run_as {
        Some(r) => format!(
            "user {}\ngroup {}\n",
            plain_account_name(&r.user)?,
            plain_account_name(&r.group)?
        ),
        None => String::new(),
    };
    // A Unix socket only, and only for the user who started openvpn: root
    // in root mode (openvpn opens the socket before it switches to its
    // unprivileged user), and in rootless mode the operator, who is root
    // inside the gateway's user namespace. OpenVPN checks the connecting
    // process's uid itself, on top of the file's mode.
    let management = match input.management {
        Some(path) => {
            ensure!(
                path.as_os_str().len() <= MANAGEMENT_PATH_MAX,
                "the management socket path is too long for a Unix socket ({} bytes, at most {MANAGEMENT_PATH_MAX}): {}",
                path.as_os_str().len(),
                path.display()
            );
            format!("management {} unix\nmanagement-client-user root\n", quoted_path(path)?)
        }
        None => String::new(),
    };
    Ok(format!(
        "# c0mpute Scallion OpenVPN entry gateway: generated, do not edit.\n\
         # EXPERIMENTAL. Runs inside an isolated network namespace whose only way out\n\
         # is the gateway's userspace stack, which sends TCP to the Scallion SOCKS5\n\
         # client and answers DNS itself. A FIB rule in the namespace drops\n\
         # traffic between clients. No scripts, no passwords.\n\
         mode server\n\
         tls-server\n\
         proto {proto}\n\
         local 127.0.0.1\n\
         port {port}\n\
         dev {OPENVPN_TUN}\n\
         dev-type tun\n\
         topology subnet\n\
         server {net} {mask}\n\
         server-ipv6 {VPN_SUBNET6}\n\
         block-ipv6\n\
         max-clients {max}\n\
         keepalive 10 60\n\
         {exit_notify}\
         ca {ca}\n\
         cert {cert}\n\
         key {key}\n\
         tls-crypt {tls_crypt}\n\
         crl-verify {crl}\n\
         dh none\n\
         tls-version-min 1.2\n\
         data-ciphers AES-256-GCM:CHACHA20-POLY1305:AES-128-GCM\n\
         verify-client-cert require\n\
         remote-cert-tls client\n\
         script-security 1\n\
         ignore-unknown-option disable-dco\n\
         disable-dco\n\
         push \"redirect-gateway def1 ipv6 bypass-dhcp\"\n\
         push \"block-ipv6\"\n\
         push \"dhcp-option DNS {GATEWAY_DNS}\"\n\
         push \"block-outside-dns\"\n\
         persist-key\n\
         persist-tun\n\
         {management}\
         {drop_privileges}\
         verb 3\n",
        port = input.inner_port,
        max = input.max_clients,
        ca = quoted_path(input.ca)?,
        cert = quoted_path(input.cert)?,
        key = quoted_path(input.key)?,
        tls_crypt = quoted_path(input.tls_crypt)?,
        crl = quoted_path(input.crl)?,
    ))
}

#[cfg(test)]
mod management_tests {
    use super::*;

    fn config(management: Option<&Path>, run_as: Option<RunAs>) -> Result<String> {
        let p = Path::new("/gw/x");
        openvpn_server_config(&ServerConfigInput {
            transport: OpenVpnTransport::Udp,
            inner_port: 1194,
            max_clients: 8,
            ca: p,
            cert: p,
            key: p,
            tls_crypt: p,
            crl: p,
            management,
            run_as,
        })
    }

    #[test]
    fn the_management_interface_is_a_unix_socket_for_the_owner_and_never_a_port() {
        let off = config(None, None).unwrap();
        assert!(!off.contains("management"), "no management interface unless asked for");
        let sock = Path::new("/home/op/.local/share/c0mpute/scallion-openvpn/openvpn-mgmt.sock");
        for run_as in [None, Some(RunAs::nobody(|g| g == "nogroup"))] {
            let on = config(Some(sock), run_as).unwrap();
            assert!(on.contains(&format!("management \"{}\" unix\n", sock.display())));
            assert!(on.contains("management-client-user root\n"));
            let lines: Vec<&str> = on.lines().filter(|l| l.starts_with("management")).collect();
            assert_eq!(lines.len(), 2, "{lines:?}");
            // No address-and-port form, no password file, no hold.
            assert!(!on.contains("management-hold") && !on.contains("management-client-auth"));
            assert!(!on.contains("127.0.0.1 7505") && !on.contains("management localhost"));
        }
    }

    #[test]
    fn a_management_path_openvpn_could_not_bind_or_would_misread_is_refused() {
        let long = format!("/{}", "a".repeat(MANAGEMENT_PATH_MAX));
        assert!(config(Some(Path::new(&long)), None).is_err(), "too long for a Unix socket");
        assert!(config(Some(Path::new("relative/mgmt.sock")), None).is_err());
        assert!(config(Some(Path::new("/gw/a\"b.sock")), None).is_err());
        assert!(config(Some(Path::new("/gw/a\nmanagement 0.0.0.0 7505")), None).is_err());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::pin::Pin;
    use std::task::{Context as TaskContext, Poll};
    use tokio::net::TcpListener;
    use tokio::sync::mpsc;

    fn query(name: &str, qtype: u16) -> Vec<u8> {
        let mut q = vec![0x12, 0x34, 0x01, 0x00, 0, 1, 0, 0, 0, 0, 0, 0];
        for label in name.split('.') {
            q.push(label.len() as u8);
            q.extend_from_slice(label.as_bytes());
        }
        q.push(0);
        q.extend_from_slice(&qtype.to_be_bytes());
        q.extend_from_slice(&1u16.to_be_bytes());
        q
    }

    /// Two clients' tunnel addresses.
    const A: IpAddr = IpAddr::V4(Ipv4Addr::new(10, 89, 0, 2));
    const B: IpAddr = IpAddr::V4(Ipv4Addr::new(10, 89, 0, 3));

    fn rcode(reply: &[u8]) -> u16 {
        u16::from_be_bytes([reply[2], reply[3]]) & 0xF
    }

    fn answer_ip(reply: &[u8]) -> Option<Ipv4Addr> {
        let an = u16::from_be_bytes([reply[6], reply[7]]);
        (an == 1).then(|| {
            let n = reply.len();
            Ipv4Addr::new(reply[n - 4], reply[n - 3], reply[n - 2], reply[n - 1])
        })
    }

    #[test]
    fn a_names_get_stable_synthetic_addresses_from_the_pool() {
        let mut dns = FakeDns::default();
        let r = dns.answer(&query("Example.COM", QTYPE_A)).unwrap();
        assert_eq!(&r[..2], &[0x12, 0x34], "id echoed");
        assert_eq!(rcode(&r), RCODE_NOERROR);
        assert_ne!(u16::from_be_bytes([r[2], r[3]]) & 0x8000, 0, "a response");
        let ip = answer_ip(&r).unwrap();
        assert!(in_pool(ip) && ip != GATEWAY_DNS);
        assert_eq!(dns.name_for(ip), Some("example.com"));
        let again = answer_ip(&dns.answer(&query("example.com", QTYPE_A)).unwrap()).unwrap();
        assert_eq!(ip, again);
        let other = answer_ip(&dns.answer(&query("example.org", QTYPE_A)).unwrap()).unwrap();
        assert_ne!(ip, other);
    }

    #[test]
    fn other_types_local_names_and_junk_get_no_address() {
        let mut dns = FakeDns::default();
        for qtype in [28u16, 65, 64, 15, 16] {
            let r = dns.answer(&query("example.com", qtype)).unwrap();
            assert_eq!(rcode(&r), RCODE_NOERROR);
            assert_eq!(answer_ip(&r), None, "type {qtype}");
        }
        for name in [
            "localhost",
            "printer",
            "nas.local",
            "x.internal",
            "1.0.168.192.in-addr.arpa",
            "abc.onion",
            "10.0.0.1",
        ] {
            let r = dns.answer(&query(name, QTYPE_A)).unwrap();
            assert_eq!(rcode(&r), RCODE_NXDOMAIN, "{name}");
            assert_eq!(answer_ip(&r), None);
        }
        assert!(dns.is_empty(), "nothing allocated for refused names");
        assert!(dns.answer(&[1, 2, 3]).is_none(), "short junk dropped");
        let mut response = query("example.com", 1);
        response[2] |= 0x80;
        assert!(dns.answer(&response).is_none(), "responses dropped");
        let mut two = query("example.com", 1);
        two[5] = 2;
        assert_eq!(rcode(&dns.answer(&two).unwrap()), RCODE_FORMERR);
        let mut compressed = query("example.com", 1);
        compressed[12] = 0xC0;
        assert_eq!(rcode(&dns.answer(&compressed).unwrap()), RCODE_FORMERR);
        let mut notify = query("example.com", 1);
        notify[2] = 0x20;
        assert_eq!(rcode(&dns.answer(&notify).unwrap()), RCODE_NOTIMP);
        let r = dns.answer(&query("bad!name.com", 1)).unwrap();
        assert_eq!(rcode(&r), RCODE_REFUSED);
    }

    #[test]
    fn the_name_table_is_bounded_and_forgets_the_oldest() {
        let mut dns = FakeDns::with_capacity(3);
        let a = answer_ip(&dns.answer(&query("a.example.com", 1)).unwrap()).unwrap();
        let _b = dns.answer(&query("b.example.com", 1)).unwrap();
        let _c = dns.answer(&query("c.example.com", 1)).unwrap();
        // a is refreshed, so b is the oldest when d arrives.
        dns.answer(&query("a.example.com", 1)).unwrap();
        dns.answer(&query("d.example.com", 1)).unwrap();
        assert_eq!(dns.len(), 3);
        assert_eq!(dns.name_for(a), Some("a.example.com"));
        assert!(!dns.by_name.contains_key("b.example.com"));
    }

    #[test]
    fn synthetic_addresses_are_random_not_sequential() {
        let mut dns = FakeDns::default();
        let ips: Vec<u32> = (0..64)
            .map(|i| {
                let name = format!("n{i}.example.com");
                u32::from(answer_ip(&dns.answer(&query(&name, 1)).unwrap()).unwrap())
            })
            .collect();
        let mut sorted = ips.clone();
        sorted.sort_unstable();
        sorted.dedup();
        assert_eq!(sorted.len(), 64, "distinct");
        for ip in &ips {
            let ip = Ipv4Addr::from(*ip);
            assert!(in_pool(ip) && ip != GATEWAY_DNS && ip != FAKE_POOL.0);
        }
        let consecutive = ips.windows(2).filter(|w| w[1] == w[0] + 1).count();
        assert!(consecutive < 8, "not handed out in order ({consecutive})");
    }

    #[test]
    fn clients_cannot_see_use_or_evict_each_others_names() {
        let mut dns = ClientDns::with_per_client_capacity(2);
        let b_ip = answer_ip(&dns.answer(B, &query("bank.example.com", 1)).unwrap()).unwrap();
        assert_eq!(dns.name_for(B, b_ip), Some("bank.example.com"));
        // A cannot resolve B's synthetic address, so a flow from A to it is
        // refused instead of reaching B's destination.
        assert_eq!(dns.name_for(A, b_ip), None);
        assert_eq!(
            decide_tcp(A, SocketAddr::new(b_ip.into(), 443), &dns),
            TcpAction::Refuse(Refusal::UnknownSyntheticAddress)
        );
        assert_eq!(
            decide_tcp(B, SocketAddr::new(b_ip.into(), 443), &dns),
            TcpAction::Connect(Target {
                host: "bank.example.com".into(),
                port: 443
            })
        );
        // A fills and churns its own table well past capacity: B's name stays.
        for i in 0..50 {
            dns.answer(A, &query(&format!("x{i}.example.org"), 1))
                .unwrap();
        }
        assert_eq!(dns.name_for(B, b_ip), Some("bank.example.com"));
        assert_eq!(dns.len(), 3, "A holds 2, B holds 1");
        // A source outside the tunnel subnet gets nothing.
        let outside: IpAddr = "192.0.2.9".parse().unwrap();
        assert!(dns.answer(outside, &query("example.com", 1)).is_none());
        assert_eq!(dns.name_for(outside, b_ip), None);
    }

    #[test]
    fn tcp_decisions_never_go_around_the_circuit() {
        let mut dns = ClientDns::default();
        let ip = answer_ip(&dns.answer(A, &query("example.com", 1)).unwrap()).unwrap();
        let a = |s: &str| s.parse::<SocketAddr>().unwrap();
        assert_eq!(
            decide_tcp(A, SocketAddr::new(ip.into(), 443), &dns),
            TcpAction::Connect(Target {
                host: "example.com".into(),
                port: 443
            }),
            "synthetic address goes out by NAME, resolved at the exit"
        );
        assert_eq!(
            decide_tcp(A, a("198.18.200.7:443"), &dns),
            TcpAction::Refuse(Refusal::UnknownSyntheticAddress)
        );
        assert_eq!(
            decide_tcp(A, a("93.184.216.34:80"), &dns),
            TcpAction::Connect(Target {
                host: "93.184.216.34".into(),
                port: 80
            })
        );
        for private in [
            "10.0.0.1:80",
            "127.0.0.1:22",
            "192.168.1.1:80",
            "169.254.169.254:80",
            "100.64.0.1:80",
            "10.89.0.1:22",
        ] {
            assert_eq!(
                decide_tcp(A, a(private), &dns),
                TcpAction::Refuse(Refusal::PrivateDestination),
                "{private}"
            );
        }
        assert_eq!(
            decide_tcp(A, a("[2606:4700::1111]:443"), &dns),
            TcpAction::Refuse(Refusal::Ipv6)
        );
        assert_eq!(decide_tcp(A, a("8.8.8.8:53"), &dns), TcpAction::Dns);
        assert_eq!(
            decide_tcp(A, a("8.8.8.8:0"), &dns),
            TcpAction::Refuse(Refusal::BadPort)
        );
    }

    #[test]
    fn udp_other_than_dns_is_refused() {
        let a = |s: &str| s.parse::<SocketAddr>().unwrap();
        assert_eq!(decide_udp(a("198.18.0.1:53")), UdpAction::Dns);
        assert_eq!(decide_udp(a("1.1.1.1:53")), UdpAction::Dns);
        for other in ["142.250.0.1:443", "1.2.3.4:123", "8.8.8.8:3478"] {
            assert_eq!(
                decide_udp(a(other)),
                UdpAction::Drop(Refusal::UdpNotCarried),
                "{other}"
            );
        }
        assert_eq!(
            decide_udp(a("[2001:4860::8888]:53")),
            UdpAction::Drop(Refusal::Ipv6)
        );
    }

    #[test]
    fn the_shim_only_connects_to_loopback() {
        assert!(GatewayShim::new("127.0.0.1:9150".parse().unwrap(), ShimLimits::default()).is_ok());
        assert!(GatewayShim::new("[::1]:9150".parse().unwrap(), ShimLimits::default()).is_ok());
        for bad in ["93.184.216.34:1080", "10.0.0.5:9150", "0.0.0.0:9150"] {
            assert!(
                GatewayShim::new(bad.parse().unwrap(), ShimLimits::default()).is_err(),
                "{bad}"
            );
        }
    }

    /// The mock proxy's side of the greeting the gateway sends: only the
    /// username/password method, then the device's tunnel address as the
    /// username. Returns that username.
    async fn accept_isolation<S: AsyncRead + AsyncWrite + Unpin>(s: &mut S) -> String {
        let mut g = [0u8; 3];
        s.read_exact(&mut g).await.unwrap();
        assert_eq!(g, [5, 1, 2], "the gateway offers only username/password");
        s.write_all(&[5, 2]).await.unwrap();
        let mut h = [0u8; 2];
        s.read_exact(&mut h).await.unwrap();
        assert_eq!(h[0], 1);
        let mut user = vec![0u8; h[1] as usize];
        s.read_exact(&mut user).await.unwrap();
        let mut l = [0u8; 1];
        s.read_exact(&mut l).await.unwrap();
        let mut pass = vec![0u8; l[0] as usize];
        s.read_exact(&mut pass).await.unwrap();
        assert_eq!(pass, ISOLATION_PASSWORD.as_bytes());
        s.write_all(&[1, 0]).await.unwrap();
        String::from_utf8(user).unwrap()
    }

    /// The SOCKS usernames the mock proxy was given, in order.
    type Users = Arc<Mutex<Vec<String>>>;

    /// A mock SOCKS5 server on loopback: records each request and answers
    /// with `reply`, then echoes if it granted the connection.
    async fn mock_socks(reply: u8) -> (SocketAddr, mpsc::UnboundedReceiver<(u8, Vec<u8>, u16)>) {
        let (addr, rx, _users) = mock_socks_users(reply).await;
        (addr, rx)
    }

    async fn mock_socks_users(
        reply: u8,
    ) -> (
        SocketAddr,
        mpsc::UnboundedReceiver<(u8, Vec<u8>, u16)>,
        Users,
    ) {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = l.local_addr().unwrap();
        let (tx, rx) = mpsc::unbounded_channel();
        let users: Users = Default::default();
        let seen_users = users.clone();
        tokio::spawn(async move {
            while let Ok((mut s, _)) = l.accept().await {
                let tx = tx.clone();
                let users = seen_users.clone();
                tokio::spawn(async move {
                    let user = accept_isolation(&mut s).await;
                    users.lock().unwrap().push(user);
                    let mut h = [0u8; 4];
                    s.read_exact(&mut h).await.unwrap();
                    let host = match h[3] {
                        1 => {
                            let mut b = [0u8; 4];
                            s.read_exact(&mut b).await.unwrap();
                            b.to_vec()
                        }
                        3 => {
                            let mut l = [0u8; 1];
                            s.read_exact(&mut l).await.unwrap();
                            let mut b = vec![0u8; l[0] as usize];
                            s.read_exact(&mut b).await.unwrap();
                            b
                        }
                        _ => panic!("atyp"),
                    };
                    let mut p = [0u8; 2];
                    s.read_exact(&mut p).await.unwrap();
                    tx.send((h[3], host, u16::from_be_bytes(p))).unwrap();
                    s.write_all(&[5, reply, 0, 1, 0, 0, 0, 0, 0, 0])
                        .await
                        .unwrap();
                    if reply == 0 {
                        let (mut r, mut w) = s.split();
                        let _ = tokio::io::copy(&mut r, &mut w).await;
                    }
                });
            }
        });
        (addr, rx, users)
    }

    #[tokio::test]
    async fn each_device_presents_its_tunnel_address_as_the_socks_username() {
        let (socks, mut seen, users) = mock_socks_users(0).await;
        let shim = GatewayShim::new(socks, ShimLimits::default()).unwrap();
        for device in [A, B, A] {
            let (mut app, flow) = tokio::io::duplex(4096);
            let s2 = shim.clone();
            let task = tokio::spawn(async move {
                s2.serve_tcp(flow, device, "93.184.216.34:80".parse().unwrap())
                    .await
            });
            app.write_all(b"x").await.unwrap();
            let mut one = [0u8; 1];
            app.read_exact(&mut one).await.unwrap();
            drop(app);
            task.await.unwrap();
            seen.recv().await.unwrap();
        }
        assert_eq!(
            *users.lock().unwrap(),
            ["10.89.0.2", "10.89.0.3", "10.89.0.2"],
            "one isolation key per device, stable for that device"
        );
    }

    #[tokio::test]
    async fn a_proxy_that_cannot_isolate_is_refused_not_shared() {
        // A SOCKS5 proxy that only takes the no-auth method (an older
        // Scallion client given with --socks, say) answers "no acceptable
        // method". The flow is closed: no retry without credentials.
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let socks = l.local_addr().unwrap();
        let accepted = Arc::new(AtomicU64::new(0));
        let count = accepted.clone();
        tokio::spawn(async move {
            while let Ok((mut s, _)) = l.accept().await {
                count.fetch_add(1, Ordering::SeqCst);
                let mut g = [0u8; 3];
                s.read_exact(&mut g).await.unwrap();
                assert_eq!(g, [5, 1, 2]);
                s.write_all(&[5, 0xFF]).await.unwrap();
            }
        });
        let shim = GatewayShim::new(socks, ShimLimits::default()).unwrap();
        let (mut app, flow) = tokio::io::duplex(4096);
        shim.serve_tcp(flow, A, "93.184.216.34:443".parse().unwrap())
            .await;
        let mut buf = [0u8; 1];
        assert_eq!(app.read(&mut buf).await.unwrap(), 0, "flow closed");
        assert_eq!(shim.status().tcp_socks_failed, 1);
        assert_eq!(accepted.load(Ordering::SeqCst), 1, "one attempt, no second try");
        // A proxy that answers no-auth to a credentials-only greeting is
        // refused the same way.
        let (mut ours, mut theirs) = tokio::io::duplex(256);
        let proxy = tokio::spawn(async move {
            let mut g = [0u8; 3];
            theirs.read_exact(&mut g).await.unwrap();
            theirs.write_all(&[5, 0]).await.unwrap();
            let mut rest = Vec::new();
            let _ = theirs.read_to_end(&mut rest).await;
            rest
        });
        let target = Target {
            host: "example.com".into(),
            port: 443,
        };
        let err = socks5_handshake(&mut ours, &target, Some("10.89.0.2"))
            .await
            .unwrap_err()
            .to_string();
        assert!(err.contains("cannot isolate"), "{err}");
        drop(ours);
        assert!(
            proxy.await.unwrap().is_empty(),
            "no credentials and no request were sent after the refusal"
        );
    }

    #[test]
    fn gateway_circuit_limits_give_each_device_its_own_share() {
        let per_peer = LinkLimits::default().max_circuits_per_peer;
        assert!(GATEWAY_MAX_CIRCUITS <= per_peer, "one guard carries them all");
        let per_circuit = LinkLimits::default().max_streams_per_circuit;
        for (clients, per_key, total) in [
            (1u16, 4usize, 4usize),
            (2, 4, 8),
            (4, 4, 16),
            (8, 2, 16),
            (16, 1, 16),
            (64, 1, 16),
            (256, 1, 16),
        ] {
            let l = gateway_socks_limits(clients);
            assert_eq!(
                (l.max_circuits_per_key, l.max_circuits),
                (per_key, total),
                "{clients} devices"
            );
            assert!(l.max_circuits <= per_peer);
            assert_eq!(l.max_streams, total * per_circuit);
            assert!(l.streams_per_circuit <= per_circuit);
            if clients as usize <= GATEWAY_MAX_CIRCUITS {
                assert!(
                    l.max_circuits >= clients as usize * l.max_circuits_per_key,
                    "every device can hold its full share at once"
                );
            }
        }
        // The default device limit: 2 circuits each, none taken from another.
        let d = gateway_socks_limits(8);
        assert_eq!((d.max_circuits_per_key, d.max_circuits), (2, 16));
    }

    #[tokio::test]
    async fn a_dns_answer_then_tcp_goes_through_socks_by_name() {
        let (socks, mut seen) = mock_socks(0).await;
        let shim = GatewayShim::new(socks, ShimLimits::default()).unwrap();
        let reply = shim.answer(A, &query("example.com", 1)).unwrap();
        let ip = answer_ip(&reply).unwrap();
        let (mut app, flow) = tokio::io::duplex(4096);
        let s2 = shim.clone();
        let task =
            tokio::spawn(async move { s2.serve_tcp(flow, A, SocketAddr::new(ip.into(), 443)).await });
        app.write_all(b"ping").await.unwrap();
        let mut back = [0u8; 4];
        app.read_exact(&mut back).await.unwrap();
        assert_eq!(&back, b"ping");
        let (atyp, host, port) = seen.recv().await.unwrap();
        assert_eq!(atyp, 3, "sent as a domain name: the exit resolves it");
        assert_eq!(host, b"example.com");
        assert_eq!(port, 443);
        drop(app);
        task.await.unwrap();
        let st = shim.status();
        assert_eq!(st.tcp_opened, 1);
        assert!(!st.direct_fallback);
    }

    /// A client-side stream whose first `poll_shutdown` stays pending
    /// without waking anyone, like the userspace stack's TCP streams while
    /// data is unacknowledged.
    struct LazyShutdown {
        inner: tokio::io::DuplexStream,
        polled: bool,
    }

    impl AsyncRead for LazyShutdown {
        fn poll_read(
            mut self: Pin<&mut Self>,
            cx: &mut TaskContext<'_>,
            buf: &mut tokio::io::ReadBuf<'_>,
        ) -> Poll<std::io::Result<()>> {
            Pin::new(&mut self.inner).poll_read(cx, buf)
        }
    }

    impl AsyncWrite for LazyShutdown {
        fn poll_write(
            mut self: Pin<&mut Self>,
            cx: &mut TaskContext<'_>,
            buf: &[u8],
        ) -> Poll<std::io::Result<usize>> {
            Pin::new(&mut self.inner).poll_write(cx, buf)
        }
        fn poll_flush(
            mut self: Pin<&mut Self>,
            cx: &mut TaskContext<'_>,
        ) -> Poll<std::io::Result<()>> {
            Pin::new(&mut self.inner).poll_flush(cx)
        }
        fn poll_shutdown(
            mut self: Pin<&mut Self>,
            cx: &mut TaskContext<'_>,
        ) -> Poll<std::io::Result<()>> {
            if !self.polled {
                self.polled = true;
                return Poll::Pending;
            }
            Pin::new(&mut self.inner).poll_shutdown(cx)
        }
    }

    #[tokio::test]
    async fn an_upstream_close_reaches_the_client_as_eof() {
        // Upstream answers and closes (an HTTP/1.0 close-delimited reply);
        // the client must see EOF without closing its own side first.
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let socks = l.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut s, _) = l.accept().await.unwrap();
            assert_eq!(accept_isolation(&mut s).await, "10.89.0.2");
            let mut req = [0u8; 10];
            s.read_exact(&mut req).await.unwrap();
            s.write_all(&[5, 0, 0, 1, 0, 0, 0, 0, 0, 0]).await.unwrap();
            let mut get = [0u8; 4];
            s.read_exact(&mut get).await.unwrap();
            s.write_all(b"reply").await.unwrap();
        });
        let shim = GatewayShim::new(socks, ShimLimits::default()).unwrap();
        let (mut app, flow) = tokio::io::duplex(4096);
        let flow = LazyShutdown {
            inner: flow,
            polled: false,
        };
        let s2 = shim.clone();
        tokio::spawn(async move {
            s2.serve_tcp(flow, A, "93.184.216.34:80".parse().unwrap())
                .await
        });
        app.write_all(b"GET ").await.unwrap();
        let mut got = Vec::new();
        tokio::time::timeout(Duration::from_secs(2), app.read_to_end(&mut got))
            .await
            .expect("EOF arrives")
            .unwrap();
        assert_eq!(got, b"reply");
    }

    #[tokio::test]
    async fn a_refused_circuit_closes_the_flow_with_no_direct_fallback() {
        // The "destination" listens on loopback; it must never be reached.
        let target = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let (socks, mut seen) = mock_socks(3).await; // network unreachable: no path
        let shim = GatewayShim::new(socks, ShimLimits::default()).unwrap();
        let (mut app, flow) = tokio::io::duplex(4096);
        shim.serve_tcp(flow, A, "93.184.216.34:443".parse().unwrap())
            .await;
        let mut buf = [0u8; 1];
        assert_eq!(app.read(&mut buf).await.unwrap(), 0, "flow closed");
        assert_eq!(seen.recv().await.unwrap().1, vec![93, 184, 216, 34]);
        assert!(
            seen.try_recv().is_err(),
            "exactly one attempt, through SOCKS only"
        );
        assert_eq!(shim.status().tcp_socks_failed, 1);
        // A private destination is refused before anything is contacted.
        let local = target.local_addr().unwrap();
        let (mut app, flow) = tokio::io::duplex(4096);
        shim.serve_tcp(flow, A, local).await;
        assert_eq!(app.read(&mut buf).await.unwrap(), 0);
        assert!(
            tokio::time::timeout(Duration::from_millis(100), target.accept())
                .await
                .is_err(),
            "never connected directly"
        );
        assert!(seen.try_recv().is_err(), "not even through SOCKS");
        assert_eq!(shim.status().tcp_refused, 1);
    }

    #[tokio::test]
    async fn with_no_socks_client_running_flows_fail_closed() {
        // A loopback port with nothing listening.
        let free = TcpListener::bind("127.0.0.1:0")
            .await
            .unwrap()
            .local_addr()
            .unwrap();
        let shim = GatewayShim::new(free, ShimLimits::default()).unwrap();
        let (mut app, flow) = tokio::io::duplex(4096);
        shim.serve_tcp(flow, A, "93.184.216.34:443".parse().unwrap())
            .await;
        let mut buf = [0u8; 1];
        assert_eq!(app.read(&mut buf).await.unwrap(), 0);
        assert_eq!(shim.status().tcp_socks_failed, 1);
    }

    /// A datagram stream like the userspace stack's UDP flows.
    struct Datagrams {
        rx: mpsc::UnboundedReceiver<Vec<u8>>,
        tx: mpsc::UnboundedSender<Vec<u8>>,
    }

    impl AsyncRead for Datagrams {
        fn poll_read(
            mut self: Pin<&mut Self>,
            cx: &mut TaskContext<'_>,
            buf: &mut tokio::io::ReadBuf<'_>,
        ) -> Poll<std::io::Result<()>> {
            match self.rx.poll_recv(cx) {
                Poll::Ready(Some(d)) => {
                    buf.put_slice(&d);
                    Poll::Ready(Ok(()))
                }
                Poll::Ready(None) => Poll::Ready(Ok(())),
                Poll::Pending => Poll::Pending,
            }
        }
    }

    impl AsyncWrite for Datagrams {
        fn poll_write(
            self: Pin<&mut Self>,
            _: &mut TaskContext<'_>,
            buf: &[u8],
        ) -> Poll<std::io::Result<usize>> {
            let _ = self.tx.send(buf.to_vec());
            Poll::Ready(Ok(buf.len()))
        }
        fn poll_flush(self: Pin<&mut Self>, _: &mut TaskContext<'_>) -> Poll<std::io::Result<()>> {
            Poll::Ready(Ok(()))
        }
        fn poll_shutdown(
            self: Pin<&mut Self>,
            _: &mut TaskContext<'_>,
        ) -> Poll<std::io::Result<()>> {
            Poll::Ready(Ok(()))
        }
    }

    fn datagrams() -> (
        mpsc::UnboundedSender<Vec<u8>>,
        mpsc::UnboundedReceiver<Vec<u8>>,
        Datagrams,
    ) {
        let (in_tx, in_rx) = mpsc::unbounded_channel();
        let (out_tx, out_rx) = mpsc::unbounded_channel();
        (
            in_tx,
            out_rx,
            Datagrams {
                rx: in_rx,
                tx: out_tx,
            },
        )
    }

    #[tokio::test]
    async fn udp_dns_is_answered_by_the_gateway_and_other_udp_dropped() {
        let (socks, mut seen) = mock_socks(0).await;
        let shim = GatewayShim::new(socks, ShimLimits::default()).unwrap();
        // DNS to the pushed resolver and to a resolver the app hardcoded:
        // both answered here, neither forwarded anywhere.
        for dst in ["198.18.0.1:53", "8.8.8.8:53"] {
            let (send, mut replies, flow) = datagrams();
            send.send(query("example.net", 1)).unwrap();
            drop(send);
            shim.serve_udp(flow, A, dst.parse().unwrap()).await;
            let reply = replies.recv().await.unwrap();
            assert!(in_pool(answer_ip(&reply).unwrap()));
        }
        // QUIC: dropped, nothing answered, nothing sent anywhere.
        let (send, mut replies, flow) = datagrams();
        send.send(vec![0xC0; 1200]).unwrap();
        drop(send);
        shim.serve_udp(flow, A, "142.250.0.1:443".parse().unwrap())
            .await;
        assert!(replies.try_recv().is_err());
        assert!(
            seen.try_recv().is_err(),
            "UDP never reaches the SOCKS5 client"
        );
        let st = shim.status();
        assert_eq!(st.dns_answered, 2);
        assert_eq!(st.udp_dropped, 1);
    }

    #[tokio::test]
    async fn dns_over_tcp_is_answered_locally() {
        let (socks, mut seen) = mock_socks(0).await;
        let shim = GatewayShim::new(socks, ShimLimits::default()).unwrap();
        let (mut app, flow) = tokio::io::duplex(4096);
        let s2 = shim.clone();
        let task =
            tokio::spawn(async move { s2.serve_tcp(flow, A, "1.1.1.1:53".parse().unwrap()).await });
        let q = query("example.com", 1);
        app.write_all(&(q.len() as u16).to_be_bytes())
            .await
            .unwrap();
        app.write_all(&q).await.unwrap();
        let mut len = [0u8; 2];
        app.read_exact(&mut len).await.unwrap();
        let mut reply = vec![0u8; u16::from_be_bytes(len) as usize];
        app.read_exact(&mut reply).await.unwrap();
        assert!(in_pool(answer_ip(&reply).unwrap()));
        drop(app);
        task.await.unwrap();
        assert!(
            seen.try_recv().is_err(),
            "DNS never goes to a resolver through the circuit or elsewhere"
        );
    }

    #[tokio::test]
    async fn one_client_cannot_take_every_flow_slot() {
        let (socks, _seen) = mock_socks(0).await;
        let limits = ShimLimits {
            max_tcp_flows_per_client: 1,
            max_dns_flows_per_client: 1,
            ..ShimLimits::default()
        };
        let shim = GatewayShim::new(socks, limits).unwrap();
        // A holds one relayed flow open.
        let (mut app_a, flow) = tokio::io::duplex(4096);
        let s2 = shim.clone();
        let held = tokio::spawn(async move {
            s2.serve_tcp(flow, A, "93.184.216.34:80".parse().unwrap())
                .await
        });
        let mut one = [0u8; 1];
        app_a.write_all(b"x").await.unwrap();
        app_a.read_exact(&mut one).await.unwrap();
        // A's second flow is refused; B still gets through.
        let (mut app_a2, flow) = tokio::io::duplex(4096);
        shim.serve_tcp(flow, A, "93.184.216.34:81".parse().unwrap())
            .await;
        let mut buf = [0u8; 1];
        assert_eq!(app_a2.read(&mut buf).await.unwrap(), 0, "closed");
        assert_eq!(shim.status().tcp_over_limit, 1);
        let (mut app_b, flow) = tokio::io::duplex(4096);
        let s3 = shim.clone();
        let b_task = tokio::spawn(async move {
            s3.serve_tcp(flow, B, "93.184.216.34:80".parse().unwrap())
                .await
        });
        app_b.write_all(b"y").await.unwrap();
        app_b.read_exact(&mut one).await.unwrap();
        assert_eq!(&one, b"y");
        // When A's flow ends its slot comes back.
        drop(app_a);
        held.await.unwrap();
        let (mut app_a3, flow) = tokio::io::duplex(4096);
        let s4 = shim.clone();
        let a3 = tokio::spawn(async move {
            s4.serve_tcp(flow, A, "93.184.216.34:80".parse().unwrap())
                .await
        });
        app_a3.write_all(b"z").await.unwrap();
        app_a3.read_exact(&mut one).await.unwrap();
        assert_eq!(&one, b"z");
        assert_eq!(shim.status().tcp_over_limit, 1);
        drop(app_b);
        drop(app_a3);
        b_task.await.unwrap();
        a3.await.unwrap();
        // DNS per client: A holds one DNS flow; a second from A is dropped.
        let (send, _replies, flow) = datagrams();
        let s5 = shim.clone();
        let dns_held = tokio::spawn(async move {
            s5.serve_udp(flow, A, "198.18.0.1:53".parse().unwrap())
                .await
        });
        tokio::time::sleep(Duration::from_millis(50)).await;
        let before = shim.status().other_dropped;
        let (send2, mut replies2, flow2) = datagrams();
        send2.send(query("example.com", 1)).unwrap();
        drop(send2);
        shim.serve_udp(flow2, A, "198.18.0.1:53".parse().unwrap())
            .await;
        assert!(replies2.try_recv().is_err());
        assert_eq!(shim.status().other_dropped, before + 1);
        drop(send);
        dns_held.await.unwrap();
    }

    #[test]
    fn server_config_pushes_full_tunnel_and_runs_no_scripts() {
        let cfg = openvpn_server_config(&ServerConfigInput {
            transport: OpenVpnTransport::Udp,
            inner_port: 1194,
            max_clients: 8,
            ca: Path::new("/var/lib/c0mpute/scallion-openvpn/openvpn/ca.crt"),
            cert: Path::new("/var/lib/c0mpute/scallion-openvpn/openvpn/server.crt"),
            key: Path::new("/var/lib/c0mpute/scallion-openvpn/openvpn/server.key"),
            tls_crypt: Path::new("/var/lib/c0mpute/scallion-openvpn/openvpn/tls-crypt.key"),
            crl: Path::new("/var/lib/c0mpute/scallion-openvpn/openvpn/crl.pem"),
            management: None,
            run_as: None,
        })
        .unwrap();
        for line in [
            "local 127.0.0.1\n",
            "push \"redirect-gateway def1 ipv6 bypass-dhcp\"\n",
            "push \"block-ipv6\"\n",
            "push \"dhcp-option DNS 198.18.0.1\"\n",
            "block-ipv6\n",
            "verify-client-cert require\n",
            "remote-cert-tls client\n",
            "script-security 1\n",
            "proto udp\n",
            "max-clients 8\n",
            "dev tun0\n",
            "tls-crypt \"/var/lib/c0mpute/scallion-openvpn/openvpn/tls-crypt.key\"\n",
            "crl-verify \"/var/lib/c0mpute/scallion-openvpn/openvpn/crl.pem\"\n",
            "persist-key\n",
            "persist-tun\n",
        ] {
            assert!(cfg.contains(line), "missing {line:?}");
        }
        for banned in [
            "auth-user-pass-verify",
            "client-to-client",
            "script-security 2",
            "script-security 3",
            "\nup ",
            "\ndown ",
            "client-connect",
            "<key>",
            "ca.key",
            "/pki/",
            "\nuser ",
            "\ngroup ",
        ] {
            assert!(!cfg.contains(banned), "has {banned:?}");
        }
        // Root mode: privileges dropped after start-up.
        let root = openvpn_server_config(&ServerConfigInput {
            transport: OpenVpnTransport::Udp,
            inner_port: 1194,
            max_clients: 8,
            ca: Path::new("/a/ca.crt"),
            cert: Path::new("/a/s.crt"),
            key: Path::new("/a/s.key"),
            tls_crypt: Path::new("/a/tc.key"),
            crl: Path::new("/a/crl.pem"),
            management: None,
            run_as: Some(RunAs::nobody(|g| g == "nogroup")),
        })
        .unwrap();
        assert!(root.contains("\nuser nobody\ngroup nogroup\n"), "{root}");
        assert_eq!(RunAs::nobody(|_| false).group, "nobody");
        let evil = openvpn_server_config(&ServerConfigInput {
            transport: OpenVpnTransport::Udp,
            inner_port: 1194,
            max_clients: 8,
            ca: Path::new("/a/ca.crt"),
            cert: Path::new("/a/s.crt"),
            key: Path::new("/a/s.key"),
            tls_crypt: Path::new("/a/tc.key"),
            crl: Path::new("/a/crl.pem"),
            management: None,
            run_as: Some(RunAs {
                user: "nobody\nup /bin/sh".into(),
                group: "nogroup".into(),
            }),
        });
        assert!(evil.is_err(), "no injection through the user name");
        let tcp = openvpn_server_config(&ServerConfigInput {
            transport: OpenVpnTransport::Tcp,
            inner_port: 1194,
            max_clients: 8,
            ca: Path::new("/a/ca.crt"),
            cert: Path::new("/a/s.crt"),
            key: Path::new("/a/s.key"),
            tls_crypt: Path::new("/a/tc.key"),
            crl: Path::new("/a/crl.pem"),
            management: None,
            run_as: None,
        })
        .unwrap();
        assert!(tcp.contains("proto tcp-server\n") && !tcp.contains("explicit-exit-notify"));
        // The revocation list path is checked like the others, and it is a
        // file: never the `dir` form, never inline.
        assert_eq!(tcp.matches("crl-verify ").count(), 1);
        assert!(tcp.contains("crl-verify \"/a/crl.pem\"\n") && !tcp.contains("<crl-verify>"));
        for bad in ["relative/crl.pem", "/a/crl\".pem", "/a/crl\n.pem"] {
            let r = openvpn_server_config(&ServerConfigInput {
                transport: OpenVpnTransport::Udp,
                inner_port: 1194,
                max_clients: 8,
                ca: Path::new("/a/ca.crt"),
                cert: Path::new("/a/s.crt"),
                key: Path::new("/a/s.key"),
                tls_crypt: Path::new("/a/tc.key"),
                crl: Path::new(bad),
                management: None,
                run_as: None,
            });
            assert!(r.is_err(), "{bad:?}");
        }
        for bad in ["relative/ca.crt", "/a/ca\".crt", "/a/ca\n.crt"] {
            let r = openvpn_server_config(&ServerConfigInput {
                transport: OpenVpnTransport::Udp,
                inner_port: 1194,
                max_clients: 8,
                ca: Path::new(bad),
                cert: Path::new("/a/s.crt"),
                key: Path::new("/a/s.key"),
                tls_crypt: Path::new("/a/tc.key"),
                crl: Path::new("/a/crl.pem"),
                management: None,
                run_as: None,
            });
            assert!(r.is_err(), "{bad:?}");
        }
    }
}

#[cfg(test)]
mod circuit_tests;
