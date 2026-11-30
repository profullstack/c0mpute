import { describe, expect, test } from "bun:test";
import { parseInfernetJobs24h, withInfernetJobs } from "./status-jobs";

const net = (total: number, inference: number) => ({
  jobs_completed_24h: total,
  workload_types: {
    "infernet.inference": { jobs_in_flight: 1, jobs_completed_24h: inference, avg_latency_seconds: 2 },
    "tts.synthesize": { jobs_in_flight: 0, jobs_completed_24h: total - inference, avg_latency_seconds: null },
  },
});

describe("/status job counts from Infernet", () => {
  test("parses jobs_completed 24h and refuses junk", () => {
    expect(parseInfernetJobs24h({ jobs_completed: { "24h": { jobs: 765, free_tier_jobs: 35 } } })).toEqual({ jobs: 765, free_tier_jobs: 35 });
    expect(parseInfernetJobs24h({ jobs_completed: null })).toBeNull();
    expect(parseInfernetJobs24h({ jobs_completed: { "24h": { jobs: "x" } } })).toBeNull();
    expect(parseInfernetJobs24h(null)).toBeNull();
  });

  test("the bridge's inference lifts the count; other workloads are kept", () => {
    const out = withInfernetJobs(net(4, 1), { jobs: 765, free_tier_jobs: 35 });
    expect(out.workload_types["infernet.inference"].jobs_completed_24h).toBe(765);
    expect(out.workload_types["infernet.inference"].jobs_in_flight).toBe(1);
    expect(out.workload_types["tts.synthesize"].jobs_completed_24h).toBe(3);
    expect(out.jobs_completed_24h).toBe(768);
  });

  test("never lowers what the aggregators saw; null leaves it alone", () => {
    expect(withInfernetJobs(net(900, 800), { jobs: 10, free_tier_jobs: 0 }).jobs_completed_24h).toBe(900);
    expect(withInfernetJobs(net(5, 2), null).jobs_completed_24h).toBe(5);
  });
});
