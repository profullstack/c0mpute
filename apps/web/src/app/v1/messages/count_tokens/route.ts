import { currentUser } from "@/lib/chat/server";
import { countTokens, messagesError } from "@/lib/chat/anthropic";

export const dynamic = "force-dynamic";

/** POST /v1/messages/count_tokens: an estimate (about 4 characters a token); free. */
export async function POST(req: Request) {
  const xKey = req.headers.get("x-api-key");
  const headers = new Headers(req.headers);
  if (xKey && !headers.get("authorization")) headers.set("authorization", `Bearer ${xKey}`);
  const user = await currentUser(new Request(req.url, { headers }), { scope: "inference" });
  if (!user) return messagesError(401, "a c0mpute API key is required (x-api-key or Authorization: Bearer c0k_...)");
  const body = await req.json().catch(() => undefined);
  if (body === undefined) return messagesError(400, "the request body is not valid JSON");
  return new Response(JSON.stringify({ input_tokens: countTokens(body) }), { headers: { "content-type": "application/json", "cache-control": "no-store" } });
}
