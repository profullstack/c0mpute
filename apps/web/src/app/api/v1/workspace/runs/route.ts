import { currentUser, json, sameOrigin, unauthorized } from "@/lib/chat/server";
import { startRun, workspaceService } from "@/lib/workspace/server";

export const dynamic = "force-dynamic";

/**
 * POST /api/v1/workspace/runs {node, op, ...}: a file operation or a command
 * in your workspace on one of your nodes (verified with `c0mpute node link`).
 * It runs inside a VM on that node (devvm, or a Kata container), never on its
 * host; a node without one refuses. Ops:
 *   exec {cmd, timeout_secs?} | ls {path?} | cat {path} | put {path, content | data_b64}
 *   rm {path} | mv {from, to} | mkdir {path}
 * Answers 202 {run}; follow it at GET /api/v1/workspace/runs/<id>?after=<seq>.
 * Owner only, signed fleet command, 2-minute pick-up, 1 MiB files and output,
 * audit-logged (GET /api/v1/workspace/audit).
 */
export async function POST(req: Request) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  if (!sameOrigin(req)) return json({ error: { message: "cross-site request refused", code: 403 } }, 403);
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  try {
    const r = await startRun(user.id, body, user.token_kind === "session" ? "web" : "api");
    return json(r.body, r.status);
  } catch (e) {
    console.error("workspace run", e);
    return json({ error: { message: "could not queue that right now", code: 503 } }, 503);
  }
}

/** GET /api/v1/workspace/runs[?limit=50]: your recent workspace requests. */
export async function GET(req: Request) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  const limit = Number(new URL(req.url).searchParams.get("limit")) || 50;
  return json({ runs: await workspaceService().runs(user.id, limit) });
}
