// Server wiring for Doofbox orders (DIP 0043): SQLite Cloud, the c0mpute.com
// CoinPay checkout (settled by /api/v1/gallery/webhook, the business's one
// webhook), and fleet enrollment tokens so a built box links to its buyer.

import { CoinPay } from "@profullstack/coinpay-onboard";
import { accountStore } from "../accounts/server";
import { cloudSql, env, json, siteUrl } from "../chat/server";
import { coinpayBase } from "../gallery/server";
import { createDoofboxService, DoofboxError, type CheckoutOpener, type DoofboxService } from "./service";
import { createDoofboxStore } from "./store";

const checkout: CheckoutOpener = async (o) => {
  const key = env("COINPAY_API_KEY");
  if (!key) throw new Error("COINPAY_API_KEY is not set");
  const cp = new CoinPay({ token: key, base: coinpayBase() });
  const s = await cp.createCheckoutSession({ ...o, property: "c0mpute.com" });
  return { id: s.id, url: s.url };
};

let _svc: DoofboxService | null = null;
export const doofboxService = () =>
  (_svc ??= createDoofboxService({
    store: createDoofboxStore(cloudSql),
    checkout: env("COINPAY_API_KEY") ? checkout : undefined,
    mintLinkToken: async (userId, orderId) =>
      (await accountStore().createEnrollToken(userId, { name: `doofbox ${orderId}`, ttlMs: 7 * 24 * 3600_000, maxUses: 1, tags: ["doofbox"] })).token,
    siteUrl: siteUrl(),
  }));

/** A DoofboxError (or anything) as the API's error envelope. */
export function doofboxErrorResponse(e: unknown) {
  if (e instanceof DoofboxError) return json({ error: { message: e.message, code: e.code, status: e.status, ...e.extra } }, e.status);
  console.error("doofbox:", e);
  return json({ error: { message: e instanceof Error ? e.message : String(e), code: "internal", status: 500 } }, 500);
}
