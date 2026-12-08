//! Scallion Network: explicit exit consent and destination checks.
//!
//! This is a policy primitive for a future, audited Scallion exit service.
//! It does NOT resolve DNS or act as a network proxy, and opens no socket
//! except a UDP socket in [`local_interface_addrs`] whose `connect` sends
//! nothing (it only asks the system which source address it would use).
//! Callers must connect to an already validated IP, never resolve a second
//! time after approval. See docs/protocol/scallion-network.md.
//!
//! Exit capability is off by default: ordinary c0mpute workers must never
//! become unrestricted Internet exit proxies just because they serve jobs.

use std::collections::BTreeSet;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::{Arc, RwLock};

use anyhow::{Result, bail, ensure};

/// Deny-all unless an operator explicitly chooses permitted destination
/// ports. A service-level policy may further restrict destinations and
/// enforce applicable operator obligations.
#[derive(Clone, Debug)]
pub struct ExitPolicy {
    enabled: bool,
    allowed_ports: BTreeSet<u16>,
    max_resolved_ips: usize,
    /// The exit host's own addresses ([`Self::refusing_self`]). A public
    /// address of the exit itself passes [`public_ip`], so without this a
    /// client could reach services the exit host listens on. Shared by
    /// every clone of one policy, so addresses learned after start
    /// ([`Self::add_self_addrs`]) apply to streams opened from then on.
    self_addrs: Arc<RwLock<BTreeSet<IpAddr>>>,
}

impl Default for ExitPolicy {
    fn default() -> Self {
        Self::disabled()
    }
}

impl ExitPolicy {
    pub fn disabled() -> Self {
        Self {
            enabled: false,
            allowed_ports: BTreeSet::new(),
            max_resolved_ips: 32,
            self_addrs: Default::default(),
        }
    }

    /// Also refuse `addrs`, the exit host's own addresses: its interface
    /// addresses ([`local_interface_addrs`]) and any external address the
    /// node has been observed at. Checked on IP literals before DNS and on
    /// every resolved answer. Adds to any addresses already refused.
    pub fn refusing_self(self, addrs: impl IntoIterator<Item = IpAddr>) -> Self {
        self.add_self_addrs(addrs);
        self
    }

    /// [`Self::refusing_self`] on a running policy: every clone of it
    /// refuses `addrs` from now on. Returns how many were new.
    pub fn add_self_addrs(&self, addrs: impl IntoIterator<Item = IpAddr>) -> usize {
        let mut set = self.self_addrs.write().unwrap_or_else(|e| e.into_inner());
        addrs.into_iter().map(canonical_ip).filter(|ip| set.insert(*ip)).count()
    }

    /// The addresses refused as the exit's own.
    pub fn self_addrs(&self) -> BTreeSet<IpAddr> {
        self.self_addrs.read().unwrap_or_else(|e| e.into_inner()).clone()
    }

    fn is_self(&self, ip: IpAddr) -> bool {
        self.self_addrs.read().unwrap_or_else(|e| e.into_inner()).contains(&canonical_ip(ip))
    }

    /// Explicit opt-in. Ports must still be supplied, and port zero cannot
    /// be enabled. Production exits should additionally enforce per-client
    /// circuit caps, a consent UX, and abuse handling.
    pub fn opt_in(ports: impl IntoIterator<Item = u16>) -> Result<Self> {
        let ports: BTreeSet<_> = ports.into_iter().collect();
        ensure!(!ports.is_empty(), "exit requires at least one allowed port");
        ensure!(!ports.contains(&0), "port zero cannot be an exit destination");
        Ok(Self {
            enabled: true,
            allowed_ports: ports,
            max_resolved_ips: 32,
            self_addrs: Default::default(),
        })
    }

