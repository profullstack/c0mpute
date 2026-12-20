import { json } from "@/lib/chat/server";
import { roomCaller, roomError, roomService } from "@/lib/rooms/server";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/**
 * One room: GET (members, AI participants, live call, pricing),
 * PATCH { name?, reply_mode?, agents? } and DELETE (the person who made it).
 */
export async function GET(req: Request, { params }: Ctx) {
  const u = await roomCaller(req);
  if (u instanceof Response) return u;
  try {
    const { id } = await params;
    return json(await roomService().get(u, id));
  } catch (e) {
    return roomError(e);
  }
}

export async function PATCH(req: Request, { params }: Ctx) {
  const u = await roomCaller(req, { write: true });
  if (u instanceof Response) return u;
  try {
    const { id } = await params;
    return json(await roomService().update(u, id, await req.json().catch(() => null)));
  } catch (e) {
    return roomError(e);
  }
}

export async function DELETE(req: Request, { params }: Ctx) {
  const u = await roomCaller(req, { write: true });
  if (u instanceof Response) return u;
  try {
    const { id } = await params;
    return json(await roomService().remove(u, id));
  } catch (e) {
    return roomError(e);
  }
}
