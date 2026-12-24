import { apiPreflight, withApiCors } from "@/lib/chat/api-cors";
import { currentUser, json, rateLimit, unauthorized } from "@/lib/chat/server";
import { liveFor } from "@/lib/fleet-live/server";

export const dynamic = "force-dynamic";

/**
 * GET /api/v1/fleet/live[?since=<ms>]: the live view of your machines
 * (c0mpute.com/fleet): every job they finished in the last hour with who it
 * was for, what each machine is doing, job value per type and buyer, and the
 * money your machines earned. `since` limits `feed` to newer jobs. Job value
 * is the price agreed for a job, your own included: it is not money paid.
 */
async function get(req: Request) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  if (!rateLimit(`fleet-live:${user.id}`, 1800).ok) return json({ error: { message: "too many requests; try again in a minute", code: 429 } }, 429);
  const raw = Number(new URL(req.url).searchParams.get("since"));
  try {
    return json(await liveFor(user, Number.isFinite(raw) && raw > 0 ? raw : undefined));
  } catch (e) {
    console.error("fleet live", e);
    return json({ error: { message: "could not read your fleet right now", code: 503 } }, 503);
  }
}

export const GET = async (req: Request) => withApiCors(await get(req));

/** Browser preflight (lib/chat/api-cors.ts). */
export const OPTIONS = () => apiPreflight();
