// Chat plugins: remote MCP servers whose tools the model can use inside
// c0mpute chat (web /chat, the CLI, the desktop app, the API and our own MCP
// server all go through here). The protocol work (discovery, OAuth DCR + PKCE,
// tools/list, tools/call, the tool loop for models without native tool
// calling) is @profullstack/chat-plugins; this file is the c0mpute side:
// which plugins a person has, the extra network guard, sign-in tickets,
// approvals for destructive tools, and billing every model step to the person.

import { createHmac, timingSafeEqual } from "node:crypto";
import * as cp from "@profullstack/chat-plugins";
import { streamChatTextChain, type ChatRequest, type StreamedText, type Upstream } from "./completions";
import { contextTokensFromEnv, promptBudget } from "./context-budget";
import { CONTEXT_SLUG, ContextSession, contextPlugin, contextToolsEnabled, stripLabels } from "./context-tools";
import { checkPluginUrl, pluginGuard, PluginUrlError } from "./plugin-net";
import { PluginError, type BrakeKind, type ChatPlugin, type PluginAuth, type PluginStoreDb, type PluginTokens } from "./plugin-store";
import type { PluginEvent } from "./plugin-shared";
import { applyPolicy, describeAction, DOCS_CATALOG, FINANCE_CATALOG, policyFor, redactLog } from "./plugin-policy";
import { bareRunArgs, callMoshTool, MOSH_PLUGIN, MOSH_SLUG, runUserTurn, TurnBudget, type MoshDeps } from "../mosh/chat";
import { env, json, pluginStore, siteUrl } from "./server";

export const CALLBACK_PATH = "/api/v1/chat/plugins/callback";
/** Where our client ID metadata document is served; its full URL is our client_id on servers that read one. */
export const CLIENT_DOC_PATH = "/api/v1/chat/plugins/client.json";
export const STATE_COOKIE = "c0_plugin_state";
const TICKET_MINUTES = 10;
const APPROVAL_MINUTES = 15;
const MAX_STEPS = 6;
const UI_TEXT = 12_000;

/** Every request the package makes: its own guard plus ours. */
const NET: cp.NetOptions = { guard: pluginGuard, clientInfo: { name: "c0mpute chat", version: "1.0.0" } };

export function pluginErr(e: unknown) {
  if (e instanceof PluginError) return json({ error: { message: e.message, code: e.status } }, e.status);
  if (e instanceof PluginUrlError) return json({ error: { message: e.message, code: 400 } }, 400);
  if (e instanceof cp.PluginError) {
    const code = e.code;
    const status = ["bad_url", "insecure_url", "private_address", "not_mcp", "no_oauth_metadata", "no_pkce", "no_registration", "resource_mismatch", "bad_state", "expired"].includes(code)
      ? 400
      : 502;
    return json({ error: { message: e.message, code: status, reason: code } }, status);
  }
  console.error("chat plugins", redactLog(e));
  return json({ error: { message: `plugin error: ${e instanceof Error ? e.message : String(e)}`, code: 502 } }, 502);
}

// ── catalog ─────────────────────────────────────────────────────────────────

export type CatalogEntry = { slug: string; name: string; title: string; description: string; url: string; icon?: string; default?: boolean };

function hostOf(u: string): string {
  try {
    return new URL(u).hostname.toLowerCase();
  } catch {
    return "";
  }
}

/** Hosts whose MCP server is c0mpute's own (its tools are native in this chat). */
const isOwnHost = (u: string) => {
  const h = hostOf(u);
  return h === hostOf(siteUrl()) || h === "c0mpute.com" || h === "www.c0mpute.com";
};

/**
 * The package catalog minus c0mpute itself: its entry points at
 * c0mpute.com/api/mcp, whose hosting tools are already native in c0mpute chat.
 */
export function catalogFor(_site = siteUrl()): CatalogEntry[] {
  const money: CatalogEntry[] = [...FINANCE_CATALOG, ...DOCS_CATALOG].map((e) => ({ slug: e.slug, name: e.name, title: e.name, description: e.description, url: e.url, icon: e.icon, default: e.default }));
  const taken = new Set(money.map((e) => e.slug));
  const pkg = cp.CATALOG.filter((e) => e.url.startsWith("https://") && !isOwnHost(e.url) && !taken.has(e.slug)).map((e) => ({
    slug: e.slug,
    name: e.name,
    title: e.name,
    description: e.description ?? "",
    url: e.url,
    // CheapestWayz is on by default (chat-plugins 0.3.1): sign-in on first use, never a shared account.
    ...(e.icon ? { icon: e.icon } : {}),
    ...(e.default ? { default: true } : {}),
  }));
  return [...money, ...pkg];
}

/** A discovered auth record with the money policy's narrower scopes, when it has some. */
function withPolicyScopes(url: string, auth: PluginAuth): PluginAuth {
  const scopes = policyFor(url)?.scopes;
  return auth === "none" || !scopes ? auth : { ...auth, scopes: [...scopes] };
}

// ── add ─────────────────────────────────────────────────────────────────────

/** Add a plugin by https URL or catalog name. Re-adding the same URL refreshes it. */
export type AddOptions = {
  /** A static API key, for servers that take `Authorization: Bearer <key>` instead of (or as well as) OAuth. */
  apiKey?: string | null;
  /** The label to show instead of the server's own name. */
  title?: string | null;
  net?: cp.NetOptions;
};

