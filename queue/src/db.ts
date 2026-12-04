import postgres from 'postgres';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Config } from './config.ts';
import { HttpError, sha256 } from './util.ts';

/**
 * The coordinator's whole view of the database: call one function, get one JSON value back.
 * Every queue operation is a `c0q_*` function (sql/functions.sql), so a call is one statement
 * and one transaction on either driver, and the coordinator holds no queue state of its own.
 */
export interface Db {
  kind: 'postgres' | 'c0mpute';
  /** True when stale-tolerant reads go to a read replica. */
  replica: boolean;
  /**
   * `stale: true` marks a read that may be a few seconds behind (lists, the operator overview):
   * it is answered by a read replica when one is configured, and by the primary otherwise or
   * whenever the replica does not answer. Everything else always goes to the primary.
   */
  call(fn: string, args?: Record<string, unknown>, opts?: { stale?: boolean }): Promise<any>;
  /** One or more statements, no parameters, run as a single implicit transaction. */
  exec(text: string): Promise<any[]>;
  end(): Promise<void>;
}

const FN_RE = /^c0q_[a-z_]+$/;
const callSql = (fn: string) => {
  if (!FN_RE.test(fn)) throw new Error(`bad function name ${fn}`);
  // ::text::jsonb keeps the parameter a plain string for every client library.
  return `select ${fn}($1::text::jsonb) as r`;
};

/** A PostgreSQL server reached directly. */
export function postgresDb(url: string, max = 10): Db {
  const sql = postgres(url, { max, onnotice: () => {} });
  return {
    kind: 'postgres',
    replica: false,
    async call(fn, args = {}) {
      const rows = await sql.unsafe(callSql(fn), [JSON.stringify(args)]);
      return rows[0]?.r ?? null;
    },
    async exec(text) {
      const r: any = await sql.unsafe(text);
      // A multi-statement string answers with one result per statement: hand back the last.
      return Array.isArray(r[0]) ? [...r[r.length - 1]] : [...r];
    },
    end: () => sql.end({ timeout: 5 }),
  };
}

/**
 * c0mpute db: PostgreSQL on the c0mpute network (one primary, standbys, failover), reached
 * through a gateway at <url>/v1/sql with a Bearer token. One statement per request.
 */
export function c0mputeDb(url: string, token: string, readUrl = ''): Db {
  const base = url.replace(/\/+$/, '');
  const readBase = readUrl.replace(/\/+$/, '');
  async function post(body: unknown, to = base, timeoutMs = 30_000): Promise<any[]> {
    let res: Response;
    try {
      res = await fetch(`${to}/v1/sql`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e: any) {
      throw new HttpError(503, 'database_unavailable', `the database did not answer: ${e?.name ?? 'network error'}`);
    }
    const text = await res.text();
    let j: any = null;
    try {
      j = JSON.parse(text);
    } catch {}
    if (!res.ok) {
      // No holder, failover in progress, gateway trouble: callers retry. Anything else is ours.
      if (res.status >= 500 || res.status === 404 || res.status === 429) {
        throw new HttpError(503, 'database_unavailable', `the database answered ${res.status}`);
      }
      throw new Error(`c0mpute db ${res.status}: ${String(j?.error?.message ?? j?.error ?? text).slice(0, 500)}`);
    }
    return j?.rows ?? [];
  }
  const one = (rows: any[]) => {
    const r = rows[0]?.r ?? null;
    return typeof r === 'string' ? JSON.parse(r) : r; // jsonb can arrive as text
  };
  return {
    kind: 'c0mpute',
    replica: !!readBase,
    async call(fn, args = {}, opts = {}) {
      const body = { query: callSql(fn), params: [JSON.stringify(args)] };
      if (opts.stale && readBase) {
        try {
          return one(await post(body, readBase, 8000));
        } catch {
          // The replica is rebuilding or away: the primary answers instead.
        }
      }
      return one(await post(body));
    },
    exec: (text) => post({ query: text }),
    async end() {},
  };
}

export function openDb(cfg: Config): Db {
  return cfg.c0mputeDbUrl ? c0mputeDb(cfg.c0mputeDbUrl, cfg.c0mputeDbToken, cfg.c0mputeDbReadUrl) : postgresDb(cfg.databaseUrl);
}

const LOCK = 'select pg_advisory_xact_lock(7203316);';

/** Apply new schema files once and the function file whenever its content changed. */
export async function migrate(db: Db, root = join(import.meta.dir, '..')): Promise<string[]> {
  const applied: string[] = [];
  await db.exec('create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())');
  const done = new Set((await db.exec('select name from schema_migrations')).map((r) => r.name));
  const dir = join(root, 'migrations');
  const run = async (name: string, text: string) => {
    // No explicit BEGIN: a multi-statement string is already one transaction, and a failure
    // must not leave a pooled connection inside an aborted one.
    await db.exec(`${LOCK}\n${text}\n;insert into schema_migrations (name) values ('${name}') on conflict do nothing;`);
    applied.push(name);
  };
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) {
    if (!done.has(f)) await run(f, readFileSync(join(dir, f), 'utf8'));
  }
  const fns = readFileSync(join(root, 'sql', 'functions.sql'), 'utf8');
  const tag = `functions:${sha256(fns).slice(0, 16)}`;
  if (!done.has(tag)) await run(tag, fns);
  return applied;
}
