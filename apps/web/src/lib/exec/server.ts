// Server wiring for network exec (DIP 0040): SQLite Cloud, the Infernet house
// charge (kind exec.run), the balance check and the host list.

import { balanceFor, cloudSql, env, infernet, json, siteUrl } from "../chat/server";
import { DEFAULT_RENT_HOSTS } from "../rentals/server";
import { createExecService, ExecError, parseHosts, type Charger, type ExecService } from "./service";
import { createExecStore } from "./store";

const charge: Charger = async (subject, body) => {
  try {
    const r = await infernet(
      "/api/v1/billing/usage-charge",
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...body, provider: "house" }), signal: AbortSignal.timeout(15_000) },
      { subject },
    );
    const data = ((await r.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;
    if (r.status >= 500) return { error: String(data.error ?? `billing answered ${r.status}`) };
    const dd = (data.data && typeof data.data === "object" ? data.data : data) as Record<string, unknown>;
    if (r.status >= 400) return { charged: false, reason: String(data.error ?? dd.reason ?? `billing answered ${r.status}`), balance_usd: null };
    const bal = Number(dd.balance_usd);
    const balance_usd = Number.isFinite(bal) ? bal : null;
    return dd.charged === true ? { charged: true, balance_usd } : { charged: false, reason: String(dd.reason ?? "insufficient_balance"), balance_usd };
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
};

/** Our own exec hosts by peer id (not a secret); default: the rental host (vienna). */
export const DEFAULT_EXEC_HOSTS = DEFAULT_RENT_HOSTS;

// One service per process, on globalThis: its host registry (who polled
// lately) and waiters live in memory, and Next loads this module more than once
// (route bundles vs the chat run manager), so a module-level singleton gave the
// chat runs an empty registry and every run answered "no exec host is online".
const G = globalThis as typeof globalThis & { __c0ExecService?: ExecService };
export const execService = () =>
  (G.__c0ExecService ??= createExecService({
    store: createExecStore(cloudSql),
    charge,
    balance: async (sub) => {
      const b = (await balanceFor(sub)) as { total_spendable_usd?: unknown; balance_usd?: unknown } | null;
      const n = Number(b?.total_spendable_usd ?? b?.balance_usd);
      return b && Number.isFinite(n) ? n : null;
    },
    hosts: () => parseHosts(env("C0MPUTE_EXEC_HOSTS") || DEFAULT_EXEC_HOSTS),
    isAdmin: async (sub) => {
      if (env("C0MPUTE_ADMIN_SUBS").split(",").map((x) => x.trim()).includes(sub)) return true;
      const b = (await balanceFor(sub)) as { admin?: unknown } | null;
      return b?.admin === true;
    },
    // Owner commands (`/connect shell`): only a node whose identity key signed a
    // link to this account (verified, the same bar as fleet commands), matched
    // on its full peer id.
    owns: (userId, peer) => accountOwnsNode(userId, peer),
    topUpUrl: `${siteUrl()}/checkout`,
  }));

/** The account's verified nodes that have a full peer id: where owner commands may go. */
export async function ownedShellNodes(userId: string): Promise<{ peer_id: string; node: string; label: string | null; online: boolean }[]> {
  const { fleetFor } = await import("../accounts/server");
  const { nodes } = await fleetFor(userId);
  return nodes
    .filter((n) => n.verified && typeof n.peer_id === "string" && n.peer_id.length > 8)
    .map((n) => ({ peer_id: n.peer_id as string, node: n.node, label: n.label, online: n.online }));
}

async function accountOwnsNode(userId: string, peer: string): Promise<boolean> {
  return (await ownedShellNodes(userId)).some((n) => n.peer_id === peer);
}

/** An ExecError (or anything) as the API's error envelope. */
export function execErrorResponse(e: unknown) {
  if (e instanceof ExecError) return json({ error: { message: e.message, code: e.code, status: e.status, ...e.extra } }, e.status);
  console.error("exec:", e);
  return json({ error: { message: e instanceof Error ? e.message : String(e), code: "internal", status: 500 } }, 500);
}
