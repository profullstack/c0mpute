// MCP for c0mpute tools.
//
// 1. The session MCP server, POST /api/mcp/tools (Bearer c0k_ key or the
//    c0mpute OAuth sign-in): tools/list is exactly the tools THIS person can
//    run (their linked accounts plus the instant tools), optionally narrowed
//    with ?tools=github.*,nichedb.search&provider=...&tag=read. Each tool
//    keeps its catalog name with "." as "_" (github.list_repos ->
//    github_list_repos), because some MCP clients refuse dots.
// 2. Management tools on the main MCP server (/api/mcp): tools_catalog,
//    tools_run, connections_list, connections_add, connections_remove.

import { filterTools, fromMcpName, mcpName, publicTool, TOOLS, FREE_CALLS_PER_DAY, type ToolFilter, type ToolSpec } from "./catalog";
import { createTokenConnection, verifyToken } from "./connections";
import { PROVIDERS, PROVIDER_IDS, providerStatus } from "./providers";
import { availableTools, executeTool, type Caller, type ServiceDeps } from "./service";
import { publicConnection } from "./store";

export const SESSION_PROTOCOL = "2025-06-18";

type Rpc = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> };
const ok = (id: Rpc["id"], result: unknown) => ({ jsonrpc: "2.0", id: id ?? null, result });
const fail = (id: Rpc["id"], code: number, message: string) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
const text = (t: string, isError = false) => ({ content: [{ type: "text", text: t }], ...(isError ? { isError } : {}) });

export function mcpToolEntry(t: ToolSpec) {
  return {
    name: mcpName(t.name),
    title: t.name,
    description: `${t.description} [c0mpute tool ${t.name}, ${t.free ? "free" : t.price_usd === 0 ? "billed by what it runs" : `$${t.price_usd} per successful call after the first ${FREE_CALLS_PER_DAY} successful calls per account per UTC day`}]`,
    inputSchema: t.parameters,
    annotations: { title: t.name, readOnlyHint: !t.mutating, destructiveHint: t.mutating, openWorldHint: true },
  };
}

export type SessionCtx = { caller: Caller; deps: ServiceDeps; filter: ToolFilter; signal?: AbortSignal; session: string };

/** The tools this session exposes. */
export async function sessionTools(ctx: SessionCtx): Promise<ToolSpec[]> {
  const conns = ctx.caller.connections ? await ctx.deps.store.list(ctx.caller.owner).catch(() => []) : [];
  return availableTools(filterTools(TOOLS, ctx.filter), ctx.deps.env, conns, ctx.caller.connections);
}

export async function handleSessionRpc(msg: Rpc, ctx: SessionCtx): Promise<object | null> {
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) return fail(null, -32600, "invalid request");
  const { id, method, params = {} } = msg;
  switch (method) {
    case "initialize":
      return ok(id, {
        protocolVersion: SESSION_PROTOCOL,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "c0mpute-tools", title: "c0mpute tools", version: "1.0.0" },
        instructions:
          `First, the c0mpute toolkit (c0mpute.ask, c0mpute.models, c0mpute.rent_menu, c0mpute.status) and the free Profullstack network toolkit (profullstack.products, books, latest, search, summarize: Profullstack's own sites, blogs and podcast). Then c0mpute tools run on the c0mpute server with this person's linked accounts (GitHub, Slack, Notion, Google, any HTTPS API) and keyless instant tools (nichedb search, threatcrush reputation, r4ck server search, readm3 read_url, web fetch, crawl.screenshot). Credentials never reach you. The first ${FREE_CALLS_PER_DAY} successful tool calls per account each UTC day are free, shared across API keys and MCP sessions; later successful calls are billed to the c0mpute balance. Link more accounts at https://c0mpute.com/account/connections.`,
      });
    case "ping":
      return ok(id, {});
    case "notifications/initialized":
    case "notifications/cancelled":
      return null;
    case "tools/list":
      return ok(id, { tools: (await sessionTools(ctx)).map(mcpToolEntry) });
    case "tools/call": {
      const name = String(params.name ?? "");
      const spec = fromMcpName(name) ?? TOOLS.find((t) => t.name === name);
      const allowed = spec && (await sessionTools(ctx)).some((t) => t.name === spec.name);
      if (!spec || !allowed) return fail(id, -32602, `unknown tool: ${name}`);
      const args = (params.arguments ?? {}) as Record<string, unknown>;
      const r = await executeTool(ctx.deps, ctx.caller, { tool: spec.name, args, via: "mcp", session: ctx.session, signal: ctx.signal });
      if (!r.ok) return ok(id, { ...text(`${r.error}${r.code === "payment_required" ? " (top up: https://c0mpute.com/checkout)" : ""}`, true), _meta: { c0mpute: { call_id: r.call_id, code: r.code } } });
      return ok(id, { ...text(JSON.stringify(r.result)), _meta: { c0mpute: { call_id: r.call_id, cost_usd: r.cost_usd, free: r.free, verdict: r.verdict } } });
    }
    default:
      if (id === undefined) return null;
      return fail(id, -32601, `method not found: ${method}`);
  }
}

// ── management tools on the main MCP server ──────────────────────────────

