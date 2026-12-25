// The reads behind the earnings page that are not already in ./store or
// ../market/settle: jobs grouped by buyer and settlement outcome, who a buyer
// is, and free allowances used. Plain SQL over the two-method `Sql`, so tests
// run it on bun:sqlite.

import { statsSince } from "./stats-from";
import type { Sql } from "../chat/store";
import { MARKET_SCHEMA, ownerLookup } from "../market/settle";
import type { BuyerIdentity, BuyerOutcome, LedgerGroup } from "./pnl";

/** Distinct buyers looked up per request. Past it a buyer stays unresolved, which never turns into revenue by itself. */
export const MAX_BUYER_LOOKUPS = 100;

export interface TypeBuyerGroup extends BuyerOutcome {
  type: string;
  jobs: number;
  usd: number;
  recent_jobs: number;
  recent_usd: number;
}

export function createPnlStore(sql: Sql) {
  let ready: Promise<void> | null = null;
  // market_usage is created by the settlement store on its first use; the join below needs it to exist.
  const init = () =>
    (ready ??= (async () => {
      for (const q of MARKET_SCHEMA) await sql.run(q);
    })().catch((e) => {
      ready = null;
      throw e;
    }));
  const owner = ownerLookup(sql);

  return {
    /**
     * These nodes' jobs since `sinceMs`, grouped by node, buyer and what market
     * settlement did with them. The caller passes only the signed-in account's nodes.
     */
    async ledgerGroups(nodes: string[], sinceMs: number): Promise<LedgerGroup[]> {
      await init();
      const out: LedgerGroup[] = [];
      for (let i = 0; i < nodes.length; i += 200) {
        const chunk = nodes.slice(i, i + 200);
        const rows = await sql.all(
          `SELECT j.node AS node, COUNT(*) AS jobs, SUM(j.busy_s) AS busy_s, SUM(j.paid_usd) AS usd, SUM(m.cost_usd) AS charged_usd,
                  m.state AS market_state, m.reason AS market_reason, m.buyer_user AS buyer_user,
                  COALESCE(j.buyer_peer, m.buyer_peer) AS buyer_peer, j.billed_elsewhere AS billed_elsewhere
             FROM node_jobs j LEFT JOIN market_usage m ON m.job_id = j.job_id
            WHERE j.completed_at >= ? AND j.node IN (${chunk.map(() => "?").join(", ")})
            GROUP BY j.node, m.state, m.reason, m.buyer_user, COALESCE(j.buyer_peer, m.buyer_peer), j.billed_elsewhere`,
          [statsSince(sinceMs), ...chunk],
        );
        for (const r of rows) {
          out.push({
            node: String(r.node),
            jobs: Number(r.jobs) || 0,
            busy_s: Number(r.busy_s) || 0,
            usd: Number(r.usd) || 0,
            charged_usd: r.charged_usd == null ? null : Number(r.charged_usd) || 0,
            market_state: r.market_state == null ? null : Number(r.market_state),
            market_reason: r.market_reason == null ? null : String(r.market_reason),
            buyer_user: r.buyer_user == null ? null : String(r.buyer_user),
            buyer_peer: r.buyer_peer == null ? null : String(r.buyer_peer),
            billed_elsewhere: r.billed_elsewhere == null ? null : Number(r.billed_elsewhere) === 1,
          });
        }
      }
      return out;
    },

    /**
     * These nodes' jobs since `sinceMs` by type, buyer and settlement outcome,
     * with the part since `recentMs` apart.
     */
    async byTypeAndBuyer(nodes: string[], sinceMs: number, recentMs: number): Promise<TypeBuyerGroup[]> {
      await init();
      if (!nodes.length) return [];
      const rows = await sql.all(
        `SELECT j.type AS type, COALESCE(j.buyer_peer, m.buyer_peer) AS buyer_peer, m.buyer_user AS buyer_user, m.state AS market_state, m.reason AS market_reason,
                COUNT(*) AS jobs, SUM(COALESCE(m.cost_usd, j.paid_usd)) AS usd,
                SUM(CASE WHEN j.completed_at >= ? THEN 1 ELSE 0 END) AS recent_jobs,
                SUM(CASE WHEN j.completed_at >= ? THEN COALESCE(m.cost_usd, j.paid_usd) ELSE 0 END) AS recent_usd
           FROM node_jobs j LEFT JOIN market_usage m ON m.job_id = j.job_id
          WHERE j.completed_at >= ? AND j.node IN (${nodes.map(() => "?").join(", ")})
          GROUP BY j.type, COALESCE(j.buyer_peer, m.buyer_peer), m.buyer_user, m.state, m.reason`,
        [recentMs, recentMs, statsSince(sinceMs), ...nodes],
      );
      return rows.map((r) => ({
        type: String(r.type),
        buyer_peer: r.buyer_peer == null ? null : String(r.buyer_peer),
        buyer_user: r.buyer_user == null ? null : String(r.buyer_user),
        market_state: r.market_state == null ? null : Number(r.market_state),
        market_reason: r.market_reason == null ? null : String(r.market_reason),
        jobs: Number(r.jobs) || 0,
        usd: Number(r.usd) || 0,
        recent_jobs: Number(r.recent_jobs) || 0,
        recent_usd: Number(r.recent_usd) || 0,
      }));
    },

    /** Each node's first job on file. */
    async firstJobs(nodes: string[]): Promise<Map<string, number>> {
      const out = new Map<string, number>();
      for (let i = 0; i < nodes.length; i += 200) {
        const chunk = nodes.slice(i, i + 200);
        const rows = await sql.all(`SELECT node, MIN(completed_at) AS at FROM node_jobs WHERE node IN (${chunk.map(() => "?").join(", ")}) GROUP BY node`, chunk);
        for (const r of rows) if (r.at != null) out.set(String(r.node), Number(r.at));
      }
      return out;
    },

    /**
     * The account each buyer's node is linked to (proven by the node's identity
     * key) and whether it is a house account. A peer nobody linked is absent.
     */
    async buyers(peers: string[], isHouseSub: (coinpaySub: string) => boolean): Promise<Map<string, BuyerIdentity>> {
      const out = new Map<string, BuyerIdentity>();
      for (const peer of [...new Set(peers)].slice(0, MAX_BUYER_LOOKUPS)) {
        const o = await owner(peer);
        if (o) out.set(peer, { user_id: o.user_id, house: !!o.coinpay_sub && isHouseSub(o.coinpay_sub) });
      }
      return out;
    },

    /**
     * Free allowances this account used between two UTC days (inclusive), from
     * the counters each service keeps. A service whose table is not there yet
     * (never used on this deployment) is left out.
     */
    async freeUsed(who: { userId: string; subject: string | null }, fromDay: string, toDay: string): Promise<{ service: string; label: string; used: number; unit: string }[]> {
      const reads: { service: string; label: string; unit: string; q: string; key: string | null }[] = [
        { service: "rentals", label: "Free desktop minutes", unit: "minutes", q: `SELECT SUM(minutes) AS n FROM rent_free_minutes WHERE key = ? AND day >= ? AND day <= ?`, key: `u:${who.userId}` },
        { service: "jobs", label: "Free tool calls", unit: "calls", q: `SELECT SUM(n) AS n FROM tool_free WHERE owner = ? AND day >= ? AND day <= ?`, key: who.subject },
        { service: "jobs", label: "Free DBML calls", unit: "calls", q: `SELECT SUM(n) AS n FROM dbml_free_calls WHERE user_id = ? AND day >= ? AND day <= ?`, key: who.userId },
        { service: "experts", label: "Free expert questions", unit: "questions", q: `SELECT SUM(n) AS n FROM expert_free_usage WHERE user_id = ? AND day >= ? AND day <= ?`, key: who.userId },
      ];
      const out: { service: string; label: string; used: number; unit: string }[] = [];
      for (const r of reads) {
        if (!r.key) continue;
        try {
          const n = Number((await sql.all(r.q, [r.key, fromDay, toDay]))[0]?.n ?? 0);
          if (n > 0) out.push({ service: r.service, label: r.label, used: n, unit: r.unit });
        } catch {
          // No such table yet.
        }
      }
      return out;
    },
  };
}
export type PnlStore = ReturnType<typeof createPnlStore>;
