# Reference {#ch-reference}

Everything in one place, for moshcode 0.130.

## Running scripts

```text
moshscript [flags] file.mosh [args...]      same as: moshcode run [flags] file.mosh [args...]
moshcode run -                              read the script from stdin
./file.mosh                                 with #!/usr/bin/env moshscript and chmod +x
```

| flag | meaning | default |
|---|---|---|
| `-n`, `--max <n>` | iterations an `alive` loop may run | 3 |
| `--dry-run` | narrate every side effect, run nothing | off |
| `--exec <backend>` | `network`, `local`, `p2p` or `auto` | `network` |
| `--local` | same as `--exec local` | |
| `--exec-max-usd <usd>` | spend cap per network command | 0.01 |
| `--exec-image <name>` | default image | `alpine` |
| `--exec-timeout <s>` | seconds per command (the cap may cut it) | 60 |
| `--` | everything after it goes to the script's `argv` | |

Flags must come before the file name; anything after the file goes to the script.

## Environment variables

| variable | used for |
|---|---|
| `C0MPUTE_CHAT_KEY` | the c0mpute key (`c0k_...`) for `$()`, `net.exec` and `ai()` |
| `C0MPUTE_CHAT_URL` | the exec API base URL (default `https://c0mpute.com`) |
| `C0MPUTE_AI_URL`, `C0MPUTE_AI_MODEL` | the c0mpute AI endpoint and model (default `auto`) |
| `MOSH_EXEC` | default backend |
| `MOSH_EXEC_MAX_USD`, `MOSH_EXEC_IMAGE`, `MOSH_EXEC_TIMEOUT` | defaults for cap, image, timeout |
| `C0MPUTE_BIN` | the c0mpute CLI used by the `p2p` backend |
| `MOSHCODE_API`, `MOSHCODE_SITE` | where `notify()` and `ask()` post and link |
| `ZAI_API_KEY`, `PERPLEXITY_API_KEY`, `FUGU_API_KEY` | API engines for `ai({ engine })` |

Precedence for exec settings: options on the call, then `$.config`, then flags, then `MOSH_EXEC*`, then the defaults.

## Network commands

| form | blocking | returns |
|---|---|---|
| `$(cmd)` | yes | stdout, trailing newlines removed |
| `` $`cmd ${v}` `` | yes | stdout; every `${v}` shell-quoted |
| `$.run(cmd, opts)` | yes | result object |
| `net.exec(cmd, opts)` | no | `Promise<result>` |
| `$.last`, `net.last` | | the most recent result |
| `$.config(opts)`, `net.config(opts)` | | sets defaults for later commands; returns them |
| `$.quote(v)`, `net.quote(v)` | | POSIX-quoted string (arrays: quoted words) |
| `await net.price()` | | the public price card |

Options (`opts`): `backend`, `image`, `maxUsd`, `timeout`, `network`, `stdin`, `env`. `$.config` takes `backend`, `image`, `maxUsd`, `timeout`, `network`.

Result object: `ok`, `code`, `stdout`, `stderr`, `stdout_truncated`, `stderr_truncated`, `duration_ms`, `timed_out`, `cost_usd`, `balance_usd`, `status`, `id`, `host`, `image`, `error`, `backend`, and `fallback` when `auto` ran locally. Under `--dry-run`: `{ ok: true, code: 0, stdout: "", stderr: "", cost_usd: 0, dryRun: true, backend, cmd }`.

## The exec API

```text
POST https://c0mpute.com/api/v1/exec           Authorization: Bearer c0k_...
  { cmd, image, stdin, env, timeout_secs, max_usd, network, wait }
  200 done  |  202 queued or running  |  400 bad_request  |  402 no_account, insufficient_balance  |  503 no_host
GET  https://c0mpute.com/api/v1/exec/<id>       the same view of one job (?wait=25 to long-poll)
GET  https://c0mpute.com/api/v1/exec/price      public: prices, limits, images, hosts_online
```

The same API from the c0mpute CLI: `c0mpute exec [--image alpine] [--max-usd 0.01] [--timeout 60] [--network] [--stdin-file F] [--json] [--dry-run] -- <cmd...>`, which prints stdout and stderr as they were and exits with the command's exit code.

## Prices and limits

