import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { Sql } from "../chat/store";
import {
  BASE_USD,
  costFor,
  createExecService,
  DEFAULT_MAX_USD,
  ExecError,
  IMAGES,
  parseExecRequest,
  parseHostState,
  parseHosts,
  PER_SECOND_USD,
  priceCard,
  QUEUE_TIMEOUT_MS,
  timeoutFor,
  type Charger,
  type ExecHostState,
  type ExecResult,
} from "./service";
import { createExecStore } from "./store";

function memSql(): Sql {
  const db = new Database(":memory:");
  return {
    all: async (q, p = []) => db.query(q).all(...(p as never[])) as Record<string, unknown>[],
    run: async (q, p = []) => {
      db.query(q).run(...(p as never[]));
    },
  };
}

const HOST = "12D3KooWRBhwfeP2Y7TCx1SM6s8rWoXGvYUiYqfGNs6S1ujzBn7m";
const OTHER = "12D3KooWK9tFibPXoRih5r66qatAQL59vj5SWD53PJTLAmaKBdpB";
const buyer = { id: "u1", coinpay_sub: "cp_sub_1" };

function hostState(over: Partial<ExecHostState> = {}): ExecHostState {
  return { ready: true, reason: null, network: false, free: 2, version: "0.3.132", images: ["alpine", "python", "node", "debian"], results: [], ...over };
}

function result(id: string, over: Partial<ExecResult> = {}): ExecResult {
  return { id, started: true, exit_code: 0, stdout: "hi\n", stderr: "", stdout_truncated: false, stderr_truncated: false, duration_ms: 412, timed_out: false, oom_killed: false, error: null, ...over };
}

function setup(opts: { balance?: number | null; funds?: number; admin?: boolean; billingDown?: boolean } = {}) {
  let t = Date.parse("2026-12-01T00:00:00Z");
  const charges: { subject: string; idem_key: string; kind: string; cost_usd: number }[] = [];
  const seenKeys = new Set<string>();
  let funds = opts.funds ?? 100;
  let billingDown = opts.billingDown === true;
  const charge: Charger = async (subject, body) => {
    if (billingDown) return { error: "billing did not answer" };
    if (seenKeys.has(body.idem_key)) return { charged: true, balance_usd: funds };
    if (funds < body.cost_usd) return { charged: false, reason: "insufficient_balance", balance_usd: funds };
    seenKeys.add(body.idem_key);
    funds -= body.cost_usd;
    charges.push({ subject, ...body });
    return { charged: true, balance_usd: funds };
  };
  const svc = createExecService({
    store: createExecStore(memSql()),
    charge,
    balance: async () => (opts.balance === undefined ? 10 : opts.balance),
    hosts: () => [HOST],
    isAdmin: async () => opts.admin === true,
    topUpUrl: "https://c0mpute.com/checkout",
    now: () => new Date(t),
    tickMs: 5,
  });
  return { svc, charges, advance: (ms: number) => (t += ms), setBillingDown: (v: boolean) => (billingDown = v) };
}

const err = async (p: Promise<unknown>) => p.then(() => null, (e: ExecError) => [e.status, e.code]);

describe("exec pricing", () => {
  test("$0.001 per execution plus $0.0001 per started second, never over the cap", () => {
    expect(BASE_USD).toBe(0.001);
    expect(PER_SECOND_USD).toBe(0.0001);
    expect(costFor(0, 0.01)).toBe(0.0011);
    expect(costFor(412, 0.01)).toBe(0.0011);
    expect(costFor(1000, 0.01)).toBe(0.0011);
    expect(costFor(1001, 0.01)).toBe(0.0012);
    expect(costFor(60_000, 0.01)).toBe(0.007);
    expect(costFor(600_000, 0.01)).toBe(0.01);
    expect(priceCard().example.cost_usd).toBe(0.0011);
  });

  test("the timeout is cut so the cap can never be passed", () => {
    expect(timeoutFor(60, DEFAULT_MAX_USD)).toBe(60);
    expect(timeoutFor(600, DEFAULT_MAX_USD)).toBe(90);
    expect(timeoutFor(600, 0.0011)).toBe(1);
    expect(timeoutFor(600, 5)).toBe(600);
    for (const max of [0.0011, 0.002, 0.01, 0.05, 1]) {
      expect(costFor(timeoutFor(600, max) * 1000, 1000)).toBeLessThanOrEqual(max + 1e-9);
    }
  });
});

