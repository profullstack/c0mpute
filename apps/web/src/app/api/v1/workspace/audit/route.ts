import { currentUser, json, unauthorized } from "@/lib/chat/server";
import { workspaceService } from "@/lib/workspace/server";

export const dynamic = "force-dynamic";

/**
 * GET /api/v1/workspace/audit[?node=<id>][&limit=100]: who ran what in your
 * workspaces and how it ended (exit code, bytes, where). Append-only; file
 * contents and command output are never kept here. Each node also keeps its
 * own log (`c0mpute workspace audit` on the node).
 */
export async function GET(req: Request) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  const q = new URL(req.url).searchParams;
  return json({ log: await workspaceService().audit(user.id, q.get("node"), Number(q.get("limit")) || 100) });
}
