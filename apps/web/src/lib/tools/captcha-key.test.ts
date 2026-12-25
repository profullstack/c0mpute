import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { createStore, type Sql } from "../chat/store";
import { parseScope } from "../chat/oauth";
import { scopedUser } from "../chat/server";
import { CAPTCHA_KEY_SCOPE, captchaKeyMayRun, TOOLS } from "./catalog";

function memSql(): Sql {
  const db = new Database(":memory:");
  return {
    all: async (q, p = []) => db.query(q).all(...(p as never[])) as Record<string, unknown>[],
    run: async (q, p = []) => {
      db.query(q).run(...(p as never[]));
    },
  };
}

describe("a captcha-only key", () => {
  test("is signed out everywhere that does not name its scope, and can be revoked", async () => {
    const s = createStore(memSql());
    const u = await s.upsertCoinpayUser({ sub: "x", did: "did:key:test-user-one" });
    const key = await s.createOAuthKey(u.id, "advis0r captcha", CAPTCHA_KEY_SCOPE);
    const who = await s.userForToken(key);
    expect(scopedUser(who, { scope: CAPTCHA_KEY_SCOPE })?.id).toBe(u.id);
    expect(scopedUser(who)).toBeNull();
    expect(scopedUser(who, { oauth: true })).toBeNull();
    for (const scope of ["mcp", "storage:write", "live:publish", "inference", "billing", "db", "profile", "call", "account:read"]) expect(scopedUser(who, { scope })).toBeNull();
    const [listed] = await s.listKeys(u.id);
    expect(listed!.label).toBe("advis0r captcha");
    expect(await s.revokeKeyById(u.id, listed!.id)).toBe(true);
    expect(await s.userForToken(key)).toBeNull();
  });

  test("runs captcha-buster (or its old name) and no other tool", () => {
    expect(TOOLS.filter((t) => captchaKeyMayRun(t.name)).map((t) => t.name)).toEqual(["captcha-buster.solve"]);
    expect(captchaKeyMayRun("twocaptcha.solve")).toBe(true);
    for (const n of ["capsolver.balance", "nopecha.balance", "http.request", "mosh.run", "nope"]) expect(captchaKeyMayRun(n)).toBe(false);
  });

  test("an OAuth app cannot ask for the scope", () => {
    expect(parseScope(CAPTCHA_KEY_SCOPE)).toBeNull();
  });

  test("only the tools execute route accepts it, and it checks the tool before running", () => {
    const root = join(import.meta.dir, "..", "..");
    const hits: string[] = [];
    const walk = (d: string) => {
      for (const f of readdirSync(d)) {
        const p = join(d, f);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.tsx?$/.test(f) && !/\.test\./.test(f) && /scope: (CAPTCHA_KEY_SCOPE|"tool:)/.test(readFileSync(p, "utf8"))) hits.push(relative(root, p));
      }
    };
    walk(root);
    expect(hits).toEqual(["app/api/v1/tools/execute/route.ts"]);
    const src = readFileSync(join(root, hits[0]!), "utf8");
    const guard = src.indexOf("captchaOnly && !captchaKeyMayRun(body.tool)");
    expect(guard).toBeGreaterThan(0);
    expect(guard).toBeLessThan(src.indexOf("executeTool("));
  });
});
