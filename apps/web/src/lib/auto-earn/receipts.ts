// The Auto Earn earnings ledger: one row per receipt a market gave us for
// capacity bought or sold, in integer micro-USD.
//
// Rules the store enforces:
//   * A receipt's id is the caller's stable key (market:external_account:
//     receipt_ref). Delivering it again writes nothing.
//   * Amounts are never edited. A change is a NEW row of kind "correction"
//     that names the receipt it corrects and carries signed compensating
//     amounts, so the sum of all rows is the corrected total.
//   * Status only moves forward: estimate -> accrued -> held -> claimable ->
//     confirmed -> paid, or to "reversed".
//   * c0mpute's fee is recorded once, on the receipt, and can never be more
//     than the one market fee (AUTO_EARN_FEE_BPS) of the gross.
//   * gross - external commission - c0mpute fee - cost = operator net, always.
//   * Money the market paid straight to the operator (payee operator_direct)
//     never creates a payable here.
//   * Only confirmed and paid rows are realized. Estimates, and balances a
//     market still holds, are reported apart and never added to realized.

import type { Row, Sql } from "../chat/store";
import { AUTO_EARN_FEE_BPS, isMicros, isSignedMicros } from "./money";
import { DIRECTIONS, parseRoute, VENUES, type Direction } from "./routes";

export const RECEIPT_STATUSES = ["estimate", "accrued", "held", "claimable", "confirmed", "reversed", "paid"] as const;
export type ReceiptStatus = (typeof RECEIPT_STATUSES)[number];
/** The forward order; "reversed" is reachable from any of them and is final. */
const FORWARD: readonly ReceiptStatus[] = ["estimate", "accrued", "held", "claimable", "confirmed", "paid"];
export type ReceiptKind = "receipt" | "correction";
export type Payee = "operator_direct" | "pooled";

export const AUTO_EARN_RECEIPTS_SCHEMA = [
  // Primary key (account, id): the id is the caller's, and one account must
  // not be able to make another account's receipt a "duplicate".
  `CREATE TABLE IF NOT EXISTS ae_receipts (
     account                    TEXT NOT NULL,
     id                         TEXT NOT NULL,
     node                       TEXT NOT NULL,
     resource                   TEXT NOT NULL DEFAULT '',
     market                     TEXT NOT NULL,
     route                      TEXT NOT NULL,
     direction                  TEXT NOT NULL,
     external_account           TEXT NOT NULL DEFAULT '',
     offer_ref                  TEXT NOT NULL DEFAULT '',
     contract_ref               TEXT NOT NULL DEFAULT '',
     kind                       TEXT NOT NULL,
     corrects                   TEXT,
     asset                      TEXT NOT NULL DEFAULT 'USD',
     amount_raw                 TEXT NOT NULL DEFAULT '',
     gross_micros               INTEGER NOT NULL,
     external_commission_micros INTEGER NOT NULL,
     c0mpute_fee_micros         INTEGER NOT NULL,
     cost_micros                INTEGER NOT NULL,
     operator_net_micros        INTEGER NOT NULL,
     fx_rate                    TEXT,
     converted_at               INTEGER,
     status                     TEXT NOT NULL,
     payout_ref                 TEXT,
     payee                      TEXT NOT NULL,
     created_at                 INTEGER NOT NULL,
     updated_at                 INTEGER NOT NULL,
     PRIMARY KEY (account, id)
   )`,
  `CREATE INDEX IF NOT EXISTS idx_ae_receipts_account_time ON ae_receipts(account, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_ae_receipts_corrects ON ae_receipts(account, corrects)`,
  `CREATE TABLE IF NOT EXISTS ae_unmatched_funds (
     account    TEXT NOT NULL,
     id         TEXT NOT NULL,
     market     TEXT NOT NULL,
     asset      TEXT NOT NULL,
     amount_raw TEXT NOT NULL,
     usd_micros INTEGER,
     seen_at    INTEGER NOT NULL,
     note       TEXT NOT NULL DEFAULT '',
     PRIMARY KEY (account, id)
   )`,
];

