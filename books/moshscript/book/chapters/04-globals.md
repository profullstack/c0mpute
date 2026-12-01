# The command globals {#ch-globals}

moshscript's vocabulary has 97 commands in 0.130.0. You will use a dozen of them often. This chapter covers those, groups the rest, and shows the two conventions every command follows. Chapter 14 lists all of them.

## Two kinds of command

**Local commands** run inside the moshscript process: `say`, `sleep`, `shell`, `stop`, `notify`, `ask`, the account commands, the herd commands and the network and AI functions. They can return real values: strings, arrays, objects.

**CLI commands** are the moshcode command line, scripted. `install("claude")` runs `moshcode install claude`; `gh("pr", "list")` runs `moshcode gh pr list`. Each one blocks until the command exits, hands the terminal to it while it runs, and returns `{ ok, code }`. There is one implementation of every capability (the CLI) and moshscript is a second caller of it, which is why adding a CLI command to moshscript is a one-line change in `src/commands.mjs`.

## Convention 1: failures are values

A command that runs something and fails does not throw. It returns `{ ok: false, code }`, the same way a shell gives you `$?`:

{{example 04-globals}}

`shell(cmd)` runs `cmd` **on this machine**, in your `$SHELL`, with your rc file loaded so your aliases work. It inherits the terminal, so its output goes straight to the screen and is not returned. That is the difference from `$(cmd)`, which captures output and, by default, runs on the network. Use `shell()` for things that must happen here (git, your editor, a local build) and `$()` for things you want back as a string.

Only real breakage throws: a missing binary, a bad argument, a refused network request. Chapter 7 is about telling those apart.

## Convention 2: --dry-run narrates, and runs nothing

Every command honors `--dry-run`. It prints what it would do and returns a harmless value of the same shape (`{ ok: true, code: 0, dryRun: true }` for CLI commands, `""` for `$()` and `ai()`, `null` for `ask()`), so the rest of the script follows the same path it would in a real run.

{{example 04-dry-verbs}}

Nothing was installed, nobody was paged, and the script still ran to the end. This makes `--dry-run` the first thing to run on any script you did not write.

## The everyday commands

| command | what it does | returns |
|---|---|---|
| `say(...parts)` | prints one line, prefixed `💬` | nothing |
| `shell(cmd)` | runs `cmd` here in `$SHELL`, output to the terminal | `{ ok, code, signal }` |
| `sleep(ms)` | blocks for `ms` milliseconds | nothing |
| `stop()` | ends an `alive` loop | nothing |
| `run(file, ...args)` | runs another `.mosh` file | `{ ok, code }` |
| `$(cmd)`, `` $`...` `` | runs `cmd` on the network (Chapter 5) | stdout string |
| `net.exec(cmd, opts)` | the same, as a promise of the full result | `Promise<result>` |
| `ai(prompt, opts)` | asks a model (Chapter 8) | `Promise<string>` |

## People in the loop: notify() and ask()

`notify(message)` pings you through app.moshcode.sh (email, SMS, Slack, Telegram or push, whatever you configured there) and returns `{ id, url }` without waiting. `await ask(prompt)` sends the same ping and then **blocks** until someone opens the link, reads the context and types an answer, which comes back as a string (or `null` on timeout). Both need `moshcode login`.

{{example 04-ask}}

This is how an unattended script asks a person before it does something it cannot undo. The dry runs show both without paging anyone.

## Accounts

| command | what it does |
|---|---|
| `await whoami()` | `{ status, verified, user: { email, credits } }` for app.moshcode.sh; never throws |
| `await requireLogin()` | logs in if needed and **throws** if it cannot: put it first in scripts that need an account |
| `await login({ device, browser, force })` | idempotent sign-in |
| `logout()` | forgets this machine's credentials |

These are the moshcode account. The c0mpute key that `$(cmd)` uses is separate (Chapter 2).

## Reading tools as values

Some moshcode commands print tables for people. Their `*Read()` twins return the data:

{{example 04-read}}

A failed lookup returns `null` or `[]` instead of throwing, so one bad symbol does not end a briefing script.

## Aliases

The pit's shortcuts are readable and writable from a script: `alias("gs", "git status --short")` defines one, `runAlias("gs", "--branch")` runs it with arguments appended, `alias()` lists them, `unalias("gs")` removes one. A leading `/` in an alias line means a moshcode command.

## The CLI passthroughs

Every one of these is `moshcode <name> ...args`, returns `{ ok, code }`, and is listed with its summary by `moshcode commands`:

- **Engines and agents:** `agents`, `start`, `install`, `upgrade`, `engines`, `handoff`, `swarm`, `herd`, `ps`, `cost`
- **Extending engines:** `mcp`, `skill`, `plugin`, `prd`
- **Workflow CLIs:** `gh`, `railway`, `supabase`, `doppler`, `doctl`, `gradient`, `turso`, `tailscale`, `coral`, `alpaca`, `mcpjam`, `noodle`, `spinifex`, `alchemy`, `elevenlabs`, `ugig`, `coinpay`, `c0upons`, `bo`, `secrets`, `trade`
- **Research:** `stocks`, `crypto`, `advisor`, `news`, `rss`
- **Business:** `timer`, `client`, `team`, `rate`, `billing`, `payments`
- **Hosting:** `dns`, `doh`, `site`, `serve`, `template`, `fleet`, `ssh`
- **Settings:** `save`, `load`, `pwd`

::: rule
**Known issue in 0.130.0: c0mpute(...)**

The README lists `c0mpute(args...)` as a way to drive the c0mpute CLI. It does not: `moshcode c0mpute` is the c0mpute **AI engine**, so `c0mpute("exec", ...)` fails with "c0mpute is an API-only engine". Use `shell("c0mpute exec -- uname -m")` for the CLI, or better, `$(...)` and `net.exec()`, which call the same exec API directly. Chapter 13 shows the error and the fix running.
:::

## The SSH and herd families

Two families of local commands return values for remote and parallel work:

- **SSH workspaces:** `sshOpen(name)`, `sshExec(name, argv, { cwd, stdin })` (returns `{ ok, code, stdout, stderr }`), `sshPut`, `sshGet`, `sshClose`, and `sshShellSend`/`sshShellRead`/`sshShellKill` for long-running remote shells. Targets are the named hosts in `moshcode ssh`.
- **The herd:** `herdStart`, `herdPrompt`, `herdWait`, `herdRead`, `herdList`, `herdKill`, `herdTasks`, `herdTask`. Chapter 11.

SSH runs commands on machines you already own; `$(cmd)` runs them on the c0mpute network. A script can use both.
