# Chat plugins launch runbook

Bring-your-own MCP servers in c0mpute chat ("chat plugins", [chat-plugins.md](chat-plugins.md)).
Decision of the board meeting of 2026-11-25
(https://board.saas.pit.world/m/PLNQprsDUTFEY_vV), adopted by Anthony on
2026-12-04.

## The decision

- Free to every CoinPay user. Revenue is the per-step model billing it drives.
- No Profullstack Pass gate, for any kind of server.
- Do not promote hard. Promotion opens one channel at a time, behind the
  thresholds below, with an automatic brake.

## Written down on 2026-12-04

| | |
|---|---|
| Thresholds written | 2026-12-04 |
| Directories and docs only until | 2026-12-18 (day 14) |
| Review date | 2026-12-18, or the same day a brake trips |
| Owner | Anthony; riotcoder runs the checks |

## The runbook: four automations, each exercised before any promotion

| # | automation | default | exercised by |
|---|---|---|---|
| 1 | A plugin is switched off after N calls blocked by the network guard (a private or internal address) | N = 3 | `plugin-runbook.test.ts` "runbook 1", against the real guard |
| 2 | GPU queue-depth throttle: with the inference queue at its limit a new plugin turn gets a waitlist message and is not charged | 4 jobs in flight per GPU node | "runbook 2" |
| 3 | Per-account caps: tool steps (120 an hour, 600 a day) and spend ($5 a UTC day) | see chat-plugins.md | "runbook 3" |
| 4 | Canned key-connection FAQ, in the docs and at c0mpute.com/mcp#key-faq, linked from the key errors | | "runbook 4" keeps it word for word with the errors |

The promotion brake has its own exercise, `mcp-promo-brake-exercise` on dev2:
15 cases of made-up readings in a scratch directory (quiet, the 70% warning,
80% once and twice, a streak reset, the SSRF limits, support hours, four blind
checks, the day-14 review, and that a trip holds until a person clears it).

`bun test src/lib/chat/plugin-runbook.test.ts` runs all four end to end against
a real MCP server on a local port, the real guard and a real SQLite store. It
runs in CI on every pull request, so a change that breaks a brake cannot
merge. There is no separate staging deployment of c0mpute.com: this suite and
the live check below are the staging exercise.

Live check after a deploy (no account needed):

```sh
curl -s https://c0mpute.com/api/v1/chat/plugin-brakes?hours=24
```

It answers the count of each brake kind, the GPU load and utilization, and the
limits in force.

## Promotion phases

| phase | when | channels |
|---|---|---|
| 0 | 2026-12-04 to 2026-12-18 | MCP directory listings and our own docs. Nothing else: no shorts, no Reddit, no BufferOverride, no ads. |
| 1 | from the review, if every threshold holds | one of: shorts |
| 2 | 7 quiet days after phase 1 | add Reddit comment-shares |
| 3 | 7 quiet days after phase 2 | add BufferOverride |

A phase opens only by a person changing `phase` in
`~/campaigns/mcp-plugins/state.json` after a review. The brake can close
channels by itself; it never opens one.

## Thresholds

Checked every 15 minutes by `~/.local/bin/mcp-promo-brake` on dev2. Any one of
these trips the brake:

| signal | trips when | source |
|---|---|---|
| GPU utilization | at or over 80% on 2 checks in a row (15 minutes apart). 70% is the warning line: logged, no trip. | `gpu.utilization` from `/api/v1/chat/plugin-brakes` (inference jobs in flight over GPU nodes x 2 slots) |
| SSRF blocks | more than 5 `ssrf_block` events in 24 hours, or more than double the 7-day daily average once that average is over 2 | `counts.ssrf_block.events` |
| Added founder support hours | anything over 0 in `~/campaigns/mcp-plugins/support-hours` | the file. Nothing measures a founder's hours by itself: whoever spends time on a plugin support question (Anthony, or riotcoder answering one from the bot inbox) writes the hours there, and the next check trips. |
| The reading itself | the endpoint fails 4 checks in a row (an hour blind) | |

## What a trip does

1. Writes `~/campaigns/mcp-plugins/PAUSE` with the reason and the readings.
2. Promotion stops: the `mcp-plugins` campaign is taken out of the social
   runner (`~/campaigns/social-engage/config.json`), and the crawlproof ad for
   c0mpute.com/mcp (`crawlproof-ad-1903`) is paused. That ad is in no phase,
   so every check pauses it again if it is found active.
3. Notifies Anthony once through `alert` (text or call), with the reason.
4. Stays tripped until a person reviews and removes `PAUSE`. It does not
   clear itself.

Directory listings and docs are not removed by a trip: they are not pushes.

## Review (day 14, or on any trip)

Read `~/campaigns/mcp-plugins/brake.log` and the endpoint with `?hours=336`.
Decide with these, the board's success measures:

- billed plugin tool steps per day against the first week (target 3x)
- share of plugin creators who funded their balance (target 20%)
- waitlist and capacity events (were paying chats ever made to wait)
- ssrf_block and auto_disable counts and how many accounts they came from
- support hours added (must be 0)

Then either open the next phase, hold, or change a limit. Write the outcome
and the next review date at the bottom of this file.

## Reviews

- 2026-12-04: thresholds and review date written. Phase 0.
  - Exercised: `plugin-runbook.test.ts` (all four automations, in CI on #722)
    and `mcp-promo-brake-exercise` (15 of 15 cases).
  - Live after the deploy: the endpoint answered, 3 GPU nodes, 0 jobs in
    flight, utilization 0%. Adding `https://169.254.169.254/mcp` from the CLI
    was refused with 400 and counted as one `ssrf_block`.
  - Brought back inside phase 0: the crawlproof ad for /mcp (active since
    2026-11-25, 101 impressions, 10 clicks, nothing spent) was paused, and a
    Mastodon launch post queued for that evening was cancelled.
  - Directories: `com.profullstack/c0mpute` on the official MCP Registry
    updated to 1.1.0, its description now naming your own MCP servers.
  - The brake cron runs every 15 minutes on dev2; first check clean.
