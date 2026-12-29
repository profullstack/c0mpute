# CI on c0mpute: build and test jobs without GitHub Actions

`c0mpute ci` runs a repository's build and test jobs on builders on the
network: your own machines, or ones you trust. Jobs are declared in the
`[ci]` table of `c0mpute.toml`. Each job is one
[container job](container-jobs.md) (`container.run`, DIP 0033) with the
commit's tree copied in, so there is no runner service to install and no
minutes to buy: a builder is any node with docker and the `containers` role.

Three ways to trigger it:

| Trigger | What runs it | Where results show |
|---|---|---|
| `c0mpute ci run` | you, a script, a git hook, cron | the terminal, exit code, optional GitHub commit statuses |
| `git push` to [c0mpute git hosting](git-hosting.md) | the push itself | the push output; a failed run blocks the deploy |
| `c0mpute ci watch owner/repo` | a small daemon polling GitHub | commit statuses on the commit and its pull request |

## Quick start

```sh
# once: tell this machine where to send jobs (see container-jobs.md)
c0mpute containers id                              # give this id to the builder
c0mpute containers add-builder /ip4/<ip>/tcp/46347/p2p/<builder peer id>

cd my-repo
c0mpute ci init          # writes a starter [ci] guessed from the project
c0mpute ci list          # the jobs, in run order
c0mpute ci run           # run them; exits 1 when a job fails
```

On the builder: `c0mpute containers allow <your build id>`, the `containers`
role in `config.toml`, and a restart. [container-jobs.md](container-jobs.md)
has the details, the limits and the safety settings.

## The `[ci]` table

```toml
# c0mpute.toml at the repo root
[ci]
image = "node:22"                 # default image for every job
env = { NODE_ENV = "test" }
timeout_secs = 1800

[ci.jobs.lint]
run = "npm run lint"

[ci.jobs.test]
run = ["npm ci", "npm test"]      # steps; the first failure stops the job
needs = ["lint"]                  # runs after lint passes
outputs = ["coverage"]            # brought back with --artifacts

[ci.jobs.image]
dockerfile = "Dockerfile"         # no `run`: the job passes when it builds
needs = ["test"]

[ci.jobs.e2e]
dockerfile = "docker/e2e.Dockerfile"   # build it, then run in the result
run = "./scripts/e2e.sh"
memory_mb = 8192
cpus = 4
```

`[ci]` keys (defaults for every job): `image`, `env`, `timeout_secs`, `cpus`,
`memory_mb`, `disk_mb`, `network`.

`[ci.jobs.<name>]` keys:

| key | meaning |
|---|---|
| `run` | a command, or a list of steps, run with `sh -c` and `set -e` |
| `image` | the image to run in, instead of `[ci] image` |
| `dockerfile` | build this Dockerfile from the repository and run in the result; with no `run`, only build it |
| `target`, `build_args` | for `dockerfile` |
| `needs` | jobs that must pass first; a job whose need failed is skipped |
| `env` | added to `[ci] env` |
| `outputs` | paths to bring back (relative to the workdir, or absolute) |
| `workdir` | where the tree is copied and the steps run (default `/work`) |
| `checkout` | `false`: do not copy the tree in (default `true`) |
| `timeout_secs`, `cpus`, `memory_mb`, `disk_mb`, `network` | limits for this job |

A job needs `run` or `dockerfile`. Unknown keys are an error, so a typo does
not silently change what runs.

Every job gets `CI=true`, `C0MPUTE_CI=true`, `C0MPUTE_CI_JOB=<name>`, and
`C0MPUTE_SHA` / `C0MPUTE_REF` when they are known.

**Images.** A digest-pinned image (`node@sha256:...`) runs as given. A tag
(`node:22`) is resolved on the builder: the job builds a one-line
`FROM node:22` there and runs in that. Pin the digest when the exact image
matters.

