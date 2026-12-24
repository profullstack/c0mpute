// Server-side wiring for c0mpute chat: the store (a local SQLite file), request auth,
// CoinPay OAuth, the Infernet upstream and a per-user rate limit.
import { Database } from "@sqlitecloud/drivers";
import { labelerFromEnv, moderatePush } from "./moderation";
import { unwrapData } from "./envelope";
import { infernetCall, modelPool, sharedRouter, sqlStatsStore } from "./routed";
// Read at runtime: Next can inline a literal `process.env.NAME` at build time.
export const env = (name: string): string => (process.env as Record<string, string | undefined>)[name] ?? "";

import { createStore, type Sql, type Store, type User } from "./store";
import { billedSubjectHeaders } from "./billed-subject";
import { createSpendStore, spendFromCharge, USAGE_CHARGE_PATH, type SpendStore } from "../earnings/spend";
import { createPushStore, type PushStore } from "./push";
import { createOAuthStore, type OAuthStore } from "./oauth";
import { createStorageStore, type StorageStore } from "./storage";
import { createPluginStore, pluginKey, type PluginStoreDb } from "./plugin-store";
import { DEFAULT_PLUGINS } from "./plugin-policy";
import { convoKey, createConvoStore, type ConvoStore } from "./convo-store";
import { createShareStore, type ShareStore } from "./share-store";
import { createLiveStore } from "../live/store";
import { createMediaStore, type MediaKind, type MediaStore } from "./media-owners";
import { localSql } from "../db/local";

// ── store ────────────────────────────────────────────────────────────────────
// Self-hosted: a local SQLite file (DATABASE_PATH) on the serving box. The
// SQLite Cloud path below is kept for one release only, so the cutover is an
// env change; remove it (and @sqlitecloud/drivers) once DATABASE_PATH is live.
/** Is any site database configured? */
export const dbConfigured = () => !!env("DATABASE_PATH") || !!env("SQLITE_CLOUD_URL");
let client: Database | null = null;
function db(): Database {
  const url = env("SQLITE_CLOUD_URL");
  if (!url) throw new Error("DATABASE_PATH (or, legacy, SQLITE_CLOUD_URL) env var is required");
  return (client ??= new Database(url));
}
/**
 * Whether running a statement a second time is harmless. A plain INSERT is
 * not: if the first try reached the database before the socket died, the
 * retry is a duplicate row or a primary-key error for a write that worked.
 */
export function safeToRetry(q: string): boolean {
  const s = q.trimStart().slice(0, 40).toUpperCase();
  if (!s.startsWith("INSERT")) return true;
  return /^INSERT\s+OR\s+(REPLACE|IGNORE)\b/.test(s) || /\bON\s+CONFLICT\b/i.test(q);
}
async function query(q: string, params: unknown[] = []) {
  try {
    return await db().sql({ query: q, parameters: params as never[] });
  } catch (e) {
    // A dropped socket poisons the client; reconnect once.
    try {
      (client as Database & { close?: () => void })?.close?.();
    } catch {}
    client = null;
    if (!safeToRetry(q)) throw e;
    return await db().sql({ query: q, parameters: params as never[] });
  }
}
const remoteSql: Sql = {
  all: async (q, p) => {
    const r = await query(q, p);
    return Array.isArray(r) ? (r.map((row) => ({ ...row })) as Record<string, unknown>[]) : [];
  },
  run: async (q, p) => {
    await query(q, p);
  },
};
let local: Sql | null = null;
/** The site database every store uses (name kept from the SQLite Cloud days). */
export const cloudSql: Sql = {
  all: (q, p) => (env("DATABASE_PATH") ? (local ??= localSql(env("DATABASE_PATH"))) : remoteSql).all(q, p),
  run: (q, p) => (env("DATABASE_PATH") ? (local ??= localSql(env("DATABASE_PATH"))) : remoteSql).run(q, p),
};

let _store: Store | null = null;
export const store = () => (_store ??= createStore(cloudSql));

