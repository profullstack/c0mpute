// Billing for c0mpute tools: each successful call is one Infernet
// usage-charge (kind "tools.call", provider "house") on the caller's compute
// balance, idempotent on the call id. The first FREE_CALLS_PER_DAY successful
// calls per account per UTC day are free (the same free-tier convention as
// dbml). A call that fails is never charged and gives its free call back.
// An unauthenticated agent can instead pay one call with x402 (x402.ts).

import { FREE_CALLS_PER_DAY } from "./catalog";

export const KIND = "tools.call";

export type ChargeResult = { charged: true; balance_usd: number | null } | { charged: false; reason: string; balance_usd: number | null } | { error: string };
export type Charger = (subject: string, body: { idem_key: string; kind: string; cost_usd: number; provider: string; meta: Record<string, unknown> }) => Promise<ChargeResult>;
export type BalanceReader = (subject: string) => Promise<number | null>;

export type FreeCounter = {
  takeFree(owner: string, day: string): Promise<number>;
  untakeFree(owner: string, day: string): Promise<void>;
  freeUsed(owner: string, day: string): Promise<number>;
};

export const utcDay = (t = Date.now()) => new Date(t).toISOString().slice(0, 10);

export type Plan =
  | { kind: "free"; day: string; free_left: number }
  | { kind: "paid"; balance_usd: number | null }
  | { kind: "x402" }
  | { kind: "refused"; status: 402; reason: string; balance_usd: number | null };

/**
 * Decide how a call will be paid before it runs: a free call (counted now,
 * given back if the call fails), the balance (checked to cover the price), or
 * refused with 402. `subject` is the CoinPay sub billing goes to (null for an
 * account without CoinPay: free calls only).
 */
export async function planPayment(o: { owner: string; subject: string | null; price: number; free: FreeCounter; balance: BalanceReader; now?: number; freePerDay?: number }): Promise<Plan> {
  const day = utcDay(o.now);
  const per = o.freePerDay ?? FREE_CALLS_PER_DAY;
  if (per > 0) {
    const n = await o.free.takeFree(o.owner, day);
    if (n <= per) return { kind: "free", day, free_left: per - n };
    await o.free.untakeFree(o.owner, day);
  }
  if (!o.subject) return { kind: "refused", status: 402, reason: `the ${per} free tool calls for today are used; connect CoinPay at https://c0mpute.com/account and add credit to keep going`, balance_usd: null };
  const bal = await o.balance(o.subject).catch(() => null);
  if (bal !== null && bal < o.price) return { kind: "refused", status: 402, reason: `insufficient balance ($${bal.toFixed(4)}) for a $${o.price} tool call; add credit at https://c0mpute.com/checkout`, balance_usd: bal };
  return { kind: "paid", balance_usd: bal };
}

/** Charge a paid call after it succeeded. Never throws. */
export async function chargeCall(charge: Charger, o: { subject: string; callId: string; tool: string; price: number; owner: string }): Promise<{ charged: boolean; note?: string; balance_usd: number | null }> {
  try {
    const r = await charge(o.subject, { idem_key: `tools:${o.callId}`, kind: KIND, cost_usd: o.price, provider: "house", meta: { tool: o.tool, call: o.callId } });
    if ("error" in r) return { charged: false, note: `billing error: ${r.error}`, balance_usd: null };
    if (r.charged) return { charged: true, balance_usd: r.balance_usd };
    return { charged: false, note: r.reason, balance_usd: r.balance_usd };
  } catch (e) {
    return { charged: false, note: e instanceof Error ? e.message : String(e), balance_usd: null };
  }
}
