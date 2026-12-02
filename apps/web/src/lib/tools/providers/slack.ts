// More Slack actions on the Slack connection (Web API: https://docs.slack.dev/reference/methods).
// Slack answers HTTP 200 with { ok: false, error } on failure; mapped here.

import type { Extension } from "./types";
import type { Client } from "./shared";
import { ToolError } from "../errors";
import { arr, limit, matchArg, num, obj, optStr, pick, s, str } from "./shared";

const AUTH = ["invalid_auth", "not_authed", "account_inactive", "token_revoked", "token_expired"];
async function call(c: Client, method: string, query?: Record<string, unknown>, body?: Record<string, unknown>) {
  const r = body ? await c.req("POST", `/${method}`, { body, headers: { "content-type": "application/json; charset=utf-8" } }) : await c.req("GET", `/${method}`, { query });
  const d = r.data;
  if (d?.ok !== true) {
    const err = String(d?.error ?? "unknown_error");
    if (err === "ratelimited") throw new ToolError("Slack: rate limited", 429, "rate_limited", Number(r.headers.get("retry-after")) || 30);
    if (AUTH.includes(err)) throw new ToolError(`Slack: connection token rejected (${err}); reconnect it at https://c0mpute.com/account/connections`, 401, "auth");
    if (err === "missing_scope") throw new ToolError(`Slack: permission denied (missing_scope${d?.needed ? `: needs ${d.needed}` : ""})`, 403, "forbidden");
    throw new ToolError(`Slack: ${err}${err === "not_in_channel" ? " (invite the bot to the channel first)" : ""}`, 400, "upstream");
  }
  return d;
}
const CHANNEL = /^[CGD][A-Z0-9]{6,20}$/;

export const slackMore: Extension = {
  id: "slack",
  hosts: ["slack.com"],
  tags: ["chat"],
  actions: [
    {
      action: "read_history",
      description: "Read recent messages in a Slack channel the bot is in, newest first.",
      params: obj({ channel: s("Channel id (C0123...)."), limit: limit(30, 200), cursor: s("Paging cursor from a previous answer.") }, ["channel"]),
      write: false,
      run: async (a, c) => {
        const d = await call(c, "conversations.history", { channel: matchArg(a, "channel", CHANNEL, "a channel id like C0123ABC"), limit: num(a, "limit", 30, 1, 200), cursor: optStr(a, "cursor", 500) });
        return { messages: arr(d.messages).map((m) => pick(m, ["ts", "user", "text", "thread_ts", "reply_count", "subtype"])), next: d.response_metadata?.next_cursor || null };
      },
    },
    {
      action: "list_users",
      description: "List people in the Slack workspace (id, name, real name, title; bots and deleted users left out).",
      params: obj({ limit: limit(100, 500), cursor: s("Paging cursor from a previous answer.") }),
      write: false,
      run: async (a, c) => {
        const d = await call(c, "users.list", { limit: num(a, "limit", 100, 1, 500), cursor: optStr(a, "cursor", 500) });
        return { users: arr(d.members).filter((u) => !u.deleted && !u.is_bot && u.id !== "USLACKBOT").map((u) => ({ id: u.id, name: u.name, real_name: u.real_name ?? u.profile?.real_name ?? null, title: u.profile?.title || null, tz: u.tz ?? null })), next: d.response_metadata?.next_cursor || null };
      },
    },
    {
      action: "add_reaction",
      description: "Add an emoji reaction to a Slack message.",
      params: obj({ channel: s("Channel id."), timestamp: s("The message's ts."), name: s("Emoji name without colons, e.g. white_check_mark.") }, ["channel", "timestamp", "name"]),
      write: true,
      run: async (a, c) => {
        await call(c, "reactions.add", undefined, { channel: matchArg(a, "channel", CHANNEL, "a channel id"), timestamp: matchArg(a, "timestamp", /^\d{6,12}\.\d{1,8}$/, "a message ts like 1700000000.123456"), name: str(a, "name", 100).replace(/:/g, "") });
        return { ok: true };
      },
    },
  ],
};
