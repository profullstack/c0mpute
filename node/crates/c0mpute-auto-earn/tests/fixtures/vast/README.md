# Vast.ai fixtures

These fixtures are derived from documentation. None was recorded from a live account.

All sources were fetched on 2026-12-22. The pinned CLI is `vastai` 1.15.1 (PyPI).

| Fixture | Source | Kind |
| --- | --- | --- |
| `show_machines.json` | https://docs.vast.ai/api-reference/machines/show-machines.md (reply schema: `machines[]` with `id` and `name`, nothing else) | constructed from documented fields |
| `search_offers_example.json` | https://docs.vast.ai/api-reference/search/search-offers.md (the 200 response example; `offers` is a single object there) | copied from the documentation (the YAML example rendered as JSON) |
| `search_offers_rented.json` | same page, plus the field table in https://docs.vast.ai/cli/reference/search-offers.md (`rentable`, `rented`, `machine_id`, `num_gpus`, `verified`) | constructed from documented fields |
| `search_offers_rented_only.json` | same | constructed from documented fields |
| `search_offers_unverified.json` | same | constructed from documented fields |
| `search_offers_empty.json` | https://docs.vast.ai/host/hosting-overview.md ("If there is a result, your machine is properly listed") | constructed from documented fields (an empty result) |
| `list_machine_ok.json` | https://docs.vast.ai/api-reference/machines/list-machine.md (200 example: `success`, `extended`) | copied from the documentation |
| `list_machine_refused.json` | same page (`success`, `msg`; message text from the 403 example) | constructed from documented fields |
| `unlist_machine_ok.json` | https://docs.vast.ai/api-reference/machines/unlist-machine.md (200 example values) | copied from the documentation |
| `show_earnings.json` | https://docs.vast.ai/api-reference/billing/show-earnings.md (`summary`, `current`, `per_machine[]`, `per_day[]`) | constructed from documented fields |
| `show_invoices_example.json` | https://docs.vast.ai/api-reference/billing/show-invoices.md (the "success" example) | copied from the documentation; the pagination cursor is replaced by the placeholder `cursor-page-2` |
| `show_invoices_payout.json` | same page (`type: payout`, `service: paypal_manual`, `next_token: null`) | constructed from documented fields |

Known gaps these fixtures cannot close:

* Whether `vastai ... --raw` prints exactly the API reply for each command
  (the adapter accepts the bare array and the `offers` / `results` wrappers).
* Whether an offer whose GPUs are rented is returned with `rentable: false`
  by `search offers '... rentable=any'`. The adapter reads it that way; no
  documented field states that a rental is running.
* The meaning of `per_day[].day` (the CLI source sends days since the unix
  epoch as `sday` / `eday`; the API reference only says "integer").
