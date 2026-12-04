import { currentUser, json, sameOrigin, unauthorized } from "@/lib/chat/server";
import { expertsConfig } from "@/lib/experts/config";
import { expertsErrorResponse, expertsService } from "@/lib/experts/server";

export const dynamic = "force-dynamic";

/** GET /api/v1/experts/packs: the ask packs on sale and the free asks every account gets a day. Public. */
export async function GET() {
  const c = expertsConfig();
  return json({ free_asks_per_day: c.freeAsksPerDay, packs: c.packs, note: "Pack asks never expire and work on every expert. A pack ask is spent only after the day's free asks." });
}

/**
 * POST /api/v1/experts/packs   { pack: "50" | "150" | "500", email, next? }
 * Opens a CoinPay checkout for one ask pack and returns { url }. Any signed-in
 * account may buy (no CoinPay account needed): the asks are added to this
 * c0mpute account when CoinPay confirms the payment. The email is only where
 * CoinPay sends the receipt; `next` is the /experts page to come back to.
 */
export async function POST(req: Request) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  if (!sameOrigin(req)) return json({ error: { message: "cross-site request refused", code: 403 } }, 403);
  const raw = (await req.json().catch(() => null)) as { pack?: unknown; email?: unknown; next?: unknown } | null;
  const pack = typeof raw?.pack === "string" || typeof raw?.pack === "number" ? String(raw.pack).trim() : "";
  const email = typeof raw?.email === "string" ? raw.email.trim() : "";
  const next = typeof raw?.next === "string" ? raw.next : "/experts";
  try {
    return json(await expertsService().packCheckout(user, pack, email, next), 201);
  } catch (e) {
    return expertsErrorResponse(e);
  }
}
