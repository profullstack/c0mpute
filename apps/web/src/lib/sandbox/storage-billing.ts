// Snapshot storage pricing (DIP 0055): each account's sandbox snapshots
// (the gzipped /work of every sandbox it owns) are free up to 1 GiB in total,
// then $0.10 per GiB-month for what is over.
//
// Metered daily: once per UTC day, an account over the free GiB is charged
// one day of its excess at the current size, (bytes - 1 GiB) / 1 GiB x $0.10
// / 30, as one idempotent house charge (`sbxstore:<user id>:<YYYY-MM-DD>`,
// kind `sandbox.storage`). A day that cannot be charged (no CoinPay account,
// no balance) is skipped, not carried over; nothing is deleted for it.

import type { Sql } from "../chat/store";
import type { Charger } from "../rentals/service";

export const GIB = 1024 ** 3;
/** Snapshot bytes free per account (all its sandboxes together). */
export const SNAPSHOT_FREE_BYTES = GIB;
/** The price for snapshot bytes over the free GiB. */
export const SNAPSHOT_USD_PER_GIB_MONTH = 0.1;
/** A GiB-month is charged as 30 daily parts. */
export const BILLING_DAYS_PER_MONTH = 30;

const round6 = (n: number) => Math.round(n * 1e6) / 1e6;

/** One day of storage for an account holding `bytes` of snapshots in total. */
export function snapshotDailyUsd(bytes: number): number {
  const over = Math.max(0, bytes - SNAPSHOT_FREE_BYTES);
  return round6((over / GIB) * (SNAPSHOT_USD_PER_GIB_MONTH / BILLING_DAYS_PER_MONTH));
}

/** A month (30 days) of storage at `bytes`, for display. */
export const snapshotMonthlyUsd = (bytes: number) => round6((Math.max(0, bytes - SNAPSHOT_FREE_BYTES) / GIB) * SNAPSHOT_USD_PER_GIB_MONTH);

export const storagePricing = () => ({ free_bytes: SNAPSHOT_FREE_BYTES, usd_per_gib_month: SNAPSHOT_USD_PER_GIB_MONTH, metered: "daily, on the total over the free bytes" });

/** Stored bytes per account: the off-row snapshot size, else the inline (v1) base64 snapshot's decoded size. */
const BYTES_SQL = `SELECT user_id, SUM(COALESCE(snapshot_bytes, LENGTH(snapshot) * 3 / 4)) AS bytes FROM sandboxes GROUP BY user_id`;

export type StorageBillingDeps = {
  sql: Sql;
  charge: Charger;
  /** The CoinPay sub charges go to, by c0mpute user id (null: cannot be charged). */
  subFor: (userId: string) => Promise<string | null>;
  now?: () => number;
};

export function createStorageBilling(d: StorageBillingDeps) {
  const now = d.now ?? Date.now;
  let doneDay: string | null = null;
  return {
    /** An account's stored snapshot bytes and what they cost a month. */
    async usage(userId: string) {
      const r = await d.sql.all(`SELECT SUM(COALESCE(snapshot_bytes, LENGTH(snapshot) * 3 / 4)) AS bytes FROM sandboxes WHERE user_id = ?`, [userId]);
      const bytes = Number(r[0]?.bytes ?? 0) || 0;
      return { bytes, ...storagePricing(), usd_per_month: snapshotMonthlyUsd(bytes) };
    },

    /** Charge today's storage to every account over the free GiB (idempotent per account per UTC day). */
    async run(): Promise<{ day: string; accounts: number; charged: number; usd: number }> {
      const day = new Date(now()).toISOString().slice(0, 10);
      const out = { day, accounts: 0, charged: 0, usd: 0 };
      if (doneDay === day) return out;
      const rows = await d.sql.all(BYTES_SQL);
      for (const r of rows) {
        const usd = snapshotDailyUsd(Number(r.bytes ?? 0) || 0);
        if (usd <= 0) continue;
        out.accounts++;
        const user = String(r.user_id);
        const sub = await d.subFor(user).catch(() => null);
        if (!sub) continue;
        const res = await d.charge(sub, { idem_key: `sbxstore:${user}:${day}`, kind: "sandbox.storage", cost_usd: usd, meta: { c0mpute_user: user, day, bytes: Number(r.bytes), free_bytes: SNAPSHOT_FREE_BYTES, usd_per_gib_month: SNAPSHOT_USD_PER_GIB_MONTH } });
        if ("charged" in res && res.charged) {
          out.charged++;
          out.usd = round6(out.usd + usd);
        }
      }
      doneDay = day;
      return out;
    },
  };
}

export type StorageBilling = ReturnType<typeof createStorageBilling>;
