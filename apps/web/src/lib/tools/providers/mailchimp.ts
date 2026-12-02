// Mailchimp Marketing with an API key. The key ends in its data center
// (...-us21), which names the API host: https://<dc>.api.mailchimp.com/3.0
// API: https://mailchimp.com/developer/marketing/api/

import { createHash } from "node:crypto";
import type { ProviderModule } from "./types";
import { ToolError } from "../errors";
import { arr, basic, EMAIL, limit, matchArg, num, obj, optStr, pick, record, s, str } from "./shared";

const list = (a: Record<string, unknown>) => matchArg(a, "list_id", /^[a-z0-9]{5,20}$/, "an audience (list) id");

export const mailchimp: ProviderModule = {
  id: "mailchimp",
  name: "Mailchimp",
  blurb: "Audiences, members and campaign reports in Mailchimp.",
  apiBase: null,
  base: (f) => `https://${f.dc}.api.mailchimp.com/3.0`,
  hosts: [".api.mailchimp.com"],
  token: { label: "API key", hint: "A Mailchimp API key (it ends in your data center, like -us21).", docs: "https://us1.admin.mailchimp.com/account/api/" },
  prepare: (token) => {
    const m = /-([a-z]{2,4}\d{1,3})$/.exec(token);
    if (!m) throw new Error("token: a Mailchimp API key ends in its data center, like ...-us21");
    return { secret: token, fields: { dc: m[1] } };
  },
  header: (t) => ({ authorization: basic("c0mpute", t) }),
  verify: async (c) => (await c.get("/", { fields: "account_name,login_id" }))?.account_name ?? null,
  tags: ["email", "marketing"],
  actions: [
    {
      action: "list_audiences",
      description: "List Mailchimp audiences (lists) with member counts.",
      params: obj({ count: limit(25, 100) }),
      write: false,
      run: async (a, c) => arr((await c.get("/lists", { count: num(a, "count", 25, 1, 100), fields: "lists.id,lists.name,lists.stats.member_count,lists.date_created" }))?.lists).map((l) => ({ id: l?.id, name: l?.name, members: l?.stats?.member_count ?? null, created: l?.date_created })),
    },
    {
      action: "list_campaigns",
      description: "List Mailchimp campaigns, newest first.",
      params: obj({ status: s("save, paused, schedule, sending or sent."), count: limit(20, 100) }),
      write: false,
      run: async (a, c) => {
        const st = optStr(a, "status", 10);
        const d = await c.get("/campaigns", { count: num(a, "count", 20, 1, 100), status: st && /^(save|paused|schedule|sending|sent)$/.test(st) ? st : undefined, sort_field: "create_time", sort_dir: "DESC" });
        return arr(d?.campaigns).map((x) => ({ id: x?.id, status: x?.status, subject: x?.settings?.subject_line ?? null, title: x?.settings?.title ?? null, send_time: x?.send_time || null, emails_sent: x?.emails_sent ?? null, list_id: x?.recipients?.list_id ?? null }));
      },
    },
    {
      action: "get_campaign_report",
      description: "Read a sent campaign's report: sends, opens, clicks, bounces, unsubscribes.",
      params: obj({ campaign_id: s("Campaign id.") }, ["campaign_id"]),
      write: false,
      run: async (a, c) => {
        const r = await c.get(`/reports/${matchArg(a, "campaign_id", /^[a-z0-9]{5,20}$/, "a campaign id")}`);
        return { ...pick(r, ["id", "campaign_title", "subject_line", "emails_sent", "unsubscribed", "send_time"]), opens: r?.opens ? pick(r.opens, ["opens_total", "unique_opens", "open_rate"]) : null, clicks: r?.clicks ? pick(r.clicks, ["clicks_total", "unique_clicks", "click_rate"]) : null, bounces: r?.bounces ?? null };
      },
    },
    {
      action: "get_member",
      description: "Look up one email address in a Mailchimp audience.",
      params: obj({ list_id: s("Audience (list) id."), email: s("Email address.") }, ["list_id", "email"]),
      write: false,
      run: async (a, c) => {
        const email = str(a, "email", 300).toLowerCase();
        const r = await c.get(`/lists/${list(a)}/members/${createHash("md5").update(email).digest("hex")}`);
        return pick(r, ["id", "email_address", "status", "merge_fields", "tags", "timestamp_opt", "last_changed"]);
      },
    },
    {
      action: "upsert_member",
      description: "Add an email address to a Mailchimp audience, or update it if it is already there.",
      params: obj({ list_id: s("Audience (list) id."), email: s("Email address."), status: s("subscribed, pending (double opt-in) or unsubscribed; used for new members (default pending).", { enum: ["subscribed", "pending", "unsubscribed"] }), merge_fields: { type: "object", description: "Merge fields, e.g. { FNAME: \"Ada\" }.", additionalProperties: true } }, ["list_id", "email"]),
      write: true,
      run: async (a, c) => {
        const email = str(a, "email", 300).toLowerCase();
        if (!EMAIL.test(email)) throw new ToolError("email must be an email address", 400, "bad_args");
        const st = optStr(a, "status", 15);
        const body: Record<string, unknown> = { email_address: email, status_if_new: st && ["subscribed", "pending", "unsubscribed"].includes(st) ? st : "pending" };
        const mf = record(a, "merge_fields");
        if (mf) body.merge_fields = mf;
        return pick(await c.put(`/lists/${list(a)}/members/${createHash("md5").update(email).digest("hex")}`, body), ["id", "email_address", "status", "last_changed"]);
      },
    },
  ],
};
