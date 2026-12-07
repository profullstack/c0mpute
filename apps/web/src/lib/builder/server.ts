// Server wiring for rent-a-builder (DIP 0042): SQLite Cloud, the Infernet
// house charge (kind rent.builder), inference on the c0mpute network billed
// to the renter, the network's posted prices, house exec jobs for the
// sandboxed checks (DIP 0040), hosting pushes for deploys and the ticker
// (startBuilders, from instrumentation.ts). No "server-only" import, so
// instrumentation.ts can load it.

import { validatePushFiles } from "../chat/push";
import { pickNode } from "../chat/push-http";
import { balanceFor, cloudSql, env, infernet, json, pushStore, siteUrl } from "../chat/server";
import { execService } from "../exec/server";
import { DEFAULT_MODELS, price, renterLlm, staticModels } from "../marketer/server";
import { aiFallback, scaledWaits } from "../ai/fallback";
import { autoModels } from "../ai/served";
import { BuilderError, createBuilderService, DEFAULT_BOX_USD_PER_HOUR, DEFAULT_HOST_USD_PER_HOUR, type BuilderService, type Charger, type ExecOutcome } from "./service";
import { createBuilderStore, type Deploy } from "./store";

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

/**
 * Models a builder writes with, best first. C0MPUTE_BUILDER_MODELS (comma
 * separated) is used as written; otherwise the shared default list, ordered at
 * every call by what the network serves right now (lib/ai/served.ts): the
 * models GPU nodes hold first, models nobody serves dropped. A hardcoded list
 * alone named models only CPU nodes held, so every builder call sat "waiting
 * for a free inference slot" and a paid fallback wrote the whole app
 * (2026-12-04).
 */
const models = () => autoModels(env("C0MPUTE_BUILDER_MODELS"), DEFAULT_MODELS);

/**
 * How long the network gets per model call before a paid fallback writes the
 * step. A node hands an answer back whole, so the wait has to cover reading
 * the prompt and writing the whole answer: it scales with both
 * (lib/ai/fallback.ts scaledWaits), from 45 s for a short pick to 240 s for a
 * full file on a long prompt. A fixed 150 s was too short for exactly the
 * biggest calls: a 10k-token prompt rewriting index.html fell back to a paid
 * model twice (issue #719). A build is a background job, not a person
 * watching a spinner, and the paid fallback still takes over after the wait.
 * C0MPUTE_BUILDER_FIRST_TOKEN_MS / C0MPUTE_BUILDER_BUDGET_MS set fixed waits
 * instead.
 */
const waits = (messages: { content: string }[], maxTokens: number) => {
  const first = Number(env("C0MPUTE_BUILDER_FIRST_TOKEN_MS"));
  const budget = Number(env("C0MPUTE_BUILDER_BUDGET_MS"));
  const scaled = scaledWaits(messages.reduce((n, m) => n + m.content.length, 0), maxTokens);
  const firstTokenMs = Number.isFinite(first) && first > 0 ? first : scaled.firstTokenMs;
  return { firstTokenMs, budgetMs: Number.isFinite(budget) && budget > 0 ? budget : firstTokenMs + 30_000 };
};

