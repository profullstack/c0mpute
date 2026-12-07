---
dip: 0052
title: "Agent sandboxes: a persistent /work on the network for agent code, on top of exec"
status: Accepted
authors:
  - riotcoder
created: 2026-12-07
updated: 2026-12-07
implementation: apps/web/src/lib/sandbox/, apps/web/src/app/api/v1/sandboxes/
---

## Summary

A sandbox is a workspace on the c0mpute network whose `/work` survives
between commands. An agent creates one, writes files into it, runs commands,
reads the results, and comes back later to the same files. It is the stateful
version of network exec (DIP 0040): every command is one exec job in the same
hardened container on our exec hosts, so it adds no node change, no new
host role and no new price.

## Motivation

Coding agents need a place to run the code they write that is not the
person's laptop: write a file, run the tests, read the failure, fix, run
again. Exec runs one command in a fresh container, so every step had to ship
the whole project again. Workspaces (docs/workspaces.md) keep state, but only
on the person's own node and VM. Hosted agent sandboxes are now a product
category for inference platforms; this is ours, paid per command from the
same balance as everything else.

## Design

### How state survives

The sandbox's state is the gzipped tar of its `/work` (the snapshot), kept in
the site database. A command is one exec job whose script:

1. unpacks the snapshot from stdin into `/work` (`tar xzof`, no owners);
2. decodes the command and its stdin (both travel base64 inside the script,
   so the caller's text is never quoted or parsed by a shell other than the
   one that runs it);
3. runs the command under `timeout`, 4 seconds short of the job's own limit,
   so a command that runs long still leaves a snapshot;
4. prints a framed report: exit code, sizes, the command's stdout (first
   128 KiB) and stderr (first 32 KiB), and the new snapshot when it is at
   most 560,000 bytes gzipped.

The server keeps the new snapshot only from a complete report. A command that
is killed (exec timeout, out of memory) or leaves `/work` too big keeps the
previous state and says so (`state_saved: false` with the reason).

Files are listed, read and written on the server from the snapshot (a small
tar reader/writer, `tar.ts`): free, instant, nothing runs. Entries a write
does not touch are written back byte for byte.

### Isolation

Exactly exec's container (DIP 0040): `--network none` unless the sandbox was
created with `network: true` (then only on hosts with the apps egress
guard), `--cap-drop ALL`, `no-new-privileges`, read-only root, tmpfs `/tmp`
and `/work`, 256 pids, 1 CPU, 512 MiB, digest-pinned images (alpine, python,
node, debian). Containers, not VMs: the Kata VM path (DIP 0049) is the next
step for untrusted code that needs a stronger boundary.

### Limits

- 20 sandboxes per person; one command at a time per sandbox (a second gets
  409 `busy`, and is never queued or billed: the lock is taken before the
  exec job exists).
- Snapshot up to 560,000 bytes gzipped (it rides a 1 MiB stdin and comes
  back in a 1 MiB stdout); command + stdin up to 40 KiB (write bigger inputs
  as files); file writes up to 4 MiB per call; reads up to 1 MiB per file.
- Idle 30 days: deleted.

### Price

Each command is billed as the exec job it is (`$0.001` + `$0.0001`/s, capped
by `max_usd`). Creating a sandbox, files and storage cost nothing. Whether
snapshots should be billed as storage is an open pricing decision.

### API

A browser session or a full API key (OAuth app keys are refused: commands
spend the person's balance).

```
POST   /api/v1/sandboxes {image?, name?, env?, network?, files?}
GET    /api/v1/sandboxes
GET    /api/v1/sandboxes/<id>                 (+ recent_runs)
DELETE /api/v1/sandboxes/<id>
POST   /api/v1/sandboxes/<id>/exec {cmd, stdin?, timeout_secs?, max_usd?, max_wait_secs?, wait?}
GET    /api/v1/sandboxes/<id>/runs/<run>
GET    /api/v1/sandboxes/<id>/files[?path=]   list a directory or read a file
PUT    /api/v1/sandboxes/<id>/files {files: [{path, content | content_b64, executable?}]}
DELETE /api/v1/sandboxes/<id>/files?path=
```

MCP (`/api/mcp`): `sandbox_create`, `sandbox_exec`, `sandbox_files`
(ls/read/write/rm), `sandbox_list`, `sandbox_delete`.

## Not done yet

- A `c0mpute sandbox` CLI subcommand and TUI pane.
- Kata VM sandboxes and bigger workspaces (a live container kept between
  commands instead of a carried snapshot), fork-from-snapshot.
- Snapshot storage pricing (open decision).

Bigger workspaces, encrypted snapshot storage, scoped tokens, long-running
processes and preview URLs: [DIP 0055](0055-sandboxes-v2.md).
