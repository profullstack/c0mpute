// What each tool does. An executor gets the validated arguments and, for a
// linked-account tool, the opened credential; it returns JSON-able data or
// throws a ToolError. Credentials go into request headers only: never into a
// URL, a result or an error message (errors are scrubbed in service.ts too).

import { PROVIDERS, connectionHeaders, headerAllowed, type ProviderId } from "./providers";
import type { ConnectionMeta } from "./store";
import { checkUrl, safeFetch, ToolNetError, type SafeFetchOpts } from "./net";
import type { MoshDeps } from "../mosh/chat";
import { execOpts, runMoshscript } from "../mosh/sandbox";
import type { NetworkDeps, NetworkUser } from "./toolkits/network";

import { ToolError } from "./errors";
import { moduleExecutor } from "./providers/run";
import { solveWith2Captcha } from "./twocaptcha";
export { ToolError };

export type ExecCtx = {
  /** The credential (token, or OAuth access token). Absent for instant tools. */
  secret?: string;
  provider?: ProviderId;
  meta?: ConnectionMeta;
  /** Test seam: the fetch and DNS lookup safeFetch uses. */
  net?: Pick<SafeFetchOpts, "fetch" | "lookup">;
  env: (name: string) => string;
  signal?: AbortSignal;
  /** moshscript runners billed to the calling person (mosh.*); absent: the caller may not run code. */
  mosh?: MoshDeps;
  /** The network toolkits' server hooks (toolkits/network.ts). */
  network?: NetworkDeps;
  /** The signed-in person a billed network tool (c0mpute.ask) charges; absent for keyless, x402 and app-held keys. */
  user?: NetworkUser;
  /** A pass-through tool (paid_only) reports what this call actually costs the caller. */
  setPrice?: (usd: number) => void;
};

type Args = Record<string, unknown>;
type Exec = (args: Args, ctx: ExecCtx) => Promise<unknown>;

const s = (v: unknown, name: string, max = 10_000): string => {
  if (typeof v !== "string" || !v.trim()) throw new ToolError(`${name} is required`);
  if (v.length > max) throw new ToolError(`${name} is longer than ${max} characters`);
  return v.trim();
};
const opt = (v: unknown, max = 10_000): string | undefined => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined);
const n = (v: unknown, def: number, min: number, max: number): number => {
  const x = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(x) ? Math.min(max, Math.max(min, Math.floor(x))) : def;
};
const SLUG = /^[A-Za-z0-9_.-]{1,100}$/;
const slug = (v: unknown, name: string) => {
  const x = s(v, name, 100);
  if (!SLUG.test(x)) throw new ToolError(`${name} may only use letters, digits, '.', '_' and '-'`);
  return x;
};

/** JSON from a provider API call; non-2xx becomes a ToolError with the provider's message. */
async function api(ctx: ExecCtx, method: string, url: string, body?: unknown, extra: Record<string, string> = {}): Promise<unknown> {
  if (!ctx.secret || !ctx.provider) throw new ToolError("this tool needs a linked account", 400, "no_connection");
  const p = PROVIDERS[ctx.provider];
  const headers: Record<string, string> = { accept: "application/json", ...connectionHeaders(p, ctx.secret, ctx.meta), ...extra };
  if (body !== undefined) headers["content-type"] = "application/json";
  let r;
  try {
    r = await safeFetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }, { ...ctx.net, trusted: true, allowOrigin: new URL(url).origin, signal: ctx.signal, timeoutMs: 20_000 });
  } catch (e) {
    if (e instanceof ToolNetError) throw new ToolError(e.message, e.status, "network");
    throw e;
  }
  let data: unknown = null;
  try {
    data = r.text ? JSON.parse(r.text) : null;
  } catch {
    data = r.text.slice(0, 2000);
  }
  if (r.status === 401 || r.status === 403) {
    const msg = (data as { message?: string } | null)?.message;
    throw new ToolError(`${p.name} refused the linked credential (HTTP ${r.status}${msg ? `: ${msg}` : ""}); reconnect it or check its permissions`, 401, "auth");
  }
  if (r.status >= 400) {
    const d = data as Record<string, unknown> | null;
    const msg = typeof d?.message === "string" ? d.message : typeof d?.error === "string" ? d.error : typeof data === "string" ? data : "";
    throw new ToolError(`${p.name} answered HTTP ${r.status}${msg ? `: ${String(msg).slice(0, 300)}` : ""}`, r.status >= 500 ? 502 : 400, "upstream");
  }
  return data;
}

