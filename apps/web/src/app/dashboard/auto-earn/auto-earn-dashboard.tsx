"use client";

import { useCallback, useEffect, useState, type ReactNode } from "react";
import { formatUsd } from "@/lib/auto-earn/money";
import { listings, type NodeState } from "@/lib/auto-earn/listings";
import { parseRoute, VENUES } from "@/lib/auto-earn/routes";

// Mirrors GET /api/v1/auto-earn/status (kept loose: this is a client file). Amounts are integer micro-USD.
type Period = { period: string; key: string; cap: number | null; posted: number; reserved: number; remaining: number | null; next_reset_utc: number };
type BudgetStatus = {
  policy_version: number;
  purchases_enabled: boolean;
  disabled_reason: string | null;
  periods: Period[];
  remaining_authority: number | null;
  open_holds: number;
  uncertain_holds: number;
  reserved_total: number;
  locked_collateral: number;
  worst_case_liability: number;
  authorities: { scope: string; epoch: number; holder: string; lease_until: number }[];
};
type Policy = { version: number; timezone: string; week_starts: string; usd: { daily: string | null; weekly: string | null; monthly: string | null; max_locked_collateral: string } };
type Hold = { op_id: string; route: string; node: string; state: string; collateral: number; posted: number; request_total: number; created_at: number; lines: { remaining: number }[] };
type Approval = { route: string; direction: string; approved: boolean; updated_at: number; qualified_at: number | null };
type Routes = {
  switches: { enable_import: boolean; enable_export: boolean; enable_cross_market: boolean };
  mode: string;
  effective_mode: string;
  live_blocked_reason: string | null;
  approvals: Approval[];
};
type Decision = { id: string; node: string; at: number; resource: string; action: string; route: string; reason_code: string; detail?: unknown };
/** The reason to show: the short code when a node sent one, otherwise the detail text the node always sends. */
const reasonOf = (d: Pick<Decision, "reason_code" | "detail">): string => {
  if (d.reason_code) return d.reason_code;
  const detail = d.detail;
  if (detail && typeof detail === "object" && !Array.isArray(detail)) {
    const text = (detail as Record<string, unknown>).text;
    if (typeof text === "string") return text;
  }
  return "";
};
type NodeRow = { node: string; reported_at: number; mode: string; stale: boolean; last_decision: Decision | null; state?: NodeState | null };
type Money = { gross: number; external_commissions: number; platform_fees: number; costs: number; operator_net: number };
type Totals = { realized: Money; estimated: Money; unpaid: Money; payable: number; receipts: number };
type Summary = { totals: Totals; by_direction: Record<string, Totals>; by_market: Record<string, Totals>; by_node: Record<string, Totals>; status_counts: Record<string, number> };
type Doc = {
  now: number;
  fee_bps: number;
  export_fee_bps: number;
  budget: { policy: Policy | null; status: BudgetStatus; holds: Hold[] };
  routes: Routes;
  nodes: NodeRow[];
  decisions: Decision[];
  earnings: Record<string, Summary>;
  unmatched_funds: { id: string; market: string; asset: string; amount_raw: string; seen_at: number }[];
};
type Preview = { policy: Policy; status: BudgetStatus };

const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const WINDOWS = ["24h", "7d", "30d"] as const;
const DIRECTIONS = [
  { key: "import", label: "Import", flag: "enable_import", what: "rent capacity from another market and serve it on c0mpute" },
  { key: "export", label: "Export", flag: "enable_export", what: "sell your idle capacity on another market" },
  { key: "cross_market", label: "Cross-market", flag: "enable_cross_market", what: "buy on one outside market and sell on another" },
] as const;

async function call(path: string, init?: RequestInit) {
  const r = await fetch(path, { cache: "no-store", ...init, headers: { "content-type": "application/json", ...(init?.headers ?? {}) } });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(body?.error?.message || `HTTP ${r.status}`);
  return body;
}

