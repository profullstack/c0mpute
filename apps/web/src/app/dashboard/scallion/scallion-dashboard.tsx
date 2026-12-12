"use client";

import { useEffect, useState } from "react";

// Mirrors GET /api/v1/scallion/stats (kept loose: this is a client file).
type Allowance = {
  allowed: boolean;
  unlimited: boolean;
  grant_bytes: number | null;
  free_bytes_month: number;
  free_left_bytes: number;
  used_bytes_month: number;
  paid_bytes_month: number;
  spent_usd_month: number;
  usd_per_gb: number;
  balance_usd: number | null;
  shares: { guard: number; middle: number; exit: number };
  house_fee_pct: number;
  month: string;
  top_up: string;
  reason?: string;
};
type Day = { day: string; bytes: number; free_bytes: number; paid_bytes: number; spent_usd: number };
type Report = { at: string; source: string; status: string; bytes: number; paid_bytes: number; charged_usd: number };
type RelayRow = { peer: string; role: string; carried_bytes: number; paid_bytes: number; gross_usd: number; earned_usd: number };
type Stats = {
  allowance: Allowance;
  daily: Day[];
  recent: Report[];
  total: { bytes: number; spent_usd: number };
  relays: { node_count: number; peers: RelayRow[]; daily: { day: string; earned_usd: number; carried_bytes: number }[]; earned_usd_month: number; earned_usd_total: number; carried_bytes_month: number };
};

const GIB = 2 ** 30;
function size(b: number): string {
  if (b >= GIB) return `${(b / GIB).toFixed(b >= 100 * GIB ? 0 : 2)} GB`;
  if (b >= 2 ** 20) return `${(b / 2 ** 20).toFixed(1)} MB`;
  if (b >= 1024) return `${(b / 1024).toFixed(0)} KB`;
  return `${b} B`;
}
const money = (u: number) => `$${u < 1 ? u.toFixed(4) : u.toFixed(2)}`;
const short = (p: string) => `${p.slice(0, 8)}…${p.slice(-6)}`;

function Tile({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div className="!border border-[var(--color-rule)] px-4 py-3 space-y-1">
      <div className="text-xs text-[var(--color-dim)]">{label}</div>
      <div className="text-xl font-bold">{value}</div>
      {note ? <div className="text-xs text-[var(--color-dim)]">{note}</div> : null}
    </div>
  );
}

/** 30 daily bars, free part and paid part stacked. */
function UsageBars({ days }: { days: Day[] }) {
  const byDay = new Map(days.map((d) => [d.day, d]));
  const today = new Date();
  const cols = Array.from({ length: 30 }, (_, i) => {
    const d = new Date(today.getTime() - (29 - i) * 86_400_000).toISOString().slice(0, 10);
    return byDay.get(d) ?? { day: d, bytes: 0, free_bytes: 0, paid_bytes: 0, spent_usd: 0 };
  });
  const max = Math.max(1, ...cols.map((c) => c.bytes));
  return (
    <div className="space-y-2">
      <div className="flex items-end gap-[3px] h-32" role="img" aria-label="Scallion usage per day, last 30 days">
        {cols.map((c) => (
          <div key={c.day} className="flex-1 flex flex-col justify-end h-full" title={`${c.day}: ${size(c.bytes)} (${size(c.paid_bytes)} paid, ${money(c.spent_usd)})`}>
            <div style={{ height: `${(c.paid_bytes / max) * 100}%`, background: "var(--color-accent)" }} />
            <div style={{ height: `${(c.free_bytes / max) * 100}%`, background: "var(--color-rule)" }} />
          </div>
        ))}
      </div>
      <div className="flex justify-between text-xs text-[var(--color-dim)]">
        <span>{cols[0].day}</span>
        <span>
          <span className="inline-block w-3 h-3 align-middle mr-1" style={{ background: "var(--color-rule)" }} />free{" "}
          <span className="inline-block w-3 h-3 align-middle mx-1" style={{ background: "var(--color-accent)" }} />paid
        </span>
        <span>today</span>
      </div>
    </div>
  );
}