    /// The checks that need no DNS: the exit is enabled, the port is
    /// allowed and the host is a well-formed public name or a public IP
    /// literal. Returns the normalized host. Run it before resolving, so a
    /// refused request (a private literal, `localhost`, a closed port) never
    /// reaches a resolver. [`Self::approve`] runs it again.
    pub fn precheck(&self, host: &str, port: u16) -> Result<String> {
        ensure!(self.enabled, "Scallion exit is not enabled by the operator");
        ensure!(self.allowed_ports.contains(&port), "exit destination port is not allowed");
        let host = normalize_host(host)?;
        if let Ok(ip) = host.parse::<IpAddr>() {
            ensure!(!self.is_self(ip), "the exit's own address is blocked");
        }
        Ok(host)
    }

    /// Whether the operator opted in. A default policy is disabled.
    pub fn is_enabled(&self) -> bool {
        self.enabled
    }

    /// Validate a requested hostname/port with EVERY DNS answer. If any
    /// answer is private or reserved, fail closed rather than selecting a
    /// convenient public one. Store the vetted IPs for a pinned connection,
    /// to prevent DNS rebinding on a later socket dial.
    ///
    /// The caller must provide the DNS results from an independent resolver
    /// with a bounded timeout. Never do a second name-based connect.
    pub fn approve(
        &self,
        host: &str,
        port: u16,
        resolved: &[IpAddr],
    ) -> Result<ApprovedDestination> {
        let host = self.precheck(host, port)?;

        ensure!(!resolved.is_empty(), "exit destination has no resolved addresses");
        ensure!(
            resolved.len() <= self.max_resolved_ips,
            "too many resolved exit addresses"
        );
        let literal = host.parse::<IpAddr>().ok();
        if let Some(ip) = literal {
            ensure!(
                resolved.iter().all(|candidate| *candidate == ip),
                "IP literal resolved to a different destination"
            );
        }
        for ip in resolved {
            ensure!(public_ip(*ip), "private or special-use exit address is blocked");
            ensure!(!self.is_self(*ip), "the exit's own address is blocked");
        }

        let mut ips = resolved.to_vec();
        ips.sort();
        ips.dedup();
        Ok(ApprovedDestination { host, port, ips })
    }
}

/// A destination that passed the operator's port and public-address
/// checks. Fields are private so downstream code cannot directly construct
/// a fake approval.
#[derive(Clone, Debug)]
pub struct ApprovedDestination {
    host: String,
    port: u16,
    ips: Vec<IpAddr>,
}

impl ApprovedDestination {
    pub fn host(&self) -> &str {
        &self.host
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    /// Only connect to one of these vetted addresses, at the vetted port.
    /// Keep the original hostname for TLS SNI / certificate verification.
    pub fn socket_addrs(&self) -> Vec<SocketAddr> {
        self.ips.iter().map(|ip| SocketAddr::new(*ip, self.port)).collect()
    }

    /// Call after connecting to the socket, verifying peer_addr() matches
    /// the approved IP/port. This rejects a silently redirected connection.
    pub fn check_connected(&self, peer: SocketAddr) -> Result<()> {
        ensure!(peer.port() == self.port && self.ips.contains(&peer.ip()), "exit connection left the approved destination set");
        Ok(())
    }
}

fn normalize_host(raw: &str) -> Result<String> {
    ensure!(!raw.is_empty() && raw.len() <= 253, "invalid hostname length");
    ensure!(raw == raw.trim(), "hostname must not contain surrounding whitespace");
    ensure!(!raw.starts_with('[') && !raw.ends_with(']'), "bracketed host literals are not supported");
    let name = raw.trim_end_matches('.').to_ascii_lowercase();
    ensure!(!name.is_empty() && !raw.ends_with(".."), "invalid hostname");

    if let Ok(ip) = name.parse::<IpAddr>() {
        ensure!(public_ip(ip), "private or reserved IP literal is blocked");
        return Ok(name);
    }
    ensure!(!name.chars().any(|c| c.is_control() || c == '/' || c == '\\' || c == '@' || c == '%' || c == ':'), "invalid hostname character");

    // Require real FQDN syntax, avoiding localhost, search-domain,
    // integer/octal/hex IP shortcuts and other resolver-specific spellings.
    ensure!(name.is_ascii(), "IDNs must be provided as validated ASCII punycode");
    let labels: Vec<_> = name.split('.').collect();
    ensure!(labels.len() >= 2, "single-label local destinations are blocked");
    ensure!(labels.iter().all(|label| {
        !label.is_empty()
            && label.len() <= 63
            && label.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
            && label.as_bytes().last().is_some_and(u8::is_ascii_alphanumeric)
            && label.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
    }), "invalid domain name");
    let tld = labels.last().copied().unwrap_or_default();
    ensure!(tld.len() >= 2 && tld.bytes().any(|c| c.is_ascii_alphabetic()), "numeric or invalid TLD");
    ensure!(!["local", "localhost", "internal", "home", "lan", "onion", "invalid", "test"].contains(&tld),
        "local or non-public DNS suffix is blocked");
    ensure!(!name.starts_with("0x"), "ambiguous numeric destination is blocked");
    Ok(name)
}

/// IPv4-mapped IPv6 as IPv4, so one address has one spelling.
fn canonical_ip(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V6(v6) => v6.to_ipv4_mapped().map(IpAddr::V4).unwrap_or(ip),
        v4 => v4,
    }
}

