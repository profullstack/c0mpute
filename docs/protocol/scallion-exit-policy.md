# Scallion Network: safe exit-admission primitive

**Status:** pre-transport security foundation. This is **not a working
Internet proxy, a VPN, an onion network, or an anonymity guarantee**.

`c0mpute_net::scallion_exit` defines a conservative, deny-by-default
destination policy for a future opt-in Scallion exit role. Ordinary
c0mpute compute workers do not become exits by virtue of running a node.

## Contract

- Exit traffic is **disabled by default**; no destination is allowed
  without explicit operator consent and an allowlist of TCP ports.
- Resolve the requested host *once* using a trusted, bounded DNS
  resolver, then pass **all** DNS A/AAAA addresses to
  `ExitPolicy::approve(host, port, resolved_ips)`.
- Refuse the entire DNS result if any answer is private, loopback,
  link-local, shared, reserved, documentation, multicast or a known
  transition range. Never select a good-looking address from a result
  that contains a bad one.
- Refuse the exit host's own addresses: a public address of the exit
  itself passes the public-range check, so without this a client could
  reach services the exit host listens on (an admin port bound to the
  public interface, for example). `ExitService::tcp` collects the
  host's interface addresses at start (`local_interface_addrs`: on
  Linux `/proc/net/fib_trie` and `/proc/net/if_inet6`, everywhere the
  source address the system would use toward a public IPv4 and IPv6
  destination, found with a UDP `connect` that sends nothing) and
  `ExitPolicy::refusing_self` refuses them on IP literals before any
  lookup and on every resolved answer. Behind NAT the public address is
  on no interface: a carrying exit node also refuses every address
  libp2p reports it reachable at (confirmed external addresses from
  AutoNAT or `C0MPUTE_P2P_EXTERNAL`, and listen addresses), re-read
  every 2 minutes (`ExitService::add_self_addrs`; all clones of the
  policy share the set). Interface addresses are collected once, at
  start.
- Cap concurrent system lookups. The exit resolves with the system
  resolver (getaddrinfo), which blocks a thread of tokio's blocking pool
  until it returns; a timeout gives up on the answer but cannot stop the
  thread. At most 64 lookups (`MAX_EXIT_RESOLVES`) run at once across
  the process, each slot held by the blocking thread itself until the
  lookup returns. A `Begin` waits up to 500 ms for a slot and is then
  ended with reason `Limit`. The per-answer policy check is unchanged.
- Refuse local and ambiguous hostnames, Unicode that was not
  IDNA-normalized to ASCII, numeric IP shorthand, userinfo, slashes
  and zone identifiers.
- Use `ApprovedDestination::socket_addrs()` to dial the IP address
  **without re-resolving its hostname**. After connecting, call
  `check_connected(peer_addr)` and fail if the socket peer differs
  from the preapproved IP/port.
- Preserve the original requested hostname for HTTPS SNI and
  certificate verification.

Example only (not wired into a proxy):

```rust
use c0mpute_net::scallion_exit::ExitPolicy;
use std::net::IpAddr;

// A future exit operator must consciously enable this.
let policy = ExitPolicy::opt_in([443])?;
// Collect all A/AAAA results with a bounded, trustworthy resolver.
let records: Vec<IpAddr> = vec!["1.1.1.1".parse()?];
let approved = policy.approve("example.com", 443, &records)?;
for socket in approved.socket_addrs() {
    // A future runtime would connect to this *numeric* SocketAddr.
    // It must never perform a second name-based resolution.
    println!("permitted endpoint: {socket}");
}
```

## What this does not protect

- The code is not yet used by a live exit service. No SOCKS5/TUN
  listener, routing proxy, onion encryption, key exchange or traffic
  relay is implemented here.
- DNS answers themselves may be malicious or stale; the caller must
  use an independently verified resolver, enforce query timeouts and
  filter all addresses. A target may change routing after connect.
- Allowlists of TCP ports and public IP ranges are only the first layer
  of abuse prevention. A production exit needs per-client quotas,
  connection/byte/time limits, target/ASN policies, verified
  operator consent, logging appropriate to the risk, and legal review.
- Anonymity requires a separate audited encrypted multihop protocol;
  the libp2p NAT traversal relay by itself is not a privacy circuit.
- Applicable sanctions, export controls or service-specific identity
  checks are **not** bypassed by the presence of this network layer.

## Tests

```sh
cargo test -p c0mpute-net scallion_exit
```

Unit tests check default-deny behavior, explicit ports, private and
special-use IPv4/IPv6 (including mapped and transition addresses),
local and malformed names, mixed public/private DNS results, DNS
answer limits, HTTPS-target hostnames, approved socket pinning,
rejected rebinding, refusal of an injected set of the exit's own
addresses (as literals, as DNS answers, IPv4-mapped), parsing of the
Linux address files, and (in `scallion_stream`) that timed-out lookups
keep their slot until the resolver thread returns and a full cap ends
the stream with `Limit`. Live integrated exit tests will be required once
an actual exit service exists.

See [Scallion Network](scallion-network.md) for the overall roadmap.
