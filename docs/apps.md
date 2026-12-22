# Apps: backends on c0mpute

Hosting keeps static sites alive. **Apps** do the same for things that run:
an API, an MCP server, a bot, a worker with a SQLite database. Any container
image that serves HTTP on one port. The network keeps three copies of every
app and runs one of them. Nothing coordinates this.

Need a database? [`c0mpute db`](postgres.md) runs PostgreSQL + pgvector as
an app like this one (DIP 0047).

```sh
c0mpute apps deploy ./api --name api --port 8080 --state /data   # build, publish, run
c0mpute apps secrets set api DATABASE_KEY=...                     # sealed to holders
c0mpute apps ls                                                  # apps a gateway knows
c0mpute apps status api
c0mpute apps logs api                                            # owner only, from any of your machines
c0mpute apps hosts api --add 12D3KooW...                         # change where it may run, no rebuild
c0mpute apps destroy api --yes
```

The app is then served by every gateway at `http://<gateway>:7777/a/<app_id>/`,
and on custom domains (below).

## Who owns an app

An app is owned by your **account key**: an ed25519 key derived on your own
machine from your c0mpute identity (`chat.key`, the one `c0mpute dm` and
private storage use; the same key that owns your [hosting](hosting.md) sites).
The app id comes from that key and the name, so `--name api` is the same app
from every machine that holds the identity. c0mpute.com and node operators
never hold it.

```sh
c0mpute storage key init --backup-to id.backup   # once; copy the identity to your other machines
c0mpute apps deploy ./api --name api             # from the laptop
c0mpute apps logs api                            # from the server: same app
c0mpute apps deploy ./api --name api             # from CI: a new version of it
c0mpute apps destroy api --yes                   # from anywhere
```

The identity is unlocked with its password: a prompt on a terminal,
`C0MPUTE_DM_PASSWORD` without one (CI, `git push`, `c0mpute apps mcp`).

| What | Where it lives |
|---|---|
| Owner key | Derived from the identity (HKDF, `c0mpute-hosting-owner-v1`). Never stored. |
| App key (encrypts state snapshots) | Derived from the identity per app name (HKDF, `c0mpute-apps-app-key-v1` + name). Never stored on the network; any machine with the identity rebuilds it. |
| Secret env values | On the machine they were set on (`<data_dir>/apps/owner/<name>.json`, mode 0600), and sealed on the holders. **They do not follow the identity.** Run `c0mpute apps secrets set` on a machine before you deploy from it; what is set there replaces what the app had. A first deploy from a machine with no secrets set, of an app that is running with some, is refused instead of dropping them. |
| Last record deployed from here | `<data_dir>/apps/owner/<name>.json`, so `status` and `logs` know the id without asking. |

Logs and secrets are owner-only: a holder answers only the owner's libp2p
peer. For those calls the CLI joins the network *as* the account key, so the
holder's check passes from any of your machines and nothing changed on the
holders (nodes on older versions serve account-owned apps as they are). Run
one owner command per identity at a time: two processes on one peer id
disturb each other's connections.

`--key auto|account|machine` (on `deploy`, `logs`, `destroy`) picks the key.
`auto`, the default, keeps the owner of an app deployed from this machine,
else uses the account key, else (no identity here, or no way to unlock it)
this machine's key with a note. An app is never silently forked under a
second key: if the name was deployed here under another owner, the command
says so and stops.

### Apps deployed before the account key

An app deployed under a machine's key keeps its id, its domains and its
state, and that machine keeps deploying, reading logs and deleting it exactly
as before, with no identity needed. To hand it to your account key, on that
machine:

```sh
c0mpute apps deploy ./api --name api --move
```

This deploys the app under the account key and carries its secret env over.
Because the id comes from the owner key, **the app id changes once**:

- Repoint custom domains: `TXT _c0mpute-app.<domain> = "app=<new id>"`.
- Node operators that list your key in `[apps] owners` need the new owner key
  (printed by the move).
- **State does not move.** Snapshots belong to an app id and are encrypted
  with its app key. An app without `state` is replaced: the old one is
  deleted once the new one answers. An app with `state` starts empty under
  the new id and the old one is left running, so you can copy the data over
  (through the app itself) and then delete the old one:
  `c0mpute apps destroy api --key machine --yes`.

