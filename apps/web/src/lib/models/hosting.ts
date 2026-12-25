// Server wiring for the models c0mpute hosts itself (lib/models/api.ts, DIP
// 0058): the jobs bridge that runs models.* jobs on the network and keeps the
// model board (`c0mpute jobs serve`; C0MPUTE_MODELS_JOBS_URL +
// C0MPUTE_MODELS_JOBS_TOKEN, else C0MPUTE_JOBS_URL + C0MPUTE_JOBS_TOKEN), the
// person's balance and the Infernet usage charge, plus the HTTP plumbing the
// routes share.
import { apiPreflight, withApiCors } from "@/lib/chat/api-cors";
import { billingSubject } from "@/lib/chat/billed-subject";
import { balanceFor, currentUser, env, infernet, json, rateLimit, sameOrigin, siteUrl, unauthorized } from "@/lib/chat/server";
import { modelById, ratesFrom, runModel, type BridgeAnswer, type Call, type Deps, type RunResult } from "./api";
import { FREE_TASK_RUNS } from "./tasks";
import { utcDay } from "@/lib/tools/billing";
import { ownerOf, toolStore } from "@/lib/tools/server";
import { statusHeader, statusOf, waitWarm, wantsAsync, type BridgeView, type ModelStatus } from "./status";

const jobsUrl = () => (env("C0MPUTE_MODELS_JOBS_URL") || env("C0MPUTE_JOBS_URL") || "http://c0mpute-jobs-web:8788").replace(/\/$/, "");
const jobsToken = () => env("C0MPUTE_MODELS_JOBS_TOKEN") || env("C0MPUTE_JOBS_TOKEN");

async function bridge(path: string, init: RequestInit = {}, timeoutMs = 5000): Promise<Response> {
  const token = jobsToken();
  if (!token) throw new Error("the jobs bridge is not configured");
  return fetch(`${jobsUrl()}${path}`, {
    ...init,
    headers: { ...(init.headers ?? {}), authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(timeoutMs),
    cache: "no-store",
  });
}

/** One model's status across the model-host nodes, or null when the bridge does not know. */
export async function modelStatus(id: string): Promise<ModelStatus | null> {
  if (!modelById(id)) return null;
  const r = await bridge(`/v1/models/status/${id}`);
  if (!r.ok) throw new Error(`bridge answered ${r.status}`);
  return statusOf((await r.json()) as BridgeView);
}

/** Every hosted model's status (id -> view) and how many model-host nodes report; null when unavailable. */
export async function modelSummary(): Promise<{ nodes: number; models: Record<string, BridgeView> } | null> {
  try {
    const r = await bridge("/v1/models/status");
    return r.ok ? ((await r.json()) as { nodes: number; models: Record<string, BridgeView> }) : null;
  } catch {
    return null;
  }
}

export type LoadStart = { status: "warm" | "loading"; peer: string } | { status: "error"; code: number; error: string };

/**
 * Ask the bridge to install `id`. The bridge picks the node (warm, then a
 * load already running, then the roomiest node it fits on) and answers at
 * once; a second request while one runs follows the same load.
 */
export async function startLoad(id: string): Promise<LoadStart> {
  try {
    const r = await bridge("/v1/models/load", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: id }) }, 15_000);
    const body = (await r.json().catch(() => ({}))) as Record<string, unknown>;
    if (r.ok) return { status: body.status === "warm" ? "warm" : "loading", peer: String(body.peer ?? "") };
    return { status: "error", code: r.status, error: String(body.detail ?? body.error ?? `the network answered ${r.status}`) };
  } catch (e) {
    return { status: "error", code: 502, error: `could not reach the c0mpute network: ${e instanceof Error ? e.message : e}` };
  }
}

