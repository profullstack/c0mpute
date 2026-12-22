# Auto Earn API

Auto Earn rents capacity from other markets (import) and sells an operator's idle
capacity to them (export). Nodes decide locally, but the money rules live in one
place: the web app and its database. This is the reference for that authority.

Base URL: `https://c0mpute.com/api/v1/auto-earn`. Code: `apps/web/src/lib/auto-earn/`.

Everything is off by default. With no budget stored, every reservation is refused.

## Conventions

- **Money is integer micro-USD** (1 USD = 1,000,000) in every node call and every
  response. The one exception is `PUT /budget`, which takes decimal USD strings
  (`"25"`, `"0.50"`: digits, an optional dot, at most 6 decimals).
- **One platform fee.** `fee_bps` is 500 (5%), the same number as `MARKET_FEE_PCT`.
  Auto Earn never adds a second fee. `export_fee_bps` is 0: exports pay the
  operator's own external account directly, no authorized path collects a c0mpute
  fee from them, so none is booked.
- **Errors** are `{"error": {"message", "type", "code"}}` with the HTTP status in `code`.
- **A refusal is an answer, not an error.** A node call that is understood but not
  allowed returns HTTP 200 `{"ok": false, "refusal": {"code", ..., "message"}}`.
  HTTP errors are only: 400 malformed request, 401 bad signature or no sign-in,
  403 node not linked or cross-site write, 429 slow down, 503 try again.

## Who calls what

**The operator**: a browser session, or `Authorization: Bearer c0k_...` (a full API
key; a key an MCP client got through OAuth is not accepted). The account is the one
the credentials name. A cookie-authenticated write must come from c0mpute.com.

**A node**: signs with its identity key, exactly like a fleet poll. The body is

```json
{ "peer_id": "12D3KooW...", "ts": 1798056000, "signature": "<base64>", "state": "{\"call\":\"budget.reserve\", ...}" }
```

- `state` is the request itself, as a JSON string. The node signs

  ```
  c0mpute node poll v1
  site: https://c0mpute.com
  node: <peer_id>
  ts: <ts>
  state: <sha256 hex of the state string>
  ```

  so the payload cannot be changed in transit. `ts` must be within 5 minutes of now.
- `state.call` names the endpoint (`budget.reserve` for `POST /budget/reserve`). A
  request signed for one endpoint is refused by the others (`400 wrong_call`).
- The account is the one the node is linked to (`c0mpute node link`). It is never
  read from the payload, and neither is the node id. A node linked to no account
  gets `403 node_not_linked`.
- `state` may be up to 64 KiB (512 KiB for `/report`).

### Worked example: the exact bytes of one budget call

Node `12D3KooWSFxwveBjrGy4n1Djg3vpQD5aHPCXYCQHZWrufAAAAAAAA`, at `ts` 1798056000,
reserving 2.00 USD on `https://c0mpute.com`.

1. Serialize the payload once. These bytes are `state` (any key order and spacing
   is fine, but hash and send the SAME bytes):

   ```
   {"call":"budget.reserve","instance":"4411","fence":{"epoch":4},"request":{"op_id":"op-7f3a","trade_id":"trade-77","route":"vast->c0mpute","lines":[{"at_utc":1798056000,"amount":2000000,"kind":"prepaid"}],"collateral":0,"available_cash":40000000}}
   ```

2. Sign this text (UTF-8, `\n` line breaks, no trailing newline) with the node's
   identity key, where the last line is the lowercase hex SHA-256 of the bytes in 1:

   ```
   c0mpute node poll v1
   site: https://c0mpute.com
   node: 12D3KooWSFxwveBjrGy4n1Djg3vpQD5aHPCXYCQHZWrufAAAAAAAA
   ts: 1798056000
   state: <sha256 hex of the state string>
   ```

   The kind is `poll` for every Auto Earn call; this is `pollMessage` in
   `apps/web/src/lib/accounts/fleet.ts`, and the signature is encoded as for a
   fleet poll (`verifyPeerSignature`).

3. `POST /api/v1/auto-earn/budget/reserve` with `content-type: application/json`:

   ```json
   {
     "peer_id": "12D3KooWSFxwveBjrGy4n1Djg3vpQD5aHPCXYCQHZWrufAAAAAAAA",
     "ts": 1798056000,
     "signature": "<the signature from step 2>",
     "state": "{\"call\":\"budget.reserve\",\"instance\":\"4411\",\"fence\":{\"epoch\":4},\"request\":{\"op_id\":\"op-7f3a\",\"trade_id\":\"trade-77\",\"route\":\"vast->c0mpute\",\"lines\":[{\"at_utc\":1798056000,\"amount\":2000000,\"kind\":\"prepaid\"}],\"collateral\":0,\"available_cash\":40000000}}"
   }
   ```

   `state` is a JSON **string** (the payload, escaped), not a nested object.