/// This host's interface addresses, as well as they can be found without
/// a platform library: on Linux every local address in `/proc/net/fib_trie`
/// and `/proc/net/if_inet6`; everywhere, the source address the system
/// would use toward a public IPv4 and IPv6 destination (found by
/// `connect` on a UDP socket, which sends nothing). An exit refuses these
/// ([`ExitPolicy::refusing_self`]). Behind NAT the public address is not
/// on any interface: the caller should add the node's observed external
/// addresses as well.
pub fn local_interface_addrs() -> BTreeSet<IpAddr> {
    let mut out = BTreeSet::new();
    if let Ok(trie) = std::fs::read_to_string("/proc/net/fib_trie") {
        out.extend(parse_fib_trie_local(&trie));
    }
    if let Ok(v6) = std::fs::read_to_string("/proc/net/if_inet6") {
        out.extend(parse_if_inet6(&v6));
    }
    for probe in ["192.0.2.1:9", "[2001:db8::1]:9"] {
        let bind = if probe.starts_with('[') { "[::]:0" } else { "0.0.0.0:0" };
        if let Ok(sock) = std::net::UdpSocket::bind(bind)
            && sock.connect(probe).is_ok()
            && let Ok(local) = sock.local_addr()
            && !local.ip().is_unspecified()
        {
            out.insert(local.ip());
        }
    }
    out.into_iter().map(canonical_ip).collect()
}

/// Local addresses in Linux's `/proc/net/fib_trie`: an address line
/// (`|-- 203.0.113.5`) followed by `/32 host LOCAL`.
fn parse_fib_trie_local(trie: &str) -> BTreeSet<IpAddr> {
    let mut out = BTreeSet::new();
    let mut last: Option<Ipv4Addr> = None;
    for line in trie.lines() {
        let t = line.trim();
        if let Some(rest) = t.strip_prefix("|--") {
            last = rest.trim().parse().ok();
        } else if t.starts_with("/32") && t.contains("host LOCAL") {
            if let Some(ip) = last {
                out.insert(IpAddr::V4(ip));
            }
        }
    }
    out
}

/// Addresses in Linux's `/proc/net/if_inet6`: the first field of each line,
/// 32 hex digits.
fn parse_if_inet6(raw: &str) -> BTreeSet<IpAddr> {
    raw.lines()
        .filter_map(|line| {
            let hex = line.split_whitespace().next()?;
            (hex.len() == 32).then_some(())?;
            u128::from_str_radix(hex, 16).ok().map(|v| IpAddr::V6(Ipv6Addr::from(v)))
        })
        .collect()
}

/// Conservative public Internet address check. This deliberately refuses
/// special-purpose ranges, including IPv4-mapped IPv6 and transition
/// mechanisms whose embedded addresses could point to private networks.
/// A production exit needs an independently maintained IANA registry
/// implementation and defense against routing changes.
pub fn public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => public_ipv4(ip),
        IpAddr::V6(ip) => public_ipv6(ip),
    }
}

