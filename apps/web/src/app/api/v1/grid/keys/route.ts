import { json } from "@/lib/chat/server";
import { gridCaller, gridError, gridService } from "@/lib/grid/server";

export const dynamic = "force-dynamic";

/**
 * Grid gateway keys (DIP 0054).
 *   GET  -> { keys: [{ id, label, policy, spent_usd, remaining_usd, resets_at }] }
 *   POST { label?, monthly_cap_usd?, allowed_models?, org_id?, fallback? } -> 201 { key (shown once), id, policy }
 */
export async function GET(req: Request) {
  const c = await gridCaller(req);
  if (c instanceof Response) return c;
  try {
    return json({ keys: await gridService().keys(c.id) });
  } catch (e) {
    return gridError(e);
  }
}

export async function POST(req: Request) {
  const c = await gridCaller(req, { write: true });
  if (c instanceof Response) return c;
  try {
    return json(await gridService().createKey(c.id, await req.json().catch(() => ({}))), 201);
  } catch (e) {
    return gridError(e);
  }
}
