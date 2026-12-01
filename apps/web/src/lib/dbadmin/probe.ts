// Rent-a-dbadmin (DIP 0045): the read-only health probe. One shell script run
// as a house exec job (DIP 0040) on a network-guarded exec host: it installs
// psql, connects with the renter's URL (from the job env, never the command
// line) in a READ ONLY session with short statement and lock timeouts, and
// prints one JSON section per check. Nothing here writes to the database.
//
// Pure: building the script, reading its output and the rule-based findings
// run under bun:test.

/** One check: a name and a SELECT whose rows come back as a JSON array. */
export const CHECKS: { name: string; sql: string }[] = [
  {
    name: "server",
    sql: `SELECT version() AS version, current_database() AS database, pg_database_size(current_database()) AS db_bytes,
      current_setting('max_connections')::int AS max_connections, current_setting('shared_buffers') AS shared_buffers,
      current_setting('work_mem') AS work_mem, current_setting('maintenance_work_mem') AS maintenance_work_mem,
      current_setting('effective_cache_size') AS effective_cache_size, current_setting('random_page_cost') AS random_page_cost,
      current_setting('autovacuum') AS autovacuum, (SELECT count(*) FROM pg_extension WHERE extname = 'pg_stat_statements') AS has_pg_stat_statements`,
  },
  {
    name: "tables",
    sql: `SELECT schemaname AS schema, relname AS table, n_live_tup AS live_rows, n_dead_tup AS dead_rows, seq_scan, coalesce(idx_scan, 0) AS idx_scan,
      pg_total_relation_size(relid) AS total_bytes, last_autovacuum, last_autoanalyze, last_analyze
      FROM pg_stat_user_tables ORDER BY pg_total_relation_size(relid) DESC LIMIT 40`,
  },
  {
    name: "no_primary_key",
    sql: `SELECT n.nspname AS schema, c.relname AS table FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind = 'r' AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg_toast%'
      AND NOT EXISTS (SELECT 1 FROM pg_constraint p WHERE p.conrelid = c.oid AND p.contype = 'p') LIMIT 50`,
  },
  {
    name: "fk_without_index",
    sql: `SELECT c.conrelid::regclass::text AS table, c.conname AS constraint, pg_get_constraintdef(c.oid) AS definition,
      (SELECT string_agg(a.attname, ', ' ORDER BY a.attnum) FROM pg_attribute a WHERE a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)) AS columns
      FROM pg_constraint c WHERE c.contype = 'f' AND NOT EXISTS (
        SELECT 1 FROM pg_index i WHERE i.indrelid = c.conrelid AND (i.indkey::int2[])[0:cardinality(c.conkey) - 1] @> c.conkey)
      LIMIT 50`,
  },
  {
    name: "unused_indexes",
    sql: `SELECT s.schemaname AS schema, s.relname AS table, s.indexrelname AS index, pg_relation_size(s.indexrelid) AS bytes, s.idx_scan
      FROM pg_stat_user_indexes s JOIN pg_index i ON i.indexrelid = s.indexrelid
      WHERE s.idx_scan = 0 AND NOT i.indisunique AND NOT i.indisprimary ORDER BY pg_relation_size(s.indexrelid) DESC LIMIT 30`,
  },
  {
    name: "cache",
    sql: `SELECT sum(blks_hit) AS hits, sum(blks_read) AS reads, sum(xact_commit) AS commits, sum(xact_rollback) AS rollbacks, sum(deadlocks) AS deadlocks,
      sum(temp_bytes) AS temp_bytes FROM pg_stat_database WHERE datname = current_database()`,
  },
  {
    name: "connections",
    sql: `SELECT coalesce(state, 'unknown') AS state, count(*) AS n, max(extract(epoch FROM now() - query_start))::int AS oldest_secs
      FROM pg_stat_activity WHERE datname = current_database() GROUP BY 1`,
  },
  {
    name: "long_queries",
    sql: `SELECT pid, state, extract(epoch FROM now() - query_start)::int AS secs, wait_event_type, left(regexp_replace(query, '\\s+', ' ', 'g'), 300) AS query
      FROM pg_stat_activity WHERE datname = current_database() AND state <> 'idle' AND pid <> pg_backend_pid()
      AND now() - query_start > interval '5 minutes' ORDER BY query_start LIMIT 10`,
  },
  {
    name: "slow_statements",
    sql: `SELECT calls, round(total_exec_time)::bigint AS total_ms, round(mean_exec_time::numeric, 2) AS mean_ms, rows,
      left(regexp_replace(query, '\\s+', ' ', 'g'), 400) AS query FROM pg_stat_statements
      WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database()) ORDER BY total_exec_time DESC LIMIT 15`,
  },
];

const ENV_URL = "DBA_URL";

