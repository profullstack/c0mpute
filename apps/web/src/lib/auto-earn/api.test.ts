// /api/v1/auto-earn: who may call what, and that an account or a node can
// never reach another account's budget, routes, receipts or reports. The real
// stores over an in-memory SQLite; the session lookup, the node signature
// check and the node -> account link are stood in for.
import { describe, expect, test } from "bun:test";
import { getBudget, getEarnings, getRoutes, getStatus, postBudget, postNodeStatus, postReport, putBudget, putRoutes, type AutoEarnApiDeps, type BudgetCall, type NodeEnvelope } from "./api";
import { createBudgetAuthority } from "./budget";
import { createReceiptStore } from "./receipts";
import { createReportStore } from "./reports";
import { createRouteStore } from "./routes";
import { memSql, usd, utc } from "./harness.test";

const NOW = utc(2026, 12, 23, 20, 0);
const TOKENS: Record<string, { id: string }> = { c0k_alice: { id: "u_alice" }, c0k_bob: { id: "u_bob" } };
// node -> the account it linked itself to. node-x is linked to nobody.
const LINKS: Record<string, string> = { "node-a1": "u_alice", "node-a2": "u_alice", "node-b1": "u_bob" };

function world() {
  const sql = memSql();
  const clock = { t: NOW };
  const now = () => clock.t;
  const deps: AutoEarnApiDeps = {
    currentUser: async (req) => TOKENS[(req.headers.get("authorization") ?? "").replace(/^Bearer /, "")] ?? (req.headers.get("cookie") === "c0_session=alice" ? TOKENS.c0k_alice : null),
    sameOrigin: (req) => !!req.headers.get("authorization") || req.headers.get("origin") === "https://c0mpute.com",
    // Stand-in for the identity-key signature: the envelope must be signed by the peer it names, over this exact payload.
    checkNode: (body: NodeEnvelope, max) => {
      if (typeof body.peer_id !== "string") return "peer_id is required";
      if (typeof body.state !== "string" || body.state.length > max) return "state: too large";
      if (Math.abs(clock.t - Number(body.ts)) > 300) return "ts: unix seconds within 5 minutes of now";
      return body.signature === `sig:${body.peer_id}:${body.state.length}` ? null : "signature does not match the node's identity key";
    },
    ownerOf: async (peer) => (LINKS[peer] ? { user_id: LINKS[peer] } : null),
    budget: createBudgetAuthority({ sql, now }),
    routes: createRouteStore({ sql, now }),
    receipts: createReceiptStore({ sql, now }),
    reports: createReportStore({ sql, now }),
    now,
  };
  return { sql, clock, deps };
}

