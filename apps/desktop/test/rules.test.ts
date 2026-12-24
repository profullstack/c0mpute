import { describe, expect, test } from "bun:test";
import { anyRule, cleanRules, decide, DEFAULT_RULES, inSchedule, parseClock, RulesRunner, type Rules, type RulesContext } from "../src/main/rules";

// 2026-12-21 is a Monday (local time; the rules read local clocks).
const at = (day: number, hh: number, mm = 0) => new Date(2026, 11, 20 + day, hh, mm);
const ctx = (o: Partial<RulesContext> = {}): RulesContext => ({ now: at(1, 12), idleSeconds: 0, onBattery: false, ...o });
const rules = (o: Partial<Rules> = {}): Rules => ({ ...structuredClone(DEFAULT_RULES), ...o });

describe("clock and schedule", () => {
  test("parses HH:MM and refuses the rest", () => {
    expect(parseClock("07:30")).toBe(450);
    expect(parseClock("7:05")).toBe(425);
    expect(parseClock("24:00")).toBeNull();
    expect(parseClock("12:60")).toBeNull();
    expect(parseClock("noon")).toBeNull();
  });

  test("a daytime window", () => {
    const s = { enabled: true, days: [1, 2, 3, 4, 5], from: "09:00", to: "17:00" };
    expect(inSchedule(s, at(1, 9))).toBe(true);
    expect(inSchedule(s, at(1, 16, 59))).toBe(true);
    expect(inSchedule(s, at(1, 17))).toBe(false);
    expect(inSchedule(s, at(1, 8, 59))).toBe(false);
    expect(inSchedule(s, at(0, 12))).toBe(false); // Sunday
  });

  test("a window past midnight belongs to the day it starts on", () => {
    const s = { enabled: true, days: [5], from: "22:00", to: "07:00" }; // Friday night only
    expect(inSchedule(s, at(5, 22))).toBe(true);
    expect(inSchedule(s, at(5, 21, 59))).toBe(false);
    expect(inSchedule(s, at(6, 6, 59))).toBe(true); // Saturday morning
    expect(inSchedule(s, at(6, 7))).toBe(false);
    expect(inSchedule(s, at(6, 23))).toBe(false); // Saturday night is not Friday's window
    expect(inSchedule(s, at(5, 3))).toBe(false); // Friday morning belongs to Thursday
  });

  test("the week wraps: Saturday night runs into Sunday", () => {
    const s = { enabled: true, days: [6], from: "23:00", to: "02:00" };
    expect(inSchedule(s, at(7, 1))).toBe(true); // the Sunday after
    expect(inSchedule(s, at(0, 1))).toBe(true); // any Sunday 01:00
  });

  test("equal ends mean the whole day; no days means never", () => {
    expect(inSchedule({ enabled: true, days: [1], from: "00:00", to: "00:00" }, at(1, 15))).toBe(true);
    expect(inSchedule({ enabled: true, days: [], from: "00:00", to: "00:00" }, at(1, 15))).toBe(false);
  });
});

describe("decide", () => {
  test("no rule on: share", () => {
    expect(anyRule(rules())).toBe(false);
    expect(decide(rules(), ctx({ onBattery: true, idleSeconds: 0 }))).toEqual({ share: true, reason: "" });
  });

  test("battery, schedule and idle each hold, with the reason", () => {
    expect(decide(rules({ notOnBattery: true }), ctx({ onBattery: true }))).toEqual({ share: false, reason: "on battery" });
    expect(decide(rules({ notOnBattery: true }), ctx()).share).toBe(true);
    const night = rules({ schedule: { enabled: true, days: [0, 1, 2, 3, 4, 5, 6], from: "22:00", to: "07:00" } });
    expect(decide(night, ctx({ now: at(1, 12) }))).toEqual({ share: false, reason: "outside 22:00-07:00" });
    expect(decide(night, ctx({ now: at(1, 23) })).share).toBe(true);
    const away = rules({ idleOnly: { enabled: true, minutes: 10 } });
    expect(decide(away, ctx({ idleSeconds: 599 }))).toEqual({ share: false, reason: "you are using this machine" });
    expect(decide(away, ctx({ idleSeconds: 600 })).share).toBe(true);
  });
});