let _pushStore: PushStore | null = null;
/** `/push hosting` + `/connect hosting`: linked nodes and pushes, per account. */
export const pushStore = () =>
  (_pushStore ??= createPushStore(cloudSql, {
    cloudNodeId: env("C0MPUTE_CLOUD_NODE_ID"),
    moderate: async (files) => {
      const cfg = labelerFromEnv();
      return cfg ? moderatePush(files, cfg) : { verdict: "unchecked", reason: "no labeler configured (C0MPUTE_LABELER_TOKEN)" };
    },
  }));

let _storageStore: StorageStore | null = null;
const envBytes = (name: string) => (Number(env(name)) > 0 ? Number(env(name)) : undefined);
/** Linked storage identities and app upload sessions (docs/private-storage.md). */
export const storageStore = () =>
  (_storageStore ??= createStorageStore(cloudSql, {
    ticketSeed: () => env("C0MPUTE_STORAGE_TICKET_KEY"),
    limits: Object.fromEntries(
      Object.entries({
        maxUploadBytes: envBytes("C0MPUTE_STORAGE_MAX_UPLOAD_BYTES"),
        dailyBytes: envBytes("C0MPUTE_STORAGE_DAILY_BYTES"),
        totalBytes: envBytes("C0MPUTE_STORAGE_TOTAL_BYTES"),
        uploadsPerHour: envBytes("C0MPUTE_STORAGE_UPLOADS_PER_HOUR"),
      }).filter(([, v]) => v !== undefined),
    ),
  }));
/** The gateway apps stream sealed bytes to (it must have the ticket key's public half configured). */
export const storageIngestUrl = () => (env("C0MPUTE_STORAGE_INGEST_URL") || "https://gateway.c0mpute.com").replace(/\/$/, "");

let _oauthStore: OAuthStore | null = null;
/** OAuth clients and authorization codes for the MCP server (ChatGPT, Claude). */
export const oauthStore = () => (_oauthStore ??= createOAuthStore(cloudSql));

let _shareStore: ShareStore | null = null;
export const shareStore = () => (_shareStore ??= createShareStore(cloudSql));

let _convoStore: ConvoStore | null = null;
let _liveStore: ReturnType<typeof createLiveStore> | null = null;
/** c0mpute Live: account-bound live streams and what their relays are owed. */
export const liveStore = () => (_liveStore ??= createLiveStore(cloudSql));

export const convoStore = () =>
  (_convoStore ??= createConvoStore(cloudSql, { key: convoKey(pluginKey(env("C0MPUTE_CHAT_KEY")), pluginKey(env("C0MPUTE_PLUGIN_KEY"))) }));

/**
 * The model router behind `model: "auto"` (DIP 0035): one per process, its
 * learned stats in SQLite Cloud. Calls default to the unbilled upstream;
 * routedChat passes a per-user one.
 */
export const modelRouter = () =>
  sharedRouter({ pool: modelPool(infernet), store: sqlStatsStore(cloudSql), call: infernetCall(infernet) });

let _mediaStore: MediaStore | null = null;
/**
 * Which account started which image/video/song/album/promo job. Jobs older
 * than this record stay reachable unless C0MPUTE_MEDIA_STRICT_OWNERS=1.
 */
export const mediaStore = () => (_mediaStore ??= createMediaStore(cloudSql, { strict: env("C0MPUTE_MEDIA_STRICT_OWNERS") === "1" }));

// Ids this process already recorded: an album poll names its tracks every few
// seconds, and each needs writing only once.
const recordedJobs = new Set<string>();

/** Remember who started a job. Never fails the request that started it. */
export async function recordJob(userId: string, kind: MediaKind, jobId: unknown): Promise<void> {
  if (typeof jobId !== "string" || recordedJobs.has(jobId)) return;
  try {
    await mediaStore().record(userId, kind, jobId);
    if (recordedJobs.size >= 20_000) recordedJobs.clear();
    recordedJobs.add(jobId);
  } catch (e) {
    console.error(`media owner record failed (${kind})`, e);
  }
}

