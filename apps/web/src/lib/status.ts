import "server-only";
import { fetchFromAggregators } from "./aggregators";
import { parseInfernetJobs24h, withInfernetJobs, type InfernetJobsCompleted } from "./status-jobs";

export interface AuctionCanaryStats {
  auctions: number;
  with_bids: number;
  success_rate: number | null;
  bids_total: number;
  /** Probes run while at least one node advertised the workload. */
  with_capable?: number;
  with_capable_and_bids?: number;
  capable_success_rate?: number | null;
  last_at_ms: number | null;
  last_bids: number | null;
}

export interface StatusPayload {
  ok: boolean;
  generated_at: string;
  network: {
    workers_online: number;
    workers_with_role: Record<string, number>;
    workers_with_tag: Record<string, number>;
    jobs_in_flight: number;
    jobs_completed_24h: number;
    avg_job_latency_seconds: number | null;
    workload_types: Record<
      string,
      {
        jobs_in_flight: number;
        jobs_completed_24h: number;
        avg_latency_seconds: number | null;
      }
    >;
    /** `c0mpute bench` scores across online workers. Absent from older aggregators. */
    bench?: {
      workers_benchmarked: number;
      total_score: number;
      median_score: number | null;
      max_score: number | null;
    };
    /**
     * Canary auctions over the last hour, per workload: one tiny offer every
     * few minutes, bids counted, nothing accepted. Absent from older aggregators.
     */
    auction_canary?: Record<string, AuctionCanaryStats>;
  };
  source: "aggregator" | "stub";
}


/**
 * `revalidate` (seconds) is for statically regenerated pages such as the home
 * page: a `no-store` fetch there throws Next's dynamic-usage error, which the
 * catch below would swallow into the stub. Dynamic pages leave it unset.
 */
export async function getStatusPayload(
  opts: { revalidate?: number } = {},
): Promise<StatusPayload> {
  const [data, inf] = await Promise.all([
    fetchFromAggregators<Omit<StatusPayload, "source">>("/", opts),
    infernetJobs24h(),
  ]);
  if (data) return { ...data, network: withInfernetJobs(data.network, inf), source: "aggregator" };
  return buildStub();
}

let infCache: { at: number; value: InfernetJobsCompleted | null } | null = null;
/** Infernet's completed jobs in the last 24h (cached 60 s); null when unreadable. */
async function infernetJobs24h(): Promise<InfernetJobsCompleted | null> {
  if (infCache && Date.now() - infCache.at < 60_000) return infCache.value;
  let value: InfernetJobsCompleted | null = null;
  try {
    const base = (process.env.INFERNET_URL ?? "https://infernetprotocol.com").replace(/\/+$/, "");
    const r = await fetch(`${base}/api/v1/network/earnings`, { signal: AbortSignal.timeout(4_000), cache: "no-store" });
    value = r.ok ? parseInfernetJobs24h(await r.json()) : null;
  } catch {
    value = null;
  }
  infCache = { at: Date.now(), value };
  return value;
}

export function buildStub(): StatusPayload {
  return {
    ok: true,
    generated_at: new Date().toISOString(),
    network: {
      workers_online: 0,
      workers_with_role: {
        storage: 0,
        transcode: 0,
        gateway: 0,
        verifier: 0,
      },
      workers_with_tag: {
        "c0mpute:role:storage": 0,
        "c0mpute:role:transcode": 0,
        "c0mpute:role:gateway": 0,
        "c0mpute:role:verifier": 0,
        "c0mpute:gpu:nvidia": 0,
        "c0mpute:gpu:amd": 0,
        "c0mpute:gpu:apple": 0,
        "c0mpute:cpu": 0,
      },
      jobs_in_flight: 0,
      jobs_completed_24h: 0,
      avg_job_latency_seconds: null,
      workload_types: {
        "ffmpeg.transcode": {
          jobs_in_flight: 0,
          jobs_completed_24h: 0,
          avg_latency_seconds: null,
        },
        "infernet.inference": {
          jobs_in_flight: 0,
          jobs_completed_24h: 0,
          avg_latency_seconds: null,
        },
      },
    },
    source: "stub",
  };
}
