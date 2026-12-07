// c0mpute db HTTP API: PostgreSQL 17 + pgvector + PostGIS behind one Bearer token.
//
// The c0mpute app gateway carries HTTP only (700 KiB request, 5 MiB response, 15 s), so this is the
// door to the database until the TCP endpoint lands (dips/0047, phase 2). Postgres itself listens on
// 127.0.0.1 inside the container.
//
//   GET    /health                              200 when Postgres answers (no auth; the app probe)
//   GET    /v1/replication/info                 primary: incarnation, current WAL segment (owner token)
//   POST   /v1/replication/basebackup           primary: start (or reuse) a base backup for a replica
//   GET    /v1/replication/basebackup/:id[/data?offset&len]      its state, then its bytes in ranges
//   GET    /v1/replication/:incarnation/wal/:segment?gz=1&offset&len   one finished WAL segment
//          (read replicas: DB_REPLICATION=1 here, DB_ROLE=replica there; see replica.ts and
//          dips/0047 phase 1c. A replica serves /v1/info, /v1/sql and collection queries only.)
//          Streaming copies (C0MPUTE_REPLICATION=stream, DIP 0047 phase 2): the node runs this
//          container on every holder, C0MPUTE_ROLE=primary on one and standby on the rest, and
//          carries Postgres streaming replication between them (see stream.ts). A standby serves
//          /v1/info, /v1/sql (read-only) and collection queries, like a read replica.
//   POST   /v1/restore/begin, /v1/restore/file, /v1/restore/finish: stage a point-in-time restore
//          (owner token, empty database; see pitr.ts and `c0mpute db restore`)
//   GET    /v1/info                             version, pgvector, size, connections, collections
//   POST   /v1/sql             {query, params?} -> {rows, count}   (params bind as $1..$n)
//          {statements: [{query, params?}, ...], readOnly?} -> {results: [...]}: one transaction (tx.ts)
//   POST   /v1/tx, /v1/tx/:id/sql, /v1/tx/:id/commit, /v1/tx/:id/rollback: a transaction across
//          calls, pinned to one connection, rolled back when idle (tx.ts)
//          {query, params?, readOnly: true, maxRows?, timeoutMs?} -> {rows, count, truncated}:
//          one statement, run as the read-only role c0mpute_ro in a READ ONLY transaction
//          (for agent layers such as agent.database.pit.world; see docs/postgres.md)
//   GET    /v1/collections                      -> [{name, dim, metric, count}]
//   POST   /v1/collections/:name {dim, metric?} create (metric cosine|l2|ip, HNSW index)
//   DELETE /v1/collections/:name                drop
//   POST   /v1/collections/:name/upsert {items:[{id, vector, text?, metadata?}]}
//          (creates the collection on first use, dim = vector length, cosine)
//   POST   /v1/collections/:name/query  {vector, k?, filter?} -> {matches:[{id, text, metadata, distance}]}
//          (filter = JSON object matched with metadata @> filter)
//   POST   /v1/collections/:name/delete {ids:[...]}
//
// Vectors are sent to Postgres as pgvector text ('[1,2,3]'), never as JS arrays: Bun's SQL client
// stringifies arrays as `1,2,3`, which pgvector rejects.
import { SQL } from 'bun';
import { timingSafeEqual, createHash, randomBytes } from 'node:crypto';
import { ensureReplicationRole, resetSyncStandbys, startStreamLoops, streamStatus } from './stream.ts';
import { isTxControl, parseStatements, Sessions, TxError } from './tx.ts';
import { restoreBegin, restoreCleanup, RestoreError, restoreFile, restoreFinish, restoreState, stagedName, startBaseBackups } from './pitr.ts';

const PORT = Number(process.env.PORT || 8080);
const TOKEN = process.env.DB_TOKEN || '';
// Optional reader token: GET /v1/info, POST /v1/sql (always as readOnly), GET /v1/collections
// and collection queries. Nothing that writes. (`c0mpute db url <name>` prints it.)
const RO_TOKEN = process.env.DB_RO_TOKEN || '';
const MAX_ITEMS = 1000;
const MAX_K = 100;
const MAX_DIM = 16000;
const RO_ROLE = 'c0mpute_ro';
const RO_MAX_ROWS = 10000;
const STATEMENT_LIMIT_MS = Number(process.env.PG_STATEMENT_TIMEOUT_MS || 12000);
// Replication (see replica.ts). A primary with DB_REPLICATION=1 serves base backups and finished
// WAL segments to its read replicas; a container with DB_ROLE=replica is a hot standby that
// answers read-only queries and refuses everything else.
// C0MPUTE_STREAM=1 comes from entrypoint.sh: the node mounted /run/c0mpute and named this copy.
const STREAM = process.env.C0MPUTE_STREAM === '1';
const ROLE: 'primary' | 'replica' | 'standby' =
  process.env.DB_ROLE === 'replica' ? 'replica' : STREAM && process.env.C0MPUTE_ROLE === 'standby' ? 'standby' : 'primary';
