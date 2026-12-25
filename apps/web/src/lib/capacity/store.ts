// The public capacity log: what every node said it had free, and what real
// jobs showed, every five minutes. Written by the site (recorder.ts), read by
// /capacity and /api/capacity. Only what /nodes already shows goes in.
//
// Five-minute rows are kept for a week, one an hour after that, for good.
// Written against the two-method Sql interface so tests run on bun:sqlite.
import type { Sql } from "../chat/store";
import type { NodeRow } from "../nodes-core";

export const EVERY_S = 300;
export const FINE_S = 7 * 86_400;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS capacity_log (
     at INTEGER NOT NULL, node TEXT NOT NULL, class TEXT, cores INTEGER, ram_bytes INTEGER,
     load REAL, ram_free INTEGER, disk_free INTEGER, down_bps INTEGER, jobs INTEGER,
     vram_total INTEGER, vram_free INTEGER, gpu_busy INTEGER,
     jobs_done INTEGER, jobs_failed INTEGER, vs_promise REAL, up_bps INTEGER,
     PRIMARY KEY (node, at)
   )`,
  `CREATE INDEX IF NOT EXISTS idx_capacity_log_at ON capacity_log(at)`,
];

export const COLUMNS = ["at", "node", "class", "cores", "ram_bytes", "load", "ram_free", "disk_free", "down_bps", "jobs", "vram_total", "vram_free", "gpu_busy", "jobs_done", "jobs_failed", "vs_promise", "up_bps"] as const;
export type LogRow = { [K in (typeof COLUMNS)[number]]: string | number | null };
export type NetworkPoint = { at: number; nodes: number; cores_free: number; ram_free: number; vram_free: number; disk_free: number; jobs: number };

/** A board row as a log row; null when the node does not publish its capacity. */
export function logRow(n: NodeRow, at: number): LogRow | null {
  const l = n.live;
  if (!l) return null;
  const v = n.verified;
  return {
    at, node: n.id, class: n.class, cores: n.cores ?? null, ram_bytes: n.ram_bytes ?? null,
    load: l.load, ram_free: l.ram_free_bytes ?? null, disk_free: l.disk_free_bytes ?? null, down_bps: l.down_bytes_per_s ?? null, jobs: l.jobs ?? null,
    vram_total: l.gpu?.vram_total_bytes ?? null, vram_free: l.gpu?.vram_free_bytes ?? null, gpu_busy: l.gpu?.busy_pct ?? null,
    jobs_done: v?.jobs ?? null, jobs_failed: v?.failed ?? null, vs_promise: v?.vs_promise ?? null, up_bps: v?.up_bytes_per_s ?? null,
  };
}

export function createCapacityStore(sql: Sql) {
  let ready: Promise<void> | null = null;
  const init = () =>
    (ready ??= (async () => {
      for (const q of SCHEMA) await sql.run(q);
    })().catch((e) => {
      ready = null;
      throw e;
    }));
  const cols = COLUMNS.join(", ");

  return {
    /** Log one moment. A second server recording the same five minutes changes nothing. */
    async record(nodes: NodeRow[], nowMs = Date.now()): Promise<number> {
      const at = Math.floor(nowMs / 1000 / EVERY_S) * EVERY_S;
      const rows = nodes.map((n) => logRow(n, at)).filter((r): r is LogRow => r !== null);
      if (!rows.length) return 0;
      await init();
      for (let i = 0; i < rows.length; i += 40) {
        const part = rows.slice(i, i + 40);
        await sql.run(
          `INSERT OR IGNORE INTO capacity_log (${cols}) VALUES ${part.map(() => `(${COLUMNS.map(() => "?").join(", ")})`).join(", ")}`,
          part.flatMap((r) => COLUMNS.map((c) => r[c])),
        );
      }
      return rows.length;
    },

    /** Keep one row an hour once the fine ones are a week old. */
    async thin(nowMs = Date.now()): Promise<void> {
      await init();
      await sql.run(`DELETE FROM capacity_log WHERE at < ? AND at % 3600 != 0`, [Math.floor(nowMs / 1000) - FINE_S]);
    },

    /** The network's totals at each logged moment, oldest first. */
    async network(sinceS: number): Promise<NetworkPoint[]> {
      await init();
      const rows = await sql.all(
        `SELECT at, COUNT(*) AS nodes, SUM(COALESCE(cores, 0) * MAX(0, 1 - load)) AS cores_free, SUM(COALESCE(ram_free, 0)) AS ram_free,
                SUM(COALESCE(vram_free, 0)) AS vram_free, SUM(COALESCE(disk_free, 0)) AS disk_free, SUM(COALESCE(jobs, 0)) AS jobs
         FROM capacity_log WHERE at >= ? GROUP BY at ORDER BY at`,
        [sinceS],
      );
      return rows.map((r) => ({ at: Number(r.at), nodes: Number(r.nodes), cores_free: Math.round(Number(r.cores_free) * 10) / 10, ram_free: Number(r.ram_free), vram_free: Number(r.vram_free), disk_free: Number(r.disk_free), jobs: Number(r.jobs) }));
    },

    /** Raw rows, newest first, `node` only when given. */
    async rows(sinceS: number, node: string | null, limit: number): Promise<LogRow[]> {
      await init();
      const where = node ? "at >= ? AND node = ?" : "at >= ?";
      const rows = await sql.all(`SELECT ${cols} FROM capacity_log WHERE ${where} ORDER BY at DESC, node LIMIT ?`, node ? [sinceS, node, limit] : [sinceS, limit]);
      return rows.map((r) => Object.fromEntries(COLUMNS.map((c) => [c, (r[c] ?? null) as string | number | null])) as LogRow);
    },
  };
}
export type CapacityStore = ReturnType<typeof createCapacityStore>;
