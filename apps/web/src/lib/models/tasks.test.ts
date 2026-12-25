import { describe, expect, test } from "bun:test";
import { DEFAULT_RATES, modelById, parseEmbeddings, runModel, type Deps } from "./api";
import { parseTask, plainBase64, taskBySlug, TASKS, toTask } from "./tasks";

const deps = (units: number, over: Partial<Deps> = {}) => {
  const charges: { subject: string; cost_usd: number; provider: string }[] = [];
  const specs: unknown[] = [];
  const d: Deps & { charges: typeof charges; specs: unknown[] } = {
    charges,
    specs,
    submit: async (workload, spec) => {
      specs.push([workload, spec]);
      return { status: 200, body: { job_id: "j", worker: "w", result: { v: 1, ok: true, output: { image: "AA==", mime: "image/png" }, usage: { units, unit: "tile" } } } };
    },
    balance: async () => 1,
    charge: async (subject, b) => {
      charges.push({ subject, cost_usd: b.cost_usd, provider: b.provider });
      return { charged: true, balance_usd: 0.9 };
    },
    rates: DEFAULT_RATES,
    topUpUrl: "x",
    ...over,
  };
  return d;
};
const call = (slug: string, body: unknown) => {
  const p = parseTask(taskBySlug(slug)!, body);
  if (!p.ok) throw new Error(p.error);
  return p.value;
};

describe("task models", () => {
  test("every task has hosted models, a price and its own slug", () => {
    expect(TASKS.map((t) => t.slug)).toEqual(["cutout", "upscale", "3d", "detect", "speakers", "forecast"]);
    for (const t of TASKS) {
      expect(t.models.length).toBeGreaterThan(0);
      expect(t.priceUsd).toBeGreaterThan(0);
      for (const m of t.models) expect(modelById(m)?.family).toBe(t.family);
      expect(JSON.parse(`{${t.example}}`)).toBeObject();
    }
  });

  test("parses, strips data: URLs and refuses what is wrong", () => {
    const c = call("cutout", { image: "data:image/png;base64,QU JD", background: "#fff" });
    expect(c.spec).toEqual({ v: 1, model: TASKS[0].models[0], input: { image: "QUJD", background: "#fff" } });
    expect(plainBase64("QUJD\n")).toBe("QUJD");
    const err = (slug: string, body: unknown) => parseTask(taskBySlug(slug)!, body);
    expect(err("cutout", {})).toMatchObject({ ok: false, error: "image is required" });
    expect(err("cutout", { image: 5 }).ok).toBe(false);
    expect(err("cutout", { image: "QQ==", model: "stabilityai/TripoSR" })).toMatchObject({ ok: false, error: expect.stringContaining("does not do background removal") });
    expect(err("cutout", { image: "QQ==", model: "BAAI/bge-m3" }).ok).toBe(false);
    expect(err("forecast", { series: [1, 2, 3] })).toMatchObject({ ok: false, error: "horizon is required" });
    expect(call("forecast", { series: [[1, 2, 3], [4, 5, 6]], horizon: 2 }).units).toBe(2);
    expect(parseEmbeddings({ model: "stabilityai/TripoSR", input: "x" })).toMatchObject({ ok: false, error: expect.stringContaining("/v1/tasks") });
  });

  test("bills the units the node reports, to the node that ran it", async () => {
    const d = deps(2);
    const c = call("upscale", { image: "QQ==" });
    const out = await runModel(d, "sub", c);
    expect(out).toMatchObject({ status: 200, cost_usd: 0.04 });
    expect(d.charges).toEqual([{ subject: "sub", cost_usd: 0.04, provider: "c0mpute:w" }]);
    expect(d.specs).toEqual([["models.run", c.spec]]);
    if (!("result" in out)) throw new Error("no result");
    expect(toTask(c, out.result)).toEqual({ model: c.model.id, image: "AA==", mime: "image/png", usage: { units: 2, unit: "tile" } });
  });

  test("a free run needs no balance and charges nothing; without one it is refused", async () => {
    const d = deps(1, { balance: async () => 0 });
    const c = call("detect", { image: "QQ==" });
    expect(await runModel(d, null, c, undefined, true)).toMatchObject({ status: 200, cost_usd: 0 });
    expect(d.charges).toEqual([]);
    expect((await runModel(d, "sub", c)).status).toBe(402);
    expect((await runModel(d, null, c)).status).toBe(402);
  });
});
