// Doofbox orders (DIP 0043) in the site's SQLite Cloud database, against the
// two-method Sql interface (tests run it on bun:sqlite).

import type { Row, Sql } from "../chat/store";
import type { Quote } from "./catalog";

export const DOOFBOX_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS doofbox_orders (
     id                  TEXT PRIMARY KEY,
     user_id             TEXT NOT NULL,
     coinpay_sub         TEXT NOT NULL,
     status              TEXT NOT NULL,
     delivery            TEXT NOT NULL,
     quote               TEXT NOT NULL,
     price_usd           REAL NOT NULL,
     cost_usd            REAL NOT NULL,
     contact_email       TEXT NOT NULL,
     ship_to             TEXT,
     notes               TEXT,
     checkout_session_id TEXT,
     paid_usd            REAL NOT NULL DEFAULT 0,
     paid_at             TEXT,
     node_id             TEXT,
     tracking            TEXT,
     admin_note          TEXT,
     history             TEXT NOT NULL DEFAULT '[]',
     created_at          TEXT NOT NULL,
     updated_at          TEXT NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS idx_doofbox_user ON doofbox_orders(user_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_doofbox_status ON doofbox_orders(status, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_doofbox_checkout ON doofbox_orders(checkout_session_id)`,
];

/**
 * awaiting_payment: quoted, CoinPay checkout open. paid: money in, parts not bought yet.
 * sourcing: buying the refurbished parts. building: assembly + burn-in.
 * deployed: running as a c0mpute node linked to the owner (hosted by us).
 * shipped: on its way to the owner, node pre-linked. cancelled / refunded: over.
 */
export const ORDER_STATUSES = ["awaiting_payment", "paid", "sourcing", "building", "deployed", "shipped", "cancelled", "refunded"] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];
export type Delivery = "hosted" | "ship";

export type HistoryEntry = { at: string; status: OrderStatus; note: string | null };

export type Order = {
  id: string;
  user_id: string;
  coinpay_sub: string;
  status: OrderStatus;
  delivery: Delivery;
  quote: Quote;
  price_usd: number;
  cost_usd: number;
  contact_email: string;
  ship_to: string | null;
  notes: string | null;
  checkout_session_id: string | null;
  paid_usd: number;
  paid_at: string | null;
  node_id: string | null;
  tracking: string | null;
  admin_note: string | null;
  history: HistoryEntry[];
  created_at: string;
  updated_at: string;
};

const s = (v: unknown) => (v === null || v === undefined ? null : String(v));
const j = <T>(v: unknown, d: T): T => {
  try {
    return v === null || v === undefined ? d : (JSON.parse(String(v)) as T);
  } catch {
    return d;
  }
};

const toOrder = (r: Row): Order => ({
  id: String(r.id),
  user_id: String(r.user_id),
  coinpay_sub: String(r.coinpay_sub),
  status: String(r.status) as OrderStatus,
  delivery: String(r.delivery) as Delivery,
  quote: j<Quote>(r.quote, null as unknown as Quote),
  price_usd: Number(r.price_usd),
  cost_usd: Number(r.cost_usd),
  contact_email: String(r.contact_email),
  ship_to: s(r.ship_to),
  notes: s(r.notes),
  checkout_session_id: s(r.checkout_session_id),
  paid_usd: Number(r.paid_usd ?? 0),
  paid_at: s(r.paid_at),
  node_id: s(r.node_id),
  tracking: s(r.tracking),
  admin_note: s(r.admin_note),
  history: j<HistoryEntry[]>(r.history, []),
  created_at: String(r.created_at),
  updated_at: String(r.updated_at),
});

const COLS = [
  "user_id",
  "coinpay_sub",
  "status",
  "delivery",
  "quote",
  "price_usd",
  "cost_usd",
  "contact_email",
  "ship_to",
  "notes",
  "checkout_session_id",
  "paid_usd",
  "paid_at",
  "node_id",
  "tracking",
  "admin_note",
  "history",
  "created_at",
  "updated_at",
] as const;
type Col = (typeof COLS)[number];

const enc = (k: string, v: unknown) => (k === "quote" || k === "history" ? JSON.stringify(v ?? (k === "history" ? [] : null)) : (v ?? null));

export function createDoofboxStore(sql: Sql) {
  let ready: Promise<void> | null = null;
  const ensure = () =>
    (ready ??= (async () => {
      for (const q of DOOFBOX_SCHEMA) await sql.run(q);
    })().catch((e) => {
      ready = null;
      throw e;
    }));

  const one = async (q: string, p: unknown[]) => {
    await ensure();
    const r = await sql.all(q, p);
    return r[0] ? toOrder(r[0]) : null;
  };

  return {
    ensure,
    async insert(o: Order): Promise<Order> {
      await ensure();
      await sql.run(`INSERT INTO doofbox_orders (id, ${COLS.join(", ")}) VALUES (?, ${COLS.map(() => "?").join(", ")})`, [o.id, ...COLS.map((c) => enc(c, o[c]))]);
      return (await this.get(o.id))!;
    },
    get: (id: string) => one(`SELECT * FROM doofbox_orders WHERE id = ?`, [id]),
    byCheckoutSession: (sid: string) => one(`SELECT * FROM doofbox_orders WHERE checkout_session_id = ?`, [sid]),
    async forUser(userId: string, limit = 50): Promise<Order[]> {
      await ensure();
      return (await sql.all(`SELECT * FROM doofbox_orders WHERE user_id = ? ORDER BY created_at DESC LIMIT ?`, [userId, limit])).map(toOrder);
    },
    async all(o: { status?: OrderStatus; limit?: number } = {}): Promise<Order[]> {
      await ensure();
      const lim = Math.min(Math.max(o.limit ?? 100, 1), 500);
      const rows = o.status
        ? await sql.all(`SELECT * FROM doofbox_orders WHERE status = ? ORDER BY created_at DESC LIMIT ?`, [o.status, lim])
        : await sql.all(`SELECT * FROM doofbox_orders ORDER BY created_at DESC LIMIT ?`, [lim]);
      return rows.map(toOrder);
    },
    async update(id: string, patch: Partial<Pick<Order, Col>>): Promise<Order | null> {
      await ensure();
      const keys = Object.keys(patch).filter((k) => (COLS as readonly string[]).includes(k)) as Col[];
      if (!keys.length) return this.get(id);
      await sql.run(`UPDATE doofbox_orders SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`, [...keys.map((k) => enc(k, patch[k])), id]);
      return this.get(id);
    },
  };
}

export type DoofboxStore = ReturnType<typeof createDoofboxStore>;
