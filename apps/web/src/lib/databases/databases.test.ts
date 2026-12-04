import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { Sql } from "../chat/store";
import { parseScope } from "../chat/oauth";
import { appNameFor, createDbService, createDbStore, DbError, MIN_NODE_VERSION, parseCreate, versionAtLeast, type CloudNode } from "./service";

function memSql(): Sql {
  const db = new Database(":memory:");
  return {
    all: async (q, p = []) => db.query(q).all(...(p as never[])) as Record<string, unknown>[],
    run: async (q, p = []) => {
      db.query(q).run(...(p as never[]));
    },
  };
}

const sealer = {
  seal: (p: string, aad: string) => Buffer.from(`${aad}|${p}`).toString("base64"),
  open: (s: string, aad: string) => {
    const v = Buffer.from(s, "base64").toString();
    return v.startsWith(`${aad}|`) ? v.slice(aad.length + 1) : null;
  },
};

function setup(o: { node?: CloudNode | null; t?: { now: number } } = {}) {
  const clock = o.t ?? { now: Date.parse("2026-12-04T10:00:00Z") };
  const node: CloudNode | null = o.node === undefined ? { id: "n_cloud", user_id: "house", version: MIN_NODE_VERSION, last_seen_at: null } : o.node;
  const store = createDbStore(memSql(), () => new Date(clock.now));
  const svc = createDbService({
    store,
    sealer,
    cloudNode: async () => node,
    gateway: "https://gw.example",
    live: async (id) => ({ app: { healthy: true, primary: "p1", holder_states: [{ peer: "p1", role: "primary", healthy: true }, { peer: "p2", role: "standby", healthy: false }], warnings: [] }, record: { app_id: id } }),
    info: async (url, token) => (token === "tok-rw" ? { server_version: "17.6", pgvector: "0.8.0", postgis: "3.7", size_bytes: 8_000_000, capabilities: ["readOnly", "postgis"], extensions: [] } : null),
    maxPerAccount: 2,
    regions: { p1: "Vienna, AT" },
  });
  return { svc, store, clock, node };
}

describe("names and inputs", () => {
  test("the network app name is per account and fits the CLI's 59", () => {
    const a = appNameFor("user-a", "shop");
    expect(a).toMatch(/^db-[0-9a-f]{8}-shop$/);
    expect(a).not.toBe(appNameFor("user-b", "shop"));
    expect(appNameFor("u", "a".repeat(40)).length).toBeLessThanOrEqual(59);
  });

  test("create input is validated with defaults", () => {
    expect(parseCreate({ name: "Shop" })).toEqual({ name: "shop", memory_mb: 512, millicpus: 500, replicas: 3 });
    expect(() => parseCreate({ name: "1shop" })).toThrow(DbError);
    expect(() => parseCreate({ name: "shop-" })).toThrow(DbError);
    expect(() => parseCreate({ name: "shop", memory_mb: 99999 })).toThrow(/memory_mb/);
    expect(() => parseCreate({ name: "shop", replicas: 5 })).toThrow(/replicas/);
    expect(() => parseCreate({ name: "shop", engine: "mariadb" })).toThrow(/planned/);
  });

  test("version gate", () => {
    expect(versionAtLeast("0.3.168", "0.3.168")).toBe(true);
    expect(versionAtLeast("0.3.170", "0.3.168")).toBe(true);
    expect(versionAtLeast("0.4.0", "0.3.168")).toBe(true);
    expect(versionAtLeast("0.3.167", "0.3.168")).toBe(false);
    expect(versionAtLeast(null, "0.3.168")).toBe(false);
  });

  test("db is an OAuth scope", () => {
    expect(parseScope("db")).toBe("db");
    expect(parseScope("inference db")).toBe("inference db");
  });
});