export type ReceiptInput = {
  id: string;
  node: string;
  resource?: string;
  market: string;
  route: string;
  direction?: Direction;
  external_account?: string;
  offer_ref?: string;
  contract_ref?: string;
  kind?: ReceiptKind;
  corrects?: string | null;
  asset?: string;
  amount_raw?: string;
  gross_micros: number;
  external_commission_micros?: number;
  c0mpute_fee_micros?: number;
  cost_micros?: number;
  /** Optional; when sent it must equal gross - external commission - c0mpute fee - cost. */
  operator_net_micros?: number;
  fx_rate?: string | null;
  converted_at?: number | null;
  status: ReceiptStatus;
  payout_ref?: string | null;
  payee: Payee;
};

export type Receipt = Required<Omit<ReceiptInput, "corrects" | "fx_rate" | "converted_at" | "payout_ref">> & {
  corrects: string | null;
  fx_rate: string | null;
  converted_at: number | null;
  payout_ref: string | null;
  /** What c0mpute owes the operator for this row: 0 unless the money is pooled with us and claimable or confirmed. */
  payable_micros: number;
  created_at: number;
  updated_at: number;
};

export type Money = { gross: number; external_commissions: number; platform_fees: number; costs: number; operator_net: number };
export type Totals = {
  /** Confirmed and paid only. */
  realized: Money;
  /** estimate and accrued: not money yet. */
  estimated: Money;
  /** held and claimable: real, but still sitting with the market or awaiting payout. */
  unpaid: Money;
  /** Pooled money c0mpute owes the operator now. Never includes operator_direct receipts. */
  payable: number;
  receipts: number;
};
export type Summary = {
  since_utc: number;
  until_utc: number;
  fee_bps: number;
  totals: Totals;
  by_direction: Record<string, Totals>;
  by_market: Record<string, Totals>;
  by_node: Record<string, Totals>;
  by_route: Record<string, Totals>;
  status_counts: Record<ReceiptStatus, number>;
};

export type ReceiptError = { ok: false; error: { code: string; message: string } };
const fail = (code: string, message: string): ReceiptError => ({ ok: false, error: { code, message } });
const str = (v: unknown, max: number) => v === undefined || (typeof v === "string" && v.length <= max);
const n = (v: unknown) => Number(v ?? 0) || 0;

const zeroMoney = (): Money => ({ gross: 0, external_commissions: 0, platform_fees: 0, costs: 0, operator_net: 0 });
const zeroTotals = (): Totals => ({ realized: zeroMoney(), estimated: zeroMoney(), unpaid: zeroMoney(), payable: 0, receipts: 0 });

/** The most c0mpute may record as its fee on a gross amount: the one market fee, rounded up to a whole micro. */
export function maxPlatformFee(grossMicros: number): number {
  const g = BigInt(Math.abs(grossMicros));
  return Number((g * BigInt(AUTO_EARN_FEE_BPS) + 9_999n) / 10_000n);
}

function payable(payee: string, status: string, net: number): number {
  if (payee !== "pooled") return 0;
  return status === "claimable" || status === "confirmed" ? net : 0;
}

