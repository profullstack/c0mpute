"use client";

import { useCallback, useEffect, useState } from "react";

type Post = { network: string; text: string; mode: "auto" | "handoff"; url?: string | null; link?: string | null; error?: string | null; done?: boolean; stats?: { likes: number; reposts: number; replies: number } | null };
type Run = { id: string; status: string; started_at: string; model: string | null; cost_usd: number; paid_usd: number; charged: boolean; posts: Post[]; report: string | null; error: string | null };
type Marketer = {
  id: string;
  name: string;
  status: string;
  urls: string[];
  cadence: string;
  networks: string[];
  accounts: Record<string, string>;
  cap_usd: number;
  spent_usd: number;
  cost_usd: number;
  next_run_at: string | null;
  error: string | null;
  runs: Run[];
};
type ApiError = { message?: string; code?: string; top_up_url?: string };

const card = "border border-[var(--color-rule)] bg-[var(--color-card)] rounded-lg p-4 sm:p-5 space-y-3";
const btn = "border border-[var(--color-accent)] px-3 py-1.5 accent hover:bg-[var(--color-accent-dim)] disabled:opacity-50";
const quiet = "border border-[var(--color-rule)] px-3 py-1.5 text-[var(--color-dim)] hover:text-[var(--color-fg)] disabled:opacity-50";
const input = "w-full bg-transparent border border-[var(--color-rule)] px-2 py-1 text-sm";
const LABEL: Record<string, string> = { bluesky: "Bluesky", mastodon: "Mastodon", x: "X", linkedin: "LinkedIn", reddit: "Reddit", hackernews: "Hacker News" };
const HANDOFF = ["x", "linkedin", "reddit", "hackernews"];
const money = (n: number) => `$${n > 0 && n < 0.01 ? n.toFixed(4) : n.toFixed(2)}`;
const when = (s: string | null) => (s ? `${s.replace("T", " ").slice(0, 16)} UTC` : "-");