describe("lifecycle through the cloud node", () => {
  test("create -> claim -> report -> ready with sealed tokens -> credentials", async () => {
    const { svc, store, node } = setup();
    const d = await svc.create("u1", { name: "shop", replicas: 2 });
    expect(d.status).toBe("queued");
    expect(d.url).toBeNull();

    const jobs = await svc.jobs(node!);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ kind: "db", action: "db-create", name: appNameFor("u1", "shop"), db: { memory_mb: 512, cpus: 0.5, replicas: 2 } });
    // Claimed: the next poll does not hand it out again.
    expect(await svc.jobs(node!)).toHaveLength(0);
    expect((await svc.get("u1", "shop")).status).toBe("creating");
    await expect(svc.credentials("u1", "shop")).rejects.toMatchObject({ code: "not_ready" });

    await svc.report("house", "n_cloud", jobs[0].id, { rev: jobs[0].rev, progress: "building" });
    expect((await svc.get("u1", "shop")).progress).toBe("building");
    await svc.report("house", "n_cloud", jobs[0].id, { rev: jobs[0].rev, ok: true, app_id: "0123456789abcdef0123", token: "tok-rw", ro_token: "tok-ro" });

    const row = (await store.get("u1", "shop"))!;
    expect(row.token_sealed).not.toContain("tok-rw");
    const got = await svc.get("u1", "shop");
    expect(got).toMatchObject({ status: "ready", app_id: "0123456789abcdef0123", url: "https://gw.example/a/0123456789abcdef0123/" });
    expect(got.live).toMatchObject({ healthy: true, copies: 2, holders: [{ peer: "p1", region: "Vienna, AT" }, { peer: "p2", region: null }] });
    expect(got.info).toMatchObject({ server_version: "17.6", size_bytes: 8_000_000 });
    expect(JSON.stringify(got)).not.toContain("tok-rw");

    const c = await svc.credentials("u1", "shop");
    expect(c).toMatchObject({ token: "tok-rw", ro_token: "tok-ro", sql_url: "https://gw.example/a/0123456789abcdef0123/v1/sql" });
    // Someone else's account cannot see it.
    await expect(svc.credentials("u2", "shop")).rejects.toMatchObject({ status: 404 });
  });

  test("only the cloud node's own account reports, and a stale rev is ignored", async () => {
    const { svc, node } = setup();
    await svc.create("u1", { name: "shop" });
    const [j] = await svc.jobs(node!);
    await expect(svc.report("u1", "n_cloud", j.id, { rev: j.rev, ok: true, app_id: "0123456789abcdef0123", token: "x" })).rejects.toMatchObject({ status: 403 });
    expect(await svc.report("house", "n_cloud", j.id, { rev: j.rev + 7, ok: true })).toEqual({ stale: true });
  });

  test("failure is reported; destroy of a db that never reached the network just removes it", async () => {
    const { svc, node } = setup();
    await svc.create("u1", { name: "shop" });
    const [j] = await svc.jobs(node!);
    await svc.report("house", "n_cloud", j.id, { rev: j.rev, ok: false, error: "docker build failed" });
    expect(await svc.get("u1", "shop")).toMatchObject({ status: "failed", error: "docker build failed" });
    expect(await svc.destroy("u1", "shop")).toEqual({ name: "shop", status: "destroyed" });
    expect(await svc.list("u1")).toHaveLength(0);
  });

  test("destroy of a live db queues a job, the report deletes the row", async () => {
    const { svc, node } = setup();
    await svc.create("u1", { name: "shop" });
    const [j] = await svc.jobs(node!);
    await svc.report("house", "n_cloud", j.id, { rev: j.rev, ok: true, app_id: "0123456789abcdef0123", token: "tok-rw" });
    const d = await svc.destroy("u1", "shop");
    expect(d).toMatchObject({ status: "queued" });
    const [k] = await svc.jobs(node!);
    expect(k).toMatchObject({ action: "db-destroy", name: appNameFor("u1", "shop") });
    // The old create's rev no longer counts.
    expect(await svc.report("house", "n_cloud", k.id, { rev: j.rev, ok: true })).toEqual({ stale: true });
    expect(await svc.report("house", "n_cloud", k.id, { rev: k.rev, ok: true })).toMatchObject({ deleted: true });
    expect(await svc.list("u1")).toHaveLength(0);
  });

  test("a claimed job with no report goes back to the queue after the timeout", async () => {
    const t = { now: Date.parse("2026-12-04T10:00:00Z") };
    const { svc, node } = setup({ t });
    await svc.create("u1", { name: "shop" });
    expect(await svc.jobs(node!)).toHaveLength(1);
    t.now += 31 * 60_000;
    expect(await svc.jobs(node!)).toHaveLength(1);
  });

  test("limits, duplicates, and an old or missing cloud node", async () => {
    const { svc } = setup();
    await svc.create("u1", { name: "a" });
    await expect(svc.create("u1", { name: "a" })).rejects.toMatchObject({ status: 409, code: "exists" });
    await svc.create("u1", { name: "b" });
    await expect(svc.create("u1", { name: "c" })).rejects.toMatchObject({ code: "limit" });

    const old = setup({ node: { id: "n_cloud", user_id: "house", version: "0.3.167", last_seen_at: null } });
    await expect(old.svc.create("u1", { name: "a" })).rejects.toMatchObject({ status: 503 });
    expect(await old.svc.jobs(old.node!)).toEqual([]);
    const none = setup({ node: null });
    await expect(none.svc.create("u1", { name: "a" })).rejects.toMatchObject({ status: 503 });
  });

  test("a node that is not the cloud node gets no database jobs", async () => {
    const { svc } = setup();
    await svc.create("u1", { name: "shop" });
    expect(await svc.jobs({ id: "n_other", user_id: "u1", version: "9.9.9", last_seen_at: null })).toEqual([]);
  });
});