export const TOOLS_ADMIN_MCP = [
  {
    name: "tools_catalog",
    description: "The c0mpute tool catalog: tools c0mpute runs server-side (GitHub, GitLab, Slack, Discord, Telegram, Notion, Linear, Jira, Confluence, Asana, Trello, ClickUp, Airtable, HubSpot, Shopify, Zendesk, Intercom, Cloudflare, Vercel, Sentry, PagerDuty, Mailchimp, Supabase, Todoist, Figma, Google, Microsoft 365 and more, http.request, and keyless instant tools), with prices and whether you can run each now. Filter by `tools` patterns (github.*), `provider` or `tag`.",
    inputSchema: { type: "object", properties: { tools: { type: "string", description: "Comma list of patterns, e.g. github.*,nichedb.search" }, provider: { type: "string" }, tag: { type: "string" } } },
    annotations: { title: "c0mpute tool catalog", readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "tools_run",
    description: "Run one c0mpute tool by catalog name (e.g. nichedb.search, github.list_repos) with your linked account; billed per successful call after the daily free calls. For a per-tool MCP server use https://c0mpute.com/api/mcp/tools.",
    inputSchema: { type: "object", properties: { tool: { type: "string" }, args: { type: "object" }, connection_id: { type: "string", description: "Which linked account (default: the most recently used of that provider)." } }, required: ["tool"] },
    annotations: { title: "Run a c0mpute tool", readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
  {
    name: "connections_list",
    description: "Your linked accounts for c0mpute tools (id, provider, label, account, status; never secrets) and how each provider can be connected.",
    inputSchema: { type: "object", properties: {} },
    annotations: { title: "Linked accounts", readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "connections_add",
    description: "Link an account with a token: github (personal access token), slack (bot token), notion (integration token), gitlab, discord, telegram, linear, jira, confluence, asana, trello, clickup, airtable, hubspot, shopify, zendesk, intercom, cloudflare, vercel, sentry, pagerduty, mailchimp, supabase, todoist, figma, or http (base_url + token, optional header). Some need extra fields (jira/confluence: site + email; shopify: shop; zendesk: subdomain + email; trello: key); connections_list shows each provider's fields. The token is checked with the provider, then sealed; it is never shown again.",
    inputSchema: { type: "object", properties: { provider: { type: "string", enum: PROVIDER_IDS.filter((id) => !!PROVIDERS[id].token) }, token: { type: "string" }, label: { type: "string" }, fields: { type: "object", description: "Extra values the provider needs, e.g. { site: \"acme\", email: \"me@acme.com\" }.", additionalProperties: { type: "string" } }, base_url: { type: "string" }, header: { type: "string" } }, required: ["provider", "token"] },
    annotations: { title: "Link an account", readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  {
    name: "connections_remove",
    description: "Revoke a linked account by id (its sealed credential is erased).",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    annotations: { title: "Remove a linked account", readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  },
] as const;

export const TOOLS_ADMIN_NAMES = new Set<string>(TOOLS_ADMIN_MCP.map((t) => t.name));

export async function toolsAdminMcp(name: string, args: Record<string, unknown>, caller: Caller, deps: ServiceDeps, signal?: AbortSignal): Promise<{ text: string; isError?: boolean }> {
  try {
    if (name === "tools_catalog") {
      const list = (v: unknown) => (typeof v === "string" ? v.split(",").map((x) => x.trim().toLowerCase()).filter(Boolean) : []);
      const tools = filterTools(TOOLS, { patterns: list(args.tools), providers: list(args.provider), tags: list(args.tag) });
      const conns = await deps.store.list(caller.owner).catch(() => []);
      const avail = new Set(availableTools(tools, deps.env, conns, caller.connections).map((t) => t.name));
      return { text: JSON.stringify(tools.map((t) => ({ ...publicTool(t, deps.env), available: avail.has(t.name) }))) };
    }
    if (name === "tools_run") {
      if (typeof args.tool !== "string") return { text: "tools_run needs `tool`", isError: true };
      const r = await executeTool(deps, caller, { tool: args.tool, args: (args.args ?? {}) as Record<string, unknown>, connection_id: typeof args.connection_id === "string" ? args.connection_id : null, via: "mcp", signal });
      return r.ok ? { text: JSON.stringify({ result: r.result, cost_usd: r.cost_usd, free: r.free, call_id: r.call_id }) } : { text: r.error, isError: true };
    }
    if (name === "connections_list") {
      const list = await deps.store.list(caller.owner);
      return { text: JSON.stringify({ connections: list.map(publicConnection), providers: PROVIDER_IDS.map((id) => providerStatus(PROVIDERS[id], deps.env)) }) };
    }
    if (name === "connections_add") {
      if (!caller.connections) return { text: "this sign-in cannot link accounts", isError: true };
      const c = await createTokenConnection(deps.store, caller.owner, args, (p, s, m) => verifyToken(p, s, fetch, m));
      return { text: JSON.stringify(publicConnection(c)) };
    }
    if (name === "connections_remove") {
      if (typeof args.id !== "string") return { text: "connections_remove needs `id`", isError: true };
      const removed = await deps.store.remove(caller.owner, args.id);
      return removed ? { text: `removed ${args.id}` } : { text: `no connection ${args.id}`, isError: true };
    }
    return { text: `unknown tool: ${name}`, isError: true };
  } catch (e) {
    return { text: e instanceof Error ? e.message : String(e), isError: true };
  }
}
