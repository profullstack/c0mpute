import { apiPreflight, withApiCors } from "@/lib/chat/api-cors";
import { currentUser, json, rateLimit, sameOrigin, unauthorized } from "@/lib/chat/server";
import { modelById } from "@/lib/sie/api";
import { modelStatus, startLoad } from "@/lib/sie/server";
import { sseEvent, type ModelStatus } from "@/lib/sie/status";
import { parseModelPath } from "@/lib/sie/path";

export const dynamic = "force-dynamic";
export const maxDuration = 900;

const err = (status: number, code: string, message: string, headers: Record<string, string> = {}) =>
  withApiCors(json({ error: { message, type: "c0mpute_error", code } }, status, headers));

/** Model metadata + live status for SIE models. */
function describe(id: string, s: ModelStatus | null) {
  const m = modelById(id)!;
  return { id, object: "model", kind: "sie", tasks: m.tasks, license: m.license, hf: `https://huggingface.co/${m.hf}`, ...(s ?? { status: "unknown" }) };
}

/**
 * GET /v1/models/{id}                 { id, tasks, license, status: cold|cached|loading|warm, warm_nodes, node, phase, bytes_done, bytes_total, percent, eta_s }
 * GET /v1/models/{id}/load/events     SSE of the same object every second until warm (event "done") or error
 */
export async function GET(req: Request, ctx: { params: Promise<{ id: string[] }> }) {
  const p = parseModelPath((await ctx.params).id);
  if (!p || !modelById(p.id)) return err(404, "not_found", "unknown model; see https://c0mpute.com/models");
  if (p.action === null) {
    const s = await modelStatus(p.id).catch(() => null);
    return withApiCors(json(describe(p.id, s)));
  }
  if (p.action !== "events") return err(405, "method_not_allowed", "POST /v1/models/{id}/load starts a load");
  const id = p.id;
  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const started = Date.now();
      let last = "";
      const send = (chunk: string) => controller.enqueue(enc.encode(chunk));
      try {
        while (!req.signal.aborted && Date.now() - started < 15 * 60_000) {
          const s = await modelStatus(id).catch(() => null);
          if (s) {
            const line = JSON.stringify(s);
            if (line !== last) send(sseEvent(s));
            else send(": keep-alive\n\n");
            last = line;
            if (s.status === "warm") {
              send(sseEvent(s, "done"));
              break;
            }
          } else send(": status unavailable\n\n");
          await new Promise((r) => setTimeout(r, 1000));
        }
        if (Date.now() - started >= 15 * 60_000) send(sseEvent({ id, status: "error", error: "the load did not finish in 15 minutes" }, "error"));
      } finally {
        controller.close();
      }
    },
  });
  return withApiCors(new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", "x-accel-buffering": "no" } }));
}

/**
 * POST /v1/models/{id}/load   { node?: "<public node name>" }
 *   200 { status: "warm", warm_nodes, ... }   already warm somewhere
 *   202 { status: "loading", events: "/v1/models/{id}/load/events", ... }
 * Free; signed-in accounts only, 10 loads an hour each.
 */
export async function POST(req: Request, ctx: { params: Promise<{ id: string[] }> }) {
  const p = parseModelPath((await ctx.params).id);
  if (!p || p.action !== "load" || !modelById(p.id)) return err(404, "not_found", "POST /v1/models/{id}/load with an SIE model id; see https://c0mpute.com/models");
  const user = await currentUser(req, { scope: "inference" });
  if (!user) return withApiCors(unauthorized());
  if (!sameOrigin(req)) return err(403, "forbidden", "cross-site request refused");
  const body = ((await req.json().catch(() => null)) ?? {}) as { node?: unknown };
  const node = typeof body.node === "string" && /^[a-z0-9_.-]{1,96}$/i.test(body.node) ? body.node.toLowerCase() : null;
  const s = await modelStatus(p.id).catch(() => null);
  const events = `/v1/models/${p.id}/load/events`;
  if (s?.status === "warm" && (!node || s.warm_on.includes(node))) return withApiCors(json({ ...describe(p.id, s), node_count: s.warm_nodes, events }));
  if (s?.status === "loading" && !node) return withApiCors(json({ ...describe(p.id, s), events }, 202));
  const rl = rateLimit(`sie-load:${user.id}`, 10);
  if (!rl.ok) return err(429, "slow_down", "10 model loads an hour per account", { "retry-after": String(rl.retryAfter) });
  // A named node that does not exist answers fast: surface that.
  const started = startLoad(p.id, node);
  const quick = await Promise.race([started.then((a) => a), new Promise<null>((r) => setTimeout(() => r(null), 1500))]).catch(() => null);
  if (quick && quick.status === 404) return err(404, "unknown_node", String(quick.body.detail ?? "no such SIE node"));
  if (quick && quick.status >= 400 && quick.status !== 504) return err(503, "no_capacity", String(quick.body.detail ?? quick.body.error ?? "no SIE node could take the load"));
  const now = await modelStatus(p.id).catch(() => s);
  return withApiCors(json({ ...describe(p.id, now ?? null), status: now?.status === "warm" ? "warm" : "loading", events }, now?.status === "warm" ? 200 : 202));
}

export function OPTIONS() {
  return apiPreflight();
}