const rate = (name: string, fallback: number) => {
  const n = Number(env(name));
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

/** A house exec job (DIP 0040) for the builder's checks, waited on until it ends. */
async function runExec(ownerId: string, ref: string, job: { cmd: string; image: "node"; stdin: string; env: Record<string, string>; timeout_secs: number }): Promise<ExecOutcome> {
  const svc = execService();
  const owner = { id: ownerId, coinpay_sub: null };
  // Checks wait for a free host instead of being skipped when the pool is busy.
  const maxWait = 600;
  const j = await svc.create(owner, { ...job, max_usd: 5, network: false, wait: false, max_wait_secs: maxWait }, { house: ref });
  const deadline = Date.now() + (job.timeout_secs + 150 + maxWait) * 1000;
  for (;;) {
    const v = await svc.wait(owner, j.id, Math.min(50_000, Math.max(1000, deadline - Date.now())));
    if (v.status === "done") {
      return { started: true, exit_code: v.exit_code, stdout: v.stdout ?? "", stderr: v.stderr ?? "", duration_ms: v.duration_ms ?? 0, timed_out: v.timed_out, error: v.error };
    }
    if (v.status !== "queued" && v.status !== "running") return { started: false, exit_code: null, stdout: "", stderr: "", duration_ms: 0, timed_out: false, error: v.error ?? v.status };
    if (Date.now() > deadline) return { started: false, exit_code: null, stdout: "", stderr: "", duration_ms: 0, timed_out: false, error: "the exec host did not answer in time" };
  }
}

const deployOf = (site: string, p: { id: string; status: string; url: string | null; error: string | null } | null): Deploy | null =>
  p ? { site, push_id: p.id, status: p.status, url: p.url, error: p.error } : null;

let _svc: BuilderService | null = null;
export const builderService = () =>
  (_svc ??= createBuilderService({
    store: createBuilderStore(cloudSql),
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
    llm: renterLlm(models, 0.3, "rent.builder", aiFallback(), waits),
    fallbackPrice: aiFallback().worstPrice(),
    price,
    models: staticModels(env("C0MPUTE_BUILDER_MODELS")),
    exec: runExec,
    deploy: async (userId, site, files) => {
      const clean = validatePushFiles(files);
      if (typeof clean === "string") return { site, push_id: null, status: "failed", url: null, error: clean };
      const ps = pushStore();
      const existing = await ps.push(userId, "hosting", site);
      // The renter's own hosting node when they linked one (it signs and pays),
      // else the c0mpute cloud node (free network copies).
      const node = await pickNode(ps, userId, undefined, existing);
      if (node instanceof Response) {
        const body = (await node.json().catch(() => ({}))) as { error?: { message?: string } };
        return { site, push_id: null, status: "failed", url: null, error: body.error?.message ?? "no hosting node" };
      }
      const p = await ps.upsertPush(userId, { target: "hosting", name: site, node, files: clean });
      return deployOf(site, p)!;
    },
    deployStatus: async (userId, site) => deployOf(site, await pushStore().push(userId, "hosting", site)),
    hostUsdPerHour: rate("C0MPUTE_BUILDER_HOST_USD_PER_HOUR", DEFAULT_HOST_USD_PER_HOUR),
    boxUsdPerHour: rate("C0MPUTE_BUILDER_BOX_USD_PER_HOUR", DEFAULT_BOX_USD_PER_HOUR),
    topUpUrl: `${siteUrl()}/checkout`,
  }));

/** A BuilderError (or anything) as the API's error envelope. */
export function builderErrorResponse(e: unknown) {
  if (e instanceof BuilderError) return json({ error: { message: e.message, code: e.code, status: e.status, ...e.extra } }, e.status);
  console.error("builder:", e);
  return json({ error: { message: e instanceof Error ? e.message : String(e), code: "internal", status: 500 } }, 500);
}

let started = false;
/** Every 15 s: start the builder runs that are due (claimed per row, so several servers never run one twice). */
export function startBuilders(everyMs = 15_000) {
  if (started || env("C0MPUTE_BUILDERS") === "0" || !(env("DATABASE_PATH") || env("SQLITE_CLOUD_URL"))) return;
  started = true;
  let ticking = false;
  const tick = async () => {
    if (ticking) return;
    ticking = true;
    try {
      await builderService().tick();
    } catch (e) {
      console.error("builders: tick failed", e);
    } finally {
      ticking = false;
    }
  };
  const first = setTimeout(tick, 20_000);
  (first as { unref?: () => void }).unref?.();
  const t = setInterval(tick, everyMs);
  (t as { unref?: () => void }).unref?.();
}
