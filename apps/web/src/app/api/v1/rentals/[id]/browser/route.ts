import { clientIp, currentUser, json, sameOrigin, unauthorized } from "@/lib/chat/server";
import { browserHelp, parseCommands } from "@/lib/rentals/agent";
import { runBrowserCommands } from "@/lib/rentals/mcp";
import { rentalErrorResponse, rentalsService } from "@/lib/rentals/server";
import { AgentError } from "@profullstack/tron-agent";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

/** GET: the commands POST takes. */
export async function GET() {
  return new Response(browserHelp(), { headers: { "content-type": "text/plain; charset=utf-8" } });
}

/**
 * POST /api/v1/rentals/<id>/browser {commands: ["goto example.com", "snapshot -i"]}:
 * drive a running browser session. Runs in order and stops at the first
 * failure; {ok, steps: [{command, ok, text, data | error, code}], image?}.
 */
export async function POST(req: Request, { params }: Ctx) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  if (user.token_kind === "session" && !sameOrigin(req)) return json({ error: { message: "cross-site request refused", code: 403 } }, 403);
  const raw = await req.text();
  if (raw.length > 500_000) return json({ error: { message: "that request is too large", code: 413 } }, 413);
  try {
    const { id } = await params;
    const body = JSON.parse(raw) as { commands?: unknown };
    const r = await runBrowserCommands(rentalsService(), { id: user.id, coinpay_sub: user.coinpay_sub ?? null, ip_bucket: clientIp(req) }, id, parseCommands(body?.commands));
    return json({ ok: r.steps.every((s) => s.ok), ...r });
  } catch (e) {
    if (e instanceof SyntaxError) return json({ error: { message: "the body must be JSON", code: 400 } }, 400);
    if (e instanceof AgentError) return json({ error: { message: e.message, code: e.code === "usage" ? 400 : 502 } }, e.code === "usage" ? 400 : 502);
    return rentalErrorResponse(e);
  }
}
