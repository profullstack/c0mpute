"use client";

import { useCallback, useEffect, useState } from "react";

type CostLine = { item: string; detail: string; cost_usd: number };
type Step = { at: string; step: string; detail: string };
type Deploy = { site: string; status: string; url: string | null; error: string | null };
type Run = {
  id: string;
  kind: string;
  instruction: string | null;
  status: string;
  started_at: string;
  costs: CostLine[];
  cost_usd: number;
  total_usd: number;
  paid_usd: number;
  charged: boolean;
  charge_error: string | null;
  steps: Step[];
  tests: { ran: boolean; passed: boolean; output: string; problems: string[] } | null;
  deploy: Deploy | null;
  report: string | null;
  error: string | null;
};
type Builder = {
  id: string;
  name: string;
  status: string;
  running: boolean;
  queued: boolean;
  site: string;
  url: string | null;
  deploy: Deploy | null;
  description: string;
  plan: { title: string; summary: string; files: { path: string; purpose: string }[] } | null;
  files: { path: string; bytes: number }[];
  repo: { pull: string; push: string };
  cap_usd: number;
  spent_usd: number;
  cost_usd: number;
  error: string | null;
  runs: Run[];
};
type ApiError = { message?: string; code?: string; top_up_url?: string };
export type Prefill = { description: string; name: string; surfaces: string[]; modules: string[] };

const card = "border border-[var(--color-rule)] bg-[var(--color-card)] rounded-lg p-4 sm:p-5 space-y-3";
const btn = "border border-[var(--color-accent)] px-3 py-1.5 accent hover:bg-[var(--color-accent-dim)] disabled:opacity-50";
const quiet = "border border-[var(--color-rule)] px-3 py-1.5 text-[var(--color-dim)] hover:text-[var(--color-fg)] disabled:opacity-50";
const input = "w-full bg-transparent border border-[var(--color-rule)] px-2 py-1 text-sm";
const money = (n: number) => `$${n > 0 && n < 0.01 ? n.toFixed(4) : n.toFixed(2)}`;
const when = (s: string | null) => (s ? `${s.replace("T", " ").slice(0, 16)} UTC` : "-");

