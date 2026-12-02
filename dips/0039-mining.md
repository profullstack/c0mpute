---
dip: 0039
title: "mine: pooled crypto mining on idle nodes, 5% house fee"
status: Draft
authors:
  - riotcoder@profullstack.com
created: 2026-11-30
updated: 2026-11-30
discussion: <PR link>
implementation: <PR link, set when status=Final>
---

# DIP 0039: `mine` — pooled crypto mining as a paid network feature

## What

An opt-in workload that turns a node's **idle** GPU/CPU into mining capacity.
A node runs a mining client (XMRig; Monero / RandomX on CPU, optional GPU
backend) in a sandboxed container, pointed at the **c0mpute house pool**, with
its c0mpute node identity as the pool worker. Shares are attributed to that
node, and earnings settle through the **same provider-earnings ledger and
payout rails c0mpute already uses for jobs** — minus the **5% house fee**, the
same fee the job market takes.

It is the third thing an operator can earn from: paid jobs, referrals, and —
when there is genuinely no paid work — mining on the idle silicon.

## Why

c0mpute already pays operators for jobs and keeps 5%. Nodes are not busy every
second; the gaps are pure waste. Pointing idle capacity at mining fills them
and takes the same cut, with no new billing surface — it rides the earnings
ledger that already exists (`/dashboard/nodes`, provider earnings + payout
approval, auto-send up to the configured cap). It fits the house niche
(hardware rental / idle earning) and gives the network a floor of utilization.

## The reality check (stated, not hidden)

Mining is the **lowest-value** use of a node and this DIP treats it that way:

- A **paid job almost always out-earns mining per watt**, so mining is
  strictly idle-only and is **preempted the instant any paid work arrives**
  (the `crowdgpt` idle-governor machinery, reused). Mining never competes with
  revenue work for the GPU or the uplink.
- CPU/GPU mining frequently **loses to electricity**. The operator decides the
  power is worth it; the plugin is **off by default** and shows the measured
  hashrate so they can judge. We do not pretend it is free money.
- **XMRig is the most AV-flagged binary on the internet** (because
  cryptojackers abuse it). It runs **only** in a labelled container, only when
  the operator turns it on. Our own fleet nodes run ThreatCrush and will simply
  not enable it; outside operators choose for themselves.

## The ethical line — this is not cryptojacking

The thing that separates a legitimate idle-earner from malware is **consent and
attribution**, and both are structural here:

- **Off by default**, enabled only by the node operator (`c0mpute mine on`).
- It mines on **the operator's own hardware** to the operator's own earnings
  account. There is **no** path in which a buyer points *someone else's*
  machine at mining — mining has no job-auction/buyer side at all. It is a
  local operator capability, like `crowdgpt`, not a rentable attack surface.
- It is never bundled-on, never covert, and the running container is labelled
  and visible to `c0mpute status` / `docker ps`.

A rentable "buy N hours of the network's hashpower" marketplace is explicitly
**out of scope** (see Future work) precisely because that is where the abuse
surface and the harder legal questions live.

## How the 5% fee is actually taken

The fee cannot be enforced if a node mines straight to the operator's own
external pool, so earnings flow through the house:

1. The node connects XMRig to the **house pool** (a stratum proxy c0mpute runs,
   default `[mine] pool`), authenticating as its **node identity** (the same
   identity the earnings ledger already keys on). The operator's external
   payout address is the one already on their c0mpute account; `payout_address`
   overrides it per node.
2. The house pool credits each node's accepted shares (at the pool's PPLNS/PPS
   rate) to that node's row in the **provider-earnings ledger**, applying the
   **5% house fee** exactly as the job market does. Operators see mining
   earnings beside job earnings on `/dashboard/nodes`, and payouts auto-send on
   the same schedule and cap.
3. The house pool is the only component that holds the mined coin before
   payout; the node never custodies it.

The node-side plugin (this PR) is the client + governor + status. **The house
pool/proxy and the ledger-crediting are server-side** (c0mpute.com / Infernet)
and are the integration step before earnings actually accrue — see Status.

## Config (`[mine]`, off by default)

```toml
[mine]
enabled = false
backend = "cpu"          # cpu | gpu
coin    = "monero"       # monero (RandomX, CPU) by default
pool    = "stratum+ssl://pool.c0mpute.com:443"   # the house pool
payout_address = ""      # optional; default = the account's payout address
allow_in_private = false
idle_secs = 120          # idle this long before mining starts
cpus = 0                 # 0 = half the node's CPUs
memory_gb = 0            # 0 = a third of RAM, 2..8
```

## Containment

Identical hardening to `crowdgpt`: `--rm --init --read-only --cap-drop ALL
--security-opt no-new-privileges`, a CPU quota at the lowest weight plus
`nice 19`, a hard memory limit with no swap, `--oom-score-adj 1000`, a pid
limit, the node user's uid, one writable mount (its own cache), `--gpus all`
only for the GPU backend. The container reaches only the house pool. The miner
is pinned at a reviewed version (XMRig release, carried as an image label and
checked by a unit test) and never self-updates.

## Governor (reused from `crowdgpt`)

Mine only after `idle_secs` of no bids and no running jobs and all compute
slots free; `docker stop` the instant a bid goes out or a job lands; resume
when idle again. Mining forfeits nothing of value on preemption (a dropped
share, not a paid result), so preemption is immediate.

## Surfaces

- CLI: `c0mpute mine on|off|status|setup` (`status` shows hashrate, accepted
  shares, estimated earnings and the 5% fee).
- Manifest `plugins/mine/module.toml`; marketplace category `infrastructure`.
- Earnings on `/dashboard/nodes` beside jobs (server-side).

## Future work

- **Rentable hashpower** ("buy the network's hashpower for N hours"): out of
  scope here for the abuse/legal reasons above; would need its own DIP, KYC
  thinking, and an authorization model like the `crack` plugin's.
- GPU coins beyond RandomX (e.g. Kaspa/kHeavyHash) once the house pool supports
  them.
- Digest-pinning the runner image once CI has published it.

## Status of this change

Node-side `mine.rs` (config off by default, hardened `run_argv`, the idle
governor, hashrate/share status), the `plugins/mine` manifest + XMRig container
runner (+ contract tests), the CI workflow and the CLI are in this PR. The
**house pool proxy and the ledger-crediting (the 5% fee)** are server-side and
are the remaining integration step before mining earnings accrue; until then a
node points at the house pool but no earnings are credited. No live mining has
run.
