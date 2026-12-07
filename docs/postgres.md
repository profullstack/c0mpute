# c0mpute db: PostgreSQL + pgvector + PostGIS

A Postgres 17 database with pgvector and PostGIS, run by the network the way
[apps](apps.md) are: three copies on three nodes, one primary, failover when
it goes away. You pay for what it uses (CPU, RAM, disk, egress), nothing
flat. Design and roadmap: [DIP 0047](../dips/0047-postgres-on-c0mpute.md).

```sh
c0mpute db create shop                       # 3 copies, 512 MiB, 0.5 CPU
c0mpute db url shop                          # base URL + token (owner only)
c0mpute db sql shop "CREATE TABLE orders (id serial primary key, total numeric)"
c0mpute db sql shop "INSERT INTO orders (total) VALUES (\$1)" --param 19.99
c0mpute db sql shop "SELECT * FROM orders"
c0mpute db scale shop --memory-mb 2048 --cpus 2   # Postgres resizes itself on restart
c0mpute db status shop
c0mpute db destroy shop --yes
```

## RAG in two commands

```sh
c0mpute rag ingest shop ./docs ./README.md --collection docs   # chunk, embed (embed.text), store
c0mpute rag ask shop "how do refunds work?" --collection docs  # retrieve top 5, answer with sources
c0mpute rag search shop "refund window"                        # just the matches
```

Embeddings run on c0mpute nodes (`bge-small-en-v1.5`, 384 dims, by
default; `--model nomic-embed-text-v1.5` for 768). The answer comes from
c0mpute inference.

## The HTTP API

Every gateway serves the database at `http://<gateway>:7777/a/<app_id>/`
with `Authorization: Bearer <DB_TOKEN>`.

```sh
curl -H "authorization: Bearer $DB_TOKEN" -H 'content-type: application/json' \
  -d '{"query":"SELECT $1::int + 1 AS n","params":[41]}' "$DB/v1/sql"
# {"rows":[{"n":42}],"count":1,"command":"SELECT","ms":1}

curl ... -d '{"items":[{"id":"a","vector":[0.1,0.2,0.3],"text":"hello","metadata":{"lang":"en"}}]}' \
  "$DB/v1/collections/notes/upsert"
curl ... -d '{"vector":[0.1,0.2,0.3],"k":5,"filter":{"lang":"en"}}' "$DB/v1/collections/notes/query"
```

| Route | What |
|---|---|
| `GET /health` | 200 when Postgres answers |
| `GET /v1/info` | versions, size, connections, collections |
| `POST /v1/sql` | `{query, params?}`: any SQL, `$1..$n` params |
| `POST /v1/sql` + `readOnly` | `{query, params?, readOnly: true, maxRows?, timeoutMs?}`: one statement as the read-only role, see below |
| `POST /v1/sql` + `statements` | `{statements: [{query, params?}, ...], readOnly?}`: up to 100 statements in one transaction, see below |
| `POST /v1/tx` | `{readOnly?, isolation?, idleTimeoutMs?}`: open a transaction that spans calls (owner token) |
| `POST /v1/tx/<id>/sql` | `{query, params?}`: one statement inside it |
| `POST /v1/tx/<id>/commit`, `/rollback` | end it |
| `GET /v1/collections` | each collection's dim, metric and count |
| `POST /v1/collections/<name>` | `{dim, metric}` (cosine, l2, ip) |
| `POST /v1/collections/<name>/upsert` | `{items:[{id, vector, text?, metadata?}]}`, up to 1000 |
| `POST /v1/collections/<name>/query` | `{vector, k?, filter?}` |
| `POST /v1/collections/<name>/delete` | `{ids}` |
| `DELETE /v1/collections/<name>` | drop it |

Collections are ordinary tables (`vec_<name>`: `id`, `embedding vector(n)`,
`text`, `metadata jsonb`) with an HNSW index, so plain SQL works on them too.
Pass vectors to `/v1/sql` as text and cast: `$1::vector` with `"[0.1,0.2]"`.

## Transactions

