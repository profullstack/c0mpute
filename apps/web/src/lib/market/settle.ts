// Market settlement: paying nodes for the jobs buyers awarded them in the auction.
//
// A buyer accepts a bid at an agreed price; the node runs the job and gossips a
// receipt; a status aggregator credits the node and reports the job in its
// `GET /jobs` feed. The earnings recorder copies those jobs here. This module
// files each one that is ours to settle and charges the buyer's balance on
// Infernet, which credits the node (95%), the house (5%) and any referral
// commission out of the house fee: the same rail live relays are paid on
// (../live/settle.ts). One job settles once: its id is the idempotency key on
// both sides.
//
// What is NOT settled here, on purpose:
//   - a job with no proven buyer. The aggregator reports `buyer` only when the
//     accept was signed by the peer it names; anyone can gossip an accept
//     naming someone else, and that must never reach a balance.
//   - a job another system bills (`billed_elsewhere`: the accept carried an
//     external_ref). Chat and other bridged jobs are paid through Infernet.
//   - live relays (settled per stream) and anything typed `infernet.*`, except
//     adapter jobs (`infernet.text.train`, `infernet.text.infer`): those are plain
//     auction jobs between two peers that no other system bills, so they settle
//     here. A bridged one still carries `billed_elsewhere` and is skipped.
//   - a buyer buying from their own node: nothing to move.
//   - a house account buying from our own nodes: usage, not a sale. When somebody
//     else's node did the work the house pays for it like any buyer, up to
//     housePayCapUsd() a day (Anthony, 2026-12-25: outside operators had run
//     over 100,000 of our own jobs and earned nothing).
//
// No "server-only" import: the recorder loads this from instrumentation.ts.
import { statsSince } from "../earnings/stats-from";
import type { Row, Sql } from "../chat/store";
import { nodeKey, type AggregatorJob } from "../earnings/store";
import type { Charge, ChargeResult } from "../live/settle";

/** The most one job may charge. A forged or fat-fingered price stops here. */
export const MAX_JOB_USD = 25;
/** The most one buyer is charged in an hour, across all their jobs. */
export const MAX_BUYER_USD_PER_HOUR = 50;
/** An open job older than this is closed unpaid instead of retried forever. */
export const MAX_OPEN_MS = 7 * 86_400_000;

/**
 * Jobs settled per pass (every two minutes). 200 closed 144,000 a day while
 * 166,000 came in (2026-12-24), so the backlog only grew.
 */
export const PASS_JOBS = 1_000;

/** The most our own accounts pay outside nodes in 24 hours, together. C0MPUTE_HOUSE_NODE_PAY_USD_PER_DAY moves it; 0 stops it. */
export function housePayCapUsd(): number {
  const raw = (process.env.C0MPUTE_HOUSE_NODE_PAY_USD_PER_DAY ?? "").trim();
  const n = Number(raw);
  return raw !== "" && Number.isFinite(n) && n >= 0 ? n : 2;
}

/** Whether a node is ours: linked to a house account, or listed in C0MPUTE_HOUSE_NODES (peer ids). Throws when billing cannot say. */
export async function isHouseNode(peer: string, owner: Owner | null, isHouse: (coinpaySub: string) => Promise<boolean>): Promise<boolean> {
  if ((process.env.C0MPUTE_HOUSE_NODES ?? "").split(",").some((x) => x.trim() === peer)) return true;
  return !!owner?.coinpay_sub && (await isHouse(owner.coinpay_sub));
}

/** Closed states of a filed job. 0 is open (not yet settled). */
export const CHARGED = 1;
export const UNPAID = 2;
export const OWN_NODE = 3;