export async function addPlugin(userId: string, target: string, store: PluginStoreDb = pluginStore(), opts: AddOptions = {}): Promise<ChatPlugin> {
  const net = opts.net ?? NET;
  const catalog = catalogFor();
  const raw = String(target ?? "").trim();
  const looksUrl = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) || raw.includes(".") || raw.includes("/");
  const input = cp.resolvePluginInput(raw, catalog.map((c) => ({ slug: c.slug, name: c.name, url: c.url, description: c.description })));
  if (!input || (!input.entry && !looksUrl)) {
    const names = catalog.map((c) => c.slug);
    throw new PluginError(`no catalog plugin named "${raw}"${names.length ? ` (catalog: ${names.join(", ")})` : ""}; or pass an https:// MCP server URL`, 404);
  }
  if (isOwnHost(input.url)) throw new PluginError("that is c0mpute's own MCP server: its tools are already built into this chat");
  const u = checkPluginUrl(input.url);
  const apiKey = opts.apiKey ? cleanKey(opts.apiKey) : null;
  let d: Pick<cp.DiscoveredServer, "url" | "name" | "auth"> & { title?: string; instructions?: string };
  try {
    d = await cp.discover(u.href, net);
  } catch (e) {
    // A server that answers 401 and publishes no OAuth metadata takes a key, not a sign-in.
    if (!(e instanceof cp.PluginError && e.code === "no_oauth_metadata")) throw e;
    if (!apiKey) throw new PluginError(`${u.host} needs a key and has no OAuth sign-in: add it with its API key (api_key; help: ${siteUrl()}/mcp#key-faq)`);
    const r = await withKey(u.href, apiKey, (conn) => cp.initialize(conn, net));
    const si = (r.info?.serverInfo ?? {}) as { name?: unknown; title?: unknown };
    d = {
      url: u.href,
      name: typeof si.name === "string" && si.name ? si.name : u.hostname.split(".")[0],
      title: typeof si.title === "string" ? si.title : undefined,
      auth: "none",
    };
  }
  const auth: PluginAuth = withPolicyScopes(d.url, d.auth === "none" ? "none" : { ...d.auth });
  const title = opts.title?.trim() || null;
  let p = await store.add(userId, {
    slug: input.slug,
    url: d.url,
    name: d.name || input.name,
    title: title || d.title || input.entry?.name || null,
    instructions: d.instructions || null,
    auth,
  });
  if (title) p = (await store.setTitle(userId, p.slug, title)) ?? p;
  if (apiKey) return setApiKey(store, p, apiKey, net);
  if (auth === "none" || auth.required === false) {
    await refreshTools(store, p, net).catch((e) => console.warn(`chat plugin ${p.slug}: tools/list failed: ${redactLog(e)}`));
    return (await store.get(userId, p.slug)) ?? p;
  }
  return p;
}

// ── API keys and edits ──────────────────────────────────────────────────────

const KEY_MAX = 4096;

/** One opaque token: a pasted "Bearer " prefix is dropped; whitespace or control characters are refused. */
export function cleanKey(raw: unknown): string {
  const k = String(raw ?? "")
    .trim()
    .replace(/^bearer\s+/i, "");
  if (!k || k.length > KEY_MAX || /[\s\u0000-\u001f\u007f]/.test(k)) throw new PluginError(`api_key must be one token with no spaces, at most ${KEY_MAX} characters`);
  return k;
}

/** Run one MCP call with a key; a 401/403 becomes "that key was refused". */
async function withKey<T>(url: string, key: string, fn: (conn: { url: string; token: string }) => Promise<T>): Promise<T> {
  try {
    return await fn({ url, token: key });
  } catch (e) {
    if (e instanceof cp.PluginError && (e.code === "unauthorized" || e.code === "forbidden")) throw new PluginError(`${hostOf(url)} refused that API key (help: ${siteUrl()}/mcp#key-faq)`, 400);
    throw e;
  }
}

/**
 * Check a static API key against the server (tools/list with it as the
 * bearer token), then keep it sealed like an OAuth token. No API ever
 * returns the key.
 */
export async function setApiKey(store: PluginStoreDb, p: ChatPlugin, rawKey: string, net: cp.NetOptions = NET): Promise<ChatPlugin> {
  const key = cleanKey(rawKey);
  await withKey(p.url, key, (conn) => cp.listTools(conn, { ...net, maxTools: MAX_TOOLS }));
  await store.setTokens(p.user_id, p.slug, { access_token: key, token_type: "Bearer", api_key: true });
  const fresh = (await store.get(p.user_id, p.slug)) ?? p;
  await refreshTools(store, fresh, net).catch((e) => console.warn(`chat plugin ${p.slug}: tools/list failed: ${redactLog(e)}`));
  return (await store.get(p.user_id, p.slug)) ?? fresh;
}

export type PluginPatch = {
  /** New label; null or "" goes back to the server's own name. */
  title?: string | null;
  enabled?: boolean;
  /** A new API key, or null to forget the stored key (or OAuth sign-in). */
  api_key?: string | null;
};

/** Read a PATCH body into a PluginPatch, refusing anything else. */
export function readPatch(body: unknown): PluginPatch {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new PluginError("send a JSON object: {title?, enabled?, api_key?}");
  const b = body as Record<string, unknown>;
  for (const k of Object.keys(b)) if (!["title", "enabled", "api_key"].includes(k)) throw new PluginError(`unknown field "${k}" (title, enabled, api_key)`);
  const out: PluginPatch = {};
  if ("title" in b) {
    if (b.title !== null && typeof b.title !== "string") throw new PluginError("title must be a string or null");
    out.title = b.title as string | null;
  }
  if ("enabled" in b) {
    if (typeof b.enabled !== "boolean") throw new PluginError("enabled must be true or false");
    out.enabled = b.enabled;
  }
  if ("api_key" in b) {
    if (b.api_key !== null && typeof b.api_key !== "string") throw new PluginError("api_key must be a string, or null to remove it");
    out.api_key = b.api_key === null ? null : cleanKey(b.api_key);
  }
  if (!Object.keys(out).length) throw new PluginError("nothing to change: send title, enabled or api_key");
  return out;
}

