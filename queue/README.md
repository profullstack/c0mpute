# c0mpute distributed job queue

Submit 100 videos for transcoding, close the laptop, come back to 100 individual outcomes.
Workers pull jobs as slots open. If a machine disconnects, the others finish its work. Finished
videos can be downloaded while the rest are still running.

Pilot scope: independent background jobs for approved tenants, run by an operator's trusted
machines. The first workload is FFmpeg whole-file transcoding: one job is one immutable input
and one versioned output preset. A group is a submission convenience with per-job status.

| Piece | Where |
| --- | --- |
| Coordinator (Hono API, stateless) | `src/server.ts`, `src/api.ts`, `src/core.ts` |
| Queue logic (one database function per operation) | `sql/functions.sql` |
| Database drivers: c0mpute db or a PostgreSQL server | `src/db.ts` |
| Worker (pulls, so it runs behind NAT) | `src/worker.ts`, started with `c0q worker run` |
| CLI with a live terminal view | `src/cli.ts` (`c0q`) |
| MCP (stateless streamable HTTP) | `POST /mcp`, `src/mcp.ts` |
| Mobile-first PWA | `public/` |
| Schema | `migrations/001_init.sql` |

Only coordinators write queue state, and they keep none of it themselves. Not in the pilot: public node enrollment, provider
payouts, splitting one video across nodes, job dependency graphs. `workload_type` and
`workload_version` on every job are reserved for a later Infernet inference adapter.

## Use it

```sh
curl -fsSL https://<coordinator>/install.sh | sh     # needs bun
c0q login --url https://<coordinator> --key <api key>
c0q limits                                            # published limits and presets
c0q submit *.mov --preset h264-720p --watch
c0q submit --manifest jobs.json                       # [{"file": "a.mov", "preset": "h264-480p"}, ...]
c0q fetch <group> -o out/                             # safe to repeat while jobs still run
c0q rerun <group>                                     # failed or canceled jobs, as new linked jobs
```

Every command takes `--json`. `c0q submit` keeps its idempotency key and finished uploads on
disk until the coordinator has answered, so running the same command again after a crash or a
network failure continues that submission instead of creating a second group.

Agents use the same tenant key at `POST /mcp`: `queue_create_input`, `queue_finalize_input`,
`queue_submit`, `queue_status`, `queue_cancel`, `queue_result`, `queue_list_groups`,
`queue_limits`. Tools return IDs and artifact references, so an agent can poll later.

## Signing in on the web page

The page signs people in with **Sign in with c0mpute**: OAuth 2.1 authorization code + PKCE as a
public client, through `@profullstack/bridges` (`src/auth.ts`). The queue asks c0mpute one
question, who this is, with c0mpute's identity-only `profile` scope (user id, DID and name; no
balance, no spending, no other route), and revokes the access token straight away, so it never holds a key to
anyone's account. Accounts bind to the c0mpute user id, never to an email or a name.

| Who signs in | What they get |
| --- | --- |
| A user id listed in `QUEUE_OPERATOR_SUBS` | Operator: the overview, accounts to approve, every group |
| Anyone else, the first time | A tenant bound to their user id, waiting for approval. They can see that and nothing else |
| An approved account | Tenant: upload, submit, download, make an API key for the CLI and agents |

A session is a row in `sessions` behind an httpOnly, SameSite=Lax cookie. `POST /auth/signout`
deletes the row and the cookie, so a copied cookie is dead too. Requests that carry the cookie and
change something must come from the page's own origin. API keys (CLI, MCP, workers) are unchanged,
and a tenant's keys stop working while its account is suspended.

