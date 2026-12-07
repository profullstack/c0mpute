import { json } from "@/lib/chat/server";
import { gridCaller, gridError, gridService } from "@/lib/grid/server";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/** One team: GET (members + this month's usage), PATCH { name?, monthly_cap_usd? } (owner/admin), DELETE (owner). */
export async function GET(req: Request, { params }: Ctx) {
  const c = await gridCaller(req);
  if (c instanceof Response) return c;
  const id = (await params).id;
  try {
    const svc = gridService();
    const org = (await svc.orgs(c.id)).find((o) => o.id === id);
    if (!org) return json({ error: { message: "no such team", code: "not_found", status: 404 } }, 404);
    return json({ ...org, members: await svc.members(c.id, id), usage: await svc.usage(c.id, `org:${id}`) });
  } catch (e) {
    return gridError(e);
  }
}

export async function PATCH(req: Request, { params }: Ctx) {
  const c = await gridCaller(req, { write: true });
  if (c instanceof Response) return c;
  try {
    return json(await gridService().updateOrg(c.id, (await params).id, await req.json().catch(() => null)));
  } catch (e) {
    return gridError(e);
  }
}

export async function DELETE(req: Request, { params }: Ctx) {
  const c = await gridCaller(req, { write: true });
  if (c instanceof Response) return c;
  try {
    const r = await gridService().deleteOrg(c.id, (await params).id);
    return json(r, r.ok ? 200 : 404);
  } catch (e) {
    return gridError(e);
  }
}