/** Rent a marketer and watch what it does. */
export function MarketerPanel({ next }: { next: string }) {
  const [list, setList] = useState<Marketer[] | null | undefined>(undefined);
  const [open, setOpen] = useState<Record<string, Marketer>>({});
  const [url, setUrl] = useState("");
  const [goals, setGoals] = useState("");
  const [cadence, setCadence] = useState<"daily" | "weekly">("daily");
  const [cap, setCap] = useState(5);
  const [bsHandle, setBsHandle] = useState("");
  const [bsPass, setBsPass] = useState("");
  const [maInst, setMaInst] = useState("");
  const [maToken, setMaToken] = useState("");
  const [handoff, setHandoff] = useState<string[]>(["x", "linkedin"]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<ApiError | null>(null);

  const load = useCallback(async () => {
    const r = await fetch("/api/v1/marketers", { cache: "no-store" });
    if (r.status === 401) return setList(null);
    if (r.ok) setList(((await r.json()) as { data: Marketer[] }).data);
  }, []);
  const detail = useCallback(async (id: string) => {
    const r = await fetch(`/api/v1/marketers/${id}`, { cache: "no-store" });
    if (r.ok) {
      const m = ((await r.json()) as { marketer: Marketer }).marketer;
      setOpen((o) => ({ ...o, [id]: m }));
    }
  }, []);
  useEffect(() => {
    load();
  }, [load]);
  // While a first run is pending, refresh every 15 s.
  const waiting = list?.some((m) => m.status === "active" && m.runs.length === 0);
  useEffect(() => {
    if (!waiting) return;
    const t = setInterval(load, 15_000);
    return () => clearInterval(t);
  }, [waiting, load]);

  async function call(path: string, body: unknown) {
    setBusy(true);
    setErr(null);
    try {
      const r = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const j = (await r.json().catch(() => ({}))) as { error?: ApiError; marketer?: Marketer };
      if (!r.ok) setErr(j.error ?? { message: `HTTP ${r.status}` });
      if (j.marketer && open[j.marketer.id]) setOpen((o) => ({ ...o, [j.marketer!.id]: j.marketer! }));
      await load();
      return r.ok;
    } finally {
      setBusy(false);
    }
  }

  if (list === undefined) return <section className={card}>loading…</section>;
  if (list === null)
    return (
      <section className={card}>
        <h2 className="font-bold">Sign in to rent a marketer</h2>
        <p className="text-sm">A marketer is paid from your c0mpute balance, which you top up with CoinPay. Sign in, then come back here.</p>
        <p>
          <a className={btn} href={`/api/auth/coinpay/login?next=${encodeURIComponent(next)}`}>
            sign in with CoinPay
          </a>
        </p>
      </section>
    );

  const create = async () => {
    const ok = await call("/api/v1/marketers", {
      urls: url.split(/[\s,]+/).filter(Boolean),
      goals,
      cadence,
      cap_usd: cap,
      ...(bsHandle || bsPass ? { bluesky: { handle: bsHandle, app_password: bsPass } } : {}),
      ...(maInst || maToken ? { mastodon: { instance: maInst, token: maToken } } : {}),
      handoff,
    });
    if (ok) {
      setBsPass("");
      setMaToken("");
    }
  };

  return (
    <div className="space-y-6">
      <section className={card} id="start">
        <h2 className="font-bold">Rent a marketer</h2>
        <label className="block text-sm space-y-1">
          <span>your product URL (up to 3, space separated)</span>
          <input className={input} value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://your-product.com" inputMode="url" />
        </label>
        <label className="block text-sm space-y-1">
          <span>goals (who should hear about it, what to push)</span>
          <textarea className={input} rows={2} value={goals} onChange={(e) => setGoals(e.target.value)} placeholder="indie developers; the free tier; the new CLI" />
        </label>
        <div className="flex flex-wrap gap-4 text-sm">
          <label>
            cadence{" "}
            <select className="bg-transparent border border-[var(--color-rule)] px-2 py-1" value={cadence} onChange={(e) => setCadence(e.target.value as "daily" | "weekly")}>
              <option value="daily">daily</option>
              <option value="weekly">weekly</option>
            </select>
          </label>
          <label>
            spend cap ${" "}
            <input type="number" min={0.5} max={500} step={0.5} value={cap} onChange={(e) => setCap(Number(e.target.value) || 5)} className="w-24 bg-transparent border border-[var(--color-rule)] px-2 py-1" />
          </label>
        </div>
        <fieldset className="space-y-2 text-sm">
          <legend className="font-bold">posts itself to</legend>
          <div className="grid sm:grid-cols-2 gap-2">
            <input className={input} value={bsHandle} onChange={(e) => setBsHandle(e.target.value)} placeholder="Bluesky handle (you.bsky.social)" autoComplete="off" />
            <input className={input} value={bsPass} onChange={(e) => setBsPass(e.target.value)} placeholder="Bluesky app password (xxxx-xxxx-xxxx-xxxx)" type="password" autoComplete="off" />
            <input className={input} value={maInst} onChange={(e) => setMaInst(e.target.value)} placeholder="Mastodon server (https://mastodon.social)" autoComplete="off" />
            <input className={input} value={maToken} onChange={(e) => setMaToken(e.target.value)} placeholder="Mastodon access token (write:statuses)" type="password" autoComplete="off" />
          </div>
          <p className="text-xs text-[var(--color-dim)]">
            Bluesky: Settings, Privacy and security, App passwords. Mastodon: Preferences, Development, New application with <code>write:statuses</code> and{" "}
            <code>read:statuses</code>. Never your main password. Stored encrypted, deleted when you stop the marketer.
          </p>
        </fieldset>
        <fieldset className="text-sm">
          <legend className="font-bold">hand-off cards for</legend>
          <div className="flex flex-wrap gap-3">
            {HANDOFF.map((n) => (
              <label key={n} className="flex items-center gap-1">
                <input type="checkbox" checked={handoff.includes(n)} onChange={(e) => setHandoff((h) => (e.target.checked ? [...h, n] : h.filter((x) => x !== n)))} />
                {LABEL[n]}
              </label>
            ))}
          </div>
          <p className="text-xs text-[var(--color-dim)]">It writes these and you post them with one tap (they need your own sign-in).</p>
        </fieldset>
        <p className="text-sm">
          Billed at <strong className="accent">2x what each run costs</strong> (the network&apos;s posted token price plus server time), from your balance, never past your{" "}
          {money(cap)} cap. A run that does nothing costs nothing.
        </p>
        <p>
          <button className={btn} disabled={busy || !url.trim()} onClick={create}>
            {busy ? "working…" : "start the marketer"}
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
        <h2 className="font-bold">your marketers</h2>
        {list.length === 0 && <p className="text-sm text-[var(--color-dim)]">none yet</p>}
        <ul className="space-y-3">
          {list.map((m0) => {
            const m = open[m0.id] ?? m0;
            return (
              <li key={m.id} className={card}>
                <p className="flex flex-wrap justify-between gap-2 text-sm">
                  <span>
                    <strong>{m.name}</strong> <code className="text-xs">{m.id}</code>
                  </span>
                  <span className={m.status === "active" ? "accent" : "text-[var(--color-dim)]"}>
                    {m.status} · {m.cadence}
                  </span>
                </p>
                <p className="text-xs text-[var(--color-dim)]">
                  {m.networks.map((n) => `${LABEL[n] ?? n} ${m.accounts[n] === "hand-off" ? "(cards)" : (m.accounts[n] ?? "")}`).join(" · ")}
                </p>
                <p className="text-sm">
                  spent <strong>{money(m.spent_usd)}</strong> of {money(m.cap_usd)} · our cost {money(m.cost_usd)} · next run {m.status === "active" ? when(m.next_run_at) : "-"}
                </p>
                {m.error && <p className="text-xs text-[var(--color-dim)]">{m.error}</p>}
                {m.status === "active" && m.runs.length === 0 && <p className="text-xs text-[var(--color-dim)]">first run within a minute or two…</p>}
                {m.runs.slice(0, open[m0.id] ? 20 : 1).map((r) => (
                  <div key={r.id} className="border-t border-[var(--color-rule)] pt-2 space-y-2 text-sm">
                    <p className="text-xs text-[var(--color-dim)]">
                      {when(r.started_at)} · {r.status} · paid {money(r.paid_usd)} (cost {money(r.cost_usd)})
                    </p>
                    {r.posts.map((p, i) => (
                      <div key={i} className="space-y-1">
                        <p className="text-xs">
                          <strong>{LABEL[p.network] ?? p.network}</strong>{" "}
                          {p.mode === "auto" && p.url && <a href={p.url}>posted →</a>}
                          {p.mode === "auto" && p.error && <span className="text-[var(--color-dim)]">failed: {p.error}</span>}
                          {p.stats && (
                            <span className="text-[var(--color-dim)]">
                              {" "}
                              · {p.stats.likes} likes, {p.stats.reposts} reposts, {p.stats.replies} replies
                            </span>
                          )}
                          {p.mode === "handoff" && (
                            <>
                              {p.link && (
                                <a href={p.link} target="_blank" rel="noopener noreferrer">
                                  open {LABEL[p.network]} →
                                </a>
                              )}{" "}
                              <button className="text-[var(--color-dim)] underline" onClick={() => navigator.clipboard?.writeText(p.text)}>
                                copy
                              </button>{" "}
                              <button className="text-[var(--color-dim)] underline" disabled={busy} onClick={() => call(`/api/v1/marketers/${m.id}`, { action: "handoff_done", run: r.id, index: i, done: !p.done })}>
                                {p.done ? "posted ✓" : "mark posted"}
                              </button>
                            </>
                          )}
                        </p>
                        <p className="text-xs whitespace-pre-wrap border-l-2 border-[var(--color-rule)] pl-2">{p.text}</p>
                      </div>
                    ))}
                    {open[m0.id] && r.report && <pre className="text-xs whitespace-pre-wrap p-2 border border-[var(--color-rule)]">{r.report}</pre>}
                  </div>
                ))}
                <p className="flex flex-wrap gap-2 text-sm">
                  {!open[m0.id] && (
                    <button className={quiet} onClick={() => detail(m.id)}>
                      reports
                    </button>
                  )}
                  {m.status === "active" && (
                    <>
                      <button className={quiet} disabled={busy} onClick={() => call(`/api/v1/marketers/${m.id}`, { action: "run" })}>
                        run now
                      </button>
                      <button className={quiet} disabled={busy} onClick={() => call(`/api/v1/marketers/${m.id}`, { action: "pause" })}>
                        pause
                      </button>
                    </>
                  )}
                  {(m.status === "paused" || m.status === "capped") && (
                    <button className={quiet} disabled={busy} onClick={() => call(`/api/v1/marketers/${m.id}`, { action: "resume" })}>
                      resume
                    </button>
                  )}
                  {m.status !== "stopped" && (
                    <>
                      <button
                        className={quiet}
                        disabled={busy}
                        onClick={() => {
                          const v = prompt("New spend cap in USD (0.5 to 500)", String(m.cap_usd));
                          if (v) call(`/api/v1/marketers/${m.id}`, { action: "cap", cap_usd: Number(v) });
                        }}
                      >
                        cap
                      </button>
                      <button className={quiet} disabled={busy} onClick={() => confirm("Stop this marketer for good? Its saved sign-ins are deleted.") && call(`/api/v1/marketers/${m.id}`, { action: "stop" })}>
                        stop
                      </button>
                    </>
                  )}
                </p>
              </li>
            );
          })}
        </ul>
      </section>
    </div>
  );
}