```sh
# once per coordinator: register the public client, then set these in app.env
curl -s https://c0mpute.com/api/oauth/register -H 'content-type: application/json' \
  -d '{"client_name":"c0mpute queue","redirect_uris":["https://<coordinator>/auth/c0mpute/callback"]}'
C0MPUTE_OAUTH_CLIENT_ID=c0c_...     # empty = web sign-in is off
QUEUE_OPERATOR_SUBS=u_...,u_...     # c0mpute user ids (`c0mpute whoami`)
LEGACY_HOSTS=old.example.com        # optional: an old hostname 301s (308 for POST) to PUBLIC_URL;
                                    # requests with an API key are still answered there
C0MPUTE_OAUTH_SCOPE=profile         # default: c0mpute's identity-only scope (user id and name)
```

## HTTP API

Bearer key (or, from the web page, the session cookie) on everything except `/v1/limits`. Errors are `{"error": {"code", "message", "details"}}`.

| Call | What it does |
| --- | --- |
| `POST /v1/inputs` `{filename, size_bytes, md5}` | Returns `input_id` and a scoped, time-limited upload URL |
| `POST /v1/inputs/:id/finalize` | Verifies size and checksum; the input is then immutable and usable |
| `POST /v1/groups` `{name?, jobs: [{input_id, preset, preset_version?}]}` + `Idempotency-Key` | Up to 100 pairs, created in one transaction. An invalid entry returns its index and reason. Same tenant, key and body returns the original IDs; a changed body is `409 idempotency_conflict` |
| `GET /v1/groups`, `GET /v1/groups/:id` | Counts for queued, running, succeeded, failed, canceled; a delayed retry counts as queued and shows `next_eligible_at` |
| `GET /v1/jobs/:id`, `GET /v1/jobs/:id/attempts` | One job, its waiting reason or last error, and its attempt history |
| `POST /v1/jobs/:id/cancel`, `POST /v1/groups/:id/cancel` | Ends queued or running jobs and revokes leases. A job whose completion already committed keeps its state |
| `POST /v1/jobs/:id/result-url` | Time-limited download URL, size, md5 and retention expiry |
| `POST /v1/groups/:id/rerun` `{job_ids?}` | New jobs linked to the originals (`rerun_of`), in a new group |
| `POST /v1/keys` | From the signed-in page only: a new API key for that account, shown once |
| `PATCH /v1/admin/tenants/:id` `{approved}` | Operator: approve or suspend an account |

## How a job is owned

- **Claim.** One short transaction (`c0q_claim`): lock the worker row, pick the oldest eligible compatible
  jobs with `FOR UPDATE SKIP LOCKED`, create one attempt per job with a unique token and a
  server-time expiry. Capped by free slots, the enrolled ceiling and `CLAIM_LIMIT` (default 1).
- **Renew.** Every 20 s against a 90 s lease. Only the current, unexpired token renews.
  Progress is reported on its own call and never extends a lease.
- **Worker disappears.** Recovery runs at startup and every 5 s whether or not anyone is
  polling. The job is eligible again at once; lease loss counts against the attempt budget. A
  worker that reconnects is told its lease is gone and drops the work.
- **Complete.** The worker uploads to its own attempt key (`attempts/<job>/<attempt>/output.ext`).
  The coordinator checks the stored object's size and md5, then in one transaction checks the
  lease and job state, publishes that object reference and records success. Replaying the
  winning completion returns the recorded success. Stale or superseded attempts get `409` and
  are counted, never published.
- **Fail.** `corrupt_input` and `unsupported_input` fail the job at once. Anything else retries
  with jittered exponential backoff up to three attempts in total, then surfaces the last cause.
- **Cancel.** Revokes the lease; the worker stops at its next renewal. A cancellation that
  commits first prevents publication.

Execution can happen more than once. Clients see one committed outcome per job. Losing attempt
objects are deleted after `GC_GRACE_SECONDS` (one hour); published results are kept for
`RETENTION_DAYS` and the expiry is shown with the result.

## Database

Queue state lives in PostgreSQL. Every operation that changes it (submit, claim, renew, complete,
fail, cancel, rerun, expiry recovery) is one `c0q_*` function in `sql/functions.sql`, called as a
single statement. One call is one transaction, with the row locks and `SKIP LOCKED` inside it.

