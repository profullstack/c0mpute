// Scallion bandwidth billing: free for normal use, paid per GB for heavy use.
//
// Everyone signed in gets FREE_GB a calendar month (UTC) through Scallion,
// whether from `c0mpute scallion start` (SOCKS5) or an OpenVPN gateway (the
// gateway's own client, so its devices count against the gateway owner). Past
// that, each GB costs USD_PER_GB from the compute balance.
//
// Who earns: the relays that carried the paid bytes. Each paid GB is split
// over its circuit's hops by share: guard 1, middle 1, exit 2 (an exit takes
// the legal and abuse exposure, so it earns double). Each hop is its own
// Infernet usage-charge (kind scallion.relay, provider c0mpute:<peer>), and
// Infernet takes the usual 5% house fee out of each, so a relay keeps 95% of
// its share. Free gigabytes pay nobody: a subsidy is not a wholesale price.
//
// The client meters itself and reports every half minute or so; this module
// files each report once (report ids are idempotent per account), charges the
// paid part, and answers with the allowance the client may use until it
// reports again. A report is the client's own account, not a proof: the
// client is open source, so a patched one can under-report. What this does
// guarantee is that nobody is charged twice and nobody earns from free
// traffic or from their own balance beyond what they paid in.
//
// Charges are all or nothing per hop: a balance that runs out mid-report
// leaves the rest unpaid and the allowance at zero until a top-up. A hop
// Infernet did not answer for is retried on that account's next report.

import type { Row, Sql } from "../chat/store";

export const GIB = 2 ** 30;
/** Free each calendar month (UTC), per account. C0MPUTE_SCALLION_FREE_GB may change it. */
export const FREE_GB = 10;
/** Past the free allowance, per GiB. C0MPUTE_SCALLION_USD_PER_GB may change it. */
export const USD_PER_GB = 0.05;
/** Shares of a paid GB per hop role. Exits earn double. */
export const HOP_SHARES = { guard: 1, middle: 1, exit: 2 } as const;
/** Infernet's house fee on every usage charge (settings interactive_billing.house_fee_pct). Shown, not applied here. */
export const HOUSE_FEE_PCT = 5;
export const USAGE_KIND = "scallion.relay";
/** Most bytes one report may carry: 50 GiB (a report covers about half a minute). */
export const MAX_REPORT_BYTES = 50 * GIB;
/** Most circuits in one report. */
export const MAX_CIRCUITS = 64;
/** The client stops opening streams when its grant falls under this. */
export const MIN_GRANT_BYTES = 1024 * 1024;

export type HopRole = keyof typeof HOP_SHARES;
export type Circuit = { path: string[]; bytes: number };
export type UsageReport = { report_id: string; circuits: Circuit[]; source: "socks" | "openvpn" };

export type ChargeResult = { charged: true; balance_usd: number | null } | { charged: false; reason: string } | { conflict: string } | { error: string };
export type UsageCharger = (
  subject: string,
  body: { idem_key: string; kind: string; cost_usd: number; provider: string; meta: Record<string, unknown> },
) => Promise<ChargeResult>;
/** The spendable balance and whether the account is one of ours (unmetered). Null: unknown (Infernet unreachable or no account). */
export type BalanceReader = (subject: string) => Promise<{ usd: number; admin: boolean } | null>;

export type Pricing = { freeBytes: number; usdPerGb: number };
export function pricingFrom(freeGbRaw?: string | null, usdPerGbRaw?: string | null): Pricing {
  const num = (raw: string | null | undefined, def: number, max: number) => {
    const n = Number((raw ?? "").trim());
    return (raw ?? "").trim() !== "" && Number.isFinite(n) && n >= 0 && n <= max ? n : def;
  };
  return { freeBytes: Math.floor(num(freeGbRaw, FREE_GB, 10_000) * GIB), usdPerGb: num(usdPerGbRaw, USD_PER_GB, 10) };
}

const PEER_RE = /^[1-9A-HJ-NP-Za-km-z]{40,64}$/;
const REPORT_RE = /^[A-Za-z0-9_-]{8,64}$/;

