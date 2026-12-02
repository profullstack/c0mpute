// c0mpute db HTTP API: PostgreSQL 17 + pgvector + PostGIS behind one Bearer token.
//
// The c0mpute app gateway carries HTTP only (700 KiB request, 5 MiB response, 15 s), so this is the
// door to the database until the TCP endpoint lands (dips/0047, phase 2). Postgres itself listens on
// 127.0.0.1 inside the container.
//
//   GET    /health                              200 when Postgres answers (no auth; the app probe)
//   GET    /v1/info                             version, pgvector, size, connections, collections
//   POST   /v1/sql             {query, params?} -> {rows, count}   (params bind as $1..$n)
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
import { timingSafeEqual, createHash } from 'node:crypto';

const PORT = Number(process.env.PORT || 8080);
const TOKEN = process.env.DB_TOKEN || '';
const MAX_ITEMS = 1000;
const MAX_K = 100;
const MAX_DIM = 16000;

export const db = new SQL({
  hostname: '127.0.0.1',
  port: 5432,
  username: 'postgres',
  password: process.env.POSTGRES_PASSWORD,
  database: process.env.POSTGRES_DB || 'postgres',
  max: Number(process.env.API_POOL || 10),
  idleTimeout: 30,
});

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
function authorized(req: Request): boolean {
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.get('authorization') || '');
  return !!TOKEN && !!m && timingSafeEqual(sha(m[1]), sha(TOKEN));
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
  if (!authorized(req)) throw new HttpError(401, 'missing or wrong Bearer token (c0mpute db url <name> prints it)');

  if (path === '/v1/info' && method === 'GET') {
    const [v] = await db`SELECT version() AS version, current_setting('server_version') AS server_version,
      (SELECT extversion FROM pg_extension WHERE extname = 'vector') AS pgvector,
      (SELECT extversion FROM pg_extension WHERE extname = 'postgis') AS postgis,
      (SELECT jsonb_object_agg(extname, extversion) FROM pg_extension WHERE extname <> 'plpgsql') AS extensions,
      pg_database_size(current_database())::bigint AS size_bytes,
      (SELECT count(*) FROM pg_stat_activity WHERE datname = current_database())::int AS connections,
      current_setting('max_connections')::int AS max_connections,
      current_setting('shared_buffers') AS shared_buffers`;
    const collections = await db`SELECT name, dim, metric FROM c0mpute_collections ORDER BY name`;
    return json({ ...v, collections });
  }

  if (path === '/v1/sql' && method === 'POST') {
    const b = await readJson(req);
    if (typeof b.query !== 'string' || !b.query.trim()) throw new HttpError(400, 'query (string) is required');
    const params = b.params === undefined ? undefined : b.params;
    if (params !== undefined && !Array.isArray(params)) throw new HttpError(400, 'params must be an array');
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
    if (e instanceof HttpError) return json({ error: e.message }, e.status);
    // Postgres errors (syntax, constraint, timeout) are the caller's to see: 400 with the message.
    const err = e as { message?: string; code?: string; errno?: string };
    if (err?.code || err?.errno) return json({ error: err.message, code: err.errno || err.code }, 400);
    console.error(e);
    return json({ error: 'internal error' }, 500);
  }
}

if (import.meta.main) {
  await ensureSchema();
  Bun.serve({ port: PORT, hostname: '0.0.0.0', maxRequestBodySize: 8 * 1024 * 1024, fetch: handle });
  console.log(`c0mpute db API on :${PORT}`);
}
