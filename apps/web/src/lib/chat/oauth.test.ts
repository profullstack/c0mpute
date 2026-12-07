import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { Sql } from "./store";
import { authServerMetadata, consentToken, createOAuthStore, pkceOk, protectedResourceMetadata, redirectMatches, validRedirectUri } from "./oauth";

function memSql(): Sql {
  const db = new Database(":memory:");
  return {
    all: async (q, p = []) => db.query(q).all(...(p as never[])) as Record<string, unknown>[],
    run: async (q, p = []) => {
      db.query(q).run(...(p as never[]));
    },
  };
}

const verifier = "a".repeat(20) + "B".repeat(20) + "-._~1234";
const challenge = createHash("sha256").update(verifier).digest("base64url");
const CLAUDE = "https://claude.ai/api/mcp/auth_callback";
const CHATGPT = "https://chatgpt.com/connector_platform_oauth_redirect";

describe("redirect uris", () => {
  test("https anywhere, http only on loopback, no fragments", () => {
    expect(validRedirectUri(CLAUDE)).toBe(true);
    expect(validRedirectUri(CHATGPT)).toBe(true);
    expect(validRedirectUri("http://localhost:33418/callback")).toBe(true);
    expect(validRedirectUri("http://127.0.0.1/cb")).toBe(true);
    expect(validRedirectUri("http://evil.com/cb")).toBe(false);
    expect(validRedirectUri("https://x.com/cb#frag")).toBe(false);
    expect(validRedirectUri("javascript:alert(1)")).toBe(false);
  });
  test("loopback matches on any port, others exactly", () => {
    expect(redirectMatches(["http://localhost/callback"], "http://localhost:5555/callback")).toBe(true);
    expect(redirectMatches(["http://localhost/callback"], "http://localhost:5555/other")).toBe(false);
    expect(redirectMatches([CLAUDE], CLAUDE)).toBe(true);
    expect(redirectMatches([CLAUDE], CLAUDE + "x")).toBe(false);
  });
});

describe("pkce", () => {
  test("S256", () => {
    expect(pkceOk(verifier, challenge)).toBe(true);
    expect(pkceOk(verifier + "x", challenge)).toBe(false);
    expect(pkceOk("short", challenge)).toBe(false);
  });
});

describe("oauth store", () => {
  test("register, code, redeem once", async () => {
    const o = createOAuthStore(memSql());
    const c = await o.registerClient({ client_name: "Claude", redirect_uris: [CLAUDE] });
    expect(c.client_id.startsWith("c0c_")).toBe(true);
    expect((await o.client(c.client_id))?.redirect_uris).toEqual([CLAUDE]);
    const code = await o.createCode({ client_id: c.client_id, user_id: "u1", redirect_uri: CLAUDE, challenge });
    const r = await o.redeemCode(code, { client_id: c.client_id, redirect_uri: CLAUDE, code_verifier: verifier });
    expect(r.user_id).toBe("u1");
    await expect(o.redeemCode(code, { client_id: c.client_id, redirect_uri: CLAUDE, code_verifier: verifier })).rejects.toThrow(/unknown or used/);
  });

  test("a wrong verifier burns the code", async () => {
    const o = createOAuthStore(memSql());
    const c = await o.registerClient({ client_name: "ChatGPT", redirect_uris: [CHATGPT] });
    const code = await o.createCode({ client_id: c.client_id, user_id: "u1", redirect_uri: CHATGPT, challenge });
    await expect(o.redeemCode(code, { client_id: c.client_id, redirect_uri: CHATGPT, code_verifier: "x".repeat(50) })).rejects.toThrow(/PKCE/);
    await expect(o.redeemCode(code, { client_id: c.client_id, redirect_uri: CHATGPT, code_verifier: verifier })).rejects.toThrow(/unknown or used/);
  });

  test("rejects bad metadata", async () => {
    const o = createOAuthStore(memSql());
    await expect(o.registerClient({ redirect_uris: ["http://evil.com/cb"] })).rejects.toThrow(/redirect_uris/);
    await expect(o.registerClient({ redirect_uris: [CLAUDE], token_endpoint_auth_method: "client_secret_basic" })).rejects.toThrow(/none/);
    const named = await o.registerClient({ client_name: "<script>x</script>", redirect_uris: [CLAUDE] });
    expect(named.name).not.toContain("<");
  });

  test("consent token is bound to the session and request", () => {
    const q = { client_id: "c0c_a", redirect_uri: CLAUDE, code_challenge: challenge, state: "s" };
    expect(consentToken("c0s_1", q)).not.toBe(consentToken("c0s_2", q));
    expect(consentToken("c0s_1", q)).not.toBe(consentToken("c0s_1", { ...q, state: "t" }));
  });

  test("metadata points at this site", () => {
    expect(authServerMetadata("https://c0mpute.com").registration_endpoint).toBe("https://c0mpute.com/api/oauth/register");
    expect(protectedResourceMetadata("https://c0mpute.com").resource).toBe("https://c0mpute.com/api/mcp");
  });
});

