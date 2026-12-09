// Server wiring for the SIE API (lib/sie/api.ts): the jobs bridge that runs
// sie.* jobs on the network (`c0mpute jobs serve`, C0MPUTE_SIE_JOBS_URL +
// C0MPUTE_SIE_JOBS_TOKEN), the person's balance and the Infernet usage
// charge, plus the HTTP plumbing the three routes share.
import { apiPreflight, withApiCors } from "@/lib/chat/api-cors";
import { billingSubject } from "@/lib/chat/billed-subject";
import { balanceFor, currentUser, env, infernet, json, rateLimit, sameOrigin, siteUrl, unauthorized } from "@/lib/chat/server";
import { modelById, ratesFrom, runSie, type BridgeAnswer, type Call, type SieDeps, type SieResult } from "./api";
import { statusHeader, statusOf, waitWarm, wantsAsync, type BridgeView, type ModelStatus } from "./status";

const jobsUrl = () => (env("C0MPUTE_SIE_JOBS_URL") || "http://c0mpute-jobs-web:8788").replace(/\/$/, "");

/** GET a path on the jobs bridge (its SIE model board). */
async function bridgeGet(path: string): Promise<unknown> {
  const token = env("C0MPUTE_SIE_JOBS_TOKEN");
  if (!token) throw new Error("the SIE jobs bridge is not configured");
  const r = await fetch(`${jobsUrl()}${path}`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000), cache: "no-store" });
  if (!r.ok) throw new Error(`bridge answered ${r.status}`);
  return r.json();
}

/** One model's status across the SIE nodes, or null when the bridge does not know. */
export async function modelStatus(id: string): Promise<ModelStatus | null> {
  if (!modelById(id)) return null;
  return statusOf((await bridgeGet(`/v1/sie/models/${id}`)) as BridgeView);
}

/** Every SIE model's status (id -> view) and how many SIE nodes report; null when unavailable. */
export async function modelSummary(): Promise<{ nodes: number; models: Record<string, BridgeView> } | null> {
  try {
    return (await bridgeGet("/v1/sie/models")) as { nodes: number; models: Record<string, BridgeView> };
  } catch {
    return null;
  }
}

/** Start a `sie.load` job (not awaited: it answers when the model is warm, up to ~14 min). */
export function startLoad(id: string, node: string | null): Promise<BridgeAnswer> {
  const p = sieDeps().submit("sie.load", { v: 1, model: id, ...(node ? { node } : {}) }, 840_000);
  p.catch(() => {});
  return p;
}

export const sieDeps = (): SieDeps => ({
  submit: async (workload, spec, timeoutMs): Promise<BridgeAnswer> => {
    const token = env("C0MPUTE_SIE_JOBS_TOKEN");
    if (!token) throw new Error("the SIE jobs bridge is not configured");
    const r = await fetch(`${jobsUrl()}/v1/jobs`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ workload, spec, timeout_ms: timeoutMs }),
      signal: AbortSignal.timeout(timeoutMs + 15_000),
    });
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

type Shape<P> = { ok: true; value: P } | { ok: false; status: number; error: string };

/**
 * One SIE route: auth (API key, session or an OAuth key with "inference"),
 * rate limit, parse, run + bill, shape. `shape` turns a 200 into the body.
 */
export async function handleSie<P extends Call>(req: Request, parse: (body: unknown) => Shape<P>, shape: (call: P, ok: Extract<SieResult, { status: 200 }>) => unknown): Promise<Response> {
  const err = (status: number, code: string, message: string, extra: Record<string, string> = {}) =>
    withApiCors(json({ error: { message, type: "c0mpute_error", code, ...extra } }, status));
  const user = await currentUser(req, { scope: "inference" });
  if (!user) return withApiCors(unauthorized());
  if (!sameOrigin(req)) return err(403, "forbidden", "cross-site request refused");
  const rl = rateLimit(`sie:${user.id}`, Number(env("C0MPUTE_SIE_RPH")) > 0 ? Number(env("C0MPUTE_SIE_RPH")) : 3000);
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
  // Cold start: a model no node holds warm is loaded first. By default the
  // call waits up to 120 s for it; `Prefer: respond-async` or `?wait=false`
  // get a 503 + Retry-After at once. Without a status board (no SIE node
  // reports one), the call just runs: the node loads the model itself.
  const cold = await coldStart(req, parsed.value.model.id);
  if (cold) return cold;
  const out = await runSie(sieDeps(), billingSubject(user), parsed.value);
  if (out.status !== 200 || !("response" in out)) {
    const e = (out as { error: { code: string; message: string; top_up_url?: string } }).error;
    return err(out.status, e.code, e.message, e.top_up_url ? { top_up_url: e.top_up_url } : {});
  }
  return withApiCors(
    json(shape(parsed.value, out), 200, {
      "x-c0mpute-cost-usd": String(out.cost_usd),
      "x-c0mpute-worker": out.worker,
      "x-c0mpute-job": out.job_id,
    }),
  );
}

/** The c0mpute block every SIE answer carries. */
export const billingBlock = (ok: Extract<SieResult, { status: 200 }>) => ({ cost_usd: ok.cost_usd, worker: ok.worker, job_id: ok.job_id, balance_usd: ok.balance_usd, usage: ok.usage });

export const preflight = () => apiPreflight();

/** Seconds an inference call waits for a cold model by default. */
export const COLD_WAIT_MS = 120_000;

/** null: go ahead (warm, or status unknown). A Response: the 503 to send. */
async function coldStart(req: Request, id: string): Promise<Response | null> {
  const summary = await modelSummary();
  if (!summary || summary.nodes === 0) return null;
  let s = await modelStatus(id).catch(() => null);
  if (!s || s.status === "warm") return null;
  if (s.status !== "loading") startLoad(id, null);
  if (!wantsAsync(req)) {
    s = await waitWarm(() => modelStatus(id), COLD_WAIT_MS, { everyMs: 2000 });
    if (!s || s.status === "warm") return null;
  }
  const loading = { ...s, status: s.status === "cold" || s.status === "cached" ? ("loading" as const) : s.status };
  return withApiCors(
    json(
      { error: { message: `${id} is loading on a c0mpute node; retry shortly, or follow /v1/models/${id}/load/events`, type: "c0mpute_error", code: "model_loading" }, ...loading },
      503,
      { "retry-after": "10", "x-c0mpute-model-status": statusHeader(loading) },
    ),
  );
}
