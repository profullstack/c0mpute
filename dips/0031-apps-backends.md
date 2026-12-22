---
dip: 0031
title: "Apps: containerised backends with leaderless 3x redundancy, and git over the network"
status: Review
authors:
  - riotcoder@profullstack.com
created: 2026-11-09
updated: 2026-11-09
discussion: <PR link>
implementation: <PR link, set when status=Final>
---

# DIP 0031: Apps

## What

Hosting (DIP-0015) keeps static sites alive. Apps keep *running code* alive:
an owner-signed record names a container image and the network keeps
`replicas` (default 3) copies of it, runs exactly one, snapshots its state to
the others, and fails over by itself. Every gateway serves it. `git push
c0mpute://<name>` stores a repository on the network and deploys it.

The goal is to replace a VPS for ordinary backends (APIs, MCP servers, bots,
workers with a SQLite database) without a coordinator, a registry or a cloud
account. User docs: `docs/apps.md`.

## Wire

Topic `c0mpute/apps/v1`, JSON, `t`-tagged:

- `record { record: AppRecord }`: owner-signed (ed25519 over
  `"c0mpute-app-record\n" || json(record with sig="")`). `app_id =
  blake3("c0mpute-app\n{owner}\n{name}")[..20]`. Highest `seq` wins;
  `deleted: true` is a tombstone.
- `node { x25519, free_mb, hosts, apps: [HeldApp], addrs }` every 10 s.
  `HeldApp = { app_id, seq, role: primary|standby, epoch, snapshot?, healthy,
  has_secrets, ready, base?, tenure? }`. A primary sends `base` (the snapshot
  its running state was restored from) and `tenure` (seconds it has held the
  role at this epoch, by its own clock). Both are optional: nodes up to
  0.3.209 neither send nor read them.
- `seal { app_id, secrets_hash, to, from_pub, ct }`: `AppSecrets` sealed with
  X25519 → HKDF-SHA256(`apps:{app_id}:{secrets_hash}`) → AES-256-GCM. Taken
  from any sender when the plaintext hashes to the record's `secrets_hash`
  (the hash covers the 32-byte app key, so only a holder of the secrets can
  produce a match; until 0.3.161 only the owner's peer or a current holder
  was accepted, which stranded a holder once the owner's CLI exited). Whoever
  has the current secrets (owner CLI, owner's worker reading its owner files,
  any holder) seals them to every holder announcing `has_secrets: false`.

RPCs: `apps.http` (an `HttpReq` to the primary, answered with `HttpResp`),
`apps.logs` (owner peer only), `apps.record` and `hosting.record` (a record by
id, for clients that just joined), `apps.seal` (a `seal` handed straight to
its holder, alongside the gossip), `apps.node` (empty request, answered with
the node's current `node` announcement: what a standby asks a primary it no
longer hears on gossip; a node up to 0.3.209 answers with an error and is
treated as silent).

## Decisions, all local and deterministic

- Holders: keep the live holders; fill the shortfall with the top rendezvous
  ranks (`blake3("c0mpute-apps-rank\n{app}\n{peer}")`) among live hosting nodes
  with `free_mb >= memory_mb`; above `replicas`, the lowest-ranked standby lets
  go and does not retake the app for 4 TTLs.
- Primary: a live claimant keeps it; among several, the highest
  `(epoch, rank)` wins and the others stop. With none for `node_ttl` (35 s),
  the ready holder with secrets and the newest snapshot `(epoch, n)` promotes
  at `max(epoch) + 1` once it has listened for `warmup`. A node resumes as
  primary after a restart only when its last tick was within `node_ttl` (a
  re-exec for an update) and its container still runs: it adopts it, and the
  usual `(epoch, rank)` fencing applies if anyone else claimed meanwhile. A
  primary that was healthy and then fails 6 probes in a row steps down when a
  standby could run the current version, and announces itself not ready for
  4 TTLs so the standby is elected.
- Before promoting (after 0.3.209, following a failover on 2026-12-20 that dropped half
  an hour of writes): gossip silence alone is not death. The elected standby
  first asks the quiet primary over `apps.node` (up to 8 s). An answer is
  applied as that node's announcement, so the primary stays primary. Only
  when the question goes unanswered does the standby go on. If it then knows
  of a snapshot newer than its own by more than `max(120 s, 3 x
  snapshot_secs)` (snapshot timestamps), announced by a node heard within the
  last 4 TTLs, it keeps fetching that snapshot from that node and the other
  holders instead of promoting, until the node is forgotten (4 TTLs after it
  was last heard); then it promotes on what it has and logs what it lacks.
- Contest: a primary that runs the app healthy and sees a higher epoch
  claimed does not step down when the claimant started from older state:
  the claimant's `base` (or, from an older node that has not yet snapshotted
  in its own epoch, its `snapshot`) orders below the primary's newest
  snapshot, the claimant's `tenure` is shorter than the time between those
  two snapshots, shorter than 8 TTLs and shorter than the primary's own
  tenure. The primary then claims `claimant epoch + 1` and keeps running;
  the claimant stops by the epoch rule. Not for streaming databases (their
  epoch is part of the container) and not when the claimant's origin cannot
  be told: there the epoch rule alone decides, as before.
- A paused container: a primary whose container fails two probes in a row
  while it is paused and no snapshot of this node is running resumes it, and
  a container found paused when a restarted node adopts it is resumed at
  once.
- State: the primary pauses, runs `docker cp <state> -`, and unpauses; the tar
  is cut into 1 MiB pieces, each AES-256-GCM under
  `derive_key("c0mpute apps snapshot v1", app_key)` with nonce
  `keyed_blake3(piece)[..12]` (convergent: unchanged pieces are the same
  chunk). Standbys fetch the manifest and missing pieces over chunk-fetch.
  The primary keeps a superseded snapshot's pieces for `max(300 s, 20 x
  snapshot_secs)` (at most 24 snapshots), so a standby that needs longer than
  one interval for a fetch can still finish it. RPO = `snapshot_secs`.

## Not in this DIP

Multi-writer or distributed SQL (rqlite/dqlite as an app needs node-to-node
links between holders), websockets and streaming bodies, payment for
running apps, confidential execution.
