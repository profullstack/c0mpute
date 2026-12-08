---
dip: 0055
title: "Sandboxes v2: encrypted snapshots off the row, bigger /work, scoped tokens, long-running processes and previews"
status: Review
authors:
  - riotcoder
created: 2026-12-07
updated: 2026-12-07
requires: 0052, 0031, 0040, 0041
implementation: apps/web/src/lib/sandbox/ (blobs.ts, crypto.ts, tokens.ts, processes.ts, host.ts, storage-billing.ts, service.ts), apps/web/src/app/api/v1/sandboxes/, node c0mpute-core/src/rent_sandbox.rs (+ rent.rs, apps/mod.rs), c0mpute-cli/src/sandbox_cli.rs
---

## Summary

Five additions to agent sandboxes (DIP 0052):

1. A sandbox's `/work` snapshot is stored **encrypted, off the `sandboxes`
   row**, in c0mpute private storage (or encrypted in the site database when
   no storage gateway is configured). The row keeps a reference and the
   snapshot's data key sealed under a key only c0mpute.com holds. The
   560,000-byte cap is gone for sandboxes created with `network: true`: their
   container fetches `/work` by a short-lived signed URL and uploads the new
   one in signed 4 MiB parts, up to `C0MPUTE_SANDBOX_MAX_BYTES` (default
   256 MiB, the size of the exec container's `/work` tmpfs).
2. **Long-running processes** (`POST /processes {cmd, port?}`) with list,
   logs and stop, billed per minute in 5-minute blocks like browser sessions
   (DIP 0041), at **$0.002 a minute** ($0.12 an hour) for 1 vCPU / 1 GiB.
   They run on our rent hosts as the **`sandbox` rent kind**; with no host
   offering it, starting one answers **501**.
3. An **HTTPS preview URL** per process port, on the apps gateway's existing
   route (`https://gateway.c0mpute.com/a/<app_id>/`, DIP 0031), served by the
   host that runs the process under its own key.
4. **Scoped sandbox tokens**: `POST /tokens {ttl_s <= 3600, scopes}` returns
   a `c0sbt_...` token that works only on that sandbox's endpoints, only for
   its scopes, until it expires. Only its SHA-256 is stored.
5. **Snapshot storage pricing**: the first GiB of snapshots per account is
   free, then **$0.10 per GiB-month**, charged daily.

## Motivation

v1 carried `/work` on exec's 1 MiB stdin and stdout, so anything with
`node_modules`, a virtualenv or a build tree hit the cap and lost its state.
It also stored the snapshot in plain text on the row. Agents also need to run
a dev server and look at it, and an orchestrating agent needs to hand a
sub-agent one sandbox without handing over the account.

## Design

### Snapshot storage

Each save makes a fresh data key. Two stores, picked by the reference's
prefix, so old and new rows and both stores coexist:

- `c0p1:<site>` **c0mpute private storage.** The gzipped tar is sealed in the
  `c0mpute-private-v1` format with `@profullstack/c0mpute-sealed` (the same
  code apps use, wrapped to a throwaway identity so nobody can open it through
  the key slots) and published through the storage gateway's sealed ingest
  (`PUT /storage/v1/sealed/<site>?offset=N`, `POST .../finish`). The upload
  ticket is signed with `C0MPUTE_STORAGE_TICKET_KEY`, the key the gateway
  already trusts as issuer, so no node change is needed. Storage nodes hold
  ciphertext only. Reads fetch `/s/<site>/o` from the gateway and open it on
  the server. A replaced snapshot gets tombstones signed with its per-object
  keys (`POST .../delete`), as `deleteSealed` does.
- `db:<id>` **site database.** AES-256-GCM in 1 MiB chunks
  (`sandbox_blobs`); each chunk's associated data names the blob, its index
  and whether it is the last, so chunks cannot be swapped, reordered or cut.

The row keeps `snapshot_ref`, `snapshot_bytes`, file counts, and
`snapshot_key`: the data key (plus, for c0mpute storage, the per-object
delete seeds) sealed with AES-256-GCM under the master key with the sandbox
id as associated data, so a key copied onto another row does not open.

The master key is `C0MPUTE_SANDBOX_KEY` (64 hex). Without it, it is derived
from `C0MPUTE_STORAGE_TICKET_KEY` by HKDF under its own label. Without
either, storage is off and v1 behaviour (inline on the row, 560,000 bytes)
is unchanged. `C0MPUTE_SANDBOX_STORE=c0mpute|db|off` picks the store; the
default is c0mpute storage when the ticket key is set. When the gateway
refuses a save, the snapshot goes to the database instead and the save
succeeds; the reference says where each one lives.

**Backward compatibility.** A v1 row (inline `snapshot`, no
`snapshot_ref`) still loads, lists, runs and reads, and a process started
on it gets its files: the read-only `x=ro_` snapshot URL a process host
fetches needs only the signing key, not the store, and serves whatever the
sandbox has (stored or inline). A server with no signing key at all refuses
to start a process on a sandbox that has files (503 `storage_unavailable`)
rather than start it on an empty `/work`. Its next save (a command
that keeps state, a file write or delete) stores it off the row and clears
the column. The new columns are added with `ALTER TABLE` on first use. Jobs
started before the deploy report in the v1 frame, which still parses.

### Getting a big /work in and out of the container

Exec (DIP 0040) is unchanged: one job, one hardened container, 1 MiB stdin
and stdout. So:

- **Up to 560,000 bytes gzipped:** stdin and stdout as in v1, whatever the
  store (the server decrypts and passes it in).
- **Bigger, `network: true` sandboxes:** the script fetches
  `GET https://c0mpute.com/api/v1/sandboxes/<id>/snapshot?x&op=get&exp&sig`
  and pipes it into `tar xzo`. After the command, `tar czf` streams through a
  fifo (the container's `/tmp` is only 64 MiB) and `dd` cuts it into 4 MiB
  parts, each sent to `...&op=put&part=N&enc=b64`. Parts are base64 because
  busybox `wget --post-file` (the only HTTP client in the alpine images) sends
  the file as a C string and stops at the first NUL byte; a test runs the real
  busybox `sh`, `dd`, `tar` and `wget` against a local HTTP server.
  If the stream still fits inline, it goes back inline.
- **Bigger, no network:** the container cannot fetch anything, so the inline
  cap still applies, and every message about it says to create the sandbox
  with `network: true`.

The URLs are HMAC-SHA256 under a subkey of the master key over
(sandbox, transfer id, get/put, expiry). The transfer id is fresh per command
and recorded on the row with the command's lock; a URL stops working when
its command finishes (410) or expires (401). Parts are staged in
`sandbox_parts` and folded in when the job finishes, only if the report
names the same number of parts and bytes; otherwise the old state is kept and
the run says why. Process hosts get read-only URLs (`x=ro_...`, 15 minutes).

The files API opens snapshots up to `C0MPUTE_SANDBOX_FILES_MAX_BYTES`
(default 64 MiB gzipped) on the server; bigger ones answer 413 and point to
exec.

### Scoped tokens

`POST /api/v1/sandboxes/<id>/tokens {ttl_s: 30..3600 (default 900), scopes, label?}`
by the account (session or full API key). Scopes: `exec` (exec and runs),
`files:read`, `files:write`, `processes`. `GET /api/v1/sandboxes/<id>` takes
any valid token for that sandbox. A token can never list, create or delete
sandboxes or make tokens. Every sandbox route passes its sandbox id and
needed scope to `sandboxCaller`; a test walks the route files to keep it so.
Unknown or expired token: 401. Another sandbox, or a missing scope: 403.
Commands run with a token are charged to the owner's balance, as the owner
intended when minting it. At most 50 live tokens per sandbox; deleting the
sandbox revokes them.

### Long-running processes

A process needs a container that stays up between calls, and exec is one
container per job. What the network has for long-lived workloads, and why
none of it can serve this without a node change:

- **Apps (DIP 0031)** run long-lived containers and the gateway routes
  `/a/<app_id>/` to them, but an app is an image published by an
  allowlisted owner key (`[apps] owners`), deployed through the node CLI.
- **Rentals (DIP 0038/0041/0048)** are the long-running product: rent hosts
  pull orders over the signed node poll, report state, and c0mpute.com
  charges per block. But a host only knows its fixed kinds (shell, desktop,
  browser, mac, w3bs) and has no "run this command in this image with this
  /work" kind.
- **Workspaces / devvm** run on the person's own node.

So the design reuses both: a process is a **rental-style order** (billing,
`paid_until`, host poll) whose host runs it the way an **app** runs (a
container from the sandbox image, the port published on the apps gateway).
The web side is behind a `ProcessBackend` interface (`start`, `status`,
`logs`, `stop`, `extend`).

**How a process gets to a host (the `sandbox` rent kind).** Rent hosts are
our own nodes with the `rent` role (listed in `C0MPUTE_RENT_HOSTS` or linked
to one of our admin accounts, so a fleet node that is linked hosts with no
site change). Every rent host offers `sandbox` by default: it is in
`rent::Kind::ALL`, so a node with no `[rent] kinds` in its config offers it
after upgrading; a node whose config lists kinds needs `"sandbox"` added (or
`c0mpute rent host enable sandbox`). The host's signed poll
(`POST /api/v1/nodes/rentals`) reports `kinds` with `"sandbox"` and
`sandbox_free` (room, `[rent] max_sandboxes`, default 8, counted apart from
`max_rentals`). The web's backend (`host.ts`) records each poll from one of
our hosts that offers the kind (`sandbox_process_hosts`); `start()` picks the
host with the most room that polled in the last two minutes (less what it
was handed and has not reported yet) and records a job
(`sandbox_process_jobs`). No host: **501 not_implemented**; all full:
**503 hosts_full**. The host's next poll answer carries the job next to its
rentals:

```
{id: "sbp_...", kind: "sandbox", action: "run" | "stop", expires: <paid_until, unix s>,
 sandbox: {image, env, network, cmd, port, app_name, snapshot_url}}
```

The kind is only ever sent to a host whose poll lists it: an older node
cannot parse it and would drop every rental in that answer. The host
(`c0mpute-core/src/rent_sandbox.rs`) refuses anything off-spec (process id,
an image outside exec's pinned four, cmd up to 8 KiB, at most 64 env
variables, a port only with network and the matching app name, an https
`snapshot_url`, paid time at most a day out), then:

1. `docker create`: the exec image (pinned digest), the shell rentals'
   isolation: the `c0mpute-apps` bridge behind the apps egress guard
   (`rent::guard_rules`; `--network none` for a sandbox without network),
   `--cap-drop ALL`, no-new-privileges, `--memory 1024m --memory-swap 1024m
   --cpus 1 --pids-limit 512`, no host mounts or host network, json logs
   capped at 2 x 5 MiB, the port (if any) published on `127.0.0.1` only.
   Unlike exec the root is writable, so files can be copied in before start.
2. `/work`: a one-entry tar makes the directory, then the host fetches
   `snapshot_url` (gzipped tar, at most 512 MiB; read-only `x=ro_` URL,
   an hour, so an image pull first does not outlive it), gunzips it (at most 2 GiB) and `docker cp`s it in.
3. The expiry file, then `docker start`. The command runs under a wrapper
   whose watchdog TERMs (then KILLs) it when `/etc/c0mpute-expires` passes,
   so a process stops on time even if the node stops polling; the wrapper
   exits with the command's own code.

Each later poll reports the process (`status` running | exited | stopped |
failed, `sandbox: {exit_code, stdout, stderr}` with the last 8 KiB of each
stream from `docker logs`); the web keeps up to 16 KiB of each, which
`GET .../logs?tail=N` cuts to N lines. Extending is the rental extend: the
site moves `expires`, the host rewrites the expiry file. The host stops a
process at its expiry, on `action: "stop"`, or when the site stops listing
it. The web fails a live process whose host stops reporting for 4 minutes,
loses it from its reports, or stops offering the kind, so it is never billed
for minutes nobody can see.

Billing is the browser-session model: nothing until the host reports the
process running, then 5-minute blocks at `C0MPUTE_SANDBOX_PROCESS_USD_PER_MINUTE`
(default **$0.002**, $0.12 an hour, for the 1 vCPU / 1 GiB container;
$0.01 a block), each one idempotent house usage charge (`sbxproc:<id>:b<n>`,
kind `sandbox.process`), the next block charged when under two minutes are
left, stopped when a block cannot be paid or `max_minutes` (5..1440,
default 60) is reached. Billing runs on every read, on every host poll (at
most every 20 s) and hourly from the server's ticker; a paid block moves
`paid_until`, which goes to the host in the same poll answer. A process that
never starts within 10 minutes is failed at no charge. At most 5 running per
sandbox, one per port. A port needs a sandbox created with `network: true`.

### Preview URLs

The apps gateway already routes `/a/<app_id>/` on every gateway, with
`app_id = blake3("c0mpute-app\n<owner hex>\n<name>")[..20]`. A preview is
**not** an apps record (no owner signature, no image site, no placement):
the host that runs the process serves it under **its own ed25519 identity
key**. So:

- the name is `sbx-<sha256(sandbox id)[..16]>-<port>` and the owner is the
  host's key (from its peer id), so `start()` returns
  `https://gateway.c0mpute.com/a/<app_id_for(host key, name)>/`
  (`C0MPUTE_SANDBOX_PREVIEW_GATEWAY`) as soon as the host is picked;
- the host serves the `sandbox.preview.http` RPC (the `apps.http` envelope)
  for the app ids of the ported processes it runs, forwarding to the
  loopback port (`proxy::forward_local`);
- a gateway that gets `/a/<app_id>/` for an id it holds no record for asks
  `GET https://c0mpute.com/api/v1/sandboxes/previews/<app_id>` (public,
  answers `{peer, name}` for a running process; cached 60 s, misses 20 s),
  **checks `app_id == app_id_for(<that peer's key>, name)`** and that the name
  is a sandbox name, then sends the request to that peer over the RPC. The
  lookup can only point a preview at the host whose key it is bound to.

Plain preview requests are buffered HTTP like `apps.http` (700 KiB
requests, 5 MiB responses, 15 s upstream timeout). WebSockets and
server-sent events (a dev server's hot reload: Vite's HMR socket, webpack /
Next.js HMR over SSE or a socket), and any request with
`x-c0mpute-stream: 1`, go over the `/c0mpute/sandbox-preview-stream/1`
libp2p protocol with the apps stream machinery (DIP 0051, `apps::stream`):
the gateway writes the hello, the host answers the head from the process's
loopback port, then pipes the upgraded connection both ways or carries the
body unbuffered (`x-accel-buffering: no`). Preview streams end after 30
minutes with no byte either way (a hot-reload socket is silent between
edits, and Vite reloads the page when it drops) or after a day (the longest
process); at most 256 per preview on a host and through a gateway. A host
that runs no process for the id refuses the stream (503). A host from
before streams refuses the protocol and the gateway sends the request
buffered, as before. `C0MPUTE_SANDBOX_APPS_OWNER`
(`previewOwner`) is only the fallback for a backend that returns no URL.

### Snapshot storage pricing

Each account's snapshots (the gzipped `/work` of every sandbox it owns:
`snapshot_bytes`, or the decoded size of a v1 inline snapshot) are free up
to **1 GiB** in total, then **$0.10 per GiB-month**. Metered daily: once per
UTC day (the server's hourly ticker), an account over the free GiB is charged
one day of its excess at its size then, (bytes - 1 GiB) / 1 GiB x $0.10 / 30,
as one idempotent house charge (`sbxstore:<user id>:<YYYY-MM-DD>`, kind
`sandbox.storage`). A day that cannot be charged (no CoinPay account, no
balance) is skipped, not carried over, and nothing is deleted for it.

## API

```
POST   /api/v1/sandboxes/<id>/tokens {ttl_s?, scopes, label?}     account only
GET    /api/v1/sandboxes/<id>/tokens                              account only
DELETE /api/v1/sandboxes/<id>/tokens/<token id>                   account only
POST   /api/v1/sandboxes/<id>/processes {cmd, port?, max_minutes?}  scope processes (501 no host offers sandbox, 503 all full)
GET    /api/v1/sandboxes/<id>/processes                           scope processes
GET    /api/v1/sandboxes/<id>/processes/<pid>                     scope processes
DELETE /api/v1/sandboxes/<id>/processes/<pid>                     scope processes
GET    /api/v1/sandboxes/<id>/processes/<pid>/logs?tail=200       scope processes
GET|PUT|POST /api/v1/sandboxes/<id>/snapshot?x&op&exp&sig[&part&enc]  signed URLs, for the container only
GET    /api/v1/sandboxes/previews/<app_id>                        public: {peer, name} for gateways
POST   /api/v1/nodes/rentals                                      rent hosts: sandbox jobs ride `rentals`
```

CLI: `c0mpute sandbox create|list|get|delete`, `exec <id> -- <cmd>`,
`files ls|put|get|rm`, `process start <id> [--port P] [--max-minutes M] -- <cmd>`,
`process list|get|logs|stop` (account key from `c0mpute login`, or a scoped
token in `C0MPUTE_SANDBOX_TOKEN`).

Sandbox views gain `snapshot_storage` (`c0mpute` | `database` | `inline`)
and `max_snapshot_bytes` per sandbox. MCP: `sandbox_process_start`,
`sandbox_process_list`, `sandbox_process_logs`, `sandbox_process_stop`,
`sandbox_token_create`.

## Not done

- A TUI pane for sandboxes.
- Live checks after deploy: alpine's busybox `wget` reaching
  `https://c0mpute.com` through the exec egress guard (needs `ssl_client` in
  the image), and the sealed ingest accepting the server's own tickets. The
  `debian` image has no HTTP client, so its big snapshots cannot load in
  exec (a clear `restore_failed`); process hosts fetch `/work` themselves,
  so this does not apply to processes.
- Storage that cannot be charged is not acted on (no grace period, no
  deletion beyond the existing 30-day idle sweep).
