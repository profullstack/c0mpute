// Server wiring for database autoscaling (./autoscale.ts): SQLite Cloud, the
// filed usage hours, each database's own SQL door for its cache counters, the
// unpaid total and the cloud node. Started from instrumentation.ts; no
// "server-only" import so it loads there.

import { pluginKey, unseal } from "../chat/plugin-store";
import { cloudSql, env, pushStore } from "../chat/server";
import { createAutoscaler, createUsageHours, type Autoscaler, type CacheCounters } from "./autoscale";
import { dbBilling } from "./billing-runner";
import { createDbStore, MIN_NODE_VERSION, versionAtLeast, type DbRow } from "./service";

const gateway = () => (env("C0MPUTE_DB_GATEWAY") || "https://gateway.c0mpute.com").replace(/\/+$/, "");

/** Pages found in memory and read from disk since the stats began, through the database's read-only SQL door. */
async function cache(db: DbRow): Promise<CacheCounters | null> {
  const key = pluginKey(env("C0MPUTE_PLUGIN_KEY"));
  if (!key || !db.app_id) return null;
  // The reader token when there is one; the owner token as a read-only query otherwise.
  const token = (db.ro_token_sealed && unseal(key, db.ro_token_sealed, `c0db:${db.id}:ro`)) || (db.token_sealed && unseal(key, db.token_sealed, `c0db:${db.id}:rw`));
  if (!token) return null;
  const r = await fetch(`${gateway()}/a/${db.app_id}/v1/sql`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ query: "SELECT COALESCE(SUM(blks_hit), 0)::float8 AS hit, COALESCE(SUM(blks_read), 0)::float8 AS read FROM pg_stat_database WHERE datname = current_database()", readOnly: true }),
    signal: AbortSignal.timeout(8000),
    cache: "no-store",
  });
  if (!r.ok) return null;
  const body = (await r.json().catch(() => null)) as { rows?: Record<string, unknown>[] } | null;
  const row = body?.rows?.[0];
  const hit = Number(row?.hit);
  const read = Number(row?.read);
  return Number.isFinite(hit) && Number.isFinite(read) && hit >= 0 && read >= 0 ? { hit, read } : null;
}

// One per process, even if Next loads this module twice.
const G = globalThis as typeof globalThis & { __c0mputeDbAutoscaler?: Autoscaler; __c0mputeDbAutoscaleStarted?: boolean };

export const dbAutoscaler = () =>
  (G.__c0mputeDbAutoscaler ??= createAutoscaler({
    store: createDbStore(cloudSql),
    hours: createUsageHours(cloudSql),
    cache,
    owedMicros: (userId) => dbBilling().owedMicros(userId),
    nodeReady: async () => {
      const n = await pushStore().cloudNode();
      return !!n && versionAtLeast(n.version ?? null, MIN_NODE_VERSION);
    },
  }));

/**
 * Every 10 minutes for the life of the server: judge each database that has
 * a new metered hour. C0MPUTE_DB_AUTOSCALE=0 turns the controller off (a
 * person can still resize by hand).
 */
export function startDbAutoscale(everyMs = 600_000) {
  if (G.__c0mputeDbAutoscaleStarted || env("C0MPUTE_DB_AUTOSCALE") === "0" || !(env("DATABASE_PATH") || env("SQLITE_CLOUD_URL"))) return;
  G.__c0mputeDbAutoscaleStarted = true;
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const r = await dbAutoscaler().pass();
      if (r.up || r.down || r.held) console.log("database autoscale:", JSON.stringify(r));
    } catch (e) {
      console.error("database autoscale: pass failed", e);
    } finally {
      running = false;
    }
  };
  // After the recorder (30 s) and the billing pass (90 s) of this server.
  const first = setTimeout(tick, 150_000);
  (first as { unref?: () => void }).unref?.();
  const t = setInterval(tick, everyMs);
  (t as { unref?: () => void }).unref?.();
}
