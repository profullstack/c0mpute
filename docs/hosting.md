# Hosting: static sites kept alive by the network

`hosting` is a default role. Publish a directory of static files once; hosting nodes
keep three copies of it, replace any copy whose node disappears, and every c0mpute
gateway serves it. There is no coordinator anywhere in the path.

```sh
c0mpute hosting publish ./public --name my-site            # first version
c0mpute hosting publish ./public --name my-site            # same name again = new version
c0mpute hosting publish ./public --name my-site --domain blog.example.org
c0mpute hosting ls                                         # sites a gateway knows, with copy counts
c0mpute hosting get <site_id> movies/a.mp4                 # download one file, shows MB/s
c0mpute hosting rm --name my-site                          # take it down (publishes an empty version)
c0mpute hosting release --keep-gib 20                      # a node gives back copies it holds for others
```

`publish` signs the site with your **account key**, seeds it, and stays up until three
hosting nodes hold copies (default wait 10 min; for a large site, 10 min without
progress). The account key is derived on your machine from your c0mpute identity
(`~/.config/c0mpute/chat.key`, HKDF label `c0mpute-hosting-owner-v1`; the identity
private storage and `c0mpute dm` use), so the same `--name` is the same site from every
machine that holds your identity, and c0mpute.com and node operators can never publish
to it. Scripts unlock it with `C0MPUTE_DM_PASSWORD`. Re-deploying is running the same
command again: same name, same site id, same URL, names and domains.

Who signs (`--key`):

- `auto` (default): the owner recorded in the folder's `.c0mpute/site.json`; else this
  machine's key if a site of that name is already live under it (sites from before
  0.3.73); else your account key; else, with no identity on the machine, this machine's
  key (with a note).
- `account` / `machine`: force one.

Publish refuses instead of silently forking a second site when the folder belongs to a
site this machine cannot sign for, and when the name is live only under another key
(`--new-site` overrides). `--move`, run on the machine that owns an older site, publishes
it under your account key and empties the machine-owned copy; the site id changes once,
so repoint its Moshpit name (`moshcode name c0mpute <name> <new id>`) and TXT records.
`rm` signs with whichever of your keys owns the live site. Pushes queued on c0mpute.com
(`c0mpute chat connect hosting`) keep using that node's push identity. Paid sites owned
by the account key name this machine as `payer`, since it is the node that challenges
the holders and settles.

The folder is scanned in place: nothing is copied, and the publisher serves chunks
straight from the files while the network takes its copies, so publishing 50 GiB of
video does not need another 50 GiB of local disk. Hashes of unchanged files are kept in
`<data_dir>/hosting/scan-cache.json`, so running the same command again is quick. That
is also how to resume: if `publish` stops (Ctrl-C, laptop asleep), run it again. The
record already on the network is reused and holders keep every group they have.

The site is then served by every gateway at `http://<gateway>:7777/s/<site_id>/`.
Paths resolve like a static host: `/` and directories map to `index.html`, an
extensionless `/about` tries `about.html` and `about/index.html`, and a `404.html`
is used for misses.

Git repositories ride on the same machinery: see [git hosting](git-hosting.md).

## How it works

| Piece | What it is |
|---|---|
| Site record | `owner` (ed25519 key) + `name` -> `manifest` hash, `seq` (version), `size`, `domains`, signed by the owner. `site_id` = 20 hex of blake3(owner, name), so nobody else can publish under it. Newer `seq` wins. |
| Manifest | Every path with its size, MIME type and 1 MiB chunk hashes. Stored as a chunk itself, pinned by the record. |
| Gossip | Topic `c0mpute/hosting/v1`. Hosting nodes announce what they hold (site, manifest, seq) and their dialable addresses every minute, and re-gossip the records they hold every 5 minutes. Every node builds the same replica map from this. |
| Healing | A site with fewer than 3 live copies: each hosting node ranks the candidates (rendezvous hashing on site id + peer id). The top-ranked ones fetch a copy. A node that stops announcing stops counting after ~200 s and another node takes over. Above 5 copies the lowest-ranked holder lets go. A publisher seeding its own site is a source, not a copy. |
| Serving | Any gateway: local chunks when it holds them, otherwise fetched over libp2p from the fastest live holder (measured round-trip, round-robin among equally fast ones), failing over to the next and then to the DHT. Every chunk is checked against its hash. |

### An announced copy counts once it is proven

Announcing a copy is free: any key can gossip "I hold this site". A node never drops
its own copy on announcements: it first fetches a random chunk from three other holders.

