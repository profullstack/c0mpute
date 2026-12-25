import { CAPTCHA_KEY_SCOPE } from "@/lib/tools/catalog";
import { currentUser, json, sameOrigin, store, unauthorized } from "@/lib/chat/server";

export const dynamic = "force-dynamic";

/** API keys for the CLI, MCP clients and OpenAI-compatible tools. */
export async function GET(req: Request) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  return json({ keys: await store().listKeys(user.id) });
}

export async function POST(req: Request) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  if (!sameOrigin(req)) return json({ error: "cross-site request refused" }, 403);
  const body = (await req.json().catch(() => ({}))) as { label?: string; tool?: unknown };
  // { tool: "captcha-buster" }: a key that can run that tool and nothing else, safe to put in an app.
  if (body.tool !== undefined) {
    if (body.tool !== "captcha-buster") return json({ error: 'tool must be "captcha-buster"' }, 400);
    const key = await store().createOAuthKey(user.id, typeof body.label === "string" && body.label ? body.label : "captcha-buster", CAPTCHA_KEY_SCOPE);
    return json({ key, tool: "captcha-buster", note: "Shown once. It runs captcha-buster.solve on this account's balance and linked solver keys, and nothing else." }, 201);
  }
  const key = await store().createKey(user.id, typeof body.label === "string" ? body.label : "api key");
  return json({ key, note: "Shown once. Use it as: Authorization: Bearer <key>" }, 201);
}

export async function DELETE(req: Request) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  if (!sameOrigin(req)) return json({ error: "cross-site request refused" }, 403);
  const id = new URL(req.url).searchParams.get("id") ?? "";
  const gone = await store().revokeKeyById(user.id, id);
  return json({ ok: gone }, gone ? 200 : 404);
}
