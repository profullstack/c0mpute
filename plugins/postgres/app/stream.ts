// c0mpute db streaming copies (DIP 0047 phase 2): the container side.
//
// With C0MPUTE_REPLICATION=stream in the record, the node runs this image on every holder and
// mounts three directories (see node/crates/c0mpute-core/src/apps/sock.rs):
//
//   /run/c0mpute/pg   the primary's Postgres socket; the node connects here for its followers
//   /run/c0mpute/up   on a follower, the node's socket: a tunnel to the primary's /run/c0mpute/pg
//   /run/c0mpute/io   status.json (written here every 2 s, read by the node and gossiped) and
//                     standbys.json (written by the primary's node: the holders that may ack)
//
// Postgres does the replication itself (physical streaming, hot standby). This file keeps the
// node informed (role, WAL position, each standby's lag) and, on the primary, keeps
// synchronous_standby_names in line with DB_SYNC:
//
//   off     (default) commits never wait for a standby; failover loses at most the replication lag
//   on      commits wait for any one streaming standby; with none streaming for SYNC_GRACE_MS the
//           primary stops waiting ("degraded") rather than stop taking writes
//   strict  commits wait for one of the holders' standbys, always: no standby, no commit (RPO 0)
import { createHmac } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';

const IO = '/run/c0mpute/io';
const STATUS = `${IO}/status.json`;
const STANDBYS = `${IO}/standbys.json`;
const REBOOTSTRAP = '/data/.replication/rebootstrap';
export const SYNC_GRACE_MS = 10_000;
/** A follower that has not streamed for this long starts over from a fresh base backup. */
export const RESTART_AFTER_MS = 10 * 60_000;
const TAG = /^c0_[0-9a-f]{12}$/;

type Sql = { unsafe: (q: string, params?: unknown[]) => Promise<any> } & ((strings: TemplateStringsArray, ...v: unknown[]) => Promise<any>);

export type SyncMode = 'off' | 'on' | 'strict';
export function syncMode(raw: string | undefined): SyncMode {
  return raw === 'on' || raw === 'strict' ? raw : 'off';
}

/** Standby tags the node wrote, validated (anything else is ignored). */
export function parseStandbys(text: string | null): string[] {
  if (!text) return [];
  try {
    const names = JSON.parse(text)?.names;
    return Array.isArray(names) ? [...new Set(names.filter((n: unknown) => typeof n === 'string' && TAG.test(n)) as string[])].sort() : [];
  } catch {
    return [];
  }
}

/**
 * The synchronous_standby_names a primary should have.
 * holders: tags of the app's other holders (from the node); streaming: tags of standbys streaming
 * now; noStreamFor: ms since any holder's standby last streamed (Infinity if never).
 */
export function syncSetting(mode: SyncMode, holders: string[], streaming: string[], noStreamFor: number): { value: string; state: 'off' | 'on' | 'strict' | 'degraded' } {
  const list = (names: string[]) => `ANY 1 (${names.map((n) => `"${n}"`).join(', ')})`;
  if (mode === 'off') return { value: '', state: 'off' };
  if (mode === 'strict') return holders.length ? { value: list(holders), state: 'strict' } : { value: '', state: 'degraded' };
  const live = streaming.filter((n) => holders.includes(n));
  if (holders.length && (live.length || noStreamFor < SYNC_GRACE_MS)) return { value: list(holders), state: 'on' };
  return { value: '', state: 'degraded' };
}

/** HMAC of POSTGRES_PASSWORD: the replication role's password, the same on every copy. */
export function replicationPassword(): string {
  return createHmac('sha256', process.env.POSTGRES_PASSWORD ?? '').update('c0mpute-repl').digest('hex');
}

