import "server-only";
import { apiPreflight, withApiCors } from "../chat/api-cors";
import { currentUser, env, json, rateLimit, sameOrigin, siteUrl, unauthorized } from "../chat/server";
import { marketStore } from "../earnings/recorder";
import { hostingDeps } from "../models/hosting";
import { utcDay } from "../tools/billing";
import { FREE_CALLS_PER_DAY } from "../tools/catalog";
import { ownerOf, toolStore } from "../tools/server";
import { FETCH_PRICE_USD, FETCH_WORKLOAD, fetchPages, parseFetch } from "./service";

/**
 * POST /v1/fetch (also /api/v1/fetch) { url | urls, headers?, timeout_ms? }:
 * public pages through the network's nodes. The first FREE_CALLS_PER_DAY calls
 * a day are free, shared with the tools; then FETCH_PRICE_USD a page the site
 * answered. A page that could not be fetched costs nothing.
 */
export async function handleFetch(req: Request): Promise<Response> {
  const err = (status: number, code: string, message: string, headers: Record<string, string> = {}) =>
    withApiCors(json({ error: { message, type: "c0mpute_error", code, ...(status === 402 ? { top_up_url: `${siteUrl()}/checkout?option=5&source=web-fetch` } : {}) } }, status, headers));
  const user = await currentUser(req, { scope: "inference" });
  if (!user) return withApiCors(unauthorized());
  if (!sameOrigin(req)) return err(403, "forbidden", "cross-site request refused");
  const rl = rateLimit(`fetch:${user.id}`, Number(env("C0MPUTE_FETCH_RPH")) > 0 ? Number(env("C0MPUTE_FETCH_RPH")) : 20_000);
  if (!rl.ok) return err(429, "slow_down", "too many fetches this hour; write to us for more", { "retry-after": String(rl.retryAfter) });
  const parsed = parseFetch(await req.json().catch(() => null));
  if (typeof parsed === "string") return err(400, "bad_request", parsed);

  const base = hostingDeps();
  const owner = ownerOf(user);
  const day = utcDay();
  const subject = user.coinpay_sub ?? null;
  const used = await toolStore().freeUsed(owner, day).catch(() => FREE_CALLS_PER_DAY);
  const toPay = Math.max(0, parsed.urls.length - Math.max(0, FREE_CALLS_PER_DAY - used)) * FETCH_PRICE_USD;
  if (toPay > 0) {
    if (!subject) return err(402, "payment_required", `today's ${FREE_CALLS_PER_DAY} free calls are used; connect CoinPay and add credit to keep going`);
    const bal = await base.balance(subject).catch(() => null);
    if (bal === null || bal < toPay) return err(402, "insufficient_balance", `this call can cost $${toPay.toFixed(3)} and your balance does not cover it`);
  }
  const out = await fetchPages(
    {
      submit: base.submit,
      charge: base.charge,
      takeFree: async () => {
        if ((await toolStore().takeFree(owner, day)) <= FREE_CALLS_PER_DAY) return true;
        await toolStore().untakeFree(owner, day);
        return false;
      },
      returnFree: () => toolStore().untakeFree(owner, day),
      recordPaid: (j) => marketStore().recordPaid({ job_id: j.job_id, type: FETCH_WORKLOAD, node: j.worker.slice(-8), peer: j.worker, buyer_peer: "", cost_usd: j.cost_usd, at: Date.now() }, user.id),
    },
    subject,
    parsed,
  );
  return withApiCors(json(out, 200, { "x-c0mpute-cost-usd": String(out.cost_usd) }));
}

export const fetchPreflight = () => apiPreflight();
