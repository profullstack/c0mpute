"use client";

import { useEffect, useState } from "react";
import type { Desk, DeskRental } from "@/lib/gpu-cloud/desk";
import type { Listing } from "@/lib/auto-earn/listings";

const usd = (n: number) => `${n < 0 ? "-" : ""}$${Math.abs(n).toFixed(Math.abs(n) < 1 && n !== 0 ? 3 : 2)}`;
const BOX = "!border border-[var(--color-rule)]";
const TABLE = "w-full text-xs [&_td]:px-1 [&_td]:py-1 [&_th]:px-1 [&_th]:py-1 [&_th]:font-normal [&_th]:text-left [&_tbody_tr]:border-t [&_tbody_tr]:border-[var(--color-rule)]";
const EVERY_MS = 10_000;
const short = (n: string) => (n.length > 12 ? n.slice(-8) : n);

/** "updated 4 s ago", ticking, so a board that stopped is seen to have stopped. */
function Freshness({ at, failed }: { at: number | null; failed: boolean }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  if (at === null) return <span className="comment">// loading</span>;
  const s = Math.max(0, Math.round((now - at) / 1000));
  const live = !failed && s < 45;
  return (
    <span className="text-xs">
      <span aria-hidden="true" className={live ? "accent" : "text-red-400"}>
        ●
      </span>{" "}
      {live ? "live" : "not updating"} · updated {s} s ago
    </span>
  );
}

function RentalLine({ r }: { r: DeskRental }) {
  return (
    <li>
      <b>{r.gpu}</b> on {r.provider}: {r.status}, {usd(r.price_usd_per_hour)}/h, {usd(r.profit_usd_per_hour)}/h profit{r.own ? " (your own rental, not a sale)" : ""}
    </li>
  );
}

/** What is being bought, sold and earned right now. `refresh` re-reads the page's own status on the same beat. */
export function LiveBoard({ selling, refresh }: { selling: Listing[]; refresh: () => Promise<void> }) {
  const [desk, setDesk] = useState<Desk | null>(null);
  const [at, setAt] = useState<number | null>(null);
  const [failed, setFailed] = useState(false);
  const [all, setAll] = useState(false);

  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const beat = async () => {
      if (!document.hidden) {
        try {
          const [res] = await Promise.all([fetch("/api/v1/auto-earn/live", { cache: "no-store" }), refresh()]);
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const body = (await res.json()) as { gpu: Desk | null };
          if (stopped) return;
          setDesk(body.gpu);
          setAt(Date.now());
          setFailed(false);
        } catch {
          if (!stopped) setFailed(true);
        }
      }
      if (!stopped) timer = setTimeout(beat, EVERY_MS);
    };
    void beat();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [refresh]);

  const t = desk?.totals_30d;
  const rows = desk ? (all ? desk.rows : desk.rows.slice(0, 10)) : [];
  return (
    <section aria-label="Live board" className="space-y-6">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-lg font-bold">Live</h2>
        <Freshness at={at} failed={failed} />
      </div>

      {desk && t && (
        <div className="space-y-3">
          <h3 className="font-bold">GPU arbitrage</h3>
          <p className="text-sm">
            {desk.offers} GPUs on Vast.ai and other clouds can be resold right now. A customer pays first, then the GPU is rented, so nothing is spent until something sells.
          </p>
          <dl className="grid grid-cols-2 sm:grid-cols-5 gap-3 text-sm">
            {(
              [
                ["rented now", String(desk.running.length)],
                ["sold, 30 days", String(t.rentals)],
                ["customers paid", usd(t.sales_usd)],
                ["GPUs cost us", usd(t.cost_usd)],
                ["profit", usd(t.profit_usd)],
              ] as const
            ).map(([label, value]) => (
              <div key={label} className={`${BOX} p-3`}>
                <dt className="comment">{label}</dt>
                <dd className="text-xl">{value}</dd>
              </div>
            ))}
          </dl>
          {desk.running.length > 0 && (
            <ul className="text-sm space-y-1">
              {desk.running.map((r) => (
                <RentalLine key={r.id} r={r} />
              ))}
            </ul>
          )}
          {rows.length > 0 ? (
            <div className="overflow-x-auto">
              <table className={`${TABLE} min-w-[520px]`}>
                <thead>
                  <tr>
                    <th scope="col">GPU</th>
                    <th scope="col">cheapest at</th>
                    <th scope="col" className="!text-right">costs us/h</th>
                    <th scope="col" className="!text-right">sells for/h</th>
                    <th scope="col" className="!text-right">profit/h</th>
                    <th scope="col" className="!text-right">offers</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r.gpu}>
                      <th scope="row">
                        {r.gpu} {r.gpu_ram_gb ? <span className="comment">{Math.round(r.gpu_ram_gb)} GB</span> : null}
                      </th>
                      <td>{r.provider}</td>
                      <td className="text-right">{usd(r.cost_usd_per_hour)}</td>
                      <td className="text-right">{usd(r.price_usd_per_hour)}</td>
                      <td className="text-right accent">{usd(r.profit_usd_per_hour)}</td>
                      <td className="text-right">{r.offers}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="text-sm">No provider has a GPU we can resell right now.</p>
          )}
          {desk.rows.length > 10 && (
            <button type="button" className={`${BOX} px-2 py-1 text-xs`} onClick={() => setAll(!all)}>
              {all ? "show the best 10" : `show all ${desk.rows.length}`}
            </button>
          )}
          <p className="text-sm">
            Customers rent these at <a href="/rent/gpu">c0mpute.com/rent/gpu</a>.
          </p>
        </div>
      )}

      <div className="space-y-2">
        <h3 className="font-bold">CPU for sale on other marketplaces</h3>
        {selling.length === 0 ? (
          <p className="text-sm">None of your nodes is listed right now.</p>
        ) : (
          <ul className="text-sm space-y-1">
            {selling.map((o) => (
              <li key={`${o.node}:${o.market}:${o.resource}`}>
                <b>{short(o.node)}</b>: {o.resource} on {o.market} at {usd(o.ask_micros / 1e6)}/h
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
