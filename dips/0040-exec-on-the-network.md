---
dip: 0040
title: "exec: run one command on the c0mpute network, paid per execution"
status: Accepted
authors:
  - riotcoder@profullstack.com
created: 2026-11-30
updated: 2026-11-30
---

# DIP 0040: `exec` on the c0mpute network

## What

One shell command runs on a c0mpute node and its output comes back, paid
from the caller's compute balance. It is the primitive behind moshscript's
`$(cmd)` (moshcode), `c0mpute exec -- <cmd>` and `POST /api/v1/exec`.

```
$ c0mpute exec -- uname -sm
Linux x86_64
```

## Price

- **$0.001 per execution plus $0.0001 per second** of wall time (rounded up
  to the second, at least one). `echo hi` costs $0.0011.
- Every call carries a spend cap, `max_usd` (default $0.01, at most $5). The
  timeout is cut so the cap can never be passed:
  `timeout = min(timeout_secs, 600, floor((max_usd - 0.001) / 0.0001))`, and
  the charge is never more than `max_usd`.
- **Nothing is charged if nothing ran**: no host took the job, the image or
  the container failed to start, or the host vanished. Only a host's report
  that the container started (with its exit code, also non-zero, also a
  timeout) is billable.
- Charged once, after the run, through Infernet's `usage-charge` with the
  house kind `exec.run` (provider `house`: our own hosts), idempotency key
  `exec:<id>`. A repeated report never charges twice.
- Output is released only once the charge went through. If the balance no
  longer covers it (it was checked before the job was queued), the job ends
  `unpaid` and its output is dropped.
- Our own accounts (`C0MPUTE_ADMIN_SUBS`, Infernet admins) run uncharged, as
  with rentals.

`GET /api/v1/exec/price` publishes these numbers.

## Where metering happens: c0mpute.com brokers

Two places could meter: c0mpute.com (it queues the job, sees the result and
charges), or worker receipts from a `container.run` auction (DIP 0033) that
the buyer's own node reports. We meter on c0mpute.com:

- The caller needs nothing but an API key: moshscript, curl and the CLI all
  work with no node, no libp2p identity and no buyer allowlist.
- The balance, the cap and the charge are in one place that already holds the
  person's CoinPay subject (never an email), like DIP 0038 rentals.
- A worker receipt is signed by the worker, but the buyer chooses whether to
  report it; a client-reported charge is a charge the client can skip.

The p2p path stays: `c0mpute run` (DIP 0033) still auctions a container job
to any `containers` worker at the auction price. moshscript can use it with
`backend: "p2p"`. This DIP adds what that path lacked for scripting: the
command's full stdout on success and a pinned default image (see CLI below).

## Dispatch

Same shape as rentals (DIP 0038): only our own nodes run exec jobs, over the
signed node poll.

- Hosts are nodes with the opt-in `exec` role whose peer ids are in
  c0mpute.com's `C0MPUTE_EXEC_HOSTS` (default: vienna, as for rentals).
- A host long-polls `POST /api/v1/nodes/exec` with
  `{peer_id, ts, signature, state}`, signed exactly like the rentals poll:
  `"c0mpute node poll v1\nsite: <site>\nnode: <peer_id>\nts: <ts>\nstate: <sha256 hex of state>"`.
  Results travel inside `state`, so they are covered by the signature.
- With nothing to hand out and no results to take, the server holds the poll
  up to 20 s and answers as soon as a job is queued. The host polls again at
  once after each answer, and right after a job finishes.

State (JSON string, signed):

```json
{
  "v": 1, "ready": true, "reason": null, "network": false, "free": 2,
  "version": "0.3.132", "images": ["alpine", "python", "node", "debian"],
  "results": [{
    "id": "exec_...", "started": true, "exit_code": 0,
    "stdout": "...", "stderr": "", "stdout_truncated": false, "stderr_truncated": false,
    "duration_ms": 412, "timed_out": false, "oom_killed": false, "error": null
  }]
}
```

Answer:

```json
{ "jobs": [{ "id": "exec_...", "cmd": "uname -sm", "image": "alpine@sha256:...",
             "stdin": "", "env": {}, "timeout_secs": 60, "cpus": 1, "memory_mb": 512,
             "network": false }],
  "ack": ["exec_..."] }
```

The host keeps a result until an answer acks its id. `started: false` with an
`error` means nothing ran (not billed).

Jobs nobody took within 30 s fail `no_host`; a taken job with no result by
`timeout + 90 s` fails `host_lost`. Neither is charged.

## Sandbox (node side, `c0mpute-core/src/exec.rs`)

One `docker create` per job, argv only (the command is the single argument
after `sh -c`, never through a host shell):

