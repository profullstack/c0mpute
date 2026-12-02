# 16. Prepaid balances and growing only from profit

## The prepaid trap

Crypto-funded rental accounts are prepaid. There is no card on file to catch an overrun. When the credit hits zero, the provider stops every box you have, often with your models half-downloaded and your node's reputation taking the hit for every job it dropped. A negative balance also blocks new rentals until you top up.

This happens to careful people. In late November 2026, every rented GPU Profullstack ran on c0mpute stopped for about 40 hours because the prepaid balance went negative.

## The billing guard

Autoscale's `[billing]` section reads your Vast credit on every pass and **holds every new rental** (pool scale-outs and replacements) while credit is low:

```toml
[billing]
api_key_file = "~/.config/c0mpute/vast.key"
floor_usd = 2              # never rent at or under this credit
min_runway_hours = 24      # never rent while credit covers fewer hours at the current burn
topup_usd = 25             # minimum top-up the alert asks for
alert_every_hours = 6
low_balance_cmd = "~/bin/vast-topup-alert.sh"
```

Burn counts every running node at its rate, every stopped Vast node at its disk rate, and every pool box. While renting is held, your `low_balance_cmd` runs every few hours with the credit, burn, runway and a suggested top-up in environment variables (`C0MPUTE_AUTOSCALE_CREDIT_USD`, `_BURN_USD_H`, `_RUNWAY_H`, `_TOPUP_USD`, `_TOPUP_URL`, `_REASON`). Point it at whatever reaches you: email, a text, a chat message. Starting and stopping boxes you already rent is never held.

**Check the provider balance first** whenever a rented node misbehaves. It is the most common cause and the easiest to miss.

## Growth from profit, never from principal

The healthiest way to grow a rented fleet is to let it pay for itself first. Pools support this directly with `reinvest_share`:

```toml
[[pool]]
name = "9b-growth"
models = ["eriktonon/qwen3.8-uncensored:9b"]
api_key_file = "~/.config/c0mpute/vast.key"
reinvest_share = 0.8          # spend 80% of real surplus on more boxes
max_usd_per_day = 0           # seed: nothing until there is profit
max_nodes = 1
max_nodes_ceiling = 8
max_usd_per_day_ceiling = 50
```

Every hour the pool reads your trailing 7-day **earnings from other buyers** and your fixed GPU spend from your c0mpute.com account. Its daily budget becomes:

```
budget_day = max_usd_per_day + reinvest_share x (earned_7d - fixed_spend_7d) / 7
```

and its node cap follows, never over the ceilings. With a seed of 0, the pool rents nothing until real surplus exists, and a week of pool spend never exceeds `7 x seed + share x surplus`, so the fleet always keeps `(1 - share)` of what it made.

This is how Profullstack runs its own growth loop: seed $0, share 0.8, ceilings 8 nodes and $50 a day. In late November 2026 that loop had rented nothing, because there was no surplus from outside buyers to spend. That is the guard working, not failing.

## A growth rule you can say out loud

> Rent GPU number N+1 only when the trailing 7 days of paid GPU revenue from outside buyers is at least 5 times the rent of every GPU you already rent.

Five times sounds strict. It is meant to be. One profitable GPU should be able to pay its own rent and the rent of four more; until it can, the fifth GPU is a bet, not a business.

## Why 2x pricing and a 5x growth rule fit together

They answer different questions. **2x** is what you charge for a unit of work, so each paid job leaves margin. **5x** is how much paid work must already be flowing before you take on more fixed cost. Price at about 2x from day one; rent more only when the 5x test passes.
