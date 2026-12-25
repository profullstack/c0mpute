// Provider modules: request shape, auth header, host allowlist and error
// mapping per provider, against a mocked fetch. Fixture credentials are built
// at runtime and look nothing like real tokens (secret scanners run on every ref).

import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import type { Sql } from "../../chat/store";
import { EXTENSIONS, MODULES, MODULE_IDS } from "./index";
import { clientFor, moduleExecutor, moduleToolDefs } from "./run";
import { fit, hostAllowed, labelFrom, retryAfterSeconds } from "./shared";
import { PROVIDERS, providerStatus, type ProviderId } from "../providers";
import { publicTool, toolByName, toolEnabled, TOOLS } from "../catalog";
import { createTokenConnection, verifyToken } from "../connections";
import { createToolStore } from "../store";
import { ToolError } from "../errors";

const fake = (n: string) => ["fixture", "cred", n].join("-");
const noEnv = (_: string) => "";
const lookup = async () => ["93.184.216.34"];
const b64 = (s: string) => Buffer.from(s).toString("base64");

type Rec = { url: string; method: string; headers: Record<string, string>; body: any };
function mockFetch(reply: (r: Rec) => Response) {
  const calls: Rec[] = [];
  const f = (async (u: string | URL, init?: RequestInit) => {
    const raw = init?.body;
    let body: any = raw;
    if (typeof raw === "string") {
      try {
        body = JSON.parse(raw);
      } catch {}
    }
    const r = { url: String(u), method: (init?.method ?? "GET").toUpperCase(), headers: Object.fromEntries(new Headers(init?.headers).entries()), body };
    calls.push(r);
    return reply(r);
  }) as unknown as typeof fetch;
  return { f, calls };
}

type Case = {
  provider: ProviderId;
  token?: string;
  fields?: Record<string, string>;
  action: string;
  args: Record<string, unknown>;
  method: string;
  url: string | RegExp;
  auth: (h: Record<string, string>, secret: string) => boolean;
  reply: unknown;
  body?: (b: any) => void;
  check?: (r: any) => void;
};

const bearer = (h: Record<string, string>, t: string) => h.authorization === `Bearer ${t}`;
const ZONE = "0123456789abcdef".repeat(2);
const TG = `123456789:${"Ab_".repeat(12)}`;
const TRELLO_KEY = "ab".repeat(16);
const TRELLO_TOKEN = "Tq".repeat(32);
const MC = `${"f".repeat(32)}-us21`;

const CAP = `CAP-${"A1".repeat(12)}`;