The stricter rules below (an announcement does not fill a slot either, and a drop
needs holders with standing) are **off by default** and turned on with
`[hosting] require_proofs = true` (or `C0MPUTE_HOSTING_REQUIRE_PROOFS=1`). With them
on, while a small site is still being copied its chunks are read constantly, which
voids challenges, so extra hosts can take a copy and keep it for hours. Until that is
settled, the default counts announcements for filling, as every version before did.

- **Filling.** A holder counts toward the three once the node deciding has seen it pass
  a challenge (a random chunk, fetched straight from that peer and checked against its
  hash) within the last 6 hours, or the site's owner or payer signed a passing receipt
  for it in that time. Only the nodes next in line for the site ask (the same top three
  on every node, by the rendezvous ranking), in the background, at most 32 challenges
  per repair round, 4 per peer and 5 per site. While they ask, the announced holders
  keep their slots for one holder TTL (200 s), so slow or briefly unreachable honest
  holders are asked again each round and a healthy site gains no extra copy. After
  that, holders that still have not proven anything stop counting and the next-ranked
  nodes take real copies. Keys that only announce can delay a site's copies by those
  200 s, once; new keys do not restart the clock. A node that has just started knows no
  proofs: it works through its sites at the rate above and takes announced holders at
  their word until a site's turn comes.
- **Dropping.** A node lets a surplus copy go only when at least three other holders
  prove their copy to it at that moment, and each of them has passed its challenges at
  3 or more separate times over at least 6 hours. A surplus copy therefore stays for at
  least 6 hours after it appears. These checks run in the background, a few sites at a
  time: a repair pass starts the copies it has to take first and never waits on
  another node before they are under way, so a node holding many surplus copies
  still takes a new site's copy within a pass or two (about a minute).
- **New sites.** A host looks at a site as soon as it hears its record, without waiting
  for a repair pass, and asks the peer the record came from for the chunks as well as
  the peers that announced the site (a record travels faster than its publisher's
  holding list). While the record is under 5 minutes old a failed copy is tried again
  every 2 to 15 s. A node hands its own records to gossip 100 a second, not all at
  once. A publisher gossips a new record and its holding list again 3, 8, 20 and 45 s
  after publishing (its swarm is seconds old and the first message reaches few peers),
  and a host that takes a copy passes the record on. A site that has just come up short
  lets in the next ranked host after 40 s and one more after 80 s, ahead of the usual
  3 minutes, so a chosen host that does not take its copy costs under a minute.
  That applies to a record heard as new in the last 15 minutes, not to sites that are
  merely short when a node starts. Copies of such sites fetch through their own 32
  slots, apart from the 128 the node's other fetches share, so a backlog of failing
  copies does not hold a new site's first request in a queue.
- **Relays.** A peer with no copy can pass a challenge by fetching the chunk from a real
  holder while it is being asked. If the holder it fetches from is the challenger, the
  challenger sees the chunk being read from its own store during the challenge and does
  not count the answer. A holder also has a rule ready that refuses chunk fetches from
  a peer that announces the same site whole (such a peer has no reason to fetch it);
  it takes effect once the node's chunk server passes the requesting peer to hosting.
  What remains: a peer can relay from a holder other than the challenger, under a
  second key. That costs it the bandwidth of every challenge, for as long as it wants
  to be counted. It can thin a site's honest copies over hours, down to one honest
  holder (which cannot be talked into dropping by peers that hold nothing), but not to
  none. A peer that really stores the site for 6 hours and then deletes it is not a
  relay and is not caught by any of this.

## Limits

