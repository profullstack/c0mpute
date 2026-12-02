# Scallion link, stream layers and SOCKS5 client (experimental, v1)

**Status:** implemented and tested in one process, on loopback libp2p swarms.
Off by default. No independent security review, no multi-host, leak or
adversarial testing. **Not a VPN, not production-ready, and no anonymity
claim.** `c0mpute scallion doctor` still reports both client modes as not
ready.

Code: `c0mpute_net::scallion_link` (links, relay, client),
`c0mpute_net::scallion_stream` (stream cells, exit),
`c0mpute_net::scallion_socks` (SOCKS5 client) and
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
unclear environment value leaves it off. A relay started without the exit
opt-in answers every exit request with `NotAnExit`, whatever its descriptor
says.

## Links

Protocol id `/c0mpute/scallion/link/1`, one libp2p stream per link, inside a
connection libp2p Noise already authenticates: the peer id a message arrives
from is the peer that sent it.

```
frame = len(4, big-endian) | LinkMsg            1 <= len <= MAX_FRAME
```

`MAX_FRAME` is the largest encoded `LinkMsg` (a 16 KiB payload cell plus three
layers and headers). A length of 0 or above it closes the link before the body
is read.

Direction follows who opened the stream. A stream a peer opened to us carries
the client side of its circuits (`Create`, forward cells). A stream we opened
to a next hop carries that hop's answers; a `Create` arriving on it is
refused. A client opens its own stream to the guard for each circuit.

## Relay bounds

Every value a peer can make the relay hold or wait for is capped
(`LinkLimits`, defaults shown):

| Bound | Default |
|---|---|
| link streams, total / per peer | 64 / 4 |
| circuits, total / per previous hop | 512 / 16 |
| frames queued per link | 128 |
| exit streams per circuit | 8 |
| handshake timeout (silent link, unopened next hop, unanswered extend) | 20 s |
| idle timeout per circuit | 300 s |
| write timeout per frame | 30 s |

A frame that does not fit its link's queue destroys that circuit instead of
buffering more. Worst-case queued bytes are `max_links * link_queue *
MAX_FRAME`, about 137 MiB at the defaults; per-circuit state is a few hundred
bytes plus, at an exit, at most 8 streams of 16 cells. An extend whose link id
toward the next peer is already in use is refused, so one circuit cannot
capture another's answers.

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
  data.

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
- the stream limit refuses the stream over it and frees a slot on close;
- path selection: three distinct peers, an exit for the port, never the
  client, no shared declared operator.

The exit's connector in these tests answers a public-looking address for the
test hostname and then connects to the loopback echo, so the real exit policy
runs unchanged; a real exit never reaches loopback.

## SOCKS5 client

```
c0mpute scallion start [--port 9150] [--bind 127.0.0.1|::1]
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
- SOCKS5 (RFC 1928), no authentication, `CONNECT` only, to a domain name, an
  IPv4 or an IPv6 address. A domain name goes to the exit as is; the client
  never resolves it. Apps must use remote DNS (`socks5h://`, `curl
  --socks5-hostname`): `curl --socks5` resolves locally before it ever talks
  to the proxy, and nothing on the proxy side can prevent that.
- `BIND`, `UDP ASSOCIATE` and unknown commands get reply 7, unknown address
  types reply 8, an app without the no-auth method gets 0xFF.
- Each connection is a stream on a three-hop circuit. Path: the #383 planner
  needs client-measured link samples and operator, family and ASN data that
  descriptors do not carry, so until live measurement exists a path is a
  uniformly random guard, middle and exit: three distinct peer ids, never the
  client itself, the exit advertising the destination port, and no two hops
  declaring the same operator label (self-declared, not verified).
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

Bounds (`SocksLimits`, defaults): 32 open streams, 64 connections still in
the SOCKS handshake (more are closed at once), 4 circuits of at most 8
streams (the relay's per-circuit cap), a 10 s handshake timeout, 20 s per
circuit build step, 30 s for the exit to answer. A stream over the limit gets
reply 1. Buffers: one 16 KiB read buffer and one window of 16 cells per
stream, at most about 8.5 MiB for all streams together.

## Leak check (for multi-host testing)

The in-process tests show the client sends hostnames to the exit and makes no
connection with no eligible path. They cannot show what leaves a real
machine. Before any multi-host claim, check on the client host, with the
client the only thing running that should use the network:

1. **What the client is expected to send.** Its libp2p connections to relays
   and bootstrap peers (TCP, Noise-encrypted), the bootstrap list fetch from
   `c0mpute.com/bootstrap.json` at start, and nothing else. In particular no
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

## Not done

Live path measurement feeding the #383 planner and a session lifecycle
(circuit rotation, guard pinning), multi-host, leak and chaos tests, padding
or any traffic-analysis defence, a native TUN client, and an independent
security assessment, which gates any anonymity claim.
