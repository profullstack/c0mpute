# Part Two: Hardware rental arbitrage {.unnumbered}

> "I earn about 2x my cost, I can always raise/lower that later... consistently."
>
> Anthony Ettinger, anthony@profullstack.com

*Disclosure: Anthony is the operator, founder and developer of c0mpute. This is his pricing approach, quoted with his permission. It is a rule for setting prices, not an earnings result: on 2026-11-30 the public ledger showed almost no paid demand from outside buyers (Chapter 2), so nobody, including us, can show you "2x, consistently" from real customer revenue on c0mpute yet. Read it as a target.*

Arbitrage here means something plain: you rent capacity wholesale (a GPU by the hour on Vast, a VPS by the month) and sell it retail on c0mpute (inference by the token), and you keep the spread. It is the oldest business there is, and it has the oldest failure: you pay for the stock whether or not anyone buys it.

Anthony's rule is the starting point for this part, and it is also how c0mpute prices its own products. Rent-a-marketer, for example, charges the renter exactly 2x its measured cost per run: inference tokens at the network's posted price plus the server time, doubled. Start at about twice your all-in cost, watch what demand does, and move the price up or down from there.

The chapters that follow turn that sentence into arithmetic:

11. The arbitrage, plainly
12. Your all-in cost
13. Pricing at about 2x
14. The payback math, with worked examples
15. Where to rent, and autoscaling rented nodes
16. Prepaid balances and growing only from profit
17. Risks, and when not to do this
18. A 30-day plan