describe("cleanRules", () => {
  test("defaults for junk", () => {
    expect(cleanRules(null)).toEqual(DEFAULT_RULES);
    expect(cleanRules("x")).toEqual(DEFAULT_RULES);
  });

  test("keeps valid values and clamps the rest", () => {
    const r = cleanRules({ schedule: { enabled: true, days: [6, 1, 1, 9, "2"], from: "9:00", to: "nope" }, idleOnly: { enabled: true, minutes: 9999 }, notOnBattery: "yes" });
    expect(r.schedule).toEqual({ enabled: true, days: [1, 2, 6], from: "09:00", to: "07:00" });
    expect(r.idleOnly).toEqual({ enabled: true, minutes: 240 });
    expect(r.notOnBattery).toBe(false);
    expect(cleanRules({ idleOnly: { minutes: 0 } }).idleOnly.minutes).toBe(1);
  });
});

describe("RulesRunner", () => {
  function rig(o: { linked?: boolean; running?: boolean } = {}) {
    const calls: string[] = [];
    const env = { rules: rules({ notOnBattery: true }), ctx: ctx(), running: o.running ?? true, failHold: false, failRelease: false };
    const changes: boolean[] = [];
    const runner = new RulesRunner({
      rules: () => env.rules,
      context: () => env.ctx,
      running: async () => env.running,
      hold: async () => {
        if (env.failHold) throw new Error("site unreachable");
        calls.push(o.linked === false ? "stop" : "pause");
        return o.linked === false ? "stop" : "pause";
      },
      release: async (how) => {
        if (env.failRelease) throw new Error("site unreachable");
        calls.push(`release:${how}`);
      },
      onChange: (s) => changes.push(s.held),
    });
    return { runner, env, calls, changes };
  }

  test("holds once when a rule says no, releases once when it says yes", async () => {
    const { runner, env, calls, changes } = rig();
    await runner.tick();
    expect(calls).toEqual([]);
    env.ctx = ctx({ onBattery: true });
    await runner.tick();
    await runner.tick();
    expect(calls).toEqual(["pause"]);
    expect(runner.state).toEqual({ held: true, reason: "on battery", how: "pause", error: null });
    env.ctx = ctx();
    await runner.tick();
    await runner.tick();
    expect(calls).toEqual(["pause", "release:pause"]);
    expect(runner.state.held).toBe(false);
    expect(changes).toEqual([true, false]);
  });

  test("a node that is not linked is stopped, and started again the same way", async () => {
    const { runner, env, calls } = rig({ linked: false });
    env.ctx = ctx({ onBattery: true });
    await runner.tick();
    env.ctx = ctx();
    await runner.tick();
    expect(calls).toEqual(["stop", "release:stop"]);
  });

  test("never holds a node the operator has stopped, and never starts it", async () => {
    const { runner, env, calls } = rig({ running: false });
    env.ctx = ctx({ onBattery: true });
    await runner.tick();
    env.ctx = ctx();
    await runner.tick();
    expect(calls).toEqual([]);
    expect(runner.state.held).toBe(false);
  });

  test("turning every rule off releases a hold", async () => {
    const { runner, env, calls } = rig();
    env.ctx = ctx({ onBattery: true });
    await runner.tick();
    env.rules = rules();
    await runner.tick();
    expect(calls).toEqual(["pause", "release:pause"]);
  });

  test("a failed hold or release is kept as an error and tried again", async () => {
    const { runner, env, calls } = rig();
    env.ctx = ctx({ onBattery: true });
    env.failHold = true;
    await runner.tick();
    expect(runner.state).toEqual({ held: false, reason: "", how: null, error: "site unreachable" });
    env.failHold = false;
    await runner.tick();
    expect(runner.state.held).toBe(true);
    expect(runner.state.error).toBeNull();
    env.ctx = ctx();
    env.failRelease = true;
    await runner.tick();
    expect(runner.state.held).toBe(true);
    expect(runner.state.error).toBe("site unreachable");
    env.failRelease = false;
    await runner.tick();
    expect(calls).toEqual(["pause", "release:pause"]);
    expect(runner.state).toEqual({ held: false, reason: "", how: null, error: null });
  });

  test("a hold saved by an earlier run of the app is released by this one", async () => {
    const calls: string[] = [];
    const runner = new RulesRunner(
      { rules: () => rules(), context: () => ctx(), running: async () => true, hold: async () => "pause", release: async (how) => void calls.push(how) },
      { held: true, reason: "on battery", how: "stop" },
    );
    await runner.tick();
    expect(calls).toEqual(["stop"]);
    expect(runner.state.held).toBe(false);
  });
});
