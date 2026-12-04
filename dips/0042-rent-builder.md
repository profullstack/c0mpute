---
dip: 0042
title: "rent-a-builder: an AI developer that builds and ships a web app, billed at 2x cost"
status: Accepted
authors:
  - riotcoder@profullstack.com
created: 2026-11-30
updated: 2026-11-30
---

# DIP 0042: rent-a-builder

## What

A renter describes an app (or sends a selection from profullstack.com/stack/build) and sets a spend cap. The
builder plans the app as files, writes each file with models on the c0mpute network, checks the result in a
sandboxed container on our own exec hosts, fixes what fails, deploys the site to c0mpute hosting and reports
every step with a live URL. The source is the renter's: `c0mpute rent builder pull <id> --push` writes it out
and pushes it to their own c0mpute git repo, signed by their own key.

Surfaces: web `/rent/builder` (prefill: `?describe=&name=&surfaces=a,b&modules=x,y`), `/solutions/builder`;
API `/api/v1/builders` (+ `/<id>`, `/<id>/files`); CLI `c0mpute rent builder start|list|show|run|pull|pause|resume|cap|stop`;
MCP `rent_builder`, `list_builders`, `builder_status`, `builder_files`, `builder_control`.

## Scope of version 1

Static web apps: HTML, CSS and plain JavaScript ES modules under `public/`, optionally an installable PWA
(manifest and service worker), unit tests in `test/*.test.js` on `node:test`, a README, and a `package.json`
the builder writes itself (`"type": "module"`, `npm test` = `node --test`). No npm dependencies, no build step,
no server code. The file paths a model proposes are filtered to `public/**` (at most 5 segments), `test/*.test.js`
and `README.md`; nothing else is written. At most 12 planned files, 24 in all, 120 KB each, 900 KB together.

## A run

A builder is a row with the app's source. Each run is either the first **build** or a **change** (`run` with an
instruction). Runs are queued and claimed per row (`running_at`), at most two at once per server, every 15 s.

1. **Plan** (build): one model call returns `{title, summary, surfaces, files: [{path, purpose}]}`.
   **Pick** (change): one call names the files the request touches (and any to delete).
2. **Write**: one model call per file, in dependency order (modules, styles, pages, service worker, tests,
   README). Each call sees the plan and the files already written (tests see the modules they import in full).
3. **Check**: a static pass on c0mpute.com (public/index.html exists, every relative `src`/`href` and ES import
   resolves, JSON parses), then one house exec job (DIP 0040) in the pinned `node` image with no network:
   the source arrives on stdin, every script gets `node --check`, then `node --test` if there are tests. 120 s.
4. **Fix**: when a check fails, one call names up to 4 files to rewrite given the failures and the container
   output; they are rewritten and checked again. At most two rounds.
5. **Deploy**: when the checks pass (or the container could not run and the static pass is clean), `public/**`
   is queued as a hosting push (`/push hosting`, `lib/chat/push.ts`) under the renter's account: their own
   linked hosting node when they have one (it signs and pays), else the c0mpute cloud node (free network copies).
   The live URL appears in the builder's view when the push reports it.
6. **Report**: the steps, the check output, the deploy, and the cost lines.

Every model call goes to the c0mpute network (`C0MPUTE_BUILDER_MODELS`, default the marketer's list:
qwen3.8:27b, qwen3:4b, nemotron-3-nano:4b), billed to the renter as ordinary chat usage. No third-party AI
provider is called.

## Money

Per run, each part a named line the renter sees (`runs[].costs`):

| line | measure | rate |
|---|---|---|
| inference | prompt and completion tokens | the network's posted price for the model that answered (Infernet `GET /api/v1/pricing`); billed to the renter by the network |
| workspace | the run's wall-clock seconds | `C0MPUTE_BUILDER_HOST_USD_PER_HOUR`, default $0.02 (the c0mpute.com server that holds the workspace and drives the agent; same as rent-a-marketer's server time) |
| containers | seconds of sandboxed check containers | `C0MPUTE_BUILDER_BOX_USD_PER_HOUR`, default $0.01 (a share of the exec host: vienna is a $53/month 16-core VPS, about $0.0045 per core-hour, and a check gets 1 core and 512 MiB) |
| deploy | hosting publish | $0 today: the cloud node publishes on free network copies, a renter's own node pays its own hosts |

