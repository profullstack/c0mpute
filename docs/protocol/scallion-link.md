# Scallion link and stream layers (experimental, v1)

**Status:** implemented and tested in one process, on loopback libp2p swarms.
Off by default. No independent security review, no multi-host, leak or
adversarial testing. **Not a VPN and no anonymity claim.** `c0mpute scallion
doctor` still reports both client modes as not ready.

Code: `c0mpute_net::scallion_link` (links, relay, client) and
`c0mpute_net::scallion_stream` (stream cells, exit).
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

## Not done

SOCKS5 client and `c0mpute scallion start/status/stop`, live path selection,
multi-host and leak tests, padding or any traffic-analysis defence, and an
independent security assessment, which gates any anonymity claim.
