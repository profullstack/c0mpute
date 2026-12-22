# Akash fixtures

These fixtures are derived from documentation. None was recorded from a live account.

All sources were fetched on 2026-12-22. Read against akt 1.1.x (latest
release v1.1.3), provider v0.17.0, node v2.4.1.

| Fixture | Source | Kind |
| --- | --- | --- |
| `provider_status.json` | https://akash.network/docs/providers/operations/monitoring/ ("Example Output" of the provider status) | copied from the documentation |
| `deploy.jsonl` | https://akash.network/docs/developers/deployment/akt/deployments/ ("Automate in CI/CD", `-o jsonl`) | copied from the documentation |
| `deploy_no_bids.jsonl` | same page (step names and the `workflow`, `id`, `step`, `result`, `errors`, `txs` fields) | constructed from documented fields |
| `deploy_rejected.jsonl` | same | constructed from documented fields |
| `provider_record.json` | https://akash.network/docs/providers/setup-and-installation/kubespray/provider-installation/ (expected output of `akt query provider`, shown as YAML) | constructed from documented fields (the YAML rendered as JSON, owner filled in) |
| `akt_version.txt` | https://akash.network/docs/developers/akt/installation/ ("prints the version, commit, and build date") | constructed from documented fields |
| `deployment_params.json` | https://api.akashnet.net/akash/deployment/v1beta4/params | public chain parameters as served on 2026-12-22 (not an account) |
| `market_params.json` | https://api.akashnet.net/akash/market/v1beta5/params | public chain parameters as served on 2026-12-22 (not an account) |
| `leases_active.json`, `leases_closed.json`, `leases_none.json`, `lease_for_deployment.json` | https://akash.network/docs/providers/operations/lease-management and https://akash.network/docs/learn/core-concepts/providers-leases/ for the tuple, states and price per block; record layout from https://github.com/akash-network/chain-sdk `proto/node/akash/market/v1beta5/query.proto`, `market/v1/lease.proto`, `escrow/types/v1/payment.proto` | constructed from documented fields |
| `bids_open.json`, `bids_active.json`, `bids_closed.json` | https://akash.network/docs/developers/akt/commands-reference/ (`akt query market bid`); record layout from chain-sdk `market/v1beta5/bid.proto`, `market/v1/bid.proto` | constructed from documented fields |
| `deployments_before.json`, `deployments_after.json`, `deployments_closed.json`, `deployment_active.json`, `deployment_closed.json` | https://akash.network/docs/learn/core-concepts/deployments/ and https://akash.network/docs/developers/akt/queries-and-transactions/; record layout from chain-sdk `deployment/v1beta4/query.proto`, `deployment/v1/deployment.proto`, `escrow/types/v1/account.proto` | constructed from documented fields |

Known gaps these fixtures cannot close:

* The docs site shows no sample of `akt query ... -o json`. The lease, bid
  and deployment fixtures follow the chain's message definitions; whether
  akt prints them unchanged is unverified.
* Whether `escrow_payment.state.withdrawn` of a closed lease and
  `escrow_account.state.transferred` of a closed deployment are the final
  totals is taken from the field names, not from a documented statement.
* The docs disagree on the minimum deployment deposit ("~5 ACT" in the
  core concepts page, 500000 uact in the chain parameters). The adapter
  reads the chain parameter at the time of each deploy.
