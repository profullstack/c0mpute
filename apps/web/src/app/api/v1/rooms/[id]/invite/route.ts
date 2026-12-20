import { json } from "@/lib/chat/server";
import { roomCaller, roomError, roomService } from "@/lib/rooms/server";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/**
 * POST { email }: invite someone to the room. They are mailed a one-time link;
 * opening it signed in adds them to the room's team and to the room. Team
 * owners and admins only. Each team member adds 15% to what room usage costs.
 */
export async function POST(req: Request, { params }: Ctx) {
  const u = await roomCaller(req, { write: true, limit: true });
  if (u instanceof Response) return u;
  try {
    const { id } = await params;
    return json(await roomService().invite(u, id, await req.json().catch(() => null)), 201);
  } catch (e) {
    return roomError(e);
  }
}
