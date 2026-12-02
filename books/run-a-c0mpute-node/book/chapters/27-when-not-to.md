# 17. Risks, and when not to do this

## Do not rent hardware for c0mpute if:

1. **Outside buyers are not already paying.** Check the last 7 days on `/status`, `/estimates` and your own `fleet earnings`, excluding your own traffic. If outside paid demand for your model is near zero, a rented box only loses money.
2. **You cannot afford to lose the whole prepaid balance.** Treat every top-up as spent the moment you make it.
3. **You plan to serve default-priced or crowded models on a rented GPU.** Chapter 14, Example C: no utilisation pays for it.
4. **You will not run autoscale with a billing guard and a payback multiple.** An unattended rented box with no stop rule bills until the credit runs out.
5. **You would be renting to serve your own traffic** and calling the result earnings. That is a cost of running your apps, not revenue.
6. **You are chasing a subsidy.** There is none. Free jobs earn nothing.
7. **You would buy hardware on credit** for this. Buy only from months of proven outside revenue (Chapter 14, Example E).
8. **Your ISP, landlord, employer or cloud provider's terms forbid it.** Some roles make outbound requests from your connection on behalf of buyers. Some providers forbid reselling their capacity. Read the terms.
9. **You need predictable income.** Paid demand on a young network is small and lumpy. This is not a salary.
10. **You cannot check the work.** If you will not read your cost sheet weekly, do not run a fleet.

## The risks that remain when you do

| Risk | What it looks like | What limits it |
|---|---|---|
| Demand risk | The box is up, nobody buys | `payback_multiple`, `reinvest_share`, autoscale stops |
| Prepaid risk | Credit runs out, every box stops | `[billing]` floor and runway; alerts |
| Host risk | A cheap host drops your box or will not restart it | Reliability floor, `[node.replace]` |
| Price risk | The market multiplier falls as more nodes serve your model | Serve scarcer models; watch `/api/v1/pricing` |
| Platform risk | Fees, prices, rules or features change | The fee and prices are published; read them before you rent |
| Crypto risk | Payout value moves; a wrong address loses funds | Withdraw often; test addresses; stablecoins |
| Security risk | Someone else's workload touches your network or keys | Spare machine, egress guard, no keys on nodes |
| Legal and tax risk | Income, resale and content rules where you live | Ask a local professional |
| Time risk | You spend more hours than the margin is worth | Count your time on the cost sheet |

## A note on honesty

Most "hardware arbitrage" pitches show a busy box at a high price and multiply by 30. You now know the three numbers that pitch leaves out: idle hours, the share of demand you will actually win, and whether the buyers are outsiders. When you tell anyone else what your node earns, give them those three numbers too.