export const hostingDeps = (): Deps => ({
  submit: async (workload, spec, timeoutMs): Promise<BridgeAnswer> => {
    const r = await bridge("/v1/jobs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ workload, spec, timeout_ms: timeoutMs }) }, timeoutMs + 15_000);
    const body = ((await r.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;
    return { status: r.status, body };
  },
  balance: async (sub) => {
    const b = (await balanceFor(sub)) as { total_spendable_usd?: unknown; balance_usd?: unknown } | null;
    const n = Number(b?.total_spendable_usd ?? b?.balance_usd);
    return b && Number.isFinite(n) ? n : null;
  },
  charge: async (subject, body) => {
    try {
      const r = await infernet(
        "/api/v1/billing/usage-charge",
        { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) },
        { subject },
      );
      const data = ((await r.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;
      if (r.status >= 400) return { error: String((data.error as { message?: string } | undefined)?.message ?? data.error ?? `billing answered ${r.status}`) };
      const dd = (data.data && typeof data.data === "object" ? data.data : data) as Record<string, unknown>;
      const bal = Number(dd.balance_usd);
      const balance_usd = Number.isFinite(bal) ? bal : null;
      return dd.charged === true ? { charged: true, balance_usd } : { charged: false, reason: String(dd.reason ?? "insufficient_balance"), balance_usd };
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) };
    }
  },
  rates: ratesFrom(env),
  topUpUrl: `${siteUrl()}/checkout`,
});

/** Free task model runs per account and UTC day. */
export const freeTaskRuns = () => (env("C0MPUTE_TASKS_FREE_PER_DAY") !== "" && Number(env("C0MPUTE_TASKS_FREE_PER_DAY")) >= 0 ? Number(env("C0MPUTE_TASKS_FREE_PER_DAY")) : FREE_TASK_RUNS);

type Shape<P> = { ok: true; value: P } | { ok: false; status: number; error: string };

/**
 * One model route: auth (API key, session or an OAuth key with "inference"),
 * rate limit, parse, cold start, run + bill, shape. `shape` turns a 200 into the body.
 */
export async function handleModelCall<P extends Call>(req: Request, parse: (body: unknown) => Shape<P>, shape: (call: P, ok: Extract<RunResult, { status: 200 }>) => unknown): Promise<Response> {
  const err = (status: number, code: string, message: string, extra: Record<string, string> = {}) => withApiCors(json({ error: { message, type: "c0mpute_error", code, ...extra } }, status));
  const user = await currentUser(req, { scope: "inference" });
  if (!user) return withApiCors(unauthorized());
  if (!sameOrigin(req)) return err(403, "forbidden", "cross-site request refused");
  const rl = rateLimit(`models:${user.id}`, Number(env("C0MPUTE_MODELS_RPH")) > 0 ? Number(env("C0MPUTE_MODELS_RPH")) : 3000);
  if (!rl.ok) return withApiCors(json({ error: { message: "rate limit: too many calls this hour", code: "slow_down" } }, 429, { "retry-after": String(rl.retryAfter) }));
  const text = await req.text();
  if (text.length > 1024 * 1024) return err(413, "too_large", "request body is over 1 MiB");
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return err(400, "bad_request", "invalid JSON body");
  }
  const parsed = parse(raw);
  if (!parsed.ok) return err(parsed.status, "bad_request", parsed.error);
  // Cold start: a model no node holds warm is installed first, on the node
  // the network picks. By default the call waits up to 120 s for it;
  // `Prefer: respond-async` or `?wait=false` get a 503 + Retry-After at once.
  const cold = await coldStart(req, parsed.value.model.id);
  if (cold) return cold;
  const call = parsed.value;
  // Task models: the first few runs a day are free, given back when a run fails.
  const owner = `tasks:${ownerOf(user)}`;
  const day = utcDay();
  let free = false;
  if (call.task === "run" && freeTaskRuns() > 0) {
    try {
      free = (await toolStore().takeFree(owner, day)) <= freeTaskRuns();
      if (!free) await toolStore().untakeFree(owner, day);
    } catch (e) {
      console.error("free task runs: could not count", e);
      free = false;
    }
  }
  const out = await runModel(hostingDeps(), billingSubject(user), call, undefined, free);
  if (free && out.status !== 200) await toolStore().untakeFree(owner, day).catch(() => {});
  if (out.status !== 200 || !("result" in out)) {
    const e = (out as { error: { code: string; message: string; top_up_url?: string } }).error;
    return err(out.status, e.code, e.message, e.top_up_url ? { top_up_url: e.top_up_url } : {});
  }
  return withApiCors(json(shape(call, out), 200, { "x-c0mpute-cost-usd": String(out.cost_usd), "x-c0mpute-worker": out.worker, "x-c0mpute-job": out.job_id }));
}

/** The c0mpute block every answer carries. */
export const billingBlock = (ok: Extract<RunResult, { status: 200 }>) => ({ cost_usd: ok.cost_usd, worker: ok.worker, job_id: ok.job_id, balance_usd: ok.balance_usd, tokens: ok.tokens });

export const preflight = () => apiPreflight();

/** How long an inference call waits for a cold model by default. */
export const COLD_WAIT_MS = 120_000;

/** null: go ahead (warm, or status unknown). A Response: the error to send. */
async function coldStart(req: Request, id: string): Promise<Response | null> {
  const summary = await modelSummary();
  if (!summary || summary.nodes === 0) return null;
  let s = await modelStatus(id).catch(() => null);
  if (!s || s.status === "warm") return null;
  if (s.status !== "loading") {
    const started = await startLoad(id);
    if (started.status === "error") {
      return withApiCors(json({ error: { message: started.error, type: "c0mpute_error", code: "no_capacity" } }, 503, { "retry-after": "60" }));
    }
    if (started.status === "warm") return null;
  }
  if (!wantsAsync(req)) {
    s = await waitWarm(() => modelStatus(id), COLD_WAIT_MS, { everyMs: 2000 });
    if (!s || s.status === "warm") return null;
    if (s.status === "error") return withApiCors(json({ error: { message: s.error ?? "the model could not be installed", type: "c0mpute_error", code: "model_error" } }, 503));
  }
  const loading = { ...s, status: s.status === "cold" || s.status === "cached" ? ("loading" as const) : s.status };
  return withApiCors(
    json(
      { error: { message: `${id} is being installed on a c0mpute node; retry shortly, or follow /v1/models/${id}/load/events`, type: "c0mpute_error", code: "model_loading" }, ...loading },
      503,
      { "retry-after": "10", "x-c0mpute-model-status": statusHeader(loading) },
    ),
  );
}