/** Primary: the role followers log in as over the tunnel (pg_hba lets it do replication only). */
export async function ensureReplicationRole(db: Sql): Promise<void> {
  const pw = replicationPassword().replace(/'/g, "''");
  await db.unsafe(`DO $$ BEGIN
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'c0mpute_repl') THEN CREATE ROLE c0mpute_repl; END IF;
  END $$`);
  await db.unsafe(`ALTER ROLE c0mpute_repl WITH LOGIN REPLICATION NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD '${pw}'`);
}

export async function resetSyncStandbys(db: Sql): Promise<void> {
  await db.unsafe(`ALTER SYSTEM RESET synchronous_standby_names`);
  await db.unsafe(`SELECT pg_reload_conf()`);
}

/** What /v1/info and status.json say about this copy. */
export async function streamStatus(db: Sql, role: 'primary' | 'standby'): Promise<any> {
  if (role === 'standby') {
    const [r] = await db.unsafe(`SELECT pg_last_wal_replay_lsn()::text AS lsn,
      COALESCE((SELECT status = 'streaming' FROM pg_stat_wal_receiver LIMIT 1), false) AS streaming,
      greatest(0, extract(epoch FROM now() - pg_last_xact_replay_timestamp()))::float8 AS replay_delay_secs`);
    return { role, lsn: r.lsn ?? '0/0', streaming: !!r.streaming, replay_delay_secs: r.replay_delay_secs };
  }
  const [w] = await db.unsafe(`SELECT pg_current_wal_lsn()::text AS lsn, current_setting('synchronous_standby_names') AS sync_names`);
  const standbys = await db.unsafe(`SELECT application_name AS name, state, sync_state, replay_lsn::text AS replay_lsn,
      (extract(epoch FROM replay_lag) * 1000)::bigint AS replay_lag_ms
    FROM pg_stat_replication WHERE replay_lsn IS NOT NULL ORDER BY application_name`);
  return {
    role,
    lsn: w.lsn,
    sync: syncState,
    sync_names: w.sync_names,
    standbys: [...standbys].map((s: any) => ({
      name: s.name, state: s.state, sync_state: s.sync_state, replay_lsn: s.replay_lsn ?? '0/0',
      replay_lag_ms: s.replay_lag_ms == null ? null : Number(s.replay_lag_ms),
    })),
  };
}

let syncState: 'off' | 'on' | 'strict' | 'degraded' = 'off';
let lastStreamed = 0;
let lastValue: string | null = null;

function writeStatus(st: any): void {
  try {
    if (!existsSync(IO)) mkdirSync(IO, { recursive: true });
    const tmp = `${STATUS}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ ...st, at: Date.now() }));
    renameSync(tmp, STATUS);
  } catch (e) {
    console.error(`stream: cannot write ${STATUS}: ${(e as Error).message}`);
  }
}

async function primaryTick(db: Sql): Promise<void> {
  const mode = syncMode(process.env.DB_SYNC);
  let holders: string[] = [];
  try {
    holders = parseStandbys(existsSync(STANDBYS) ? readFileSync(STANDBYS, 'utf8') : null);
  } catch {}
  // Older holders run pg_basebackup with the standby's application_name.
  // Its WAL sender says streaming but never reports a replay position.
  const rows = await db.unsafe(`SELECT application_name AS name FROM pg_stat_replication
    WHERE state = 'streaming' AND replay_lsn IS NOT NULL AND replay_lsn > '0/0'::pg_lsn`);
  const streaming = [...rows].map((r: any) => r.name as string);
  if (streaming.some((n) => holders.includes(n))) lastStreamed = Date.now();
  const want = syncSetting(mode, holders, streaming, lastStreamed ? Date.now() - lastStreamed : Infinity);
  if (want.value !== lastValue) {
    // ALTER SYSTEM takes no parameters; the value is built only from validated tags.
    await db.unsafe(`ALTER SYSTEM SET synchronous_standby_names = '${want.value}'`);
    await db.unsafe(`SELECT pg_reload_conf()`);
    if (lastValue !== null || want.value) console.error(`stream: synchronous_standby_names = '${want.value}' (${want.state})`);
    lastValue = want.value;
  }
  syncState = want.state;
  writeStatus(await streamStatus(db, 'primary'));
}

let notStreamingSince = 0;
async function standbyTick(db: Sql): Promise<void> {
  const st = await streamStatus(db, 'standby');
  writeStatus(st);
  if (st.streaming) {
    notStreamingSince = 0;
    return;
  }
  notStreamingSince ||= Date.now();
  // Not streaming for a long time while the node keeps this follower: its history may have
  // forked from the new primary's (it replayed past the point the new primary was promoted at).
  // Start over from a fresh base backup: entrypoint.sh takes it, the node restarts the container.
  if (Date.now() - notStreamingSince > RESTART_AFTER_MS) {
    console.error('stream: not streaming for 10 minutes; restarting from a fresh base backup');
    writeFileSync(REBOOTSTRAP, `${new Date().toISOString()} not streaming`);
    process.exit(3);
  }
}

export function startStreamLoops(db: Sql, role: 'primary' | 'standby'): void {
  const tick = role === 'primary' ? primaryTick : standbyTick;
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      await tick(db);
    } catch (e) {
      console.error(`stream (${role}): ${(e as Error).message}`);
    } finally {
      running = false;
    }
  };
  void run();
  setInterval(run, 2000);
}
