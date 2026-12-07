// Short-lived scoped sandbox tokens (DIP 0055). The owner of a sandbox hands
// an agent a token that works on that one sandbox's endpoints, for at most an
// hour, for the scopes named: it cannot list, create or delete sandboxes,
// mint more tokens, or touch anything else on the account. Only a SHA-256 of
// the token is stored.

import { createHash, randomBytes } from "node:crypto";
import type { Sql } from "../chat/store";
import { ExecError } from "../exec/service";

export const TOKEN_PREFIX = "c0sbt_";
export const TOKEN_SCOPES = ["exec", "files:read", "files:write", "processes"] as const;
export type TokenScope = (typeof TOKEN_SCOPES)[number];
export const MAX_TOKEN_TTL_S = 3600;
export const DEFAULT_TOKEN_TTL_S = 900;
/** Live tokens per sandbox (old ones are pruned as new ones are made). */
export const MAX_TOKENS_PER_SANDBOX = 50;

export const TOKEN_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS sandbox_tokens (
     id           TEXT PRIMARY KEY,
     token_hash   TEXT NOT NULL UNIQUE,
     sandbox_id   TEXT NOT NULL,
     user_id      TEXT NOT NULL,
     coinpay_sub  TEXT,
     scopes       TEXT NOT NULL,
     label        TEXT,
     expires_at   TEXT NOT NULL,
     created_at   TEXT NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS idx_sandbox_tokens_sbx ON sandbox_tokens(sandbox_id, expires_at)`,
];

export const hashToken = (t: string) => createHash("sha256").update(`c0sbt-v1:${t}`).digest("hex");
export const isSandboxToken = (t: string | null | undefined): t is string => typeof t === "string" && t.startsWith(TOKEN_PREFIX);

/** The caller a valid token stands for: the sandbox owner, limited to one sandbox and some scopes. */
export type TokenGrant = { id: string; coinpay_sub: string | null; sandbox_id: string; scopes: TokenScope[]; token_id: string; expires_at: string };

export function parseScopes(raw: unknown): TokenScope[] {
  if (!Array.isArray(raw) || !raw.length) throw new ExecError(400, "bad_request", `scopes: a non-empty list of ${TOKEN_SCOPES.join(", ")}`);
  const out = new Set<TokenScope>();
  for (const s of raw) {
    if (typeof s !== "string" || !(TOKEN_SCOPES as readonly string[]).includes(s)) throw new ExecError(400, "bad_request", `scopes: unknown scope ${JSON.stringify(s)} (one of ${TOKEN_SCOPES.join(", ")})`);
    out.add(s as TokenScope);
  }
  return [...out];
}

export function createTokenStore(sql: Sql, now: () => number = Date.now) {
  let ready: Promise<void> | null = null;
  const ensure = () =>
    (ready ??= (async () => {
      for (const q of TOKEN_SCHEMA) await sql.run(q);
    })().catch((e) => {
      ready = null;
      throw e;
    }));
  const iso = (t = now()) => new Date(t).toISOString();

  return {
    ensure,
    /** Mint a token for a sandbox the caller owns (the caller checks ownership first). */
    async create(owner: { id: string; coinpay_sub: string | null }, sandboxId: string, body: unknown) {
      await ensure();
      const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
      const ttl = b.ttl_s == null ? DEFAULT_TOKEN_TTL_S : Math.floor(Number(b.ttl_s));
      if (!Number.isFinite(ttl) || ttl < 30 || ttl > MAX_TOKEN_TTL_S) throw new ExecError(400, "bad_request", `ttl_s: 30 to ${MAX_TOKEN_TTL_S} seconds`);
      const scopes = parseScopes(b.scopes);
      const label = b.label == null ? null : String(b.label).slice(0, 80);
      await sql.run(`DELETE FROM sandbox_tokens WHERE sandbox_id = ? AND expires_at < ?`, [sandboxId, iso()]);
      const live = await sql.all(`SELECT COUNT(*) AS n FROM sandbox_tokens WHERE sandbox_id = ?`, [sandboxId]);
      if (Number(live[0]?.n ?? 0) >= MAX_TOKENS_PER_SANDBOX) throw new ExecError(429, "too_many", `at most ${MAX_TOKENS_PER_SANDBOX} live tokens per sandbox; revoke some or wait for them to expire`);
      const token = `${TOKEN_PREFIX}${randomBytes(24).toString("base64url")}`;
      const id = `sbt_${randomBytes(9).toString("base64url")}`;
      const expires = iso(now() + ttl * 1000);
      await sql.run(
        `INSERT INTO sandbox_tokens (id, token_hash, sandbox_id, user_id, coinpay_sub, scopes, label, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, hashToken(token), sandboxId, owner.id, owner.coinpay_sub, scopes.join(" "), label, expires, iso()],
      );
      return { object: "sandbox.token", id, token, sandbox: sandboxId, scopes, label, expires_at: expires, ttl_s: ttl };
    },

    /** The grant behind a token, or why it is refused. */
    async lookup(token: string): Promise<{ ok: true; grant: TokenGrant } | { ok: false; status: 401; reason: string }> {
      await ensure();
      const r = (await sql.all(`SELECT * FROM sandbox_tokens WHERE token_hash = ?`, [hashToken(token)]))[0];
      if (!r) return { ok: false, status: 401, reason: "unknown or revoked sandbox token" };
      if (Date.parse(String(r.expires_at)) <= now()) return { ok: false, status: 401, reason: "this sandbox token has expired" };
      return {
        ok: true,
        grant: {
          id: String(r.user_id),
          coinpay_sub: r.coinpay_sub == null ? null : String(r.coinpay_sub),
          sandbox_id: String(r.sandbox_id),
          scopes: String(r.scopes).split(" ").filter(Boolean) as TokenScope[],
          token_id: String(r.id),
          expires_at: String(r.expires_at),
        },
      };
    },

    async list(sandboxId: string) {
      await ensure();
      const rows = await sql.all(`SELECT id, scopes, label, expires_at, created_at FROM sandbox_tokens WHERE sandbox_id = ? AND expires_at > ? ORDER BY created_at DESC`, [sandboxId, iso()]);
      return rows.map((r) => ({ object: "sandbox.token", id: String(r.id), scopes: String(r.scopes).split(" "), label: r.label == null ? null : String(r.label), expires_at: String(r.expires_at), created_at: String(r.created_at) }));
    },

    async revoke(sandboxId: string, tokenId: string) {
      await ensure();
      await sql.run(`DELETE FROM sandbox_tokens WHERE sandbox_id = ? AND id = ?`, [sandboxId, tokenId]);
      return { id: tokenId, revoked: true };
    },

    async removeAll(sandboxId: string) {
      await ensure();
      await sql.run(`DELETE FROM sandbox_tokens WHERE sandbox_id = ?`, [sandboxId]);
    },
  };
}

export type TokenStore = ReturnType<typeof createTokenStore>;

/**
 * Who may call a sandbox route: an account (session or full API key) on any
 * sandbox it owns, or a sandbox token on its own sandbox with the scope the
 * route needs. Account-only routes pass `scope: null`.
 *
 * Returns the buyer to act as, or the refusal: 401 for a missing, unknown or
 * expired token, 403 for a token on another sandbox or without the scope.
 */
export type SandboxAccess = { kind: "account"; id: string; coinpay_sub: string | null } | { kind: "token"; id: string; coinpay_sub: string | null; grant: TokenGrant };

export function checkGrant(grant: TokenGrant, sandboxId: string | null, scope: TokenScope | "any" | null): { ok: true } | { ok: false; status: 403; reason: string } {
  if (scope === null) return { ok: false, status: 403, reason: "sandbox tokens cannot do this: use your account's API key" };
  if (sandboxId === null || grant.sandbox_id !== sandboxId) return { ok: false, status: 403, reason: "this sandbox token is for another sandbox" };
  if (scope !== "any" && !grant.scopes.includes(scope)) return { ok: false, status: 403, reason: `this sandbox token lacks the ${scope} scope` };
  return { ok: true };
}
