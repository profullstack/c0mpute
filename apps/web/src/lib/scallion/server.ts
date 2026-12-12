// Server wiring for Scallion bandwidth billing (./billing.ts): SQLite Cloud,
// Infernet's usage-charge (kind scallion.relay, the relay as provider) and
// balance, and the peer ids of the nodes an account runs.

import { balanceFor, cloudSql, env, infernet, siteUrl } from "../chat/server";
import { createScallionBilling, pricingFrom, type BalanceReader, type ScallionBilling, type UsageCharger } from "./billing";

const charge: UsageCharger = async (subject, body) => {
  try {
    const r = await infernet(
      "/api/v1/billing/usage-charge",
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) },
      { subject },
    );
    const data = ((await r.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;
    if (r.status === 409) return { conflict: String(data.error ?? "idem_key reused") };
    if (r.status >= 400) return { error: String(data.error ?? `billing answered ${r.status}`) };
    const d = (data.data && typeof data.data === "object" ? data.data : data) as Record<string, unknown>;
    const bal = Number(d.balance_usd);
    if (d.charged === true) return { charged: true, balance_usd: Number.isFinite(bal) ? bal : null };
    return { charged: false, reason: String(d.reason ?? "insufficient_balance") };
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
};

const balance: BalanceReader = async (subject) => {
  const admins = env("C0MPUTE_ADMIN_SUBS").split(",").map((x) => x.trim()).filter(Boolean);
  const b = (await balanceFor(subject)) as { total_spendable_usd?: unknown; balance_usd?: unknown; admin?: unknown } | null;
  if (admins.includes(subject)) return { usd: Number(b?.total_spendable_usd ?? 0) || 0, admin: true };
  if (!b) return null;
  const usd = Number(b.total_spendable_usd ?? b.balance_usd);
  return { usd: Number.isFinite(usd) ? usd : 0, admin: b.admin === true };
};

async function peersFor(userId: string): Promise<string[]> {
  try {
    const rows = await cloudSql.all(`SELECT DISTINCT peer_id FROM fleet_node_meta WHERE user_id = ? AND peer_id IS NOT NULL AND peer_id <> ''`, [userId]);
    return rows.map((r) => String(r.peer_id)).slice(0, 200);
  } catch {
    return []; // no fleet table yet on this deployment
  }
}

let _billing: ScallionBilling | null = null;
export const scallionBilling = (): ScallionBilling =>
  (_billing ??= createScallionBilling({
    sql: cloudSql,
    charge,
    balance,
    peersFor,
    pricing: () => pricingFrom(env("C0MPUTE_SCALLION_FREE_GB"), env("C0MPUTE_SCALLION_USD_PER_GB")),
    topUpUrl: `${siteUrl()}/checkout`,
  }));
