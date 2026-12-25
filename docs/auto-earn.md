# Auto Earn

Auto Earn is c0mpute's two-sided compute broker. It can rent capacity from outside
marketplaces for c0mpute buyers, sell an operator's idle hardware on outside
marketplaces, and resell between marketplaces, all inside spending caps the operator
sets once. After setup it asks nothing: an operator can leave for a month and come
back to a record of every decision.

**Status (2026-12-22): shadow mode only.** The engine, the budget ledger, the route
assessments, the trade lifecycle and the simulator are built and tested. The seven
adapters are written against the providers' documentation; none has been run against a
live account. No route is qualified, so nothing is listed and nothing is bought. See
[What is not connected yet](#what-is-not-connected-yet).

Design record: [DIP 0060](../dips/0060-auto-earn.md). Per-market setup and the
capability matrix: [auto-earn-providers.md](auto-earn-providers.md). Site API:
[auto-earn-api.md](auto-earn-api.md).

## The four directions

| Mode | Supplier to buyer | Switch |
|---|---|---|
| Import | external marketplace to c0mpute buyer | `[auto_earn.broker] enable_import` |
| Export | c0mpute operator to external marketplace | `enable_export` |
| Cross-market | external marketplace A to external marketplace B | `enable_cross_market` |
| Native | c0mpute operator to c0mpute buyer | not a switch: the existing path, never brokered |

Each direction is switched, approved, reported and qualified on its own. Turning one
off drains its commitments and leaves the others running. A route is written
`supplier->buyer` (`vast->c0mpute`, `c0mpute->vast`, `akash->livepeer`); approving a
route never approves its reverse.

## Commands

```sh
c0mpute markets list --json            # the seven markets and what each adapter can do
c0mpute markets doctor --all           # what is installed, enrolled, eligible; config problems
c0mpute markets setup --all            # one-time setup by explicit flags (see below)
c0mpute markets routes --json          # all 56 routes: status, reasons, evidence, mode
c0mpute markets budget status --json   # remaining, reserved, posted, next reset, commitments
c0mpute markets budget set --daily 25 --weekly 100 --monthly 300 --timezone America/Los_Angeles --dry-run
c0mpute markets simulate --hours 840   # reproducible replay; contacts no provider
c0mpute worker start --auto-earn       # alias: c0mpute node start --auto-earn
c0mpute markets status --json          # mode, readiness per direction, alerts, last decisions
c0mpute markets explain --resource gpu:0
c0mpute markets earnings --period 30d  # also --json, --csv
c0mpute markets pause vast --drain
c0mpute markets resume vast
c0mpute markets disable --all --drain
```

`c0mpute node start` did not exist before: the daemon is `c0mpute worker start`, and
`node start` is accepted as an alias for it. `--auto-earn` turns Auto Earn on for that
run; `[auto_earn] enabled = true` (written by `markets setup --enable`) keeps it on
across reboots. A running worker re-reads the config on every pass, so `pause`,
`resume`, `disable` and `budget set` take effect within one refresh interval.

### Setup

Setup is non-interactive. It saves exactly what its flags name and never posts an
offer.

```sh
c0mpute markets setup \
  --enable --enable-export \
  --approve 'c0mpute->vast' \
  --resource gpu:0=vast \
  --external-id gpu:0=vast:41523 \
  --credential vast-host=file:~/.config/c0mpute/vast-host.key \
  --power-usd-per-kwh 0.31 --idle-watts 60 --load-watts 320 \
  --wear-usd-per-hour 0.01 --bandwidth-usd-per-gb 0
```

* `--all` approves every route that is not blocked, in the directions enabled on the
  same command line.
* A blocked route cannot be approved; setup says which evidence blocks it.
* Credentials are references (`file:` or `env:`), never the secret.
* `--ack <market>` records the operator's acknowledgement that a market is a
  permissionless protocol with no governing terms (Livepeer, Akash, Golem).
* `--dry-run` shows what would be saved.

## Config

```toml
[auto_earn]
enabled = false
markets = ["livepeer", "vast", "akash", "golem", "render", "storj", "salad"]
refresh_seconds = 60
max_quote_age_seconds = 180
min_net_margin_bps = 1500
switch_gain_bps = 1000
min_dwell_seconds = 900
native_wins_ties = true
max_locked_collateral_usd = "0.00"
max_external_lease_hours = 24

[auto_earn.broker]
mode = "shadow"
approved_routes = []
enable_import = false
enable_export = false
enable_cross_market = false
require_backed_demand = true
allow_speculative_rentals = false
allow_automatic_renewal = false

[auto_earn.budget]
currency = "USD"
timezone = "America/Los_Angeles"
week_starts = "monday"
daily = "0.00"
# weekly = "0.00"
# monthly = "0.00"
carry_forward = false
reinvest_revenue = false
authority = "account"

[auto_earn.costs]
# Required before any resource is eligible. Free power is never assumed:
# an operator with free power writes power_usd_per_kwh = "0".
# power_usd_per_kwh = "0.31"
# idle_watts = 60
# load_watts = 320
# wear_usd_per_hour = "0.01"
# bandwidth_usd_per_gb = "0"
# rental_usd_per_hour = "0.20"      # if this machine is itself rented
# rental_includes_power = true      # then electricity is not charged twice

# [[auto_earn.costs.tariff]]        # a tariff schedule, local hours
# from_hour = 16
# to_hour = 21
# usd_per_kwh = "0.55"

[auto_earn.storage]
enabled = false                     # durable storage is a separate long-term opt-in
allow_graceful_exit = false

# [[auto_earn.resources]]           # consent per machine and market
# id = "gpu:0"
# markets = ["vast", "livepeer"]
# min_payout_usd_per_hour = "0.20"

# [auto_earn.credentials]           # references, never secrets
# vast-host = "file:~/.config/c0mpute/vast-host.key"
```

An existing install has no `[auto_earn]` section and loads as all defaults: off, shadow,
no approved route, no direction on, no budget. These are product defaults, not observed
prices.

`allow_speculative_rentals`, `allow_automatic_renewal`, `carry_forward` and
`reinvest_revenue` exist so their meaning is on record. Setting any of them to `true` is
reported by `markets doctor`; the two budget options disable purchases outright. Every
rental needs backed demand and every extension is a new trade decision.

## The budget

* Choose daily, weekly, monthly, or any combination. An omitted period adds no limit.
  `"0"` forbids new spend. No limit at all, a malformed amount, an unknown time zone or
  an unknown cash balance disables purchases.
* Periods are local calendar days, weeks and months in the configured IANA zone (a day is
  23 or 25 hours when the clocks change). A restart, a clock rollback or a policy edit
  never resets a period: usage is derived from when each charge was allocated.
* One ledger serves every node, market, retry and concurrent bid on a funding account.
  For each period it touches, an order must fit `cap - posted - reserved`, or it is
  refused whole.
* The worst enforceable cost is reserved before any binding call: billing increments
  rounded up, setup, storage for the whole term, bounded egress. Prepaid amounts are
  booked at commitment, metered ones in their service windows.
* A hold survives a timeout. It is released only on evidence: the provider confirmed
  nothing was created, the order was cancelled with no late award, or the final bill is
  in. A late invoice is posted in the trade's original period.
* Nothing raises authority except the operator: not earnings, not refunds, not a reset.
  The optimizer may lower its own limits and never raise them.
* Refundable collateral (an Akash bid deposit) is capped apart by
  `max_locked_collateral_usd`.
* A route must have a provider-enforced maximum liability (an escrow deposit, a
  dedicated prepaid wallet). A local shutdown timer does not count; pay-as-you-go with no
  cap is rejected.

**Authority.** `authority = "account"` (the default) means the caps are enforced by
c0mpute.com for the whole account (`/api/v1/auto-earn/budget/*`,
`/dashboard/auto-earn`). Each node holds a lease on its own scope; a partitioned or
superseded daemon is refused new obligations. `authority = "local"` keeps the ledger in
the node's data directory and is only for a funding account no other spender can draw
on. The node's client for the account authority is not shipped yet, so today a node on
the account authority buys nothing.

## Routes

`c0mpute markets routes` lists all 56 directed routes (7 imports, 7 exports, 42 external
pairs) with the product traded, the permission basis, the evidence read on
2026-12-22 with its URL, what is still missing, and the mode the route would run in.

| Status | Meaning |
|---|---|
| blocked | The provider's terms, product or control surface rule it out. It cannot be approved. |
| candidate (unverified) | Nothing documented forbids it and both lifecycles have a supported control surface. |
| qualified | Canary evidence is on record. Nothing in the repository is qualified. |

As assessed on 2026-12-22:

* **Export candidates:** `c0mpute->livepeer`, `c0mpute->golem`, `c0mpute->vast`,
  `c0mpute->akash`, `c0mpute->storj`. Blocked: `c0mpute->render` (waitlist, no operator
  API, no third-party compute), `c0mpute->salad` (GUI only, balance has no cash value,
  terms forbid commercial use).
* **Import candidates:** `akash->c0mpute` (self-custody wallet on chain, escrow deposit
  as the hard cap), `livepeer->c0mpute` (self-run signer, TicketBroker deposit as the
  cap). Blocked: `vast->c0mpute` (terms limit use to internal business purposes, forbid
  service-bureau use and require a written agreement for automation), `salad->c0mpute`
  (reselling raw SaladCloud compute is prohibited; no hard cap), `storj->c0mpute`
  (billed in arrears with no cap; resale needs a partner agreement; object storage is
  not host disk), `render->c0mpute` (API access by whitelist; terms unread),
  `golem->c0mpute` (a clause on redistributing received resources is unverified;
  allocations are not an enforced cap).
* **Cross-market candidate:** `akash->livepeer` only. Every other pair is blocked, mostly
  because the destination requires hardware the supplier owns, or the source's terms
  forbid resale.

The existing Vast reseller in `apps/web/src/lib/gpu-cloud` (house account, rentals sold
on c0mpute.com) is not part of Auto Earn and predates this assessment. Vast's terms of
2026-09-01 as read here do not permit it without a written agreement; that is a
business decision for Anthony, flagged in the implementation report.

### Going live: the canary

A route runs live only when all of these hold: Auto Earn is enabled, its direction is
on, the route is approved, the market is not paused, the operator set
`[auto_earn.broker] mode = "live"`, and a qualification record for that route is in
`<data dir>/auto-earn/qualifications.json`. The record is written by the operator after
a separately authorized canary on one machine: at least 72 hours unattended and a
complete payout cycle, with the external order references, the reconciled receipt and
payout, correct fee handling, positive incremental net and verified release. A record
that lacks any of these is ignored. Nothing writes this file automatically, and no
credentials or money are needed for CI.

**The canary run itself.** An export listed in `[auto_earn.broker] canary_routes` runs
live without that record, so the evidence can come to exist. It still needs
`mode = "live"`, the route approved, its direction on and any caveat acknowledged. Only
exports qualify: a canary never buys. Every market no writable route touches keeps the
write guard.

For Golem on a Linux host with `golemsp` running:

```toml
[auto_earn.broker]
mode = "live"
approved_routes = ["c0mpute->golem"]
canary_routes = ["c0mpute->golem"]
enable_export = true

[auto_earn.budget]
authority = "local"        # no caps: nothing can be bought

[[auto_earn.resources]]
id = "cpu"
markets = ["golem"]

[auto_earn.credentials]
golem_app_key = "file:~/.config/c0mpute/golem-app.key"
```

Golem publishes no comparable prices, so the ask is cost plus the margin floor.

## How it decides

For each resource the engine compares every feasible use: each approved export venue,
native work, and staying idle.

* Expected receipts are win probability times billable utilization times price. A listed
  ask is not a sale; points, projected earnings and token rewards are not cash.
* Costs: external commission, the c0mpute fee once, electricity at the peak tariff of the
  binding term, wear, rental allocation, transition cost.
* `margin = operator net / gross`. For one percentage fee `f`, cost `C` and target `m` the
  gross floor is `C / (1 - f - m)`, rounded up to the tick. Example: 0.40 gross, 10% fee,
  0.28 cost is 0.08 net and a 20% margin; at a 15% target the floor is 0.38. If costs
  rise to 0.34 the floor becomes 0.46: the offer is repriced or withdrawn on the next
  pass. A fixed contract continues.
* Configurable prices take the eligible tick with the highest expected net; fixed rewards
  only control admission. It never bids below the floor to win volume.
* Native wins ties. A switch needs more than `switch_gain_bps` improvement after
  transition costs, on two fresh samples, after `min_dwell_seconds`. Withdrawing an
  unsafe uncommitted offer skips the dwell. Binding work is never interrupted.
* Every decision is recorded with its inputs and every rejected alternative with a reason
  code: `c0mpute markets explain --resource gpu:0`.

## Lifecycles

**Export.** Reserve the resource (compare-and-swap, fenced), record the intent, publish,
read back, mark offered. An award found on the provider commits the resource; when the
work ends the resource is released, health-checked, returned to the free pool and
re-decided. Exports never buy anything, so they keep running with the purchase cap
exhausted.

**A native job arrives while an export offer is open.** The offer is withdrawn. The job
is assigned only after the withdrawal is confirmed and no late award exists. A binding
award keeps its resource; the native job is told to go elsewhere.

**Import and cross-market.** Match backed demand to a supplier quote; hold the worst case
in the budget; one pass later recheck the buyer's hold and a fresh quote (a rise is never
passed to the buyer: rematch inside the original price and the amount held, or release
and report no fill); rent with a hard end and a cap; on a lost answer reconcile by
operation id and never rent twice; attest; bind exclusively to the purchasing job; on
delivery charge the buyer once, tear down, post the final bill, book the receipt. If any
leg fails the rest is cancelled, stranded capacity is terminated, and what it cost is on
the books. An orphan sweeper terminates rentals labeled as this node's that no open trade
owns; anything else on the account is reported and left alone.