| | |
|---|---|
| Site, paid (`--disks`, a v2 record) | 4 TiB |
| Site, free (v1 record) | 4 TiB while hosting is free in the beta (`BETA_FREE_HOSTING`); 64 GiB after |
| Files per site | 10,000,000 |
| One file | 128 GiB |
| Small sites other features publish (ad creatives, app images, podcast shows) | 1 GiB, built in memory |
| [Git repos](git-hosting.md#limits) | 100 GiB; over 1 GiB pushed in parts and striped |
| Node budget | `[hosting] max_bytes`; `0` (default) = automatic, see [What a node holds](#what-a-node-holds-and-how-it-gives-it-back) |
| Free-disk floor | a copy must leave max(10 GiB, 5% of the disk), capped at 50 GiB, free, whatever the budget says |
| Giving space back | see [What a node holds](#what-a-node-holds-and-how-it-gives-it-back) |
| Per owner, per node | none during the beta; after it, 16 GiB of free (v1) sites. Paid (v2) sites have no per-owner limit: their groups spread over every hosting node with room, and the payer pays each holder for the bytes it holds (preferred hosts their agreed share) |

```toml
# ~/.config/c0mpute/config.toml
[hosting]
max_bytes = 0            # 0 = follow the disk; or a fixed number of bytes
sweep     = true         # false: never delete leftovers of sites not held here
```

The budget advertised to d1sks (`max_gib`) is the same number, so `--disks auto` only
picks disks with room for their share of the site.

### What a node holds, and how it gives it back

Site copies live in the node's chunk store, `shards/` under `[storage] root`, next to
everything else the node stores (objects of the storage role, job inputs and results, app
snapshots). `c0mpute storage status` shows the whole directory against `[storage]
cap_bytes`, and what the hosting role holds against its own budget.

**The automatic budget** (`max_bytes = 0`) is half of the disk space that is neither the
reserve nor used by something else:

```
reserve = a fifth of the disk, at least 20 GiB, at most 200 GiB
budget  = (what the node holds + what is free - reserve) / 2
```

It does not move while the node fills it, and a node at its budget still has the reserve
free plus as much again as it holds. A 460 GiB laptop with 128 GiB free gets 18 GiB and is
left with 110 GiB free; an 80 GiB VPS with 50 GiB free gets 15 GiB. (Up to 0.3.176 the
budget was "what it holds plus half the free space above the floor", worked out again for
every copy, so each copy taken raised it and a node filled its disk down to the 5% floor.)
When the rest of the machine fills the disk the automatic budget stops taking copies, and
once less than the reserve is free it gives copies back (by the rule below) until the
reserve is free again or nothing more can safely go. That is also what brings a node that
filled its disk under an older release back to the reserve. A value you set in `max_bytes`
always wins.

**Over the budget.** A node that holds more than its budget (you lowered `max_bytes`,
asked for copies back, or, with the automatic budget, the disk has less than the reserve
free) takes nothing new and lets copies go until it is under it,
most-copied first. A copy goes only when at least two other nodes hand over a chunk of it
the node picks, there and then. The node announces that it no longer holds the copy, keeps
the files one holder TTL (200 s) so nobody is refused meanwhile, and deletes them only if
at least two other nodes still announce the copy by then; if another holder let go at the
same moment it takes the copy back instead. The site is then one copy short and the
network fills it from the two that are left, as it does when a node goes away. Copies the
network has fewer than two others of, and copies the node is a paid (preferred) host for,
are kept however far over the budget that leaves it. It looks at up to eight sites (and
four striped sites) every 400 s.

**Giving copies back on demand** is the holder's command (`hosting rm` is the owner's):

```sh
c0mpute hosting release --keep-gib 20   # hold at most 20 GiB for the network
c0mpute hosting release --keep-gib 0    # give back everything that can be
c0mpute hosting release                 # how far along it is
c0mpute hosting release --cancel        # the budget is as configured again
c0mpute hosting release --json          # the request and the worker's report
```

It writes `hosting/release.json` next to the catalog; the running worker reads it within
a minute, with no restart, and it stands until `--cancel`. It is the same as a lower
`max_bytes`: set that in the config to make it permanent. The worker writes what it holds,
its budget and what the last pass did to `hosting/usage.json` once a minute, which is what
the command and `c0mpute storage status` print:

```
request   hold at most 20.0 GiB (asked 3 min ago)
hosting   holds 117.3 GiB of a 20.0 GiB budget (c0mpute hosting release); reported 40 s ago
          OVER the budget by 97.3 GiB: taking no new copies and giving copies back
          last pass (2 min ago): gave back 6.1 GiB in 9 copies (31.0 GiB since the worker started)
          4.2 GiB waits for two other nodes to prove their copies (asked again every few minutes)
          12.0 GiB is kept: fewer than two other nodes hold it, so letting go could lose it
sweep     last ran 5 h ago: deleted 128344 chunks (117.0 GiB) of sites not held here
```

**Short of disk.** When the disk falls under the store's floor (20 GiB free, or a tenth of
a small disk; `C0MPUTE_STORAGE_MIN_FREE_GB`) for any reason, the node lets go of copies
other nodes also hold, most-held first and then largest, until it is back above it. This
is the emergency rule, so one other holder is enough. It never gives up the last copy of
anything.

**The sweep.** Garbage collection runs when a node lets a site go: a holder TTL after the
announcement it deletes the chunks no other site it holds uses. Chunks could still be
left behind for good: by a copy that failed part way and was never tried again, by a site
taken out of the catalog at startup because one chunk was missing, or by a restart during
that wait. One laptop had 128,344 such files (117 GiB) while the network counted it as a
holder of nothing. Now the worker journals every copy it lets go in the catalog file, so a
restart finishes the job, and 30 minutes after it starts and every 6 hours after that it
sweeps: for every site it knows of and does not hold (or a striped site it holds some
groups of), it deletes the chunks on its disk when all of this is true:

* the site's manifest is on this disk and names the chunk, so the chunk is known to be a
  site's (the sweep never walks `shards/` deleting what it does not recognise: the
  directory is shared with stored objects, job files and app snapshots, which have no
  catalog here);
