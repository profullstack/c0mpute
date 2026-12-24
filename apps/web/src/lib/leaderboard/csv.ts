// The leaderboard as one CSV: every headline figure, board, chart point and
// projection. Made from the finished payload, after its privacy check, so the
// file can never hold more than the page. One header for all rows: `section`
// says which table a row belongs to and columns that don't apply are empty.
import { METRICS } from "./forecast";
import { WINDOW_KEYS, type Board, type LeaderboardPayload, type Window } from "./build";

export const CSV_COLUMNS = [
  "section", "window", "rank", "name", "start", "metric", "value", "low", "high",
  "operator", "kind", "class", "online", "bench_score", "nodes", "jobs", "busy_hours", "active_days",
  "earned_usd", "commissions_usd", "nodes_referred", "people_referred",
  "spend", "billed_jobs", "calls", "output_tokens", "users",
  "sales", "revenue_usd", "house_usd", "note",
] as const;
type Column = (typeof CSV_COLUMNS)[number];
type CsvRow = Partial<Record<Column, string | number | boolean | null>>;

/** One cell. Text a spreadsheet would run as a formula (an operator picks their nickname) is made plain text. */
export function csvCell(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v !== "string") return String(v);
  const s = /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Every stat for the given windows (all of them by default). */
export function leaderboardCsv(lb: LeaderboardPayload, windows: readonly Window[] = WINDOW_KEYS): string {
  const rows: CsvRow[] = [];
  const stat = (metric: string, value: number | null | undefined, window?: Window, note?: string) => {
    if (value !== null && value !== undefined) rows.push({ section: "summary", window, metric, value, note });
  };
  const board = <R,>(section: string, window: Window, b: Board<R>, map: (r: R) => CsvRow) => {
    if (b.withheld) rows.push({ section, window, note: b.withheld });
    for (const r of b.rows) rows.push({ section, window, ...map(r) });
  };

  stat("workers_online", lb.headline.workers_online, undefined, `generated ${lb.generated_at}`);
  for (const w of windows) {
    const h = lb.headline;
    const b = lb.boards[w];
    stat("jobs_served", h.jobs_served[w], w);
    stat("active_users", h.active_users[w], w);
    stat("paid_to_operators_usd", h.paid_to_operators_usd?.[w], w);
    for (const [k, v] of Object.entries(h.money?.[w] ?? {})) stat(`money_${k}`, v as number | null, w);
    for (const [k, v] of Object.entries(b.api.totals)) stat(k === "served_jobs" ? "inference_jobs" : k, v, w);
    stat("mcp_calls", b.agents.totals.mcp_calls, w);

    board("nodes", w, b.nodes, ({ node, ...r }) => ({ name: node, ...r }));
    board("earners", w, b.earners, ({ operator, ...r }) => ({ name: operator, ...r }));
    board("affiliates", w, b.affiliates, ({ affiliate, ...r }) => ({ name: affiliate, ...r }));
    board("users", w, b.users, ({ user, ...r }) => ({ name: user, ...r }));
    board("api_models", w, b.api.models, ({ label, ...r }) => ({ name: label, ...r }));
    board("api_callers", w, b.api.callers, ({ user, ...r }) => ({ name: user, ...r }));
    board("mcp_tools", w, b.agents.tools, ({ label, ...r }) => ({ name: label, ...r }));
    board("agents", w, b.agents.agents, ({ user, ...r }) => ({ name: user, ...r }));
  }
  for (const r of lb.referral_handles) rows.push({ section: "referral_handles", rank: r.rank, name: r.handle, nodes: r.nodes });

  if (lb.activity) {
    if (windows.includes("24h")) for (const p of lb.activity.hourly) rows.push({ section: "hourly", ...p });
    for (const p of lb.activity.daily) rows.push({ section: "daily", ...p });
  }
  if (lb.forecast) {
    const f = lb.forecast;
    const note = f.method === "trend" ? `straight-line trend over ${f.full_days} full days, 80% range` : `flat run rate, ${f.full_days} full days of history`;
    for (const m of METRICS) {
      const x = f.metrics[m];
      rows.push({ section: "projection_total", metric: m, value: x.total, low: x.low, high: x.high, note: `next ${f.horizon_days} days, ${note}` });
      for (const d of x.days) rows.push({ section: "projection", start: d.day, metric: m, value: d.value, low: d.low, high: d.high });
    }
  }
  return [CSV_COLUMNS.join(","), ...rows.map((r) => CSV_COLUMNS.map((c) => csvCell(r[c])).join(","))].join("\r\n") + "\r\n";
}