/** Edit a plugin: rename it, switch it on/off, set or clear its API key. */
export async function updatePlugin(userId: string, slug: string, patch: PluginPatch, store: PluginStoreDb = pluginStore(), net: cp.NetOptions = NET): Promise<ChatPlugin> {
  let p = await store.get(userId, slug);
  if (!p) throw new PluginError(`no chat plugin ${slug} on this account`, 404);
  // The key first: a refused key changes nothing else.
  if (typeof patch.api_key === "string") p = await setApiKey(store, p, patch.api_key, net);
  else if (patch.api_key === null) {
    await store.clearTokens(userId, slug);
    p = (await store.get(userId, slug)) ?? p;
  }
  if ("title" in patch) p = (await store.setTitle(userId, slug, patch.title ?? null)) ?? p;
  if (typeof patch.enabled === "boolean") p = (await store.setEnabled(userId, slug, patch.enabled)) ?? p;
  return p;
}

// ── sign-in tickets (one-time links for the CLI, API, MCP and desktop) ─────

function hmacKey(purpose: string): Buffer {
  const raw = env("C0MPUTE_PLUGIN_KEY");
  if (!raw) throw new PluginError("plugin sign-in is not configured on this server (C0MPUTE_PLUGIN_KEY)", 503);
  return createHmac("sha256", raw).update(`chat-plugin-${purpose}`).digest();
}

