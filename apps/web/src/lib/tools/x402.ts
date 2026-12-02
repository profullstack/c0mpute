// Pay-per-call for agents with no c0mpute account: POST /v1/tools/execute
// with no Authorization answers 402 with an x402 offer for that one call
// (USDC, settled by CoinPay); the agent retries with the proof in
// X-PAYMENT (or PAYMENT-SIGNATURE) and gets the result. Instant tools only:
// linked accounts belong to an account. Uses @profullstack/x402-gateway's
// offer and CoinPay verify/settle; no other payment processor.

import { buildOffer, decodePayment, expectedFor, paymentRequiredHeader, paymentResponseHeader, verifyAndSettle } from "@profullstack/x402-gateway";
import type { ToolSpec } from "./catalog";

type Env = (name: string) => string;

export type X402Config = { apiKey: string; payTo: string; baseUrl: string };

/** Configured when CoinPay's x402 key and a USDC payee exist (TOOLS_X402_PAY_TO, else CRAWL_PAY_TO). */
export function x402Config(env: Env): X402Config | null {
  const apiKey = env("COINPAY_X402_KEY");
  const payTo = env("TOOLS_X402_PAY_TO") || env("CRAWL_PAY_TO");
  if (!apiKey || !payTo) return null;
  return { apiKey, payTo, baseUrl: (env("COINPAY_URL") || "https://coinpayportal.com").replace(/\/$/, "") };
}

export const paymentHeader = (req: Request) => req.headers.get("x-payment") || req.headers.get("payment-signature");

export function offerFor(t: ToolSpec, cfg: X402Config, site: string) {
  return buildOffer({ payTo: cfg.payTo, priceCents: t.price_usd * 100, resource: `${site}/v1/tools/execute#${t.name}`, description: `One ${t.name} call on c0mpute`, maxTimeoutSeconds: 300 });
}

/** The 402 answer: JSON offer + the PAYMENT-REQUIRED header. */
export function paymentRequired(t: ToolSpec, cfg: X402Config, site: string, error?: string): Response {
  const offer = offerFor(t, cfg, site);
  return new Response(JSON.stringify({ ...offer, error: error ?? `payment required: $${t.price_usd} per ${t.name} call (x402, USDC); or sign in and use your c0mpute balance` }), {
    status: 402,
    headers: { "content-type": "application/json", "cache-control": "no-store", "payment-required": paymentRequiredHeader(offer, { url: `${site}/v1/tools/execute`, description: `One ${t.name} call` }) },
  });
}

/** Verify and settle the proof for this tool's price. */
export async function settle(req: Request, t: ToolSpec, cfg: X402Config, site: string, f?: typeof fetch): Promise<{ ok: true; payer: string | null; header: string } | { ok: false; reason: string }> {
  const payment = decodePayment(paymentHeader(req));
  if (!payment) return { ok: false, reason: "unreadable X-PAYMENT header" };
  const expected = expectedFor(payment, offerFor(t, cfg, site));
  if (!expected) return { ok: false, reason: "the payment does not match this offer (network, asset or amount)" };
  const r = await verifyAndSettle(payment, expected, { apiKey: cfg.apiKey, baseUrl: cfg.baseUrl, fetch: f, metadata: { property: new URL(site).host, resource: `/v1/tools/execute#${t.name}` } });
  if (!r.ok) return { ok: false, reason: r.reason };
  return { ok: true, payer: r.payer, header: paymentResponseHeader({ transaction: r.txHash, network: r.network, payer: r.payer }) };
}
