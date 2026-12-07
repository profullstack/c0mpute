import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { gzipSync } from "node:zlib";
import type { Sql } from "../chat/store";
import { ExecError } from "../exec/service";
import { buildScript, createSandboxService, MAX_SNAPSHOT_BYTES, parseRunOutput, type ExecLike, type ExecViewLike } from "./service";
import { cleanPath, parseTar, putFiles, readSnapshot, removePath, writeSnapshot, writeTar } from "./tar";
import { sandboxTool } from "./mcp";

function memSql(): Sql {
  const db = new Database(":memory:");
  return {
    all: async (q, p = []) => db.query(q).all(...(p as never[])) as Record<string, unknown>[],
    run: async (q, p = []) => {
      db.query(q).run(...(p as never[]));
    },
  };
}

/** Run a sandbox script the way an exec host would, in a scratch dir standing in for /work and /tmp. */
function runLocally(cmd: string, stdin: string): { exit: number; stdout: string; stderr: string } {
  const root = mkdtempSync(join(process.env.SANDBOX_TEST_TMP || tmpdir(), "c0sbx-"));
  try {
    mkdirSync(join(root, "w"));
    mkdirSync(join(root, "t"));
    // One pass, so a scratch dir that itself lives under /tmp is not rewritten twice.
    const script = cmd.replace(/\/work|\/tmp\//g, (m) => (m === "/work" ? join(root, "w") : `${join(root, "t")}/`));
    const r = spawnSync("sh", ["-c", script], { input: stdin, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
    return { exit: r.status ?? -1, stdout: r.stdout, stderr: r.stderr };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** An exec service double that really runs each job's script locally. */
function localExec(opts: { fail?: string; slow?: boolean } = {}): ExecLike & { jobs: { cmd: string; stdin: string; image: string; max_usd: number }[] } {
  const done = new Map<string, ExecViewLike>();
  const jobs: { cmd: string; stdin: string; image: string; max_usd: number }[] = [];
  let n = 0;
  return {
    jobs,
    async create(_u, body) {
      const b = body as { cmd: string; stdin: string; image: string; max_usd: number };
      if (opts.fail) throw new ExecError(402, "insufficient_balance", opts.fail);
      jobs.push(b);
      const id = `exec_test${++n}xx`;
      const r = runLocally(b.cmd, b.stdin);
      done.set(id, { id, status: opts.slow ? "running" : "done", exit_code: r.exit, stdout: r.stdout, stderr: r.stderr, stdout_truncated: false, duration_ms: 1200, timed_out: false, oom_killed: false, cost_usd: 0.0012, error: null });
      return { id };
    },
    async get(_u, id) {
      const v = done.get(id);
      if (!v) throw new ExecError(404, "not_found", "no such command");
      return v;
    },
    async wait(_u, id) {
      return this.get(_u, id);
    },
  };
}

const buyer = { id: "u1", coinpay_sub: "cp_sub_1" };

describe("tar", () => {
  test("round-trips files, dirs, long names and keeps untouched entries byte for byte", () => {
    const long = `${"d".repeat(80)}/${"f".repeat(60)}.txt`;
    let e = putFiles([], [{ path: "a.txt", data: Buffer.from("hello") }, { path: long, data: Buffer.from("deep") }, { path: "bin/run.sh", data: Buffer.from("#!/bin/sh\necho hi\n"), mode: 0o755 }], 1_700_000_000);
    const snap = writeSnapshot(e);
    const back = readSnapshot(snap);
    expect(back.find((x) => x.path === "a.txt")?.data?.toString()).toBe("hello");
    expect(back.find((x) => x.path === long)?.data?.toString()).toBe("deep");
    expect(back.find((x) => x.path === "bin/run.sh")?.mode).toBe(0o755);
    expect(back.find((x) => x.path === "bin")?.kind).toBe("dir");
    // Unchanged entries are written back as they were.
    e = putFiles(back, [{ path: "a.txt", data: Buffer.from("changed") }], 1_700_000_001);
    const again = readSnapshot(writeSnapshot(e));
    expect(again.find((x) => x.path === "a.txt")?.data?.toString()).toBe("changed");
    expect(again.find((x) => x.path === long)?.raw?.equals(back.find((x) => x.path === long)!.raw!)).toBe(true);
  });

  test("reads what the system tar writes", () => {
    const root = mkdtempSync(join(process.env.SANDBOX_TEST_TMP || tmpdir(), "c0tar-"));
    try {
      mkdirSync(join(root, "src", "x".repeat(120)), { recursive: true });
      Bun.write(join(root, "src", "x".repeat(120), "y.ts"), "export {}\n");
      Bun.write(join(root, "README"), "hi\n");
      spawnSync("ln", ["-s", "README", join(root, "link")]);
      const r = spawnSync("tar", ["czf", "-", "-C", root, "."], { maxBuffer: 1 << 24 });
      const entries = readSnapshot(r.stdout.toString("base64"));
      expect(entries.find((x) => x.path === "README")?.data?.toString()).toBe("hi\n");
      expect(entries.find((x) => x.path === `src/${"x".repeat(120)}/y.ts`)?.data?.toString()).toBe("export {}\n");
      expect(entries.find((x) => x.path === "link")).toMatchObject({ kind: "symlink", linkname: "README" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("rejects a corrupt archive", () => {
    const bad = Buffer.alloc(1024, 0x41);
    expect(() => parseTar(bad)).toThrow(/checksum/);
    expect(() => readSnapshot(gzipSync(writeTar([])).toString("base64"))).not.toThrow();
  });

  test("cleanPath keeps paths inside /work", () => {
    expect(cleanPath("a/b")).toBe("a/b");
    expect(cleanPath("./a//b/")).toBe("a/b");
    expect(cleanPath("/work/a")).toBe("a");
    expect(cleanPath("../etc/passwd")).toBeNull();
    expect(cleanPath("a/../../x")).toBeNull();
    expect(cleanPath("/etc/passwd")).toBeNull();
    expect(cleanPath("/workx/a")).toBeNull();
    expect(cleanPath("")).toBeNull();
    expect(cleanPath("a\0b")).toBeNull();
  });

  test("putFiles refuses to write over a directory or through a file", () => {
    const e = putFiles([], [{ path: "d/f", data: Buffer.from("x") }], 1);
    expect(() => putFiles(e, [{ path: "d", data: Buffer.from("x") }], 1)).toThrow(/dir/);
    expect(() => putFiles(e, [{ path: "d/f/g", data: Buffer.from("x") }], 1)).toThrow(/not a directory/);
    expect(removePath(e, "d").removed).toBe(2);
  });
});

describe("script", () => {
  test("parseRunOutput refuses output with no report", () => {
    expect(parseRunOutput("hello").ok).toBe(false);
    expect(parseRunOutput("@@C0SBX1 restore_failed\nbad gzip")).toMatchObject({ ok: false });
  });

  test("the caller's command and stdin never need quoting", () => {
    const evil = `echo "it's \`echo x\`"; printf '%s\\n' "'"`;
    const s = buildScript({ cmd: evil, stdin: "'\n", hasSnapshot: false, innerTimeout: 10 });
    expect(s).not.toContain("it's");
    const r = runLocally(s, "");
    const p = parseRunOutput(r.stdout);
    expect(p.ok).toBe(true);
    if (p.ok) expect(p.stdout).toContain("it's");
  });

  test("a command that runs long still saves the snapshot", () => {
    const s = buildScript({ cmd: "echo before > f; sleep 5; echo after >> f", stdin: "", hasSnapshot: false, innerTimeout: 1 });
    const p = parseRunOutput(runLocally(s, "").stdout);
    expect(p.ok).toBe(true);
    if (!p.ok) return;
    expect(p.exit_code).not.toBe(0);
    expect(readSnapshot(p.snapshot!).find((e) => e.path === "f")?.data?.toString()).toBe("before\n");
  });
});

describe("sandbox service", () => {
  test("state persists across commands, files are free, output and cost come back", async () => {
    const exec = localExec();
    const svc = createSandboxService({ sql: memSql(), exec });
    const s = await svc.create(buyer, { image: "python", name: "t", files: [{ path: "src/main.sh", content: "echo from-file", executable: true }] });
    expect(s).toMatchObject({ image: "python", files: 1 });
    expect(exec.jobs.length).toBe(0); // creating and writing ran nothing

    const r1 = await svc.exec(buyer, s.id, { cmd: "sh src/main.sh; echo 41 > n.txt; mkdir -p out && echo x > out/y" }, 1000);
    expect(r1).toMatchObject({ status: "done", exit_code: 0, stdout: "from-file\n", state_saved: true, cost_usd: 0.0012 });
    expect(exec.jobs[0]).toMatchObject({ image: "python" });
    expect(exec.jobs[0]!.stdin.length).toBeGreaterThan(0); // the snapshot travels on stdin

    const r2 = await svc.exec(buyer, s.id, { cmd: "n=$(cat n.txt); echo $((n+1)) | tee n.txt; cat; echo oops >&2; exit 3", stdin: "piped\n" }, 1000);
    expect(r2).toMatchObject({ status: "done", exit_code: 3, stdout: "42\npiped\n", stderr: "oops\n", state_saved: true });

    const f = await svc.files(buyer, s.id, "n.txt");
    expect(f).toMatchObject({ type: "file", content: "42\n", encoding: "utf8" });
    const ls = (await svc.files(buyer, s.id, null)) as { entries: { path: string }[] };
    expect(ls.entries.map((e) => e.path).sort()).toEqual(["/work/n.txt", "/work/out", "/work/out/y", "/work/src", "/work/src/main.sh"]);

    await svc.removeFile(buyer, s.id, "out");
    const r3 = await svc.exec(buyer, s.id, { cmd: "ls" }, 1000);
    expect(r3.stdout.split("\n").filter(Boolean).sort()).toEqual(["n.txt", "src"]);

    const g = await svc.get(buyer, s.id);
    expect(g).toMatchObject({ runs: 3, busy: false });
    expect(g.cost_usd).toBeCloseTo(0.0036, 6);
    expect(g.recent_runs.length).toBe(3);
  });

  test("binary files read back as base64", async () => {
    const svc = createSandboxService({ sql: memSql(), exec: localExec() });
    const s = await svc.create(buyer, {});
    await svc.putFiles(buyer, s.id, { files: [{ path: "b.bin", content_b64: Buffer.from([0, 255, 1]).toString("base64") }] });
    expect(await svc.files(buyer, s.id, "b.bin")).toMatchObject({ encoding: "base64", content: "AP8B" });
  });

  test("another person cannot see or use the sandbox", async () => {
    const svc = createSandboxService({ sql: memSql(), exec: localExec() });
    const s = await svc.create(buyer, {});
    const other = { id: "u2", coinpay_sub: "cp_sub_2" };
    await expect(svc.get(other, s.id)).rejects.toMatchObject({ status: 404 });
    await expect(svc.exec(other, s.id, { cmd: "id" }, 0)).rejects.toMatchObject({ status: 404 });
    await expect(svc.files(other, s.id, null)).rejects.toMatchObject({ status: 404 });
    expect(await svc.list(other)).toEqual([]);
  });

  test("one command at a time; a running command finishes on a later read", async () => {
    const exec = localExec({ slow: true });
    const svc = createSandboxService({ sql: memSql(), exec });
    const s = await svc.create(buyer, {});
    const r = await svc.exec(buyer, s.id, { cmd: "echo hi > f" }, 1000);
    expect(r.status).toBe("running");
    await expect(svc.exec(buyer, s.id, { cmd: "true" }, 0)).rejects.toMatchObject({ status: 409, code: "busy" });
    await expect(svc.putFiles(buyer, s.id, { files: [{ path: "x", content: "y" }] })).rejects.toMatchObject({ status: 409 });
    expect(exec.jobs.length).toBe(1); // the refused command was never queued (never billed)
  });

  test("a refused exec (no balance) releases the sandbox", async () => {
    const svc = createSandboxService({ sql: memSql(), exec: localExec({ fail: "balance $0" }) });
    const s = await svc.create(buyer, {});
    await expect(svc.exec(buyer, s.id, { cmd: "true" }, 0)).rejects.toMatchObject({ status: 402 });
    expect((await svc.get(buyer, s.id)).busy).toBe(false);
  });

  test("validation", async () => {
    const svc = createSandboxService({ sql: memSql(), exec: localExec() });
    await expect(svc.create({ id: "u3", coinpay_sub: null }, {})).rejects.toMatchObject({ status: 402 });
    await expect(svc.create(buyer, { image: "ubuntu" })).rejects.toMatchObject({ status: 400 });
    await expect(svc.create(buyer, { env: { "BAD-KEY": "x" } })).rejects.toMatchObject({ status: 400 });
    const s = await svc.create(buyer, {});
    await expect(svc.exec(buyer, s.id, { cmd: "" }, 0)).rejects.toMatchObject({ status: 400 });
    await expect(svc.exec(buyer, s.id, { cmd: "x".repeat(50_000) }, 0)).rejects.toMatchObject({ status: 400 });
    await expect(svc.exec(buyer, s.id, { cmd: "true", timeout_secs: 9999 }, 0)).rejects.toMatchObject({ status: 400 });
    await expect(svc.putFiles(buyer, s.id, { files: [{ path: "../x", content: "y" }] })).rejects.toMatchObject({ status: 400 });
    await expect(svc.files(buyer, s.id, "/etc/passwd")).rejects.toMatchObject({ status: 400 });
    await expect(svc.get(buyer, "sbx_nope123")).rejects.toMatchObject({ status: 404 });
  });

  test("a /work too big to carry keeps the previous state and says why", async () => {
    const svc = createSandboxService({ sql: memSql(), exec: localExec() });
    const s = await svc.create(buyer, {});
    await svc.exec(buyer, s.id, { cmd: "echo keep > k" }, 1000);
    const big = Math.ceil(MAX_SNAPSHOT_BYTES * 1.3);
    const r = await svc.exec(buyer, s.id, { cmd: `head -c ${big} /dev/urandom > noise; echo made` }, 1000);
    expect(r).toMatchObject({ status: "done", exit_code: 0, stdout: "made\n", state_saved: false });
    expect(r.error).toMatch(/over the/);
    expect(await svc.files(buyer, s.id, "k")).toMatchObject({ content: "keep\n" });
    await expect(svc.files(buyer, s.id, "noise")).rejects.toMatchObject({ status: 404 });
  });

  test("delete removes it; limit per person", async () => {
    const svc = createSandboxService({ sql: memSql(), exec: localExec() });
    const s = await svc.create(buyer, {});
    await svc.remove(buyer, s.id);
    await expect(svc.get(buyer, s.id)).rejects.toMatchObject({ status: 404 });
    for (let i = 0; i < 20; i++) await svc.create(buyer, {});
    await expect(svc.create(buyer, {})).rejects.toMatchObject({ status: 429 });
  });

  test("idle sandboxes are pruned", async () => {
    let t = Date.parse("2026-12-01T00:00:00Z");
    const svc = createSandboxService({ sql: memSql(), exec: localExec(), now: () => t });
    await svc.create(buyer, {});
    t += 31 * 86_400_000;
    expect(await svc.list(buyer)).toEqual([]);
  });
});

describe("mcp tools", () => {
  test("create, write, exec, read, list, delete", async () => {
    const svc = createSandboxService({ sql: memSql(), exec: localExec() });
    const c = await sandboxTool("sandbox_create", { image: "alpine" }, buyer, svc);
    const id = /sbx_[A-Za-z0-9_-]+/.exec(c.text)![0];
    expect((await sandboxTool("sandbox_files", { id, op: "write", path: "hello.sh", content: "echo hello $1" }, buyer, svc)).text).toContain("/work/hello.sh");
    const r = await sandboxTool("sandbox_exec", { id, command: "sh hello.sh world > out.txt; cat out.txt" }, buyer, svc);
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain("hello world");
    expect((await sandboxTool("sandbox_files", { id, op: "read", path: "out.txt" }, buyer, svc)).text).toBe("hello world\n");
    expect((await sandboxTool("sandbox_files", { id, op: "ls" }, buyer, svc)).text).toContain("/work/out.txt");
    expect((await sandboxTool("sandbox_list", {}, buyer, svc)).text).toContain(id);
    const bad = await sandboxTool("sandbox_exec", { id: "sbx_missing1", command: "true" }, buyer, svc);
    expect(bad.isError).toBe(true);
    expect((await sandboxTool("sandbox_delete", { id }, buyer, svc)).text).toContain("deleted");
  });
});