**What a job sees.** The tree of the commit under test, at the workdir.
`.git` is not included. Jobs do not share files with each other; a job that
needs another job's result builds it again or uses a Dockerfile both share
(BuildKit's cache on the builder keeps that cheap).

**Secrets.** There is no secret store. `-e KEY=VALUE` on `ci run` and
`ci watch` adds a variable to every job, and the builder can read it: pass
secrets only to builders you own. A `[ci]` table cannot read the runner's
environment, so a commit cannot pull your tokens into a job.

## `c0mpute ci run`

```sh
c0mpute ci run                          # every job
c0mpute ci run --job test               # test and what it needs
c0mpute ci run --ref v1.2.0             # exactly that commit
c0mpute ci run --artifacts out          # outputs land in out/<job>/
c0mpute ci run --parallel 2             # two jobs at once
c0mpute ci run --json                   # results on stdout
```

In a git repository it tests HEAD plus your uncommitted changes to tracked
files (untracked files are not sent; `git add` them first). `--ref` tests one
commit exactly, with that commit's own `c0mpute.toml`. Outside git it packs
the directory with its `.dockerignore` applied.

`--parallel` is how many jobs run at once. A builder serves one job at a time
by default (`[containers] max_jobs`), so keep `--parallel` within the job
slots your builders have between them.

Builders come from `--peer`, `[containers] builders` or `C0MPUTE_BUILDERS`.
`--any-worker` accepts any builder on the network: it sees your source and
controls the result, so use it only for throwaway work.

## On push to c0mpute git hosting

When a push moves the default branch of a
[c0mpute-hosted repo](git-hosting.md) and that commit has a `[ci]` table, the
push runs the jobs before it returns:

```
$ git push origin main
c0mpute: c0mpute://<owner>/api is now version 12 ...
c0mpute: ci for 1a2b3c4d5e6f: 2 job(s) on 1 builder(s)
c0mpute: ci test passed in 41s on 12D3Koo...
c0mpute: ci image passed in 95s on 12D3Koo...
c0mpute: ci passed
c0mpute: deploying app api from 1a2b3c4d5e6f
```

If the commit also has an `[app]` table, the app deploys only when CI passed.
A failed run does not undo the push: the repo is stored either way. Turn it
off for one repo with `git config c0mpute.ci false`.

## For repos on GitHub: checks without Actions

`--github-status` reports each job as a commit status named `c0mpute/<job>`,
which is what a pull request shows as its checks and what branch protection
can require:

```sh
c0mpute ci run --ref HEAD --github-status
```

It needs a token that may write commit statuses (`GH_TOKEN`, `GITHUB_TOKEN`,
or a signed-in `gh`) and a clean tree or `--ref`.

`c0mpute ci watch` does that for every new commit, from any machine that can
reach GitHub and your builders. Nothing has to be reachable from the
internet: it polls.

```sh
c0mpute ci watch acme/api acme/web            # default branch + open PRs
c0mpute ci watch acme/api --branch release    # one more branch
c0mpute ci watch acme/api --once              # one pass, for cron
```

As a user service:

```ini
# ~/.config/systemd/user/c0mpute-ci.service
[Unit]
Description=c0mpute ci watch

[Service]
Environment=GH_TOKEN=...
ExecStart=%h/.c0mpute/bin/c0mpute ci watch acme/api acme/web
Restart=always

[Install]
WantedBy=default.target
```

What it runs, and what it does not:

- The default branch, branches named with `--branch`, and open pull requests
  whose branch is in the repository itself. A pull request from a fork is
  never run: its code would execute on your builders.
- A commit is tried once. To run it again, push a new commit or run
  `c0mpute ci run --ref <sha> --github-status` in a checkout.
- A commit without a `[ci]` table is skipped quietly.
- Seen commits and a shallow cache of each repo live in `<data dir>/ci-watch`.

To move a repo off Actions: add a `[ci]` table that runs what the workflow
ran, start `ci watch` for it, require the `c0mpute/<job>` checks in branch
protection, then delete or disable the workflow.

## From an agent: MCP

`c0mpute apps mcp` has `ci_run` (dir, jobs, ref, parallel, peers): it returns
`passed` and every job's status, exit code and log tail.

## Not yet

- **Artifacts between jobs.** `outputs` come back to the machine that ran
  `ci run`; they are not handed to later jobs.
- **Pushes to other branches and tags** of a c0mpute-hosted repo do not
  trigger CI; `c0mpute ci run --ref <rev>` does it by hand.
- **Matrix builds, services (a database beside the job), caches between
  runs** beyond the builder's BuildKit cache. A job that needs a database
  starts it in its own steps.
- **Reading `.github/workflows`.** Jobs are declared in `c0mpute.toml`.
- **A web view of runs.** Results are the terminal, `--json`, and GitHub
  commit statuses.

## This repository's own jobs, and releasing without GitHub Actions

c0mpute's `c0mpute.toml` declares four jobs, all built from
`ci/release.Dockerfile`:

| job | what it is |
|---|---|
| `test` | the workspace build and `cargo test` on the toolchain `.mise.toml` pins (rust.yml's `build + test`); a failed test gets one retry by name (`ci/test.sh`) |
| `release-linux-x86_64` | the static (musl) binary, as release.yml builds it |
| `release-linux-aarch64` | the same for arm64, cross-compiled with zig as the C compiler and linker, then started once under qemu-user |
| `release-windows-x86_64` | `c0mpute.exe` (msvc), cross-compiled with cargo-xwin, then started once under wine |

Each release job checks that the binary reports the version in `Cargo.toml`,
packs the archive the installer expects and writes its `.sha256`; they come
back with `--artifacts`. The cargo registry and target directories are
BuildKit cache mounts on the builder, so a second run compiles only what
changed. Day to day, `c0mpute ci run --job test` is the one to run: with no
`--job` every job runs, release builds included.

A release is five binaries, and the two macOS ones can only be built on a
Mac. `scripts/release-on-c0mpute.sh` does the rest of what release.yml does:

```sh
git tag v1.2.3 <commit on master> && git push origin v1.2.3
scripts/release-on-c0mpute.sh build v1.2.3 dist     # the three ci jobs + the plugin and TUI archives
# on a Mac, at the tag: build and pack c0mpute-darwin-{aarch64,x86_64}.tar.gz (the script's header has the commands), copy them into dist/
MINISIGN_SECRET_KEY_FILE=... MINISIGN_PASSWORD=... \
  scripts/release-on-c0mpute.sh publish v1.2.3 dist # check, sign, upload, publish as Latest
```

`publish` refuses an incomplete release, signs every archive with the
release key, verifies each signature against the `minisign.pub` committed at
the tag (the key every node has compiled in), uploads to a draft and only
then publishes, the same order as release.yml. The desktop app is not built
by this path.