function signed(purpose: string, payload: object): string {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${body}.${createHmac("sha256", hmacKey(purpose)).update(body).digest("base64url")}`;
}

function verified<T>(purpose: string, token: unknown): T | null {
  if (typeof token !== "string" || token.length > 20_000) return null;
  const [body, sig] = token.split(".");
  if (!body || !sig) return null;
  let want: Buffer;
  try {
    want = createHmac("sha256", hmacKey(purpose)).update(body).digest();
  } catch {
    return null;
  }
  const got = Buffer.from(sig, "base64url");
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  try {
    return JSON.parse(Buffer.from(body, "base64url").toString()) as T;
  } catch {
    return null;
  }
}

export function makeTicket(userId: string, slug: string, at = Date.now()): string {
  return signed("ticket", { u: userId, s: slug, e: Math.floor(at / 1000) + TICKET_MINUTES * 60 });
}

/** The user id a ticket was issued to, if it is genuine, unexpired and for this slug. */
export function verifyTicket(ticket: string, slug: string, at = Date.now()): string | null {
  const t = verified<{ u: string; s: string; e: number }>("ticket", ticket);
  return t && t.s === slug && t.e * 1000 >= at ? t.u : null;
}

/**
 * A ticket link names the account that will receive the plugin's tokens. If
 * this browser is signed in to c0mpute as someone else, the link was made by
 * another account: connecting would hand that account this person's sign-in
 * at the provider, so it is refused.
 */
export function ticketForOtherAccount(ticketUserId: string, sessionUserId: string | null | undefined): boolean {
  return !!sessionUserId && sessionUserId !== ticketUserId;
}

/** Use a ticket up: true once, false for every later try (and for a bad ticket). */
export async function consumeTicket(ticket: string, slug: string, store: Pick<PluginStoreDb, "claimTicket"> = pluginStore()): Promise<string | null> {
  const userId = verifyTicket(ticket, slug);
  if (!userId) return null;
  return (await store.claimTicket(ticket)) ? userId : null;
}

export const connectLink = (userId: string, slug: string) =>
  `${siteUrl()}/api/v1/chat/plugins/${encodeURIComponent(slug)}/connect?t=${makeTicket(userId, slug)}`;

// ── OAuth ───────────────────────────────────────────────────────────────────

const redirectUri = () => `${siteUrl()}${CALLBACK_PATH}`;
const clientDocUrl = () => `${siteUrl()}${CLIENT_DOC_PATH}`;

/** The document served at CLIENT_DOC_PATH: who we are and where a sign-in may return. */
export function clientDocument() {
  return cp.clientMetadataDocument({ url: clientDocUrl(), redirectUris: [redirectUri()], clientName: "c0mpute chat", clientUri: siteUrl() });
}

/** The package's PluginStore (registered clients), backed by chat_plugin_clients. */
function pkgStore(store: PluginStoreDb): cp.PluginStore {
  return {
    getClient: async (key) => (await store.getClient(key)) as cp.ClientRecord | null,
    setClient: (key, client) => store.setClient(key, client),
    deleteClient: (key) => store.deleteClient(key),
  };
}

export async function startConnect(userId: string, slug: string, store: PluginStoreDb = pluginStore()) {
  let p = await store.get(userId, slug);
  if (!p) throw new PluginError(`no chat plugin ${slug} on this account`, 404);
  if (p.auth !== "none" && (p.auth.deferred || !p.auth.authorization_endpoint)) {
    // A default plugin: discover its sign-in now, the first time the person uses it.
    const d = await cp.discover(checkPluginUrl(p.url).href, NET);
    p = await store.add(userId, {
      url: p.url,
      name: d.name || p.name,
      title: p.title || d.title || null,
      instructions: d.instructions || null,
      auth: withPolicyScopes(p.url, d.auth === "none" ? "none" : { ...d.auth }),
    });
  }
  if (p.auth === "none") throw new PluginError(`${slug} needs no sign-in`);
  const { authorizeUrl, pending } = await cp.startAuth({
    ...NET,
    server: { url: p.url, name: p.name, title: p.title ?? p.name, instructions: p.instructions ?? "", auth: p.auth as cp.AuthInfo },
    redirectUri: redirectUri(),
    clientName: "c0mpute chat",
    clientUri: siteUrl(),
    // For a sign-in server that refuses to register a hosted app but reads client documents (Mozart).
    clientMetadataUrl: clientDocUrl(),
    store: pkgStore(store),
  });
  // The browser goes there, not us: https only, and never a private host.
  const au = checkPluginUrl(authorizeUrl);
  await store.savePending(userId, slug, pending.state, pending);
  return { authorizeUrl: au.href, state: pending.state };
}

export async function finishConnect(state: string, code: string, store: PluginStoreDb = pluginStore()) {
  const got = await store.takePending(state);
  if (!got) throw new PluginError("this sign-in expired or was already used; start it again");
  const p = await store.get(got.user_id, got.slug);
  if (!p) throw new PluginError("that plugin was removed");
  const tokens = await cp.finishAuth({ ...NET, pending: got.pending as cp.PendingAuth, code, state, redirectUri: redirectUri() });
  await store.setTokens(got.user_id, got.slug, tokens as PluginTokens);
  // Every new brokerage connection starts on paper; live is the person's own switch.
  if (policyFor(p.url)?.kind === "trading") await store.setTradingMode(got.user_id, got.slug, "paper");
  const fresh = await store.get(got.user_id, got.slug);
  if (fresh) await refreshTools(store, fresh).catch(() => {});
  return { userId: got.user_id, slug: got.slug, name: p.title || p.name };
}

/** The bearer token for this plugin, refreshed (and saved) first when it is about to expire. */
async function tokenFor(store: PluginStoreDb, p: ChatPlugin): Promise<string | undefined> {
  if (!p.tokens) return undefined;
  // A pasted API key has no refresh flow.
  if (p.tokens.api_key) return p.tokens.access_token;
  try {
    const { tokens, refreshed } = await cp.ensureFresh(p.tokens as cp.Tokens, NET);
    if (refreshed) await store.setTokens(p.user_id, p.slug, tokens as PluginTokens);
    return tokens.access_token;
  } catch (e) {
    console.warn(`chat plugin ${p.slug} refresh failed: ${redactLog(e)}`);
    return p.tokens.access_token;
  }
}

// ── tools ───────────────────────────────────────────────────────────────────

const MAX_TOOLS = 64;

export async function refreshTools(store: PluginStoreDb, p: ChatPlugin, net: cp.NetOptions = NET) {
  const token = await tokenFor(store, p);
  const tools = applyPolicy(policyFor(p.url), await cp.listTools({ url: p.url, ...(token ? { token } : {}) }, { ...net, maxTools: MAX_TOOLS }), p.trading_mode);
  await store.setTools(
    p.user_id,
    p.slug,
    tools.map((t) => ({ name: t.name, description: (t.description ?? "").slice(0, 300), destructive: cp.needsApproval(t) })),
  );
  return tools;
}

/** A plugin can be used when it is on and either needs no sign-in or has a token. */
const usable = (p: ChatPlugin) => p.enabled && (p.auth === "none" || p.auth.required === false || !!p.token);

/** Enabled, usable plugins with their live tool lists, as the loop takes them. Failures become events. */
export async function livePlugins(
  userId: string,
  store: PluginStoreDb,
  emit: (e: PluginEvent) => void,
  net: cp.NetOptions = NET,
  policy: typeof policyFor = policyFor,
): Promise<cp.Plugin[]> {
  const all = (await store.list(userId)).filter(usable);
  const out = await Promise.all(
    all.map(async (p): Promise<cp.Plugin | null> => {
      try {
        const token = await tokenFor(store, p);
        // Money plugins: only allowlisted reads run on their own; everything else asks (plugin-policy.ts).
        const tools = applyPolicy(policy(p.url), await cp.listTools({ url: p.url, ...(token ? { token } : {}) }, { ...net, maxTools: MAX_TOOLS }), p.trading_mode);
        return { slug: p.slug, name: p.title || p.name, url: p.url, ...(token ? { token } : {}), enabled: true, tools };
      } catch (e) {
        const reauth = e instanceof cp.PluginError && e.code === "unauthorized";
        emit({ type: "plugin_error", plugin: p.slug, message: reauth ? `${p.slug} needs you to sign in again (/plugin connect ${p.slug})` : `${p.slug} is unavailable: ${e instanceof Error ? e.message : e}` });
        if (isBlocked(e)) await noteBlock(store, userId, p.slug, emit);
        else await noteOutcome(store, userId, p.slug, false, emit);
        return null;
      }
    }),
  );
  return out.filter((x): x is cp.Plugin => !!x && x.tools.length > 0);
}

/** Does this account have any usable plugin on? (no network) */
export async function hasEnabledPlugins(userId: string, store: PluginStoreDb = pluginStore()): Promise<boolean> {
  try {
    return (await store.list(userId)).some(usable);
  } catch {
    return false;
  }
}

// ── approvals ───────────────────────────────────────────────────────────────

/** A signed approval for one exact call (plugin, tool, arguments), bound to the account. */
export function approvalToken(userId: string, slug: string, tool: string, args: unknown, at = Date.now()): string {
  return signed("approve", { u: userId, p: slug, t: tool, a: args ?? {}, e: Math.floor(at / 1000) + APPROVAL_MINUTES * 60 });
}

export function readApproval(userId: string, token: unknown, at = Date.now()): { slug: string; tool: string; args: Record<string, unknown> } | null {
  const t = verified<{ u: string; p: string; t: string; a: Record<string, unknown>; e: number }>("approve", token);
  if (!t || t.u !== userId || t.e * 1000 < at) return null;
  return { slug: t.p, tool: t.t, args: t.a && typeof t.a === "object" ? t.a : {} };
}

// ── the tool loop ───────────────────────────────────────────────────────────

export type PluginChatResult = { text: string; model: string; stopped: "done" | "approval" };

/**
 * One chat turn with the person's plugins, through the package's tool loop in
 * prompt mode (Infernet's chat has no native tool calling). Every model step
 * is a normal billed completion on `upstream`. A destructive call stops the
 * turn with an `approval_needed` event carrying a signed token; sending the
 * same messages back with `approvals: [token]` resumes the loop by running
 * exactly that call first.
 */
/**
 * Thread an interrupt into every plugin request (tool calls, tools/list): the
 * tool loop has no signal of its own, so a Stop used to wait for the running
 * tool (up to 60 s) and only took effect at the next model step.
 */
export function withSignal(net: cp.NetOptions, signal?: AbortSignal): cp.NetOptions {
  if (!signal) return net;
  const base = net.fetch ?? fetch;
  const wrapped = ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const s = init?.signal ? AbortSignal.any([init.signal, signal]) : signal;
    return base(input, { ...init, signal: s });
  }) as typeof fetch;
  return { ...net, fetch: wrapped };
}

// ── brakes (board meeting 2026-11-25: caps, auto-disable, capacity throttle) ──────

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const intEnv = (k: string, d: number) => {
  const n = Number(env(k));
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : d;
};
/** Consecutive failed calls before a plugin is switched off for the account. */
export const failLimit = () => intEnv("C0MPUTE_PLUGIN_FAIL_LIMIT", 5);
const stepsPerHour = () => intEnv("C0MPUTE_PLUGIN_STEPS_PER_HOUR", 120);
const stepsPerDay = () => intEnv("C0MPUTE_PLUGIN_STEPS_PER_DAY", 600);
/** Plugin turns running at once on this server; more get a "busy, try again" answer, not a queue that grows. */
const maxTurns = () => intEnv("C0MPUTE_PLUGIN_CONCURRENCY", 12);

/** Calls the network guard blocked (a private or internal address) before a plugin is switched off. */
export const blockLimit = () => intEnv("C0MPUTE_PLUGIN_BLOCK_LIMIT", 3);
const numEnv = (k: string, d: number) => {
  const n = Number(env(k));
  return Number.isFinite(n) && n > 0 ? n : d;
};
/** What one account's plugin turns may cost in a UTC day: model steps at the network's posted price. */
export const spendPerDay = () => numEnv("C0MPUTE_PLUGIN_SPEND_PER_DAY_USD", 5);
/** Inference jobs in flight per GPU node at which a new plugin turn waits instead of joining the queue. */
export const queuePerGpu = () => intEnv("C0MPUTE_PLUGIN_QUEUE_PER_GPU", 4);
/** Jobs one GPU node works on at once, for the utilization figure the promotion brake reads. */
export const gpuSlots = () => intEnv("C0MPUTE_GPU_SLOTS", 2);

export type GpuLoad = { inFlight: number; gpus: number };

/** Inference jobs in flight against the GPU nodes online: 0 idle, 1 every slot busy. */
export const gpuUtilization = (l: GpuLoad) => (l.gpus > 0 ? Math.min(1, l.inFlight / (l.gpus * gpuSlots())) : l.inFlight > 0 ? 1 : 0);

/**
 * The GPU queue-depth throttle: with the inference queue at its limit, a new
 * tool-using turn is told it is on a waitlist (nothing charged) instead of
 * adding six more model steps to a queue the paying chats are already in.
 * No reading (the aggregator is down) lets the turn through.
 */
export function gpuThrottle(load: GpuLoad | null): { ok: true } | { ok: false; retryAfter: number; message: string } {
  if (!load) return { ok: true };
  const limit = Math.max(1, load.gpus) * queuePerGpu();
  if (load.inFlight < limit) return { ok: true };
  const retryAfter = Math.min(600, 30 * (load.inFlight - limit + 1));
  return {
    ok: false,
    retryAfter,
    message: `the network's GPUs are busy (${load.inFlight} jobs in flight on ${load.gpus} GPU node${load.gpus === 1 ? "" : "s"}), so tool-using chats are on a waitlist right now; nothing was charged. Try again in about ${Math.max(1, Math.ceil(retryAfter / 60))} min (plain chat still works: plugins: false or /plugin off)`,
  };
}

