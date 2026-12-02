# Exit codes, stderr and errors {#ch-errors}

A shell script has one error channel, `$?`, and most scripts ignore it. moshscript has two, and they mean different things:

- **The command ran and failed.** You get a result with `ok: false` and the exit code. Nothing throws. This is the shell's model, and it is the common case.
- **The command could not be run.** No key, no balance, an invalid option, no exec host online. This throws an `Error`, because there is no exit code to give you.

## A command that fails

{{example 07-exit-codes}}

Three things to see here:

1. `ls` failed on one of its two arguments, so it printed the one it found to stdout and exited 1. `$()` returned the stdout anyway, exactly like a shell.
2. The narration line ends with `· exit 1`, so a failure is visible even if the script never checks.
3. The command's stderr was **printed to your stderr** as it came back (the `ls: /nope` line right under the narration) and is also kept on `$.last.stderr`. `$()` returns only stdout, so stderr never mixes into your data.

`$.run(cmd)` returns the whole result, which reads better when you branch on success: `if ($.run("grep -q root /etc/passwd").ok) ...`. Note that `$.run` does not echo stderr; read `r.stderr` yourself.

## Making failures fatal

If you want `set -e` behavior, write it in three lines and use it where a failure should stop everything:

{{example 07-must}}

The thrown error ended the script, moshscript printed its message, and the process exited with status 1, so a CI job or a calling shell script sees the failure. To fail with a particular code without a stack of messages, set `process.exitCode = 2` and let the script end normally.

## Timeouts

A job that runs past its timeout is killed. You get `code: 137` (128 + SIGKILL) and `timed_out: true`, and you are charged for the time it ran:

{{example 07-timeout}}

Output printed before the kill is kept (`started`). The narration says 6.8 s, not 3: that is the run time the host reported, which includes creating, starting, killing and removing the container. It is also what c0mpute bills, rounded up to whole seconds, so on a paying account this run would cost 7 seconds, $0.0017. Short timeouts do not make a job free; they make a runaway job cheap.

The timeout you set is also cut to fit the spend cap: with the default $0.01 cap a job can run at most 90 seconds no matter what `timeout` says (Chapter 9).

## Requests the network refuses

When c0mpute.com refuses a request, nothing runs, nothing is charged, and moshscript throws with the server's reason:

{{example 07-refused}}

A $0.0005 cap is below the price of the shortest possible run ($0.0011), so the API refused it. Catch these where you can do something useful (fall back to `--local`, skip a step, tell a person); otherwise let them end the script, because they usually mean the script itself is wrong.

## The full list

| situation | what you get | charged? |
|---|---|---|
| command exits 0 | result, `ok: true` | yes |
| command exits non-zero | result, `ok: false`, `code` | yes |
| command hits its timeout | result, `code: 137`, `timed_out: true` | yes |
| output larger than the limits | result, `stdout_truncated` / `stderr_truncated` | yes |
| not signed in | throws: "not signed in to c0mpute.com: run `c0mpute login`..." | no |
| invalid option (cap, image, timeout) | throws: "network exec refused (HTTP 400 bad_request): ..." | no |
| balance too low | throws: "network exec refused (HTTP 402 insufficient_balance): ... (top up: <url>)" | no |
| no exec host online | throws: "no exec host is online" (`auto` falls back to local) | no |
| no host took the job in 30 s, or the host vanished | throws: "network exec failed (nothing charged): ..." | no |
| it ran but the charge failed | throws: "network exec ran but was not paid for", output dropped | no |
| c0mpute.com unreachable | throws: "c0mpute.com did not answer: ..." (`auto` falls back) | no |

The rule behind the "charged?" column is c0mpute's: **nothing is charged if nothing ran**. Only a host's report that your container started (with any exit code, including a timeout) is billable. Chapter 13 shows several of these errors happening for real.

## Errors from the rest of the vocabulary

The same split holds everywhere in moshscript. CLI commands and `shell()` return `{ ok: false, code }` on a non-zero exit and throw only when the program could not be started. `whoami()` never throws (an unreachable server is a `status`). `requireLogin()` is the one command designed to throw when it fails, because a script that requires an account should not continue without one. `ai()` throws when the engine fails (Chapter 8 shows how to fall back).
