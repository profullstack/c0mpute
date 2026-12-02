// What every provider module calls through: one HTTP client per call that
// only reaches the provider's allowlisted hosts, sends the credential in a
// header (Telegram, which has no header auth, is the one exception and keeps
// it out of every message), normalizes errors the same way for every
// provider, caps page sizes and trims results.
//
//   401            -> "connection token rejected"   (code auth: the connection is marked error)
//   403            -> "permission denied"           (code forbidden)
//   404            -> "not found"                   (code not_found)
//   429            -> "rate limited; retry after Ns" (code rate_limited, retryAfter = N)
//   5xx            -> upstream error (502)
//   other 4xx      -> the provider's own message (400)

import { safeFetch, ToolNetError, type Lookup } from "../net";
import { ToolError } from "../errors";
import type { Args, Fields, JsonSchema } from "./types";

export type Net = { fetch?: typeof fetch; lookup?: Lookup; signal?: AbortSignal };

export type Target = {
  name: string;
  /** API base (no trailing slash). */
  base: string;
  hosts: string[];
  headers: Record<string, string>;
  secret: string;
  fields: Fields;
  /** Fixed vendor hosts skip the DNS check; per-connection hosts (acme.atlassian.net) are resolved and checked. */
  fixedHost: boolean;
};

export type ReqOpts = {
  query?: Record<string, unknown>;
  body?: unknown;
  form?: Record<string, string>;
  headers?: Record<string, string>;
  /** Treat these statuses as success (e.g. 404 as "none"). */
  ok?: number[];
};

export type Res = { status: number; data: any; headers: Headers };

/** Largest response body read from a provider. */
export const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
/** Largest result (JSON characters) a tool returns. */
export const MAX_RESULT_CHARS = 60_000;

/** One label under a suffix, or an exact host. */
export function hostAllowed(host: string, hosts: string[]): boolean {
  const h = host.toLowerCase().replace(/\.+$/, "");
  return hosts.some((x) => {
    const e = x.toLowerCase();
    if (!e.startsWith(".")) return h === e;
    if (!h.endsWith(e) || h.length <= e.length) return false;
    return /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(h.slice(0, -e.length));
  });
}

/** A DNS label a person typed (a site, shop or subdomain), or the full host under `suffix`. */
export function labelFrom(v: string, suffix: string, what: string): string {
  let x = v.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/\.+$/, "");
  if (x.endsWith(suffix)) x = x.slice(0, -suffix.length);
  if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(x)) throw new ToolError(`${what}: the name part of <name>${suffix} (letters, digits and dashes)`);
  return x;
}

export function retryAfterSeconds(h: Headers, data: any, now = Date.now()): number | undefined {
  const raw = h.get("retry-after") ?? h.get("x-ratelimit-reset-after") ?? h.get("x-rate-limit-reset") ?? h.get("x-ratelimit-reset");
  const body = typeof data?.parameters?.retry_after === "number" ? data.parameters.retry_after : typeof data?.retry_after === "number" ? data.retry_after : undefined;
  if (raw) {
    const n = Number(raw);
    if (Number.isFinite(n)) {
      // Epoch seconds (some providers send the reset time, not a delay).
      if (n > 1e9) return Math.max(1, Math.ceil(n - now / 1000));
      return Math.max(1, Math.ceil(n));
    }
    const t = Date.parse(raw);
    if (Number.isFinite(t)) return Math.max(1, Math.ceil((t - now) / 1000));
  }
  return body !== undefined ? Math.max(1, Math.ceil(body)) : undefined;
}

/** The provider's own error text, from the usual places. */
export function messageOf(data: any): string {
  if (!data) return "";
  if (typeof data === "string") return data.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  const e = data.error;
  const first = (x: any) => (Array.isArray(x) && x.length ? x[0] : null);
  const cands = [
    typeof data.message === "string" ? data.message : null,
    typeof e === "string" ? e : null,
    typeof e?.message === "string" ? e.message : null,
    typeof data.error_description === "string" ? data.error_description : null,
    typeof data.description === "string" ? data.description : null,
    typeof data.detail === "string" ? data.detail : null,
    typeof data.err === "string" ? data.err : null,
    typeof first(data.errors)?.message === "string" ? first(data.errors).message : null,
    typeof first(data.errors) === "string" ? first(data.errors) : null,
    typeof first(data.errorMessages) === "string" ? first(data.errorMessages) : null,
    data.errors && typeof data.errors === "object" && !Array.isArray(data.errors) ? JSON.stringify(data.errors) : null,
    typeof data.title === "string" ? data.title : null,
  ];
  return String(cands.find((x) => x) ?? "");
}