const CASES: Case[] = [
  { provider: "capsolver", token: CAP, action: "solve", args: { kind: "turnstile", website_url: "https://my.site/login", site_key: "0x4AAA", action: "login" }, method: "POST", url: "https://api.capsolver.com/createTask", auth: (h) => !h.authorization, reply: { errorId: 0, status: "ready", taskId: "t1", solution: { token: "tok", userAgent: "UA" } }, body: (b) => expect(b).toEqual({ clientKey: CAP, task: { type: "AntiTurnstileTaskProxyLess", websiteURL: "https://my.site/login", websiteKey: "0x4AAA", metadata: { action: "login" } } }), check: (r) => expect(r).toMatchObject({ kind: "turnstile", solution: "tok", user_agent: "UA" }) },
  { provider: "nopecha", action: "balance", args: {}, method: "GET", url: "https://api.nopecha.com/v1/status", auth: (h, t) => h.authorization === `Bearer ${t}`, reply: { plan: "Starter", status: "Active", credit: 1999, quota: 2000 }, check: (r) => expect(r).toEqual({ plan: "Starter", status: "Active", credit: 1999, quota: 2000 }) },
  { provider: "gitlab", action: "list_issues", args: { project: "grp/app", state: "opened" }, method: "GET", url: /^https:\/\/gitlab\.com\/api\/v4\/projects\/grp%2Fapp\/issues\?state=opened&per_page=20$/, auth: (h, t) => h["private-token"] === t, reply: [{ iid: 3, title: "Bug", state: "opened", author: { username: "ada" }, assignees: [] }], check: (r) => expect(r[0]).toMatchObject({ iid: 3, author: "ada" }) },
  { provider: "gitlab", action: "comment_issue", args: { project: "42", iid: 7, body: "on it" }, method: "POST", url: "https://gitlab.com/api/v4/projects/42/issues/7/notes", auth: (h, t) => h["private-token"] === t, reply: { id: 9, created_at: "x" }, body: (b) => expect(b).toEqual({ body: "on it" }) },
  { provider: "discord", action: "send_message", args: { channel_id: "112233445566", content: "hi" }, method: "POST", url: "https://discord.com/api/v10/channels/112233445566/messages", auth: (h, t) => h.authorization === `Bot ${t}`, reply: { id: "1", content: "hi", author: { username: "bot" } }, body: (b) => expect(b).toMatchObject({ content: "hi", allowed_mentions: { parse: [] } }) },
  { provider: "discord", action: "read_messages", args: { channel_id: "112233445566", limit: 500 }, method: "GET", url: "https://discord.com/api/v10/channels/112233445566/messages?limit=100", auth: (h, t) => h.authorization === `Bot ${t}`, reply: [{ id: "1", content: "yo", author: { username: "u" } }] },
  { provider: "telegram", token: TG, action: "send_message", args: { chat_id: "-1001234", text: "hello" }, method: "POST", url: `https://api.telegram.org/bot${TG}/sendMessage`, auth: (h) => !h.authorization, reply: { ok: true, result: { message_id: 5, date: 1, text: "hello", chat: { id: -1001234, type: "group" } } }, body: (b) => expect(b).toEqual({ chat_id: "-1001234", text: "hello" }), check: (r) => expect(r.message_id).toBe(5) },
  { provider: "linear", action: "list_teams", args: {}, method: "POST", url: "https://api.linear.app/graphql", auth: (h, t) => h.authorization === t, reply: { data: { teams: { nodes: [{ id: "t1", key: "ENG", name: "Eng" }] } } }, body: (b) => expect(b.query).toContain("teams"), check: (r) => expect(r[0].key).toBe("ENG") },
  { provider: "jira", fields: { site: "https://Acme.atlassian.net/", email: "me@acme.test" }, action: "search_issues", args: { jql: "project = ENG", max_results: 500 }, method: "GET", url: /^https:\/\/acme\.atlassian\.net\/rest\/api\/3\/search\/jql\?jql=project\+%3D\+ENG&maxResults=100&fields=/, auth: (h, t) => h.authorization === `Basic ${b64(`me@acme.test:${t}`)}`, reply: { issues: [{ key: "ENG-1", fields: { summary: "S", status: { name: "To Do" } } }] }, check: (r) => expect(r.issues[0]).toMatchObject({ key: "ENG-1", status: "To Do" }) },
  { provider: "jira", fields: { site: "acme", email: "me@acme.test" }, action: "create_issue", args: { project_key: "ENG", summary: "New", description: "line one\nline two" }, method: "POST", url: "https://acme.atlassian.net/rest/api/3/issue", auth: (h) => h.authorization.startsWith("Basic "), reply: { id: "1", key: "ENG-2" }, body: (b) => expect(b.fields.description.content.length).toBe(2), check: (r) => expect(r.url).toBe("https://acme.atlassian.net/browse/ENG-2") },
  { provider: "confluence", fields: { site: "acme", email: "me@acme.test" }, action: "get_page", args: { page_id: "123" }, method: "GET", url: "https://acme.atlassian.net/wiki/api/v2/pages/123?body-format=storage", auth: (h) => h.authorization.startsWith("Basic "), reply: { id: "123", title: "T", body: { storage: { value: "<p>Hello <b>world</b></p>" } } }, check: (r) => expect(r.text).toBe("Hello world") },
  { provider: "asana", action: "list_tasks", args: { project: "1200" }, method: "GET", url: /^https:\/\/app\.asana\.com\/api\/1\.0\/tasks\?project=1200&completed_since=now&limit=50&opt_fields=/, auth: bearer, reply: { data: [{ gid: "1", name: "Do", assignee: { name: "Ada" } }], next_page: { offset: "o2" } }, check: (r) => expect(r).toMatchObject({ next: "o2", tasks: [{ gid: "1", assignee: "Ada" }] }) },
  { provider: "asana", action: "create_task", args: { name: "X", project: "1200" }, method: "POST", url: /^https:\/\/app\.asana\.com\/api\/1\.0\/tasks\?opt_fields=/, auth: bearer, reply: { data: { gid: "9", name: "X" } }, body: (b) => expect(b).toEqual({ data: { name: "X", projects: ["1200"] } }) },
  { provider: "trello", token: TRELLO_TOKEN, fields: { key: TRELLO_KEY }, action: "list_boards", args: {}, method: "GET", url: "https://api.trello.com/1/members/me/boards?filter=open&fields=name%2CshortUrl%2CdateLastActivity", auth: (h) => h.authorization === `OAuth oauth_consumer_key="${TRELLO_KEY}", oauth_token="${TRELLO_TOKEN}"`, reply: [{ id: "b1", name: "Road" }] },
  { provider: "clickup", action: "get_task", args: { task_id: "abc123" }, method: "GET", url: "https://api.clickup.com/api/v2/task/abc123", auth: (h, t) => h.authorization === t, reply: { id: "abc123", name: "T", status: { status: "open" } }, check: (r) => expect(r.status).toBe("open") },
  { provider: "airtable", action: "list_records", args: { base_id: "appABCDEFGHIJKLMN", table: "Tasks" }, method: "GET", url: "https://api.airtable.com/v0/appABCDEFGHIJKLMN/Tasks?pageSize=50", auth: bearer, reply: { records: [{ id: "rec1", fields: { Name: "a" } }], offset: "o" } },
  { provider: "hubspot", action: "search_contacts", args: { query: "ada" }, method: "POST", url: "https://api.hubapi.com/crm/v3/objects/contacts/search", auth: bearer, reply: { total: 1, results: [{ id: "1", properties: { email: "a@b.test" } }] }, body: (b) => expect(b).toMatchObject({ query: "ada", limit: 20 }) },
  { provider: "shopify", fields: { shop: "acme.myshopify.com" }, action: "list_orders", args: { first: 5 }, method: "POST", url: "https://acme.myshopify.com/admin/api/2026-10/graphql.json", auth: (h, t) => h["x-shopify-access-token"] === t, reply: { data: { orders: { nodes: [{ id: "gid://shopify/Order/1", name: "#1001", totalPriceSet: { shopMoney: { amount: "10.00", currencyCode: "USD" } } }], pageInfo: { hasNextPage: false } } } }, body: (b) => expect(b.variables.first).toBe(5), check: (r) => expect(r.items[0].total).toBe("10.00 USD") },
  { provider: "zendesk", fields: { subdomain: "acme", email: "agent@acme.test" }, action: "create_ticket", args: { subject: "Help", body: "It broke", priority: "high" }, method: "POST", url: "https://acme.zendesk.com/api/v2/tickets.json", auth: (h, t) => h.authorization === `Basic ${b64(`agent@acme.test/token:${t}`)}`, reply: { ticket: { id: 77, subject: "Help", status: "new" } }, body: (b) => expect(b.ticket).toMatchObject({ subject: "Help", priority: "high", comment: { body: "It broke" } }) },
  { provider: "intercom", action: "list_conversations", args: {}, method: "GET", url: "https://api.intercom.io/conversations?per_page=20", auth: (h, t) => bearer(h, t) && h["intercom-version"] === "2.11", reply: { conversations: [{ id: "1", state: "open", source: { body: "<p>hi</p>" } }] }, check: (r) => expect(r.conversations[0].first_message).toBe("hi") },
  { provider: "cloudflare", action: "list_dns_records", args: { zone_id: ZONE, type: "a" }, method: "GET", url: `https://api.cloudflare.com/client/v4/zones/${ZONE}/dns_records?type=A&per_page=100&page=1`, auth: bearer, reply: { success: true, result: [{ id: "r", type: "A", name: "x.test", content: "1.2.3.4" }], result_info: { total_count: 1 } } },
  { provider: "cloudflare", action: "purge_cache", args: { zone_id: ZONE, everything: true }, method: "POST", url: `https://api.cloudflare.com/client/v4/zones/${ZONE}/purge_cache`, auth: bearer, reply: { success: true, result: { id: "p" } }, body: (b) => expect(b).toEqual({ purge_everything: true }) },
  { provider: "vercel", fields: { team_id: "team_abcdef12" }, action: "list_deployments", args: { limit: 3 }, method: "GET", url: "https://api.vercel.com/v6/deployments?teamId=team_abcdef12&limit=3", auth: bearer, reply: { deployments: [{ uid: "dpl_1", url: "x.vercel.app", state: "READY" }] }, check: (r) => expect(r[0].url).toBe("https://x.vercel.app") },
  { provider: "sentry", fields: { region: "de" }, action: "list_issues", args: { org: "acme" }, method: "GET", url: /^https:\/\/de\.sentry\.io\/api\/0\/organizations\/acme\/issues\/\?query=is%3Aunresolved&statsPeriod=14d&limit=25&sort=date$/, auth: bearer, reply: [{ id: "1", title: "TypeError", project: { slug: "web" } }] },
  { provider: "pagerduty", action: "list_incidents", args: {}, method: "GET", url: /^https:\/\/api\.pagerduty\.com\/incidents\?statuses%5B%5D=triggered&statuses%5B%5D=acknowledged&limit=25/, auth: (h, t) => h.authorization === `Token token=${t}` && h.accept.includes("pagerduty"), reply: { incidents: [{ id: "P1", title: "down", service: { summary: "api" } }], more: false } },
  { provider: "pagerduty", action: "update_incident", args: { id: "PT4KHLK", status: "acknowledged", from_email: "oncall@acme.test" }, method: "PUT", url: "https://api.pagerduty.com/incidents/PT4KHLK", auth: (h) => h.from === "oncall@acme.test", reply: { incident: { id: "PT4KHLK", status: "acknowledged" } }, body: (b) => expect(b).toEqual({ incident: { type: "incident_reference", status: "acknowledged" } }) },
  { provider: "mailchimp", token: MC, action: "list_audiences", args: {}, method: "GET", url: /^https:\/\/us21\.api\.mailchimp\.com\/3\.0\/lists\?count=25/, auth: (h, t) => h.authorization === `Basic ${b64(`c0mpute:${t}`)}`, reply: { lists: [{ id: "l1", name: "News", stats: { member_count: 3 } }] }, check: (r) => expect(r[0].members).toBe(3) },
  { provider: "supabase", action: "list_projects", args: {}, method: "GET", url: "https://api.supabase.com/v1/projects", auth: bearer, reply: [{ id: "abcdefghijklmnopqrst", name: "app", region: "us-east-1", status: "ACTIVE_HEALTHY" }], check: (r) => expect(r[0].ref).toBe("abcdefghijklmnopqrst") },
  { provider: "supabase", action: "run_sql", args: { project_ref: "abcdefghijklmnopqrst", query: "select 1", read_only: true }, method: "POST", url: "https://api.supabase.com/v1/projects/abcdefghijklmnopqrst/database/query", auth: bearer, reply: [{ "?column?": 1 }], body: (b) => expect(b).toEqual({ query: "select 1", read_only: true }) },
  { provider: "todoist", action: "create_task", args: { content: "Buy milk", due_string: "tomorrow" }, method: "POST", url: "https://api.todoist.com/api/v1/tasks", auth: bearer, reply: { id: "t1", content: "Buy milk", due: { date: "2026-12-03" } }, body: (b) => expect(b).toEqual({ content: "Buy milk", due_string: "tomorrow" }), check: (r) => expect(r.due).toBe("2026-12-03") },
  { provider: "figma", action: "get_file", args: { file: "https://www.figma.com/design/AbCdEfGhIjKl123/My-File" }, method: "GET", url: "https://api.figma.com/v1/files/AbCdEfGhIjKl123?depth=2", auth: (h, t) => h["x-figma-token"] === t, reply: { name: "My File", document: { children: [{ id: "0:1", name: "Page 1", children: [{ id: "1:2", name: "Frame", type: "FRAME" }] }] } }, check: (r) => expect(r.pages[0].frames[0].id).toBe("1:2") },
  // extensions of the core providers
  { provider: "github", action: "list_pull_requests", args: { owner: "octo", repo: "app" }, method: "GET", url: "https://api.github.com/repos/octo/app/pulls?state=open&per_page=30&sort=updated&direction=desc", auth: bearer, reply: [{ number: 1, title: "PR", user: { login: "ada" }, head: { ref: "f" }, base: { ref: "main" } }], check: (r) => expect(r[0]).toMatchObject({ author: "ada", head: "f" }) },
  { provider: "github", action: "get_file", args: { owner: "octo", repo: "app", path: "src/a b.ts" }, method: "GET", url: "https://api.github.com/repos/octo/app/contents/src/a%20b.ts", auth: bearer, reply: { path: "src/a b.ts", encoding: "base64", content: b64("export {}") }, check: (r) => expect(r.text).toBe("export {}") },
  { provider: "slack", action: "read_history", args: { channel: "C0123ABCD" }, method: "GET", url: "https://slack.com/api/conversations.history?channel=C0123ABCD&limit=30", auth: bearer, reply: { ok: true, messages: [{ ts: "1.2", text: "hi" }] } },
  { provider: "notion", action: "read_blocks", args: { page_id: "https://www.notion.so/My-Page-0123456789abcdef0123456789abcdef" }, method: "GET", url: "https://api.notion.com/v1/blocks/0123456789abcdef0123456789abcdef/children?page_size=100", auth: (h, t) => bearer(h, t) && !!h["notion-version"], reply: { results: [{ id: "b", type: "paragraph", paragraph: { rich_text: [{ plain_text: "Hi" }] } }], has_more: false }, check: (r) => expect(r.blocks[0].text).toBe("Hi") },
  { provider: "google", action: "sheets_read", args: { spreadsheet_id: "https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOp/edit", range: "Sheet1!A1:B2" }, method: "GET", url: "https://sheets.googleapis.com/v4/spreadsheets/1AbCdEfGhIjKlMnOp/values/Sheet1!A1%3AB2?majorDimension=ROWS", auth: bearer, reply: { range: "Sheet1!A1:B2", values: [["a", "b"]] } },
  // OAuth-only providers (the executor works with an access token once sign-in is enabled)
  { provider: "microsoft", action: "outlook_search_mail", args: { query: "invoice" }, method: "GET", url: /^https:\/\/graph\.microsoft\.com\/v1\.0\/me\/messages\?%24search=%22invoice%22&%24top=10/, auth: bearer, reply: { value: [{ id: "m", subject: "Invoice", from: { emailAddress: { address: "a@b.test" } } }] }, check: (r) => expect(r[0].from).toBe("a@b.test") },
  { provider: "salesforce", fields: { instance: "acme" }, action: "soql_query", args: { q: "SELECT Id FROM Account" }, method: "GET", url: "https://acme.my.salesforce.com/services/data/v62.0/query?q=SELECT+Id+FROM+Account", auth: bearer, reply: { totalSize: 1, done: true, records: [{ attributes: { type: "Account" }, Id: "001" }] }, check: (r) => expect(r.records[0]).toEqual({ type: "Account", Id: "001" }) },
  { provider: "dropbox", action: "search", args: { query: "plan" }, method: "POST", url: "https://api.dropboxapi.com/2/files/search_v2", auth: bearer, reply: { matches: [{ metadata: { metadata: { ".tag": "file", name: "plan.pdf" } } }] } },
  { provider: "zoom", action: "list_meetings", args: {}, method: "GET", url: "https://api.zoom.us/v2/users/me/meetings?type=upcoming&page_size=30", auth: bearer, reply: { meetings: [{ id: 1, topic: "Standup" }] } },
  { provider: "x", action: "post", args: { text: "hello" }, method: "POST", url: "https://api.x.com/2/tweets", auth: bearer, reply: { data: { id: "1", text: "hello" } }, body: (b) => expect(b).toEqual({ text: "hello" }) },
  { provider: "linkedin", action: "me", args: {}, method: "GET", url: "https://api.linkedin.com/v2/userinfo", auth: bearer, reply: { sub: "abc", name: "Ada" } },
  { provider: "box", action: "list_folder", args: {}, method: "GET", url: "https://api.box.com/2.0/folders/0/items?limit=100&fields=type%2Cid%2Cname%2Csize%2Cmodified_at", auth: bearer, reply: { entries: [{ type: "file", id: "1", name: "a.txt" }], total_count: 1 } },
];

