// Server wiring for the plugin store: the tables on the site database, the
// connections key (env vars are sealed with C0MPUTE_CONNECTIONS_KEY), the
// ThreatCrush scanners, GitHub, and the chat / exec hooks.

import { cloudSql, env, siteUrl } from "../chat/server";
import { SIGNED_SUBJECT_PREFIX } from "../chat/billed-subject";
import { connectionsKey } from "../tools/crypto";
import type { HostExec } from "../mosh/sandbox";
import { createStoreDb, type StoreDb } from "./db";
import type { GithubDeps } from "./ingest";
import { CODE_SCAN_URL, FIREWALL_URL, type ScanDeps } from "./scan";
import { withPlugins } from "./runner";
import { applyInstalls, lastUserLine, storeCommandReply } from "./chat";
import type { ServiceCtx } from "./service";

const G = globalThis as typeof globalThis & { __c0mputeStoreDb?: StoreDb };
export const storeDb = () => (G.__c0mputeStoreDb ??= createStoreDb(cloudSql, { key: connectionsKey(env("C0MPUTE_CONNECTIONS_KEY")) }));

export const githubDeps = (): GithubDeps => ({ token: env("C0MPUTE_STORE_GITHUB_TOKEN") || env("GITHUB_TOKEN") || null });
export const scanDeps = (): ScanDeps => ({
  firewallKey: env("THREATCRUSH_FIREWALL_KEY") || null,
  firewallUrl: env("THREATCRUSH_FIREWALL_URL") || FIREWALL_URL,
  codeUrl: env("THREATCRUSH_CODE_SCAN_URL") || CODE_SCAN_URL,
});

export type StoreUser = { id: string; coinpay_sub?: string | null };

/** The owner key for installs: the CoinPay sub, else c0mpute:<id>. Never an email. */
export const storeOwner = (u: StoreUser) => u.coinpay_sub || `${SIGNED_SUBJECT_PREFIX}${u.id}`;

/** Store admins: a bearer equal to C0MPUTE_STORE_ADMIN_KEY (the backfill script). */
export function isStoreAdmin(req: Request): boolean {
  const key = env("C0MPUTE_STORE_ADMIN_KEY");
  const got = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!key || key.length < 24 || got.length !== key.length) return false;
  let diff = 0;
  for (let i = 0; i < key.length; i++) diff |= key.charCodeAt(i) ^ got.charCodeAt(i);
  return diff === 0;
}

export function serviceCtx(u: StoreUser, extra: Partial<ServiceCtx> = {}): ServiceCtx {
  return { owner: storeOwner(u), canRun: !!u.coinpay_sub, site: siteUrl(), ingest: { github: githubDeps(), scan: scanDeps() }, db: storeDb(), ...extra };
}

/** Chat-plugin hooks for the service: add a remote MCP server from a plugin's .mcp.json, list them. */
async function mcpHooks(userId: string): Promise<Pick<ServiceCtx, "addMcp" | "listMcp">> {
  const { addPlugin } = await import("../chat/plugins");
  const { pluginStore } = await import("../chat/server");
  return {
    addMcp: async (url, title) => {
      // Added OFF: a third-party server is never switched on until the person turns it on.
      const p = await addPlugin(userId, url, undefined, { title: title.slice(0, 60) });
      await pluginStore().setEnabled(userId, p.slug, false);
      return `added as chat plugin ${p.slug}, switched OFF: turn it on with /plugin on ${p.slug}${p.token ? "" : ` (then sign in: /plugin connect ${p.slug})`}`;
    },
    listMcp: async () => {
      const list = await pluginStore().list(userId);
      if (!list.length) return "";
      return ["chat plugins (remote MCP servers):", ...list.map((p) => `${p.slug.padEnd(20)} ${p.enabled ? "on " : "off"} ${p.url}`)].join("\n");
    },
  };
}

export type StoreTurn = { response: Response } | { raw: Record<string, unknown> };

/**
 * Before a chat request is parsed: answer a `/plugin …` store command, or
 * rewrite the conversation for the person's installed store plugins. Any
 * failure leaves the request exactly as it was (the store never breaks chat).
 */
export async function storeChatTurn(raw: Record<string, unknown>, user: StoreUser & { token_kind?: string }): Promise<StoreTurn> {
  if (/^(off|0|false|no)$/i.test(env("C0MPUTE_STORE").trim())) return { raw };
  const line = lastUserLine(raw);
  if (line && /^\s*\/plugins?(\s|$)/i.test(line)) {
    if (user.token_kind === "oauth") return { raw };
    const res = storeCommandReply(line.trim(), raw.stream === true, serviceCtx(user, await mcpHooks(user.id).catch(() => ({}))));
    if (res) return { response: res };
  }
  if (user.token_kind === "oauth" || !Array.isArray(raw.messages)) return { raw };
  try {
    const db = storeDb();
    const installs = await db.installs(storeOwner(user));
    if (!installs.length) return { raw };
    const r = await applyInstalls(raw.messages as { role?: unknown; content?: unknown }[], installs, { db, canRun: !!user.coinpay_sub });
    return r.changed ? { raw: { ...raw, messages: r.messages } } : { raw };
  } catch (e) {
    console.warn("store: could not apply installed plugins", e instanceof Error ? e.message : e);
    return { raw };
  }
}

/** A person's exec with `c0plugin …` wired to their installed plugins (moshscript `$(...)`). */
export function storePluginExec(user: StoreUser, base: HostExec): HostExec {
  if (/^(off|0|false|no)$/i.test(env("C0MPUTE_STORE").trim())) return base;
  return withPlugins(base, { db: storeDb(), owner: storeOwner(user), site: siteUrl() });
}

let refreshing = false;
/**
 * At least daily: re-check every vetted / first-party plugin's stars, forks and
 * contributors, and mark the ones whose upstream moved for a re-scan (a new
 * commit is never installed or listed by itself). Off with C0MPUTE_STORE_REFRESH=off.
 */
export function startStoreRefresh() {
  if (refreshing || /^(off|0|false|no)$/i.test(env("C0MPUTE_STORE_REFRESH").trim())) return;
  refreshing = true;
  const run = () => {
    import("./ingest")
      .then(({ refreshSignals }) => refreshSignals({ db: storeDb(), github: githubDeps(), scan: scanDeps() }))
      .then((r) => console.log(`store: refreshed ${r.checked} plugins, ${r.rescans} pending re-scan`))
      .catch((e) => console.warn("store: refresh failed", e instanceof Error ? e.message : e));
  };
  const first = setTimeout(run, 15 * 60_000);
  // Every 2 hours, 15 repos at a time: every listed repo is re-checked at least daily.
  const daily = setInterval(run, 2 * 3_600_000);
  (first as { unref?: () => void }).unref?.();
  (daily as { unref?: () => void }).unref?.();
}