```
cost_usd = inference_usd + workspace_usd + containers_usd + deploy_usd
fee_usd  = 2 x cost_usd - inference_usd     (Infernet usage-charge, kind rent.builder, provider house,
                                             idempotency key bld:<builder>:run:<run>)
renter pays inference_usd + fee_usd = 2 x cost_usd
```

- The check containers are **house exec jobs**: `coinpay_sub` `house:builder:<id>`, no balance check, never
  charged by exec (`exec.run`); their time is metered here instead, so nothing is billed twice.
- Nothing billable ran (no tokens, no container time): nothing is charged.
- **Spend cap.** Before every model call and every container the run checks that what it has spent, plus the
  worst case of the next step (12k input tokens and the call's max output at the current price, ten minutes of
  workspace; or a full 120 s container), still fits under `cap_usd - spent_usd`. If not, the run stops
  (`capped`) and keeps what it wrote. A run needs `startUsd` (the worst first call) of headroom to start.
- **Balance.** A 402 from inference stops the run and pauses the builder; so does a fee the balance cannot pay.
  Creating a builder needs $0.25 on the balance.
- Our own accounts (`C0MPUTE_ADMIN_SUBS`, Infernet admins) run uncharged, as with rentals.
- A run cut off by a restart is marked failed after 50 minutes and charges nothing more.

## The repo

c0mpute git repos are signed by the owner's key, which c0mpute.com never holds, so the builder cannot push for
the renter. `c0mpute rent builder pull <id> [dir] --push` fetches `GET /api/v1/builders/<id>/files`, writes the
files (paths checked again: relative, no `..`, no hidden segments), commits, runs `c0mpute git init <site>`
(private by default) and `c0mpute git push origin HEAD:main` on the renter's machine.

## Not done

- The agent is a fixed plan, write, check, fix loop on c0mpute.com, not moshcode or another agent CLI in a
  rented box. Running moshcode inside the box needs a builder image (node, git, moshcode, an engine) on the rent
  host, network egress to c0mpute.com/v1 for inference, and a scoped inference key inside a box that runs
  model-written code. That is a new rent kind and image on vienna: a root-side change, left for a follow-up.
- No npm dependencies or builds: exec containers have no network and a 256 MiB `/work`.
- Backends (`c0mpute apps deploy`, DIP 0031) are not generated; a `c0mpute.toml` `[app]` table pushed with the
  repo would deploy one, but the builder does not write server code in v1.
- No starter ZIP upload; the stack selection (name, surfaces, modules) is the starter.

## Paid fallback (2026-11-30)

Every model call goes to the c0mpute network first. When the network fails, or no node answers within 150 s per model (180 s across the model list; `C0MPUTE_BUILDER_FIRST_TOKEN_MS`, `C0MPUTE_BUILDER_BUDGET_MS`; a node hands a file back whole at about 30 tokens a second, so the shared 20 s first-token wait could never be met and a paid model wrote every step until 2026-12-04), the call goes to OpenAI or Anthropic through `@profullstack/ai-providers` (`lib/ai/fallback.ts`; the two alternate call by call, a failing one is parked). We pay that provider, so the call becomes its own cost line, `fallback_usd` = the provider's reported tokens x the model's list price, named per call ("fallback: anthropic claude-haiku-5-5, N tokens, $X"). It sits inside `cost_usd`, so the fee (2 x cost - the network-billed tokens) charges it twice, and the spend cap counts the dearest fallback's price. A 402 from the network (the renter's balance) never falls back. With no paid key configured, c0mpute keeps its long waits.

## Cut-off files and the model list (2026-12-04)

A model that runs out of output mid-file leaves a fenced block that never closes. The builder used to keep that half file: its syntax check failed, each fix round rewrote the same oversized file into the same limit, and the app never deployed. Now a cut-off answer (an unclosed fence, `finish_reason: length`, or the output limit reached) is trimmed to its last whole line and continued, up to 3 times per file, with lines repeated at the seam dropped. The prompt also asks for files of about 250 lines at most and test files of at most 10 short tests. A run may make 60 model calls (was 40).

The default model list leads with the model the network's GPU nodes serve (`HOUSE_GPU_MODEL`), then the marketer's list. `C0MPUTE_BUILDER_MODELS` still overrides it.
