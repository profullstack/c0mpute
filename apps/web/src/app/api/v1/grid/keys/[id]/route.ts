import { json } from "@/lib/chat/server";
import { gridCaller, gridError, gridService } from "@/lib/grid/server";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/**
 * One key's spend policy (DIP 0054), enforced on /v1/chat/completions and /v1/messages.
 *   GET    -> { id, label, policy, spent_usd, remaining_usd, resets_at }
 *   PUT    { monthly_cap_usd?: number|null, allowed_models?: string[], org_id?: string|null, fallback?: "off"|"paid" } (merges)
 *   DELETE -> removes the policy (the key is unlimited again; it is not revoked)
 */
export async function GET(req: Request, { params }: Ctx) {
  const c = await gridCaller(req);
  if (c instanceof Response) return c;
  try {
    return json(await gridService().key(c.id, (await params).id));
  } catch (e) {
    return gridError(e);
  }
}

export async function PUT(req: Request, { params }: Ctx) {
  const c = await gridCaller(req, { write: true });
  if (c instanceof Response) return c;
  try {
    return json(await gridService().setPolicy(c.id, (await params).id, await req.json().catch(() => null)));
  } catch (e) {
    return gridError(e);
  }
}

export const PATCH = PUT;

export async function DELETE(req: Request, { params }: Ctx) {
  const c = await gridCaller(req, { write: true });
  if (c instanceof Response) return c;
  try {
    return json(await gridService().clearPolicy(c.id, (await params).id));
  } catch (e) {
    return gridError(e);
  }
}