const get = (path: string, token?: string) => new Request(`https://c0mpute.com${path}`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
const put = (path: string, body: unknown, token?: string, extra: Record<string, string> = {}) =>
  new Request(`https://c0mpute.com${path}`, {
    method: "PUT",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...extra },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
/** A node's signed request. `as` signs it with another node's key (a forgery). */
function signed(path: string, peer: string, payload: unknown, o: { ts?: number; as?: string; tamper?: string } = {}) {
  const state = JSON.stringify(payload);
  const body = { peer_id: peer, ts: o.ts ?? NOW, signature: `sig:${o.as ?? peer}:${state.length}`, state: o.tamper ?? state };
  return new Request(`https://c0mpute.com${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
}
const budgetCall = (w: ReturnType<typeof world>, action: BudgetCall, peer: string, payload: Record<string, unknown>, o: Parameters<typeof signed>[3] = {}) =>
  postBudget(signed(`/api/v1/auto-earn/budget/${action}`, peer, { call: `budget.${action}`, ...payload }, o), w.deps, action);
const body = async (r: Response) => (await r.json()) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const BUDGET = { daily: "25", weekly: "100", monthly: "300", timezone: "America/Los_Angeles", week_starts: "monday" };
const order = (op: string, amount: string, more: Record<string, unknown> = {}) => ({
  op_id: op,
  trade_id: `trade-${op}`,
  route: "vast->c0mpute",
  lines: [{ at_utc: 0, amount: usd(amount), kind: "prepaid" }],
  collateral: 0,
  available_cash: usd("1000"),
  ...more,
});

/** Alice: a budget, import switched on, vast->c0mpute approved. */
async function ready(w: ReturnType<typeof world>) {
  expect((await putBudget(put("/api/v1/auto-earn/budget", BUDGET, "c0k_alice"), w.deps)).status).toBe(200);
  expect((await putRoutes(put("/api/v1/auto-earn/routes", { route: "vast->c0mpute", approved: true, enable_import: true }, "c0k_alice"), w.deps)).status).toBe(200);
  const f = await body(await budgetCall(w, "acquire", "node-a1", { lease_secs: 600 }));
  expect(f).toMatchObject({ ok: true, fence: { holder: "node-a1#0", epoch: 1 } });
  return f.fence as { holder: string; epoch: number };
}

describe("/api/v1/auto-earn: the operator", () => {
  test("every operator route needs a sign-in", async () => {
    const w = world();
    const rs = [
      await getBudget(get("/api/v1/auto-earn/budget"), w.deps),
      await getBudget(get("/api/v1/auto-earn/budget", "c0k_nobody"), w.deps),
      await putBudget(put("/api/v1/auto-earn/budget", BUDGET), w.deps),
      await getRoutes(get("/api/v1/auto-earn/routes"), w.deps),
      await putRoutes(put("/api/v1/auto-earn/routes", { enable_import: true }), w.deps),
      await getStatus(get("/api/v1/auto-earn/status"), w.deps),
      await getEarnings(get("/api/v1/auto-earn/earnings"), w.deps),
    ];
    for (const r of rs) {
      expect(r.status).toBe(401);
      expect((await body(r)).error).toMatchObject({ type: "unauthorized", code: 401 });
    }
  });

  test("a cookie write from another site is refused; from our own pages it is not", async () => {
    const w = world();
    const cross = await putBudget(put("/api/v1/auto-earn/budget", BUDGET, undefined, { cookie: "c0_session=alice", origin: "https://evil.example" }), w.deps);
    expect(cross.status).toBe(403);
    expect(await w.deps.budget.policy("u_alice")).toBeNull();
    const crossRoutes = await putRoutes(put("/api/v1/auto-earn/routes", { enable_import: true }, undefined, { cookie: "c0_session=alice", origin: "https://evil.example" }), w.deps);
    expect(crossRoutes.status).toBe(403);
    const own = await putBudget(put("/api/v1/auto-earn/budget", BUDGET, undefined, { cookie: "c0_session=alice", origin: "https://c0mpute.com" }), w.deps);
    expect(own.status).toBe(200);
  });

  test("with nothing stored everything is off", async () => {
    const w = world();
    const b = await body(await getBudget(get("/api/v1/auto-earn/budget", "c0k_alice"), w.deps));
    expect(b.policy).toBeNull();
    expect(b.status).toMatchObject({ purchases_enabled: false, disabled_reason: "no budget policy", remaining_authority: null });
    const s = await body(await getStatus(get("/api/v1/auto-earn/status", "c0k_alice"), w.deps));
    expect(s.routes).toMatchObject({ switches: { enable_import: false, enable_export: false, enable_cross_market: false }, mode: "shadow", effective_mode: "shadow", approvals: [] });
    expect(s.routes.live_blocked_reason).toBe("no route has canary qualification evidence");
    expect(s.fee_bps).toBe(500);
    expect(s.nodes).toEqual([]);
    expect(s.decisions).toEqual([]);
    expect(Object.keys(s.earnings)).toEqual(["24h", "7d", "30d"]);
    expect(s.earnings["30d"].totals.realized.operator_net).toBe(0);
  });

  test("the budget takes USD strings, strictly, and a dry run writes nothing", async () => {
    const w = world();
    const dry = await body(await putBudget(put("/api/v1/auto-earn/budget", { ...BUDGET, daily: "0.50", weekly: null, dry_run: true }, "c0k_alice"), w.deps));
    expect(dry).toMatchObject({ ok: true, dry_run: true, policy: { version: 1, daily: 500_000, weekly: null, monthly: usd("300"), usd: { daily: "0.50", weekly: null, monthly: "300.00" } } });
    expect(dry.status).toMatchObject({ purchases_enabled: true, remaining_authority: 500_000, policy_version: 1 });
    expect(dry.status.periods.map((p: { key: string }) => p.key)).toEqual(["daily:2026-12-23", "weekly:2026-12-21", "monthly:2026-12"]);
    expect(await w.deps.budget.policy("u_alice")).toBeNull();

    for (const bad of [
      { ...BUDGET, daily: 25 },
      { ...BUDGET, daily: "25.0000001" },
      { ...BUDGET, daily: "-1" },
      { ...BUDGET, daily: "1e2" },
      { ...BUDGET, monthly: "lots" },
      { ...BUDGET, timezone: undefined },
      { ...BUDGET, timezone: "Mars/Olympus_Mons" },
      { ...BUDGET, week_starts: "funday" },
      { ...BUDGET, max_locked_collateral: 5 },
      { ...BUDGET, dry_run: "yes" },
      { ...BUDGET, carry_forward: true },
      { ...BUDGET, reinvest_revenue: true },
      { ...BUDGET, currency: "EUR" },
    ]) {
      const r = await putBudget(put("/api/v1/auto-earn/budget", bad, "c0k_alice"), w.deps);
      expect(r.status).toBe(400);
      expect(typeof (await body(r)).error.message).toBe("string");
    }
    expect((await putBudget(put("/api/v1/auto-earn/budget", "not json", "c0k_alice"), w.deps)).status).toBe(400);
    expect(await w.deps.budget.policy("u_alice")).toBeNull();

    // Saved: "0" is a real zero, a period left out has no limit.
    const saved = await body(await putBudget(put("/api/v1/auto-earn/budget", { daily: "0", timezone: "UTC", week_starts: "sunday", max_locked_collateral: "5" }, "c0k_alice"), w.deps));
    expect(saved).toMatchObject({ ok: true, dry_run: false, policy: { version: 1, daily: 0, weekly: null, monthly: null, max_locked_collateral: usd("5"), updated_by: "operator" } });
    expect(saved.status.remaining_authority).toBe(0);
    // Bob sees none of it.
    expect((await body(await getBudget(get("/api/v1/auto-earn/budget", "c0k_bob"), w.deps))).policy).toBeNull();
  });

  test("routes: approvals and switches are per account, and one direction at a time", async () => {
    const w = world();
    const r = await body(await putRoutes(put("/api/v1/auto-earn/routes", { route: "vast->c0mpute", approved: true }, "c0k_alice"), w.deps));
    expect(r.approvals).toMatchObject([{ route: "vast->c0mpute", direction: "import", approved: true, approved_by: "u_alice" }]);
    expect(r.switches.enable_import).toBe(false);
    const s = await body(await putRoutes(put("/api/v1/auto-earn/routes", { enable_export: true, mode: "live" }, "c0k_alice"), w.deps));
    expect(s).toMatchObject({ switches: { enable_import: false, enable_export: true }, mode: "live", effective_mode: "shadow", live_blocked_reason: "no route has canary qualification evidence" });
    expect((await body(await getRoutes(get("/api/v1/auto-earn/routes", "c0k_bob"), w.deps))).approvals).toEqual([]);
    for (const bad of [{}, { route: "c0mpute->c0mpute", approved: true }, { route: "vast->aws", approved: true }, { route: "vast->c0mpute" }, { mode: "yolo" }, { enable_import: "on" }]) {
      expect((await putRoutes(put("/api/v1/auto-earn/routes", bad, "c0k_alice"), w.deps)).status).toBe(400);
    }
  });
});

describe("/api/v1/auto-earn: nodes", () => {
  test("a node request needs a good signature, a fresh timestamp and a linked account", async () => {
    const w = world();
    await ready(w);
    const call = { call: "budget.acquire" };
    const path = "/api/v1/auto-earn/budget/acquire";
    // Signed by another node's key.
    expect((await postBudget(signed(path, "node-a1", call, { as: "node-b1" }), w.deps, "acquire")).status).toBe(401);
    // An old timestamp.
    expect((await postBudget(signed(path, "node-a1", call, { ts: NOW - 301 }), w.deps, "acquire")).status).toBe(401);
    // The payload changed after signing.
    expect((await postBudget(signed(path, "node-a1", call, { tamper: JSON.stringify({ call: "budget.acquire", lease_secs: 3600 }) }), w.deps, "acquire")).status).toBe(401);
    // No payload: a plain fleet poll is not an Auto Earn request.
    const bare = new Request(`https://c0mpute.com${path}`, { method: "POST", body: JSON.stringify({ peer_id: "node-a1", ts: NOW, signature: "sig:node-a1:0" }) });
    expect((await postBudget(bare, w.deps, "acquire")).status).toBe(400);
    expect((await postBudget(new Request(`https://c0mpute.com${path}`, { method: "POST", body: "nope" }), w.deps, "acquire")).status).toBe(400);
    // A good signature from a node linked to no account.
    const unlinked = await postBudget(signed(path, "node-x", call), w.deps, "acquire");
    expect(unlinked.status).toBe(403);
    expect((await body(unlinked)).error.type).toBe("node_not_linked");
    // A request signed for one endpoint is not accepted by another.
    const wrong = await postBudget(signed("/api/v1/auto-earn/budget/reserve", "node-a1", call), w.deps, "reserve");
    expect(wrong.status).toBe(400);
    expect((await body(wrong)).error.type).toBe("wrong_call");
    expect((await postReport(signed("/api/v1/auto-earn/report", "node-a1", call), w.deps)).status).toBe(400);
    expect((await postNodeStatus(signed("/api/v1/auto-earn/status/node", "node-x", { call: "status" }), w.deps)).status).toBe(403);
  });

  test("the PRD race over HTTP: two nodes of one account, one budget", async () => {
    const w = world();
    const fence = await ready(w);
    await w.deps.budget.postUnreserved("u_alice", "inv-month", usd("201"), utc(2026, 12, 10, 20, 0), "history");
    await w.deps.budget.postUnreserved("u_alice", "inv-week", usd("76"), utc(2026, 12, 21, 20, 0), "history");
    await w.deps.budget.postUnreserved("u_alice", "inv-day", usd("20"), utc(2026, 12, 23, 18, 0), "history");
    // The second node takes its own lease: it is not blocked by the first.
    const f2 = await body(await budgetCall(w, "acquire", "node-a2", { instance: "7" }));
    expect(f2).toMatchObject({ ok: true, fence: { holder: "node-a2#7", epoch: 1 } });
    const rs = await Promise.all([
      budgetCall(w, "reserve", "node-a1", { fence, request: order("op-a1", "2") }),
      budgetCall(w, "reserve", "node-a2", { instance: "7", fence: f2.fence, request: order("op-a2", "2") }),
    ]);
    // A refusal is an answer: both are HTTP 200.
    expect(rs.map((r) => r.status)).toEqual([200, 200]);
    const out = await Promise.all(rs.map(body));
    expect(out.filter((o) => o.ok).length).toBe(1);
    const lost = out.find((o) => !o.ok)!;
    expect(lost.refusal).toMatchObject({ code: "budget_monthly_exhausted", period: "monthly", key: "monthly:2026-12", cap: usd("300"), posted: usd("297"), reserved: usd("2"), requested: usd("2") });
    expect(typeof lost.refusal.message).toBe("string");
    const won = out.find((o) => o.ok)!;
    // The hold's node is the signer, whatever the payload said.
    expect(["node-a1", "node-a2"]).toContain(won.hold.node);
    expect(won.hold.op_id).toBe(`op-${won.hold.node.slice(5)}`);

    w.clock.t = NOW + 30;
    const winner = won.hold.op_id as string;
    const node = won.hold.node as string;
    expect(await body(await budgetCall(w, "uncertain", node, { op_id: winner }, { ts: w.clock.t }))).toEqual({ ok: true });
    let s = await body(await postNodeStatus(signed("/api/v1/auto-earn/status/node", "node-a2", { call: "status" }, { ts: w.clock.t }), w.deps));
    expect(s.status.authorities.map((a: { scope: string }) => a.scope)).toEqual(["node-a1", "node-a2"]);
    expect(s).toMatchObject({ account: "u_alice", node: "node-a2", fee_bps: 500, export_fee_bps: 0, policy: { version: 1, daily: usd("25") }, status: { remaining_authority: usd("1"), uncertain_holds: 1 } });
    expect(s.routes.approvals[0]).toMatchObject({ route: "vast->c0mpute", approved: true });
    w.clock.t = NOW + 60;
    expect(await body(await budgetCall(w, "post", node, { op_id: winner, charge_id: "charge-1", amount: usd("1.60"), finality: "confirmed_final" }, { ts: w.clock.t }))).toEqual({
      ok: true,
      released: usd("0.40"),
      duplicate: false,
    });
    // The same charge delivered again posts nothing.
    expect(await body(await budgetCall(w, "post", node, { op_id: winner, charge_id: "charge-1", amount: usd("1.60"), finality: "confirmed_final" }, { ts: w.clock.t }))).toMatchObject({ ok: true, released: 0, duplicate: true });
    s = await body(await getBudget(get("/api/v1/auto-earn/budget", "c0k_alice"), w.deps));
    expect(s.status.remaining_authority).toBe(usd("1.40"));
    expect(s.holds).toEqual([]);
  });

  test("a node cannot name another account, another node, or an unapproved route", async () => {
    const w = world();
    const fence = await ready(w);
    // Bob's node, with alice's fence and an "account" field: it is bob's budget that answers, and bob has none.
    const bob = await body(await budgetCall(w, "reserve", "node-b1", { fence, account: "u_alice", request: order("op-b", "1", { account: "u_alice", node: "node-a1" }) }));
    expect(bob.ok).toBe(false);
    expect(bob.refusal.code).toBe("direction_disabled");
    await w.deps.routes.setSwitches("u_bob", { enable_import: true });
    await w.deps.routes.setApproval("u_bob", { route: "vast->c0mpute", approved: true }, "u_bob");
    const bob2 = await body(await budgetCall(w, "reserve", "node-b1", { fence, request: order("op-b", "1") }));
    expect(bob2.refusal).toMatchObject({ code: "authority_superseded", current: 0 }); // node-b1 never acquired; alice's fence is nothing to it
    // A holder or scope in the body is ignored: the scope is the signer.
    const bf = await body(await budgetCall(w, "acquire", "node-b1", { holder: "node-a1#0", scope: "node-a1" }));
    expect(bf.fence).toEqual({ holder: "node-b1#0", epoch: 1 });
    expect((await budgetCall(w, "acquire", "node-b1", { instance: "a#b" })).status).toBe(400);
    expect((await budgetCall(w, "acquire", "node-b1", { instance: 5 })).status).toBe(400);
    // Alice's second node cannot use her first node's lease, even with its exact fence in the body.
    expect((await body(await budgetCall(w, "reserve", "node-a2", { fence, request: order("op-steal", "1") }))).refusal.code).toBe("authority_superseded");
    expect((await body(await budgetCall(w, "reserve", "node-b1", { fence: bf.fence, request: order("op-b", "1") }))).refusal.code).toBe("budget_no_policy");
    expect((await w.deps.budget.status("u_alice")).open_holds).toBe(0);

    // Alice's own node: the reverse route and an unknown route are refused; so is a direction that is switched off.
    expect((await body(await budgetCall(w, "reserve", "node-a1", { fence, request: order("op-1", "1", { route: "c0mpute->vast" }) }))).refusal.code).toBe("direction_disabled");
    await w.deps.routes.setSwitches("u_alice", { enable_export: true, enable_cross_market: true });
    expect((await body(await budgetCall(w, "reserve", "node-a1", { fence, request: order("op-1", "1", { route: "c0mpute->vast" }) }))).refusal).toMatchObject({ code: "route_not_approved", route: "c0mpute->vast" });
    expect((await body(await budgetCall(w, "reserve", "node-a1", { fence, request: order("op-1", "1", { route: "akash->vast" }) }))).refusal.code).toBe("route_not_approved");
    expect((await body(await budgetCall(w, "reserve", "node-a1", { fence, request: order("op-1", "1", { route: "vast->aws" }) }))).refusal.code).toBe("route_invalid");
    // A good order holds; bob's node cannot touch it.
    expect((await body(await budgetCall(w, "reserve", "node-a1", { fence, request: order("op-1", "1") }))).ok).toBe(true);
    expect((await body(await budgetCall(w, "uncertain", "node-b1", { op_id: "op-1" }))).refusal.code).toBe("unknown_hold");
    expect((await body(await budgetCall(w, "post", "node-b1", { op_id: "op-1", charge_id: "c", amount: 1 }))).refusal.code).toBe("unknown_hold");
    expect((await body(await budgetCall(w, "release", "node-b1", { op_id: "op-1", evidence: "never_sent", fence: bf.fence }))).refusal.code).toBe("unknown_hold");
    expect((await w.deps.budget.hold("u_alice", "op-1"))!.state).toBe("reserved");
    // Malformed amounts are a 400, not a refusal.
    expect((await budgetCall(w, "reserve", "node-a1", { fence, request: order("op-2", "1", { lines: [{ at_utc: 0, amount: 0.5, kind: "prepaid" }] }) })).status).toBe(400);
    expect((await budgetCall(w, "reserve", "node-a1", { fence })).status).toBe(400);
    expect((await budgetCall(w, "acquire", "node-a1", { lease_secs: 999_999 })).status).toBe(400);
    expect((await budgetCall(w, "post", "node-a1", { op_id: "op-1", charge_id: "c", amount: "1" })).status).toBe(400);
    // Release with the fence, confirm, and spend with no hold.
    expect(await body(await budgetCall(w, "confirm", "node-a1", { op_id: "op-1" }))).toEqual({ ok: true });
    expect(await body(await budgetCall(w, "release", "node-a1", { op_id: "op-1", evidence: "confirmed_cancelled", fence }))).toEqual({ ok: true, released: usd("1") });
    expect(await body(await budgetCall(w, "post", "node-a1", { charge_id: "found-1", amount: usd("0.25"), at_utc: NOW - 100, note: "reconciled" }))).toEqual({ ok: true, recorded: true });
    expect((await w.deps.budget.status("u_alice")).periods[0].posted).toBe(usd("0.25"));
  });

  test("a second holder waits for the lease; lowering the budget mid-flight refuses the next order", async () => {
    const w = world();
    const fence = await ready(w);
    // A second daemon of the same node waits; another node does not.
    const twin = await body(await budgetCall(w, "acquire", "node-a1", { instance: "2" }));
    expect(twin).toMatchObject({ ok: false, refusal: { code: "authority_not_holder", holder: "node-a1#0" } });
    expect((await body(await budgetCall(w, "acquire", "node-a2", {}))).ok).toBe(true);
    w.clock.t = NOW + 601;
    const took = await body(await budgetCall(w, "acquire", "node-a1", { instance: "2" }, { ts: w.clock.t }));
    expect(took.fence).toEqual({ holder: "node-a1#2", epoch: 2 });
    expect((await body(await budgetCall(w, "reserve", "node-a1", { fence, request: order("op-old", "1") }, { ts: w.clock.t }))).refusal.code).toBe("authority_superseded");
    expect((await body(await budgetCall(w, "acquire", "node-a1", { lease_secs: 600 }, { ts: w.clock.t }))).refusal.code).toBe("authority_not_holder");
    const now2 = { ts: w.clock.t };
    const live = { instance: "2", fence: took.fence };
    await putBudget(put("/api/v1/auto-earn/budget", { ...BUDGET, daily: "1" }, "c0k_alice"), w.deps);
    expect((await body(await budgetCall(w, "reserve", "node-a1", { ...live, request: order("op-1", "2") }, now2))).refusal.code).toBe("budget_daily_exhausted");
    expect((await body(await budgetCall(w, "reserve", "node-a1", { ...live, request: order("op-1", "1") }, now2))).ok).toBe(true);
    expect((await body(await budgetCall(w, "reserve", "node-a1", { ...live, request: order("op-1", "1", { available_cash: null }) }, now2))).ok).toBe(true); // a replay of the same order
    expect((await body(await budgetCall(w, "reserve", "node-a1", { ...live, request: order("op-3", "0.01", { available_cash: null }) }, now2))).refusal.code).toBe("budget_daily_exhausted");
  });

  test("a report saves a snapshot, decisions and receipts once, under the signer's account and node", async () => {
    const w = world();
    await ready(w);
    const receipt = {
      id: "vast:acct-77:r1",
      node: "node-b1", // ignored: the signer is node-a1
      market: "vast",
      route: "c0mpute->vast",
      gross_micros: usd("10"),
      external_commission_micros: usd("1"),
      c0mpute_fee_micros: usd("0.50"),
      cost_micros: usd("2"),
      status: "confirmed",
      payee: "pooled",
    };
    const report = {
      call: "report",
      mode: "shadow",
      state: { resources: 2, note: "idle" },
      decisions: [
        { id: "d1", at: NOW - 20, resource: "gpu0", action: "skip", route: "vast->c0mpute", reason_code: "budget_monthly_exhausted", detail: { asked: usd("2") } },
        { id: "d2", at: NOW - 10, resource: "gpu0", action: "list", route: "c0mpute->vast", reason_code: "shadow", detail: { big: "x".repeat(20_000) } },
        { id: "", action: "bad" },
      ],
      receipts: [receipt, { ...receipt, id: "vast:acct-77:r2", c0mpute_fee_micros: usd("0.75") }],
      unmatched: [{ id: "vast:tx-9", market: "vast", asset: "USDC", amount_raw: "3", usd_micros: usd("3") }],
    };
    const first = await body(await postReport(signed("/api/v1/auto-earn/report", "node-a1", report), w.deps));
    expect(first).toMatchObject({ ok: true, decisions_saved: 2, unmatched_saved: 1 });
    expect(first.receipts).toMatchObject([{ id: "vast:acct-77:r1", ok: true, duplicate: false, status: "confirmed" }, { id: "vast:acct-77:r2", ok: false, error: { code: "bad_receipt" } }]);
    // Sent again whole: nothing doubles.
    const again = await body(await postReport(signed("/api/v1/auto-earn/report", "node-a1", report), w.deps));
    expect(again.receipts[0]).toMatchObject({ ok: true, duplicate: true });

    w.clock.t = NOW + 301;
    const s = await body(await getStatus(get("/api/v1/auto-earn/status", "c0k_alice"), w.deps));
    expect(s.nodes).toMatchObject([{ node: "node-a1", mode: "shadow", reported_at: NOW, stale: true, state: { resources: 2 }, last_decision: { id: "d2", reason_code: "shadow" } }]);
    expect(s.decisions.map((x: { id: string }) => x.id)).toEqual(["d2", "d1"]);
    expect(s.decisions[0].detail).toMatchObject({ truncated: true }); // over 16 KiB of detail is not stored
    expect(s.decisions[1].detail).toEqual({ asked: usd("2") });
    expect(s.earnings["24h"].by_direction.export.realized).toEqual({ gross: usd("10"), external_commissions: usd("1"), platform_fees: usd("0.50"), costs: usd("2"), operator_net: usd("6.50") });
    expect(s.earnings["24h"].totals.receipts).toBe(1);
    expect(s.earnings["30d"].by_node["node-a1"].receipts).toBe(1);
    expect(s.unmatched_funds.length).toBe(1);

    const e = await body(await getEarnings(get("/api/v1/auto-earn/earnings?period=7d", "c0k_alice"), w.deps));
    expect(e.period).toBe("7d");
    expect(e.receipts).toMatchObject([{ id: "vast:acct-77:r1", node: "node-a1", direction: "export", operator_net_micros: usd("6.50"), payable_micros: usd("6.50") }]);
    const csv = await getEarnings(get("/api/v1/auto-earn/earnings?period=30d&format=csv", "c0k_alice"), w.deps);
    expect(csv.headers.get("content-type")).toContain("text/csv");
    expect(csv.headers.get("content-disposition")).toContain("auto-earn-30d.csv");
    const text = await csv.text();
    expect(text.split("\r\n")[0].startsWith("id,created_at")).toBe(true);
    expect(text).toContain("vast:acct-77:r1");
    expect((await getEarnings(get("/api/v1/auto-earn/earnings?period=1y", "c0k_alice"), w.deps)).status).toBe(400);
    expect((await getEarnings(get("/api/v1/auto-earn/earnings?format=xml", "c0k_alice"), w.deps)).status).toBe(400);

    // Bob sees nothing of alice's.
    const bob = await body(await getStatus(get("/api/v1/auto-earn/status", "c0k_bob"), w.deps));
    expect(bob.nodes).toEqual([]);
    expect(bob.decisions).toEqual([]);
    expect(bob.earnings["30d"].totals.receipts).toBe(0);
    expect((await body(await getEarnings(get("/api/v1/auto-earn/earnings", "c0k_bob"), w.deps))).receipts).toEqual([]);
  });
});
