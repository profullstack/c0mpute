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

- **How fast a hop's death reaches the app varies** (guard: 21 s in one
  run, 1 s in the next; middle: 5 s and 12 s). The stream always failed
  closed and nothing leaked, but an app can wait up to about 20 s. The cause
  of the spread is not found yet: the in-process test of the same case (guard relay stopped,
  its swarm dropped) ends the app connection in seconds, so the difference
  is likely in how a killed process's libp2p connection closes on a real
  host; needs connection-level logging on the client.
- **A dead relay stays listed** for up to about five minutes, so requests
  in that window time out (reply 1) instead of being refused at once.
- **The independent-operator bar**: relays run by unrelated operators, on
  networks and hosts we do not control, with someone other than the authors
  running the client and the captures. Also not covered here: a
  browser-based client (DoH, WebRTC), Windows and macOS clients, UDP, a
  hostile relay, long-running soak tests, and more than one exit.
- **Item 6**, an independent security assessment, gates any anonymity
  claim ([review packet](scallion-review-packet.md)).

Raw outputs (results, run log, client and relay logs; pcaps not kept) were
kept on the test machine for the length of the task and then removed with
everything else the script made.