fn public_ipv4(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    let in_cgnat = o[0] == 100 && (o[1] & 0xc0) == 64;
    let in_benchmark = o[0] == 198 && (o[1] == 18 || o[1] == 19);
    let in_testnet = (o[0] == 192 && o[1] == 0 && (o[2] == 0 || o[2] == 2))
        || (o[0] == 198 && o[1] == 51 && o[2] == 100)
        || (o[0] == 203 && o[1] == 0 && o[2] == 113);
    let in_deprecated_relay = o[0] == 192 && o[1] == 88 && o[2] == 99;
    !(
        o[0] == 0
            || o[0] == 10
            || o[0] == 127
            || o[0] == 169 && o[1] == 254
            || o[0] == 172 && (16..=31).contains(&o[1])
            || o[0] == 192 && o[1] == 168
            || o[0] >= 224
            || in_cgnat
            || in_benchmark
            || in_testnet
            || in_deprecated_relay
    )
}

fn public_ipv6(ip: Ipv6Addr) -> bool {
    if let Some(mapped) = ip.to_ipv4_mapped() {
        return public_ipv4(mapped);
    }
    let segments = ip.segments();
    // 2000::/3 is the current IPv6 global-unicast allocation. Exclude
    // documentation, Teredo and 6to4 addresses (which can embed private
    // IPv4). This rule can be widened only after evaluating new ranges.
    (segments[0] & 0xe000) == 0x2000
        && !(segments[0] == 0x2001 && segments[1] == 0x0db8)
        && !(segments[0] == 0x2001 && segments[1] == 0x0000)
        && segments[0] != 0x2002
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ip(raw: &str) -> IpAddr {
        raw.parse().unwrap()
    }

    #[test]
    fn exits_are_disabled_by_default() {
        assert!(ExitPolicy::default().approve("example.com", 443, &[ip("8.8.8.8")]).is_err());
        assert!(ExitPolicy::opt_in([]).is_err());
        assert!(ExitPolicy::opt_in([0]).is_err());
    }

    #[test]
    fn requires_explicit_ports_and_public_destinations() {
        let policy = ExitPolicy::opt_in([443]).unwrap();
        assert!(policy.approve("example.com", 22, &[ip("8.8.8.8")]).is_err());
        assert!(policy.approve("example.com", 443, &[ip("127.0.0.1")]).is_err());
        assert!(policy.approve("example.com", 443, &[ip("8.8.8.8"), ip("10.0.0.1")]).is_err());
        assert!(policy.approve("example.com", 443, &[]).is_err());
        assert!(policy.approve("example.com", 443, &vec![ip("8.8.8.8"); 33]).is_err());
    }

    #[test]
    fn rejects_sensitive_ipv4_ipv6_and_mapped_destinations() {
        for raw in [
            "0.1.2.3", "10.0.0.1", "127.0.0.1", "169.254.169.254",
            "172.16.0.1", "192.168.1.1", "100.64.0.1", "198.18.0.1",
            "192.0.2.1", "198.51.100.1", "203.0.113.9", "224.0.0.1",
            "::", "::1", "fc00::1", "fe80::1", "ff02::1",
            "2001:db8::1", "2002:c0a8:0101::1", "::ffff:127.0.0.1",
            "64:ff9b::a00:1"
        ] {
            assert!(!public_ip(ip(raw)), "special-purpose address permitted: {raw}");
        }
        assert!(public_ip(ip("8.8.8.8")));
        assert!(public_ip(ip("1.1.1.1")));
        assert!(public_ip(ip("2001:4860:4860::8888")));
    }

    #[test]
    fn blocks_local_names_and_ambiguous_dns() {
        let policy = ExitPolicy::opt_in([443]).unwrap();
        for host in [
            "localhost", "localhost.", "localhost.local", "metadata.google.internal",
            "a.home", "a.lan", "a.onion", "0x7f000001", "127.1", "2130706433",
            "api..example.com", "-host.example.com", "foo-.example.com",
            "example.com:443", "user@example.com", "foo/example.com",
            "api.example.com..", "api example.com",
        ] {
            assert!(policy.approve(host, 443, &[ip("8.8.8.8")]).is_err(), "unexpectedly allowed: {host}");
        }
        assert!(policy.approve("api.example.com", 443, &[ip("8.8.8.8")]).is_ok());
        assert!(policy.approve("2001:4860:4860::8888", 443, &[ip("2001:4860:4860::8888")]).is_ok());
        assert!(policy.approve("api.example.com.", 443, &[ip("8.8.8.8")]).is_ok());
    }

    #[test]
    fn the_exit_refuses_its_own_addresses() {
        // An injected self-address set: one public IPv4, one public IPv6.
        let policy = ExitPolicy::opt_in([443])
            .unwrap()
            .refusing_self([ip("203.0.114.5"), ip("2a01:4f8:1::5")]);
        // As an IP literal, refused before any lookup.
        assert!(policy.precheck("203.0.114.5", 443).is_err());
        assert!(policy.precheck("2a01:4f8:1::5", 443).is_err());
        // As a DNS answer (a name pointed at the exit), alone or among others.
        assert!(policy.approve("self.example.com", 443, &[ip("203.0.114.5")]).is_err());
        assert!(policy.approve("self.example.com", 443, &[ip("8.8.8.8"), ip("2a01:4f8:1::5")]).is_err());
        // IPv4-mapped IPv6 is the same address.
        assert!(policy.approve("self.example.com", 443, &[ip("::ffff:203.0.114.5")]).is_err());
        // Other public addresses are still fine.
        assert!(policy.approve("api.example.com", 443, &[ip("203.0.114.6"), ip("8.8.8.8")]).is_ok());
        assert!(policy.precheck("203.0.114.6", 443).is_ok());
        // An address learned later (the node's observed external address)
        // applies to every clone of the running policy.
        let running = policy.clone();
        assert_eq!(policy.add_self_addrs([ip("198.100.7.7"), ip("203.0.114.5")]), 1);
        assert!(running.approve("nat.example.com", 443, &[ip("198.100.7.7")]).is_err());
        // Without the set, the same public address passed: that was the gap.
        assert!(ExitPolicy::opt_in([443]).unwrap().approve("self.example.com", 443, &[ip("203.0.114.5")]).is_ok());
    }

    #[test]
    fn local_addresses_are_read_from_linux_proc_files() {
        let trie = "Main:\n  +-- 0.0.0.0/0 3 0 5\n     |-- 0.0.0.0\n        /0 universe UNICAST\n     |-- 203.0.114.5\n        /32 link BROADCAST\n        /32 host LOCAL\n     |-- 203.0.114.255\n        /32 link BROADCAST\n     |-- 127.0.0.1\n        /32 host LOCAL\n";
        let found = parse_fib_trie_local(trie);
        assert_eq!(found, [ip("127.0.0.1"), ip("203.0.114.5")].into_iter().collect());
        let v6 = "2a0104f8000100000000000000000005 02 40 00 80     eth0\n00000000000000000000000000000001 01 80 10 80       lo\nbogus\n";
        let found = parse_if_inet6(v6);
        assert_eq!(found, [ip("::1"), ip("2a01:4f8:1::5")].into_iter().collect());
        // On a real host this finds at least something, and never panics.
        let _ = local_interface_addrs();
    }

    #[test]
    fn resolution_is_pinned_to_prevent_dns_rebinding() {
        let policy = ExitPolicy::opt_in([443, 8443]).unwrap();
        let approved = policy.approve("API.Example.COM", 443, &[ip("1.1.1.1"), ip("8.8.8.8")]).unwrap();
        assert_eq!(approved.host(), "api.example.com");
        assert_eq!(approved.socket_addrs().len(), 2);
        approved.check_connected("8.8.8.8:443".parse().unwrap()).unwrap();
        assert!(approved.check_connected("10.0.0.1:443".parse().unwrap()).is_err());
        assert!(approved.check_connected("8.8.8.8:80".parse().unwrap()).is_err());
        assert!(policy.approve("8.8.8.8", 443, &[ip("1.1.1.1")]).is_err());
    }
}