const scrubParts = (text: string, secret: string) => {
  let out = text;
  for (const s of [secret, ...secret.split(/[:\s]/)]) if (s && s.length >= 6) out = out.split(s).join("[secret]");
  return out;
};

/** The normalized error for a non-2xx answer. */
export function httpError(name: string, status: number, data: any, headers: Headers, secret = ""): ToolError {
  const raw = messageOf(data).slice(0, 300);
  const msg = raw ? scrubParts(raw, secret) : "";
  const tail = msg ? `: ${msg}` : "";
  if (status === 401) return new ToolError(`${name}: connection token rejected (HTTP 401${tail}); reconnect it at https://c0mpute.com/account/connections`, 401, "auth");
  if (status === 403) return new ToolError(`${name}: permission denied (HTTP 403${tail}); the token may lack a scope this action needs`, 403, "forbidden");
  if (status === 404) return new ToolError(`${name}: not found (HTTP 404${tail})`, 404, "not_found");
  if (status === 429) {
    const ra = retryAfterSeconds(headers, data);
    return new ToolError(`${name}: rate limited (HTTP 429)${ra ? `; retry after ${ra}s` : ""}${tail}`, 429, "rate_limited", ra);
  }
  if (status >= 500) return new ToolError(`${name} answered HTTP ${status}${tail}`, 502, "upstream");
  return new ToolError(`${name} answered HTTP ${status}${tail}`, 400, "upstream");
}

export class Client {
  constructor(
    public t: Target,
    private net: Net = {},
  ) {}

  get fields(): Fields {
    return this.t.fields;
  }
  get secret(): string {
    return this.t.secret;
  }

  url(pathOrUrl: string, query?: Record<string, unknown>): URL {
    const u = /^https:\/\//i.test(pathOrUrl) ? new URL(pathOrUrl) : new URL(`${this.t.base}${pathOrUrl.startsWith("/") ? "" : "/"}${pathOrUrl}`);
    if (u.protocol !== "https:") throw new ToolError(`${this.t.name}: https only`);
    if (u.username || u.password) throw new ToolError(`${this.t.name}: no credentials in URLs`);
    if (!hostAllowed(u.hostname, this.t.hosts)) throw new ToolError(`${this.t.name}: ${u.hostname} is not one of this provider's API hosts`, 403, "host_not_allowed");
    for (const [k, v] of Object.entries(query ?? {})) {
      if (v === undefined || v === null || v === "") continue;
      if (Array.isArray(v)) for (const x of v) u.searchParams.append(k, String(x));
      else u.searchParams.set(k, String(v));
    }
    return u;
  }

  async req(method: string, pathOrUrl: string, o: ReqOpts = {}): Promise<Res> {
    const u = this.url(pathOrUrl, o.query);
    const headers: Record<string, string> = { accept: "application/json", ...this.t.headers, ...(o.headers ?? {}) };
    let body: string | undefined;
    if (o.form) {
      body = new URLSearchParams(o.form).toString();
      headers["content-type"] = "application/x-www-form-urlencoded";
    } else if (o.body !== undefined) {
      body = JSON.stringify(o.body);
      if (!headers["content-type"]) headers["content-type"] = "application/json";
    }
    let r;
    try {
      r = await safeFetch(u.href, { method, headers, body }, { fetch: this.net.fetch, lookup: this.net.lookup, signal: this.net.signal, trusted: this.t.fixedHost, allowOrigin: u.origin, timeoutMs: 20_000, maxBytes: MAX_RESPONSE_BYTES, maxRedirects: 2 });
    } catch (e) {
      if (e instanceof ToolNetError) throw new ToolError(`${this.t.name}: ${scrubParts(e.message.replace(u.pathname, ""), this.t.secret)}`, e.status, "network");
      throw e;
    }
    let data: any = null;
    if (r.text) {
      try {
        data = JSON.parse(r.text);
      } catch {
        data = r.text.slice(0, 4000);
      }
    }
    if (r.status >= 400 && !(o.ok ?? []).includes(r.status)) throw httpError(this.t.name, r.status, data, r.headers, this.t.secret);
    return { status: r.status, data, headers: r.headers };
  }