## Budget

### `GET /budget` (operator)

```json
{
  "policy": {
    "funding_account": "u_123", "version": 3, "currency": "USD",
    "timezone": "America/Los_Angeles", "week_starts": "monday",
    "daily": 25000000, "weekly": 100000000, "monthly": 300000000,
    "max_locked_collateral": 0, "updated_by": "operator", "updated_at": 1798056000,
    "usd": { "daily": "25.00", "weekly": "100.00", "monthly": "300.00", "max_locked_collateral": "0.00" }
  },
  "status": {
    "funding_account": "u_123", "policy_version": 3,
    "purchases_enabled": true, "disabled_reason": null,
    "periods": [
      { "period": "daily", "key": "daily:2026-12-23", "cap": 25000000, "posted": 20000000, "reserved": 2000000, "remaining": 3000000, "next_reset_utc": 1798099200 },
      { "period": "weekly", "key": "weekly:2026-12-21", "cap": 100000000, "posted": 96000000, "reserved": 2000000, "remaining": 2000000, "next_reset_utc": 1798444800 },
      { "period": "monthly", "key": "monthly:2026-12", "cap": 300000000, "posted": 297000000, "reserved": 2000000, "remaining": 1000000, "next_reset_utc": 1798790400 }
    ],
    "remaining_authority": 1000000,
    "open_holds": 1, "uncertain_holds": 0,
    "reserved_total": 2000000, "locked_collateral": 0, "worst_case_liability": 2000000,
    "authorities": [ { "scope": "12D3KooW...", "epoch": 4, "holder": "12D3KooW...#0", "lease_until": 1798056120 } ],
    "clock_high_water": 1798056000
  },
  "holds": [ { "op_id": "...", "trade_id": "...", "route": "vast->c0mpute", "node": "12D3KooW...", "state": "reserved", "lines": [ { "idx": 0, "at_utc": 1798056000, "kind": "prepaid", "reserved": 2000000, "remaining": 2000000 } ], "collateral": 0, "posted": 0, "released": 0, "policy_version": 3, "fence_epoch": 4, "created_at": 1798056000, "updated_at": 1798056000, "request_total": 2000000 } ]
}
```

`policy` is `null` until one is saved. `remaining` is `max(0, cap - posted - reserved)`,
or `null` for a period with no cap. `remaining_authority` is the smallest `remaining`
over the capped periods, or `null` when purchases are disabled. Period keys are local
calendar dates in the policy's time zone; `next_reset_utc` is the next local midnight
that starts a new period (a clock-change day is 23 or 25 hours long).

### `PUT /budget` (operator)

```json
{ "daily": "25", "weekly": "100", "monthly": "300", "timezone": "America/Los_Angeles", "week_starts": "monday", "max_locked_collateral": "0", "dry_run": true }
```

- A period left out, or `null`, has **no limit**. `"0"` forbids new spend. With all
  three left out the policy is stored and nothing is bought (`budget_no_caps`).
- `timezone` is an IANA name; `week_starts` is `sunday` .. `saturday`.
- `dry_run: true` validates and returns the would-be policy and the status under
  it, and writes nothing.
- Each save is a new version with a history row. A change never resets what was
  posted or reserved. A change of time zone or week start re-buckets every held
  line and posted charge from the instant it was allocated at.
- `carry_forward` and `reinvest_revenue` are refused (`400 unsupported`).

Response: `{"ok": true, "dry_run": false, "policy": {...}, "status": {...}}`.
A bad body is `400` (`bad_request`, `invalid_policy` or `unsupported`).

### `POST /budget/acquire` (node)

Take or renew this node's lease on the budget. The lease is **per node**: it only
excludes a partitioned or superseded daemon of the same node. Nodes of one account
never block each other; what they share is the ledger.

```json
{ "call": "budget.acquire", "instance": "4411", "lease_secs": 120 }
```

The server builds the holder as `<signer peer id>#<instance>`. The scope (the part
before `#`) is always the signer; a `holder` or scope in the body is ignored, so a
node can never acquire or use another node's lease. `instance` is optional (default
`"0"`, `[A-Za-z0-9_-]{1,32}`) and tells two daemons of one node apart; `lease_secs`
defaults to 120 (1 to 3600).