const usd = (micros: number | null | undefined) => (micros === null || micros === undefined ? "no limit" : `$${formatUsd(micros)}`);
const signedUsd = (micros: number) => (micros < 0 ? `-$${formatUsd(-micros)}` : `$${formatUsd(micros)}`);
const when = (s: number, timeZone?: string) => {
  try {
    return new Date(s * 1000).toLocaleString(undefined, { timeZone, dateStyle: "medium", timeStyle: "short" });
  } catch {
    return new Date(s * 1000).toISOString();
  }
};
const ago = (now: number, s: number) => {
  const d = Math.max(0, now - s);
  return d < 90 ? `${d}s ago` : d < 5400 ? `${Math.round(d / 60)} min ago` : d < 172_800 ? `${Math.round(d / 3600)} h ago` : `${Math.round(d / 86_400)} days ago`;
};
const shortNode = (n: string) => (n.length > 12 ? n.slice(-8) : n);

const BOX = "!border border-[var(--color-rule)]";
const BTN = `${BOX} px-2 py-1 text-xs disabled:opacity-50`;
const INPUT = `${BOX} bg-transparent px-2 py-1`;
const TABLE = "w-full text-xs [&_td]:px-1 [&_td]:py-1 [&_th]:px-1 [&_th]:py-1 [&_th]:font-normal [&_th]:text-left";
const ROWS = "[&_tr]:border-t [&_tr]:border-[var(--color-rule)]";

