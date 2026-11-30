# House spend guard ($5/day)

c0mpute resells capacity on the c0mpute network pay-as-you-go: we never prepay
or hold capacity. A customer's payment clears first; then that payment buys the
upstream capacity for that customer's order. When the house automation
(riotcoder) buys anything upstream for an order (a GPU, a Mac, a provider
top-up), it goes through one gate: `apps/web/src/lib/billing/house-spend.ts`.

A spend is allowed only when both hold:

1. **Cleared revenue for the order covers it:** `cleared_usd >= cost_usd`.
2. **The $5/day ceiling holds:** spends over the last 24 hours, this one
   included, stay at or under `$5`. `C0MPUTE_HOUSE_SPEND_CAP_USD` can lower it
   (0 to 5); a higher value is ignored. Raising it is a code change.

Each spend is `reserved` (it counts against the cap at once), then `spent` once
the upstream start succeeds, or `released` if it fails. On a release, the buyer
must be refunded. `withHouseSpend(guard, req, buy, refund)` does all of that in
order, and never calls `buy` for a refused spend. The cap check and the reserve
happen in one SQL statement, so racing purchases cannot both fit. Every
decision, refusals included, is a row in `house_spend` and a `house-spend ...`
log line.

## API (house accounts only)

A house account's key works, and so does the house automation's own key,
`C0MPUTE_HOUSE_SPEND_KEY`, from the `c0mpute--prod` vault. That key opens this
endpoint and nothing else.

```sh
# cap, last 24h, the house wallet, the recent log
curl -H "authorization: Bearer $C0MPUTE_API_KEY" https://c0mpute.com/api/v1/house/spend

# would this spend be allowed? (writes nothing)
curl -H "authorization: Bearer $C0MPUTE_API_KEY" -H 'content-type: application/json' \
  -d '{"action":"authorize","dry_run":true,"order_id":"r_123","purpose":"vast:rtx3090:2h","cost_usd":0.4,"cleared_usd":0.8}' \
  https://c0mpute.com/api/v1/house/spend
```

`authorize` answers 200 (allowed, with a reservation `id`), 402 `uncleared` or
429 `daily_cap`. Then `{"action":"settle","id":...}` or
`{"action":"release","id":...,"reason":...}`.

## Where the money is

Customer top-ups on c0mpute.com open a CoinPay checkout on Infernet
(`/api/v1/billing/topup`, CoinPay business `infernetprotocol.com`). The house
wallet the guard spends from is that business's CoinPay payout wallet
`0x387266C0992C365060fb8D697013ED23FCDE3389`. It uses the same address on
Polygon, Base and Ethereum, and is sent from with the business key's
`payouts:create` scope.

The business's forwarding addresses decide where cleared payments land. Only
the CoinPay merchant can change them: Businesses, then infernetprotocol.com,
then Wallets.

## Autoscale

`c0mpute autoscale` pools are not order-matched; they rent ahead of demand. On
the house box, the pool's `max_usd_per_day_ceiling` is 5, so a pool can never
spend more than the same $5/day. That spend comes from Vast prepaid credit, not
from the house wallet.
