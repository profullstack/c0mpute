// Discord with a bot token. HTTP API v10: https://discord.com/developers/docs/reference
// (Authorization: Bot <token>).

import type { ProviderModule } from "./types";
import { arr, limit, matchArg, num, obj, pick, s, str } from "./shared";

const SNOWFLAKE = /^\d{5,25}$/;
const sf = (a: Record<string, unknown>, k: string) => matchArg(a, k, SNOWFLAKE, "a Discord id (digits)");
const msg = (m: any) => ({ ...pick(m, ["id", "content", "timestamp", "edited_timestamp"]), author: m?.author?.username ?? null, attachments: arr(m?.attachments).length });

export const discord: ProviderModule = {
  id: "discord",
  name: "Discord",
  blurb: "Servers, channels and messages through your bot.",
  apiBase: "https://discord.com/api/v10",
  hosts: ["discord.com"],
  token: {
    label: "bot token",
    hint: "Your application's bot token (Bot tab). Invite the bot to the server with View Channels, Read Message History and Send Messages; reading message text needs the Message Content intent.",
    docs: "https://discord.com/developers/applications",
  },
  header: (t) => ({ authorization: `Bot ${t}` }),
  verify: async (c) => {
    const u = await c.get("/users/@me");
    return u?.username ? `${u.username} (bot)` : null;
  },
  tags: ["chat"],
  actions: [
    {
      action: "list_guilds",
      description: "List the Discord servers (guilds) the bot is in.",
      params: obj({ limit: limit(100, 200) }),
      write: false,
      run: async (a, c) => arr(await c.get("/users/@me/guilds", { limit: num(a, "limit", 100, 1, 200) })).map((g) => pick(g, ["id", "name", "owner", "approximate_member_count"])),
    },
    {
      action: "list_channels",
      description: "List channels in a Discord server (text, voice, categories).",
      params: obj({ guild_id: s("Server (guild) id.") }, ["guild_id"]),
      write: false,
      run: async (a, c) => arr(await c.get(`/guilds/${sf(a, "guild_id")}/channels`)).slice(0, 500).map((ch) => pick(ch, ["id", "name", "type", "parent_id", "topic", "position"])),
    },
    {
      action: "read_messages",
      description: "Read recent messages in a Discord channel, newest first.",
      params: obj({ channel_id: s("Channel id."), limit: limit(50, 100), before: s("Only messages before this message id (paging).") }, ["channel_id"]),
      write: false,
      run: async (a, c) => {
        const before = typeof a.before === "string" && a.before ? sf(a, "before") : undefined;
        return arr(await c.get(`/channels/${sf(a, "channel_id")}/messages`, { limit: num(a, "limit", 50, 1, 100), before })).map(msg);
      },
    },
    {
      action: "send_message",
      description: "Send a message to a Discord channel as the bot.",
      params: obj({ channel_id: s("Channel id."), content: s("Message text (up to 2000 characters)."), reply_to: s("Reply to this message id.") }, ["channel_id", "content"]),
      write: true,
      run: async (a, c) => {
        const body: Record<string, unknown> = { content: str(a, "content", 2000), allowed_mentions: { parse: [] } };
        if (typeof a.reply_to === "string" && a.reply_to) body.message_reference = { message_id: sf(a, "reply_to") };
        return msg(await c.post(`/channels/${sf(a, "channel_id")}/messages`, body));
      },
    },
  ],
};
