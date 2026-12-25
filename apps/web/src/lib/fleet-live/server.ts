import "server-only";
import { createPnlStore } from "../earnings/pnl-store";
import { isHouseBuyer } from "../market/house-buyers";
import { fleetFor } from "../accounts/server";
import { aggregatorUrls } from "../aggregators";
import { balanceFor, cloudSql, env } from "../chat/server";
import { cleanJob, type AggregatorJob } from "../earnings/store";
import { isHouseSubject, marketStore } from "../earnings/recorder";
import { receiptStore, reportStore } from "../auto-earn/server";
import { buildTrading } from "./trading";
import { settledElsewhere } from "../market/settle";
import { buildLive, createLiveJobs, LIVE_WINDOW_MS, SETTLE_STATE, splitLedger, isHouseReason, webFetchRows, whoFor, otherJobs, type Live, type MoneyByNode, type OtherJobs, type Who } from "./live";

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

/** Outside-market money over 30 days, read at most once a minute per account. */
const marketMoneyCache = new Map<string, { at: number; value: { realized_usd: number; coming_usd: number } }>();
async function marketMoney(account: string, nowSeconds: number) {
  const hit = marketMoneyCache.get(account);
  if (hit && nowSeconds - hit.at < 60) return hit.value;
  const { totals } = await receiptStore().summary(account, { sinceUtc: nowSeconds - 30 * 86_400 });
  const value = { realized_usd: totals.realized.gross / 1e6, coming_usd: (totals.unpaid.gross + totals.estimated.gross) / 1e6 };
  if (marketMoneyCache.size > 500) marketMoneyCache.clear();
  marketMoneyCache.set(account, { at: nowSeconds, value });
  return value;
}

const pnl = createPnlStore(cloudSql);
/** The ledger split is a day of jobs: read at most every 30 seconds per account. */
const splits = new Map<string, { at: number; value: Promise<{ house: boolean; split: { h1: MoneyByNode; h24: MoneyByNode }; others: (whoOf: (peer: string | null, type: string) => Who) => OtherJobs[]; peers: string[] }> }>();
function moneyFor(user: { id: string; coinpay_sub: string | null }, nodes: string[], now: number) {
  const key = `${user.id}:${nodes.join()}`;
  const hit = splits.get(key);
  if (hit && now - hit.at < 30_000) return hit.value;
  const value = (async () => {
    const [house, h1, h24, types] = await Promise.all([
      user.coinpay_sub ? isHouseSubject(user.coinpay_sub) : false,
      pnl.ledgerGroups(nodes, now - LIVE_WINDOW_MS),
      pnl.ledgerGroups(nodes, now - 86_400_000),
      pnl.byTypeAndBuyer(nodes, now - 86_400_000, now - LIVE_WINDOW_MS),
    ]);
    const subs = new Set(`${env("C0MPUTE_ADMIN_SUBS")},${env("C0MPUTE_HOUSE_SUBS")}`.split(",").map((x) => x.trim()).filter(Boolean));
    const linked = await pnl.buyers([...h1, ...h24].flatMap((g) => g.buyer_peer ?? []), (sub) => subs.has(sub));
    const buyerOf = (peer: string) => (isHouseBuyer(peer) ? { user_id: linked.get(peer)?.user_id ?? null, house: true } : linked.get(peer));
    const viewer = { id: user.id, house };
    return { house, split: { h1: splitLedger(h1, viewer, buyerOf), h24: splitLedger(h24, viewer, buyerOf) }, others: (whoOf: (peer: string | null, type: string) => Who) => otherJobs(types, viewer, buyerOf, whoOf), peers: [...new Set(types.flatMap((g) => g.buyer_peer ?? []))] };
  })();
  if (splits.size > 500) splits.clear();
  splits.set(key, { at: now, value });
  value.catch(() => splits.delete(key));
  return value;
}

export async function liveFor(user: { id: string; coinpay_sub: string | null }, since?: number): Promise<Live> {
  const [{ nodes }, { jobs, fresh }, earnedUsd] = await Promise.all([fleetFor(user.id), liveJobs().read(), earnedFor(user.coinpay_sub)]);
  const mine = new Set(nodes.map((n) => n.node));
  await lookUpOwners([...new Set(jobs.filter((j) => mine.has(j.node) && j.buyer).map((j) => j.buyer!))]);
  const ownerOf = (p: string) => owners.get(p)?.user;
  const now = Date.now();
  const money = await moneyFor(user, nodes.filter((n) => n.verified).map((n) => n.node), now).catch(() => null);
  const live = buildLive({ nodes, jobs, now, since, earnedUsd, money: money?.split, fresh, userId: user.id, ownerOf });
  // How each job in the feed settled, and web fetch by buyer for the day. Both are extras: the page works without them.
  const market = marketStore();
  const [states, groups] = await Promise.all([
    market.states(live.feed.map((j) => j.job_id)).catch(() => null),
    market.byBuyer([...mine], "crawl.", Date.now() - 86_400_000).catch(() => null),
  ]);
  if (states) {
    for (const j of live.feed) {
      const s = states.get(j.job_id);
      // A job one of our own accounts or gateways bought is own use, not a missed payment.
      if (money?.house && (isHouseReason(s?.reason) || (j.who.kind === "yours" && s?.state !== 1))) j.paid = { state: "own", reason: s?.reason };
      else j.paid = s ? { state: SETTLE_STATE[s.state] ?? "open", reason: s.reason } : { state: settledElsewhere(j.type) ? "elsewhere" : "none" };
    }
  }
  await lookUpOwners([...new Set([...(groups ?? []).map((g) => g.buyer_peer), ...(money?.peers ?? [])])]);
  const own = new Map(nodes.filter((n) => n.peer_id).map((n) => [n.peer_id!, { node: n.node, label: n.label }]));
  const whoOf = (peer: string | null, type: string) => whoFor({ job_id: "", node: "", type, completed_at_ms: 0, seen_at_ms: 0, busy_s: 0, paid_usd: 0, buyer: peer ?? undefined }, own, ownerOf, user.id);
  if (groups) live.web_fetch = webFetchRows(groups, (peer) => whoOf(peer, "crawl.fetch"));
  if (money) live.others = money.others(whoOf);
  // Outside marketplaces: an extra too, so a failure here leaves the page standing.
  try {
    const seconds = Math.floor(Date.now() / 1000);
    const [reports, decisions, earned] = await Promise.all([reportStore().reports(user.id), reportStore().decisions(user.id, 300), marketMoney(user.id, seconds)]);
    live.trading = buildTrading({ reports, decisions, names: own, now: seconds, earned });
  } catch (e) {
    console.error("fleet live: trading", e);
  }
  return live;
}