export function ScallionDashboard() {
  const [s, setS] = useState<Stats | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [signedOut, setSignedOut] = useState(false);

  useEffect(() => {
    let live = true;
    const load = async () => {
      try {
        const r = await fetch("/api/v1/scallion/stats", { cache: "no-store" });
        if (r.status === 401) return live && setSignedOut(true);
        const body = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(body?.error?.message || `HTTP ${r.status}`);
        if (live) {
          setS(body as Stats);
          setError(null);
        }
      } catch (e) {
        if (live) setError(e instanceof Error ? e.message : String(e));
      }
    };
    void load();
    const t = setInterval(load, 30_000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, []);

  if (signedOut) {
    return (
      <p>
        <a href="/signin?next=/dashboard/scallion">Sign in</a> to see your Scallion usage.
      </p>
    );
  }
  if (error && !s) return <p className="text-[var(--color-dim)]">{error}</p>;
  if (!s) return <p className="text-[var(--color-dim)]">loading…</p>;

  const a = s.allowance;
  const freeUsed = Math.min(a.used_bytes_month, a.free_bytes_month);
  const pct = a.free_bytes_month ? Math.round((freeUsed / a.free_bytes_month) * 100) : 100;
  const total = a.shares.guard + a.shares.middle + a.shares.exit;
  const keep = (share: number) => (a.usd_per_gb * (share / total) * (1 - a.house_fee_pct / 100)).toFixed(4);

  return (
    <div className="space-y-10">
      {!a.allowed ? (
        <div className="!border border-[var(--color-accent)] px-4 py-3">
          <strong>Scallion is paused for this account.</strong> {a.reason}{" "}
          <a href={a.top_up}>Top up your balance</a> and the client picks up again within a minute.
        </div>
      ) : null}

      <section className="space-y-4">
        <h2 className="text-lg font-bold">this month ({a.month})</h2>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          <Tile label="used" value={size(a.used_bytes_month)} note={a.unlimited ? "unmetered account" : undefined} />
          <Tile label="free left" value={a.unlimited ? "unlimited" : size(a.free_left_bytes)} note={`of ${size(a.free_bytes_month)} free a month`} />
          <Tile label="paid" value={size(a.paid_bytes_month)} note={`${money(a.spent_usd_month)} at ${money(a.usd_per_gb)}/GB`} />
          <Tile
            label="balance"
            value={a.balance_usd == null ? "none" : money(a.balance_usd)}
            note={a.unlimited ? undefined : a.grant_bytes ? `buys ${size(Math.max(0, a.grant_bytes - a.free_left_bytes))} more` : "top up to keep going"}
          />
        </div>
        {!a.unlimited ? (
          <div className="space-y-1">
            <div className="h-2 w-full" style={{ background: "var(--color-rule)" }} role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label="free allowance used">
              <div className="h-2" style={{ width: `${pct}%`, background: "var(--color-accent)" }} />
            </div>
            <div className="text-xs text-[var(--color-dim)]">
              {pct}% of the free allowance used. <a href={a.top_up}>top up</a>
            </div>
          </div>
        ) : null}
      </section>

      <section className="space-y-4">
        <h2 className="text-lg font-bold">last 30 days</h2>
        <UsageBars days={s.daily} />
        <p className="text-xs text-[var(--color-dim)]">
          all time: {size(s.total.bytes)} carried, {money(s.total.spent_usd)} spent
        </p>
      </section>

      <section className="space-y-3">
        <h2 className="text-lg font-bold">recent sessions</h2>
        {s.recent.length === 0 ? (
          <p className="text-[var(--color-dim)]">
            Nothing yet. Start the client with <code>c0mpute scallion start</code> (signed in with <code>c0mpute login</code>), or connect a device to an OpenVPN gateway you run.
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-left text-[var(--color-dim)]">
                <tr>
                  <th className="py-1 pr-4">when</th>
                  <th className="py-1 pr-4">via</th>
                  <th className="py-1 pr-4">carried</th>
                  <th className="py-1 pr-4">paid</th>
                  <th className="py-1 pr-4">charged</th>
                  <th className="py-1">status</th>
                </tr>
              </thead>
              <tbody>
                {s.recent.map((r) => (
                  <tr key={r.at + r.bytes} className="border-t border-[var(--color-rule)]">
                    <td className="py-1 pr-4">{new Date(r.at).toLocaleString()}</td>
                    <td className="py-1 pr-4">{r.source}</td>
                    <td className="py-1 pr-4">{size(r.bytes)}</td>
                    <td className="py-1 pr-4">{size(r.paid_bytes)}</td>
                    <td className="py-1 pr-4">{money(r.charged_usd)}</td>
                    <td className="py-1">{r.status}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="space-y-3">
        <h2 className="text-lg font-bold">your relays</h2>
        <p className="text-sm text-[var(--color-dim)]">
          Relays earn from paid gigabytes: guard and middle {a.shares.guard} share each, exit {a.shares.exit} (exits earn double). After the {a.house_fee_pct}% house fee
          that is ${keep(a.shares.guard)}/GB for a guard or middle and ${keep(a.shares.exit)}/GB for an exit. Free gigabytes pay nobody.
        </p>
        {s.relays.node_count === 0 ? (
          <p className="text-[var(--color-dim)]">
            No linked nodes. Link one with <code>c0mpute node link</code>, then <code>c0mpute scallion exit on</code> to earn double as an exit.
          </p>
        ) : (
          <>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
              <Tile label="earned this month" value={money(s.relays.earned_usd_month)} />
              <Tile label="carried this month" value={size(s.relays.carried_bytes_month)} />
              <Tile label="earned all time" value={money(s.relays.earned_usd_total)} note={`${s.relays.node_count} linked node${s.relays.node_count === 1 ? "" : "s"}`} />
            </div>
            {s.relays.peers.length === 0 ? (
              <p className="text-[var(--color-dim)]">Your nodes have not carried client traffic yet. A relay carries once <code>[scallion] carry = true</code> is set.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead className="text-left text-[var(--color-dim)]">
                    <tr>
                      <th className="py-1 pr-4">node</th>
                      <th className="py-1 pr-4">as</th>
                      <th className="py-1 pr-4">carried</th>
                      <th className="py-1 pr-4">paid GB</th>
                      <th className="py-1">earned</th>
                    </tr>
                  </thead>
                  <tbody>
                    {s.relays.peers.map((p) => (
                      <tr key={p.peer + p.role} className="border-t border-[var(--color-rule)]">
                        <td className="py-1 pr-4 font-mono" title={p.peer}>{short(p.peer)}</td>
                        <td className="py-1 pr-4">{p.role}</td>
                        <td className="py-1 pr-4">{size(p.carried_bytes)}</td>
                        <td className="py-1 pr-4">{size(p.paid_bytes)}</td>
                        <td className="py-1">{money(p.earned_usd)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
      </section>
    </div>
  );
}
