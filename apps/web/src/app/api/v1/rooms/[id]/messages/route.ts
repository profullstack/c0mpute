import { json } from "@/lib/chat/server";
import { roomCaller, roomError, roomService } from "@/lib/rooms/server";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

const int = (v: string | null) => {
  const n = Number(v);
  return v != null && v !== "" && Number.isInteger(n) && n >= 0 ? n : undefined;
};

/**
 * The room's messages.
 *   GET ?after=<rev>  -> { messages, rev, call }: what changed since that rev
 *       (new messages and answers that filled in); with no `after`, the latest page.
 *   GET ?before=<seq> -> an older page.
 *   POST { content }  -> 201 { message, pending, notice }: say something. The AI
 *       participants it addresses (@claude, @chatgpt, @all, or everyone in
 *       "always" mode) answer; their answers start "pending" and fill in.
 *       Each paid answer is charged to you.
 */
export async function GET(req: Request, { params }: Ctx) {
  const u = await roomCaller(req);
  if (u instanceof Response) return u;
  try {
    const { id } = await params;
    const q = new URL(req.url).searchParams;
    return json(await roomService().messages(u, id, { after: int(q.get("after")), before: int(q.get("before")) }));
  } catch (e) {
    return roomError(e);
  }
}

export async function POST(req: Request, { params }: Ctx) {
  const u = await roomCaller(req, { write: true, limit: true });
  if (u instanceof Response) return u;
  try {
    const { id } = await params;
    return json(await roomService().post(u, id, await req.json().catch(() => null)), 201);
  } catch (e) {
    return roomError(e);
  }
}
