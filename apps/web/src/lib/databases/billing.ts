// Charging the meter for account databases (DIP 0047 phase 3, item 1).
//
// The node running a database meters it and gossips one report per hour
// (CPU, RAM, disk, egress at its rates); lib/disk/recorder.ts files each one
// in `app_usage`. This turns every filed hour of an account database into one
// charge on the owner's c0mpute balance through Infernet's usage-charge:
// kind "apps.usage", the holder as provider (it earns the charge minus the
// market fee), idempotency key = app id + holder + hour.
//
// A report is the holder's own account of the hour, not a proof, so nothing
// is charged on its word alone:
//   * only a node the gateway lists as a holder of that app is paid;
//   * usage is cut to what the database was sized for (its CPUs and memory,
//     DISK_CAP_GIB of disk, EGRESS_CAP_GIB out an hour);
//   * rates are cut to the house rates, whatever the node asks.
//
// Only hours from BILLING_SINCE on are charged: what was metered before the
// launch stays free. An hour the balance cannot cover is "unpaid" and tried
// again every pass for RETRY_DAYS, then written off; an account with unpaid
// hours cannot create another database.

import type { Row, Sql } from "../chat/store";
import { APPS_SCHEMA } from "../disk/apps";
import { ensureDbSchema } from "./service";