describe("parseExecRequest", () => {
  test("defaults: alpine, $0.01 cap, 60 s, no network, wait", () => {
    const r = parseExecRequest({ cmd: "uname -sm" });
    expect(r).toEqual({ ok: true, value: { cmd: "uname -sm", image: "alpine", stdin: "", env: {}, timeout_secs: 60, max_usd: 0.01, network: false, wait: true, max_wait_secs: 600 } });
  });

  test("accepts an image by name or by its pinned ref, nothing else", () => {
    expect(parseExecRequest({ cmd: "python3 -V", image: "python" }).ok).toBe(true);
    expect((parseExecRequest({ cmd: "x", image: IMAGES.node }) as { value: { image: string } }).value.image).toBe("node");
    expect(parseExecRequest({ cmd: "x", image: "ubuntu" }).ok).toBe(false);
    expect(parseExecRequest({ cmd: "x", image: "alpine:latest" }).ok).toBe(false);
  });

  test("refuses bad commands, env, stdin, caps and timeouts", () => {
    for (const body of [
      null,
      [],
      {},
      { cmd: "" },
      { cmd: "   " },
      { cmd: 7 },
      { cmd: "a\0b" },
      { cmd: "x".repeat(64 * 1024 + 1) },
      { cmd: "x", stdin: 5 },
      { cmd: "x", stdin: "y".repeat(1024 * 1024 + 1) },
      { cmd: "x", env: [] },
      { cmd: "x", env: { "1BAD": "v" } },
      { cmd: "x", env: { "A-B": "v" } },
      { cmd: "x", env: { A: 1 } },
      { cmd: "x", env: Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`K${i}`, "v"])) },
      { cmd: "x", max_usd: 0.001 },
      { cmd: "x", max_usd: 6 },
      { cmd: "x", max_usd: "lots" },
      { cmd: "x", timeout_secs: 0 },
      { cmd: "x", timeout_secs: 601 },
      { cmd: "x", timeout_secs: 1.5 },
    ]) {
      expect(parseExecRequest(body).ok).toBe(false);
    }
  });

  test("the command is kept as is: quoting is the remote shell's business", () => {
    const cmd = `echo "$HOME" '$(rm -rf /)' \`id\`; printf '%s\\n' a b | wc -l`;
    expect((parseExecRequest({ cmd }) as { value: { cmd: string } }).value.cmd).toBe(cmd);
  });
});

describe("parseHostState", () => {
  test("keeps known images and bounded results, drops junk", () => {
    const s = parseHostState({ ready: true, free: 900, network: "yes", images: ["alpine", "evil", 3], results: [result("exec_abcdef1"), { nope: 1 }, "x"] })!;
    expect(s.free).toBe(64);
    expect(s.network).toBe(false);
    expect(s.images).toEqual(["alpine"]);
    expect(s.results.map((r) => r.id)).toEqual(["exec_abcdef1"]);
    expect(parseHostState(null)).toBeNull();
    expect(parseHostState([])).toBeNull();
  });
});

