import { currentUser, json, unauthorized } from "@/lib/chat/server";
import { workspaceService } from "@/lib/workspace/server";

export const dynamic = "force-dynamic";

/**
 * GET /api/v1/workspace/runs/<id>[?after=<seq>]: one request (status, exit
 * code, where it ran) and the output chunks after `after` ({seq, s: "o"|"e", d}).
 * Poll until run.status is done, failed or expired. Owner only.
 */
export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  const { id } = await ctx.params;
  const after = Number(new URL(req.url).searchParams.get("after")) || 0;
  const v = await workspaceService().view(user.id, id, after);
  return v ? json(v) : json({ error: { message: "no such run on your account", code: 404 } }, 404);
}
