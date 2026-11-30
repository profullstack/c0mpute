---
dip: 0038
title: "crack + rea: authorized security workloads (hashcat, reverse engineering)"
status: Draft
authors:
  - riotcoder@profullstack.com
created: 2026-11-30
updated: 2026-11-30
discussion: <PR link>
implementation: <PR link, set when status=Final>
---

# DIP 0038: `crack` and `rea` — authorized security workloads

## What

Two new opt-in container workloads so a node operator can sell idle compute
to security teams, and expose both to that operator's own users as plugins
they enable per node:

- **`crack`** — distributed password-recovery / hash-auditing on GPU or CPU,
  wrapping **hashcat** (and **John the Ripper** as a CPU fallback). One job =
  one worker cracks one submitted hash list under one attack (wordlist +
  rules, or a mask) and returns the recovered `hash:plain` pairs plus a
  receipt. The *network* distributes many such jobs across many nodes through
  the ordinary auction, exactly as `render` and `video` already do; splitting
  a single keyspace across several workers (Hashtopolis-style) is deferred to
  v2 (see **Future work**).
- **`rea`** — "reverse engineer anything": wraps the MIT-licensed
  [`rea-agents`](https://github.com/morluto/rea) CLI inside a locked-down
  container. A job submits an artifact (a native binary, an APK, a .NET
  assembly, an Electron bundle, or a URL) and gets back REA's structured
  reverse-engineering report. REA's own LLM calls are pointed at the node's
  c0mpute inference, so analysis stays on-network and needs no third-party AI
  key.

Both ride the DIP 0033 container-job shape and the DIP 0032 sealed-job path,
reuse the `video`/`gameserver` plugin machinery, and borrow the `crowdgpt`
containment hardening.

## Why now

c0mpute is the network; its edge over a generic GPU rental is *useful*
workloads that already know how to do a job. Password auditing and reverse
engineering are mainstream, paid security work (pentest engagements, internal
password-strength audits, incident response, malware triage, firmware and
protocol interop, CTFs, and recovering one's own lost credentials). hashcat on
rented cloud GPUs is an established, legal product category; Hashtopolis is
its open-source reference. Wrapping it — and REA — as c0mpute workloads turns
idle fleet GPUs and the big-disk peers into security capacity that ThreatCrush
customers and others can rent, and gives node operators a security line to
resell. It fits the house niche (hardware rental, security, sales, automation).

## Acceptable use — the gate, built in, not bolted on

A distributed hash cracker is dual-use. The line this DIP holds is the same
one every reputable hashcat-in-the-cloud service and Hashtopolis deployment
holds: it is a tool for people cracking hashes they are **authorized** to
crack, never a no-questions oracle for breaking into other people's accounts.
That line is enforced structurally, not by a banner:

1. **Operator opt-in, off by default.** Neither role ever runs unless the
   operator turns it on (`c0mpute crack on` / `c0mpute rea on`, config
   `[crack] enabled` / `[rea] enabled`, both default `false`). A node operator
   decides whether their machine does this work at all, and the surface that
   lets *their* users enable it is theirs to gate.
2. **Per-job authorization assertion.** Every `crack` job must carry a signed
   `authorization` block — the buyer's DID (DIP 0032 already signs the spec),
   an `assertion` enum (`own-system` | `authorized-engagement` | `ctf` |
   `password-recovery`), and a free-text `scope` (e.g. an engagement ref). The
   worker refuses a job without it (`crack: missing authorization assertion`).
   The assertion and the submitting DID are written to the node's
   `crack/audit.jsonl`, so there is always an accountable record of who
   asserted what. This is deliberately the same posture as the REA project's
   own lawful-use disclaimer.
3. **Offline hashes only.** `crack` takes a hash list and runs hashcat/JtR
   against it offline. It has **no** online/network attack mode — no
   credential stuffing, no spraying a login, no fetching a target. The runner
   container has **no outbound network at all** (`--network none`); it cannot
   reach anything to attack even if asked.
4. **No live targets in `rea` either.** The REA container runs with
   `--network none` except for a single egress allow to the node's own
   inference endpoint; it analyzes the *submitted artifact*, it does not go
   out and pull a victim's software. A URL job fetches the page once, on the
   buyer's responsibility, through the same gated egress.
5. **Content/abuse telemetry.** Refusals and the authorization assertions flow
   to the operator's status record and (when the ThreatCrush plugin is on) its
   log, so an operator can see what their node is being asked to do.

This clears the house legal bar ("proceed only if no lawyer needed"): it is
standard security tooling with an acceptable-use gate and an audit trail, the
same shape as ThreatCrush, which is already a public product. What this DIP
does **not** build, and must never be extended to build, is license/DRM/paywall
circumvention or any online attack path.

## Job contract — `crack`

Spec (`spec_inline`, sealed per DIP 0032):

```jsonc
{
  "workload": "crack.run",
  "hash_mode": 1000,              // hashcat -m (or jtr format via "jtr_format")
  "attack": "wordlist",           // "wordlist" | "mask"
  "mask": "?a?a?a?a?a?a",         // when attack=mask
  "rules": "best64",              // optional, a named ruleset shipped in the image
  "wordlist": "rockyou",          // a named wordlist shipped/cached in the image
  "hashes_key": "<chunk key>",    // the hash list, fetched from the chunk store
  "hashes_hash": "<sha256>",
  "backend": "gpu",               // "gpu" | "cpu"
  "time_limit_secs": 3600,
  "authorization": {
    "assertion": "authorized-engagement",
    "scope": "ACME pentest 2026-Q4, SOW #1234",
    "buyer_did": "did:key:..."    // checked against the signing DID
  }
}
```

The worker fetches `hashes_key` from the chunk store (verified against
`hashes_hash`, max 64 MiB), writes `job.json` + `hashes.txt` into the job
dir, runs the container, reads `out/cracked.txt` (`hash:plain` lines) and
`out/report.json` (counts, runtime, hashcat exit status), stores the result
file and returns its hash. Candidate wordlists and rulesets are baked into or
cached by the image, named in the manifest, never arbitrary buyer-supplied
code.

## Job contract — `rea`

```jsonc
{
  "workload": "rea.analyze",
  "artifact_kind": "binary",      // binary | apk | dotnet | electron | url
  "artifact_key": "<chunk key>",  // omitted for url
  "artifact_hash": "<sha256>",
  "url": "https://...",           // when artifact_kind=url
  "task": "Summarize the auth flow and list network endpoints",
  "time_limit_secs": 1800,
  "authorization": { "assertion": "authorized-research", "scope": "...", "buyer_did": "..." }
}
```

The worker fetches the artifact (max 256 MiB), writes it into the job dir,
runs `rea-agents` in the container with `REA_LLM_BASE_URL` pointed at the
node's own inference gateway and the recovered task, reads `out/report.md`
(+ `out/report.json`) and returns it.

## Billing — the 5% house fee

Both `crack` and `rea` are ordinary **paid auction jobs**: the buyer pays the
price the auction clears at, and the worker's earnings flow through the same
`publish_receipt` → provider-earnings path as every other workload. The
**standard 5% house fee** c0mpute takes on all earnings therefore applies
automatically, with no plugin-specific billing code — the same 5% the job
market, and the `mine` plugin (DIP 0039), take. We take 5% of all earnings.

## Containment (both)

`docker run --rm --init --read-only --cap-drop ALL --security-opt
no-new-privileges --pids-limit`, a hard memory limit with no swap,
`--oom-score-adj 1000`, the node user's uid, `--network none` (rea: a single
`--add-host`/egress allow to the local inference endpoint), one writable mount
(the per-job dir as `/job`) and a read-only weights/wordlist cache. `crack`
adds `--gpus all` only when `backend=gpu` and the NVIDIA runtime is present.
No container ever runs as root, exactly as `crowdgpt`/`video`. Both wrap their
external tool at a **reviewed pin** (hashcat release tag; `rea-agents` npm
version; both checked by a unit test against the Dockerfile and a label on the
image) and never self-update.

## Readiness and advertising

A node advertises `c0mpute:role:crack` only when the role is enabled, docker
works, the runner image is present and (for `backend=gpu`) an NVIDIA GPU +
container runtime are present; `c0mpute:crack:backend:gpu` / `:cpu` tags say
which. `rea` advertises `c0mpute:role:rea` when enabled, docker works and the
image is present. Readiness is cached on a 60 s advertise loop, like video.

## Surfaces

- CLI: `c0mpute crack setup|on|off|status|run`, `c0mpute rea setup|on|off|status|analyze`.
- Manifests: `plugins/crack/module.toml`, `plugins/rea/module.toml` — listed
  on `/plugins` and `/api/plugins`, and in `apps/web/src/lib/plugins.ts`.
- MCP/API: the ordinary job path; a thin `@profullstack/c0mpute-crack` /
  `-rea` helper is a follow-up, like `@profullstack/c0mpute-captcha`.

## Future work

- **v2 keyspace splitting.** A coordinator-free split of one hashcat keyspace
  across several winning workers (`--skip`/`--limit` shards), with the buyer
  merging the `cracked.txt` streams — the genuinely "distributed John the
  Ripper" shape. Deferred because v1 already distributes *jobs* across the
  network and a single-worker job is the unit every other workload uses.
- Digest-pinning the runner images once CI has published them (v1 pulls a
  reviewed tag and falls back to a local build, like `crowdgpt`).
- `@profullstack/c0mpute-crack` / `-rea` npm + MCP wrappers.

## Status of this change

The plugin manifests, container runners (+ contract tests), CI workflows and
the web plugin entries are complete. The node-side `crack.rs` / `rea.rs`
modules follow the `video`/`crowdgpt` pattern; final auction wiring (the
offer `required_capabilities` for the new roles in `dispatch.rs` and the
runner registration in the worker bootstrap) is the remaining reviewed step
before the roles bid, and lands with a GPU node to verify a real crack job
end to end. No GPU node is currently serving (fleet GPUs down 2026-11-30), so
live verification waits on GPU capacity.
