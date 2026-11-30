// The house spend guard: the one gate every automated purchase of upstream
// capacity by the house (riotcoder) goes through, whatever pays for it (the
// CoinPay payout wallet, a provider's prepaid credit, x402).
//
// The model is pay-as-you-go resale (Anthony, 2026-11-30): we never prepay or
// hold capacity. A customer's payment clears first; then, and only then, that
// payment buys the upstream capacity for that customer's order. So a spend is
// allowed only when BOTH hold:
//
//   1. the cleared customer payment for that order covers the cost
//      (cleared_usd >= cost_usd), and
//   2. the house's total over the last 24 hours, this spend included, stays at
//      or under the daily cap: $5 (HOUSE_SPEND_CAP_USD). The cap is a safety
//      ceiling, not a budget. C0MPUTE_HOUSE_SPEND_CAP_USD may lower it, never raise it.
//
// Every decision is logged (a row per allowed spend, a row per refusal, and a
// console line for each). A spend is `reserved` when allowed, then `spent`
// once the upstream start succeeds, or `released` when it fails; a released
// spend no longer counts against the cap, and the caller must refund the
// buyer's balance (withHouseSpend does both, in that order).
//
// The cap check and the insert are one SQL statement, so two purchases racing
// cannot both fit under the cap when only one does.

import { createHash, timingSafeEqual } from "node:crypto";
import type { Row, Sql } from "../chat/store";

/**
 * Does `Authorization: Bearer <key>` carry the house automation key? Off (false)
 * unless the configured key is at least 32 characters; compared in constant time.
 */
export function houseSpendKeyMatches(authorization: string | null | undefined, configured: string | null | undefined): boolean {
  const want = (configured ?? "").trim();
  if (want.length < 32 || !authorization) return false;
  const m = /^Bearer\s+(\S+)$/i.exec(authorization.trim());
  if (!m) return false;
  const h = (s: string) => createHash("sha256").update(s).digest();
  return timingSafeEqual(h(m[1]), h(want));
}

/** The daily ceiling on automated house spend, in USD (Anthony, 2026-11-30: "$5/day"). */
export const HOUSE_SPEND_CAP_USD = 5;
export const WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * Where c0mpute and Infernet customer payments are meant to land so the house
 * can spend them: Infernet's CoinPay business payout wallet (business
 * infernetprotocol.com 8554766e, CoinPay-held key, sent with a payouts:create
 * business key). EVM chains only; it is the same address on Polygon, Base and Ethereum.
 */
export const HOUSE_WALLET = {
  address: "0x387266C0992C365060fb8D697013ED23FCDE3389",
  coinpay_business: "8554766e-408e-41fb-b4ca-a52791f482e3",
  chains: ["USDC_POL", "USDT_POL", "POL", "USDC_BASE", "USDC_ETH", "USDT_ETH", "ETH"],
} as const;

export const HOUSE_SPEND_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS house_spend (
     id           TEXT PRIMARY KEY,
     order_id     TEXT NOT NULL,
     purpose      TEXT NOT NULL,
     cost_usd     REAL NOT NULL,
     cleared_usd  REAL NOT NULL,
     payment_ref  TEXT,
     status       TEXT NOT NULL,
     reason       TEXT,
     created_at   TEXT NOT NULL,
     updated_at   TEXT NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS idx_house_spend_created ON house_spend(created_at)`,
  // One live spend per order: a retry finds the first one instead of spending twice.
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_house_spend_order_live ON house_spend(order_id) WHERE status IN ('reserved','spent')`,
];

export type SpendStatus = "reserved" | "spent" | "released" | "refused";
export type SpendRequest = {
  /** The customer order this spend serves (a rental id, an exec id ...). */
  order_id: string;
  /** What is being bought, e.g. "vast:rtx3090:2h" or "lium:topup". */
  purpose: string;
  /** What the upstream purchase costs, in USD. */
  cost_usd: number;
  /** The customer payment for this order that has already cleared, in USD. */
  cleared_usd: number;
  /** The cleared payment's reference (an Infernet charge idem key, a CoinPay payment id). */
  payment_ref?: string | null;
};
export type SpendDecision =
  | { allowed: true; id: string; order_id: string; cost_usd: number; spent_24h_usd: number; cap_usd: number; remaining_usd: number; replay?: boolean; dry_run?: boolean }
  | { allowed: false; reason: "invalid" | "uncleared" | "daily_cap"; message: string; order_id: string; cost_usd: number; spent_24h_usd: number; cap_usd: number; remaining_usd: number; dry_run?: boolean };

/** The cap: C0MPUTE_HOUSE_SPEND_CAP_USD when it is a number from 0 to $5, otherwise $5. Never above $5. */
export function houseSpendCap(raw?: string | null): number {
  if (raw === undefined || raw === null || raw.trim() === "") return HOUSE_SPEND_CAP_USD;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 && n <= HOUSE_SPEND_CAP_USD ? n : HOUSE_SPEND_CAP_USD;
}

const cents6 = (n: number) => Math.round(n * 1e6) / 1e6;
const ok = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);

