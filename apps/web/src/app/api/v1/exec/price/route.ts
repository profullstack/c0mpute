import { json } from "@/lib/chat/server";
import { execService } from "@/lib/exec/server";
import { priceCard } from "@/lib/exec/service";

export const dynamic = "force-dynamic";

/** GET /api/v1/exec/price: what one network command costs (public, DIP 0040). */
export async function GET() {
  return json({ ...priceCard(), hosts_online: execService().hostsOnline() }, 200, { "cache-control": "public, max-age=30" });
}
