// Team invites by email: an owner or admin enters an address, we mail a
// one-time link, and whoever opens it while signed in joins the team.
//
// A c0mpute account has no email of its own (sign-in is CoinPay, bound by
// `sub`), so the address is only where the link is sent. The link is the
// capability: it is 32 random bytes, stored hashed, single use, and expires.
// Nothing is ever linked or granted by matching an email to an account.
//
// Someone with no team yet gets one on their first invite, named after them
// ("John's Org").

import { createHash, randomBytes } from "node:crypto";
import type { Sql } from "../chat/store";
import { GridError, type GridStore } from "./store";
import type { Org, OrgRole } from "./policy";

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS grid_org_invites (
     id          TEXT PRIMARY KEY,
     org_id      TEXT NOT NULL,
     email       TEXT NOT NULL,
     role        TEXT NOT NULL,
     token_hash  TEXT NOT NULL UNIQUE,
     invited_by  TEXT NOT NULL,
     room_id     TEXT,
     created_at  TEXT NOT NULL,
     expires_at  TEXT NOT NULL,
     accepted_at TEXT,
     accepted_by TEXT,
     revoked_at  TEXT
   )`,
  `CREATE INDEX IF NOT EXISTS grid_org_invites_org ON grid_org_invites (org_id)`,
  `CREATE INDEX IF NOT EXISTS grid_org_invites_by ON grid_org_invites (invited_by, created_at)`,
];

export const INVITE_DAYS = 7;
export const MAX_PENDING_PER_ORG = 50;
export const MAX_INVITES_PER_DAY = 30;

export type Invite = {
  id: string;
  org_id: string;
  email: string;
  role: "admin" | "member";
  invited_by: string;
  room_id: string | null;
  created_at: string;
  expires_at: string;
  accepted_at: string | null;
  accepted_by: string | null;
  revoked_at: string | null;
};

export type InviteState = "pending" | "accepted" | "revoked" | "expired";

/** "John Smith" -> "John's Org"; "Chris" -> "Chris's Org"; no name -> "My Org". */
export function defaultOrgName(name: string | null | undefined): string {
  const first = (name ?? "").trim().split(/\s+/)[0]?.replace(/[^\p{L}\p{N}'-]/gu, "") ?? "";
  if (!first) return "My Org";
  return `${first.slice(0, 60)}'s Org`;
}

