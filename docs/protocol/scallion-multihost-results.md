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

## Runs 2026-12-22: link protocol `/c0mpute/scallion/link/3` (keepalives)

What changed since the 2026-12-08 run: the client-side liveness window and
backoff, several exits and the kill probe (2026-12-20, until now tested in
one process only), and link protocol v3, which adds a keepalive frame so
that a hop which vanishes without closing its connections is noticed
([link spec](scallion-link.md#keepalive)).

**Hosts.** Three hosts of one operator, on three networks: apps.buffalo
(Buffalo, also the client), inference.vienna (Vienna) and wiley.losgatos
(a machine on a home connection in California). seed.vienna, used in the
earlier runs, was left out: its load was 43 on 16 cores when the run was
due, and a relay is not started on a host loaded past its core count.
Links ran over the hosts' Tailscale mesh as before. Four relays: `exit`
and `exit2` on inference.vienna (both exits, ports 80 and 443), `r1` on
wiley.losgatos, `r2` on apps.buffalo.

Three things about this setup to keep in mind when reading the numbers:

- **The wiley to inference.vienna hop is a bad link**, and that turned out
  to matter. Tailscale had no direct path between the two and relayed
  through its Nuremberg relay: 15 pings measured 482 to 2256 ms round trip
  (mean 1463 ms) while a transfer was running. Transfers through `r1` ran
  at about 15 to 100 KB/s.
- **Two relays on one host can share a path here.** The client's rule that
  hops must be in different networks (/16) only counts public addresses,
  and Tailscale addresses are not public. Several circuits had their guard
  and their exit on inference.vienna. That is a property of testing over a
  private mesh, not of a public network.
- **inference.vienna's clock was 77 s behind** (not synchronised). The
  kill tests compare a time taken on the killed relay's host with times
  taken on the client's host, so their raw numbers for relays on that host
  are off by that much; the table gives bounds from the client host's
  clock alone. The freeze test was changed after the first run to use the
  client host's clock only.

Binaries came from CI (workflow `scallion-testnet-binaries`: static Linux
x86_64 builds of the client and the `scallion_testnet_relay` example at a
given commit, kept one day), so nothing was compiled on a host. Captures:
tcpdump as root on the client host, with positive controls in every
capture as before. The netem test was not run (its host was seed.vienna).

### Run A: commit `73d6bca3`, keepalive every 2 s, link closed after 7 s

46 results in one pass: 38 pass, 2 fail, 6 informational. Both failures are
explained below; neither is a leak.

| Check | Result |
|---|---|
| Three-hop circuit across the hosts on link/3 | pass: `exit2`@inference.vienna > `r2`@apps.buffalo > `exit`@inference.vienna (two hosts on that path, see above) |
| HTTP by name, IPv4 literal, IPv6 literal, AAAA-only name | pass, all four; egress address seen by the destination: inference.vienna's |
| DNS and direct traffic from the client host during the fetches | 0 of 264,173 captured DNS packets named the test label (control: 6 seen); 0 direct packets (control: 10 seen) |
| Client's sockets | relays, loopback, and **one more: the account server** (c0mpute.com), which the client contacts directly for bandwidth accounting. The check as written before this run failed on it (it predates billing); it now names that address and passes. See [threat model, Bandwidth accounting](scallion-threat-model.md#bandwidth-accounting) |
| SOCKS5 listener | loopback only |
| Fail closed: no exit for the port (reply 3), private address and `localhost` (reply 2) | pass, and the refusals leaked nothing (0 of 212,267 DNS packets, 0 direct) |
| Kill the middle mid-transfer (`r2`, same clock as the client) | stream failed; **last byte 0.05 s after the kill, the application saw the end 0.12 s after it** |
| Kill the guard (`exit2` on inference.vienna) | stream failed; the application saw the end at most 1.6 s after the kill command was sent from the client host (that bound includes about a second of ssh) |
| Kill the exit (`exit2`) | stream failed; the application saw the end at most 4.0 s after the kill command was sent; data that was already past the exit kept arriving until the `Destroy` behind it |
| After each kill | the next request was refused (reply 1), nothing went direct (0 DNS, 0 direct in each capture), and requests worked again 14 s, 10 s and 1 s after the relay was restarted |
| Another exit takes over (new on hosts) | after the exit in use was killed, the first of two requests went out through the other exit, guard unchanged |
| **Freeze the middle** mid-transfer (`r2` stopped with SIGSTOP: nothing closed, the kernel keeps acknowledging) | **the application saw the end 7.3 s after the freeze** (last byte 0.1 s after it), the next request was refused, nothing leaked; after SIGCONT requests worked again in 6 s |
| Freeze the exit (`exit` on inference.vienna) | the application saw the end about 6.5 s after the freeze once the 77 s clock offset is taken out (uncertain by about a second). The script compared the two clocks directly, got 83.7 s and **marked it failed**; that is the comparison the script no longer makes |
| Freeze the guard | **not tested: the transfer ended on its own before the freeze.** See below |

**What the freeze results show.** Before link/3 nothing bounded this case:
a client that was only reading waited until TCP gave up or the circuit
idled out after five minutes. With keepalives every live neighbour closed
its link to the frozen relay after the timeout and the application was
told straight away.

**The failure that mattered: 7 s was too short.** The transfer started for
the guard freeze test ran over `r1`@wiley > `exit`@inference.vienna >
`exit2`, that is, over the relayed link. It moved 300 KB in 20 s, then
nothing arrived for 6.3 s, then the client received a `Destroy`. No relay
had been touched. `r1` and `exit` each counted one more link closed for
silence than the freeze before explains: the link between them had stalled
for the whole timeout in both directions, and each end took the other for
dead. Keepalives travel in the same TCP connection as the cells, so when
that connection stalls (a few lost packets in a row on a link with seconds
of round trip do it) the keepalives stall with it. Before link/3 that
transfer would have crawled on. A keepalive timeout has to be longer than
the stalls of the worst link a circuit is expected to survive; 7 s was
not. The defaults were changed to a keepalive every 5 s and a link closed
after 20 s (four keepalives in a row), and the run was repeated.

### Run B: commit `1e444d65`, keepalive every 5 s, link closed after 20 s

Same hosts and relays, the defaults this change ships with. 49 results in
one pass: 41 pass, 1 fail, 7 informational.

| Check | Result |
|---|---|
| Circuit, fetches by name and by literal, fail-closed refusals | pass, as in run A; first path `r2`@apps.buffalo > `exit2`@inference.vienna > `exit`@inference.vienna |
| DNS and direct traffic from the client host | 0 of 268,343 DNS packets named the test label (control: 6); 0 direct packets (control: 10); during the refusals 0 of 211,842 and 0 |
| Client's sockets | relays, loopback and the account server, named as such |
| Kill the middle (`exit2` on inference.vienna) | stream failed; the application saw the end at most 1.9 s after the kill command was sent |
| Kill the guard (`r2`, same clock as the client) | stream failed; **the application saw the end 0.04 s after the kill** |
| Kill the exit (`exit` on inference.vienna) | stream failed; the application saw the end at most 1.8 s after the kill command was sent |
| After each kill | next request refused (reply 1); 0 DNS and 0 direct packets in all six kill and freeze captures; requests worked again 11 s, 2 s and 10 s after the restart |
| Another exit takes over | **fail, and it could not have passed here**: the exit that was killed left `exit2` as the only other exit, and `exit2` was the client's guard on that circuit. A relay cannot be guard and exit of one path, and the client does not change guard because an exit died, so both requests were refused (reply 1) until the exit was back. Nothing went direct. In run A the guard was `r1` and the other exit took over on the first request |
| **Freeze the middle** (`r2`) | **the application saw the end 20.6 s after the freeze** (last byte within 0.6 s of it); next request refused; requests worked again 20 s after SIGCONT |
| **Freeze the guard** (`exit2`) | the application saw the end between 23.1 and 24.5 s after the freeze: the client checks its guard once per keepalive interval, so its own detection takes up to 25 s |
| **Freeze the exit** (`exit`) | the application saw the end between 19.2 and 20.7 s after the freeze; data already past the exit kept arriving for up to 4.6 s |
| Circuits that ended without being killed or frozen | **none**: the client logged six circuit ends, the three kills and the three freezes. The guard freeze transfer ran over the relayed link (`exit2` > `r1`@wiley > `exit`) and was still running when the guard was frozen |

So with 5 s and 20 s a frozen hop was noticed in 19 to 25 s in all three
positions, and no circuit was cut that should have lived, on a setup where
7 s had cut one. That is one run on one bad link: it shows the longer
timeout was enough here, not that it is enough everywhere.

The kill numbers answer what the 2026-12-08 page could not: when a relay
process is killed, its neighbours see the connection close and the
application is told in well under two seconds (0.04 s and 0.12 s when
relay and client share a clock; the larger bounds contain about a second
of ssh). The 5 to 24 s of the earlier runs were buffering in the
rate-limited curl, not detection.

### Harness changes made for these runs

- `t_freeze`: `chaos.freeze_<role>_*`, the SIGSTOP test above. Timed on
  the client host's clock only: the signal lands between two readings of
  that clock, which bound the time from both sides.
- `SC_KILL_URL` default changed. speed.cloudflare.com answered 403 to
  anything over 50 MB on 2026-12-22, which made every kill test fail with
  "the transfer was not under way" in a first attempt.
- `leak.client_sockets_only_relays` names the account server's addresses
  (`SC_ACCOUNT_HOST`, default c0mpute.com) instead of failing on them.
- Still true from 2026-12-20: several exits in `SC_RELAYS`, the kill probe
  (`scripts/scallion-kill-probe.py`) that reads at full speed and records
  the last byte and the end separately, debug logging of the client's
  circuit ends, and the need for a signed-in account
  (`C0MPUTE_API_KEY`).

Afterwards no relay, client or capture was running on any of the three
hosts and the scratch directories were empty.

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

- **The independent-operator bar**: relays run by unrelated operators, on
  networks and hosts we do not control, with someone other than the authors
  running the client and the captures. Every run on this page is one
  operator's hosts.
- **Item 6**, an independent security assessment, gates any anonymity
  claim ([review packet](scallion-review-packet.md)).
- **The keepalive numbers are a judgment from one bad link.** 7 s cut a
  live circuit; 20 s did not in one run. Neither has been tried on more
  than one slow path, under packet loss made on purpose (the netem test
  was not run on 2026-12-22), or for long.
- **A hop that vanishes is noticed after the keepalive timeout, not
  sooner** (19 to 25 s measured), and a client blocked on a write to its
  guard still waits out its own write timeout (20 s) first.
- **With few exits, the guard can be the only other exit.** Then a dead
  exit means no path until it returns (run B). More relays make this
  rare; nothing in the client avoids pinning an exit-capable relay as
  guard.
- **A dead relay stays a candidate for up to 150 s** after its last ad,
  and a middle or exit that failed one build is then skipped behind that
  guard when another relay can take its place. A request that picks the
  dead relay still fails with reply 1 (it is not retried on another path).
  Across hosts only the exit case was exercised (another exit took over on
  the first request); the 150 s window itself was not timed.
- **A hostile relay** is tested in one process only (link spec, Tests);
  there is none in the multi-host harness.
- Also not covered: the netem test on 2026-12-22, a path with three hosts
  on three public networks (over Tailscale the network rule does not
  apply), a browser-based client (DoH, WebRTC), Windows and macOS clients,
  UDP, and long-running soak tests.
- **The client reports its circuits to the account server.** Not a result
  of these tests but seen by them: see
  [threat model, Bandwidth accounting](scallion-threat-model.md#bandwidth-accounting).

Raw outputs (results, run log, client and relay logs; pcaps not kept) were
kept on the test machine for the length of the task and then removed with
everything else the script made.
