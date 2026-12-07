---
dip: 0054
title: "Grid gateway: API keys with spend caps, allowed models, teams and per-model usage, c0mpute first with a paid fallback"
status: Accepted
authors:
  - riotcoder
created: 2026-12-07
updated: 2026-12-07
implementation: apps/web/src/lib/grid/, apps/web/src/app/api/v1/grid/, node/crates/c0mpute-cli/src/grid_cli.rs
---

## Summary

An API key on c0mpute can carry a policy: a monthly spend cap in USD, a list
of models it may use, a team (org) whose own monthly cap it also counts
against, and a paid-fallback switch. The policy is enforced in the one chat
handler that both `/v1/chat/completions` and `/v1/messages` go through: a
model outside the list is refused with HTTP 403 `model_not_allowed`, a key or
team that has spent its cap with HTTP 429 `spend_cap_reached` /
`org_spend_cap_reached` (with `retry-after` and `x-c0mpute-cap-resets`).
Every answer on a key with a policy is metered per model and provider, so a
team sees what each key spent on what. `c0mpute grid setup` makes a capped
key and points Claude Code (Messages API) and Codex (chat wire) at c0mpute.

## Motivation

Baseten-style "grid" gateways sell one thing on top of inference: a team can
hand keys to people and agents without handing them an open tab. We already
had the router (DIP 0035) and the Messages API (DIP 0052 PR). What was
missing was the control: caps, model lists, teams and per-model accounting.

## Design

Tables (site SQLite, beside `chat_tokens`): `grid_key_policies` (key id =
first 16 hex of the key hash, the same public id `GET /api/v1/keys` shows),
`grid_orgs`, `grid_org_members` (owner, admin, member), `grid_usage`
(scope `key:<id>` or `org:<id>`, month `YYYY-MM` UTC, model, provider,
requests, tokens, cost).

Gate. After sign-in and the hourly rate limit, the handler looks up the
key's policy. No policy: nothing changes (old keys behave as before).
Sessions (the browser) are not gated. A policy lookup that fails returns
503 (fail closed, never "unlimited"). The model checked is the one the chat
handler sees, so on `/v1/messages` a Claude name is already mapped
(`claude-*haiku*` to `auto:fast` and so on): allow `auto:*` for Claude Code.

Caps are checked before a call; an answer's cost is only known at its end,
so the call that crosses the cap finishes and the next one is refused. A cap
of 0 freezes a key without revoking it.

Metering. A JSON answer is read from a clone; a stream is read as it passes
through a TransformStream (no byte is held back or changed). Tokens come
from the usage chunk when the network sends one, else from the size of the
text (4 characters a token). A network answer is costed at the model's
posted network price (`/api/v1/pricing`, default $0.03 / $0.12 per million);
a paid-fallback answer at what was actually charged. Error answers are not
counted.

Paid fallback (house rule: c0mpute first, OpenAI or Claude after). A key
with `fallback: "paid"`, or a body with `c0mpute_fallback: "paid"`, sends
plain text chats through `lib/ai/text.ts` (`aiText`) and so through
`lib/ai/fallback.ts`: c0mpute gets a short first-token wait (20 s, or 40 s
across models), then the paid providers in rotation. The person pays: the
network bills its own tokens, a paid answer is charged 2x its list price
(Infernet usage kind `ai.fallback`) before it is handed over, and only a
person whose balance covers the worst case gets the fallback at all. The
answer carries `x_c0mpute_billed` and `x-c0mpute-provider`. Tool calls,
plugins, resumable runs and moshscript stay on c0mpute (`fallback.ts` is
text only). `c0mpute_fallback: "off"` turns it off per request.

Teams. An owner creates a team with an optional cap; members (added by
account id or DID) attach their own keys to it; usage is recorded under the
key and the team. Owners and admins change the cap; only the owner adds
admins or deletes the team. A member who leaves has their keys detached.

## Surfaces

- API: `GET/POST /api/v1/grid/keys`, `GET/PUT/DELETE /api/v1/grid/keys/<id>`,
  `GET /api/v1/grid/usage?scope=account|key:<id>|org:<id>&month=YYYY-MM`,
  `GET/POST /api/v1/grid/orgs`, `GET/PATCH/DELETE /api/v1/grid/orgs/<id>`,
  `GET/POST/DELETE /api/v1/grid/orgs/<id>/members`. OAuth app keys cannot
  manage policies (they must not raise their own caps).
- MCP: `grid_keys`, `grid_key_create`, `grid_key_policy`, `grid_usage`,
  `grid_orgs`, `grid_org_create`, `grid_org_member_add`.
- CLI: `c0mpute grid setup [--client claude|codex|all] [--cap N]
  [--models ..] [--fallback paid] [--apply]`, `grid keys`, `grid policy`,
  `grid usage`, `grid orgs`, `grid org-create`. Setup writes
  `~/.c0mpute/grid/claude-code.env` (ANTHROPIC_BASE_URL,
  ANTHROPIC_AUTH_TOKEN) and `codex.toml` + `codex.env`; `--apply` also merges
  them into `~/.claude/settings.json` and `~/.codex/config.toml`, backing each
  up first. Files that hold the key are written 0600.

## Not in this DIP

- Paid fallback for tool calls (Claude Code always sends tools). That needs
  a tool-capable passthrough to the provider; until then Claude Code on
  c0mpute runs on the network only, at the network's speed.
- Default caps for new keys and the fallback markup are pricing decisions
  (currently: no default cap, 2x list price).
