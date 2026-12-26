import { json, rateLimit } from "@/lib/chat/server";
import { gpuErrorResponse, gpuService } from "@/lib/gpu-cloud/server";

export const dynamic = "force-dynamic";

/**
 * GET /api/v1/gpus/offers: cloud GPUs c0mpute can rent you now, priced per hour
 * from your c0mpute balance (no sign-in needed to look).
 *   ?gpu=RTX 4090 &num_gpus=1 &min_gpu_ram_gb=24 &disk_gb=40 &max_usd_per_hour=0.5 &provider=vast|thunder|akash &limit=20 &all=1
 * By default each provider gets a fair share of the rows (one big cheap marketplace cannot fill the list); all=1 is the plain price order.
 * 200 {offers: [{id, provider, provider_label, gpu_name, num_gpus, gpu_ram_gb, ..., price_usd_per_hour, rentable}], providers, images}
 * Rent one with POST /api/v1/gpus/rentals {offer_id, ssh_key, hours?, image?}.
 */
export async function GET(req: Request) {
  const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "anon";
  if (!rateLimit(`gpu-offers:${ip}`, 120).ok) return json({ error: { message: "too many requests this hour", code: "slow_down" } }, 429);
  try {
    const q = Object.fromEntries(new URL(req.url).searchParams.entries());
    const svc = gpuService();
    return json({ ...(await svc.offers(q)), images: svc.images() }, 200, { "cache-control": "no-store" });
  } catch (e) {
    return gpuErrorResponse(e);
  }
}