  async get(path: string, query?: Record<string, unknown>, o: Omit<ReqOpts, "query"> = {}) {
    return (await this.req("GET", path, { ...o, query })).data;
  }
  async post(path: string, body?: unknown, o: ReqOpts = {}) {
    return (await this.req("POST", path, { ...o, body })).data;
  }
  async put(path: string, body?: unknown, o: ReqOpts = {}) {
    return (await this.req("PUT", path, { ...o, body })).data;
  }
  async patch(path: string, body?: unknown, o: ReqOpts = {}) {
    return (await this.req("PATCH", path, { ...o, body })).data;
  }
  async del(path: string, o: ReqOpts = {}) {
    return (await this.req("DELETE", path, o)).data;
  }

  /** GraphQL: errors in a 200 answer become ToolErrors too (rate limits included). */
  async graphql(path: string, query: string, variables: Record<string, unknown> = {}) {
    const d = await this.post(path, { query, variables });
    const errs = Array.isArray(d?.errors) ? d.errors : [];
    if (errs.length) {
      const code = String(errs[0]?.extensions?.code ?? errs[0]?.extensions?.type ?? "");
      const msg = scrubParts(String(errs[0]?.message ?? "GraphQL error").slice(0, 300), this.t.secret);
      if (/THROTTLED|RATELIMITED|RATE_LIMITED/i.test(code)) throw new ToolError(`${this.t.name}: rate limited${msg ? `: ${msg}` : ""}`, 429, "rate_limited", 2);
      if (/AUTHENTICATION|UNAUTHENTICATED/i.test(code)) throw new ToolError(`${this.t.name}: connection token rejected (${msg}); reconnect it at https://c0mpute.com/account/connections`, 401, "auth");
      if (/FORBIDDEN|ACCESS_DENIED/i.test(code)) throw new ToolError(`${this.t.name}: permission denied (${msg})`, 403, "forbidden");
      throw new ToolError(`${this.t.name}: ${msg}`, 400, "upstream");
    }
    return d?.data ?? {};
  }
}

// ── argument helpers ────────────────────────────────────────────────────

