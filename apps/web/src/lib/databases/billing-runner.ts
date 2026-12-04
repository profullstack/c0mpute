// Server wiring for database charges (./billing.ts): SQLite Cloud, the
// Infernet usage-charge (kind apps.usage, the holder as provider) and the
// gateway's holder list. Started from instrumentation.ts; no "server-only"
// import so it loads there.

import { cloudSql, env, infernet } from "../chat/server";
import { createBillingStore, createDbBilling, type DbBilling, type UsageCharger } from "./billing";

const gateway = () => (env("C0MPUTE_DB_GATEWAY") || "https://gateway.c0mpute.com").replace(/\/+$/, "");

const charge: UsageCharger = async (subject, body) => {
  try {
    const r = await infernet(
      "/api/v1/billing/usage-charge",
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) },
      { subject },
    );
    const data = ((await r.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;
    // The same key with another amount, person or node: never charge it twice by retrying.
    if (r.status === 409) return { conflict: String(data.error ?? "idem_key reused") };
    if (r.status >= 400) return { error: String(data.error ?? `billing answered ${r.status}`) };
    const dd = (data.data && typeof data.data === "object" ? data.data : data) as Record<string, unknown>;
    const bal = Number(dd.balance_usd);
    if (dd.charged === true) return { charged: true, balance_usd: Number.isFinite(bal) ? bal : null };
    return { charged: false, reason: String(dd.reason ?? "insufficient_balance") };
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
};

/** The peers the gateway lists as holders of an app, or null when it did not answer. */
async function holders(appId: string): Promise<string[] | null> {
  const r = await fetch(`${gateway()}/apps/v1/apps/${appId}`, { signal: AbortSignal.timeout(8000), cache: "no-store" });
  if (!r.ok) return null;
  const body = (await r.json().catch(() => null)) as { app?: { holder_states?: unknown; primary?: unknown } } | null;
  if (!body?.app) return null;
  const states = Array.isArray(body.app.holder_states) ? (body.app.holder_states as Record<string, unknown>[]) : [];
  const peers = states.map((s) => String(s.peer ?? "")).filter(Boolean);
  if (typeof body.app.primary === "string" && body.app.primary) peers.push(body.app.primary);
  return [...new Set(peers)];
}

// One per process, even if Next loads this module twice.
const G = globalThis as typeof globalThis & { __c0mputeDbBilling?: DbBilling; __c0mputeDbBillingStarted?: boolean };

export const dbBilling = () =>
  (G.__c0mputeDbBilling ??= createDbBilling({
    store: createBillingStore(cloudSql),
    charge,
    holders,
    ...(Date.parse(env("C0MPUTE_DB_BILLING_SINCE") || "") > 0 ? { sinceMs: Date.parse(env("C0MPUTE_DB_BILLING_SINCE")) } : {}),
  }));

/**
 * Every 10 minutes for the life of the server: charge the database hours the
 * recorder filed. C0MPUTE_DB_BILLING=0 turns it off (hours stay metered and
 * are charged when it is turned back on, up to the retry window).
 */
export function startDbBilling(everyMs = 600_000) {
  if (G.__c0mputeDbBillingStarted || env("C0MPUTE_DB_BILLING") === "0" || !(env("DATABASE_PATH") || env("SQLITE_CLOUD_URL"))) return;
  G.__c0mputeDbBillingStarted = true;
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const r = await dbBilling().pass();
      if (r.charged || r.unpaid || r.refused) console.log("database billing:", JSON.stringify(r));
    } catch (e) {
      console.error("database billing: pass failed", e);
    } finally {
      running = false;
    }
  };
  // After the recorder's first pass (30 s) has filed the newest hours.
  const first = setTimeout(tick, 90_000);
  (first as { unref?: () => void }).unref?.();
  const t = setInterval(tick, everyMs);
  (t as { unref?: () => void }).unref?.();
}
