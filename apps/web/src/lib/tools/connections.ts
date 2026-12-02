// Linking an account with a token: validate the body, check the token with
// the provider (and learn whose it is), then seal and store it.

import { checkUrl } from "./net";
import { headerAllowed, isProvider, PROVIDERS, PROVIDER_IDS, type ProviderId } from "./providers";
import { ToolStoreError, type ConnectionMeta, type ToolStore } from "./store";
import { ToolError } from "./errors";
import { moduleOf } from "./providers/index";
import { verifyModule } from "./providers/run";

/** Validate and create a token connection from a request body. */
export async function createTokenConnection(store: ToolStore, owner: string, b: Record<string, unknown>, verify?: (provider: ProviderId, secret: string, meta: ConnectionMeta) => Promise<string | null>) {
  const provider = b.provider;
  if (!isProvider(provider)) throw new ToolStoreError(`provider must be one of: ${PROVIDER_IDS.join(", ")}`);
  const p = PROVIDERS[provider];
  if (!p.token) throw new ToolStoreError(`${p.name} connects with OAuth only: GET /api/v1/connections/oauth/start?provider=${provider}`);
  let secret = typeof b.token === "string" ? b.token.trim() : typeof b.secret === "string" ? b.secret.trim() : "";
  if (secret.length < 8 || secret.length > 4096 || /[\r\n]/.test(secret)) throw new ToolStoreError(`token: the ${p.token.label} (8-4096 characters, one line)`);
  const label = (typeof b.label === "string" && b.label.trim() ? b.label.trim() : p.name).slice(0, 80);
  const meta: ConnectionMeta = {};
  if (provider === "http") {
    if (typeof b.base_url !== "string") throw new ToolStoreError("base_url is required for an http connection (https://api.example.com/v1)");
    const u = checkUrl(b.base_url.trim());
    if (u.search) throw new ToolStoreError("base_url may not carry a query string");
    meta.base_url = `${u.origin}${u.pathname.replace(/\/+$/, "")}`;
    if (b.header !== undefined && b.header !== null && b.header !== "") {
      if (typeof b.header !== "string" || !headerAllowed(b.header)) throw new ToolStoreError("header: a header name such as x-api-key (not host, cookie or content-length)");
      meta.header = b.header.toLowerCase();
    }
  }
  // Module providers: the extra values (site, shop, email, ...) come as top-level keys or under `fields`.
  if (p.fields?.length || p.prepare) {
    const src = (b.fields && typeof b.fields === "object" && !Array.isArray(b.fields) ? b.fields : b) as Record<string, unknown>;
    const raw: Record<string, string> = {};
    for (const f of p.fields ?? []) {
      const v = src[f.key];
      if (typeof v === "string" && v.trim()) {
        if (v.length > 500 || /[\r\n]/.test(v)) throw new ToolStoreError(`${f.key}: one line, at most 500 characters`);
        raw[f.key] = v.trim();
      } else if (!f.optional) throw new ToolStoreError(`${f.key} is required for a ${p.name} connection (${f.label})`);
    }
    try {
      const r = p.prepare ? p.prepare(secret, raw) : { secret, fields: Object.fromEntries(Object.entries(raw).filter(([k]) => !p.fields?.find((f) => f.key === k)?.secret)) };
      secret = r.secret;
      if (Object.keys(r.fields).length) meta.fields = r.fields;
    } catch (e) {
      throw new ToolStoreError(e instanceof Error ? e.message : String(e));
    }
  }
  if (verify) {
    const account = await verify(provider, secret, meta);
    if (account) meta.account = account;
  }
  return store.add({ owner, provider, label, auth_kind: "token", secret, meta });
}

/**
 * Check a pasted token works before saving it, and learn whose it is
 * (GitHub login, Slack workspace, Notion bot). Generic http is not probed.
 */
export async function verifyToken(provider: ProviderId, secret: string, f: typeof fetch = fetch, meta: ConnectionMeta = {}): Promise<string | null> {
  const p = PROVIDERS[provider];
  if (moduleOf(provider)) {
    try {
      return (await verifyModule(provider, secret, meta, { fetch: f, signal: AbortSignal.timeout(15_000) })) ?? null;
    } catch (e) {
      if (e instanceof ToolError) {
        if (e.code === "network") throw new ToolStoreError(`${p.name} could not be reached to check the token; try again`, 502);
        throw new ToolStoreError(`${p.name} refused this ${p.token?.label ?? "token"}: ${e.message.replace(/^[^:]*:\s*/, "")}`, 400);
      }
      throw e;
    }
  }
  const probe: Record<string, { url: string; method?: string; read: (j: Record<string, unknown>) => string | null }> = {
    github: { url: "https://api.github.com/user", read: (j) => (typeof j.login === "string" ? j.login : null) },
    slack: { url: "https://slack.com/api/auth.test", method: "POST", read: (j) => (j.ok === true ? `${j.team ?? "workspace"}${j.user ? ` (${j.user})` : ""}` : null) },
    notion: { url: "https://api.notion.com/v1/users/me", read: (j) => (typeof j.name === "string" ? j.name : typeof (j.bot as { workspace_name?: string })?.workspace_name === "string" ? String((j.bot as { workspace_name?: string }).workspace_name) : "notion integration") },
  };
  const pr = probe[provider];
  if (!pr) return null;
  let res: Response;
  try {
    res = await f(pr.url, { method: pr.method ?? "GET", headers: { ...p.header(secret), "user-agent": "c0mpute-tools/1 (+https://c0mpute.com/tools)" }, signal: AbortSignal.timeout(10_000) });
  } catch {
    throw new ToolStoreError(`${p.name} could not be reached to check the token; try again`, 502);
  }
  const j = ((await res.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;
  const who = res.ok ? pr.read(j) : null;
  if (!who) throw new ToolStoreError(`${p.name} refused this ${p.token?.label ?? "token"}${typeof j.error === "string" ? ` (${j.error})` : typeof j.message === "string" ? ` (${j.message})` : ""}`, 400);
  return who;
}
