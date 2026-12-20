# c0mpute distributed job queue

Submit 100 videos for transcoding, close the laptop, come back to 100 individual outcomes.
Workers pull jobs as slots open. If a machine disconnects, the others finish its work. Finished
videos can be downloaded while the rest are still running.

Pilot scope: independent background jobs for approved tenants, run by an operator's trusted
machines. One job is one immutable input and one versioned output preset. A group is a
submission convenience with per-job status.

## Tools

A tool is a job type. Each has a page of its own on the site at `/<tool>`, its own presets, and
its own idea of what goes in and what comes out. `GET /v1/tools` (no key) lists them and says,
for each, whether a worker that can run it is online right now.

| Tool | Page | Takes | Gives | A worker needs |
| --- | --- | --- | --- | --- |
| Transcode video | `/transcode` | video | MP4 (H.264, HEVC, AV1) | FFmpeg with `libx264`, `libx265`, `libsvtav1` |
| Package for streaming | `/hls` | video | HLS ladder in one ZIP | FFmpeg with `libx264` |
| Extract and convert audio | `/audio` | video or audio | MP3, M4A, Opus, 16 kHz WAV | FFmpeg with `libmp3lame`, `aac`, `libopus` |
| Thumbnails | `/thumbnails` | video | poster frame or 4x4 contact sheet, JPEG | FFmpeg |
| Transcribe speech | `/transcribe` | video or audio | TXT, SRT or WebVTT; language detected | faster-whisper in its speech environment |
| Read text aloud | `/speak` | a plain text file, up to 200 kB | MP3 or WAV, English | Piper and a voice in its speech environment |
| Read text from images and PDFs | `/ocr` | PNG, JPEG, TIFF, WebP, PDF | plain text, pages split by a form feed | `tesseract` and `pdftoppm` |

A worker carries a tool's presets only when it has what they need, and a job is leased only to
a worker that carries its preset. A tool nobody can run still takes jobs: they wait, and say
`no_compatible_worker`, until a machine with the program enrolls. To give a worker OCR:
`apt install tesseract-ocr poppler-utils`, then restart it.

The speech tools use the speech environment a c0mpute node sets up with `c0mpute stt setup`
and `c0mpute tts setup` (`~/.local/share/c0mpute/speech`): its Python, the first Piper voice
there, and the faster-whisper `base` model, with nothing downloaded at job time. A worker
without that environment points at its own with `C0Q_SPEECH_PYTHON` (a Python that can
`import piper` and `import faster_whisper`), `C0Q_PIPER_VOICE`, `C0Q_WHISPER_MODEL` and
`C0Q_WHISPER_DIR`. At enrollment the worker tries the imports and carries a speech preset only
when they work.

Adding a tool is three things in `src/presets.ts` and one in `src/worker.ts`: an entry in
`TOOLS`, its presets with `tool`, `input`, `kind` and `requires` (FFmpeg encoders by name,
programs as `bin:<name>`), and, if FFmpeg cannot do the work in one pass, a runner for the new
`kind`. The page, the routing, the API, MCP and the CLI pick it up from the catalog.

## Presets

One catalog (`src/presets.ts`), two families, every entry versioned. `GET /v1/limits` lists them
with codec, size, kind, the encoders and memory a worker needs, and the price list.

| Preset | Output |
| --- | --- |
| `h264-480p`, `h264-720p`, `h264-1080p` | The queue's original constant-quality MP4s. Unchanged. |
| `video-720p`, `video-1080p` | The public media contract's H.264 MP4s (2.5 and 5 Mbit/s) |
| `video-4k`, `video-4k-av1` | 3840x2160 AV1 MP4 on SVT-AV1: CRF 32, at most 15 Mbit/s |
| `video-4k-hevc` | 3840x2160 HEVC MP4 at 15 Mbit/s |
| `hls` | HLS VOD: H.264 360p, 480p, 720p and 1080p, 6 second segments, `master.m3u8`, delivered as one ZIP |
| `audio-mp3`, `audio-m4a`, `audio-opus`, `audio-wav-16k` | The first audio track, as MP3 192k, AAC 160k, Opus 96k, or 16 kHz mono WAV |
| `poster-jpg`, `contact-sheet-jpg` | A representative frame, or sixteen frames from across the video in a 4x4 grid, 1280 px wide |
| `ocr-text` | English text from an image or the first 50 pages of a PDF |
| `transcript-txt`, `transcript-srt`, `transcript-vtt` | What was said in an audio or video file, as text or timed subtitles |
| `speech-mp3`, `speech-wav` | A plain text file read aloud |

