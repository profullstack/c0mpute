import { json } from "@/lib/chat/server";
import { roomCaller, roomError, roomService } from "@/lib/rooms/server";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/** POST { user_id? }: leave the room, or (the person who made it) remove someone. */
export async function POST(req: Request, { params }: Ctx) {
  const u = await roomCaller(req, { write: true });
  if (u instanceof Response) return u;
  try {
    const { id } = await params;
    return json(await roomService().leave(u, id, String(((await req.json().catch(() => null)) as { user_id?: unknown } | null)?.user_id ?? "") || undefined));
  } catch (e) {
    return roomError(e);
  }
}
