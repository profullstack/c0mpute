# Scallion link, stream layers and SOCKS5 client (experimental, link v2)

**Status:** implemented, tested in one process on loopback libp2p swarms,
and run across three hosts on two networks with leak and chaos checks
([results](scallion-multihost-results.md); all three hosts have one
operator, so this is not the independent-operator bar). Off by default. No
independent security review ([review packet](scallion-review-packet.md)).
**Not a VPN, not production-ready, and no anonymity claim.** `c0mpute
scallion doctor` still reports both client modes as not ready.

Code: `c0mpute_net::scallion_link` (links, relay, client),
`c0mpute_net::scallion_stream` (stream cells, exit),
`c0mpute_net::scallion_socks` (SOCKS5 client),
`c0mpute_net::scallion_paths` (guards, measurement, rotation) and
`c0mpute_core::scallion_client` (`c0mpute scallion start`).
Handshake and cell format: [scallion-handshake.md](scallion-handshake.md).
Threat model: [scallion-threat-model.md](scallion-threat-model.md).

## Turning it on

A worker advertises guard and middle by default, but carries nothing. Carrying
is a separate opt-in:

| Setting | Effect |
|---|---|
| `[scallion] carry = true`, `c0mpute scallion carry on`, `C0MPUTE_SCALLION_CARRY=1` | serve the link protocol and forward circuit cells |
| `[scallion] exit = true` plus carry on | also open exit streams, under the exit policy |
| neither | the link protocol is not even advertised; peers get "unsupported protocol" |

Carrying needs relay participation on and is never on in private mode. An
unclear environment value leaves it off. A node that carries says so in its
capability ad (`"carry": true` next to the descriptor), and clients only use
relays that do: every worker advertises guard and middle by default without
carrying anything, and on the live network some advertise exit too
([participation](scallion-participation.md)). A relay started without the exit
opt-in answers every exit request with `NotAnExit`, whatever its descriptor
says.

## Links

Protocol id `/c0mpute/scallion/link/3`, one libp2p stream per link, inside a
connection libp2p Noise already authenticates: the peer id a message arrives
from is the peer that sent it.

v2 added the `early` flag on cells, which lets relays bound path length, and
strict in-order sequence numbers ([handshake](scallion-handshake.md)). v3
(this version) added the keepalive frame below and changed nothing else.
The versions do not negotiate each other: a v1 node cannot decode v2
messages, and a v2 node closes a link on a keepalive (it reads a length of
0 as a bad frame). So mixed versions fail to build circuits instead of
misreading each other, and every carrying node and every client must run
v3. While a network is part v2 and part v3, a client only builds circuits
through relays of its own version, and fails closed (no path, reply 3, or
a failed build, reply 1) when there are not enough of them.

```
frame     = len(4, big-endian) | LinkMsg        1 <= len <= MAX_FRAME
keepalive = len(4, big-endian) = 0              no body
```

`MAX_FRAME` is the largest encoded `LinkMsg` (a 16 KiB payload cell plus three
layers and headers). A length above it closes the link before the body is
read.

### Keepalive

Each end of a link sends a keepalive when it has sent nothing else on that
link for 5 s, and closes the link when nothing at all, not even a keepalive,
has arrived on it for 20 s. A relay then treats the link as it treats any
closed link: the circuits on it are destroyed, the client side is told with
`Destroy`, and the far side is torn down. A client whose guard goes silent
ends the circuit's streams and builds nothing in its place until the next
request, which takes a new circuit; nothing is sent directly.

### Destroy reason

