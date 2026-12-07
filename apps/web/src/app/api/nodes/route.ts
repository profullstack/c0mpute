import { NextResponse } from "next/server";
import { getNodesPayload, withBans } from "@/lib/nodes";
import { bannedBoardIds } from "@/lib/network/server";

export async function GET() {
  const [raw, banned] = await Promise.all([getNodesPayload(), bannedBoardIds()]);
  const payload = withBans(raw, banned);
  return NextResponse.json(payload, {
    headers: {
      "cache-control": "public, max-age=30",
      "access-control-allow-origin": "*",
    },
  });
}
