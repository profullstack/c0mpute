import { currentUser, json, rateLimit, sameOrigin, unauthorized } from "@/lib/chat/server";
import { isStoreLine, parseStoreCommand } from "@/lib/store/commands";
import { runStoreCommand } from "@/lib/store/service";
import { serviceCtx } from "@/lib/store/server";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * POST /api/v1/store/command {"line": "/plugin search research"}: the same
 * answer the chat gives for a `/plugin …` store command, as {text}. Used by
 * `c0mpute store …` / `c0mpute plugin marketplace …` in the CLI.
 */
export async function POST(req: Request) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  if (user.token_kind === "oauth") return json({ error: { message: "an app key cannot manage plugins", code: 403 } }, 403);
  if (!sameOrigin(req)) return json({ error: { message: "cross-site request refused", code: 403 } }, 403);
  if (!rateLimit(`store-cmd:${user.id}`, 120).ok) return json({ error: { message: "too many store commands this hour", code: 429 } }, 429);
  const body = (await req.json().catch(() => null)) as { line?: unknown } | null;
  let line = typeof body?.line === "string" ? body.line.trim() : "";
  if (line && !line.startsWith("/")) line = `/plugin ${line}`;
  const cmd = isStoreLine(line) ? parseStoreCommand(line) : null;
  if (!cmd) return json({ error: { message: "line: a /plugin store command (marketplace add|list|remove|update, install, uninstall, list, search, info, env)", code: 400 } }, 400);
  const text = await runStoreCommand(cmd, serviceCtx(user));
  return json({ text });
}
