// Intercom with an access token. REST API: https://developers.intercom.com/docs/references/rest-api/api.intercom.io/

import type { ProviderModule } from "./types";
import { arr, limit, matchArg, num, obj, optStr, pick, s, str, stripHtml } from "./shared";
import { ToolError } from "../errors";

export const INTERCOM_VERSION = "2.11";
const conv = (x: any) => ({
  ...pick(x, ["id", "state", "open", "read", "priority", "created_at", "updated_at"]),
  title: x?.title ?? null,
  subject: stripHtml(x?.source?.subject, 300),
  first_message: stripHtml(x?.source?.body, 2000),
  author: x?.source?.author ? pick(x.source.author, ["type", "name", "email"]) : null,
});

export const intercom: ProviderModule = {
  id: "intercom",
  name: "Intercom",
  blurb: "Contacts and conversations in Intercom.",
  apiBase: "https://api.intercom.io",
  hosts: ["api.intercom.io"],
  token: { label: "access token", hint: "The access token of an app in your Intercom Developer Hub (Configure > Authentication).", docs: "https://app.intercom.com/a/apps/_/developer-hub" },
  header: (t) => ({ authorization: `Bearer ${t}`, "intercom-version": INTERCOM_VERSION }),
  verify: async (c) => {
    const me = await c.get("/me");
    return me?.app?.name ? `${me.app.name}${me.name ? ` (${me.name})` : ""}` : (me?.name ?? null);
  },
  tags: ["support", "crm"],
  actions: [
    {
      action: "search_contacts",
      description: "Find Intercom contacts by email (exact) or name (contains).",
      params: obj({ email: s("Email address."), name: s("Or: part of the name."), per_page: limit(20, 50) }),
      write: false,
      run: async (a, c) => {
        const email = optStr(a, "email", 300);
        const name = optStr(a, "name", 200);
        if (!email && !name) throw new ToolError("give email or name", 400, "bad_args");
        const query = email ? { field: "email", operator: "=", value: email } : { field: "name", operator: "~", value: name };
        const d = await c.post("/contacts/search", { query, pagination: { per_page: num(a, "per_page", 20, 1, 50) } });
        return arr(d?.data).map((x) => pick(x, ["id", "role", "email", "name", "phone", "created_at", "last_seen_at"]));
      },
    },
    {
      action: "list_conversations",
      description: "List recent Intercom conversations.",
      params: obj({ per_page: limit(20, 50), starting_after: s("Paging cursor from a previous answer.") }),
      write: false,
      run: async (a, c) => {
        const d = await c.get("/conversations", { per_page: num(a, "per_page", 20, 1, 50), starting_after: optStr(a, "starting_after", 300) });
        return { conversations: arr(d?.conversations).map(conv), next: d?.pages?.next?.starting_after ?? null };
      },
    },
    {
      action: "get_conversation",
      description: "Read one Intercom conversation with its latest parts (replies and notes).",
      params: obj({ id: s("Conversation id.") }, ["id"]),
      write: false,
      run: async (a, c) => {
        const x = await c.get(`/conversations/${matchArg(a, "id", /^\d{1,30}$/, "a conversation id")}`, { display_as: "plaintext" });
        return { ...conv(x), parts: arr(x?.conversation_parts?.conversation_parts).slice(-20).map((p) => ({ ...pick(p, ["part_type", "created_at"]), author: p?.author?.name ?? p?.author?.type ?? null, body: stripHtml(p?.body, 2000) })) };
      },
    },
    {
      action: "reply_conversation",
      description: "Reply to an Intercom conversation as an admin (a public comment, or an internal note).",
      params: obj({ id: s("Conversation id."), body: s("Reply text."), note: { type: "boolean", description: "Internal note instead of a reply to the customer." }, admin_id: s("Reply as this admin (default: the token's admin).") }, ["id", "body"]),
      write: true,
      run: async (a, c) => {
        const admin = optStr(a, "admin_id", 30) ?? String((await c.get("/me"))?.id ?? "");
        if (!/^\d{1,30}$/.test(admin)) throw new ToolError("admin_id: could not tell which admin to reply as; pass admin_id", 400, "bad_args");
        const x = await c.post(`/conversations/${matchArg(a, "id", /^\d{1,30}$/, "a conversation id")}/reply`, { message_type: a.note === true ? "note" : "comment", type: "admin", admin_id: admin, body: str(a, "body", 60_000) });
        return conv(x);
      },
    },
  ],
};