```json
{ "ok": true, "fence": { "holder": "12D3KooW...#4411", "epoch": 4 }, "lease_until": 1798056120 }
```

The same holder renews under the same epoch while its lease runs. Another instance
of the same node is refused (`authority_not_holder`) until the lease has expired,
then takes over with that scope's `epoch + 1`, which invalidates the old fence. A
scope's first epoch is 1. `status.authorities` lists every scope, sorted.

### `POST /budget/reserve` (node)

Hold the worst-case cost of one binding action, before making it.

```json
{
  "call": "budget.reserve",
  "instance": "4411",
  "fence": { "epoch": 4 },
  "request": {
    "op_id": "0190-unique-per-external-write",
    "trade_id": "trade-77",
    "route": "vast->c0mpute",
    "lines": [
      { "at_utc": 1798056000, "amount": 500000, "kind": "fee" },
      { "at_utc": 1798092000, "amount": 2000000, "kind": "metered" },
      { "at_utc": 1798099200, "amount": 2000000, "kind": "metered" }
    ],
    "collateral": 0,
    "available_cash": 40000000
  }
}
```

- The fence is checked against the signer's scope: holder `<peer id>#<instance>`
  and `fence.epoch` (a `fence.holder` in the body is ignored). No lease for that
  scope, or another epoch: `authority_superseded`; another instance holds it:
  `authority_not_holder`; lease ran out: `authority_lease_expired`.
- `kind`: `prepaid` and `fee` are allocated at now; `metered` and `tail` at
  `max(at_utc, now)`, so a rental that runs past midnight is held partly in each
  day. Send one metered line per local day the rental touches. Lines of amount 0
  are dropped.
- For every capped period and every bucket the order touches,
  `posted + reserved + requested <= cap`, or the **whole** order is refused.
- `collateral` is capped apart: `locked + collateral <= max_locked_collateral`.
- `available_cash` is the funding account's balance as the node knows it. `null`
  refuses (`cash_unknown`). `reserved_total + locked + total + collateral` must
  fit in it.
- The route must be approved by the operator and its direction switched on.
- **Idempotent by `op_id`**: the same `op_id`, `trade_id`, total and collateral
  returns the existing hold with `"replay": true`. Other content with the same
  `op_id` is `op_id_reused`.

```json
{ "ok": true, "replay": false, "hold": { "op_id": "...", "state": "reserved", "lines": [...], "request_total": 4500000, "...": "..." } }
```

```json
{ "ok": false, "refusal": { "code": "budget_monthly_exhausted", "period": "monthly", "key": "monthly:2026-12", "cap": 300000000, "posted": 297000000, "reserved": 2000000, "requested": 2000000, "message": "monthly budget monthly:2026-12: cap 300.00 - posted 297.00 - reserved 2.00 leaves less than the 2.00 asked" } }
```

Two nodes that reserve at the same moment can never both fit when only one does:
the decision is one SQL statement (see the header of `budget.ts`).

### `POST /budget/uncertain`, `POST /budget/confirm` (node)

```json
{ "call": "budget.uncertain", "op_id": "..." }
```

`uncertain`: the binding call timed out or answered ambiguously. **The hold stays**;
a timeout frees nothing. `confirm`: the provider confirmed. Both answer `{"ok": true}`.

### `POST /budget/post` (node)

Move a charge from held to posted.

```json
{ "call": "budget.post", "op_id": "...", "charge_id": "vast:inv-881", "amount": 1600000, "finality": "confirmed_final" }
```

- **Idempotent by `charge_id`**: a second delivery posts nothing and answers
  `{"ok": true, "released": 0, "duplicate": true}`.
- The charge consumes the hold's lines in order and is posted in each consumed
  line's own period, so a late invoice does not land in a fresh period.
- An amount above what is held is still posted (it is real spend) as an overrun.
- `finality` (optional): `confirmed_not_created`, `confirmed_cancelled`,
  `confirmed_final` or `never_sent`. With it the rest of the hold is released and
  the hold closed.

`{"ok": true, "released": 400000, "duplicate": false}`

Spend with no hold (found by reconciliation) leaves `op_id` out:

```json
{ "call": "budget.post", "charge_id": "vast:inv-900", "amount": 250000, "at_utc": 1798050000, "note": "reconciled" }
```

`{"ok": true, "recorded": true}` (`false` when that `charge_id` was already recorded).

### `POST /budget/release` (node)

