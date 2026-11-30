# 2. The honest numbers

Before you spend a cent on hardware, look at what the network paid its operators. These figures were read from public endpoints on 2026-11-30. They will be different when you read this; the URLs are there so you can read them again.

## What operators were paid

From `infernetprotocol.com/api/v1/network/earnings` (the ledger for paid inference, which is most paid work on c0mpute):

| Measure | Value (read 2026-11-30) |
|---|---|
| Operator earnings, all time | about $20.08 across 19 nodes |
| Best single node, all time | about $15.24 |
| Median node, all time | about $0.006 |
| House fee collected, all time | about $1.09 (5.1% of $21.16 billed) |
| Paid out to operators so far | about $0.77 |
| Operator earnings, last 7 days | $0.00 |
| Jobs completed, last 24 hours | 967 (most of them unpaid or our own) |

From `c0mpute.com/api/leaderboard` the same day: about $25 paid to operators over 30 days across every paid lane, 11 nodes online, and 4 active paying accounts in 30 days.

## Who the buyers were

This is the part that matters for Part Two. Most of the paid demand on the network in November 2026 came from Profullstack's own applications running on Profullstack's own account, and most of the earnings went to Profullstack's own nodes. That is our money moving between our own pockets. It proves the plumbing works. It is not revenue, and it is not evidence that an outside buyer will pay your rented GPU.

Two earlier lessons make the same point:

- A house **subsidy** once paid nodes for free (anonymous) jobs. It paid $19.22 over 5,311 free jobs, and 98% of that went to Profullstack's own nodes. It was switched off on 2026-11-05. Free jobs now credit nothing.
- In late November every rented GPU Profullstack ran on the network was stopped for about 40 hours because the prepaid provider balance went negative. The rented boxes were not paying for themselves.

## What that means for you

- **The gap is demand, not price.** Profullstack's own analysis on 2026-11-22: a rented RTX 3090 would need to sell about $13.90 a day of inference to earn five times its rent (Chapter 14 shows how to work that out for your own box). The whole network's outside paid demand was a small fraction of that. Raising prices does not fix a shortage of buyers.
- **Owned hardware you already pay for is the low-risk way in.** Its marginal cost is power and wear. If it earns a few cents, you are a few cents ahead (minus the power, which Chapter 12 makes you count).
- **Rented hardware is a bet on demand you have not seen yet.** Part Two shows how to size that bet, how to make the software stop it for you, and when not to place it.

If you only take one rule from this book, take this one: **count only money that outside buyers paid**, and compare it to everything you spent, for every hour you rented, whether the box was busy or not.