/** Why a request is malformed, or null. */
export function invalidSpend(r: Partial<SpendRequest> | null | undefined): string | null {
  if (!r || typeof r !== "object") return "body must be a JSON object";
  if (typeof r.order_id !== "string" || !r.order_id.trim() || r.order_id.length > 200) return "order_id: a non-empty string (at most 200 chars)";
  if (typeof r.purpose !== "string" || !r.purpose.trim() || r.purpose.length > 200) return "purpose: a non-empty string (at most 200 chars)";
  if (!ok(r.cost_usd) || r.cost_usd <= 0) return "cost_usd: a positive number";
  if (!ok(r.cleared_usd) || r.cleared_usd < 0) return "cleared_usd: a number, 0 or more";
  if (r.payment_ref !== undefined && r.payment_ref !== null && (typeof r.payment_ref !== "string" || r.payment_ref.length > 200)) return "payment_ref: a string (at most 200 chars)";
  return null;
}

export type HouseSpendDeps = {
  sql: Sql;
  /** The cap in USD (houseSpendCap(env)); default $5. */
  cap?: () => number;
  now?: () => Date;
  id?: () => string;
  log?: (line: string) => void;
};

export function createHouseSpend(deps: HouseSpendDeps) {
  const { sql } = deps;
  const cap = () => Math.min(deps.cap?.() ?? HOUSE_SPEND_CAP_USD, HOUSE_SPEND_CAP_USD);
  const now = deps.now ?? (() => new Date());
  const newId = deps.id ?? (() => crypto.randomUUID());
  const log = deps.log ?? ((l: string) => console.log(l));
  let ready: Promise<void> | null = null;
  const init = () =>
    (ready ??= (async () => {
      for (const q of HOUSE_SPEND_SCHEMA) await sql.run(q);
    })().catch((e) => {
      ready = null;
      throw e;
    }));

  const since = () => new Date(now().getTime() - WINDOW_MS).toISOString();
  const LIVE = `status IN ('reserved','spent')`;

  async function spent24h(): Promise<number> {
    await init();
    const r = (await sql.all(`SELECT COALESCE(SUM(cost_usd), 0) AS s FROM house_spend WHERE ${LIVE} AND created_at >= ?`, [since()]))[0];
    return cents6(Number(r?.s ?? 0));
  }

  const numbers = (spent: number) => {
    const c = cap();
    return { spent_24h_usd: spent, cap_usd: c, remaining_usd: cents6(Math.max(0, c - spent)) };
  };

  function emit(d: SpendDecision, purpose: string) {
    const head = d.allowed ? (d.replay ? "replay" : d.dry_run ? "dry-run allowed" : "allowed") : `${d.dry_run ? "dry-run " : ""}refused ${d.reason}`;
    log(
      `house-spend ${head}: order=${d.order_id} purpose=${purpose} cost=$${d.cost_usd.toFixed(2)} 24h=$${d.spent_24h_usd.toFixed(2)}/$${d.cap_usd.toFixed(2)}`,
    );
  }

  async function record(r: SpendRequest, status: SpendStatus, reason: string | null) {
    const t = now().toISOString();
    await sql.run(
      `INSERT INTO house_spend (id, order_id, purpose, cost_usd, cleared_usd, payment_ref, status, reason, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
      [newId(), r.order_id, r.purpose, r.cost_usd, r.cleared_usd, r.payment_ref ?? null, status, reason, t, t],
    );
  }

  /**
   * May the house spend `cost_usd` on this order now? Allowed spends are
   * reserved (they count against the cap at once); refusals are recorded too.
   * With dry_run nothing is written: it only says what would happen.
   */
  async function authorize(r: SpendRequest, opts: { dry_run?: boolean } = {}): Promise<SpendDecision> {
    await init();
    const dry = opts.dry_run === true;
    const bad = invalidSpend(r);
    const cost = ok(r?.cost_usd) ? cents6(r.cost_usd) : 0;
    const base = { order_id: String(r?.order_id ?? ""), cost_usd: cost, ...(dry ? { dry_run: true } : {}) };
    if (bad) {
      const d: SpendDecision = { allowed: false, reason: "invalid", message: bad, ...base, ...numbers(await spent24h()) };
      emit(d, String(r?.purpose ?? ""));
      return d;
    }
    const req = { ...r, cost_usd: cost, cleared_usd: cents6(r.cleared_usd) };

    // The same order already holds a live spend: hand that back, spend nothing new.
    const live = (await sql.all(`SELECT id, cost_usd FROM house_spend WHERE order_id = ? AND ${LIVE}`, [req.order_id]))[0];
    if (live) {
      const d: SpendDecision = { allowed: true, id: String(live.id), replay: true, ...base, cost_usd: Number(live.cost_usd), ...numbers(await spent24h()) };
      emit(d, req.purpose);
      return d;
    }

    const refuse = async (reason: "uncleared" | "daily_cap", message: string) => {
      if (!dry) await record(req, "refused", reason);
      const d: SpendDecision = { allowed: false, reason, message, ...base, ...numbers(await spent24h()) };
      emit(d, req.purpose);
      return d;
    };

    if (req.cleared_usd < req.cost_usd) {
      return refuse("uncleared", `the cleared customer payment for this order ($${req.cleared_usd.toFixed(2)}) does not cover the cost ($${req.cost_usd.toFixed(2)})`);
    }

    const c = cap();
    if (dry) {
      const spent = await spent24h();
      if (spent + req.cost_usd > c + 1e-9) {
        return refuse("daily_cap", `$${spent.toFixed(2)} spent in the last 24h + $${req.cost_usd.toFixed(2)} would pass the $${c.toFixed(2)}/day cap`);
      }
      const d: SpendDecision = { allowed: true, id: "", ...base, ...numbers(spent) };
      emit(d, req.purpose);
      return d;
    }

    // Check the cap and reserve in one statement, so racing spends cannot both fit.
    const id = newId();
    const t = now().toISOString();
    try {
      await sql.run(
        `INSERT INTO house_spend (id, order_id, purpose, cost_usd, cleared_usd, payment_ref, status, reason, created_at, updated_at)
         SELECT ?,?,?,?,?,?,'reserved',NULL,?,?
         WHERE (SELECT COALESCE(SUM(cost_usd), 0) FROM house_spend WHERE ${LIVE} AND created_at >= ?) + ? <= ?`,
        [id, req.order_id, req.purpose, req.cost_usd, req.cleared_usd, req.payment_ref ?? null, t, t, since(), req.cost_usd, c + 1e-9],
      );
    } catch (e) {
      // The unique live index: another call reserved this order first.
      const again = (await sql.all(`SELECT id, cost_usd FROM house_spend WHERE order_id = ? AND ${LIVE}`, [req.order_id]))[0];
      if (!again) throw e;
      const d: SpendDecision = { allowed: true, id: String(again.id), replay: true, ...base, cost_usd: Number(again.cost_usd), ...numbers(await spent24h()) };
      emit(d, req.purpose);
      return d;
    }
    const mine = (await sql.all(`SELECT id FROM house_spend WHERE id = ?`, [id]))[0];
    if (!mine) {
      const spent = await spent24h();
      return refuse("daily_cap", `$${spent.toFixed(2)} spent in the last 24h + $${req.cost_usd.toFixed(2)} would pass the $${c.toFixed(2)}/day cap`);
    }
    const d: SpendDecision = { allowed: true, id, ...base, ...numbers(await spent24h()) };
    emit(d, req.purpose);
    return d;
  }

  async function mark(id: string, from: SpendStatus, to: SpendStatus, reason: string | null): Promise<boolean> {
    await init();
    const before = (await sql.all(`SELECT order_id, purpose, cost_usd FROM house_spend WHERE id = ? AND status = ?`, [id, from]))[0];
    if (!before) return false;
    await sql.run(`UPDATE house_spend SET status = ?, reason = COALESCE(?, reason), updated_at = ? WHERE id = ? AND status = ?`, [to, reason, now().toISOString(), id, from]);
    log(`house-spend ${to}: order=${before.order_id} purpose=${before.purpose} cost=$${Number(before.cost_usd).toFixed(2)}${reason ? ` (${reason})` : ""}`);
    return true;
  }

  return {
    authorize,
    /** The upstream start succeeded: the reservation is now money out. */
    settle: (id: string) => mark(id, "reserved", "spent", null),
    /** The upstream start failed: free the reservation (the buyer must be refunded). */
    release: (id: string, reason: string) => mark(id, "reserved", "released", reason.slice(0, 200)),
    spent24h,
    /** The cap, what the last 24h used, and the recent log. */
    async status(limit = 50) {
      const spent = await spent24h();
      const rows = await sql.all(`SELECT * FROM house_spend ORDER BY created_at DESC LIMIT ?`, [Math.max(1, Math.min(500, limit))]);
      return { ...numbers(spent), window_hours: 24, wallet: HOUSE_WALLET, recent: rows as Row[] };
    },
  };
}

export type HouseSpend = ReturnType<typeof createHouseSpend>;

/**
 * The one way to buy upstream capacity for a customer order: reserve against
 * the cap and the cleared payment, buy, then settle; if the purchase fails,
 * release the reservation and refund the buyer. Refused spends never call buy.
 */
export async function withHouseSpend<T>(
  guard: HouseSpend,
  req: SpendRequest,
  buy: () => Promise<T>,
  refund: (reason: string) => Promise<void>,
): Promise<{ ok: true; value: T; decision: SpendDecision } | { ok: false; decision: SpendDecision; error?: string }> {
  const decision = await guard.authorize(req);
  if (!decision.allowed) return { ok: false, decision };
  if (decision.replay) return { ok: false, decision, error: "this order already has a live spend; not buying twice" };
  try {
    const value = await buy();
    await guard.settle(decision.id);
    return { ok: true, value, decision };
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    await guard.release(decision.id, `upstream start failed: ${error}`);
    await refund(error);
    return { ok: false, decision, error };
  }
}
