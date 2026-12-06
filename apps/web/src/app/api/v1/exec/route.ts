import { currentUser, json, rateLimit, sameOrigin, unauthorized } from "@/lib/chat/server";
import { execErrorResponse, execService } from "@/lib/exec/server";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

/** How long a POST waits for the result before answering 202. */
const WAIT_MS = 50_000;

/**
 * Network exec (DIP 0040): run one shell command on a c0mpute node and get
 * its output back. $0.001 per execution plus $0.0001 per second, from the
 * c0mpute balance; nothing is charged if nothing ran.
 *
 *   GET  /api/v1/exec      your recent commands
 *   POST /api/v1/exec {cmd, image?, stdin?, env?, timeout_secs?, max_usd?, network?, wait?, max_wait_secs?}
 *     200 {id, status: "done", exit_code, stdout, stderr, cost_usd, ...}
 *     202 {id, status: "queued" | "running", queue_until}: poll GET /api/v1/exec/<id>
 *     402 {error: {code: "no_account" | "insufficient_balance", top_up_url}}
 *     503 {error: {code: "no_host"}}: only with max_wait_secs: 0
 *
 * A command waits in the queue for a free host for max_wait_secs (default
 * 600, at most 3600) instead of being refused when the hosts are busy.
 *
 * A browser session or a full API key (`c0mpute login`); OAuth app keys are
 * refused (spending needs the person, not an app).
 */
export async function GET(req: Request) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  try {
    return json({ data: await execService().list({ id: user.id, coinpay_sub: user.coinpay_sub ?? null }) }, 200, { "cache-control": "no-store" });
  } catch (e) {
    return execErrorResponse(e);
  }
}

export async function POST(req: Request) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  if (user.token_kind === "session" && !sameOrigin(req)) return json({ error: { message: "cross-site request refused", code: 403 } }, 403);
  if (!rateLimit(`exec:${user.id}`, 1200).ok) return json({ error: { message: "too many commands this hour", code: "slow_down" } }, 429);
  const buyer = { id: user.id, coinpay_sub: user.coinpay_sub ?? null };
  try {
    const body = await req.json().catch(() => null);
    const svc = execService();
    const job = await svc.create(buyer, body);
    const wait = !(body && typeof body === "object" && (body as Record<string, unknown>).wait === false);
    const v = wait ? await svc.wait(buyer, job.id, WAIT_MS) : await svc.get(buyer, job.id);
    return json(v, v.status === "queued" || v.status === "running" ? 202 : 200, { "cache-control": "no-store" });
  } catch (e) {
    return execErrorResponse(e);
  }
}