let loadAt = 0;
let loadSeen: GpuLoad | null = null;
/** The network's inference queue and GPU nodes, from the status aggregator (15 s cache). Null when unknown. */
export async function gpuLoad(at = Date.now()): Promise<GpuLoad | null> {
  if (process.env.NODE_ENV === "test" || env("C0MPUTE_PLUGIN_GPU_THROTTLE") === "0") return null;
  if (at - loadAt < 15_000) return loadSeen;
  loadAt = at;
  try {
    const { getStatusPayload } = await import("../status");
    const st = await getStatusPayload();
    if (!st.ok || st.source !== "aggregator") return (loadSeen = null);
    const tags = st.network.workers_with_tag ?? {};
    const gpus = ["c0mpute:gpu:nvidia", "c0mpute:gpu:amd", "c0mpute:gpu:apple"].reduce((n, t) => n + (Number(tags[t]) || 0), 0);
    const inFlight = Number(st.network.workload_types?.["infernet.inference"]?.jobs_in_flight ?? st.network.jobs_in_flight) || 0;
    return (loadSeen = { inFlight, gpus });
  } catch {
    return (loadSeen = null);
  }
}

const BLOCKED = /private address|points at this machine|not a public (?:address|host)/i;
/** Did the network guard refuse this call (an SSRF attempt, or DNS that now points inside)? */
export function isBlocked(e: unknown): boolean {
  if (e instanceof PluginUrlError) return true;
  if (e instanceof cp.PluginError && e.code === "private_address") return true;
  return BLOCKED.test(typeof e === "string" ? e : e instanceof Error ? e.message : "");
}

