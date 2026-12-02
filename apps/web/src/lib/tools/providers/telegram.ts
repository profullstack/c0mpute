// Telegram with a bot token from @BotFather. Bot API: https://core.telegram.org/bots/api
// Telegram has no header auth: the token is part of the URL path, so it is
// kept out of every message (Client scrubs it) and the host is pinned.

import { ToolError } from "../errors";
import type { ProviderModule } from "./types";
import type { Client } from "./shared";
import { arr, limit, num, obj, optStr, pick, s, str } from "./shared";

const TOKEN = /^\d{3,20}:[A-Za-z0-9_-]{20,100}$/;
const CHAT = /^(-?\d{1,20}|@[A-Za-z0-9_]{4,64})$/;

async function bot(c: Client, method: string, body: Record<string, unknown> = {}) {
  const r = await c.req("POST", `https://api.telegram.org/bot${c.secret}/${method}`, { body, ok: [400] });
  const d = r.data;
  if (d?.ok !== true) throw new ToolError(`Telegram: ${String(d?.description ?? "request failed").slice(0, 300)}`, 400, "upstream");
  return d.result;
}
const chat = (a: Record<string, unknown>) => {
  const v = str(a, "chat_id", 80);
  if (!CHAT.test(v)) throw new ToolError("chat_id: a numeric chat id or @channelusername", 400, "bad_args");
  return v;
};
const message = (m: any) => ({ ...pick(m, ["message_id", "date", "text", "caption"]), chat: m?.chat ? pick(m.chat, ["id", "type", "title", "username"]) : null, from: m?.from?.username ?? m?.from?.first_name ?? null });

export const telegram: ProviderModule = {
  id: "telegram",
  name: "Telegram",
  blurb: "Send and read bot messages.",
  apiBase: "https://api.telegram.org",
  hosts: ["api.telegram.org"],
  token: {
    label: "bot token",
    hint: "The token @BotFather gave you (123456789:AA...). Add the bot to the chats it should post in.",
    docs: "https://t.me/BotFather",
  },
  prepare: (token, f) => {
    if (!TOKEN.test(token)) throw new Error("token: a Telegram bot token looks like 123456789:AA... (from @BotFather)");
    return { secret: token, fields: f };
  },
  header: () => ({}),
  verify: async (c) => {
    const me = await bot(c, "getMe");
    return me?.username ? `@${me.username}` : null;
  },
  tags: ["chat"],
  actions: [
    {
      action: "get_updates",
      description: "Read recent messages and events sent to the bot (only while no webhook is set).",
      params: obj({ limit: limit(20, 100), offset: { type: "integer", description: "Return updates after this update_id - 1 (paging)." } }),
      write: false,
      run: async (a, c) =>
        arr(await bot(c, "getUpdates", { limit: num(a, "limit", 20, 1, 100), timeout: 0, ...(typeof a.offset === "number" ? { offset: Math.floor(a.offset) } : {}) })).map((u) => ({ update_id: u.update_id, message: u.message || u.channel_post ? message(u.message ?? u.channel_post) : null })),
    },
    {
      action: "get_chat",
      description: "Read a chat's details: title, type, username, description.",
      params: obj({ chat_id: s("Chat id (number) or @channelusername.") }, ["chat_id"]),
      write: false,
      run: async (a, c) => pick(await bot(c, "getChat", { chat_id: chat(a) }), ["id", "type", "title", "username", "description", "first_name"]),
    },
    {
      action: "send_message",
      description: "Send a text message from the bot to a chat.",
      params: obj({ chat_id: s("Chat id (number) or @channelusername."), text: s("Message text (up to 4096 characters)."), parse_mode: s("MarkdownV2 or HTML (optional).", { enum: ["MarkdownV2", "HTML"] }), reply_to_message_id: { type: "integer", description: "Reply to this message." } }, ["chat_id", "text"]),
      write: true,
      run: async (a, c) => {
        const body: Record<string, unknown> = { chat_id: chat(a), text: str(a, "text", 4096) };
        const pm = optStr(a, "parse_mode", 20);
        if (pm === "MarkdownV2" || pm === "HTML") body.parse_mode = pm;
        if (typeof a.reply_to_message_id === "number") body.reply_parameters = { message_id: Math.floor(a.reply_to_message_id) };
        return message(await bot(c, "sendMessage", body));
      },
    },
  ],
};
