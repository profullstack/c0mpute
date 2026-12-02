import { describe, expect, test } from "bun:test";
import { authorizeUrl, b64url, codeFromRedirect, parseRpc, pkce, toolJson, toolText } from "./c0mpute.js";

describe("c0mpute extension helpers", () => {
  test("PKCE S256 challenge is the base64url sha256 of the verifier", async () => {
    const { verifier, challenge } = await pkce();
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43,128}$/);
    const want = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
    expect(challenge).toBe(want);
  });

  test("authorize URL carries the PKCE challenge, state and mcp scope", () => {
    const u = new URL(authorizeUrl({ clientId: "c1", redirectUri: "https://abc.chromiumapp.org/oauth", challenge: "ch", state: "st" }));
    expect(u.origin + u.pathname).toBe("https://c0mpute.com/oauth/authorize");
    expect(Object.fromEntries(u.searchParams)).toMatchObject({ response_type: "code", client_id: "c1", code_challenge: "ch", code_challenge_method: "S256", state: "st", scope: "mcp" });
  });

  test("CoinPay sign-in starts at CoinPay and returns to the same authorize request", () => {
    const u = new URL(authorizeUrl({ clientId: "c0c_abcdefghijklmnopqrstuv", redirectUri: "https://abcdefghijklmnopabcdefghijklmnop.chromiumapp.org/oauth", challenge: "x".repeat(43), state: "s".repeat(22), via: "coinpay" }));
    expect(u.origin + u.pathname).toBe("https://c0mpute.com/api/auth/coinpay/login");
    const next = u.searchParams.get("next");
    expect(next.startsWith("/oauth/authorize?")).toBe(true);
    // c0mpute keeps `next` only up to 512 characters (safeNext).
    expect(next.length).toBeLessThanOrEqual(512);
    expect(new URLSearchParams(next.split("?")[1]).get("code_challenge_method")).toBe("S256");
  });

  test("the redirect is checked for state and errors", () => {
    expect(codeFromRedirect("https://abc.chromiumapp.org/oauth?code=xyz&state=st", "st")).toBe("xyz");
    expect(() => codeFromRedirect("https://abc.chromiumapp.org/oauth?code=xyz&state=other", "st")).toThrow("state");
    expect(() => codeFromRedirect("https://abc.chromiumapp.org/oauth?error=access_denied&state=st", "st")).toThrow("access_denied");
  });

  test("MCP answers as JSON or one SSE event", () => {
    const rpc = { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: '{"a":1}' }] } };
    expect(parseRpc(JSON.stringify(rpc))).toEqual(rpc);
    expect(parseRpc(`event: message\ndata: ${JSON.stringify(rpc)}\n\n`)).toEqual(rpc);
    expect(toolJson(toolText(rpc))).toEqual({ a: 1 });
    expect(toolJson("plain words")).toEqual({ text: "plain words" });
  });

  test("tool and protocol errors throw", () => {
    expect(() => toolText({ result: { isError: true, content: [{ type: "text", text: "no such node" }] } })).toThrow("no such node");
    expect(() => toolText({ error: { code: -32001, message: "Sign in" } })).toThrow("Sign in");
  });
});
