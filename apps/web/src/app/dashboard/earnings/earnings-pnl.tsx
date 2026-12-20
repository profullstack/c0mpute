"use client";

import { useCallback, useEffect, useState } from "react";
import type { EarningsDoc, NodePnl, UnattributedReason, WindowKey } from "@/lib/earnings/pnl";

const WINDOW_LABELS: { key: WindowKey; label: string }[] = [
  { key: "24h", label: "24 hours" },
  { key: "7d", label: "7 days" },
  { key: "30d", label: "30 days" },
  { key: "all", label: "all time" },
];

const REASONS: Record<UnattributedReason, string> = {
  node_not_verified: "Node link not proven. Run c0mpute node link on the node.",
  buyer_not_recorded: "No buyer on record for the job.",
  billed_on_infernet: "Billed on Infernet. The auction buyer is the bridge, not the payer.",
  not_settled: "A buyer is on record, but no settlement charged the job.",
};

function usd(n: number | null | undefined): string {
  if (n === null || n === undefined) return "not known";
  if (n === 0) return "$0";
  const sign = n < 0 ? "-" : "";
  const a = Math.abs(n);
  return a < 0.01 ? `${sign}$${a.toPrecision(2)}` : `${sign}$${a.toFixed(2)}`;
}

async function call(path: string, init?: RequestInit) {
  const r = await fetch(path, { cache: "no-store", ...init, headers: { "content-type": "application/json", ...(init?.headers ?? {}) } });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(body?.error?.message || `HTTP ${r.status}`);
  return body;
}

export function EarningsPnl() {
  const [win, setWin] = useState<WindowKey>("30d");
  const [doc, setDoc] = useState<EarningsDoc | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async (w: WindowKey) => {
    setLoading(true);
    try {
      setDoc((await call(`/api/v1/earnings?window=${w}`)) as EarningsDoc);
      setErr(null);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load(win);
  }, [win, load]);

  return (
    <div className="space-y-10 text-sm">
      <div className="flex flex-wrap items-center gap-2" role="group" aria-label="time window">
        {WINDOW_LABELS.map((w) => (
          <button
            key={w.key}
            type="button"
            aria-pressed={win === w.key}
            onClick={() => setWin(w.key)}
            className={`!border px-3 py-1 ${win === w.key ? "border-[var(--color-accent)] accent" : "border-[var(--color-rule)] text-[var(--color-fg)]"}`}
          >
            {w.label}
          </button>
        ))}
        {loading && <span className="text-[var(--color-fg)]" role="status">loading</span>}
      </div>

      {err && <p className="text-[var(--color-warn)]" role="alert">Could not load your earnings: {err}</p>}

      {doc && (
        <>
          <p className="text-xs text-[var(--color-fg)]">
            {new Date(doc.from).toLocaleString()} to {new Date(doc.to).toLocaleString()} ({doc.hours.toLocaleString()} hours). Revenue is only what another account was charged. What
            your own account or a c0mpute house account bought from your nodes is usage, not revenue.
          </p>
          {doc.notes.length > 0 && (
            <ul className="border border-[var(--color-rule)] bg-[var(--color-card)] p-3 space-y-1 text-xs list-disc pl-6" aria-label="what this page could not establish">
              {doc.notes.map((n) => (
                <li key={n}>{n}</li>
              ))}
            </ul>
          )}
          <Operator doc={doc} onSaved={() => load(win)} />
          <Buyer doc={doc} />
          {doc.combined && <Both doc={doc} />}
        </>
      )}
    </div>
  );
}

// ── operator ─────────────────────────────────────────────────────────────────

function Tile({ k, v, sub, tone }: { k: string; v: string; sub: string; tone?: "loss" | "good" | "plain" }) {
  return (
    <li className="gallery-card subgrid-card squircle">
      <div className="text-xs text-[var(--color-fg)]">{k}</div>
      <div className={`text-xl font-bold ${tone === "loss" ? "text-[var(--color-warn)]" : tone === "good" ? "accent" : "text-[var(--color-fg)]"}`}>{v}</div>
      <div className="text-xs text-[var(--color-fg)] opacity-80">{sub}</div>
    </li>
  );
}

