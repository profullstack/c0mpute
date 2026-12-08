// Sandboxes v2 (DIP 0055): stored encrypted snapshots beyond the 560 KB
// inline cap, legacy inline rows migrating on save, scoped tokens, processes
// with a fake backend, preview URLs.
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { gunzipSync, gzipSync } from "node:zlib";
import type { Sql } from "../chat/store";
import { ExecError } from "../exec/service";
import type { ChargeResult } from "../rentals/service";
import { dbSnapshotStore, networkSnapshotStore, routedSnapshotStore, type SnapshotStore } from "./blobs";
import { masterKey, openFor, sealFor, signUrl } from "./crypto";
import { sandboxTool } from "./mcp";
import { appIdFor, createProcessService, PROCESS_BLOCK_MINUTES, previewAppName, previewUrl, unavailableBackend, type BackendStatus, type ProcessBackend } from "./processes";
import { createSandboxService, INLINE_SNAPSHOT_BYTES, type ExecLike, type ExecViewLike } from "./service";
import { createHostBackend } from "./host";
import { parseTar, writeTar } from "./tar";
import { checkGrant, createTokenStore, TOKEN_PREFIX } from "./tokens";

const TMP = process.env.SANDBOX_TEST_TMP || tmpdir();

function memSql(): Sql & { db: Database } {
  const db = new Database(":memory:");
  return {
    db,
    all: async (q, p = []) => db.query(q).all(...(p as never[])) as Record<string, unknown>[],
    run: async (q, p = []) => {
      db.query(q).run(...(p as never[]));
    },
  };
}

const master = Buffer.alloc(32, 7);
const buyer = { id: "u1", coinpay_sub: "cp_sub_1" };
const SITE = "https://c0.test";

/**
 * An exec double that runs each job's script locally like an exec host, with
 * a fake `wget` first on PATH standing in for the container's network: GETs
 * are answered from the service's snapshot route, POSTed parts are handed to
 * its upload route, exactly as the real container's requests would be.
 */
/** busybox, when this machine has it: the shell and tools of the alpine images (and their wget). */
const BUSYBOX = ["/usr/bin/busybox", "/bin/busybox"].find((p) => existsSync(p)) ?? null;
const APPLETS = ["sh", "wget", "dd", "tar", "gzip", "wc", "mkfifo", "cat", "head", "base64", "tr", "printf", "timeout", "mv", "rm", "ls", "grep", "cp", "sleep", "echo", "mkdir", "true", "false", "test", "["];

