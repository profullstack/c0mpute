import { json } from "@/lib/chat/server";
import { roomCaller, roomError, roomService } from "@/lib/rooms/server";

export const dynamic = "force-dynamic";

/**
 * Group chat rooms: one conversation shared by a team and several AI models.
 *   GET  -> { rooms, joinable, orgs }
 *   POST { name?, org_id?, agents?: ["chatgpt","claude"], reply_mode?: "always"|"mention" } -> 201 room
 * A paid feature: opening a room needs a funded balance (402 with top_up_url).
 */
export async function GET(req: Request) {
  const u = await roomCaller(req);
  if (u instanceof Response) return u;
  try {
    return json(await roomService().list(u));
  } catch (e) {
    return roomError(e);
  }
}

export async function POST(req: Request) {
  const u = await roomCaller(req, { write: true });
  if (u instanceof Response) return u;
  try {
    return json(await roomService().create(u, await req.json().catch(() => null)), 201);
  } catch (e) {
    return roomError(e);
  }
}
