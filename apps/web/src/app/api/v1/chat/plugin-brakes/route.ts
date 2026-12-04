import { blockLimit, failLimit, gpuLoad, gpuSlots, gpuUtilization, pluginErr, queuePerGpu, spendPerDay } from "@/lib/chat/plugins";
import { json, pluginStore, rateLimit } from "@/lib/chat/server";

export const dynamic = "force-dynamic";

/**
 * GET /api/v1/chat/plugin-brakes?hours=24: how often each chat-plugin brake
 * acted in the window, the network's GPU load, and the limits in force.
 * Counts only, no account ids: the promotion brake (docs/chat-plugins-launch.md)
 * reads this to decide whether promotion may run.
 */
export async function GET(req: Request) {
  if (!rateLimit("plugin-brakes", 1200).ok) return json({ error: { message: "too many requests", code: 429 } }, 429);
  const h = Number(new URL(req.url).searchParams.get("hours"));
  const hours = Number.isFinite(h) && h >= 1 && h <= 24 * 30 ? Math.floor(h) : 24;
  const since = new Date(Date.now() - hours * 3_600_000).toISOString();
  try {
    const [counts, load] = await Promise.all([pluginStore().brakeCounts(since), gpuLoad().catch(() => null)]);
    return json({
      window_hours: hours,
      since,
      counts,
      gpu: load ? { jobs_in_flight: load.inFlight, gpu_nodes: load.gpus, slots_per_node: gpuSlots(), utilization: Math.round(gpuUtilization(load) * 1000) / 1000 } : null,
      limits: {
        blocked_calls_before_off: blockLimit(),
        failed_calls_before_off: failLimit(),
        spend_per_day_usd: spendPerDay(),
        queue_per_gpu: queuePerGpu(),
      },
    });
  } catch (e) {
    return pluginErr(e);
  }
}
