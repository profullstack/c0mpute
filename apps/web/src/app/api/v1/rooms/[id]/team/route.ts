import { json } from "@/lib/chat/server";
import { roomCaller, roomError, roomService } from "@/lib/rooms/server";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/** POST: add everyone on the room's team who is not in the room yet. -> { added, room } */
export async function POST(req: Request, { params }: Ctx) {
  const u = await roomCaller(req, { write: true });
  if (u instanceof Response) return u;
  try {
    return json(await roomService().addTeam(u, (await params).id));
  } catch (e) {
    return roomError(e);
  }
}