/** The hop roles of a path: first the guard, last the exit, anything between a middle. */
export function rolesFor(len: number): HopRole[] {
  if (len <= 0) return [];
  if (len === 1) return ["exit"];
  return Array.from({ length: len }, (_, i) => (i === 0 ? "guard" : i === len - 1 ? "exit" : "middle"));
}

export function validateReport(body: unknown): { ok: true; value: UsageReport } | { ok: false; error: string } {
  const b = (body && typeof body === "object" && !Array.isArray(body) ? body : null) as Record<string, unknown> | null;
  if (!b) return { ok: false, error: "a JSON object is required" };
  const id = typeof b.report_id === "string" ? b.report_id : "";
  if (!REPORT_RE.test(id)) return { ok: false, error: "report_id: 8 to 64 letters, digits, _ or -" };
  if (!Array.isArray(b.circuits) || b.circuits.length > MAX_CIRCUITS) return { ok: false, error: `circuits: an array of at most ${MAX_CIRCUITS}` };
  const circuits: Circuit[] = [];
  let total = 0;
  for (const c of b.circuits as unknown[]) {
    const o = (c && typeof c === "object" ? c : {}) as Record<string, unknown>;
    const path = Array.isArray(o.path) ? o.path : [];
    if (path.length < 1 || path.length > 4 || !path.every((p) => typeof p === "string" && PEER_RE.test(p))) return { ok: false, error: "circuits[].path: 1 to 4 peer ids" };
    if (new Set(path).size !== path.length) return { ok: false, error: "circuits[].path: a relay twice in one path" };
    const bytes = o.bytes;
    if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 0) return { ok: false, error: "circuits[].bytes: a whole number, 0 or more" };
    total += bytes;
    circuits.push({ path: path as string[], bytes });
  }
  if (total > MAX_REPORT_BYTES) return { ok: false, error: "a report carries at most 50 GiB" };
  const source = b.source === "openvpn" ? "openvpn" : "socks";
  return { ok: true, value: { report_id: id, circuits, source } };
}

/**
 * Split the paid bytes of a report over its circuits (in proportion to what
 * each carried) and each circuit's cost over its hops by share, in micro-USD,
 * rounded down per hop (rounding favours the payer).
 */
export function hopCharges(circuits: Circuit[], paidBytes: number, usdPerGb: number): { idx: number; role: HopRole; peer: string; bytes: number; paid_bytes: number; micros: number }[] {
  const total = circuits.reduce((s, c) => s + c.bytes, 0);
  const out: { idx: number; role: HopRole; peer: string; bytes: number; paid_bytes: number; micros: number }[] = [];
  circuits.forEach((c, idx) => {
    const paid = total > 0 ? Math.floor((paidBytes * c.bytes) / total) : 0;
    const costMicros = (paid / GIB) * usdPerGb * 1e6;
    const roles = rolesFor(c.path.length);
    const shares = roles.reduce((s, r) => s + HOP_SHARES[r], 0);
    c.path.forEach((peer, i) => {
      const role = roles[i];
      out.push({ idx, role, peer, bytes: c.bytes, paid_bytes: paid, micros: Math.floor((costMicros * HOP_SHARES[role]) / shares) });
    });
  });
  return out;
}

