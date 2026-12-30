import { isAdminAccount } from "@/lib/accounts/alerts-runner";
import { currentUser, json, unauthorized } from "@/lib/chat/server";
import { gpuErrorResponse, gpuService } from "@/lib/gpu-cloud/server";

export const dynamic = "force-dynamic";

/** GET /api/v1/auto-earn/live: the GPU resale desk (our cost, our price, what is rented). It names provider costs, so admins only. */
export async function GET(req: Request) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  if (!(await isAdminAccount(user.id).catch(() => false))) return json({ gpu: null });
  try {
    return json({ gpu: await gpuService().desk(user.id) });
  } catch (e) {
    return gpuErrorResponse(e);
  }
}
