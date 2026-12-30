// Cloud GPU rentals in the site's SQLite Cloud database (two-method Sql, so
// tests run on bun:sqlite).

import type { Row, Sql } from "../chat/store";

export const GPU_RENTALS_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS gpu_rentals (
     id                 TEXT PRIMARY KEY,
     user_id            TEXT NOT NULL,
     coinpay_sub        TEXT NOT NULL,
     status             TEXT NOT NULL,
     provider           TEXT NOT NULL,
     provider_offer_id  TEXT NOT NULL,
     instance_ref       TEXT,
     gpu_name           TEXT NOT NULL,
     num_gpus           INTEGER NOT NULL,
     gpu_ram_gb         REAL,
     location           TEXT,
     image              TEXT NOT NULL,
     disk_gb            INTEGER NOT NULL,
     cost_usd_per_hour  REAL NOT NULL,
     price_usd_per_hour REAL NOT NULL,
     max_hours          INTEGER NOT NULL DEFAULT 0,
     hours_paid         INTEGER NOT NULL DEFAULT 0,
     charged_usd        REAL NOT NULL DEFAULT 0,
     ssh_key            TEXT NOT NULL,
     ssh_host           TEXT,
     ssh_port           INTEGER,
     ssh_user           TEXT,
     error              TEXT,
     created_at         TEXT NOT NULL,
     started_at         TEXT,
     paid_until         TEXT,
     ended_at           TEXT,
     updated_at         TEXT NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS idx_gpu_rentals_user ON gpu_rentals(user_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_gpu_rentals_status ON gpu_rentals(status)`,
];

/**
 * creating: rented at the provider, booting, nothing charged. running: up and
 * paid to paid_until. stopping: ended, the provider delete has not gone
 * through yet. stopped / expired / failed: over (the box is deleted).
 */
export type GpuRentalStatus = "creating" | "running" | "stopping" | "stopped" | "expired" | "failed";
export const LIVE: GpuRentalStatus[] = ["creating", "running", "stopping"];

export type GpuRental = {
  id: string;
  user_id: string;
  coinpay_sub: string;
  status: GpuRentalStatus;
  provider: string;
  provider_offer_id: string;
  instance_ref: string | null;
  gpu_name: string;
  num_gpus: number;
  gpu_ram_gb: number | null;
  location: string | null;
  image: string;
  disk_gb: number;
  cost_usd_per_hour: number;
  price_usd_per_hour: number;
  /** The renter's cap in hours; 0 = keep renewing hourly while the balance pays (up to MAX_HOURS). */
  max_hours: number;
  hours_paid: number;
  charged_usd: number;
  ssh_key: string;
  ssh_host: string | null;
  ssh_port: number | null;
  ssh_user: string | null;
  error: string | null;
  created_at: string;
  started_at: string | null;
  paid_until: string | null;
  ended_at: string | null;
  updated_at: string;
};

const COLS = [
  "user_id", "coinpay_sub", "status", "provider", "provider_offer_id", "instance_ref", "gpu_name", "num_gpus", "gpu_ram_gb", "location", "image", "disk_gb",
  "cost_usd_per_hour", "price_usd_per_hour", "max_hours", "hours_paid", "charged_usd", "ssh_key", "ssh_host", "ssh_port", "ssh_user", "error",
  "created_at", "started_at", "paid_until", "ended_at", "updated_at",
] as const;

const s = (v: unknown) => (v === null || v === undefined ? null : String(v));
const n = (v: unknown) => (v === null || v === undefined ? null : Number(v));
const toRental = (r: Row): GpuRental => ({
  id: String(r.id),
  user_id: String(r.user_id),
  coinpay_sub: String(r.coinpay_sub),
  status: String(r.status) as GpuRentalStatus,
  provider: String(r.provider),
  provider_offer_id: String(r.provider_offer_id),
  instance_ref: s(r.instance_ref),
  gpu_name: String(r.gpu_name),
  num_gpus: Number(r.num_gpus),
  gpu_ram_gb: n(r.gpu_ram_gb),
  location: s(r.location),
  image: String(r.image),
  disk_gb: Number(r.disk_gb),
  cost_usd_per_hour: Number(r.cost_usd_per_hour),
  price_usd_per_hour: Number(r.price_usd_per_hour),
  max_hours: Number(r.max_hours ?? 0),
  hours_paid: Number(r.hours_paid ?? 0),
  charged_usd: Number(r.charged_usd ?? 0),
  ssh_key: String(r.ssh_key),
  ssh_host: s(r.ssh_host),
  ssh_port: n(r.ssh_port),
  ssh_user: s(r.ssh_user),
  error: s(r.error),
  created_at: String(r.created_at),
  started_at: s(r.started_at),
  paid_until: s(r.paid_until),
  ended_at: s(r.ended_at),
  updated_at: String(r.updated_at),
});

export function createGpuRentalsStore(sql: Sql) {
  let ready: Promise<void> | null = null;
  const ensure = () =>
    (ready ??= (async () => {
      for (const q of GPU_RENTALS_SCHEMA) await sql.run(q);
    })().catch((e) => {
      ready = null;
      throw e;
    }));
  return {
    async insert(r: GpuRental): Promise<GpuRental> {
      await ensure();
      await sql.run(`INSERT INTO gpu_rentals (id, ${COLS.join(", ")}) VALUES (?, ${COLS.map(() => "?").join(", ")})`, [r.id, ...COLS.map((c) => r[c])]);
      return (await this.get(r.id))!;
    },
    async get(id: string): Promise<GpuRental | null> {
      await ensure();
      const r = await sql.all(`SELECT * FROM gpu_rentals WHERE id = ?`, [id]);
      return r[0] ? toRental(r[0]) : null;
    },
    async forUser(userId: string, limit = 50): Promise<GpuRental[]> {
      await ensure();
      return (await sql.all(`SELECT * FROM gpu_rentals WHERE user_id = ? ORDER BY created_at DESC LIMIT ?`, [userId, limit])).map(toRental);
    },
    /** Every account's rentals, newest first (the house's own board). */
    async latest(limit = 500): Promise<GpuRental[]> {
      await ensure();
      return (await sql.all(`SELECT * FROM gpu_rentals ORDER BY created_at DESC LIMIT ?`, [limit])).map(toRental);
    },

    async withStatus(statuses: GpuRentalStatus[]): Promise<GpuRental[]> {
      await ensure();
      return (await sql.all(`SELECT * FROM gpu_rentals WHERE status IN (${statuses.map(() => "?").join(", ")}) ORDER BY created_at`, statuses)).map(toRental);
    },
    /** Write the changed fields; `expect` (when given) must still be the row's status. Returns null when it was not. */
    async update(id: string, patch: Partial<Omit<GpuRental, "id">>, expect?: GpuRentalStatus[]): Promise<GpuRental | null> {
      await ensure();
      const p = { ...patch, updated_at: patch.updated_at ?? new Date().toISOString() } as Record<string, unknown>;
      const keys = Object.keys(p).filter((k) => (COLS as readonly string[]).includes(k));
      const where = expect?.length ? ` AND status IN (${expect.map(() => "?").join(", ")})` : "";
      // A version stamp tells whether this write landed (SQLite Cloud's run() returns no row count).
      const stamp = `${p.updated_at}#${Math.random().toString(36).slice(2, 10)}`;
      p.updated_at = stamp;
      await sql.run(`UPDATE gpu_rentals SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?${where}`, [...keys.map((k) => p[k] ?? null), id, ...(expect ?? [])]);
      const after = await this.get(id);
      if (!after || after.updated_at !== stamp) return expect?.length ? null : after;
      const clean = stamp.split("#")[0]!;
      await sql.run(`UPDATE gpu_rentals SET updated_at = ? WHERE id = ? AND updated_at = ?`, [clean, id, stamp]);
      return { ...after, updated_at: clean };
    },
  };
}

export type GpuRentalsStore = ReturnType<typeof createGpuRentalsStore>;
