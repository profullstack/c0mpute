# $(cmd) on the c0mpute network {#ch-network}

This is the chapter the rest of the book leans on. In a shell, `$(cmd)` runs `cmd` and substitutes its output. In moshscript it does the same thing, except that `cmd` runs on a c0mpute node, in a fresh container, and the output travels back over HTTPS.

## What happens when you write $(uname -sm)

1. Before your script runs, moshscript rewrites `$(uname -sm)` into the call `$("uname -sm")`.
2. When the line runs, moshscript sends `POST https://c0mpute.com/api/v1/exec` with `{ cmd: "uname -sm", image: "alpine", max_usd: 0.01, network: false, wait: true }` and your c0mpute key.
3. c0mpute.com checks that your balance covers the cap, queues the job and hands it to an exec host on its next poll.
4. The host runs `docker create` with your command as the single argument after `sh -c` (never through a shell on the host), starts it, collects stdout and stderr separately, and reports back.
5. c0mpute.com charges the run, then releases the output. If a job is not done within about 50 seconds the API answers `202` with a job id, and moshscript polls `GET /api/v1/exec/<id>` until it is.
6. `$()` returns stdout with trailing newlines removed, exactly like a shell, and puts everything else on `$.last`.

The call blocks: the line does not finish until the command has. That is why `$()` needs no `await` and works anywhere an expression does, including inside a plain function. (Under the hood a small child process makes the HTTP call, so the main script can block without freezing Node's event loop for good.)

## The basics

{{example 05-network}}

Three commands, three round trips, three narration lines. Each `⚡` line tells you the command, the backend (`c0mpute network`), the last eight characters of the host's peer id, the wall time and the cost.

`$.last` is the full result of the most recent run:

| field | meaning |
|---|---|
| `stdout`, `stderr` | the command's output, as strings |
| `code` | exit code (`137` when it was killed at its timeout) |
| `ok` | `true` when the job finished and `code` is 0 |
| `duration_ms` | how long the container ran |
| `timed_out` | the deadline killed it |
| `stdout_truncated`, `stderr_truncated` | output past 1 MiB (stdout) or 256 KiB (stderr) was dropped |
| `cost_usd`, `balance_usd` | what this run cost, and your balance after it |
| `id`, `host`, `image` | the job id, the host's peer id, the pinned image it ran in |
| `backend` | `network`, `local` or `p2p` |

::: rule
**nproc and free tell you about the host, not your job**

The output above says 16 CPUs and 32 GB. Your job does not get those. The container is limited to **1 CPU and 512 MiB** by cgroups, and `nproc` and `free` in Alpine report the host's hardware. Read `/sys/fs/cgroup/cpu.max` and `memory.max` for the real limits (Chapter 10 does).
:::

## Putting values into commands: the $ template

Never build a command by pasting a value into a string. Use the tagged template form, `` $`...` ``, which shell-quotes every `${value}`:

{{example 05-template}}

The hostile name went through as one harmless argument to `printf`. An array becomes several words, each quoted. `$.quote(value)` returns the quoted form when you need to build a command string yourself (for `net.exec`, say).

This is the single most important habit in moshscript. Inside `$(...)` everything is literal shell text and nothing is interpolated, so there is nothing to inject; with `` $`...` `` values are always data. The dangerous form is a plain JavaScript template string handed to `net.exec`:

```js
net.exec(`grep ${userInput} file`)          // wrong: userInput is shell code now
net.exec(`grep ${$.quote(userInput)} file`) // right
```

## The full result, blocking: $.run

`$.run(cmd, opts)` is `$()` that returns the whole result object instead of just stdout, and takes options for that one call. It is the form to use when you need the exit code and the output together. Chapter 7 uses it throughout.

## Many at once: net.exec and Promise.all

`net.exec(cmd, opts)` returns a promise of the same result object. Start several and wait for all of them:

{{example 05-fanout}}

Six jobs, each in its own container. Notice the timing, though: six runs of about 1.4 seconds took 14 seconds of wall time, not 1.4.

::: rule
**Parallelism is limited by the exec hosts online today**

On 2026-12-01 the network had **one** exec host online (`hosts_online` in `GET /api/v1/exec/price`), and a host runs two jobs at a time by default. Fan-out works and is correct, but it is not yet faster than the sum of its parts for more than a couple of jobs. Every job also pays a round trip and a container start (roughly a second). Design for this: batch small work into one command, and fan out when each piece is big enough to be worth a container.
:::

## Images

Every job runs in one of four digest-pinned images. Pick one per call with `{ image }`, or for the whole script with `$.config`:

{{example 05-images}}

| name | image | what it adds |
|---|---|---|
| `alpine` (default) | `alpine:3.20` | busybox userland, `wget`, `sh` |
| `python` | `python:3.12-alpine` | Python 3.12 and its standard library |
| `node` | `node:22-alpine` | Node.js 22 |
| `debian` | `debian:bookworm-slim` | glibc and GNU coreutils |

The images are fixed: you cannot name your own, and there is no Docker Hub pull. You can install packages inside a job (`apk add` on Alpine, `pip install` on Python) only when the job has network access, and they are gone when it ends. Chapter 12 has a table of which tools each image has.

## stdin and env

A job can take standard input (up to 1 MiB) and environment variables (up to 32). Both travel in the request body, never inside the command text:

{{example 05-stdin-env}}

Use `stdin` to feed a command your local data: a file, a log, a CSV. Use `env` for anything that should not appear in the command line, like a token. Chapter 10 explains why that matters.

## Network access

A job has **no network** unless you ask:

{{example 05-network-on}}

With `network: true` the job is sent only to a host that has c0mpute's apps egress guard in place (DIP 0038), and it gets that host's apps network bridge instead of `--network none`. Use it for fetching, scraping and installing packages. Leave it off for everything else: a command that cannot reach the internet cannot leak your data to it.

## Defaults for a whole script: $.config

{{example 05-config}}

`$.config({ backend, maxUsd, image, timeout, network })` sets defaults for every later `$()` and `net.exec` in the script. Options on a single call override them. A bad `backend` or `maxUsd` fails right at the `$.config` line. An image name is checked by the network, so a typo there fails at the first command that uses it (with nothing charged).

## Limits, all in one place

| limit | value |
|---|---|
| CPU, memory | 1 CPU, 512 MiB (no extra swap) |
| disk | read-only root; `/work` 256 MiB and `/tmp` 64 MiB, both tmpfs |
| processes | 256 |
| command text | 64 KiB |
| stdin | 1 MiB |
| stdout / stderr kept | first 1 MiB / first 256 KiB |
| env | 32 variables, 4 KiB each |
| timeout | 1 to 600 seconds, default 60, and never more than the spend cap allows |
| network | off unless `network: true` |
| output encoding | UTF-8 text (binary output is not supported) |

The next chapter covers where else `$()` can run (your machine, the p2p auction), how to see what a script would do before it spends anything, and the exact rules for what moshscript rewrites.