/** A copy that only reads: a phase 1c read replica or a streaming standby. */
const READ_ONLY_COPY = ROLE !== 'primary';
const REPLICATION = process.env.DB_REPLICATION === '1';
const WAL_SWITCH_SECS = Math.max(1, Number(process.env.DB_WAL_SWITCH_SECS || 5));
const PGDATA = process.env.PGDATA || '/data/pg';
const REPL_DIR = '/data/.replication';
const REPL_MAX_PART = 3 * 1024 * 1024;
// New on every start. A primary that restarts may have come back from a snapshot, on a history
// its replicas did not replay, so they must take a fresh base backup: the id in the WAL path
// makes a stale replica's next fetch fail loudly instead of applying the wrong WAL.
const INCARNATION = randomBytes(8).toString('hex');

export const db = new SQL({
  hostname: '127.0.0.1',
  port: 5432,
  username: 'postgres',
  password: process.env.POSTGRES_PASSWORD,
  database: process.env.POSTGRES_DB || 'postgres',
  max: Number(process.env.API_POOL || 10),
  idleTimeout: 30,
});

// The read-only door. A login role that can read every table (pg_read_all_data) and nothing else:
// no write grants, not a superuser, read-only by default, so COPY TO PROGRAM, pg_read_file,
// lo_export and SET ROLE are closed even if a statement got past the checks below. Its password
// is new on every start and never leaves this process.
let ro: SQL | null = null;
async function ensureReadOnlyRole(): Promise<void> {
  const password = randomBytes(24).toString('hex');
  await db.unsafe(`DO $$ BEGIN
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${RO_ROLE}') THEN CREATE ROLE ${RO_ROLE} LOGIN; END IF;
  END $$`);
  await db.unsafe(`ALTER ROLE ${RO_ROLE} WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`);
  await db.unsafe(`GRANT pg_read_all_data TO ${RO_ROLE}`);
  await db.unsafe(`ALTER ROLE ${RO_ROLE} SET default_transaction_read_only = on`);
  await db.unsafe(`ALTER ROLE ${RO_ROLE} SET statement_timeout = '${STATEMENT_LIMIT_MS}ms'`);
  const pool = new SQL({
    hostname: '127.0.0.1',
    port: 5432,
    username: RO_ROLE,
    password,
    database: process.env.POSTGRES_DB || 'postgres',
    max: Number(process.env.API_RO_POOL || 4),
    idleTimeout: 30,
  });
  await pool`SELECT 1`;
  ro = pool;
}

/**
 * How many SQL statements `sql` holds, skipping string literals ('...', E'...' with backslash
 * escapes), quoted identifiers, -- and nested /* *\/ comments and $tag$ bodies. Used to refuse
 * "SELECT 1; COMMIT; DROP ..." in read-only mode: without params Bun sends the simple query
 * protocol, which runs every statement in the string.
 */
export function statementCount(sql: string): number {
  let count = 0;
  let content = false;
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const c = sql[i];
    const next = sql[i + 1];
    if (c === '-' && next === '-') {
      while (i < n && sql[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && next === '*') {
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') { depth++; i += 2; }
        else if (sql[i] === '*' && sql[i + 1] === '/') { depth--; i += 2; }
        else i++;
      }
      continue;
    }
    if (c === "'") {
      const escapes = i > 0 && /[eE]/.test(sql[i - 1]) && !/[A-Za-z0-9_]/.test(sql[i - 2] ?? '');
      i++;
      while (i < n) {
        if (escapes && sql[i] === '\\') { i += 2; continue; }
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") { i += 2; continue; }
          break;
        }
        i++;
      }
      i++;
      content = true;
      continue;
    }
    if (c === '"') {
      i++;
      while (i < n) {
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') { i += 2; continue; }
          break;
        }
        i++;
      }
      i++;
      content = true;
      continue;
    }
    if (c === '$') {
      const tag = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
      if (tag && !/[A-Za-z0-9_]/.test(sql[i - 1] ?? '')) {
        const end = sql.indexOf(tag[0], i + tag[0].length);
        i = end < 0 ? n : end + tag[0].length;
        content = true;
        continue;
      }
    }
    if (c === ';') {
      if (content) count++;
      content = false;
      i++;
      continue;
    }
    if (!/\s/.test(c)) content = true;
    i++;
  }
  if (content) count++;
  return count;
}

// Transaction and session control has no place in a single read-only statement.
const CONTROL = /^\s*(?:(?:--[^\n]*\n|\/\*[\s\S]*?\*\/)\s*)*(begin|start|commit|end|rollback|abort|savepoint|release|prepare|set|reset|discard|lock|listen|notify|load|vacuum|checkpoint)\b/i;

function intIn(v: unknown, name: string, min: number, max: number, dflt: number): number {
  if (v === undefined) return dflt;
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new HttpError(400, `${name} must be a number`);
  return Math.min(max, Math.max(min, Math.trunc(v)));
}