function netExec(svc: () => ReturnType<typeof createSandboxService>) {
  const done = new Map<string, ExecViewLike>();
  const jobs: { cmd: string; stdin: string; network: boolean }[] = [];
  let n = 0;
  const exec: ExecLike = {
    async create(_u, body) {
      const b = body as { cmd: string; stdin: string; network: boolean };
      jobs.push(b);
      const root = mkdtempSync(join(TMP, "c0sbx2-"));
      try {
        for (const d of ["w", "t", "bin", "net"]) mkdirSync(join(root, d));
        const net = join(root, "net");
        // Answer the GET before the script runs (the container would fetch it live).
        const get = /'(https:\/\/c0\.test\/api\/v1\/sandboxes\/(sbx_[^/]+)\/snapshot\?[^']*op=get[^']*)'/.exec(b.cmd);
        if (get) writeFileSync(join(net, "get.gz"), await svc().transferGet(get[2]!, new URL(get[1]!).searchParams));
        writeFileSync(
          join(root, "bin", "wget"),
          `#!/bin/sh\npost=""; url=""\nfor a in "$@"; do case "$a" in --post-file=*) post="\${a#--post-file=}";; http*) url="$a";; esac; done\nif [ -n "$post" ]; then k=$(ls "${net}" | grep -c '^put\\.'); cp "$post" "${net}/put.$k"; printf '%s\\n' "$url" > "${net}/url.$k"; exit 0; fi\ncat "${net}/get.gz"\n`,
        );
        chmodSync(join(root, "bin", "wget"), 0o755);
        const script = b.cmd.replace(/\/work|\/tmp\//g, (m) => (m === "/work" ? join(root, "w") : `${join(root, "t")}/`));
        const r = spawnSync("sh", ["-c", script], { input: b.stdin, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, env: { ...process.env, PATH: `${join(root, "bin")}:${process.env.PATH}` } });
        for (const f of readdirSync(net).filter((x) => x.startsWith("put.")).sort((a, z) => Number(a.slice(4)) - Number(z.slice(4)))) {
          const url = new URL(readFileSync(join(net, `url.${f.slice(4)}`), "utf8").trim());
          const sid = /\/sandboxes\/(sbx_[^/]+)\//.exec(url.pathname)![1]!;
          await svc().transferPut(sid, url.searchParams, readFileSync(join(net, f)));
        }
        const id = `exec_v2test${++n}`;
        done.set(id, { id, status: "done", exit_code: r.status ?? -1, stdout: r.stdout, stderr: r.stderr, stdout_truncated: false, duration_ms: 1000, timed_out: false, oom_killed: false, cost_usd: 0.0011, error: null });
        return { id };
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
    async get(_u, id) {
      const v = done.get(id);
      if (!v) throw new ExecError(404, "not_found", "no such command");
      return v;
    },
    async wait(u, id) {
      return exec.get(u, id);
    },
  };
  return Object.assign(exec, { jobs });
}

/**
 * An exec double that runs the script under busybox alone (the alpine
 * images' sh, dd, tar and wget), against this test's own HTTP server
 * standing in for c0mpute.com's snapshot route: the real requests, end to end.
 */
function busyboxExec(): ExecLike & { jobs: { cmd: string; stdin: string }[]; site: string; bind: (svc: ReturnType<typeof createSandboxService>) => void; close: () => void } {
  let svc: ReturnType<typeof createSandboxService> | null = null;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const u = new URL(req.url);
      const id = /^\/api\/v1\/sandboxes\/(sbx_[^/]+)\/snapshot$/.exec(u.pathname)?.[1];
      if (!id || !svc) return new Response("no", { status: 404 });
      try {
        if (req.method === "GET") return new Response(new Uint8Array(await svc.transferGet(id, u.searchParams)));
        return Response.json(await svc.transferPut(id, u.searchParams, Buffer.from(await req.arrayBuffer())));
      } catch (e) {
        return new Response(String(e), { status: (e as { status?: number }).status ?? 500 });
      }
    },
  });
  const done = new Map<string, ExecViewLike>();
  const jobs: { cmd: string; stdin: string }[] = [];
  let n = 0;
  const exec: ExecLike = {
    async create(_u, body) {
      const b = body as { cmd: string; stdin: string };
      jobs.push(b);
      const root = mkdtempSync(join(TMP, "c0sbxbb-"));
      try {
        for (const d of ["w", "t", "bb"]) mkdirSync(join(root, d));
        for (const a of APPLETS) symlinkSync(BUSYBOX!, join(root, "bb", a));
        const script = b.cmd.replace(/\/work|\/tmp\//g, (m) => (m === "/work" ? join(root, "w") : `${join(root, "t")}/`));
        const p = Bun.spawn([BUSYBOX!, "sh", "-c", script], { stdin: new TextEncoder().encode(b.stdin), stdout: "pipe", stderr: "pipe", env: { PATH: join(root, "bb") } });
        const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
        const code = await p.exited;
        const id = `exec_bbtest${++n}x`;
        done.set(id, { id, status: "done", exit_code: code, stdout, stderr, stdout_truncated: false, duration_ms: 1000, timed_out: false, oom_killed: false, cost_usd: 0.0011, error: null });
        return { id };
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
    async get(_u, id) {
      const v = done.get(id);
      if (!v) throw new ExecError(404, "not_found", "no such command");
      return v;
    },
    async wait(u, id) {
      return exec.get(u, id);
    },
  };
  return Object.assign(exec, { jobs, site: `http://127.0.0.1:${server.port}`, bind: (s: ReturnType<typeof createSandboxService>) => void (svc = s), close: () => void server.stop(true) });
}

function stored(sql: Sql, opts: { store?: SnapshotStore | null; now?: () => number } = {}) {
  let svc: ReturnType<typeof createSandboxService>;
  const exec = netExec(() => svc);
  svc = createSandboxService({ sql, exec, store: opts.store === undefined ? dbSnapshotStore(sql, master) : opts.store, master, siteUrl: SITE, now: opts.now });
  return { svc, exec };
}

describe("stored snapshots (DIP 0055)", () => {
  test("a /work far beyond 560 KB goes out by signed upload in parts and comes back by signed URL", async () => {
    const sql = memSql();
    const { svc, exec } = stored(sql);
    const s = await svc.create(buyer, { network: true });
    // ~9 MB of noise does not compress: three 4 MiB parts.
    const r1 = await svc.exec(buyer, s.id, { cmd: "head -c 9000000 /dev/urandom > big.bin; echo hi > small.txt; echo made" }, 1000);
    expect(r1).toMatchObject({ status: "done", exit_code: 0, stdout: "made\n", state_saved: true, error: null });
    const g = await svc.get(buyer, s.id);
    expect(g.snapshot_bytes).toBeGreaterThan(9_000_000);
    expect(g).toMatchObject({ snapshot_storage: "database", files: 2 });
    expect(g.max_snapshot_bytes).toBeGreaterThan(INLINE_SNAPSHOT_BYTES);
    // Nothing of /work is left on the row; parts are cleaned up.
    expect(sql.db.query(`SELECT snapshot, pending_xfer FROM sandboxes`).get()).toEqual({ snapshot: "", pending_xfer: null });
    expect(sql.db.query(`SELECT COUNT(*) AS n FROM sandbox_parts`).get()).toEqual({ n: 0 });

    const r2 = await svc.exec(buyer, s.id, { cmd: "wc -c < big.bin; cat small.txt" }, 1000);
    expect(r2).toMatchObject({ status: "done", stdout: "9000000\nhi\n", state_saved: true });
    // The second job fetched /work by URL, not on stdin.
    expect(exec.jobs[1]!.stdin).toBe("");
    expect(exec.jobs[1]!.cmd).toContain("op=get");
    expect(await svc.files(buyer, s.id, "small.txt")).toMatchObject({ content: "hi\n" });
  });

  test.skipIf(!BUSYBOX)("the same under busybox (the alpine images' sh, dd, tar)", async () => {
    const sql = memSql();
    const exec = busyboxExec();
    const svc = createSandboxService({ sql, exec, store: dbSnapshotStore(sql, master), master, siteUrl: exec.site });
    exec.bind(svc);
    const s = await svc.create(buyer, { network: true });
    const r1 = await svc.exec(buyer, s.id, { cmd: "head -c 5000000 /dev/urandom > big.bin; echo made" }, 1000);
    expect(r1).toMatchObject({ status: "done", stdout: "made\n", state_saved: true });
    expect((await svc.get(buyer, s.id)).snapshot_bytes).toBeGreaterThan(5_000_000);
    const r2 = await svc.exec(buyer, s.id, { cmd: "wc -c < big.bin" }, 1000);
    expect(r2.stdout.trim()).toBe("5000000");
    expect(exec.jobs[1]!.cmd).toContain("op=get");
    exec.close();
  });

  test("small snapshots still ride stdin, but are stored off the row", async () => {
    const sql = memSql();
    const { svc, exec } = stored(sql);
    const s = await svc.create(buyer, { network: true, files: [{ path: "a.txt", content: "A" }] });
    expect((await svc.get(buyer, s.id)).snapshot_storage).toBe("database");
    const r = await svc.exec(buyer, s.id, { cmd: "cat a.txt; echo B > b.txt" }, 1000);
    expect(r).toMatchObject({ stdout: "A", state_saved: true });
    expect(exec.jobs[0]!.stdin.length).toBeGreaterThan(0);
    expect(exec.jobs[0]!.cmd).not.toContain("op=get");
    // Exactly one blob is live: the old snapshot was dropped.
    expect(sql.db.query(`SELECT COUNT(DISTINCT ref) AS n FROM sandbox_blobs`).get()).toEqual({ n: 1 });
  });

  test("snapshot bytes are encrypted at rest and the key opens only for its own sandbox", async () => {
    const sql = memSql();
    const { svc } = stored(sql);
    const secret = Buffer.from(crypto.getRandomValues(new Uint8Array(4096)));
    const s = await svc.create(buyer, { files: [{ path: "secret.bin", content_b64: secret.toString("base64") }] });
    const blobs = sql.db.query(`SELECT data FROM sandbox_blobs`).all() as { data: string }[];
    const all = Buffer.concat(blobs.map((b) => Buffer.from(b.data, "base64")));
    const row = sql.db.query(`SELECT snapshot_ref, snapshot_key FROM sandboxes`).get() as { snapshot_ref: string; snapshot_key: string };
    const plainGz = await dbSnapshotStore(sql, master).get(s.id, row.snapshot_ref, row.snapshot_key);
    expect(gunzipSync(plainGz).includes(secret)).toBe(true); // the key opens it...
    expect(all.includes(plainGz.subarray(200, 232))).toBe(false); // ...and no run of the plain snapshot is stored
    const key = row.snapshot_key;
    expect(openFor(master, s.id, key)).toHaveProperty("k");
    expect(() => openFor(master, "sbx_another123", key)).toThrow();
    expect(() => openFor(Buffer.alloc(32, 8), s.id, key)).toThrow();
  });

  test("a sandbox with no network keeps the inline cap and says how to go bigger", async () => {
    const { svc } = stored(memSql());
    const s = await svc.create(buyer, {});
    await svc.exec(buyer, s.id, { cmd: "echo keep > k" }, 1000);
    const r = await svc.exec(buyer, s.id, { cmd: `head -c ${Math.ceil(INLINE_SNAPSHOT_BYTES * 1.3)} /dev/urandom > noise` }, 1000);
    expect(r).toMatchObject({ status: "done", state_saved: false });
    expect(r.error).toMatch(/network: true/);
    expect(await svc.files(buyer, s.id, "k")).toMatchObject({ content: "keep\n" });
    await expect(svc.putFiles(buyer, s.id, { files: [{ path: "x", content_b64: Buffer.from(crypto.getRandomValues(new Uint8Array(700_000))).toString("base64") }] })).rejects.toMatchObject({ status: 413 });
  });

  test("snapshot URLs: bad signature 403, expired 401, a finished command's URL 410", async () => {
    let t = Date.parse("2026-12-07T00:00:00Z");
    const sql = memSql();
    const { svc } = stored(sql, { now: () => t });
    const s = await svc.create(buyer, { network: true, files: [{ path: "a", content: "a" }] });
    const exp = Math.floor(t / 1000) + 60;
    const q = (x: string, sig: string, e = exp) => new URLSearchParams({ x, op: "get", exp: String(e), sig });
    await expect(svc.transferGet(s.id, q("xfer_abcdefgh", "AAAA"))).rejects.toMatchObject({ status: 403 });
    await expect(svc.transferGet(s.id, q("xfer_abcdefgh", signUrl(master, s.id, "xfer_abcdefgh", "get", exp)))).rejects.toMatchObject({ status: 410 });
    // A read-only URL works until it expires.
    const ro = new URL(svc.readUrl((await svc.load(buyer, s.id)), 60)!);
    expect((await svc.transferGet(s.id, ro.searchParams)).length).toBeGreaterThan(0);
    // ...and only for its own sandbox and operation.
    await expect(svc.transferGet("sbx_someoneelse1", ro.searchParams)).rejects.toMatchObject({ status: 403 });
    await expect(svc.transferPut(s.id, ro.searchParams, Buffer.from("x"))).rejects.toMatchObject({ status: 403 });
    t += 61_000;
    await expect(svc.transferGet(s.id, ro.searchParams)).rejects.toMatchObject({ status: 401 });
  });
});

describe("legacy inline snapshots", () => {
  test("a v1 row still loads and runs, and moves off the row on its next save", async () => {
    const sql = memSql();
    // v1: no store, the snapshot lives on the row.
    const v1 = createSandboxService({ sql, exec: netExec(() => v1) });
    const s = await v1.create(buyer, { files: [{ path: "old.txt", content: "from v1\n" }] });
    const legacy = sql.db.query(`SELECT snapshot FROM sandboxes`).get() as { snapshot: string };
    expect(legacy.snapshot.length).toBeGreaterThan(0);

    const { svc } = stored(sql);
    expect(await svc.get(buyer, s.id)).toMatchObject({ snapshot_storage: "inline", files: 1 });
    expect(await svc.files(buyer, s.id, "old.txt")).toMatchObject({ content: "from v1\n" });
    const r = await svc.exec(buyer, s.id, { cmd: "cat old.txt; echo new > new.txt" }, 1000);
    expect(r).toMatchObject({ stdout: "from v1\n", state_saved: true });
    const after = sql.db.query(`SELECT snapshot, snapshot_ref FROM sandboxes`).get() as { snapshot: string; snapshot_ref: string };
    expect(after.snapshot).toBe("");
    expect(after.snapshot_ref).toMatch(/^db:/);
    expect(await svc.files(buyer, s.id, "old.txt")).toMatchObject({ content: "from v1\n" });
    expect(await svc.files(buyer, s.id, "new.txt")).toMatchObject({ content: "new\n" });
  });

  test("a file write also migrates it", async () => {
    const sql = memSql();
    const v1 = createSandboxService({ sql, exec: netExec(() => v1) });
    const s = await v1.create(buyer, { files: [{ path: "a", content: "1" }] });
    const { svc } = stored(sql);
    await svc.putFiles(buyer, s.id, { files: [{ path: "b", content: "2" }] });
    expect(await svc.get(buyer, s.id)).toMatchObject({ snapshot_storage: "database", files: 2 });
  });
});

describe("a process's first start restores /work (v1 inline snapshots too)", () => {
  /** Start a process through the real rent-host backend and fetch /work the way the host does. */
  async function firstStart(sql: ReturnType<typeof memSql>, svc: ReturnType<typeof createSandboxService>, sandboxId: string) {
    const backend = createHostBackend({ sql, previewGateway: "https://gateway.c0mpute.com" });
    const peer = "12D3KooWtesthost";
    await backend.applyPoll(peer, { v: 1, ready: true, kinds: ["sandbox"], sandbox_free: 4, rentals: [] }, true);
    const procs = createProcessService({
      sql,
      backend,
      charge: async () => ({ charged: true, balance_usd: 1 }),
      usdPerMinute: 0.002,
      previewGateway: "https://gateway.c0mpute.com",
      previewOwner: "ab".repeat(32),
      snapshotUrl: async (x) => svc.readUrl(x, 3600),
    });
    await procs.start(buyer, await svc.load(buyer, sandboxId), { cmd: "node server.js" });
    const [job] = await backend.desiredFor(peer);
    const url = job!.sandbox.snapshot_url;
    if (!url) return { url, files: [] as string[] };
    const u = new URL(url);
    const gz = await svc.transferGet(/\/sandboxes\/(sbx_[^/]+)\//.exec(u.pathname)![1]!, u.searchParams);
    return { url, files: parseTar(gunzipSync(gz)).map((e) => `${e.path}=${e.data?.toString() ?? ""}`) };
  }

  test("a legacy inline row on a server with encrypted storage", async () => {
    const sql = memSql();
    const v1 = createSandboxService({ sql, exec: netExec(() => v1) });
    const s = await v1.create(buyer, { network: true, files: [{ path: "server.js", content: "v1 app\n" }] });
    const { svc } = stored(sql);
    const r = await firstStart(sql, svc, s.id);
    expect(r.url).toContain("op=get");
    expect(r.files).toContain("server.js=v1 app\n");
  });

  test("a server without encrypted storage (v1 config): the inline snapshot still reaches the host", async () => {
    const sql = memSql();
    const svc: ReturnType<typeof createSandboxService> = createSandboxService({ sql, exec: netExec(() => svc), store: null, master, siteUrl: SITE });
    const s = await svc.create(buyer, { network: true, files: [{ path: "src/main.js", content: "hmr\n" }] });
    expect(sql.db.query(`SELECT snapshot_ref FROM sandboxes`).get()).toEqual({ snapshot_ref: null });
    const r = await firstStart(sql, svc, s.id);
    expect(r.files).toContain("src/main.js=hmr\n");
    // Uploads still need storage: only the read-only fetch is open without it.
    const exp = Math.floor(Date.now() / 1000) + 60;
    await expect(svc.transferPut(s.id, new URLSearchParams({ x: "xfer_abcdefgh", op: "put", exp: String(exp), sig: signUrl(master, s.id, "xfer_abcdefgh", "put", exp), part: "0" }), Buffer.from("x"))).rejects.toMatchObject({ status: 404 });
    // And exec restores the same files on its first run.
    expect(await svc.exec(buyer, s.id, { cmd: "cat src/main.js" }, 1000)).toMatchObject({ stdout: "hmr\n" });
  });

  test("no signing key: refused with files (never an empty /work), fine without", async () => {
    const sql = memSql();
    const svc: ReturnType<typeof createSandboxService> = createSandboxService({ sql, exec: netExec(() => svc) });
    const s = await svc.create(buyer, { network: true, files: [{ path: "a.txt", content: "A" }] });
    await expect(firstStart(sql, svc, s.id)).rejects.toMatchObject({ status: 503, code: "storage_unavailable" });
    expect(sql.db.query(`SELECT COUNT(*) AS n FROM sandbox_process_jobs`).get()).toEqual({ n: 0 });
    const empty = await svc.create(buyer, { network: true });
    expect((await firstStart(sql, svc, empty.id)).url).toBeNull();
  });
});

describe("c0mpute private storage", () => {
  /** A storage gateway double: the sealed ingest routes and /s/<site>/o. */
  function fakeGateway() {
    const staged = new Map<string, Buffer>();
    const published = new Set<string>();
    const deleted: string[] = [];
    const tickets: string[] = [];
    const f = (async (input: string | URL | Request, init?: RequestInit) => {
      const u = new URL(String(input));
      const m = /^\/storage\/v1\/sealed\/([0-9a-f]{20})(\/finish|\/delete)?$/.exec(u.pathname);
      if (m && init?.method === "PUT") {
        tickets.push(String((init.headers as Record<string, string>).authorization));
        const off = Number(u.searchParams.get("offset"));
        const prev = staged.get(m[1]!) ?? Buffer.alloc(0);
        if (prev.length !== off) return Response.json({ received: prev.length }, { status: 409 });
        staged.set(m[1]!, Buffer.concat([prev, Buffer.from(init.body as Uint8Array)]));
        return Response.json({ received: off });
      }
      if (m && m[2] === "/finish") {
        published.add(m[1]!);
        return Response.json({ status: "published", copies: 1 });
      }
      if (m && m[2] === "/delete") {
        deleted.push(m[1]!);
        return Response.json({ holders_before: 1, tombstone_holders: 1 });
      }
      const o = /^\/s\/([0-9a-f]{20})\/o$/.exec(u.pathname);
      if (o && published.has(o[1]!)) return new Response(new Uint8Array(staged.get(o[1]!)!));
      return new Response("not found", { status: 404 });
    }) as typeof fetch;
    return { f, staged, published, deleted, tickets };
  }
  const seed = "11".repeat(32);

  test("snapshots are sealed, published through the ingest with a self-signed ticket, and read back", async () => {
    const gw = fakeGateway();
    const net = networkSnapshotStore({ ingest: "https://gw.test", ticketSeed: seed, master, fetch: gw.f });
    const gz = gzipSync(writeTar([{ path: "a.txt", kind: "file", mode: 0o644, size: 5, mtime: 1, data: Buffer.from("hello"), linkname: "" } as never]));
    const put = await net.put("sbx_test123456", gz);
    expect(put.ref).toMatch(/^c0p1:[0-9a-f]{20}$/);
    expect(gw.tickets[0]).toMatch(/^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    // The gateway holds ciphertext only.
    expect([...gw.staged.values()].some((b) => b.includes(Buffer.from("hello")))).toBe(false);
    expect((await net.get("sbx_test123456", put.ref, put.key)).equals(gz)).toBe(true);
    await net.remove("sbx_test123456", put.ref, put.key);
    expect(gw.deleted).toEqual([put.ref.slice(5)]);
  });

  test("the sandbox service runs on it end to end", async () => {
    const gw = fakeGateway();
    const sql = memSql();
    const store = routedSnapshotStore({ db: dbSnapshotStore(sql, master), network: networkSnapshotStore({ ingest: "https://gw.test", ticketSeed: seed, master, fetch: gw.f }) });
    const { svc } = stored(sql, { store });
    const s = await svc.create(buyer, { network: true, files: [{ path: "x.txt", content: "on the network\n" }] });
    expect((await svc.get(buyer, s.id)).snapshot_storage).toBe("c0mpute");
    const r = await svc.exec(buyer, s.id, { cmd: "cat x.txt; head -c 800000 /dev/urandom > n" }, 1000);
    expect(r).toMatchObject({ stdout: "on the network\n", state_saved: true });
    expect((await svc.exec(buyer, s.id, { cmd: "wc -c < n" }, 1000)).stdout).toBe("800000\n");
    // Old versions were tombstoned as new ones replaced them.
    expect(gw.deleted.length).toBe(2);
  });

  test("a gateway that refuses falls back to the database, and the read follows the reference", async () => {
    const sql = memSql();
    const down = (async () => new Response("down", { status: 502 })) as unknown as typeof fetch;
    const logs: string[] = [];
    const store = routedSnapshotStore({ db: dbSnapshotStore(sql, master), network: networkSnapshotStore({ ingest: "https://gw.test", ticketSeed: seed, master, fetch: down }) }, (m) => logs.push(m));
    const put = await store.put("sbx_test123456", Buffer.from("gz"));
    expect(put.ref).toMatch(/^db:/);
    expect(logs[0]).toMatch(/refused/);
    expect((await store.get("sbx_test123456", put.ref, put.key)).toString()).toBe("gz");
  });

  test("master key: own key, else derived from the ticket key, else off", () => {
    expect(masterKey("ab".repeat(32), "")!.toString("hex")).toBe("ab".repeat(32));
    const d = masterKey("", seed)!;
    expect(d.length).toBe(32);
    expect(d.toString("hex")).not.toBe(seed);
    expect(masterKey("", "")).toBeNull();
    expect(openFor(d, "s", sealFor(d, "s", { a: 1 }))).toEqual({ a: 1 });
  });
});

describe("scoped sandbox tokens", () => {
  test("ttl, scopes and sandbox are enforced", async () => {
    let t = Date.parse("2026-12-07T00:00:00Z");
    const tokens = createTokenStore(memSql(), () => t);
    const made = await tokens.create(buyer, "sbx_aaaaaaaa", { ttl_s: 600, scopes: ["exec", "files:read"] });
    expect(made.token.startsWith(TOKEN_PREFIX)).toBe(true);
    const r = await tokens.lookup(made.token);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.grant).toMatchObject({ id: "u1", coinpay_sub: "cp_sub_1", sandbox_id: "sbx_aaaaaaaa", scopes: ["exec", "files:read"] });
    expect(checkGrant(r.grant, "sbx_aaaaaaaa", "exec")).toEqual({ ok: true });
    expect(checkGrant(r.grant, "sbx_aaaaaaaa", "files:read")).toEqual({ ok: true });
    expect(checkGrant(r.grant, "sbx_aaaaaaaa", "any")).toEqual({ ok: true });
    expect(checkGrant(r.grant, "sbx_aaaaaaaa", "files:write")).toMatchObject({ ok: false, status: 403 });
    expect(checkGrant(r.grant, "sbx_aaaaaaaa", "processes")).toMatchObject({ ok: false, status: 403 });
    expect(checkGrant(r.grant, "sbx_bbbbbbbb", "exec")).toMatchObject({ ok: false, status: 403 });
    // Account-only routes (list, create, delete, tokens) refuse every token.
    expect(checkGrant(r.grant, "sbx_aaaaaaaa", null)).toMatchObject({ ok: false, status: 403 });
    expect(checkGrant(r.grant, null, "exec")).toMatchObject({ ok: false, status: 403 });
    // Unknown and expired tokens are 401.
    expect(await tokens.lookup(`${TOKEN_PREFIX}nope`)).toMatchObject({ ok: false, status: 401 });
    t += 601_000;
    expect(await tokens.lookup(made.token)).toMatchObject({ ok: false, status: 401, reason: expect.stringMatching(/expired/) });
  });

  test("only the hash is stored; revoke and validation", async () => {
    const sql = memSql();
    const tokens = createTokenStore(sql);
    const made = await tokens.create(buyer, "sbx_aaaaaaaa", { scopes: ["processes"] });
    expect(made.ttl_s).toBe(900);
    const rows = JSON.stringify(sql.db.query(`SELECT * FROM sandbox_tokens`).all());
    expect(rows).not.toContain(made.token);
    expect((await tokens.list("sbx_aaaaaaaa")).length).toBe(1);
    await tokens.revoke("sbx_aaaaaaaa", made.id);
    expect(await tokens.lookup(made.token)).toMatchObject({ ok: false, status: 401 });
    await expect(tokens.create(buyer, "sbx_aaaaaaaa", { scopes: ["admin"] })).rejects.toMatchObject({ status: 400 });
    await expect(tokens.create(buyer, "sbx_aaaaaaaa", { scopes: [] })).rejects.toMatchObject({ status: 400 });
    await expect(tokens.create(buyer, "sbx_aaaaaaaa", { scopes: ["exec"], ttl_s: 3601 })).rejects.toMatchObject({ status: 400 });
  });

  test("every sandbox route checks the caller with the sandbox and a scope", () => {
    const base = join(import.meta.dir, "../../app/api/v1/sandboxes");
    const routes: string[] = [];
    const walk = (d: string) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        if (e.isDirectory()) walk(join(d, e.name));
        else if (e.name === "route.ts") routes.push(join(d, e.name));
      }
    };
    walk(base);
    expect(routes.length).toBeGreaterThanOrEqual(10);
    for (const r of routes) {
      const src = readFileSync(r, "utf8");
      if (r.endsWith(join("previews", "[app]", "route.ts"))) {
        // Public lookups for gateways (which host serves a preview): no account, no sandbox.
        expect(src).not.toContain("sandboxCaller");
        continue;
      }
      if (r.endsWith(join("snapshot", "route.ts"))) {
        // Capability URLs, signed per sandbox and command: no account or token at all.
        expect(src).not.toContain("sandboxCaller");
        continue;
      }
      const calls = src.match(/sandboxCaller\([^)]*\)/g) ?? [];
      expect(calls.length).toBeGreaterThan(0);
      for (const c of calls) {
        if (r === join(base, "route.ts")) expect(c).not.toContain("scope:"); // list/create: accounts only (no scope = tokens refused)
        else expect(c).toMatch(/sandbox: id, scope: (null|"any"|"exec"|"files:read"|"files:write"|"processes")/);
      }
    }
    expect(existsSync(join(base, "[id]", "tokens", "route.ts"))).toBe(true);
  });
});

describe("long-running processes", () => {
  type Fake = ProcessBackend & { started: unknown[]; state: Map<string, BackendStatus>; stopped: string[]; extended: [string, string][] };
  function fakeBackend(): Fake {
    const state = new Map<string, BackendStatus>();
    const started: unknown[] = [];
    const stopped: string[] = [];
    const extended: [string, string][] = [];
    let n = 0;
    return {
      name: "fake",
      started,
      state,
      stopped,
      extended,
      async start(spec) {
        started.push(spec);
        const h = `h${++n}`;
        state.set(h, { state: "starting" });
        return { handle: h };
      },
      async status(h) {
        return state.get(h) ?? { state: "failed" };
      },
      async logs(h) {
        return { stdout: `listening (${h})\n`, stderr: "" };
      },
      async stop(h) {
        stopped.push(h);
        state.set(h, { state: "stopped" });
      },
      async extend(h, until) {
        extended.push([h, until]);
      },
    };
  }

  async function setup(opts: { balance?: number; backend?: ProcessBackend } = {}) {
    let t = Date.parse("2026-12-07T00:00:00Z");
    const sql = memSql();
    const { svc } = stored(sql, { now: () => t });
    const backend = opts.backend ?? fakeBackend();
    let balance = opts.balance ?? 1;
    const charges: { idem_key: string; cost_usd: number; kind: string }[] = [];
    const procs = createProcessService({
      sql,
      backend,
      charge: async (_sub, body): Promise<ChargeResult> => {
        if (charges.some((c) => c.idem_key === body.idem_key)) return { charged: true, balance_usd: balance };
        if (balance < body.cost_usd) return { charged: false, reason: "insufficient_balance", balance_usd: balance };
        balance -= body.cost_usd;
        charges.push(body);
        return { charged: true, balance_usd: balance };
      },
      usdPerMinute: 0.006,
      previewGateway: "https://gateway.c0mpute.com",
      previewOwner: "0757886f2033d8037a8ff7d99641727c0f0bd9f4ef5da174f59039dbc4f4346c",
      snapshotUrl: async (s) => svc.readUrl(s),
      now: () => t,
    });
    const s = await svc.create(buyer, { network: true, files: [{ path: "server.js", content: "require('http').createServer((q,r)=>r.end('hi')).listen(3000)" }] });
    const sbx = await svc.load(buyer, s.id);
    return { svc, procs, sbx, backend: backend as Fake, charges, advance: (ms: number) => (t += ms) };
  }

  test("start, run, bill per block, logs, stop", async () => {
    const { procs, sbx, backend, charges, advance } = await setup();
    const p = await procs.start(buyer, sbx, { cmd: "node server.js", port: 3000, max_minutes: 30 });
    expect(p).toMatchObject({ state: "starting", port: 3000, paid_minutes: 0, cost_usd: 0 });
    expect(p.preview_url).toBe(previewUrl("https://gateway.c0mpute.com", "0757886f2033d8037a8ff7d99641727c0f0bd9f4ef5da174f59039dbc4f4346c", sbx.id, 3000));
    // The host got the image, the command, the app name and a URL for /work.
    expect(backend.started[0]).toMatchObject({ image: "alpine", cmd: "node server.js", port: 3000, app_name: previewAppName(sbx.id, 3000) });
    expect((backend.started[0] as { snapshot_url: string }).snapshot_url).toContain("op=get");
    expect(charges.length).toBe(0); // nothing before it runs

    backend.state.set("h1", { state: "running" });
    const running = await procs.get(sbx, p.id);
    expect(running).toMatchObject({ state: "running", paid_minutes: PROCESS_BLOCK_MINUTES, cost_usd: 0.03 });
    expect(charges[0]).toMatchObject({ idem_key: `sbxproc:${p.id}:b1`, kind: "sandbox.process", cost_usd: 0.03 });
    expect(backend.extended.length).toBe(1);

    advance(1 * 60_000);
    await procs.tick();
    expect(charges.length).toBe(1); // plenty of paid time left
    advance(3 * 60_000 + 1);
    await procs.tick();
    expect(charges.length).toBe(2); // under two minutes left: the next block
    expect((await procs.get(sbx, p.id)).paid_minutes).toBe(10);

    const logs = await procs.logs(sbx, p.id, 50);
    expect(logs).toMatchObject({ stdout: "listening (h1)\n", state: "running", tail: 50 });
    expect((await procs.list(sbx)).map((x) => x.id)).toEqual([p.id]);

    const stopped = await procs.stop(sbx, p.id);
    expect(stopped).toMatchObject({ state: "stopped", paid_minutes: 10 });
    expect(backend.stopped).toEqual(["h1"]);
    await procs.tick();
    expect(charges.length).toBe(2); // a stopped process is never charged again
  });

  test("a balance that runs out stops it; the cap stops it", async () => {
    const a = await setup({ balance: 0.05 });
    const p = await a.procs.start(buyer, a.sbx, { cmd: "sleep 99999" });
    a.backend.state.set("h1", { state: "running" });
    expect((await a.procs.get(a.sbx, p.id)).state).toBe("running");
    a.advance(4 * 60_000);
    const out = await a.procs.get(a.sbx, p.id);
    expect(out.state).toBe("stopped");
    expect(out.error).toMatch(/balance ran out/);
    expect(a.backend.stopped).toEqual(["h1"]);

    const b = await setup();
    const q = await b.procs.start(buyer, b.sbx, { cmd: "sleep 99999", max_minutes: 5 });
    b.backend.state.set("h1", { state: "running" });
    await b.procs.tick();
    b.advance(5 * 60_000 + 1);
    const capped = await b.procs.get(b.sbx, q.id);
    expect(capped).toMatchObject({ state: "stopped", paid_minutes: 5 });
    expect(capped.error).toMatch(/5-minute cap/);
    expect(b.charges.length).toBe(1);
  });

  test("a process that exits on its own; one that never starts is failed and free", async () => {
    const a = await setup();
    const p = await a.procs.start(buyer, a.sbx, { cmd: "true" });
    a.backend.state.set("h1", { state: "exited", exit_code: 0 });
    expect(await a.procs.get(a.sbx, p.id)).toMatchObject({ state: "exited", exit_code: 0, cost_usd: 0 });
    const q = await a.procs.start(buyer, a.sbx, { cmd: "stuck" });
    a.advance(11 * 60_000);
    expect(await a.procs.get(a.sbx, q.id)).toMatchObject({ state: "failed", cost_usd: 0 });
    expect(a.charges.length).toBe(0);
  });

  test("validation, port clashes, and the default backend's 501", async () => {
    const a = await setup();
    await expect(a.procs.start(buyer, a.sbx, { cmd: "" })).rejects.toMatchObject({ status: 400 });
    await expect(a.procs.start(buyer, a.sbx, { cmd: "x", port: 80 })).rejects.toMatchObject({ status: 400 });
    await expect(a.procs.start(buyer, a.sbx, { cmd: "x", max_minutes: 99999 })).rejects.toMatchObject({ status: 400 });
    await expect(a.procs.start({ id: "u1", coinpay_sub: null }, a.sbx, { cmd: "x" })).rejects.toMatchObject({ status: 402 });
    await a.procs.start(buyer, a.sbx, { cmd: "a", port: 8080 });
    await expect(a.procs.start(buyer, a.sbx, { cmd: "b", port: 8080 })).rejects.toMatchObject({ status: 409, code: "port_in_use" });
    await expect(a.procs.get(a.sbx, "sbp_missing123")).rejects.toMatchObject({ status: 404 });

    const none = await setup({ backend: unavailableBackend });
    await expect(none.procs.start(buyer, none.sbx, { cmd: "node server.js", port: 3000 })).rejects.toMatchObject({ status: 501, code: "not_implemented" });
    expect(await none.procs.list(none.sbx)).toEqual([]); // nothing recorded, nothing charged
    expect(none.charges.length).toBe(0);
  });

  test("MCP tools: process start/list/logs/stop and token create", async () => {
    const a = await setup();
    const extras = { processes: a.procs, tokens: createTokenStore(memSql()) };
    const started = await sandboxTool("sandbox_process_start", { id: a.sbx.id, command: "node server.js", port: 3000 }, buyer, a.svc, extras);
    expect(started.isError).toBeFalsy();
    const pid = /sbp_[A-Za-z0-9_-]+/.exec(started.text)![0];
    expect(started.text).toContain("https://gateway.c0mpute.com/a/");
    expect((await sandboxTool("sandbox_process_list", { id: a.sbx.id }, buyer, a.svc, extras)).text).toContain(pid);
    expect((await sandboxTool("sandbox_process_logs", { id: a.sbx.id, process: pid }, buyer, a.svc, extras)).text).toContain("listening");
    expect((await sandboxTool("sandbox_process_stop", { id: a.sbx.id, process: pid }, buyer, a.svc, extras)).text).toContain("stopped");
    const tok = await sandboxTool("sandbox_token_create", { id: a.sbx.id, scopes: ["exec"], ttl_s: 60 }, buyer, a.svc, extras);
    expect(tok.text.startsWith(TOKEN_PREFIX)).toBe(true);
    const other = await sandboxTool("sandbox_token_create", { id: a.sbx.id, scopes: ["exec"] }, { id: "u2", coinpay_sub: "x" }, a.svc, extras);
    expect(other.isError).toBe(true); // not their sandbox
  });
});

describe("preview URLs", () => {
  test("the apps gateway's /a/<app id>/ with the Rust app_id_for", () => {
    // A live app: hits-demo, published by the dev2 apps owner key, is a4188f880e3f3b5383b5.
    expect(appIdFor("0757886f2033d8037a8ff7d99641727c0f0bd9f4ef5da174f59039dbc4f4346c", "hits-demo")).toBe("a4188f880e3f3b5383b5");
    const name = previewAppName("sbx_AbC-_123456", 5173);
    expect(name).toMatch(/^sbx-[0-9a-f]{16}-5173$/);
    const url = previewUrl("https://gateway.c0mpute.com/", "ab".repeat(32), "sbx_AbC-_123456", 5173);
    expect(url).toMatch(/^https:\/\/gateway\.c0mpute\.com\/a\/[0-9a-f]{20}\/$/);
    expect(previewUrl("https://gateway.c0mpute.com", "ab".repeat(32), "sbx_AbC-_123456", 5174)).not.toBe(url);
  });
});