A `Destroy` carries a one-byte advisory reason so the side that receives it,
and the client beyond it, can log why a circuit went away instead of
guessing. A relay propagates the reason it was given: when the far hop sends
`Destroy`, the relay forwards the same reason back toward the client. The
reasons are `unspecified` (a normal client close, or a peer that predates
the field), `misbehaving` (a hop dropped, reordered or altered cells, or a
circuit outran a protocol limit), `refused` (a relay would not build the
circuit), `extend-timeout` (the next hop did not answer `Create` in time),
`idle`, `queue-full` (a link's send queue overflowed) and `link-closed` (a
neighbour's connection dropped). The reason never changes what the teardown
does; it is for diagnostics and path decisions only. The byte is optional on
the wire, so a peer that does not send it, or that sends a code this node
does not know, is read as `unspecified` rather than rejected.

This is what notices a hop that vanishes without closing its connections
(power loss, a partition, a firewall that starts dropping packets). Before
v3 a neighbour noticed only when it wrote to the dead hop and the write
timed out (30 s at a relay, 20 s at the client), or when TCP gave up; a
client that was only reading could wait until the circuit's idle timeout.
Now each live relay next to it notices within 20 s (plus the relay's 250 ms
check) and the client hears through the hops between; a client whose own
guard vanished checks once per keepalive interval, so it notices within
25 s. Across hosts: 19 to 25 s in all three positions
([results](scallion-multihost-results.md)).

What a keepalive is not:

- It is not authenticated beyond the libp2p connection it travels in, and
  it carries no circuit. A hostile relay can keep answering keepalives while
  it drops cells; the sequence numbers and the idle timeout are what deal
  with that.
- It does not refresh a circuit's idle timer, and it does not count as use
  of a link: a link with no circuit is still closed after the handshake
  timeout, and an idle circuit is still destroyed after 300 s.
- A relay or client that was not scheduled for a while (a starved host)
  does not judge silence across that gap: when its own check comes late,
  every link gets a fresh 20 s. A stalled process therefore delays
  detection; it does not cause false closures.
- A client that is blocked writing to its guard (an upload into a full
  link) still waits out its write timeout before it checks for silence.

The timeout is long on purpose. Keepalives travel in the same connection as
the cells, so on a path that stalls (lost packets on a link with seconds of
round trip, a saturated uplink) they are held up with everything else, and
a short timeout cuts circuits whose relays are all still there. The first
multi-host run of v3 used 2 s and 7 s: a vanished hop was noticed in 7.3 s,
and one transfer over a relayed link with 0.5 to 2.3 s round trips stalled
for 6.3 s and was destroyed by its own relays
([results](scallion-multihost-results.md)). With 5 s and 20 s a link has to
be silent for four keepalives in a row.

A link's first keepalive may come up to 5 s after it opens. Keepalives are
visible to anyone watching the connection as small writes at a steady pace
on an otherwise quiet link; see the
[threat model](scallion-threat-model.md#link-keepalives).

Direction follows who opened the stream. A stream a peer opened to us carries
the client side of its circuits (`Create`, forward cells). A stream we opened
to a next hop carries that hop's answers; a `Create` arriving on it is
refused. A client opens its own stream to the guard for each circuit.

## Relay bounds

Every value a peer can make the relay hold or wait for is capped
(`LinkLimits`, defaults shown):

| Bound | Default |
|---|---|
| link streams, total / inbound / per peer | 64 / 48 / 4 |
| circuits, total / per previous hop | 512 / 16 |
| `Create`s per peer | 20 per 10 s |
| frames queued per link | 96 |
| exit streams per circuit | 8 |
| undeliverable stream cells per circuit | 256 |
| handshake timeout (silent link, unopened next hop, unanswered extend) | 20 s |
| idle timeout per circuit | 300 s |
| write timeout per frame | 30 s |
| keepalive after this long without sending / link closed after this long without hearing | 5 s / 20 s |

Inbound links are capped below the total, so peers opening streams to a relay
can never take the slots it needs to open outbound links and extend circuits.

The `Create` rate is checked before anything else, so a refused `Create`
costs no X25519 operation. Only a message that authenticated refreshes a
circuit's idle timer.

Many circuits share one link (a relay reuses its outbound link to a next
hop). Each link counts how many queued frames belong to each circuit. When a
frame does not fit, the circuit holding the most frames on that link is
destroyed and its queued frames are discarded, not whichever circuit sent
next; so one circuit flooding a shared link destroys itself, not its
neighbours. Worst-case queued bytes are `max_links * 2 * link_queue *
MAX_FRAME` (the factor 2 covers discarded frames still in the channel), about
196 MiB at the defaults; per-circuit state is a few hundred bytes plus, at an
exit, at most 8 streams of 16 cells.

Stream cells a hop cannot act on (data or credit for a stream it does not
hold, `Begin` at a relay that is not an exit, garbage) are counted per
circuit; past 256 the circuit is destroyed. An extend whose link id toward
the next peer is already in use is refused, so one circuit cannot capture
another's answers. A circuit the handshake layer closed (cells dropped or
reordered, too many early cells) is torn down toward both sides.

## Stream layer

Stream cells ride inside circuit `DATA` cells addressed to the exit, so only
the exit reads them.

```
cell = version(1)=1 | kind(1) | stream_id(2) | body

1 Begin      port(2) | host_len(1) | host      client to exit
2 Connected                                    exit to client
3 Data       bytes (1..=16380)                 both ways
4 End        reason(1)                         both ways
5 SendMe     cells(2) (1..=16)                 both ways
```

End reasons: 0 done, 1 exit policy, 2 unreachable, 3 protocol, 4 limit,
5 not an exit, 6 timeout.

Flow control: each side may have 16 unacknowledged data cells per stream; the
receiver returns credit 8 cells at a time with `SendMe`. A side that sends past
its window, or credits more than a window, has the stream ended.

## Exit

On `Begin` the exit:

1. runs `ExitPolicy::precheck` (exit enabled, port allowed, host well formed),
   so a refused request never reaches a resolver;
2. resolves the name itself (the client never resolves);
3. runs `ExitPolicy::approve` on every answer: private, loopback, link-local,
   metadata, CGNAT, documentation and other special-use addresses fail the
   whole request;
4. connects only to the approved addresses and checks the connected peer.

There is no direct fallback anywhere.

## Tests

`scallion_link` tests run a client and three relays as separate libp2p swarms
in one process:

- a circuit builds over real streams; a tap on every byte the guard received,
  forwarded or had delivered contains neither the exit's peer id nor the
  payload; the exit reads the payload and never sees the guard or client id;
- the exit refuses `localhost`, loopback, metadata and private destinations,
  names resolving to them, and closed ports, then still opens a permitted one;
- a relay without the exit opt-in opens nothing; a node that never turned
  carrying on does not serve the protocol as guard or middle;
- per-peer circuit caps, idle timeout end to end, silent-link and silent-extend
  handshake timeouts, oversized frames, and flow control over three windows of
  data;
- `Create`s over the per-peer rate are refused; garbage cells on the guard
  link do not keep an idle circuit alive; two attacker identities holding
  every inbound slot they can get do not stop an honest circuit from
  extending (outbound slots are reserved); and on a full shared link queue
  the circuit holding the most frames is the one destroyed, never an honest
  circuit that sent next (unit test of the queue accounting);
- a hostile relay on the wire. One relay of a live circuit (the guard, then
  the middle) is switched to misbehave after the stream has carried data:
  it drops one cell, sends two cells in the wrong order, or flips one bit
  of a cell, toward the exit or toward the client (twelve cases). In every
  case the stream ends, what the application received is an exact prefix
  of what it sent through the echo (nothing missing in the middle, altered
  or out of order), the client's circuit is closed and opens no further
  stream, and every relay drops the circuit. A relay that never answers an
  extend (guard or middle) fails the build at that hop within the client's
  timeout and the next hop is never contacted. A guard that sends the
  `Create` meant for the middle to another relay, or answers the extend
  itself with a made-up reply, gets no circuit: the other relay refuses a
  handshake made for the middle's key and peer id, and the client does not
  accept a hop that cannot prove it holds the key in the descriptor.

The misbehaviour is a test-only switch on the relay
(`scallion_link::tests::Misbehaviour`, compiled only under `cfg(test)`, as
are the two places in the relay that consult it). It is not in any release
build, the worker or the testnet relay example, and there is no option or
environment variable for it. These tests show that the checks fire for
these behaviours in one process; they are not a search for behaviours
nobody thought of, and they are not a review.

`scallion_socks` tests put the SOCKS5 client on the same kind of client and
three relays, with a TCP echo server on loopback:

- SOCKS5 `CONNECT` by hostname reaches the echo through guard, middle and
  exit; the exit's resolver is asked for the hostname (the client resolved
  nothing); IPv4 and IPv6 literals ride the same circuit; status shows one
  three-hop circuit and its streams;
