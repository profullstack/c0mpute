import { json } from "@/lib/chat/server";
import { dbmlService } from "@/lib/dbml/server";
import { priceCard } from "@/lib/dbml/service";

export const dynamic = "force-dynamic";

/** GET /api/v1/dbml/price: what one dbml call costs and how many nodes serve them (public, DIP 0046). */
export async function GET() {
  const s = dbmlService().status();
  return json({ ...priceCard(), nodes_online: s.nodes_online, runtimes: s.runtimes }, 200, { "cache-control": "public, max-age=30", "access-control-allow-origin": "*" });
}
