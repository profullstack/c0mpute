import { isVideoJobId } from "@/lib/chat/videos";
import { currentUser, infernet, json, ownsJob, sameOrigin, unauthorized } from "@/lib/chat/server";

export const dynamic = "force-dynamic";

/**
 * GET /api/v1/videos/<id>: 202 while queued or rendering, 200 { status: "done", video } when ready.
 * `error.retry: true` marks a transient answer (the network restarting): the job is not lost, poll again.
 */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  const { id } = await params;
  if (!isVideoJobId(id)) return json({ error: { message: "unknown video job", code: 404 } }, 404);
  // Only the account that started a job reads its result.
  if (!(await ownsJob(user.id, id))) return json({ error: { message: "unknown video job", code: 404 } }, 404);
  let upstream: Response;
  try {
    upstream = await infernet(`/api/chat/video/${id}`, { signal: AbortSignal.timeout(20_000) });
  } catch (e) {
    return json({ error: { message: `network unreachable: ${e instanceof Error ? e.message : e}`, code: 502, retry: true } }, 502);
  }
  const body = (await upstream.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body) return json({ error: { message: "the c0mpute network is restarting; try again in a minute", code: 503, retry: true } }, 503);
  const str = (v: unknown) => (typeof v === "string" ? v.slice(0, 200) : undefined);
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  if (upstream.status === 202) {
    return json(
      {
        id,
        status: "pending",
        seconds: num(body.seconds) ?? null,
        stage: str(body.stage),
        detail: str(body.detail),
        queue_position: num(body.queue_position),
        eta_s: num(body.eta_s),
        worker: str(body.worker ?? body.worker_peer_id),
        shots: num(body.shots),
        shots_done: num(body.shots_done),
        clip_seconds: num(body.clip_seconds),
        model: str(body.model),
        note: typeof body.note === "string" ? body.note.slice(0, 300) : undefined,
      },
      202,
    );
  }
  if (upstream.status === 200) {
    return json({
      id,
      status: "done",
      seconds: num(body.seconds) ?? null,
      bytes: num(body.bytes) ?? null,
      duration: num(body.duration) ?? null,
      shots: num(body.shots) ?? null,
      model: str(body.model) ?? null,
      adult: body.adult === true,
      video: `/api/v1/videos/${id}/video`,
    });
  }
  return json({ error: { message: str(body.error) ?? "video failed", code: upstream.status } }, upstream.status);
}

/**
 * DELETE /api/v1/videos/<id>: stop a clip that is queued or rendering. The
 * network drops it from its queue at once (it no longer waits up to 2 h in
 * front of later clips) and a worker already rendering it is told to stop.
 * Idempotent: 200 { status: "cancelled" }; 409 once it finished.
 */
export async function DELETE(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const user = await currentUser(req);
  if (!user) return unauthorized();
  if (!sameOrigin(req)) return json({ error: { message: "cross-site request refused", code: 403 } }, 403);
  const { id } = await params;
  if (!isVideoJobId(id)) return json({ error: { message: "unknown video job", code: 404 } }, 404);
  if (!(await ownsJob(user.id, id))) return json({ error: { message: "unknown video job", code: 404 } }, 404);
  let upstream: Response;
  try {
    upstream = await infernet(`/api/chat/video/${id}`, { method: "DELETE", signal: AbortSignal.timeout(20_000) });
  } catch (e) {
    return json({ error: { message: `network unreachable: ${e instanceof Error ? e.message : e}`, code: 502, retry: true } }, 502);
  }
  const body = (await upstream.json().catch(() => null)) as Record<string, unknown> | null;
  if (upstream.ok) return json({ id, status: "cancelled" });
  const msg = typeof body?.error === "string" ? body.error.slice(0, 200) : "could not cancel";
  const code = upstream.status === 404 || upstream.status === 409 ? upstream.status : 502;
  return json({ error: { message: msg, code } }, code);
}