That is what lets the queue run on **c0mpute db**, PostgreSQL on the c0mpute network (one primary,
standbys on other nodes, failover), which is reached over HTTP one statement at a time:

```sh
c0mpute db create c0q --replicas 3 --snapshot-secs 10
C0MPUTE_DB_URL=https://<gateway>/a/<app id>   C0MPUTE_DB_TOKEN=<owner token>
```

`C0MPUTE_DB_READ_URL` names a read replica of that database (c0mpute db phase 1c: a hot standby a
few seconds behind). Only reads that may be slightly stale use it, the group list and the operator
overview, and they fall back to the primary whenever the replica does not answer. One group, one
job, and everything a worker does always read the primary.

Without `C0MPUTE_DB_URL` the coordinator talks to `DATABASE_URL` directly; the logic is the same
functions either way, and CI runs the whole suite through both drivers. `scripts/copy-db.ts` moves
an existing queue from a PostgreSQL server onto c0mpute db.

Know the trade: c0mpute db standbys are restored from state snapshots, so a failover can lose
the last `--snapshot-secs` (10 s at the minimum) of committed writes. For the queue that means a
submission acknowledged in that window can disappear and a job completed in it can run again.
Clients that keep their idempotency key and resubmit get the same group back or a fresh one.

## Storage

One interface, two drivers. With `R2_ACCOUNT_ID`, `R2_BUCKET`, `R2_ACCESS_KEY_ID` and
`R2_SECRET_ACCESS_KEY` set, media lives in a private R2 bucket and everyone gets presigned URLs
for exactly one object and one method. Without them the coordinator hosts objects itself under
`STORAGE_DIR` behind HMAC-signed URLs with the same shape. Either way a worker can read only
its claimed input and write only its own attempt destination. Uploads are single-part, so the
object's MD5 can be checked without downloading it.

## Workers

```sh
c0q admin worker add <name> --slots 4      # the operator approves a machine; prints its token
c0q worker run --url https://<coordinator> --token <token> --slots 4 --threads 2
```

A slot is one transcode: `--threads` CPUs, an optional `--memory-mb` cap, temporary disk of
three times the input, and the published wall-clock limit. Presets are a versioned allowlist
compiled into the worker (`src/presets.ts`); arguments never arrive over the wire. Playlists
and stream descriptions are refused and FFmpeg is held to the `file` protocol. The protocol is
versioned and an unsupported version is refused at enrollment. `SIGTERM` drains: the worker
takes no new claims and exits when its active jobs finish. `c0q admin worker drain <name>`
does the same from the operator's side.

## Operating

`c0q admin overview` (or `GET /v1/admin/overview`) shows ready jobs by preset, oldest ready
age, compatible workers online, active slots, lease expirations, stale completions, retry
reasons, bytes transferred, and queue delay apart from download, CPU and upload time.

Before production the product owner sets `MAX_INPUT_BYTES`, `MAX_RUNTIME_SECONDS`,
`RETENTION_DAYS` and per-tenant concurrency (`max_running`) from pilot costs. They are published
at `/v1/limits`, in `c0q limits` and on the PWA sign-in page.

## Develop

```sh
bun install
TEST_DATABASE_URL=postgres://.../c0q_test bun test    # database name must contain "test"; needs ffmpeg for the end-to-end test
DATABASE_URL=postgres://.../c0mpute_queue QUEUE_ADMIN_KEY=dev bun src/server.ts
TEST_DB_DRIVER=http TEST_DATABASE_URL=... bun test    # the same suite through the c0mpute db driver
```

`deploy/install.sh` sets up a coordinator (systemd user units, nginx, certificate) and
`deploy/pull.sh` redeploys it from `origin/master` when `queue/` changes.
`scripts/bench.ts` measures throughput for the scaling and claim-limit gates.
