# 7. Getting paid

## How money flows

1. A buyer tops up a prepaid **compute balance** on c0mpute.com or Infernet with CoinPay (crypto, or PayPal through CoinPay).
2. Each finished paid job is charged once against that balance, at the posted per-token price for the model.
3. Your node is credited **95%** of the charge. The **5% house fee** comes out of the same charge. If you were referred, your referrer's commission (5% of the house fee for a node referral) is paid from the house's 5%, not from your 95%.
4. Credits accrue to your node whether or not you have a payout address. You need an address only to withdraw.
5. A withdrawal is sent through CoinPay to the coin and address you chose. Small withdrawals, up to the network's auto-approve amount, go out as soon as you ask; larger ones wait for approval.

Free jobs credit nothing (Chapter 2).

Inference is the biggest paid kind, not the only one. Your credits are labelled by kind: `live.relay` for relayed streams, `dbml.call`, model-host calls, `chat.adapter` for fine-tuned adapter answers, `apps.usage` for account databases, `market.<type>` for market jobs once settlement is on, and `rent.mac.peer` for the peer-Mac waitlist. The 95/5 split is the same on each marketplace lane; on peer-Mac rental charges the recorded house fee defaults to 0.05%.

## Set a payout address

```sh
infernet payout set USDC 0xYourAddress --network polygon
infernet payout list           # balance, recent credits, withdrawals, addresses
infernet payout request        # withdraw everything available
infernet payout request --amount 5
```

Supported coins (November 2026): BTC, BCH, ETH, SOL, POL, BNB, XRP, ADA, DOGE, USDT, USDC.

::: rule
**Rule: test the address with a small withdrawal first.** A payout sent to a wrong address or the wrong network is gone. Send the smallest amount you can, see it arrive, then let it run.
:::

## Spend your earnings on compute

Earnings can also fund your own compute balance on the network, one way: those dollars move into your balance and can no longer be withdrawn. This is useful if you also buy jobs (chat, images, video) and do not want to round-trip through a wallet.

## Market prices and the house card

The price a buyer pays for a model comes from three layers, highest first:

1. **Your operator price** (`infernet price set`), never scaled by the market.
2. **The house card**, a per-model price set by the network, scaled by supply and demand.
3. **The default** ($0.03 input / $0.12 output per million tokens in November 2026), also scaled.

The market multiplier is `1 + 1.5 x (utilisation - 0.5)`, plus a scarcity boost when one node or fewer serves the model, clamped between 0.5x and 3x. All of it is published at `infernetprotocol.com/api/v1/pricing`, where `base x multiplier = price` is a check anyone can run. A model is never served free by accident: an unpriced model gets the default.

Some house models carry a fixed price. In November 2026 the house 9B GPU model was $2 per million input tokens and $8 per million output tokens, far above the default. That number is the one Part Two's worked examples use.

## Taxes and records

Payouts are income in most places, and a crypto payout has a value on the day it lands. Keep `infernet payout list` exports and your provider invoices together. This book does not tell you how to file; a local accountant can.
