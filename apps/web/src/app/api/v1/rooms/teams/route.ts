import { json } from "@/lib/chat/server";
import { roomCaller, roomError, roomService } from "@/lib/rooms/server";

export const dynamic = "force-dynamic";

/**
 * Teams for group chat: who is on each and who has been invited.
 *   GET  -> { teams: [{ id, name, role, members, invited }] }
 *   POST { name } -> 201: a team you own. Invite into it with
 *        POST /api/v1/grid/orgs/<id>/invites { email }, open rooms on it with
 *        POST /api/v1/rooms { org_id }.
 */
export async function GET(req: Request) {
  const u = await roomCaller(req);
  if (u instanceof Response) return u;
  try {
    return json(await roomService().teams(u));
  } catch (e) {
    return roomError(e);
  }
}

export async function POST(req: Request) {
  const u = await roomCaller(req, { write: true });
  if (u instanceof Response) return u;
  try {
    return json(await roomService().createTeam(u, await req.json().catch(() => null)), 201);
  } catch (e) {
    return roomError(e);
  }
}
