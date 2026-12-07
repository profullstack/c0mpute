// Server wiring for the Experts store: SQLite Cloud, CoinPay checkout (the
// c0mpute.com business, same keys as the gallery), the plugin loop limited to
// each expert's allowed MCP servers, the DIP-0036 labeler pass at boot, and
// the one HTTP handler both /v1/chat/completions (model "expert:<slug>") and
// /api/v1/experts/<slug>/ask go through.

import { orderByServed, servedModels } from "@/lib/ai/served";
import { CoinPay } from "@profullstack/coinpay-onboard";
import type { ChatRequest } from "../chat/completions";
import { labelerFromEnv, moderatePush } from "../chat/moderation";
import { hasEnabledPlugins, runPluginChat } from "../chat/plugins";
import { cloudSql, env, infernetFor, json, pluginStore, rateLimit, siteUrl } from "../chat/server";
import { coinpayBase } from "../gallery/server";
import { expertBySlug, experts, moderateCatalog } from "./catalog";
import { completionBody, completionStream, expertComplete, expertHeaders, expertRequest, expertText, ExpertUnavailable, pluginAllowed, stripThinking } from "./chat";
import { expertsConfig } from "./config";
import type { ExpertManifest } from "./manifest";
import { createExpertsService, ExpertsError, type Asker, type CheckoutOpener, type ExpertsService, type GatePass, type PaidBy } from "./service";
import { createExpertsStore } from "./store";
import { billingSubject } from "@/lib/chat/billed-subject";

const checkout: CheckoutOpener = async (o) => {
  const key = env("COINPAY_API_KEY");
  if (!key) throw new Error("COINPAY_API_KEY is not set");
  const cp = new CoinPay({ token: key, base: coinpayBase() });
  const s = await cp.createCheckoutSession({ ...o, property: "c0mpute.com" });
  return { id: s.id, url: s.url };
};

let _service: ExpertsService | null = null;
export const expertsService = () =>
  (_service ??= createExpertsService({
    store: createExpertsStore(cloudSql),
    catalog: () => experts(),
    checkout: env("COINPAY_API_KEY") ? checkout : undefined,
    site: siteUrl(),
  }));

/** An ExpertsError (or anything) as the API's error envelope. */
export function expertsErrorResponse(e: unknown, headers: Record<string, string> = {}) {
  if (e instanceof ExpertsError) return json({ error: { message: e.message, type: "c0mpute_experts", code: e.status, reason: e.code, ...e.extra } }, e.status, headers);
  console.error("experts:", e);
  return json({ error: { message: e instanceof Error ? e.message : String(e), type: "c0mpute_experts", code: 500 } }, 500, headers);
}

type User = Asker & { token_kind?: string };

/**
 * Who Infernet bills for an ask's inference, and which models to try.
 *
 * The ask (free, pack, plan or trial) is the price of an Experts answer, so
 * inference is on the house account named by C0MPUTE_EXPERTS_HOUSE_SUBJECT
 * (or the older C0MPUTE_EXPERTS_PACK_SUBJECT), house model first: that is the
 * model the house GPUs serve, in seconds. Billed to the asker instead, an
 * account with no compute balance is refused the manifest's GPU model (paid
 * only) and waits minutes on a CPU node for the small ones (2026-12-04: both
 * timed out).
 *
 * Free asks are bounded: past freeHouseAsksPerDay across all accounts in a
 * day, a free ask bills the asker and uses the manifest's models, so a signup
 * farm cannot spend the house GPU without limit. With no house subject every
 * ask bills the asker.
 */
