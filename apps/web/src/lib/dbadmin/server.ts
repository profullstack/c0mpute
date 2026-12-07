// Server wiring for rent-a-dbadmin (DIP 0045): SQLite Cloud, the Infernet
// house charge (kind exec.run, meta product rent.dbadmin: usage + 5%),
// inference on the c0mpute network billed to the renter, the network's posted
// prices, the read-only probe as a house exec job on a network-guarded host
// (DIP 0040), sealed connection URLs and the ticker (startDbadmins, from
// instrumentation.ts). No "server-only" import, so instrumentation.ts can load it.

import { pluginKey, seal, unseal } from "../chat/plugin-store";
import { balanceFor, cloudSql, env, infernet, json, siteUrl } from "../chat/server";
import { execService } from "../exec/server";
import { BASE_USD, PER_SECOND_USD } from "../exec/service";
import { agentWaits, DEFAULT_MODELS, price, renterLlm, staticModels } from "../marketer/server";
import { autoModels } from "../ai/served";
import { createDbadminService, DbadminError, type Charger, type DbadminService, type ExecRunner } from "./service";
import { createDbadminStore } from "./store";

const charge: Charger = async (subject, body) => {
  try {
    const r = await infernet(
      "/api/v1/billing/usage-charge",
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...body, provider: "house" }), signal: AbortSignal.timeout(15_000) },
      { subject },
    );
    const data = ((await r.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;
    if (r.status >= 400) return { error: String(data.error ?? `billing answered ${r.status}`) };
    const dd = (data.data && typeof data.data === "object" ? data.data : data) as Record<string, unknown>;
    const bal = Number(dd.balance_usd);
    const balance_usd = Number.isFinite(bal) ? bal : null;
    return dd.charged === true ? { charged: true, balance_usd } : { charged: false, reason: String(dd.reason ?? "insufficient_balance"), balance_usd };
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
};

/** Models the dbadmin writes with, best first (C0MPUTE_DBADMIN_MODELS, comma separated; else the shared default list ordered by what is served now). */
const models = () => autoModels(env("C0MPUTE_DBADMIN_MODELS"), DEFAULT_MODELS);

/** The probe as a house exec job with network on (the host's egress guard keeps it off private networks), waited on until it ends. */
const runProbe: ExecRunner = async (ownerId, ref, job) => {
  const svc = execService();
  const owner = { id: ownerId, coinpay_sub: null };
  const empty = { started: false, exit_code: null, stdout: "", stderr: "", duration_ms: 0 };
  try {
    // A busy pool used to cost the renter a whole cadence (a day or a week):
    // the probe now waits up to half an hour for a free host.
    const maxWait = 1800;
    const j = await svc.create(owner, { ...job, stdin: "", max_usd: 1, network: true, wait: false, max_wait_secs: maxWait }, { house: ref });
    const deadline = Date.now() + (job.timeout_secs + 150 + maxWait) * 1000;
    for (;;) {
      const v = await svc.wait(owner, j.id, Math.min(50_000, Math.max(1000, deadline - Date.now())));
      if (v.status === "done") return { started: true, exit_code: v.exit_code, stdout: v.stdout ?? "", stderr: v.stderr ?? "", duration_ms: v.duration_ms ?? 0, error: v.error };
      if (v.status !== "queued" && v.status !== "running") return { ...empty, error: v.error ?? v.status };
      if (Date.now() > deadline) return { ...empty, error: "the exec host did not answer in time" };
    }
  } catch (e) {
    return { ...empty, error: e instanceof Error ? e.message : String(e) };
  }
};

let _svc: DbadminService | null = null;
export const dbadminService = () =>
  (_svc ??= (() => {
    const key = pluginKey(env("C0MPUTE_PLUGIN_KEY"));
    return createDbadminService({
      store: createDbadminStore(cloudSql),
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
      llm: renterLlm(models, 0.2, "rent.dbadmin", undefined, agentWaits),
      price,
      models: staticModels(env("C0MPUTE_DBADMIN_MODELS")),
      exec: runProbe,
      execPrice: { base_usd: BASE_USD, per_second_usd: PER_SECOND_USD },
      sealer: key ? { seal: (p, aad) => seal(key, p, `dbadmin:${aad}`), open: (s, aad) => unseal(key, s, `dbadmin:${aad}`) } : null,
      topUpUrl: `${siteUrl()}/checkout`,
    });
  })());

/** A DbadminError (or anything) as the API's error envelope. */
export function dbadminErrorResponse(e: unknown) {
  if (e instanceof DbadminError) return json({ error: { message: e.message, code: e.code, status: e.status, ...e.extra } }, e.status);
  console.error("dbadmin:", e);
  return json({ error: { message: e instanceof Error ? e.message : String(e), code: "internal", status: 500 } }, 500);
}

let started = false;
/** Every minute: run the dbadmins that are due (claimed per row, so several servers never run one twice). */
export function startDbadmins(everyMs = 60_000) {
  if (started || env("C0MPUTE_DBADMINS") === "0" || !(env("DATABASE_PATH") || env("SQLITE_CLOUD_URL"))) return;
  started = true;
  let ticking = false;
  const tick = async () => {
    if (ticking) return;
    ticking = true;
    try {
      await dbadminService().tick();
    } catch (e) {
      console.error("dbadmins: tick failed", e);
    } finally {
      ticking = false;
    }
  };
  const first = setTimeout(tick, 40_000);
  (first as { unref?: () => void }).unref?.();
  const t = setInterval(tick, everyMs);
  (t as { unref?: () => void }).unref?.();
}
