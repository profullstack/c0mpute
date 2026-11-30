# Debugging a request: `--debug`

Add `--debug` to any `c0mpute` command, or set `C0MPUTE_DEBUG=1`. The CLI then
prints `[debug] +<seconds>s <event> key=value` lines on stderr and turns the
c0mpute crates' tracing up to debug (libp2p plumbing stays quiet; `RUST_LOG`
still overrides). Stdout is unchanged, so `$(c0mpute ...)` captures still work.

```sh
c0mpute chat --debug -m qwen2.5:0.5b "say hi"
C0MPUTE_DEBUG=1 c0mpute chat --p2p "say hi"
```

## What a signed-in chat prints

| event | what it tells you |
| --- | --- |
| `c0mpute` | CLI version, arguments, OS |
| `request` | endpoint, model asked for, stream/resumable, message count, payload bytes, token estimate, UTC time; headers by name only |
| `connect` | the host's address and the TCP connect time |
| `response` | HTTP status, time to headers, content type, run id, and Infernet's route headers |
| `stream.status` | the network's queue and progress lines while it waits |
| `route.update` / `served_by` | which node served it: route (`c0mpute` worker, `daemon` provider, or `nim` fallback), model served, provider id, name, GPU, CPU cores and region, or the c0mpute worker's peer id; price, bridge attempts, requeues and failovers |
| `route.candidate` | for a provider pick: every ranked candidate with its score, tokens/s, active jobs, cap, and whether it shared the weighted draw or won it |
| `auction.bid` | for a c0mpute auction: every bid with price, ETA, load, bench score, GPU, model, rank, near-best and chosen |
| `worker.card` | the winning worker on the public node board: name, operator ref, class, cores, RAM, version |
| `response.done` | total time, time to headers, first byte and first token, response bytes, token chunks, answer length |
| `response.error` / `stream.error` | the status and error body |

Route information comes from Infernet (`x-infernet-*` headers, the `: route {...}`
SSE comment, `x_infernet_route` in JSON answers) and passes through c0mpute.com
unchanged. The auction's bids reach it from the jobs bridge's result
(`"bids"`), so they appear once the bridge runs a c0mpute release with that
change.

## Peer to peer (`--p2p`)

`p2p.request` (model, spec bytes, max price, timeout), then the buyer's own
debug log: `buyer: bid received` for every bid (price, ETA, load, bench, GPU,
model), `buyer: ranked bid` with near-best and chosen, `buyer: award drawn`,
`buyer: winner chosen`, re-awards, timeouts and requeues, then `p2p.done`
(worker, model, price, job id, total time), the bids and the worker's card.

Other job commands (`c0mpute crawl`, `ocr`, `captcha`, ...) log `jobs:
submitting`, `jobs: answered` (worker, price, bid count) or `jobs: failed`
with the same auction lines.

## Secrets

Nothing secret is printed. The API key is never logged: the Authorization
header appears by name as `[redacted]`. Every value goes through a redactor
that masks keys and tokens by prefix (`c0k_`, `ik_`, `sk-`, `ghp_`, JWTs,
`nsec1`, ...), the value after `Bearer`, `token=`, `api_key`, `secret` or
`password`, and PEM private keys. Prompts are summarised by size, never
printed.

## How a chat picks its node

- **c0mpute auction** (the jobs bridge, and `--p2p`): bids are ranked (not
  overloaded first, the asked-for model before smaller alternatives, GPU
  before CPU, ETA bucket, least recent winner, bench), then the award is a
  weighted draw among the near-best: bids that are not overloaded and whose
  ETA is within 1.5x of the top bid's, weighted by 1/ETA times free capacity,
  with the most recent winner at half weight. A clearly faster node still
  wins every time; comparable nodes share the work. A preferred node (warm
  prompt cache) keeps the conversation.
- **Infernet providers**: candidates are ranked by expected finish time
  (tokens/s divided by jobs ahead), then a score-weighted draw among those in
  the top one's load group within 1.5x of its score.
