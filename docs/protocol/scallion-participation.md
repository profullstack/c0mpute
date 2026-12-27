# Scallion relay participation (advertise only)

Status: nodes **advertise** Scallion relay roles and verify each other's
descriptors. **Nothing is relayed.** No circuit is built between real nodes,
no stream is opened and no traffic leaves an exit: the link layer, the stream
layer and the exit are not implemented (issue #386). `c0mpute scallion modes`
still reports both client modes as not ready. This is not a VPN and it makes
no anonymity claim.

What this slice adds is the part every later slice needs first: a node says
which relay roles it would take, signs that statement with its identity, and
other nodes keep a verified list of who said what.

Code: `node/crates/c0mpute-net/src/scallion_participation.rs` (roles,
directory), `node/crates/c0mpute-core/src/scallion_node.rs` (config, the
worker's descriptor, the ad field, the local listing),
`node/crates/c0mpute-cli/src/scallion_cli.rs` (commands).

## Defaults

| Role | Default | How it changes |
| --- | --- | --- |
| guard (entry) + middle | **on** for every worker | `c0mpute scallion relay off`, `[scallion] relay = false`, or `C0MPUTE_SCALLION=0` |
| exit | **off** | opt in only: `c0mpute scallion exit on`, `[scallion] exit = true`, or `C0MPUTE_SCALLION_EXIT=1` |

- Exit is never implied by relay participation. A node with exit off builds a
  descriptor with `exit = false` and an empty exit port list.
- Turning relay participation off turns everything off: the node publishes no
  descriptor at all, whatever the exit setting says.
- Private mode (`worker start --private`, `[private] enabled`) publishes no
  capability ad, so it publishes no descriptor either.
- Anything unclear about the exit opt-in leaves exit off: an unrecognized
  `C0MPUTE_SCALLION_EXIT` value, an empty port list, port 0, a port that does
  not parse, or more than 64 ports. The node stays a guard and middle relay
  and logs a warning.

## Config

```toml
[scallion]
relay = true          # advertise guard + middle (default true)
exit = false          # advertise exit too (default false, opt-in)
exit_ports = [80, 443] # only read when exit is on
# operator = "example operator"   # optional label, display only
# family = ["12D3KooW...", "12D3KooW..."]  # other relays you run (mutual)
```

The default exit ports are 80 and 443, chosen conservatively in this slice
(`ExitPolicy` itself has no default list: it requires the operator to name
ports). The port list goes through the same checks as `ExitPolicy::opt_in`.

`operator` is a printable ASCII label of at most 64 bytes that rides in the
descriptor. It is **display only**: it is shown in listings and never used to
keep the hops of a path apart. Until #386's internal review it was, and a
guard that copied the honest majority's label made every honest middle and
exit "the same operator", so every path behind it used the attacker's own
middle and exit.

### Relay families

Relays run by one operator declare it with a **family declaration**
(`RelayFamily`): a list of at most 8 other relays by peer id, signed by the
relay's own libp2p identity under the domain
`c0mpute/scallion/relay-family/v1\0`, valid for at most a descriptor
lifetime. It is a separate signed object, not a descriptor field, so the
descriptor format is unchanged and every existing descriptor verifies exactly
as before; a relay that publishes no declaration has no family.

Two relays are one family only when **each** one's declaration lists the
other (mutual, as in Tor). One side alone means nothing: anyone can name an
honest relay in its own declaration, but cannot make the honest relay name it
back. The directory keeps a declaration only if it verifies, names the peer
it arrived from, that peer's descriptor is already held, and it is not older
than the one held (`RelayDirectory::accept_family`, `same_family`).

Wire format (big-endian): body `SC1F | version(1)=1 | len(1) peer id |
count(1) | count x (len(1) peer id) | issued_at_ms(8) | expires_at_ms(8)`,
members sorted and distinct, never the relay itself; envelope `SC1G |
len(2) protobuf public key | len(2) body | len(2) signature`.

**Configuring a family.** `[scallion] family = ["<peer id>", ...]` lists
the other relays the operator runs (at most 8; default empty, no family).
A malformed id or too long a list is ignored with a warning. Each relay
must list the others in its own config: one side alone counts for nothing.
The node signs the declaration with its identity key, refreshes it with
the descriptor, and puts it in its capability ad next to the descriptor as
`hardware.scallion.family` (base64). Older nodes ignore the field. An ad
without it means the relay declares no family, and a directory forgets any
declaration it held for that relay.

**How the client uses it.** Before every path choice the SOCKS5 client
hands the planner (`PathPlanner::set_relay_meta`) the verified families from
its directory and the addresses where it has had a **direct libp2p
connection** to a relay (`Libp2pNetwork::connected_addrs`). Addresses a
relay merely lists (identify, DHT) are not used: a relay that could claim
any address could claim the honest relays' networks and exclude them from
paths behind it, the same funnel the label allowed. The client connects
only to its guard and to DHT peers (connecting to every relay would show
each one the client's address), so address separation mostly keeps the
guard's network off the other hops.

### Descriptor v2: reachability (dual publish)

A descriptor has two formats. v1 (`SC1D | version=1 | ...`) is unchanged, so
every existing descriptor and signature is byte for byte as before. v2 adds a
trailing `reachable` byte: whether the relay has a direct (not `/p2p-circuit`
relay-capped) external address. A participating node signs **both** from the
same content and puts them in its ad as `hardware.scallion.descriptor` (v1)
and `hardware.scallion.descriptor_v2` (v2), so a peer on either version has
one it can verify — older nodes read only `descriptor`, newer nodes prefer
`descriptor_v2`. A v1 descriptor carries no reachability claim and is read as
`false` ("unknown"), never a claim of being unreachable. The reachability a
node advertises comes from whether it currently has a direct external
address, refreshed each time it re-advertises.

**How the client uses it.** Reachability is a **self-declared, unverified**
claim, so the planner uses it only as a tiebreaker: among routes of equal
estimated cost, one whose middle and exit both advertise reachability sorts
ahead of one that does not. It never makes a relay eligible or ineligible and
never overrides measured cost, so a false or absent claim cannot stop a
circuit being built or override a genuinely faster path. The intent is to
keep circuits off capped relayed hops, which is what cut downloads mid-stream
in issue #1008; whether to weight it more strongly than a tiebreaker is left
to the independent review and multi-host measurement that must come before
any anonymity claim.

## Environment

For a fleet that does not want to edit a file on every box:

| Variable | Effect |
| --- | --- |
| `C0MPUTE_SCALLION` | `0`/`false`/`no`/`off`: no participation. Any other value: on. Unset: the config decides. |
| `C0MPUTE_SCALLION_EXIT` | `1`/`true`/`yes`/`on`: opt in as an exit. `0`/`false`/`no`/`off`: exit off. Any other value: exit off, with a warning. Unset: the config decides. |
| `C0MPUTE_SCALLION_EXIT_PORTS` | Comma-separated ports, overriding `exit_ports`. Does not opt in by itself. |
| `C0MPUTE_SCALLION_OPERATOR` | Overrides `operator`. |

The environment is read by the worker process, so for a systemd unit it goes
in the unit (`Environment=C0MPUTE_SCALLION_EXIT=1`), not in a login shell.

## Commands

```sh
c0mpute scallion status            # what this node advertises and why; what a running worker reports
c0mpute scallion relay on|off      # guard + middle participation
c0mpute scallion exit on           # opt in as an exit to the configured ports (80,443 by default)
c0mpute scallion exit on --ports 443,8443
c0mpute scallion exit off
c0mpute scallion relays            # relays a running worker has heard, with verified roles
```

`relay` and `exit` write `[scallion]` in the config file. A running worker
keeps advertising what it started with; restart it to apply a change.
`c0mpute status` and `c0mpute status --json` (key `scallion`) show the same
roles.

`status` and `relays` ask the local worker's gateway
(`GET /scallion/v1/relays` on `http://127.0.0.1:7777`, `--gateway` to change
it). The route is read-only and returns only what is already public in
capability ads. It exists on workers with the gateway role (a default role).

## What a worker does

On `c0mpute worker start`, when participation is on:

1. Loads the relay static key from `<config dir>/scallion-relay.key`, creating
   it on first use: 32 random bytes, mode 600, written the same way as
   `identity.key`. It is separate from the identity key, so deleting the file
   rotates the relay key without changing the peer id.
2. Builds a relay descriptor (see [scallion-handshake.md](scallion-handshake.md)):
   peer id, Noise static public key, roles, exit ports, operator label, and a
   validity of 6 hours.
3. Signs it with the node identity.
4. Publishes it inside the capability ad on `c0mpute/cap/v1`, which the worker
   already sends every 60 seconds:

   ```json
   { "hardware": { "scallion": { "v": 1, "descriptor": "<base64 signed descriptor>" } } }
   ```

   The same signed descriptor is reused until less than 3 hours of validity
   remain, then a fresh one is signed, so a listed descriptor never gets close
   to expiry while the node is up.

   A node whose relay is running (the carry opt-in) adds `"carry": true`
   next to the descriptor. The descriptor only says which roles a node
   would take, and every worker advertises guard and middle by default
   without carrying anything; clients build circuits only through relays
   whose latest ad says `"carry": true` (found missing on the live network,
   issue #386 item 5). The flag is not inside the signed descriptor; it is
   in the gossip message the sender signed, and a node that claims it falsely
   only makes circuits through itself fail.

A worker that does not participate sends its ad without the `scallion` field.

## What every node does with descriptors it hears

The capability registry reads `hardware.scallion.descriptor` from each ad and
keeps it only if:

- `SignedRelayDescriptor::verify` accepts it (signature, signer is the named
  peer, inside its validity period, usable Noise key, well-formed roles and
  ports), and
- the peer it names is the peer that signed the gossip message, and
- it is not older than the descriptor already held for that peer (an old
  descriptor, for example from before the operator turned exit off, cannot be
  played back).

The directory is in memory only, holds at most 4096 relays, and forgets a
relay when its descriptor expires, when it has not been heard for 5 minutes,
or when the peer sends an ad without a descriptor. When it is full, a new
relay is not refused: the relay heard least recently is forgotten instead,
preferring one whose ad does not say it carries circuits. A flood of fresh
identities can still push honest relays out, but each comes back with its
next ad. A cap per source network is not applied: the directory does not
know the address an ad came from.

## What this does not do

- It does not relay, forward or exit anything itself. Carrying circuits is
  the link layer's job ([scallion-link.md](scallion-link.md)).
- It does not use the directory to plan or build circuits.
- It does not prove that two relays have different operators. A mutual
  family proves two relays agree they share one; nothing proves that two
  relays do not (a Sybil operator simply declares no family).
- It does not hide who asks for the directory, and it does not design private
  descriptor fetching. Every node hears every ad.
- It does not revoke a descriptor before it expires (6 hours at most here).
- An exit opt-in today only changes what the node advertises. The exit
  itself, with `ExitPolicy` enforcement, abuse handling and consent UX, is
  still to be built and reviewed.

## Tests

```sh
cargo test -p c0mpute-net scallion_participation --locked
cargo test -p c0mpute-core scallion_node --locked
cargo test -p c0mpute-cli scallion --locked
```

They check: the defaults (relay on, exit off); that exit opt-in produces a
descriptor with the exit role and its ports; that exit off never advertises
exit; that participation off produces no descriptor; that a descriptor
round-trips through sign and verify and fails after expiry or tampering; that
the directory refuses a descriptor relayed by another peer, garbage and a
replayed older descriptor; that a family declaration round-trips, is bounded,
fails after expiry, tampering or signing by another identity, counts only
when mutual and cannot be replayed older; that a full directory evicts the
least recently seen relay (non-carriers first) instead of refusing a new one;
that doubtful exit settings leave exit off; and that the relay key file
persists with mode 600.
