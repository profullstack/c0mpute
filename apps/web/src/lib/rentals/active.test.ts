import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { Sql } from "../chat/store";
import { activeRentals, anonymize, withRenters } from "./active";
import { createRentalsStore } from "./store";

const db = new Database(":memory:");
const sql: Sql = {
  all: async (q, p = []) => db.query(q).all(...(p as never[])) as Record<string, unknown>[],
  run: async (q, p = []) => {
    db.query(q).run(...(p as never[]));
  },
};
const NOW = Date.parse("2026-12-25T12:00:00Z");
const SECRETS = ["pw-secret", "ssh-ed25519 KEY", "mail@example.com", "gpu-key"];
const PRIVATE = ["rent_1", "gpu_1", "bld_1", "u_alice", "alice", "peerABC", "203.0.113.9", "198.51.100.7", "cp_sub", "vast", "2026-12"];

const gpus = {
  withStatus: async () =>
    [{ id: "gpu_1", user_id: "u_alice", coinpay_sub: "cp_sub", status: "creating", provider: "vast", gpu_name: "RTX 4090", num_gpus: 2, price_usd_per_hour: 0.5, charged_usd: 1, ssh_key: "gpu-key", ssh_host: "198.51.100.7", ssh_port: 22, created_at: "2026-12-25T11:50:00Z", started_at: null, paid_until: null }] as never,
};

describe("active rentals", () => {
  test("admins get every kind with the renter, others get nothing that identifies one", async () => {
    const store = createRentalsStore(sql);
    await store.withStatus(["running"]); // makes the table
    const add = (id: string, status: string) =>
      sql.run(
        `INSERT INTO rentals (id, user_id, coinpay_sub, kind, status, days, charged_usd, ssh_key, password, host_peer, address, created_at, started_at, updated_at, desktop, notify_email, price_usd_per_day)
         VALUES (?, 'u_alice', 'cp_sub', 'desktop', ?, 1, 5, 'ssh-ed25519 KEY', 'pw-secret', 'peerABC', '203.0.113.9:28000', '2026-12-25T01:00:00Z', '2026-12-25T01:01:00Z', 'x', 'kde', 'mail@example.com', 5)`,
        [id, status],
      );
    await add("rent_1", "running");
    await add("rent_old", "stopped");
    await sql.run(`CREATE TABLE chat_users (id TEXT, username TEXT, name TEXT)`);
    await sql.run(`INSERT INTO chat_users VALUES ('u_alice', 'alice', NULL)`);
    await sql.run(`CREATE TABLE builders (id TEXT, user_id TEXT, status TEXT, spent_usd REAL, created_at TEXT)`);
    await sql.run(`INSERT INTO builders VALUES ('bld_1', 'u_alice', 'active', 3, '2026-12-01T00:00:00Z'), ('bld_2', 'u_alice', 'paused', 0, '2026-12-01T00:00:00Z')`);

    // marketers and dbadmins have no table yet: none rented, not an error.
    const { rows, missing } = await activeRentals({ sql, rentals: store, gpus });
    expect(missing).toEqual([]);
    const admin = await withRenters(sql, rows);
    expect(admin.map((r) => [r.id, r.what, r.renter])).toEqual([["gpu_1", "2x RTX 4090", "alice"], ["rent_1", "KDE desktop", "alice"], ["bld_1", "AI builder", "alice"]]);
    for (const s of SECRETS) expect(JSON.stringify(admin)).not.toContain(s);

    const anon = anonymize(rows, NOW);
    expect(anon).toEqual([
      { kind: "builder", what: "AI builder", status: "running", age: "over a week" },
      { kind: "desktop", what: "KDE desktop", status: "running", age: "under a day" },
      { kind: "gpu", what: "2x RTX 4090", status: "starting", age: "under an hour" },
    ]);
    for (const s of [...SECRETS, ...PRIVATE]) expect(JSON.stringify(anon)).not.toContain(s);
  });

  test("a kind that cannot be read is named, never shown as none", async () => {
    const broken = { withStatus: async () => Promise.reject(new Error("db down")) };
    const { missing } = await activeRentals({ sql, rentals: createRentalsStore(sql), gpus: broken });
    expect(missing).toEqual(["gpus"]);
  });
});
