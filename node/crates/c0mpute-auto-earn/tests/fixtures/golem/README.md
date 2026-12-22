# Golem fixtures

These fixtures are derived from documentation. None was recorded from a live account.

Target: yagna v0.18.2 (released 2026-11-30). All sources fetched 2026-12-22.

| Fixture | Source | Kind |
| --- | --- | --- |
| `status_doc.txt` | https://docs.golem.network/docs/providers/provider-installation ("Verifying node status") | copied from the documentation (it shows version 0.17.9) |
| `status_doc_maintenance.txt` | https://docs.golem.network/docs/providers/maintenance ("Getting a general overview") | copied from the documentation (an older three-column layout, version 0.13.1-rc3, no Driver line) |
| `settings_show_doc.txt` | https://docs.golem.network/docs/providers/configuration/general ("Showing Node Settings") | copied from the documentation (it lists the `wasmtime` preset only) |
| `settings_show_vm.txt` | https://docs.golem.network/docs/providers/configuration/general | constructed from documented fields: the documented layout with a `vm` pricing block added. The preset name `vm` comes from the v0.18.2 release notes (https://github.com/golemfactory/yagna/releases/tag/v0.18.2), not from a documented sample |
| `provider_accounts.json` | https://github.com/golemfactory/ya-client/blob/master/specs/payment-api.yaml (`Account`) | constructed from documented fields |
| `invoices.json` | https://github.com/golemfactory/ya-client/blob/master/specs/payment-api.yaml (`Invoice`, `InvoiceStatus`) | constructed from documented fields |
| `payments.json` | https://github.com/golemfactory/ya-client/blob/master/specs/payment-api.yaml (`Payment`, `AgreementPayment`) | constructed from documented fields |
| `agreements.json` | https://github.com/golemfactory/ya-client/blob/master/specs/market-api.yaml (`listAgreements`, `AgreementListEntry`) | constructed from documented fields. The spec names the fields two ways (`creationTs`/`approveTs` in the operation text, `timestamp`/`approvedDate` in the schema); the fixture has one entry of each |

The tests derive variants of `status_doc.txt` by substitution (version `0.18.2`, `testnet`, a VM value other than `valid`,
a Driver value other than `Ok`, a service that is not running). Only the healthy values are documented; the unhealthy
wordings are invented, and the adapter treats anything other than the documented healthy value as a blocker.

Known gaps: payment platform names (`erc20-polygon-glm`, `erc20-holesky-tglm`), ids and amounts are invented; the spec does
not list platform names. The token names `GLM` and `tGLM` are from https://docs.golem.network/docs/providers/provider-faq.
