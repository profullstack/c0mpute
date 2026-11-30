# DIP 0045: rent-a-dbadmin, an AI Postgres DBA billed at usage + 5%

Status: live (web, API, MCP). CLI: later (API and MCP cover agents today).

## What it is

A renter gives a `postgres://` URL for a read-only role. On a daily or weekly
cadence (or "check now", at most every 10 minutes) c0mpute.com runs a
read-only health probe against the database and reports ranked findings, each
with the exact SQL that fixes it, plus a written review from a model on the
c0mpute network. It never changes the database.

## The probe

`lib/dbadmin/probe.ts`: one shell script run as a house exec job (DIP 0040,
image `python`, `network: true`, so it only lands on a host whose apps egress
guard is in: no private networks). It installs psql and connects with the URL
from the job env (never the command line), in a session with
`default_transaction_read_only=on`, `statement_timeout=15000`,
`lock_timeout=2000`. Nine checks, each printed as a JSON section: server and
settings, table sizes / dead rows / scans / vacuum, tables without a primary
key, foreign keys without an index, unused indexes, cache hit ratio and
deadlocks, connections by state, queries running over 5 minutes, and the
slowest statements (pg_stat_statements, when installed). A check that errors
keeps its error text; the rest still run.

Rule-based findings need no model (FK without index → `CREATE INDEX
CONCURRENTLY`, bloat → `VACUUM (ANALYZE)`, unused index over 8 MB → `DROP INDEX
CONCURRENTLY`, no PK, seq scans on big tables, cache < 95%, connections > 80%
of max, idle in transaction > 5 min, long queries, pg_stat_statements off).
The model writes the summary, ranked issues and settings advice from the probe
and those findings; if it fails, the findings stand alone.

Verified against a real Postgres 16 with a non-superuser role holding only
`pg_read_all_stats`.

## Money (the market rule: usage + 5%)

- Inference: tokens at the network's posted price, billed by Infernet to the
  renter as ordinary chat usage (its own house fee inside).
- Probe time: the exec price ($0.001 + $0.0001 per started second) x 1.05,
  charged as Infernet usage kind `exec.run` (house), `meta.product:
  "rent.dbadmin"`, idempotent per run. No new Infernet kind needed.
- A check that never reached the database charges nothing and pauses with the
  connection error. A spend cap (default $2) stops it before a run that could
  cross it. About a cent per check.

## Safety

URLs: postgres/postgresql only, a user required, localhost / RFC 1918 /
link-local / CGNAT / ULA / `.local` / `.internal` refused at the API; the
exec host's egress guard refuses private networks at the network layer. The
URL is sealed with C0MPUTE_PLUGIN_KEY (AAD `dbadmin:<id>`), shown only with the
password masked, and deleted on stop.

## Surfaces

- Web: `/rent/dbadmin`; listed on `/market`, `/rent`, the nav and the sitemap.
- API: `GET|POST /api/v1/dbadmins`, `GET|POST /api/v1/dbadmins/<id>` (pause,
  resume, stop, run, cap, url).
- MCP: `rent_dbadmin` (needs `confirm_charge: true`), `list_dbadmins`,
  `dbadmin_status`, `dbadmin_control`.
