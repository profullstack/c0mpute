---
dip: 0045
title: "dbml: database schemas as a paid plugin every node serves, and clean-room scaffolds"
status: Accepted
authors:
  - riotcoder@profullstack.com
created: 2026-11-30
updated: 2026-11-30
---

# DIP 0045: `dbml` on the c0mpute network

## What

The [dbml.db](https://github.com/profullstack/dbml.db) engine (MIT) as a
c0mpute plugin: validate, parse, summarize, review, format, DBML to SQL and
SQL to DBML, plus a clean-room `scaffold` op. Every node serves it by default;
c0mpute.com sells it per call over an API, its MCP server and the CLI.

```
$ c0mpute dbml review schema.dbml
score 82/100 (0 errors, 2 warnings, 3 info)
warning unindexed_foreign_key      line 9: posts.user_id references users but no index starts with it.
...
c0mpute dbml: served by 12D3KooW..., $0.001, balance $4.2310
```

## Engine and runner

- `packages/dbml-engine`: dbml.db's `dbml.js` and `syntax.js` (ported; optional
  cardinalities like `<?` and `0..*` are read as one/many, which upstream
  mis-sided), `scaffold.js` (new) and `ops.js`, one table of ops answering
  `{status, body}` exactly like dbml.db's HTTP API: 200, 422 when the schema
  does not parse (`validate` always 200), 400/413 for bad input.
- `runner.js`, bundled with `bun build` into one 16 MB file and committed as
  `plugins/dbml/runner/dbml-runner.mjs.zst` (1.6 MB, zstd -19). The binary
  embeds it (`include_bytes!`), writes it to `<data_dir>/dbml/` and keeps one
  runner open with the box's own `node` (18+) or `bun` (on PATH, ~/.bun, or
  mise). JSON lines in and out, no network, no files:

```
in:  {"id": "dbml_x", "op": "review", "body": {"dbml": "..."}}
out: {"id": "dbml_x", "status": 200, "ms": 3, "body_json": "{...}"}
```

`body_json` is the answer as a string so every hop passes the exact bytes. A
job over 20 s kills the runner (the job reports `ran: false`, unbilled) and a
fresh one starts. Engine version `"1"` (bump it when answers change):
c0mpute.com only hands jobs to nodes reporting its own engine version.

A container image was the other option (dbml.db ships a Dockerfile). Rejected
for the default role: most nodes have no docker, and a 150 MB image per node
for millisecond jobs is heavier than one embedded file and a runtime the
installer already provides (mise installs bun for the TUI).

## Role

`dbml`, on by default (`default_roles` and `worker start` without `--roles`).
Off: `[dbml] enabled = false` or `C0MPUTE_DBML=0`. Ready once the runner
answers `hello` with the expected engine; a node with no node/bun says so in
`c0mpute status` and looks again every 10 minutes. Ready nodes advertise
`c0mpute:role:dbml`.

## Dispatch: signed long poll, any node

Like exec (DIP 0040), but open to every node: `POST /api/v1/nodes/dbml` with
`{peer_id, ts, signature, state}`, signed
`"c0mpute node poll v1\nsite: <site>\nnode: <peer_id>\nts: <ts>\nstate: <sha256 hex of state>"`.

State:

```json
{"v": 1, "ready": true, "reason": null, "engine": "1", "runtime": "node 24.11.1",
 "free": 8, "version": "0.3.137",
 "results": [{"id": "dbml_...", "ran": true, "status": 200, "body_json": "{...}", "ms": 4, "error": null}]}
```

Answer `{"jobs": [{"id", "op", "body"}], "ack": ["dbml_..."]}`. An empty poll
is held up to 20 s. A node keeps an answer until it is acked (16 or 6 MiB per
poll). Jobs run between polls, so an answer goes out in the very next poll.

c0mpute.com keeps the queue in memory (calls live for seconds; one process).
A call nobody takes in 8 s, a taken call with no answer in 25 s, a node that
reports `ran: false`, or no node online: c0mpute.com answers it with its own
copy of the engine, uncharged.