/** The exec job: python:3.12-alpine with network on, the URL in the env. */
export function probeJob(url: string): { cmd: string; image: "python"; env: Record<string, string>; timeout_secs: number } {
  const lines = [
    "set -u",
    "apk add -q --no-cache postgresql16-client >/dev/null 2>&1 || apk add -q --no-cache postgresql-client >/dev/null 2>&1 || { echo '### error'; echo '\"could not install psql\"'; exit 3; }",
    // Read only for the whole session; nothing waits on a lock or runs long.
    "export PGOPTIONS='-c default_transaction_read_only=on -c statement_timeout=15000 -c lock_timeout=2000 -c idle_in_transaction_session_timeout=20000'",
    "export PGCONNECT_TIMEOUT=10 PGAPPNAME=c0mpute-dbadmin",
    `if ! psql "$${ENV_URL}" -X -q -A -t -c 'SELECT 1' >/dev/null 2>/tmp/err; then echo '### error'; printf '%s' "$(head -c 400 /tmp/err)" | python3 -c 'import json,sys;print(json.dumps(sys.stdin.read()))'; exit 2; fi`,
    ...CHECKS.flatMap((c) => [
      `echo '### ${c.name}'`,
      `psql "$${ENV_URL}" -X -q -A -t -v ON_ERROR_STOP=1 -c ${shq(`SELECT coalesce(json_agg(t), '[]'::json) FROM (${c.sql.replace(/\s+/g, " ")}) t`)} 2>&1 | head -c 60000 || true`,
    ]),
    "echo '### end'",
  ];
  return { cmd: lines.join("\n"), image: "python", env: { [ENV_URL]: url }, timeout_secs: 180 };
}

/** Single-quote for sh. */
const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

export type Probe = { ok: boolean; error: string | null; sections: Record<string, unknown[] | string> };

