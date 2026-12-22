# Scallion Network: threat model (v0.5, draft for review)

**Status:** draft. Written before the data plane exists, so the design can be
checked against it. It has not been reviewed by anyone outside the project.
Scallion is **not a working VPN** and makes no anonymity claim; see
[client modes](scallion-clients.md).

Version this document. A change to a goal, a non-goal or an adversary is a
new version, and the code that depends on it says which version it targets.

v0.2 (issue #386 item 4) adds what path measurement, guard pinning and
circuit rotation reveal and the new weaknesses they bring; see
[Path measurement and guards](#path-measurement-and-guards).

v0.3 (issue #386 item 5) brings the State column up to date with the code
(the handshake, link, stream layer, exit and SOCKS5 client are wired to real
libp2p connections), records what the multi-host leak and chaos runs showed
([results](scallion-multihost-results.md), hosts of one operator only), and
drops a stale weakness (streams and flow control now exist). No goal,
non-goal or adversary changed. Review entry point:
[review packet](scallion-review-packet.md).

v0.4 (issue #386, relay liveness) adds one adversary, liveness steering: a
relay that makes honest relays look dead so that the client stops choosing
them. It became worth naming when the client started to skip a middle or
exit that just failed a build. See
[Relay liveness and backoff](#relay-liveness-and-backoff). No goal or
non-goal changed.

v0.5 (issue #386, link keepalives) records what the keepalive frame of link
protocol v3 shows an observer and what it lets a relay do; see
[Link keepalives](#link-keepalives). No goal, non-goal or adversary changed.
It also writes down a party this document had left out since bandwidth
billing was added (#854): the account server, which sees every circuit's
relays; see [Bandwidth accounting](#bandwidth-accounting).

## What Scallion is for

A client reaches a destination (a website, an API, a shell, a c0mpute worker)
through three independently operated relays: a **guard**, a **middle** and an
opt-in **exit**. The purpose is that no single relay, and no single observer of
one link, can tell both who the client is and what they are talking to.

## Parties

| Party | Sees by design |
|---|---|
| Client | everything about its own circuit |
| Guard | the client's IP address, the middle's identity, timing and volume |
| Middle | the guard's identity, the exit's identity, timing and volume |
| Exit | the middle's identity, the destination, and the content unless the application encrypts it (TLS) |
| Destination | the exit's IP address and whatever the application sends |
| Directory / gossip | which relays exist and what they claim; never who uses them |

## Security goals

1. **Unlinkability against one relay.** A guard alone cannot learn the
   destination. An exit alone cannot learn the client. A middle alone learns
   neither.
2. **Relay authentication.** A client only builds a circuit through relays
   whose Noise key is signed by the libp2p identity it expects. An active
   attacker on the path cannot stand in for a relay.
3. **Forward secrecy.** Stealing a relay's long-lived key later does not
   decrypt traffic recorded earlier.
4. **Integrity and replay protection.** A relay or network attacker cannot
   alter, inject or replay cells without detection.
5. **Fail closed.** No path, a failed handshake or a dead circuit means no
   traffic. Never a direct connection, never a shorter path, never the other
   client mode.
6. **Exit consent.** A node carries exit traffic only if its operator opted
   in, and only to the ports and public addresses its policy allows
   ([exit policy](scallion-exit-policy.md)).
7. **Bounded cost.** A relay's memory, time and bandwidth per circuit and per
   peer are capped, so the network cannot be used to exhaust a relay.

## Not goals

- **A global passive adversary.** Someone who watches both the client's link
  and the exit's link can correlate timing and volume. Low-latency onion
  routing does not defeat this, and Scallion will not claim to.
- **Hiding that you use Scallion.** The guard link is recognisable.
- **Protecting plaintext.** The exit reads anything the application does not
  encrypt.
- **Anonymity from the destination's own identification.** Logging in
  identifies you.
- **Getting around legal requirements.** Sanctions, export controls and
  identity checks a service must perform are out of scope and must not be
  bypassed with this network.

## Adversaries and what answers them

| Adversary | Capability | Answer | State |
|---|---|---|---|
| Curious single relay | reads what it is given | layered encryption; telescoped build so each hop knows only its neighbours; per-link circuit ids | wired over libp2p streams; tested in process and across three hosts of one operator |
| Network attacker on a link | read, drop, inject, replay | Noise NK per hop, AEAD, explicit sequence numbers accepted strictly in order (a drop or swap closes the circuit) | wired; not reviewed |
| Impersonator | answers in a relay's place | descriptor signed by the relay's libp2p identity; handshake bound to the peer id and the link id | wired; not reviewed |
| Later key theft | steals a relay static key | ephemeral-ephemeral key agreement in every handshake | wired; not reviewed |
| Colluding guard and exit | compare timing and volume | guard pinning limits how often a client meets a hostile guard; path selection requires distinct peers and distinct declared operators | guard pinning wired into the SOCKS5 client; operator claims are unverified and ASN is not checked |
| Sybil operator | runs many relays under different labels | not solved. The operator label is display only; mutual signed families only let honest operators keep their own relays apart. Needs measured diversity, stake or reputation | open |
| Label or family capture | copies another operator's label, or names honest relays as its family, to exclude them from paths behind its guard | labels are never used for separation; a family counts only when both relays declare it | fixed (#386 internal review) |
| Liveness steering | a guard or middle fails extends toward honest relays, or an attacker knocks them offline, so the client avoids them and picks the attacker's | the backoff is short (150 s), keyed by guard, never leaves out more than half of the exits or middles behind a guard, puts the reporting middle in backoff with the exit it reported, and never removes the last path; guards have tombstones | wired into the SOCKS5 client; bounded, not prevented: selective denial needs no backoff to work, and there is no path-bias detection |
| Lying relay | advertises speed or roles it does not have, or claims to carry when it does not | routes ranked from the client's own passive measurements, never self-report; exit role only via signed descriptor | wired into the SOCKS5 client; earlier hops can still bias later ones (below) |
| Malicious exit | reads or alters plaintext, attacks the destination | application TLS is the only defence for content; exit policy limits where an exit will connect | exit service enforces the policy (opt-in only) |
| Malicious client | uses relays to attack third parties or the relay | exit policy (ports, public addresses only, no rebinding), per-circuit and per-peer quotas, relay-enforced path length (early cells), abuse handling | policy enforced at the exit; circuit, link and stream caps; loops through honest relays refused; byte quotas and abuse handling open |
| Resource exhaustion | opens circuits, never finishes; floods a shared link | bounded message sizes; per-peer and total link and circuit caps with outbound slots reserved, `Create` rate per peer, per-circuit shares of each link queue (the biggest holder is destroyed), undeliverable-cell counts, idle (refreshed only by authenticated cells), handshake and write timeouts (`scallion_link::LinkLimits`). Bandwidth and byte quotas are still needed | partly; wired |
| Downgrade | forces an older or weaker protocol | one protocol version and one Noise pattern, named in the handshake prologue; no negotiation | implemented |
| Local leak | DNS, IPv6 or an app bypassing the tunnel | SOCKS5 with remote DNS first; TUN with a kill switch later; leak tests gate release | SOCKS5 with remote DNS implemented; multi-host leak checks passed on hosts of one operator; apps that resolve locally or ignore the proxy still leak; no TUN |
| Traffic analysis | cell sizes, counts and timing | not addressed yet. Cells are not padded to a fixed size and there is no cover traffic | open |

## Known weaknesses of the current handshake design

Stated here so a reviewer does not have to find them:

- **Cell size reveals hop position.** Each layer adds a fixed overhead, so a
  link observer can tell the guard link from the exit link by size. Fixed-size
  cells need a different layering and are a later version.
- **A relay knows it is forwarding.** It is told its next hop when asked to
  extend, and so learns whether it is the last hop.
- **Carrying is a claim outside the signed descriptor.** The `"carry": true`
  flag rides in the gossip message the relay signed, not in the descriptor.
  Before it existed (found on the live network in the multi-host runs) every
  default worker looked like a usable guard and middle, and some like an
  exit, while carrying nothing. A false claim only fails circuits through
  the liar.
- **No rekeying.** A circuit uses one set of keys for its life. Circuits must
  be short-lived until rekeying exists.
- **Link-level destroy is unauthenticated.** Any hop can tear a circuit down.
  A hop can always drop traffic anyway, so this is denial of service it
  already had.
- **Private descriptor fetching is not designed.** Workers now publish
  their descriptors in the public capability ad and every node keeps a
  verified list ([scallion-participation.md](scallion-participation.md)), so
  all nodes hear all descriptors. How a client that does not sit in that
  gossip fetches descriptors without revealing which relays it will use is
  still not designed.
- **No revocation.** A stolen relay key is valid until its descriptor expires
  (at most 7 days).
- **Handshake key material is not wiped from memory.** The Noise
  implementation (`snow`) keeps the relay's static private key, ephemeral
  keys and chaining keys in plain arrays and never zeroizes them. Checked in
  the source of 0.9.6 (in use), 0.9.7 and 0.10.3 (latest at the time): none
  of them depends on `zeroize` or implements `Drop` for key state, so
  upgrading does not help. Our own copy of the relay key
  (`RelayStaticKey::to_bytes`) is zeroized, but snow's copies stay in freed
  memory until reused. Someone who can read the process's memory or a core
  dump may recover keys of live or recent circuits. We do not hand-roll a
  replacement; keep core dumps off on relays.
- **The `early` flag is not authenticated.** It sits outside the AEAD, like
  Tor's RELAY_EARLY cell type. A hop can strip it (the extend fails, a denial
  it could cause anyway) or set it (the next relay's own count still caps the
  path).

## Path measurement and guards

What the experimental SOCKS5 client (`scallion_paths`) does, and what it
gives away. None of it has been reviewed.

**What is measured.** Only the client's own circuits, passively:

- the time each handshake step takes to answer while a circuit is built
  (`Create` to the guard, then each `Extend`). Step k is a round trip from
  the client through hops 0..k, so step 0 estimates client to guard and the
  difference of two steps estimates one relay-to-relay edge;
- whether a step answered at all (a missing answer is loss on that edge);
- bytes and duration of streams the user opened, as a throughput lower
  bound for the three relays of that circuit (streams under 64 KiB ignored).

No probe, ping, test stream or extra cell is ever sent, so a relay sees
exactly the traffic it would see from a client that measures nothing.
Measurements live in the client process's memory, expire after an hour, are
capped in number, are never sent anywhere and are gone when the client
stops. Only a summary (how many edges are measured, and each live circuit's
build step times) goes into the client's local `status.json`.

**What the choice reveals.** Measuring costs nothing on the wire, but
choosing by measurement does:

- *Location.* Ranking favours middles and exits close (in network terms) to
  the guard. Because the guard is pinned, the client to guard edge is the
  same on every candidate path and drops out of the ranking: the choice
  reflects the guard's position, not the client's. An exit or destination
  that sees many circuits still learns something about where the guard
  tends to be. Known result for latency-aware onion routing; it is why the
  ranking is softened below and can be switched off.
- *Steering by an earlier hop.* A hop cannot look faster than its network
  path, but it can make others look slower. A guard sees the middle's id and
  can delay `Extend` answers for middles it does not control; a middle sees
  the exit and can do the same to exits. Colluding guard and middle could so
  push the client toward a colluding exit, which is the end-to-end
  correlation the design is meant to make rare. The same hop can fail
  extends outright to the same end (selective denial); Tor's path-bias
  detection for this is **not** implemented.
- *Softening.* A ranked path is drawn at random among all paths within 50%
  of the fastest estimate; 20% of circuits, and every circuit with no fully
  measured path, use a uniformly random middle and exit; edge estimates are
  floored at 1 ms. These limit, and do not remove, both effects above.
  `c0mpute scallion start --uniform-paths` turns ranking off entirely (the
  guard stays pinned).

**Guards.** Pinned as in Tor, for the same reason: the guard sees the
client's address, and a client that picks a new first hop for every circuit
will sooner or later pick a hostile one. Pinning a few guards for weeks
makes the chance of ever meeting a hostile guard roughly the share of
hostile guards, instead of approaching certainty over time.

- Up to 3 usable guards, sampled at random from relays whose verified
  descriptor has the guard role; circuits use the first usable one in
  sampling order, the others are fallbacks.
- Each guard is kept for a random 30 to 60 days so guards do not rotate
  together, then replaced.
- A guard that does not answer is skipped for 10 minutes. One unlisted or
  failing for a day, as seen by the running client, is dropped. While no
  relay at all is heard (start up, network down) nothing is dropped.
- At most 6 guards are ever held. A guard dropped for being unlisted or
  failing stays as a tombstone that still takes one of the 6 places for 20
  days (Tor's removal delay for unlisted guards), or until its own lifetime
  would have ended if sooner, and is persisted with the set. An attacker who
  knocks guards offline therefore makes the client fail closed, not walk
  through more than 6 guards in that window (Tor's guard-discovery concern).
  Until #386's internal review a dropped guard freed its place at once, so
  the bound held only at an instant. Cost: a client whose guards all die
  stays without circuits until a tombstone expires.

**Hop separation.** The hops of one path are distinct relays, never one
mutual family (each relay's signed family declaration lists the other; see
participation), and, where the client knows dial addresses, never in one
IPv4 /16 or IPv6 /32 (private, loopback and link-local addresses are
ignored for this). The self-declared operator label is display only. It
used to separate hops, and a guard that copied the honest majority's label
excluded every honest middle and exit: in the reviewer's test, 200 of 200
paths behind such a guard used the attacker's middle and exit. A one-sided
family claim excludes nobody either. The SOCKS5 client feeds the planner
the families from its directory and only the addresses where it had a
direct connection to a relay, never addresses a relay merely lists (those
would let a relay claim honest networks and exclude them). Since the client
connects only to its guard and DHT peers, address separation mostly keeps
the guard's own network off the middle and exit.
- The set is persisted (`<data dir>/scallion-client/guards.json`, mode
  0600, peer ids and two timestamps each) and outlives the client's
  per-start libp2p identity. Cost of this choice: the same guard sees the
  same client address across restarts, so restarts do not unlink sessions
  at the guard. A guard sees the address anyway; what pinning protects is
  how many relays ever do. Anyone who can read the file learns which guards
  this machine uses.

### Relay liveness and backoff

Two rules keep the client from choosing relays that are gone. Both use
only what the client already sees (ads it hears, its own failed builds),
and both give a hostile relay a small lever, described here.

*Quiet relays.* A relay not heard advertising for 150 s is left out of
path choice (the directory keeps it for five minutes). Whoever can keep a
relay's ads from reaching the client (the relay's own outage, a gossip
partition around the client, an attacker flooding or eclipsing the
client's gossip mesh) removes that relay from the client's paths 150 s
later instead of 300 s later. That lever existed before with a longer
delay; the window does not create it. The time is measured on the client's
clock from when it heard the ad, so a relay cannot stay listed by
post-dating ads. If all relays go quiet the client has no path and
refuses requests (reply 3); it never falls back to a direct connection.

*Backoff after a failed extend.* A middle or exit that did not answer its
extend is skipped behind that guard for 150 s. The client cannot tell why
an extend failed. The hop may be dead; or the hop before it (the guard for
a middle, the guard or the middle for an exit) may have refused to extend,
or sent the extend nowhere. So a hostile guard can make honest middles and
exits look dead, and a hostile middle can do it to honest exits. Without
bounds, each such failure would remove one honest relay from the client's
next choices and steer it toward the attacker's relays faster than chance.

What bounds it:

- **Per guard.** A failure seen through one guard only affects circuits
  through that guard. A hostile guard cannot spoil a relay for the
  client's other guards, and a relay cannot be excluded network-wide: no
  client tells any other what it saw.
- **A floor.** Behind a guard, at most half of the relays that could be the
  exit for the port, and at most half of those that could be the middle,
  are left out at once (rounded down; the latest failures first). The
  attacker can at most double the share of its own relays among the
  candidates for a role, for 150 s at a time, however many extends it
  fails. With one or two honest candidates and the floor at zero or one,
  the backoff does little or nothing.
- **The reporter sits out too.** When an exit did not answer, the middle
  that was asked to extend to it goes in backoff with it. A hostile middle
  that fails an extend toward an honest exit removes itself from the next
  choices along with that exit (when the floor for middles allows, that
  is, with at least two middles behind the guard), so one hostile middle
  can then frame one exit per window, not one per circuit.
- **Never the last path, never another guard.** If the relays left out are
  needed to make any path behind the guard, they are used. The backoff
  never makes the client leave its guard and never turns a possible path
  into a refusal.
- **Short and bounded.** 150 s, 64 entries, in memory only, cleared by a
  completed build.
- **Separation unchanged.** Distinct relays, mutual families and the /16
  and /32 rule are applied to whatever is left, exactly as before.

What is left, honestly:

- A hostile **guard** can already fail every circuit that does not use
  relays it likes (selective denial, in "Steering by an earlier hop"
  above), with or without the backoff: the client stays on its pinned
  guard and builds again. The backoff makes that attack converge faster by
  at most the factor two above. It does not make it possible, and it does
  not stop it. Only path-bias detection (noticing a guard behind which too
  many builds fail, and leaving it) would, and it is not implemented.
- The floor is counted over relays, not operators. An attacker who already
  runs half of the exits gains nothing; one who runs a few among many
  honest ones can, through a hostile guard, roughly double its share of
  that guard's circuits for as long as it keeps failing extends, at the
  cost of visible failed requests (reply 1, counted in `circuit_failures`).
- An attacker who can knock honest relays offline for real does not need
  any of this. The backoff then helps the attacker and the user alike: the
  client stops walking into the dead relay.
- The numbers (150 s, one half, 64) are judgment, not analysis, and have
  not been reviewed.

In-process tests cover the bounds (link spec, Tests). A hostile relay that
fails extends has been tested in one process, not across hosts.

### Bandwidth accounting

The SOCKS5 client and the OpenVPN gateway need a signed-in c0mpute account,
and they talk to the account server (c0mpute.com, `/api/v1/scallion/*`)
**directly, over ordinary HTTPS, outside any circuit**: to read the
account's allowance when they start, and about every 30 s while traffic
flows to report what was carried. A report names the account (its API key),
and for each circuit **the peer ids of its guard, middle and exit and the
bytes it carried**. It does not contain destinations, names or content.

So the account server is a party the table above does not list, and it sees
more than any single relay:

| Party | Sees by design |
|---|---|
| Account server (c0mpute.com) | the account, the IP address the client reports from, when the client is in use, and for every circuit its three relays and its byte count, in half-minute steps |

What follows from that:

- The account server alone cannot see what a client talks to. Together
  with one exit it can: it knows which account used that exit on which
  circuit and when, and the exit knows the destinations. That is a
  two-party link where the goal above speaks of no single relay; the
  account server is not a relay, and it is operated by the project.
- Whoever can read the account server's records or its traffic learns the
  same. The 2026-12-22 multi-host run saw the connection as the one socket
  of the client that did not go to a relay
  ([results](scallion-multihost-results.md)).
- A network observer of the client sees a connection to c0mpute.com while
  Scallion is in use, next to the connection to the guard.
- A client without an account, or one the server refuses, carries nothing:
  it fails closed, it does not go direct.

This is how billing works today, not a defence and not an accident. It is
written here because it bears on every unlinkability statement in this
document, and a reviewer should weigh them with it. Reporting only totals,
or reporting through a circuit, would reduce what the server learns; neither
is designed.

### Link keepalives

Since link protocol v3 each end of a link sends an empty frame when it has
sent nothing for 5 s and closes the link when it has heard nothing for 20 s
([link spec](scallion-link.md#keepalive)). It exists so that a hop that
vanished is noticed in seconds. What it changes for an adversary:

- **An observer of a connection** (the client's network, a relay's
  network) sees, on a link with a circuit and no traffic, one small
  encrypted write about every 5 s in each direction. That is a recognisable
  pattern: it marks the connection as carrying an open Scallion link and
  shows when the link is idle, which an observer could already infer from
  the absence of traffic, and it marks when the link closed. It is not
  padding and hides nothing: keepalives are sent only when nothing else is,
  so traffic volume and timing are exactly as visible as before. Scallion
  still has no defence against traffic analysis (not a goal, see above).
- **A link exists only while it carries a circuit** (plus the handshake
  timeout), so keepalives do not make a relay or client talk to peers it
  would otherwise not be connected to.
- **A hostile relay gains a faster way to end circuits it carries**: going
  silent now ends them after 20 s where it could before hold them until a
  write timed out. It could always end them at once with `Destroy`, so this
  gives it nothing new. It cannot use keepalives to keep a circuit alive
  (they do not refresh the idle timer) or to hide dropped cells (sequence
  numbers catch those).
- **Whoever can delay or drop packets between two hops for 20 s** ends the
  circuits on that link. Before, the same attacker needed a longer
  interruption. Each such failure is one failed stream for the user and,
  through the backoff above when it hits a build, the same bounded steering
  lever. The link is not retried: the next request builds a new circuit.
- **A starved host** does not close links for silence it could not have
  heard: a late check gives every link a fresh window. An attacker able to
  starve a relay's process can therefore delay that relay's detection, not
  cause closures.
- Keepalives are not counted against any per-peer limit. A peer flooding
  them costs the relay a 4-byte read and one queue slot each, the same as
  flooding cells that fail authentication, and gains nothing.

The numbers (5 s, 20 s) are judgment, not analysis, and have not been
reviewed. They were 2 s and 7 s until a multi-host run showed 7 s cutting a
circuit over a slow path whose relays had not vanished
([results](scallion-multihost-results.md)); a longer timeout trades
detection time for fewer of those. Tested in one process (link spec, Tests)
and across three hosts of one operator (results page).

**Circuit rotation.** A circuit takes new streams for 10 minutes after it is
built (Tor's `MaxCircuitDirtiness`); later streams go on a fresh circuit,
through the same guard and a newly chosen middle and exit. Streams already
on a retired circuit are never cut; the circuit closes after its last
stream ends. Rotation limits how much traffic one exit links together; it
does nothing about a single long stream, which stays on one exit for its
whole life.

**Not done.** Path-bias detection (counting extends that fail behind a
guard), ASN diversity, address separation for middle and exit (the client
never connects to them), a cap per source network in the relay directory, stream isolation by
destination (isolation by SOCKS credentials exists, see
[scallion-link.md](scallion-link.md); applications that send no
credentials still share circuits), and any review of the parameters above.

## Release gates that follow from this

A mode may report `ready` only when every row above marked implemented is
wired to real connections and tested across independent hosts, the open rows
that matter for the claim being made are closed or the claim is narrowed to
match, and an independent party has reviewed this document and the code.
`c0mpute scallion doctor` reports the outstanding blockers.

See [handshake](scallion-handshake.md), [architecture](scallion-network.md),
[frames v1](scallion-frames.md) and issue #386.
