---
dip: 0060
title: "Auto Earn: a two-sided compute broker with fleet-wide spending caps"
status: Draft
authors:
  - riotcoder
created: 2026-12-22
updated: 2026-12-22
discussion:
implementation: node/crates/c0mpute-auto-earn, node/crates/c0mpute-cli/src/markets_cli.rs, apps/web/src/lib/auto-earn
supersedes:
superseded-by:
---

## Summary

Auto Earn lets a c0mpute operator trade compute with seven outside marketplaces
(Livepeer, Vast.ai, Akash, Golem, Render Network, Storj, Salad) in three directions:
import (rent outside capacity for a c0mpute buyer), export (sell idle opted-in hardware
outside) and cross-market resale. Native trading is untouched. After one-time setup it
runs without prompts inside daily, weekly and monthly spending caps enforced by one
ledger for the whole account.

It ships off, in shadow mode, with no route qualified. Operator guide:
[docs/auto-earn.md](../docs/auto-earn.md).

## Motivation

Idle hardware earns nothing when no c0mpute buyer is present, and a c0mpute buyer finds
nothing when no local node qualifies. Both gaps can be closed by trading with markets
that already have the other side, provided three things are true at all times: no money
is spent that the operator did not authorize, no capacity is promised twice, and no
provider's terms are worked around.

## Design

**One crate, no I/O.** `c0mpute-auto-earn` depends on serde only. Time is a parameter and
every external call goes through a `Transport` trait, so the whole broker replays
deterministically and shadow mode can prove it wrote nothing (a guard on the transport
refuses writes). `c0mpute-market` keeps its meaning: it selects offers for buyers and is
not changed.

**Money is integer micro-USD**, the unit of `c0mpute-core::payments`. Fees round down,
asks round up to the venue's tick, reservations round up.

**The budget ledger** (`budget.rs`, mirrored for the account in
`apps/web/src/lib/auto-earn/budget.ts`). Usage is not a counter that resets: every hold
line and every posted charge carries the instant it was allocated at, and a period's
usage is whatever falls inside that period's local-calendar bounds. That one choice
gives the properties the contract needs: a restart, a clock rollback, a policy edit or a
time zone change cannot reset a period, and a late invoice lands in the period of the
trade it belongs to. A reservation is refused whole unless it fits every capped period
it touches. Holds are released only on evidence. Each node's daemon holds a lease on its
own scope and passes a fencing token; the ledger itself is what makes reservations from
different nodes atomic (on the site, the cap check and the commit are one SQL statement).

**Routes are data with evidence.** `venue.rs` records, for both sides of each market,
the product traded, the documented control surface, how the most we can be charged is
enforced, the blockers and the official pages they were read from on 2026-12-22.
`routes::assess` derives all 56 route assessments from those facts. From documentation
alone a route is at best a candidate; only recorded canary evidence qualifies it.
Approval is per directed route and never implies the reverse.

**Adapters** implement thirteen typed operations (probe, capabilities, inventory, quote,
plan, publish, amend, withdraw, obligations, drain, receipts, reconcile, health) for each
side. What a provider does not document is reported as unsupported with the reason and
is never simulated. Programs are run as argument vectors from a fixed allowlist.

**The decision engine** is a pure function from candidates to a decision with every
rejected alternative and a reason code. Price floor: `C / (1 - f - m)` rounded up to the
tick. Switching needs the configured gain after transition costs, two fresh samples and
the dwell time; native wins ties; binding work is never interrupted.

**Resources** move free, reserved, offered, committed, running, draining, released by
compare-and-swap with the daemon's fencing epoch, so one resource never has two owners.
Unknown state quarantines a resource until provider truth is read.

**Trades** (imports and cross-market) persist an operation id before each external
write, reconcile an unanswered write by that id instead of retrying it, bind a rented
allocation to exactly one job, charge the buyer once, and close only after the rental is
torn down and the final bill is posted.

**Fees.** One fee, the existing 5%. It is taken once on a sale the buyer pays through
c0mpute (imports, cross-market). Exports pay the operator's own outside account
directly; no authorized path collects a fee from that, so none is booked.

## Alternatives considered

* **Per-node budgets.** Rejected: N nodes would spend N times the cap.
* **Counters that reset at period boundaries.** Rejected: a reset is exactly what a
  restart, a clock change or a late invoice gets wrong.
* **Putting the broker in `c0mpute-market`.** Rejected: that crate is the buyer-side
  selection logic with deliberate non-dependencies; orchestration is a different job.
* **Driving GUI clients (Render, Salad) by automation.** Rejected: unsupported by the
  provider and, for Salad, against its terms. Those adapters observe at most.
* **Treating the absence of terms as permission.** Rejected: a permissionless protocol
  with no governing terms needs the operator's explicit acknowledgement at setup and a
  canary, and is labeled as such.

## Rollout

1. This change: everything above, off by default, shadow only.
2. Connect the node to the account budget authority, the buyer checkout to the import
   path, an FX feed, and the native capacity reservation for live exports.
3. One separately authorized canary per integration: 72 hours unattended and a full
   payout cycle. A route goes live only with that evidence on file.

## Open questions

* How to collect the c0mpute fee on operator-direct export payouts.
* A new envelope kind for conditional external offers in the offer book (DIP-0024).
* Whether the existing Vast reseller in `apps/web/src/lib/gpu-cloud` can continue under
  Vast's terms of 2026-09-01 without a written agreement.
