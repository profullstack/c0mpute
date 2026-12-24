/**
 * Public stats start here: 2026-12-24 18:30 UTC, the first real market payment
 * (Infernet #306). Before it every auction job was agreed and never charged,
 * so job value, "agreed, not settled" and the money figures were not real
 * (Anthony, 2026-12-24: "start stats fresh from today"). Raw rows are kept;
 * only what is counted starts here. C0MPUTE_STATS_FROM (ISO time) moves it.
 *
 * Under `bun test` it is off (fixtures use fixed old timestamps) unless a test
 * sets C0MPUTE_STATS_FROM.
 */
export function statsFromMs(): number {
  const env = process.env.C0MPUTE_STATS_FROM;
  if (!env && process.env.NODE_ENV === "test") return 0;
  const t = Date.parse(env || "2026-12-24T18:30:00Z");
  return Number.isFinite(t) ? t : 0;
}

/** A window start no earlier than the stats start. */
export const statsSince = (sinceMs: number) => Math.max(sinceMs, statsFromMs());