async function readOnlySql(b: any, params: unknown[] | undefined): Promise<Response> {
  const pool = ro ?? (READ_ONLY_COPY ? db : null);
  if (!pool) throw new HttpError(503, 'read-only mode is not available on this database (role setup failed; see logs)');
  const maxRows = intIn(b.maxRows, 'maxRows', 1, RO_MAX_ROWS, 1000);
  const timeoutMs = intIn(b.timeoutMs, 'timeoutMs', 1, STATEMENT_LIMIT_MS, STATEMENT_LIMIT_MS);
  const q: string = b.query;
  if (statementCount(q) !== 1) throw new HttpError(400, 'readOnly takes exactly one SQL statement');
  if (CONTROL.test(q)) throw new HttpError(400, 'readOnly does not take transaction or session control statements');
  const started = performance.now();
  const rows = await pool.begin(async (tx) => {
    await tx.unsafe('SET TRANSACTION READ ONLY');
    // On a replica this is the owner connection: give the statement the read-only role's rights.
    if (!ro) await tx.unsafe(`SET LOCAL ROLE ${RO_ROLE}`);
    await tx`SELECT set_config('statement_timeout', ${String(timeoutMs)}, true)`;
    return params && params.length ? await tx.unsafe(q, params) : await tx.unsafe(q);
  });
  const all = [...rows];
  return json({
    rows: all.slice(0, maxRows),
    count: rows.count ?? all.length,
    command: rows.command ?? null,
    ms: Math.round(performance.now() - started),
    truncated: all.length > maxRows,
  });
}

const resultOf = (rows: any) => ({ rows: [...rows], count: rows.count ?? rows.length, command: rows.command ?? null });

/** Statements of an array call, all in one transaction; the first error rolls everything back. */
async function batchSql(b: any, readOnly: boolean): Promise<Response> {
  const statements = parseStatements(b.statements);
  for (const [i, st] of statements.entries()) {
    if (isTxControl(st.query)) throw new HttpError(400, `statements[${i}]: the array is one transaction already; leave out BEGIN/COMMIT/ROLLBACK`);
    if (readOnly && statementCount(st.query) !== 1) throw new HttpError(400, `statements[${i}]: readOnly takes one SQL statement each`);
    if (readOnly && CONTROL.test(st.query)) throw new HttpError(400, `statements[${i}]: readOnly does not take transaction or session control statements`);
  }
  const pool = readOnly ? ro ?? (READ_ONLY_COPY ? db : null) : db;
  if (!pool) throw new HttpError(503, 'read-only mode is not available on this database (role setup failed; see logs)');
  const started = performance.now();
  let at = 0;
  try {
    const results = await pool.begin(async (tx: any) => {
      if (readOnly) {
        await tx.unsafe('SET TRANSACTION READ ONLY');
        if (!ro) await tx.unsafe(`SET LOCAL ROLE ${RO_ROLE}`);
      }
      const out = [];
      for (at = 0; at < statements.length; at++) {
        const st = statements[at];
        out.push(resultOf(st.params && st.params.length ? await tx.unsafe(st.query, st.params) : await tx.unsafe(st.query)));
      }
      return out;
    });
    return json({ results, ms: Math.round(performance.now() - started) });
  } catch (e) {
    const err = e as { message?: string; code?: string; errno?: string };
    if (err?.code || err?.errno) return json({ error: err.message, code: err.errno || err.code, statement: at, rolled_back: true }, 400);
    throw e;
  }
}

const sessions = new Sessions(() => db.reserve() as any, () => randomBytes(16).toString('hex'));

async function txRoute(path: string, method: string, req: Request, who: 'rw' | 'ro'): Promise<Response> {
  if (method !== 'POST') throw new HttpError(405, 'method not allowed');
  if (who !== 'rw') throw new HttpError(403, 'transactions across calls need the owner token');
  if (READ_ONLY_COPY) throw new HttpError(409, 'this copy is a read replica: open transactions on the primary');
  if (path === '/v1/tx') {
    const b = await req.json().catch(() => ({}));
    const s = await sessions.begin(b && typeof b === 'object' ? b : {});
    return json({ tx: s.id, idle_timeout_ms: s.idleMs, expires_at: new Date(s.started + 5 * 60_000).toISOString() }, 201);
  }
  const m = /^\/v1\/tx\/([0-9a-f]{32})\/(sql|commit|rollback)$/.exec(path);
  if (!m) throw new HttpError(404, 'not found');
  if (m[2] === 'sql') {
    const b = await readJson(req);
    if (typeof b.query !== 'string' || !b.query.trim()) throw new HttpError(400, 'query (string) is required');
    if (b.params !== undefined && !Array.isArray(b.params)) throw new HttpError(400, 'params must be an array');
    const started = performance.now();
    try {
      const rows = await sessions.run(m[1], { query: b.query, params: b.params });
      return json({ ...resultOf(rows), ms: Math.round(performance.now() - started) });
    } catch (e) {
      const err = e as { message?: string; code?: string; errno?: string };
      if (err?.code || err?.errno) return json({ error: err.message, code: err.errno || err.code, aborted: true }, 400);
      throw e;
    }
  }
  return json(await sessions.end(m[1], m[2] as 'commit' | 'rollback'));
}