- no exit, no exit for the port, or no relays at all: reply 3, and nothing
  is resolved, connected or built;
- non-loopback binds are refused; `UDP ASSOCIATE`, `BIND`, unknown commands
  and address types are refused before path selection;
- exit refusals map to SOCKS replies (loopback, metadata, `localhost` and
  names resolving to loopback: 2; an unresolvable name: 4), and the circuit
  still carries a permitted stream afterwards;
- keepalives: the relay at each position in turn stops dead mid-stream
  (it handles and sends nothing more, its connections stay open) while the
  application only reads: the stream ends within the keepalive timeout, the
  circuit takes no new stream, each live neighbour counts a link closed for
  silence and no live relay keeps the circuit; a circuit with no traffic
  for longer than the keepalive timeout still works and no link is closed;
  and a circuit past its idle timeout is destroyed although keepalives are
  flowing;
- the stream limit refuses the stream over it and frees a slot on close;
- path selection: three distinct peers, an exit for the port, never the
  client, no shared declared operator;
- circuit rotation: past its lifetime a circuit is shown retired and takes
  no new stream, the next stream builds a fresh circuit, the stream on the
  retired circuit keeps echoing, and the retired circuit closes only after
  that stream ends;
- a relay that dies mid-stream (guard, middle or exit: relay stopped and
  its swarm dropped) ends the app's connection within seconds, not after the
  circuit's write timeouts, and nothing is reconnected outside a circuit;
