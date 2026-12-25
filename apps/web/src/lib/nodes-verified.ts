// What nodes did with real jobs, from the jobs bridge (GET /v1/nodes/observed),
// for /nodes and /api/nodes. Read in the background: a page shows the last
// answer and never waits for this one.
import "server-only";
import { env } from "./chat/server";

const EVERY_MS = 30_000;
let last: { at: number; nodes: Record<string, unknown> | null } = { at: 0, nodes: null };
let running = false;

async function refresh() {
  const url = (env("C0MPUTE_MODELS_JOBS_URL") || env("C0MPUTE_JOBS_URL") || "http://c0mpute-jobs-web:8788").replace(/\/$/, "");
  const token = env("C0MPUTE_MODELS_JOBS_TOKEN") || env("C0MPUTE_JOBS_TOKEN");
  if (!token) return;
  const r = await fetch(`${url}/v1/nodes/observed`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(3000), cache: "no-store" });
  if (r.ok) last.nodes = ((await r.json()) as { nodes?: Record<string, unknown> }).nodes ?? null;
}

export function observedNodes(): Record<string, unknown> | null {
  if (!running && Date.now() - last.at > EVERY_MS) {
    running = true;
    last = { ...last, at: Date.now() };
    refresh()
      .catch(() => {}) // the last answer stays up
      .finally(() => {
        running = false;
      });
  }
  return last.nodes;
}
