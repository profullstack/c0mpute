# DIP 0039: rent-a-marketer

Status: live (2026-11-30)

## What

c0mpute.com rents an AI marketer. Per renter it takes 1 to 3 product URLs and goals, then on a daily or weekly
cadence:

1. reads the site (public https only, DNS checked, every redirect re-checked) and writes a brief (re-read every 7 days);
2. writes one new post per chosen network, avoiding the angles of its recent posts;
3. publishes to **Bluesky** (handle + app password) and **Mastodon** (server + access token) itself, and leaves a
   **hand-off card** (text + a link that opens the composer) for X, LinkedIn, Reddit and Hacker News;
4. reads likes, reposts and replies on its posts from the last 14 days and writes a report for the run.

Surfaces: web `/rent/marketer` (and a card on `/rent`, `/solutions/marketer`); API `/api/v1/marketers`
(`GET`, `POST`) and `/api/v1/marketers/<id>` (`GET`, `POST {action: pause|resume|stop|run|cap|handoff_done}`);
CLI `c0mpute rent marketer start|list|show|run|pause|resume|cap|stop`; MCP `rent_marketer` (needs `confirm_charge`),
`list_marketers`, `marketer_status`, `marketer_control`.

## Money: 2x measured cost

Per run, measured, not estimated:

- `inference_usd` = prompt tokens x input price + completion tokens x output price, at the network's posted price
  (Infernet `GET /api/v1/pricing?model=`) for the model that answered. Token counts are the node's usage report, or
  4 characters per token when a node does not report usage.
- `host_usd` = the run's wall-clock seconds x `C0MPUTE_MARKETER_HOST_USD_PER_HOUR` (default $0.02/h, our share of
  the c0mpute.com server).
- `cost_usd` = `inference_usd + host_usd`.

The model runs on the c0mpute network billed to the renter's own subject, so the network charges the renter
`inference_usd` for the tokens as ordinary chat usage. The marketer fee is the rest of 2x:

    fee_usd = 2 x cost_usd - inference_usd = inference_usd + 2 x host_usd

charged through Infernet `usage-charge` with the house kind `rent.marketer` (InfernetProtocol/infernet-protocol#276),
idempotency key `mkt:<marketer id>:run:<run id>`. The renter pays `inference_usd + fee_usd = 2 x cost_usd`.

- A run that never reached the model (site unreadable, paused, over the cap, balance under $0.10) charges nothing.
- The renter sets a total spend cap (default $5, $0.50 to $500). Before every run the worst case
  (9,000 input + 1,900 output tokens at the first model's price, 10 minutes of server time, x2) must fit under it;
  otherwise the marketer is `capped` until the cap is raised.
- A refused fee or a 402 on inference pauses the marketer.
- Profullstack's own accounts (C0MPUTE_ADMIN_SUBS or an Infernet admin) are not charged the fee.
- Every run records tokens, model, both costs, the fee, whether it was charged, and the running total.

At today's prices (about $0.015 to $0.03 per million input tokens) a run costs well under a cent.

## Scheduling

`instrumentation.ts` starts a one-minute ticker (`C0MPUTE_MARKETERS=0` turns it off). A due marketer is claimed
with a conditional update on its `next_run_at`, so several servers never run one twice; runs go one at a time.
"Run now" moves `next_run_at` to now (at most every 10 minutes).

## Sign-ins

Bluesky app passwords (the `xxxx-xxxx-xxxx-xxxx` form only, never a main password) and Mastodon tokens are checked
once at setup (createSession / verify_credentials, nothing posted), sealed with AES-256-GCM under
`C0MPUTE_PLUGIN_KEY` bound to the marketer id, never returned by any surface, and deleted on stop.

## Why not post through myna

myna's hosted MCP writes posts and hand-off cards for its own accounts but publishes nothing for third parties
("Nothing is posted from this server"), and its multi-user posting app is still being built. The Bluesky and
Mastodon calls here mirror myna's adapters (`packages/core/src/net/adapters`). When myna ships a multi-user
publish API, publishing moves there and this DIP is updated.

## Not done

- No email report: reports are on the page, the API, the CLI and MCP. Mailing them needs a double opt-in address.
- No images or threads; one text post per network per run.
- No review-before-post mode for Bluesky/Mastodon; use hand-off cards for networks you want to post by hand.

## Paid fallback (2026-11-30)

Every model call goes to the c0mpute network first. When the network fails, or no node answers within the wait for that call (45 s to 240 s, sized to the prompt and the answer asked for, plus 30 s across the model list; since 2026-12-07, issue #719: a node hands an answer back whole, so the shared 20 s first-token wait only fit a few hundred tokens), the call goes to OpenAI or Anthropic through `@profullstack/ai-providers` (`lib/ai/fallback.ts`; the two alternate call by call, a failing one is parked). We pay that provider, so the call becomes its own cost line, `fallback_usd` = the provider's reported tokens x the model's list price, named per call ("fallback: anthropic claude-haiku-5-5, N tokens, $X"). It sits inside `cost_usd`, so the fee (2 x cost - the network-billed tokens) charges it twice, and the spend cap counts the dearest fallback's price. A 402 from the network (the renter's balance) never falls back. With no paid key configured, c0mpute keeps its long waits.

## Models (2026-12-07, issue #719)

The default list was qwen3.8:27b, qwen3:4b, nemotron-3-nano:4b: models that only CPU nodes held, so calls sat "waiting for a free inference slot". It now leads with the model the GPU nodes serve, and at every call it is ordered by what the network serves right now (`lib/ai/served.ts`): models a GPU node serves first, models no online node serves dropped. `C0MPUTE_MARKETER_MODELS` is used as written. The spend cap's worst case uses the first model of the static list, which is now the GPU model and its posted price.