describe("exec jobs", () => {
  test("needs an account, a live host and the cap on the balance", async () => {
    const { svc } = setup();
    expect(await err(svc.create({ id: "u2", coinpay_sub: null }, { cmd: "true" }))).toEqual([402, "no_account"]);
    // Only a caller that asked not to wait is refused when no host is online.
    expect(await err(svc.create(buyer, { cmd: "true", max_wait_secs: 0 }))).toEqual([503, "no_host"]);
    await svc.hostPoll(HOST, hostState());
    expect(await err(svc.create(buyer, { cmd: "true", network: true, max_wait_secs: 0 }))).toEqual([503, "no_host"]);
    expect(await err(svc.create(buyer, { cmd: "true", max_wait_secs: 3601 }))).toEqual([400, "bad_request"]);
    expect(await err(svc.create(buyer, { cmd: "" }))).toEqual([400, "bad_request"]);

    const poor = setup({ balance: 0.005 });
    await poor.svc.hostPoll(HOST, hostState());
    expect(await err(poor.svc.create(buyer, { cmd: "true" }))).toEqual([402, "insufficient_balance"]);
    expect((await poor.svc.create(buyer, { cmd: "true", max_usd: 0.005 })).status).toBe("queued");
  });

  test("open commands hold their caps: one balance cannot cover them twice", async () => {
    const { svc } = setup({ balance: 0.025 });
    await svc.hostPoll(HOST, hostState({ free: 0 }));
    const a = await svc.create(buyer, { cmd: "true", wait: false });
    const b = await svc.create(buyer, { cmd: "true", wait: false });
    expect([a.status, b.status]).toEqual(["queued", "queued"]);
    // 0.025 less two held caps of 0.01 leaves 0.005: not enough for a third at the default cap.
    const e = (await svc.create(buyer, { cmd: "true", wait: false }).then(
      () => null,
      (x: ExecError) => x,
    )) as ExecError;
    expect([e.status, e.code]).toEqual([402, "insufficient_balance"]);
    expect(e.extra.held_usd).toBe(0.02);
    expect(e.message).toContain("held for commands still running");
    // A smaller cap that fits what is left is taken.
    expect((await svc.create(buyer, { cmd: "true", max_usd: 0.005, wait: false })).status).toBe("queued");
    // Another payer's commands hold nothing of this one's balance.
    expect((await svc.create({ id: "u9", coinpay_sub: "cp_sub_9" }, { cmd: "true", wait: false })).status).toBe("queued");
  });

  test("only listed hosts poll, and a stale host is not online", async () => {
    const { svc, advance } = setup();
    expect(await err(svc.hostPoll(OTHER, hostState()))).toEqual([403, "not_a_host"]);
    await svc.hostPoll(HOST, hostState());
    expect(svc.hostsOnline()).toBe(1);
    advance(61_000);
    expect(svc.hostsOnline()).toBe(0);
    expect(await err(svc.create(buyer, { cmd: "true", max_wait_secs: 0 }))).toEqual([503, "no_host"]);
  });

  test("with no host online a job waits in the queue and runs when one comes back", async () => {
    const { svc, advance, charges } = setup();
    const j = await svc.create(buyer, { cmd: "echo hi" });
    expect(j.status).toBe("queued");
    expect((await svc.get(buyer, j.id)).queue_until).not.toBeNull();
    // Well past the old 30 s limit, still waiting.
    advance(5 * 60_000);
    expect((await svc.get(buyer, j.id)).status).toBe("queued");
    const got = await svc.hostPoll(HOST, hostState());
    expect(got.jobs.map((x) => x.id)).toEqual([j.id]);
    await svc.hostPoll(HOST, hostState({ results: [result(j.id)] }));
    expect((await svc.get(buyer, j.id)).status).toBe("done");
    expect(charges.length).toBe(1);
  });

  test("max_wait_secs sets how long a job waits before no_host", async () => {
    const { svc, advance } = setup();
    await svc.hostPoll(HOST, hostState({ free: 0 }));
    const short = await svc.create(buyer, { cmd: "true", max_wait_secs: 20 });
    const long = await svc.create(buyer, { cmd: "true", max_wait_secs: 3600 });
    advance(21_000);
    await svc.hostPoll(HOST, hostState({ free: 0 }));
    expect((await svc.get(buyer, short.id)).error).toContain("no exec host was free within 20s");
    expect((await svc.get(buyer, long.id)).status).toBe("queued");
    advance(3600_000);
    await svc.hostPoll(HOST, hostState({ free: 0 }));
    expect((await svc.get(buyer, long.id)).status).toBe("failed");
  });

  test("runs, charges once per execution, then releases the output", async () => {
    const { svc, charges } = setup();
    await svc.hostPoll(HOST, hostState());
    const j = await svc.create(buyer, { cmd: "echo hi", stdin: "in", env: { A: "1" } });
    expect((await svc.get(buyer, j.id)).stdout).toBeNull();

    const poll = await svc.hostPoll(HOST, hostState());
    expect(poll.ack).toEqual([]);
    expect(poll.jobs).toEqual([{ id: j.id, cmd: "echo hi", image: IMAGES.alpine!, stdin: "in", env: { A: "1" }, timeout_secs: 60, cpus: 1, memory_mb: 512, network: false }]);
    // A second poll does not hand the same job out again.
    expect((await svc.hostPoll(HOST, hostState())).jobs).toEqual([]);
    expect((await svc.get(buyer, j.id)).status).toBe("running");

    const done = await svc.hostPoll(HOST, hostState({ results: [result(j.id, { exit_code: 3, stdout: "hi\n", stderr: "warn\n" })] }));
    expect(done.ack).toEqual([j.id]);
    const v = await svc.get(buyer, j.id);
    expect(v).toMatchObject({ status: "done", exit_code: 3, stdout: "hi\n", stderr: "warn\n", cost_usd: 0.0011, host: HOST, error: null });
    expect(charges).toEqual([
      expect.objectContaining({ subject: "cp_sub_1", idem_key: `exec:${j.id}`, kind: "exec.run", cost_usd: 0.0011 }),
    ]);

    // The host repeating the same result (lost ack) is acked again and never charged twice.
    expect((await svc.hostPoll(HOST, hostState({ results: [result(j.id)] }))).ack).toEqual([j.id]);
    expect(charges.length).toBe(1);
  });

  test("a result from another host, or for an unknown id, changes nothing", async () => {
    const { svc, charges } = setup();
    await svc.hostPoll(HOST, hostState());
    const j = await svc.create(buyer, { cmd: "true" });
    // Still queued: a forged result for it is ignored.
    await svc.hostPoll(HOST, hostState({ free: 0, results: [result(j.id), result("exec_unknown1")] }));
    expect((await svc.get(buyer, j.id)).status).toBe("queued");
    expect(charges).toEqual([]);
  });

  test("nothing ran: failed and not charged", async () => {
    const { svc, charges } = setup();
    await svc.hostPoll(HOST, hostState());
    const j = await svc.create(buyer, { cmd: "true" });
    await svc.hostPoll(HOST, hostState());
    // A host that could not start it hands it back: it is offered again, three times in all.
    const nope = { results: [result(j.id, { started: false, exit_code: null, error: "image pull failed" })] };
    const again = await svc.hostPoll(HOST, hostState(nope));
    expect(again.jobs.map((x) => x.id)).toEqual([j.id]);
    expect((await svc.get(buyer, j.id)).attempts).toBe(2);
    await svc.hostPoll(HOST, hostState(nope));
    expect((await svc.get(buyer, j.id)).attempts).toBe(3);
    await svc.hostPoll(HOST, hostState(nope));
    expect(await svc.get(buyer, j.id)).toMatchObject({ status: "failed", cost_usd: 0, stdout: null });
    expect((await svc.get(buyer, j.id)).error).toContain("nothing charged");
    expect(charges).toEqual([]);
  });

  test("a timed-out run is billed up to the cap and says so", async () => {
    const { svc, charges } = setup();
    await svc.hostPoll(HOST, hostState());
    const j = await svc.create(buyer, { cmd: "sleep 999", timeout_secs: 5 });
    await svc.hostPoll(HOST, hostState());
    await svc.hostPoll(HOST, hostState({ results: [result(j.id, { exit_code: 137, timed_out: true, duration_ms: 5_200 })] }));
    expect(await svc.get(buyer, j.id)).toMatchObject({ status: "done", timed_out: true, exit_code: 137, cost_usd: 0.0016, error: "timed out after 5s" });
    expect(charges[0]!.cost_usd).toBe(0.0016);
  });

  test("a refused charge drops the output (unpaid)", async () => {
    const { svc, charges } = setup({ funds: 0.0005 });
    await svc.hostPoll(HOST, hostState());
    const j = await svc.create(buyer, { cmd: "cat /secret" });
    await svc.hostPoll(HOST, hostState());
    await svc.hostPoll(HOST, hostState({ results: [result(j.id, { stdout: "the output" })] }));
    const v = await svc.get(buyer, j.id);
    expect(v).toMatchObject({ status: "unpaid", stdout: null, stderr: null, cost_usd: 0 });
    expect(v.error).toContain("not charged: insufficient_balance");
    expect(charges).toEqual([]);
  });

  test("billing down: the result is not acked, and settles on the next poll", async () => {
    const { svc, charges, setBillingDown } = setup({ billingDown: true });
    await svc.hostPoll(HOST, hostState());
    const j = await svc.create(buyer, { cmd: "true" });
    await svc.hostPoll(HOST, hostState());
    expect((await svc.hostPoll(HOST, hostState({ results: [result(j.id)] }))).ack).toEqual([]);
    expect((await svc.get(buyer, j.id)).status).toBe("running");
    setBillingDown(false);
    expect((await svc.hostPoll(HOST, hostState({ results: [result(j.id)] }))).ack).toEqual([j.id]);
    expect((await svc.get(buyer, j.id)).status).toBe("done");
    expect(charges.length).toBe(1);
  });

  test("admins run uncharged", async () => {
    const { svc, charges } = setup({ admin: true, balance: 0 });
    await svc.hostPoll(HOST, hostState());
    const j = await svc.create(buyer, { cmd: "true" });
    await svc.hostPoll(HOST, hostState());
    await svc.hostPoll(HOST, hostState({ results: [result(j.id)] }));
    expect(await svc.get(buyer, j.id)).toMatchObject({ status: "done", cost_usd: 0, stdout: "hi\n" });
    expect(charges).toEqual([]);
  });

  test("house jobs (a product like rent-a-builder bills them itself) skip the balance and are never charged", async () => {
    const { svc, charges } = setup({ balance: 0 });
    await svc.hostPoll(HOST, hostState());
    const owner = { id: "u1", coinpay_sub: null };
    const j = await svc.create(owner, { cmd: "true", image: "node", max_usd: 5 }, { house: "builder:bld_abc123" });
    expect(j.coinpay_sub).toBe("house:builder:bld_abc123");
    await svc.hostPoll(HOST, hostState());
    await svc.hostPoll(HOST, hostState({ results: [result(j.id, { duration_ms: 30_000 })] }));
    expect(await svc.get(owner, j.id)).toMatchObject({ status: "done", cost_usd: 0, duration_ms: 30_000 });
    expect(charges).toEqual([]);
    // Without the house flag a null or house: subject is no account.
    expect(await err(svc.create(owner, { cmd: "true" }))).toEqual([402, "no_account"]);
    expect(await err(svc.create({ id: "u1", coinpay_sub: "house:builder:x" }, { cmd: "true" }))).toEqual([402, "no_account"]);
  });

  test("hosts get only jobs they can run, up to their free slots", async () => {
    const { svc } = setup();
    await svc.hostPoll(HOST, hostState({ network: true }));
    const a = await svc.create(buyer, { cmd: "a" });
    const b = await svc.create(buyer, { cmd: "b", image: "python" });
    const c = await svc.create(buyer, { cmd: "c", network: true });
    const first = await svc.hostPoll(HOST, hostState({ free: 1, images: ["python"], network: false }));
    expect(first.jobs.map((x) => x.id)).toEqual([b.id]);
    const second = await svc.hostPoll(HOST, hostState({ free: 5, network: false }));
    expect(second.jobs.map((x) => x.id)).toEqual([a.id]);
    const third = await svc.hostPoll(HOST, hostState({ free: 5, network: true }));
    expect(third.jobs.map((x) => x.id)).toEqual([c.id]);
    expect(third.jobs[0]!.network).toBe(true);
    expect((await svc.hostPoll(HOST, hostState({ ready: false }))).jobs).toEqual([]);
  });

  test("nobody took it: no_host, not charged; a host that vanished: host_lost", async () => {
    const { svc, advance, charges } = setup();
    await svc.hostPoll(HOST, hostState());
    const j = await svc.create(buyer, { cmd: "true" });
    advance(QUEUE_TIMEOUT_MS + 1);
    await svc.hostPoll(HOST, hostState({ free: 0 }));
    expect((await svc.get(buyer, j.id)).status).toBe("failed");
    expect((await svc.get(buyer, j.id)).error).toContain("no_host");

    const k = await svc.create(buyer, { cmd: "true", timeout_secs: 10 });
    await svc.hostPoll(HOST, hostState());
    advance(10_000 + 90_001);
    await svc.hostPoll(HOST, hostState({ free: 0 }));
    expect((await svc.get(buyer, k.id)).error).toContain("host_lost");
    expect(charges).toEqual([]);
  });

  test("a held poll answers as soon as a job is queued; a caller wait returns once it is done", async () => {
    const { svc } = setup();
    await svc.hostPoll(HOST, hostState());
    const held = svc.hostPoll(HOST, hostState(), { holdMs: 5_000 });
    await new Promise((r) => setTimeout(r, 20));
    const j = await svc.create(buyer, { cmd: "echo hi" });
    const got = await held;
    expect(got.jobs.map((x) => x.id)).toEqual([j.id]);

    const waiting = svc.wait(buyer, j.id, 5_000);
    await new Promise((r) => setTimeout(r, 20));
    await svc.hostPoll(HOST, hostState({ results: [result(j.id)] }));
    expect(await waiting).toMatchObject({ status: "done", stdout: "hi\n" });
  });

  test("an empty held poll gives up after holdMs", async () => {
    const { svc } = setup();
    const t0 = Date.now();
    expect(await svc.hostPoll(HOST, hostState(), { holdMs: 60 })).toEqual({ jobs: [], ack: [] });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(50);
  });

  test("other people's jobs are not found", async () => {
    const { svc } = setup();
    await svc.hostPoll(HOST, hostState());
    const j = await svc.create(buyer, { cmd: "true" });
    expect(await err(svc.get({ id: "u9", coinpay_sub: "x" }, j.id))).toEqual([404, "not_found"]);
    expect(await err(svc.get(buyer, "../etc"))).toEqual([404, "not_found"]);
  });
});

test("parseHosts keeps peer ids only", () => {
  expect(parseHosts(` ${HOST}, nope ,${OTHER}`)).toEqual([HOST, OTHER]);
});
