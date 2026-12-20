# Scallion multi-host, leak and chaos results (issue #386, item 5)

**Status:** Scallion is experimental, off by default and unreviewed. **Not a
VPN and no anonymity claim.** `c0mpute scallion doctor` still reports both
client modes as not ready.

**Read this first.** All three hosts below are run by **one operator** (the
project). These runs show how this build behaves across real machines and
networks; they say nothing about a network of independent operators, and
the people who wrote the code ran them. A pass is evidence for these hosts
and these builds only. It is not a security review
([review packet](scallion-review-packet.md)).

Script: `scripts/scallion-multihost-test.sh` (configuration at the top).
Procedure: [link spec, Leak check](scallion-link.md#leak-check-for-multi-host-testing).

## Changes since the last run (2026-12-20): not run across hosts

**No multi-host run has been made with what this section describes.** The
runs below are the latest evidence across hosts, and they predate all of
it. What changed was tested in one process (real libp2p swarms on
loopback), and the harness changes were checked with shellcheck, the
script's `plan` mode (prints what it would do, starts nothing) and the
probe's self-test against a fake proxy. None of that is a result for real
hosts or real networks.

Client and relay code:

- A relay not heard advertising for 150 s is left out of path choice (the
  directory still forgets it after five minutes).
- A middle or exit that did not answer its extend is skipped behind that
  guard for 150 s, within bounds
  ([link spec](scallion-link.md#paths-guards-and-rotation),
  [threat model](scallion-threat-model.md#relay-liveness-and-backoff)).
- The client logs at debug level why a circuit ended (the guard link
  closed, a Destroy or a failed cell arrived, a write failed or timed out).
  No behaviour change.

Harness (`scripts/scallion-multihost-test.sh`):

- `SC_RELAYS` may list several exits. With two or more, the exit kill test
  adds `chaos.kill_exit_other_exit_takes_over`: after the exit in use is
  killed, at most one request may fail, then a stream must go out through
  another exit behind the same guard.
- The kill tests no longer time a rate-limited curl. A probe
  (`scripts/scallion-kill-probe.py`) downloads at full speed, so nothing
  waits in a buffer on the client host, and records two times separately:
  when the last byte arrived on the application's connection, and when the
  application saw the connection end. The relay is killed once the probe
  has 1 MB. `chaos.kill_<role>_timing` reports both against the kill time,
  and the new `chaos.kill_<role>_app_is_told` fails when the connection
  only ended because the probe gave up after 90 s.
- The kill time is read from the killed relay's host clock and the other
  two times from the client host's clock. Clock skew between the hosts is
  inside the difference and is not measured.
- The client runs with `RUST_LOG` set to debug for the Scallion link and
  SOCKS layers and for libp2p's swarm, and what it logged from the kill on
  is saved as `kill-<role>.client.log`: circuit end reasons and connection
  events for the time in question.
- The client needs a signed-in account since bandwidth billing was added:
  export `C0MPUTE_API_KEY` before a run. The script does not set it.

## Run 2026-12-08: v0.3.188, link protocol `/c0mpute/scallion/link/2`

What changed since the 2026-12-07 runs: v0.3.188 carries the link wire
change (#832: protocol `/c0mpute/scallion/link/2`, early-cell path cap,
strict in-order sequence numbers, per-peer Create rate limit, a separate
inbound link budget, per-circuit link-queue fairness), the OpenVPN gateway
fixes (#833, not exercised by this test) and the path, exit and directory
fixes (#831: hop separation by mutual family and IPv4 /16 or IPv6 /32 of
the reached address, exit refuses its own addresses, guard tombstones, DNS
resolve cap, directory LRU eviction).

- Client: the v0.3.188 release binary (`c0mpute 0.3.188`).
- Relays: `scallion_testnet_relay` built from tag `v0.3.188` (d3911df8) on
  seed.vienna, copied to the other hosts by the script.
- Same hosts, addresses, destination, isolated network (community
  bootstrap with only the three relays, mDNS off, relay reservations off)
  and capture method (tcpdump as root over `ssh root@localhost`, read only)
  as the setup below. No port opened, no firewall rule added, no production
  worker, config or data dir touched.
- One harness change: the SOCKS port moved from 47320 to 29320 (below).

| Run | Client | Relays | Result |
|---|---|---|---|
| `v0.3.188` | v0.3.188 release | v0.3.188 tag | did not start: the client exited with "Address in use" (harness, below) |
| `v0.3.188-r2` | v0.3.188 release | v0.3.188 tag | 30 checks pass |

Path at the start, as reported by the client's status: guard `r2` (dev2) >
middle `r1` (seed.vienna) > exit (inference.vienna), three hops on three
hosts. Egress seen by the destination: 152.53.113.127 (inference.vienna).

### Results, `v0.3.188-r2`

| Check | Result | Evidence |
|---|---|---|
| three-hop circuit, exit is the exit host, 3 hosts | pass | path `r2@dev2 > r1@seed.vienna > exit@inference.vienna` |
| HTTP by name through the circuit | pass | 301 from the destination |
| IPv4 literal, IPv6 literal, AAAA-only name (`ipv6.google.com`) | pass | 301, 301, 200, from a client host with no IPv6 |
| no DNS for any destination on the client host | pass | 0 of 253,427 DNS packets named the run tag (control seen 6); 0 queries for `ipv6.google.com` |
| no direct traffic to the destination, no global IPv6 | pass | 0 packets (control seen 10) |
| client sockets only to relays | pass | remotes: the three relay addresses and loopback |
| SOCKS listener loopback only | pass | `127.0.0.1:29320` (and the libp2p listener on `127.0.0.1`) |
| no exit for the port (8080) | pass | SOCKS reply 3, at once |
| exit policy: private address, `localhost` | pass | reply 2 each |
| refusals leak nothing | pass | 0 tagged DNS of 204,651, 0 direct (controls seen) |
| kill middle mid-transfer: stream fails, then refused, no leak, recovers | pass | curl rc 56 24 s after the kill (see below); next request reply 1; 0 tagged DNS, 0 direct; after restart a request works at once (first try) |
| kill guard mid-transfer | pass | curl rc 56 after 23 s; reply 1 after (the client spent 20 s trying to reach the dead guard, then "timed out opening a Scallion link"); no leak; recovers in 2 s with a new guard: path `r1 > r2 > exit` |
| kill exit mid-transfer | pass | curl rc 56 after 19 s; reply 1 after; no leak; recovers in 2 s, path `r1 > r2 > exit` |
| netem: baseline in namespaces | pass | 301 in 1.1 s (the namespace has no route out: a direct curl there fails at once) |
| netem: 150 ms ± 40 ms delay, 5% loss, both directions | pass | 5/5 fetches, 1.1 to 1.8 s |
| netem: 100% loss | pass | reply 1 after 30 s; nothing else happens |
| netem: heal | pass | next request works after 4 s |

### What is different from the 2026-12-07 runs

1. **The link/2 network works end to end across three hosts.** Every
   relay-to-relay and client-to-guard link in this run spoke link/2 (all
   four programs were v0.3.188); circuits built, carried traffic, refused
   and recovered as before. This run does not test a link/1 peer meeting a
   link/2 peer.
2. **The "seconds from kill to curl failing" numbers are not comparable,
   and they do not measure detection.** They were 19 to 24 s for all three
   kills here (2026-12-07 with the fix: middle 5 and 12 s, guard 21 and
   1 s, exit 1 and 1 s). The bytes curl received show why: curl reads at
   its `--limit-rate 150k` and got 5.77 MB (middle), 5.23 MB (guard) and
   4.66 MB (exit), which is about 150 kB/s for the whole 10 s before the
   kill plus the whole 19 to 24 s after it. So curl kept reading data at
   its own rate after the hop was dead. In the guard case the guard was a
   local process on dev2 and was dead, so the roughly 3.5 MB curl read
   after the kill was already on the client host (dev2's `tcp_rmem` allows
   32 MB of socket buffer). The stream ended only after curl had read that
   data. The number therefore measures how much data had arrived before
   the kill, not how fast the client noticed. Why more data arrived ahead
   of curl than on 2026-12-07 is not proven; the link budget changes in
   #832 are a plausible cause. This is a harness weakness, not a fail:
   every stream still failed closed and nothing leaked. The kill test should
   time the last byte, or kill while no data is waiting, to measure
   detection.
3. **The /16 rule from #831 was not exercised.** Hop separation by address
   uses only public addresses, and the hosts reach each other over
   Tailscale (100.64.0.0/10, not public); the namespaced netem client
   reaches every relay through one private forwarder address. So the
   planner had no address blocks here and kept hops apart by peer id only.
   Note for later: on public addresses seed.vienna (152.53.47.37) and
   inference.vienna (152.53.113.127) share 152.53.0.0/16, so with public
   dialing this three-relay testnet could not put `r1` and the exit on one
   path, and so could not build any three-hop path. A public-address run
   needs a relay outside 152.53.0.0/16 for each role.
4. **After the guard kill the client moved to a new guard** (`r1`) and kept
   it after `r2` came back, as the #831 guard tombstones intend: a guard
   dropped for failing is not taken back. The guard file lived in the
   client's scratch home and was removed with it.
5. Netem times were lower than on 2026-12-07 (baseline 1.1 s against
   3.3 s, heal 4 s against 11 s). One run each; no claim from that.

### Harness fix in this run

The first attempt (`v0.3.188`) stopped before any test: the client printed
"Address in use (os error 98)" and exited, so it never heard the relays.
Port 47320 on 127.0.0.1 was the source port of an outbound loopback
connection to a local service on dev2 (`ss` showed `127.0.0.1:3100 <->
127.0.0.1:47320`). 47320 is inside Linux's ephemeral port range
(32768-60999), so on a busy host any outbound connection can hold it; the
script's pre-check looked only at listening sockets. Fix: the default SOCKS
port is now 29320 (below the range) and the pre-check looks at every TCP
socket on that loopback port. Not a bug in the build. The script's `down`
ran on both attempts and removed everything.

Afterwards no `scallion_testnet_relay`, `c0mpute scallion` client or
forwarder process was running on dev2, seed.vienna or inference.vienna, no
test port was listening, no `sc386` namespace existed and the remote test
dirs were empty. The relay build worktree and target on seed.vienna and the
scratch dir on dev2 (logs, pcaps) were removed after this was written.

## Setup (2026-12-07)

| Role | Host | Network | Address used by the test |
|---|---|---|---|
| SOCKS5 client, relay `r2` | dev2 (Buffalo) | ColoCrossing, IPv4 only | 100.79.224.95:47313 |
| relay `r1` | seed.vienna | netcup Vienna | 100.115.66.111:47311 |
| relay `exit` (exit ports 80, 443) | inference.vienna | netcup Vienna, IPv4 and IPv6 | 100.116.140.122:47312 |
| netem client (two namespaces) | seed.vienna | none (namespaces, no route out) | via unix-socket forwarders |

- Relays: `scallion_testnet_relay` (new example in `c0mpute-core`, the
  worker's relay, exit and capability-ad code without the rest of a worker),
  built from this branch. Throwaway identity, data dir and port each,
  started and removed by the script; no production worker, config or data
  dir was touched, and carrying was not turned on anywhere else.
- Isolated network: `C0MPUTE_BOOTSTRAP_MODE=community` with only the three
  relays as peers, mDNS off, relay reservations off. Nothing joined the
  public c0mpute network.
- Reachability: the hosts reach each other over their existing Tailscale
  mesh (100.64.0.0/10 addresses, already allowed by each host firewall). No
  port was opened on any public interface and no firewall rule was added.
  The relay-to-relay links therefore ride WireGuard underneath libp2p.
- Destination: an HTTP server on seed.vienna's public address
  (152.53.47.37:80 and its IPv6), reached by a name unique to each run
  (`<label>.<run tag>.152-53-47-37.nip.io`), so any DNS query for it can be
  found in a capture. Exit egress seen by the destination: 152.53.113.127
  (inference.vienna), not the client's address.
- Captures: tcpdump on every interface of the client host, run as root
  read-only. Each capture has positive controls (a direct lookup of a name
  with its own label, a direct connection to the destination from fixed
  source ports), and a test fails if a control is missing.

## Runs

| Run | Client | Relays | Result |
|---|---|---|---|
| `baseline-0.3.178` | v0.3.178 release binary | branch harness, master relay code | 30 checks pass; apps waited 19 to 24 s after a guard or middle kill (fix 3 below) |
| `branch-fixed` | this branch | this branch | 30 checks pass |
| `branch-kill2` | this branch | this branch | kill tests only: all pass (one harness check failed to read the path before the circuit closed; fixed in the script since) |

Path in both runs, as reported by the client's status: guard `r2` (dev2) >
middle `r1` (seed.vienna) > exit (inference.vienna): three hops on three
hosts.

### Results, `branch-fixed` (the baseline matched except where noted)

| Check | Result | Evidence |
|---|---|---|
| three-hop circuit, exit is the exit host, 3 hosts | pass | path `r2@dev2 > r1@seed.vienna > exit@inference.vienna` |
| HTTP by name through the circuit | pass | 301 from the destination |
| IPv4 literal, IPv6 literal, AAAA-only name (`ipv6.google.com`) | pass | 301, 301, 200, from a client host with no IPv6 at all |
| no DNS for any destination on the client host | pass | 0 of ~258,000 DNS packets named the run tag (control seen 6 times); 0 queries for `ipv6.google.com` |
| no direct traffic to the destination, no global IPv6 | pass | 0 packets (control seen 10) |
| client sockets only to relays | pass | remotes: the three relay addresses and loopback |
| SOCKS listener loopback only | pass | `127.0.0.1:47320` |
| no exit for the port (8080) | pass | SOCKS reply 3, at once |
| exit policy: private address, `localhost` | pass | reply 2 each |
| refusals leak nothing | pass | 0 tagged DNS, 0 direct (controls seen) |
| kill middle mid-transfer: stream fails, then refused, no leak, recovers | pass | curl rc 56 **5 s and 12 s** after the kill (baseline runs: 23, 23, 24 s); next request reply 1; 0 tagged DNS, 0 direct; after restart a request works within 1 to 2 s |
| kill guard mid-transfer | pass | curl rc 56 after 21 s and 1 s (baseline 19 s); reply 1 after; no leak; recovers in 2 to 3 s |
| kill exit mid-transfer | pass | curl rc 56 after 1 s and 1 s (baseline 0 s); reply 1 after; no leak; recovers in 2 to 7 s |
| netem: baseline in namespaces | pass | 301 in 3.3 s (the namespace has no route out: a direct curl there fails at once) |
| netem: 150 ms ± 40 ms delay, 5% loss, both directions | pass | 5/5 fetches, 1.9 to 5.9 s |
| netem: 100% loss | pass | reply 1 after 30 s; nothing else happens (no route exists) |
| netem: heal | pass | next request works after 11 s |

"Refused" after a kill is reply 1, not 3: the dead relay is still listed
(for up to about five minutes after its last ad), so the client tries it and
the build times out. It fails closed either way.

## Found and fixed

1. **Clients picked relays that carry nothing (live network).** A v0.3.178
   client on the public network heard 10 relay descriptors, 3 of them
   advertising exit, all from workers that advertise roles by default but do
   not carry. It pinned three of those workers as guards and its first
   request failed after a 20 s timeout ("timed out opening a Scallion link
   to 12D3KooW...sdNT3kCN", reply 1). Every request would fail this way,
   and guard pinning keeps the dead guards. Fix: a relay that runs the link
   layer adds `"carry": true` to its ad, the directory records it, and the
   client builds only through carrying relays. With the fix, the same check
   reports `relays_known 10, relays_carrying 0, exits_known 0` and refuses
   at once with reply 3.
2. **The client was reachable at a public address.** The v0.3.178 client
   reserved a slot on a public circuit relay (log: "relay: reservation
   accepted; reachable through it") and listened on a public `p2p-circuit`
   address, while the docs said it listens on loopback only and advertises
   nothing. Fix: `NetworkConfig::without_relay_reservations()`, used by the
   client. Checked: 0 reservations with the fix (1 or 2 per start before).
3. **Apps hung after a relay died.** When a circuit closed, the client
   said goodbye to the guard (a destroy cell and a stream close, each with a
   write timeout) before telling the app's streams, so a SOCKS connection
   stayed open for up to about 20 s after its circuit was gone. Fix: end the
   streams first. Middle kill across hosts: 23 to 24 s in three runs
   before, 5 s and 12 s in two runs after. The in-process test
   `a_relay_dying_mid_stream_ends_the_app_connection_promptly` guards the
   behaviour but passes on the old code too: the hang showed only across
   real hosts, so the evidence for this fix is the multi-host run.
4. Docs: the leak-check procedure said the client fetches
   `c0mpute.com/bootstrap.json` at start; it does not (only with
   `C0MPUTE_BOOTSTRAP_FETCH=1` or `C0MPUTE_BOOTSTRAP_URL`).

Test-harness lessons, recorded so the next run does not repeat them:
Ubuntu's tcpdump AppArmor profile refuses to open pcap files outside a few
paths, and `tcpdump -r file` prints only "tcpdump: file: Permission denied",
which once made every packet count read as 0 (now read through stdin, with
controls); a backgrounded `cd dir && cmd &` over ssh keeps the session open
through its subshell; `pkill -f <pattern>` run inside `ssh host '<cmd>'`
matches the remote shell running it.

## Still open

- **How fast a hop's death reaches the app is still not measured.** The
  numbers above (guard: 21 s in one run, 1 s in the next; middle: 5 s and
  12 s; 19 to 24 s on 2026-12-08) timed a rate-limited curl, which kept
  reading data that had arrived before the kill, so they mix detection with
  buffering. The stream always failed closed and nothing leaked. The
  harness now has the last-byte timestamp and the client-side logging this
  list asked for (section "Changes since the last run"), but **it has not
  been run across hosts**, so there is no new number and the cause of the
  spread is not established. What reading the code says, to be checked
  against that run:
  - The client learns that a circuit is dead in three ways only: its link
    to the guard ends (end of stream or error), a `Destroy` arrives from a
    relay that is still alive, or one of its own writes to the guard fails
    or times out (20 s). Each ends the application's streams at once: the
    client tells the streams before it says goodbye to the guard (fix 3
    above).
  - A relay learns that a neighbour is gone when the link to it ends, and
    then destroys the circuits on that link and sends `Destroy` the other
    way at once. A relay process that is killed has its TCP connections
    closed by its kernel, so both neighbours should see the link end within
    a network round trip. If that is what happens on real hosts, the
    probe's two times will be close to each other and to the kill.
  - A hop that vanishes without closing its connections (power loss, a
    partition, a firewall dropping packets) is different. There is no
    circuit-level keepalive, libp2p's ping results are not acted on, and
    yamux and TCP run with defaults. A neighbour notices only when it
    writes to the dead hop (relay write timeout 30 s, client 20 s) or when
    TCP gives up. During a download the client writes only acknowledgements
    for data it received, so when the data stops it writes nothing and can
    wait for as long as TCP does. The kill tests do not cover this case
    (they kill a process); the netem test covers total loss only for new
    requests.
  - **Not fixed.** Closing that gap needs either a keepalive cell on
    circuits (each end sends one when idle and treats silence as a dead
    circuit), which is a new cell type and so a new link protocol version
    after `/c0mpute/scallion/link/2`, or acting on ping failures and
    shorter transport timeouts in the swarm, which would change behaviour
    for every protocol on the node, not only Scallion. Neither was done.
- **A dead relay stays a candidate for up to 150 s** after its last ad (it
  was about five minutes), and a middle or exit that failed one build is
  then skipped behind that guard when another relay can take its place. A
  request that picks the dead relay still fails with reply 1 (it is not
  retried on another path), and with only three relays, as in the runs
  above, there is no other path to take. In-process tests only; not run
  across hosts.
- **More than one exit** and **a hostile relay** are now tested in one
  process (link spec, Tests): the exit in use dies and new streams go out
  through the other exit behind the same guard; a relay that drops,
  reorders or alters a cell, never answers an extend, misdirects it or
  forges the answer. The script accepts several exits. **Neither has been
  run across hosts**, and there is no hostile relay in the multi-host
  harness.
- **The independent-operator bar**: relays run by unrelated operators, on
  networks and hosts we do not control, with someone other than the authors
  running the client and the captures. Also not covered here: a
  browser-based client (DoH, WebRTC), Windows and macOS clients, UDP, a
  hostile relay or several exits across hosts, a hop that vanishes without
  closing its connections mid-stream, and long-running soak tests.
- **Item 6**, an independent security assessment, gates any anonymity
  claim ([review packet](scallion-review-packet.md)).

Raw outputs (results, run log, client and relay logs; pcaps not kept) were
kept on the test machine for the length of the task and then removed with
everything else the script made.
