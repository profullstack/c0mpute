import { json } from "@/lib/chat/server";
import { roomCaller, roomError, roomService } from "@/lib/rooms/server";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/** POST: join a room of a team you are on. */
export async function POST(req: Request, { params }: Ctx) {
  const u = await roomCaller(req, { write: true });
  if (u instanceof Response) return u;
  try {
    const { id } = await params;
    return json(await roomService().join(u, id));
  } catch (e) {
    return roomError(e);
  }
}
