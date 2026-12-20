import { json } from "@/lib/chat/server";
import { roomCaller, roomError, roomService } from "@/lib/rooms/server";

export const dynamic = "force-dynamic";

/** GET -> { agents: [{ id, name, about, on_call }] }: the AI participants a room can have. */
export async function GET(req: Request) {
  const u = await roomCaller(req);
  if (u instanceof Response) return u;
  try {
    return json({ agents: roomService().catalog() });
  } catch (e) {
    return roomError(e);
  }
}