/** May this account read the job's result? A job recorded for someone else: never. */
export async function ownsJob(userId: string, jobId: string): Promise<boolean> {
  try {
    return await mediaStore().allowed(userId, jobId);
  } catch (e) {
    // The owner could not be read: refuse rather than serve someone else's result.
    console.error("media owner lookup failed", e);
    return false;
  }
}

let _pluginStore: PluginStoreDb | null = null;
/** Chat plugins (remote MCP servers) per account, tokens sealed with C0MPUTE_PLUGIN_KEY. */
export const pluginStore = () =>
  (_pluginStore ??= createPluginStore(cloudSql, { key: pluginKey(env("C0MPUTE_PLUGIN_KEY")), defaults: DEFAULT_PLUGINS }));

// ── request auth ─────────────────────────────────────────────────────────────
export const SESSION_COOKIE = "c0_session";

export function bearer(req: Request): string | null {
  const h = req.headers.get("authorization") ?? "";
  const m = /^Bearer\s+(\S+)$/i.exec(h);
  return m ? m[1] : null;
}

function cookie(req: Request, name: string): string | null {
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

/**
 * API key (Authorization: Bearer c0k_...) or the browser session cookie.
 *
 * A key an MCP client got through OAuth (token_kind "oauth") carries the "mcp"
 * scope only: it signs in nowhere but /api/mcp, which passes `{ oauth: true }`.
 * Every other route sees it as signed out, so this is the one place the scope
 * is enforced.
 */
export async function currentUser(
  req: Request,
  opts: { oauth?: boolean; scope?: string } = {},
): Promise<(User & { token_kind: string; token_scope?: string | null; token_label?: string | null }) | null> {
  const token = bearer(req) ?? cookie(req, SESSION_COOKIE);
  try {
    return scopedUser(await store().userForToken(token), opts);
  } catch (e) {
    console.error("chat auth lookup failed", e);
    return null;
  }
}

/** The scopes an OAuth-issued key carries (keys from before scopes: "mcp"). */
export function tokenScopes(user: { token_scope?: string | null }): string[] {
  return (user.token_scope || "mcp").split(/\s+/).filter(Boolean);
}

/**
 * OAuth-issued keys are a user only where one of their scopes is accepted:
 * "mcp" where the route passes `oauth: true` (the MCP server and the media it
 * links to), "storage:write" where it passes `scope: "storage:write"`.
 * Sessions and full API keys pass everywhere.
 */
export function scopedUser<T extends { token_kind: string; token_scope?: string | null }>(
  user: T | null,
  opts: { oauth?: boolean; scope?: string } = {},
): T | null {
  if (user?.token_kind !== "oauth") return user;
  const scopes = tokenScopes(user);
  if (opts.oauth && scopes.includes("mcp")) return user;
  if (opts.scope && scopes.includes(opts.scope)) return user;
  return null;
}

/** The key a request carries in its Authorization header, if any. */
export const bearerToken = (req: Request) => bearer(req);

export function sessionToken(req: Request) {
  return cookie(req, SESSION_COOKIE);
}

/** Cookie-authenticated writes must come from our own pages. */
export function sameOrigin(req: Request): boolean {
  if (bearer(req)) return true;
  const origin = req.headers.get("origin");
  if (!origin) return req.headers.get("sec-fetch-site") === "same-origin";
  return ownOrigin(req);
}

/** The request's Origin header is this site (a form or fetch from our own pages). */
export function ownOrigin(req: Request): boolean {
  const origin = req.headers.get("origin");
  if (!origin) return false;
  if (origin === siteUrl()) return true;
  // Behind the proxy `req.url` can be an internal origin (http://localhost:3000),
  // which is not ours to trust in production; it is what a local dev server is.
  return env("NODE_ENV") !== "production" && origin === new URL(req.url).origin;
}

export const siteUrl = () => (env("C0MPUTE_SITE_URL") || "https://c0mpute.com").replace(/\/$/, "");

export function json(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
  });
}