- a hostile middle under the SOCKS5 client (relays with one role each, so
  the middle is known): for each of the six ways of tampering with one
  cell, the application's connection ends, what it read is an exact prefix
  of what it sent, the echo server saw exactly the connections the exit
  made (nothing direct, nothing retried), and the next request builds a new
  circuit through the relays;
- a hostile guard that breaks the extend to the middle (never answers,
  misdirects it, forges the answer): reply 1, no circuit, no stream,
  nothing resolved or connected, the guard still pinned, the middle in
  backoff; once the guard behaves the same path works, because a backoff
  may not remove the only path;
- two exits, two guards: the exit a circuit used dies while the relay list
  still names it. Of twelve further requests, each on a fresh circuit with
  a uniformly random exit, at most one fails (the build that walks into the
  dead exit), the others go out through the surviving exit, and every
  circuit uses the guard pinned at the start;
- guard pinning and measurement over live circuits: four circuits in a row
  use one guard, each build reports three step timings, circuits after the
  first are built from ranked paths, an 80 KiB echo gives a throughput
  sample, and the guard set file holds the guard and no measurements.

`scallion_paths` unit tests (no network) cover: build steps to per-edge
round trips (smoothing, jitter floored at 1 ms), a hop that does not answer
as loss on its edge only, expiry and caps on measurements, throughput lower
bounds; guards sampled only from the guard role and never the client,
persisted with mode 0600 and reloaded in order, rotated at the end of their
lifetime, skipped for 10 minutes after a failure and dropped after a day of
failing or being unlisted, never more than `max_sampled` however many are
knocked offline, not dropped while no relay is heard, a corrupt file set
aside; ranked choice following measurements, slack and exploration
spreading paths, unmeasured paths explored, uniform mode never ranking, a
lossy edge losing its rank, and a failed guard moving circuits to the next
pinned guard; and the backoff for a middle or exit that did not answer:
skipped behind that guard until the window ends (ranked and uniform
choice), the guard not blamed, never more than half of the exits or of the
middles left out and the latest failures first, never the only candidate
or the only path (the family rule is not relaxed to make one), no effect
behind another guard, cleared by a completed build, and a bounded table.