function Section({ id, title, note, children }: { id: string; title: string; note?: string; children: ReactNode }) {
  return (
    <section aria-labelledby={id} className="space-y-3">
      <h2 id={id} className="font-bold">
        {title}
      </h2>
      {note && <p className="comment text-sm">// {note}</p>}
      {children}
    </section>
  );
}

function PeriodTable({ caption, periods, timeZone }: { caption: string; periods: Period[]; timeZone?: string }) {
  return (
    <div className="overflow-x-auto">
      <table className={`${TABLE} min-w-[640px]`}>
        <caption className="sr-only">{caption}</caption>
        <thead>
          <tr>
            <th scope="col">period</th>
            <th scope="col" className="!text-right">cap</th>
            <th scope="col" className="!text-right">posted</th>
            <th scope="col" className="!text-right">reserved</th>
            <th scope="col" className="!text-right">remaining</th>
            <th scope="col">next reset ({timeZone ?? "local"})</th>
          </tr>
        </thead>
        <tbody className={ROWS}>
          {periods.map((p) => (
            <tr key={p.period}>
              <th scope="row">
                {p.period} <span className="comment">{p.key.split(":")[1]}</span>
              </th>
              <td className="text-right">{usd(p.cap)}</td>
              <td className="text-right">{usd(p.posted)}</td>
              <td className="text-right">{usd(p.reserved)}</td>
              <td className="text-right">{p.remaining === null ? "no limit" : usd(p.remaining)}</td>
              <td>{when(p.next_reset_utc, timeZone)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function AutoEarnDashboard() {
  const [doc, setDoc] = useState<Doc | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [signedOut, setSignedOut] = useState(false);
  const [busy, setBusy] = useState(false);
  const [win, setWin] = useState<(typeof WINDOWS)[number]>("30d");
  const [form, setForm] = useState<{ daily: string; weekly: string; monthly: string; timezone: string; week_starts: string } | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [from, setFrom] = useState("vast");
  const [to, setTo] = useState("c0mpute");

  const load = useCallback(async () => {
    try {
      const d = (await call("/api/v1/auto-earn/status")) as Doc;
      setDoc(d);
      setForm(
        (f) =>
          f ?? {
            daily: d.budget.policy?.usd.daily ?? "",
            weekly: d.budget.policy?.usd.weekly ?? "",
            monthly: d.budget.policy?.usd.monthly ?? "",
            timezone: d.budget.policy?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC",
            week_starts: d.budget.policy?.week_starts ?? "monday",
          },
      );
    } catch (e) {
      if (/Bearer|401|Sign in/i.test(String(e))) setSignedOut(true);
      else setError(e instanceof Error ? e.message : String(e));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const act = async (f: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await f();
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  if (signedOut) {
    return (
      <p>
        <a href="/signin?next=/dashboard/auto-earn">Sign in</a> to set up Auto Earn.
      </p>
    );
  }
  if (!doc || !form) {
    return error ? (
      <p role="alert" className="text-sm text-red-400">
        {error}
      </p>
    ) : (
      <p role="status" className="comment">
        // loading Auto Earn
      </p>
    );
  }

  const { budget, routes } = doc;
  const tz = budget.policy?.timezone;
  // On = really trading was asked for in some direction; practice mode counts as off.
  const on = routes.mode === "live" && (routes.switches.enable_import || routes.switches.enable_export || routes.switches.enable_cross_market);
  const putRoutes = (body: Record<string, unknown>) => act(async () => void (await call("/api/v1/auto-earn/routes", { method: "PUT", body: JSON.stringify(body) })));
  const budgetBody = (dryRun: boolean) => ({
    daily: form.daily.trim() || null,
    weekly: form.weekly.trim() || null,
    monthly: form.monthly.trim() || null,
    timezone: form.timezone.trim(),
    week_starts: form.week_starts,
    dry_run: dryRun,
  });
  const edit = (patch: Partial<typeof form>) => {
    setForm({ ...form, ...patch });
    setPreview(null);
  };

  // Every stored approval, and its reverse as a row of its own: approving one direction says nothing about the other.
  const rows = new Map<string, { route: string; direction: string; approved: boolean; qualified: boolean; stored: boolean }>();
  for (const a of routes.approvals) rows.set(a.route, { route: a.route, direction: a.direction, approved: a.approved, qualified: a.qualified_at !== null, stored: true });
  for (const a of routes.approvals) {
    const r = parseRoute(a.route);
    const back = r ? parseRoute(`${r.dst}->${r.src}`) : null;
    if (back && !rows.has(back.route)) rows.set(back.route, { route: back.route, direction: back.direction, approved: false, qualified: false, stored: false });
  }
  const routeRows = [...rows.values()].sort((a, b) => a.route.localeCompare(b.route));
  const newRoute = parseRoute(`${from}->${to}`);
  const sum = doc.earnings[win];
  const { selling, rented } = listings(doc.nodes);
  const month = doc.earnings["30d"]?.totals.realized;
  const spent = month ? month.costs + month.external_commissions + month.platform_fees : 0;

  return (
    <div className="space-y-10">
      {error && (
        <p role="alert" className="text-sm text-red-400">
          {error}
        </p>
      )}

      <section aria-label="Auto Earn switch" className={`flex flex-wrap items-center justify-between gap-4 p-4 !border ${on ? "border-[var(--color-accent)]" : "border-[var(--color-rule)]"}`}>
        <div className="space-y-1 text-sm max-w-2xl">
          <p className="text-lg">
            Auto Earn is <b className={on ? "accent" : ""}>{on ? "on" : "off"}</b>
          </p>
          {!on ? (
            <p>Turn it on to sell your idle capacity on other marketplaces, and rent from them when it pays.</p>
          ) : routes.effective_mode === "live" ? (
            <p>Your nodes trade on other marketplaces for you, inside your budget.</p>
          ) : (
            <p>
              {selling.length > 0 ? `${selling.length} of your nodes ${selling.length === 1 ? "is" : "are"} listed for sale. ` : "None of your nodes is listed for sale yet. "}
              Renting machines to resell has not started: no marketplace has passed its test run.
            </p>
          )}
          <p className="comment">
            {budget.status.purchases_enabled ? "// spends at most your budget below" : "// spends nothing: no budget is set below"}. Your nodes earn on c0mpute either way
          </p>
        </div>
        <button type="button" role="switch" aria-checked={on} disabled={busy} className="!border border-[var(--color-accent)] px-6 py-3 accent text-base disabled:opacity-50" onClick={() => void putRoutes({ enabled: !on })}>
          {busy ? "saving…" : on ? "Turn off" : "Turn on"}
        </button>
      </section>

      <section aria-label="Results" className="space-y-3">
        <h2 className="text-lg font-bold">Results, last 30 days</h2>
        <dl className="grid grid-cols-2 sm:grid-cols-5 gap-3 text-sm">
          {(
            [
              ["for sale now", String(selling.length)],
              ["rented out now", String(rented)],
              ["sales", usd(month?.gross ?? 0)],
              ["costs and fees", usd(spent)],
              ["profit", signedUsd(month?.operator_net ?? 0)],
            ] as const
          ).map(([label, value]) => (
            <div key={label} className={`${BOX} p-3`}>
              <dt className="comment">{label}</dt>
              <dd className="text-xl">{value}</dd>
            </div>
          ))}
        </dl>
        {selling.length > 0 && (
          <ul className="text-sm space-y-1">
            {selling.map((o) => (
              <li key={`${o.node}:${o.market}:${o.resource}`}>
                <b>{shortNode(o.node)}</b>: {o.resource} on {o.market} at ${formatUsd(o.ask_micros)} an hour, listed {ago(doc.now, o.since)}
              </li>
            ))}
          </ul>
        )}
        <p className="comment text-sm">// money other marketplaces paid you, and nothing else. What your nodes earn on c0mpute itself is on the earnings page</p>
      </section>

      <Section
        id="ae-budget"
        title="Budget"
        note="the most Auto Earn may spend on outside capacity, across all your nodes together. A period left empty has no limit; with all three empty nothing is bought"
      >
        {!budget.status.purchases_enabled && (
          <p className="text-sm">
            <b>Purchases are disabled:</b> {budget.status.disabled_reason ?? "no budget"}.
          </p>
        )}
        {budget.status.periods.length > 0 && <PeriodTable caption="Budget by period" periods={budget.status.periods} timeZone={tz} />}
        <dl className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-sm">
          <div>
            <dt className="comment">can spend now</dt>
            <dd>{budget.status.remaining_authority === null ? "nothing" : usd(budget.status.remaining_authority)}</dd>
          </div>
          <div>
            <dt className="comment">active commitments</dt>
            <dd>
              {budget.status.open_holds}
              {budget.status.uncertain_holds > 0 ? ` (${budget.status.uncertain_holds} unconfirmed)` : ""}
            </dd>
          </div>
          <div>
            <dt className="comment">worst-case liability</dt>
            <dd>{usd(budget.status.worst_case_liability)}</dd>
          </div>
          <div>
            <dt className="comment">collateral locked</dt>
            <dd>{usd(budget.status.locked_collateral)}</dd>
          </div>
        </dl>
        {budget.holds.length > 0 && (
          <div className="overflow-x-auto">
            <table className={`${TABLE} min-w-[640px]`}>
              <caption className="sr-only">Active commitments</caption>
              <thead>
                <tr>
                  <th scope="col">operation</th>
                  <th scope="col">route</th>
                  <th scope="col">node</th>
                  <th scope="col">state</th>
                  <th scope="col" className="!text-right">still held</th>
                  <th scope="col" className="!text-right">posted</th>
                  <th scope="col">since</th>
                </tr>
              </thead>
              <tbody className={ROWS}>
                {budget.holds.map((h) => (
                  <tr key={h.op_id}>
                    <th scope="row" className="break-all">{h.op_id}</th>
                    <td>{h.route}</td>
                    <td>{shortNode(h.node)}</td>
                    <td>{h.state === "uncertain" ? "unconfirmed (held until the market answers)" : h.state}</td>
                    <td className="text-right">{usd(h.lines.reduce((s, l) => s + l.remaining, 0))}</td>
                    <td className="text-right">{usd(h.posted)}</td>
                    <td>{when(h.created_at, tz)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <form
          className="space-y-3 text-sm"
          onSubmit={(e) => {
            e.preventDefault();
            void act(async () => {
              const r = await call("/api/v1/auto-earn/budget", { method: "PUT", body: JSON.stringify(budgetBody(true)) });
              setPreview({ policy: r.policy, status: r.status });
            });
          }}
        >
          <div className="flex flex-wrap items-end gap-3">
            {(["daily", "weekly", "monthly"] as const).map((k) => (
              <label key={k} className="flex flex-col gap-1">
                <span>{k} limit, USD</span>
                <input className={`${INPUT} w-28`} inputMode="decimal" pattern="\d+(\.\d{1,6})?" placeholder="no limit" value={form[k]} onChange={(e) => edit({ [k]: e.target.value })} />
              </label>
            ))}
            <label className="flex flex-col gap-1">
              <span>time zone</span>
              <input className={`${INPUT} w-52`} value={form.timezone} onChange={(e) => edit({ timezone: e.target.value })} placeholder="America/Los_Angeles" required />
            </label>
            <label className="flex flex-col gap-1">
              <span>week starts</span>
              <select className={INPUT} value={form.week_starts} onChange={(e) => edit({ week_starts: e.target.value })}>
                {WEEKDAYS.map((d) => (
                  <option key={d} value={d}>
                    {d}
                  </option>
                ))}
              </select>
            </label>
            <button type="submit" disabled={busy} className={`${BOX} px-3 py-1`}>
              preview
            </button>
          </div>
          {preview ? (
            <div className={`space-y-2 p-3 ${BOX}`}>
              <p>
                <b>Preview, not saved yet.</b> This would be version {preview.policy.version}.{" "}
                {preview.status.purchases_enabled ? `Auto Earn could spend ${usd(preview.status.remaining_authority)} right now.` : `Purchases would be disabled: ${preview.status.disabled_reason}.`}
              </p>
              {preview.status.periods.length > 0 && <PeriodTable caption="Budget preview by period" periods={preview.status.periods} timeZone={preview.policy.timezone} />}
              <p className="comment">// what was already spent or held stays counted; a new limit never resets a period</p>
              <div className="flex gap-2">
                <button
                  type="button"
                  disabled={busy}
                  className="!border border-[var(--color-accent)] accent px-3 py-1"
                  onClick={() =>
                    void act(async () => {
                      await call("/api/v1/auto-earn/budget", { method: "PUT", body: JSON.stringify(budgetBody(false)) });
                      setPreview(null);
                    })
                  }
                >
                  save budget
                </button>
                <button type="button" disabled={busy} className={`${BOX} px-3 py-1`} onClick={() => setPreview(null)}>
                  cancel
                </button>
              </div>
            </div>
          ) : (
            <p className="comment">// preview first: it shows what the new limits leave before anything is saved</p>
          )}
        </form>
      </Section>

      <Section id="ae-earnings" title="Earnings" note="realized is confirmed or paid money only. Estimates and balances a market still holds are shown apart and never added to it">
        <div className="flex flex-wrap items-center gap-2 text-sm">
          {WINDOWS.map((w) => (
            <button key={w} type="button" aria-pressed={win === w} className={`${BTN} ${win === w ? "accent border-[var(--color-accent)]" : ""}`} onClick={() => setWin(w)}>
              {w}
            </button>
          ))}
          <a href={`/api/v1/auto-earn/earnings?period=${win}&format=json`}>JSON</a>
          <a href={`/api/v1/auto-earn/earnings?period=${win}&format=csv`}>CSV</a>
        </div>
        {sum.totals.receipts === 0 ? (
          <p className="comment text-sm">// no receipts in the last {win}</p>
        ) : (
          <>
            <dl className="grid grid-cols-2 sm:grid-cols-5 gap-3 text-sm">
              <div>
                <dt className="comment">realized net</dt>
                <dd className="accent">{signedUsd(sum.totals.realized.operator_net)}</dd>
              </div>
              <div>
                <dt className="comment">estimated net</dt>
                <dd>{signedUsd(sum.totals.estimated.operator_net)}</dd>
              </div>
              <div>
                <dt className="comment">unpaid balances</dt>
                <dd>{signedUsd(sum.totals.unpaid.operator_net)}</dd>
              </div>
              <div>
                <dt className="comment">platform fees</dt>
                <dd>{signedUsd(sum.totals.realized.platform_fees)}</dd>
              </div>
              <div>
                <dt className="comment">owed to you by c0mpute</dt>
                <dd>{signedUsd(sum.totals.payable)}</dd>
              </div>
            </dl>
            {(
              [
                ["By direction", sum.by_direction, (k: string) => k.replace("_", " ")],
                ["By market", sum.by_market, (k: string) => k],
                ["By node", sum.by_node, shortNode],
              ] as const
            ).map(([title, groups, label]) => (
              <div key={title} className="overflow-x-auto">
                <table className={`${TABLE} min-w-[760px]`}>
                  <caption className="text-left comment py-1">// {title.toLowerCase()}, last {win}</caption>
                  <thead>
                    <tr>
                      <th scope="col">{title.slice(3)}</th>
                      <th scope="col" className="!text-right">receipts</th>
                      <th scope="col" className="!text-right">gross</th>
                      <th scope="col" className="!text-right">market commission</th>
                      <th scope="col" className="!text-right">platform fee</th>
                      <th scope="col" className="!text-right">cost</th>
                      <th scope="col" className="!text-right">realized net</th>
                      <th scope="col" className="!text-right">estimated</th>
                      <th scope="col" className="!text-right">unpaid</th>
                    </tr>
                  </thead>
                  <tbody className={ROWS}>
                    {Object.entries(groups)
                      .filter(([, t]) => t.receipts > 0)
                      .map(([k, t]) => (
                        <tr key={k}>
                          <th scope="row">{label(k)}</th>
                          <td className="text-right">{t.receipts}</td>
                          <td className="text-right">{signedUsd(t.realized.gross)}</td>
                          <td className="text-right">{signedUsd(t.realized.external_commissions)}</td>
                          <td className="text-right">{signedUsd(t.realized.platform_fees)}</td>
                          <td className="text-right">{signedUsd(t.realized.costs)}</td>
                          <td className="text-right">{signedUsd(t.realized.operator_net)}</td>
                          <td className="text-right">{signedUsd(t.estimated.operator_net)}</td>
                          <td className="text-right">{signedUsd(t.unpaid.operator_net)}</td>
                        </tr>
                      ))}
                  </tbody>
                </table>
              </div>
            ))}
          </>
        )}
        {doc.unmatched_funds.length > 0 && (
          <p className="text-sm">
            <b>{doc.unmatched_funds.length} unmatched payment{doc.unmatched_funds.length === 1 ? "" : "s"}</b> on your market accounts match no receipt. They are in the JSON download and are not counted above.
          </p>
        )}
      </Section>

      <details className="space-y-10">
        <summary className="cursor-pointer text-sm">Advanced: directions, routes, nodes and what they decided</summary>
        <p className="comment text-sm">
          // platform fee: {doc.fee_bps / 100}% of gross, charged once; exports: {doc.export_fee_bps / 100}% (you are paid on your own market account)
        </p>
      <Section id="ae-readiness" title="Readiness" note="each direction is switched on by itself and needs its own approved routes">
        <div className="overflow-x-auto">
          <table className={`${TABLE} min-w-[640px]`}>
            <thead>
              <tr>
                <th scope="col">direction</th>
                <th scope="col">switch</th>
                <th scope="col" className="!text-right">approved routes</th>
                <th scope="col">blocked by</th>
                <th scope="col">
                  <span className="sr-only">change</span>
                </th>
              </tr>
            </thead>
            <tbody className={ROWS}>
              {DIRECTIONS.map((d) => {
                const on = routes.switches[d.flag];
                const approved = routes.approvals.filter((a) => a.direction === d.key && a.approved).length;
                const blocked = !on
                  ? "switched off"
                  : approved === 0
                    ? "no approved route"
                    : d.key !== "export" && !budget.status.purchases_enabled
                      ? `budget: ${budget.status.disabled_reason ?? "purchases disabled"}`
                      : routes.effective_mode !== "live"
                        ? routes.mode === "live"
                          ? "waiting for a test sale"
                          : "practice only: turn Auto Earn on"
                        : "";
                return (
                  <tr key={d.key}>
                    <th scope="row">
                      {d.label} <span className="comment">// {d.what}</span>
                    </th>
                    <td>{on ? <span className="accent">on</span> : "off"}</td>
                    <td className="text-right">{approved}</td>
                    <td>{blocked || <span className="accent">ready</span>}</td>
                    <td className="text-right">
                      <button type="button" disabled={busy} className={BTN} onClick={() => void putRoutes({ [d.flag]: !on })}>
                        turn {on ? "off" : "on"}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </Section>

      <Section id="ae-routes" title="Routes" note="a route is one direction between two markets. Approving it does not approve the way back">
        {routeRows.length === 0 ? (
          <p className="comment text-sm">// no route approved yet</p>
        ) : (
          <div className="overflow-x-auto">
            <table className={`${TABLE} min-w-[560px]`}>
              <thead>
                <tr>
                  <th scope="col">route</th>
                  <th scope="col">direction</th>
                  <th scope="col">approval</th>
                  <th scope="col">test sale</th>
                  <th scope="col">
                    <span className="sr-only">change</span>
                  </th>
                </tr>
              </thead>
              <tbody className={ROWS}>
                {routeRows.map((r) => (
                  <tr key={r.route}>
                    <th scope="row">{r.route.replace("->", " to ")}</th>
                    <td>{r.direction.replace("_", " ")}</td>
                    <td>{r.approved ? <span className="accent">approved</span> : r.stored ? "revoked" : "not approved"}</td>
                    <td>{r.qualified ? "passed" : "not yet"}</td>
                    <td className="text-right">
                      <button type="button" disabled={busy} className={BTN} onClick={() => void putRoutes({ route: r.route, approved: !r.approved })}>
                        {r.approved ? "revoke" : "approve"}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <form
          className="flex flex-wrap items-end gap-3 text-sm"
          onSubmit={(e) => {
            e.preventDefault();
            if (newRoute) void putRoutes({ route: newRoute.route, approved: true });
          }}
        >
          <label className="flex flex-col gap-1">
            <span>from</span>
            <select className={INPUT} value={from} onChange={(e) => setFrom(e.target.value)}>
              {VENUES.map((v) => (
                <option key={v} value={v}>
                  {v}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span>to</span>
            <select className={INPUT} value={to} onChange={(e) => setTo(e.target.value)}>
              {VENUES.map((v) => (
                <option key={v} value={v}>
                  {v}
                </option>
              ))}
            </select>
          </label>
          <button type="submit" disabled={busy || !newRoute} className={`${BOX} px-3 py-1`}>
            approve route
          </button>
          <span className="comment">{newRoute ? `// ${newRoute.direction.replace("_", " ")}` : "// pick two different markets"}</span>
        </form>
      </Section>

      <Section id="ae-nodes" title="Nodes" note="each node reports its own Auto Earn daemon. A report older than 5 minutes is stale">
        {doc.nodes.length === 0 ? (
          <p className="comment text-sm">// no node has reported yet</p>
        ) : (
          <div className="overflow-x-auto">
            <table className={`${TABLE} min-w-[640px]`}>
              <thead>
                <tr>
                  <th scope="col">node</th>
                  <th scope="col">mode</th>
                  <th scope="col">last report</th>
                  <th scope="col">last decision</th>
                  <th scope="col">reason</th>
                </tr>
              </thead>
              <tbody className={ROWS}>
                {doc.nodes.map((n) => (
                  <tr key={n.node}>
                    <th scope="row" title={n.node}>{shortNode(n.node)}</th>
                    <td>{n.mode}</td>
                    <td>
                      {ago(doc.now, n.reported_at)} {n.stale && <b className="text-red-400">stale</b>}
                    </td>
                    <td>{n.last_decision ? `${n.last_decision.action} ${n.last_decision.route.replace("->", " to ")}`.trim() : "none"}</td>
                    <td>{n.last_decision ? reasonOf(n.last_decision) : ""}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>

      <Section id="ae-daemons" title="Daemons" note="each node holds its own lease on the budget. A second daemon of the same node waits until the first one's lease runs out">
        {budget.status.authorities.length === 0 ? (
          <p className="comment text-sm">// no daemon has asked for the budget yet</p>
        ) : (
          <div className="overflow-x-auto">
            <table className={`${TABLE} min-w-[480px]`}>
              <thead>
                <tr>
                  <th scope="col">node</th>
                  <th scope="col">instance</th>
                  <th scope="col" className="!text-right">epoch</th>
                  <th scope="col">lease until</th>
                </tr>
              </thead>
              <tbody className={ROWS}>
                {budget.status.authorities.map((a) => (
                  <tr key={a.scope}>
                    <th scope="row" title={a.scope}>{shortNode(a.scope)}</th>
                    <td>{a.holder.includes("#") ? a.holder.slice(a.holder.indexOf("#") + 1) : ""}</td>
                    <td className="text-right">{a.epoch}</td>
                    <td>
                      {when(a.lease_until, tz)} {a.lease_until < doc.now && <b className="text-red-400">expired</b>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>

      <Section id="ae-decisions" title="Decisions" note="the latest 50 things your nodes decided, and why">
        {doc.decisions.length === 0 ? (
          <p className="comment text-sm">// nothing decided yet</p>
        ) : (
          <div className="overflow-x-auto">
            <table className={`${TABLE} min-w-[720px]`}>
              <thead>
                <tr>
                  <th scope="col">when</th>
                  <th scope="col">node</th>
                  <th scope="col">resource</th>
                  <th scope="col">action</th>
                  <th scope="col">route</th>
                  <th scope="col">reason</th>
                </tr>
              </thead>
              <tbody className={ROWS}>
                {doc.decisions.map((x) => (
                  <tr key={`${x.node}:${x.id}`}>
                    <td>{when(x.at, tz)}</td>
                    <td title={x.node}>{shortNode(x.node)}</td>
                    <td>{x.resource}</td>
                    <td>{x.action}</td>
                    <td>{x.route.replace("->", " to ")}</td>
                    <td>{reasonOf(x)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Section>
      </details>
    </div>
  );
}
