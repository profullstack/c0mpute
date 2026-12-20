import { json } from "@/lib/chat/server";
import { roomCaller, roomError, roomService } from "@/lib/rooms/server";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/**
 * Team invites by email (owner or admin).
 *   GET -> { invites: [{ id, email, role, state }] }
 *   POST { email, role?: "member"|"admin" } -> 201: mails a one-time link; opening it signed in joins the team.
 *   DELETE ?invite=<id> -> withdraw a pending invite.
 */
export async function GET(req: Request, { params }: Ctx) {
  const u = await roomCaller(req);
  if (u instanceof Response) return u;
  try {
    const { id } = await params;
    return json(await roomService().teamInvites(u, id));
  } catch (e) {
    return roomError(e);
  }
}

export async function POST(req: Request, { params }: Ctx) {
  const u = await roomCaller(req, { write: true, limit: true });
  if (u instanceof Response) return u;
  try {
    const { id } = await params;
    return json(await roomService().inviteToTeam(u, id, await req.json().catch(() => null)), 201);
  } catch (e) {
    return roomError(e);
  }
}

export async function DELETE(req: Request, { params }: Ctx) {
  const u = await roomCaller(req, { write: true });
  if (u instanceof Response) return u;
  try {
    const { id } = await params;
    return json(await roomService().revokeInvite(u, id, new URL(req.url).searchParams.get("invite") ?? ""));
  } catch (e) {
    return roomError(e);
  }
}
