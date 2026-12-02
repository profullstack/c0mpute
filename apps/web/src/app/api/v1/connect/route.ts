import { currentUser, json, unauthorized } from "@/lib/chat/server";
import { connectList } from "@/lib/workspace/server";

export const dynamic = "force-dynamic";

/**
 * GET /api/v1/connect: `/connect list`. Every node on the account (online or
 * last seen, version, and whether it takes workspace requests: devvm, Kata,
 * or why not), the hosted apps on them, and the account's hosting sites.
 * `text` is the same list as plain lines (chat, `c0mpute connect list`).
 */
export async function GET(req: Request) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  try {
    return json(await connectList(user.id));
  } catch (e) {
    console.error("connect list", e);
    return json({ error: { message: "could not read your nodes right now", code: 503 } }, 503);
  }
}