const utcDay = (at = Date.now()) => new Date(at).toISOString().slice(0, 10);

/** Log that a brake acted; never fails the turn. */
async function brake(store: PluginStoreDb, kind: BrakeKind, userId: string, slug: string | null = null, detail: string | null = null) {
  try {
    await store.brakeEvent(kind, userId, slug, detail);
  } catch (e) {
    console.warn(`chat plugins: brake event ${kind} not saved: ${redactLog(e)}`);
  }
}

/** A person tried to add a server at a private or internal address: counted, so a probing spree shows up. */
export async function noteBlockedAttempt(userId: string, target: string, store: PluginStoreDb = pluginStore()) {
  let host = "";
  try {
    host = new URL(target).hostname;
  } catch {}
  await brake(store, "ssrf_block", userId, null, host || "bad url");
}

type Price = { input_per_m_usd: number; output_per_m_usd: number };
async function postedPrice(model: string): Promise<Price | null> {
  if (process.env.NODE_ENV === "test") return null;
  const { price } = await import("../marketer/server");
  return price(model);
}

type StepWindow = { start: number; n: number };
const stepWindows = new Map<string, StepWindow>();
let activeTurns = 0;

function stepWindow(key: string, span: number, at: number): StepWindow {
  const w = stepWindows.get(key);
  return !w || at - w.start >= span ? { start: at, n: 0 } : w;
}

/** Can this account start another tool-using turn? (per-hour and per-day tool-step caps) */
export function stepBudget(userId: string, at = Date.now()): { ok: true } | { ok: false; retryAfter: number; message: string } {
  for (const [suffix, span, max, label] of [
    ["h", HOUR, stepsPerHour(), "an hour"],
    ["d", DAY, stepsPerDay(), "a day"],
  ] as const) {
    const w = stepWindow(`${userId}:${suffix}`, span, at);
    if (w.n >= max) {
      const retryAfter = Math.ceil((w.start + span - at) / 1000);
      return { ok: false, retryAfter, message: `you have used this account's ${max} plugin tool steps ${label}; plugins work again in ${Math.ceil(retryAfter / 60)} min (plain chat still works: plugins: false or /plugin off)` };
    }
  }
  return { ok: true };
}

/** Count one tool call against the account's caps. */
export function countStep(userId: string, at = Date.now()) {
  if (stepWindows.size > 50_000) for (const [k, w] of stepWindows) if (at - w.start >= DAY) stepWindows.delete(k);
  for (const [suffix, span] of [
    ["h", HOUR],
    ["d", DAY],
  ] as const) {
    const key = `${userId}:${suffix}`;
    const w = stepWindow(key, span, at);
    w.n++;
    stepWindows.set(key, w);
  }
}

/** Tests only. */
export function resetBrakes() {
  stepWindows.clear();
  activeTurns = 0;
  loadAt = 0;
  loadSeen = null;
}

/**
 * Record one call's outcome; after failLimit() failures in a row the plugin is switched off for
 * this account and the person is told how to turn it back on.
 */
async function noteOutcome(store: PluginStoreDb, userId: string, slug: string, ok: boolean, emit: (e: PluginEvent) => void) {
  try {
    const n = await store.noteCall(userId, slug, ok);
    if (!ok && n >= failLimit()) {
      await store.setEnabled(userId, slug, false);
      await store.noteCall(userId, slug, true);
      await brake(store, "auto_disable", userId, slug, `${n} failed calls`);
      emit({ type: "plugin_error", plugin: slug, message: `${slug} was switched off after ${n} failed calls in a row; fix it (/plugin key or /plugin connect) and turn it back on with /plugin on ${slug}` });
    }
  } catch (e) {
    console.warn(`chat plugin ${slug}: failure count not saved: ${redactLog(e)}`);
  }
}

/**
 * The network guard blocked a call to this plugin. Every block is logged; after blockLimit() of
 * them the plugin is switched off for the account, however many calls succeeded in between.
 */
async function noteBlock(store: PluginStoreDb, userId: string, slug: string, emit: (e: PluginEvent) => void) {
  try {
    const n = await store.noteBlocked(userId, slug);
    await brake(store, "ssrf_block", userId, slug);
    if (n >= blockLimit()) {
      await store.setEnabled(userId, slug, false);
      await brake(store, "auto_disable", userId, slug, `${n} blocked calls`);
      emit({
        type: "plugin_error",
        plugin: slug,
        message: `${slug} was switched off after ${n} calls to a private or internal address were blocked; point it at a public https server, then turn it back on with /plugin on ${slug}`,
      });
    }
  } catch (e) {
    console.warn(`chat plugin ${slug}: block count not saved: ${redactLog(e)}`);
  }
}

