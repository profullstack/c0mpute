// Account databases (DIP 0047 phase 1 over the API): c0mpute.com keeps a row
// per database a person asked for and queues the work for the c0mpute cloud
// node, which runs `c0mpute db create|destroy` under its own key (custodial,
// like cloud-node hosting pushes; docs/apps.md) and reports the app id and
// the two Bearer tokens back. Tokens are sealed at rest (C0MPUTE_PLUGIN_KEY)
// and shown only to the account that owns the database: a browser session, a
// full API key, or an OAuth key with the "db" scope (dbml.db's database
// manager). Usage is metered by the apps meter like any app; there is no
// separate database fee.

import { createHash, randomUUID } from "node:crypto";
import type { Row, Sql } from "../chat/store";

export const DB_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS c0_databases (
     id              TEXT PRIMARY KEY,
     user_id         TEXT NOT NULL,
     name            TEXT NOT NULL,
     app_name        TEXT NOT NULL,
     node_id         TEXT NOT NULL,
     engine          TEXT NOT NULL DEFAULT 'postgres',
     memory_mb       INTEGER NOT NULL,
     millicpus       INTEGER NOT NULL,
     replicas        INTEGER NOT NULL,
     status          TEXT NOT NULL,
     pending         TEXT,
     rev             INTEGER NOT NULL DEFAULT 1,
     claimed_at      TEXT,
     app_id          TEXT,
     token_sealed    TEXT,
     ro_token_sealed TEXT,
     progress        TEXT,
     error           TEXT,
     created_at      TEXT NOT NULL,
     updated_at      TEXT NOT NULL,
     UNIQUE (user_id, name)
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_c0_databases_app ON c0_databases(app_name)`,
  `CREATE INDEX IF NOT EXISTS idx_c0_databases_pending ON c0_databases(node_id, pending)`,
];

/** queued: waiting for the cloud node. creating/destroying: the node has it. ready: up (or coming up: see live). failed: the last job failed. */
export type DbStatus = "queued" | "creating" | "ready" | "failed" | "destroying";
export type DbAction = "create" | "destroy";

export type DbRow = {
  id: string;
  user_id: string;
  name: string;
  app_name: string;
  node_id: string;
  engine: string;
  memory_mb: number;
  millicpus: number;
  replicas: number;
  status: DbStatus;
  pending: DbAction | null;
  rev: number;
  claimed_at: string | null;
  app_id: string | null;
  token_sealed: string | null;
  ro_token_sealed: string | null;
  progress: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
};

/** A database name: what the person calls it (the app name on the network is derived from it). */
export const DB_NAME = /^[a-z](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
export const LIMITS = {
  memory_mb: { min: 256, max: 2048, default: 512 },
  cpus: { min: 0.25, max: 2, default: 0.5 },
  replicas: { min: 2, max: 3, default: 3 },
};
/** A claimed job with no report for this long goes back to the queue (db create waits up to 15 min on its own). */
export const CLAIM_TIMEOUT_MS = 30 * 60_000;
/** The first c0mpute release whose `chat connect hosting` runs database jobs; older nodes are never handed one. */
export const MIN_NODE_VERSION = "0.3.168";

/** What every database view says about its bill (DIP 0047 phase 3: the meter is charged). */
export const METER_NOTE =
  "charged every hour from your c0mpute balance for what the database used (the node that runs it earns 95%); idle CPU costs nothing";
const usd = (micros: number) => "$" + (micros / 1e6).toFixed(4);

export class DbError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

/**
 * The app name on the network: `db-<8 hex of the account id>-<name>`. The
 * cloud node signs every database with one key, so the account prefix keeps
 * two people's "shop" apart. At most 1 + 2 + 8 + 1 + 40 = 52 characters (the
 * CLI takes 59).
 */
export function appNameFor(userId: string, name: string): string {
  return `db-${createHash("sha256").update(userId).digest("hex").slice(0, 8)}-${name}`;
}

/** Semver-ish "a.b.c" >= "x.y.z" (anything unparsable is too old). */
export function versionAtLeast(have: string | null | undefined, want: string): boolean {
  const p = (s: string) => s.trim().replace(/^v/, "").split(/[.+-]/).slice(0, 3).map((x) => Number(x));
  const a = p(String(have ?? ""));
  const b = p(want);
  if (a.length < 3 || a.some((n) => !Number.isFinite(n))) return false;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return true;
}

type CreateInput = { name: string; memory_mb: number; millicpus: number; replicas: number };

/** Validate a create body: {name, memory_mb?, cpus?, replicas?, engine?}. */
export function parseCreate(body: unknown): CreateInput {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const name = String(b.name ?? "").trim().toLowerCase();
  if (!DB_NAME.test(name)) throw new DbError(400, "bad_request", "name: 1-40 of a-z, 0-9 and '-', starting with a letter");
  const engine = b.engine === undefined ? "postgres" : String(b.engine);
  if (engine !== "postgres") throw new DbError(400, "bad_request", "engine: only postgres so far (Postgres 17 + pgvector + PostGIS); mariadb is planned");
  const num = (k: string, d: number) => (b[k] === undefined || b[k] === null || b[k] === "" ? d : Number(b[k]));
  const memory_mb = Math.round(num("memory_mb", LIMITS.memory_mb.default));
  const cpus = num("cpus", LIMITS.cpus.default);
  const replicas = Math.round(num("replicas", LIMITS.replicas.default));
  if (!(memory_mb >= LIMITS.memory_mb.min && memory_mb <= LIMITS.memory_mb.max)) throw new DbError(400, "bad_request", `memory_mb: ${LIMITS.memory_mb.min}-${LIMITS.memory_mb.max}`);
  if (!(cpus >= LIMITS.cpus.min && cpus <= LIMITS.cpus.max)) throw new DbError(400, "bad_request", `cpus: ${LIMITS.cpus.min}-${LIMITS.cpus.max}`);
  if (!(replicas >= LIMITS.replicas.min && replicas <= LIMITS.replicas.max)) throw new DbError(400, "bad_request", `replicas: ${LIMITS.replicas.min}-${LIMITS.replicas.max}`);
  return { name, memory_mb, millicpus: Math.round(cpus * 1000), replicas };
}

const toRow = (r: Row): DbRow => ({
  id: String(r.id),
  user_id: String(r.user_id),
  name: String(r.name),
  app_name: String(r.app_name),
  node_id: String(r.node_id),
  engine: String(r.engine ?? "postgres"),
  memory_mb: Number(r.memory_mb),
  millicpus: Number(r.millicpus),
  replicas: Number(r.replicas),
  status: String(r.status) as DbStatus,
  pending: (r.pending ?? null) as DbAction | null,
  rev: Number(r.rev),
  claimed_at: (r.claimed_at ?? null) as string | null,
  app_id: (r.app_id ?? null) as string | null,
  token_sealed: (r.token_sealed ?? null) as string | null,
  ro_token_sealed: (r.ro_token_sealed ?? null) as string | null,
  progress: (r.progress ?? null) as string | null,
  error: (r.error ?? null) as string | null,
  created_at: String(r.created_at),
  updated_at: String(r.updated_at),
});

export function createDbStore(sql: Sql, now: () => Date = () => new Date()) {
  let ready: Promise<void> | null = null;
  const ensure = () =>
    (ready ??= (async () => {
      for (const q of DB_SCHEMA) await sql.run(q);
    })().catch((e) => {
      ready = null;
      throw e;
    }));
  const iso = () => now().toISOString();
  const store = {
    ensure,
    async get(userId: string, name: string): Promise<DbRow | null> {
      await ensure();
      const r = await sql.all(`SELECT * FROM c0_databases WHERE user_id = ? AND name = ?`, [userId, name]);
      return r[0] ? toRow(r[0]) : null;
    },
    async byId(id: string): Promise<DbRow | null> {
      await ensure();
      const r = await sql.all(`SELECT * FROM c0_databases WHERE id = ?`, [id]);
      return r[0] ? toRow(r[0]) : null;
    },
    async forUser(userId: string): Promise<DbRow[]> {
      await ensure();
      return (await sql.all(`SELECT * FROM c0_databases WHERE user_id = ? ORDER BY created_at`, [userId])).map(toRow);
    },
    async insert(userId: string, nodeId: string, c: CreateInput): Promise<DbRow> {
      await ensure();
      const t = iso();
      const id = `db_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
      await sql.run(
        `INSERT INTO c0_databases (id, user_id, name, app_name, node_id, engine, memory_mb, millicpus, replicas, status, pending, rev, progress, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'postgres', ?, ?, ?, 'queued', 'create', 1, 'waiting for the c0mpute cloud node', ?, ?)`,
        [id, userId, c.name, appNameFor(userId, c.name), nodeId, c.memory_mb, c.millicpus, c.replicas, t, t],
      );
      return (await store.byId(id))!;
    },
    /** Queue an action: bumps rev so a late report for the old job is ignored. */
    async queue(id: string, action: DbAction): Promise<DbRow> {
      await ensure();
      const t = iso();
      await sql.run(
        `UPDATE c0_databases SET pending = ?, status = 'queued', rev = rev + 1, claimed_at = NULL, error = NULL, progress = ?, updated_at = ? WHERE id = ?`,
        [action, action === "destroy" ? "waiting for the c0mpute cloud node to delete it" : "waiting for the c0mpute cloud node", t, id],
      );
      return (await store.byId(id))!;
    },
    async remove(id: string): Promise<void> {
      await ensure();
      await sql.run(`DELETE FROM c0_databases WHERE id = ?`, [id]);
    },
    /** The cloud node's poll: claim up to `limit` pending jobs (fresh, or claimed and gone quiet). */
    async claim(nodeId: string, limit = 2): Promise<DbRow[]> {
      await ensure();
      const stale = new Date(now().getTime() - CLAIM_TIMEOUT_MS).toISOString();
      const rows = (
        await sql.all(`SELECT * FROM c0_databases WHERE node_id = ? AND pending IS NOT NULL AND (claimed_at IS NULL OR claimed_at < ?) ORDER BY updated_at LIMIT ?`, [nodeId, stale, limit])
      ).map(toRow);
      const t = iso();
      const out: DbRow[] = [];
      for (const r of rows) {
        const status: DbStatus = r.pending === "destroy" ? "destroying" : "creating";
        await sql.run(`UPDATE c0_databases SET status = ?, claimed_at = ?, progress = ?, updated_at = ? WHERE id = ? AND rev = ?`, [status, t, "the cloud node picked it up", t, r.id, r.rev]);
        out.push({ ...r, status, claimed_at: t, progress: "the cloud node picked it up" });
      }
      return out;
    },
    async patch(id: string, rev: number, p: Partial<Pick<DbRow, "status" | "pending" | "claimed_at" | "app_id" | "token_sealed" | "ro_token_sealed" | "progress" | "error">>): Promise<boolean> {
      await ensure();
      const keys = Object.keys(p) as (keyof typeof p)[];
      const before = await store.byId(id);
      if (!before || before.rev !== rev) return false;
      await sql.run(`UPDATE c0_databases SET ${[...keys.map((k) => `${k} = ?`), "updated_at = ?"].join(", ")} WHERE id = ? AND rev = ?`, [...keys.map((k) => p[k] ?? null), iso(), id, rev]);
      return true;
    },
  };
  return store;
}
export type DbStore = ReturnType<typeof createDbStore>;

