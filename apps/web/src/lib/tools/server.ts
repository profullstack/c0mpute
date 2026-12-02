// Server wiring for c0mpute tools: the store on the site database, the
// connections key, Infernet billing and the caller identity.

import { balanceFor, cloudSql, env, infernet } from "../chat/server";
import { SIGNED_SUBJECT_PREFIX } from "../chat/billed-subject";
import type { Charger } from "./billing";
import { connectionsKey } from "./crypto";
import type { Caller, ServiceDeps } from "./service";
import { createToolStore, type ToolStore } from "./store";
import { moshDepsFor } from "../mosh/server";
import { networkDeps } from "./toolkits/server";

const charge: Charger = async (subject, body) => {
  try {
    const r = await infernet(
      "/api/v1/billing/usage-charge",
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) },
      { subject },
    );
    const data = ((await r.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;
    if (r.status >= 500 || r.status === 400 || r.status === 409) return { error: String((data.error as { message?: string } | undefined)?.message ?? data.error ?? `billing answered ${r.status}`) };
    const dd = (data.data && typeof data.data === "object" ? data.data : data) as Record<string, unknown>;
    if (r.status >= 400) return { charged: false, reason: String(data.error ?? dd.reason ?? `billing answered ${r.status}`), balance_usd: null };
    const bal = Number(dd.balance_usd);
    const balance_usd = Number.isFinite(bal) ? bal : null;
    return dd.charged === true ? { charged: true, balance_usd } : { charged: false, reason: String(dd.reason ?? "insufficient_balance"), balance_usd };
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
};

const G = globalThis as typeof globalThis & { __c0mputeToolStore?: ToolStore };
export const toolStore = () => (G.__c0mputeToolStore ??= createToolStore(cloudSql, { key: connectionsKey(env("C0MPUTE_CONNECTIONS_KEY")) }));

export function toolDeps(): ServiceDeps {
  return {
    store: toolStore(),
    env,
    charge,
    balance: async (sub) => {
      const b = (await balanceFor(sub)) as { total_spendable_usd?: unknown; balance_usd?: unknown } | null;
      const n = Number(b?.total_spendable_usd ?? b?.balance_usd);
      return b && Number.isFinite(n) ? n : null;
    },
    mosh: (user) => moshDepsFor(user),
    network: networkDeps,
  };
}

/** The owner id for a signed-in person: their CoinPay sub, else c0mpute:<user id>. Never an email. */
export const ownerOf = (u: { id: string; coinpay_sub?: string | null }) => u.coinpay_sub || `${SIGNED_SUBJECT_PREFIX}${u.id}`;

/**
 * The caller for a signed-in request. App-held OAuth keys (token_kind
 * "oauth") get instant tools only on the REST API, the same way they never
 * get a person's chat plugins; the session MCP server passes `mcp: true`
 * because that sign-in is exactly the person connecting their MCP client.
 */
export function callerFor(u: { id: string; coinpay_sub?: string | null; token_kind?: string }, o: { mcp?: boolean } = {}): Caller {
  return { owner: ownerOf(u), subject: u.coinpay_sub || null, connections: o.mcp === true || u.token_kind !== "oauth", user_id: u.id };
}