| | |
|---|---|
| price | $0.001 per run + $0.0001 per second, whole seconds, at least 1 |
| cap | `maxUsd` from $0.0011 to $5, default $0.01 |
| longest run | `min(timeout, 600, floor((maxUsd - 0.001) / 0.0001))` seconds |
| charged when | the container started (any exit code, timeouts included) |
| not charged when | refused, no host, image or container failed to start, host lost |
| CPU, memory, processes | 1 CPU, 512 MiB, 256 |
| filesystem | read-only root; `/work` 256 MiB, `/tmp` 64 MiB (tmpfs); `HOME=/work` |
| command, stdin | 64 KiB, 1 MiB |
| output kept | stdout 1 MiB, stderr 256 KiB |
| env | 32 variables, names `[A-Za-z_][A-Za-z0-9_]*`, 4 KiB values |
| network | off; `network: true` for egress-guarded hosts |
| images | `alpine` 3.20, `python` 3.12-alpine, `node` 22-alpine, `debian` bookworm-slim, all digest-pinned |

## ai()

`await ai(prompt, { engine })` returns the model's answer as a string. No engine and a c0mpute key: the c0mpute engine, model `auto`. No engine and no key: the first installed coding engine, headless. Throws when the engine fails. Dry run: narrates, returns `""`.

## Specials

| name | meaning |
|---|---|
| `alive` | true while an `alive` loop may continue; each read counts one iteration against `--max` |
| `argv` | the script's arguments |
| `env` | `process.env` |

## Local commands

| command | returns |
|---|---|
| `say(...parts)` | prints a line |
| `sleep(ms)` | blocks |
| `stop()`, `repeat()`, `code()`, `mosh()` | loop control and flavor |
| `shell(cmd)` | `{ ok, code, signal }`; runs here in `$SHELL` |
| `notify(...msg)` | `{ id, url }`; fire and forget |
| `await ask(...prompt)` | the reply string, or `null` |
| `await whoami()` | `{ status, verified, api, user }` |
| `await login({ device, browser, force })` | `{ ok, email, already }` |
| `await requireLogin()` | the user; throws if it cannot sign in |
| `logout()` | |
| `alias()`, `alias(name)`, `alias(name, line)`, `unalias(name)` | the pit's aliases |
| `runAlias(name, ...args)` | `{ ok, code }` |
| `await stocksRead(...)`, `await cryptoRead(...)` | parsed JSON or `null` |
| `await newsRead({ list, limit })` | `[{ title, link, source, date }]` |
| `herdStart`, `herdPrompt`, `herdWait`, `herdRead`, `herdList`, `herdKill`, `herdTasks`, `herdTask` | Chapter 11 |
| `sshOpen`, `sshCheck`, `sshExec`, `sshPut`, `sshGet`, `sshClose`, `sshShellSend`, `sshShellRead`, `sshShellKill` | values from `moshcode ssh` |
| `ai(prompt, { engine })` | Chapter 8 |
| `run(file, ...args)` | `{ ok, code }` |

## CLI commands

Each runs `moshcode <name> ...args` and returns `{ ok, code }`:
`agents`, `start`, `install`, `upgrade`, `engines`, `tools`, `herd`, `ps`, `swarm`, `handoff`, `fleet`, `omarchy`, `cost`, `mcp`, `skill`, `plugin`, `prd`, `ugig`, `coinpay`, `c0mpute` (the AI engine, see Chapter 13), `c0upons`, `bo`, `secrets`, `railway`, `gh`, `supabase`, `doppler`, `doctl`, `gradient`, `turso`, `tailscale`, `coral`, `alpaca`, `mcpjam`, `noodle`, `spinifex`, `alchemy`, `elevenlabs`, `trade`, `pwd`, `ssh`, `stocks`, `crypto`, `advisor`, `news`, `rss`, `timer`, `client`, `team`, `rate`, `billing`, `payments`, `dns`, `doh`, `site`, `serve`, `template`, `save`, `load`.

`moshcode commands` prints all of them with summaries; `moshcode commands --json` as data.

## Sources

- moshcode: github.com/moshcoder/moshcode. The language: `src/runtime.mjs`, `src/registry.mjs`, `src/commands.mjs`, `src/cli.mjs`; the network: `src/net-exec.mjs`; requirements: `prd/0004-moshscript-run-programmable-moshcode.md`.
- c0mpute: github.com/profullstack/c0mpute. The exec network: `dips/0040-exec-on-the-network.md`; the p2p container auction: `dips/0033-container-run.md`.
- The live price card: https://c0mpute.com/api/v1/exec/price
- The product pages: https://moshscript.com and https://c0mpute.com/solutions/exec
- This book's source and examples: github.com/profullstack/c0mpute/tree/master/books/moshscript
