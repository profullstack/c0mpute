// c0mpute tools storage, in the site database (tables created on first use):
//
//   tool_connections  linked accounts, owner = CoinPay sub (or c0mpute:<id>
//                     for an account without CoinPay), never an email. The
//                     credential is sealed (crypto.ts) and never selected by
//                     any listing.
//   tool_calls        the usage ledger and audit log: one row per executed
//                     call with the cost, outcome, duration, firewall verdict,
//                     the arguments with secrets stripped and the result size.
//   tool_free         free calls used per owner per UTC day.
//   tool_settings     per-owner firewall settings (ThreatCrush key sealed).
//   tool_oauth_pending  OAuth 2.1 state -> PKCE verifier (sealed), 15 minutes.

import { randomBytes } from "node:crypto";
import type { Sql } from "../chat/store";
import { openSecret, sealSecret, secretAad } from "./crypto";
import type { AuthKind, ProviderId } from "./providers";

export const MAX_PER_PROVIDER = 10;

export const TOOLS_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS tool_connections (
    id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    provider TEXT NOT NULL,
    label TEXT NOT NULL,
    auth_kind TEXT NOT NULL,
    secret TEXT NOT NULL,
    meta TEXT NOT NULL DEFAULT '{}',
    scopes TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'active',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    last_used_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS tool_connections_owner ON tool_connections (owner, provider)`,
  `CREATE TABLE IF NOT EXISTS tool_calls (
    id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    tool TEXT NOT NULL,
    connection_id TEXT,
    via TEXT NOT NULL,
    status TEXT NOT NULL,
    cost_usd REAL NOT NULL DEFAULT 0,
    free INTEGER NOT NULL DEFAULT 0,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    verdict TEXT,
    args TEXT,
    result_bytes INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS tool_calls_owner ON tool_calls (owner, created_at)`,
  `CREATE TABLE IF NOT EXISTS tool_free (
    owner TEXT NOT NULL,
    day TEXT NOT NULL,
    n INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (owner, day)
  )`,
  `CREATE TABLE IF NOT EXISTS tool_settings (
    owner TEXT PRIMARY KEY,
    firewall INTEGER NOT NULL DEFAULT 0,
    firewall_key TEXT,
    fail_reads TEXT NOT NULL DEFAULT 'open',
    fail_writes TEXT NOT NULL DEFAULT 'closed',
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS tool_oauth_pending (
    state TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    provider TEXT NOT NULL,
    label TEXT NOT NULL,
    verifier TEXT NOT NULL,
    return_to TEXT,
    created_at INTEGER NOT NULL
  )`,
];

export type ConnectionMeta = {
  /** generic http: the API base every call must stay under. */
  base_url?: string;
  /** generic http: the header the credential goes in (default Authorization: Bearer). */
  header?: string;
  /** Who the credential belongs to on the provider (login, workspace), when known. */
  account?: string;
  /** oauth2: access token expiry (ms since epoch). */
  expires_at?: number;
  /** Module providers: the connection's non-secret values (site, shop, subdomain, email, data center). */
  fields?: Record<string, string>;
};

/** A connection as every API returns it: never the secret. */
export type Connection = {
  id: string;
  owner: string;
  provider: ProviderId;
  label: string;
  auth_kind: AuthKind;
  meta: ConnectionMeta;
  scopes: string[];
  status: "active" | "revoked" | "error";
  created_at: string;
  updated_at: string;
  last_used_at: string | null;
};

/** oauth2 secrets are a JSON record; token secrets the bare credential. */
export type OAuthSecret = { access_token: string; refresh_token?: string | null; token_type?: string };

export type Settings = { firewall: boolean; has_key: boolean; fail_reads: "open" | "closed"; fail_writes: "open" | "closed"; updated_at: string | null };

export type CallRow = {
  id: string;
  owner: string;
  tool: string;
  connection_id: string | null;
  via: string;
  status: string;
  cost_usd: number;
  free: boolean;
  duration_ms: number;
  verdict: string | null;
  args: unknown;
  result_bytes: number;
  error: string | null;
  created_at: string;
};

export class ToolStoreError extends Error {
  constructor(
    message: string,
    public status = 400,
  ) {
    super(message);
  }
}

type Row = Record<string, unknown>;
const now = () => new Date().toISOString();
export const newId = (prefix: string) => `${prefix}_${randomBytes(12).toString("base64url")}`;

function toConnection(r: Row): Connection {
  let meta: ConnectionMeta = {};
  try {
    meta = JSON.parse(String(r.meta ?? "{}"));
  } catch {}
  return {
    id: String(r.id),
    owner: String(r.owner),
    provider: String(r.provider) as ProviderId,
    label: String(r.label),
    auth_kind: String(r.auth_kind) as AuthKind,
    meta,
    scopes: String(r.scopes ?? "").split(/[\s,]+/).filter(Boolean),
    status: String(r.status) as Connection["status"],
    created_at: String(r.created_at),
    updated_at: String(r.updated_at),
    last_used_at: r.last_used_at ? String(r.last_used_at) : null,
  };
}

const COLS = "id, owner, provider, label, auth_kind, meta, scopes, status, created_at, updated_at, last_used_at";

export function createToolStore(sql: Sql, opts: { key: Buffer | null }) {
  let ready: Promise<void> | null = null;
  const init = () =>
    (ready ??= (async () => {
      for (const q of TOOLS_SCHEMA) await sql.run(q);
    })().catch((e) => {
      ready = null;
      throw e;
    }));

  return {
    keyConfigured: () => !!opts.key,

    async list(owner: string): Promise<Connection[]> {
      await init();
      const rows = await sql.all(`SELECT ${COLS} FROM tool_connections WHERE owner = ? AND status != 'revoked' ORDER BY created_at DESC`, [owner]);
      return rows.map(toConnection);
    },

    async get(owner: string, id: string): Promise<Connection | null> {
      await init();
      const rows = await sql.all(`SELECT ${COLS} FROM tool_connections WHERE owner = ? AND id = ? AND status != 'revoked'`, [owner, id]);
      return rows[0] ? toConnection(rows[0]) : null;
    },

    async add(c: { owner: string; provider: ProviderId; label: string; auth_kind: AuthKind; secret: string; meta?: ConnectionMeta; scopes?: string[] }): Promise<Connection> {
      await init();
      const n = await sql.all(`SELECT COUNT(*) AS n FROM tool_connections WHERE owner = ? AND provider = ? AND status != 'revoked'`, [c.owner, c.provider]);
      if (Number(n[0]?.n ?? 0) >= MAX_PER_PROVIDER) throw new ToolStoreError(`at most ${MAX_PER_PROVIDER} ${c.provider} connections per account; remove one first`, 409);
      const id = newId("conn");
      const t = now();
      const sealed = sealSecret(opts.key, c.secret, secretAad(c.owner, id, "secret"));
      await sql.run(
        `INSERT INTO tool_connections (id, owner, provider, label, auth_kind, secret, meta, scopes, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
        [id, c.owner, c.provider, c.label, c.auth_kind, sealed, JSON.stringify(c.meta ?? {}), (c.scopes ?? []).join(" "), t, t],
      );
      return (await this.get(c.owner, id)) as Connection;
    },

    /** The credential, server-side only. null when it cannot be opened. */
    async secret(owner: string, id: string): Promise<string | null> {
      await init();
      const rows = await sql.all(`SELECT secret FROM tool_connections WHERE owner = ? AND id = ? AND status != 'revoked'`, [owner, id]);
      if (!rows[0]) return null;
      return openSecret(opts.key, String(rows[0].secret), secretAad(owner, id, "secret"));
    },

    async replaceSecret(owner: string, id: string, secret: string, meta?: ConnectionMeta): Promise<void> {
      await init();
      const sealed = sealSecret(opts.key, secret, secretAad(owner, id, "secret"));
      if (meta) await sql.run(`UPDATE tool_connections SET secret = ?, meta = ?, status = 'active', updated_at = ? WHERE owner = ? AND id = ?`, [sealed, JSON.stringify(meta), now(), owner, id]);
      else await sql.run(`UPDATE tool_connections SET secret = ?, status = 'active', updated_at = ? WHERE owner = ? AND id = ?`, [sealed, now(), owner, id]);
    },

    async rename(owner: string, id: string, label: string): Promise<boolean> {
      await init();
      if (!(await this.get(owner, id))) return false;
      await sql.run(`UPDATE tool_connections SET label = ?, updated_at = ? WHERE owner = ? AND id = ?`, [label, now(), owner, id]);
      return true;
    },

    async setStatus(owner: string, id: string, status: "active" | "error"): Promise<void> {
      await init();
      await sql.run(`UPDATE tool_connections SET status = ?, updated_at = ? WHERE owner = ? AND id = ? AND status != 'revoked'`, [status, now(), owner, id]);
    },

    /** Revoke: the sealed credential is overwritten, the row stays for the ledger. */
    async remove(owner: string, id: string): Promise<boolean> {
      await init();
      if (!(await this.get(owner, id))) return false;
      await sql.run(`UPDATE tool_connections SET status = 'revoked', secret = '', updated_at = ? WHERE owner = ? AND id = ?`, [now(), owner, id]);
      return true;
    },

    async touch(owner: string, id: string): Promise<void> {
      await init();
      await sql.run(`UPDATE tool_connections SET last_used_at = ? WHERE owner = ? AND id = ?`, [now(), owner, id]);
    },

    // ── free allowance ──
    async takeFree(owner: string, day: string): Promise<number> {
      await init();
      await sql.run(`INSERT INTO tool_free (owner, day, n) VALUES (?, ?, 1) ON CONFLICT (owner, day) DO UPDATE SET n = n + 1`, [owner, day]);
      const r = await sql.all(`SELECT n FROM tool_free WHERE owner = ? AND day = ?`, [owner, day]);
      return Number(r[0]?.n ?? 1);
    },
    async untakeFree(owner: string, day: string): Promise<void> {
      await init();
      await sql.run(`UPDATE tool_free SET n = MAX(0, n - 1) WHERE owner = ? AND day = ?`, [owner, day]);
    },
    async freeUsed(owner: string, day: string): Promise<number> {
      await init();
      const r = await sql.all(`SELECT n FROM tool_free WHERE owner = ? AND day = ?`, [owner, day]);
      return Number(r[0]?.n ?? 0);
    },

    // ── ledger / audit ──
    async record(c: Omit<CallRow, "created_at"> & { created_at?: string }): Promise<void> {
      await init();
      await sql.run(
        `INSERT INTO tool_calls (id, owner, tool, connection_id, via, status, cost_usd, free, duration_ms, verdict, args, result_bytes, error, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          c.id,
          c.owner,
          c.tool,
          c.connection_id,
          c.via,
          c.status,
          c.cost_usd,
          c.free ? 1 : 0,
          c.duration_ms,
          c.verdict,
          JSON.stringify(c.args ?? null).slice(0, 4000),
          c.result_bytes,
          c.error ? c.error.slice(0, 500) : null,
          c.created_at ?? now(),
        ],
      );
    },
    async calls(owner: string, limit = 50): Promise<CallRow[]> {
      await init();
      const rows = await sql.all(`SELECT * FROM tool_calls WHERE owner = ? ORDER BY created_at DESC LIMIT ?`, [owner, Math.min(500, Math.max(1, limit))]);
      return rows.map((r) => {
        let args: unknown = null;
        try {
          args = JSON.parse(String(r.args ?? "null"));
        } catch {}
        return {
          id: String(r.id),
          owner: String(r.owner),
          tool: String(r.tool),
          connection_id: r.connection_id ? String(r.connection_id) : null,
          via: String(r.via),
          status: String(r.status),
          cost_usd: Number(r.cost_usd),
          free: Number(r.free) === 1,
          duration_ms: Number(r.duration_ms),
          verdict: r.verdict ? String(r.verdict) : null,
          args,
          result_bytes: Number(r.result_bytes),
          error: r.error ? String(r.error) : null,
          created_at: String(r.created_at),
        };
      });
    },

    // ── firewall settings ──
    async settings(owner: string): Promise<Settings> {
      await init();
      const r = (await sql.all(`SELECT firewall, firewall_key, fail_reads, fail_writes, updated_at FROM tool_settings WHERE owner = ?`, [owner]))[0];
      if (!r) return { firewall: false, has_key: false, fail_reads: "open", fail_writes: "closed", updated_at: null };
      return {
        firewall: Number(r.firewall) === 1,
        has_key: !!r.firewall_key,
        fail_reads: r.fail_reads === "closed" ? "closed" : "open",
        fail_writes: r.fail_writes === "open" ? "open" : "closed",
        updated_at: String(r.updated_at),
      };
    },
    async firewallKey(owner: string): Promise<string | null> {
      await init();
      const r = (await sql.all(`SELECT firewall_key FROM tool_settings WHERE owner = ?`, [owner]))[0];
      if (!r?.firewall_key) return null;
      return openSecret(opts.key, String(r.firewall_key), secretAad(owner, "settings", "firewall_key"));
    },
    async saveSettings(owner: string, p: { firewall?: boolean; key?: string | null; fail_reads?: "open" | "closed"; fail_writes?: "open" | "closed" }): Promise<Settings> {
      await init();
      const cur = await this.settings(owner);
      const curKey = (await sql.all(`SELECT firewall_key FROM tool_settings WHERE owner = ?`, [owner]))[0]?.firewall_key ?? null;
      const key = p.key === undefined ? curKey : p.key === null || p.key === "" ? null : sealSecret(opts.key, p.key, secretAad(owner, "settings", "firewall_key"));
      await sql.run(
        `INSERT INTO tool_settings (owner, firewall, firewall_key, fail_reads, fail_writes, updated_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (owner) DO UPDATE SET firewall = excluded.firewall, firewall_key = excluded.firewall_key, fail_reads = excluded.fail_reads, fail_writes = excluded.fail_writes, updated_at = excluded.updated_at`,
        [owner, (p.firewall ?? cur.firewall) ? 1 : 0, key, p.fail_reads ?? cur.fail_reads, p.fail_writes ?? cur.fail_writes, now()],
      );
      return this.settings(owner);
    },

    // ── OAuth pending state ──
    async putPending(p: { state: string; owner: string; provider: ProviderId; label: string; verifier: string; return_to?: string | null }): Promise<void> {
      await init();
      await sql.run(`DELETE FROM tool_oauth_pending WHERE created_at < ?`, [Date.now() - 15 * 60_000]);
      await sql.run(`INSERT INTO tool_oauth_pending (state, owner, provider, label, verifier, return_to, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`, [
        p.state,
        p.owner,
        p.provider,
        p.label,
        sealSecret(opts.key, p.verifier, secretAad(p.owner, p.state, "verifier")),
        p.return_to ?? null,
        Date.now(),
      ]);
    },
    /** Take (and delete) a pending state; null when unknown or older than 15 minutes. */
    async takePending(state: string): Promise<{ owner: string; provider: ProviderId; label: string; verifier: string; return_to: string | null } | null> {
      await init();
      const r = (await sql.all(`SELECT * FROM tool_oauth_pending WHERE state = ?`, [state]))[0];
      if (!r) return null;
      await sql.run(`DELETE FROM tool_oauth_pending WHERE state = ?`, [state]);
      if (Number(r.created_at) < Date.now() - 15 * 60_000) return null;
      const verifier = openSecret(opts.key, String(r.verifier), secretAad(String(r.owner), state, "verifier"));
      if (!verifier) return null;
      return { owner: String(r.owner), provider: String(r.provider) as ProviderId, label: String(r.label), verifier, return_to: r.return_to ? String(r.return_to) : null };
    },
  };
}

export type ToolStore = ReturnType<typeof createToolStore>;

/** The public shape of a connection (never the secret). */
export function publicConnection(c: Connection) {
  return {
    id: c.id,
    provider: c.provider,
    label: c.label,
    auth_kind: c.auth_kind,
    account: c.meta.account ?? null,
    base_url: c.meta.base_url ?? null,
    header: c.provider === "http" ? (c.meta.header ?? "authorization") : null,
    fields: c.meta.fields ?? null,
    scopes: c.scopes,
    status: c.status,
    expires_at: c.meta.expires_at ? new Date(c.meta.expires_at).toISOString() : null,
    created_at: c.created_at,
    updated_at: c.updated_at,
    last_used_at: c.last_used_at,
  };
}
