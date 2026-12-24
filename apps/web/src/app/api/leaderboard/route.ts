import { NextResponse } from "next/server";
import { WINDOW_KEYS, type Window } from "@/lib/leaderboard/build";
import { leaderboardCsv } from "@/lib/leaderboard/csv";
import { getLeaderboard } from "@/lib/leaderboard/server";

export const dynamic = "force-dynamic";

const HEADERS = {
  "cache-control": "public, max-age=60, s-maxage=300",
  "access-control-allow-origin": "*",
};

/**
 * GET /api/leaderboard: the anonymous network leaderboard as JSON (the data
 * behind /leaderboard). Rebuilt at most every 5 minutes. Nobody is named:
 * public node ids and operator nicknames (as on /nodes) and "anon-xxxxxx"
 * handles only; boards with fewer than 3 people are withheld. See
 * lib/leaderboard/anon.ts for the rules.
 *
 * ?format=csv downloads every stat as one CSV; &w=24h|7d|30d|all keeps the
 * boards to one window (default: all four).
 */
export async function GET(req: Request) {
  const q = new URL(req.url).searchParams;
  const csv = q.get("format") === "csv";
  const w = q.get("w");
  if (csv && w !== null && !(WINDOW_KEYS as readonly string[]).includes(w)) {
    return NextResponse.json({ error: `w must be one of ${WINDOW_KEYS.join(", ")}` }, { status: 400 });
  }
  const payload = await getLeaderboard();
  if (!payload) {
    return NextResponse.json({ error: "leaderboard is rebuilding; try again in a minute" }, { status: 503, headers: { "retry-after": "60" } });
  }
  if (csv) {
    const name = `c0mpute-leaderboard-${w ?? "all-windows"}-${payload.generated_at.slice(0, 10)}.csv`;
    return new Response(leaderboardCsv(payload, w ? [w as Window] : WINDOW_KEYS), {
      headers: { ...HEADERS, "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${name}"` },
    });
  }
  return NextResponse.json(payload, { headers: HEADERS });
}
