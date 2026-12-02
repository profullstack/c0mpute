# Troubleshooting {#ch-troubleshooting}

Problems in rough order of how often you will meet them. Each has the message you will see, what it means, and what to do.

## "not signed in to c0mpute.com"

{{example 13-not-signed-in}}

No c0mpute key was found in `C0MPUTE_CHAT_KEY`, `~/.moshcode/c0mpute.json` or `~/.c0mpute/chat.json`. Run `c0mpute login` (or `/login` in the moshcode pit), or set `C0MPUTE_CHAT_KEY` in CI. To run without an account, use `--local`. Note that the script stopped at the first `$()`: this is a "could not run" error, so it throws (Chapter 7).

## "no_host: no exec host took it in time"

This one happened for real while this book's examples were being recorded, when several scripts were sending jobs at once:

```text
$ moshscript 12-csv-pipeline.mosh
moshscript: network exec failed (nothing charged): no_host: no exec host took it in time (nothing charged); try again
[exit 1]
```

A job waits up to 30 seconds for a host to take it. With few exec hosts, each running two jobs at a time, a burst of jobs (yours or other people's) can queue past that. Nothing was charged. What to do:

- Run it again; it went through on the next attempt here.
- Fan out less at once: run a big batch in groups of two to four instead of all at the same time.
- Wrap important steps in a retry (the retry recipe in Chapter 12), or use `--exec auto` so a step falls back to local when the network is unavailable.
- `GET https://c0mpute.com/api/v1/exec/price` shows `hosts_online`. If it is `0`, every network command will fail with "no exec host is online" until one is back.

## "host_lost" and "HTTP 503" with a page of HTML

Two more we met while recording the examples, on a day the exec host was short of memory and c0mpute.com was being redeployed:

```text
moshscript: network exec failed (nothing charged): host_lost: the host never reported back (nothing charged)
moshscript: network exec refused (HTTP 503): <!doctype html>
```

`host_lost` means a host took the job and never reported a result within the timeout plus 90 seconds; nothing was charged. An `HTTP 503` whose body is an HTML page means c0mpute.com itself was restarting. Both are transient: retry after a minute. Note that in 0.130 `--exec auto` treats a 503 page as a refusal, not as "unavailable", so it does not fall back to local for it; wrap the step in a retry if it must not fail.

## "network exec refused (HTTP 400 bad_request)"

The request was invalid, nothing ran, nothing was charged. The message names the field:

{{example 13-bad-image}}

Images are `alpine`, `python`, `node` and `debian`; timeouts are whole seconds from 1 to 600; the cap is from $0.0011 to $5.

## "network exec refused (HTTP 402 insufficient_balance)"

Your balance does not cover the command's cap. Top up at the link in the message, or lower the cap (`maxUsd`) for commands that do not need it: the balance check is against the cap, not the expected cost.

## The command works locally but not on the network

Usually one of these:

- **The tool is not in the image.** `curl`, `jq` and `git` are in none of them (the image table in Chapter 12). Use `wget`, Python or Node, or install it with `network: true`.
- **It needs the network.** Fetches, `apk add`, `pip install` and `npm install` fail with network off. Add `{ network: true }`.
- **busybox vs GNU flags.** Alpine's tools are busybox. Try the `debian` image to confirm.
- **It reads a local file.** The job cannot see your disk. Send the data on stdin.
- **It writes outside `/work` or `/tmp`.** The root filesystem is read-only.
- **It runs out of memory or time.** 512 MiB, and 90 seconds under the default cap. `$.last.timed_out` tells you about time; raise `maxUsd` for longer runs.

## Output is cut off

`$.last.stdout_truncated` is `true` when stdout passed 1 MiB (stderr: 256 KiB). Reduce output on the node (`head`, `grep`, `gzip | base64` of only what you need) before it comes back.

## `$()` returned an empty string

- Did it fail? Check `$.last.code` and `$.last.stderr`.
- Is this a dry run? `$()` returns `""` under `--dry-run`.
- Did the output go to stderr? `$()` returns only stdout; add `2>&1` inside the command if you want both.

## c0mpute(...) does not run the c0mpute CLI

{{example 13-c0mpute-verb}}

In moshcode 0.130.0, `c0mpute(...)` runs `moshcode c0mpute ...`, which is the c0mpute **AI engine**. Run the CLI with `shell("c0mpute ...")`, or skip it: `$()` and `net.exec` already call the exec API directly. (`RUST_LOG=error` quiets a startup log line the CLI prints.)

## Agents typed into the wrong place

In moshcode 0.130.0, `herdStart("claude", { agent: true })` opened Claude Code's overview of all your sessions, and prompts typed there went elsewhere. Upgrade to 0.130.1 or start herd members without `agent: true` (Chapter 11).

## A herd member never becomes idle

It is probably `blocked`, asking you something (a trust prompt for a new folder, a permission, a login). `herdRead(name)` shows the screen, and `moshcode attach <name>` lets you answer by hand. Wait for `blocked` as well as `idle` in scripts (Chapter 11).

## ai() fails or hangs

- "ai() needs an engine": no c0mpute key and no local engine installed. Sign in to c0mpute or `install("claude")`.
- An engine error: `ai()` throws rather than falling back. Use the fallback helper from Chapter 8.
- Slow answers: the network routes `auto` to a model that is online, and a busy model can take tens of seconds. Wrap calls a person waits on in a timeout.

## The script failed but the exit status is 0

moshcode 0.130 ended every script with exit status 0, even when the script set `process.exitCode` or a check failed. Upgrade to 0.131.1 or newer (`npm i -g moshcode@latest`). A thrown error has always exited 1.

## The script never ends

- A `while (true)` loop is not bounded by `--max`; only `while (alive)` is.
- An un-awaited promise keeps Node alive until it settles; `herdWait` and `ask` can legitimately wait a long time. Pass a `timeout`.
- `shell()` gave the terminal to an interactive program. Quit it, or do not run interactive programs from unattended scripts.

## Getting more detail

- `moshscript --dry-run file.mosh` shows every side effect without running any.
- `$.last` after any command has the job id, host, image, timings and both output streams.
- `GET https://c0mpute.com/api/v1/exec/<id>` (with your key) returns a job's record, including its error.
- Report bugs at github.com/moshcoder/moshcode (the language) or github.com/profullstack/c0mpute (the network).