/**
 * 401 for the MCP server: names the protected-resource metadata, which is how
 * an MCP client (ChatGPT, claude.ai, Claude Code) finds where to sign in.
 */
export function mcpUnauthorized() {
  return json(
    { jsonrpc: "2.0", id: null, error: { code: -32001, message: "Sign in to c0mpute (OAuth), or send Authorization: Bearer c0k_..." } },
    401,
    {
      "www-authenticate": `Bearer realm="c0mpute", resource_metadata="${siteUrl()}/.well-known/oauth-protected-resource"`,
      "access-control-allow-origin": "*",
      "access-control-expose-headers": "www-authenticate",
    },
  );
}

export function unauthorized() {
  return json(
    {
      error: {
        message: "Sign in at https://c0mpute.com/signin (CoinPay or a passkey), or run `c0mpute login`; send Authorization: Bearer c0k_... from https://c0mpute.com/account.",
        type: "unauthorized",
        code: 401,
      },
    },
    401,
    { "www-authenticate": 'Bearer realm="c0mpute"' },
  );
}

// ── CoinPay OAuth ────────────────────────────────────────────────────────────
export const coinpay = {
  base: () => (env("COINPAY_URL") || "https://coinpayportal.com").replace(/\/$/, ""),
  clientId: () => env("COINPAY_OAUTH_CLIENT_ID") || "",
  clientSecret: () => env("COINPAY_OAUTH_CLIENT_SECRET") || "",
  redirectUri: () => `${siteUrl()}/api/auth/coinpay/callback`,
  /** Scopes asked for: a DID is required; COINPAY_OAUTH_SCOPE adds e.g. wallet:read once the client allows it. */
  scope: () => env("COINPAY_OAUTH_SCOPE") || "openid profile did wallet:read",
};

/** The scopes the sign-in asks for, always including `openid` (the id_token carries the nonce check). */
export function coinpayScopes(): string[] {
  const scopes = coinpay.scope().split(/\s+/).filter(Boolean);
  return scopes.includes("openid") ? scopes : ["openid", ...scopes];
}

// ── Infernet upstream ────────────────────────────────────────────────────────
const infernetBase = () => (env("INFERNET_URL") || "https://infernetprotocol.com").replace(/\/$/, "");

let _spendStore: SpendStore | null = null;
/** Charges this site made, by kind, for the earnings page (lib/earnings/spend.ts). A copy for reporting only. */
export const spendStore = () => (_spendStore ??= createSpendStore(cloudSql));

/**
 * Note a confirmed usage charge for the earnings page. Every usage charge on
 * the site passes through infernet() below, so this is the one place that
 * sees them all. It reads a copy of the answer and never throws: a charge
 * must not fail, slow down or change because a report row could not be written.
 */
function noteUsageCharge(subject: string, requestBody: unknown, res: Response) {
  res
    .json()
    .then((answer) => {
      const row = spendFromCharge(subject, requestBody, answer);
      return row ? spendStore().record(row) : undefined;
    })
    .catch(() => {});
}

export async function infernet(path: string, init: RequestInit = {}, opts: { subject?: string | null } = {}) {
  const key = env("INFERNET_CLIENT_KEY");
  const res = await infernetFetch(path, init, opts, key);
  if (path === USAGE_CHARGE_PATH && opts.subject && res.ok) noteUsageCharge(opts.subject, init.body, res.clone());
  return res;
}

function infernetFetch(path: string, init: RequestInit, opts: { subject?: string | null }, key: string) {
  return fetch(`${infernetBase()}${path}`, {
    ...init,
    headers: {
      ...(init.headers as Record<string, string>),
      ...(key ? { authorization: `Bearer ${key}` } : {}),
      // Name the person this call is for, so Infernet bills their compute
      // balance (CoinPay sub, resolved through coinpay_identities) or, for an
      // account with no CoinPay identity, meters their free tier per person
      // (`c0mpute:<id>`, signed) rather than treating every c0mpute user as
      // one anonymous caller. Only accepted from a trusted client key.
      ...billedSubjectHeaders(opts.subject, env("C0MPUTE_INFERNET_SUBJECT_SECRET")),
    },
  });
}