* no site held here and no copy being received right now uses it (the same pin the
  per-site collection respects: a copy under way skips chunks that are already on disk,
  so they must not be deleted from under it);
* no copy of that site was tried here in the last 24 hours, and the node is not a paid
  host for it;
* at least three other nodes announce the site (for a striped site, that group). When the
  network is short of copies the chunks stay: this node may be the next to take the copy,
  and then it does not have to fetch them again;
* the chunk was written more than 24 hours ago;
* no stored object names the same chunk.

The manifest goes with the last chunk. The log line is `hosting: swept chunks no site
held here uses` with the chunk count, MiB and sites, and the same numbers are in
`hosting/usage.json`. `[hosting] sweep = false` turns the sweep off.

Errors say which limit was hit and what to do (`--disks auto` for a free site over
64 GiB, split the folder above 4 TiB). A hosting node logs the limit that made it
refuse a copy (`over this node's hosting budget`, `disk nearly full`, `per-owner limit`).

## Large sites: striped placement

A site up to 1 GiB is replicated whole, exactly as before. Above that it is
**striped**: its chunks are bucketed by hash into groups, one group per 64 MiB of the
site up to 8,192 groups (512 GiB); a bigger site keeps 8,192 groups and makes each one
bigger (512 MiB at the 4 TiB cap), so a group bitmap on the gossip stays at most 1 KiB.
The count comes from the size in the signed record, and every group is placed on its own:

* The hosting nodes that rank highest for `(site, group)` (rendezvous hashing, the same
  answer on every node) take that group until it has three copies. No node needs the
  whole site; a 50 GiB folder spreads over the whole network.
* Hosting nodes gossip which groups they hold (a bitmap per site) and how many bytes
  they can still take (`room`). Only nodes that announce `room` are counted on for a
  group, and only when they have room for it. A group that stays short for 3 minutes
  brings in the next-ranked node, so a chosen node that cannot take it never stalls it.
* Healing, copy counting, garbage collection, proof-of-storage challenges (a chunk of a
  group the holder says it holds), budgets and the free-disk floor all work per group.
  A node holds each group as soon as it is complete, so a restart resumes group by group.
* Paid sites: preferred hosts take every group when there are at most three of them (a
  paid host holds the whole site), else the three that rank highest per group; each is
  paid for its share (`size x 3 / preferred`). A multi-TiB site therefore needs disks
  with that much room each; `--copies 5` cuts each host's share to 60% of the site.
* `c0mpute hosting ls` and `/hosting/v1/sites` show, for a striped site, `copies` = the
  fewest copies of any group, plus `groups`, `short_groups` and `missing_groups`.
* Striped sites fill a node's budget up to a reserve kept for whole sites (a fifth of
  the budget, at most 16 GiB), so small sites always find room next to multi-GiB ones.

Copies of a whole site count per machine too: two nodes on one box are one copy, a
second node on a box that holds the site is no candidate for it, and it is the first
to let go once the site is over three. A node is a candidate for a site when the room
it announces (in bytes) fits that site, whatever its `full` flag says: a node with
30 MiB left still takes a 64 KiB object. A site that stays short lets in the next
ranked node every three minutes, so a chosen node that never takes its copy does not
hold the slot. `/hosting/v1/sites` lists `holders` for a whole site under three copies,
and `/hosting/v1/peers` shows what a gateway has heard every hosting node announce
(room, `full`, machine, sites held): the facts placement works from.

Manifests: up to 5,000 files and 1 GiB the manifest is one chunk, byte for byte what
older nodes read. Above either, it is a root listing parts (by first path) of at most
4,000 files and 65,536 chunk hashes each, so every part is one chunk fetch even for a
4 TiB site; a gateway fetches only the part a request needs. Every holder of any group
keeps the root and all parts.

