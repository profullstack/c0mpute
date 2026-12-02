// Zendesk Support with an API token, for one account (<subdomain>.zendesk.com).
// API: https://developer.zendesk.com/api-reference/ (Basic {email}/token:{token}).

import type { ProviderModule } from "./types";
import { arr, basic, cut, EMAIL, labelFrom, limit, matchArg, num, obj, optStr, pick, s, str } from "./shared";

const ticket = (t: any) => ({ ...pick(t, ["id", "subject", "status", "priority", "type", "requester_id", "assignee_id", "tags", "created_at", "updated_at"]), description: cut(t?.description, 4000) });
const tid = (a: Record<string, unknown>) => matchArg(a, "id", /^\d{1,15}$/, "a numeric ticket id");

export const zendesk: ProviderModule = {
  id: "zendesk",
  name: "Zendesk",
  blurb: "Search, read, open and answer Zendesk tickets.",
  apiBase: null,
  base: (f) => `https://${f.subdomain}.zendesk.com/api/v2`,
  hosts: [".zendesk.com"],
  token: { label: "API token", hint: "A Zendesk API token (Admin Center > Apps and integrations > Zendesk API), the agent email it acts as, and your subdomain.", docs: "https://support.zendesk.com/hc/en-us/articles/4408889192858" },
  fields: [
    { key: "subdomain", label: "subdomain", placeholder: "acme (for acme.zendesk.com)" },
    { key: "email", label: "agent email", placeholder: "agent@example.com" },
  ],
  prepare: (token, f) => {
    const email = (f.email ?? "").trim();
    if (!EMAIL.test(email)) throw new Error("email: the Zendesk agent email the token acts as");
    return { secret: token, fields: { subdomain: labelFrom(f.subdomain ?? "", ".zendesk.com", "subdomain"), email } };
  },
  header: (t, f) => ({ authorization: basic(`${f.email ?? ""}/token`, t) }),
  verify: async (c) => {
    const u = (await c.get("/users/me.json"))?.user;
    return u?.id ? (u.name ?? u.email ?? null) : null;
  },
  tags: ["support"],
  actions: [
    {
      action: "search_tickets",
      description: "Search Zendesk tickets, e.g. `status:open priority:high refund`.",
      params: obj({ query: s("Zendesk search query (type:ticket is added)."), per_page: limit(25, 100) }, ["query"]),
      write: false,
      run: async (a, c) => {
        const d = await c.get("/search.json", { query: `type:ticket ${str(a, "query", 1000)}`, per_page: num(a, "per_page", 25, 1, 100), sort_by: "updated_at", sort_order: "desc" });
        return { tickets: arr(d?.results).map(ticket), count: d?.count ?? null };
      },
    },
    {
      action: "list_tickets",
      description: "List recent Zendesk tickets, most recently updated first.",
      params: obj({ per_page: limit(25, 100), after: s("Paging cursor from a previous answer.") }),
      write: false,
      run: async (a, c) => {
        const d = await c.get("/tickets.json", { "page[size]": num(a, "per_page", 25, 1, 100), "page[after]": optStr(a, "after", 300), sort: "-updated_at" });
        return { tickets: arr(d?.tickets).map(ticket), after: d?.meta?.has_more ? d.meta.after_cursor : null };
      },
    },
    {
      action: "get_ticket",
      description: "Read one Zendesk ticket with its latest comments.",
      params: obj({ id: s("Ticket id.") }, ["id"]),
      write: false,
      run: async (a, c) => {
        const id = tid(a);
        const t = (await c.get(`/tickets/${id}.json`))?.ticket;
        const cm = await c.get(`/tickets/${id}/comments.json`, { sort_order: "desc", "page[size]": 10 });
        return { ...ticket(t), comments: arr(cm?.comments).map((x) => ({ ...pick(x, ["id", "author_id", "public", "created_at"]), body: cut(x?.plain_body ?? x?.body, 2000) })) };
      },
    },
    {
      action: "create_ticket",
      description: "Open a new Zendesk ticket.",
      params: obj({ subject: s("Subject."), body: s("First comment (the description)."), priority: s("low, normal, high or urgent.", { enum: ["low", "normal", "high", "urgent"] }), requester_email: s("Requester email (default: you)."), tags: { type: "array", items: { type: "string" }, description: "Tags." } }, ["subject", "body"]),
      write: true,
      run: async (a, c) => {
        const t: Record<string, unknown> = { subject: str(a, "subject", 500), comment: { body: str(a, "body", 60_000) } };
        const p = optStr(a, "priority", 10);
        if (p && ["low", "normal", "high", "urgent"].includes(p)) t.priority = p;
        const r = optStr(a, "requester_email", 300);
        if (r && EMAIL.test(r)) t.requester = { email: r };
        if (Array.isArray(a.tags)) t.tags = a.tags.filter((x) => typeof x === "string").slice(0, 20);
        return ticket((await c.post("/tickets.json", { ticket: t }))?.ticket);
      },
    },
    {
      action: "comment_ticket",
      description: "Add a public reply or an internal note to a Zendesk ticket.",
      params: obj({ id: s("Ticket id."), body: s("Comment text."), public: { type: "boolean", description: "Public reply (default) or internal note (false)." }, status: s("Also set status: open, pending, solved.", { enum: ["open", "pending", "hold", "solved"] }) }, ["id", "body"]),
      write: true,
      run: async (a, c) => {
        const t: Record<string, unknown> = { comment: { body: str(a, "body", 60_000), public: a.public !== false } };
        const st = optStr(a, "status", 10);
        if (st && ["open", "pending", "hold", "solved"].includes(st)) t.status = st;
        return ticket((await c.put(`/tickets/${tid(a)}.json`, { ticket: t }))?.ticket);
      },
    },
  ],
};