const METRICS = {
  cosine: { ops: 'vector_cosine_ops', op: '<=>' },
  l2: { ops: 'vector_l2_ops', op: '<->' },
  ip: { ops: 'vector_ip_ops', op: '<#>' },
} as const;
type Metric = keyof typeof METRICS;

class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });

const sha = (s: string) => createHash('sha256').update(s).digest();
/** 'rw' for the owner token, 'ro' for the reader token, null otherwise. */
function access(req: Request): 'rw' | 'ro' | null {
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.get('authorization') || '');
  if (!m) return null;
  const given = sha(m[1]);
  if (TOKEN && timingSafeEqual(given, sha(TOKEN))) return 'rw';
  if (RO_TOKEN && timingSafeEqual(given, sha(RO_TOKEN))) return 'ro';
  return null;
}

const NAME = /^[a-z][a-z0-9_]{0,40}$/;
function collectionName(raw: string): string {
  const name = decodeURIComponent(raw).toLowerCase();
  if (!NAME.test(name)) throw new HttpError(400, 'collection names are lowercase letters, digits and _, starting with a letter, at most 41 characters');
  return name;
}
const table = (name: string) => `"vec_${name}"`;

export function vectorText(v: unknown, dim?: number): string {
  if (!Array.isArray(v) || v.length === 0) throw new HttpError(400, 'vector must be a non-empty array of numbers');
  if (v.length > MAX_DIM) throw new HttpError(400, `vector has ${v.length} dimensions; the most is ${MAX_DIM}`);
  if (dim !== undefined && v.length !== dim) throw new HttpError(400, `vector has ${v.length} dimensions; this collection has ${dim}`);
  for (const x of v) if (typeof x !== 'number' || !Number.isFinite(x)) throw new HttpError(400, 'vector must contain only finite numbers');
  return `[${v.join(',')}]`;
}

async function readJson(req: Request): Promise<any> {
  try {
    const b = await req.json();
    if (!b || typeof b !== 'object') throw new Error();
    return b;
  } catch {
    throw new HttpError(400, 'body must be a JSON object');
  }
}

/**
 * Extensions every database has, created at each start so databases made before an extension
 * was added get it on their next redeploy. Order matters: pgrouting and h3_postgis need postgis.
 * A missing one is logged and skipped rather than keeping the database down.
 */
export const EXTENSIONS = [
  'vector', 'postgis', 'postgis_topology', 'pgrouting', 'h3', 'h3_postgis',
  'cube', 'earthdistance', 'pg_trgm', 'fuzzystrmatch', 'btree_gist',
];

async function ensureSchema() {
  await db.unsafe(`CREATE EXTENSION IF NOT EXISTS vector`);
  // Each extension ships in the image; a database restored from an older image may lack the files,
  // so a failure here is logged, not fatal (the capability simply is not advertised).
  for (const ext of EXTENSIONS.slice(1)) {
    try {
      await db.unsafe(`CREATE EXTENSION IF NOT EXISTS ${ext} CASCADE`);
    } catch (e) {
      console.error(`extension ${ext} not available: ${(e as Error).message}`);
    }
  }
  await db.unsafe(`CREATE TABLE IF NOT EXISTS c0mpute_collections (
    name text PRIMARY KEY, dim int NOT NULL, metric text NOT NULL, created_at timestamptz NOT NULL DEFAULT now())`);
}

async function getCollection(name: string): Promise<{ name: string; dim: number; metric: Metric } | null> {
  const rows = await db`SELECT name, dim, metric FROM c0mpute_collections WHERE name = ${name}`;
  return rows[0] || null;
}

async function createCollection(name: string, dim: number, metric: Metric) {
  if (!Number.isInteger(dim) || dim < 1 || dim > MAX_DIM) throw new HttpError(400, `dim must be an integer 1..${MAX_DIM}`);
  if (!METRICS[metric]) throw new HttpError(400, 'metric must be cosine, l2 or ip');
  const existing = await getCollection(name);
  if (existing) {
    if (existing.dim !== dim || existing.metric !== metric) throw new HttpError(409, `collection ${name} exists with dim ${existing.dim}, metric ${existing.metric}`);
    return existing;
  }
  await db.begin(async (tx) => {
    await tx.unsafe(`CREATE TABLE IF NOT EXISTS ${table(name)} (
      id text PRIMARY KEY, embedding vector(${dim}) NOT NULL, text text, metadata jsonb NOT NULL DEFAULT '{}',
      updated_at timestamptz NOT NULL DEFAULT now())`);
    // HNSW supports up to 2000 dims for vector; larger collections fall back to exact search.
    if (dim <= 2000) await tx.unsafe(`CREATE INDEX IF NOT EXISTS "vec_${name}_hnsw" ON ${table(name)} USING hnsw (embedding ${METRICS[metric].ops})`);
    await tx.unsafe(`CREATE INDEX IF NOT EXISTS "vec_${name}_meta" ON ${table(name)} USING gin (metadata jsonb_path_ops)`);
    await tx`INSERT INTO c0mpute_collections (name, dim, metric) VALUES (${name}, ${dim}, ${metric}) ON CONFLICT (name) DO NOTHING`;
  });
  return { name, dim, metric };
}

