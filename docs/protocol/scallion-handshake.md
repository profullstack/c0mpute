# Scallion circuit handshake (experimental, link v2)

**Status:** a state machine with unit tests, now carried over libp2p streams
by the experimental, off-by-default link layer
([scallion-link.md](scallion-link.md)). It has had no independent review and
multi-host tests only on hosts of one operator ([results](scallion-multihost-results.md)). **Not a working VPN.** `c0mpute scallion doctor` still
reports both client modes as not ready.

Code: `c0mpute_net::scallion_handshake`.
Threat model: [scallion-threat-model.md](scallion-threat-model.md) v0.1.

It supersedes the key agreement in [frames v1](scallion-frames.md), which used
long-lived relay keys with no authentication and no forward secrecy. The
frames module is kept as the earlier primitive.

## Relay descriptors

A relay that wants to carry Scallion traffic publishes a signed descriptor.

```
body   = "SC1D" | version(1)=1
       | peer_len(1) | peer_id
       | noise_static(32)            X25519 public key
       | roles(1)                    bit0 guard, bit1 middle, bit2 exit
       | n_ports(1) | port(2)*       TCP ports the exit allows
       | op_len(1) | operator        self-declared label
       | issued_at_ms(8) | expires_at_ms(8)

signed = "SC1S" | len(2) public_key | len(2) body | len(2) signature
```

`public_key` is the relay's libp2p public key (protobuf). The signature is by
that key over `"c0mpute/scallion/relay-descriptor/v1\0" | body`. All integers
are big-endian.

A client accepts a descriptor only if:

- the public key hashes to the `peer_id` in the body, and the signature
  verifies;
- `issued_at` is not more than 5 minutes ahead, `expires_at` is in the future,
  and the lifetime is at most 7 days;
- at least one role is set; `exit` comes with at least one port, and ports are
  absent without it;
- the Noise key is not a low-order point.

Verification returns a `VerifiedRelay`. Circuits can only be built from that
type, so an unauthenticated key cannot reach the handshake.

A valid descriptor proves that the peer's identity vouches for the key and the
roles. It does not prove the operator label, that two relays have different
owners, or that the relay is honest.

## Per-hop handshake

`Noise_NK_25519_ChaChaPoly_SHA256`, using the `snow` crate (the Noise
implementation libp2p already uses). No negotiation: one pattern, one version.

- **NK**: the client knows the relay's static key and sends none of its own.
  The relay is authenticated; the client is anonymous to it.
- Message 1 is `e, es`; message 2 is `e, ee`. Both are 48 bytes. Traffic keys
  depend on `ee`, so a relay static key stolen later does not reveal them.
- **Prologue**: `"c0mpute/scallion/handshake/v1" | peer_len | relay_peer_id |
  link_id`. Both sides must agree on which relay and which link the handshake
  is for, or it fails.

After the handshake each side holds one key per direction. Cells carry an
explicit 64-bit sequence number used as the nonce.

## Link messages

Between two adjacent peers of a circuit:

```
"SC2L" | type(1) | link_id(16) | body

1 Create   handshake(48)                        toward the relay being added
2 Created  handshake(48)                        back toward the client
3 Cell     flags(1) | seq(8) | len(4) | ct      one encrypted layer
4 Destroy                                       tear down on this link
```

`link_id` is random and chosen by the client for each link, so the three links
of a circuit carry three unrelated ids.

