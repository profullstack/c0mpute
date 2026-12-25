import { csvCell } from "@/lib/leaderboard/csv";
import { capacityStore, lastDay, liveBoard } from "@/lib/capacity/server";
import { COLUMNS } from "@/lib/capacity/store";
import { liveTotals } from "@/lib/nodes-core";

export const dynamic = "force-dynamic";

const cors = { "access-control-allow-origin": "*" };
const reply = (body: unknown, status = 200, cache = "public, max-age=5") => Response.json(body, { status, headers: { ...cors, "cache-control": cache } });

/**
 * GET /api/capacity: what every c0mpute node has free now. No key needed.
 *   (nothing)             the network's totals, every node, and the last day's totals
 *   ?log=1[&node=ID]      the public log, newest first (&hours=24, up to 8760)
 *   &format=csv           the log as a CSV download
 * Bytes and bytes per second; `load` 1 means every core has work; times are
 * Unix seconds. A node measures itself; `verified` comes from real jobs.
 */
export async function GET(req: Request) {
  const q = new URL(req.url).searchParams;
  const csv = q.get("format") === "csv";
  try {
    if (!csv && q.get("log") === null) {
      const [board, history] = await Promise.all([liveBoard(), lastDay().catch(() => [])]);
      const nodes = board.nodes
        .filter((n) => !n.banned)
        .map((n) => ({ id: n.id, name: n.name ?? null, class: n.class, cores: n.cores, ram_bytes: n.ram_bytes, version: n.version ?? null, last_seen_s: n.last_seen_s, live: n.live ?? null, storage: n.storage ?? null, verified: n.verified ?? null }));
      return reply({ generated_at: new Date().toISOString(), totals: { online: nodes.length, ...liveTotals(board.nodes.filter((n) => !n.banned)) }, nodes, history });
    }
    const node = q.get("node");
    if (node !== null && !/^[1-9A-HJ-NP-Za-km-z]{4,64}$/.test(node)) return reply({ error: "node must be a node id, as on /nodes" }, 400);
    const hours = q.get("hours") === null ? 24 : Number(q.get("hours"));
    if (!Number.isFinite(hours) || hours <= 0 || hours > 8760) return reply({ error: "hours must be a number from 0 to 8760" }, 400);
    const limit = 20_000;
    const rows = await capacityStore().rows(Math.floor(Date.now() / 1000 - hours * 3600), node && node.slice(-8), limit);
    if (!csv) return reply({ columns: COLUMNS, rows, truncated: rows.length === limit }, 200, "public, max-age=60");
    const text = [COLUMNS.join(","), ...rows.map((r) => COLUMNS.map((c) => csvCell(r[c])).join(","))].join("\n");
    return new Response(`${text}\n`, { headers: { ...cors, "cache-control": "public, max-age=60", "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="c0mpute-capacity-${new Date().toISOString().slice(0, 10)}.csv"` } });
  } catch (e) {
    console.error("capacity: read failed", e);
    return reply({ error: "the capacity log is not readable right now; try again shortly" }, 503, "no-store");
  }
}