Groups are defined over chunk hashes only (the group of a chunk is its hash modulo the
group count), never file contents. A gateway finds the holders of any chunk from the
record alone, and the same layout works for a site whose chunks are ciphertext.

**Older nodes** refuse records over their own cap (256 MiB before v0.3.0, 1 GiB in
v0.3.0 to v0.3.2), so they never see a striped site: they neither hold nor serve it (a
gateway that old answers 404 for it), and they are never counted on for a group because
they do not announce `room`. Sites up to 1 GiB are unchanged and those nodes keep holding
and serving them.

## Streaming and Range requests

Gateways answer `Range` requests on `/s/<id>/...` and on custom domains: `206 Partial
Content` with `Content-Range`, only the chunks the range covers are fetched, and
`Accept-Ranges: bytes` is on every file, so `<video>` seeks. Single ranges of every form
work (`bytes=a-b`, `bytes=a-`, `bytes=-n`); a range past the end is `416`; several ranges
in one request get the whole file. `If-Range` and `If-None-Match` (`304`) use the file's
ETag. Large files stream with 8 chunks of read-ahead instead of being loaded whole first.
Video types: `.mp4`/`.m4v` `video/mp4`, `.webm`, `.mkv` `video/x-matroska`, `.mov`,
`.ogv`, `.m3u8`, `.vtt`, `.srt`, plus the audio types. Media is cached for an hour (the
ETag changes with a new version), HTML for a minute.

## Fast replication

Replication and gateway reads fetch many chunks at once (32 in flight for a copy, 8 of
read-ahead for a stream), each from the holder with the lowest expected wait (its measured
time per chunk times the requests already queued on it), so every holder of a group serves
part of a copy at the rate it can. A request slow for that peer is hedged to the next best
holder and the first answer wins; a failed holder is retried elsewhere and sorts last until
it answers again. Requests ride the existing libp2p connection (one yamux stream each). A
new holder of a group pulls from all of its holders and the publisher at once; holders that
finish a group become sources for it straight away.

Chunks travel on `/c0mpute/chunk-fetch/2.0.0`, which sends them as CBOR byte strings.
Version 1 sent an array of integers, about 1.9x the bytes, and is still used with peers
that do not speak 2. Chunk reads no longer run on the swarm's event loop.

c0mpute has no relay, so a node behind NAT (or a firewall that drops its random p2p
port) cannot be dialled. Every hosting node and publisher now keeps itself connected to
the hosting peers that announced a public address, so those peers can fetch the copies it
holds, or the site it is publishing, over that connection. Two nodes that both cannot be
dialled still cannot exchange chunks: give at least some hosting nodes a fixed, open p2p
port (`C0MPUTE_P2P_LISTEN=/ip4/0.0.0.0/tcp/<port>` and `C0MPUTE_P2P_EXTERNAL`).

Placement skips nodes that announced less room than a copy needs (whole sites too), so a
full node ranked first no longer leaves a site at zero copies.

`c0mpute hosting get <site> <path>` downloads one file the way a gateway does and prints
the rate (`--sequential` fetches the old way, one chunk at a time, to compare).

`--roles` without `hosting` means the node holds no copies; a gateway still serves
sites by proxying.

## Site origins

A browser treats everything under one scheme, host and port as one origin. Served at
`<gateway>/s/<site_id>/`, every site would share the gateway's origin with every other
site and with the gateway's own APIs: one site's script could read another site's
localStorage and call those APIs as the same origin. Two settings keep sites apart:

```toml
# ~/.config/c0mpute/config.toml
[gateway]
sandbox_shared_sites = true            # the default
site_host_suffix = "sites.example.com" # unset by default
```

**`sandbox_shared_sites`** (default `true`, `C0MPUTE_SANDBOX_SHARED_SITES=0` to turn off).
Pages (HTML, SVG, XML) under `/s/<site_id>/` are sent with

```
Content-Security-Policy: sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads allow-pointer-lock allow-presentation
Referrer-Policy: no-referrer
```

so each page runs in an origin of its own. Scripts, forms and downloads work.
**localStorage, sessionStorage, IndexedDB, cookies and service workers do not** under
`/s/`, and a page's `fetch()` of its own files is a cross-origin request, which is why
every `/s/` response also carries `Access-Control-Allow-Origin: *` and
`Cross-Origin-Resource-Policy: cross-origin` (everything under `/s/` is public and
served without credentials). A site that needs storage or a service worker works on a
custom domain or a per-site host, where none of these headers are sent. Turning the
setting off restores the old behaviour, shared origin included.