/** The sealed secret and stored fields a connection would have. */
function credential(c: Case) {
  const p = PROVIDERS[c.provider];
  const token = c.token ?? fake(`${c.provider}-tok`);
  const r = p.prepare ? p.prepare(token, c.fields ?? {}) : { secret: token, fields: c.fields ?? {} };
  return { secret: r.secret, meta: Object.keys(r.fields).length ? { fields: r.fields } : {}, token };
}

async function run(c: Case, reply: (r: Rec) => Response) {
  const { secret, meta } = credential(c);
  const m = mockFetch(reply);
  const exec = moduleExecutor(`${c.provider}.${c.action}`);
  expect(exec).toBeDefined();
  try {
    const result = await exec!(c.args, { secret, provider: c.provider, meta, net: { fetch: m.f, lookup } });
    return { result, calls: m.calls, secret, error: null as ToolError | null };
  } catch (e) {
    return { result: null, calls: m.calls, secret, error: e as ToolError };
  }
}

describe("provider modules: request shape and auth", () => {
  for (const c of CASES) {
    test(`${c.provider}.${c.action}`, async () => {
      const r = await run(c, () => Response.json(c.reply));
      if (r.error) throw r.error;
      expect(r.calls.length).toBeGreaterThan(0);
      const call = r.calls[r.calls.length - 1];
      expect(call.method).toBe(c.method);
      if (typeof c.url === "string") expect(call.url).toBe(c.url);
      else expect(call.url).toMatch(c.url);
      const { token, secret } = credential(c);
      expect(c.auth(call.headers, c.provider === "trello" ? token : secret)).toBe(true);
      // The credential never rides in the URL, except Telegram's bot path (its only auth).
      if (c.provider !== "telegram") expect(call.url).not.toContain(token);
      c.body?.(call.body);
      c.check?.(r.result);
    });
  }
});

