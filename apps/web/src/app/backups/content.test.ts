import { expect, test } from "bun:test";
import { COMPARE, MIGRATE, POLICY_CHECKED, POLICY_QUOTE, POLICY_URL } from "./content";

test("the competitor claim is a dated quote from their own policy page", () => {
  expect(POLICY_URL).toBe("https://www.backblaze.com/company/policy/privacy");
  expect(POLICY_CHECKED).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  expect(POLICY_QUOTE.startsWith("We have sold or shared")).toBe(true);
  // The comparison column never names a company: only the quote does.
  for (const r of COMPARE) expect(`${r.q} ${r.them} ${r.us}`.toLowerCase()).not.toContain("backblaze");
});

test("copy rules: no em dashes, no placeholders, every step has a command", () => {
  const text = JSON.stringify({ COMPARE, MIGRATE, POLICY_QUOTE });
  expect(text).not.toContain("—");
  expect(text.toLowerCase()).not.toMatch(/\btodo\b|lorem/);
  expect(COMPARE.length).toBeGreaterThanOrEqual(4);
  for (const s of MIGRATE) expect(s.code.trim().length).toBeGreaterThan(0);
});

test("only storage subcommands the CLI has", () => {
  const known = new Set(["key", "put", "get", "mount", "share", "revoke", "link", "ls", "rm"]);
  for (const s of MIGRATE)
    for (const m of s.code.matchAll(/c0mpute storage (\w+)/g)) expect(known.has(m[1])).toBe(true);
});
