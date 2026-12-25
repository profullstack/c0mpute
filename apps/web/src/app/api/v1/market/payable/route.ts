import { NextResponse } from "next/server";
import { balanceFor, cloudSql } from "@/lib/chat/server";
import { isHouseSubject, marketStore } from "@/lib/earnings/recorder";
import { housePayCapUsd, ownerLookup } from "@/lib/market/settle";
import { isPeerId, payableFor, type Payable } from "@/lib/market/payable";
import { isHouseBuyer } from "@/lib/market/house-buyers";

export const dynamic = "force-dynamic";

const TTL_MS = 30_000;
const cache = new Map<string, { at: number; value: Payable }>();

/** Spendable USD; throws when Infernet did not answer, so the answer is "unknown", not "broke". */
async function spendable(sub: string): Promise<number> {
  const b = (await balanceFor(sub)) as Record<string, unknown> | null;
  if (!b) throw new Error("balance unavailable");
  const v = Number(b.total_spendable_usd ?? b.spendable_usd ?? 0);
  return Number.isFinite(v) && v > 0 ? v : 0;
}

/**
 * GET /api/v1/market/payable?buyer=<peer id>&worker=<peer id>: whether the
 * buyer of an auction job can be charged for it ({ payable, reason }). Nodes
 * ask before bidding; see lib/market/payable.ts. Says nothing beyond yes/no
 * and why: no account, balance or amount is returned.
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const buyer = url.searchParams.get("buyer");
  const worker = url.searchParams.get("worker");
  if (!isPeerId(buyer) || (worker !== null && !isPeerId(worker))) {
    return NextResponse.json({ error: { message: "buyer (and worker, if given) must be peer ids", code: 400 } }, { status: 400 });
  }
  const key = `${buyer}|${worker ?? ""}`;
  const now = Date.now();
  const hit = cache.get(key);
  if (hit && now - hit.at < TTL_MS) return NextResponse.json(hit.value, { headers: { "cache-control": "public, max-age=30" } });
  const value: Payable = isHouseBuyer(buyer)
    ? { payable: true, reason: "house" }
    : await payableFor(buyer, worker, { ownerOf: ownerLookup(cloudSql), isHouse: isHouseSubject, spendable, houseBudgetLeft: async (userId) => housePayCapUsd() - (await marketStore().spentSince(userId, now - 86_400_000)) });
  if (cache.size > 5_000) cache.clear();
  if (value.reason !== "unknown") cache.set(key, { at: now, value });
  return NextResponse.json(value, { headers: { "cache-control": value.reason === "unknown" ? "no-store" : "public, max-age=30" } });
}
