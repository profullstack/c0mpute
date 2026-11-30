# 12. Your all-in cost

"2x your cost" is only as good as the cost. Most people who lose money on rented hardware did not price too low; they counted too little.

## The cost sheet

For each node, per day:

| Line | Owned | Rented | Notes |
|---|---|---|---|
| Rent while running | n/a | hourly rate x hours running | The provider's posted rate, including any per-hour storage charge |
| Rent while stopped | n/a | disk rate x hours stopped | A stopped Vast instance **still bills its disk**; destroyed does not |
| Power | extra watts x hours x your rate | usually included | Measure at the wall, idle and busy |
| Bandwidth | your plan's overage, if any | provider egress pricing | Model downloads alone can be tens of GB per box |
| Setup time | | boot plus model download, billed but earning nothing | Every rented box pays for its own warm-up |
| Provider and payment fees | | crypto top-up fees, minimum top-ups | Prepaid credit you cannot withdraw is spent money |
| Payout fees | network fees on withdrawals | same | Small payouts can lose a visible share to fees |
| Hardware wear | a share of replacement cost | n/a | Optional for owned hardware, but honest |
| Your time | hours x what your time is worth | same | The line everyone leaves out |

Write it as a formula you can fill in:

```
C_day = rent_running_h x H_running
      + rent_stopped_h x H_stopped
      + power_kw x H_busy x price_kwh
      + bandwidth_day + fees_day + wear_day + time_day
```

where `H_running + H_stopped` is every hour the rental existed that day, usually 24.

## Read rents from the market, not memory

GPU rents move daily. c0mpute's `/estimates` page reads current offers from r4ck.dev (a search engine over server and GPU offers). The fallback rates in c0mpute's code were checked by hand on 2026-11-22; a few of them, as reference points only:

| Card | Hourly rent (USD) | Source, 2026-11-22 |
|---|---|---|
| RTX 3060 12 GB | 0.05 | Vast.ai lowest in-stock offer, via r4ck.dev |
| RTX 3090 24 GB | 0.11 | Vast.ai lowest in-stock offer, via r4ck.dev |
| RTX 4090 24 GB | 0.28 | Vast.ai lowest in-stock offer, via r4ck.dev |
| RTX 5090 32 GB | 1.19 | RunPod Secure Cloud rate card |
| A100 SXM 80 GB | 1.79 | RunPod Secure Cloud rate card |
| H100 SXM 80 GB | 3.99 | RunPod Secure Cloud rate card |

The lowest in-stock offer is the cheapest box at that moment, often on a less reliable host. Your real rent is whatever you actually pay for the box you keep.

## The idle tax

The single biggest cost surprise is idle time. If a box rents for `r` per hour and is busy with paid work for a fraction `u` of the day, then every paid busy hour really costs you:

```
cost per paid busy hour = r / u
```

At 10% utilisation, a $0.11/h card costs you $1.10 for every hour it actually sells. That is why autoscaling (Chapter 15) exists: it stops or destroys rented boxes when nobody needs them, so `H_running` follows demand instead of the clock.
