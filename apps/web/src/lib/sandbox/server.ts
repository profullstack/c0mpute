// Server wiring for agent sandboxes (DIP 0052): the site's SQLite Cloud
// database and the network exec service (each command is an exec job).

import { cloudSql, currentUser, json, sameOrigin, unauthorized } from "../chat/server";
import { execErrorResponse, execService } from "../exec/server";
import { createSandboxService, type SandboxService } from "./service";

const G = globalThis as typeof globalThis & { __c0SandboxService?: SandboxService };
export const sandboxService = () => (G.__c0SandboxService ??= createSandboxService({ sql: cloudSql, exec: execService() }));

/** Same errors as exec (SandboxError extends ExecError). */
export const sandboxErrorResponse = execErrorResponse;

/**
 * The caller as a buyer, or a Response to return. A browser session or a
 * full API key; OAuth app keys are refused (commands spend the person's
 * balance). Writes from a browser session must be same-origin.
 */
export async function sandboxCaller(req: Request, opts: { write?: boolean } = {}): Promise<{ id: string; coinpay_sub: string | null } | Response> {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  if (opts.write && user.token_kind === "session" && !sameOrigin(req)) return json({ error: { message: "cross-site request refused", code: 403 } }, 403);
  return { id: user.id, coinpay_sub: user.coinpay_sub ?? null };
}