// ---------------------------------------------------------------- replication (primary side)

type BaseBackup = { id: string; state: 'running' | 'ready' | 'failed'; bytes: number; error?: string; at: number; incarnation: string };
let baseBackup: BaseBackup | null = null;
const backupFile = (id: string) => `${REPL_DIR}/base-${id}.tar`;
// Compressed finished segments, newest few: every replica asks for the same ones.
const walCache = new Map<string, Uint8Array>();

async function startBaseBackup(): Promise<BaseBackup> {
  const { mkdirSync, readdirSync, rmSync, statSync } = await import('node:fs');
  mkdirSync(REPL_DIR, { recursive: true });
  // One at a time, reused for a few minutes: two replicas starting together share it.
  if (baseBackup && baseBackup.state !== 'failed' && Date.now() - baseBackup.at < 5 * 60_000) return baseBackup;
  for (const f of readdirSync(REPL_DIR)) rmSync(`${REPL_DIR}/${f}`, { force: true });
  const bb: BaseBackup = { id: randomBytes(6).toString('hex'), state: 'running', bytes: 0, at: Date.now(), incarnation: INCARNATION };
  baseBackup = bb;
  // A plain tar on stdout with the WAL it needs inside (-X fetch): unpacked, it is a data
  // directory that reaches consistency without asking anyone for anything.
  const proc = Bun.spawn(['pg_basebackup', '-h', '127.0.0.1', '-U', 'postgres', '-D', '-', '-Ft', '-X', 'fetch', '-c', 'fast', '-l', `c0mpute replica ${bb.id}`], {
    stdout: Bun.file(backupFile(bb.id)), stderr: 'pipe', env: { ...process.env, PGPASSWORD: process.env.POSTGRES_PASSWORD ?? '' },
  });
  proc.exited.then(async (code) => {
    if (code === 0) {
      bb.bytes = statSync(backupFile(bb.id)).size;
      bb.state = 'ready';
    } else {
      bb.state = 'failed';
      bb.error = (await new Response(proc.stderr).text()).slice(0, 400) || `pg_basebackup exited ${code}`;
      rmSync(backupFile(bb.id), { force: true });
    }
  });
  return bb;
}

function part(bytes: Uint8Array | Blob, total: number, url: URL): Response {
  const q = (k: string, d: number) => (url.searchParams.has(k) ? Number(url.searchParams.get(k)) : d);
  const offset = intIn(q('offset', 0), 'offset', 0, Number.MAX_SAFE_INTEGER, 0);
  const len = intIn(q('len', REPL_MAX_PART), 'len', 1, REPL_MAX_PART, REPL_MAX_PART);
  return new Response(bytes.slice(offset, Math.min(total, offset + len)), { headers: { 'content-type': 'application/octet-stream', 'x-total': String(total) } });
}

async function replication(path: string, method: string, url: URL): Promise<Response> {
  const { existsSync } = await import('node:fs');
  if (path === '/v1/replication/info' && method === 'GET') {
    const [w] = await db`SELECT pg_walfile_name(pg_current_wal_lsn()) AS segment, pg_current_wal_lsn()::text AS lsn`;
    return json({ enabled: REPLICATION, incarnation: INCARNATION, segment: w.segment, lsn: w.lsn, wal_switch_secs: WAL_SWITCH_SECS });
  }
  if (!REPLICATION) throw new HttpError(409, 'replication is off on this database (deploy it with DB_REPLICATION=1)');
  if (path === '/v1/replication/basebackup' && method === 'POST') return json(await startBaseBackup());
  let m = /^\/v1\/replication\/basebackup\/([0-9a-f]{12})(\/data)?$/.exec(path);
  if (m && method === 'GET') {
    const bb = baseBackup?.id === m[1] ? baseBackup : null;
    if (!bb) throw new HttpError(404, 'no such base backup (the primary restarted, or a newer one replaced it)');
    if (!m[2]) return json(bb);
    if (bb.state !== 'ready') throw new HttpError(409, `base backup is ${bb.state}`);
    return part(Bun.file(backupFile(bb.id)), bb.bytes, url);
  }
  m = /^\/v1\/replication\/([0-9a-f]{16})\/wal\/([0-9A-F]{24})$/.exec(path);
  if (m && method === 'GET') {
    if (m[1] !== INCARNATION) throw new HttpError(409, 'the primary restarted since this replica took its base backup');
    const seg = m[2];
    let gz = walCache.get(seg);
    if (!gz) {
      const [w] = await db`SELECT pg_walfile_name(pg_current_wal_lsn()) AS current`;
      // Only finished segments: the one being written would be replayed half-full.
      if (seg >= w.current) throw new HttpError(404, `segment ${seg} is not finished yet (writing ${w.current})`);
      const file = `${PGDATA}/pg_wal/${seg}`;
      if (!existsSync(file)) throw new HttpError(410, `segment ${seg} is no longer on the primary; take a fresh base backup`);
      gz = Bun.gzipSync(new Uint8Array(await Bun.file(file).arrayBuffer()));
      walCache.set(seg, gz);
      while (walCache.size > 8) walCache.delete(walCache.keys().next().value!);
    }
    return part(gz, gz.byteLength, url);
  }
  throw new HttpError(404, 'not found');
}

