// Grid gateway storage (DIP 0054): key policies, teams (orgs) and their
// members, and per-model monthly usage, in the site's SQLite database next to
// chat_tokens. Written against the store's two-method Sql (tests use bun:sqlite).

import { randomBytes } from "node:crypto";
import type { Sql } from "../chat/store";
import { monthKey, type KeyPolicy, type Org, type OrgRole, type PolicyPatch, type UsageRow } from "./policy";

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS grid_key_policies (
     key_id          TEXT PRIMARY KEY,
     user_id         TEXT NOT NULL,
     org_id          TEXT,
     monthly_cap_usd REAL,
     allowed_models  TEXT NOT NULL DEFAULT '[]',
     fallback        TEXT NOT NULL DEFAULT 'off',
     updated_at      TEXT NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS grid_key_policies_org ON grid_key_policies (org_id)`,
  `CREATE TABLE IF NOT EXISTS grid_orgs (
     id              TEXT PRIMARY KEY,
     name            TEXT NOT NULL,
     owner_id        TEXT NOT NULL,
     monthly_cap_usd REAL,
     created_at      TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS grid_org_members (
     org_id   TEXT NOT NULL,
     user_id  TEXT NOT NULL,
     role     TEXT NOT NULL,
     added_at TEXT NOT NULL,
     PRIMARY KEY (org_id, user_id)
   )`,
  `CREATE INDEX IF NOT EXISTS grid_org_members_user ON grid_org_members (user_id)`,
  `CREATE TABLE IF NOT EXISTS grid_usage (
     scope             TEXT NOT NULL,
     month             TEXT NOT NULL,
     model             TEXT NOT NULL,
     provider          TEXT NOT NULL,
     requests          INTEGER NOT NULL DEFAULT 0,
     prompt_tokens     INTEGER NOT NULL DEFAULT 0,
     completion_tokens INTEGER NOT NULL DEFAULT 0,
     cost_usd          REAL NOT NULL DEFAULT 0,
     PRIMARY KEY (scope, month, model, provider)
   )`,
];

export const MAX_ORGS_PER_USER = 20;
export const MAX_MEMBERS = 200;

export class GridError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

const num = (v: unknown) => (v == null ? null : Number(v));

function policyRow(r: Record<string, unknown>): KeyPolicy {
  let models: string[] = [];
  try {
    const p = JSON.parse(String(r.allowed_models ?? "[]"));
    if (Array.isArray(p)) models = p.filter((x): x is string => typeof x === "string");
  } catch {}
  return {
    key_id: String(r.key_id),
    user_id: String(r.user_id),
    org_id: (r.org_id as string) || null,
    monthly_cap_usd: num(r.monthly_cap_usd),
    allowed_models: models,
    fallback: r.fallback === "paid" ? "paid" : "off",
    updated_at: String(r.updated_at),
  };
}

function orgRow(r: Record<string, unknown>): Org {
  return { id: String(r.id), name: String(r.name), owner_id: String(r.owner_id), monthly_cap_usd: num(r.monthly_cap_usd), created_at: String(r.created_at) };
}

export function createGridStore(sql: Sql, opts: { now?: () => number } = {}) {
  const now = () => new Date((opts.now ?? Date.now)()).toISOString();
  let ready: Promise<void> | null = null;
  const init = () =>
    (ready ??= (async () => {
      for (const s of SCHEMA) await sql.run(s);
    })().catch((e) => {
      ready = null;
      throw e;
    }));

  async function role(orgId: string, userId: string): Promise<OrgRole | null> {
    const rows = await sql.all(`SELECT role FROM grid_org_members WHERE org_id = ? AND user_id = ?`, [orgId, userId]);
    const r = rows[0]?.role;
    return r === "owner" || r === "admin" || r === "member" ? r : null;
  }

  async function orgById(id: string): Promise<Org | null> {
    const rows = await sql.all(`SELECT * FROM grid_orgs WHERE id = ?`, [id]);
    return rows[0] ? orgRow(rows[0]) : null;
  }

  async function spent(scope: string, month: string): Promise<number> {
    const rows = await sql.all(`SELECT COALESCE(SUM(cost_usd), 0) AS s FROM grid_usage WHERE scope = ? AND month = ?`, [scope, month]);
    return Number(rows[0]?.s ?? 0) || 0;
  }

  return {
    init,
    role: async (orgId: string, userId: string) => (await init(), role(orgId, userId)),
    org: async (id: string) => (await init(), orgById(id)),

    /** The policy on a key, or null (a key without one is unlimited, as before). */
    async policy(keyId: string): Promise<KeyPolicy | null> {
      await init();
      const rows = await sql.all(`SELECT * FROM grid_key_policies WHERE key_id = ?`, [keyId]);
      return rows[0] ? policyRow(rows[0]) : null;
    },

    async policies(userId: string): Promise<KeyPolicy[]> {
      await init();
      return (await sql.all(`SELECT * FROM grid_key_policies WHERE user_id = ?`, [userId])).map(policyRow);
    },

    /** Set (merge) a key's policy. The caller has checked the key is theirs; org membership is checked here. */
    async setPolicy(userId: string, keyId: string, patch: PolicyPatch): Promise<KeyPolicy> {
      await init();
      if (patch.org_id) {
        const r = await role(patch.org_id, userId);
        if (!r) throw new GridError(403, "not_a_member", `you are not a member of ${patch.org_id}`);
      }
      const cur = await this.policy(keyId);
      if (cur && cur.user_id !== userId) throw new GridError(404, "not_found", "no such key");
      const next: KeyPolicy = {
        key_id: keyId,
        user_id: userId,
        org_id: patch.org_id !== undefined ? patch.org_id : (cur?.org_id ?? null),
        monthly_cap_usd: patch.monthly_cap_usd !== undefined ? patch.monthly_cap_usd : (cur?.monthly_cap_usd ?? null),
        allowed_models: patch.allowed_models ?? cur?.allowed_models ?? [],
        fallback: patch.fallback ?? cur?.fallback ?? "off",
        updated_at: now(),
      };
      await sql.run(
        `INSERT INTO grid_key_policies (key_id, user_id, org_id, monthly_cap_usd, allowed_models, fallback, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (key_id) DO UPDATE SET org_id = excluded.org_id, monthly_cap_usd = excluded.monthly_cap_usd,
           allowed_models = excluded.allowed_models, fallback = excluded.fallback, updated_at = excluded.updated_at`,
        [next.key_id, next.user_id, next.org_id, next.monthly_cap_usd, JSON.stringify(next.allowed_models), next.fallback, next.updated_at],
      );
      return next;
    },

    async clearPolicy(userId: string, keyId: string): Promise<boolean> {
      await init();
      const rows = await sql.all(`SELECT key_id FROM grid_key_policies WHERE key_id = ? AND user_id = ?`, [keyId, userId]);
      if (!rows.length) return false;
      await sql.run(`DELETE FROM grid_key_policies WHERE key_id = ?`, [keyId]);
      return true;
    },

    // ── teams ───────────────────────────────────────────────────────────────
    async createOrg(userId: string, name: string, cap: number | null): Promise<Org> {
      await init();
      const n = await sql.all(`SELECT COUNT(*) AS n FROM grid_orgs WHERE owner_id = ?`, [userId]);
      if (Number(n[0]?.n ?? 0) >= MAX_ORGS_PER_USER) throw new GridError(429, "too_many_orgs", `at most ${MAX_ORGS_PER_USER} teams per account`);
      const org: Org = { id: `org_${randomBytes(9).toString("hex")}`, name, owner_id: userId, monthly_cap_usd: cap, created_at: now() };
      await sql.run(`INSERT INTO grid_orgs (id, name, owner_id, monthly_cap_usd, created_at) VALUES (?, ?, ?, ?, ?)`, [org.id, org.name, org.owner_id, org.monthly_cap_usd, org.created_at]);
      await sql.run(`INSERT INTO grid_org_members (org_id, user_id, role, added_at) VALUES (?, ?, 'owner', ?)`, [org.id, userId, org.created_at]);
      return org;
    },

    async orgsFor(userId: string): Promise<Array<Org & { role: OrgRole }>> {
      await init();
      const rows = await sql.all(
        `SELECT o.*, m.role AS role FROM grid_orgs o JOIN grid_org_members m ON m.org_id = o.id WHERE m.user_id = ? ORDER BY o.created_at`,
        [userId],
      );
      return rows.map((r) => ({ ...orgRow(r), role: r.role as OrgRole }));
    },

    async updateOrg(userId: string, orgId: string, patch: { name?: string; monthly_cap_usd?: number | null }): Promise<Org> {
      await init();
      const r = await role(orgId, userId);
      if (!r) throw new GridError(404, "not_found", "no such team");
      if (r === "member") throw new GridError(403, "forbidden", "only a team owner or admin can change it");
      const cur = (await orgById(orgId))!;
      const next = { ...cur, ...(patch.name !== undefined ? { name: patch.name } : {}), ...(patch.monthly_cap_usd !== undefined ? { monthly_cap_usd: patch.monthly_cap_usd } : {}) };
      await sql.run(`UPDATE grid_orgs SET name = ?, monthly_cap_usd = ? WHERE id = ?`, [next.name, next.monthly_cap_usd, orgId]);
      return next;
    },

    async deleteOrg(userId: string, orgId: string): Promise<boolean> {
      await init();
      const r = await role(orgId, userId);
      if (!r) return false;
      if (r !== "owner") throw new GridError(403, "forbidden", "only the team owner can delete it");
      await sql.run(`DELETE FROM grid_org_members WHERE org_id = ?`, [orgId]);
      await sql.run(`UPDATE grid_key_policies SET org_id = NULL WHERE org_id = ?`, [orgId]);
      await sql.run(`DELETE FROM grid_orgs WHERE id = ?`, [orgId]);
      return true;
    },

    async members(userId: string, orgId: string): Promise<Array<{ user_id: string; name: string | null; did: string | null; role: OrgRole; added_at: string }>> {
      await init();
      if (!(await role(orgId, userId))) throw new GridError(404, "not_found", "no such team");
      const rows = await sql.all(
        `SELECT m.user_id, m.role, m.added_at, u.name, u.did FROM grid_org_members m LEFT JOIN chat_users u ON u.id = m.user_id WHERE m.org_id = ? ORDER BY m.added_at`,
        [orgId],
      );
      return rows.map((r) => ({ user_id: String(r.user_id), name: (r.name as string) ?? null, did: (r.did as string) ?? null, role: r.role as OrgRole, added_at: String(r.added_at) }));
    },

    /** Add a member by account id or DID. Owner/admin only; only the owner adds admins. */
    async addMember(userId: string, orgId: string, who: string, newRole: "admin" | "member"): Promise<{ user_id: string; role: OrgRole }> {
      await init();
      const r = await role(orgId, userId);
      if (!r) throw new GridError(404, "not_found", "no such team");
      if (r === "member") throw new GridError(403, "forbidden", "only a team owner or admin can add members");
      if (newRole === "admin" && r !== "owner") throw new GridError(403, "forbidden", "only the team owner can add admins");
      const found = await sql.all(`SELECT id FROM chat_users WHERE id = ? OR did = ? LIMIT 1`, [who, who]);
      const target = found[0]?.id ? String(found[0].id) : null;
      if (!target) throw new GridError(404, "no_such_user", "no c0mpute account with that id or DID");
      const n = await sql.all(`SELECT COUNT(*) AS n FROM grid_org_members WHERE org_id = ?`, [orgId]);
      if (Number(n[0]?.n ?? 0) >= MAX_MEMBERS) throw new GridError(429, "too_many_members", `at most ${MAX_MEMBERS} members per team`);
      const existing = await role(orgId, target);
      if (existing === "owner") throw new GridError(409, "is_owner", "that account owns the team");
      await sql.run(
        `INSERT INTO grid_org_members (org_id, user_id, role, added_at) VALUES (?, ?, ?, ?) ON CONFLICT (org_id, user_id) DO UPDATE SET role = excluded.role`,
        [orgId, target, newRole, now()],
      );
      return { user_id: target, role: newRole };
    },

    /** Remove a member (owner/admin), or leave (anyone but the owner). Their keys drop out of the team. */
    async removeMember(userId: string, orgId: string, target: string): Promise<boolean> {
      await init();
      const r = await role(orgId, userId);
      if (!r) throw new GridError(404, "not_found", "no such team");
      const tr = await role(orgId, target);
      if (!tr) return false;
      if (tr === "owner") throw new GridError(409, "is_owner", "the owner cannot leave; delete the team instead");
      if (target !== userId && (r === "member" || (tr === "admin" && r !== "owner"))) throw new GridError(403, "forbidden", "not allowed to remove that member");
      await sql.run(`DELETE FROM grid_org_members WHERE org_id = ? AND user_id = ?`, [orgId, target]);
      await sql.run(`UPDATE grid_key_policies SET org_id = NULL WHERE org_id = ? AND user_id = ?`, [orgId, target]);
      return true;
    },

    // ── usage ───────────────────────────────────────────────────────────────
    spent: async (scope: string, month = monthKey((opts.now ?? Date.now)())) => (await init(), spent(scope, month)),

    /** Count one answer against the key and (when it has one) its team. */
    async record(keyId: string, orgId: string | null, u: { model: string; provider: string; prompt_tokens: number; completion_tokens: number; cost_usd: number }): Promise<void> {
      await init();
      const month = monthKey((opts.now ?? Date.now)());
      const model = u.model.slice(0, 120) || "unknown";
      for (const scope of [`key:${keyId}`, ...(orgId ? [`org:${orgId}`] : [])]) {
        await sql.run(
          `INSERT INTO grid_usage (scope, month, model, provider, requests, prompt_tokens, completion_tokens, cost_usd)
           VALUES (?, ?, ?, ?, 1, ?, ?, ?)
           ON CONFLICT (scope, month, model, provider) DO UPDATE SET requests = requests + 1,
             prompt_tokens = prompt_tokens + excluded.prompt_tokens, completion_tokens = completion_tokens + excluded.completion_tokens,
             cost_usd = cost_usd + excluded.cost_usd`,
          [scope, month, model, u.provider, Math.max(0, Math.round(u.prompt_tokens)), Math.max(0, Math.round(u.completion_tokens)), Math.max(0, u.cost_usd)],
        );
      }
    },

    async usage(scope: string, month: string): Promise<UsageRow[]> {
      await init();
      const rows = await sql.all(
        `SELECT model, provider, requests, prompt_tokens, completion_tokens, cost_usd FROM grid_usage WHERE scope = ? AND month = ? ORDER BY cost_usd DESC`,
        [scope, month],
      );
      return rows.map((r) => ({
        model: String(r.model),
        provider: String(r.provider),
        requests: Number(r.requests) || 0,
        prompt_tokens: Number(r.prompt_tokens) || 0,
        completion_tokens: Number(r.completion_tokens) || 0,
        cost_usd: Math.round((Number(r.cost_usd) || 0) * 1e6) / 1e6,
      }));
    },
  };
}

export type GridStore = ReturnType<typeof createGridStore>;