The contract names and settings are those of `c0mpute transcode --preset ...`, encoded on CPU.
An HLS result is a stored (uncompressed) ZIP of at most 4 GiB with flat file names. The worker
checks every playlist and segment before packing it, and the coordinator checks the uploaded
ZIP again before publishing: only stored entries, only `master.m3u8`, `<height>p.m3u8` and
`<height>p-NNNNNN.ts`, every segment named by exactly one playlist, and no playlist line that
points outside the bundle. What a job reports about a bundle is what the coordinator measured.

Jobs run only on the operator's enrolled workers (`execution: "trusted"`). Public peer-to-peer
execution is not offered here and asking for it is refused: it needs an explicit opt-in and a
CoinPay reservation and settlement, which are not defined.

## Prices, the free allowance and payment

Every tool can have a price. With prices set, each account gets a free allowance every calendar
month, and work beyond it is paid from the person's c0mpute balance. With no prices set (the
default) nothing is charged and none of this applies.

- **Prices.** `QUEUE_RATES`, per preset: a flat part per job plus a part per GiB of input.
- **Free allowance.** `QUEUE_FREE_MONTHLY_USD`: what each account may use per calendar month (UTC)
  for nothing, at list price. It does not roll over.
- **Payment.** When a submission would take an account past its allowance and credit, the amount
  due is charged to the person's c0mpute balance before anything runs
  (`POST https://c0mpute.com/api/v1/billing/charge`, kind `queue.job`, idempotent on the batch).
  The batch is held (`payment: "pending"`, its jobs not claimable) until c0mpute confirms.
  - Confirmed: the batch runs. `cost.charge` and the receipt show what was taken.
  - Refused (balance too low): the batch is canceled, nothing ran, and the `402` carries
    `top_up_url`.
  - No answer: the batch stays held. Repeating the submission with the same
    `Idempotency-Key`, or `POST /v1/groups/:id/pay`, sends the same charge again: once paid, never twice.
  - One payment is at most $50; a larger batch is refused with `charge_too_large`.
