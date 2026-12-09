import { apiPreflight, withApiCors } from "@/lib/chat/api-cors";
import { currentUser, json, rateLimit, sameOrigin, unauthorized } from "@/lib/chat/server";
import { catalogModel, modelById } from "@/lib/models/api";
import { modelStatus, startLoad } from "@/lib/models/hosting";
import { parseModelPath } from "@/lib/models/path";
import { sseEvent, type ModelStatus } from "@/lib/models/status";

export const dynamic = "force-dynamic";
export const maxDuration = 900;

const err = (status: number, code: string, message: string, headers: Record<string, string> = {}) =>
  withApiCors(json({ error: { message, type: "c0mpute_error", code } }, status, headers));

/** Model metadata + live status for a hosted model. */
function describe(id: string, s: ModelStatus | null) {
  const m = modelById(id)!;
  return { id, object: "model", kind: "hosted", family: m.family, tasks: m.tasks, license: m.license, hf: `https://huggingface.co/${m.hf}`, ...(s ?? { status: "unknown" }) };
}

/** 404 for an unknown id; 422 with the reason for a catalog model not hosted yet. */
function notHosted(id: string): Response {
  const m = catalogModel(id);
  if (!m) return err(404, "not_found", "unknown model; see https://c0mpute.com/models");
  return err(422, "not_hosted", m.refused ? `${id} is not hosted: ${m.refused}` : `${id} is a ${m.family} model; c0mpute hosts that family in a later phase (coming soon)`);
}

/**
 * GET /v1/models/{id}                 { id, family, tasks, license, status: cold|cached|loading|warm|error, warm_nodes, node, phase, source, bytes_done, bytes_total, percent, eta_s, error? }
 * GET /v1/models/{id}/load/events     SSE of the same object every second until warm (event "done") or error (event "error")
 */
export async function GET(req: Request, ctx: { params: Promise<{ id: string[] }> }) {
  const p = parseModelPath((await ctx.params).id);
  if (!p) return err(404, "not_found", "unknown model; see https://c0mpute.com/models");
  if (!modelById(p.id)) return notHosted(p.id);
  if (p.action === null) {
    const s = await modelStatus(p.id).catch(() => null);
    return withApiCors(json(describe(p.id, s)));
  }
  if (p.action !== "events") return err(405, "method_not_allowed", "POST /v1/models/{id}/load starts an install");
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
            if (s.status === "error") {
              send(sseEvent(s, "error"));
              break;
            }
          } else send(": status unavailable\n\n");
          await new Promise((r) => setTimeout(r, 1000));
        }
        if (Date.now() - started >= 15 * 60_000) send(sseEvent({ id, status: "error", error: "the install did not finish in 15 minutes" }, "error"));
      } finally {
        controller.close();
      }
    },
  });
  return withApiCors(new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", "x-accel-buffering": "no" } }));
}

/**
 * POST /v1/models/{id}/load
 *   200 { status: "warm", warm_nodes, node, ... }            already warm somewhere
 *   202 { status: "loading", node, events: "/v1/models/{id}/load/events", ... }
 *   503 { error: { code: "no_capacity", message } }          no node fits it right now (said in plain words)
 * The network picks the node: one that has it warm or cached, else the one
 * with the most room that fits it. A second request while an install runs
 * follows the same install. Free; signed-in accounts only, 10 installs an hour each.
 */
export async function POST(req: Request, ctx: { params: Promise<{ id: string[] }> }) {
  const p = parseModelPath((await ctx.params).id);
  if (!p || p.action !== "load") return err(404, "not_found", "POST /v1/models/{id}/load with a model id; see https://c0mpute.com/models");
  if (!modelById(p.id)) return notHosted(p.id);
  const user = await currentUser(req, { scope: "inference" });
  if (!user) return withApiCors(unauthorized());
  if (!sameOrigin(req)) return err(403, "forbidden", "cross-site request refused");
  const s = await modelStatus(p.id).catch(() => null);
  const events = `/v1/models/${p.id}/load/events`;
  if (s?.status === "warm") return withApiCors(json({ ...describe(p.id, s), events }));
  // Already installing: follow it (no new install, no rate-limit hit).
  if (s?.status === "loading") return withApiCors(json({ ...describe(p.id, s), events }, 202));
  const rl = rateLimit(`model-load:${user.id}`, 10);
  if (!rl.ok) return err(429, "slow_down", "10 model installs an hour per account", { "retry-after": String(rl.retryAfter) });
  const started = await startLoad(p.id);
  if (started.status === "error") return err(started.code === 422 ? 422 : 503, "no_capacity", started.error);
  const now = await modelStatus(p.id).catch(() => s);
  const warm = started.status === "warm" || now?.status === "warm";
  return withApiCors(json({ ...describe(p.id, now ?? null), status: warm ? "warm" : "loading", events }, warm ? 200 : 202));
}

export function OPTIONS() {
  return apiPreflight();
}
