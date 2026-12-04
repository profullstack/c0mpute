import { currentUser, json, unauthorized } from "@/lib/chat/server";
import { dbErrorResponse, dbService } from "@/lib/databases/server";

export const dynamic = "force-dynamic";

/**
 * GET /api/v1/databases/<name>/credentials: the SQL door and its two Bearer
 * tokens. `token` can do anything; `ro_token` only reads (POST /v1/sql runs
 * as the read-only role c0mpute_ro). Owner only.
 */
export async function GET(req: Request, { params }: { params: Promise<{ name: string }> }) {
  const user = await currentUser(req, { scope: "db" });
  if (!user) return unauthorized();
  try {
    return json({ credentials: await dbService().credentials(user.id, (await params).name) }, 200, { "cache-control": "no-store" });
  } catch (e) {
    return dbErrorResponse(e);
  }
}