**`site_host_suffix`** (unset by default, `C0MPUTE_SITE_HOST_SUFFIX` overrides). With
`site_host_suffix = "sites.example.com"`:

- `https://<site_id>.sites.example.com/` serves that site at `/`, as an ordinary page
  with its own origin.
- On such a host nothing else is served: every other gateway route (storage API, git,
  swarm, `/p/`, `/hosting/v1/...`, another site's `/s/...`) is not reachable there, and
  anything but GET or HEAD answers 404.
- A browser opening `https://<gateway>/s/<site_id>/<path>?<query>` is redirected (307,
  cacheable for 5 minutes) to `https://<site_id>.sites.example.com/<path>?<query>`.
  Requests that are not page navigations (podcast apps, feed readers, `curl`, the CLI,
  the `/p/` loader reading its ciphertext) are answered under `/s/` as before, with the
  sandbox headers above.

The operator has to provide, before setting it:

1. **Wildcard DNS**: `*.sites.example.com` (A/AAAA or CNAME) pointing at the gateway.
   Site ids are 20 hex characters, one DNS label.
2. **Wildcard TLS**: a certificate for `*.sites.example.com` on the proxy in front of
   `:7777` (a DNS-01 ACME challenge; HTTP-01 cannot issue wildcards). The redirect
   always goes to `https://`.
3. **The Host header** passed through by that proxy unchanged (the same requirement as
   custom domains).

Use a suffix that serves nothing else, ideally a separate registrable domain from the
gateway's own name (as with user content elsewhere), so that cookies set for the
gateway's domain are never sent to site hosts.

## Custom domains

1. Publish with `--domain blog.example.org` (repeatable; part of the signed record).
2. Add `TXT _c0mpute-hosting.blog.example.org "site=<site_id>"`.
3. Point `blog.example.org` (A/AAAA) at one or more gateway nodes on port 80/443
   (TLS in front of `:7777`), several for redundancy.

A gateway serves a Host only when both agree: the owner-signed record lists the
domain and the domain's TXT names the site, so neither a site owner nor a domain
owner can hijack the other. TXT answers are looked up over DNS-over-HTTPS and
cached for 10 minutes (2 minutes for a miss).

**Moshpit names**: `moshcode name c0mpute <name> <site_id>` points a Moshpit name at a
site. The Moshpit registry resolves it to a c0mpute edge (moshpit-proxy
`bin/moshpit-c0mpute-edge.ts`) that holds a Moshpit CA certificate for the name and
fetches `/s/<site_id>/` from any healthy gateway, so no DNS check on the gateway is
involved. The public edge is `edge.c0mpute.com`; live example: `alt.2600` is site
`ea0e1f5afde44477e71d` (`http://alt.2600`, `https://alt.2600` with the Moshpit root
installed, `https://alt.2600.pit.world` from the regular web).

## Finding gateways

A gateway whose operator sets `gateway.announce` (its public origin, e.g.
`http://203.0.113.7:7777`) advertises it in its capability ad, and the node board
publishes it as `gateway` on `/api/nodes`. Nothing is advertised without that setting,
and never in private mode. Clients that are not libp2p peers (the Moshpit edge, for
one) use this list to find gateways to fetch sites from.

## Paid hosting: the d1sks marketplace

Free copies are kept by volunteers. To pay hosting nodes to keep your site, pick them
from the [d1sks](https://d1sks.pwa.pit.world/disks?hosting=1) OpenDisk marketplace when
you publish:

```sh
c0mpute hosting disks --country DE,FI                      # what --disks auto would pick
c0mpute hosting publish ./public --name my-site --disks auto
c0mpute hosting publish ./public --name my-site --disks auto \
    --country DE,FI --max-price 0.01 --copies 3
c0mpute hosting publish ./public --name my-site \
    --disks 'country=DE&min_standing=50&max_price=0.01'
```

`--disks` is `auto` or a d1sks query (`country`, `max_price`, `min_gib`, `min_standing`;
unknown keys are refused). `--copies` is how many preferred hosts to pick (1-5, default 3).

**d1sks is discovery only.** `publish` asks it once. It keeps only disks that are c0mpute
hosting nodes (the descriptor has a `c0mpute.peer_id` and `accepts.hosting: true` or the
`hosting` role), drops any that ask more than `--max-price`, sit outside `--country` or
lack room for the site, and ranks the rest: cheapest first, then highest d1sks standing
(unrated last), then most free space, then peer id. The first `--copies` become the
site's **preferred hosts**. The agreed price is the highest ask among them, so each gets
at least what it asks. If d1sks is unreachable or nothing matches, the site publishes as a
plain free site. Placement, proofs, serving and settlement never touch d1sks.

### Record v2

The preferred hosts go into the signed site record:

| Field | |
|---|---|
| `v` | `2` when the record carries marketplace terms; plain sites stay `1`, byte for byte |
| `preferred_hosts` | 1-5 base58 peer ids |
| `price_per_gib_month` | agreed USD price, canonical decimal (`"0.004"`) |
| `payer` | hex ed25519 key that pays; absent = the owner |

A v2 record signs under its own domain (`c0mpute-hosting-v2`), so terms cannot be
stripped or added without breaking the signature. New nodes read v1 and v2. Nodes older
than this release ignore v2 records (they cannot verify them), so a v2 site is held only
by upgraded nodes.

### Placement

Still leaderless, still computed the same way on every node:

1. A preferred host that is live, asks no more than the agreed price (hosting nodes
   gossip their price) and has not lost preference replicates whether or not the site
   already has three copies.
2. The rendezvous fill runs exactly as before and does not wait for preferred hosts, so
   the site reaches three copies even if every preferred host is offline.
3. Once preferred hosts hold copies, free copies above `3 - preferred holders` are
   released one per round, lowest rank first. The total never drops below three.

Two preferred hosts among five nodes settle at three copies: both preferred plus one free.

### Proof of storage

Any node with `hosting.challenge` on asks each holder for one random chunk of the site,
straight from that peer, and checks its blake3 hash. The challenger signs a receipt
(`site, manifest, holder, chunk, ok, rtt, time`) and gossips it on `c0mpute/hosting/v1`.

- `challenge = "own"` (default): the sites this machine's publisher key owns or pays for.
- `challenge = "all"`: also a random sample of everyone else's (a gateway might); at most
  32 challenges per round.
- `challenge = "off"`.

A preferred host loses preference when at least 3 of its latest 5 receipts signed by the
site's owner or payer are failures. Receipts from anyone else are kept and shown but
cannot demote anybody. The site's copies are kept up by the normal fill meanwhile.

This proves the peer returned the right bytes for a chunk it could not predict, within the
timeout. It does not prove the peer keeps its own copy rather than relaying from another
holder; see "An announced copy counts once it is proven" above for what is done about
relays and what is not. A challenger that sees the challenged chunk read from its own
store while it waits for the answer signs no receipt for that challenge.

### Pricing and settlement

The publishing machine's node is the payer. Keep a c0mpute node running there: it signs
the receipts and settles once per `hosting.settle_every_secs` (default a day) over the
window since the last round:

```text
owed = price_per_gib_month x site GiB x (window / 30 days) x passed / challenged
```

counting only receipts signed by the owner or payer. Under half passed, or never
challenged, earns nothing for that window. Amounts are integer micro-USD, rounded down.
Each transfer has an idempotency key (site, holder, window) recorded in
`<storage>/hosting/ledger.json`, so nothing is paid twice; windows never overlap.

Hosting nodes say what they ask and where to be paid:

```toml
[hosting]
price_usd_per_gib_month = 0.004     # in the OpenDisk descriptor and hosting gossip
payout_wallet = "0x..."             # where payers send money
payout_coin   = "USDC_POL"          # CoinPay currency code
challenge     = "own"               # own | all | off
challenge_every_secs = 600
settle_every_secs    = 86400
```

### Settlement switch (off by default)

With `[payments]` off, which is the default, settlement is a dry run: the node logs what it
would pay (`hosting settlement (dry run ...)`) and moves nothing. To pay for real, from the
payer's own CoinPay business wallet:

1. In CoinPay, create a business API key with the `payouts:create` scope on a business
   whose payout wallet holds the coin your hosts want (e.g. USDC on Polygon).
2. Put the key in the node's environment, never in config.toml:
   `export C0MPUTE_COINPAY_PAYOUT_KEY=...` (the variable name is
   `payments.coinpay.api_key_env`).
3. Turn payments on in `~/.config/c0mpute/config.toml`:

   ```toml
   [payments]
   enabled = true
   rail = "coinpay"
   max_usd_per_round = "10"            # hard cap per settlement round
   [payments.coinpay]
   url = "https://coinpayportal.com"
   recipient_email = "you@example.org" # CoinPay files every payout under an email
   ```

4. Restart the node. Each round then calls CoinPay `POST /api/payouts/create` once per
   preferred holder that is owed something and has a payout wallet, up to the cap.

`enabled = true` without the key is an error in the log and settlement stays a dry run.
CoinPay has no balance call for an API key, so the round cap is the spending limit.
Payments move only between the payer and the hosts it chose; c0mpute holds nothing.

## Content policy: a host can refuse labelled sites

A hosting node holds what the network places on it. An operator who does not want to
hold, say, phishing kits subscribes to a labeler and says so
([DIP-0036](../dips/v2.x/0036-layered-moderation.md), layer 1). It is the same
`[moderation]` table the gateway uses for what it serves:

```toml
# ~/.config/c0mpute/config.toml
[moderation]
labelers = [
  { url = "https://threatcrush.com", did = "did:web:threatcrush.com",
    public_key = "IbytqclmwUoFutZJHl526ZFWmg_TAVf7K9LNYuYGr4M",
    appeal = "support@threatcrush.com" },
]
# refuse_replicas = false   # keep the policy to the gateway; hold every copy

[moderation.actions]
malware = "refuse"
phishing = "refuse"
cryptominer = "refuse"
```

Off by default: with no labelers nothing changes. With them, on a node with the
`hosting` role:

- **A new copy** is fetched, its files are put back together from the chunks and
  hashed (labels name a file's SHA-256; hosts store blake3 chunks), and the labelers
  are asked about the hashes, 50 per call. With a scan token (`token_env`) web files
  up to `max_scan_bytes` are sent to the labeler first, as the gateway does. If a file
  has a label whose action is `refuse`, the copy is never held or announced and its
  chunks are deleted.
- **Copies already held** are asked about again every `recheck_secs` (an hour by
  default), since a label can arrive after the copy was taken. A refused copy is let
  go the way a surplus copy is: announced first, deleted one holder TTL later.
- **A refusal is lifted** when the labels behind it are retracted or expire; the node
  is then a candidate for the site again.
- **It fails open.** A labeler that is down or slow never stops a copy; a refusal
  already made stands while its label is unexpired.

The node gossips what it refuses (`{"t":"policy_refusal","refusals":[{site_id,
manifest, labeler, val}]}` on the hosting topic, repeated with every holding
announcement). To every other node it is then not a holder of that version and not a
candidate for it, so the next ranked node takes the copy, and it is not challenged for
it: a refusal is never a failed proof and costs no standing. Nodes older than this
message skip it; they still count the refuser as a candidate, so on a network of mostly
older nodes a refused copy can take longer to be replaced.

The owner sees how many replicas refused and why, never which: `refused` and
`refused_by` on `GET /hosting/v1/sites`, a `refused:` line from `hosting publish`,
and the same on a chat push ([chat-push-hosting.md](chat-push-hosting.md)).

**Striped sites** (over 1 GiB) are held a group of chunks at a time, so a host cannot
put most files back together. `hosting publish` states each file's SHA-256 in the
manifest, with the SHA-256 state after every 1 MiB chunk (`sha256`, `sha256_mid`).
Every hosting node checks each chunk it takes against that chain, policy or not, and a
node with a policy asks its labelers about the stated hashes of the files it holds
chunks of. A chain that does not match the chunks is a manifest that lies about its
files: the node that finds it refuses the site (`c0mpute:manifest` /
`sha256-mismatch`, naming the chunk), and a node with a policy that holds other groups
of it checks that one chunk itself and refuses too. Striped manifests published before
this, and files over 64 GiB, state nothing and are judged only where a host holds a
file whole.

**Refusals are kept** in `refusals.json` beside the catalog, so a restarted node does not
fetch a refused site again to refuse it again.

**Pay.** A holder that refuses a site forfeits what it earned for that site in the
settlement window the refusal falls in: settlement owes it nothing for any window its
refusal overlaps (`forfeited: true` on `GET /hosting/v1/dues`). Windows already
settled are not clawed back.

Not covered: sites this machine's own publisher key owns or pays for (the key it
challenges with, so not with `challenge = "off"`); `warn`, which is a gateway action
only. One operator's policy binds only that operator's node: the
site lives on the others.

## Not yet

Escrow (money held until a window is proven) and proof-of-serve challenges from DIP-0015
are not implemented: payers pay from their own wallet after the fact. Free hosting stays
free.

## Private sites

`c0mpute hosting publish ./dir --name mysite --private` seals the whole site on
this machine and prints a link like `https://gateway.c0mpute.com/p/<id>/#k=<key>`.
Gateways serve a fixed loader page and the ciphertext; the browser decrypts it
with the key after `#`, which is never sent to the gateway. Republishing keeps
the link; `--rekey` invalidates it. See [private storage](private-storage.md).