/** Lowercased and trimmed, or null when it is not one plain address. */
export function normInviteEmail(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const e = v.trim().toLowerCase();
  if (e.length > 254 || !/^[^\s@<>(),;:"\\]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(e)) return null;
  return e;
}

export const hashInviteToken = (token: string) => createHash("sha256").update(token).digest("hex");

function row(r: Record<string, unknown>): Invite {
  return {
    id: String(r.id),
    org_id: String(r.org_id),
    email: String(r.email),
    role: r.role === "admin" ? "admin" : "member",
    invited_by: String(r.invited_by),
    room_id: (r.room_id as string) || null,
    created_at: String(r.created_at),
    expires_at: String(r.expires_at),
    accepted_at: (r.accepted_at as string) || null,
    accepted_by: (r.accepted_by as string) || null,
    revoked_at: (r.revoked_at as string) || null,
  };
}

export function createInviteStore(sql: Sql, grid: GridStore, opts: { now?: () => number } = {}) {
  const ms = () => (opts.now ?? Date.now)();
  const iso = (t = ms()) => new Date(t).toISOString();
  let ready: Promise<void> | null = null;
  const init = () =>
    (ready ??= (async () => {
      await grid.init();
      for (const s of SCHEMA) await sql.run(s);
    })().catch((e) => {
      ready = null;
      throw e;
    }));

  const stateOf = (i: Invite): InviteState => (i.accepted_at ? "accepted" : i.revoked_at ? "revoked" : Date.parse(i.expires_at) <= ms() ? "expired" : "pending");

  async function byToken(token: string): Promise<Invite | null> {
    if (typeof token !== "string" || token.length < 20 || token.length > 200) return null;
    const rows = await sql.all(`SELECT * FROM grid_org_invites WHERE token_hash = ?`, [hashInviteToken(token)]);
    return rows[0] ? row(rows[0]) : null;
  }

  async function canInvite(userId: string, orgId: string): Promise<OrgRole> {
    const r = await grid.role(orgId, userId);
    if (!r) throw new GridError(404, "not_found", "no such team");
    if (r === "member") throw new GridError(403, "forbidden", "only a team owner or admin can invite people");
    return r;
  }

  return {
    init,
    stateOf,

    /**
     * The team a person invites into when they name none: the first one they
     * own, or a new one named after them.
     */
    async defaultOrg(userId: string, userName: string | null): Promise<Org & { created: boolean }> {
      await init();
      const mine = (await grid.orgsFor(userId)).find((o) => o.role === "owner");
      if (mine) return { id: mine.id, name: mine.name, owner_id: mine.owner_id, monthly_cap_usd: mine.monthly_cap_usd, created_at: mine.created_at, created: false };
      return { ...(await grid.createOrg(userId, defaultOrgName(userName), null)), created: true };
    },

    /**
     * Create (or re-issue) the invite for an address. Inviting an address that
     * already has a pending invite to this team replaces its link, so "send
     * again" never leaves two live links. The raw token is returned once.
     */
    async create(userId: string, orgId: string, o: { email: string; role?: "admin" | "member"; room_id?: string | null }): Promise<{ invite: Invite; token: string; resent: boolean }> {
      await init();
      const r = await canInvite(userId, orgId);
      const role = o.role ?? "member";
      if (role === "admin" && r !== "owner") throw new GridError(403, "forbidden", "only the team owner can invite admins");
      const email = normInviteEmail(o.email);
      if (!email) throw new GridError(400, "invalid_request", "email: one valid address");

      const since = iso(ms() - 86_400_000);
      const today = await sql.all(`SELECT COUNT(*) AS n FROM grid_org_invites WHERE invited_by = ? AND created_at > ?`, [userId, since]);
      if (Number(today[0]?.n ?? 0) >= MAX_INVITES_PER_DAY) throw new GridError(429, "too_many_invites", `at most ${MAX_INVITES_PER_DAY} invites a day`);

      const token = randomBytes(32).toString("base64url");
      const created = iso();
      const expires = iso(ms() + INVITE_DAYS * 86_400_000);
      const open = (await sql.all(`SELECT * FROM grid_org_invites WHERE org_id = ? AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ?`, [orgId, created])).map(row);
      const prior = open.find((i) => i.email === email);
      if (prior) {
        await sql.run(`UPDATE grid_org_invites SET token_hash = ?, role = ?, invited_by = ?, room_id = ?, created_at = ?, expires_at = ? WHERE id = ?`, [
          hashInviteToken(token),
          role,
          userId,
          o.room_id ?? prior.room_id,
          created,
          expires,
          prior.id,
        ]);
        return { invite: { ...prior, role, invited_by: userId, room_id: o.room_id ?? prior.room_id, created_at: created, expires_at: expires }, token, resent: true };
      }
      if (open.length >= MAX_PENDING_PER_ORG) throw new GridError(429, "too_many_invites", `at most ${MAX_PENDING_PER_ORG} open invites per team`);
      const invite: Invite = {
        id: `inv_${randomBytes(9).toString("hex")}`,
        org_id: orgId,
        email,
        role,
        invited_by: userId,
        room_id: o.room_id ?? null,
        created_at: created,
        expires_at: expires,
        accepted_at: null,
        accepted_by: null,
        revoked_at: null,
      };
      await sql.run(`INSERT INTO grid_org_invites (id, org_id, email, role, token_hash, invited_by, room_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
        invite.id,
        invite.org_id,
        invite.email,
        invite.role,
        hashInviteToken(token),
        invite.invited_by,
        invite.room_id,
        invite.created_at,
        invite.expires_at,
      ]);
      return { invite, token, resent: false };
    },

    /** What the invite page shows before sign-in: the team and who sent it. Never the address. */
    async preview(token: string): Promise<{ state: InviteState; org_name: string; inviter_name: string | null; role: "admin" | "member"; room_id: string | null; expires_at: string } | null> {
      await init();
      const i = await byToken(token);
      if (!i) return null;
      const org = await grid.org(i.org_id);
      if (!org) return null;
      const who = await sql.all(`SELECT name FROM chat_users WHERE id = ?`, [i.invited_by]);
      return { state: stateOf(i), org_name: org.name, inviter_name: (who[0]?.name as string) ?? null, role: i.role, room_id: i.room_id, expires_at: i.expires_at };
    },

    /**
     * Join the team with the link. Single use: the row is claimed first (so two
     * people racing on one link cannot both get in), then the membership is
     * added as the inviter, which fails if they can no longer add members.
     */
    async accept(token: string, userId: string): Promise<{ org: Org; role: OrgRole; room_id: string | null; already_member: boolean }> {
      await init();
      const i = await byToken(token);
      if (!i) throw new GridError(404, "not_found", "this invite link is not valid");
      const org = await grid.org(i.org_id);
      if (!org) throw new GridError(404, "not_found", "that team no longer exists");
      const st = stateOf(i);
      if (st === "accepted" && i.accepted_by === userId) return { org, role: (await grid.role(org.id, userId)) ?? i.role, room_id: i.room_id, already_member: true };
      if (st !== "pending") throw new GridError(410, `invite_${st}`, st === "expired" ? "this invite has expired; ask for a new one" : st === "revoked" ? "this invite was withdrawn" : "this invite was already used");

      const existing = await grid.role(org.id, userId);
      const at = iso();
      await sql.run(`UPDATE grid_org_invites SET accepted_at = ?, accepted_by = ? WHERE id = ? AND accepted_at IS NULL AND revoked_at IS NULL`, [at, userId, i.id]);
      const claimed = await sql.all(`SELECT accepted_by FROM grid_org_invites WHERE id = ?`, [i.id]);
      if (claimed[0]?.accepted_by !== userId) throw new GridError(410, "invite_accepted", "this invite was already used");
      if (existing) return { org, role: existing, room_id: i.room_id, already_member: true };
      try {
        const m = await grid.addMember(i.invited_by, org.id, userId, i.role);
        return { org, role: m.role, room_id: i.room_id, already_member: false };
      } catch (e) {
        // Give the link back: the join did not happen.
        await sql.run(`UPDATE grid_org_invites SET accepted_at = NULL, accepted_by = NULL WHERE id = ? AND accepted_by = ?`, [i.id, userId]);
        if (e instanceof GridError && (e.status === 403 || e.code === "not_found")) throw new GridError(410, "invite_revoked", "the person who invited you can no longer add members; ask for a new invite");
        throw e;
      }
    },

    /** Invites for a team, newest first (owner/admin). */
    async list(userId: string, orgId: string): Promise<Array<Invite & { state: InviteState }>> {
      await init();
      await canInvite(userId, orgId);
      const rows = await sql.all(`SELECT * FROM grid_org_invites WHERE org_id = ? ORDER BY created_at DESC LIMIT 200`, [orgId]);
      return rows.map(row).map((i) => ({ ...i, state: stateOf(i) }));
    },

    async revoke(userId: string, orgId: string, inviteId: string): Promise<boolean> {
      await init();
      await canInvite(userId, orgId);
      const rows = await sql.all(`SELECT * FROM grid_org_invites WHERE id = ? AND org_id = ?`, [inviteId, orgId]);
      if (!rows[0] || stateOf(row(rows[0])) !== "pending") return false;
      await sql.run(`UPDATE grid_org_invites SET revoked_at = ? WHERE id = ?`, [iso(), inviteId]);
      return true;
    },
  };
}

export type InviteStore = ReturnType<typeof createInviteStore>;