export const MARKET_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS market_usage (
     job_id      TEXT PRIMARY KEY,
     type        TEXT NOT NULL,
     node        TEXT NOT NULL,
     peer        TEXT NOT NULL,
     buyer_peer  TEXT NOT NULL,
     buyer_user  TEXT,
     cost_usd    REAL NOT NULL,
     state       INTEGER NOT NULL DEFAULT 0,
     reason      TEXT,
     at          INTEGER NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS market_usage_state ON market_usage (state, at)`,
  `CREATE INDEX IF NOT EXISTS market_usage_buyer ON market_usage (buyer_user, at)`,
  // Covers the join from node_jobs in the operator P&L.
  `CREATE INDEX IF NOT EXISTS idx_market_usage_report ON market_usage(job_id, state, reason, buyer_user, buyer_peer, cost_usd)`,
];

/** Adapter jobs (LoRA training and answers from an adapter): peer to peer, billed nowhere else. */
export const isAdapterJob = (type: string) => type.startsWith("infernet.text.");
/** Job types this module leaves to another settlement. `call.relay` (DIP 0053) is billed per account, never as a market job. */
export const settledElsewhere = (type: string) => type === "live.relay" || type === "call.relay" || (type.startsWith("infernet.") && !isAdapterJob(type));

export interface MarketUsage {
  job_id: string;
  type: string;
  node: string;
  peer: string;
  buyer_peer: string;
  cost_usd: number;
  at: number;
}

export function createMarketStore(sql: Sql) {
  let ready: Promise<void> | null = null;
  const init = () =>
    (ready ??= (async () => {
      for (const q of MARKET_SCHEMA) await sql.run(q, []);
    })());
  const usage = (r: Row): MarketUsage => ({
    job_id: String(r.job_id),
    type: String(r.type),
    node: String(r.node),
    peer: String(r.peer),
    buyer_peer: String(r.buyer_peer),
    cost_usd: Number(r.cost_usd),
    at: Number(r.at),
  });
  return {
    /** File one job. False when it was already filed: a job settles once. */
    async file(u: MarketUsage): Promise<boolean> {
      await init();
      const [seen] = await sql.all(`SELECT job_id FROM market_usage WHERE job_id = ?`, [u.job_id]);
      if (seen) return false;
      await sql.run(`INSERT INTO market_usage (job_id, type, node, peer, buyer_peer, cost_usd, state, at) VALUES (?, ?, ?, ?, ?, ?, 0, ?)`, [
        u.job_id,
        u.type,
        u.node,
        u.peer,
        u.buyer_peer,
        u.cost_usd,
        u.at,
      ]);
      return true;
    },
    /** A job a customer already paid for through one of our gateways: filed as charged to them, whatever a settlement pass made of it. */
    async recordPaid(u: MarketUsage, buyerUser: string): Promise<void> {
      await this.file(u);
      await sql.run(`UPDATE market_usage SET state = ?, reason = NULL, buyer_user = ?, cost_usd = ? WHERE job_id = ?`, [CHARGED, buyerUser, u.cost_usd, u.job_id]);
    },
    /** Filed and not yet settled, oldest first (a charge Infernet could not answer is retried). */
    async open(limit = 200): Promise<MarketUsage[]> {
      await init();
      return (await sql.all(`SELECT job_id, type, node, peer, buyer_peer, cost_usd, at FROM market_usage WHERE state = 0 ORDER BY at ASC LIMIT ?`, [limit])).map(usage);
    },
    /** Close a job with its outcome, and who the buyer turned out to be. */
    async close(jobId: string, state: 1 | 2 | 3, reason: string | null, buyerUser: string | null): Promise<void> {
      await init();
      await sql.run(`UPDATE market_usage SET state = ?, reason = ?, buyer_user = ? WHERE job_id = ? AND state = 0`, [state, reason, buyerUser, jobId]);
    },
    /** What a buyer was charged since `since` (the hourly cap reads this). */
    async spentSince(buyerUser: string, since: number): Promise<number> {
      await init();
      const [r] = await sql.all(`SELECT COALESCE(SUM(cost_usd), 0) AS usd FROM market_usage WHERE buyer_user = ? AND state = 1 AND at >= ?`, [buyerUser, since]);
      return Number(r?.usd ?? 0);
    },
    /** What each buyer account was charged per hour since `since`, with its CoinPay sub so the caller can tell our own accounts. */
    async chargedByHour(since = 0): Promise<{ hour: number; coinpay_sub: string | null; jobs: number; usd: number }[]> {
      await init();
      return (
        await sql.all(
          `SELECT m.hour AS hour, u.coinpay_sub AS coinpay_sub, m.jobs AS jobs, m.usd AS usd
             FROM (SELECT at / 3600000 AS hour, buyer_user, COUNT(*) AS jobs, SUM(cost_usd) AS usd
                     FROM market_usage WHERE state = ? AND at >= ? GROUP BY at / 3600000, buyer_user) m
             LEFT JOIN chat_users u ON u.id = m.buyer_user`,
          [CHARGED, statsSince(since)],
        )
      ).map((r) => ({ hour: Number(r.hour), coinpay_sub: r.coinpay_sub == null ? null : String(r.coinpay_sub), jobs: Number(r.jobs) || 0, usd: Number(r.usd) || 0 }));
    },
    /** Totals since `since`, for the public pages: what was paid, and what closed unpaid. */
    async totals(since = 0) {
      await init();
      const rows = await sql.all(`SELECT state, COUNT(*) AS n, COALESCE(SUM(cost_usd), 0) AS usd FROM market_usage WHERE at >= ? GROUP BY state`, [statsSince(since)]);
      const by = new Map(rows.map((r) => [Number(r.state), { n: Number(r.n), usd: Number(r.usd) }]));
      const of = (state: number) => by.get(state) ?? { n: 0, usd: 0 };
      // Our own traffic (a house account bought it) is free on purpose: counted apart, never as unsettled.
      const [h] = await sql.all(
        `SELECT COUNT(*) AS n, COALESCE(SUM(cost_usd), 0) AS usd FROM market_usage WHERE at >= ? AND state = ? AND reason LIKE 'a house account%'`,
        [statsSince(since), UNPAID],
      );
      const house = { n: Number(h?.n ?? 0), usd: Number(h?.usd ?? 0) };
      return {
        charged_jobs: of(CHARGED).n,
        charged_usd: of(CHARGED).usd,
        unpaid_jobs: of(UNPAID).n - house.n,
        unpaid_usd: of(UNPAID).usd - house.usd,
        house_jobs: house.n,
        house_usd: house.usd,
        own_jobs: of(OWN_NODE).n,
        own_usd: of(OWN_NODE).usd,
        open_jobs: of(0).n,
        open_usd: of(0).usd,
      };
    },
    /** How each of these jobs settled, by job id (absent: never filed). */
    async states(jobIds: string[]): Promise<Map<string, { state: number; reason: string | null; cost_usd: number }>> {
      await init();
      const out = new Map<string, { state: number; reason: string | null; cost_usd: number }>();
      for (let i = 0; i < jobIds.length; i += 200) {
        const ids = jobIds.slice(i, i + 200);
        for (const r of await sql.all(`SELECT job_id, state, reason, cost_usd FROM market_usage WHERE job_id IN (${ids.map(() => "?").join(", ")})`, ids)) {
          out.set(String(r.job_id), { state: Number(r.state), reason: r.reason == null ? null : String(r.reason), cost_usd: Number(r.cost_usd) });
        }
      }
      return out;
    },
    /** Jobs of `types` that these nodes ran since `since`, by buyer node and how they settled. */
    async byBuyer(nodes: string[], typePrefix: string, since: number): Promise<{ buyer_peer: string; state: number; reason: string | null; jobs: number; usd: number }[]> {
      await init();
      if (!nodes.length) return [];
      return (
        await sql.all(
          `SELECT buyer_peer, state, reason, COUNT(*) AS jobs, COALESCE(SUM(cost_usd), 0) AS usd FROM market_usage
            WHERE node IN (${nodes.map(() => "?").join(", ")}) AND type LIKE ? AND at >= ? GROUP BY buyer_peer, state, reason ORDER BY jobs DESC LIMIT 200`,
          [...nodes, `${typePrefix}%`, since],
        )
      ).map((r) => ({ buyer_peer: String(r.buyer_peer), state: Number(r.state), reason: r.reason == null ? null : String(r.reason), jobs: Number(r.jobs), usd: Number(r.usd) }));
    },
    async get(jobId: string): Promise<{ state: number; reason: string | null; buyer_user: string | null; cost_usd: number } | null> {
      await init();
      const [r] = await sql.all(`SELECT state, reason, buyer_user, cost_usd FROM market_usage WHERE job_id = ?`, [jobId]);
      return r ? { state: Number(r.state), reason: r.reason == null ? null : String(r.reason), buyer_user: r.buyer_user == null ? null : String(r.buyer_user), cost_usd: Number(r.cost_usd) } : null;
    },
  };
}
export type MarketStore = ReturnType<typeof createMarketStore>;

/** File the jobs in a page of credited jobs that are ours to settle. Returns how many were new. */
export async function fileMarketJobs(jobs: AggregatorJob[], store: MarketStore): Promise<number> {
  let filed = 0;
  for (const j of jobs) {
    if (!j.buyer || !j.peer || j.billed_elsewhere === true) continue;
    if (settledElsewhere(j.type) || !(j.paid_usd > 0)) continue;
    const cost = Math.min(j.paid_usd, MAX_JOB_USD);
    if (await store.file({ job_id: j.job_id, type: j.type, node: j.node, peer: j.peer, buyer_peer: j.buyer, cost_usd: cost, at: j.completed_at_ms })) filed++;
  }
  return filed;
}

/** The account a node is linked to (`c0mpute node link`, proven with its identity key), or null. */
export type Owner = { user_id: string; coinpay_sub: string | null };
export type OwnerOf = (peer: string) => Promise<Owner | null>;

/** Look a peer's linked account up straight from the tables (the accounts module is server-only). */
export function ownerLookup(sql: Sql): OwnerOf {
  return async (peer) => {
    const k = nodeKey(peer);
    if (!k) return null;
    try {
      const [link] = await sql.all(`SELECT user_id, peer_id FROM fleet_node_meta WHERE node = ?`, [k.node]);
      // The short board id can collide: only the full peer id proves the link.
      if (!link || String(link.peer_id) !== peer) return null;
      const [user] = await sql.all(`SELECT coinpay_sub FROM chat_users WHERE id = ?`, [String(link.user_id)]);
      return { user_id: String(link.user_id), coinpay_sub: user?.coinpay_sub ? String(user.coinpay_sub) : null };
    } catch {
      // A table that does not exist yet (no node was ever linked): nobody owns it.
      return null;
    }
  };
}

/**
 * Settle every open job. The buyer is the account the buyer's node is linked
 * to. A buyer with no linked account, no CoinPay account, no balance, or past
 * the hourly cap is not charged: the job closes unpaid with the reason. A job
 * Infernet could not be asked about stays open for the next pass, up to
 * MAX_OPEN_MS.
 */
export async function settleMarketPass(
  store: MarketStore,
  ownerOf: OwnerOf,
  charge: Charge,
  now = Date.now(),
  /** True for one of our own (house) CoinPay subjects: never charged here. */
  isHouse: (coinpaySub: string) => Promise<boolean> = async () => false,
): Promise<{ charged: number; unpaid: number; own: number; retry: number }> {
  const out = { charged: 0, unpaid: 0, own: 0, retry: 0 };
  // A few peers make most jobs: look each one up once a pass.
  const owners = new Map<string, Promise<Owner | null>>();
  const owner = (peer: string) => {
    let o = owners.get(peer);
    if (!o) owners.set(peer, (o = ownerOf(peer)));
    return o;
  };
  for (const u of await store.open(PASS_JOBS)) {
    const buyer = await owner(u.buyer_peer);
    if (!buyer) {
      await store.close(u.job_id, UNPAID, "the buyer's node is not linked to an account", null);
      out.unpaid++;
      continue;
    }
    const seller = await owner(u.peer);
    if (seller && seller.user_id === buyer.user_id) {
      await store.close(u.job_id, OWN_NODE, "the buyer's own node ran it", buyer.user_id);
      out.own++;
      continue;
    }
    if (!buyer.coinpay_sub) {
      await store.close(u.job_id, UNPAID, "the buyer has no CoinPay account to pay from", buyer.user_id);
      out.unpaid++;
      continue;
    }
    let house = false;
    let ours = false;
    try {
      house = await isHouse(buyer.coinpay_sub);
      ours = house && (await isHouseNode(u.peer, seller, isHouse));
    } catch {
      // Could not tell whether this is a house account: do not risk charging one. Try again
      // next pass, and give up unpaid after a week like any other job billing cannot answer for.
      if (now - u.at > MAX_OPEN_MS) {
        await store.close(u.job_id, UNPAID, "billing could not be reached for 7 days", buyer.user_id);
        out.unpaid++;
      } else {
        out.retry++;
      }
      continue;
    }
    if (house && ours) {
      await store.close(u.job_id, UNPAID, "a house account bought it: the house does not pay for capacity without a customer's payment", buyer.user_id);
      out.unpaid++;
      continue;
    }
    if (house && (await store.spentSince(buyer.user_id, now - 86_400_000)) + u.cost_usd > housePayCapUsd()) {
      await store.close(u.job_id, UNPAID, "over what the house pays outside nodes in a day", buyer.user_id);
      out.unpaid++;
      continue;
    }
    if ((await store.spentSince(buyer.user_id, now - 3_600_000)) + u.cost_usd > MAX_BUYER_USD_PER_HOUR) {
      await store.close(u.job_id, UNPAID, `over the buyer's hourly cap of $${MAX_BUYER_USD_PER_HOUR}`, buyer.user_id);
      out.unpaid++;
      continue;
    }
    let res: ChargeResult;
    try {
      res = await charge(buyer.coinpay_sub, {
        idem_key: `mkt:${u.job_id}`,
        kind: `market.${u.type}`,
        cost_usd: u.cost_usd,
        provider: `c0mpute:${u.peer}`,
        meta: { job: u.job_id, type: u.type, node: u.node, buyer_peer: u.buyer_peer },
      });
    } catch {
      if (now - u.at > MAX_OPEN_MS) {
        await store.close(u.job_id, UNPAID, "billing could not be reached for 7 days", buyer.user_id);
        out.unpaid++;
      } else {
        out.retry++;
      }
      continue;
    }
    if (res.charged) {
      await store.close(u.job_id, CHARGED, null, buyer.user_id);
      out.charged++;
    } else {
      await store.close(u.job_id, UNPAID, res.reason ?? "not charged", buyer.user_id);
      out.unpaid++;
    }
  }
  return out;
}