/** Split the probe's stdout into sections: JSON rows, or the error text psql printed for that check. */
export function readProbe(stdout: string): Probe {
  const sections: Record<string, unknown[] | string> = {};
  let error: string | null = null;
  const parts = stdout.split(/^### /m).slice(1);
  for (const p of parts) {
    const nl = p.indexOf("\n");
    const name = (nl < 0 ? p : p.slice(0, nl)).trim();
    const body = nl < 0 ? "" : p.slice(nl + 1).trim();
    if (name === "end") continue;
    if (name === "error") {
      try {
        error = String(JSON.parse(body));
      } catch {
        error = body.slice(0, 400) || "could not connect";
      }
      continue;
    }
    try {
      const v = JSON.parse(body);
      sections[name] = Array.isArray(v) ? v : [v];
    } catch {
      sections[name] = body.slice(0, 400);
    }
  }
  const ok = !error && Object.values(sections).some((v) => Array.isArray(v));
  return { ok, error: error ?? (ok ? null : "the probe returned nothing readable"), sections };
}

export type Finding = { severity: "high" | "medium" | "low"; title: string; detail: string; fix: string | null };

type Row = Record<string, unknown>;
const rows = (p: Probe, name: string): Row[] => (Array.isArray(p.sections[name]) ? (p.sections[name] as Row[]) : []);
const num = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const mb = (b: number) => `${(b / 1048576).toFixed(b < 10 * 1048576 ? 1 : 0)} MB`;
const ident = (s: string) => (/^[a-z_][a-z0-9_]*$/.test(s) ? s : `"${s.replace(/"/g, '""')}"`);

/** Findings that need no model: each with the SQL that would fix it (never run by us). */
export function findings(p: Probe): Finding[] {
  const out: Finding[] = [];
  for (const r of rows(p, "fk_without_index")) {
    const cols = String(r.columns ?? "");
    const table = String(r.table ?? "");
    out.push({
      severity: "medium",
      title: `Foreign key without an index: ${table} (${cols})`,
      detail: `Deletes and updates on the referenced table scan ${table}, and joins on ${cols} cannot use an index.`,
      fix: `CREATE INDEX CONCURRENTLY ON ${table} (${cols.split(", ").map(ident).join(", ")});`,
    });
  }
  for (const r of rows(p, "no_primary_key")) {
    out.push({ severity: "medium", title: `No primary key: ${r.schema}.${r.table}`, detail: "Rows cannot be addressed uniquely; logical replication and most ORMs need a primary key.", fix: null });
  }
  for (const r of rows(p, "unused_indexes")) {
    const bytes = num(r.bytes);
    if (bytes < 8 * 1048576) continue;
    out.push({
      severity: "low",
      title: `Unused index ${r.index} on ${r.schema}.${r.table} (${mb(bytes)})`,
      detail: "Never scanned since statistics were last reset, but every write still updates it. Check replicas and rare reports before dropping.",
      fix: `DROP INDEX CONCURRENTLY ${ident(String(r.schema))}.${ident(String(r.index))};`,
    });
  }
  for (const r of rows(p, "tables")) {
    const live = num(r.live_rows);
    const dead = num(r.dead_rows);
    if (dead > 10_000 && dead > live * 0.2) {
      out.push({
        severity: dead > live ? "high" : "medium",
        title: `Bloat: ${r.schema}.${r.table} has ${dead.toLocaleString("en-US")} dead rows (${live.toLocaleString("en-US")} live)`,
        detail: `Autovacuum is not keeping up (last autovacuum ${r.last_autovacuum ?? "never"}).`,
        fix: `VACUUM (ANALYZE) ${ident(String(r.schema))}.${ident(String(r.table))};`,
      });
    }
    const seq = num(r.seq_scan);
    if (live > 100_000 && seq > 1000 && seq > num(r.idx_scan) * 10) {
      out.push({
        severity: "medium",
        title: `Sequential scans on a big table: ${r.schema}.${r.table}`,
        detail: `${seq.toLocaleString("en-US")} sequential scans against ${num(r.idx_scan).toLocaleString("en-US")} index scans over ${live.toLocaleString("en-US")} rows: a query is missing an index.`,
        fix: null,
      });
    }
  }
  const c = rows(p, "cache")[0];
  if (c) {
    const hits = num(c.hits);
    const reads = num(c.reads);
    if (hits + reads > 100_000 && hits / (hits + reads) < 0.95) {
      out.push({ severity: "medium", title: `Cache hit ratio ${((hits / (hits + reads)) * 100).toFixed(1)}%`, detail: "Below 95%: the working set does not fit in shared_buffers / RAM.", fix: null });
    }
    if (num(c.deadlocks) > 0) out.push({ severity: "low", title: `${num(c.deadlocks)} deadlocks since stats reset`, detail: "Two transactions lock the same rows in opposite orders.", fix: null });
  }
  const s = rows(p, "server")[0];
  const conns = rows(p, "connections").reduce((n, r) => n + num(r.n), 0);
  if (s && num(s.max_connections) > 0 && conns > num(s.max_connections) * 0.8) {
    out.push({ severity: "high", title: `${conns} of ${num(s.max_connections)} connections in use`, detail: "Near the limit; put a pooler (PgBouncer) in front.", fix: null });
  }
  const idleTx = rows(p, "connections").find((r) => r.state === "idle in transaction");
  if (idleTx && num(idleTx.oldest_secs) > 300) {
    out.push({ severity: "high", title: `Idle in transaction for ${Math.round(num(idleTx.oldest_secs) / 60)} min`, detail: "An open transaction holds locks and stops vacuum from cleaning up.", fix: "ALTER DATABASE <db> SET idle_in_transaction_session_timeout = '5min';" });
  }
  for (const r of rows(p, "long_queries")) {
    out.push({ severity: "medium", title: `Query running ${Math.round(num(r.secs) / 60)} min (pid ${r.pid})`, detail: String(r.query ?? "").slice(0, 200), fix: null });
  }
  if (s && num(s.has_pg_stat_statements) === 0) {
    out.push({ severity: "low", title: "pg_stat_statements is not installed", detail: "Without it the slowest queries cannot be named.", fix: "CREATE EXTENSION pg_stat_statements;  -- also needs shared_preload_libraries" });
  }
  const order = { high: 0, medium: 1, low: 2 };
  return out.sort((a, b) => order[a.severity] - order[b.severity]).slice(0, 40);
}

/** A short text of the probe for the model (bounded). */
export function probeDigest(p: Probe): string {
  const parts: string[] = [];
  for (const [k, v] of Object.entries(p.sections)) parts.push(`## ${k}\n${typeof v === "string" ? `(check failed: ${v})` : JSON.stringify(v).slice(0, 4000)}`);
  return parts.join("\n\n").slice(0, 24_000);
}

/** postgres:// or postgresql:// with a public-looking host; normalized, or null. */
export function checkDbUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 1000) return null;
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (u.protocol !== "postgres:" && u.protocol !== "postgresql:") return null;
  const h = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!h || h === "localhost" || h.endsWith(".local") || h.endsWith(".internal") || h.endsWith(".localhost")) return null;
  if (/^(10\.|127\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(h)) return null;
  if (h.includes(":") && (h === "::1" || /^(fc|fd|fe80)/.test(h))) return null;
  if (!u.username) return null;
  return u.toString();
}

/** The URL without its password, for display. */
export const redactUrl = (url: string) => {
  try {
    const u = new URL(url);
    if (u.password) u.password = "****";
    return u.toString();
  } catch {
    return "(hidden)";
  }
};