async function askRoute(user: User, m: ExpertManifest, paidBy: PaidBy): Promise<{ subject: string | null; models: string[] }> {
  // The manifest's own models (and the house one), in the order worth trying
  // right now: the ones a GPU node serves first, the ones no node serves
  // dropped. Never a model the signed manifest or the house did not name.
  const served = await servedModels().catch(() => null);
  const live = (models: string[]) => orderByServed(models, served, { extra: 0 });
  const own = { subject: billingSubject(user), models: live(m.model.prefer) };
  const house = (env("C0MPUTE_EXPERTS_HOUSE_SUBJECT") || env("C0MPUTE_EXPERTS_PACK_SUBJECT")).trim();
  if (!house) return own;
  const c = expertsConfig();
  if (paidBy === "free" && (await expertsService().freeAsksToday().catch(() => 0)) > c.freeHouseAsksPerDay) return own;
  // The house model keeps its lead when it is served at all (it is the one the house pays for).
  const list = c.houseModel ? [c.houseModel, ...m.model.prefer.filter((x) => x !== c.houseModel)] : m.model.prefer;
  const ordered = live(list);
  return { subject: house, models: c.houseModel && ordered.includes(c.houseModel) ? [c.houseModel, ...ordered.filter((x) => x !== c.houseModel)] : ordered };
}

/**
 * Plugins the person connected AND the expert allows (matched by host).
 * Returns null when there are none, so the caller takes the plain path.
 */
async function pluginRun(user: User, m: ExpertManifest, req: ChatRequest, route: { subject: string | null; models: string[] }, signal?: AbortSignal): Promise<{ text: string; model: string } | null> {
  if (!m.tools.mcp.length || !(await hasEnabledPlugins(user.id))) return null;
  const base = pluginStore();
  const list = (await base.list(user.id)).filter((p) => p.enabled && pluginAllowed(m, p.url));
  if (!list.length) return null;
  const store = { ...base, list: async (u: string) => (await base.list(u)).filter((p) => pluginAllowed(m, p.url)) };
  const r = await runPluginChat({ userId: user.id, upstream: infernetFor(route.subject), req: expertRequest(m, { ...req, stream: false }, route.models[0]), emit: () => {}, store, signal });
  return { text: stripThinking(r.text), model: r.model };
}

/**
 * The model failover for one gate pass. An ask that gets no answer is given
 * back. A free ask the network refuses with 402 (the person's free daily
 * allowance, which chat shares, is used up) is then retried as a pack ask when
 * the account has one, so someone who bought asks is never stuck behind an
 * allowance they cannot use.
 */
async function completeAsk(user: User, m: ExpertManifest, req: ChatRequest, pass: GatePass, signal?: AbortSignal) {
  const back = (p: GatePass) => p.refund().catch((e) => console.warn(`experts: could not return an unanswered ${p.paid_by} ask for ${user.id}:`, e instanceof Error ? e.message : e));
  const run = async (paidBy: PaidBy) => {
    const route = await askRoute(user, m, paidBy);
    return expertComplete(infernetFor(route.subject), m, req, signal, undefined, route.models);
  };
  try {
    return await run(pass.paid_by);
  } catch (e) {
    await back(pass);
    if (signal?.aborted || pass.paid_by !== "free" || !(e instanceof ExpertUnavailable) || e.status !== 402) throw e;
    const paid = await expertsService().takePack(user);
    if (!paid) throw e;
    try {
      return await run("pack");
    } catch (e2) {
      await back(paid);
      throw e2;
    }
  }
}

/**
 * One expert turn for a signed-in user: gate (plan / trial / free ask / pack ask / 402), then the
 * plugin loop or the model failover. JSON or SSE in OpenAI's shape, with
 * x-c0mpute-expert (+ x-c0mpute-disclaimer) headers and x_c0mpute_expert in the body.
 */