describe("provider modules: errors are normalized", () => {
  const firstPerProvider = [...new Map(CASES.map((c) => [c.provider, c])).values()];
  for (const c of firstPerProvider) {
    test(`${c.provider}: 401 / 403 / 404 / 429 / 500`, async () => {
      const e401 = (await run(c, () => Response.json({ message: "bad credentials" }, { status: 401 }))).error!;
      expect(e401).toBeInstanceOf(ToolError);
      expect(e401.code).toBe("auth");
      expect(e401.status).toBe(401);
      expect(e401.message).toContain("connection token rejected");
      const e403 = (await run(c, () => Response.json({ error: { message: "missing scope" } }, { status: 403 }))).error!;
      expect(e403.code).toBe("forbidden");
      const e404 = (await run(c, () => Response.json({}, { status: 404 }))).error!;
      expect(e404.code).toBe("not_found");
      const e429 = (await run(c, () => Response.json({ message: "slow down" }, { status: 429, headers: { "retry-after": "7" } }))).error!;
      expect(e429.code).toBe("rate_limited");
      expect(e429.status).toBe(429);
      expect(e429.retryAfter).toBe(7);
      expect(e429.message).toContain("retry after 7s");
      const e500 = (await run(c, () => new Response("oops", { status: 500 }))).error!;
      expect(e500.code).toBe("upstream");
      expect(e500.status).toBe(502);
      // No error message ever carries the credential.
      const { secret, token } = credential(c);
      for (const e of [e401, e403, e404, e429, e500]) {
        expect(e.message).not.toContain(token);
        expect(e.message).not.toContain(secret);
      }
    });
  }
  test("telegram: ok:false answers and retry_after in the body", async () => {
    const tg = CASES.find((c) => c.provider === "telegram")!;
    const bad = (await run(tg, () => Response.json({ ok: false, error_code: 400, description: "Bad Request: chat not found" }, { status: 400 }))).error!;
    expect(bad.message).toBe("Telegram: Bad Request: chat not found");
    const slow = (await run(tg, () => Response.json({ ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 12 } }, { status: 429 }))).error!;
    expect(slow.retryAfter).toBe(12);
    expect(slow.message).not.toContain(TG);
  });
  test("graphql errors in a 200 answer map too (Shopify throttle, Linear auth)", async () => {
    const shop = CASES.find((c) => c.provider === "shopify")!;
    const t = (await run(shop, () => Response.json({ errors: [{ message: "Throttled", extensions: { code: "THROTTLED" } }] }))).error!;
    expect(t.code).toBe("rate_limited");
    const lin = CASES.find((c) => c.provider === "linear")!;
    const a = (await run(lin, () => Response.json({ errors: [{ message: "Authentication required", extensions: { code: "AUTHENTICATION_ERROR" } }] }))).error!;
    expect(a.code).toBe("auth");
  });
  test("slack: ok:false maps to auth / scope / rate limit", async () => {
    const sl = CASES.find((c) => c.provider === "slack")!;
    expect((await run(sl, () => Response.json({ ok: false, error: "invalid_auth" }))).error!.code).toBe("auth");
    expect((await run(sl, () => Response.json({ ok: false, error: "missing_scope", needed: "channels:history" }))).error!.code).toBe("forbidden");
  });
});

