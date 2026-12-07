import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  BENCH_METHOD,
  BENCH_RUNS,
  C0MPUTE,
  PROVIDERS,
  c0mputeUsdPerTbMonth,
  median,
  mibPerSec,
  summarize,
} from "./benchmark-data";

test("c0mpute price per TB-month: 931 GiB x $0.004 x 3 copies", () => {
  expect(c0mputeUsdPerTbMonth()).toBeCloseTo(11.18, 2);
  expect(C0MPUTE.usdPerTbMonth).toBe(c0mputeUsdPerTbMonth());
});

test("median", () => {
  expect(median([])).toBeNull();
  expect(median([3, 1, 2])).toBe(2);
  expect(median([4, 1, 3, 2])).toBe(2.5);
});

test("throughput", () => {
  expect(mibPerSec(100 * 2 ** 20, 10)).toBe(10);
});

test("summary uses only runs that read back intact", () => {
  const s = summarize({
    label: "x",
    bytes: 2 ** 20,
    runs: [
      { putS: 10, getS: 2, ok: true },
      { putS: 1000, getS: null, ok: false },
      { putS: 20, getS: 4, ok: true },
    ],
  });
  expect(s.okRuns).toBe(2);
  expect(s.totalRuns).toBe(3);
  expect(s.putMedianS).toBe(15);
  expect(s.getMedianS).toBe(3);
  expect(s.putMiBs).toBeCloseTo(1 / 15, 9);
});

test("every competitor figure has a source link", () => {
  for (const p of [C0MPUTE, ...PROVIDERS]) {
    expect(p.sources.length).toBeGreaterThan(0);
    for (const s of p.sources) expect(s.href).toMatch(/^https:\/\//);
  }
});

test("measurements are real runs, not placeholders", () => {
  expect(BENCH_METHOD.uplink.length).toBeGreaterThan(0);
  for (const size of BENCH_RUNS) {
    expect(size.runs.length).toBeGreaterThan(0);
    for (const r of size.runs) expect(r.putS).toBeGreaterThan(0);
  }
});

test("no em dashes in the page or its data", () => {
  for (const f of ["benchmark-data.ts", "../app/benchmark/page.tsx"]) {
    expect(readFileSync(join(import.meta.dir, f), "utf8")).not.toContain("—");
  }
});