/** Rent a builder and watch it work. */
export function BuilderPanel({ next, prefill }: { next: string; prefill: Prefill }) {
  const [list, setList] = useState<Builder[] | null | undefined>(undefined);
  const [open, setOpen] = useState<Record<string, Builder>>({});
  const [description, setDescription] = useState(prefill.description);
  const [name, setName] = useState(prefill.name);
  const [cap, setCap] = useState(5);
  const [change, setChange] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<ApiError | null>(null);
  // Back here after sign-in with the profullstack.com prefill intact.
  const qs = new URLSearchParams(
    Object.entries({ describe: prefill.description, name: prefill.name, surfaces: prefill.surfaces.join(","), modules: prefill.modules.join(",") }).filter(([, v]) => v),
  ).toString();
  const back = qs ? `${next}?${qs}` : next;
  const stack = prefill.surfaces.length || prefill.modules.length ? { name: prefill.name || undefined, surfaces: prefill.surfaces, modules: prefill.modules } : null;

  const load = useCallback(async () => {
    const r = await fetch("/api/v1/builders", { cache: "no-store" });
    if (r.status === 401) return setList(null);
    if (r.ok) setList(((await r.json()) as { data: Builder[] }).data);
  }, []);
  const detail = useCallback(async (id: string) => {
    const r = await fetch(`/api/v1/builders/${id}`, { cache: "no-store" });
    if (r.ok) {
      const b = ((await r.json()) as { builder: Builder }).builder;
      setOpen((o) => ({ ...o, [id]: b }));
    }
  }, []);
  useEffect(() => {
    load();
  }, [load]);
  // While something is building, refresh every 10 s (open cards too, for the steps).
  const working = list?.some((b) => b.running || b.queued);
  useEffect(() => {
    if (!working) return;
    const t = setInterval(() => {
      load();
      for (const id of Object.keys(open)) detail(id);
    }, 10_000);
    return () => clearInterval(t);
  }, [working, load, detail, open]);

  async function call(path: string, body: unknown) {
    setBusy(true);
    setErr(null);
    try {
      const r = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const j = (await r.json().catch(() => ({}))) as { error?: ApiError; builder?: Builder };
      if (!r.ok) setErr(j.error ?? { message: `HTTP ${r.status}` });
      if (j.builder) setOpen((o) => ({ ...o, [j.builder!.id]: j.builder! }));
      await load();
      return r.ok;
    } finally {
      setBusy(false);
    }
  }

  async function download(b: Builder) {
    const r = await fetch(`/api/v1/builders/${b.id}/files`, { cache: "no-store" });
    if (!r.ok) return setErr({ message: `HTTP ${r.status}` });
    const blob = new Blob([JSON.stringify(await r.json(), null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${b.site}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  if (list === undefined) return <section className={card}>loading…</section>;
  if (list === null)
    return (
      <section className={card}>
        <h2 className="font-bold">Sign in to rent a builder</h2>
        <p className="text-sm">A builder is paid from your c0mpute balance, which you top up with CoinPay. Sign in, then come back here.</p>
        {prefill.description && <p className="text-xs text-[var(--color-dim)]">Your description from profullstack.com is kept in the link.</p>}
        <p>
          <a className={btn} href={`/api/auth/coinpay/login?next=${encodeURIComponent(back)}`}>
            sign in with CoinPay
          </a>
        </p>
      </section>
    );

  const create = async () => {
    const ok = await call("/api/v1/builders", { description, name: name || undefined, cap_usd: cap, ...(stack ? { stack } : {}) });
    if (ok) setDescription("");
  };

  return (
    <div className="space-y-6">
      <section className={card} id="start">
        <h2 className="font-bold">Rent a builder</h2>
        <label className="block text-sm space-y-1">
          <span>what to build (who it is for, what it does, the pages)</span>
          <textarea
            className={input}
            rows={5}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="A PWA for divers to log dives: date, site, max depth, bottom time, notes. A list page, an add form, totals per site, works offline, data in localStorage."
          />
        </label>
        <div className="flex flex-wrap gap-4 text-sm">
          <label>
            name <input className="w-48 bg-transparent border border-[var(--color-rule)] px-2 py-1" value={name} onChange={(e) => setName(e.target.value)} placeholder="Dive log" />
          </label>
          <label>
            spend cap ${" "}
            <input type="number" min={0.5} max={500} step={0.5} value={cap} onChange={(e) => setCap(Number(e.target.value) || 5)} className="w-24 bg-transparent border border-[var(--color-rule)] px-2 py-1" />
          </label>
        </div>
        {stack && (
          <p className="text-xs text-[var(--color-dim)]">
            From profullstack.com/stack/build: surfaces {stack.surfaces.join(", ") || "-"}; modules {stack.modules.join(", ") || "-"}. Version 1 builds the web surface (a static site or PWA); the rest is
            planned in the README.
          </p>
        )}
        <p className="text-sm">
          Billed at <strong className="accent">2x what each run costs</strong> (model tokens, builder server time, sandboxed container time, deploy), from your balance,
          never past your {money(cap)} cap. A run that does nothing costs nothing.
        </p>
        <p>
          <button className={btn} disabled={busy || description.trim().length < 20} onClick={create}>
            {busy ? "working…" : "start the build"}
          </button>
        </p>
        {err && (
          <p className="text-sm text-[var(--color-danger,#e66)]" role="alert">
            {err.message}{" "}
            {err.code === "no_account" && <a href={`/api/auth/coinpay/login?link=1&next=${encodeURIComponent(next)}`}>connect CoinPay</a>}
            {err.top_up_url && err.code !== "no_account" && <a href={err.top_up_url}>top up your balance</a>}
          </p>
        )}
      </section>

      <section className="space-y-3" aria-live="polite">
        <h2 className="font-bold">your builders</h2>
        {list.length === 0 && <p className="text-sm text-[var(--color-dim)]">none yet</p>}
        <ul className="space-y-3">
          {list.map((b0) => {
            const b = open[b0.id] ?? b0;
            const shown = open[b0.id] ? b.runs : b.runs.slice(0, 1);
            return (
              <li key={b.id} className={card}>
                <p className="flex flex-wrap justify-between gap-2 text-sm">
                  <span>
                    <strong>{b.name}</strong> <code className="text-xs">{b.id}</code>
                  </span>
                  <span className={b.status === "active" ? "accent" : "text-[var(--color-dim)]"}>
                    {b.running ? "building…" : b.queued ? "starting…" : b.status}
                  </span>
                </p>
                {b.url ? (
                  <p className="text-sm">
                    live: <a href={b.url}>{b.url}</a>
                  </p>
                ) : b.deploy ? (
                  <p className="text-xs text-[var(--color-dim)]">
                    deploy {b.deploy.status}
                    {b.deploy.error ? `: ${b.deploy.error}` : ""}
                  </p>
                ) : null}
                <p className="text-sm">
                  spent <strong>{money(b.spent_usd)}</strong> of {money(b.cap_usd)} · our cost {money(b.cost_usd)} · {b.files.length} files
                </p>
                {b.error && <p className="text-xs text-[var(--color-dim)]">{b.error}</p>}
                {shown.map((r) => (
                  <div key={r.id} className="border-t border-[var(--color-rule)] pt-2 space-y-2 text-sm">
                    <p className="text-xs text-[var(--color-dim)]">
                      {when(r.started_at)} · {r.kind === "revise" ? `change: ${r.instruction}` : "build"} · {r.status} · paid {money(r.paid_usd)} (2x cost {money(r.total_usd)})
                    </p>
                    <ol className="text-xs space-y-0.5 list-decimal pl-5">
                      {r.steps.map((s, i) => (
                        <li key={i}>
                          <strong>{s.step}</strong> {s.detail}
                        </li>
                      ))}
                    </ol>
                    {open[b0.id] && (
                      <>
                        <table className="text-xs w-full">
                          <tbody>
                            {r.costs.map((c) => (
                              <tr key={c.item}>
                                <td className="pr-2 align-top">{c.item}</td>
                                <td className="pr-2 text-[var(--color-dim)]">{c.detail}</td>
                                <td className="text-right whitespace-nowrap">{money(c.cost_usd)}</td>
                              </tr>
                            ))}
                            <tr>
                              <td className="pr-2">cost</td>
                              <td className="pr-2 text-[var(--color-dim)]">you pay 2x: tokens to the network, the rest as the builder fee{r.charge_error ? ` (fee not charged: ${r.charge_error})` : ""}</td>
                              <td className="text-right">{money(r.cost_usd)}</td>
                            </tr>
                          </tbody>
                        </table>
                        {r.tests?.output && <pre className="text-xs whitespace-pre-wrap p-2 border border-[var(--color-rule)] max-h-48 overflow-auto">{r.tests.output}</pre>}
                      </>
                    )}
                  </div>
                ))}
                {b.status === "active" && b.files.length > 0 && !b.running && (
                  <div className="flex flex-wrap gap-2 text-sm">
                    <input className={`${input} flex-1 min-w-48`} value={change[b.id] ?? ""} onChange={(e) => setChange((c) => ({ ...c, [b.id]: e.target.value }))} placeholder="what to change next" />
                    <button
                      className={quiet}
                      disabled={busy || !(change[b.id] ?? "").trim()}
                      onClick={async () => {
                        if (await call(`/api/v1/builders/${b.id}`, { action: "run", instruction: change[b.id] })) setChange((c) => ({ ...c, [b.id]: "" }));
                      }}
                    >
                      make the change
                    </button>
                  </div>
                )}
                <p className="flex flex-wrap gap-2 text-sm">
                  {!open[b0.id] && (
                    <button className={quiet} onClick={() => detail(b.id)}>
                      steps and costs
                    </button>
                  )}
                  {b.files.length > 0 && (
                    <button className={quiet} onClick={() => download(b)}>
                      source (json)
                    </button>
                  )}
                  {b.status === "active" && b.files.length === 0 && !b.running && !b.queued && (
                    <button className={quiet} disabled={busy} onClick={() => call(`/api/v1/builders/${b.id}`, { action: "run" })}>
                      build again
                    </button>
                  )}
                  {b.status === "active" && (
                    <button className={quiet} disabled={busy} onClick={() => call(`/api/v1/builders/${b.id}`, { action: "pause" })}>
                      pause
                    </button>
                  )}
                  {(b.status === "paused" || b.status === "capped") && (
                    <button className={quiet} disabled={busy} onClick={() => call(`/api/v1/builders/${b.id}`, { action: "resume" })}>
                      resume
                    </button>
                  )}
                  {b.status !== "stopped" && (
                    <>
                      <button
                        className={quiet}
                        disabled={busy}
                        onClick={() => {
                          const v = prompt("New spend cap in USD (0.5 to 500)", String(b.cap_usd));
                          if (v) call(`/api/v1/builders/${b.id}`, { action: "cap", cap_usd: Number(v) });
                        }}
                      >
                        cap
                      </button>
                      <button className={quiet} disabled={busy} onClick={() => confirm("Stop this builder for good? The source stays downloadable and the site stays up.") && call(`/api/v1/builders/${b.id}`, { action: "stop" })}>
                        stop
                      </button>
                    </>
                  )}
                </p>
                {open[b0.id] && b.files.length > 0 && (
                  <p className="text-xs text-[var(--color-dim)]">
                    Put it in your own c0mpute git repo: <code>{b.repo.push}</code>
                  </p>
                )}
              </li>
            );
          })}
        </ul>
      </section>
    </div>
  );
}