- `--network none` by default. `network: true` uses the apps bridge and only
  on a host whose apps egress guard is in (DIP 0038); the host says so with
  `network` in its state and c0mpute.com only sends network jobs there.
- `--cap-drop ALL`, `--security-opt no-new-privileges`, `--read-only` with
  tmpfs `/tmp` (64 MiB) and `/work` (256 MiB, the working directory),
  `--pids-limit 256`, `--cpus 1`, `--memory 512m` (= swap), no mounts, no
  host ports, label `c0mpute.exec=1`, `HOME=/work`.
- stdin is piped in; stdout (first 1 MiB) and stderr (first 256 KiB) are
  read separately, the rest is drained and flagged `*_truncated`.
- The deadline kills and removes the container (`timed_out: true`, exit 137).
- Images: digest-pinned multi-arch indexes only, from a fixed list both sides
  know (pulled when the role starts):

| name   | image                                                                                      |
|--------|--------------------------------------------------------------------------------------------|
| alpine | `alpine:3.20@sha256:d9e853e87e55526f6b2917df91a2115c36dd7c696a35be12163d44e6e2a4b6bc`       |
| python | `python:3.12-alpine@sha256:c5ba3deef00c7758561a0f03c26f44f10589263d40e732b8748e0d1f38f6dd89` |
| node   | `node:22-alpine@sha256:1314fb30ec37592d5845e5a160d522c0e680972aa534549940b8d73bde88481a`     |
| debian | `debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e` |
| git    | `alpine/git:v2.49.1@sha256:c0280cf9572316299b08544065d3bf35db65043d5e3963982ec50647d2746e26` |

### Workspaces (app dev containers, `app.exec`)

A job may carry `workspace` (`^[a-z0-9][a-z0-9-]{2,62}$`, c0mpute.com sends
`app-<app id>`) and `workspace_reset`. The host then mounts one docker NAMED
volume, `c0ws-<workspace>` (labelled `c0mpute.exec.workspace=1`, never a host
path), at `/workspace` in place of the tmpfs `/work`; it is the working
directory and `HOME`. Everything else in the sandbox is unchanged. Before the
run the host deletes the volume if `workspace_reset`, then measures it with a
read-only, network-less helper container (`du -sk`) and refuses the job
(nothing ran, not billed) while it holds more than `[exec] max_workspace_mb`
(default 2048). The result carries `workspace_kb` (usage before the run).
Hosts that support this report `"workspaces": true` in their poll state;
c0mpute.com sends workspace jobs only to them. Each command is a fresh
container on the volume, so an idle workspace costs only its disk.

Limits: command 64 KiB, stdin 1 MiB, at most 32 env vars (`[A-Za-z_][A-Za-z0-9_]*`
keys, 4 KiB values), timeout 1-600 s. `[exec] max_jobs` (default 2) runs at
once per host.

## API

A browser session or a full API key (`c0k_`, `c0mpute login`); OAuth app keys
are refused, as for rentals (spending needs the person).

```
POST /api/v1/exec
  { "cmd": "uname -sm", "image": "alpine", "stdin": "", "env": {},
    "timeout_secs": 60, "max_usd": 0.01, "network": false, "wait": true }
  200 { id, status: "done", exit_code, stdout, stderr, stdout_truncated, stderr_truncated,
        duration_ms, timed_out, oom_killed, cost_usd, balance_usd, image, host, ... }
  202 { id, status: "queued" | "running" }          (not done within ~50 s, or wait: false)
  402 { error: { code: "no_account" | "insufficient_balance", top_up_url } }
  503 { error: { code: "no_host" } }
GET /api/v1/exec/<id>        the same view
GET /api/v1/exec/price       public: prices, limits, images
```

## CLI

- `c0mpute exec [--image alpine] [--max-usd 0.01] [--timeout 60] [--network]
  [--stdin-file F] [--json] [--dry-run] -- <cmd...>`: the API above. Prints
  stdout and stderr as they were, exits with the command's exit code. `--dry-run`
  prints the request, the price and the cap and runs nothing.
- `c0mpute run` (p2p, DIP 0033): without `--image` or `--build` it uses the
  pinned `alpine` above; `--stdout` prints the command's full stdout on
  success (captured to a result output, not the 16 KiB log tail) and nothing
  else, so `$(c0mpute run --stdout -- date)` works in a shell.

## Not done

- Binary stdout (output is UTF-8, invalid bytes replaced).
- Files in or out (use `c0mpute run --in/--out`).
- Hosts outside our own nodes. Opening `exec` to any operator needs the
  receipt path above plus a payout split; until then every exec is house
  revenue.
