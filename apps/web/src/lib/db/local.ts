// The site's database as a local SQLite file (DATABASE_PATH), self-hosted on
// the box that serves c0mpute.com: no third-party database, no DB port, no
// network hop that can drop ("SQLiteCloudError: Server ended the connection").
//
// `next start` runs on Bun in our image, so bun:sqlite is there. It is loaded
// through createRequire so the Next bundler never tries to resolve it.
import { createRequire } from "node:module";
import type { Sql } from "../chat/store";

type BunStatement = { all(...p: unknown[]): Record<string, unknown>[]; run(...p: unknown[]): unknown };
type BunDatabase = { query(q: string): BunStatement; exec(q: string): void; close(): void };

const handles = new Map<string, BunDatabase>();

/** Open (once per path) a WAL-mode SQLite file. */
export function openLocal(path: string): BunDatabase {
  const have = handles.get(path);
  if (have) return have;
  const { Database } = createRequire(import.meta.url)("bun:sqlite") as { Database: new (p: string, o?: { create?: boolean }) => BunDatabase };
  const db = new Database(path, { create: true });
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL");
  // A deploy overlaps the old and new process for a moment: wait, don't fail.
  db.exec("PRAGMA busy_timeout = 10000");
  db.exec("PRAGMA foreign_keys = OFF");
  handles.set(path, db);
  return db;
}

// Queries run on worker threads, never on the server's own: bun:sqlite is
// synchronous, and one operator P&L query over the job ledger takes seconds.
// On 2026-12-30 that froze every page until the health check restarted the app.
//
// One writer keeps writes in order. Reads run beside it (WAL) in two lanes, so
// reports over the big ledgers can only ever wait for each other.
const WORKER = `
const { parentPort, workerData } = require("node:worker_threads");
const { Database } = require("bun:sqlite");
const db = new Database(workerData.path, workerData.readonly ? { readonly: true } : { create: true });
db.exec("PRAGMA busy_timeout = 10000");
db.exec("PRAGMA cache_size = -65536");
if (!workerData.readonly) for (const q of ["PRAGMA journal_mode = WAL", "PRAGMA synchronous = NORMAL", "PRAGMA foreign_keys = OFF"]) db.exec(q);
parentPort.on("message", ({ id, q, p, all }) => {
  try {
    let rows;
    if (all) rows = db.query(q).all(...p).map((r) => ({ ...r }));
    else if (p.length) db.query(q).run(...p);
    else db.exec(q);
    parentPort.postMessage({ id, rows });
  } catch (e) {
    parentPort.postMessage({ id, error: { message: String(e?.message ?? e), code: e?.code, errno: e?.errno } });
  }
});
`;

type Reply = { id: number; rows?: Record<string, unknown>[]; error?: { message: string; code?: string; errno?: number } };
type Job = { id: number; q: string; p: unknown[]; all: boolean; done: (rows: Record<string, unknown>[]) => void; fail: (e: Error) => void };

/** Threads that take the next job as each comes free. */
function lane(path: string, size: number, readonly: boolean) {
  const { Worker } = createRequire(import.meta.url)("node:worker_threads") as typeof import("node:worker_threads");
  const queue: Job[] = [];
  let next = 1;
  const slots = Array.from({ length: size }, () => ({ worker: null as InstanceType<typeof Worker> | null, job: null as Job | null }));
  type Slot = (typeof slots)[number];

  const drop = (slot: Slot, e: Error) => {
    slot.worker = null;
    const job = slot.job;
    slot.job = null;
    job?.fail(e);
    pump();
  };
  const start = (slot: Slot) => {
    const w = new Worker(WORKER, { eval: true, workerData: { path, readonly } });
    w.unref();
    w.on("message", (m: Reply) => {
      const job = slot.job;
      if (!job || job.id !== m.id) return;
      slot.job = null;
      if (m.error) job.fail(Object.assign(new Error(m.error.message), { code: m.error.code, errno: m.error.errno }));
      else job.done(m.rows ?? []);
      pump();
    });
    // A dead thread fails the job it held; the next job starts a new one.
    w.on("error", (e: Error) => slot.worker === w && drop(slot, e));
    w.on("exit", () => slot.worker === w && drop(slot, new Error("database thread stopped")));
    slot.worker = w;
    return w;
  };
  function pump() {
    for (const slot of slots) {
      if (!queue.length) return;
      if (slot.job) continue;
      const job = queue.shift()!;
      slot.job = job;
      (slot.worker ?? start(slot)).postMessage({ id: job.id, q: job.q, p: job.p, all: job.all });
    }
  }
  return (q: string, p: unknown[], all: boolean) =>
    new Promise<Record<string, unknown>[]>((done, fail) => {
      queue.push({ id: next++, q, p, all, done, fail });
      pump();
    });
}

/** Reports over the ledgers that hold millions of rows. A lookup by job id is not one. */
const isReport = (q: string) => /\b(node_jobs|market_usage|disk_dues)\b/.test(q) && !/\bjob_id\s*(=\s*\?|IN\s*\()/i.test(q);
const isRead = (q: string) => /^\s*(SELECT|WITH)\b/i.test(q) && !/\b(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(q);

type Lanes = Record<"write" | "read" | "report", ReturnType<typeof lane>> & { reports: Map<string, Promise<Record<string, unknown>[]>> };
const lanes = new Map<string, Lanes>();
function lanesFor(path: string): Lanes {
  let l = lanes.get(path);
  if (!l) {
    openLocal(path); // makes the file and turns WAL on before a read-only thread opens it
    l = { write: lane(path, 1, false), read: lane(path, 3, true), report: lane(path, 2, true), reports: new Map() };
    lanes.set(path, l);
  }
  return l;
}

/** The Sql shape every store takes, over a local file. */
export function localSql(path: string): Sql {
  // bun:sqlite refuses `undefined`; the cloud driver bound it as NULL.
  const bind = (p: unknown[] = []) => p.map((v) => (v === undefined ? null : v));
  return {
    all: async (q, p = []) => {
      const l = lanesFor(path);
      const params = bind(p as unknown[]);
      if (!isRead(q)) return l.write(q, params, true);
      if (!isReport(q)) return l.read(q, params, true);
      // The same report asked for twice at once is computed once.
      const key = JSON.stringify([q, params]);
      let running = l.reports.get(key);
      if (!running) {
        running = l.report(q, params, true).finally(() => l.reports.delete(key));
        l.reports.set(key, running);
      }
      return (await running).map((row) => ({ ...row }));
    },
    // No parameters: exec, which runs every statement in the string (the
    // cloud driver did; query() compiles only the first).
    run: async (q, p = []) => void (await lanesFor(path).write(q, bind(p as unknown[]), false)),
  };
}
