# The security model {#ch-security}

Running your commands on someone else's machine raises two questions: what can the command do to the machine it runs on, and what can that machine (and the people who run it) learn about your command? This chapter answers both for the c0mpute exec network as it is on 2026-12-01, and is plain about the limits.

## Who runs your commands today

Exec jobs run only on **c0mpute's own nodes**: hosts with the opt-in `exec` role whose peer ids are on c0mpute.com's `C0MPUTE_EXEC_HOSTS` list, operated by Profullstack. They are not run on arbitrary operators' machines. DIP 0040 says why: opening `exec` to any operator needs signed worker receipts and a payout split that do not exist yet. Until they do, every exec job is a house job, and the people who can see a job's contents are c0mpute's operators.

That is a deliberate, temporary trust model: you are trusting one company, the way you trust a CI provider. Treat the network accordingly. It is fine for builds, tests, data you would put in CI logs, and public pages. It is not the place for production secrets.

The `p2p` backend (Chapter 6) is different: it auctions a job to any node with the `containers` role, run by anyone. Assume a stranger can read everything a p2p job contains.

## The sandbox

Every job is one `docker create` on the host, built from an argument list (your command is the single argument after `sh -c`; it never passes through a shell on the host). The container is started with:

- `--network none` unless you asked for `network: true`, and network jobs go only to hosts with the apps egress guard (DIP 0038)
- `--cap-drop ALL` and `--security-opt no-new-privileges`
- `--read-only` root filesystem, with `tmpfs` at `/tmp` (64 MiB) and `/work` (256 MiB, the working directory and `HOME`)
- `--pids-limit 256`, `--cpus 1`, `--memory 512m` (with no extra swap)
- no volume mounts and no published ports
- a digest-pinned image from a fixed list of four

Here is a job looking at itself:

{{example 10-sandbox}}

Every line matches the list. The user is called root inside the container, but its effective capability set is empty (`CapEff` all zeros), the root filesystem refuses writes, there is no network, and the cgroup limits are 512 MiB, one CPU (100000 of every 100000 microseconds) and 256 processes.

## Nothing survives a run

Each command gets a new container, which is removed when it ends:

{{example 10-fresh}}

So there is no state to leak from one of your jobs to the next, or from another user's job to yours. The flip side: anything you need across steps must travel in the command, stdin or env, and come back in the output.

## Keeping secrets out of the command

The command text is the most visible part of a job. moshscript prints it in the `⚡` narration line, your terminal and CI keep that output, and the host and c0mpute.com see it. `env` values travel in the same request but are not printed by moshscript:

Compare the two lines of Chapter 5's `stdin` and `env` example: the narration printed `$(echo "token is ${#API_TOKEN} chars, region $REGION")`, with the variable's name, never its value, because the value travelled as `env` and only the shell on the node expanded it. Had the script pasted the value into the command, the value would be in the narration line, in your terminal's scrollback and in any CI log. Use `env` for anything sensitive, and remember that "not printed" is not "not seen": the host operator can still read a job's environment. For real production credentials, run that step with `{ backend: "local" }` or on your own machine over `sshExec`.

## What moshscript does on your machine

- The c0mpute key is read from `C0MPUTE_CHAT_KEY` or a `0600` file in your home directory and sent only to c0mpute.com (or `C0MPUTE_CHAT_URL` if you set it).
- Network commands are never run by a shell on your machine: the command is a JSON string in an HTTPS request.
- `$.quote` and `` $`...` `` make it hard to turn data into commands by accident (Chapter 6). A plain template string in `net.exec` is the one way to get it wrong.
- `shell()`, `--local` and `{ backend: "local" }` run on your machine with your permissions. They are not sandboxed at all.
- A `.mosh` file is a program with your full user permissions, like any shell script. Read scripts before running them, and run them with `--dry-run` first.

## What the sandbox does not protect against

- **The host operator.** They can read the command, stdin, env and output of jobs on their machine. Today that is c0mpute.
- **What you send to the internet.** With `network: true` a job can send anything it can read (its own stdin and env) to any public address.
- **Model providers.** `ai()` prompts go to whichever model serves them (Chapter 8).
- **Your own script.** The sandbox protects your machine from the command, not the command's results from your script: if you `shell()` something a network job printed, you have run untrusted output locally.

## A checklist

1. Run unfamiliar scripts with `--dry-run` first.
2. Put values into commands with `` $`...` `` or `$.quote`, never a plain template string.
3. Pass secrets in `env`, keep production secrets local.
4. Leave `network` off unless the job must fetch something.
5. Keep caps low (`maxUsd`) so a mistake in a loop costs cents.
6. Treat job output as untrusted input to the rest of your script.