const pick = <T extends Record<string, unknown>>(o: T, keys: string[]) => Object.fromEntries(keys.filter((k) => o[k] !== undefined).map((k) => [k, o[k]]));

// ── GitHub ──────────────────────────────────────────────────────────────
const GH = "https://api.github.com";
const ghIssue = (i: Record<string, unknown>) => ({
  number: i.number,
  title: i.title,
  state: i.state,
  url: i.html_url,
  author: (i.user as { login?: string } | null)?.login ?? null,
  labels: Array.isArray(i.labels) ? (i.labels as { name?: string }[]).map((l) => l.name) : [],
  comments: i.comments,
  pull_request: !!i.pull_request,
  created_at: i.created_at,
  updated_at: i.updated_at,
  body: typeof i.body === "string" ? i.body.slice(0, 8000) : null,
});

const github: Record<string, Exec> = {
  async list_repos(a, ctx) {
    const q = new URLSearchParams({ sort: "updated", per_page: String(n(a.per_page, 30, 1, 100)) });
    const vis = opt(a.visibility);
    if (vis && ["all", "public", "private"].includes(vis)) q.set("visibility", vis);
    const aff = opt(a.affiliation, 200);
    if (aff) q.set("affiliation", aff);
    const rows = (await api(ctx, "GET", `${GH}/user/repos?${q}`)) as Record<string, unknown>[];
    return (rows ?? []).map((r) => ({ ...pick(r, ["full_name", "description", "private", "html_url", "default_branch", "language", "stargazers_count", "open_issues_count", "updated_at"]), archived: r.archived }));
  },
  async get_issue(a, ctx) {
    const i = (await api(ctx, "GET", `${GH}/repos/${slug(a.owner, "owner")}/${slug(a.repo, "repo")}/issues/${n(a.number, 0, 1, 1e9)}`)) as Record<string, unknown>;
    return ghIssue(i);
  },
  async create_issue(a, ctx) {
    const body: Record<string, unknown> = { title: s(a.title, "title", 256) };
    const b = opt(a.body, 60_000);
    if (b) body.body = b;
    if (Array.isArray(a.labels)) body.labels = a.labels.filter((x) => typeof x === "string").slice(0, 20);
    const i = (await api(ctx, "POST", `${GH}/repos/${slug(a.owner, "owner")}/${slug(a.repo, "repo")}/issues`, body)) as Record<string, unknown>;
    return ghIssue(i);
  },
  async comment_issue(a, ctx) {
    const c = (await api(ctx, "POST", `${GH}/repos/${slug(a.owner, "owner")}/${slug(a.repo, "repo")}/issues/${n(a.number, 0, 1, 1e9)}/comments`, { body: s(a.body, "body", 60_000) })) as Record<string, unknown>;
    return { id: c.id, url: c.html_url, created_at: c.created_at };
  },
  async search_code(a, ctx) {
    const q = new URLSearchParams({ q: s(a.q, "q", 256), per_page: String(n(a.per_page, 20, 1, 100)) });
    const r = (await api(ctx, "GET", `${GH}/search/code?${q}`)) as { total_count?: number; items?: Record<string, unknown>[] };
    return {
      total_count: r.total_count ?? 0,
      items: (r.items ?? []).map((i) => ({ path: i.path, repository: (i.repository as { full_name?: string } | null)?.full_name ?? null, url: i.html_url })),
    };
  },
};

