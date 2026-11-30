# DIP 0043: Doofbox, refurbished compute boxes that earn to their owner

Status: live (web, API, MCP). CLI: later (the API and MCP cover agents today).

## What it is

A buyer picks a budget (and a goal: inference, storage or balanced) or picks
every part. We buy the parts refurbished on eBay, Amazon Renewed or Newegg
refurbished, build the box, burn it in and deploy it as a c0mpute node linked
to the buyer's account. The node earns to the buyer; the network's 5% house
fee is our only cut of earnings, so the owner keeps 95%.

## Price

`2 x (parts + inbound shipping + build kit)`, paid once through a CoinPay
checkout (not the compute balance: Infernet usage charges are capped at $50
and hardware money is not compute credit). Shipping the finished box to the
buyer is passed through at cost. Hosted boxes pay their electricity at cost
($0.16/kWh) out of what they earn; a month that earns less than its power is
paused, never billed.

Reference prices live in `apps/web/src/lib/doofbox/catalog.ts` with
`PRICES_AS_OF`. The quote is stored with the order. If the parts cost more
than 10% over the quote on the day we buy, we ask the buyer first. Full
refund until the parts are bought.

## Flow

```
awaiting_payment → paid (CoinPay webhook, metadata.kind "doofbox_order")
  → sourcing → building → deployed (hosted, node_id set) | shipped (tracking set)
cancelled (unpaid only) · refunded (admin)
```

At deploy an admin mints a one-use `c0e_` enrollment token for the buyer's
account (`PATCH /api/v1/doofbox/orders/<id> {mint_link: true}`) and runs
`c0mpute node link --token c0e_… --tags doofbox` on the box, so every job
the box serves pays the buyer from the first one. The token is never stored.

Every parts purchase is confirmed by a person (exact item and price) before
we buy.

## Surfaces

- Web: `/doofbox` (budget or parts, live quote, order), `/doofbox/orders/<id>`
  (status, pay, cancel; admin controls for admins).
- API: `GET /api/v1/doofbox`, `POST /api/v1/doofbox/quote`,
  `GET|POST /api/v1/doofbox/orders`, `GET|POST|PATCH /api/v1/doofbox/orders/<id>`,
  `GET /api/v1/doofbox/admin`.
- MCP: `doofbox_catalog`, `doofbox_suggest`, `doofbox_quote`, `order_doofbox`
  (needs `confirm_charge: true`), `list_doofboxes`.

## Fit rules

Low-profile cards only in the SFF base; 2.5-3 slot cards (RTX 3090) one per
workstation and not in the Z440; GPU watts within what the stock PSU gives
GPUs (OEM workstations cannot take an ATX PSU); ECC RDIMM vs desktop memory
by base; NVMe count by M.2 slots (2 on a PCIe adapter where there are none);
hard drives by bays. The 4090 (3.5 slots, 450 W) and the RX 7900 XTX (ROCm)
are left out on purpose.
