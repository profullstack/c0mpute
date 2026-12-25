import { describe, expect, test } from "bun:test";
import { BUILT_WITH, GALLERY } from "./gallery";
import { SOLUTIONS, solutionBySlug, solutionForLabel, solutionPath, topUpPath } from "./solutions";

/**
 * The Solutions menu and pages are the gallery's "built with" vocabulary, one
 * page each. Adding a feature to BUILT_WITH without a solution page (or the
 * reverse) fails here instead of leaving a label with nowhere to go.
 */
describe("solutions", () => {
  test("one solution per BUILT_WITH label, in the same order", () => {
    expect(SOLUTIONS.map((s) => s.label)).toEqual([...BUILT_WITH]);
  });

  test("slugs are unique, URL-safe and resolve", () => {
    const slugs = SOLUTIONS.map((s) => s.slug);
    expect(new Set(slugs).size).toBe(slugs.length);
    for (const s of SOLUTIONS) {
      expect(s.slug).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
      expect(solutionBySlug(s.slug)).toBe(s);
      expect(solutionForLabel(s.label)).toBe(s);
      expect(solutionPath(s)).toBe(`/solutions/${s.slug}`);
    }
    expect(solutionBySlug("nope")).toBeUndefined();
    expect(solutionForLabel("not a feature")).toBeUndefined();
  });

  test("every page has an install, an example and at least two use cases with examples", () => {
    for (const s of SOLUTIONS) {
      expect(s.summary.length).toBeGreaterThan(40);
      expect(s.install.trim().length).toBeGreaterThan(0);
      expect(s.example.trim().length).toBeGreaterThan(0);
      expect(s.result.trim().length).toBeGreaterThan(0);
      expect(s.useCases.length).toBeGreaterThanOrEqual(2);
      const titles = s.useCases.map((u) => u.title);
      expect(new Set(titles).size).toBe(titles.length);
      for (const u of s.useCases) {
        expect(u.text.trim().length).toBeGreaterThan(20);
        expect(u.example.trim().length).toBeGreaterThan(0);
      }
      expect(s.links.length).toBeGreaterThan(0);
      for (const l of s.links) expect(l.href).toMatch(/^(\/|https:\/\/)/);
    }
  });

  test("every page has a price, what is free, and a CoinPay top-up", () => {
    for (const s of SOLUTIONS) {
      expect(s.price.rate.length).toBeGreaterThan(5);
      expect(s.price.free.length).toBeGreaterThan(5);
      expect(topUpPath(s)).toBe(`/checkout?option=5&source=${s.slug}`);
    }
  });

  test("the prices on the pages are the ones the code charges", async () => {
    const { FETCH_PRICE_USD } = await import("./webfetch/service");
    const { FREE_CALLS_PER_DAY } = await import("./tools/catalog");
    const { BASE_USD, PER_SECOND_USD } = await import("./exec/service");
    const { BROWSER_PRICE_USD_PER_MINUTE, DESKTOP_DEFAULT_USD_PER_HOUR, DESKTOP_FREE_MINUTES_PER_DAY } = await import("./rentals/service");
    const { HOUSE_RATES } = await import("./databases/billing");
    const { CLOUD_MAX_PUSHES } = await import("./chat/push");
    const marketer = await import("./marketer/service");
    const builder = await import("./builder/service");
    const price = (slug: string) => solutionBySlug(slug)!.price;
    expect(price("web-fetch").rate).toContain(`$${FETCH_PRICE_USD} a page`);
    expect(price("web-fetch").free).toContain(`${FREE_CALLS_PER_DAY} pages`);
    expect(price("exec").rate).toContain(`$${BASE_USD} a run plus $${PER_SECOND_USD} a second`);
    expect(price("browser").rate).toContain(`$${BROWSER_PRICE_USD_PER_MINUTE} a minute`);
    expect(price("desktop").rate).toContain(`$${DESKTOP_DEFAULT_USD_PER_HOUR.toFixed(2)} an hour`);
    expect(price("desktop").free).toBe(`${DESKTOP_FREE_MINUTES_PER_DAY / 60} hour a day`);
    expect(price("hosting").free).toContain(`${CLOUD_MAX_PUSHES} small sites`);
    expect(price("marketer").free).toContain(`$${marketer.MIN_BALANCE_USD.toFixed(2)}`);
    expect(price("builder").free).toContain(`$${builder.MIN_BALANCE_USD.toFixed(2)}`);
    for (const r of [HOUSE_RATES.cpu_hour, HOUSE_RATES.ram_gib_hour, HOUSE_RATES.disk_gib_month]) expect(price("apps").rate).toContain(`$${r / 1e6}`);
  });

  test("copy has no em dashes and no placeholder text", () => {
    const text = JSON.stringify(SOLUTIONS);
    expect(text).not.toContain("—");
    expect(text.toLowerCase()).not.toMatch(/\btodo\b/); // a word: "Mastodon" contains "todo"
    expect(text.toLowerCase()).not.toContain("lorem");
  });

  test("every feature a seeded gallery entry names has a solution page", () => {
    for (const e of GALLERY) for (const b of e.built_with) expect(solutionForLabel(b)).toBeDefined();
  });
});
