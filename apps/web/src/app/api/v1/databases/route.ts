import { overCreateLimit } from "@/lib/accounts/create-limit";
import { currentUser, json, sameOrigin, unauthorized } from "@/lib/chat/server";
import { dbErrorResponse, dbService } from "@/lib/databases/server";

export const dynamic = "force-dynamic";

/**
 * Your c0mpute databases (DIP 0047: Postgres 17 + pgvector + PostGIS, copies
 * on several nodes, metered by the apps meter).
 *
 *   GET  /api/v1/databases        {databases: [...]} with live copies/health
 *   POST /api/v1/databases        {name, memory_mb?: 256-2048, cpus?: 0.25-2, replicas?: 2-3}
 *     202 {database}: queued for the c0mpute cloud node; poll GET /api/v1/databases/<name>
 *
 * A browser session, a full API key, or an OAuth key with the "db" scope.
 */
export async function GET(req: Request) {
  const user = await currentUser(req, { scope: "db" });
  if (!user) return unauthorized();
  try {
    return json({ databases: await dbService().list(user.id) }, 200, { "cache-control": "no-store" });
  } catch (e) {
    return dbErrorResponse(e);
  }
}

export async function POST(req: Request) {
  const user = await currentUser(req, { scope: "db" });
  if (!user) return unauthorized();
  if (!sameOrigin(req)) return json({ error: { code: "forbidden", message: "cross-site request refused" } }, 403);
  if (await overCreateLimit("db-create", user.id, 10)) return json({ error: { code: "slow_down", message: "too many databases this hour" } }, 429);
  try {
    return json({ database: await dbService().create(user.id, await req.json().catch(() => null)) }, 202);
  } catch (e) {
    return dbErrorResponse(e);
  }
}
