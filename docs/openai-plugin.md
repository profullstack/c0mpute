# The ChatGPT and Codex plugin

Issue #841. It lets someone ask ChatGPT or Codex about their c0mpute account.
**It is not published until OpenAI's portal says it is.**

## What it can do

Five tools at `https://c0mpute.com/api/plugin/mcp`, all read only:

| Tool | Answers |
|---|---|
| `get_fleet` | which of your nodes are online, and what they earned |
| `get_workloads` | machines and GPUs you rent, and fine-tuning jobs |
| `get_hosted_sites` | websites you host |
| `find_gpus` | cloud GPUs available now, with prices |
| `get_balance` | your spendable balance |

It is not `/api/mcp`, which can rent machines, run commands and spend money.
Signing in to the plugin grants the `account:read` scope alone, which no other
route accepts. Each result is built from a list of named fields
(`apps/web/src/lib/plugin/mcp.ts`), because a rental's own record contains its
login password. Keep both when adding a tool.

`find_gpus` is marked `openWorldHint: true`: it reads live listings from
outside marketplaces. The other four read only the person's own account.

## Build the ZIP

    node scripts/openai-plugin.mjs integrations/openai-plugin

The script has no dependencies and nothing specific to c0mpute, so another
product can copy it with its own `plugin.json`, `mcp.json` and icon. CI runs it
on every change and keeps the ZIP for a day.

## Submit it

These need someone with owner or Apps Management write access at OpenAI:

1. Verify Profullstack, Inc. as a business in the organization settings.
2. Make a c0mpute account for OpenAI's reviewers: password sign-in, no second
   factor, no CoinPay link, sample data only. Enter it in the portal's review
   details, never in the ZIP.
3. Record a short video of the test cases and put its link in `plugin.json` as
   `review.demo_recording_url`.
4. Upload the ZIP at platform.openai.com. The portal shows a domain token: set
   it as `C0MPUTE_OPENAI_APPS_CHALLENGE` in the site's environment, which serves
   it at `/.well-known/openai-apps-challenge`.
5. Connect the server, scan the tools, fix anything it reports, submit.
6. Publish once approved.
