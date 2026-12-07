---
dip: 0055
title: "Sandboxes v2: encrypted snapshots off the row, bigger /work, scoped tokens, long-running processes and previews"
status: Review
authors:
  - riotcoder
created: 2026-12-07
updated: 2026-12-07
requires: 0052, 0031, 0040, 0041
implementation: apps/web/src/lib/sandbox/ (blobs.ts, crypto.ts, tokens.ts, processes.ts, service.ts), apps/web/src/app/api/v1/sandboxes/
---

## Summary

Four additions to agent sandboxes (DIP 0052):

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
   (DIP 0041). The web side is complete; no host on the network runs them
   yet, so starting one answers **501** with what is missing (see "Not done").
3. An **HTTPS preview URL** per process port, on the apps gateway's existing
   route (`https://gateway.c0mpute.com/a/<app_id>/`, DIP 0031).
4. **Scoped sandbox tokens**: `POST /tokens {ttl_s <= 3600, scopes}` returns
   a `c0sbt_...` token that works only on that sandbox's endpoints, only for
   its scopes, until it expires. Only its SHA-256 is stored.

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
`snapshot_ref`) still loads, lists, runs and reads. Its next save (a command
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
`logs`, `stop`, `extend`); the default backend answers 501 before anything
is recorded or charged.

Billing is the browser-session model: nothing until the host reports the
process running, then 5-minute blocks at `C0MPUTE_SANDBOX_PROCESS_USD_PER_MINUTE`
(default $0.006, exec's $0.0001/s; **the price is Anthony's decision**),
each one idempotent house usage charge (`sbxproc:<id>:b<n>`, kind
`sandbox.process`), the next block charged when under two minutes are left,
stopped when a block cannot be paid or `max_minutes` (5..1440, default 60)
is reached. The host is told `paid_until` and must stop the process there
even if nobody polls. A process that never starts within 10 minutes is
failed at no charge. At most 5 running per sandbox, one per port.

### Preview URLs

The apps gateway already routes `/a/<app_id>/` on every gateway, with
`app_id = blake3("c0mpute-app\n<owner hex>\n<name>")[..20]`. A process host
publishes the port as an app named `sbx-<sha256(sandbox id)[..16]>-<port>`
under its owner key (`C0MPUTE_SANDBOX_APPS_OWNER`, default the dev2 apps
owner), so the URL is known before the process starts:
`https://gateway.c0mpute.com/a/<app_id>/` (`C0MPUTE_SANDBOX_PREVIEW_GATEWAY`).
The TS `appIdFor` is checked against the live hits-demo app id.

## API

```
POST   /api/v1/sandboxes/<id>/tokens {ttl_s?, scopes, label?}     account only
GET    /api/v1/sandboxes/<id>/tokens                              account only
DELETE /api/v1/sandboxes/<id>/tokens/<token id>                   account only
POST   /api/v1/sandboxes/<id>/processes {cmd, port?, max_minutes?}  scope processes (501 until a backend exists)
GET    /api/v1/sandboxes/<id>/processes                           scope processes
GET    /api/v1/sandboxes/<id>/processes/<pid>                     scope processes
DELETE /api/v1/sandboxes/<id>/processes/<pid>                     scope processes
GET    /api/v1/sandboxes/<id>/processes/<pid>/logs?tail=200       scope processes
GET|PUT|POST /api/v1/sandboxes/<id>/snapshot?x&op&exp&sig[&part&enc]  signed URLs, for the container only
```

Sandbox views gain `snapshot_storage` (`c0mpute` | `database` | `inline`)
and `max_snapshot_bytes` per sandbox. MCP: `sandbox_process_start`,
`sandbox_process_list`, `sandbox_process_logs`, `sandbox_process_stop`,
`sandbox_token_create`.

## Not done

- **The process host.** A `sandbox` kind for rent hosts (node
  `c0mpute-core/src/rent.rs`): take `{image, env, network, cmd, port,
  app_name, snapshot_url, paid_until}` from the signed poll, fetch `/work`,
  run the command in exec's hardened container profile without `--rm`, keep
  logs, publish the port as an app under the host's owner key, stop at
  `paid_until`, report state. Then a `ProcessBackend` over the poll and a
  timer calling `tick()`. Until then every start is a 501.
- A `c0mpute sandbox` CLI subcommand and TUI pane (the CLI has `exec` only).
- Live checks after deploy: alpine's busybox `wget` reaching
  `https://c0mpute.com` through the exec egress guard (needs `ssl_client` in
  the image), and the sealed ingest accepting the server's own tickets. The
  `debian` image has no HTTP client, so its big snapshots cannot load (a
  clear `restore_failed`).
- Pricing for stored snapshots and for processes (Anthony's call).
