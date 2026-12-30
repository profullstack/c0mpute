import { describe, expect, test } from "bun:test";
import { MCP_PATH, MCP_PATH_HEADER, isMcpClient, mcpPathOf } from "./mcp-path";
import { protectedResourceMetadata } from "./oauth";

const req = (path: string, init: RequestInit = {}) => new Request(`https://c0mpute.com${path}`, init);

describe("/mcp", () => {
  test("an MCP client gets the server, a browser gets the page", () => {
    expect(isMcpClient(req("/mcp", { method: "POST" }))).toBe(true);
    expect(isMcpClient(req("/mcp", { method: "OPTIONS" }))).toBe(true);
    expect(isMcpClient(req("/mcp", { headers: { accept: "text/event-stream" } }))).toBe(true);
    expect(isMcpClient(req("/mcp", { headers: { accept: "text/html,*/*" } }))).toBe(false);
  });

  test("each address names itself as the resource", () => {
    expect(mcpPathOf(req("/api/mcp", { headers: { [MCP_PATH_HEADER]: MCP_PATH } }))).toBe("/mcp");
    expect(mcpPathOf(req("/mcp/tools"))).toBe("/mcp");
    expect(mcpPathOf(req("/api/mcp"))).toBe("/api/mcp");
    expect(mcpPathOf(req("/api/mcp/tools"))).toBe("/api/mcp");
    expect(protectedResourceMetadata("https://c0mpute.com").resource).toBe("https://c0mpute.com/mcp");
    expect(protectedResourceMetadata("https://c0mpute.com", "/api/mcp").resource).toBe("https://c0mpute.com/api/mcp");
  });
});