function toReceipt(r: Row): Receipt {
  const status = String(r.status) as ReceiptStatus;
  const net = n(r.operator_net_micros);
  return {
    id: String(r.id),
    node: String(r.node),
    resource: String(r.resource ?? ""),
    market: String(r.market),
    route: String(r.route),
    direction: String(r.direction) as Direction,
    external_account: String(r.external_account ?? ""),
    offer_ref: String(r.offer_ref ?? ""),
    contract_ref: String(r.contract_ref ?? ""),
    kind: String(r.kind) as ReceiptKind,
    corrects: r.corrects == null ? null : String(r.corrects),
    asset: String(r.asset ?? "USD"),
    amount_raw: String(r.amount_raw ?? ""),
    gross_micros: n(r.gross_micros),
    external_commission_micros: n(r.external_commission_micros),
    c0mpute_fee_micros: n(r.c0mpute_fee_micros),
    cost_micros: n(r.cost_micros),
    operator_net_micros: net,
    fx_rate: r.fx_rate == null ? null : String(r.fx_rate),
    converted_at: r.converted_at == null ? null : n(r.converted_at),
    status,
    payout_ref: r.payout_ref == null ? null : String(r.payout_ref),
    payee: String(r.payee) as Payee,
    payable_micros: payable(String(r.payee), status, net),
    created_at: n(r.created_at),
    updated_at: n(r.updated_at),
  };
}

/** May a row in `from` move to `to`? Forward along the chain, or to reversed; never back, never out of reversed. */
export function canAdvance(from: ReceiptStatus, to: ReceiptStatus): boolean {
  if (from === to || from === "reversed") return false;
  if (to === "reversed") return true;
  return FORWARD.indexOf(to) > FORWARD.indexOf(from);
}

/** Why a receipt is not acceptable, or null. */
export function invalidReceipt(r: ReceiptInput | null | undefined): string | null {
  if (!r || typeof r !== "object") return "receipt must be an object";
  if (typeof r.id !== "string" || !r.id.trim() || r.id.length > 300) return "id: a non-empty string (at most 300 chars), market:external_account:receipt_ref";
  if (typeof r.node !== "string" || !r.node || r.node.length > 128) return "node: a non-empty string";
  if (typeof r.market !== "string" || !(VENUES as readonly string[]).includes(r.market)) return `market: one of ${VENUES.join(", ")}`;
  const route = parseRoute(r.route);
  if (!route) return 'route: "<from>-><to>" with two different known venues';
  if (r.direction !== undefined && (!DIRECTIONS.includes(r.direction) || r.direction !== route.direction)) return `direction: ${route.direction} for route ${route.route}`;
  const kind = r.kind ?? "receipt";
  if (kind !== "receipt" && kind !== "correction") return "kind: receipt or correction";
  if (kind === "correction" && (typeof r.corrects !== "string" || !r.corrects || r.corrects === r.id)) return "corrects: the id of the receipt this row corrects";
  if (kind === "receipt" && r.corrects != null) return "corrects: only a correction names another receipt";
  const amount = kind === "receipt" ? isMicros : isSignedMicros;
  const what = kind === "receipt" ? "a whole number of micro-USD, 0 or more" : "a whole number of micro-USD (signed)";
  const gross = r.gross_micros;
  const commission = r.external_commission_micros ?? 0;
  const fee = r.c0mpute_fee_micros ?? 0;
  const cost = r.cost_micros ?? 0;
  if (!amount(gross)) return `gross_micros: ${what}`;
  if (!amount(commission)) return `external_commission_micros: ${what}`;
  if (!amount(fee)) return `c0mpute_fee_micros: ${what}`;
  if (!amount(cost)) return `cost_micros: ${what}`;
  if (Math.abs(fee) > maxPlatformFee(gross)) return `c0mpute_fee_micros: more than the one ${AUTO_EARN_FEE_BPS / 100}% platform fee on this gross`;
  const net = gross - commission - fee - cost;
  if (!Number.isSafeInteger(net)) return "amounts are too large";
  if (r.operator_net_micros !== undefined && r.operator_net_micros !== net) return "operator_net_micros: must equal gross - external commission - c0mpute fee - cost";
  if (!RECEIPT_STATUSES.includes(r.status)) return `status: ${RECEIPT_STATUSES.join(", ")}`;
  if (r.payee !== "operator_direct" && r.payee !== "pooled") return "payee: operator_direct or pooled";
  if (!str(r.resource, 200) || !str(r.external_account, 200) || !str(r.offer_ref, 200) || !str(r.contract_ref, 200)) return "resource, external_account, offer_ref, contract_ref: strings (at most 200 chars)";
  if (!str(r.asset, 32) || !str(r.amount_raw, 80)) return "asset, amount_raw: short strings";
  if (r.fx_rate != null && (typeof r.fx_rate !== "string" || r.fx_rate.length > 40)) return "fx_rate: a decimal string";
  if (r.converted_at != null && (!Number.isSafeInteger(r.converted_at) || r.converted_at < 0)) return "converted_at: unix seconds";
  if (r.payout_ref != null && (typeof r.payout_ref !== "string" || r.payout_ref.length > 200)) return "payout_ref: a string (at most 200 chars)";
  return null;
}