/**
 * A timeout on the wait for a response's headers only. `AbortSignal.timeout`
 * stays attached to the body, so it cuts a large download (an album zip, a
 * video to a slow client) mid-transfer; call `clear()` once the headers are in.
 */
export function headerTimeout(ms: number) {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(new DOMException("timed out waiting for the network", "TimeoutError")), ms);
  (t as { unref?: () => void }).unref?.();
  return { signal: c.signal, clear: () => clearTimeout(t) };
}

/**
 * An upstream bound to one signed-in person: every call it makes is billed to
 * that person's compute balance (topped up, or what their nodes earned).
 *
 * Pass this instead of `infernet` wherever a request is made on a user's
 * behalf. Without it the request still works, it is just unbilled and served
 * on Infernet's free, rate-limited tier.
 */
export function infernetFor(subject: string | null | undefined) {
  // Pass billingSubject(user) (./billed-subject), not user.coinpay_sub: an
  // account without CoinPay is then still metered as itself.
  return (path: string, init: RequestInit = {}) => infernet(path, init, { subject: subject ?? null });
}

/**
 * Give this person an account on the network that serves them, so their
 * compute balance can be billed and topped up.
 *
 * Billing on Infernet resolves a c0mpute user through their verified CoinPay
 * sub. That mapping only existed if they had also signed in to
 * infernetprotocol.com with the same CoinPay account, which almost nobody had,
 * so c0mpute users were unbillable and the "top up" link sent them to a site
 * they had no account on. Calling this once at sign-in fixes that.
 *
 * Never throws and never blocks the sign-in: if Infernet is down the person
 * still gets into chat, just on the free tier until the next sign-in links
 * them. Idempotent upstream, so calling it on every sign-in is fine.
 */