export function str(a: Args, k: string, max = 10_000): string {
  const v = a[k];
  const x = typeof v === "number" ? String(v) : v;
  if (typeof x !== "string" || !x.trim()) throw new ToolError(`${k} is required`, 400, "bad_args");
  if (x.length > max) throw new ToolError(`${k} is longer than ${max} characters`, 400, "bad_args");
  return x.trim();
}
export function optStr(a: Args, k: string, max = 10_000): string | undefined {
  const v = a[k];
  const x = typeof v === "number" ? String(v) : v;
  return typeof x === "string" && x.trim() ? x.trim().slice(0, max) : undefined;
}
/** A capped page size / count: default `def`, clamped to [min, max]. */
export function num(a: Args, k: string, def: number, min: number, max: number): number {
  const v = a[k];
  const x = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(x) ? Math.min(max, Math.max(min, Math.floor(x))) : def;
}
export function bool(a: Args, k: string): boolean | undefined {
  const v = a[k];
  return typeof v === "boolean" ? v : v === "true" ? true : v === "false" ? false : undefined;
}
export function strList(a: Args, k: string, max = 20): string[] | undefined {
  const v = a[k];
  const list = Array.isArray(v) ? v : typeof v === "string" ? v.split(",") : null;
  if (!list) return undefined;
  const out = list.map((x) => String(x).trim()).filter(Boolean).slice(0, max);
  return out.length ? out : undefined;
}
export function record(a: Args, k: string): Record<string, unknown> | undefined {
  const v = a[k];
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

const ID = /^(?!\.+$)[A-Za-z0-9_.:@~+-]{1,200}$/;
/** An id that goes into a URL path: no slashes, no `..`; returned URL-encoded. */
export function idArg(a: Args, k: string): string {
  const v = str(a, k, 200);
  if (!ID.test(v)) throw new ToolError(`${k} must be an id (letters, digits, '_', '-', '.', ':')`, 400, "bad_args");
  return encodeURIComponent(v);
}
export function matchArg(a: Args, k: string, re: RegExp, what: string): string {
  const v = str(a, k, 300);
  if (!re.test(v)) throw new ToolError(`${k} must be ${what}`, 400, "bad_args");
  return v;
}
export const EMAIL = /^[^\s@,<>]+@[^\s@,<>]+\.[^\s@,<>]+$/;

// ── result helpers ──────────────────────────────────────────────────────

export const pick = (o: any, keys: string[]): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  if (!o || typeof o !== "object") return out;
  for (const k of keys) if (o[k] !== undefined) out[k] = o[k];
  return out;
};
export const cut = (t: unknown, max = 4000): unknown => (typeof t === "string" && t.length > max ? `${t.slice(0, max)}…` : t);
export const arr = (v: unknown): any[] => (Array.isArray(v) ? v : []);
export const stripHtml = (h: unknown, max = 20_000): string | null =>
  typeof h === "string"
    ? (cut(
        h
          .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
          .replace(/<br\s*\/?>|<\/(p|div|li|h\d|tr)>/gi, "\n")
          .replace(/<[^>]+>/g, "")
          .replace(/&nbsp;/g, " ")
          .replace(/&amp;/g, "&")
          .replace(/&lt;/g, "<")
          .replace(/&gt;/g, ">")
          .replace(/&quot;/g, '"')
          .replace(/&#39;/g, "'")
          .replace(/\n{3,}/g, "\n\n")
          .trim(),
        max,
      ) as string)
    : null;

/** Trim a result to `cap` JSON characters: long strings cut, long lists shortened, marked `truncated`. */
export function fit(v: unknown, cap = MAX_RESULT_CHARS): unknown {
  const shrink = (x: unknown, strMax: number, listMax: number, depth = 0): unknown => {
    if (typeof x === "string") return x.length > strMax ? `${x.slice(0, strMax)}…` : x;
    if (depth > 8) return "[…]";
    if (Array.isArray(x)) return x.slice(0, listMax).map((y) => shrink(y, strMax, listMax, depth + 1));
    if (x && typeof x === "object") return Object.fromEntries(Object.entries(x as Record<string, unknown>).map(([k, y]) => [k, shrink(y, strMax, listMax, depth + 1)]));
    return x;
  };
  if (JSON.stringify(v ?? null).length <= cap) return v;
  for (const [s, l] of [
    [8000, 100],
    [2000, 50],
    [500, 25],
    [200, 10],
  ] as const) {
    const out = shrink(v, s, l);
    if (JSON.stringify(out).length <= cap) return Array.isArray(out) ? { items: out, truncated: true } : out && typeof out === "object" ? { ...(out as object), truncated: true } : out;
  }
  const text = JSON.stringify(v);
  return { truncated: true, text: `${text.slice(0, cap - 100)}…` };
}

// ── schema helpers ──────────────────────────────────────────────────────

export const obj = (properties: Record<string, JsonSchema>, required: string[] = []): JsonSchema => ({ type: "object", properties, required, additionalProperties: false });
export const s = (description: string, extra: JsonSchema = {}): JsonSchema => ({ type: "string", description, ...extra });
export const i = (description: string, min: number, max: number): JsonSchema => ({ type: "integer", description, minimum: min, maximum: max });
export const b = (description: string): JsonSchema => ({ type: "boolean", description });
export const list = (description: string): JsonSchema => ({ type: "array", items: { type: "string" }, description });
export const o = (description: string): JsonSchema => ({ type: "object", description, additionalProperties: true });
export const limit = (def: number, max: number) => i(`How many (default ${def}, at most ${max}).`, 1, max);

export const basic = (user: string, pass: string) => `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`;

// ── OAuth-only providers ────────────────────────────────────────────────

export const bearer = (t: string) => ({ authorization: `Bearer ${t}` });
/** The env names that enable a provider's OAuth (C0MPUTE_<ID>_OAUTH_CLIENT_ID / _SECRET). */
export const oauthEnv = (id: string) => ({ clientIdEnv: `C0MPUTE_${id.toUpperCase()}_OAUTH_CLIENT_ID`, clientSecretEnv: `C0MPUTE_${id.toUpperCase()}_OAUTH_CLIENT_SECRET` });
export const RFC3339 = /^\d{4}-\d{2}-\d{2}T[\d:.]+(Z|[+-]\d{2}:\d{2})?$/;