export const SCALLION_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS scallion_reports (
     id             TEXT PRIMARY KEY,
     user_id        TEXT NOT NULL,
     month          TEXT NOT NULL,
     day            TEXT NOT NULL,
     source         TEXT NOT NULL,
     bytes          INTEGER NOT NULL,
     free_bytes     INTEGER NOT NULL,
     paid_bytes     INTEGER NOT NULL,
     cost_micros    INTEGER NOT NULL DEFAULT 0,
     charged_micros INTEGER NOT NULL DEFAULT 0,
     status         TEXT NOT NULL,
     created_at     TEXT NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS idx_scallion_reports_user ON scallion_reports(user_id, month)`,
  `CREATE TABLE IF NOT EXISTS scallion_hops (
     report_id     TEXT NOT NULL,
     idx           INTEGER NOT NULL,
     role          TEXT NOT NULL,
     peer          TEXT NOT NULL,
     user_id       TEXT NOT NULL,
     day           TEXT NOT NULL,
     bytes         INTEGER NOT NULL,
     paid_bytes    INTEGER NOT NULL,
     amount_micros INTEGER NOT NULL,
     status        TEXT NOT NULL,
     reason        TEXT,
     updated_at    TEXT NOT NULL,
     PRIMARY KEY (report_id, idx, role)
   )`,
  `CREATE INDEX IF NOT EXISTS idx_scallion_hops_peer ON scallion_hops(peer, status)`,
  `CREATE INDEX IF NOT EXISTS idx_scallion_hops_user ON scallion_hops(user_id, status)`,
];

/** free: inside the allowance. charged: every paid hop charged. unpaid: the balance did not cover it. pending: a hop waits for Infernet. admin: one of our accounts, unmetered. no_account: paid bytes with no CoinPay account to bill. */
export type ReportStatus = "free" | "charged" | "unpaid" | "pending" | "admin" | "no_account";

export type Allowance = {
  allowed: boolean;
  unlimited: boolean;
  /** Bytes the client may carry before its next report (free left + what the balance buys); null when unlimited. */
  grant_bytes: number | null;
  free_bytes_month: number;
  free_left_bytes: number;
  used_bytes_month: number;
  paid_bytes_month: number;
  spent_usd_month: number;
  usd_per_gb: number;
  balance_usd: number | null;
  shares: typeof HOP_SHARES;
  house_fee_pct: number;
  month: string;
  top_up: string;
  reason?: string;
};

export type ScallionDeps = {
  sql: Sql;
  charge: UsageCharger;
  balance: BalanceReader;
  /** The peer ids of the nodes an account runs (fleet_node_meta). */
  peersFor?: (userId: string) => Promise<string[]>;
  pricing?: () => Pricing;
  topUpUrl?: string;
  now?: () => Date;
};

type Who = { id: string; coinpay_sub: string | null };
const n = (v: unknown) => Number(v) || 0;
const usd = (micros: number) => Math.round(micros) / 1e6;

export function createScallionBilling(deps: ScallionDeps) {
  const { sql } = deps;
  const now = deps.now ?? (() => new Date());
  const pricing = deps.pricing ?? (() => ({ freeBytes: FREE_GB * GIB, usdPerGb: USD_PER_GB }));
  const topUp = deps.topUpUrl ?? "https://c0mpute.com/checkout";
  let ready: Promise<void> | null = null;
  const ensure = () =>
    (ready ??= (async () => {
      for (const q of SCALLION_SCHEMA) await sql.run(q);
    })().catch((e) => {
      ready = null;
      throw e;
    }));
  const monthOf = (d: Date) => d.toISOString().slice(0, 7);
  const dayOf = (d: Date) => d.toISOString().slice(0, 10);

  async function monthTotals(userId: string, month: string) {
    const r = (
      await sql.all(
        `SELECT COALESCE(SUM(bytes),0) AS used, COALESCE(SUM(paid_bytes),0) AS paid, COALESCE(SUM(charged_micros),0) AS spent
           FROM scallion_reports WHERE user_id = ? AND month = ?`,
        [userId, month],
      )
    )[0];
    return { used: n(r?.used), paid: n(r?.paid), spent: n(r?.spent) };
  }

  async function allowance(who: Who, known?: { usd: number; admin: boolean } | null, reason?: string): Promise<Allowance> {
    await ensure();
    const { freeBytes, usdPerGb } = pricing();
    const month = monthOf(now());
    const t = await monthTotals(who.id, month);
    const bal = known !== undefined ? known : who.coinpay_sub ? await deps.balance(who.coinpay_sub) : null;
    const freeLeft = Math.max(0, freeBytes - t.used);
    const base = {
      free_bytes_month: freeBytes,
      free_left_bytes: freeLeft,
      used_bytes_month: t.used,
      paid_bytes_month: t.paid,
      spent_usd_month: usd(t.spent),
      usd_per_gb: usdPerGb,
      balance_usd: bal ? bal.usd : null,
      shares: HOP_SHARES,
      house_fee_pct: HOUSE_FEE_PCT,
      month,
      top_up: topUp,
    };
    if (bal?.admin) return { ...base, allowed: true, unlimited: true, grant_bytes: null };
    const buys = bal && usdPerGb > 0 ? Math.floor((Math.max(0, bal.usd) / usdPerGb) * GIB) : usdPerGb === 0 ? MAX_REPORT_BYTES : 0;
    const grant = freeLeft + buys;
    const allowed = grant >= MIN_GRANT_BYTES && reason !== "unpaid";
    return {
      ...base,
      allowed,
      unlimited: false,
      grant_bytes: allowed ? grant : 0,
      ...(allowed ? {} : { reason: reason ?? (who.coinpay_sub ? "free allowance used and no balance: top up to keep going" : "free allowance used: sign in with CoinPay and top up to keep going") }),
    };
  }

  /** Charge one hop; files its outcome. Returns false when the balance ran out. */
  async function chargeHop(who: Who, reportPk: string, reportId: string, h: { idx: number; role: string; peer: string; paid_bytes: number; micros: number }): Promise<"charged" | "unpaid" | "pending"> {
    const at = now().toISOString();
    let res: ChargeResult;
    try {
      res = await deps.charge(who.coinpay_sub as string, {
        idem_key: `scallion:${reportPk}:${h.idx}:${h.role}`.slice(0, 200),
        kind: USAGE_KIND,
        cost_usd: h.micros / 1e6,
        provider: `c0mpute:${h.peer}`,
        meta: { hop: h.role, paid_bytes: h.paid_bytes, report: reportId, c0mpute_user: who.id },
      });
    } catch (e) {
      res = { error: e instanceof Error ? e.message : String(e) };
    }
    const [status, reason] =
      "charged" in res && res.charged ? (["charged", null] as const)
      : "charged" in res ? (["unpaid", res.reason] as const)
      : "conflict" in res ? (["charged", `conflict: ${res.conflict}`] as const) // the key was already used: charged before, never again
      : (["pending", res.error] as const);
    await sql.run(`UPDATE scallion_hops SET status = ?, reason = ?, updated_at = ? WHERE report_id = ? AND idx = ? AND role = ?`, [status, reason, at, reportPk, h.idx, h.role]);
    return status;
  }

  async function settleReport(reportPk: string): Promise<void> {
    const r = (
      await sql.all(
        `SELECT COALESCE(SUM(CASE WHEN status='charged' THEN amount_micros ELSE 0 END),0) AS charged,
                SUM(CASE WHEN status='unpaid' THEN 1 ELSE 0 END) AS unpaid,
                SUM(CASE WHEN status='pending' THEN 1 ELSE 0 END) AS pending
           FROM scallion_hops WHERE report_id = ? AND amount_micros > 0`,
        [reportPk],
      )
    )[0];
    const status: ReportStatus = n(r?.unpaid) ? "unpaid" : n(r?.pending) ? "pending" : "charged";
    await sql.run(`UPDATE scallion_reports SET charged_micros = ?, status = ? WHERE id = ? AND status IN ('charged','unpaid','pending')`, [n(r?.charged), status, reportPk]);
  }

  /** Hops Infernet did not answer for on earlier reports of this account: try them again. */
  async function retryPending(who: Who): Promise<void> {
    if (!who.coinpay_sub) return;
    const rows = await sql.all(
      `SELECT h.report_id AS report_pk, r.id AS rid, h.idx AS idx, h.role AS role, h.peer AS peer, h.paid_bytes AS paid_bytes, h.amount_micros AS micros
         FROM scallion_hops h JOIN scallion_reports r ON r.id = h.report_id
        WHERE h.user_id = ? AND h.status = 'pending' ORDER BY h.updated_at LIMIT 50`,
      [who.id],
    );
    const touched = new Set<string>();
    for (const h of rows) {
      const pk = String(h.report_pk);
      const out = await chargeHop(who, pk, pk.slice(who.id.length + 1), { idx: n(h.idx), role: String(h.role), peer: String(h.peer), paid_bytes: n(h.paid_bytes), micros: n(h.micros) });
      touched.add(pk);
      if (out !== "charged") break;
    }
    for (const pk of touched) await settleReport(pk);
  }

  /**
   * File one usage report and charge its paid part. Idempotent per account and
   * report id: a resent report changes nothing and gets the current allowance.
   */
  async function report(who: Who, rep: UsageReport): Promise<{ report: { id: string; status: ReportStatus; bytes: number; free_bytes: number; paid_bytes: number; cost_usd: number; charged_usd: number; replay: boolean }; allowance: Allowance }> {
    await ensure();
    const pk = `${who.id}:${rep.report_id}`;
    const prior = (await sql.all(`SELECT * FROM scallion_reports WHERE id = ?`, [pk]))[0];
    const shape = (r: Row, replay: boolean) => ({
      id: rep.report_id,
      status: String(r.status) as ReportStatus,
      bytes: n(r.bytes),
      free_bytes: n(r.free_bytes),
      paid_bytes: n(r.paid_bytes),
      cost_usd: usd(n(r.cost_micros)),
      charged_usd: usd(n(r.charged_micros)),
      replay,
    });
    if (prior) return { report: shape(prior, true), allowance: await allowance(who) };

    await retryPending(who);
    const at = now();
    const month = monthOf(at);
    const day = dayOf(at);
    const { freeBytes, usdPerGb } = pricing();
    const bytes = rep.circuits.reduce((s, c) => s + c.bytes, 0);
    const t = await monthTotals(who.id, month);
    const freePart = Math.min(bytes, Math.max(0, freeBytes - t.used));
    const paid = bytes - freePart;
    const bal = who.coinpay_sub ? await deps.balance(who.coinpay_sub) : null;
    const admin = bal?.admin === true;
    const hops = hopCharges(rep.circuits, admin ? 0 : paid, usdPerGb);
    const cost = hops.reduce((s, h) => s + h.micros, 0);
    const initial: ReportStatus = admin ? "admin" : cost === 0 ? "free" : !who.coinpay_sub ? "no_account" : "pending";
    await sql.run(
      `INSERT INTO scallion_reports (id, user_id, month, day, source, bytes, free_bytes, paid_bytes, cost_micros, charged_micros, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      [pk, who.id, month, day, rep.source, bytes, freePart, admin ? 0 : paid, cost, initial, at.toISOString()],
    );
    for (const h of hops) {
      const st = h.micros > 0 && initial === "pending" ? "pending" : h.micros > 0 ? "unpaid" : "free";
      await sql.run(
        `INSERT INTO scallion_hops (report_id, idx, role, peer, user_id, day, bytes, paid_bytes, amount_micros, status, reason, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [pk, h.idx, h.role, h.peer, who.id, day, h.bytes, h.paid_bytes, h.micros, st, initial === "no_account" && h.micros > 0 ? "no_account" : null, at.toISOString()],
      );
    }
    let reason: string | undefined;
    if (initial === "pending") {
      for (const h of hops.filter((x) => x.micros > 0)) {
        const out = await chargeHop(who, pk, rep.report_id, h);
        if (out === "unpaid") {
          // The balance ran out: the rest of this report is unpaid too.
          await sql.run(`UPDATE scallion_hops SET status = 'unpaid', reason = 'insufficient_balance', updated_at = ? WHERE report_id = ? AND status = 'pending'`, [at.toISOString(), pk]);
          reason = "unpaid";
          break;
        }
        if (out === "pending") break; // Infernet is not answering: the rest waits for the next report.
      }
      await settleReport(pk);
    }
    if (initial === "no_account") reason = "unpaid";
    const row = (await sql.all(`SELECT * FROM scallion_reports WHERE id = ?`, [pk]))[0];
    const fresh = who.coinpay_sub && cost > 0 ? await deps.balance(who.coinpay_sub) : bal;
    return { report: shape(row, false), allowance: await allowance(who, fresh, reason) };
  }

  /** Everything the dashboard shows: this month, the last 30 days, recent reports, and what this account's relays earned. */
  async function stats(who: Who) {
    await ensure();
    const allow = await allowance(who);
    const since = dayOf(new Date(now().getTime() - 29 * 86_400_000));
    const daily = (
      await sql.all(
        `SELECT day, SUM(bytes) AS bytes, SUM(free_bytes) AS free_bytes, SUM(paid_bytes) AS paid_bytes, SUM(charged_micros) AS charged
           FROM scallion_reports WHERE user_id = ? AND day >= ? GROUP BY day ORDER BY day`,
        [who.id, since],
      )
    ).map((r) => ({ day: String(r.day), bytes: n(r.bytes), free_bytes: n(r.free_bytes), paid_bytes: n(r.paid_bytes), spent_usd: usd(n(r.charged)) }));
    const recent = (
      await sql.all(`SELECT * FROM scallion_reports WHERE user_id = ? ORDER BY created_at DESC LIMIT 20`, [who.id])
    ).map((r) => ({ at: String(r.created_at), source: String(r.source), status: String(r.status), bytes: n(r.bytes), paid_bytes: n(r.paid_bytes), charged_usd: usd(n(r.charged_micros)) }));
    const allTime = (await sql.all(`SELECT COALESCE(SUM(bytes),0) AS bytes, COALESCE(SUM(charged_micros),0) AS spent FROM scallion_reports WHERE user_id = ?`, [who.id]))[0];

    const peers = deps.peersFor ? await deps.peersFor(who.id).catch(() => []) : [];
    let relays = { peers: [] as { peer: string; role: string; carried_bytes: number; paid_bytes: number; gross_usd: number; earned_usd: number }[], daily: [] as { day: string; earned_usd: number; carried_bytes: number }[], earned_usd_month: 0, earned_usd_total: 0, carried_bytes_month: 0 };
    if (peers.length) {
      const marks = peers.map(() => "?").join(",");
      const keep = (micros: number) => usd(micros * (1 - HOUSE_FEE_PCT / 100));
      const byPeer = await sql.all(
        `SELECT peer, role, SUM(bytes) AS carried, SUM(CASE WHEN status='charged' THEN paid_bytes ELSE 0 END) AS paid,
                SUM(CASE WHEN status='charged' THEN amount_micros ELSE 0 END) AS gross
           FROM scallion_hops WHERE peer IN (${marks}) GROUP BY peer, role ORDER BY gross DESC`,
        peers,
      );
      const byDay = await sql.all(
        `SELECT day, SUM(CASE WHEN status='charged' THEN amount_micros ELSE 0 END) AS gross, SUM(bytes) AS carried
           FROM scallion_hops WHERE peer IN (${marks}) AND day >= ? GROUP BY day ORDER BY day`,
        [...peers, since],
      );
      const month = allow.month;
      const m = (
        await sql.all(
          `SELECT COALESCE(SUM(CASE WHEN status='charged' THEN amount_micros ELSE 0 END),0) AS gross, COALESCE(SUM(bytes),0) AS carried
             FROM scallion_hops WHERE peer IN (${marks}) AND substr(day,1,7) = ?`,
          [...peers, month],
        )
      )[0];
      relays = {
        peers: byPeer.map((r) => ({ peer: String(r.peer), role: String(r.role), carried_bytes: n(r.carried), paid_bytes: n(r.paid), gross_usd: usd(n(r.gross)), earned_usd: keep(n(r.gross)) })),
        daily: byDay.map((r) => ({ day: String(r.day), earned_usd: keep(n(r.gross)), carried_bytes: n(r.carried) })),
        earned_usd_month: keep(n(m?.gross)),
        earned_usd_total: keep(byPeer.reduce((s, r) => s + n(r.gross), 0)),
        carried_bytes_month: n(m?.carried),
      };
    }
    return { allowance: allow, daily, recent, total: { bytes: n(allTime?.bytes), spent_usd: usd(n(allTime?.spent)) }, relays: { node_count: peers.length, ...relays } };
  }

  return { ensure, allowance, report, stats };
}

export type ScallionBilling = ReturnType<typeof createScallionBilling>;
