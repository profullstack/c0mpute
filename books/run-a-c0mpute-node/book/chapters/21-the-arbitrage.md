# 11. The arbitrage, plainly

## Three ways to put hardware on the network

| | Owned, already paid for | Owned, bought for this | Rented by the hour or month |
|---|---|---|---|
| Up-front cost | none | the purchase price | none (prepaid credit) |
| Running cost | power, wear | power, wear | rent, every hour it exists |
| Cost when idle | small (idle power) | small, plus the purchase sitting idle | the full rent (or disk rent if stopped) |
| Risk | almost none | you may never earn the price back | you pay for hours nobody bought |
| When it makes sense | always, if you accept the power bill | after rented capacity has proved demand for months | when outside demand already exceeds what you own |

The order matters. **Start with hardware you already own.** Rent only when your owned nodes are busy with paying work and jobs are waiting. Buy only when rented capacity has been profitable long enough that owning is cheaper than renting the same hours (Chapter 14 has the formula). If you buy, price the box honestly: Doofbox sells built boxes at 2x parts, shipping and build kit, and hosts them with power at $0.16 per kWh and 95% of earnings to the owner, which gives you a published comparison for both the purchase and the running cost.

## Where the spread comes from

The spread is not magic. It comes from one or more of these:

1. **A price difference between markets.** GPU rental markets price a card by the hour; inference buyers pay by the token. If a card can produce more tokens per hour than its rent buys at the token price, there is a spread, **at the utilisation you actually reach**.
2. **Scarcity.** A model only one or two nodes serve gets a market boost on c0mpute (up to 3x, plus a scarcity bonus). Serving what is scarce pays more per token than serving what is crowded.
3. **Fixed house prices.** Some house models carry fixed prices above the dynamic default (the 9B GPU model was $8 per million output tokens in November 2026, against a $0.12 default).
4. **Speed.** Faster answers win more auctions. A well-chosen card earns a larger share of the same demand.

And the spread disappears when:

- **Nobody buys.** A spread on zero sales is zero. This is the usual case on a young network, and it was the case on c0mpute in late November 2026.
- **Everybody serves the same model.** The market multiplier drops toward 0.5x when many idle providers serve one model.
- **You count only busy hours.** The rent runs all day. So must your cost.
- **The buyer can rent the card themselves.** Since December 2026 c0mpute resells Vast and Thunder GPUs by the hour at cost x 1.25 (c0mpute.com/rent/gpu). Someone who wants a whole card can rent it there for less than a 2x arbitrage price, so your rented card earns from per-token buyers, not from people who want the box.

## The one test

Every decision in this part reduces to one comparison over a trailing window, usually 7 days:

> **Earnings from outside buyers** versus **everything you paid** for the same window.

Earnings from your own traffic (your apps, your tests, your own account) do not count. They are your money moving between your pockets. If you run your own apps on your own nodes, that is a fine thing to do; it is not arbitrage, and it pays for no rented GPU.
