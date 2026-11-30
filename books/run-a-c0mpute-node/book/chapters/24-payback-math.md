# 14. The payback math

Every example in this chapter is built from **assumptions**, labelled as such, to show how the formulas behave. None of them is a prediction of what you will earn. Replace every assumption with your own measurement before you spend money.

## The formulas

**Daily revenue from outside buyers** (inference):

```
R_day = 0.95 x (p_out x M_out + p_in x M_in)
```

`p_out`, `p_in` are prices per million output and input tokens; `M_out`, `M_in` are millions of tokens **paid for by outside buyers** in a day; 0.95 is your share after the house fee.

**Capacity at 100% busy:**

```
T_max = output tokens/s (all concurrent answers) x 86,400 / 1,000,000      (millions per day)
```

**Break-even utilisation for a multiple k of cost** (k = 1 pays the rent, k = 2 is the 2x rule, k = 5 is the growth rule):

```
u_k = k x C_day / (0.95 x p_out x T_max)
```

(Input-token revenue makes the real figure a little better; leaving it out keeps the estimate conservative.) If `u_k` is over 100%, the box cannot reach that multiple at that price even if it never rests.

**Buy versus rent**, once demand is proven:

```
months_to_pay_off = purchase_price / (monthly R - monthly running cost)
rent_equivalent   = purchase_price / rent_per_month_for_the_same_hours
```

Buying only makes sense when `months_to_pay_off` is well inside the hardware's useful life and you have months of **outside** revenue behind the estimate.

## Example A: a gaming PC you already own

*Assumptions:* RTX 3060 12 GB; the node adds 150 W at the wall while serving and 30 W idle; electricity $0.20 per kWh; busy 2 hours a day; serving a small model at the default price ($0.12 per million output tokens); 40 output tokens/s.

- Power cost: busy 0.15 kW x 2 h x $0.20 = $0.06; idle 0.03 kW x 22 h x $0.20 = $0.13. **C_day = $0.19.**
- Revenue if all 2 busy hours were paid: 40 x 7,200 = 288,000 tokens = 0.288M x $0.12 x 0.95 = **$0.03.**

**Verdict:** at the default price, a small model on owned hardware does not even pay its own idle power. People run nodes like this to support the network, to use their own compute, or for the models that pay more. That is a legitimate choice; it is not income. (Turn idle power down with OS power settings; the node does not need the GPU spun up to stay on the network.)

## Example B: a rented RTX 3090 serving the 9B house model

*Assumptions:* $0.11/h running (r4ck.dev lowest offer, 2026-11-22) plus *an assumed* $0.02/h disk, rented 24 hours a day: **C_day = $3.12.** 9B house model at $8 per million output tokens (fixed price, 2026-11-30). 80 output tokens/s at 2 concurrent answers: **T_max = 6.9 M/day.**

| Multiple | Paid output tokens needed per day | Break-even utilisation |
|---|---|---|
| 1x (pays its rent) | 0.41 M | 5.9% |
| 2x (Anthony's rule) | 0.82 M | 11.9% |
| 5x (growth rule) | 2.05 M | 29.7% |

**Verdict:** the price is not the problem. About 12% paid utilisation clears 2x. The question is whether outside buyers will send 0.82 million paid output tokens a day to your node. In the week to 2026-11-30, outside buyers on the whole network paid for about none (Chapter 2). A rented 3090 under those conditions loses about $3.12 a day.

## Example C: the same 3090 serving a default-priced model

Same box, same assumptions, but a model priced at the $0.12 default.

- 2x needs `2 x 3.12 / (0.95 x 0.12)` = 54.7 M output tokens a day.
- T_max is 6.9 M. **u_2 = 792%.**

**Verdict:** impossible at any utilisation. A rented GPU cannot pay for itself serving cheap models, no matter how busy it is. This is the most common way to lose money in this business: renting good hardware to sell commodity tokens.

## Example D: a rented CPU VPS

*Assumptions:* 4 vCPU VPS at $6 a month ($0.20/day); a 4B model on CPU at 10 output tokens/s, one at a time (T_max 0.86 M/day); default price $0.12.

- Maximum revenue at 100% busy: 0.86 x $0.12 x 0.95 = **$0.10/day**, half its rent.

**Verdict:** a rented CPU box cannot pay for itself on inference at default prices. CPU boxes are useful to the network (storage, crawl, speech, gateways); they are not an arbitrage play until those lanes pay.

## Example E: buying the card

*Assumptions:* you have run a rented 3090 for three months and it earned $7 a day from outside buyers, at $3.12 a day all-in. A used 3090 costs *an assumed* $700, and running it at home costs $0.60 a day in power.

- Owned monthly net: (7.00 - 0.60) x 30 = $192. **Months to pay off: 700 / 192 = 3.6.**
- Renting the same card costs about $94 a month. If the demand holds, owning beats renting after about four months.

**Verdict:** this is when buying is worth thinking about, and notice the condition: three months of outside revenue first. Not one good week. Not your own traffic.

## Use the calculator

c0mpute.com/estimates does this live: pick a card, read its current rent from r4ck.dev, and see what it must sell to pay back 1x or 5x, next to what operators actually earned. Put your own numbers in Appendix B's worksheet and keep it next to your provider invoices.