## Trust: re-run

Jobs are deterministic, so checking is running them again. c0mpute.com
re-runs every answer from a node until it has passed 20 checks, then 1 in 10.
A different answer bans the node for 24 h and the caller gets c0mpute.com's
answer, uncharged. One exception: when both answers report errors with the same
status, the wording can come from the JavaScript engine itself (V8 vs JSC), so
c0mpute.com uses its own, uncharged, and keeps the node.

## Price

- **$0.001 per successful call** (HTTP 200). Bad input (400/413), a schema that
  does not parse (422), and calls answered by c0mpute.com cost nothing.
- **First 10 calls a day free** per account (counted in SQLite Cloud, given
  back when the call fails or no node served it), the same allowance as free
  inference queries.
- Charged once per call through Infernet `usage-charge`, kind `dbml.call`,
  provider `c0mpute:<peer id of the node that served it>`, idempotency key
  `dbml:<id>`: the node keeps 95%, the house 5% (the market fee), referral
  commission out of the fee. Balance checked before the call; a refused charge
  is a 402 and the answer is dropped. Billing unreachable: served uncharged.
- Our own accounts (admins) are never charged.
- `rules` and `syntax` are free and need no sign-in.

`GET /api/v1/dbml/price` publishes these numbers and how many nodes are online.

x402 on the node gateway (a buyer paying a node directly, no account) is not in
this DIP: the gateway's x402 sells day passes to crawlers, and a $0.001
per-call settlement is below what a USDC payment can carry. A day pass for the
dbml API on gateways can follow the same pass model when a buyer asks for it.

## API, MCP, CLI

```
POST /api/v1/dbml/{validate|parse|summary|review|format|dbml-to-sql|sql-to-dbml|scaffold}
  JSON {dbml | sql | schema | input, dialect?, rules?, target?, from?, name?}
  or text/plain with options in the query (?dialect=mysql)
  200/422/400: dbml.db's answer + "c0mpute": {id, served_by, verified, cost_usd, free, free_left, balance_usd, price_usd, note?}
  402 {error: {code: "no_account" | "insufficient_balance", top_up_url}}
GET /api/v1/dbml/rules | /syntax | /price | /api/v1/dbml
```

MCP on `c0mpute.com/api/mcp`: `validate_dbml`, `parse_dbml`, `summarize_dbml`,
`review_dbml`, `format_dbml`, `dbml_to_sql`, `sql_to_dbml` (dbml.db's names),
`scaffold_dbml`, `list_review_rules`, `dbml_syntax`.

CLI: `c0mpute dbml validate|parse|summary|review|format|to-sql|from-sql|scaffold|rules|syntax <file|->`
with `--dialect`, `--rules`, `--target`, `--name`, `--out`, `--json`, and
`--local` (this binary's own engine, free, offline).

## Clean-room app cloning: step one

"Clone an app clean-room and host it on c0mpute" starts from the data model.
`scaffold` takes a database schema (SQL DDL, Rails schema.rb, or DBML) and
returns:

- the schema as canonical DBML (the model the new app owns),
- its review (score and findings to fix before building on it),
- `0001_init.up.sql` and `0001_init.down.sql` for the target: SQLite by default
  (c0mpute apps backends keep their state in SQLite, DIP 0031), or postgres,
  mysql, mssql, oracle. The SQLite emitter is ours (tables with inline foreign
  keys, enums as CHECK constraints, composite keys, indexes, portable defaults);
  the others are @dbml/core's exporter plus a generated down migration.

Clean-room means schema and behaviour only. `scaffold` never takes the original
application's source code (anything that does not parse as a schema is refused
with that reason) and never its data (INSERT and COPY rows are refused). The
next steps (an API from observed behaviour, then `c0mpute apps deploy`) are
written from the model and what the app does, not from its code.

## Not done

- x402 on node gateways for dbml (above).
- Steps after the schema: generating an API, tests and a deployable backend.
- Diagram rendering (dbml.db TODO).
