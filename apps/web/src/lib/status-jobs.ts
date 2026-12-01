// /status job counts: the aggregators only see jobs whose offer, accept and
// receipt crossed gossip, so inference that Infernet hands to c0mpute nodes
// through the jobs bridge never showed up there (1 job/24h on /status while
// Infernet completed ~765). Infernet's /api/v1/network/earnings now returns
// `jobs_completed` per window; the higher count of the two is the truth.

export interface InfernetJobsCompleted {
  jobs: number;
  free_tier_jobs: number;
}

const count = (v: unknown) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Math.floor(Number(v)) : null);

/** `jobs_completed["24h"]` out of Infernet's network earnings, or null. */
export function parseInfernetJobs24h(raw: unknown): InfernetJobsCompleted | null {
  if (!raw || typeof raw !== "object") return null;
  const w = (raw as { jobs_completed?: Record<string, unknown> | null }).jobs_completed?.["24h"];
  if (!w || typeof w !== "object") return null;
  const jobs = count((w as Record<string, unknown>).jobs);
  if (jobs === null) return null;
  return { jobs, free_tier_jobs: count((w as Record<string, unknown>).free_tier_jobs) ?? 0 };
}

interface NetworkCounts {
  jobs_completed_24h: number;
  workload_types: Record<string, { jobs_in_flight: number; jobs_completed_24h: number; avg_latency_seconds: number | null }>;
}

/** Lift the network and `infernet.inference` 24h counts to Infernet's when it saw more. */
export function withInfernetJobs<T extends NetworkCounts>(network: T, inf: InfernetJobsCompleted | null): T {
  if (!inf) return network;
  const wt = network.workload_types ?? {};
  const cur = wt["infernet.inference"] ?? { jobs_in_flight: 0, jobs_completed_24h: 0, avg_latency_seconds: null };
  const inference = Math.max(cur.jobs_completed_24h, inf.jobs);
  const others = network.jobs_completed_24h - cur.jobs_completed_24h;
  return {
    ...network,
    jobs_completed_24h: Math.max(network.jobs_completed_24h, Math.max(0, others) + inference),
    workload_types: { ...wt, "infernet.inference": { ...cur, jobs_completed_24h: inference } },
  };
}