`scallion_client` unit tests (in `c0mpute-core`) cover relay liveness: a
relay that stops advertising is still used after one and after two missed
ads, is left out of paths once it has been quiet for 150 s while the
directory still lists it, is used again at its next ad, and is dropped by
the directory's own five-minute rule; with every relay quiet the planner
returns no path.

The exit's connector in these tests answers a public-looking address for the
test hostname and then connects to the loopback echo, so the real exit policy
runs unchanged; a real exit never reaches loopback.

## SOCKS5 client

```
c0mpute scallion start [--port 9150] [--bind 127.0.0.1|::1] [--uniform-paths]
c0mpute scallion status [--json]
c0mpute scallion stop
```

`start` runs in the **foreground** as its own process, not inside the worker:
the worker's gateway answers the public internet on :7777, so neither a
start/stop control nor the client's circuit paths belong on it. The client is
its own libp2p node with a fresh identity on every start (never the worker's
peer id), listening on loopback only, never advertising. It hears relay
descriptors the way a worker does (capability ads, each descriptor verified),
so circuits are possible about a minute after start. It writes
`<data dir>/scallion-client/status.json` every second (peer ids and counters,
no key material), which `status` reads, and exits when `stop` writes a `stop`
file there, or on Ctrl-C. Nothing starts unless you run `start`.

Behaviour:

- Binds loopback only. `--bind 0.0.0.0`, `::` or any other non-loopback
  address is refused before anything is bound.
- SOCKS5 (RFC 1928), `CONNECT` only, to a domain name, an IPv4 or an IPv6
  address. Methods: no authentication, or username/password (RFC 1929)
  used only for stream isolation (below). A domain name goes to the exit as is; the client
  never resolves it. Apps must use remote DNS (`socks5h://`, `curl
  --socks5-hostname`): `curl --socks5` resolves locally before it ever talks
  to the proxy, and nothing on the proxy side can prevent that.
- `BIND`, `UDP ASSOCIATE` and unknown commands get reply 7, unknown address
  types reply 8, an app that offers neither method gets 0xFF.
- **Stream isolation.** When an app offers the username/password method it
  is chosen (also when no-auth is offered too, as Tor does), and any
  username and password are accepted, empty ones included. They are not
  authentication: nothing is compared with them and they give no access
  an app without them lacks. They name an isolation key. Streams with
  different keys never share a circuit; streams with the same key share
  that key's circuits; apps that use no authentication all share one key
  of their own. The client hashes the pair (SHA-256) on arrival and keeps
  only the hash. The key is never logged, never shown in `status` (which
  shows only whether a circuit is isolated and how many keys have
  circuits) and never sent to a relay: it only picks a circuit inside the
  client. Guard pinning is shared by all keys, so every circuit of one
  client still starts at the same guards and comes from one peer id.
  Because the credentials are not checked, any local process that knows
  another app's pair can use that app's circuits.