- **Connecting billing.** Signing in still asks c0mpute only who the person is. Paying needs a
  second, explicit step: `/auth/c0mpute?billing=1` asks c0mpute for the `billing` scope, and the
  key the person grants is kept sealed (AES-256-GCM under the coordinator's secret). It is used
  for charges and nothing else, is never returned by any API, and
  `POST /v1/account/billing/disconnect` revokes and forgets it. Without it, a submission past
  the allowance is refused with `402 billing_required` and nothing is created. c0mpute only
  grants `billing` to clients listed in its `C0MPUTE_BILLING_CLIENTS`.
- **What is billable.** Jobs that fail or are canceled are not. What was paid for them stays on
  the account as credit and is used before the balance is charged again. Automatic retries of a
  job cost nothing more; a rerun or retry is new work at the original price.
- **Where an account stands.** `GET /v1/account`, MCP `queue_account`, `c0q account`, and the
  card on every page: allowance used this month, credit, total paid, whether billing is connected.

A price list for every tool, as a starting point. These are suggestions; nothing sets them:

```sh
QUEUE_FREE_MONTHLY_USD=5
QUEUE_RATES='{
  "*":                 {"per_job_usd": "0.02",  "per_input_gib_usd": "0.50"},
  "video-4k":          {"per_job_usd": "0.10",  "per_input_gib_usd": "2.00"},
  "video-4k-av1":      {"per_job_usd": "0.10",  "per_input_gib_usd": "2.00"},
  "video-4k-hevc":     {"per_job_usd": "0.10",  "per_input_gib_usd": "2.00"},
  "hls":               {"per_job_usd": "0.05",  "per_input_gib_usd": "1.00"},
  "audio-mp3":         {"per_job_usd": "0.005", "per_input_gib_usd": "0.10"},
  "audio-m4a":         {"per_job_usd": "0.005", "per_input_gib_usd": "0.10"},
  "audio-opus":        {"per_job_usd": "0.005", "per_input_gib_usd": "0.10"},
  "audio-wav-16k":     {"per_job_usd": "0.005", "per_input_gib_usd": "0.10"},
  "poster-jpg":        {"per_job_usd": "0.005"},
  "contact-sheet-jpg": {"per_job_usd": "0.005"},
  "transcript-txt":    {"per_job_usd": "0.02",  "per_input_gib_usd": "1.00"},
  "transcript-srt":    {"per_job_usd": "0.02",  "per_input_gib_usd": "1.00"},
  "transcript-vtt":    {"per_job_usd": "0.02",  "per_input_gib_usd": "1.00"},
  "speech-mp3":        {"per_job_usd": "0.01"},
  "speech-wav":        {"per_job_usd": "0.01"},
  "ocr-text":          {"per_job_usd": "0.01"}
}'
```

## Quotes and cost caps

A quote prices a set of jobs before they are submitted, and `max_cost_usd` is a ceiling the
queue enforces on a submission and everything rerun from it.

- `QUEUE_RATES` sets prices per preset as JSON, e.g.
  `{"*": {"per_job_usd": "0.01", "per_input_gib_usd": "0.25"}, "hls": {...}, "video-4k-av1@1": {...}}`.
  The most specific entry wins. Unset, every preset is free and nothing below is required.
- `POST /v1/quotes` prices a set of jobs: a flat part plus a part per GiB of input, in whole
  micro-USD. A quote lasts `QUOTE_TTL_SECONDS` (15 minutes) and is spent by one submission, for
  exactly the jobs and prices it was made for.
- `max_cost_usd` on a quote or a submission is the most the group **and every rerun or retry of
  it** may be quoted at. Above it: `402 cost_cap_exceeded`, nothing created, and the idempotency
  key is not spent. When the queue has prices, a submission without a maximum is refused.
- A job's price is fixed when it is created. Automatic retries of that job cost nothing more. A
  rerun or retry is a new job at the original price and counts against the same maximum; only a
  new `max_cost_usd` sent with it raises that maximum.
- A job whose rerun is queued, running or succeeded cannot be rerun again, so two retries of one
  job never both run. `Idempotency-Key` on a rerun or retry returns the one already made.
- Receipts (`/receipt`) show input and output checksums, attempts, time and bytes, each job's
  list price, and what was actually paid for the batch (`charge`), which is what c0mpute confirmed.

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
c0q tools                                             # the job types and which have a worker online
c0q limits                                            # published limits, presets and prices
c0q submit talk.mov --preset audio-mp3                # any tool's preset: audio-mp3, poster-jpg, ocr-text, ...
c0q submit *.mov --preset h264-720p --watch
c0q submit talk.mov --preset hls --quote              # upload and print the quote, submit nothing
c0q submit talk.mov --preset hls --max-cost 2.50      # refuse the batch if it is quoted above $2.50
c0q submit --manifest jobs.json                       # [{"file": "a.mov", "preset": "h264-480p"}, ...]
c0q fetch <group> -o out/                             # safe to repeat while jobs still run
c0q rerun <group>                                     # failed or canceled jobs, as new linked jobs
c0q retry <job>                                       # one of them
c0q preview <job>                                     # a URL to watch a result
c0q receipt <group>                                   # what ran, checksums, quoted and charged amounts
```

Every command takes `--json`. `c0q submit` keeps its idempotency key, finished uploads and the
upload in flight on disk until the coordinator has answered, so running the same command again
after a crash or a network failure continues that submission instead of creating a second
group. A file that was half sent is continued from the byte the store holds, not sent again
(see "Uploads in parts" below).

Agents use the same tenant key at `POST /mcp`: `queue_create_input`, `queue_upload_url`, `queue_finalize_input`,
`queue_tools`, `queue_quote`, `queue_submit`, `queue_status`, `queue_cancel`, `queue_retry`, `queue_result`,
`queue_preview`, `queue_receipt`, `queue_list_groups`, `queue_limits`. Tools return IDs and
artifact references, so an agent can poll later.

REST, MCP, CLI and the web page offer the same operations:

| Operation | REST | MCP | CLI | Page |
| --- | --- | --- | --- | --- |
| Tools and availability | `GET /v1/tools` | `queue_tools` | `c0q tools` | the directory at `/`, a page per tool |
| Presets, limits, prices | `GET /v1/limits` | `queue_limits` | `c0q limits` | preset picker |
| Quote | `POST /v1/quotes` | `queue_quote` | `c0q submit --quote` | shown before submitting |
| Submit with a maximum | `POST /v1/groups` | `queue_submit` | `c0q submit --max-cost` | the quote is the maximum |
| Progress | `GET /v1/groups/:id`, `GET /v1/jobs/:id` | `queue_status` | `c0q watch`, `c0q status` | group page |
| Cancel | `POST .../cancel` | `queue_cancel` | `c0q cancel` | per job and per group |
| Retry | `POST /v1/jobs/:id/retry`, `POST /v1/groups/:id/rerun` | `queue_retry` | `c0q retry`, `c0q rerun` | per job and per group |
| Download | `POST /v1/jobs/:id/result-url` | `queue_result` | `c0q fetch` | Download |
| Preview | `POST /v1/jobs/:id/preview-url` | `queue_preview` | `c0q preview` | Preview |
| Receipt | `GET .../receipt` | `queue_receipt` | `c0q receipt` | Receipt |
| Allowance, credit, billing | `GET /v1/account` | `queue_account` | `c0q account` | account card |
| Pay for a held batch | `POST /v1/groups/:id/pay` | repeat `queue_submit` with its key | `c0q pay` | Pay button |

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
| `POST /v1/inputs/:id/upload-url` | For an input not finalized yet: a fresh upload URL and `received_bytes`, where a resumable upload continues |
| `POST /v1/inputs/:id/finalize` | Verifies size and checksum; the input is then immutable and usable |
| `POST /v1/quotes` `{jobs, max_cost_usd?}` + `Idempotency-Key` | Price per job and total, `quote_id`, expiry. Same key and body returns the same quote. `402 cost_cap_exceeded` above the maximum |
| `GET /v1/quotes/:id` | The quote, and the group that used it once one has |
| `POST /v1/groups` `{name?, jobs: [{input_id, preset, preset_version?}], quote_id?, max_cost_usd?}` + `Idempotency-Key` | Up to 100 pairs, created in one transaction. An invalid entry returns its index and reason. Same tenant, key and body returns the original IDs; a changed body is `409 idempotency_conflict`. A quote that is used, expired, for other jobs or at other prices is `409 quote_used`, `quote_expired`, `quote_mismatch`, `quote_stale` |
| `GET /v1/groups`, `GET /v1/groups/:id` | Counts for queued, running, succeeded, failed, canceled; a delayed retry counts as queued and shows `next_eligible_at` |
| `GET /v1/jobs/:id`, `GET /v1/jobs/:id/attempts` | One job, its waiting reason or last error, and its attempt history |
| `POST /v1/jobs/:id/cancel`, `POST /v1/groups/:id/cancel` | Ends queued or running jobs and revokes leases. A job whose completion already committed keeps its state |
| `POST /v1/jobs/:id/result-url` | Time-limited download URL, size, md5 and retention expiry. For `hls`, the ZIP |
| `POST /v1/jobs/:id/preview-url` | Time-limited URL a browser or player can open: the file itself, shown inline, or for `hls` a master playlist served from the stored ZIP under `/v1/preview/<token>/` |
| `POST /v1/groups/:id/rerun` `{job_ids?, max_cost_usd?}` + `Idempotency-Key` | New jobs linked to the originals (`rerun_of`), in a new group, under the original maximum |
| `POST /v1/jobs/:id/retry` `{max_cost_usd?}` + `Idempotency-Key` | A rerun of that one job |
| `GET /v1/jobs/:id/receipt`, `GET /v1/groups/:id/receipt` | What ran and what it was quoted at. A job's receipt exists once the job has finished |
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
its claimed input and write only its own attempt destination. An object's MD5 is known when
its last byte arrives, so it is checked without downloading it.

### Uploads in parts

The upload of `POST /v1/inputs` says whether its store takes an object in parts:
`upload: { method: "PUT", url, expires_in, resumable, part_bytes }`. The coordinator's own
storage does (`resumable: true`); R2 through a presigned URL takes the whole object in one
request (`resumable: false`).

- One `PUT` of the whole file to `url` always works.
- In parts, each `PUT` to the same `url` carries `Content-Range: bytes <start>-<end>/<total>`.
  The answer is `202 {"complete": false, "offset": n}` until the last byte, then
  `200 {"size", "md5"}`. `part_bytes` (16 MiB) is the suggested part size; any size works.
- A part is taken only where the stored bytes end. Anything else is `409 offset_mismatch` with
  the right `offset` in `details`. A part that starts at 0 starts the upload over.
- When a connection drops in the middle of a part, the bytes that arrived are kept. Ask where
  to continue with an empty `PUT` and `Content-Range: bytes */<total>`, or with
  `POST /v1/inputs/:id/upload-url`, which also gives a fresh URL when the old one has expired.
- One writer per object: a second part sent while one is being written is `409 upload_in_progress`.
- Nothing is usable until every byte is there and `finalize` has checked size and MD5 against
  what was declared. Partial bytes of an input that is never finished are deleted with it.

`c0q submit` and the web page upload this way by themselves. Results that workers upload are
still one request each; a failed result upload is retried as part of the attempt.

## Workers

```sh
c0q admin worker add <name> --slots 4      # the operator approves a machine; prints its token
c0q worker run --url https://<coordinator> --token <token> --slots 4 --threads 2
```

A slot is one transcode: `--threads` CPUs, an optional `--memory-mb` cap, temporary disk of
three times the input (eight times for `hls`), and the published wall-clock limit. Presets are
a versioned allowlist compiled into the worker (`src/presets.ts`); arguments never arrive over
the wire. At enrollment a worker reads `ffmpeg -encoders` and carries only the presets it can
encode (`libx264`, `libsvtav1`, `libx265`, `aac`) and has the memory for: the 4K presets need
6 GiB for one encode (a 4K SVT-AV1 encode measured 2.6 GiB on a one second clip), counted
against `--memory-mb` when set and the machine's memory otherwise. The coordinator leases a job
only to a worker that carries its preset at that version. A worker short of free memory when a
4K job starts hands it back (`insufficient_memory`) instead of being killed halfway, and an
encoder the system kills is reported as `encoder_killed`. Playlists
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
C0Q_TEST_SKIP_4K=1 bun test                          # skip the real 4K AV1 encode (about 3 GiB) on a shared machine
C0Q_TEST_REQUIRE_OCR=1 bun test                      # fail, not skip, when tesseract and pdftoppm are missing (CI sets it)
C0Q_TEST_REQUIRE_SPEECH=1 bun test                   # fail, not skip, when Piper or faster-whisper is missing (CI sets it)
```

`deploy/install.sh` sets up a coordinator (systemd user units, nginx, certificate) and
`deploy/pull.sh` redeploys it from `origin/master` when `queue/` changes.
`scripts/bench.ts` measures throughput for the scaling and claim-limit gates.
