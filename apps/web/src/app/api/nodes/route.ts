import { NextResponse } from "next/server";
import { getNodesPayload, withBans, withVerified } from "@/lib/nodes";
import { observedNodes } from "@/lib/nodes-verified";
import { bannedBoardIds } from "@/lib/network/server";

export async function GET() {
  const [raw, banned] = await Promise.all([getNodesPayload(), bannedBoardIds()]);
  const payload = withVerified(withBans(raw, banned), observedNodes());
  return NextResponse.json(payload, {
    headers: {
      "cache-control": "public, max-age=30",
      "access-control-allow-origin": "*",
    },
  });
}
