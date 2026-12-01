"use client";

import { useCallback, useEffect, useState } from "react";

type Finding = { severity: "high" | "medium" | "low"; title: string; detail: string; fix: string | null };
type Run = { id: string; status: string; started_at: string; paid_usd: number; findings: Finding[]; report: string | null; error: string | null };
type Dba = { id: string; name: string; status: string; database: string; cadence: string; cap_usd: number; spent_usd: number; next_run_at: string | null; error: string | null; runs: Run[] };
type ApiError = { message?: string; code?: string; top_up_url?: string };

const card = "border border-[var(--color-rule)] bg-[var(--color-card)] rounded-lg p-4 sm:p-5 space-y-3";
const btn = "border border-[var(--color-accent)] px-3 py-1.5 accent hover:bg-[var(--color-accent-dim)] disabled:opacity-50";
const quiet = "border border-[var(--color-rule)] px-3 py-1.5 text-[var(--color-dim)] hover:text-[var(--color-fg)] disabled:opacity-50";
const field = "w-full bg-transparent border border-[var(--color-rule)] px-2 py-1 text-sm";
const money = (n: number) => `$${n > 0 && n < 0.01 ? n.toFixed(4) : n.toFixed(2)}`;
const when = (s: string | null) => (s ? `${s.replace("T", " ").slice(0, 16)} UTC` : "-");
const SEV: Record<string, string> = { high: "text-[var(--color-warn,#e0a040)]", medium: "accent", low: "text-[var(--color-dim)]" };

