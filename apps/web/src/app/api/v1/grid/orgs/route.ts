import { json } from "@/lib/chat/server";
import { gridCaller, gridError, gridService } from "@/lib/grid/server";

export const dynamic = "force-dynamic";

/**
 * Teams (DIP 0054): a team has its own monthly cap that every key attached
 * to it (PUT /api/v1/grid/keys/<id> { org_id }) counts against.
 *   GET  -> { orgs: [{ id, name, role, monthly_cap_usd }] }
 *   POST { name, monthly_cap_usd? } -> 201 org (you are its owner)
 */
export async function GET(req: Request) {
  const c = await gridCaller(req);
  if (c instanceof Response) return c;
  try {
    return json({ orgs: await gridService().orgs(c.id) });
  } catch (e) {
    return gridError(e);
  }
}

export async function POST(req: Request) {
  const c = await gridCaller(req, { write: true });
  if (c instanceof Response) return c;
  try {
    return json(await gridService().createOrg(c.id, await req.json().catch(() => null)), 201);
  } catch (e) {
    return gridError(e);
  }
}