/** Close the WAL segment every few seconds while there are writes, so replicas get them. */
function startWalSwitch(): void {
  let last = '';
  setInterval(async () => {
    try {
      const [w] = await db`SELECT pg_current_wal_lsn()::text AS lsn`;
      if (w.lsn === last) return; // nothing written: no switch, no empty segments
      await db`SELECT pg_switch_wal()`;
      const [n] = await db`SELECT pg_current_wal_lsn()::text AS lsn`;
      last = n.lsn;
    } catch (e) {
      console.error(`wal switch: ${(e as Error).message}`);
    }
  }, WAL_SWITCH_SECS * 1000);
}

/** A replica that cannot continue (see replica.ts) asks for a fresh container by exiting. */
function watchReplica(): void {
  setInterval(async () => {
    const { existsSync } = await import('node:fs');
    if (existsSync(`${REPL_DIR}/rebootstrap`)) {
      console.error('replica needs a fresh base backup; exiting so the runtime restarts it');
      process.exit(3);
    }
  }, 5000);
}

async function route(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const method = req.method;

  if (path === '/health' || path === '/') {
    try {
      await db`SELECT 1`;
      return json({ ok: true, service: 'c0mpute-db', engine: 'postgres+pgvector+postgis' });
    } catch (e) {
      return json({ ok: false, error: String((e as Error).message || e) }, 503);
    }
  }
  if (!path.startsWith('/v1/')) throw new HttpError(404, 'not found');
  const who = access(req);
  if (!who) throw new HttpError(401, 'missing or wrong Bearer token (c0mpute db url <name> prints it)');
  if (who === 'ro') {
    const reads =
      (path === '/v1/info' && method === 'GET') ||
      (path === '/v1/sql' && method === 'POST') ||
      (path === '/v1/collections' && method === 'GET') ||
      (/^\/v1\/collections\/[^/]+\/query$/.test(path) && method === 'POST');
    if (!reads) throw new HttpError(403, 'the read-only token only reads: /v1/info, /v1/sql (read-only), collection queries');
    if (!ro && !READ_ONLY_COPY) throw new HttpError(503, 'this database has no read-only role yet; redeploy it (c0mpute db create <name>)');
  }

  if (path.startsWith('/v1/restore/')) {
    if (who !== 'rw') throw new HttpError(403, 'a restore needs the owner token');
    if (READ_ONLY_COPY) throw new HttpError(409, 'restore into the primary');
    if (method !== 'POST') throw new HttpError(405, 'method not allowed');
    if (path === '/v1/restore/begin') return json(await restoreBegin(db, await readJson(req)));
    if (path === '/v1/restore/finish') return json(restoreFinish(await readJson(req)), 202);
    if (path === '/v1/restore/file') {
      const name = stagedName(url.searchParams.get('name'));
      return json(restoreFile(name, Number(url.searchParams.get('offset') ?? 0), new Uint8Array(await req.arrayBuffer())));
    }
    throw new HttpError(404, 'not found');
  }

  if (path.startsWith('/v1/replication/')) {
    if (who !== 'rw') throw new HttpError(403, 'replication needs the owner token');
    if (ROLE !== 'primary') throw new HttpError(409, 'this copy is a replica; ask the primary');
    return replication(path, method, url);
  }
  if (READ_ONLY_COPY && method !== 'GET' && path !== '/v1/sql' && !/^\/v1\/collections\/[^/]+\/query$/.test(path)) {
    throw new HttpError(409, 'this copy is a read replica: send writes to the primary');
  }

  if (path === '/v1/info' && method === 'GET') {
    const [v] = await db`SELECT version() AS version, current_setting('server_version') AS server_version,
      (SELECT extversion FROM pg_extension WHERE extname = 'vector') AS pgvector,
      pg_database_size(current_database())::bigint AS size_bytes,
      (SELECT count(*) FROM pg_stat_activity WHERE datname = current_database())::int AS connections,
      current_setting('max_connections')::int AS max_connections,
      current_setting('shared_buffers') AS shared_buffers`;
    const collections = await db`SELECT name, dim, metric FROM c0mpute_collections ORDER BY name`;
    const extensions = await db`SELECT extname AS name, extversion AS version FROM pg_extension ORDER BY extname`;
    const postgis = extensions.find((e: any) => e.name === 'postgis')?.version ?? null;
    const canRead = !!ro || READ_ONLY_COPY;
    const capabilities = [...(canRead ? ['readOnly'] : []), ...(canRead && RO_TOKEN ? ['readerToken'] : []), ...(postgis ? ['postgis'] : []),
      ...(ROLE === 'replica' ? ['replica'] : REPLICATION ? ['replication'] : []), ...(STREAM ? ['streaming'] : [])];
    const [r] = await db`SELECT pg_is_in_recovery() AS in_recovery,
      CASE WHEN pg_is_in_recovery() THEN pg_last_wal_replay_lsn()::text ELSE pg_current_wal_lsn()::text END AS lsn,
      CASE WHEN pg_is_in_recovery() THEN greatest(0, extract(epoch FROM now() - pg_last_xact_replay_timestamp()))::float8 END AS replay_delay_secs`;
    const replication = {
      role: ROLE, lsn: r.lsn,
      ...(READ_ONLY_COPY ? { replay_delay_secs: r.replay_delay_secs } : { enabled: REPLICATION, incarnation: INCARNATION }),
      ...(STREAM ? { streaming: await streamStatus(db, ROLE === 'standby' ? 'standby' : 'primary') } : {}),
    };
    const restore = restoreState();
    return json({ ...v, postgis, extensions: [...extensions], capabilities, collections, replication, ...(restore ? { restore } : {}),
      ...(STREAM && process.env.C0MPUTE_WAL_ARCHIVE === '1' ? { archive: { on: true, base_backup_hours: Number(process.env.DB_BASE_BACKUP_HOURS || 24) } } : {}) });
  }

  if (path === '/v1/tx' || path.startsWith('/v1/tx/')) return txRoute(path, method, req, who);

  if (path === '/v1/sql' && method === 'POST') {
    const b = await readJson(req);
    if (b.statements !== undefined) {
      if (b.query !== undefined) throw new HttpError(400, 'give query or statements, not both');
      if (b.readOnly !== undefined && typeof b.readOnly !== 'boolean') throw new HttpError(400, 'readOnly must be a boolean');
      if (who === 'ro' && b.readOnly === false) throw new HttpError(403, 'the read-only token cannot run readOnly: false');
      return batchSql(b, b.readOnly === true || who === 'ro' || READ_ONLY_COPY);
    }
    if (typeof b.query !== 'string' || !b.query.trim()) throw new HttpError(400, 'query (string) is required');
    const params = b.params === undefined ? undefined : b.params;
    if (params !== undefined && !Array.isArray(params)) throw new HttpError(400, 'params must be an array');
    if (b.readOnly !== undefined && typeof b.readOnly !== 'boolean') throw new HttpError(400, 'readOnly must be a boolean');
    if (who === 'ro' && b.readOnly === false) throw new HttpError(403, 'the read-only token cannot run readOnly: false');
    if (b.readOnly === true || who === 'ro') return readOnlySql(b, params);
    const started = performance.now();
    const rows = params && params.length ? await db.unsafe(b.query, params) : await db.unsafe(b.query);
    return json({ rows: [...rows], count: rows.count ?? rows.length, command: rows.command ?? null, ms: Math.round(performance.now() - started) });
  }

  if (path === '/v1/collections' && method === 'GET') {
    const cols = await db`SELECT name, dim, metric, created_at FROM c0mpute_collections ORDER BY name`;
    const out = [];
    for (const c of cols) {
      const [n] = await db.unsafe(`SELECT count(*)::bigint AS count FROM ${table(c.name)}`);
      out.push({ ...c, count: n.count });
    }
    return json({ collections: out });
  }

  const m = /^\/v1\/collections\/([^/]+)(?:\/(upsert|query|delete))?$/.exec(path);
  if (!m) throw new HttpError(404, 'not found');
  const name = collectionName(m[1]);
  const action = m[2];

  if (!action && method === 'POST') {
    const b = await readJson(req);
    return json(await createCollection(name, Number(b.dim), (b.metric || 'cosine') as Metric), 201);
  }
  if (!action && method === 'DELETE') {
    await db.begin(async (tx) => {
      await tx.unsafe(`DROP TABLE IF EXISTS ${table(name)}`);
      await tx`DELETE FROM c0mpute_collections WHERE name = ${name}`;
    });
    return json({ ok: true });
  }

  if (action === 'upsert' && method === 'POST') {
    const b = await readJson(req);
    const items = b.items;
    if (!Array.isArray(items) || !items.length) throw new HttpError(400, 'items must be a non-empty array');
    if (items.length > MAX_ITEMS) throw new HttpError(400, `at most ${MAX_ITEMS} items per call`);
    let col = await getCollection(name);
    if (!col) col = await createCollection(name, Array.isArray(items[0]?.vector) ? items[0].vector.length : 0, (b.metric || 'cosine') as Metric);
    const rows = items.map((it: any, i: number) => {
      if (typeof it?.id !== 'string' && typeof it?.id !== 'number') throw new HttpError(400, `items[${i}].id is required`);
      if (it.metadata !== undefined && (typeof it.metadata !== 'object' || it.metadata === null || Array.isArray(it.metadata))) {
        throw new HttpError(400, `items[${i}].metadata must be an object`);
      }
      return [String(it.id), vectorText(it.vector, col!.dim), it.text == null ? null : String(it.text), JSON.stringify(it.metadata || {})];
    });
    await db.begin(async (tx) => {
      for (const [id, vec, text, meta] of rows) {
        await tx.unsafe(
          `INSERT INTO ${table(name)} (id, embedding, text, metadata, updated_at) VALUES ($1, $2::vector, $3, $4::text::jsonb, now())
           ON CONFLICT (id) DO UPDATE SET embedding = EXCLUDED.embedding, text = EXCLUDED.text, metadata = EXCLUDED.metadata, updated_at = now()`,
          [id, vec, text, meta],
        );
      }
    });
    return json({ ok: true, upserted: rows.length, collection: col });
  }

  if (action === 'query' && method === 'POST') {
    const b = await readJson(req);
    const col = await getCollection(name);
    if (!col) throw new HttpError(404, `no collection ${name}`);
    const k = Math.min(MAX_K, Math.max(1, Math.trunc(Number(b.k ?? 5)) || 5));
    const vec = vectorText(b.vector, col.dim);
    const op = METRICS[col.metric].op;
    const filter = b.filter && typeof b.filter === 'object' && !Array.isArray(b.filter) ? JSON.stringify(b.filter) : null;
    const rows = filter
      ? await db.unsafe(`SELECT id, text, metadata, embedding ${op} $1::vector AS distance FROM ${table(name)}
          WHERE metadata @> $2::text::jsonb ORDER BY embedding ${op} $1::vector LIMIT ${k}`, [vec, filter])
      : await db.unsafe(`SELECT id, text, metadata, embedding ${op} $1::vector AS distance FROM ${table(name)}
          ORDER BY embedding ${op} $1::vector LIMIT ${k}`, [vec]);
    // Bun returns jsonb from unsafe() as text; hand callers the object they stored.
    const matches = [...rows].map((r: any) => ({ ...r, metadata: typeof r.metadata === 'string' ? JSON.parse(r.metadata) : r.metadata }));
    return json({ matches, metric: col.metric });
  }

  if (action === 'delete' && method === 'POST') {
    const b = await readJson(req);
    if (!Array.isArray(b.ids) || !b.ids.length) throw new HttpError(400, 'ids must be a non-empty array');
    let deleted = 0;
    for (const id of b.ids.slice(0, MAX_ITEMS)) {
      const r = await db.unsafe(`DELETE FROM ${table(name)} WHERE id = $1`, [String(id)]);
      deleted += r.count ?? 0;
    }
    return json({ ok: true, deleted });
  }

  throw new HttpError(405, 'method not allowed');
}