export type Sealer = { seal: (plain: string, aad: string) => string; open: (sealed: string, aad: string) => string | null };
export type CloudNode = { id: string; user_id: string; version: string | null; last_seen_at: string | null };
/** The gateway's public app status (`GET /apps/v1/apps/<id>`), or null. */
export type LiveFetch = (appId: string) => Promise<Record<string, unknown> | null>;
/** `GET <url>/v1/info` with the owner token, or null. */
export type InfoFetch = (url: string, token: string) => Promise<Record<string, unknown> | null>;

export type DbDeps = {
  store: DbStore;
  sealer: Sealer | null;
  cloudNode: () => Promise<CloudNode | null>;
  gateway: string;
  live: LiveFetch;
  info: InfoFetch;
  maxPerAccount: number;
  /** peer id -> where it is ("Vienna, AT"), for the holders list. */
  regions: Record<string, string>;
  /** Charging (lib/databases/billing.ts): what an account owes, and one database's charges. Absent: metered only. */
  billing?: {
    owedMicros: (userId: string) => Promise<number>;
    summary: (userId: string, appId: string) => Promise<Record<string, unknown>>;
  };
};

export function createDbService(d: DbDeps) {
  const urlFor = (appId: string) => `${d.gateway.replace(/\/+$/, "")}/a/${appId}`;
  const aad = (r: DbRow, which: "rw" | "ro") => `c0db:${r.id}:${which}`;

  /** The cloud node, if it can take database jobs right now. */
  async function usableNode(): Promise<CloudNode> {
    const n = await d.cloudNode();
    if (!n) throw new DbError(503, "unavailable", "database hosting is not configured on this server (no cloud node)");
    if (!versionAtLeast(n.version, MIN_NODE_VERSION)) throw new DbError(503, "unavailable", `the c0mpute cloud node runs ${n.version ?? "an unknown version"}; databases need ${MIN_NODE_VERSION} or newer`);
    return n;
  }

  function view(r: DbRow, live?: Record<string, unknown> | null, info?: Record<string, unknown> | null) {
    const app = (live?.app ?? null) as Record<string, unknown> | null;
    const states = (Array.isArray(app?.holder_states) ? app!.holder_states : []) as Record<string, unknown>[];
    const holders = states.map((h) => ({
      peer: String(h.peer ?? ""),
      role: String(h.role ?? ""),
      healthy: h.healthy === true,
      region: d.regions[String(h.peer ?? "")] ?? null,
    }));
    return {
      name: r.name,
      engine: r.engine,
      status: r.status,
      app_id: r.app_id,
      url: r.app_id ? `${urlFor(r.app_id)}/` : null,
      memory_mb: r.memory_mb,
      cpus: r.millicpus / 1000,
      replicas: r.replicas,
      progress: r.progress,
      error: r.error,
      created_at: r.created_at,
      updated_at: r.updated_at,
      ...(live !== undefined
        ? {
            live: app
              ? {
                  healthy: app.healthy === true,
                  copies: holders.length,
                  primary: (app.primary as string) ?? null,
                  holders,
                  warnings: Array.isArray(app.warnings) ? app.warnings : [],
                }
              : null,
          }
        : {}),
      ...(info !== undefined
        ? {
            info: info
              ? {
                  server_version: info.server_version ?? null,
                  pgvector: info.pgvector ?? null,
                  postgis: info.postgis ?? null,
                  size_bytes: Number(info.size_bytes ?? 0) || 0,
                  capabilities: info.capabilities ?? [],
                  extensions: info.extensions ?? [],
                }
              : null,
          }
        : {}),
      meter: { billed_by: "c0mpute apps meter", rates: "$0.01 per CPU-hour, $0.002 per RAM GiB-hour, $0.004 per disk GiB-month, $0.01 per egress GiB", note: METER_NOTE },
    };
  }

  async function mine(userId: string, name: string): Promise<DbRow> {
    const r = await d.store.get(userId, String(name || "").toLowerCase());
    if (!r) throw new DbError(404, "not_found", `no database named ${name}`);
    return r;
  }

  return {
    view,
    async list(userId: string) {
      const rows = await d.store.forUser(userId);
      const lives = await Promise.all(rows.map((r) => (r.app_id ? d.live(r.app_id).catch(() => null) : Promise.resolve(null))));
      return rows.map((r, i) => view(r, lives[i]));
    },
    async create(userId: string, body: unknown) {
      const c = parseCreate(body);
      if (await d.store.get(userId, c.name)) throw new DbError(409, "exists", `you already have a database named ${c.name}`);
      if ((await d.store.forUser(userId)).length >= d.maxPerAccount) throw new DbError(409, "limit", `at most ${d.maxPerAccount} databases per account for now`);
      if (!d.sealer) throw new DbError(503, "unavailable", "saving database tokens is not configured on this server");
      const owed = d.billing ? await d.billing.owedMicros(userId) : 0;
      if (owed > 0) throw new DbError(402, "unpaid", `your databases have ${usd(owed)} of unpaid usage: add to your c0mpute balance (it is charged within the hour), then create another`);
      const node = await usableNode();
      return view(await d.store.insert(userId, node.id, c));
    },
    async get(userId: string, name: string) {
      const r = await mine(userId, name);
      if (!r.app_id) return view(r, null, null);
      const token = d.sealer && r.token_sealed ? d.sealer.open(r.token_sealed, aad(r, "rw")) : null;
      const [live, info, billing] = await Promise.all([
        d.live(r.app_id).catch(() => null),
        token ? d.info(urlFor(r.app_id), token).catch(() => null) : Promise.resolve(null),
        d.billing ? d.billing.summary(userId, r.app_id).catch(() => null) : Promise.resolve(null),
      ]);
      return { ...view(r, live, info), ...(billing ? { billing } : {}) };
    },
    async credentials(userId: string, name: string) {
      const r = await mine(userId, name);
      if (r.status !== "ready" || !r.app_id) throw new DbError(409, "not_ready", `${r.name} is ${r.status}; credentials come once it is ready`);
      const open = (s: string | null, w: "rw" | "ro") => (s && d.sealer ? d.sealer.open(s, aad(r, w)) : null);
      const token = open(r.token_sealed, "rw");
      if (!token) throw new DbError(500, "sealed", "this database's token cannot be opened on this server");
      const url = `${urlFor(r.app_id)}/`;
      return {
        name: r.name,
        url,
        sql_url: `${urlFor(r.app_id)}/v1/sql`,
        token,
        ro_token: open(r.ro_token_sealed, "ro"),
        curl: `curl -s ${urlFor(r.app_id)}/v1/sql -H 'authorization: Bearer <token>' -H 'content-type: application/json' -d '{"query":"select version()"}'`,
      };
    },
    async destroy(userId: string, name: string) {
      const r = await mine(userId, name);
      // Never reached the network: nothing to delete there.
      if (!r.app_id && (r.status === "failed" || (r.status === "queued" && r.pending === "create"))) {
        await d.store.remove(r.id);
        return { name: r.name, status: "destroyed" as const };
      }
      if (r.pending === "destroy") return view(r);
      await usableNode();
      return view(await d.store.queue(r.id, "destroy"));
    },

    // ── the cloud node ─────────────────────────────────────────────────────
    /** Jobs for the node's poll; only the cloud node, only from a new enough release. */
    async jobs(node: CloudNode) {
      const cloud = await d.cloudNode();
      if (!cloud || cloud.id !== node.id || !versionAtLeast(node.version, MIN_NODE_VERSION)) return [];
      const rows = await d.store.claim(node.id);
      return rows.map((r) => ({
        id: r.id,
        rev: r.rev,
        kind: "db",
        action: r.pending === "destroy" ? "db-destroy" : "db-create",
        name: r.app_name,
        db: { engine: r.engine, memory_mb: r.memory_mb, cpus: r.millicpus / 1000, replicas: r.replicas },
      }));
    },
    /** The node's report for one job; `rev` must match. */
    async report(callerUserId: string, nodeId: string, id: string, b: Record<string, unknown>) {
      const cloud = await d.cloudNode();
      // Only the account that runs the cloud node reports for it.
      if (!cloud || cloud.id !== nodeId || cloud.user_id !== callerUserId) throw new DbError(403, "forbidden", "only the cloud node reports database jobs");
      const r = await d.store.byId(id);
      if (!r || r.node_id !== nodeId) throw new DbError(404, "not_found", "no such database job");
      const rev = Number(b.rev);
      if (rev !== r.rev) return { stale: true };
      const text = (v: unknown, n: number) => (typeof v === "string" ? v.replace(/[\u0000-\u001f]/g, " ").slice(0, n) : null);
      if (typeof b.progress === "string" && b.ok === undefined) {
        await d.store.patch(r.id, rev, { progress: text(b.progress, 300) });
        return { ok: true };
      }
      if (b.ok !== true) {
        await d.store.patch(r.id, rev, { status: "failed", pending: null, claimed_at: null, error: text(b.error, 600) ?? "the job failed", progress: null });
        return { ok: true };
      }
      if (r.pending === "destroy") {
        await d.store.remove(r.id);
        return { ok: true, deleted: true };
      }
      const appId = text(b.app_id, 64);
      const token = text(b.token, 200);
      const ro = text(b.ro_token, 200);
      if (!appId || !/^[0-9a-f]{20}$/.test(appId) || !token) throw new DbError(400, "bad_request", "a create report needs app_id and token");
      if (!d.sealer) throw new DbError(503, "unavailable", "no sealer");
      await d.store.patch(r.id, rev, {
        status: "ready",
        pending: null,
        claimed_at: null,
        app_id: appId,
        token_sealed: d.sealer.seal(token, aad(r, "rw")),
        ro_token_sealed: ro ? d.sealer.seal(ro, aad(r, "ro")) : null,
        error: null,
        progress: text(b.note, 300),
      });
      return { ok: true };
    },
  };
}
export type DbService = ReturnType<typeof createDbService>;
