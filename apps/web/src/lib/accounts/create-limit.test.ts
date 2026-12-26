import { expect, test } from "bun:test";
import { overCreateLimit } from "./create-limit";

test("an outside account is stopped at the limit, one of ours is not", async () => {
  const full = { hit: () => ({ ok: false }) };
  expect(await overCreateLimit("rent-create", "u", 20, { hit: () => ({ ok: true }), isAdmin: async () => false })).toBe(false);
  expect(await overCreateLimit("rent-create", "u", 20, { ...full, isAdmin: async () => false })).toBe(true);
  expect(await overCreateLimit("rent-create", "ours", 20, { ...full, isAdmin: async () => true })).toBe(false);
  // Not known to be ours is treated as not ours.
  expect(await overCreateLimit("rent-create", "u", 20, { ...full, isAdmin: async () => { throw new Error("down"); } })).toBe(true);
});
