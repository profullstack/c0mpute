// The dashboard only needs per-holder storage and rates for the newest hour.
// Returning every holder of every site to a fleet operator for a month can
// materialize millions of rows in the SQLite client before the report starts.
import type { Sql } from "../chat/store";
import type { DueRow } from "./store";

export type DashboardDue = Omit<DueRow, "payer" | "payout">;
export type DueWindow = { from: number; to: number; nodes: string[]; sites: string[]; owners: string[] };

export async function dashboardDues(sql: Sql, q: DueWindow): Promise<DashboardDue[]> {
  if (!q.nodes.length && !q.sites.length && !q.owners.length) return [];
  // Bind the lists once per use, including empty lists, without truncating
  // large fleets or hitting the SQLite limit on bound parameters.
  const nodes = JSON.stringify(q.nodes);
  const sites = JSON.stringify(q.sites);
  const owners = JSON.stringify(q.owners);
  const window = "hour > ? AND hour < ?";
  const bounds = [q.from - 3_600_000, q.to];
  const hosted = "node IN (SELECT value FROM json_each(?))";
  const owned = "(site_id IN (SELECT value FROM json_each(?)) OR owner IN (SELECT value FROM json_each(?)))";
  const [latest] = await sql.all(
    `SELECT MAX(hour) AS h FROM disk_dues WHERE ${window} AND (${hosted} OR ${owned})`,
    [...bounds, nodes, sites, owners],
  );
  if (latest?.h == null) return [];
  const last = Number(latest.h);

  // The report considers a site owned if any record in the window names
  // a claimed owner. Keep the operator's other rows for that site as well,
  // even if a gateway reported a missing or different owner in an earlier hour.
  const historical = q.owners.length && q.nodes.length
    ? await sql.all(
        `SELECT DISTINCT site_id FROM disk_dues WHERE ${window} AND owner IN (SELECT value FROM json_each(?))`,
        [...bounds, owners],
      )
    : [];
  const mySites = JSON.stringify([...new Set([...q.sites, ...historical.map((r) => String(r.site_id))])]);
  const mine = "site_id IN (SELECT value FROM json_each(?))";

  // Pack each hour into one result to avoid the driver's per-row overhead.
  // Earlier hours need neither full peer ids nor the storage snapshot.
  const details = await sql.all(
    `SELECT hour, json_group_array(json_array(
       site_id, node, amount_micros, passed, challenged, name, owner,
       CASE WHEN hour = ? THEN holder END, bytes, price_micros
     )) AS parts FROM disk_dues
     WHERE hour > ? AND hour <= ? AND (${owned} OR ((hour = ? OR ${mine}) AND ${hosted}))
     GROUP BY hour ORDER BY hour`,
    [last, bounds[0], last, sites, owners, last, mySites, nodes],
  );
  const rows: DashboardDue[] = [];
  for (const row of details) {
    for (const [id, node, amount, passed, challenged, name, owner, holder, bytes, price] of JSON.parse(String(row.parts))) {
      rows.push({
        hour: Number(row.hour), site_id: id, node, amount_micros: amount,
        passed, challenged, name: name ?? "", owner: owner ?? "", holder: holder ?? "",
        bytes, price_per_gib_month_micros: price,
      });
    }
  }
  if (!q.nodes.length) return rows;

  // Other people's sites contribute only to node totals and time buckets.
  // Keep the hour for exact partial-hour proration and the challenge counts.
  const summary = await sql.all(
    `SELECT node, hour, SUM(amount_micros) AS amount, SUM(passed) AS passed, SUM(challenged) AS challenged
     FROM disk_dues WHERE ${window} AND ${hosted} AND NOT ${mine}
     GROUP BY node, hour`,
    [bounds[0], last, nodes, mySites],
  );
  for (const r of summary) {
    rows.push({
      hour: Number(r.hour), node: String(r.node), amount_micros: Number(r.amount),
      passed: Number(r.passed), challenged: Number(r.challenged),
      site_id: "", name: "", owner: "", holder: "", bytes: 0, price_per_gib_month_micros: 0,
    });
  }
  return rows;
}
