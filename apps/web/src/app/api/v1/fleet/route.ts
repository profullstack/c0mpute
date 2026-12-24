import { apiPreflight, withApiCors } from "@/lib/chat/api-cors";
import { visibleNodes } from "@/lib/accounts/fleet";
import { fleetFor, fleetService } from "@/lib/accounts/server";
import { currentUser, json, unauthorized } from "@/lib/chat/server";

export const dynamic = "force-dynamic";

/**
 * GET /api/v1/fleet[?tag=rack-a][&archived=1]: every node on the account with status
 * (online, last seen), version, hardware, jobs and earnings (24h / 30d / all,
 * buyer-agreed before the fee), tags, verification and queued commands, plus
 * totals. Nodes offline for 48h (or never seen 48h after linking) are archived
 * and left out unless archived=1; totals.archived counts them. Same data as `c0mpute fleet ls --json` and the MCP tool fleet_list.
 */
async function get(req: Request) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  const q = new URL(req.url).searchParams;
  const tag = q.get("tag")?.toLowerCase() || null;
  const archived = ["1", "true", "yes"].includes(q.get("archived") ?? "");
  try {
    const f = await fleetFor(user.id);
    const shown = visibleNodes(f.nodes, archived);
    const nodes = tag ? shown.filter((n) => n.tags.includes(tag)) : shown;
    return json({ nodes, totals: f.totals, fleet_key: await fleetService().publicKey(), payouts_ready: !!user.coinpay_sub });
  } catch (e) {
    console.error("fleet", e);
    return json({ error: { message: "could not read your fleet right now", code: 503 } }, 503);
  }
}

export const GET = async (req: Request) => withApiCors(await get(req));

/** Browser preflight (lib/chat/api-cors.ts). */
export const OPTIONS = () => apiPreflight();
