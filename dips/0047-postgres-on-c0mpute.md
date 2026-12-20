---
dip: 0047
title: "Run managed PostgreSQL + pgvector on c0mpute: three copies, usage-priced, autoscaled"
status: Accepted
authors:
  - riotcoder@profullstack.com
created: 2026-12-02
updated: 2026-12-07
discussion:
implementation: plugins/postgres, node/crates/c0mpute-cli/src/{db_cli,rag_cli}.rs, node/crates/c0mpute-core/src/apps/sock.rs
supersedes:
superseded-by:
---

# DIP 0047: `c0mpute db`, PostgreSQL + pgvector on the network

## Summary

`c0mpute db create <name>` runs PostgreSQL 17 with pgvector as a c0mpute app:
three copies on three nodes (one primary, two standbys), state snapshotted
between them, automatic failover, priced only by what it uses (CPU-seconds,
RAM GiB-hours, disk GiB-months, egress GiB) with no flat fee. A vector API
and `c0mpute rag ingest|ask` turn any database into a retrieval store for
c0mpute inference.

Phase 1 (this DIP's first PR) ships on what the network already has. Later
phases close the gaps phase 1 is honest about: a real `postgres://`
endpoint, streaming replicas, health-based failover, billing from the meter
and autoscaling.

## Motivation

Anthony 2026-12-02: "does c0mpute support postgres distributed db hosting? if
not we need it to ... 3 copies of master ... auto scaling (charged based on
usage/resource consumption no flat fee) ... PostgreSQL + pgvector".

What existed before this DIP:

- **Apps** (DIP 0031, `c0mpute-core/src/apps/`) already keep up to 5
  holders of a container (`--replicas`, default 3), elect one primary,
  snapshot `--state` every `--snapshot-secs` to the standbys (AES-GCM, 1 MiB
  pieces, deduplicated) and promote a standby when the primary stops
  gossiping for 35 s.
- **Usage metering** (`apps/usage.rs`) already closes an hourly report per
  app: `cpu_s`, `ram_gib_h`, `disk_gib_h`, `rx/tx_bytes`, priced at $0.01 per
  CPU-hour, $0.002 per RAM GiB-hour, $0.004 per disk GiB-month, $0.01 per
  egress GiB. Nothing is charged from it yet.
- **Embeddings** (`embed.text`, `c0mpute-core/src/embed.rs`) run on nodes
  (bge-small-en-v1.5, 384 dims; nomic-embed-text-v1.5, 768).
- **No database product.** PRD 013 rates Postgres with `PGDATA` on a c0mpute
  storage mount "Unsupported" (network fsync, no cross-mount locks) and
  DIP 0031 lists distributed SQL as out of scope.

So the right shape is Postgres on each holder's **local disk**, never on the
network filesystem, replicated between holders.

## Detailed design

### Phase 1: shipped with this DIP

**Image** (`plugins/postgres/app/`): `pgvector/pgvector:0.8.0-pg17` plus Bun
1.2.23. `entrypoint.sh` does root-only setup (owns `/data/pg`, moves an
interrupted `initdb` aside), then re-execs as `postgres`. It has to: the app
runtime drops `CAP_KILL`, so a root supervisor cannot even `kill -0` a
postgres-owned child. Postgres listens on 127.0.0.1 only. `shared_buffers`,
`effective_cache_size`, `work_mem`, `maintenance_work_mem` and
`max_connections` are computed from the cgroup memory limit at every start,
so changing the app's `memory_mb` is a vertical scale with no config edit.
`statement_timeout` is 12 s so a query ends before the gateway's 15 s.

**Extensions** (created in every database at each start, so existing databases pick up new ones
on their next redeploy): `vector` (pgvector 0.8), `postgis` + `postgis_topology` + `postgis_raster`
(PostGIS 3.7: geometry and geography types, spatial indexes, `ST_DWithin`/`ST_Distance` for
"what is near this GPS point", GeoJSON in and out), `pgrouting` (shortest paths and routing over a
road or network graph), `h3` + `h3_postgis` (H3 hexagonal grid cells for bucketing GPS points),
`cube` + `earthdistance` (quick great-circle distance with `<@>`), `pg_trgm` (fuzzy text search),
`fuzzystrmatch` (soundex, levenshtein) and `btree_gist` (exclusion constraints). PostGIS, pgRouting
and H3 come from the PGDG apt repo; the rest are Postgres contrib. `GET /v1/info` lists them with
versions. A missing extension is logged and skipped rather than keeping the database down.

**Door** (`server.ts`, Bearer `DB_TOKEN`, timing-safe):

| Route | What |
|---|---|
| `GET /health` | 200 when Postgres answers (the app probe; no auth) |
| `GET /v1/info` | version, pgvector and PostGIS versions, every extension, size, connections, collections |
| `POST /v1/sql {query, params?}` | any SQL; params bind as `$1..$n` |
| `GET /v1/collections` | name, dim, metric, count |
| `POST /v1/collections/:name {dim, metric}` | create (cosine, l2 or ip; HNSW up to 2000 dims, exact search above) |
| `POST /v1/collections/:name/upsert {items}` | `{id, vector, text?, metadata?}`, up to 1000 per call; creates the collection on first use |
| `POST /v1/collections/:name/query {vector, k, filter}` | top k (at most 100) with `metadata @> filter` |
| `POST /v1/collections/:name/delete {ids}`, `DELETE /v1/collections/:name` | remove |

**Copies and failover**: an ordinary app with `--state /data --replicas 3`.
The snapshot is the runtime's `docker pause` + tar of `/data`, which is a
crash image: Postgres replays WAL on the standby that restores it. Verified
by `plugins/postgres/app/failover-test.sh` (write, snapshot, restore into a
new container with twice the memory, rows and vectors present,
`shared_buffers` resized). RPO is one snapshot interval (30 s default).

**CLI** (`c0mpute db`, `c0mpute rag`): `db create|url|sql|ls|status|scale|destroy`
wraps `apps deploy` with the embedded template and sealed
`POSTGRES_PASSWORD` + `DB_TOKEN` (kept across redeploys: `PGDATA` keeps the
old password). `rag ingest <db> <paths>` chunks text files, embeds them with
`embed.text` and upserts them; `rag ask <db> "question"` embeds the question
with the collection's model, retrieves the top k and answers with c0mpute
inference, citing sources.

**Price**: the app meter's rates, nothing else. A 512 MiB, 0.5 CPU database
busy around the clock is about $0.0050 CPU + $0.0010 RAM an hour,
roughly $4.40 a month; idle, the CPU term goes toward zero. No flat fee.

### Phase 1b: databases from an account (2026-12-04)

Anthony 2026-12-04: "oauth to c0mpute and use this [dbml.db] for all my
databases". Shipped:

- **Reader token**: a third generated secret, `DB_RO_TOKEN`. The door runs
  every `/v1/sql` with it as the read-only role and refuses anything that
  writes (403). `c0mpute db url --json` prints both tokens.
- **`/api/v1/databases` on c0mpute.com** (session, full key, or OAuth scope
  `db`): create, list, status (gateway `/apps/v1/apps/<id>` + `/v1/info`),
  credentials, delete. Rows in `c0_databases` (SQLite Cloud), tokens sealed
  with `C0MPUTE_PLUGIN_KEY` (AAD per database and token).
- **The cloud node runs them**: `GET /api/v1/hosting/nodes/<id>/jobs` hands the
  cloud node (only it, and only from `MIN_NODE_VERSION` 0.3.168 on, since an
  older node would run an unknown action as a hosting publish) `kind: "db"`
  jobs; it runs `c0mpute db create db-<8 hex of the account>-<name> ... --key
  machine` and `c0mpute db destroy ... --yes` as children under its push
  identity and reports to `/api/v1/hosting/db-jobs/<id>` (rev-checked; only
  the account that runs the cloud node). Custodial by nature, like cloud
  hosting pushes: producer-only control still needs your own node.
- A claimed job with no report for 30 min goes back to the queue.
- Limits: 256-2048 MiB, 0.25-2 CPU, 2-3 copies, 3 databases per account.

### Phase 1c: read replicas over the HTTP door (2026-12-04)

One read/write primary, read-only hot standbys beside it, with no change to the node runtime.

App containers can reach the public gateway but not each other, so there is no TCP path for
Postgres streaming replication between holders yet (phase 2, item 2). Until there is, replicas
use log shipping over the API the database already has:

- **Primary**, deployed with `DB_REPLICATION=1`: serves a base backup (`pg_basebackup`, in 3 MiB
  ranges) and every finished WAL segment (gzipped) under `/v1/replication/...`, owner token only.
  It closes its WAL segment every `DB_WAL_SWITCH_SECS` (5) while there are writes and keeps
  `PG_WAL_KEEP_MB` (96) of finished segments for replicas to fetch.
- **Replica**, a second app from the same image with `DB_ROLE=replica` and
  `DB_PRIMARY_URL=https://<gateway>/a/<primary id>`: stateless, so it runs on every holder at
  once. Each start takes a fresh base backup and comes up as a hot standby whose
  `restore_command` pulls the next segment from the primary. It answers `/v1/sql` and collection
  queries, refuses writes, and reports its role and replay delay in `/v1/info`.

```sh
c0mpute apps deploy plugins/postgres/app --name notes --port 8080 --health /health --state /data \
  --snapshot-secs 10 --replicas 3 --env DB_REPLICATION=1
c0mpute apps secrets set notes-ro DB_TOKEN=<the primary's token> POSTGRES_PASSWORD=unused
c0mpute apps deploy plugins/postgres/app --name notes-ro --port 8080 --health /health --replicas 2 \
  --env DB_ROLE=replica --env DB_PRIMARY_URL=https://gateway.c0mpute.com/a/<notes app id>
```

What to expect, measured with `plugins/postgres/app/replica-test.sh` (one primary, two replicas):
a replica is ready a few seconds after it starts, shows a new write within about 4 s, and
rebuilds itself in about 13 s after the primary restarts.

Limits, honestly:

- **Lag is seconds, not milliseconds**: a write reaches replicas when its WAL segment closes.
  Read your own writes from the primary.
- **A replica is not a failover target.** Failover is still the primary app's snapshot standbys
  (up to `--snapshot-secs` of writes at risk). A primary that restarts gets a new incarnation id
  and every replica re-bootstraps, because the primary may have come back from a snapshot on a
  history the replica did not replay.
- **Small databases**: a replica keeps its copy in the container layer (the node's
  `max_disk_mb`), and each bootstrap copies the whole database.
- Replicas add read capacity only. Sharding is not offered and, at the 1 GiB phase 1 ceiling, is
  never the right answer: partition large tables, and move to a bigger primary first.

Phase 2 replaces the transport (WAL streamed between holders, synchronous option, standbys that
are also the failover targets) and keeps the read-replica surface.

### Phase 2: a real database endpoint

1. **TCP ingress for apps**: an optional `tcp_port` in `AppRecord` (a new
   field, ignored by older nodes) published only on the primary, with the
   gateway splicing `postgres://<gateway>:<port>` to it over a libp2p stream
   (the same transport as `apps.http`, without buffering). SNI or a
   per-database port picks the app. TLS terminates in Postgres.

   **Private access for apps, shipped 2026-12-07 (#782).** Not a public port: an app on c0mpute
   lists its databases in its record (`C0MPUTE_DATABASES=<link>=<db app id>`), and every node that
   runs it gives the container `/run/c0mpute/db/<link>/.s.PGSQL.5432` (a read-only mount). Each
   connection becomes a `/c0mpute/apps-sock/1.0.0` stream with `purpose: app` to the database's
   primary of the moment, which admits it only when the database admits the app (same owner key,
   or the app id in the database's `C0MPUTE_DB_CLIENTS`), the connecting node is a live holder
   running that app's current version, and the epoch is the primary's; then the same socket and
   `pg_hba` as streaming (password per login, superuser and replication role refused). Needs a
   streaming database (the primary's socket only exists then). `c0mpute db grant <db> --app <app>`
   makes a login and prints the `DATABASE_URL`. A public `postgres://` endpoint (this item as first
   written) is still not built; note a new `tcp_port` record field would not be "ignored by older
   nodes": they re-serialize records to verify them and would reject it, so it would have to ride
   in env like the switches above.
2. **Streaming replication between holders**: standbys run Postgres as hot
   standbys fed by WAL over a holder-to-holder libp2p stream (a tunnel to
   the primary's `127.0.0.1:5432`, `primary_conninfo` pointing at it).
   Snapshots stay as the bootstrap and disaster copy. RPO drops from one
   interval to the replication lag; `synchronous_standby_names` = one of the
   two standbys is an option per database (RPO 0, one RTT per commit).

   **Shipped 2026-12-07 (#782, opt-in: `c0mpute db create --replication stream [--sync on|strict]`).**
   Built as a generic apps feature (`node/crates/c0mpute-core/src/apps/sock.rs`) plus the image:
   - *Opt-in by public env*, `C0MPUTE_REPLICATION=stream` (and `DB_SYNC`), not a new record field:
     a record is verified by re-serializing it, so an older node would drop an unknown field and
     reject the signature (the `tcp_port` idea in item 1 has the same problem).
   - *Transport*: no TCP port anywhere. The node bind-mounts three directories per app
     (`/run/c0mpute/pg` rw, `up` ro, `io` rw). The primary's Postgres adds `/run/c0mpute/pg` to
     `unix_socket_directories`; a follower's `primary_conninfo` is `host=/run/c0mpute/up`, where its
     node listens. Each connection there becomes one `/c0mpute/apps-sock/1.0.0` libp2p stream to
     the primary's node, which admits it only from a live holder on the host list and only for
     the epoch it is primary at, then connects to the primary's socket by `O_PATH|O_NOFOLLOW` and
     `/proc/self/fd` (a link the container planted, say to the docker socket, is refused).
     `pg_hba` over those sockets: `c0mpute_repl` (password = HMAC of `POSTGRES_PASSWORD`) for
     replication only, other roles by password, the superuser never.
   - *Followers*: the standby nodes run the container with `C0MPUTE_ROLE=standby` on their own
     volume. A data directory that is a standby keeps streaming; anything else (a fresh volume, a
     fenced old primary) is replaced by a `pg_basebackup` over the same tunnel, the old data kept
     until the backup is complete. A follower that cannot stream for 10 minutes starts over.
   - *Lag in status*: the container writes `io/status.json` every 2 s; the node gossips a
     `WalPos` per copy (`HeldApp.wal`, an optional field older nodes ignore): the primary's LSN
     and each standby's replay LSN, lag in bytes and ms and sync state (from
     `pg_stat_replication`), a standby's replayed LSN and the epoch and time it last streamed.
     `c0mpute db status` and the gateway's `holder_states` show them.
   - *Failover*: with no live primary, the ready candidate holding the most WAL of the last
     primary's epoch is elected at `epoch + 1` (ties: snapshot, then rank) and promotes its own
     volume (`pg_promote`, new timeline; the others follow with `recovery_target_timeline=latest`).
     The WAL rule applies only when every candidate reports a `WalPos` (an older node, or a VM per
     app, elects by snapshot, so everyone must) and the winner streamed no earlier than 30 s before
     the newest snapshot was taken; otherwise the snapshot rule, unchanged. The epoch fences the
     old primary as before (its container is removed when it sees the higher claim, and its node
     admits no stream for the old epoch).
   - *Sync*: the primary's node writes the other holders' tags to `io/standbys.json`; with
     `DB_SYNC=on` the container sets `synchronous_standby_names = 'ANY 1 (...)'` while a standby
     streams and clears it after 10 s with none (`degraded`); `strict` never clears it. A copy
     coming up strips the setting before its first write so it cannot hang its own start.
   - *Mixed fleets*: an older holder neither runs a follower nor reports WAL, so failover stays on
     snapshots for that database until every candidate is new; snapshots keep running in either
     mode. Not done: metering and health-probing follower containers, read traffic to standbys
     (item 3), a disk watchdog on followers.
3. **Read replicas**: hot standbys answer read-only queries
   (`/v1/sql?read=1`, `postgres://...?target_session_attrs=read-only`).
4. **Health-based failover**: today only a silent primary is replaced. Add
   demotion after N failed probes so a node that gossips but whose Postgres
   is wedged hands over.
5. **WAL archive + point-in-time restore** to c0mpute storage (PRD 013,
   pattern 1: `archive_command` to a storage volume; `db restore --at`).

   **Shipped 2026-12-07 (#782, opt-in: `--archive on`, needs `--replication stream`).**
   `archive_command` (`archive.sh`) hands each finished segment to `/run/c0mpute/arch` (a fourth
   control mount) and never fails: with 64 files waiting it skips the segment (a restore gap)
   instead of growing `pg_wal` until the primary's disk fills. `pitr.ts` takes a base backup there
   every `DB_BASE_BACKUP_HOURS` (24) and at once when none exists. The primary's node
   (`apps/archive.rs`) moves both into a `sealed_store::Volume` whose storage secret is derived
   from the app key (owner and holders only), paths stamped with the archive time
   (`wal/<unix>-<segment>.gz`, `base/<unix>-<start segment>.tar.gz`), and applies retention
   (`C0MPUTE_ARCHIVE_DAYS`, 7 by default, 35 at most). Storage is billed by adding the archive's
   bytes to the database's metered disk (same rate as its other disk). `c0mpute db restore <db>
   --to <time> --as <new>` reads the volume through a gateway, picks the newest base at or before
   the time plus all WAL after it (`archive::plan_restore`), creates the new database and stages
   the files through `/v1/restore/{begin,file,finish}` (empty databases only); `entrypoint.sh`
   replaces the data directory and recovers with `recovery_target_time`, then promotes.
6. **Storage capacity.** Workers stream state snapshots in encrypted pieces and
   store large compressed base backups in parts. The host disk reserve and
   any operator-configured app quota determine available capacity. Point-in-time
   restore needs local temporary space for the compressed base backup.
7. **Multi-statement transactions over HTTP.** **Shipped 2026-12-07 (#782, `plugins/postgres/app/tx.ts`).**
   `POST /v1/sql {statements: [...]}` runs up to 100 parameterized statements in one transaction
   (`db.begin`), the first error rolling back all and naming the statement. `POST /v1/tx` opens a
   transaction that spans calls: a reserved connection pinned to a random id, `BEGIN` with optional
   isolation and read-only, `/v1/tx/<id>/sql`, `/commit`, `/rollback`; rolled back after
   `idleTimeoutMs` idle (30 s default, 120 s max) or 5 minutes in all, at most `DB_TX_MAX` (4) open
   so ordinary queries keep pooled connections. Transaction control inside either is refused. A
   session lives in the primary's process, so a failover or restart rolls it back (404 after).
   Image-only change: existing databases get it on their next redeploy.

### Phase 3: usage billing and autoscaling

1. **Charge the meter**: the hourly `UsageReport` for each app becomes a
   charge on the owner's c0mpute.com balance through Infernet's
   `usage-charge` (kind `apps.usage`, idempotency key = app id + hour), with
   the holder as provider (95% node, 5% market fee). Needs a binding from
   the owner key to a c0mpute.com account (the account key DIP 0031 already
   derives) and holder-signed reports a second holder can dispute.

   **Shipped 2026-12-04 for account databases** (`apps/web/src/lib/databases/billing.ts`),
   where the binding already exists (`c0_databases` ties the app id to the
   account). Every hour the recorder files for such a database, from
   2026-12-04 17:00 UTC on, is charged once: idempotency key
   `apps.usage:<app id>:<holder>:<hour>`. In place of disputes, nothing is
   charged on a report's word alone: only a node the gateway lists as a
   holder is paid, usage is cut to the database's size (its CPUs and memory,
   4 GiB of disk, 20 GiB out an hour) and rates to the house rates. An hour
   the balance cannot cover is retried for 7 days, then written off; an
   account with unpaid hours cannot create another database. Not done:
   charging apps and databases deployed with a person's own key (needs the
   owner key binding), suspending a database that stays unpaid, and the
   final partial hour of a destroyed database.
2. **Autoscale** (no flat tiers): a controller (in `c0mpute autoscale`, which
   today scales only rented GPU boxes) reads `/v1/info` and the meter and
   moves `memory_mb` and `millicpus` up on sustained CPU above 70% or a
   buffer cache hit ratio below 95%, down after an idle hour; read replicas
   are added under read load (phase 2). Every step is a record re-sign plus a
   restart on the primary (a few seconds of unavailability until phase 2's
   switchover makes it a promote).

   **Shipped 2026-12-06 for account databases** (`apps/web/src/lib/databases/autoscale.ts`),
   as a controller on c0mpute.com rather than in `c0mpute autoscale`: the
   cloud node holds the owner key of those databases, and a resize is the job
   it already runs (`c0mpute db create` redeploys an existing database at the
   size given and keeps its data and tokens), so no node release was needed.
   Once per metered hour: CPU one step up when the hour averaged over 70%,
   memory one step up when it averaged over 85% or the buffer cache hit ratio
   (pg_stat_database, read through the database's own read-only SQL door) was
   under 95%; after an idle hour (under 10% CPU) CPU one step down, and
   memory too when under 40% of it was used. Steps are 256/512/1024/2048 MiB
   and 0.25/0.5/1/2 CPU, between the smallest size and the database's own
   max. Nothing goes down within 6 hours of the last resize, an hour must run
   entirely at the new size before it is judged, and an account with unpaid
   usage is not made bigger. `PATCH /api/v1/databases/<name>` turns it off,
   sets the max, or resizes by hand. Not done: read replicas under read load,
   databases deployed with a person's own key (they use `c0mpute db scale`),
   and reacting faster than the hourly meter allows.
3. **Scale to near zero**: an idle database keeps disk and RAM only; the
   CPU term of its bill goes to zero.

## Drawbacks and limits (phase 1, honestly)

- HTTP only: no `psql`, no ORMs that need the wire protocol, 700 KiB request
  and 5 MiB response bodies, 15 s per request.
- Up to 30 s of writes can be lost on failover; a healed partition can run
  two primaries briefly (the lower epoch stops).
- Snapshots stop working above 1 GiB of `/data`.
- Charged only for databases made from an account (phase 3, item 1); a
  database deployed with your own key is still metered only.
- Three copies needs three app-hosting nodes with room. On 2026-12-02 the
  network has two that take our deploys (vienna2, vienna) plus dev2 at its
  4-app cap.

## Alternatives considered

- **PGDATA on a c0mpute storage mount** (one shared volume, failover by
  remount): PRD 013 measured the reasons this corrupts or crawls.
- **rqlite/dqlite**: Raft-replicated SQLite gives multi-node writes now, but
  the ask is Postgres and pgvector.
- **CloudNativePG / Patroni**: need a shared consensus store (etcd,
  Kubernetes) the network does not have; the app primary election already
  plays that role.
