// Server wiring for the Grid gateway (DIP 0054).
import { cloudSql, currentUser, json, sameOrigin, store, unauthorized } from "../chat/server";
import { createGridStore, GridError, type GridStore } from "./store";
import { keyIdOf, type GridDeps } from "./gateway";
import { createGridService, type GridService } from "./service";
import { toolProvidersFromEnv, type ToolFallbackDeps } from "./tool-fallback";
import { aiTextDeps } from "../ai/server";
import type { ChatRequest, Upstream } from "../chat/completions";
import type { Tooling } from "../chat/tools";
import { runTools, toolModels } from "../chat/tools-http";

const G = globalThis as typeof globalThis & { __c0GridStore?: GridStore; __c0GridService?: GridService };
export const gridStore = () => (G.__c0GridStore ??= createGridStore(cloudSql));
export const gridService = () =>
  (G.__c0GridService ??= createGridService({
    store: gridStore(),
    listKeys: (u) => store().listKeys(u),
    createKey: (u, label) => store().createKey(u, label),
    keyIdOf,
  }));

export const gridDeps = (): GridDeps => ({
  store: gridStore(),
  price: async (model) => {
    if (process.env.NODE_ENV === "test") return null;
    const { price } = await import("../marketer/server");
    return price(model);
  },
});

export function gridError(e: unknown): Response {
  if (e instanceof GridError) return json({ error: { message: e.message, code: e.code, status: e.status } }, e.status);
  console.error("grid:", e);
  return json({ error: { message: "internal error", code: "internal", status: 500 } }, 500);
}

/**
 * The caller for the grid admin API: a browser session or a full API key
 * (OAuth app keys are refused: they must not raise their own caps).
 */
export async function gridCaller(req: Request, opts: { write?: boolean } = {}): Promise<{ id: string } | Response> {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  if (user.token_kind === "oauth") return json({ error: { message: "app (OAuth) keys cannot manage spend policies", code: "forbidden", status: 403 } }, 403);
  if (opts.write && user.token_kind === "session" && !sameOrigin(req)) return json({ error: { message: "cross-site request refused", code: "forbidden", status: 403 } }, 403);
  return { id: user.id };
}

/** Is this key id (first 16 hex of its hash) one of this person's keys? */
export async function ownsKey(userId: string, keyId: string): Promise<boolean> {
  if (!/^[0-9a-f]{16}$/.test(keyId)) return false;
  return (await store().listKeys(userId)).some((k) => k.id === keyId);
}

/**
 * The tool-call paid fallback's deps for one request (lib/grid/tool-fallback.ts):
 * the c0mpute leg is the normal tool path on the person's own billing subject.
 */
export async function gridToolFallbackDeps(upstream: Upstream, req: ChatRequest, rawModel: unknown): Promise<ToolFallbackDeps> {
  const text = aiTextDeps();
  return {
    text,
    providers: toolProvidersFromEnv(process.env as Record<string, string | undefined>),
    budgetMs: text.ai.budgetMs === Infinity ? 40_000 : text.ai.budgetMs,
    paidTimeoutMs: Number(process.env.AI_PAID_TIMEOUT_MS) || 120_000,
    c0mpute: async (signal, budgetMs) => {
      const candidates = await toolModels(upstream, req, rawModel);
      return runTools(upstream, req, req.tooling as Tooling, candidates, signal, budgetMs);
    },
  };
}
