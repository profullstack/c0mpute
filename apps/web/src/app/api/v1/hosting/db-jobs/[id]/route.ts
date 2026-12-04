import { bad } from "@/lib/chat/push-http";
import { currentUser, json, unauthorized } from "@/lib/chat/server";
import { dbErrorResponse, dbService } from "@/lib/databases/server";

export const dynamic = "force-dynamic";

/**
 * POST /api/v1/hosting/db-jobs/<id> {node, rev, progress? | ok, app_id?, token?, ro_token?, error?}:
 * the cloud node's progress and result for a database job it claimed in its poll.
 */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  if (user.token_kind !== "key") return bad("only a linked node reports jobs (use its API key)", 403);
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body.node !== "string") return bad("JSON body with node required");
  try {
    return json(await dbService().report(user.id, body.node, (await params).id, body));
  } catch (e) {
    return dbErrorResponse(e);
  }
}