## Safety and recovery

* Shadow mode wraps every transport in a guard that refuses writes. "Zero external
  writes" is enforced at the door.
* Adapters run a fixed set of provider programs as argument vectors, never through a
  shell. Nothing read from a market becomes a program or a flag.
* On start, provider truth is read before anything is scheduled. A resource whose state
  is unknown is quarantined. Stale FX, clock drift, a failing provider or a depleted
  budget stop new commitments.
* Failures back off with jitter and honor a provider's retry header. One alert per
  blocker. A market resumes after two healthy reconciliations; one broken adapter never
  pauses another.
* A demand for renewed consent or identity verification suspends new work on that market
  only, is reported once, rechecked every pass and cleared automatically. It is never
  bypassed.
* `c0mpute markets disable --all --drain` withdraws new offers, starts no trades, lets
  commitments and storage service run to their end and keeps accounting.
  `c0mpute markets status` lists what still binds and its earliest release. Uninstalling
  deletes nothing held for others.
* Storj: occupied disk is never rotated into other work, pause and disable keep the node
  serving, and a graceful exit runs only under an explicit operator policy.

## Earnings and fees

Receipts are kept per market, route, node and resource, with keys that survive restarts
and repeated delivery. Estimates, accrued, held, claimable, confirmed, reversed and paid
are separate; only confirmed and paid count as realized. Corrections and reversals are
compensating entries. Every entry balances to the micro-dollar.

