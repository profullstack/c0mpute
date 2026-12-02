# moshscript in c0mpute chat

Every c0mpute chat runs code on the c0mpute network, with no confirm step: the
web chat (`/chat`), `c0mpute tui`, `c0mpute chat`, the MCP `chat` tool, plugin
turns, and the `/v1` API when it asks. The language is
[moshscript](https://moshscript.com): JavaScript plus shell-style `$(cmd)`.

Nothing runs on c0mpute.com. A command runs in a fresh locked-down container on
a c0mpute exec host (DIP 0040: no network, all capabilities dropped, read-only
root, 512 MB, 1 CPU). A script's JavaScript runs in QuickJS (WebAssembly) with
no filesystem, fetch, process or timers; its only ways out are `$()` /
`net.exec` and `ai()`. That is why it needs no approval: the person's own
balance is the only thing a run can touch.

## What runs

| Who | What | How |
| --- | --- | --- |
| The person | `$(cmd)` anywhere in their message (not inside code) | Runs first; its stdout takes its place, like shell command substitution. `\$(` keeps it literal. |
| The person, in `c0mpute tui` | `$(cmd)` anywhere in their message (not inside code) | Runs **on the machine the TUI runs on**, in the directory it was started from (`sh -c`, 30 s, as that user), before the line is sent: `$(ls -Srt)` lists your files. The line goes out with the output in place (several lines fenced) and a `⚡ \$(cmd) → this machine (host)` line; every `$(` in what is sent is escaped, so nothing runs again on the network. Free: no exec charge. |
| The person | A ` ```mosh ` block, or a message starting `#!/usr/bin/env moshscript` | Runs as a script; its output is added to the message. |
| The model | A ` ```mosh ` block in its answer | Runs as soon as the block is written; the output goes back to the model and the same answer continues (up to 3 times). The answer still streams token by token. |
| The model, plugin turns | `mosh__run`, `mosh__script` | Built-in plugin tools, next to the person's plugins. |
| API / MCP clients | `mosh.run`, `mosh.script` | Catalog tools (`c0mpute_tools`, `POST /v1/tools/execute`, MCP `tools_run`). |

Only the newest message runs; history never runs again. Tool steps go out as
`c0mpute.plugin_event` chunks (`tool_call`, `tool_result`, plugin `mosh`) for
clients that send `plugin_events: true` (web, CLI), and as answer text with a
`⚡ $(cmd) → c0mpute network @host · 0.9s · $0.0011` line for the rest (TUI,
plain API). Progress is a `: status {"state":"mosh",…}` comment.

## The language in chat

The same as `moshscript file.mosh` (the `$(…)` rewrite is vendored from moshcode
`src/net-exec.mjs`):

```mosh
const arch = $(uname -m)                                   // stdout, trailing newline removed
say(`arch=${arch}`, $.last.code)                            // $.last: { code, stdout, stderr, cost_usd, … }
say($`echo ${"a b; rm -rf /"}`)                             // tagged template: values are shell-quoted
const rs = await Promise.all(["a", "b"].map((w) => net.exec(`echo ${net.quote(w)}`, { image: "python" })))
console.log(await ai(`one line about ${arch}`))
```

Images: `alpine` (default), `python`, `node`, `debian`. `$.config({ image, maxUsd, timeout })`
sets defaults for the rest of the script.

`$()` is synchronous but a network command is not, so a script is replayed: it
runs until it needs a result it does not have, those calls run (every pending
`net.exec` / `ai` at once, so `Promise.all` really fans out), and it runs again
from the top with the results cached by call order. `Math.random` and
`Date.now` are pinned per script; a script that still takes a different path on
a replay is stopped.

## Cost and limits

- A command costs what DIP 0040 charges: $0.001 plus $0.0001 per started second,
  capped per command (default $0.01), billed to the person (usage kind
  `exec.run`). `ai()` bills like `POST /api/v1/ai/text`.
- Per chat turn: 12 network calls and $0.15 of command caps, across the
  person's substitutions, their scripts and every model step. Per script:
  180 s wall clock, 2 s of JavaScript CPU per pass, 64 MB.
- The model is told it can run code only when the person has a CoinPay account
  to bill; without one, their own `$(cmd)` answers with the sign-in / top-up
  message instead of output.
- App-held OAuth keys never run code (the same rule as `/api/v1/exec`).

## Switches

- `C0MPUTE_CHAT_MOSH=off`: off everywhere.
- `mosh: false` in a chat request (or the MCP `chat` tool): plain chat for that turn.
- `/v1/chat/completions` without `resumable`: opt in with `mosh: true`
  (third-party API callers are never billed for runs they did not ask for).

Code: `apps/web/src/lib/mosh/` (`sandbox.ts` the runner, `chat.ts` the chat
loop and plugin, `server.ts` the exec / ai wiring, `rewrite.ts` the vendored
rewrite).

## `/connect shell`: your `$(cmd)` on your own node

By default a `$(cmd)` you type in the web chat runs in a fresh, empty sandbox
container on the network, so `$(ls)` lists nothing of yours. To run it on one of
**your own** nodes instead:

1. On that node, opt in and restart its worker:

   ```toml
   # ~/.config/c0mpute/config.toml
   [shell]
   owner_exec = true
   # dir = "/home/me/work"   # default: the worker's home
   ```

2. In c0mpute.com/chat: `/connect shell` lists your nodes (ready, online with
   owner_exec off, offline); `/connect shell <node>` picks one (its label, a
   unique label prefix, its short id or peer id); `/connect shell off` goes back
   to the sandbox. The choice is kept in this browser.

Then `$(ls -Srt)` runs there and the answer shows `⚡ $(ls -Srt) → your node <name> · 0.1s`.

What runs, and what never does:

- Only the `$(cmd)` **you type**. The model's own code (a ```mosh block, a tool
  call) still runs in the sandbox: text it read (a web page, a document) must
  not become a shell on your machine.
- Only on a node **linked to your account with its identity key** (verified, the
  same bar as fleet commands) and polling with `owner_exec = true`. c0mpute.com
  pins each command to that one peer id; no other node, exec host or account can
  receive it, and a node without the flag refuses it.
- `sh -c` as the worker's user (not root unless the worker is), in `dir`, stdin
  piped, output capped like any exec job, at most 60 s; the deadline kills the
  whole process group. Every command is logged on the node
  (`exec: owner command …` in the worker log). Never charged.
- Anyone who can sign in to your c0mpute.com account can run commands on a node
  you opted in. Turn it off with `owner_exec = false` (or remove `[shell]`) and a
  restart.

Code: `apps/web/src/lib/exec/service.ts` (`createOwner`, pinned `assign`),
`lib/mosh/server.ts` (`execOnOwnNode`), `lib/chat/shell-connect.ts`,
node `c0mpute-core/src/exec.rs` (`ShellConfig`, `run_owner`) and
`c0mpute-cli/src/exec_agent.rs`.
