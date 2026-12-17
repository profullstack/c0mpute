/** Only explicitly granted OAuth mcp tokens enter the full plugin dispatcher.
 * A read-only token, legacy scope-less OAuth token or ordinary API key keeps
 * the old plugin behavior. Full API keys still work on /api/mcp as before.
 */
export function hasFullPluginGrant(user: { token_kind: string; token_scope?: string | null } | null): boolean {
  return user?.token_kind === "oauth" && (user.token_scope ?? "").split(/\s+/).includes("mcp");
}

/** Add plugin OAuth metadata to the canonical tool registry without changing its handlers.
 * Tools without annotations are conservatively treated as potentially destructive.
 */
export function withMcpOAuthMetadata(response: object | null): object | null {
  if (!response) return response;
  const r = response as { result?: { tools?: Array<Record<string, unknown>> } };
  if (!Array.isArray(r.result?.tools)) return response;
  const securitySchemes = [{ type: "oauth2", scopes: ["mcp"] }];
  return { ...response, result: { ...r.result, tools: r.result.tools.map((t) => {
    const hints = (t.annotations ?? {}) as Record<string, unknown>;
    const readOnly = hints.readOnlyHint === true;
    return { ...t, annotations: { readOnlyHint: readOnly, destructiveHint: !readOnly, idempotentHint: readOnly, openWorldHint: true, ...hints },
      securitySchemes, _meta: { ...(t._meta as object | undefined), securitySchemes } };
  }) } };
}
