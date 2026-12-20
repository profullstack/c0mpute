import { json } from "@/lib/chat/server";
import { roomCaller, roomError, roomService } from "@/lib/rooms/server";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ token: string }> };

/**
 * An invite link.
 *   GET  -> { state, org_name, inviter_name, role }: what it is for. No sign-in
 *           needed, and never the address it was sent to.
 *   POST -> { org, role, room_id }: use it as the signed-in account. Works once.
 */
export async function GET(_req: Request, { params }: Ctx) {
  try {
    const p = await roomService().invitePreview((await params).token);
    if (!p) return json({ error: { message: "this invite link is not valid", type: "c0mpute_error", code: "not_found", status: 404 } }, 404);
    return json(p);
  } catch (e) {
    return roomError(e);
  }
}

export async function POST(req: Request, { params }: Ctx) {
  const u = await roomCaller(req, { write: true, limit: true });
  if (u instanceof Response) return u;
  try {
    return json(await roomService().accept(u, (await params).token));
  } catch (e) {
    return roomError(e);
  }
}