export async function runPluginChat(opts: {
  userId: string;
  upstream: Upstream;
  req: ChatRequest;
  approvals?: unknown[];
  emit: (e: PluginEvent) => void;
  store?: PluginStoreDb;
  signal?: AbortSignal;
  /** Progress for the person while the turn runs (": status" lines in the web chat). */
  status?: (message: string) => void;
  /** Infernet's route info for each model step (`: route` lines), as JSON text. */
  route?: (json: string) => void;
  /** Models to try, in order, when req.model does not answer or writes too slowly (the router's fallbacks). */
  fallbackModels?: string[];
  /** A model was given up on mid-turn (slow: it was answering under the pace floor). */
  modelFailed?: (model: string, ms: number, slow: boolean) => void;
  /** A model step answered: how long it took and how fast it wrote (the router learns speeds from it). */
  modelAnswered?: (model: string, call: { ms: number; outTokens: number; genMs?: number; firstTokenMs?: number }) => void;
  /** Tests only: network options for a local MCP server. */
  net?: cp.NetOptions;
  /** Tests only: the money policy for a local URL. */
  policy?: typeof policyFor;
  /** Tests only: the network's GPU load, in place of the status aggregator. */
  gpu?: () => Promise<GpuLoad | null>;
  /** Tests only: a model's posted price, in place of the network's. */
  priceOf?: (model: string) => Promise<Price | null>;
  /**
   * moshscript (lib/mosh/chat.ts): the person's own `$(cmd)` and scripts run
   * first, and the model gets the built-in mosh__run / mosh__script tools.
   * Null or absent: off.
   */
  mosh?: MoshDeps | null;
}): Promise<PluginChatResult> {
  const store = opts.store ?? pluginStore();
  const net = withSignal(opts.net ?? NET, opts.signal);
  const policy = opts.policy ?? policyFor;
  const plugins = await livePlugins(opts.userId, store, opts.emit, net, policy);
  if (!plugins.length && !opts.mosh) {
    opts.status?.("asking a node…");
    const t0 = Date.now();
    const r = await streamChatTextChain(opts.upstream, opts.req, modelChain(opts), { signal: opts.signal, onStatus: opts.status, onRoute: opts.route, onFailed: opts.modelFailed });
    answered(opts, r, Date.now() - t0);
    return { text: r.text, model: r.model, stopped: "done" };
  }
  const budget = stepBudget(opts.userId);
  if (!budget.ok) {
    await brake(store, "step_cap", opts.userId);
    throw new PluginError(budget.message, 429);
  }
  const cap = spendPerDay();
  const spent = await store.spendOn(opts.userId, utcDay()).catch(() => ({ usd: 0, steps: 0 }));
  if (spent.usd >= cap) {
    await brake(store, "spend_cap", opts.userId, null, `$${spent.usd.toFixed(4)} of $${cap}`);
    throw new PluginError(
      `this account's tool-using chats have used their $${cap.toFixed(2)} for today (UTC); nothing more was charged and plugins work again tomorrow (plain chat still works: plugins: false or /plugin off)`,
      429,
    );
  }
  const wait = gpuThrottle(await (opts.gpu ?? gpuLoad)().catch(() => null));
  if (!wait.ok) {
    await brake(store, "waitlist", opts.userId);
    throw new PluginError(wait.message, 503);
  }
  if (activeTurns >= maxTurns()) {
    await brake(store, "capacity", opts.userId);
    throw new PluginError("tool-using chats on c0mpute are at capacity right now; nothing was charged, try again in a minute (plain chat still works: plugins: false)", 503);
  }
  activeTurns++;
  try {
    return await pluginTurn(opts, store, net, policy, plugins);
  } finally {
    activeTurns--;
  }
}

/** The turn's model, then the router's fallbacks; empty when no model is pinned. */
function modelChain(opts: { req: ChatRequest; fallbackModels?: string[] }): string[] {
  return opts.req.model ? [opts.req.model, ...(opts.fallbackModels ?? [])] : [];
}

/** Report an answered step; the time covers a failed-over model's wait too, so only the writing speed is exact. */
function answered(opts: { modelAnswered?: (model: string, call: { ms: number; outTokens: number; genMs?: number; firstTokenMs?: number }) => void }, r: StreamedText, ms: number) {
  try {
    opts.modelAnswered?.(r.model, { ms, outTokens: Number(r.usage?.completion_tokens) || Math.ceil(r.text.length / 4), genMs: r.genMs, firstTokenMs: r.firstTokenMs });
  } catch {
    /* learning never breaks a reply */
  }
}