export const BILLING_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS c0_database_charges (
     app_id         TEXT NOT NULL,
     holder         TEXT NOT NULL,
     hour           INTEGER NOT NULL,
     database_id    TEXT NOT NULL,
     user_id        TEXT NOT NULL,
     db_name        TEXT NOT NULL,
     metered_micros INTEGER NOT NULL DEFAULT 0,
     amount_micros  INTEGER NOT NULL DEFAULT 0,
     status         TEXT NOT NULL,
     reason         TEXT,
     tries          INTEGER NOT NULL DEFAULT 0,
     charged_at     TEXT,
     updated_at     TEXT NOT NULL,
     PRIMARY KEY (app_id, holder, hour)
   )`,
  `CREATE INDEX IF NOT EXISTS idx_c0_database_charges_user ON c0_database_charges(user_id, status)`,
];

/** charged: paid. unpaid: tried, the balance did not cover it (retried). waived: nothing to charge. refused: not charged and never will be (see reason). written_off: unpaid past RETRY_DAYS. */
export type ChargeStatus = "charged" | "unpaid" | "waived" | "refused" | "written_off";

const HOUR_MS = 3_600_000;
const GIB = 2 ** 30;
/** The first hour charged (its start). Hours metered before it were free. */
export const BILLING_SINCE_MS = Date.parse("2026-12-04T17:00:00Z");
/** An unpaid hour is tried again for this long, then written off. */
export const RETRY_DAYS = 7;
/** Disk charged per database at most: the 1 GiB state ceiling plus the container's own layer. */
export const DISK_CAP_GIB = 4;
/** Egress charged per database-hour at most. */
export const EGRESS_CAP_GIB = 20;
/** House rates, micro-USD (node/crates/c0mpute-core/src/apps/usage.rs `Rates::default`). A node asking more is paid these. */
export const HOUSE_RATES = { cpu_hour: 10_000, ram_gib_hour: 2_000, disk_gib_month: 4_000, egress_gib: 10_000 };
export const USAGE_KIND = "apps.usage";

export type MeteredHour = {
  cpu_s: number;
  ram_gib_h: number;
  disk_gib_h: number;
  tx_bytes: number;
  rates: { cpu_hour: number; ram_gib_hour: number; disk_gib_month: number; egress_gib: number };
};
export type Sizing = { memory_mb: number; millicpus: number };

/**
 * What one metered hour costs the owner, micro-USD (rounded down): the
 * report cut to the database's size and to the house rates.
 */
export function billableMicros(r: MeteredHour, size: Sizing): number {
  const cut = (v: number, max: number) => (Number.isFinite(v) && v > 0 ? Math.min(v, max) : 0);
  const rate = (v: number, house: number) => cut(v, house);
  const cpu = (cut(r.cpu_s, (size.millicpus / 1000) * 3600) / 3600) * rate(r.rates.cpu_hour, HOUSE_RATES.cpu_hour);
  const ram = cut(r.ram_gib_h, size.memory_mb / 1024) * rate(r.rates.ram_gib_hour, HOUSE_RATES.ram_gib_hour);
  const disk = (cut(r.disk_gib_h, DISK_CAP_GIB) / 720) * rate(r.rates.disk_gib_month, HOUSE_RATES.disk_gib_month);
  const egress = cut(r.tx_bytes / GIB, EGRESS_CAP_GIB) * rate(r.rates.egress_gib, HOUSE_RATES.egress_gib);
  const total = Math.floor(cpu + ram + disk + egress);
  return Number.isFinite(total) && total > 0 ? total : 0;
}

/** The Infernet idempotency key for one app, holder and hour (hour in unix seconds). */
export const idemKeyFor = (appId: string, holder: string, hourMs: number) => `${USAGE_KIND}:${appId}:${holder}:${Math.floor(hourMs / 1000)}`;

export type ChargeResult = { charged: true; balance_usd: number | null } | { charged: false; reason: string } | { conflict: string } | { error: string };
export type UsageCharger = (
  subject: string,
  body: { idem_key: string; kind: string; cost_usd: number; provider: string; meta: Record<string, unknown> },
) => Promise<ChargeResult>;

/** One hour waiting to be charged: the filed report, its database, and the charge row if it was tried before. */
export type DueHour = MeteredHour & {
  app_id: string;
  holder: string;
  hour: number;
  secs: number;
  metered_micros: number;
  database_id: string;
  user_id: string;
  db_name: string;
  memory_mb: number;
  millicpus: number;
  prior_amount: number | null;
};

export function createBillingStore(sql: Sql, now: () => Date = () => new Date()) {
  let ready: Promise<void> | null = null;
  const ensure = () =>
    (ready ??= (async () => {
      await ensureDbSchema(sql);
      for (const q of [...APPS_SCHEMA, ...BILLING_SCHEMA]) await sql.run(q);
    })().catch((e) => {
      ready = null;
      throw e;
    }));
  const n = (v: unknown) => Number(v) || 0;

  return {
    ensure,

    /** Filed hours of account databases from `sinceMs` on with no final charge yet, oldest first. */
    async due(sinceMs: number, retryFromMs: number, limit: number): Promise<DueHour[]> {
      await ensure();
      const rows = await sql.all(
        `SELECT u.app_id AS app_id, u.holder AS holder, u.hour AS hour, u.secs AS secs, u.cpu_s AS cpu_s, u.ram_gib_h AS ram_gib_h,
                u.disk_gib_h AS disk_gib_h, u.tx_bytes AS tx_bytes, u.rate_cpu_hour AS rate_cpu_hour, u.rate_ram_gib_hour AS rate_ram_gib_hour,
                u.rate_disk_gib_month AS rate_disk_gib_month, u.rate_egress_gib AS rate_egress_gib, u.amount_micros AS metered_micros,
                d.id AS database_id, d.user_id AS user_id, d.name AS db_name, d.memory_mb AS memory_mb, d.millicpus AS millicpus,
                c.amount_micros AS prior_amount, c.status AS prior_status
           FROM app_usage u
           JOIN c0_databases d ON d.app_id = u.app_id
           LEFT JOIN c0_database_charges c ON c.app_id = u.app_id AND c.holder = u.holder AND c.hour = u.hour
          WHERE u.hour >= ? AND (c.status IS NULL OR (c.status = 'unpaid' AND u.hour >= ?))
          ORDER BY u.hour, u.app_id, u.holder
          LIMIT ?`,
        [sinceMs, retryFromMs, limit],
      );
      return rows.map((r: Row) => ({
        app_id: String(r.app_id),
        holder: String(r.holder),
        hour: n(r.hour),
        secs: n(r.secs),
        cpu_s: n(r.cpu_s),
        ram_gib_h: n(r.ram_gib_h),
        disk_gib_h: n(r.disk_gib_h),
        tx_bytes: n(r.tx_bytes),
        rates: { cpu_hour: n(r.rate_cpu_hour), ram_gib_hour: n(r.rate_ram_gib_hour), disk_gib_month: n(r.rate_disk_gib_month), egress_gib: n(r.rate_egress_gib) },
        metered_micros: n(r.metered_micros),
        database_id: String(r.database_id),
        user_id: String(r.user_id),
        db_name: String(r.db_name),
        memory_mb: n(r.memory_mb),
        millicpus: n(r.millicpus),
        prior_amount: r.prior_status == null ? null : n(r.prior_amount),
      }));
    },

    /** File what happened to one hour. A retried hour keeps its first amount and counts the try. */
    async file(h: DueHour, amountMicros: number, status: ChargeStatus, reason: string | null): Promise<void> {
      await ensure();
      const at = now().toISOString();
      await sql.run(
        `INSERT INTO c0_database_charges (app_id, holder, hour, database_id, user_id, db_name, metered_micros, amount_micros, status, reason, tries, charged_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
         ON CONFLICT (app_id, holder, hour) DO UPDATE SET status = excluded.status, reason = excluded.reason, tries = c0_database_charges.tries + 1,
           charged_at = excluded.charged_at, updated_at = excluded.updated_at`,
        [h.app_id, h.holder, h.hour, h.database_id, h.user_id, h.db_name, h.metered_micros, amountMicros, status, reason, status === "charged" ? at : null, at],
      );
    },

    /** Unpaid hours older than `beforeMs` are written off. Returns nothing; counted by the next summary. */
    async writeOff(beforeMs: number): Promise<void> {
      await ensure();
      await sql.run(`UPDATE c0_database_charges SET status = 'written_off', updated_at = ? WHERE status = 'unpaid' AND hour < ?`, [now().toISOString(), beforeMs]);
    },

    /** The CoinPay subject that pays for `userId`, or null (a passkey-only account has none). */
    async subjectFor(userId: string): Promise<string | null> {
      const r = (await sql.all(`SELECT coinpay_sub FROM chat_users WHERE id = ?`, [userId]))[0];
      const s = r?.coinpay_sub;
      return typeof s === "string" && s ? s : null;
    },

    /** Micro-USD an account still owes (unpaid hours not yet written off). */
    async owedMicros(userId: string): Promise<number> {
      await ensure();
      const r = (await sql.all(`SELECT COALESCE(SUM(amount_micros), 0) AS owed FROM c0_database_charges WHERE user_id = ? AND status = 'unpaid'`, [userId]))[0];
      return n(r?.owed);
    },

    /** What one database was charged and still owes, and its newest charged hour. */
    async summary(userId: string, appId: string): Promise<{ charged_micros: number; unpaid_micros: number; hours: number; last_hour: number | null }> {
      await ensure();
      const r = (
        await sql.all(
          `SELECT COALESCE(SUM(CASE WHEN status = 'charged' THEN amount_micros ELSE 0 END), 0) AS charged,
                  COALESCE(SUM(CASE WHEN status = 'unpaid' THEN amount_micros ELSE 0 END), 0) AS unpaid,
                  COALESCE(SUM(CASE WHEN status = 'charged' THEN 1 ELSE 0 END), 0) AS hours,
                  MAX(CASE WHEN status = 'charged' THEN hour ELSE NULL END) AS last_hour
             FROM c0_database_charges WHERE user_id = ? AND app_id = ?`,
          [userId, appId],
        )
      )[0];
      return { charged_micros: n(r?.charged), unpaid_micros: n(r?.unpaid), hours: n(r?.hours), last_hour: r?.last_hour == null ? null : n(r.last_hour) };
    },
  };
}

export type BillingStore = ReturnType<typeof createBillingStore>;

export type BillingDeps = {
  store: BillingStore;
  charge: UsageCharger;
  /** The peer ids the gateway lists as holders of `appId` now, or null when it cannot say. */
  holders: (appId: string) => Promise<string[] | null>;
  now?: () => number;
  sinceMs?: number;
};

export type PassResult = { charged: number; unpaid: number; waived: number; refused: number; deferred: number; charged_micros: number };

export function createDbBilling(d: BillingDeps) {
  const now = d.now ?? (() => Date.now());
  const since = d.sinceMs ?? BILLING_SINCE_MS;

  /** Charge every filed hour that is due. Safe to run from several servers: the charge is idempotent on its key. */
  async function pass(limit = 200): Promise<PassResult> {
    const out: PassResult = { charged: 0, unpaid: 0, waived: 0, refused: 0, deferred: 0, charged_micros: 0 };
    const retryFrom = now() - RETRY_DAYS * 24 * HOUR_MS;
    await d.store.writeOff(retryFrom);
    const due = await d.store.due(since, retryFrom, limit);
    const holdersOf = new Map<string, Promise<string[] | null>>();
    const subjects = new Map<string, Promise<string | null>>();
    const broke = new Set<string>();
    for (const h of due) {
      // A retried hour keeps the amount it was first priced at: the key is bound to it.
      const amount = h.prior_amount ?? billableMicros(h, h);
      if (amount < 1) {
        await d.store.file(h, 0, "waived", "nothing to charge");
        out.waived++;
        continue;
      }
      if (!holdersOf.has(h.app_id)) holdersOf.set(h.app_id, d.holders(h.app_id).catch(() => null));
      const holders = await holdersOf.get(h.app_id)!;
      if (holders === null) {
        out.deferred++; // the gateway could not say; next pass
        continue;
      }
      if (!holders.includes(h.holder)) {
        await d.store.file(h, amount, "refused", "the reporting node is not a holder of this database");
        out.refused++;
        continue;
      }
      if (!subjects.has(h.user_id)) subjects.set(h.user_id, d.store.subjectFor(h.user_id).catch(() => null));
      const subject = await subjects.get(h.user_id)!;
      if (!subject) {
        await d.store.file(h, amount, "unpaid", "no_account");
        out.unpaid++;
        continue;
      }
      // One refusal a pass is enough to know the balance is empty: the rest of
      // that account's hours wait (a new one is filed unpaid so it is owed),
      // instead of one billing call per unpaid hour every pass.
      if (broke.has(h.user_id)) {
        if (h.prior_amount === null) await d.store.file(h, amount, "unpaid", "insufficient_balance");
        out.unpaid++;
        continue;
      }
      const res = await d.charge(subject, {
        idem_key: idemKeyFor(h.app_id, h.holder, h.hour),
        kind: USAGE_KIND,
        cost_usd: amount / 1e6,
        provider: `c0mpute:${h.holder}`,
        meta: { app_id: h.app_id, database: h.db_name, hour: new Date(h.hour).toISOString(), secs: h.secs, cpu_s: round(h.cpu_s), ram_gib_h: round(h.ram_gib_h), disk_gib_h: round(h.disk_gib_h), tx_bytes: h.tx_bytes, metered_micros: h.metered_micros },
      });
      if ("error" in res) {
        out.deferred++; // billing did not answer; the same key is sent again next pass
        continue;
      }
      if ("conflict" in res) {
        await d.store.file(h, amount, "refused", `billing refused the key: ${res.conflict}`.slice(0, 200));
        out.refused++;
        continue;
      }
      if (res.charged) {
        await d.store.file(h, amount, "charged", null);
        out.charged++;
        out.charged_micros += amount;
      } else {
        await d.store.file(h, amount, "unpaid", res.reason.slice(0, 200));
        out.unpaid++;
        broke.add(h.user_id);
      }
    }
    return out;
  }

  return {
    pass,
    owedMicros: (userId: string) => d.store.owedMicros(userId),
    /** The `billing` block of one database's view. */
    async summary(userId: string, appId: string) {
      const s = await d.store.summary(userId, appId);
      return {
        charged_usd: s.charged_micros / 1e6,
        unpaid_usd: s.unpaid_micros / 1e6,
        hours_charged: s.hours,
        last_charged_hour: s.last_hour == null ? null : new Date(s.last_hour).toISOString(),
        since: new Date(since).toISOString(),
      };
    },
  };
}

const round = (v: number) => Math.round(v * 1e6) / 1e6;

export type DbBilling = ReturnType<typeof createDbBilling>;