describe("the inference scope", () => {
  test("is offered, normalized, and advertised with the revocation endpoint", async () => {
    const { parseScope } = await import("./oauth");
    expect(parseScope("inference")).toBe("inference");
    expect(parseScope("inference mcp")).toBe("mcp inference");
    expect(parseScope("inference admin")).toBeNull();
    const m = authServerMetadata("https://c0mpute.com");
    expect(m.scopes_supported).toContain("inference");
    expect(m.revocation_endpoint).toBe("https://c0mpute.com/api/oauth/revoke");
  });
});

describe("the profile scope", () => {
  test("is offered, advertised, and never shows the balance on its own", async () => {
    const { parseScope, meShowsBalance } = await import("./oauth");
    expect(parseScope("profile")).toBe("profile");
    expect(parseScope("profile inference")).toBe("inference profile");
    expect(parseScope("openid")).toBeNull();
    expect(authServerMetadata("https://c0mpute.com").scopes_supported).toContain("profile");
    expect(meShowsBalance({ token_kind: "oauth", token_scope: "profile" })).toBe(false);
    expect(meShowsBalance({ token_kind: "oauth", token_scope: "profile inference" })).toBe(true);
    expect(meShowsBalance({ token_kind: "oauth", token_scope: "db" })).toBe(true);
    expect(meShowsBalance({ token_kind: "session", token_scope: null })).toBe(true);
  });

  test("GET /api/v1/me shows a profile-only key who it is and nothing else", async () => {
    const { profileOnlyMe } = await import("./oauth");
    const me = profileOnlyMe({ id: "u_1", did: "did:x", name: "Ann", token_kind: "oauth", coinpay_sub: "cp", adult_verified_at: "2026-01-01" } as never);
    expect(me).toEqual({ id: "u_1", did: "did:x", name: "Ann", auth: "oauth", balance: null });
  });

  test("a profile key is a user only where profile is accepted", async () => {
    const { scopedUser } = await import("./server");
    const key = { token_kind: "oauth", token_scope: "profile" };
    expect(scopedUser(key, { scope: "profile" })).toBe(key);
    expect(scopedUser(key, { scope: "inference" })).toBeNull();
    expect(scopedUser(key, { scope: "db" })).toBeNull();
    expect(scopedUser(key, { oauth: true })).toBeNull();
  });
});

describe("a profile key reaches nothing but GET /api/v1/me", () => {
  // Scopes are enforced in one place (currentUser -> scopedUser): an OAuth key is signed out
  // everywhere a route does not name its scope. This pins that shape, so a new route that
  // accepts "profile", or reads keys around currentUser, fails here first.
  const { readdirSync, readFileSync, statSync } = require("node:fs") as typeof import("node:fs");
  const { join, relative } = require("node:path") as typeof import("node:path");
  const root = join(import.meta.dir, "..", "..");
  const files: string[] = [];
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(ts|tsx)$/.test(n) && !/\.test\.tsx?$/.test(n)) files.push(p);
    }
  };
  walk(root);
  const src = (f: string) => readFileSync(f, "utf8");
  const rel = (f: string) => relative(root, f);

  test("only the who-am-I route accepts the profile scope", () => {
    const accepting = files.filter((f) => /scope:\s*["']profile["']/.test(src(f))).map(rel);
    expect(accepting).toEqual(["app/api/v1/me/route.ts"]);
    const me = src(join(root, "app/api/v1/me/route.ts"));
    expect(me).toMatch(/export async function GET|export const GET/);
    expect(me).not.toMatch(/export (async function|const) (POST|PUT|PATCH|DELETE)\b/);
  });

  test("keys are looked up only through currentUser, and raw scope checks name their own scope", () => {
    expect(files.filter((f) => /\.userForToken\(/.test(src(f))).map(rel)).toEqual(["lib/chat/server.ts"]);
    for (const f of files.filter((f) => /tokenScopes\(/.test(src(f)) && rel(f) !== "lib/chat/server.ts")) {
      // Any route reading scopes itself must require a specific non-profile scope.
      expect(src(f)).toMatch(/tokenScopes\([^)]*\)\.includes\(["'](?!profile)[a-z:]+["']\)/);
    }
  });
});