* **Imports and cross-market:** the buyer pays c0mpute through the existing checkout, so
  the existing 5% fee is taken once on the sale.
* **Exports:** the venue pays the operator's own account directly. No authorized path
  collects a c0mpute fee from that, so none is booked (`export_fee_bps = 0`), no payable
  is created, and the platform earns nothing on exports today. Collecting a fee on
  exports needs a path through the operator's c0mpute balance, which does not exist yet.

`c0mpute markets earnings` and `/dashboard/auto-earn` show realized net, platform fees,
unpaid balances and estimates by direction, market and node, as JSON or CSV, and the
difference against a native-only replay where one is known.

## What is not connected yet

Each of these is a missing capability, not a setting:

1. **No route is qualified.** No adapter has been run against a live account. The
   fixtures are derived from documentation, not recorded.
2. **The node's client for the account budget authority.** The site's API exists and is
   tested; the node does not call it yet. `authority = "account"` therefore buys nothing.
3. **Buyer checkout into the import path.** The broker takes backed demand through a
   small interface (hold valid, charge once, release). c0mpute.com's checkout and
   Infernet charges are not wired to it, so no import trade can start on a node.
4. **Conditional external offers in c0mpute search.** The offer book (`c0mpute-market`,
   DIP-0024) admits provider-signed offers for one job. Showing expiring external quotes
   to buyers needs a new envelope kind.