export function createReceiptStore(deps: { sql: Sql; now?: () => number }) {
  const { sql } = deps;
  const clock = deps.now ?? (() => Math.floor(Date.now() / 1000));
  let ready: Promise<void> | null = null;
  const init = () =>
    (ready ??= (async () => {
      for (const q of AUTO_EARN_RECEIPTS_SCHEMA) await sql.run(q);
    })().catch((e) => {
      ready = null;
      throw e;
    }));

  const one = async (account: string, id: string) => {
    const r = (await sql.all(`SELECT * FROM ae_receipts WHERE account = ? AND id = ?`, [account, id]))[0];
    return r ? toReceipt(r) : null;
  };

  /** Move a row's status forward. One guarded statement; a move that is not forward changes nothing. */
  async function advance(account: string, id: string, to: ReceiptStatus, payoutRef?: string | null): Promise<{ ok: true; changed: boolean; receipt: Receipt } | ReceiptError> {
    await init();
    if (!RECEIPT_STATUSES.includes(to)) return fail("bad_request", `status: ${RECEIPT_STATUSES.join(", ")}`);
    const before = await one(account, id);
    if (!before) return fail("unknown_receipt", `no receipt ${id}`);
    const from = RECEIPT_STATUSES.filter((s) => canAdvance(s, to));
    if (from.length) {
      await sql.run(
        `UPDATE ae_receipts SET status = ?, payout_ref = COALESCE(?, payout_ref), updated_at = ?
          WHERE account = ? AND id = ? AND status IN (${from.map(() => "?").join(", ")})`,
        [to, payoutRef ?? null, clock(), account, id, ...from],
      );
    }
    const after = (await one(account, id))!;
    return { ok: true, changed: after.status !== before.status, receipt: after };
  }

  return {
    /**
     * Write a receipt once. A second delivery of the same id changes no
     * amount and returns duplicate: true; if it carries a later status the
     * row's status moves forward to it.
     */
    async record(account: string, input: ReceiptInput): Promise<{ ok: true; duplicate: boolean; receipt: Receipt } | ReceiptError> {
      await init();
      const bad = invalidReceipt(input);
      if (bad) return fail("bad_receipt", bad);
      const route = parseRoute(input.route)!;
      const kind = input.kind ?? "receipt";
      const have = await one(account, input.id);
      if (!have) {
        if (kind === "correction") {
          const target = await one(account, input.corrects!);
          if (!target || target.kind !== "receipt") return fail("unknown_receipt", `corrects: no receipt ${input.corrects} on this account`);
        }
        const commission = input.external_commission_micros ?? 0;
        const fee = input.c0mpute_fee_micros ?? 0;
        const cost = input.cost_micros ?? 0;
        const t = clock();
        await sql.run(
          `INSERT OR IGNORE INTO ae_receipts (account, id, node, resource, market, route, direction, external_account, offer_ref, contract_ref, kind, corrects, asset, amount_raw,
                                              gross_micros, external_commission_micros, c0mpute_fee_micros, cost_micros, operator_net_micros, fx_rate, converted_at, status, payout_ref, payee,
                                              created_at, updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          [
            account,
            input.id,
            input.node,
            input.resource ?? "",
            input.market,
            route.route,
            route.direction,
            input.external_account ?? "",
            input.offer_ref ?? "",
            input.contract_ref ?? "",
            kind,
            kind === "correction" ? input.corrects : null,
            input.asset ?? "USD",
            input.amount_raw ?? "",
            input.gross_micros,
            commission,
            fee,
            cost,
            input.gross_micros - commission - fee - cost,
            input.fx_rate ?? null,
            input.converted_at ?? null,
            input.status,
            input.payout_ref ?? null,
            input.payee,
            t,
            t,
          ],
        );
        const made = (await one(account, input.id))!;
        // Two deliveries at once: both read "not there", one insert landed. Whoever did not write it sees the same row.
        return { ok: true, duplicate: false, receipt: made };
      }
      if (canAdvance(have.status, input.status)) {
        const moved = await advance(account, input.id, input.status, input.payout_ref);
        if (moved.ok) return { ok: true, duplicate: true, receipt: moved.receipt };
      }
      return { ok: true, duplicate: true, receipt: have };
    },

    advance,

    get: async (account: string, id: string) => {
      await init();
      return one(account, id);
    },

    /** Rows created in [sinceUtc, untilUtc), newest first. */
    async list(account: string, o: { sinceUtc?: number; untilUtc?: number; limit?: number } = {}): Promise<Receipt[]> {
      await init();
      const rows = await sql.all(`SELECT * FROM ae_receipts WHERE account = ? AND created_at >= ? AND created_at < ? ORDER BY created_at DESC, id LIMIT ?`, [
        account,
        o.sinceUtc ?? 0,
        o.untilUtc ?? Number.MAX_SAFE_INTEGER,
        Math.max(1, Math.min(10_000, o.limit ?? 1000)),
      ]);
      return rows.map(toReceipt);
    },

    /**
     * Totals for rows created in [sinceUtc, untilUtc): overall and by
     * direction, market, node and route. A correction's signed amounts land in
     * the same groups as the row it corrects, so nothing is counted twice;
     * `receipts` and `status_counts` count receipts only, not corrections.
     * Reversed rows are counted and add no money.
     */
    async summary(account: string, o: { sinceUtc?: number; untilUtc?: number } = {}): Promise<Summary> {
      await init();
      const since = o.sinceUtc ?? 0;
      const until = o.untilUtc ?? clock() + 1;
      const rows = await sql.all(
        `SELECT direction, market, node, route, status, kind, payee, COUNT(*) AS rows_n,
                SUM(gross_micros) AS gross, SUM(external_commission_micros) AS commission, SUM(c0mpute_fee_micros) AS fee, SUM(cost_micros) AS cost, SUM(operator_net_micros) AS net
           FROM ae_receipts WHERE account = ? AND created_at >= ? AND created_at < ?
          GROUP BY direction, market, node, route, status, kind, payee`,
        [account, since, until],
      );
      const out: Summary = {
        since_utc: since,
        until_utc: until,
        fee_bps: AUTO_EARN_FEE_BPS,
        totals: zeroTotals(),
        by_direction: Object.fromEntries(DIRECTIONS.map((d) => [d, zeroTotals()])),
        by_market: {},
        by_node: {},
        by_route: {},
        status_counts: Object.fromEntries(RECEIPT_STATUSES.map((s) => [s, 0])) as Record<ReceiptStatus, number>,
      };
      for (const r of rows) {
        const status = String(r.status) as ReceiptStatus;
        const isReceipt = String(r.kind) === "receipt";
        if (isReceipt) out.status_counts[status] += n(r.rows_n);
        const bucket: keyof Pick<Totals, "realized" | "estimated" | "unpaid"> | null =
          status === "confirmed" || status === "paid" ? "realized" : status === "estimate" || status === "accrued" ? "estimated" : status === "held" || status === "claimable" ? "unpaid" : null;
        const groups = [
          out.totals,
          (out.by_direction[String(r.direction)] ??= zeroTotals()),
          (out.by_market[String(r.market)] ??= zeroTotals()),
          (out.by_node[String(r.node)] ??= zeroTotals()),
          (out.by_route[String(r.route)] ??= zeroTotals()),
        ];
        for (const g of groups) {
          if (isReceipt) g.receipts += n(r.rows_n);
          if (!bucket) continue;
          g[bucket].gross += n(r.gross);
          g[bucket].external_commissions += n(r.commission);
          g[bucket].platform_fees += n(r.fee);
          g[bucket].costs += n(r.cost);
          g[bucket].operator_net += n(r.net);
          g.payable += payable(String(r.payee), status, n(r.net));
        }
      }
      return out;
    },

    /** Money seen on a market account that matches no receipt. Idempotent by id. */
    async recordUnmatched(account: string, f: { id: string; market: string; asset: string; amount_raw: string; usd_micros?: number | null; note?: string }): Promise<{ ok: true } | ReceiptError> {
      await init();
      if (typeof f?.id !== "string" || !f.id || f.id.length > 300) return fail("bad_request", "id: a non-empty string");
      if (typeof f.market !== "string" || !(VENUES as readonly string[]).includes(f.market)) return fail("bad_request", `market: one of ${VENUES.join(", ")}`);
      if (typeof f.asset !== "string" || !f.asset || f.asset.length > 32) return fail("bad_request", "asset: a short string");
      if (typeof f.amount_raw !== "string" || f.amount_raw.length > 80) return fail("bad_request", "amount_raw: a string");
      if (f.usd_micros != null && !isSignedMicros(f.usd_micros)) return fail("bad_request", "usd_micros: a whole number of micro-USD, or null");
      await sql.run(`INSERT OR IGNORE INTO ae_unmatched_funds (account, id, market, asset, amount_raw, usd_micros, seen_at, note) VALUES (?,?,?,?,?,?,?,?)`, [
        account,
        f.id,
        f.market,
        f.asset,
        f.amount_raw,
        f.usd_micros ?? null,
        clock(),
        String(f.note ?? "").slice(0, 500),
      ]);
      return { ok: true };
    },

    async unmatched(account: string, limit = 200) {
      await init();
      return sql.all(`SELECT id, market, asset, amount_raw, usd_micros, seen_at, note FROM ae_unmatched_funds WHERE account = ? ORDER BY seen_at DESC, id LIMIT ?`, [account, Math.max(1, Math.min(1000, limit))]);
    },
  };
}

export type ReceiptStore = ReturnType<typeof createReceiptStore>;

export const CSV_COLUMNS = [
  "id",
  "created_at",
  "updated_at",
  "node",
  "resource",
  "market",
  "route",
  "direction",
  "external_account",
  "offer_ref",
  "contract_ref",
  "kind",
  "corrects",
  "asset",
  "amount_raw",
  "gross_micros",
  "external_commission_micros",
  "c0mpute_fee_micros",
  "cost_micros",
  "operator_net_micros",
  "payable_micros",
  "fx_rate",
  "converted_at",
  "status",
  "payout_ref",
  "payee",
] as const;

/** One CSV cell. Commas, quotes and line breaks are quoted; a cell a spreadsheet would run as a formula is defused. */
function cell(v: unknown): string {
  if (v === null || v === undefined) return "";
  let s = String(v);
  if (typeof v === "string" && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Receipts as CSV with a header row. Amounts stay integer micro-USD. */
export function toCsv(rows: Receipt[]): string {
  const lines = [CSV_COLUMNS.join(",")];
  for (const r of rows) lines.push(CSV_COLUMNS.map((c) => cell(r[c])).join(","));
  return lines.join("\r\n") + "\r\n";
}