- Each connection is a stream on a three-hop circuit: three distinct peer
  ids, never the client itself, the exit advertising the destination port,
  and no two hops declaring the same operator label (self-declared, not
  verified). How the hops are chosen and retired is in
  [Paths, guards and rotation](#paths-guards-and-rotation).
- **Fails closed.** No relays, no exit for the port, or fewer than three
  distinct peers: reply 3 and nothing is connected. A circuit that fails to
  build: reply 1. There is no direct connection anywhere, and a failed stream
  is never retried outside a circuit.
- A stream ends when either side closes (the stream layer has no half-close).

Exit refusals map to replies:

| Stream end at the exit | SOCKS reply |
|---|---|
| exit policy (port, private, loopback, link-local, metadata, bad name) | 2 not allowed by ruleset |
| unreachable (no such name, connect failed) | 4 host unreachable |
| timeout | 6 TTL expired |
| not an exit, limit, protocol, circuit closed | 1 general failure |

**Tried again before the app is answered.** Until the SOCKS reply goes out
the app has sent nothing, so a failure can be tried on another circuit
without losing or repeating data. One request uses at most 3 circuits
(`MAX_OPEN_ATTEMPTS`), and none is started more than 30 s after the request
(`RETRY_WITHIN`). It is tried again when a circuit build failed, when the
exit answered "policy", "not an exit" or "limit", and when the circuit broke
or did not answer. It is not tried again when the exit could not resolve or
reach the destination. The same exit is never asked twice and the same three
relays are never built twice for one request; when nothing else is left, the
app gets the reason of the last attempt. Every attempt is a three-hop circuit
of the same isolation key and there is never a direct connection. The cost:
up to three exits, not one, learn the name of a destination that exits
refuse. An open stream is still never moved or retried.

**Order of the pinned guards.** A pinned guard this client has reached at a
public address is used before one it reaches only through a libp2p circuit
relay, because relays cut such connections after 10 minutes or 32 MB, and
every stream on the circuit with them. When every pinned guard is waiting out
the 10 minutes after a failure, the one that failed longest ago is tried
early instead of refusing every request until a wait ends. The pinned set
itself does not change in either case.

Bounds (`SocksLimits`, defaults): 32 open streams, 64 connections still in
the SOCKS handshake (more are closed at once), 4 circuits of at most 8
streams (the relay's per-circuit cap), a 10 s handshake timeout, 20 s per
circuit build step, 30 s for the exit to answer. A stream over the limit gets
reply 1. The 4 circuits are a total for all isolation keys together
(`max_circuits`), and one key may hold at most `max_circuits_per_key` of
them (default 4, so an app without credentials behaves as before). The
total is what bounds the load on relays, however many keys local apps
present. A key at its own limit gives up one of its own idle circuits.
When the total is reached, an idle circuit is dropped to make room, taken
from the key that holds the most. If no circuit is idle the stream gets
reply 1: it is never put on another key's circuit and never connected
directly. So with the defaults, apps with different keys compete for the
same 4 circuits, and a key can be refused while other keys keep all 4
busy. The OpenVPN gateway starts its client with larger limits sized for
its device count ([scallion-openvpn-gateway.md](scallion-openvpn-gateway.md)). Buffers: one 16 KiB read buffer and one window of 16 cells per
stream, at most about 8.5 MiB for all streams together.

## Paths, guards and rotation

Code: `c0mpute_net::scallion_paths`. What this reveals and what it costs:
[threat model, Path measurement and guards](scallion-threat-model.md#path-measurement-and-guards).

**Guard.** The first usable guard of a pinned set (`GuardParams`): up to 3
usable, sampled at random from relays advertising the guard role, each kept
a random 30 to 60 days, skipped 10 minutes after it fails to answer, dropped
after a day unlisted or failing, never more than 6 held. Saved in
`<data dir>/scallion-client/guards.json` (mode 0600, written atomically;
version, then each guard's peer id, sampling time and expiry). An unreadable
file is renamed `guards.json.bad` and a new set is sampled. If no pinned
guard can make a path for the port, the next one is tried; if none can, the
request gets reply 3.

**Middle and exit.** With the guard fixed, the #383 planner
(`rank_routes_with`, rule `Diversity::DeclaredOperator`) ranks every middle
and exit pair that has a fresh measurement on all three edges, by summed
round trip plus a loss penalty (and a bandwidth term when
`payload_hint_kib` is set; 0 by default). One path is drawn at random among
those within 50% of the fastest. 20% of circuits, and any circuit with no
fully measured candidate, take a uniformly random middle and exit instead,
which is also how new relays get measured. `--uniform-paths` turns ranking
off.

**Relays that went quiet.** A relay re-advertises every 60 s and the
directory forgets it five minutes after its last ad. The client stops
choosing it earlier: a relay not heard for 150 s (`RELAY_QUIET_AFTER`, two
and a half advertise intervals: one ad may be lost outright and the next
may arrive 30 s late) is left out of path choice, as guard, middle or
exit. The directory entry stays until the five-minute rule removes it, so
a relay that only missed an ad is never dropped from the directory, and it
is chosen again at its next ad. A pinned guard that is quiet counts as
unlisted until it advertises again. `status` shows the number as
`relays_quiet`. So a relay that dies stays a candidate for at most 150 s
after its last ad, not 300 s.

**A middle or exit that just failed.** When a build fails past the guard
(the middle or the exit did not answer its extend, or the link to it
failed), that relay is not chosen again behind the same guard for 150 s
(`HOP_RETRY_AFTER`), so the next build does not walk into the same dead
relay. 150 s is the liveness window on purpose: a relay that really died
is quiet by the time its backoff ends. The rules that bound it, because
the client cannot tell a dead relay from an earlier hop that refused to
extend to it:

- the table is keyed by (guard, relay). A failure seen through one guard
  never excludes a relay for circuits through another guard;
- when the exit did not answer, the middle that was asked to extend to it
  is put in backoff with it, so a middle gains nothing by reporting honest
  exits dead;
- a floor: of the relays that could be the exit for the port behind that
  guard, and of those that could be the middle, at most half (rounded
  down) are left out at once, the latest failures first. With one
  candidate for a role nothing is left out;
- if leaving them out leaves no path behind that guard, the choice is made
  again with them. A backoff never moves the client to another guard and
  never turns a path that exists into a refusal;
- the hop separation rules (distinct relays, mutual families, /16 and /32)
  apply before and after, unchanged;
- at most 64 entries, the oldest failure dropped first; a completed build
  clears its hops; nothing is saved to disk.

When no eligible path exists the request still gets reply 3 and nothing is
connected. A failed build is still reply 1 for the request that hit it:
the client does not retry a request on another path. Guards keep their own
rule (skipped 10 minutes after not answering, tombstones). What a hostile
relay can still do with this is in the
[threat model](scallion-threat-model.md#relay-liveness-and-backoff).

**Measurement** is passive: the time each build step takes to answer
(`ClientCircuit::build_measured`; dialing the guard is not timed), whether
it answered, and bytes over time of user streams of at least 64 KiB. Edge
estimate: step 0 for client to guard, step k minus step k-1 for the edge
into hop k, floored at 1 ms, smoothed (3/4 old, 1/4 new); a missing answer
counts as loss. Kept in memory for an hour, at most 4096 edges and 1024
throughput figures, never sent or saved.

**Rotation.** A circuit takes new streams for 10 minutes after it is built
(`PathPolicy::circuit_lifetime`). After that it is shown `retired`, the
next stream builds a fresh circuit, streams already on it run until they
end, and a reaper closes it once its last stream has ended. Nothing is cut
mid-flight.

Defaults (`PathPolicy`):

| Setting | Default |
|---|---|
| ranking | on (`--uniform-paths` turns it off) |
| exploration | 20% of circuits |
| slack around the fastest | 50% |
| measurement lifetime | 1 h |
| circuit lifetime for new streams | 10 min |
| guards usable / held at most | 3 / 6 |
| guard lifetime | 30 to 60 days, random per guard |
| guard retry after failure / drop after down | 10 min / 1 day |
| relay left out of paths when not heard for | 150 s (the directory forgets it after 5 min) |
| middle or exit skipped after a failed extend | 150 s, per guard, at most half of a role, at most 64 entries |

`status` adds the selection mode, pinned guards (listed, usable), the number
of measured edges, the rotation period, the number of middles and exits in
backoff (`hops_backed_off`), relays listed but quiet (`relays_quiet`),
circuits built on ranked paths and rotated out, and per circuit its build
step times, how its path was chosen and whether it is retired.

## Leak check (for multi-host testing)

The in-process tests show the client sends hostnames to the exit and makes no
connection with no eligible path. They cannot show what leaves a real
machine. Before any multi-host claim, check on the client host, with the
client the only thing running that should use the network:

1. **What the client is expected to send.** Its libp2p connections to relays
   and bootstrap peers (TCP, Noise-encrypted), and nothing else. (There is no
   HTTPS bootstrap fetch unless `C0MPUTE_BOOTSTRAP_FETCH=1` or
   `C0MPUTE_BOOTSTRAP_URL` asks for one.) The client never reserves a slot on
   a circuit relay, so it is not reachable at any public address. In particular no
   DNS query for any destination and no connection to any destination.
2. **Sockets.** While a few proxied connections are open:

   ```
   ss -tnp | grep c0mpute       # only libp2p peers; never the destinations
   ss -unp | grep c0mpute       # no UDP 53 (and no QUIC unless libp2p uses it)
   ss -ltnp | grep 9150         # 127.0.0.1:9150 (or [::1]), never 0.0.0.0 / [::]
   ```

3. **DNS.** Capture on every interface, then browse through the proxy by name
   (`curl --socks5-hostname 127.0.0.1:9150 https://example.com/`):

   ```
   sudo tcpdump -ni any 'port 53 or port 853 or port 5353' -w dns.pcap
   ```

   Nothing for the destination may appear. Repeat with a name that only the
   test exit can resolve (an entry in the exit's `/etc/hosts`): it must work
   through the circuit and must fail when queried directly on the client.
   systemd-resolved and DoH in browsers can hide queries from a port filter:
   also watch `resolvectl monitor` and turn DoH off in the browser under test.
4. **Direct traffic.** Capture everything that is not a known relay or
   bootstrap peer while fetching a test destination with a distinctive
   address:

   ```
   sudo tcpdump -ni any 'host <destination-ip>' -w direct.pcap
   ```

   It must stay empty on the client host and show traffic only on the exit.
5. **Fail closed.** Stop the exit (or point `start` at a network with no
   exit for the port) and repeat 3 and 4: every request gets reply 3 or 1 and
   both captures stay empty. Same with the exit's policy refusing the port.
6. **IPv6.** Repeat 3 and 4 with an IPv6 destination and with IPv6 turned
   off on the client: the client must not fall back to another family or
   path.

Record the version, commit, hosts and captures with the result. A pass is
evidence for those hosts and that build only; it is not a security review.

`scripts/scallion-multihost-test.sh` automates this (and the chaos tests:
killing each hop mid-transfer, and latency, loss and a blackhole with
`tc netem` on a veth between two namespaces it creates). Every capture has a
positive control, a direct lookup and a direct connection from the client
host, so a capture that sees nothing fails instead of passing. On Ubuntu,
read captures through stdin (`tcpdump -r - < file`): the tcpdump AppArmor
profile refuses most paths and `tcpdump -r file` prints only "Permission
denied". Results: [scallion-multihost-results.md](scallion-multihost-results.md).

## Not done

Leak and chaos tests across independent operators (ours used three hosts
of one operator), a multi-host run that times the liveness window and the
backoff or includes a hostile relay (tested in one process only; several
exits and the keepalive were run across hosts on 2026-12-22),
path-bias detection, verified family or
ASN diversity, stream isolation by destination (isolation exists only by
SOCKS credentials), padding or any traffic-analysis defence, a
native TUN client, and an independent security assessment, which gates any
anonymity claim.
