// Server wiring for account databases (lib/databases/service.ts): SQLite
// Cloud, tokens sealed with C0MPUTE_PLUGIN_KEY, the cloud node from the push
// store, and the public gateway for live status.

import { pluginKey, seal, unseal } from "../chat/plugin-store";
import { cloudSql, env, json, pushStore } from "../chat/server";
import { dbBilling } from "./billing-runner";
import { createDbService, createDbStore, DbError, type DbService } from "./service";

export const gatewayUrl = () => (env("C0MPUTE_DB_GATEWAY") || "https://gateway.c0mpute.com").replace(/\/+$/, "");

/** Where house app holders are, for the holders list (C0MPUTE_PEER_REGIONS JSON overrides). */
const DEFAULT_REGIONS: Record<string, string> = {
  "12D3KooWS4GCJ6c46n3yN6vKTAmQ2Faqx1Yufvkhob6bJxgFtvuX": "Vienna, AT",
  "12D3KooWK9tFibPXoRih5r66qatAQL59vj5SWD53PJTLAmaKBdpB": "Vienna, AT",
};
function regions(): Record<string, string> {
  try {
    const extra = env("C0MPUTE_PEER_REGIONS") ? (JSON.parse(env("C0MPUTE_PEER_REGIONS")) as Record<string, string>) : {};
    return { ...DEFAULT_REGIONS, ...extra };
  } catch {
    return DEFAULT_REGIONS;
  }
}

async function getJson(url: string, init: RequestInit = {}): Promise<Record<string, unknown> | null> {
  const r = await fetch(url, { ...init, signal: AbortSignal.timeout(6000), cache: "no-store" });
  if (!r.ok) return null;
  return (await r.json().catch(() => null)) as Record<string, unknown> | null;
}

let _svc: DbService | null = null;
export const dbService = () =>
  (_svc ??= (() => {
    const key = pluginKey(env("C0MPUTE_PLUGIN_KEY"));
    const gw = gatewayUrl();
    return createDbService({
      store: createDbStore(cloudSql),
      sealer: key ? { seal: (p, aad) => seal(key, p, aad), open: (s, aad) => unseal(key, s, aad) } : null,
      cloudNode: async () => {
        const n = await pushStore().cloudNode();
        return n ? { id: n.id, user_id: n.user_id, version: n.version ?? null, last_seen_at: n.last_seen_at ?? null } : null;
      },
      gateway: gw,
      live: (appId) => getJson(`${gw}/apps/v1/apps/${appId}`),
      info: (url, token) => getJson(`${url}/v1/info`, { headers: { authorization: `Bearer ${token}` } }),
      maxPerAccount: Number(env("C0MPUTE_DB_MAX_PER_ACCOUNT")) > 0 ? Number(env("C0MPUTE_DB_MAX_PER_ACCOUNT")) : 3,
      regions: regions(),
      billing: dbBilling(),
    });
  })());

export function dbErrorResponse(e: unknown) {
  if (e instanceof DbError) return json({ error: { code: e.code, message: e.message, status: e.status } }, e.status);
  console.error("databases:", e);
  return json({ error: { code: "internal", message: e instanceof Error ? e.message : String(e), status: 500 } }, 500);
}
