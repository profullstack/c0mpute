import { describe, expect, test } from "bun:test";
import { hasFullPluginGrant, withMcpOAuthMetadata } from "./full-mcp";

describe("full plugin authorization", () => {
  test("explicit OAuth mcp only; no implicit elevation of read-only or ordinary keys", () => {
    for (const user of [null, { token_kind: "oauth", token_scope: "account:read" }, { token_kind: "oauth", token_scope: "profile" }, { token_kind: "oauth" }, { token_kind: "oauth", token_scope: "mcp-other" }, { token_kind: "session", token_scope: "mcp" }, { token_kind: "api", token_scope: "mcp" }]) {
      expect(hasFullPluginGrant(user)).toBe(false);
    }
    expect(hasFullPluginGrant({ token_kind: "oauth", token_scope: "mcp" })).toBe(true);
    expect(hasFullPluginGrant({ token_kind: "oauth", token_scope: "mcp account:read" })).toBe(true);
  });
  test("the full registry passes through unchanged except OAuth metadata and conservative missing annotations", () => {
    const tools = [
      { name: "hosting_push", inputSchema: { type: "object" }, annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true } },
      { name: "hosting_push_status", inputSchema: { type: "object" }, annotations: { readOnlyHint: true, destructiveHint: false } },
      { name: "future_tool", inputSchema: { type: "object" }, _meta: { other: "preserve" } },
    ];
    const response = { jsonrpc: "2.0", id: 1, result: { tools, nextCursor: "preserve" } };
    const actual = withMcpOAuthMetadata(response) as typeof response;
    expect(actual.result.tools.map(t => t.name)).toEqual(tools.map(t => t.name));
    expect(actual.result.nextCursor).toBe("preserve");
    expect(actual.result.tools[0]).toMatchObject({ inputSchema: tools[0].inputSchema, annotations: { destructiveHint: false }, securitySchemes: [{ type: "oauth2", scopes: ["mcp"] }] });
    expect(actual.result.tools[1]).toMatchObject({ annotations: { readOnlyHint: true, destructiveHint: false } });
    expect(actual.result.tools[2]).toMatchObject({ annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }, _meta: { other: "preserve", securitySchemes: [{ type: "oauth2", scopes: ["mcp"] }] } });
    expect(tools[0]).not.toHaveProperty("securitySchemes");
    expect(withMcpOAuthMetadata(null)).toBeNull();
    expect(withMcpOAuthMetadata({ error: { code: -32601 } })).toEqual({ error: { code: -32601 } });
  });
});