function Operator({ doc, onSaved }: { doc: EarningsDoc; onSaved: () => void }) {
  const op = doc.operator;
  if (!op.active) {
    return (
      <section className="space-y-2" aria-labelledby="op-h">
        <h2 id="op-h" className="text-lg font-bold">Operator</h2>
        <p>
          No nodes on this account. To earn, <a href="/providers">run a node</a>, then link it to this account with <code>c0mpute login</code> and <code>c0mpute node link</code>. It will show here
          once it is linked.
        </p>
      </section>
    );
  }
  const p = op.pnl;
  const t = op.totals;
  const netLabel = p.result === "loss" ? "Loss" : p.result === "profit" ? "Profit" : p.result === "break_even" ? "Break even" : "Net";
  return (
    <section className="space-y-5" aria-labelledby="op-h">
      <h2 id="op-h" className="text-lg font-bold">Operator</h2>

      <ul className="gallery-grid subgrid-cards" style={{ ["--card-rows" as string]: 3 }} aria-label="profit and loss">
        <Tile k="Cost" v={p.cost_usd === null ? "cost not set" : usd(p.cost_usd)} sub={p.cost_usd === null ? "Enter what each node costs in the table below." : `What you entered, for the whole window, busy or not. ${p.nodes_counted.length} node(s).`} />
        <Tile k="Customer revenue" v={usd(p.customer_revenue_usd)} sub="Jobs charged to another account's balance. Before the fee." tone={p.customer_revenue_usd > 0 ? "good" : "plain"} />
        <Tile k="Own and house usage (not revenue)" v={usd(p.own_house_usage_usd)} sub="Bought by your own account or a c0mpute house account. Money between your own pockets." />
        <Tile k={`Fee (${op.fee.pct}%)`} v={op.fee.status === "charged" ? usd(p.fee_usd) : "not charged yet"} sub={op.fee.status !== "charged" ? "Market settlement is off on this deployment, so no job is charged and no fee is taken." : op.fee.live ? "Taken from customer revenue when a job settles." : "Taken on the jobs that were charged. Market settlement is off now, so new jobs are not being charged."} />
        <Tile
          k={netLabel}
          v={p.net_usd === null ? "cost not set" : usd(Math.abs(p.net_usd))}
          sub={p.net_usd === null ? "Profit or loss needs a cost." : p.result === "loss" ? "Customer revenue after the fee does not cover the cost." : "Customer revenue after the fee, minus cost."}
          tone={p.result === "loss" ? "loss" : p.result === "profit" ? "good" : "plain"}
        />
      </ul>

      <div className="space-y-1 text-xs">
        {op.break_even.customer_revenue_per_month_needed_usd !== null && (
          <p>
            Break even: {usd(op.break_even.customer_revenue_per_month_needed_usd)} of customer revenue a month covers the monthly cost of {usd(op.break_even.monthly_cost_usd)} after the fee. At this
            window's rate you are at {usd(op.break_even.customer_revenue_per_month_now_usd)} a month.
          </p>
        )}
        {p.excluded_revenue_net_usd > 0 && <p>Left out of profit and loss because the node has no cost set: {usd(p.excluded_revenue_net_usd)} of customer revenue after the fee.</p>}
        {p.net_if_unreported_is_revenue_usd !== null && (t.settled?.payer_not_reported_usd ?? 0) > 0 && (
          <p>
            If every settled credit with no reported payer were customer revenue, net would be {usd(p.net_if_unreported_is_revenue_usd)}. That is an upper bound, not a figure to plan on.
          </p>
        )}
      </div>

      <div className="space-y-2">
        <h3 className="font-bold">Where the credited amount came from</h3>
        <p className="text-xs">
          {usd(t.credited_usd)} was credited to your nodes on the public job ledger for {t.jobs.toLocaleString()} jobs ({t.busy_hours.toFixed(1)} busy hours). This is the figure <code>c0mpute fleet earnings</code>{" "}
          prints. It is the price agreed in the auction, not a payment. By buyer:
        </p>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[520px] text-xs [&_td]:px-1 [&_td]:py-1 [&_th]:px-1">
            <thead>
              <tr className="text-left">
                <th className="font-normal">buyer</th>
                <th className="font-normal text-right">agreed price</th>
                <th className="font-normal">what it is</th>
              </tr>
            </thead>
            <tbody className="[&_tr]:border-t [&_tr]:border-[var(--color-rule)]">
              <tr><td>Other accounts, charged</td><td className="text-right">{usd(t.by_buyer.customer_usd)}</td><td>Revenue.</td></tr>
              <tr><td>Your own account</td><td className="text-right">{usd(t.by_buyer.own_usd)}</td><td>Own usage. Not revenue.</td></tr>
              <tr><td>c0mpute house accounts</td><td className="text-right">{usd(t.by_buyer.house_usd)}</td><td>House usage. Never charged. Not revenue.</td></tr>
              <tr><td>Waiting for settlement</td><td className="text-right">{usd(t.by_buyer.pending_usd)}</td><td>Filed, not charged yet. Not paid.</td></tr>
              <tr><td>Not payable</td><td className="text-right">{usd(t.by_buyer.not_payable_usd)}</td><td>Closed without a charge. {Object.keys(op.payout.not_payable_reasons).slice(0, 3).join("; ")}</td></tr>
              <tr>
                <td>Unattributed</td>
                <td className="text-right">{usd(t.by_buyer.unattributed_usd)}</td>
                <td>
                  No proven buyer. Not counted as revenue.
                  {(Object.entries(t.unattributed_reasons) as [UnattributedReason, number][]).map(([k, v]) => (
                    <span key={k} className="block">{usd(v)}: {REASONS[k]}</span>
                  ))}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <div className="space-y-1 text-xs">
        <h3 className="font-bold text-sm">Settled credits and payout</h3>
        {t.settled ? (
          <p>
            Infernet credited your nodes {usd(t.settled.net_usd)} after a fee of {usd(t.settled.fee_usd)}. Of that, {usd(t.settled.own_usd)} was paid by your own account{doc.account.house ? " or another house account" : ""}{" "}
            (not revenue) and {usd(t.settled.payer_not_reported_usd)} has no reported payer (shown, not counted as revenue).
          </p>
        ) : (
          <p>Settled credits are not available for this window.</p>
        )}
        <p>
          {op.payout.coinpay_connected ? "Payouts go to your CoinPay account." : "Payouts are not set up. Connect CoinPay on your account page."}{" "}
          Credited and not yet paid out: {op.payout.credited_not_paid_out_usd === null ? "not known" : usd(op.payout.credited_not_paid_out_usd)} (whole account, not this window). Waiting for
          settlement: {usd(op.payout.pending_usd)}. Not payable: {usd(op.payout.not_payable_usd)}. Payout history is not available on this page, so nothing here is stated as paid out.
        </p>
      </div>

      <NodesTable nodes={op.nodes} onSaved={onSaved} />
    </section>
  );
}