export async function handle(req: Request): Promise<Response> {
  try {
    return await route(req);
  } catch (e) {
    if (e instanceof HttpError || e instanceof TxError || e instanceof RestoreError) return json({ error: e.message }, e.status);
    // Postgres errors (syntax, constraint, timeout) are the caller's to see: 400 with the message.
    const err = e as { message?: string; code?: string; errno?: string };
    if (err?.code || err?.errno) return json({ error: err.message, code: err.errno || err.code }, 400);
    console.error(e);
    return json({ error: 'internal error' }, 500);
  }
}

if (import.meta.main) {
  if (ROLE === 'replica') {
    // A hot standby is read-only: the schema, extensions and roles arrive in the base backup.
    watchReplica();
  } else if (ROLE === 'standby') {
    // A streaming follower: the same, fed by the primary over the node's tunnel.
    startStreamLoops(db, 'standby');
  } else {
    // Before anything writes: a primary that came up with commits waiting on standbys that
    // are not there yet would hang its own startup (see stream.ts).
    if (STREAM) await resetSyncStandbys(db);
    await restoreCleanup(db);
    await ensureSchema();
    try {
      await ensureReadOnlyRole();
    } catch (e) {
      console.error(`read-only role unavailable: ${(e as Error).message}`);
    }
    if (REPLICATION && !STREAM) startWalSwitch();
    if (STREAM) {
      await ensureReplicationRole(db);
      startStreamLoops(db, 'primary');
      if (process.env.C0MPUTE_WAL_ARCHIVE === '1') startBaseBackups(db);
    }
  }
  Bun.serve({ port: PORT, hostname: '0.0.0.0', maxRequestBodySize: 8 * 1024 * 1024, fetch: handle });
  console.log(`c0mpute db API on :${PORT} (${ROLE}${REPLICATION ? ', serving replicas' : ''})`);
}
