// Server wiring for dbml on the network (DIP 0045): the engine run here
// (checks and fallback), the Infernet charge (kind dbml.call, the node as
// provider), the balance, the free-call counter and the admin list.

import { runOp } from "@c0mpute/dbml-engine";
import { balanceFor, cloudSql, env, infernet, json, siteUrl } from "../chat/server";
import { createDbmlService, DbmlError, type Charger, type DbmlService } from "./service";
import { createFreeStore } from "./store";

const charge: Charger = async (subject, body) => {
  try {
    const r = await infernet(
      "/api/v1/billing/usage-charge",
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) },
      { subject },
    );
    const data = ((await r.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;
    if (r.status >= 500 || r.status === 400 || r.status === 409) return { error: String(data.error ?? `billing answered ${r.status}`) };
    const dd = (data.data && typeof data.data === "object" ? data.data : data) as Record<string, unknown>;
    if (r.status >= 400) return { charged: false, reason: String(data.error ?? dd.reason ?? `billing answered ${r.status}`), balance_usd: null };
    const bal = Number(dd.balance_usd);
    const balance_usd = Number.isFinite(bal) ? bal : null;
    return dd.charged === true ? { charged: true, balance_usd } : { charged: false, reason: String(dd.reason ?? "insufficient_balance"), balance_usd };
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
};

// One service per process, even if Next loads this module twice: the queue
// a call waits in must be the one node polls take from.
const G = globalThis as typeof globalThis & { __c0mputeDbml?: DbmlService };

export const dbmlService = () =>
  (G.__c0mputeDbml ??= createDbmlService({
    charge,
    balance: async (sub) => {
      const b = (await balanceFor(sub)) as { total_spendable_usd?: unknown; balance_usd?: unknown } | null;
      const n = Number(b?.total_spendable_usd ?? b?.balance_usd);
      return b && Number.isFinite(n) ? n : null;
    },
    isAdmin: async (sub) => {
      if (env("C0MPUTE_ADMIN_SUBS").split(",").map((x) => x.trim()).includes(sub)) return true;
      const b = (await balanceFor(sub)) as { admin?: unknown } | null;
      return b?.admin === true;
    },
    free: createFreeStore(cloudSql),
    local: runOp,
    topUpUrl: `${siteUrl()}/checkout`,
  }));

/** The engine's static answers (free, never sent to a node). */
export const staticAnswer = (op: "rules" | "syntax") => runOp(op, null).body;

/** A DbmlError (or anything) as the API's error envelope. */
export function dbmlErrorResponse(e: unknown) {
  if (e instanceof DbmlError) return json({ error: { message: e.message, code: e.code, status: e.status, ...e.extra } }, e.status);
  console.error("dbml:", e);
  return json({ error: { message: e instanceof Error ? e.message : String(e), code: "internal", status: 500 } }, 500);
}
