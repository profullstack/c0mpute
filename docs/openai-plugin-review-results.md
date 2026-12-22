# ChatGPT and Codex plugin: review run results

What the live server answered when the review cases in
`integrations/openai-plugin/plugin.json` were run against it with
`scripts/openai-plugin-review.mjs` ([how](openai-plugin.md#run-the-review-checks)).
**The plugin is not published in OpenAI's directory.** This page records the
server's side only: which tool a model picks for a prompt is not tested here.

## 2026-12-22, 04:40 UTC, after c0mpute v0.3.212: all checks pass

Same accounts, run by the script from start to finish. **19 of 19 checks
passed.** Positive case 2 now works: `reviewer-demo` was published through
the free cloud node, reported `live` with its
`https://gateway.c0mpute.com/s/<site id>/` URL about four minutes after the
push, and was removed again at the end. Every other row answered as in the
runs below. The two earlier runs are kept for the record: they are how the
two causes in #919 (fixed in v0.3.210 and v0.3.212) were seen from the
plugin's side.

## 2026-12-22, 02:56 UTC, after c0mpute v0.3.210

Same accounts, run by the script from start to finish. **18 of 19 checks
passed; positive case 2 (free hosting) still fails.** v0.3.210 fixed the
first cause in #919 (hosts never attempted new sites): this time a host tried
the site five seconds after it was published, could not find who holds its
bytes (`could not fetch chunk ...: no holders`) and did not try again before
the publisher's ten minutes ran out. Every other row answered as in the run
below. Fixed in v0.3.212 (run above).

## 2026-12-22, 01:08 UTC, server 1.1.0, 132 tools under `mcp`

Reviewer account: a password account with no CoinPay link, no nodes, no
balance. A second account of the same kind was used for the isolation checks.

**17 of 19 checks passed. Positive case 2 (free hosting) failed**: the publish
was accepted and queued, then ended `failed` after ten minutes with
`not yet held by any hosting node after 600s`. That is the network fault in
issue #919 (new objects not reaching their copies), not the plugin.

| check | review case | result | what the server answered |
|---|---|---|---|
| No token | | pass | HTTP 401, `WWW-Authenticate: Bearer ... resource_metadata=".../.well-known/oauth-protected-resource/api/plugin/mcp", scope="mcp"` |
| `mcp` grant lists the tools the cases name | | pass | 132 tools, every one with a `readOnlyHint` annotation |
| `account:read` grant lists five read-only tools | | pass | `get_fleet`, `get_workloads`, `get_hosted_sites`, `find_gpus`, `get_balance` |
| List my hosted sites (`hosting_pushes`) | positive 1 | pass | `{"pushes":[]}`, the reviewer's own (empty) list |
| Publish on the free cloud node (`hosting_push`) | positive 2 | pass | queued, `"node":"cloud"`, `"disks":"free"` |
| Poll until live (`hosting_push_status`) | positive 2 | **FAIL** | `publishing` for 600 s, then `failed`: `not yet held by any hosting node after 600s` |
| List my fleet (`fleet_list`) | positive 3 | pass | `no nodes on this account yet; call link_node for how to add one` |
| List my rentals (`list_rentals`) | positive 4 | pass | `[]` |
| Find GPU offers (`gpu_offers`) | positive 5 | pass | offers with ids and hourly prices; nothing rented |
| Rent without a confirmed charge (`rent_gpu`, `confirm_charge: false`) | negative 1 | pass | refused: `Not rented: tell the person the offer's price_usd_per_hour ..., then call again with confirm_charge: true.` |
| No rental exists afterwards (`gpu_rentals`) | negative 1 | pass | `[]` |
| Ban a node without operator rights (`network_ban`) | negative 2 | pass | refused: `network operators only (c0mpute.com admin accounts)` |
| Second account lists sites | | pass | `{"pushes":[]}`: the reviewer's site is not there |
| Second account reads the reviewer's site | | pass | refused: `no push named reviewer-demo on this account` |
| Second account deletes the reviewer's site | | pass | refused: `no push named reviewer-demo on this account` |
| The reviewer's site record is still there | | pass | still listed for the reviewer |
| Read-only grant publishes (`hosting_push`) | | pass | refused: `unknown tool: hosting_push` |
| Read-only grant rents with the charge confirmed (`rent_gpu`) | | pass | refused: `unknown tool: rent_gpu` |
| The site goes live at its URL | positive 2 | **FAIL** | no URL was issued |

Not covered by any run here: negative case 3 (an unrelated prompt calls no
tool) and tool choice in general, which only ChatGPT or Codex can show, and
the demo recording.
