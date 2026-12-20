// What an account was charged, by kind, as this site saw it.
//
// The money ledger is Infernet's: every charge this site makes goes through
// POST /api/v1/billing/usage-charge there, and Infernet returns only an
// account's latest few ledger rows, without the kind. So each charge that
// Infernet confirms is also noted here (kind, amount, who was paid), which is
// what the earnings page breaks spend down by. It is a copy for reporting:
// nothing is ever charged, refunded or paid from this table.
//
// Not in here: chat and API inference, which Infernet prices and charges
// itself, and anything charged before this table existed.
//
// No "server-only" import: lib/chat/server.ts writes it from the one place
// every usage charge passes through.

import type { Sql } from "../chat/store";
import type { SpendGroup } from "./pnl";

export const SPEND_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS spend_ledger (
     subject   TEXT NOT NULL,
     idem_key  TEXT NOT NULL,
     kind      TEXT NOT NULL,
     provider  TEXT NOT NULL,
     cost_usd  REAL NOT NULL,
     at        INTEGER NOT NULL,
     PRIMARY KEY (subject, idem_key)
   )`,
  `CREATE INDEX IF NOT EXISTS idx_spend_ledger_subject_at ON spend_ledger(subject, at)`,
];

export const USAGE_CHARGE_PATH = "/api/v1/billing/usage-charge";

export interface SpendRow {
  subject: string;
  idem_key: string;
  kind: string;
  provider: string;
  cost_usd: number;
  at: number;
}

/**
 * The row to note for one usage charge, or null when Infernet did not charge
 * (refused, a replay of an earlier charge, or an answer we cannot read).
 * `requestBody` is what was posted; `response` is Infernet's parsed answer.
 */
export function spendFromCharge(subject: string | null | undefined, requestBody: unknown, response: unknown, at = Date.now()): SpendRow | null {
  if (!subject || typeof requestBody !== "string") return null;
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(requestBody) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!body || typeof body !== "object") return null;
  const res = (response && typeof response === "object" ? response : {}) as Record<string, unknown>;
  const data = (res.data && typeof res.data === "object" ? res.data : res) as Record<string, unknown>;
  if (data.charged !== true) return null;
  const idem = typeof body.idem_key === "string" ? body.idem_key : "";
  const kind = typeof body.kind === "string" ? body.kind : "";
  const cost = Number(body.cost_usd);
  if (!idem || idem.length > 300 || !kind || kind.length > 100 || !Number.isFinite(cost) || cost <= 0) return null;
  const provider = typeof body.provider === "string" && body.provider && body.provider.length <= 200 ? body.provider : "house";
  return { subject, idem_key: idem, kind, provider, cost_usd: cost, at };
}

export function createSpendStore(sql: Sql) {
  let ready: Promise<void> | null = null;
  const init = () =>
    (ready ??= (async () => {
      for (const q of SPEND_SCHEMA) await sql.run(q);
    })().catch((e) => {
      ready = null;
      throw e;
    }));
  return {
    init,
    /** Note one confirmed charge. A charge is noted once: its idempotency key is the row id. */
    async record(r: SpendRow): Promise<void> {
      await init();
      await sql.run(`INSERT OR IGNORE INTO spend_ledger (subject, idem_key, kind, provider, cost_usd, at) VALUES (?, ?, ?, ?, ?, ?)`, [r.subject, r.idem_key, r.kind, r.provider, r.cost_usd, r.at]);
    },
    /** Charges to these billing subjects (one account's) since `sinceMs`, by kind and by who was paid. */
    async groups(subjects: string[], sinceMs: number): Promise<SpendGroup[]> {
      await init();
      const subs = subjects.filter(Boolean);
      if (!subs.length) return [];
      const rows = await sql.all(
        `SELECT kind, provider, COUNT(*) AS charges, SUM(cost_usd) AS usd FROM spend_ledger
          WHERE at >= ? AND subject IN (${subs.map(() => "?").join(", ")}) GROUP BY kind, provider`,
        [sinceMs, ...subs],
      );
      return rows.map((r) => ({ kind: String(r.kind), provider: String(r.provider), charges: Number(r.charges) || 0, usd: Number(r.usd) || 0 }));
    },
    /** The first charge on file for anyone: how far back the breakdown by kind goes. */
    async recordedSince(): Promise<number | null> {
      await init();
      const r = (await sql.all(`SELECT MIN(at) AS at FROM spend_ledger`))[0];
      return r?.at == null ? null : Number(r.at);
    },
  };
}
export type SpendStore = ReturnType<typeof createSpendStore>;