/** Add a database and read what the dbadmin found. */
export function DbadminPanel() {
  const [list, setList] = useState<Dba[] | null | undefined>(undefined);
  const [open, setOpen] = useState<Record<string, Dba>>({});
  const [url, setUrl] = useState("");
  const [goals, setGoals] = useState("");
  const [cadence, setCadence] = useState<"daily" | "weekly">("weekly");
  const [cap, setCap] = useState(2);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<ApiError | null>(null);

  const load = useCallback(async () => {
    const r = await fetch("/api/v1/dbadmins", { cache: "no-store" });
    if (r.status === 401) return setList(null);
    if (r.ok) setList(((await r.json()) as { data: Dba[] }).data);
  }, []);
  const detail = useCallback(async (id: string) => {
    const r = await fetch(`/api/v1/dbadmins/${id}`, { cache: "no-store" });
    if (r.ok) {
      const d = ((await r.json()) as { dbadmin: Dba }).dbadmin;
      setOpen((o) => ({ ...o, [id]: d }));
    }
  }, []);
  useEffect(() => {
    load();
    const t = setInterval(load, 30_000);
    return () => clearInterval(t);
  }, [load]);

  const create = async () => {
    setBusy(true);
    setErr(null);
    const r = await fetch("/api/v1/dbadmins", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ url, goals, cadence, cap_usd: cap }) });
    const d = (await r.json().catch(() => ({}))) as { dbadmin?: Dba; error?: ApiError };
    setBusy(false);
    if (!r.ok) return setErr(d.error ?? { message: "could not add it" });
    setUrl("");
    setGoals("");
    load();
    if (d.dbadmin) detail(d.dbadmin.id);
  };

  const control = async (id: string, body: Record<string, unknown>) => {
    setErr(null);
    const r = await fetch(`/api/v1/dbadmins/${id}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const d = (await r.json().catch(() => ({}))) as { dbadmin?: Dba; error?: ApiError };
    if (!r.ok) return setErr(d.error ?? { message: "failed" });
    if (d.dbadmin) setOpen((o) => ({ ...o, [id]: d.dbadmin! }));
    load();
  };

  if (list === undefined) return <p className="text-sm text-[var(--color-dim)]">loading…</p>;
  if (list === null)
    return (
      <section className={card}>
        <p className="text-sm">
          Sign in to rent a dbadmin: it is paid from your c0mpute balance. <a href="/signin?next=/rent/dbadmin">sign in with CoinPay</a>
        </p>
      </section>
    );

  return (
    <div className="space-y-6">
      <section className={card}>
        <h2 className="font-bold">add a database</h2>
        <label className="block text-sm space-y-1">
          <span>Connection URL (read-only role)</span>
          <input type="password" autoComplete="off" spellCheck={false} placeholder="postgres://c0mpute_dba:…@db.example.com:5432/yourdb?sslmode=require" value={url} onChange={(e) => setUrl(e.target.value)} className={field} />
        </label>
        <label className="block text-sm space-y-1">
          <span>What matters (optional)</span>
          <input value={goals} onChange={(e) => setGoals(e.target.value)} placeholder="checkout is slow; disk keeps growing" className={field} />
        </label>
        <div className="grid grid-cols-2 gap-3">
          <label className="text-sm space-y-1">
            <span>How often</span>
            <select value={cadence} onChange={(e) => setCadence(e.target.value as "daily" | "weekly")} className={field}>
              <option value="weekly">weekly</option>
              <option value="daily">daily</option>
            </select>
          </label>
          <label className="text-sm space-y-1">
            <span>Total spend cap (USD)</span>
            <input type="number" min={0.25} max={200} step={0.25} value={cap} onChange={(e) => setCap(Number(e.target.value))} className={field} />
          </label>
        </div>
        {err && (
          <p className="text-sm text-[var(--color-warn,#e0a040)]">
            {err.message} {err.top_up_url && <a href={err.top_up_url}>top up</a>}
          </p>
        )}
        <button className={btn} disabled={busy || !url} onClick={create}>
          {busy ? "adding…" : "rent a dbadmin"}
        </button>
      </section>

      {list.map((x) => {
        const d = open[x.id] ?? x;
        const last = d.runs[0];
        return (
          <section key={x.id} className={card}>
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h2 className="font-bold">{d.name}</h2>
              <span className="text-xs text-[var(--color-dim)]">
                {d.status} · {d.cadence} · {money(d.spent_usd)} of {money(d.cap_usd)} · next {when(d.next_run_at)}
              </span>
            </div>
            <p className="text-xs text-[var(--color-dim)] break-all">{d.database}</p>
            {d.error && <p className="text-sm text-[var(--color-warn,#e0a040)]">{d.error}</p>}
            <div className="flex flex-wrap gap-2 text-sm">
              {d.status === "active" && (
                <button className={quiet} onClick={() => control(x.id, { action: "run" })}>
                  check now
                </button>
              )}
              {d.status === "active" && (
                <button className={quiet} onClick={() => control(x.id, { action: "pause" })}>
                  pause
                </button>
              )}
              {(d.status === "paused" || d.status === "capped") && (
                <button className={quiet} onClick={() => control(x.id, { action: "resume" })}>
                  resume
                </button>
              )}
              {d.status !== "stopped" && (
                <button className={quiet} onClick={() => confirm("Stop for good and delete the saved URL?") && control(x.id, { action: "stop" })}>
                  stop
                </button>
              )}
              {!open[x.id] && (
                <button className={quiet} onClick={() => detail(x.id)}>
                  show checks
                </button>
              )}
            </div>
            {last && (
              <div className="space-y-2 border-t border-[var(--color-rule)] pt-3">
                <p className="text-xs text-[var(--color-dim)]">
                  last check {when(last.started_at)} · {last.status} · paid {money(last.paid_usd)}
                </p>
                {last.findings.length > 0 && (
                  <ul className="text-sm space-y-2">
                    {last.findings.map((f, i) => (
                      <li key={i}>
                        <span className={`text-xs uppercase ${SEV[f.severity]}`}>{f.severity}</span> {f.title}
                        <br />
                        <span className="text-xs text-[var(--color-dim)]">{f.detail}</span>
                        {f.fix && <pre className="text-xs overflow-x-auto p-2 mt-1 border border-[var(--color-rule)]">{f.fix}</pre>}
                      </li>
                    ))}
                  </ul>
                )}
                {last.report && <pre className="text-xs whitespace-pre-wrap leading-5">{last.report}</pre>}
              </div>
            )}
          </section>
        );
      })}
    </div>
  );
}