A single `{query}` without params already runs as one implicit transaction
(Postgres' simple query protocol), but its statements cannot have params and
you cannot see the results in between. Two ways to do more:

**An array of statements, one transaction.** All commit or none do; the
first error rolls everything back and names the statement:

```sh
curl ... -d '{"statements":[
  {"query":"INSERT INTO orders (total) VALUES ($1) RETURNING id","params":[19.99]},
  {"query":"UPDATE stock SET n = n - 1 WHERE sku = $1","params":["abc"]}
]}' "$DB/v1/sql"
# {"results":[{"rows":[{"id":7}],"count":1,"command":"INSERT"},{"rows":[],"count":1,"command":"UPDATE"}],"ms":4}
# on error: 400 {"error":"...","code":"23505","statement":1,"rolled_back":true}
```

`BEGIN`/`COMMIT`/`ROLLBACK` inside the array are refused (the array is the
transaction). With `readOnly: true` (or the reader token) every statement
runs read-only as the read-only role.

**A transaction across calls.** For logic that reads, decides, then writes:

```sh
tx=$(curl ... -X POST "$DB/v1/tx" -d '{"isolation":"serializable"}' | jq -r .tx)
curl ... -d '{"query":"SELECT n FROM stock WHERE sku = $1 FOR UPDATE","params":["abc"]}' "$DB/v1/tx/$tx/sql"
curl ... -d '{"query":"UPDATE stock SET n = n - 1 WHERE sku = $1","params":["abc"]}' "$DB/v1/tx/$tx/sql"
curl ... -X POST "$DB/v1/tx/$tx/commit"     # {"committed":true}
```

It pins one Postgres connection until it commits or rolls back. It is
rolled back when idle for `idleTimeoutMs` (default 30 s, at most 120 s), or
after 5 minutes in all, or when the primary restarts or fails over (then the
id answers 404). After a failed statement only rollback works (commit
answers 409 and rolls back). At most 4 are open at once (`DB_TX_MAX`, up to
8), so they never take every pooled connection. Owner token only.

## Agents: read-only mode

`POST /v1/sql` with `"readOnly": true` is the door for agent layers such as
[agent.database.pit.world](https://agent.database.pit.world/#databases), which hold the
owner token and hand agents their own scoped tokens.

```sh
curl ... -d '{"query":"SELECT name FROM places WHERE ST_DWithin(geom::geography, $1::geography, 1000)",
              "params":["POINT(-122.4 37.8)"],"readOnly":true,"maxRows":100,"timeoutMs":5000}' "$DB/v1/sql"
# {"rows":[...],"count":1,"command":"SELECT","ms":3,"truncated":false}
```

- The statement runs as `c0mpute_ro`: a login role in `pg_read_all_data` and nothing else (no
  write grants, not a superuser, `default_transaction_read_only`), with a fresh password every
  start. `COPY ... TO PROGRAM`, `pg_read_file`, `lo_export` and `SET ROLE` are closed to it.
- It runs inside a `READ ONLY` transaction with `statement_timeout = timeoutMs` (1..12000,
  default 12000). A write is refused by Postgres (`code` 25006), a timeout is `code` 57014.
- Exactly one statement: `SELECT 1; COMMIT; DROP ...` and transaction or session control
  (`BEGIN`, `SET`, `RESET`, ...) are refused with a 400 before Postgres sees them.
- `maxRows` (1..10000, default 1000) cuts `rows`; `count` is the full count and `truncated`
  says whether anything was cut.
- `GET /v1/info` lists `capabilities` (`readOnly`, `postgis`) and `extensions`. A client should
  not send `readOnly` to a database that does not advertise it: an older app ignores the flag.

## The read-only token

Every database also has `DB_RO_TOKEN` (generated with the others; a database
created before it gets one on its next `c0mpute db create <name>`). With it,
`POST /v1/sql` always runs as the read-only role `c0mpute_ro` (as if
`readOnly: true` were sent; `readOnly: false` is a 403), and only
`GET /v1/info`, `GET /v1/collections` and collection queries answer. Hand it
to dashboards, agents and anything that only reads. `c0mpute db url <name>`
prints both tokens (`--json` for scripts); `/v1/info` lists `readerToken` in
`capabilities`.

## From your c0mpute account (API, OAuth, dbml.db)

No node of your own needed: c0mpute.com creates databases for your account
through the c0mpute cloud node, which runs `c0mpute db create|destroy` under
its own key (custodial, like cloud hosting pushes) and reports the app id and
both tokens back; c0mpute.com keeps them encrypted and shows them only to you.

```
GET    /api/v1/databases                     {databases: [{name, status, url, replicas, live: {healthy, copies, holders}}]}
POST   /api/v1/databases                     {name, memory_mb?: 256-2048, cpus?: 0.25-2, replicas?: 2-3} -> 202
GET    /api/v1/databases/<name>              status, holders (and where they are), Postgres version and size, meter
GET    /api/v1/databases/<name>/credentials  {url, sql_url, token, ro_token}
DELETE /api/v1/databases/<name>              deletes it everywhere (irreversible)
```

A browser session, a full API key, or an OAuth key with the `db` scope (the
consent page says what it allows). [dbml.db](https://dbml.db.pit.world/databases)
uses that scope: Sign in with c0mpute, then deploy DBML schemas as reviewed
migrations, pull live schemas back to DBML and run SQL. Status goes `queued`
-> `creating` (the cloud node has it; the first build of the template takes a
few minutes) -> `ready`; `live.healthy` says when a primary answers. At most 3
databases per account for now (`C0MPUTE_DB_MAX_PER_ACCOUNT`).

## GIS and GPS

Every database has PostGIS 3.7, pgRouting, H3, cube + earthdistance, pg_trgm, fuzzystrmatch and
btree_gist next to pgvector, created at each start (`GET /v1/info` lists them). A database
created before this keeps its old image until it is redeployed. For example, sites near a
phone's GPS fix:

```sh
c0mpute db sql notes "CREATE TABLE sites (id serial PRIMARY KEY, name text, geo geography(Point, 4326))"
c0mpute db sql notes "CREATE INDEX ON sites USING gist (geo)"
c0mpute db sql notes "INSERT INTO sites (name, geo) VALUES (\$1, ST_MakePoint(\$2, \$3)::geography)" --param Austin --param=-97.7431 --param 30.2672
c0mpute db sql notes "SELECT name, ST_Distance(geo, ST_MakePoint(-97.74, 30.27)::geography) AS m FROM sites WHERE ST_DWithin(geo, ST_MakePoint(-97.74, 30.27)::geography, 5000) ORDER BY m"
```

`ST_AsGeoJSON(geo)` gives GeoJSON for maps; `h3_lat_lng_to_cell(point(lng, lat), 9)` buckets points
into hexagons; `pgr_dijkstra(...)` routes over an edge table.

## What it costs

The app meter's rates, per database: $0.01 per CPU-hour used, $0.002 per
RAM GiB-hour, $0.004 per disk GiB-month, $0.01 per GiB sent out (inbound
free). A 512 MiB database at full CPU all month is about $4.40; an idle one
costs its RAM and disk.

Databases made from an account (c0mpute.com `/api/v1/databases`, dbml.db)
are charged from your c0mpute balance every hour, for hours from
2026-12-04 17:00 UTC on (DIP 0047 phase 3). The node that ran the hour earns
95%, the market fee is 5%. What a node reports is cut to what the database
was sized for and to the rates above before it is charged, and only a node
the gateway lists as a holder of your database is paid. An hour your balance
cannot cover is tried again for 7 days; while any is unpaid you cannot create
another database. `GET /api/v1/databases/<name>` shows `billing`: charged,
unpaid, hours. A database you deploy with your own key (`c0mpute db create`)
is still metered only.

## Autoscaling

A database made from an account sizes itself (DIP 0047 phase 3). Once an
hour c0mpute.com looks at what it used of the size it has:

- **Up one step** when the hour averaged over 70% of its CPU, over 85% of its
  memory, or Postgres found under 95% of the pages it wanted in memory.
- **Down one step** after an idle hour (under 10% CPU): CPU first, memory too
  when under 40% of it was in use.

Steps are 256, 512, 1024, 2048 MiB and 0.25, 0.5, 1, 2 CPU. It never goes
past the max you set (default: the largest size) and never goes down within
6 hours of the last resize. Every step restarts the database once, on the
same data and the same tokens. You pay for what it uses at the size it has,
so a bigger size only costs more when the database is actually busier.

```
PATCH /api/v1/databases/<name>
  {"autoscale": false}                      leave it at the size it has
  {"max_memory_mb": 1024, "max_cpus": 1}    how far up it may go
  {"memory_mb": 1024, "cpus": 1}            resize now
```

`GET /api/v1/databases/<name>` shows `autoscale`: on or off, the max, and
when and why it last resized. While a resize is in flight the status is
`scaling` and the database keeps answering until it restarts. A database you
deployed with your own key is resized with `c0mpute db scale`.

## Streaming copies (DIP 0047 phase 2)

By default a database's standbys hold snapshots of it, so a failover can lose
up to one snapshot interval of writes. With `--replication stream` every
standby runs Postgres too, as a hot standby fed by the primary's WAL as it is
written, and a failover loses at most the replication lag (normally well under
a second):

```sh
c0mpute db create shop --replication stream            # async: commits never wait
c0mpute db create shop --replication stream --sync on  # commits wait for a streaming standby
c0mpute db create shop --replication stream --sync strict   # always: no standby, no commit
c0mpute db status shop      # each copy's WAL position, and each standby's lag and sync state
```

- **How the WAL travels.** Postgres physical streaming replication, between
  the primary's container and each standby's, carried over the authenticated
  c0mpute connection between the two nodes (a libp2p stream, the same
  encryption and peer identity as everything else). Nothing listens on a
  network port: each container sees a Unix socket the node mounts
  (`/run/c0mpute/pg` on the primary, `/run/c0mpute/up` on a standby). The
  primary's node admits a stream only from a live holder of the database on
  its host list, and only for the epoch it is primary at; Postgres then wants
  the replication role's password (derived from the database's secret
  password, which every holder has). The superuser cannot log in over that
  socket at all.
- **Failover.** When the primary stops, the standby that replayed the most of
  its WAL is elected at `epoch + 1` and its own copy is promoted (a new
  timeline the other standbys follow). The epoch fences the old primary: no
  standby streams from it, and when it comes back it sees the higher epoch,
  stops, and rejoins as a standby with a fresh base backup (its diverged
  writes are dropped, as with snapshots).
- **Sync.** `on` waits for any one streaming standby; when none has streamed
  for 10 s the primary stops waiting (`degraded` in status) instead of
  refusing writes. `strict` never stops waiting: with no standby a commit
  waits until one comes back and acknowledges it (the HTTP call gives up at
  the gateway's 15 s first; the statement timeout does not end a commit's
  wait, and the row becomes visible once a standby has it). `off` (the
  default with streaming) never waits.
- **Snapshots keep running** as the bootstrap and disaster copy, and as the
  failover path whenever streaming cannot decide: if any holder that could
  take over is an older node (or runs apps in a VM, which cannot share the
  sockets), every holder elects by snapshot exactly as before, and a standby
  that stopped streaming before the newest snapshot was taken is not trusted
  over it.
- **Opt-in and reversible.** Without the flag nothing changes; a redeploy or
  `db scale` keeps the mode it had; `--replication snapshot` turns it off.
  Existing databases stay on snapshots until redeployed with the flag.
- **Cost.** Each standby now runs a container (memory it had already
  reserved). Standby containers are not metered in this release; only the
  primary's use is billed, as before.

## Point-in-time restore (WAL archive)

```sh
c0mpute db create shop --replication stream --archive on          # 7 days kept
c0mpute db create shop --archive-days 14                          # change it later (1-35)
c0mpute db restore shop --to 2026-12-07T09:30:00Z --as shop-0930  # a new database, as of then
c0mpute db restore shop --to latest --as shop-copy                # everything archived
```

- **Archive.** The primary's Postgres archives every finished WAL segment
  (at least once a minute while there are writes, `archive_timeout`) and
  takes a base backup a day (`pg_basebackup`, and one at once when the
  archive is turned on or after a restore). Its node moves each into an
  encrypted c0mpute storage volume: three self-healing copies of ciphertext,
  sealed under a key derived from the database's app key, so only you and
  the database's holders can open it. A failover hands the archive to the
  new primary, which keeps writing it.
- **Retention.** Bases older than the window go, except the newest of them
  (a restore to the start of the window needs it), and so does the WAL from
  before the oldest base kept.
- **Restore** runs on the machine that created the database (it has the key):
  it reads the archive, picks the newest base at or before the time and the
  WAL after it, creates a new database with the same size and settings,
  stages the files into it through its API and lets Postgres replay to the
  time (`recovery_target_time`), then promote. The source is never touched.
  A target newer than the archive's newest segment restores everything
  archived (and says so).
- **Cost.** The archive's size counts as the database's disk, at the same
  rate as its other disk (no new price).
- **Limits.** If the node falls far behind (64 files waiting), Postgres skips
  segments rather than fill the primary's disk: a gap in what can be
  restored. A restore whose target falls after the last commit the archive
  holds can end before reaching it (Postgres stops with "recovery ended
  before configured recovery target was reached"); use `--to latest` then.
  The followers of a restored database rebuild themselves from it (within
  about 10 minutes). Base backups are capped at 1.5 GiB.

## Private access from apps on c0mpute

An app running on c0mpute can reach its database without the public gateway:
a real Postgres connection (`psql`, any driver, ORMs, transactions, no 700 KiB
or 15 s limits) to a Unix socket inside its container, carried over the
c0mpute connection between the app's node and the database primary's node.
The database must stream (`--replication stream`).

```sh
c0mpute db create notes --replication stream
c0mpute db grant notes --app web                 # prints DATABASE_URL=... (login app_web, a fresh password, host=/run/c0mpute/db/notes)
c0mpute apps secrets set web DATABASE_URL='<the line db grant printed>'
c0mpute apps deploy . --name web --env C0MPUTE_DATABASES=notes=<notes app id>
```

Inside `web`, `/run/c0mpute/db/notes/.s.PGSQL.5432` is the database
(`psql "$DATABASE_URL"`, or libpq `host=/run/c0mpute/db/notes`). It follows
the primary through failovers: a new connection after a failover reaches the
new primary.

Who gets in, checked by the database primary's node on every connection:

- the app lists the database in its signed record (`C0MPUTE_DATABASES=<link>=<db app id>`,
  up to 8 links), and the app is signed by the database's owner key or is on
  the database's client list (`c0mpute db create notes --client <app id>`,
  repeatable; `--client none` clears it);
- the connecting node really runs that app now (a live holder running the
  version in its record), for the database's current primary epoch;
- then Postgres wants the login's password (`db grant` makes one per app:
  reads and writes, or `--read-only`). The superuser and the replication role
  cannot log in over these sockets.

Limits: an app node that runs apps in a VM per app (Kata) cannot share Unix
sockets with the container, so the app gets no socket there (use the HTTP API).
Account databases made on c0mpute.com are owned by the cloud node's key, so
an app needs `--client` on the database, which today means the cloud node
redeploying it (not exposed in the web API yet).

## Limits today (DIP 0047 phase 1)

- **HTTP from outside c0mpute.** No public `postgres://` URL; apps on
  c0mpute get a real Postgres socket (above), everyone else the HTTP API. Requests up to 700 KiB, responses up to 5 MiB,
  12 s per statement.
- **Failover can lose up to one snapshot interval** of writes (30 s by
  default; `--snapshot-secs`), unless the database streams
  (`--replication stream`, above): then the replication lag, or nothing with
  `--sync strict`.
- **1 GiB of data** at most, until WAL-based replication replaces the
  snapshot tar.
- Three copies need three nodes running apps with room; `db status` shows
  how many hold it.

## Running it by hand

The CLI wraps an ordinary app deploy:

```sh
c0mpute apps secrets set shop POSTGRES_PASSWORD=... DB_TOKEN=... DB_RO_TOKEN=...
c0mpute apps deploy plugins/postgres/app --name shop --port 8080 --health /health \
  --state /data --snapshot-secs 30 --memory-mb 512 --cpus 0.5 --replicas 3
bash plugins/postgres/app/smoke.sh "http://127.0.0.1:7777/a/<app_id>" "$DB_TOKEN" "$DB_RO_TOKEN"
```
