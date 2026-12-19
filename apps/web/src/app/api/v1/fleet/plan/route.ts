import { fleetPlan } from "@/lib/accounts/fleet-plan";
import { fleetFor } from "@/lib/accounts/server";
import { currentUser, json, sameOrigin, unauthorized } from "@/lib/chat/server";

export const dynamic = "force-dynamic";

// Read-only POST so a bulk selection fits in the body. No command or audit write.
export async function POST(req: Request) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  if (!sameOrigin(req)) return json({ error: { message: "cross-site request refused", code: 403 } }, 403);
  const body = await req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: { message: "expected a node selection", code: 400 } }, 400);
  try {
    const plan = fleetPlan((await fleetFor(user.id)).nodes, body);
    if ("error" in plan) return json({ error: { message: plan.error, code: 400 } }, 400);
    return json(plan);
  } catch (e) {
    console.error("fleet plan", e);
    return json({ error: { message: "could not read your fleet right now", code: 503 } }, 503);
  }
}
