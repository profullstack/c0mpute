# The ChatGPT and Codex plugin

The official remote MCP endpoint is **https://c0mpute.com/api/plugin/mcp**.
It exposes the canonical c0mpute MCP tool catalog after OAuth 2.1 authorization.
**It is not published in OpenAI's plugin directory until OpenAI's portal says it is.**

## Install and use

- ChatGPT: add a custom MCP connector for the URL above (Streamable HTTP, OAuth).
- Codex: `codex mcp add c0mpute --url https://c0mpute.com/api/plugin/mcp`, then `codex mcp login c0mpute`.
- Claude Code: `claude mcp add --transport http c0mpute https://c0mpute.com/api/plugin/mcp`.

The first request advertises `mcp` using the plugin's RFC 9728 metadata.
Sign in, review the full permissions and approve. No API key needs to be pasted.
Disconnect/revoke an existing account:read connection and explicitly authorize
the mcp scope to upgrade; old read-only keys never gain write access silently.

## What it can do

`mcp` uses the exact same authorized dispatcher and live registry as `/api/mcp`,
including hosting CRUD, conversations, model inference, promo media, rentals,
GPU/workload and fleet management, workspaces, sandboxes, databases, live streams,
and all other tools wired into that registry. Discover tools using `tools/list`;
the catalog automatically follows future additions there. Account, operator,
billing, and explicit charge-confirmation checks remain unchanged.
Do not weaken those checks merely to expose a tool.

Example: upload HTML or an MP4 using `hosting_push` with actual inline file bytes
(`base64` for binary, 2 MiB combined decoded limit), select `node: "cloud"` for
free hosting, and poll `hosting_push_status` until live. The returned url is the
public gateway link. Only publish files the person actually authorized.

`account:read` remains restricted to the five existing redacted tools:
`get_fleet`, `get_workloads`, `get_hosted_sites`, `find_gpus`, `get_balance`.
Ordinary API keys retain the old read-only plugin behavior; legacy scope-less
OAuth keys cannot acquire full access through this endpoint. Full keys still work on the original `/api/mcp` as before.

This unifies existing **remote MCP** functionality. CLI-only operations, local
signing-identity operations (e.g. `c0mpute apps mcp`), and the separate tenant
queue MCP do not magically become remote tools; each needs its own supported,
authenticated service integration to achieve full CLI/REST parity.

## Build the ZIP

    node scripts/openai-plugin.mjs integrations/openai-plugin

The script has no dependencies and nothing specific to c0mpute, so another
product can copy it with its own `plugin.json`, `mcp.json` and icon. CI runs it
on every change and keeps the ZIP for a day.

When a change to the plugin lands on master, the same ZIP is also attached to a GitHub release
tagged `openai-plugin-v<version>` (the `version` in `plugin.json`), so the exact file that was
uploaded can be fetched again later. Raise `version` in `plugin.json` for a new submission;
without that the asset of the current version is replaced.

Every review case, positive and negative, must say which tools it may trigger and what a
correct answer does; the packager refuses a case without them. The cases still need observed
results recorded from the reviewer account before submission.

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