function NodesTable({ nodes, onSaved }: { nodes: NodePnl[]; onSaved: () => void }) {
  const [editing, setEditing] = useState<string | null>(null);
  return (
    <div className="space-y-2">
      <h3 className="font-bold">Per node</h3>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[820px] text-xs [&_td]:px-1 [&_td]:py-1 [&_th]:px-1">
          <thead>
            <tr>
              <th className="text-left font-normal">node</th>
              <th className="text-right font-normal">jobs</th>
              <th className="text-right font-normal">busy hours</th>
              <th className="text-right font-normal">credited</th>
              <th className="text-right font-normal">customer revenue</th>
              <th className="text-right font-normal">own and house usage</th>
              <th className="text-right font-normal">unattributed</th>
              <th className="text-right font-normal">fee</th>
              <th className="text-right font-normal">cost</th>
              <th className="text-right font-normal">profit or loss</th>
              <th className="text-left font-normal pl-3">cost entered</th>
            </tr>
          </thead>
          <tbody>
            {nodes.map((n) => (
              <tr key={n.node} className="border-t border-[var(--color-rule)] align-top">
                <td>
                  {n.label ?? n.node}
                  <span className="block opacity-80">{n.node}{n.verified ? "" : " · link not proven"}</span>
                </td>
                <td className="text-right">{n.jobs.toLocaleString()}</td>
                <td className="text-right">{n.busy_hours.toFixed(1)}</td>
                <td className="text-right">{usd(n.credited_usd)}</td>
                <td className="text-right">{usd(n.by_buyer.customer_usd)}</td>
                <td className="text-right">{usd(n.own_house_usage_usd)}</td>
                <td className="text-right">{usd(n.by_buyer.unattributed_usd)}</td>
                <td className="text-right">{usd(n.fee_usd)}</td>
                <td className="text-right">{n.cost.set ? usd(n.cost.window_usd) : "cost not set"}</td>
                <td className={`text-right ${n.profit_loss_usd !== null && n.profit_loss_usd < 0 ? "text-[var(--color-warn)]" : ""}`}>
                  {n.profit_loss_usd === null ? "not counted" : n.profit_loss_usd < 0 ? `loss ${usd(-n.profit_loss_usd)}` : usd(n.profit_loss_usd)}
                </td>
                <td className="pl-3">
                  {editing === n.node ? (
                    <CostForm
                      node={n}
                      onDone={(saved) => {
                        setEditing(null);
                        if (saved) onSaved();
                      }}
                    />
                  ) : (
                    <>
                      {n.cost.set ? (
                        <span>
                          {usd(n.cost.per_month_usd)} a month{n.cost.note ? `, ${n.cost.note}` : ""}
                        </span>
                      ) : (
                        <span>cost not set</span>
                      )}{" "}
                      <button type="button" className="!border border-[var(--color-rule)] px-2" onClick={() => setEditing(n.node)} aria-label={`set the cost of ${n.label ?? n.node}`}>
                        {n.cost.set ? "edit" : "set"}
                      </button>
                    </>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="text-xs">
        Cost is the monthly figure spread over a 730 hour month, plus the hourly rate if you set one, for every hour of the window whether the node was busy or not. A node with no cost entered is left
        out of profit and loss. It is not treated as free.
      </p>
    </div>
  );
}

function CostForm({ node, onDone }: { node: NodePnl; onDone: (saved: boolean) => void }) {
  const [monthly, setMonthly] = useState(node.cost.monthly_usd === null ? "" : String(node.cost.monthly_usd));
  const [hourly, setHourly] = useState(node.cost.hourly_usd === null ? "" : String(node.cost.hourly_usd));
  const [note, setNote] = useState(node.cost.note ?? "");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const input = "w-24 bg-[var(--color-bg)] !border border-[var(--color-rule)] px-1 text-[var(--color-fg)]";
  return (
    <form
      className="space-y-1"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setErr(null);
        try {
          await call("/api/v1/earnings/costs", {
            method: "PUT",
            body: JSON.stringify({ nodes: [{ node: node.node, monthly_usd: monthly.trim() === "" ? null : monthly, hourly_usd: hourly.trim() === "" ? null : hourly, note: note.trim() || null }] }),
          });
          onDone(true);
        } catch (e2) {
          setErr(e2 instanceof Error ? e2.message : String(e2));
        } finally {
          setBusy(false);
        }
      }}
    >
      <label className="block">
        monthly cost, USD <input className={input} inputMode="decimal" value={monthly} onChange={(e) => setMonthly(e.target.value)} placeholder="63" />
      </label>
      <label className="block">
        hourly rate, USD (optional) <input className={input} inputMode="decimal" value={hourly} onChange={(e) => setHourly(e.target.value)} />
      </label>
      <label className="block">
        note (optional) <input className={`${input} w-40`} maxLength={200} value={note} onChange={(e) => setNote(e.target.value)} placeholder="rent, power, hardware" />
      </label>
      <span className="flex gap-2">
        <button type="submit" disabled={busy} className="!border border-[var(--color-accent)] accent px-2">save</button>
        <button type="button" className="!border border-[var(--color-rule)] px-2" onClick={() => onDone(false)}>cancel</button>
      </span>
      {err && <span className="block text-[var(--color-warn)]" role="alert">{err}</span>}
    </form>
  );
}

// ── buyer ────────────────────────────────────────────────────────────────────

function Buyer({ doc }: { doc: EarningsDoc }) {
  const b = doc.buyer;
  if (!b.active) {
    return (
      <section className="space-y-2" aria-labelledby="buy-h">
        <h2 id="buy-h" className="text-lg font-bold">Buyer</h2>
        <p>
          No spend on this account. To buy compute, <a href="/checkout">add credit</a>, then use <a href="/chat">chat</a>, the API or <a href="/rent">rentals</a>. What you spend will show here by
          service.
        </p>
      </section>
    );
  }
  return (
    <section className="space-y-4" aria-labelledby="buy-h">
      <h2 id="buy-h" className="text-lg font-bold">Buyer</h2>
      <ul className="gallery-grid subgrid-cards" style={{ ["--card-rows" as string]: 3 }} aria-label="spend">
        <Tile k="Spent in this window" v={b.total_spend_usd === null ? usd(b.spend.recorded_usd) : usd(b.total_spend_usd)} sub={b.total_spend_usd === null ? "Charges recorded by kind only. Chat and API inference is not included." : "Every charge to your balance."} />
        <Tile k="Paid to your own nodes" v={usd(b.spend.to_own_nodes_usd)} sub="Comes back to you as a credit, less the fee." />
        <Tile k="Top-ups in this window" v={b.topups_usd === null ? "not known" : usd(b.topups_usd)} sub="Credit you added." />
        <Tile k="Balance now" v={b.balance ? usd(b.balance.total_spendable_usd) : "not known"} sub={b.balance?.earned_spendable_usd ? `Includes ${usd(b.balance.earned_spendable_usd)} your nodes earned.` : "What you can spend."} />
      </ul>
      {b.spend.by_service.length > 0 || (b.unitemised_usd ?? 0) > 0 ? (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[480px] text-xs [&_td]:px-1 [&_td]:py-1 [&_th]:px-1">
            <thead>
              <tr>
                <th className="text-left font-normal">service</th>
                <th className="text-right font-normal">charges</th>
                <th className="text-right font-normal">spent</th>
                <th className="text-right font-normal">of which to your own nodes</th>
              </tr>
            </thead>
            <tbody className="[&_tr]:border-t [&_tr]:border-[var(--color-rule)]">
              {b.spend.by_service.map((s) => (
                <tr key={s.service}>
                  <td>{s.label}<span className="block opacity-80">{Object.keys(s.kinds).join(", ")}</span></td>
                  <td className="text-right">{s.charges.toLocaleString()}</td>
                  <td className="text-right">{usd(s.usd)}</td>
                  <td className="text-right">{usd(s.to_own_nodes_usd)}</td>
                </tr>
              ))}
              {(b.unitemised_usd ?? 0) > 0 && (
                <tr>
                  <td>Chat and API inference, and anything else billed on Infernet directly</td>
                  <td className="text-right">not itemised</td>
                  <td className="text-right">{usd(b.unitemised_usd)}</td>
                  <td className="text-right">not known</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="text-xs">No charges recorded by service in this window.</p>
      )}
      <p className="text-xs">
        {b.spend.recorded_since ? `Charges are recorded by service from ${new Date(b.spend.recorded_since).toLocaleDateString()}.` : "No charge has been recorded by service yet."} Earlier charges and chat
        inference appear only in the total, when the balance ledger reaches back that far.
      </p>
      {b.free_allowances.length > 0 && (
        <p className="text-xs">Free allowances used: {b.free_allowances.map((f) => `${f.label} ${f.used.toLocaleString()} ${f.unit}`).join(", ")}.</p>
      )}
    </section>
  );
}

function Both({ doc }: { doc: EarningsDoc }) {
  const c = doc.combined!;
  return (
    <section className="space-y-2" aria-labelledby="both-h">
      <h2 id="both-h" className="text-lg font-bold">Operator and buyer together</h2>
      <p>
        Net position:{" "}
        <b className={c.net_usd !== null && c.net_usd < 0 ? "text-[var(--color-warn)]" : ""}>{c.net_usd === null ? "not known until a node cost is set" : c.net_usd < 0 ? `loss ${usd(-c.net_usd)}` : usd(c.net_usd)}</b>
      </p>
      <p className="text-xs">
        Operator {c.operator_net_usd !== null && c.operator_net_usd < 0 ? `loss (${usd(-c.operator_net_usd)})` : `profit (${usd(c.operator_net_usd)})`} minus what you spent with others ({usd(c.external_spend_usd)}). The {usd(c.own_node_spend_usd)} you paid your own nodes is not counted as
        revenue or as spend. Only the fee on it ({usd(c.own_node_fee_usd)}) is gone.{c.spend_complete ? "" : " Spend here covers only charges recorded by service."}
      </p>
    </section>
  );
}
