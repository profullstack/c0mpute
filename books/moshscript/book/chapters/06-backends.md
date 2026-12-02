# Backends, dry runs and quoting {#ch-backends}

## Four places a command can run

`$()` and `net.exec` send each command to a **backend**. Pick one for the whole run with a flag or `MOSH_EXEC`, for the rest of a script with `$.config({ backend })`, or for one call with `{ backend }`:

| backend | flag | where `cmd` runs | cost |
|---|---|---|---|
| `network` (default) | `--exec network` | a c0mpute exec host, through `POST c0mpute.com/api/v1/exec` | $0.001 + $0.0001/s |
| `local` | `--local` or `--exec local` | here, with `sh -c` | free |
| `auto` | `--exec auto` | the network when you are signed in and it answers; otherwise here | either |
| `p2p` | `--exec p2p` | the c0mpute peer-to-peer auction, through your local `c0mpute run` (DIP 0033) | the auction price |

{{example 06-local}}

With `--local` the command ran on this machine and `$.last.host` is empty. With `--exec auto` it went to the network because a key was present and c0mpute.com answered. `auto` falls back to local only when the network is **unavailable** (no key, c0mpute.com unreachable, no exec host online); a command that ran and failed is a result, not a reason to fall back, so it is never run twice. When `auto` does fall back, `$.last.fallback` says why.

::: rule
**Experimental: p2p**

The `p2p` backend shells out to `c0mpute run --stdout --json`, which auctions a container job to any node with the `containers` role. It needs the c0mpute CLI and a running node identity, it is priced by the auction rather than the exec price card, and it returns less detail (no separate stderr on every path). Use `network` unless you have a reason not to.
:::

`local` is not a sandbox. It is `sh -c` on your machine, with your files, your network and your environment (plus any `env` you pass). It exists for development, for machines without an account, and for the parts of a pipeline that must touch local state.

## Dry runs

`--dry-run` runs the script with every side effect replaced by a description. For network commands the description is the price cap:

{{example 06-dry-run}}

Each line says the image, the cap, the longest the command could run under that cap, and the cheapest it could cost. Raising `--exec-max-usd` to $0.05 raised the longest possible run from 90 to 490 seconds. In a dry run `$()` returns `""` and `net.exec` returns `{ ok: true, code: 0, stdout: "", dryRun: true }`, so the script takes its normal path; branches that depend on real output will behave as if every command printed nothing.

Two things a dry run does **not** tell you: how long commands will actually take (so not the actual cost, only the ceiling), and whether they will succeed.

## Moving data between here and there

A script often reads something locally, does the heavy or untrusted part on the network, and writes the result back here. `stdin` carries data out, the result object carries it back, and `{ backend: "local" }` on one call runs a step here:

{{example 06-pipe}}

The access log never touched a disk on the network side: it went in as stdin to an `awk | sort | uniq` pipeline in a container, and the counts came back and were written to `data/status-counts.txt` here. The second half goes the other way: network output piped into a local command. Mixing backends call by call like this is normal; nothing about a script is "a network script" or "a local script".

## Exactly what gets rewritten

Before the script runs, moshscript scans it and rewrites `$(...)` into a call. The rules, from `rewriteSubstitutions` in `src/net-exec.mjs`:

- **Only code positions.** `$(` inside a string literal, a comment, a regular expression or the text part of a template literal is left alone.
- **Template expressions are code.** `` `${$(date)}` `` runs `date`.
- **Shell-aware matching.** The closing `)` is found the way a shell would: quotes, backslashes and nested parentheses inside the command are respected, so `$(echo "a)b" | tr ')' x)` is one command.
- **Not after an identifier or a dot.** `foo$(x)` and `obj.$(x)` are ordinary JavaScript calls.
- **A lone string literal is already a call.** `$("uname -m")` is passed through unchanged, so you can write the call form yourself when you build the command in JavaScript.
- **Line numbers are kept.** A multi-line command keeps its newlines inside the call, so an error on line 12 is still reported as line 12.

{{example 06-rewrite}}

Inside `$(...)` the text is literal shell: there is no JavaScript interpolation, and shell variables like `$HOME` are expanded by the remote shell, in the container (where `HOME` is `/work`).

## Quoting rules, summarized

| you write | the remote shell gets | safe with untrusted values? |
|---|---|---|
| `$(grep foo file)` | `grep foo file` | there are no values: it is literal text |
| `` $`grep ${x} file` `` | `grep 'x-quoted' file` | yes: every `${}` is single-quoted |
| `` $`printf %s ${["a b", "c"]}` `` | `printf %s 'a b' c` | yes: arrays become several quoted words |
| `` net.exec(`grep ${x} file`) `` | whatever `x` contains | **no**: use `$.quote(x)` |
| `net.exec("grep \"$P\" file", { env: { P: x } })` | `grep "$P" file`, with `P` set | yes, and `x` stays out of logs |

`$.quote` (also `net.quote`) uses POSIX single quotes: a plain word like `web-1` or `a.txt` comes out unchanged, and anything else is wrapped in `'...'` with embedded single quotes escaped as `'\''`.
