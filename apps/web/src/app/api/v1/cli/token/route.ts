import { apiPreflight, withApiCors } from "@/lib/chat/api-cors";
import { bearerToken, clientIp, currentUser, json, rateLimit, store, unauthorized } from "@/lib/chat/server";

export const dynamic = "force-dynamic";

/** `c0mpute chat login`, step 3: poll until the person approves, then receive an API key once. */
async function post(req: Request) {
  if (!rateLimit(`poll:${clientIp(req)}`, 1200).ok) return json({ error: "slow_down" }, 429);
  const body = (await req.json().catch(() => ({}))) as { device_code?: string };
  if (typeof body.device_code !== "string") return json({ error: "device_code is required" }, 400);
  const r = await store().pollDevice(body.device_code);
  if (r.status === "ok") return json({ key: r.key });
  if (r.status === "pending") return json({ error: "authorization_pending" }, 428);
  return json({ error: "expired_token" }, 410);
}

/** Sign out: revoke the key this request carries, and only that one. Never the browser's cookie session. */
async function del(req: Request) {
  const token = bearerToken(req);
  if (!token || !(await currentUser(req))) return unauthorized();
  await store().revokeToken(token);
  return json({ ok: true });
}

export const POST = async (req: Request) => withApiCors(await post(req));
export const DELETE = async (req: Request) => withApiCors(await del(req));

/** Browser preflight (lib/chat/api-cors.ts). */
export const OPTIONS = () => apiPreflight();
