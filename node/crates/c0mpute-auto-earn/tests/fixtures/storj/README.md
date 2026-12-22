# Storj fixtures

These fixtures are derived from documentation and source. None was recorded from a live account.

The storage node's local console API is not in the Storj documentation. Each
file below was built field for field from the Go struct that the open-source
server encodes for that route (`github.com/storj/storj`, branch `main`, read
on 2026-12-22). Routes are in
`storagenode/console/consoleserver/server.go`. Values are invented, except the
satellite ids and addresses (public, shown in the graceful exit guide) and the
rates in `pricing.json`. The node id and wallet are placeholders.

Source base: `https://raw.githubusercontent.com/storj/storj/main/`

| fixture | route | source file (struct) | fetched | kind |
|---|---|---|---|---|
| `dashboard.json` | `GET /api/sno/` | `storagenode/console/service.go` (`Dashboard`, `SatelliteInfo`), `storagenode/console/diskspace.go` (`DiskSpaceInfo`), `storagenode/console/bandwidth.go` (`BandwidthInfo`) | 2026-12-22 | constructed from the open-source response structs |
| `dashboard_disqualified.json` | `GET /api/sno/` | same; one satellite with `disqualified` set, one with `suspended` set | 2026-12-22 | constructed from the open-source response structs |
| `dashboard_new_node.json` | `GET /api/sno/` | same; `satellites` is `null` (a nil Go slice) | 2026-12-22 | constructed from the open-source response structs |
| `satellite_us1.json`, `satellite_eu1.json`, `satellite_empty.json` | `GET /api/sno/satellite/{id}` | `storagenode/console/service.go` (`Satellite`, `Audits`, `PriceModel`), `storagenode/reputation/reputation.go` (`AuditHistory`) | 2026-12-22 | constructed from the open-source response structs |
| `pricing.json` | `GET /api/sno/satellites/{id}/pricing` | `storagenode/pricing/pricing.go` (`Pricing`) | 2026-12-22 | constructed from the open-source response structs |
| `estimated_payout.json` | `GET /api/sno/estimated-payout` | `storagenode/payouts/estimatedpayouts/estimatedpayouts.go` (`EstimatedPayout`, `PayoutMonthly`) | 2026-12-22 | constructed from the open-source response structs |
| `paystubs.json` | `GET /api/heldamount/paystubs/{start}/{end}` | `storagenode/payouts/payouts.go` (`PayStub`) | 2026-12-22 | constructed from the open-source response structs |
| `periods.json` | `GET /api/heldamount/periods` | `storagenode/payouts/service.go` (`AllPeriods`, `[]string`) | 2026-12-22 | constructed from the open-source response structs |
| `payout_history_2026-10.json`, `payout_history_2026-11.json` | `GET /api/heldamount/payout-history/{period}` | `storagenode/payouts/payouts.go` (`SatellitePayoutForPeriod`) | 2026-12-22 | constructed from the open-source response structs |
| `held_history.json` | `GET /api/heldamount/held-history` | `storagenode/payouts/payouts.go` (`SatelliteHeldHistory`) | 2026-12-22 | constructed from the open-source response structs |

Known simplifications, none of which the adapter reads:

* `storageDaily` and `bandwidthDaily` in the satellite files are empty arrays;
  their element structs (`storageusage.Stamp`, `bandwidth.UsageRollup`) were
  not transcribed.
* `auditHistory.windows` is empty.

Encodings taken from source rather than observed:

* `version` and `allowedVersion` are strings: `version.SemVer` implements
  `MarshalText` (`https://raw.githubusercontent.com/storj/common/main/version/semver.go`).
* Node and satellite ids are assumed to encode as their base58 string, as the
  node's web client reads them (`web/storagenode/src/storagenode/api/storagenode.ts`).
* `priceModel` keys are capitalized because `PriceModel` has no JSON tags.
* Paystub, payout-history and held-history amounts are micro-USD: the web
  client divides by 10000 to get cents
  (`web/storagenode/src/storagenode/payouts/payouts.ts`, `PRICE_DIVIDER`).
* Pricing is cents per TB and the estimated payout is fractional cents
  (`estimatedpayouts.go` divides `bytes * price` by 10^12; the web client
  prints the result with `centsToDollars`). The rates in `pricing.json` are the
  documented ones, 1.35 USD per TB-month stored and 1.00 USD per TB of egress,
  audit and repair (<https://storj.dev/node/payouts>, "Rates as of Sep 1st,
  2026", fetched 2026-12-22), written in that unit.
* The `receipt` form `eth:0x...` follows the prefixes the web client parses
  (`payouts.ts`, `transactionLink`); the hashes are placeholders.