5. **FX for AKT and ETH in their adapters.** The node reads GLM, AKT and ETH rates from
   Coinbase and CoinGecko and uses a rate only when both agree within 3%; so far only the
   Golem adapter takes it. Without a fresh rate a token-priced operation is refused.
6. **Native capacity reservation for live exports.** A live export must take the node's
   resource budget (`c0mpute-core::budget`) so native bids stop for that capacity, and
   the engine needs the node's real native rate and utilization. Shadow mode needs
   neither.
7. **Cash balance of the funding account.** Unknown, so every purchase is refused by
   design until a source for it exists.

## Rollback

```sh
c0mpute markets disable --all --drain     # stop; commitments drain; nothing is deleted
```

or set `[auto_earn] enabled = false`. To remove it entirely, delete the `[auto_earn]`
section; the node behaves exactly as before. State lives in `<data dir>/auto-earn/`
(`state.json`, `budget.json`); the site tables are all prefixed `ae_`.

## Testing

```sh
cargo test -p c0mpute-auto-earn                       # engine, ledger, adapters, acceptance
cargo test -p c0mpute-auto-earn --test release_gates  # PRD 8.2: import, export, both, native, shadow
cargo test -p c0mpute-auto-earn --test unattended     # PRD 8.1, 8.3: faults, 56 routes, 840 hours
bun test apps/web/src/lib/auto-earn                   # the account authority, API, receipts
c0mpute markets simulate --hours 840 --daily 25 --weekly 100 --monthly 300 --live
```

The simulation's amounts are test data and authorize nothing.
