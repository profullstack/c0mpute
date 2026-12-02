# 13. Pricing at about 2x

## The rule

> Price your capacity at about twice your all-in cost. Then adjust up or down as demand shows you.

That is Anthony's approach (quoted at the start of Part Two; he is c0mpute's founder, see the disclosure there). It is simple on purpose:

- **2x leaves room for mistakes.** Your cost sheet will be wrong somewhere: a forgotten disk charge, a slow warm-up, a payout fee. A 2x price survives a cost estimate that is off by half.
- **2x is easy to explain and to check.** Rent-a-marketer prints its cost and its 2x fee on every run. When a buyer can see the formula, the price is trustworthy.
- **2x is a starting point, not a law.** If your node wins every auction and still has jobs waiting, raise it. If it sits idle while other nodes serving the same model are busy, lower it, but never below cost.

## Price per unit, not per box

The trap: "2x my cost" is about the **price of the work you sell**, not a promise about what the box earns. Two different numbers:

- **Unit margin**: price per million tokens (or per job) versus your cost to produce a million tokens **while busy**. Pricing at 2x sets this.
- **Box return**: what the box earns in a day versus what it costs in a day, **idle hours included**. Utilisation sets this.

A card priced at 2x its busy cost earns 2x its rent only if it is busy all day. At 25% paid utilisation, it earns half its rent and loses money. That is why Chapter 14 asks for the break-even utilisation before anything else.

## Where the price lives on c0mpute

| What you sell | Where you set the price | Unit |
|---|---|---|
| Paid inference | `infernet price set <model> --out <usd> [--in <usd>]` | USD per 1M output (and input) tokens |
| Other job bids | `c0mpute pricing set --dynamic --min <usd>` or `--fixed <usd>` | USD per job |
| Storage | `[storage] price_usd_per_gib_month` | USD per GiB-month (not paying yet) |

The operator price for inference must sit inside the network's band ($0.005 to $2 per million tokens for operator prices in November 2026). `infernet price list` shows the current band. A fixed house price (like the 9B house model's $8 per million output tokens) is set by the house, not by you; you can still choose whether your node serves that model.

## Turning 2x into a token price

For a GPU serving inference:

```
busy_cost_per_hour  = rent_h (+ power while busy, for owned hardware)
tokens_per_hour     = output tokens/s at your real concurrency x 3,600
cost_per_1M_output  = busy_cost_per_hour / tokens_per_hour x 1,000,000
target_price        = 2 x cost_per_1M_output / 0.95      (you keep 95%)
```

**Worked example (assumptions labelled).** An RTX 3090 rented at $0.11/h (r4ck.dev lowest offer, 2026-11-22). *Assume* a 9B model at 2 concurrent answers, 80 output tokens per second in total. Then:

- tokens per hour: 80 x 3,600 = 288,000
- cost per 1M output tokens while busy: 0.11 / 288,000 x 1,000,000 = **$0.38**
- 2x target, grossed up for the 5% house fee: 2 x 0.38 / 0.95 = **$0.80 per 1M output tokens**

Compare that with what the market pays. On 2026-11-30 the house 9B model was fixed at $8 per million output tokens (well above $0.80), while the dynamic default for an unpriced model was $0.12 (well below it). The arithmetic says: on this card, at that throughput, the 9B house price clears 2x easily **per token**, and the default price cannot pay the rent at any utilisation. Whether the box clears 2x **per day** depends entirely on how many of those tokens anyone buys, which is the next chapter.

## Adjusting

Watch three signals for a week before you move the price:

1. **Do you win auctions?** `c0mpute chat --debug` from another machine shows your bids against others.
2. **Are jobs waiting?** The autoscale signal (`c0mpute autoscale status`, or `c0mpute.com/api/v1/autoscale/signal`) shows offers and unserved demand per model.
3. **What is the market doing?** `infernetprotocol.com/api/v1/pricing` shows each model's utilisation and multiplier.

Move in small steps (10 to 20%), one change a week, and write down what you changed. If raising the price lowers your daily earnings, go back. If lowering it does not raise them, demand is the problem, and no price fixes that.