`flags` bit 0 is `early` (Tor's RELAY_EARLY); every other bit must be zero.
v1 (`"SC1L"`, no flags byte) is not accepted: a v1 message fails to decode,
and the link protocol id moved to `/c0mpute/scallion/link/2`, so v1 and v2
peers refuse each other cleanly instead of misreading cells. The link
protocol is now `/c0mpute/scallion/link/3`, which added a keepalive frame
([link spec](scallion-link.md#links)); the messages on this page are the
same in v2 and v3.

## Layers

The plaintext of every layer starts with a command byte.

Client to hop:

| Command | Body | Meaning |
|---|---|---|
| `0x01` Forward | `seq(8) \| ciphertext` | pass the inner cell to the next hop |
| `0x02` Extend | `link_id(16) \| peer_len \| peer_id \| handshake(48)` | send a `Create` to that peer |
| `0x03` Data | bytes | payload for this hop |
| `0x04` Destroy | none | tear down |

Hop to client:

| Command | Body | Meaning |
|---|---|---|
| `0x11` Relayed | `seq(8) \| ciphertext` | a cell from the next hop |
| `0x12` Extended | `handshake(48)` | the next hop's `Created` |
| `0x13` Data | bytes | payload from this hop |
| `0x14` ExtendFailed | none | the next hop could not be reached |

To reach hop *k* the client encrypts for hop *k*, then wraps one Forward layer
per hop between it and itself. A cell travelling back is encrypted by the hop
that originated it, and each hop nearer the client adds a Relayed layer.

## Building a circuit

1. Client sends `Create` to the guard; the guard replies `Created`.
2. Client sends the guard an `Extend` naming the middle. The guard sends
   `Create` to the middle and returns the reply as `Extended`.
3. Client sends the middle (through the guard) an `Extend` naming the exit.

The guard learns the middle and never the exit. The exit learns the middle and
never the guard or the client. The client checks, before extending:

- the first hop holds the guard role, the second the middle role, the third
  the exit role;
- no peer id and no Noise key appears twice;
- there are exactly three hops.

A relay refuses a second `Extend`, an `Extend` to itself or back to the peer
the circuit came from, and any message "from the next hop" that does not come
from that peer on that link.

## Path length (early cells)

The client's three-hop rule alone does not bind a hostile client, which
could otherwise extend A -> B -> C -> A -> ... through honest relays and
multiply its traffic once per hop (an internal review showed a 30-hop loop
over three relays and 16x amplification). Relays enforce the bound
themselves, as Tor does with RELAY_EARLY:

- the client marks a cell `early` only when it carries an `Extend`;
- a relay forwarding a cell copies its `early` flag to the next hop;
- a relay counts authentic early cells from the previous hop per circuit and
  closes the circuit at the third (`MAX_EARLY_CELLS` = 2 = hops - 1);
- a relay accepts `Extend` only inside an early cell;
- cells toward the client are never early; one that is, is refused.

The first honest relay on the path therefore passes at most two extends, so
no path through it is longer than three hops. The flag is outside the AEAD:
a hop can strip it (the extend then fails, which it could cause anyway) or
add it (the next relay's count still caps it).

A failed extend also uses an early cell. A client may retry an extend while
it has early cells left; after that it must build a fresh circuit.

## Replay and ordering

Links are ordered libp2p streams, so every receiver accepts exactly the next
sequence number per hop and direction. A lower number is a replay and is
refused. A cell that fails authentication is refused and changes nothing, so
an attacker cannot burn numbers. An authentic cell with a higher number means
a hop dropped or reordered cells: the circuit is closed (the relay tears it
down both ways, the client fails it and sends `Destroy`). An authentic cell
always uses its number, even when its command is refused. At the client, an
inner layer that is stale or fails authentication also closes the circuit,
because only a relay can have altered it. Senders never reuse a number and
refuse to continue at exhaustion.

(v1 used a 64-wide sliding window, which let a guard or middle silently drop
or reorder stream data; the stream layer has no sequence numbers of its own.)

## Limits enforced

Payload at most 16 KiB per cell; handshake messages exactly 48 bytes; peer ids
at most 128 alphanumeric bytes; descriptors at most 1 KiB; at most 64 exit
ports. Oversized or truncated input is rejected before allocation.

## Relay limits

The live relay is `c0mpute_net::scallion_link` and its limits are
`LinkLimits` (an earlier, never-wired `scallion_relay::RelayTable` was
removed). What it enforces, defaults shown:

| Limit | Default | Effect |
|---|---|---|
| circuits in total | 512 | further `Create`s are refused |
| circuits per previous peer | 16 | one peer cannot fill the table |
| `Create`s per peer | 20 per 10 s | checked first; a refused `Create` costs no handshake |
| link streams total / inbound / per peer | 64 / 48 / 4 | inbound links never take the outbound slots extends need |
| frames queued per link | 96 | when full, the circuit holding the most frames on that link is destroyed |
| idle timeout | 300 s | the circuit is destroyed toward both sides |
| handshake / extend timeout | 20 s | the client gets `ExtendFailed`; the circuit stays |

The defaults are starting points, not measured values. A link id must be
unique per peer in both directions; an `Extend` that would reuse one fails.
Only an authenticated message refreshes a circuit's idle timer, so garbage
cannot keep a circuit open. When a peer disconnects, every circuit through it
is torn down and the other side is told. Full detail:
[scallion-link.md](scallion-link.md).

## What this does not do

- No transport here. This module sends nothing; `scallion_link` moves the
  messages and `scallion_stream` adds streams and flow control.
- No padding, rekeying or cover traffic.
- No revocation. Descriptor publication in the capability ad and relay key
  persistence are in [scallion-participation.md](scallion-participation.md);
  that slice only advertises and verifies, it relays nothing.
- No bandwidth or byte quotas per circuit; only counts, rates and timeouts.
- No review. The weaknesses we already know are listed in the threat model.

## Tests

```sh
cargo test -p c0mpute-net scallion_handshake --locked
```

A simulated three-relay network checks: a full build and data both ways; that
the guard never sees the exit's id or the payload and the exit never sees the
guard's; distinct link ids; descriptor round-trip, tampering, expiry, wrong
signer and bad content; a relay holding the wrong key; a handshake aimed at a
different peer id; replayed and tampered cells; dropped or swapped cells in
both directions closing the circuit; path rules; extend refusals (including
an extend outside an early cell); a fourth extend and a loop through three
relays refused by honest relays; extend failure and retry; teardown from both
ends; key separation between circuits; and malformed link messages (unknown
flags, v1 magic).

## Next

1. Carry `LinkMsg` over authenticated libp2p streams between real nodes, with
   per-peer circuit limits and timeouts.
2. A stream layer over `Data` (begin, data, end, flow control) and an exit
   that enforces `ExitPolicy`.
3. A loopback SOCKS5 client with remote DNS and no direct fallback.
4. Multi-node tests across independent hosts, then outside review.

Tracks #386.
