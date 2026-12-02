# Workspaces: files and commands on your own nodes, inside a VM

A **workspace** is your own filesystem inside a virtual machine on one of the
nodes you linked to your c0mpute.com account. You can list, read, write, move
and delete files in it and run commands in it from c0mpute chat, the CLI, the
API or MCP. Nothing ever runs on the node's host: a node without VM isolation
refuses every request.

Needs c0mpute v0.3.161+ on the node and the node linked to your account
(`c0mpute login`, then `c0mpute node link`).

## In c0mpute chat

```
/connect list                         # your nodes, the apps on them, your hosting sites
/files seed ls                        # the workspace root
/files seed put notes/todo.txt        # then the file's content on the next lines
buy milk
/files seed cat notes/todo.txt
/files seed mv notes/todo.txt notes/done.txt
/files seed mkdir build
/files seed rm notes
/run seed uname -a && id              # output streams into the chat
```

`<node>` is the node's 8-character id, its label or public name, or the first
part of the name (`seed` for `seed.vienna.profullstack.com`). A `/run` or
`/files` card shows a spinner and the elapsed time while it runs, the output as
it arrives, then the exit code and where it ran (`kata (kata-qemu)`, guest
`c0ws-1a2b3c4d`). It picks up again after a reload. `/connect list` shows each
node as online or when it was last seen, its version, and whether it takes
workspace requests (and if not, why).

## CLI

```
c0mpute connect list [--json]
c0mpute files <node> ls [path]
c0mpute files <node> cat <path>
c0mpute files <node> put <path> [--from local-file]   # else stdin
c0mpute files <node> rm <path>
c0mpute files <node> mv <from> <to>
c0mpute files <node> mkdir <path>
c0mpute run <node> -- uname -a                       # exits with the command's code
c0mpute workspace run <node> --timeout 300 -- make test

# on the node itself
c0mpute workspace status       # devvm, Kata, or why neither
c0mpute workspace audit        # this node's own append-only log
```

## API

All with your API key (`Authorization: Bearer c0k_...`) or browser session.

| | |
|---|---|
| `GET /api/v1/connect` | nodes (online, last seen, version, workspace), apps on them, hosting sites; `text` is the plain list |
| `POST /api/v1/workspace/runs` | `{node, op, ...}`: `exec {cmd, timeout_secs?}`, `ls {path?}`, `cat {path}`, `put {path, content \| data_b64}`, `rm {path}`, `mv {from, to}`, `mkdir {path}`; answers 202 `{run}` |
| `GET /api/v1/workspace/runs/<id>?after=<seq>` | status, result `{code, timed_out, duration_ms, stdout_bytes, stderr_bytes, truncated, error, backend, guest}` and output chunks `{seq, s: "o"\|"e", d}` after `seq` |
| `GET /api/v1/workspace/runs` | your recent requests |
| `GET /api/v1/workspace/audit[?node=]` | who ran what, where and how it ended |

## MCP

On c0mpute.com's MCP (`/api/mcp`): `connect_list`, `workspace_files`
`{node, op, path, content, from, to}`, `workspace_run` `{node, command,
timeout_secs}` (waits up to `wait_seconds`, default 60) and
`workspace_run_status` `{id, after}`.

## How it is kept apart from the host

One persistent workspace per owner (the account the node is linked to), with
its own filesystem. The node picks a VM backend:

- **devvm** (Lima/QEMU/KVM, installed by default where `/dev/kvm` exists): a VM
  made for the owner's folder `<data dir>/workspaces/<owner>` with no
  toolchains, agents, layers, forwarded ports or network; devvm mounts only
  that folder. Commands reach it over devvm's ssh (`devvm host`).
- **Kata Containers** (a docker runtime that boots a VM per container):
  `c0ws-<owner>` from a digest-pinned debian image, the owner's folder at
  `/workspace` and no other mount, read-only root with a 256 MiB `/tmp`,
  every capability dropped, `no-new-privileges`, no network, CPU, memory and
  process limits, running as the node's own user (nobody when the node runs as
  root). Install Kata with `sudo scripts/install-kata.sh`.

`[workspace] backend = "auto"` tries devvm first, then Kata. **With neither, it
fails closed**: every request is answered with the reason and nothing runs.
There is no fallback to the host or to a plain (runc) container.

Every operation is a fixed argument list run inside the guest under the
guest's own `timeout -s KILL`; paths are checked to stay under the workspace
root (no `..`, no absolute paths outside it) and are passed as arguments, never
through a shell. The node never reads or writes the workspace folder itself, so
a symlink made in the guest is only ever followed in the guest. An idle
workspace VM stops after 30 minutes; its files stay.

## Who may, and how a request travels

- **Owner only**: the account the node is verified to (`c0mpute node link`).
  There are no shared fleet roles yet; any other account is refused.
- A request is a **signed fleet command** (`workspace.<op>`): c0mpute.com
  signs it with its fleet key, and the node checks that signature against the
  key it pinned when it linked, plus its own peer id, the linked account and
  the expiry (2 minutes to be picked up), and runs it once.
- The node fetches requests on its own signed long poll
  (`POST /api/v1/nodes/workspace`, held up to 20 s) and streams output back
  signed with its identity key over each payload's SHA-256
  (`POST /api/v1/nodes/workspace/output`).
- **Limits**: commands up to 16 KiB, `put`/`cat` up to 1 MiB, 1 MiB of output
  per request, timeouts up to the operator's `max_timeout_secs` (600 s
  default), 8 requests waiting per node, 600 requests an hour per account,
  4 running at once on a node, the workspace folder capped at `disk_mb`.
- **Audit**: every request and its outcome (exit code, bytes, backend, guest;
  never file contents or output) goes to the account's append-only fleet
  audit log (`GET /api/v1/workspace/audit`, `c0mpute fleet audit`), and the
  node keeps its own append-only `<config dir>/workspace-audit.jsonl`.

## Node operator settings

```toml
[workspace]
enabled = true            # unset = on where devvm or Kata is available; false = off
backend = "auto"          # auto | devvm | kata
# root = "/mnt/data/c0mpute/workspaces"
vm_runtime = ""           # Kata runtime name in daemon.json (blank = first kata*)
cpus = 1.0
memory_mb = 1024
pids = 512
disk_mb = 2048
max_timeout_secs = 600
default_timeout_secs = 60
network = false
idle_stop_minutes = 30
```

`C0MPUTE_WORKSPACE=0` turns workspaces off; `C0MPUTE_WORKSPACE_AGENT=0` stops
the node polling for them at all. A node with workspaces off still reports
that every 10 minutes, so `/connect list` can say so.