export async function linkInfernetAccount(
  info: { sub?: string; email?: string | null; name?: string | null; ref?: string | null },
  ip: string | null = null,
) {
  const sub = typeof info?.sub === "string" ? info.sub.trim() : "";
  if (!sub) return null;
  try {
    const res = await infernet("/api/v1/coinpay/link-trusted", {
      method: "POST",
      headers: { "content-type": "application/json", ...(ip ? { "x-infernet-client-ip": ip } : {}) },
      // `ref`: the first-touch referral code (lib/referral-cookie.ts). Infernet
      // records it only for a brand-new account (spend referrals).
      body: JSON.stringify({ sub, email: info.email ?? null, name: info.name ?? null, ...(info.ref ? { ref: info.ref } : {}) }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      console.warn(`infernet account link failed: HTTP ${res.status}`);
      return null;
    }
    return (await res.json()) as Record<string, unknown>;
  } catch (e) {
    console.warn(`infernet account link failed: ${e instanceof Error ? e.message : e}`);
    return null;
  }
}

/**
 * The person's spendable compute balance, as Infernet reports it.
 * Returns null when it cannot be read: the chat must not break over a balance
 * panel, and an unlinked CoinPay identity simply has no balance yet.
 */
export async function balanceFor(subject: string | null | undefined) {
  if (!subject) return null;
  try {
    const res = await infernet("/api/v1/billing/balance", { signal: AbortSignal.timeout(10_000) }, { subject });
    if (!res.ok) return null;
    // Infernet wraps it as { data: {...} }; every caller reads the fields.
    return unwrapData(await res.json());
  } catch {
    return null;
  }
}

// ── per-user rate limit (one container, so memory is the source of truth) ────
const windows = new Map<string, { start: number; n: number }>();
/** Keys held at once; past it the expired ones go, then the oldest. */
export const RATE_WINDOWS_MAX = 50_000;
let lastSweep = 0;
function sweepWindows(t: number, hour: number) {
  if (windows.size < RATE_WINDOWS_MAX && t - lastSweep < 10 * 60_000) return;
  lastSweep = t;
  for (const [k, w] of windows) if (t - w.start >= hour) windows.delete(k);
  // Still full of live windows (someone rotating addresses): drop the oldest.
  // A Map iterates in insertion order, and a window is re-inserted when it restarts.
  for (const k of windows.keys()) {
    if (windows.size < RATE_WINDOWS_MAX) break;
    windows.delete(k);
  }
}
/** Tests: how many windows are held. */
export const rateWindows = () => windows.size;
export function rateLimit(userId: string, perHour?: number, at = Date.now()): { ok: boolean; retryAfter: number } {
  const max = perHour ?? 120;
  const hour = 3_600_000;
  const t = at;
  sweepWindows(t, hour);
  const w = windows.get(userId);
  if (!w || t - w.start >= hour) {
    windows.delete(userId);
    windows.set(userId, { start: t, n: 1 });
    return { ok: true, retryAfter: 0 };
  }
  if (w.n >= max) return { ok: false, retryAfter: Math.ceil((w.start + hour - t) / 1000) };
  w.n++;
  return { ok: true, retryAfter: 0 };
}

/**
 * Chats and MCP tool calls have no automatic hourly cap: what a person pays
 * for is limited by their balance, and a blanket 120 an hour locked paying
 * API users and people's own agents out (one bucket was shared by web chat,
 * the chat API and every MCP `tools/call`). A cap is a manual restriction:
 *
 *   C0MPUTE_RATE_RESTRICT="<user id>=<per hour>,<user id>=0"   one account (0 blocks it)
 *   C0MPUTE_CHAT_RPH / C0MPUTE_MCP_RPH                          everyone, when set above 0
 *
 * The account's own figure wins over the global one. Chats and tool calls
 * are counted in separate buckets.
 */
export function manualRateLimit(kind: "chat" | "mcp", userId: string, at = Date.now()): { ok: boolean; retryAfter: number } {
  const own = rateRestrictions().get(userId);
  const global = Number(env(kind === "chat" ? "C0MPUTE_CHAT_RPH" : "C0MPUTE_MCP_RPH"));
  const max = own ?? (global > 0 ? global : null);
  if (max === null) return { ok: true, retryAfter: 0 };
  if (max <= 0) return { ok: false, retryAfter: 3600 };
  return rateLimit(`${kind}:${userId}`, max, at);
}
let restrictRaw = "";
let restrictMap = new Map<string, number>();
function rateRestrictions(): Map<string, number> {
  const raw = env("C0MPUTE_RATE_RESTRICT");
  if (raw === restrictRaw) return restrictMap;
  restrictRaw = raw;
  restrictMap = new Map();
  for (const part of raw.split(",")) {
    const i = part.lastIndexOf("=");
    if (i <= 0) continue;
    const n = Number(part.slice(i + 1).trim());
    if (Number.isFinite(n) && n >= 0) restrictMap.set(part.slice(0, i).trim(), Math.floor(n));
  }
  return restrictMap;
}

/**
 * Client IP as nginx on dev2 forwards it, as a rate-limit bucket: an IPv6
 * address is cut to its /64, since one subscriber holds the whole /64 and
 * could otherwise use a fresh address per request.
 */
export function clientIp(req: Request): string {
  return ipBucket(req.headers.get("x-real-ip") || req.headers.get("x-forwarded-for")?.split(",").pop()?.trim() || "unknown");
}

export function ipBucket(ip: string): string {
  if (!ip.includes(":") || ip.includes(".")) return ip; // IPv4, IPv4-mapped, or not an address
  const [head, tail = ""] = ip.toLowerCase().split("%")[0].split("::");
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const full = ip.includes("::") ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t] : h;
  if (full.length !== 8) return ip;
  return `${full.slice(0, 4).map((x) => x.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}
