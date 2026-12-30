import { describe, expect, test } from "bun:test";
import { createRouteStore, LIVE_BLOCKED_REASON, parseRoute, RouteError, VENUES } from "./routes";
import { memSql } from "./harness.test";

describe("auto-earn routes", () => {
  test("a route is two known venues with a direction", () => {
    expect(parseRoute("vast->c0mpute")).toEqual({ route: "vast->c0mpute", src: "vast", dst: "c0mpute", direction: "import" });
    expect(parseRoute("c0mpute->vast")!.direction).toBe("export");
    expect(parseRoute("vast->akash")!.direction).toBe("cross_market");
    for (const bad of ["c0mpute->c0mpute", "vast->vast", "vast", "vast->", "->vast", "vast->aws", "Vast->c0mpute", "vast -> c0mpute", "vast->c0mpute->akash", "", null, 7]) {
      expect(parseRoute(bad)).toBeNull();
    }
    expect(VENUES).toEqual(["c0mpute", "livepeer", "vast", "akash", "golem", "render", "storj", "salad"]);
  });

  test("everything is off by default", async () => {
    const s = createRouteStore({ sql: memSql(), now: () => 1000 });
    expect(await s.get("a")).toEqual({
      switches: { enable_import: false, enable_export: false, enable_cross_market: false },
      mode: "shadow",
      effective_mode: "shadow",
      live_blocked_reason: LIVE_BLOCKED_REASON,
      approvals: [],
      qualified_routes: [],
    });
  });

  test("approving a route never approves its reverse", async () => {
    const s = createRouteStore({ sql: memSql(), now: () => 1000 });
    const a = await s.setApproval("a", { route: "vast->c0mpute", approved: true, scope: { max_usd_per_hour: "0.40" } }, "user-1");
    expect(a).toMatchObject({ route: "vast->c0mpute", direction: "import", approved: true, scope: { max_usd_per_hour: "0.40" }, approved_by: "user-1", qualified_at: null });
    let doc = await s.get("a");
    expect(doc.approvals.map((x) => x.route)).toEqual(["vast->c0mpute"]);
    expect(doc.approvals.find((x) => x.route === "c0mpute->vast")).toBeUndefined();
    // The reverse is its own row with its own answer.
    await s.setApproval("a", { route: "c0mpute->vast", approved: false }, "user-1");
    doc = await s.get("a");
    expect(doc.approvals.map((x) => [x.route, x.direction, x.approved])).toEqual([
      ["c0mpute->vast", "export", false],
      ["vast->c0mpute", "import", true],
    ]);
    // Revoking is a write to the same row; another account sees none of it.
    await s.setApproval("a", { route: "vast->c0mpute", approved: false }, "user-1");
    expect((await s.get("a")).approvals.every((x) => !x.approved)).toBe(true);
    expect((await s.get("b")).approvals).toEqual([]);
    await expect(s.setApproval("a", { route: "c0mpute->c0mpute", approved: true }, "u")).rejects.toBeInstanceOf(RouteError);
    await expect(s.setApproval("a", { route: "vast->c0mpute", approved: "yes" }, "u")).rejects.toBeInstanceOf(RouteError);
    await expect(s.setApproval("a", { route: "vast->c0mpute", approved: true, scope: [1] }, "u")).rejects.toBeInstanceOf(RouteError);
  });

  test("switches change one at a time, and live stays blocked without a canary", async () => {
    const s = createRouteStore({ sql: memSql(), now: () => 1000 });
    let doc = await s.setSwitches("a", { enable_import: true });
    expect(doc.switches).toEqual({ enable_import: true, enable_export: false, enable_cross_market: false });
    doc = await s.setSwitches("a", { enable_export: true, mode: "live" });
    expect(doc.switches).toEqual({ enable_import: true, enable_export: true, enable_cross_market: false });
    // "live" is stored, but nothing is live until a route is qualified.
    expect([doc.mode, doc.effective_mode, doc.live_blocked_reason]).toEqual(["live", "shadow", LIVE_BLOCKED_REASON]);
    doc = await s.setSwitches("a", { enable_import: false });
    expect(doc.switches.enable_export).toBe(true);
    expect(doc.mode).toBe("live");
    await expect(s.setSwitches("a", { mode: "yolo" })).rejects.toBeInstanceOf(RouteError);
    await expect(s.setSwitches("a", { enable_import: 1 })).rejects.toBeInstanceOf(RouteError);

    await s.setApproval("a", { route: "vast->c0mpute", approved: true }, "u");
    await s.recordQualification("a", "vast->c0mpute", { canary: "run-1" });
    doc = await s.get("a");
    expect([doc.mode, doc.effective_mode, doc.live_blocked_reason]).toEqual(["live", "live", null]);
    expect(doc.qualified_routes).toEqual(["vast->c0mpute"]);
    expect(doc.approvals[0].qualified_at).toBe(1000);
    // Another account's canary proves nothing here.
    expect((await s.get("b")).live_blocked_reason).toBe(LIVE_BLOCKED_REASON);
  });

  test("one switch turns all of it on, and off again", async () => {
    const s = createRouteStore({ sql: memSql(), now: () => 1 });
    const on = await s.setEnabled("a", true, "a");
    expect(on.switches).toEqual({ enable_import: true, enable_export: true, enable_cross_market: true });
    expect([on.mode, on.approvals.filter((a) => a.approved).length]).toEqual(["live", 14]);
    // It never invents a passed test sale.
    expect([on.effective_mode, on.qualified_routes]).toEqual(["shadow", []]);
    const off = await s.setEnabled("a", false, "a");
    expect([off.mode, off.switches.enable_import, off.switches.enable_export]).toEqual(["shadow", false, false]);
    await expect(s.setEnabled("a", "yes", "a")).rejects.toThrow(/enabled/);
  });
});