async function pluginTurn(
  opts: Parameters<typeof runPluginChat>[0],
  store: PluginStoreDb,
  net: cp.NetOptions,
  policy: typeof policyFor,
  plugins: cp.Plugin[],
): Promise<PluginChatResult> {
  let model = opts.req.model ?? "auto";
  let chain = modelChain(opts);
  const outcomes: Promise<void>[] = [];
  // Model-driven context (lib/chat/context-tools.ts): context__collapse /
  // context__recall ride with the person's plugins unless one of theirs is
  // already called "context" or CHAT_CONTEXT_TOOLS is off.
  const ctx =
    contextToolsEnabled() && !plugins.some((p) => p.slug === CONTEXT_SLUG)
      ? new ContextSession({
          budget: promptBudget(contextTokensFromEnv(), opts.req.max_tokens),
          saved: await store.contextCollapses(opts.userId).catch(() => []),
          persist: (c) => store.saveContextCollapse(opts.userId, c),
          model: () => model,
        })
      : null;
  const complete = async (msgs: { role: string; content: string }[]) => {
    if (opts.signal?.aborted) throw new Error("cancelled");
    const plain = msgs
      .filter((m) => m.role === "system" || m.role === "user" || m.role === "assistant")
      .map((m) => ({ role: m.role as "system" | "user" | "assistant", content: typeof m.content === "string" ? m.content : "" }));
    const messages = ctx ? (ctx.view(plain) as typeof plain) : plain;
    opts.status?.("asking a node…");
    const t0 = Date.now();
    const r = await streamChatTextChain(opts.upstream, { ...opts.req, messages }, chain, {
      signal: opts.signal,
      onStatus: opts.status,
      onRoute: opts.route,
      onFailed: (m, ms, slow) => {
        // Later steps of this turn skip it too.
        chain = chain.filter((x) => x !== m);
        opts.modelFailed?.(m, ms, slow);
      },
    });
    answered(opts, r, Date.now() - t0);
    model = r.model;
    // Each model step counts toward the account's daily spend cap, at the network's posted price.
    const inTokens = Number(r.usage?.prompt_tokens) || Math.ceil(messages.reduce((n, m) => n + m.content.length, 0) / 4);
    const outTokens = Number(r.usage?.completion_tokens) || Math.ceil(r.text.length / 4);
    outcomes.push(
      (async () => {
        const pr = await (opts.priceOf ?? postedPrice)(r.model).catch(() => null);
        const usd = pr ? (inTokens * pr.input_per_m_usd + outTokens * pr.output_per_m_usd) / 1e6 : 0;
        await store.addSpend(opts.userId, utcDay(), usd, 1).catch((e) => console.warn(`chat plugins: spend not saved: ${redactLog(e)}`));
      })(),
    );
    const text = ctx ? stripLabels(r.text) : r.text;
    // A bare {"cmd": ...} reply is a run call missing its tool name: hand it to the loop as one,
    // not to the person as the answer (2026-12-02 share f-5M5tXyrsO-7FAM).
    const bare = mosh ? bareRunArgs(text) : null;
    return bare ? "```tool_call\n" + JSON.stringify({ name: cp.toolName(MOSH_SLUG, "run"), arguments: bare }) + "\n```" : text;
  };
  // moshscript: built in unless one of the person's plugins is already called "mosh".
  const mosh = opts.mosh && !plugins.some((p) => p.slug === MOSH_SLUG) ? { deps: opts.mosh, budget: new TurnBudget(), signal: opts.signal, status: opts.status } : null;
  const callTool: cp.ToolLoopOptions["callTool"] =
    ctx || mosh
      ? (plugin, tool, args) =>
          mosh && plugin.slug === MOSH_SLUG
            ? callMoshTool(tool, (args ?? {}) as Record<string, unknown>, mosh)
            : ctx && plugin.slug === CONTEXT_SLUG
              ? ctx.call(tool, (args ?? {}) as Record<string, unknown>)
              : cp.callTool({ url: plugin.url, token: plugin.token }, tool, args, { ...net, timeoutMs: 60_000, modelTextLimit: cp.MODEL_TEXT_LIMIT })
      : undefined;

  // A call the person approved: resume as if the model had just asked for it.
  let messages: { role: string; content: string }[] = opts.req.messages.slice();
  // The person's own `$(cmd)` and pasted scripts run before the model reads the
  // turn (not when resuming an approved call: that turn already ran them).
  if (mosh && !(opts.approvals ?? []).length) messages = await runUserTurn(opts.req.messages, { ...mosh, emit: opts.emit });
  let resume: cp.ToolLoopOptions["resume"];
  const approved = (opts.approvals ?? []).map((t) => readApproval(opts.userId, t)).find(Boolean);
  if (approved) {
    const plugin = plugins.find((p) => p.slug === approved.slug);
    const tool = plugin?.tools.find((t) => t.name === approved.tool);
    if (plugin && tool) {
      const name = cp.toolName(plugin.slug, tool.name);
      messages = [...messages, { role: "assistant", content: "```tool_call\n" + JSON.stringify({ name, arguments: approved.args }) + "\n```" }];
      const call: cp.ApprovalCall = {
        id: `call_${Date.now().toString(36)}`,
        name,
        plugin: plugin.slug,
        pluginName: plugin.name ?? plugin.slug,
        tool: tool.name,
        title: tool.title || tool.name,
        arguments: approved.args,
        annotations: tool.annotations ?? {},
        kind: "prompt",
      };
      countStep(opts.userId);
      opts.emit({ type: "tool_call", id: call.id, plugin: call.plugin, tool: call.tool, arguments: call.arguments });
      resume = { pending: { call, remaining: [], step: 1, messages: [] }, decision: "allow" };
    }
  }

  const r = await cp.runToolLoop({
    messages,
    plugins: [...plugins, ...(ctx ? [contextPlugin] : []), ...(mosh ? [MOSH_PLUGIN] : [])],
    complete,
    ...(callTool ? { callTool } : {}),
    protocol: "prompt",
    maxSteps: MAX_STEPS,
    net: { ...net, timeoutMs: 60_000 },
    approve: () => "pending",
    ...(resume ? { resume } : {}),
    onEvent: (e) => {
      if (e.type === "tool_call") {
        countStep(opts.userId);
        opts.status?.(`running ${e.plugin} · ${e.tool}…`);
        opts.emit({ type: "tool_call", id: e.id, plugin: e.plugin, tool: e.tool, arguments: e.arguments });
      } else if (e.type === "tool_result") {
        opts.emit({ type: "tool_result", id: e.id, plugin: e.plugin, tool: e.tool, ok: !e.isError, text: (e.text || "").slice(0, UI_TEXT) });
        // The built-in context tools are not a server that can fail or be switched off.
        if ((e.plugin !== CONTEXT_SLUG || !ctx) && (e.plugin !== MOSH_SLUG || !mosh))
          outcomes.push(e.isError && isBlocked(e.text || "") ? noteBlock(store, opts.userId, e.plugin, opts.emit) : noteOutcome(store, opts.userId, e.plugin, !e.isError, opts.emit));
      } else if (e.type === "approval_needed") {
        const c = e.call;
        const url = plugins.find((p) => p.slug === c.plugin)?.url ?? "";
        const summary = describeAction(policy(url), c.tool, c.arguments ?? {});
        opts.emit({
          type: "approval_needed",
          id: c.id,
          plugin: c.plugin,
          tool: c.tool,
          arguments: c.arguments,
          approval: approvalToken(opts.userId, c.plugin, c.tool, c.arguments),
          ...(summary ? { summary } : {}),
        });
      }
    },
  });
  await Promise.all(outcomes);
  return { text: r.text, model, stopped: r.status === "pending" ? "approval" : "done" };
}
