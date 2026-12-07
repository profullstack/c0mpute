// c0mpute db WAL archive and point-in-time restore: the container side (DIP 0047 phase 2, #782).
//
// Archive (C0MPUTE_WAL_ARCHIVE=1 on a streaming database): Postgres' archive_command (archive.sh)
// hands each finished WAL segment to the node through /run/c0mpute/arch, and this file takes a
// base backup there on a schedule (DB_BASE_BACKUP_HOURS, default 24, and at once when there is
// none yet). The node moves both into encrypted c0mpute storage (apps/archive.rs).
//
// Restore (`c0mpute db restore <db> --to <time> --as <new>`): the owner's CLI reads the archive,
// creates the new database, and stages the base backup and the WAL it needs here:
//
//   POST /v1/restore/begin   {target, force?}            only on an empty database (or force)
//   POST /v1/restore/file?name=base.tar|wal/<file>&offset=N   raw bytes, in order, resumable
//   POST /v1/restore/finish  {files: {name: bytes}}        checks sizes, then restarts the container
//
// entrypoint.sh then swaps the data directory for the base backup and recovers to the target with
// that WAL (recovery_target_time, then promote). /v1/info shows the restore's state.
import { chmodSync, closeSync, existsSync, ftruncateSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';

export const ARCH = '/run/c0mpute/arch';
export const RESTORE = '/data/.restore';
const LAST_BASE = '/data/.replication/last-base';
const FILE_NAME = /^(base\.tar|wal\/(?:[0-9A-F]{24}|[0-9A-F]{8}\.history))$/;

type Sql = { unsafe: (q: string, p?: unknown[]) => Promise<any> };

export class RestoreError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

/** A base backup is due: none waiting for the node, and the last one older than the interval. */
export function baseDue(now: number, lastBase: number | null, pendingBase: boolean, hours: number): boolean {
  if (pendingBase) return false;
  return lastBase === null || now - lastBase >= Math.max(1, hours) * 3600;
}

/** The staged file name, checked (no paths outside the restore directory). */
export function stagedName(raw: string | null): string {
  if (!raw || !FILE_NAME.test(raw)) throw new RestoreError(400, 'name is base.tar or wal/<segment or history file>');
  return raw;
}

/** A restore target: an ISO time or unix seconds, not in the future. */
export function parseTarget(raw: unknown, now = Date.now()): string {
  if (raw === 'latest') return 'latest'; // everything archived, no target
  const ms = typeof raw === 'number' ? raw * 1000 : typeof raw === 'string' ? Date.parse(raw) : NaN;
  if (!Number.isFinite(ms)) throw new RestoreError(400, 'target is an ISO 8601 time or unix seconds');
  if (ms > now + 60_000) throw new RestoreError(400, 'target is in the future');
  // recovery_target_time does not take the ISO 'T' form: "2026-12-07 09:30:00.000+00".
  return new Date(ms).toISOString().replace('T', ' ').replace('Z', '+00');
}

async function takeBase(): Promise<void> {
  const db = (globalThis as any).__c0db as Sql;
  const [w] = await db.unsafe(`SELECT pg_walfile_name(pg_current_wal_lsn()) AS start`);
  const now = Math.floor(Date.now() / 1000);
  const name = `base-${now}-${w.start}.tar`;
  const part = `${ARCH}/${name}.part`;
  const proc = Bun.spawn(['pg_basebackup', '-h', '127.0.0.1', '-U', 'postgres', '-D', '-', '-Ft', '-X', 'fetch', '-c', 'fast', '-l', `c0mpute archive ${now}`], {
    stdout: Bun.file(part), stderr: 'pipe', env: { ...process.env, PGPASSWORD: process.env.POSTGRES_PASSWORD ?? '' },
  });
  const code = await proc.exited;
  if (code !== 0) {
    rmSync(part, { force: true });
    throw new Error(`pg_basebackup exited ${code}: ${(await new Response(proc.stderr).text()).slice(0, 300)}`);
  }
  chmodSync(part, 0o644); // the node reads it as its own user
  renameSync(part, `${ARCH}/${name}`);
  writeFileSync(LAST_BASE, String(now));
  console.error(`archive: base backup ${name} (${statSync(`${ARCH}/${name}`).size} bytes) handed to the node`);
}

/** Primary with the archive on: a base backup whenever one is due. */
export function startBaseBackups(db: Sql): void {
  (globalThis as any).__c0db = db;
  const hours = Number(process.env.DB_BASE_BACKUP_HOURS || 24);
  let running = false;
  const tick = async () => {
    if (running || !existsSync(ARCH)) return;
    running = true;
    try {
      const pending = readdirSync(ARCH).some((f) => f.startsWith('base-'));
      const last = existsSync(LAST_BASE) ? Number(readFileSync(LAST_BASE, 'utf8')) || null : null;
      if (baseDue(Math.floor(Date.now() / 1000), last, pending, hours)) await takeBase();
    } catch (e) {
      console.error(`archive: ${(e as Error).message}`);
    } finally {
      running = false;
    }
  };
  setTimeout(tick, 5000);
  setInterval(tick, 60_000);
}

const EMPTY_SQL = `SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace s ON s.oid = c.relnamespace
  WHERE c.relkind IN ('r', 'p') AND s.nspname NOT IN ('pg_catalog', 'information_schema', 'topology')
    AND s.nspname NOT LIKE 'pg\\_toast%' AND c.relname <> 'c0mpute_collections'
    AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')`;

export async function restoreBegin(db: Sql, b: any): Promise<any> {
  const target = parseTarget(b?.target);
  if (b?.force !== true) {
    const [r] = await db.unsafe(EMPTY_SQL);
    if (r.n > 0) throw new RestoreError(409, `this database has ${r.n} table(s); a restore replaces everything (pass force: true)`);
  }
  // Empty it, not remove it: /data belongs to root, entrypoint.sh made this directory.
  mkdirSync(RESTORE, { recursive: true, mode: 0o700 });
  for (const f of readdirSync(RESTORE)) rmSync(`${RESTORE}/${f}`, { recursive: true, force: true });
  mkdirSync(`${RESTORE}/wal`, { recursive: true, mode: 0o700 });
  writeFileSync(`${RESTORE}/target`, target);
  return { ok: true, target };
}

export function restoreFile(name: string, offset: number, bytes: Uint8Array): { size: number } {
  if (!existsSync(`${RESTORE}/target`)) throw new RestoreError(409, 'no restore begun (POST /v1/restore/begin)');
  if (!Number.isInteger(offset) || offset < 0) throw new RestoreError(400, 'offset must be a whole number');
  const path = `${RESTORE}/${name}`;
  const size = existsSync(path) ? statSync(path).size : 0;
  if (offset > size) throw new RestoreError(409, `offset ${offset} is past what arrived (${size})`);
  const fd = openSync(path, existsSync(path) ? 'r+' : 'w', 0o600);
  try {
    ftruncateSync(fd, offset); // a retried part overwrites, never duplicates
    writeSync(fd, bytes, 0, bytes.byteLength, offset);
  } finally {
    closeSync(fd);
  }
  return { size: offset + bytes.byteLength };
}

export function restoreFinish(b: any): any {
  if (!existsSync(`${RESTORE}/target`)) throw new RestoreError(409, 'no restore begun');
  const files = b?.files;
  if (!files || typeof files !== 'object' || typeof files['base.tar'] !== 'number') throw new RestoreError(400, 'files must give the size of base.tar and each WAL file');
  for (const [name, want] of Object.entries(files)) {
    stagedName(name);
    const got = existsSync(`${RESTORE}/${name}`) ? statSync(`${RESTORE}/${name}`).size : -1;
    if (got !== want) throw new RestoreError(409, `${name} is ${got} bytes here, ${want} expected`);
  }
  writeFileSync(`${RESTORE}/ready`, '');
  // The container exits; the node starts it again and entrypoint.sh recovers.
  setTimeout(() => process.exit(0), 500);
  return { ok: true, restarting: true, target: readFileSync(`${RESTORE}/target`, 'utf8') };
}

/** After a restore's recovery: drop the recovery settings, keep a note of what happened. */
export async function restoreCleanup(db: Sql): Promise<void> {
  if (!existsSync(`${RESTORE}/recovering`)) return;
  for (const k of ['restore_command', 'recovery_target_time', 'recovery_target_action', 'recovery_target_timeline']) {
    await db.unsafe(`ALTER SYSTEM RESET ${k}`);
  }
  await db.unsafe(`SELECT pg_reload_conf()`);
  const target = existsSync(`${RESTORE}/target`) ? readFileSync(`${RESTORE}/target`, 'utf8') : null;
  rmSync(`${RESTORE}/wal`, { recursive: true, force: true });
  rmSync(`${RESTORE}/recovering`, { force: true });
  // The data directory is another database now: its archive needs a base backup of it.
  rmSync(LAST_BASE, { force: true });
  writeFileSync(`${RESTORE}/done`, JSON.stringify({ target, finished: new Date().toISOString() }));
  console.error(`restore: recovered to ${target} and promoted`);
}

export function restoreState(): any {
  if (existsSync(`${RESTORE}/done`)) return { state: 'restored', ...JSON.parse(readFileSync(`${RESTORE}/done`, 'utf8')) };
  if (existsSync(`${RESTORE}/recovering`)) return { state: 'recovering' };
  if (existsSync(`${RESTORE}/target`)) return { state: 'staging', target: readFileSync(`${RESTORE}/target`, 'utf8') };
  return null;
}