export async function expertChatResponse(o: { user: User; slug: string; req: ChatRequest; signal?: AbortSignal }): Promise<Response> {
  const m = expertBySlug(o.slug);
  if (!m) return json({ error: { message: `no expert "${o.slug}": see GET /api/v1/experts`, type: "c0mpute_experts", code: 404 } }, 404);
  const rl = rateLimit(`expert:${o.user.id}`, expertsConfig().asksPerHour);
  if (!rl.ok) return json({ error: { message: "too many expert questions this hour", type: "c0mpute_experts", code: 429 } }, 429, { "retry-after": String(rl.retryAfter) });
  let pass: GatePass;
  try {
    pass = await expertsService().gate(o.user, m);
  } catch (e) {
    return expertsErrorResponse(e, expertHeaders(m));
  }
  const route = await askRoute(o.user, m, pass.paid_by);
  // An ask that got no answer is given back (free ask or pack ask alike).
  const giveBack = () => pass.refund().catch((e) => console.warn(`experts: could not return an unanswered ${pass.paid_by} ask for ${o.user.id}:`, e instanceof Error ? e.message : e));

  try {
    const viaPlugins = await pluginRun(o.user, m, o.req, route, o.signal);
    if (viaPlugins) {
      const headers = { ...expertHeaders(m, viaPlugins.model), "cache-control": "no-store" };
      if (o.req.stream) return new Response(completionStream(m, viaPlugins.text, viaPlugins.model), { headers: { ...headers, "content-type": "text/event-stream", "x-accel-buffering": "no" } });
      return json(completionBody(m, viaPlugins.text, viaPlugins.model), 200, headers);
    }
  } catch (e) {
    if (o.signal?.aborted) {
      await giveBack();
      throw e;
    }
    console.warn(`experts: plugin path failed for ${m.slug}, answering without tools:`, e instanceof Error ? e.message : e);
  }

  let r: Awaited<ReturnType<typeof expertComplete>>;
  try {
    r = await completeAsk(o.user, m, o.req, pass, o.signal);
  } catch (e) {
    if (o.signal?.aborted) throw e;
    const status = e instanceof ExpertUnavailable ? e.status : 503;
    if (e instanceof ExpertUnavailable) console.warn(`experts: ${m.slug} unanswered: ${JSON.stringify(e.attempts)}`);
    return json({ error: { message: e instanceof Error ? e.message : String(e), type: "c0mpute_experts", code: status } }, status, status === 503 ? { "retry-after": "30", ...expertHeaders(m) } : expertHeaders(m));
  }
  const headers = { ...expertHeaders(m, r.model), "cache-control": "no-store" };
  if (o.req.stream) return new Response(completionStream(m, r.text, r.model), { headers: { ...headers, "content-type": "text/event-stream", "x-accel-buffering": "no" } });
  return json({ ...completionBody(m, r.text, r.model), ...(r.usage ? { usage: r.usage } : {}) }, 200, headers);
}

/**
 * The answer as text (MCP ask_expert): the same gate, plugins and failover.
 * Throws ExpertsError for the paywall / CoinPay cases.
 */
export async function expertAnswer(user: User, slug: string, req: ChatRequest, signal?: AbortSignal): Promise<{ text: string; model: string; expert: ExpertManifest }> {
  const m = expertBySlug(slug);
  if (!m) throw new ExpertsError(`no expert "${slug}": call list_experts`, 404, "unknown_expert");
  const rl = rateLimit(`expert:${user.id}`, expertsConfig().asksPerHour);
  if (!rl.ok) throw new ExpertsError("too many expert questions this hour", 429, "rate_limited");
  const pass = await expertsService().gate(user, m);
  const viaPlugins = await pluginRun(user, m, req, await askRoute(user, m, pass.paid_by), signal).catch(() => null);
  if (viaPlugins) return { ...viaPlugins, expert: m };
  const r = await completeAsk(user, m, req, pass, signal);
  return { text: r.text, model: r.model, expert: m };
}

let moderated = false;
/** Once per process, a few minutes after boot: run the catalog past the DIP-0036 labeler. */
export function startExpertsModeration() {
  if (moderated) return;
  moderated = true;
  const t = setTimeout(() => {
    const cfg = labelerFromEnv();
    if (!cfg) return;
    moderateCatalog(async (m) => {
      const v = await moderatePush([{ path: `${m.slug}.manifest.json`, type: "application/json", text: JSON.stringify(m) }], cfg);
      return v.verdict === "refused" ? { verdict: "refused", message: v.message } : { verdict: v.verdict === "ok" ? "ok" : "unchecked" };
    }).catch((e) => console.error("experts: moderation pass failed", e));
  }, 180_000);
  (t as { unref?: () => void }).unref?.();
}