```json
{ "call": "budget.release", "instance": "4411", "op_id": "...", "evidence": "confirmed_not_created", "fence": { "epoch": 4 } }
```

Frees what is left of a hold and closes it. It needs the current fence: a
superseded daemon cannot hand budget back. `{"ok": true, "released": 2000000}`.

### Refusal codes

| code | details | meaning |
| --- | --- | --- |
| `budget_no_policy` | `reason` | no policy stored, or its time zone is unknown |
| `budget_no_caps` | | daily, weekly and monthly are all unset (a collateral-only order is still allowed) |
| `budget_daily_exhausted` | `period, key, cap, posted, reserved, requested` | the order does not fit that day |
| `budget_weekly_exhausted` | same | the order does not fit that week |
| `budget_monthly_exhausted` | same | the order does not fit that month |
| `collateral_cap_exhausted` | `cap, locked, requested` | collateral limit reached |
| `cash_unknown` | | `available_cash` was null |
| `cash_short` | `available, needed` | cash does not cover what is held plus this order |
| `authority_superseded` | `have, current` | the fence's epoch is not its scope's current one (`current: 0`: that scope never acquired) |
| `authority_not_holder` | `holder` | another instance of the same node holds the lease |
| `authority_lease_expired` | `lease_until, now` | acquire again |
| `clock_untrusted` | `now, high_water` | the clock is more than 300 s behind the last one seen |
| `op_id_reused` | `op_id` | that operation id already names a different order |
| `op_id_empty` | | a reservation needs an operation id |
| `route_invalid` | `route` | not `<from>-><to>` between two different known venues |
| `direction_disabled` | `direction, route` | the operator has that direction switched off |
| `route_not_approved` | `route` | the operator has not approved that directed route |
| `unknown_hold` | `op_id` | no such hold on this account |
| `hold_closed` | `op_id` | the hold was already closed |

The first fourteen are the codes of the Rust ledger
(`node/crates/c0mpute-auto-earn/src/budget.rs`) and mean the same. `clock_untrusted`
only ever refuses new reservations and `acquire`; facts (post, uncertain, confirm,
release) are never refused for clock reasons.

## Routes

Venues: `c0mpute, livepeer, vast, akash, golem, render, storj, salad`. A route is
directed: `vast->c0mpute` is import, `c0mpute->vast` is export, `vast->akash` is
cross_market. Approving a route never approves its reverse.

### `GET /routes` (operator)

```json
{
  "switches": { "enable_import": true, "enable_export": false, "enable_cross_market": false },
  "mode": "live",
  "effective_mode": "shadow",
  "live_blocked_reason": "no route has canary qualification evidence",
  "approvals": [ { "route": "vast->c0mpute", "direction": "import", "approved": true, "scope": {}, "approved_by": "u_123", "updated_at": 1798056000, "qualified_at": null } ],
  "qualified_routes": []
}
```

`mode` is what the operator asked for. `effective_mode` is `live` only when the
operator asked for live **and** a route has qualification evidence; until then
`live_blocked_reason` says why. Qualification is written only after a separately
authorized canary run (`recordQualification` in `routes.ts`); no endpoint writes it.

### `PUT /routes` (operator)

Either or both of:

```json
{ "route": "vast->c0mpute", "approved": true, "scope": { "max_usd_per_hour": "0.40" } }
```

```json
{ "enable_import": true, "enable_export": false, "enable_cross_market": false, "mode": "shadow" }
```

Switch fields left out keep their value. Responds with the same document as `GET`.
Errors: `400 bad_route`, `400 bad_request`.

## Status

### `GET /status` (operator)

Everything the dashboard shows:

```json
{
  "now": 1798056000, "fee_bps": 500, "export_fee_bps": 0,
  "budget": { "policy": {...}, "status": {...}, "holds": [...] },
  "routes": {...},
  "nodes": [ { "node": "12D3KooW...", "reported_at": 1798055990, "mode": "shadow", "state": {...}, "stale": false, "last_decision": {...} } ],
  "decisions": [ { "id": "d2", "node": "12D3KooW...", "at": 1798055980, "resource": "gpu0", "action": "skip", "route": "vast->c0mpute", "reason_code": "budget_monthly_exhausted", "detail": {...} } ],
  "earnings": { "24h": {...}, "7d": {...}, "30d": {...} },
  "unmatched_funds": []
}
```

A node is `stale` when its last report is older than 5 minutes. `decisions` is the
latest 50. Each `earnings` entry is a summary (see Earnings).

### `POST /status/node` (node)

`{"call": "status"}`. What a daemon caches between decisions:

```json
{ "now": 1798056000, "account": "u_123", "node": "12D3KooW...", "fee_bps": 500, "export_fee_bps": 0, "policy": {...}, "status": {...}, "routes": {...} }
```

## Earnings

### `GET /earnings?period=24h|7d|30d&format=json|csv` (operator)

JSON: `{"period": "30d", "summary": {...}, "receipts": [...], "unmatched_funds": [...]}`.
CSV: one row per receipt with a header row, amounts in micro-USD.

```json
{
  "since_utc": 1795464000, "until_utc": 1798056001, "fee_bps": 500,
  "totals": {
    "realized":  { "gross": 10000000, "external_commissions": 1000000, "platform_fees": 500000, "costs": 2000000, "operator_net": 6500000 },
    "estimated": { "gross": 0, "external_commissions": 0, "platform_fees": 0, "costs": 0, "operator_net": 0 },
    "unpaid":    { "gross": 0, "external_commissions": 0, "platform_fees": 0, "costs": 0, "operator_net": 0 },
    "payable": 6500000, "receipts": 1
  },
  "by_direction": { "import": {...}, "export": {...}, "cross_market": {...} },
  "by_market": { "vast": {...} }, "by_node": { "12D3KooW...": {...} }, "by_route": { "c0mpute->vast": {...} },
  "status_counts": { "estimate": 0, "accrued": 0, "held": 0, "claimable": 0, "confirmed": 1, "reversed": 0, "paid": 0 }
}
```

- `realized` is `confirmed` and `paid` only. `estimated` is `estimate` and
  `accrued`. `unpaid` is `held` and `claimable`. They are never added together.
  `reversed` rows are counted and add no money.
- `payable` is pooled money c0mpute owes the operator now (`claimable` or
  `confirmed`). A receipt paid straight to the operator (`payee: operator_direct`)
  never creates a payable: its `payable_micros` is 0.
- Corrections are separate signed rows; totals include them once, and `receipts`
  and `status_counts` count receipts only.

## Reports

### `POST /report` (node)

```json
{
  "call": "report",
  "mode": "shadow",
  "state": { "resources": 2 },
  "decisions": [ { "id": "d1", "at": 1798055980, "resource": "gpu0", "action": "skip", "route": "vast->c0mpute", "reason_code": "budget_monthly_exhausted", "detail": { "asked": 2000000 } } ],
  "receipts": [ {
    "id": "vast:acct-77:r1", "resource": "gpu:rtx3060", "market": "vast", "route": "c0mpute->vast",
    "external_account": "acct-77", "offer_ref": "offer-1", "contract_ref": "contract-1",
    "kind": "receipt", "asset": "USD", "amount_raw": "10.00",
    "gross_micros": 10000000, "external_commission_micros": 1000000, "c0mpute_fee_micros": 500000, "cost_micros": 2000000,
    "status": "confirmed", "payee": "pooled"
  } ],
  "unmatched": [ { "id": "vast:tx-9", "market": "vast", "asset": "USDC", "amount_raw": "3", "usd_micros": 3000000, "note": "no contract" } ]
}
```

Everything is idempotent by `id`, so a report can be sent again whole.

- The snapshot (`mode`, `state`) replaces the node's last one. `state` over 64 KiB
  is not stored.
- Decisions: at most 500 per report; each node keeps its newest 2000; `detail`
  over 16 KiB is replaced by `{"truncated": true}`.
- Receipts: at most 200 per report. The receipt's `node` is the signer. Rules:
  - `id` is `market:external_account:receipt_ref` and survives restarts. A second
    delivery edits no amount; if it carries a later status the status moves forward.
  - Status only moves forward `estimate -> accrued -> held -> claimable -> confirmed -> paid`, or to `reversed`.
  - A change of amount is a new row with `"kind": "correction"`, `"corrects": "<id>"`
    and signed compensating amounts.
  - `c0mpute_fee_micros` may not exceed 5% of `gross_micros`.
  - `operator_net_micros` is `gross - external_commission - c0mpute_fee - cost`.
    Leave it out, or send exactly that.
  - `direction` is derived from `route`; if sent it must agree.

```json
{ "ok": true, "decisions_saved": 1, "receipts": [ { "id": "vast:acct-77:r1", "ok": true, "duplicate": false, "status": "confirmed" } ], "unmatched_saved": 1 }
```

A receipt that is refused comes back in place as
`{"id": "...", "ok": false, "error": {"code": "bad_receipt" | "unknown_receipt", "message": "..."}}`;
the rest of the report is still saved.