// ── Slack ───────────────────────────────────────────────────────────────
const SLACK = "https://slack.com/api";
async function slackCall(ctx: ExecCtx, method: string, body: Record<string, unknown> | null, query?: URLSearchParams) {
  const r = (await api(ctx, body ? "POST" : "GET", `${SLACK}/${method}${query ? `?${query}` : ""}`, body ?? undefined, body ? { "content-type": "application/json; charset=utf-8" } : {})) as Record<string, unknown>;
  if (r?.ok !== true) {
    const err = String(r?.error ?? "unknown_error");
    const auth = ["invalid_auth", "not_authed", "account_inactive", "token_revoked", "token_expired"].includes(err);
    throw new ToolError(`Slack: ${err}${err === "not_in_channel" ? " (invite the bot to the channel first)" : ""}`, auth ? 401 : 400, auth ? "auth" : "upstream");
  }
  return r;
}
const slack: Record<string, Exec> = {
  async post_message(a, ctx) {
    const body: Record<string, unknown> = { channel: s(a.channel, "channel", 100).replace(/^#/, ""), text: s(a.text, "text", 40_000) };
    const th = opt(a.thread_ts, 40);
    if (th) body.thread_ts = th;
    const r = await slackCall(ctx, "chat.postMessage", body);
    return { channel: r.channel, ts: r.ts };
  },
  async list_channels(a, ctx) {
    const types = opt(a.types, 100) ?? "public_channel";
    if (!/^(public_channel|private_channel|mpim|im)(,(public_channel|private_channel|mpim|im))*$/.test(types)) throw new ToolError("types: comma list of public_channel, private_channel");
    const r = await slackCall(ctx, "conversations.list", null, new URLSearchParams({ limit: String(n(a.limit, 100, 1, 1000)), types, exclude_archived: "true" }));
    return ((r.channels as Record<string, unknown>[]) ?? []).map((c) => ({ id: c.id, name: c.name, is_private: c.is_private, is_member: c.is_member, members: c.num_members, topic: (c.topic as { value?: string } | null)?.value || null }));
  },
};

// ── Notion ──────────────────────────────────────────────────────────────
const NOTION = "https://api.notion.com/v1";
const notionTitle = (o: Record<string, unknown>): string | null => {
  const props = (o.properties ?? {}) as Record<string, { type?: string; title?: { plain_text?: string }[] }>;
  for (const p of Object.values(props)) if (p?.type === "title") return (p.title ?? []).map((t) => t.plain_text ?? "").join("") || null;
  const t = o.title as { plain_text?: string }[] | undefined;
  return Array.isArray(t) ? t.map((x) => x.plain_text ?? "").join("") || null : null;
};
const NOTION_ID = /^[0-9a-f-]{32,36}$/i;
const notion: Record<string, Exec> = {
  async search(a, ctx) {
    const body: Record<string, unknown> = { page_size: n(a.page_size, 20, 1, 100) };
    const q = opt(a.query, 500);
    if (q) body.query = q;
    const f = opt(a.filter);
    if (f === "page" || f === "database") body.filter = { property: "object", value: f };
    const r = (await api(ctx, "POST", `${NOTION}/search`, body)) as { results?: Record<string, unknown>[] };
    return (r.results ?? []).map((o) => ({ id: o.id, object: o.object, title: notionTitle(o), url: o.url, last_edited_time: o.last_edited_time }));
  },
  async create_page(a, ctx) {
    const title = s(a.title, "title", 2000);
    const pageId = opt(a.parent_page_id, 64);
    const dbId = opt(a.parent_database_id, 64);
    if (!pageId === !dbId) throw new ToolError("give exactly one of parent_page_id or parent_database_id");
    const parentId = (pageId ?? dbId) as string;
    if (!NOTION_ID.test(parentId)) throw new ToolError("parent id must be a Notion id (32 hex characters, dashes allowed)");
    const titleRich = [{ type: "text", text: { content: title } }];
    let properties: Record<string, unknown>;
    if (dbId) {
      // A database row: set its title property, whatever it is named.
      const db = (await api(ctx, "GET", `${NOTION}/databases/${dbId}`)) as { properties?: Record<string, { type?: string }> };
      const key = Object.entries(db.properties ?? {}).find(([, v]) => v?.type === "title")?.[0] ?? "Name";
      properties = { [key]: { title: titleRich } };
    } else properties = { title: { title: titleRich } };
    const lines = (opt(a.content, 50_000) ?? "").split("\n").filter((l) => l.trim()).slice(0, 100);
    const children = lines.map((l) => ({ object: "block", type: "paragraph", paragraph: { rich_text: [{ type: "text", text: { content: l.slice(0, 2000) } }] } }));
    const r = (await api(ctx, "POST", `${NOTION}/pages`, { parent: dbId ? { database_id: dbId } : { page_id: pageId }, properties, ...(children.length ? { children } : {}) })) as Record<string, unknown>;
    return { id: r.id, url: r.url };
  },
};

// ── Google ──────────────────────────────────────────────────────────────
const GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me";
const CAL = "https://www.googleapis.com/calendar/v3";
const header = (m: { payload?: { headers?: { name: string; value: string }[] } }, name: string) =>
  m.payload?.headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value ?? null;
const EMAIL_LIST = /^[^\s@,<>]+@[^\s@,<>]+\.[^\s@,<>]+(\s*,\s*[^\s@,<>]+@[^\s@,<>]+\.[^\s@,<>]+)*$/;
const google: Record<string, Exec> = {
  async gmail_search(a, ctx) {
    const q = new URLSearchParams({ q: s(a.q, "q", 500), maxResults: String(n(a.max_results, 10, 1, 25)) });
    const list = (await api(ctx, "GET", `${GMAIL}/messages?${q}`)) as { messages?: { id: string }[] };
    const out = [];
    for (const m of list.messages ?? []) {
      const full = (await api(ctx, "GET", `${GMAIL}/messages/${encodeURIComponent(m.id)}?format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Date`)) as Record<string, unknown> & { payload?: { headers?: { name: string; value: string }[] } };
      out.push({ id: m.id, thread_id: full.threadId, from: header(full, "From"), subject: header(full, "Subject"), date: header(full, "Date"), snippet: full.snippet });
    }
    return out;
  },
  async gmail_send(a, ctx) {
    const to = s(a.to, "to", 2000);
    if (!EMAIL_LIST.test(to)) throw new ToolError("to must be one or more email addresses");
    const subject = s(a.subject, "subject", 500).replace(/[\r\n]+/g, " ");
    const body = s(a.body, "body", 100_000);
    const encSubject = /^[\x20-\x7e]*$/.test(subject) ? subject : `=?UTF-8?B?${Buffer.from(subject).toString("base64")}?=`;
    const raw = [`To: ${to}`, `Subject: ${encSubject}`, "MIME-Version: 1.0", "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: 8bit", "", body].join("\r\n");
    const r = (await api(ctx, "POST", `${GMAIL}/messages/send`, { raw: Buffer.from(raw).toString("base64url") })) as Record<string, unknown>;
    return { id: r.id, thread_id: r.threadId };
  },
  async calendar_list_events(a, ctx) {
    const cal = opt(a.calendar_id, 200) ?? "primary";
    const q = new URLSearchParams({ singleEvents: "true", orderBy: "startTime", maxResults: String(n(a.max_results, 20, 1, 100)), timeMin: opt(a.time_min, 40) ?? new Date().toISOString() });
    const tmax = opt(a.time_max, 40);
    if (tmax) q.set("timeMax", tmax);
    const text = opt(a.q, 200);
    if (text) q.set("q", text);
    const r = (await api(ctx, "GET", `${CAL}/calendars/${encodeURIComponent(cal)}/events?${q}`)) as { items?: Record<string, unknown>[] };
    return (r.items ?? []).map((e) => ({ id: e.id, summary: e.summary, start: e.start, end: e.end, location: e.location, url: e.htmlLink, attendees: Array.isArray(e.attendees) ? (e.attendees as { email?: string }[]).map((x) => x.email) : [] }));
  },
};

// ── http.request: a raw call through a connection ───────────────────────
const RESERVED_HEADERS = new Set(["authorization", "cookie", "host", "proxy-authorization", "x-api-key"]);

/** The API base a connection may reach. */
export function connectionBase(provider: ProviderId, meta: ConnectionMeta = {}): string {
  if (provider === "http") {
    if (!meta.base_url) throw new ToolError("this connection has no base URL", 400);
    return meta.base_url;
  }
  if (provider === "google") return "https://www.googleapis.com";
  const p = PROVIDERS[provider];
  if (p.base) return p.base(meta);
  return p.apiBase as string;
}

/** Build the target URL: base + path (+ query), refusing anything that would leave the base. */
export function requestUrl(base: string, path: string, query?: Record<string, unknown>): URL {
  if (typeof path !== "string" || !path) throw new ToolError("path is required");
  if (/^[a-z][a-z0-9+.-]*:/i.test(path) || path.startsWith("//")) throw new ToolError("path must be a path under the API base, not a URL");
  if (/(^|\/)\.\.(\/|$)|%2e%2e|\\/i.test(path)) throw new ToolError("path may not contain '..' or backslashes");
  const b = new URL(base);
  const basePath = b.pathname.replace(/\/+$/, "");
  const u = new URL(b.origin);
  u.pathname = `${basePath}/${path.replace(/^\/+/, "")}`;
  for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined && v !== null) u.searchParams.set(k, String(v));
  if (u.origin !== b.origin || !(u.pathname === basePath || u.pathname.startsWith(`${basePath}/`) || basePath === "")) throw new ToolError("path leaves the connection's API base");
  return u;
}

async function httpRequest(a: Args, ctx: ExecCtx): Promise<unknown> {
  if (!ctx.secret || !ctx.provider) throw new ToolError("http.request needs connection_id", 400, "no_connection");
  const method = (opt(a.method, 10) ?? "GET").toUpperCase();
  if (!["GET", "POST", "PUT", "PATCH", "DELETE"].includes(method)) throw new ToolError("method: GET, POST, PUT, PATCH or DELETE");
  const base = connectionBase(ctx.provider, ctx.meta);
  const url = requestUrl(base, String(a.path ?? ""), (a.query && typeof a.query === "object" ? a.query : undefined) as Record<string, unknown> | undefined);
  checkUrl(url.href); // https + a public host name; DNS is checked in safeFetch
  const headers: Record<string, string> = { accept: "application/json" };
  if (a.headers && typeof a.headers === "object") {
    for (const [k, v] of Object.entries(a.headers as Record<string, unknown>).slice(0, 20)) {
      if (typeof v !== "string" || !headerAllowed(k) || RESERVED_HEADERS.has(k.toLowerCase())) continue;
      headers[k.toLowerCase()] = v.slice(0, 2000);
    }
  }
  Object.assign(headers, connectionHeaders(PROVIDERS[ctx.provider], ctx.secret, ctx.meta));
  let body: string | undefined;
  if (a.body !== undefined && a.body !== null && method !== "GET" && method !== "DELETE") {
    body = typeof a.body === "string" ? a.body : JSON.stringify(a.body);
    if (body.length > 256 * 1024) throw new ToolError("body is over 256 KiB");
    if (!headers["content-type"]) headers["content-type"] = "application/json";
  }
  let r;
  try {
    r = await safeFetch(url.href, { method, headers, body }, { ...ctx.net, allowOrigin: url.origin, allowPrefix: new URL(base).href.replace(/\/?$/, ""), signal: ctx.signal, maxBytes: 256 * 1024, maxRedirects: 2 });
  } catch (e) {
    if (e instanceof ToolNetError) throw new ToolError(e.message, e.status, "network");
    throw e;
  }
  let data: unknown = r.text;
  if ((r.headers.get("content-type") ?? "").includes("json")) {
    try {
      data = JSON.parse(r.text);
    } catch {}
  }
  return { status: r.status, url: r.url, content_type: r.headers.get("content-type"), truncated: r.truncated, body: data };
}

// ── instant tools over our own public services ──────────────────────────
async function getJson(ctx: ExecCtx, url: string, init: RequestInit = {}, limits: { timeoutMs?: number; maxBytes?: number } = {}): Promise<Record<string, unknown>> {
  let r;
  try {
    r = await safeFetch(url, { ...init, headers: { accept: "application/json", ...(init.headers as Record<string, string>) } }, { ...ctx.net, trusted: true, signal: ctx.signal, timeoutMs: limits.timeoutMs ?? 25_000, maxBytes: limits.maxBytes ?? 1024 * 1024 });
  } catch (e) {
    if (e instanceof ToolNetError) throw new ToolError(e.message, e.status, "network");
    throw e;
  }
  let data: Record<string, unknown> = {};
  try {
    data = JSON.parse(r.text);
  } catch {
    throw new ToolError(`${new URL(url).host} returned something that is not JSON (HTTP ${r.status})`, 502, "upstream");
  }
  if (r.status >= 400) {
    const e = data.error;
    const msg = typeof e === "string" ? e : typeof (e as { message?: string })?.message === "string" ? (e as { message: string }).message : `HTTP ${r.status}`;
    throw new ToolError(`${new URL(url).host}: ${msg}`, r.status >= 500 ? 502 : 400, "upstream");
  }
  return data;
}

/**
 * POST JSON to a c0mpute gateway (`c0mpute speech serve`) at an operator-set
 * URL (server env, never a caller's). Often a private address (Tailscale,
 * a docker network), so the public-URL guard does not apply; size and time
 * are still capped.
 */
async function gatewayJson(ctx: ExecCtx, url: string, token: string, body: unknown, limits: { timeoutMs: number; maxBytes: number }): Promise<Record<string, unknown>> {
  const f = ctx.net?.fetch ?? fetch;
  const signal = ctx.signal ? AbortSignal.any([ctx.signal, AbortSignal.timeout(limits.timeoutMs)]) : AbortSignal.timeout(limits.timeoutMs);
  let r: Response;
  try {
    r = await f(url, { method: "POST", headers: { accept: "application/json", "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body), signal, redirect: "error" });
  } catch (e) {
    if (signal.aborted) throw new ToolError("the c0mpute gateway did not answer in time", 504, "network");
    throw new ToolError(`the c0mpute gateway could not be reached: ${e instanceof Error ? e.message : e}`, 502, "network");
  }
  const text = await r.text();
  if (text.length > limits.maxBytes) throw new ToolError("the c0mpute gateway answered more than the size cap", 502, "upstream");
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(text);
  } catch {
    throw new ToolError(`the c0mpute gateway returned something that is not JSON (HTTP ${r.status})`, 502, "upstream");
  }
  if (r.status >= 400) {
    const msg = typeof data.error === "string" ? data.error : `HTTP ${r.status}`;
    throw new ToolError(msg, r.status >= 500 ? 502 : r.status === 422 ? 422 : 400, "upstream");
  }
  return data;
}

const publicUrl = (v: unknown) => {
  const raw = s(v, "url", 4000);
  try {
    return checkUrl(raw, { allowHttp: true }).href;
  } catch (e) {
    throw new ToolError(e instanceof Error ? e.message : String(e));
  }
};

const cut = (t: unknown, max: number) => (typeof t === "string" && t.length > max ? `${t.slice(0, max)}…` : t);

const instant: Record<string, Exec> = {
  async "nichedb.search"(a, ctx) {
    const q = new URLSearchParams({ q: s(a.q, "q", 300), limit: String(n(a.limit, 10, 1, 50)) });
    const c = opt(a.collection, 64);
    if (c) q.set("collection", c);
    const r = await getJson(ctx, `https://nichedb.dev/api/v1/search?${q}`);
    const items = Array.isArray(r.items) ? (r.items as Record<string, unknown>[]) : [];
    return { count: r.count ?? items.length, items: items.map((i) => ({ ...pick(i, ["id", "collection", "source", "kind", "title", "url", "updated_at"]), summary: cut(i.summary, 500) })) };
  },
  async "threatcrush.reputation"(a, ctx) {
    const t = s(a.target, "target", 255).toLowerCase();
    if (!/^[a-z0-9.:-]+$/.test(t)) throw new ToolError("target must be an IP address or a domain");
    return getJson(ctx, `https://nichedb.dev/api/v1/reputation/${encodeURIComponent(t)}`);
  },
  async "r4ck.search"(a, ctx) {
    const q = new URLSearchParams({ q: s(a.q, "q", 300), limit: String(n(a.limit, 10, 1, 50)), sort: "price", order: "asc" });
    const kind = opt(a.kind, 20);
    if (kind) q.set("kind", kind);
    if (typeof a.max_price === "number" && a.max_price > 0) q.set("max_price", String(a.max_price));
    const r = await getJson(ctx, `https://r4ck.dev/api/v1/search?${q}`);
    const rows = (Array.isArray(r.results) ? r.results : Array.isArray(r.rows) ? r.rows : Array.isArray(r.items) ? r.items : []) as Record<string, unknown>[];
    return { understood: r.understood ?? null, total: r.total ?? rows.length, results: rows.slice(0, 50) };
  },
  async "readm3.read_url"(a, ctx) {
    const q = new URLSearchParams({ url: publicUrl(a.url), maxChars: String(n(a.max_chars, 20_000, 500, 100_000)) });
    const r = await getJson(ctx, `https://readm3.com/api/v1/read?${q}`);
    return pick(r, ["url", "finalUrl", "title", "kind", "mime", "chars", "truncated", "text"]);
  },
  async "web.fetch"(a, ctx) {
    const q = new URLSearchParams({ url: publicUrl(a.url), maxChars: String(n(a.max_chars, 12_000, 500, 100_000)) });
    const r = await getJson(ctx, `https://readm3.com/api/v1/read?${q}`);
    return pick(r, ["finalUrl", "title", "chars", "truncated", "text"]);
  },
  async "crawl.screenshot"(a, ctx) {
    // The speech gateway (`c0mpute speech serve`) auctions crawl.screenshot
    // to a worker with a headless Chromium; C0MPUTE_SCREENSHOT_URL may point
    // at another gateway, else the captcha one is used.
    const base = (ctx.env("C0MPUTE_SCREENSHOT_URL") || ctx.env("C0MPUTE_CAPTCHA_URL")).replace(/\/$/, "");
    if (!base) throw new ToolError("screenshots are not configured on this server", 503, "unavailable");
    const token = ctx.env("C0MPUTE_SCREENSHOT_TOKEN") || ctx.env("C0MPUTE_CAPTCHA_TOKEN");
    const body: Record<string, unknown> = { url: publicUrl(a.url) };
    if (a.adult === true) body.adult = true;
    if (a.width !== undefined) body.width = n(a.width, 1440, 320, 3840);
    if (a.height !== undefined) body.height = n(a.height, 900, 240, 4320);
    if (a.full_page === true) body.full_page = true;
    const format = opt(a.format, 10)?.toLowerCase();
    if (format) {
      if (!["png", "jpeg", "jpg", "webp"].includes(format)) throw new ToolError("format must be png, jpeg or webp");
      body.format = format === "jpg" ? "jpeg" : format;
    }
    if (a.quality !== undefined && body.format && body.format !== "png") body.quality = n(a.quality, 80, 1, 100);
    if (a.wait_ms !== undefined) body.wait_ms = n(a.wait_ms, 500, 0, 10_000);
    const ua = opt(a.user_agent, 300);
    if (ua) body.user_agent = ua;
    const r = await gatewayJson(ctx, `${base}/v1/screenshot`, token, body, { timeoutMs: 100_000, maxBytes: 12 * 1024 * 1024 });
    if (r.ok !== true) throw new ToolError(typeof r.error === "string" ? r.error : "the worker could not take the screenshot", 422, "upstream");
    const facts = pick(r, ["url", "final_url", "status", "title", "format", "mime", "width", "height", "full_page", "size", "sha256", "load_event", "timing", "bytes_transferred", "duration_ms", "job_id", "worker_peer_id"]);
    // The image last, so a model reading a cut result still sees the facts.
    return a.include_image === false ? facts : { ...facts, image_base64: r.image_base64 };
  },
  async "captcha-buster.solve"(a, ctx) {
    const p = String(a.provider ?? "2captcha").trim().toLowerCase();
    if (p && p !== "2captcha") throw new ToolError("provider must be 2captcha, capsolver or nopecha", 400, "bad_args");
    const apiKey = ctx.env("TWOCAPTCHA_API_KEY");
    if (!apiKey) throw new ToolError("2Captcha solving is not configured on this server", 503, "unavailable");
    const r = await solveWith2Captcha(a, { apiKey, net: ctx.net, signal: ctx.signal });
    ctx.setPrice?.(r.price_usd);
    return { provider: "2captcha", ...r };
  },
  async "captcha.solve"(a, ctx) {
    const base = ctx.env("C0MPUTE_CAPTCHA_URL").replace(/\/$/, "");
    if (!base) throw new ToolError("captcha solving is not configured on this server", 503, "unavailable");
    const token = ctx.env("C0MPUTE_CAPTCHA_TOKEN");
    let body: Record<string, unknown>;
    const question = opt(a.question, 500);
    if (question) body = { v: 1, kind: "math", question };
    else {
      let image = opt(a.image_base64, 400_000);
      if (!image && a.image_url) {
        const img = await safeFetch(publicUrl(a.image_url), {}, { ...ctx.net, allowHttp: true, signal: ctx.signal, maxBytes: 256 * 1024, timeoutMs: 15_000 }).catch((e) => {
          throw new ToolError(e instanceof Error ? e.message : String(e), 400);
        });
        if (img.status >= 400) throw new ToolError(`the captcha image answered HTTP ${img.status}`);
        image = Buffer.from(img.bytes).toString("base64");
      }
      if (!image) throw new ToolError("give image_url, image_base64 or question");
      body = { v: 1, kind: "image", image, ...(opt(a.charset, 20) ? { charset: opt(a.charset, 20) } : {}) };
    }
    return gatewayJson(ctx, `${base}/v1/captcha`, token, body, { timeoutMs: 60_000, maxBytes: 1024 * 1024 });
  },
};

const moshOf = (ctx: ExecCtx): MoshDeps => {
  if (!ctx.mosh) throw new ToolError("mosh tools run code on your c0mpute balance: use a full c0k_ key or the signed-in session (app-held OAuth keys cannot), and connect CoinPay at https://c0mpute.com/account", 402, "payment_required");
  return ctx.mosh;
};

const mosh: Record<string, Exec> = {
  async run(a, ctx) {
    const m = moshOf(ctx);
    const cmd = s(a.cmd, "cmd", 64 * 1024);
    try {
      return await m.exec(cmd, execOpts({ image: a.image, stdin: a.stdin, timeout_secs: a.timeout_secs, max_usd: a.max_usd }));
    } catch (e) {
      throw new ToolError(e instanceof Error ? e.message : String(e), /balance|CoinPay|top up/i.test(String(e)) ? 402 : 502, "exec_failed");
    }
  },
  async script(a, ctx) {
    const m = moshOf(ctx);
    const r = await runMoshscript(s(a.script, "script", 64 * 1024), {
      exec: m.exec,
      ai: m.ai,
      argv: Array.isArray(a.argv) ? a.argv.slice(0, 32).map(String) : [],
      signal: ctx.signal,
    });
    return { ok: r.ok, output: r.output, error: r.error, cost_usd: r.cost_usd, calls: r.calls };
  },
};

/** The executor for a tool name, or undefined. */
export function executorFor(name: string): Exec | undefined {
  if (name === "http.request") return httpRequest;
  if (instant[name]) return instant[name];
  const [provider, action] = name.split(".");
  const table: Record<string, Record<string, Exec>> = { github, slack, notion, google, mosh };
  return table[provider]?.[action] ?? moduleExecutor(name);
}
