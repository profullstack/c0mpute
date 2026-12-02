import { currentUser, json } from "@/lib/chat/server";
import { doofboxErrorResponse, doofboxService } from "@/lib/doofbox/server";
import { isGalleryAdmin } from "@/lib/gallery/server";

export const dynamic = "force-dynamic";

/** GET /api/v1/doofbox/admin?status=paid: every Doofbox order (admins only), newest first. */
export async function GET(req: Request) {
  const user = await currentUser(req);
  if (!(await isGalleryAdmin(user))) return json({ error: { message: "admins only", code: 403 } }, user ? 403 : 401);
  try {
    const status = new URL(req.url).searchParams.get("status") ?? undefined;
    return json({ data: await doofboxService().adminList(status) }, 200, { "cache-control": "no-store" });
  } catch (e) {
    return doofboxErrorResponse(e);
  }
}
