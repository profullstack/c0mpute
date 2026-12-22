# Livepeer fixtures

These fixtures are derived from documentation. None was recorded from a live account.

Target: `livepeer/node` v1.0.14 (released 2026-12-22). All sources fetched 2026-12-22.

| Fixture | Source | Kind |
| --- | --- | --- |
| `discovery_doc.json` | https://github.com/livepeer/node/blob/master/docs/http-api.md#discovery-http | copied from the documentation |
| `discover_orchestrators_doc.json` | https://github.com/livepeer/node/blob/master/docs/http-api.md#discovery-filters-and-results | copied from the documentation (the doc says runner details are abbreviated) |
| `discovery_local_onchain.json` | https://github.com/livepeer/node/blob/master/docs/discovery.schema.json | constructed from documented fields (`address`, `orchestrator`, runner `url`, `app`, `observed_at`, `version`, `mode`, `capacity`, `capacity_used`, `capacity_available`, `gpu`, `price_info`) |
| `discovery_local_offchain.json` | https://github.com/livepeer/node/blob/master/docs/discovery.schema.json | constructed from documented fields (`orchestrator` is omitted off chain; no price) |
| `discovery_peers.json` | https://github.com/livepeer/node/blob/master/docs/discovery.schema.json and https://github.com/livepeer/node/blob/master/docs/http-api.md#discovery-http | constructed from documented fields (a `nodes` metadata entry, three orchestrators, one malformed runner record, one price without `price_usd`) |
| `discover_orchestrators_priced.json` | https://github.com/livepeer/node/blob/master/docs/http-api.md#discovery-filters-and-results and `discovery.schema.json` | constructed from documented fields (the orchestrator entries of `discovery_peers.json` plus `last_seen`) |
| `metrics_orchestrator.prom` | https://github.com/livepeer/node/blob/master/docs/metrics.md#metric-families | constructed from documented fields (`livepeer_build_info{version,revision}`, `livepeer_runners`, `livepeer_sessions`, `livepeer_runner_sessions{app,app_id,runner_id,mode,state}`) |
| `metrics_signer.prom` | https://github.com/livepeer/node/blob/master/docs/metrics.md#metric-families | constructed from documented fields (`livepeer_signer_up`, `livepeer_signer_deposit_eth`, `livepeer_signer_reserve_eth`) |

Inline in the tests, not files: the `/readyz` body `ready` (README, "Run a local example": "Expect `ready`"), and the text of
`livepeer version`, whose format the documentation does not show (the tests use `1.0.14`; the adapter prefers the documented
`livepeer_build_info` metric and notes when it had to fall back to that text).

Known gaps: label order and the `component` label value in the metrics samples are assumptions about the Prometheus text
output; numeric values, addresses, app names and GPU models are invented. No reply of `livepeer chain ... --output json` is
included because its field names are not documented.