describe("provider modules: host allowlist (SSRF guard)", () => {
  test("hostAllowed: exact hosts and one label under a suffix", () => {
    expect(hostAllowed("acme.atlassian.net", [".atlassian.net"])).toBe(true);
    expect(hostAllowed("ACME.atlassian.net.", [".atlassian.net"])).toBe(true);
    expect(hostAllowed("a.b.atlassian.net", [".atlassian.net"])).toBe(false);
    expect(hostAllowed("atlassian.net", [".atlassian.net"])).toBe(false);
    expect(hostAllowed("evilatlassian.net", [".atlassian.net"])).toBe(false);
    expect(hostAllowed("acme.atlassian.net.evil.test", [".atlassian.net"])).toBe(false);
    expect(hostAllowed("api.github.com", ["api.github.com"])).toBe(true);
    expect(hostAllowed("api.github.com.evil.test", ["api.github.com"])).toBe(false);
  });
  test("custom domains are validated against the provider's suffix", () => {
    expect(labelFrom("https://acme.myshopify.com/admin", ".myshopify.com", "shop")).toBe("acme");
    expect(() => labelFrom("acme.evil.test", ".myshopify.com", "shop")).toThrow();
    expect(() => labelFrom("127.0.0.1", ".zendesk.com", "subdomain")).toThrow();
    expect(() => PROVIDERS.jira.prepare!("t", { site: "acme.atlassian.net@evil.test", email: "a@b.test" })).toThrow();
    expect(() => PROVIDERS.zendesk.prepare!("t", { subdomain: "a.b", email: "a@b.test" })).toThrow();
    expect(PROVIDERS.mailchimp.prepare!(MC, {}).fields).toEqual({ dc: "us21" });
    expect(() => PROVIDERS.mailchimp.prepare!("nodc", {})).toThrow();
  });
  test("a call to any other host is refused before it is sent", async () => {
    const m = mockFetch(() => Response.json({}));
    const c = clientFor("gitlab", fake("gl"), {}, { fetch: m.f, lookup });
    await expect(c.req("GET", "https://evil.example/steal")).rejects.toMatchObject({ code: "host_not_allowed" });
    const g = clientFor("google", fake("g"), {}, { fetch: m.f, lookup });
    await expect(g.req("GET", "https://sheets.googleapis.com.evil.test/x")).rejects.toMatchObject({ code: "host_not_allowed" });
    expect(m.calls.length).toBe(0);
    expect(() => clientFor("jira", fake("j"), { fields: { site: "x.evil", email: "a@b.test" } })).toThrow();
  });
  test("per-connection hosts are DNS-checked: a private address is refused", async () => {
    const m = mockFetch(() => Response.json({}));
    const exec = moduleExecutor("zendesk.list_tickets")!;
    const err = await exec({}, { secret: fake("z"), provider: "zendesk", meta: { fields: { subdomain: "acme", email: "a@b.test" } }, net: { fetch: m.f, lookup: async () => ["10.0.0.5"] } }).catch((e) => e);
    expect(err).toBeInstanceOf(ToolError);
    expect(m.calls.length).toBe(0);
  });
});

