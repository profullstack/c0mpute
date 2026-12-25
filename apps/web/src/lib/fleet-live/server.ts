import "server-only";
import { MARKET_FEE_PCT } from "../market";
import { fleetFor } from "../accounts/server";
import { aggregatorUrls } from "../aggregators";
import { balanceFor, cloudSql } from "../chat/server";
import { cleanJob, type AggregatorJob } from "../earnings/store";
import { isHouseSubject, marketStore } from "../earnings/recorder";
import { settledElsewhere } from "../market/settle";
import { buildLive, createLiveJobs, LIVE_WINDOW_MS, SETTLE_STATE, splitCharged, webFetchRows, whoFor, type Live } from "./live";

const source = {
  async page(base: string, since: number) {
    const r = await fetch(`${base}/jobs?since=${since}&limit=2000`, { signal: AbortSignal.timeout(4_000), cache: "no-store" });
    if (!r.ok) return null;
    const b = (await r.json()) as { jobs?: unknown; next_since?: unknown; more?: unknown };
    const jobs = (Array.isArray(b.jobs) ? b.jobs : []).map(cleanJob).filter((j): j is AggregatorJob => j !== null);
    return { jobs, next: typeof b.next_since === "number" && Number.isFinite(b.next_since) ? b.next_since : since, more: b.more === true };
  },
};

let _jobs: ReturnType<typeof createLiveJobs> | null = null;
const liveJobs = () => (_jobs ??= createLiveJobs({ urls: aggregatorUrls, source }));

/** Earned money is asked of billing at most once a minute per account. */
const earned = new Map<string, { at: number; usd: number | null }>();
async function earnedFor(sub: string | null): Promise<number | null> {
  if (!sub) return null;
  const hit = earned.get(sub);
  if (hit && Date.now() - hit.at < 60_000) return hit.usd;
  const b = (await balanceFor(sub).catch(() => null)) as { earned_spendable_usd?: unknown } | null;
  const usd = b && b.earned_spendable_usd != null && Number.isFinite(Number(b.earned_spendable_usd)) ? Number(b.earned_spendable_usd) : null;
  earned.set(sub, { at: Date.now(), usd });
  return usd;
}

/** Which account each buyer node is linked to (null: nobody), kept 10 minutes; the full peer id must match. */
const owners = new Map<string, { at: number; user: string | null }>();
async function lookUpOwners(peers: string[]): Promise<void> {
  const now = Date.now();
  const todo = peers.filter((p) => (owners.get(p)?.at ?? 0) < now - 600_000).slice(0, 200);
  if (!todo.length) return;
  try {
    const rows = await cloudSql.all(`SELECT node, peer_id, user_id FROM fleet_node_meta WHERE node IN (${todo.map(() => "?").join(", ")})`, todo.map((p) => p.slice(-8)));
    const linked = new Map(rows.filter((r) => r.peer_id).map((r) => [String(r.peer_id), String(r.user_id)]));
    for (const p of todo) owners.set(p, { at: now, user: linked.get(p) ?? null });
  } catch {
    // No answer: these buyers stay "not looked up" and show as linked to nobody this time.
  }
}

export async function liveFor(user: { id: string; coinpay_sub: string | null }, since?: number): Promise<Live> {
  const [{ nodes }, { jobs, fresh }, earnedUsd] = await Promise.all([fleetFor(user.id), liveJobs().read(), earnedFor(user.coinpay_sub)]);
  const mine = new Set(nodes.map((n) => n.node));
  await lookUpOwners([...new Set(jobs.filter((j) => mine.has(j.node) && j.buyer).map((j) => j.buyer!))]);
  const ownerOf = (p: string) => owners.get(p)?.user;
  const now = Date.now();
  const paid = await marketStore()
    .chargedOn([...mine], now - 86_400_000, now - LIVE_WINDOW_MS)
    .then((rows) => splitCharged(rows, user, isHouseSubject))
    .catch(() => null);
  const afterFee = (usd: number | undefined) => (usd == null ? null : usd * (1 - MARKET_FEE_PCT / 100));
  const live = buildLive({ nodes, jobs, now, since, earnedUsd, realized1hUsd: afterFee(paid?.income_1h), realized24hUsd: afterFee(paid?.income_24h), ownPaid24hUsd: paid?.own_24h, fresh, userId: user.id, ownerOf });
  // How each job in the feed settled, and web fetch by buyer for the day. Both are extras: the page works without them.
  const market = marketStore();
  const [states, groups] = await Promise.all([
    market.states(live.feed.map((j) => j.job_id)).catch(() => null),
    market.byBuyer([...mine], "crawl.", Date.now() - 86_400_000).catch(() => null),
  ]);
  if (states) {
    for (const j of live.feed) {
      const s = states.get(j.job_id);
      j.paid = s ? { state: SETTLE_STATE[s.state] ?? "open", reason: s.reason } : { state: settledElsewhere(j.type) ? "elsewhere" : "none" };
    }
  }
  if (groups) {
    await lookUpOwners([...new Set(groups.map((g) => g.buyer_peer))]);
    const own = new Map(nodes.filter((n) => n.peer_id).map((n) => [n.peer_id!, { node: n.node, label: n.label }]));
    live.web_fetch = webFetchRows(groups, (peer) => whoFor({ job_id: "", node: "", type: "crawl.fetch", completed_at_ms: 0, seen_at_ms: 0, busy_s: 0, paid_usd: 0, buyer: peer }, own, ownerOf, user.id));
  }
  return live;
}
