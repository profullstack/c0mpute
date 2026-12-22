// What nodes push about their own Auto Earn daemon: a snapshot of its state
// (one per node, replaced on every report) and the decisions it took (a
// bounded log). Kept for the dashboard; nothing here grants or spends anything.

import type { Sql } from "../chat/store";

export const MAX_DETAIL_BYTES = 16 * 1024;
export const MAX_STATE_BYTES = 64 * 1024;
export const MAX_DECISIONS_PER_NODE = 2000;
export const MAX_DECISIONS_PER_REPORT = 500;

export const AUTO_EARN_REPORTS_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS ae_node_reports (
     account     TEXT NOT NULL,
     node        TEXT NOT NULL,
     reported_at INTEGER NOT NULL,
     mode        TEXT NOT NULL,
     state_json  TEXT NOT NULL,
     PRIMARY KEY (account, node)
   )`,
  // Primary key (account, id): the id is the node's own.
  `CREATE TABLE IF NOT EXISTS ae_decisions (
     account     TEXT NOT NULL,
     id          TEXT NOT NULL,
     node        TEXT NOT NULL,
     at          INTEGER NOT NULL,
     resource    TEXT NOT NULL DEFAULT '',
     action      TEXT NOT NULL,
     route       TEXT NOT NULL DEFAULT '',
     reason_code TEXT NOT NULL DEFAULT '',
     detail_json TEXT NOT NULL DEFAULT '{}',
     PRIMARY KEY (account, id)
   )`,
  `CREATE INDEX IF NOT EXISTS idx_ae_decisions_node ON ae_decisions(account, node, at)`,
];

export type DecisionInput = { id: string; at: number; resource?: string; action: string; route?: string; reason_code?: string; detail?: unknown };
export type ReportInput = { mode?: string; state?: unknown; decisions?: DecisionInput[] };
export type Decision = { id: string; node: string; at: number; resource: string; action: string; route: string; reason_code: string; detail: unknown };
export type NodeReport = { node: string; reported_at: number; mode: string; state: unknown };

const short = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : "");
/** JSON under a byte cap; anything larger is replaced by a marker, never cut mid-document. */
function capped(v: unknown, max: number): string {
  let s: string;
  try {
    s = JSON.stringify(v ?? {}) ?? "{}";
  } catch {
    s = "{}";
  }
  return Buffer.byteLength(s) <= max ? s : JSON.stringify({ truncated: true, bytes: Buffer.byteLength(s) });
}
function parse(v: unknown): unknown {
  try {
    return JSON.parse(String(v));
  } catch {
    return {};
  }
}

export function createReportStore(deps: { sql: Sql; now?: () => number }) {
  const { sql } = deps;
  const clock = deps.now ?? (() => Math.floor(Date.now() / 1000));
  let ready: Promise<void> | null = null;
  const init = () =>
    (ready ??= (async () => {
      for (const q of AUTO_EARN_REPORTS_SCHEMA) await sql.run(q);
    })().catch((e) => {
      ready = null;
      throw e;
    }));

  return {
    /**
     * Replace this node's snapshot and add its decisions. A decision id seen
     * before is skipped; each node keeps its newest MAX_DECISIONS_PER_NODE.
     */
    async saveReport(account: string, node: string, report: ReportInput): Promise<{ decisions_saved: number }> {
      await init();
      const now = clock();
      const mode = report?.mode === "live" ? "live" : "shadow";
      await sql.run(
        `INSERT INTO ae_node_reports (account, node, reported_at, mode, state_json) VALUES (?,?,?,?,?)
         ON CONFLICT(account, node) DO UPDATE SET reported_at = excluded.reported_at, mode = excluded.mode, state_json = excluded.state_json`,
        [account, node, now, mode, capped(report?.state, MAX_STATE_BYTES)],
      );
      let saved = 0;
      const decisions = Array.isArray(report?.decisions) ? report.decisions.slice(0, MAX_DECISIONS_PER_REPORT) : [];
      for (const d of decisions) {
        if (!d || typeof d !== "object" || typeof d.id !== "string" || !d.id || d.id.length > 200) continue;
        if (typeof d.action !== "string" || !d.action) continue;
        const at = Number.isSafeInteger(d.at) && d.at >= 0 ? d.at : now;
        await sql.run(`INSERT OR IGNORE INTO ae_decisions (account, id, node, at, resource, action, route, reason_code, detail_json) VALUES (?,?,?,?,?,?,?,?,?)`, [
          account,
          d.id,
          node,
          at,
          short(d.resource, 200),
          short(d.action, 64),
          short(d.route, 64),
          short(d.reason_code, 64),
          capped(d.detail, MAX_DETAIL_BYTES),
        ]);
        saved++;
      }
      if (saved) {
        await sql.run(
          `DELETE FROM ae_decisions WHERE account = ? AND node = ?
              AND id NOT IN (SELECT id FROM ae_decisions WHERE account = ? AND node = ? ORDER BY at DESC, id DESC LIMIT ?)`,
          [account, node, account, node, MAX_DECISIONS_PER_NODE],
        );
      }
      return { decisions_saved: saved };
    },

    async reports(account: string): Promise<NodeReport[]> {
      await init();
      const rows = await sql.all(`SELECT node, reported_at, mode, state_json FROM ae_node_reports WHERE account = ? ORDER BY node`, [account]);
      return rows.map((r) => ({ node: String(r.node), reported_at: Number(r.reported_at), mode: String(r.mode), state: parse(r.state_json) }));
    },

    /** The account's decisions, newest first. */
    async decisions(account: string, limit = 50): Promise<Decision[]> {
      await init();
      const rows = await sql.all(`SELECT id, node, at, resource, action, route, reason_code, detail_json FROM ae_decisions WHERE account = ? ORDER BY at DESC, id DESC LIMIT ?`, [
        account,
        Math.max(1, Math.min(500, limit)),
      ]);
      return rows.map((r) => ({
        id: String(r.id),
        node: String(r.node),
        at: Number(r.at),
        resource: String(r.resource),
        action: String(r.action),
        route: String(r.route),
        reason_code: String(r.reason_code),
        detail: parse(r.detail_json),
      }));
    },
  };
}

export type ReportStore = ReturnType<typeof createReportStore>;