describe("provider modules: catalog, tags and status", () => {
  test("every action is a tool, tagged read or write, $0.001, linked-account", () => {
    for (const d of moduleToolDefs()) {
      const t = toolByName(`${d.provider}.${d.action.action}`)!;
      expect(t).toBeDefined();
      expect(t.needs_connection).toBe(true);
      expect(t.price_usd).toBe(0.001);
      expect(t.mutating).toBe(d.action.write);
      expect(t.tags[0]).toBe(d.action.write ? "write" : "read");
      expect((t.parameters as { type: string }).type).toBe("object");
    }
    expect(TOOLS.length).toBeGreaterThan(140);
  });
  test("every module: actions, hosts, a token page or OAuth, a test case", () => {
    const tested = new Set(CASES.map((c) => c.provider));
    for (const id of MODULE_IDS) {
      const m = MODULES[id];
      expect(m.actions.length).toBeGreaterThanOrEqual(2);
      expect(m.hosts.length).toBeGreaterThan(0);
      expect(!!m.token || !!m.oauth).toBe(true);
      if (m.token) expect(m.token.docs).toMatch(/^https:\/\//);
      expect(m.actions.some((a) => !a.write)).toBe(true);
      expect(tested.has(id)).toBe(true);
    }
    for (const e of EXTENSIONS) expect(tested.has(e.id)).toBe(true);
  });
  test("no Stripe, ever", () => {
    expect(Object.keys(PROVIDERS).some((id) => /stripe/i.test(id))).toBe(false);
    expect(TOOLS.some((t) => /stripe/i.test(t.name))).toBe(false);
  });
  test("token providers are live; OAuth-only ones are coming soon until configured", () => {
    for (const id of ["gitlab", "jira", "shopify", "cloudflare", "supabase", "figma"] as ProviderId[]) {
      expect(providerStatus(PROVIDERS[id], noEnv)).toMatchObject({ connectable: true });
      expect(publicTool(toolByName(`${id}.${MODULES[id as keyof typeof MODULES].actions[0].action}`)!, noEnv).status).toBe("available");
    }
    for (const id of ["microsoft", "salesforce", "dropbox", "zoom", "x", "linkedin", "box"] as ProviderId[]) {
      expect(providerStatus(PROVIDERS[id], noEnv)).toMatchObject({ oauth: "coming soon", connectable: false });
      const t = toolByName(`${id}.${MODULES[id as keyof typeof MODULES].actions[0].action}`)!;
      expect(toolEnabled(t, noEnv)).toBe(false);
      const env = (n: string) => (n.startsWith(`C0MPUTE_${id.toUpperCase()}_OAUTH_`) ? "configured" : "");
      expect(toolEnabled(t, env)).toBe(true);
    }
    expect(toolEnabled(toolByName("google.sheets_read")!, noEnv)).toBe(false);
    expect(providerStatus(PROVIDERS.jira, noEnv).fields.map((f) => f.key)).toEqual(["site", "email"]);
  });
});

function memSql(): Sql {
  const db = new Database(":memory:");
  return {
    all: async (q, p = []) => db.query(q).all(...(p as never[])) as Record<string, unknown>[],
    run: async (q, p = []) => {
      if (!p.length) db.exec(q);
      else db.query(q).run(...(p as never[]));
    },
  };
}

describe("provider modules: linking a token", () => {
  const store = () => createToolStore(memSql(), { key: randomBytes(32) });
  test("jira needs site and email; they are stored as fields, the token sealed", async () => {
    const s = store();
    await expect(createTokenConnection(s, "sub1", { provider: "jira", token: fake("jira-tok") })).rejects.toThrow(/site is required/);
    const c = await createTokenConnection(s, "sub1", { provider: "jira", token: fake("jira-tok"), fields: { site: "Acme", email: "me@acme.test" } });
    expect(c.meta.fields).toEqual({ site: "acme", email: "me@acme.test" });
    expect(JSON.stringify(c)).not.toContain(fake("jira-tok"));
    expect(await s.secret("sub1", c.id)).toBe(fake("jira-tok"));
  });
  test("trello key and token are sealed together, not stored as fields", async () => {
    const s = store();
    const c = await createTokenConnection(s, "sub1", { provider: "trello", token: TRELLO_TOKEN, key: TRELLO_KEY });
    expect(c.meta.fields).toBeUndefined();
    expect(JSON.stringify(c)).not.toContain(TRELLO_KEY);
    expect(await s.secret("sub1", c.id)).toBe(`${TRELLO_KEY}:${TRELLO_TOKEN}`);
  });
  test("the token is checked with the provider; whose it is becomes the account", async () => {
    const s = store();
    const ok = mockFetch(() => Response.json({ displayName: "Ada Lovelace" }));
    const c = await createTokenConnection(s, "sub1", { provider: "jira", token: fake("jira-tok"), site: "acme", email: "me@acme.test" }, (p, sec, m) => verifyToken(p, sec, ok.f, m));
    expect(c.meta.account).toBe("Ada Lovelace");
    expect(ok.calls[0].url).toBe("https://acme.atlassian.net/rest/api/3/myself");
    const no = mockFetch(() => Response.json({ message: "nope" }, { status: 401 }));
    await expect(createTokenConnection(s, "sub1", { provider: "gitlab", token: fake("gl-tok") }, (p, sec, m) => verifyToken(p, sec, no.f, m))).rejects.toThrow(/refused/);
  });
  test("OAuth-only providers cannot take a token", async () => {
    await expect(createTokenConnection(store(), "sub1", { provider: "salesforce", token: fake("sf-tok") })).rejects.toThrow(/OAuth only/);
  });
});

describe("result trimming and retry-after", () => {
  test("fit trims long lists and strings under the cap", () => {
    const big = Array.from({ length: 5000 }, (_, i) => ({ i, text: "x".repeat(200) }));
    const out = fit(big, 20_000) as { items: unknown[]; truncated: boolean };
    expect(out.truncated).toBe(true);
    expect(JSON.stringify(out).length).toBeLessThanOrEqual(20_000);
    expect(fit({ a: 1 })).toEqual({ a: 1 });
  });
  test("retry-after: seconds, HTTP date, epoch reset", () => {
    const now = Date.UTC(2026, 11, 2, 12, 0, 0);
    expect(retryAfterSeconds(new Headers({ "retry-after": "30" }), null, now)).toBe(30);
    expect(retryAfterSeconds(new Headers({ "retry-after": new Date(now + 90_000).toUTCString() }), null, now)).toBe(90);
    expect(retryAfterSeconds(new Headers({ "x-ratelimit-reset": String(now / 1000 + 45) }), null, now)).toBe(45);
    expect(retryAfterSeconds(new Headers(), { parameters: { retry_after: 3 } }, now)).toBe(3);
  });
});
