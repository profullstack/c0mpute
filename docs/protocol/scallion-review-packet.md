# Scallion: packet for an independent security review

**Status:** Scallion is experimental, off by default and has had **no
independent security review**. It is **not a VPN and makes no anonymity
claim**. `c0mpute scallion doctor` reports both client modes as not ready, and
will keep doing so until a review like the one this packet asks for has been
done and its findings are closed or the claims narrowed to match (issue #386,
item 6).

This page is for the reviewer: what to look at, what it is meant to do, how
to build and run a test network, and what we already know is weak. Nothing
here replaces reading the code.

## Scope

In scope, all in `node/crates` (Rust):

| Area | Code | Spec |
|---|---|---|
| Relay descriptors, roles, directory | `c0mpute-net/src/scallion_participation.rs`, `c0mpute-core/src/scallion_node.rs` (ads, carry flag) | [participation](scallion-participation.md) |
| Circuit handshake (Noise NK per hop via `snow`, telescoped extend, cells, replay window) | `c0mpute-net/src/scallion_handshake.rs` | [handshake](scallion-handshake.md) |
| Link layer over libp2p streams, relay bounds | `c0mpute-net/src/scallion_link.rs`, `scallion_relay.rs` | [link](scallion-link.md) |
| Stream layer and exit (policy, resolve, connect) | `c0mpute-net/src/scallion_stream.rs`, `scallion_exit.rs` | [link](scallion-link.md#exit), [exit policy](scallion-exit-policy.md) |
| SOCKS5 client, path choice, guards, measurement, rotation | `c0mpute-net/src/scallion_socks.rs`, `scallion_paths.rs`, `c0mpute-core/src/scallion_client.rs` | [link](scallion-link.md#socks5-client) |
| Opt-in switches and status output | `c0mpute-core/src/scallion_node.rs`, `c0mpute-cli/src/scallion_cli.rs` | [link](scallion-link.md#turning-it-on) |

Out of scope for now: the older `scallion_frames.rs` primitive (superseded by
the handshake, kept for reference), the OpenVPN compatibility profile code
(no gateway exists), the route planner's bandwidth model, and libp2p itself
(transport Noise, Kademlia, gossipsub) except where Scallion relies on it:
the peer id a link message arrives from is taken as authenticated by libp2p.

Questions we most want answered:

1. Does the handshake give what the threat model says (relay
   authentication, forward secrecy, each hop knows only its neighbours,
   replay and tamper protection)? Is anything bespoke where it should not
   be?
2. Can a relay, a client or a network attacker make a relay hold unbounded
   state, or make the exit connect somewhere its policy forbids (private
   ranges, rebinding, metadata addresses)?
3. Does the client ever send anything outside a circuit for a destination
   (DNS, a direct connection, another address family)? Our multi-host
   checks say no for the hosts tested; see below.
4. How much do path choice, guard pinning and passive measurement leak,
   and how easily can an earlier hop or a Sybil operator steer a client?

## Threat model

[scallion-threat-model.md](scallion-threat-model.md) (v0.5). Goals, non-goals
(a global passive adversary is explicitly out of scope; so is hiding that
you use Scallion), adversaries with the current state of each answer, and
what path measurement and guards reveal.

## Build

Linux x86_64, current stable Rust:

```
cargo build --release -p c0mpute-cli --bin c0mpute
cargo build --release -p c0mpute-core --example scallion_testnet_relay
cargo test -p c0mpute-net scallion
cargo test -p c0mpute-core scallion
```

The in-process tests run a client and three relays as separate libp2p
swarms (circuits over real streams, exit policy over live circuits, SOCKS5,
limits, timeouts, rotation, guard pinning). The list is in
[link, Tests](scallion-link.md#tests).

## Run a test network

`scallion_testnet_relay` runs the worker's relay and exit code without the
rest of a worker (no gateway, jobs, storage or auto-update), so it can run
on any box. `scripts/scallion-multihost-test.sh` starts several of them on
an isolated network (`C0MPUTE_BOOTSTRAP_MODE=community`, mDNS off, so
nothing joins the public c0mpute network), runs `c0mpute scallion start` as
the client, and checks what leaves the client host with tcpdump.

By hand, on three hosts that can reach each other on one TCP port each:

```
# each relay (one with the exit opt-in), listening on an address the others reach
C0MPUTE_DISABLE_MDNS=1 C0MPUTE_DISABLE_RELAY=1 C0MPUTE_BOOTSTRAP_MODE=community \
C0MPUTE_BOOTSTRAP_PEERS=<the other relays' /ip4/.../tcp/.../p2p/<id>> \
C0MPUTE_SCALLION_CARRY=1 C0MPUTE_SCALLION_EXIT=1 C0MPUTE_SCALLION_EXIT_PORTS=80,443 \
  scallion_testnet_relay --dir ./relay --listen /ip4/<addr>/tcp/<port>

# the client, on a fourth machine or one of the three
XDG_DATA_HOME=$PWD/c XDG_CONFIG_HOME=$PWD/c C0MPUTE_DISABLE_MDNS=1 \
C0MPUTE_BOOTSTRAP_MODE=community C0MPUTE_BOOTSTRAP_PEERS=<all relays> \
  c0mpute scallion start --port 9150
curl --socks5-hostname 127.0.0.1:9150 https://example.com/
c0mpute scallion status --json      # circuits, path peer ids, counters
```

Each relay writes `<dir>/relay-status.json` (peer id, connected peers,
relay counters). The script's configuration is at the top of the file;
results of our own runs are in
[scallion-multihost-results.md](scallion-multihost-results.md).

## What has been tested, and by whom

- In-process tests in CI (above), including a relay that misbehaves on the
  wire in a real libp2p swarm (drops, reorders or alters a cell, never
  answers an extend, misdirects it, forges the answer). One process, one
  machine, behaviours the authors thought of.
- Multi-host runs on three hosts, two networks:
  [scallion-multihost-results.md](scallion-multihost-results.md). **All
  hosts there belong to one operator** (the project), so these runs say
  nothing about behaviour among independent operators, and the people who
  wrote the code ran them.
- No external party has reviewed the design or the code.

## Known weaknesses

Gathered in one place so a reviewer does not have to find them. Each is
also in the threat model or the link spec.

Design:

- **Cell size reveals hop position**; no padding, no cover traffic, no
  traffic-analysis defence of any kind.
- **A relay knows whether it is the last hop** (it is told its next hop).
- **No rekeying** within a circuit; circuits are short-lived (10 min for new
  streams) instead.
- **Link-level destroy is unauthenticated**: any hop can tear a circuit down
  (a hop can drop traffic anyway).
- **No revocation** of a relay key before its descriptor expires.
- **Every node hears every descriptor** through public gossip; how a client
  outside that gossip fetches descriptors privately is not designed.
- **Operator labels are display only.** Hops are kept apart by peer id,
  mutual signed family declarations and (where dial addresses are known)
  IPv4 /16 or IPv6 /32 (addresses of direct connections only, so mostly the
  guard). No ASN or measured diversity; a Sybil operator is not answered.
- **Internal review fixes (#386):** a copied operator label no longer
  funnels paths to the attacker's middle and exit; dropped guards stay
  counted toward the 6-guard cap for 20 days; a full relay directory
  evicts the least recently seen relay instead of refusing new ones; the
  exit caps concurrent system DNS lookups at 64 (slots held by the
  blocking thread); the exit refuses its own interface addresses and the
  external addresses libp2p reports for it.
- **Path bias**: an earlier hop can delay or fail extends to steer which
  later hops the client ranks well; no path-bias detection.
- **Backoff after a failed extend can be fed by a hostile hop.** The client
  skips a middle or exit that did not answer its extend for 150 s behind
  that guard, and it cannot tell a dead relay from a guard or middle that
  refused to extend. Bounded (per guard, at most half of a role's
  candidates, the reporting middle sits out with the exit, never the last
  path), not prevented; the numbers are unreviewed
  ([threat model](scallion-threat-model.md#relay-liveness-and-backoff)).
- **Ranking leaks the guard's network neighbourhood** (measurements are
  edges from the pinned guard).
- **Stream isolation is by SOCKS credentials only.** An application that
  sends a username and password (RFC 1929) gets circuits no stream with
  different credentials uses; the OpenVPN gateway sends each device's
  tunnel address this way. Applications that send no credentials still
  share circuits with each other. Isolated circuits still share the
  client's pinned guards and peer id, and nothing isolates by destination.
  The credentials are never checked: any local process can present any
  key, including another application's.
- **The carry flag is a claim in the capability ad**, authenticated as the
  sender's (gossipsub signs messages by peer id), not part of the signed
  descriptor; a node that lies about carrying only makes its own circuits
  fail.

Implementation and operations:

- **A dead relay stays a candidate for up to 150 s** after its last ad (it
  stays in the directory for five minutes, but a relay quiet for 150 s is
  not chosen). In that window a build that picks it fails closed (reply
  1); after one such failure a dead middle or exit is skipped behind that
  guard when another relay can take its place. The request that hit the
  dead relay is not retried on another path. Tested in one process, not
  across hosts.
- **Keepalives are per link, not per circuit, and unauthenticated.** Since
  link protocol v3 each end of a link sends a keepalive after 5 s without
  sending and closes the link after 20 s without hearing anything, so a hop
  that vanishes without closing its connections is noticed by its
  neighbours ([link spec](scallion-link.md#keepalive)). A hostile relay can
  keep answering keepalives while it drops cells. A client blocked on a
  write to its guard still waits out the write timeout (20 s). The 5 s and
  20 s are judgment, not analysis. The steady small writes are visible to an
  observer of the connection
  ([threat model](scallion-threat-model.md#link-keepalives)).
- **Bandwidth and byte quotas per peer** are not implemented; circuits,
  links, streams, queues and timeouts are bounded.
- **UDP is not carried** (`UDP ASSOCIATE` is refused), so apps that need
  DNS over UDP or QUIC must use SOCKS5 with remote names.
- **Applications can still leak** outside the proxy: `curl --socks5`
  (without `-hostname`), browsers with DoH or WebRTC, anything not
  configured to use the proxy. There is no TUN mode and no kill switch.
- **The client is a libp2p node**: it speaks Kademlia and identify to the
  relays it is connected to, so they learn its (per-start) peer id and its
  supported protocols.

Findings of the multi-host runs (fixed, see the results page): the public
network lists many relays that advertise guard, middle and even exit but
carry nothing, so a client picked dead hops; the client reserved a slot on
a public circuit relay, making it reachable at a public address; and an app
connection stayed open about 20 s after its circuit died. Still open: how fast a
hop's death reaches the app across hosts. The numbers measured so far (up
to about 20 s, failing closed every time) included time the test's own
downloader spent reading data that had already arrived; the harness now
records the last byte and the end of the connection separately, and has
not been run across hosts since
([results, Still open](scallion-multihost-results.md#still-open)).

## Contact

Report findings on issue #386 or privately as described in
[SECURITY.md](../../SECURITY.md).
