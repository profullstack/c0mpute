import { json } from "@/lib/chat/server";
import { roomCaller, roomError, roomService } from "@/lib/rooms/server";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/**
 * The room's call, on group.call: the AI participants are dialled in as voices.
 *   POST { phones?: ["+1..."] } -> { code, dial_in, agents }: start it (or get the one running).
 *   DELETE -> end it. Charged to whoever started it, per started minute per AI participant.
 */
export async function POST(req: Request, { params }: Ctx) {
  const u = await roomCaller(req, { write: true, limit: true });
  if (u instanceof Response) return u;
  try {
    const { id } = await params;
    return json(await roomService().startCall(u, id, await req.json().catch(() => null)));
  } catch (e) {
    return roomError(e);
  }
}

export async function DELETE(req: Request, { params }: Ctx) {
  const u = await roomCaller(req, { write: true });
  if (u instanceof Response) return u;
  try {
    const { id } = await params;
    return json(await roomService().stopCall(u, id));
  } catch (e) {
    return roomError(e);
  }
}
