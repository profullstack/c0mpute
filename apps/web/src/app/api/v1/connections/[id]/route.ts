import { currentUser, json, sameOrigin, unauthorized } from "@/lib/chat/server";
import { apiError, errorResponse } from "@/lib/tools/api";
import { callerFor, toolStore } from "@/lib/tools/server";
import { publicConnection } from "@/lib/tools/store";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

export async function GET(req: Request, { params }: Ctx) {
  const user = await currentUser(req, { oauth: true });
  if (!user) return unauthorized();
  const { id } = await params;
  const c = await toolStore().get(callerFor(user).owner, id).catch(() => null);
  return c ? json(publicConnection(c)) : apiError(404, "not_found", `no connection ${id}`);
}

/** PATCH { label }: rename. */
export async function PATCH(req: Request, { params }: Ctx) {
  const user = await currentUser(req);
  if (!user || user.token_kind === "oauth") return unauthorized();
  if (!sameOrigin(req)) return apiError(403, "forbidden", "cross-site request refused");
  const { id } = await params;
  const b = (await req.json().catch(() => null)) as { label?: unknown } | null;
  if (typeof b?.label !== "string" || !b.label.trim()) return apiError(400, "bad_request", "label is required");
  try {
    const owner = callerFor(user).owner;
    if (!(await toolStore().rename(owner, id, b.label.trim().slice(0, 80)))) return apiError(404, "not_found", `no connection ${id}`);
    return json(publicConnection((await toolStore().get(owner, id))!));
  } catch (e) {
    return errorResponse(e);
  }
}

/** DELETE: revoke. The sealed credential is erased at once. */
export async function DELETE(req: Request, { params }: Ctx) {
  const user = await currentUser(req);
  if (!user || user.token_kind === "oauth") return unauthorized();
  if (!sameOrigin(req)) return apiError(403, "forbidden", "cross-site request refused");
  const { id } = await params;
  try {
    if (!(await toolStore().remove(callerFor(user).owner, id))) return apiError(404, "not_found", `no connection ${id}`);
    return json({ id, removed: true });
  } catch (e) {
    return errorResponse(e);
  }
}
