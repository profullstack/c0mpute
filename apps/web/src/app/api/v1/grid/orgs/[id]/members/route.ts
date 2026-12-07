import { json } from "@/lib/chat/server";
import { gridCaller, gridError, gridService } from "@/lib/grid/server";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/** Team members: GET, POST { user_id | did, role?: "member"|"admin" }, DELETE ?user_id= (remove, or leave with your own id). */
export async function GET(req: Request, { params }: Ctx) {
  const c = await gridCaller(req);
  if (c instanceof Response) return c;
  try {
    return json({ members: await gridService().members(c.id, (await params).id) });
  } catch (e) {
    return gridError(e);
  }
}

export async function POST(req: Request, { params }: Ctx) {
  const c = await gridCaller(req, { write: true });
  if (c instanceof Response) return c;
  try {
    return json(await gridService().addMember(c.id, (await params).id, await req.json().catch(() => null)), 201);
  } catch (e) {
    return gridError(e);
  }
}

export async function DELETE(req: Request, { params }: Ctx) {
  const c = await gridCaller(req, { write: true });
  if (c instanceof Response) return c;
  const target = new URL(req.url).searchParams.get("user_id") ?? c.id;
  try {
    const r = await gridService().removeMember(c.id, (await params).id, target);
    return json(r, r.ok ? 200 : 404);
  } catch (e) {
    return gridError(e);
  }
}
