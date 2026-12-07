# Anthropic Messages API on c0mpute (`/v1/messages`)

`POST https://c0mpute.com/v1/messages` takes a request in the Anthropic
Messages shape and answers in that shape (JSON or SSE), running it on the
c0mpute network. Any client with an Anthropic base-URL setting works with a
c0mpute key and nothing else.

```sh
# Coding agents that read these variables
export ANTHROPIC_BASE_URL=https://c0mpute.com
export ANTHROPIC_AUTH_TOKEN=c0k_...   # or ANTHROPIC_API_KEY (sent as x-api-key)
```

```sh
curl https://c0mpute.com/v1/messages \
  -H "x-api-key: $C0MPUTE_KEY" -H "anthropic-version: 2023-06-01" -H "content-type: application/json" \
  -d '{"model":"claude-sonnet-4-5","max_tokens":256,"messages":[{"role":"user","content":"hi"}]}'
```

## Models

| requested | runs as |
|---|---|
| any `claude-*haiku*` | `auto:fast` (model router, DIP 0035) |
| any other `claude-*` (sonnet, unknown) | `auto:standard` |
| any `claude-*opus*` | `auto:high` |
| a c0mpute model id (`qwen2.5-coder:14b`, `auto:max`, `expert:<slug>`) | that model |

The response's `model` is the model that actually answered, and routed
answers carry the `x-c0mpute-route` header.

## What is translated

- `system` (string or text blocks), text blocks, `tool_use` and
  `tool_result` (including `is_error`), client `tools` with `input_schema`,
  `tool_choice` (`auto`, `any`, `tool`, `none`, `disable_parallel_tool_use`),
  `max_tokens`, `temperature`, `top_p`, `stop_sequences`, `stream`.
- Streaming emits `message_start`, `content_block_start/delta/stop` for text
  (`text_delta`) and tool calls (`input_json_delta`), `message_delta` with
  `stop_reason` and output tokens, `message_stop`, and `ping` while the
  network is working.
- Not translated: images and documents (replaced by a note: the models read
  text), `thinking` blocks (dropped), Anthropic-hosted tools such as web
  search (left out).

`POST /v1/messages/count_tokens` returns an estimate (about 4 characters a
token).

Billing, free queries, rate limits, routing and errors are exactly
`/v1/chat/completions`'; errors come back in the Messages error envelope
(`{"type":"error","error":{"type":"rate_limit_error",...}}`).

Code: `apps/web/src/lib/chat/anthropic.ts`, `apps/web/src/app/v1/messages/`.
