import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { Sql } from "../chat/store";
import { createGridStore, GridError } from "./store";
import { createInviteStore, defaultOrgName, hashInviteToken, INVITE_DAYS, MAX_INVITES_PER_DAY, normInviteEmail } from "./invites";

function memSql(): Sql & { db: Database } {
  const db = new Database(":memory:");
  db.run(`CREATE TABLE chat_users (id TEXT PRIMARY KEY, did TEXT, name TEXT)`);
  db.run(`INSERT INTO chat_users (id, did, name) VALUES ('u1', 'did:key:z1', 'John Smith'), ('u2', 'did:key:z2', 'two'), ('u3', 'did:key:z3', 'three')`);
  return {
    db,
    all: async (q, p = []) => db.query(q).all(...(p as never[])) as Record<string, unknown>[],
    run: async (q, p = []) => {
      db.query(q).run(...(p as never[]));
    },
  };
}

const T0 = Date.parse("2026-12-20T12:00:00Z");
const DAY = 86_400_000;

function setup() {
  const sql = memSql();
  let t = T0;
  const now = () => t;
  const grid = createGridStore(sql, { now });
  const invites = createInviteStore(sql, grid, { now });
  return { sql, grid, invites, advance: (ms: number) => (t += ms) };
}

const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return "ok";
  } catch (e) {
    return e instanceof GridError ? e.code : `threw ${e}`;
  }
};

describe("team invites", () => {
  test("the default team is named after the inviter's first name", () => {
    expect(defaultOrgName("John Smith")).toBe("John's Org");
    expect(defaultOrgName("  chris ")).toBe("chris's Org");
    expect(defaultOrgName("")).toBe("My Org");
    expect(defaultOrgName(null)).toBe("My Org");
    expect(defaultOrgName("<b>Eve</b> x")).toBe("bEveb's Org");
  });

  test("emails are normalized and one address only", () => {
    expect(normInviteEmail(" Ann@Example.COM ")).toBe("ann@example.com");
    for (const bad of ["", "ann", "ann@", "a@b", "a@b.com, c@d.com", "a b@c.com", "Ann <a@b.com>", 7, null]) expect(normInviteEmail(bad)).toBeNull();
  });

  test("first invite creates John's Org once and reuses it after", async () => {
    const { invites, grid } = setup();
    const a = await invites.defaultOrg("u1", "John Smith");
    expect(a.name).toBe("John's Org");
    expect(a.created).toBe(true);
    const b = await invites.defaultOrg("u1", "John Smith");
    expect(b.id).toBe(a.id);
    expect(b.created).toBe(false);
    expect(await grid.role(a.id, "u1")).toBe("owner");
  });

  test("accepting the link adds the signed-in account to the team, once", async () => {
    const { invites, grid, sql } = setup();
    const org = await invites.defaultOrg("u1", "John Smith");
    const { invite, token } = await invites.create("u1", org.id, { email: "Ann@Example.com", room_id: "room_1" });
    expect(invite.email).toBe("ann@example.com");
    // Only the hash is stored.
    const stored = await sql.all(`SELECT token_hash FROM grid_org_invites`);
    expect(stored[0].token_hash).toBe(hashInviteToken(token));
    expect(JSON.stringify(stored)).not.toContain(token);

    const p = await invites.preview(token);
    expect(p).toMatchObject({ state: "pending", org_name: "John's Org", inviter_name: "John Smith", room_id: "room_1" });
    expect(JSON.stringify(p)).not.toContain("ann@example.com");

    const r = await invites.accept(token, "u2");
    expect(r).toMatchObject({ role: "member", room_id: "room_1", already_member: false });
    expect(await grid.role(org.id, "u2")).toBe("member");
    // The same person opening it again is fine; someone else is refused.
    expect((await invites.accept(token, "u2")).already_member).toBe(true);
    expect(await code(invites.accept(token, "u3"))).toBe("invite_accepted");
    expect(await grid.role(org.id, "u3")).toBeNull();
  });

  test("unknown, expired and revoked links are refused", async () => {
    const { invites, grid, advance } = setup();
    const org = await invites.defaultOrg("u1", "John");
    expect(await invites.preview("nope")).toBeNull();
    expect(await code(invites.accept("x".repeat(43), "u2"))).toBe("not_found");

    const a = await invites.create("u1", org.id, { email: "a@example.com" });
    expect(await invites.revoke("u1", org.id, a.invite.id)).toBe(true);
    expect(await invites.revoke("u1", org.id, a.invite.id)).toBe(false);
    expect(await code(invites.accept(a.token, "u2"))).toBe("invite_revoked");

    const b = await invites.create("u1", org.id, { email: "b@example.com" });
    advance(INVITE_DAYS * DAY + 1);
    expect((await invites.preview(b.token))?.state).toBe("expired");
    expect(await code(invites.accept(b.token, "u2"))).toBe("invite_expired");
    expect(await grid.role(org.id, "u2")).toBeNull();
  });

  test("sending again replaces the link instead of leaving two live", async () => {
    const { invites, sql } = setup();
    const org = await invites.defaultOrg("u1", "John");
    const one = await invites.create("u1", org.id, { email: "a@example.com" });
    const two = await invites.create("u1", org.id, { email: "A@example.com" });
    expect(two.resent).toBe(true);
    expect(two.invite.id).toBe(one.invite.id);
    expect((await sql.all(`SELECT COUNT(*) AS n FROM grid_org_invites`))[0].n).toBe(1);
    expect(await invites.preview(one.token)).toBeNull();
    expect((await invites.accept(two.token, "u2")).already_member).toBe(false);
  });

  test("only owners and admins invite; only the owner invites admins", async () => {
    const { invites, grid } = setup();
    const org = await invites.defaultOrg("u1", "John");
    await grid.addMember("u1", org.id, "u2", "member");
    expect(await code(invites.create("u2", org.id, { email: "a@example.com" }))).toBe("forbidden");
    expect(await code(invites.create("u3", org.id, { email: "a@example.com" }))).toBe("not_found");
    expect(await code(invites.list("u2", org.id))).toBe("forbidden");
    await grid.addMember("u1", org.id, "u2", "admin");
    expect(await code(invites.create("u2", org.id, { email: "a@example.com", role: "admin" }))).toBe("forbidden");
    expect(await code(invites.create("u2", org.id, { email: "a@example.com" }))).toBe("ok");
    expect(await code(invites.create("u1", org.id, { email: "not-an-email" }))).toBe("invalid_request");
  });

  test("an invite from someone who has since left the team no longer works", async () => {
    const { invites, grid } = setup();
    const org = await invites.defaultOrg("u1", "John");
    await grid.addMember("u1", org.id, "u2", "admin");
    const { token } = await invites.create("u2", org.id, { email: "c@example.com" });
    await grid.removeMember("u1", org.id, "u2");
    expect(await code(invites.accept(token, "u3"))).toBe("invite_revoked");
    expect(await grid.role(org.id, "u3")).toBeNull();
    // The link was not burned by the failed join.
    expect((await invites.preview(token))?.state).toBe("pending");
  });

  test("a daily cap on invites per person", async () => {
    const { invites, advance } = setup();
    const org = await invites.defaultOrg("u1", "John");
    for (let i = 0; i < MAX_INVITES_PER_DAY; i++) await invites.create("u1", org.id, { email: `p${i}@example.com` });
    expect(await code(invites.create("u1", org.id, { email: "over@example.com" }))).toBe("too_many_invites");
    advance(DAY + 1);
    expect(await code(invites.create("u1", org.id, { email: "over@example.com" }))).toBe("ok");
  });
});
