import { json } from "@/lib/chat/server";
import { roomCaller, roomError, roomService } from "@/lib/rooms/server";

export const dynamic = "force-dynamic";

/**
 * POST { email, role? } -> 201: invite someone to your own team by email. The team is
 * made on first use, named after you ("John's Org"). For another team use
 * POST /api/v1/grid/orgs/<id>/invites.
 */
export async function POST(req: Request) {
  const u = await roomCaller(req, { write: true, limit: true });
  if (u instanceof Response) return u;
  try {
    return json(await roomService().inviteToTeam(u, null, await req.json().catch(() => null)), 201);
  } catch (e) {
    return roomError(e);
  }
}
