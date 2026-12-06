import { currentUser, json, sameOrigin, unauthorized } from "@/lib/chat/server";
import { dbErrorResponse, dbService } from "@/lib/databases/server";

export const dynamic = "force-dynamic";

/**
 *   GET    /api/v1/databases/<name>   {database}: status, copies, holders, Postgres info, meter
 *   DELETE /api/v1/databases/<name>   202 {database}: deleted everywhere with its data (irreversible)
 */
export async function GET(req: Request, { params }: { params: Promise<{ name: string }> }) {
  const user = await currentUser(req, { scope: "db" });
  if (!user) return unauthorized();
  try {
    return json({ database: await dbService().get(user.id, (await params).name) }, 200, { "cache-control": "no-store" });
  } catch (e) {
    return dbErrorResponse(e);
  }
}

/**
 *   PATCH  /api/v1/databases/<name>   {autoscale?, max_memory_mb?, max_cpus?, memory_mb?, cpus?} -> {database}
 * autoscale and the two max say what the controller may do; a memory_mb or
 * cpus that differs from the current size resizes it now (one restart).
 */
export async function PATCH(req: Request, { params }: { params: Promise<{ name: string }> }) {
  const user = await currentUser(req, { scope: "db" });
  if (!user) return unauthorized();
  if (!sameOrigin(req)) return json({ error: { code: "forbidden", message: "cross-site request refused" } }, 403);
  try {
    return json({ database: await dbService().update(user.id, (await params).name, await req.json().catch(() => null)) }, 200, { "cache-control": "no-store" });
  } catch (e) {
    return dbErrorResponse(e);
  }
}

export async function DELETE(req: Request, { params }: { params: Promise<{ name: string }> }) {
  const user = await currentUser(req, { scope: "db" });
  if (!user) return unauthorized();
  if (!sameOrigin(req)) return json({ error: { code: "forbidden", message: "cross-site request refused" } }, 403);
  try {
    return json({ database: await dbService().destroy(user.id, (await params).name) }, 202);
  } catch (e) {
    return dbErrorResponse(e);
  }
}
