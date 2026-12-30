// Where the MCP server lives. No imports: proxy.ts runs this on every request.
export const MCP_PATH = "/mcp";
/** The address before 2026-12-30. It still answers, as its own resource, for connectors added there. */
export const LEGACY_MCP_PATH = "/api/mcp";
export type McpPath = typeof MCP_PATH | typeof LEGACY_MCP_PATH;

/** proxy.ts sets this on MCP requests to /mcp, which it hands to the /api/mcp route. */
export const MCP_PATH_HEADER = "x-c0mpute-mcp-path";

/** The address a request came in on: a client compares it with `resource`. */
export function mcpPathOf(req: Request): McpPath {
  if (req.headers.get(MCP_PATH_HEADER) === MCP_PATH) return MCP_PATH;
  return new URL(req.url).pathname.startsWith(LEGACY_MCP_PATH) ? LEGACY_MCP_PATH : MCP_PATH;
}

/**
 * /mcp is a page in a browser and the MCP server for a client. Each test is
 * something only a client sends; anything else gets the page.
 */
export function isMcpClient(req: Request): boolean {
  const h = (name: string) => req.headers.get(name) ?? "";
  return (
    (req.method !== "GET" && req.method !== "HEAD") ||
    h("mcp-protocol-version") !== "" ||
    h("accept").includes("text/event-stream")
  );
}
