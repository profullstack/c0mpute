import { currentUser, json, rateLimit, sameOrigin, unauthorized } from "@/lib/chat/server";
import { gpuErrorResponse, gpuService } from "@/lib/gpu-cloud/server";

export const dynamic = "force-dynamic";

/**
 * Rent-a-GPU on cloud providers (Vast.ai, Thunder Compute, Akash), by the hour from
 * the c0mpute balance. Nothing is charged until the box is up; then each hour
 * is charged as it starts. Stopping deletes the box (no refund of the hour).
 *
 *   GET  /api/v1/gpus/rentals                                        your GPU rentals
 *   POST /api/v1/gpus/rentals {offer_id, ssh_key, hours?, image?}    rent one
 *     offer_id from GET /api/v1/gpus/offers; hours 1-720 caps it (leave it
 *     out to renew hourly while your balance pays); image pytorch | cuda |
 *     cuda-devel | ollama. 201 {rental} status "creating"; poll GET
 *     /api/v1/gpus/rentals/<id> until "running" for `connect` (ssh command).
 *     402 no_account | insufficient_balance (top_up_url), 409 offer_gone |
 *     no_capacity | provider_refused | provider_unavailable, 429 too_many.
 *
 * A browser session or a full API key (`c0mpute login`); OAuth app keys are refused.
 */
export async function GET(req: Request) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  try {
    return json({ data: await gpuService().list({ id: user.id, coinpay_sub: user.coinpay_sub ?? null }) }, 200, { "cache-control": "no-store" });
  } catch (e) {
    return gpuErrorResponse(e);
  }
}

export async function POST(req: Request) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  if (user.token_kind === "session" && !sameOrigin(req)) return json({ error: { message: "cross-site request refused", code: 403 } }, 403);
  if (!rateLimit(`gpu-create:${user.id}`, 10).ok) return json({ error: { message: "too many GPU rentals this hour", code: "slow_down" } }, 429);
  try {
    const rental = await gpuService().create({ id: user.id, coinpay_sub: user.coinpay_sub ?? null }, await req.json().catch(() => null));
    return json({ rental }, 201);
  } catch (e) {
    return gpuErrorResponse(e);
  }
}