Apps deployed through the c0mpute.com cloud node are signed by that node's
key for every account: that path is custodial by nature. Producer-only
control needs your own node and identity.

## git push to deploy

```sh
c0mpute git install                       # adds git-remote-c0mpute next to c0mpute
git remote add c0 c0mpute://api
git push c0 main                          # stores the repo; deploys if c0mpute.toml has [app]
git clone c0mpute://<owner-key>/api       # anyone; works with the owner offline
```

A repository is a hosting site (`git-<name>`) signed by your key (see
[git hosting](git-hosting.md)), so the network keeps three copies and only you
can move a ref. Pushes are fast-forward only unless forced. Turn deploys off
with `git config c0mpute.deploy false`.

`c0mpute.toml`:

```toml
[app]
name = "api"
port = 8080
health = "/healthz"
state = "/data"          # snapshotted to standbys, restored on failover
snapshot_secs = 30
memory_mb = 512
cpus = 0.5
replicas = 3
domains = ["api.example.org"]
# image = "ghcr.io/me/api@sha256:..."   # instead of building the repo

[app.env]
NODE_ENV = "production"
```

## How it works

| Piece | What happens |
|---|---|
| Record | The owner (your account key, above) signs an app record: image, port, public env, state path, replicas, domains. The app id comes from the owner key + name; the highest `seq` wins. |
| Image | `docker build`, then `docker save` and gzip, published as a hosting site signed by the owner (three copies, no registry). Or a digest-pinned registry image (`--pull`). Max 1 GiB gzipped. |
| Placement | Every `apps` node gossips what it holds every 10 s on `c0mpute/apps/v1`. Every node computes the same holders by rendezvous hashing over the live nodes with room. Holders keep their copy, the shortfall is filled, and the surplus lowest-ranked standby lets go. |
| Primary | **Stateful app** (`state` set): one holder runs the container. A live holder claiming primary keeps it (sticky). When two claim it, the higher `(epoch, rank)` wins and the other stops. With no claimant for 35 s, the ready holder with the newest snapshot promotes itself at `epoch + 1`, after it has asked the quiet primary directly and got no answer (a primary that only dropped off gossip keeps the app). A standby that knows it is more than 2 minutes (or 3 snapshot intervals) behind the last snapshot announced keeps trying to fetch it for up to 4 TTLs before it promotes on what it has. A healthy primary does not step down to a node that just took the app over from an older snapshot: it claims the next epoch and the other one stops. **Stateless app** (no `state`): there is nothing to diverge, so every holder that has the image, the secrets and the egress guard runs it at once (all `replicas` copies serve). Every held copy already reserves its `memory_mb`, so this needs no extra room. |
| State | Every `snapshot_secs` the primary pauses the container for a crash-consistent copy, streams the tar into 1 MiB pieces encrypted with the app key using AES-256-GCM, then unpauses it. Pieces are convergent, so unchanged pieces are the same chunks and standbys pull only what changed. The primary keeps each superseded snapshot for at least 5 minutes, so a slow standby can finish fetching it. On failover the new primary restores the newest snapshot. A standby fetches snapshots while its image is still loading. When the owner takes a holder off the host list (`apps hosts --set`), that holder does not drop its copy at once: a primary takes a last snapshot, stops serving, and keeps the copy for up to 10 minutes until a holder on the new list has that snapshot; a holder that already held the app waits for it before it starts. `apps hosts` therefore never takes the running host of an app with state off the list in one step (see [Moving an app with state](#moving-an-app-with-state)). **Recovery point = one snapshot interval**, when standbys are keeping up: `apps status` shows each copy's snapshot and warns about a standby that is behind. A container left paused with no snapshot running (a node restarted mid-snapshot) is resumed by its node after two failed health probes. Files come back with the numeric owners and modes they had, and so does the state directory itself (see [Who owns the state directory](#who-owns-the-state-directory)). |
| Secrets | Secret env plus the app key travel sealed to each holder's X25519 key, as `Seal` gossip and straight to the holder over the `apps.seal` RPC (a holder outside the sender's gossip mesh still gets them). Every holder announces whether it has the secrets its record names; whoever has them seals them to every holder that says it lacks them, new or old: the owner's CLI while it runs, every holder that has them, and the c0mpute worker on the machine the app was deployed from (it reads `<data_dir>/apps/owner/*.json`), so a holder that missed them heals without a redeploy and the owner's CLI can exit. A holder takes a seal from anyone, because what opens must hash to the record's signed `secrets_hash`, which covers the 32-byte app key: only someone who already has the secrets can produce it. The record carries only their blake3. `c0mpute apps reseal <app>` (owner) pushes them to every holder now. |
| Updates | A worker that re-executes (an update or a restart) within the node TTL keeps the apps it ran as primary: their containers are adopted, not killed, so a release does not restart every app on every node. A redeploy whose image or secrets have not reached a holder yet leaves the old version running there, probed and snapshotted, until the new one can start. |
| Health | A primary that passed a health probe and then fails 6 in a row (about 30 s) hands over when a standby could run the current version now (image loaded, secrets in hand): it stops, says it is not ready for a few TTLs, and the standby is elected at `epoch + 1` with the usual fencing. An app that never comes up healthy (a broken version) is not moved around. |
| Redundancy | `apps status`, `apps ls` and `apps deploy` warn when fewer nodes can hold the app than its `replicas` (its host list, intersected with live apps nodes that have room and accept its owner: a node at its `[apps] max_apps` cap has no room), when holders lack the secrets, and when only one holder can run it (no failover). `apps status` lists each holder with its version, image, secrets and newest snapshot, marks a standby that is behind (`BEHIND <seconds> s`) or holds no snapshot yet (`NO snapshot yet`), and warns when a failover to it would lose more than 2 minutes (or 3 snapshot intervals) of writes, and when the primary's state directory failed its write probe. |
| Serving | Gateways forward over the `apps.http` libp2p RPC, so NAT'd holders work. A stateful app's requests go to its primary. A stateless app's requests are spread over every holder running the current version and passing its health probe, the others kept as failover. It is **sticky per visitor**, since an app with no `state` may still keep sessions in memory: the first request picks a holder by rendezvous hash of the visitor's address, the gateway sets a `c0mpute_app_aff` cookie (HttpOnly, SameSite=Lax, scoped to the app's path, one day) naming it, and later requests stay there while it serves the app. If it stops, the visitor moves once and the cookie is reset. The app never sees that cookie. Different visitors land on different holders. Failover: a holder that no longer runs the app is skipped, and one that cannot be reached is skipped for idempotent methods (GET, HEAD, OPTIONS, PUT, DELETE), never for POST or PATCH, which may already have reached the app. Requests up to 700 KiB, responses up to 5 MiB, 15 s upstream timeout. WebSockets and streamed responses go another way: see [WebSockets and streamed responses](#websockets-and-streamed-responses). The app sees `X-Forwarded-For/Host/Proto` and `X-Forwarded-Prefix: /a/<id>`. |
| Sandbox | `--cap-drop ALL` (plus CHOWN, SETUID, SETGID, DAC_OVERRIDE, FOWNER, NET_BIND_SERVICE), `no-new-privileges`, memory/CPU/pid limits, 64 MiB tmpfs `/tmp`, published on loopback only, no restart policy (the supervisor decides what runs). |
| Network | On a root worker the container joins the `c0mpute-apps` network behind an egress guard: it reaches the public internet but not private, loopback, link-local (cloud metadata) or CGNAT addresses, and not the host. A non-root worker uses the same guard only when root installed it and attests it (see *Non-root workers* below); otherwise it runs no apps. |
| Disk | No fixed per-app cap by default. Available disk, host reserves and explicit operator quotas apply. |

## WebSockets and streamed responses

An app can hold a WebSocket (any HTTP `Upgrade`), send server-sent events,
or stream any response, through every gateway, NAT or not (issue #753,
[DIP 0051](../dips/0051-app-streams.md)).

- **What streams.** A `GET` with `Connection: upgrade` and an `Upgrade`
  header (a WebSocket), a request with `Accept: text/event-stream` (SSE), and
  any request carrying `X-C0mpute-Stream: 1` (chunked downloads, NDJSON, a
  long poll). Everything else stays buffered as above.
- **How.** The gateway picks the holder exactly as for a buffered request
  (primary and epoch fence for a stateful app, the sticky holder for a
  stateless one) and opens a libp2p stream to it on `/c0mpute/apps-stream/1`.
  The holder sends the request to the container on loopback, answers the
  status and headers, then carries the body as it is written, or, after a
  `101`, raw bytes both ways (the app's own `Sec-WebSocket-Accept`,
  subprotocols and compression pass through untouched). A gateway that is
  itself the holder skips the network. Streamed answers carry
  `X-Accel-Buffering: no` so a proxy in front does not hold them back.
- **Limits.** A stream with no byte either way for 5 minutes is closed, and
  none lives past 4 hours: send a ping now and then, and reconnect when
  closed. Each holder takes 256 open streams per app; each gateway 256 per
  app and 2048 in all. Past a cap a new stream gets 503 (the holder's cap
  moves it to another holder of a stateless app first). The request body of
  a streamed request is still capped at 700 KiB, and the status line must
  come within 15 s.
- **Close codes.** When the holder ends a WebSocket the app left open, it
  sends a close frame first (never in the middle of one of the app's
  frames): `1001` "idle timeout", `1001` "maximum duration reached", `1012`
  "app redeploying", `1011` when the container closed the connection without
  one.
- **Redeploys drain.** Before a holder replaces the container (a new
  version), it stops taking new streams for it, sends the container SIGTERM
  (`docker stop`, so an app that closes its sockets on SIGTERM closes them
  itself, with its own close frames) and gives open streams 10 seconds.
  Whatever is still open then gets `1012` and the old container is removed.
  Reconnect on `1012`: the new version is starting. Plain HTTP requests are
  not held back by this.
- **Mixed versions.** Holders announce `streams` in their apps gossip. A
  gateway sends a stream only to a holder that announced it, and falls back
  to the buffered path when a holder refuses the protocol, so with an older
  holder an upgrade reaches the app as a plain `GET` (it usually answers 400
  or 426) and SSE arrives in one piece at the end. Older gateways never
  stream. Both are what happened before streams existed.
- **In front of the gateway.** gateway.c0mpute.com (nginx) passes `Upgrade`
  on `/a/`, custom domains behind Caddy pass it already, the Moshpit c0mpute
  edge and the `<name>.pit.world` relay forward WebSockets to apps. Anything
  else in front of a gateway must forward `Upgrade`/`Connection` and not
  buffer `text/event-stream`.

## Streaming state between holders

A stateful app whose record sets `C0MPUTE_REPLICATION=stream` (public env;
`c0mpute db create --replication stream` does it for databases) runs on its
standbys too, as followers, and replicates by its own protocol instead of by
snapshot alone (DIP 0047 phase 2). The node gives every copy:

| Inside the container | What |
|---|---|
| `C0MPUTE_ROLE` | `primary` or `standby` (a follower) |
| `C0MPUTE_EPOCH`, `C0MPUTE_NODE_TAG` | the epoch it started under; this node's stable tag (`c0_` + 12 hex) |
| `/run/c0mpute/pg` (rw) | the primary's socket directory; the primary's node connects to `.s.PGSQL.5432` here for each follower stream (never following a link) |
| `/run/c0mpute/up` (ro) | on a follower, the node's socket `.s.PGSQL.5432`: each connection becomes a libp2p stream (`/c0mpute/apps-sock/1.0.0`) to the primary's node, admitted only from a live holder on the host list, for the primary's current epoch |
| `/run/c0mpute/io` (rw) | the container writes `status.json` (`role`, `lsn`, `streaming`, `at`, and on the primary `sync` and `standbys` with each one's `replay_lsn`, `replay_lag_ms`, `sync_state`); the primary's node writes `standbys.json` (`{"names": [...]}`: the tags of the other holders) |

Nodes gossip each copy's WAL position, and a failover elects the standby that
holds the most of the last primary's WAL, promoting its own volume. It falls
back to the newest snapshot whenever a holder that could take over does not
report one (an older node, or apps in a VM per app, which cannot share Unix
sockets with the host) or the best standby stopped streaming before the
newest snapshot. Follower containers are not metered or probed for health in
this release; a stopped one is restarted.

### Private database sockets

An app whose record sets `C0MPUTE_DATABASES=<link>=<db app id>[,...]` gets
`/run/c0mpute/db/<link>/.s.PGSQL.5432` (read-only mount) on every node that
runs it. Each connection there becomes a `/c0mpute/apps-sock/1.0.0` stream
(`purpose: app`) to the database's current primary, admitted when the
database admits the app (same owner, or the app id in the database's
`C0MPUTE_DB_CLIENTS`), the connecting node runs the app, and the epoch is the
primary's. See [postgres.md](postgres.md#private-access-from-apps-on-c0mpute).

## Who owns the state directory

An image that runs as a user other than root (`USER node` in its Dockerfile)
has to be able to create files in its state directory, not only rewrite the
ones already there: SQLite makes a journal or `-wal` file next to the database
for every write. Before a holder starts a stateful app it therefore does three
things to the state volume:

1. After a restore, the directory itself gets the owner and mode the snapshot
   recorded for it (the first entry of the snapshot's tar). Snapshots taken by
   older versions carry that entry too, so they restore correctly as well.
2. If the directory is still owned by root and the container runs as another
   user, it is given to that user. The user is the image's `USER`, resolved to
   a uid and gid against the image's own `/etc/passwd` and `/etc/group`. This
   covers a first start on a new volume and snapshots taken while the
   directory was wrongly root-owned. A directory owned by any other user is
   left as it is, and nothing below the directory is changed.
3. A write probe creates and removes `.c0mpute-write-probe` in the directory
   as that user (in a helper container with no network, before the app
   starts). If the filesystem refuses, the app still starts, and
   `c0mpute apps status` shows a warning naming the holder, the path and the
   uid, because the health route usually keeps answering while every write
   fails.

Limits: an image whose `USER` is empty runs as root and is not probed, even if
its entrypoint later drops to another user (the directory then has whatever
owner the snapshot recorded). The probe uses the user's primary group only, so
a directory writable through a supplementary group can warn although the app
can write. The probe runs when the app starts on a holder, not continuously.
Holders on a version before this one neither fix the owner nor report the
probe; `docker exec -u 0 c0mpute-app-<id> chown <uid>:<gid> <state path>` on
the holder is the workaround there.

## Changing where an app runs

`c0mpute apps hosts` changes an app's host allowlist (and, with
`--replicas`, its copy count) without rebuilding or uploading the image. It
reads the live record from a gateway, re-signs it with the owner key with only
`hosts`/`replicas` changed and a higher `seq`, and publishes it the way
`deploy` does (gossip, plus a POST to the gateway).

```sh
c0mpute apps hosts api --add 12D3KooWNewHost...          # allow one more node
c0mpute apps hosts api --remove 12D3KooWRetired...       # drop a dead or untrusted one
c0mpute apps hosts api --set 12D3KooWa...,12D3KooWb...   # replace the list
c0mpute apps hosts api --set 12D3KooWa...,12D3KooWb... --replicas 2
c0mpute apps hosts api --any                             # any apps node (clears the list)
```

#### Moving an app with state

When the app has `--state` and the host that runs it is not on the new list,
`apps hosts` does it in two steps, because a host that never held the app
cannot know where its state was:

1. It signs a record whose list is the current holders plus the new hosts,
   with enough `replicas` for all of them, and waits (up to `--wait-secs`,
   300 by default) until a host of the new list holds the primary's snapshot,
   the image and the secrets. It prints where each new host stands.
2. Then it signs the list you asked for. The old primary takes one last
   snapshot, stops serving, and keeps its copy until a listed holder has that
   snapshot; that holder then starts from it.

If no new host gets the state in time (it is full, unreachable, or refuses the
owner), the command fails and the old hosts stay: the app keeps running where
it was, on the wider list of step 1. Run it again to keep waiting. `--no-wait`
publishes the new list at once; a new host that never held the app then starts
it with an empty state directory. The command also refuses to change the list
of an app with state when it cannot see a node running it (nothing is changed;
`--no-wait` overrides). `apps deploy --host` does not do this: change hosts
with `apps hosts`.

A standby that cannot take the app's snapshots says why: `apps status` shows
`CANNOT take snapshots` on its line and a warning with its own reason (for
example `storage full: 49 GiB free under ..., keeping 50 GiB free`), and its
node logs it at warn once a minute. A node whose storage is at its free-space
floor announces that and takes no new copy of an app with state; the app then
shows fewer eligible nodes than copies asked for instead of a standby that
holds nothing.

`c0mpute apps deploy` leaves this list alone unless it is given `--host`
(replace it) or `--any` (clear it), or `c0mpute.toml` has `hosts`. Before
that, a redeploy without `--host` reset a narrowed app to any node.

`--set` replaces the list, then `--remove` and `--add` apply; each peer is kept
once, in order. A list that would end up empty is refused unless you say
`--any`, because an empty list means any apps node may hold the app and
receive its secrets. Only the owner can do this: the command refuses a record
signed by another key. It prints the host list before and after, then waits
(`--wait-secs`, default 300) for a healthy primary on the new version.

- **The primary restarts.** A new `seq` is a new version: the primary restarts
  the container on it (seconds, from its own state), and holders off the new
  list drop their copy.
- **Secrets.** The secrets hash does not change, so holders keep their sealed
  secrets and any holder hands them to a new host. The machine running the
  command also seals them when it holds them (the app was deployed from there).
  If none of the current holders stays on the list and this machine does not
  hold the secrets, a new host cannot run an app that needs secrets until a
  `c0mpute apps reseal` (or deploy) from the machine that has them, or that
  machine's worker hands them over; the command says so and still publishes.
  It seals to every holder that lacks them, existing ones included.

## When a holder lacks its secrets or image

`apps deploy` and `apps hosts` do not exit quietly while holders still depend
on the machine they run on: before exiting they seal the secrets straight to
every holder still lacking them, then print a `WARNING:` for each holder that
has not got them and when no node besides this machine holds the image yet.
The c0mpute worker on that machine keeps handing both over after the CLI exits
(it reads the owner files and keeps a copy of the image site). Without one:

```sh
c0mpute apps status api        # each holder: version, image loaded, secrets yes/NO
c0mpute apps reseal api        # owner: seal the current secrets to every holder lacking them
```

The MCP server (`c0mpute apps mcp`) has the same thing as `apps_hosts`.

## Custom domains

Point the domain (A/AAAA) at one or more gateways and add:

```
_c0mpute-app.api.example.org.  TXT  "app=<app_id>"
```

A gateway serves the host only when the owner-signed record lists the domain
**and** DNS agrees. Apps are tried before static sites.

## Operator safety requirements

**Default as of this change:** apps require a working egress guard.
On hosts where Docker/iptables cannot install and enforce that guard,
`apps` workers do not start app containers; this is intentional and may
reduce the available capacity until the operator provisions protected
workers. Existing configurations that explicitly contain
`require_egress_guard = false` remain opted out; review them before
running untrusted workloads. For an untrusted marketplace, also configure
`[apps] owners` and the signed `hosts` allowlist to constrain which
operators can access app secrets and runtime memory.

A successful unit test does not validate your host's iptables,
Docker bridge, IPv6 routing, side-channel isolation, or failover
behavior. Verify those on actual hosts before accepting untrusted
containers.

## Running apps for the network

`apps` is **opt-in** (it runs other people's containers and needs docker):

```sh
c0mpute worker start --roles ...,apps
```

```toml
[apps]
max_apps = 0          # no fixed app count
max_memory_mb = 0     # use host RAM and current available memory
owners = []           # owner keys whose apps this node runs; empty = anyone's
egress_guard = true           # keep apps off your LAN, the host and metadata addresses
require_egress_guard = true   # default: run no apps unless that guard is in place
max_disk_mb = 0               # 0 means no per-app quota. Set a positive MiB limit to opt in.
isolation = "auto"            # a VM per app when docker has a VM runtime (below)
```

A worker checks available physical memory and its cgroup limits before taking new
copies. Each primary and standby reserves the memory in its app record. When
several apps arrive together, each new reservation reduces the available space
for the rest of that pass. Memory pressure stops new placements without evicting
existing apps. Per-container resource requests and disk reserves still apply.

Positive values set lower operator ceilings. Existing configurations keep
their saved values. To use automatic sizing on an older installation, upgrade
to v0.3.202 or later first, then set the three limits above to zero and
restart the worker.

Every gateway routes to apps whether or not it runs any.

**Whose apps.** With `owners` empty the node runs containers for anyone on
the network, and says so in its log at start.

**Network.** The egress guard is a set of iptables rules on the apps bridge
(`c0apps0`), the same ones `container.run` uses plus one that lets the app
answer the node's own proxy. Only root can add them: a root worker does it
itself, and a non-root worker relies on the root `c0mpute-apps-guard` service
(below). Without either, a worker **refuses to run app containers by default**
rather than placing untrusted workloads on Docker's unguarded bridge. The operator can explicitly
set `require_egress_guard = false` to opt out, but that can give containers
access to the host, LAN and cloud metadata addresses. An app needing a private
LAN database must be run on a trusted dedicated host with explicit restrictions:
`egress_guard = false` **and** `require_egress_guard = false`; do not expose
that host to arbitrary app owners. The current guard is IPv4 only; treat
IPv6 exposure as unverified until an IPv6 policy is implemented and tested.

### Isolation: a VM per app

A container shares the host's kernel, so a kernel bug reachable from inside an
app is a way onto the node. With a VM runtime in docker, each app instead runs
in its own small KVM virtual machine with its own guest kernel (Kata
Containers), and the same container limits apply inside it: dropped
capabilities, memory/CPU/pids caps, the guarded network, loopback-only
publishing. Images, secrets, snapshots, failover and the proxy work as before.

```toml
[apps]
isolation = "auto"   # default: a VM per app when docker has a VM runtime, else a container
# isolation = "vm"         # VMs only: without a VM runtime this node runs no apps
# isolation = "container"  # never a VM
vm_runtime = ""      # docker runtime name to use; blank = the first of kata, kata-qemu,
                     # kata-runtime, kata-clh, kata-fc that `docker info` lists
```

The node logs which one it uses at start, and checks again at every app start,
so a VM runtime added later is used from the next start (running apps move to
it as they are restarted or fail over). To add one on Linux (needs `/dev/kvm`):

```sh
sudo sh scripts/install-kata.sh   # or: curl -fsSL https://raw.githubusercontent.com/profullstack/c0mpute/master/scripts/install-kata.sh | sudo sh
```

It installs Kata Containers 4.4.0 (sha256-pinned static release) in
`/opt/kata`, links its runtime-rs shim
(`/opt/kata/runtime-rs/bin/containerd-shim-kata-v2`) onto PATH, writes
`/etc/kata-containers/runtime-rs/configuration.toml`, merges
`{"runtimes": {"kata": {"runtimeType": "io.containerd.kata.v2", ...}}}` into
`/etc/docker/daemon.json` (other keys kept, backup beside it), **reloads**
docker (running containers keep running) and boots a throwaway container to
prove a separate kernel answers. If that check fails it takes the runtime back
out of docker. It refuses to run when it would leave docker's disk under 21 GB
free (`KATA_MIN_FREE_GB`); the release unpacks to about 2.3 GB.

Each VM costs memory on top of the app's own limit (guest kernel and agent).
The script sets Kata's `default_memory` to 512 MiB (`KATA_DEFAULT_MEMORY_MB`).
gVisor (`runsc`) is not counted as a VM runtime.

**devvm is not the app runtime.** The installer also puts
[devvm](https://devvm.dev) on nodes that can run VMs (`--no-devvm` skips it;
`c0mpute install devvm` adds it later). It gives an operator or an agent a VM
per project folder for builds and untrusted code. It is built for one person's
machine (a VM per folder, guest ports forwarded to the same port on host
loopback, no snapshots), so hosted apps use the docker VM runtime above.

### Non-root workers

A worker that does not run as root (for example a user unit, in the `docker`
group) cannot change iptables. Root puts the guard in place for it and writes
an attestation the worker checks:

```sh
# as root, once per host (and after each c0mpute upgrade, the install line)
sudo install -m 0755 -o root -g root ~/.c0mpute/bin/c0mpute /usr/local/bin/c0mpute
sudo cp scripts/systemd/c0mpute-apps-guard.service scripts/systemd/c0mpute-apps-guard.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable c0mpute-apps-guard.service       # re-run whenever docker starts
sudo systemctl enable --now c0mpute-apps-guard.timer   # and every minute

# as the worker's user
c0mpute apps guard status          # must print "ok"
# add apps to the worker's roles, e.g. in its unit's ExecStart:
#   c0mpute worker start --roles <existing roles>,apps
systemctl --user restart c0mpute-worker
```

`c0mpute apps guard install` (what the service runs) creates the
`c0mpute-apps` network on `c0apps0` if needed, checks it is the bridge we
expect (ICC off, IPv6 off, our label), adds any guard rule that is missing
and writes `/run/c0mpute/apps-guard.json` (root-owned, 0644, in a root-owned
0755 directory) with the bridge, the docker network id, a sha256 of the rule
set and the time. It is idempotent. `c0mpute apps guard remove` deletes the
attestation and then the rules.

The worker trusts the guard only while all of these hold, and re-checks every
30 seconds:

- the file and its directory are owned by root and not writable by group or
  other, and the file is not a symlink;
- it was written in the last 3 minutes;
- `docker network inspect c0mpute-apps` still passes the bridge checks and
  has the attested network id;
- the attested rule hash equals the hash of the rules this worker's own
  binary would apply (so the root binary and the worker must be the same
  version, or at least have the same rules).

When a check fails the worker logs why and how to fix it, stops announcing
itself as having room (no new copies), makes itself unelectable, and stops
the apps it runs as primary the same way an app over its disk limit is
stopped: it gives up primary, removes the container, keeps the state volume,
and another holder takes over from the last snapshot. When the attestation
holds again it takes apps again.

**Trust model, honestly.** Being in the `docker` group is root-equivalent on
the host, so this does not protect the host from the worker's user; it keeps
app containers (other people's code) off the LAN, the host and cloud
metadata. The attestation proves that root applied these rules to this
network recently, not that nothing removed them since: a docker restart, a
`ufw reload` or any docker-group user can drop them in between. That window
is why the timer re-applies them every minute and the attestation expires
after 3. The root service must run a root-owned binary (not the copy in the
worker user's home, which that user could replace). Like the root path, the
guard is IPv4 only.

**Disk.** Every minute the node asks docker how much a running app has written
inside its container and adds the size of its last state snapshot. Over
a positive `max_disk_mb` (default 0 for no per-app limit), the app is
stopped, the reason is recorded (`error` in `GET /apps/v1/apps/<id>` on that
node, and its log), and another holder takes over from the last snapshot. The
stopped app's state volume is left on the node: what it holds past the last
snapshot exists nowhere else, so removing it is the owner's decision. Apps are also stopped, and
none started, while the docker disk has less free than the smaller of 20 GiB
and 10% (the floor `container.run` keeps). Where docker can enforce a quota
itself (overlay2 on xfs with project quotas) the container is also created
with `--storage-opt size=`.

A state snapshot can span multiple index pages. Each page names up to 4,096
pieces of 1 MiB each. The first page uses the original manifest format. Later
pages link to the preceding page. Upgrade every holder before a database grows
past the size an old worker accepts. A standby needs room for both the encrypted
snapshot and the restored state. Check the timestamp of the last successful
snapshot separately from app health. A full chunk store can delay backups while
the database still accepts writes.

## Limits, honestly

- **One writer.** A stateful app has a single primary. A healed partition can
  briefly run two; the lower epoch stops, and writes it took since the last
  snapshot are lost. This is a replicated single-node database, not a
  distributed one (no Raft yet; rqlite/dqlite as an app needs node-to-node
  links, which come next).
- **Pin your hosts for anything private.** By default any `apps` node may
  hold an app, and every holder receives its secrets and app key. `--host
  <peer-id>` (repeatable; `hosts = [...]` in `c0mpute.toml`) signs an allowlist
  into the record: holders seal secrets only to, and take snapshots only from,
  those peers, and nodes off the list never take a copy. Change the list
  later with `c0mpute apps hosts` (no rebuild). A redeploy without `--host`
  (and with no `hosts` in `c0mpute.toml`) keeps the list the app has, so a
  rebuild never widens it; `--host` replaces the list and
  `c0mpute apps deploy ... --any` clears it. Operators can likewise limit
  whose apps they run with `[apps] owners`.
- **Operators can read a running app.** The node running the container sees
  its memory and its state volume, as with any VPS host. Snapshots at rest on
  standbys are encrypted.
- **HTTP, WebSockets and streamed responses only.** No raw TCP or UDP, and no uploads over 700 KiB yet. WebSockets and streams close after 5 minutes idle or 4 hours.
- **Not paid yet.** Placement is free and best effort; per-hour pricing will
  reuse the hosting settlement rails.
