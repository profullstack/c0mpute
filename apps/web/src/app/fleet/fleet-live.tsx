"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { SignInOptions } from "@/components/sign-in-options";

// Mirrors lib/fleet-live/live.ts Live (loose: this is a client file).
type Who = { kind: "yours"; node: string; label: string | null } | { kind: "account"; peer: string } | { kind: "chat" } | { kind: "unlinked"; peer: string } | { kind: "unknown" };
type Paid = { state: "charged" | "unpaid" | "own" | "open" | "elsewhere" | "none"; reason?: string | null };
type WebFetchRow = { who: Who; jobs: number; charged_jobs: number; charged_usd: number; unpaid_jobs: number; unpaid_usd: number; open_jobs: number; own_jobs: number; unpaid_reason: string | null };
type Job = { paid?: Paid; job_id: string; node: string; type: string; at: number; busy_s: number; value_usd: number; who: Who };
type Money = { jobs: number; customer_usd: number; own_usd: number; unpaid_usd: number };
type Machine = {
  node: string;
  label: string | null;
  class: string | null;
  online: boolean;
  paused: boolean | null;
  verified: boolean;
  version: string | null;
  last_seen_s: number | null;
  working: boolean;
  last_job_at: number | null;
  last_type: string | null;
  jobs_15m: number;
  jobs_1h: number;
  value_1h_usd: number;
  busy_1h: number;
  jobs_24h: number;
  value_24h_usd: number;
  money_1h: Money | null;
  money_24h: Money | null;
  cost_1h_usd: number;
  cost_estimated: boolean;
};
type Live = {
  now: number;
  totals: { machines: number; online: number; working: number; paused: number; jobs_1h: number; value_1h_usd: number; jobs_24h: number; value_24h_usd: number; cost_1h_usd: number; cost_24h_usd: number; cost_estimated: number; money_1h: Money | null; money_24h: Money | null; profit_1h_usd: number | null; profit_24h_usd: number | null };
  by_type: { type: string; jobs: number; value_usd: number; busy_s: number }[];
  by_who: { kind: Who["kind"]; jobs: number; value_usd: number }[];
  per_minute: { t: number; jobs: number }[];
  machines: Machine[];
  buyers?: { node: string; label: string | null; jobs_1h: number; value_1h_usd: number }[];
  feed: Job[];
  earned_usd: number | null;
  fresh: boolean;
  web_fetch?: WebFetchRow[];
};

const PAID: Record<Paid["state"], { text: string; tone: string }> = {
  charged: { text: "paid", tone: "accent" },
  unpaid: { text: "not paid", tone: "text-[var(--color-warn)]" },
  own: { text: "our own use", tone: "text-[var(--color-dim)]" },
  open: { text: "settling…", tone: "text-[var(--color-dim)]" },
  elsewhere: { text: "billed by chat", tone: "text-[var(--color-dim)]" },
  none: { text: "not billed", tone: "text-[var(--color-warn)]" },
};

const EVERY_MS = 5_000;

/** A profit or loss: "-$1.23" for a loss, "+$0.40" for a profit. */
function signed(n: number): string {
  return n < 0 ? `-${usd(-n)}` : `+${usd(n)}`;
}

function usd(n: number | null | undefined): string {
  const v = Number(n) || 0;
  if (v === 0) return "$0";
  return v < 0.01 ? `$${v.toPrecision(2)}` : `$${v.toFixed(2)}`;
}
function ago(ms: number, now: number): string {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.floor(s / 60)}m ago` : `${Math.floor(s / 3600)}h ago`;
}
function secs(s: number): string {
  return s < 1 ? "<1s" : s < 90 ? `${Math.round(s)}s` : `${(s / 60).toFixed(1)}m`;
}
const TYPES: Record<string, string> = {
  "infernet.inference": "chat",
  "tts.synthesize": "text to speech",
  "stt.transcribe": "speech to text",
  "diffusion.txt2img": "image",
  "music.txt2music": "music",
  "video.txt2vid": "video",
  "video.img2vid": "image to video",
  "ffmpeg.transcode": "transcode",
  "workflow.step": "workflow step",
  "live.relay": "live relay",
  "container.run": "container",
  "crawl.fetch": "web fetch",
  "crawl.screenshot": "screenshot",
  "ocr.extract": "OCR",
  "embed.text": "embedding",
  "captcha.solve": "captcha",
  unknown: "other",
};
const what = (t: string) => TYPES[t] ?? t;
const name = (m: { label: string | null; node: string }) => m.label || m.node;
function whoText(w: Who): string {
  if (w.kind === "yours") return `you (${w.label || w.node})`;
  if (w.kind === "chat") return "chat users, via a gateway";
  if (w.kind === "account") return `another account · ${w.peer}`;
  if (w.kind === "unlinked") return `a node linked to no account · ${w.peer}`;
  return "not reported";
}
const WHO_KIND: Record<Who["kind"], string> = {
  yours: "your own machines",
  account: "other accounts",
  chat: "chat users, via a gateway",
  unlinked: "nodes linked to no account",
  unknown: "buyer not reported",
};

export function FleetLive() {
  const [me, setMe] = useState<{ name: string | null } | null | undefined>(undefined);
  const [live, setLive] = useState<Live | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [paused, setPaused] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const seen = useRef<Set<string> | null>(null);
  const [fresh, setFresh] = useState<Set<string>>(new Set());

  useEffect(() => {
    fetch("/api/v1/me")
      .then((r) => (r.ok ? r.json() : null))
      .then(setMe)
      .catch(() => setMe(null));
  }, []);

  const load = useCallback(async () => {
    try {
      const r = await fetch("/api/v1/fleet/live", { cache: "no-store" });
      if (r.status === 401) return setMe(null);
      if (!r.ok) throw new Error((await r.json().catch(() => null))?.error?.message ?? `HTTP ${r.status}`);
      const next = (await r.json()) as Live;
      // Rows not in the last answer light up for a moment.
      const ids = new Set(next.feed.map((j) => j.job_id));
      setFresh(seen.current ? new Set([...ids].filter((id) => !seen.current!.has(id))) : new Set());
      seen.current = ids;
      setLive(next);
      setErr(null);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    if (!me || paused) return;
    load();
    const t = setInterval(() => document.visibilityState === "visible" && load(), EVERY_MS);
    const c = setInterval(() => setNow(Date.now()), 1000);
    const back = () => document.visibilityState === "visible" && load();
    document.addEventListener("visibilitychange", back);
    return () => {
      clearInterval(t);
      clearInterval(c);
      document.removeEventListener("visibilitychange", back);
    };
  }, [me, paused, load]);

  if (me === undefined) return <p className="text-[var(--color-dim)] text-sm">loading…</p>;
  if (!me)
    return (
      <div className="space-y-4 text-sm leading-7">
        <p>Sign in to watch your machines work: every job as it finishes, who it was for and whether it was paid.</p>
        <SignInOptions next="/fleet" compact />
        <p className="text-[var(--color-dim)]">
          No machine yet? <a href="/providers">run one</a>, then link it with <code>c0mpute node link</code>.
        </p>
      </div>
    );
  if (!live) return <p className="text-[var(--color-dim)] text-sm">{err ? `Could not load your fleet: ${err}` : "reading your machines…"}</p>;

  const t = live.totals;
  return (
    <div className="space-y-8 text-sm">
      <div className="flex flex-wrap items-center gap-3 text-xs text-[var(--color-dim)]">
        <span className="flex items-center gap-2">
          <span className={`inline-block w-2 h-2 rounded-full ${!paused && live.fresh && !err ? "bg-[var(--color-accent)] animate-pulse" : "bg-[var(--color-warn)]"}`} aria-hidden />
          {paused ? "paused" : err ? `could not refresh: ${err}` : !live.fresh ? "no status aggregator answered; showing the last jobs seen" : `live, updated ${ago(live.now, now)}`}
        </span>
        <button onClick={() => setPaused((p) => !p)} className="ml-auto px-3 py-1 border border-[var(--color-rule)]">
          {paused ? "resume" : "pause"}
        </button>
      </div>

      <section className="grid grid-cols-2 sm:grid-cols-3 gap-3" aria-label="right now">
        <Tile k="machines working now" v={`${t.working} / ${t.machines}`} sub={`${t.online} online${t.paused ? `, ${t.paused} paused` : ""}`} />
        <Tile k="jobs in the last hour" v={t.jobs_1h.toLocaleString()} sub={`${t.jobs_24h.toLocaleString()} in 24 hours`} />
        <Tile k="balance, yours to spend" v={live.earned_usd == null ? "?" : usd(live.earned_usd)} sub={live.earned_usd == null ? "billing did not answer" : "all time, not only customers: payments from your other accounts are in it"} />
      </section>

      <MoneyTable t={t} />

      <PerMinute data={live.per_minute} />

      <section className="space-y-2" aria-label="machines">
        <h2 className="font-bold">machines</h2>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[1040px] text-xs">
            <thead className="text-[var(--color-dim)]">
              <tr>
                <td colSpan={5} />
                <th colSpan={3} scope="colgroup" className="text-center font-normal py-1 border-l border-[var(--color-rule)]">last hour</th>
                <th colSpan={5} scope="colgroup" className="text-center font-normal py-1 border-l border-[var(--color-rule)]">last 24 hours</th>
                <td className="border-l border-[var(--color-rule)]" />
              </tr>
              <tr>
                <th className="text-left font-normal py-1">machine</th>
                <th className="text-left font-normal">now</th>
                <th className="text-right font-normal px-2">busy 1h</th>
                <th className="text-right font-normal px-2">jobs 15m</th>
                <th className="text-right font-normal px-2">jobs 1h</th>
                <th className="text-right font-normal px-2 border-l border-[var(--color-rule)]">customers paid</th>
                <th className="text-right font-normal px-2">our own use</th>
                <th className="text-right font-normal px-2">cost</th>
                <th className="text-right font-normal px-2 border-l border-[var(--color-rule)]">jobs</th>
                <th className="text-right font-normal px-2">customers paid</th>
                <th className="text-right font-normal px-2">our own use</th>
                <th className="text-right font-normal px-2">cost</th>
                <th className="text-right font-normal px-2">profit or loss</th>
                <th className="text-right font-normal pl-2 border-l border-[var(--color-rule)]">cost a month</th>
              </tr>
            </thead>
            <tbody>
              {live.machines.map((m) => (
                <tr key={m.node} className="border-t border-[var(--color-rule)]">
                  <td className="py-2 pr-2">
                    <div className="font-bold">{name(m)}</div>
                    <div className="text-[var(--color-dim)]">
                      {m.node} · {m.class ?? "?"} · {m.version ?? "?"}
                    </div>
                  </td>
                  <td>
                    <State m={m} now={now} />
                  </td>
                  <td className="text-right px-2">{Math.round(m.busy_1h * 100)}%</td>
                  <td className="text-right px-2">{m.jobs_15m}</td>
                  <td className="text-right px-2">{m.jobs_1h.toLocaleString()}</td>
                  <td className="text-right px-2 border-l border-[var(--color-rule)]">{m.money_1h ? usd(m.money_1h.customer_usd) : "?"}</td>
                  <td className="text-right px-2 text-[var(--color-dim)]">{m.money_1h ? usd(m.money_1h.own_usd) : "?"}</td>
                  <td className="text-right px-2">{usd(m.cost_1h_usd)}</td>
                  <td className="text-right px-2 border-l border-[var(--color-rule)]">{m.jobs_24h.toLocaleString()}</td>
                  <td className="text-right px-2">{m.money_24h ? usd(m.money_24h.customer_usd) : "?"}</td>
                  <td className="text-right px-2 text-[var(--color-dim)]">{m.money_24h ? usd(m.money_24h.own_usd) : "?"}</td>
                  <td className="text-right px-2">{usd(m.cost_1h_usd * 24)}</td>
                  <Net m={m} />
                  <td className="text-right pl-2 border-l border-[var(--color-rule)]">
                    {usd(m.cost_1h_usd * 730)}
                    {m.cost_estimated ? <span className="text-[var(--color-dim)]"> est.</span> : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {live.machines.length === 0 && (
          <p className="text-[var(--color-dim)]">
            No machines linked yet. On each one: <code>c0mpute login && c0mpute node link</code>
          </p>
        )}
      </section>

      {live.buyers && live.buyers.length > 0 && (
        <section className="space-y-2">
          <h2 className="font-bold">buying for users</h2>
          <p className="text-[var(--color-dim)]">
            Keys your gateways and workers buy jobs with. They are not machines, so they are not counted above.
          </p>
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="text-[var(--color-dim)]">
                <tr>
                  <th className="text-left font-normal py-1">key</th>
                  <th className="text-right font-normal">jobs bought 1h</th>
                  <th className="text-right font-normal">market price 1h</th>
                </tr>
              </thead>
              <tbody>
                {live.buyers.map((b) => (
                  <tr key={b.node} className="border-t border-[var(--color-rule)]">
                    <td className="py-2 pr-2">
                      <div className="font-bold">{b.label ?? b.node}</div>
                      <div className="text-[var(--color-dim)]">{b.node}</div>
                    </td>
                    <td className="text-right">{b.jobs_1h.toLocaleString()}</td>
                    <td className="text-right text-[var(--color-dim)]">{usd(b.value_1h_usd)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      <div className="grid sm:grid-cols-2 gap-6">
        <Split title="what, last hour" rows={live.by_type.map((x) => ({ k: what(x.type), jobs: x.jobs, value: x.value_usd }))} />
        <Split title="who for, last hour" rows={live.by_who.map((x) => ({ k: WHO_KIND[x.kind], jobs: x.jobs, value: x.value_usd }))} />
      </div>

      <WebFetch rows={live.web_fetch} />

      <section className="space-y-2" aria-label="jobs as they finish">
        <h2 className="font-bold">jobs as they finish</h2>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[720px] text-xs">
            <thead className="text-[var(--color-dim)]">
              <tr>
                <th className="text-left font-normal py-1">when</th>
                <th className="text-left font-normal">machine</th>
                <th className="text-left font-normal">what</th>
                <th className="text-left font-normal">who for</th>
                <th className="text-right font-normal">took</th>
                <th className="text-right font-normal">price</th>
                <th className="text-left font-normal pl-3">paid?</th>
              </tr>
            </thead>
            <tbody>
              {live.feed.map((j) => {
                const m = live.machines.find((x) => x.node === j.node);
                return (
                  <tr key={j.job_id} className={`border-t border-[var(--color-rule)] transition-colors duration-1000 ${fresh.has(j.job_id) ? "bg-[var(--color-line)]" : ""}`}>
                    <td className="py-1 text-[var(--color-dim)]" title={new Date(j.at).toLocaleString()}>
                      {ago(j.at, now)}
                    </td>
                    <td>{m ? name(m) : j.node}</td>
                    <td>{what(j.type)}</td>
                    <td className={j.who.kind === "account" ? "accent" : "text-[var(--color-dim)]"}>{whoText(j.who)}</td>
                    <td className="text-right">{secs(j.busy_s)}</td>
                    <td className="text-right text-[var(--color-dim)]">{usd(j.value_usd)}</td>
                    <td className={`pl-3 ${j.paid ? PAID[j.paid.state].tone : "text-[var(--color-dim)]"}`} title={j.paid?.reason ?? undefined}>
                      {j.paid ? PAID[j.paid.state].text : "?"}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {live.feed.length === 0 && <p className="text-[var(--color-dim)]">No jobs in the last hour.</p>}
      </section>

      <p className="text-xs text-[var(--color-dim)] leading-6">
        Only &quot;customers paid&quot; is income. &quot;Our own use&quot; and the price of a job are market prices, not money paid to you. More on <a href="/dashboard/earnings">earnings</a>. Who a job was for comes from the buying node&apos;s account link: chat jobs are bought by gateways for chat users, who are
        billed there. Jobs come from the status aggregators within seconds. <a href="/dashboard/nodes">Manage your machines</a>.
      </p>
    </div>
  );
}

function WebFetch({ rows }: { rows?: WebFetchRow[] }) {
  if (!rows) return null;
  const sum = (f: (r: WebFetchRow) => number) => rows.reduce((s, r) => s + f(r), 0);
  const jobs = sum((r) => r.jobs);
  const paidJobs = sum((r) => r.charged_jobs);
  return (
    <section className="space-y-2" aria-label="web fetch, last 24 hours">
      <h2 className="font-bold">web fetch, last 24 hours</h2>
      <p className="text-xs">
        {jobs === 0 ? (
          <span className="text-[var(--color-dim)]">No web fetch jobs on your machines.</span>
        ) : (
          <>
            {jobs.toLocaleString()} fetches on your machines:{" "}
            <span className={paidJobs ? "accent" : "text-[var(--color-dim)]"}>
              {paidJobs.toLocaleString()} charged ({usd(sum((r) => r.charged_usd))})
            </span>
            {sum((r) => r.own_jobs) ? `, ${sum((r) => r.own_jobs).toLocaleString()} our own use` : ""}, <span className={sum((r) => r.unpaid_jobs) ? "text-[var(--color-warn)]" : "text-[var(--color-dim)]"}>{sum((r) => r.unpaid_jobs).toLocaleString()} not paid ({usd(sum((r) => r.unpaid_usd))})</span>
            {sum((r) => r.open_jobs) ? `, ${sum((r) => r.open_jobs).toLocaleString()} still settling` : ""}.
          </>
        )}
      </p>
      {rows.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[720px] text-xs">
            <thead className="text-[var(--color-dim)]">
              <tr>
                <th className="text-left font-normal py-1">who</th>
                <th className="text-right font-normal">fetches</th>
                <th className="text-right font-normal">paid</th>
                <th className="text-right font-normal">not paid</th>
                <th className="text-left font-normal pl-3">why not paid</th>
              </tr>
            </thead>
            <tbody>
              {rows.slice(0, 20).map((r, i) => (
                <tr key={i} className="border-t border-[var(--color-rule)]">
                  <td className="py-1">{whoText(r.who)}</td>
                  <td className="text-right">{r.jobs.toLocaleString()}</td>
                  <td className={`text-right ${r.charged_jobs ? "accent" : "text-[var(--color-dim)]"}`}>
                    {r.charged_jobs.toLocaleString()} · {usd(r.charged_usd)}
                  </td>
                  <td className={`text-right ${r.unpaid_jobs ? "text-[var(--color-warn)]" : "text-[var(--color-dim)]"}`}>
                    {r.unpaid_jobs.toLocaleString()} · {usd(r.unpaid_usd)}
                  </td>
                  <td className="pl-3 text-[var(--color-dim)]">{r.own_jobs ? `${r.own_jobs.toLocaleString()} your own; ` : ""}{r.unpaid_reason ?? ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function Tile({ k, v, sub, dim }: { k: string; v: string; sub: string; dim?: boolean }) {
  return (
    <div className="border border-[var(--color-rule)] bg-[var(--color-card)] p-3 space-y-1">
      <div className="text-xs text-[var(--color-dim)]">{k}</div>
      <div className={`text-xl font-bold ${dim ? "text-[var(--color-fg)]" : "accent"}`}>{v}</div>
      <div className="text-xs text-[var(--color-dim)]">{sub}</div>
    </div>
  );
}

/** Is it profitable: the day's answer in one line, with what it would take to break even. */
function Verdict({ t }: { t: Live["totals"] }) {
  const m = t.money_24h;
  if (!m || t.profit_24h_usd == null) return <p className="text-[var(--color-dim)]">Cannot say whether this is profitable: the job ledger did not answer.</p>;
  if (t.cost_24h_usd === 0) return <p className="text-[var(--color-dim)]">No running cost is set, so there is no profit or loss to show.</p>;
  const facts = `customers paid ${usd(m.customer_usd)}, the machines cost ${usd(t.cost_24h_usd)}`;
  return t.profit_24h_usd >= 0 ? (
    <p>
      <strong className="accent">Earning.</strong> In the last 24 hours {facts}.
    </p>
  ) : (
    <p>
      <strong className="text-[var(--color-warn)]">Not earning yet.</strong> In the last 24 hours {facts}. Break even needs {usd(t.cost_24h_usd / 0.95)} a day in jobs customers pay for.
    </p>
  );
}

const profitTone = (n: number | null) => (n == null || n === 0 ? "text-[var(--color-dim)]" : n < 0 ? "text-[var(--color-warn)]" : "accent");

/** Customer money, cost and profit for both windows, then our own use apart from it. */
function MoneyTable({ t }: { t: Live["totals"] }) {
  const maybe = (n: number | null | undefined, f: (n: number) => string) => (n == null ? "?" : f(n));
  const dim = "text-[var(--color-dim)]";
  const a = t.money_1h;
  const b = t.money_24h;
  const rows: { k: string; sub: string; h1: string; h24: string; c1?: string; c24?: string; bold?: boolean }[] = [
    { k: "customers paid", sub: "real income: what others were charged for jobs, after the 5% fee. Chat and rentals are not in it", h1: maybe(a?.customer_usd, usd), h24: maybe(b?.customer_usd, usd) },
    { k: "cost", sub: `running cost now, and that rate for a day${t.cost_estimated ? `. ${t.cost_estimated} of ${t.machines} machines estimated from hardware at $0.15/kWh; set real costs on /dashboard/earnings` : ""}`, h1: usd(t.cost_1h_usd), h24: usd(t.cost_24h_usd) },
    { k: "profit or loss", sub: "customers paid, minus cost", h1: maybe(t.profit_1h_usd, signed), h24: maybe(t.profit_24h_usd, signed), c1: profitTone(t.profit_1h_usd), c24: profitTone(t.profit_24h_usd), bold: true },
    { k: "our own use", sub: "jobs your own accounts, sites and gateways ran, at market price. No money came in: it is what buying them elsewhere at that price would cost", h1: maybe(a?.own_usd, usd), h24: maybe(b?.own_usd, usd), c1: dim, c24: dim },
  ];
  if (a?.unpaid_usd || b?.unpaid_usd) rows.push({ k: "others, not charged", sub: "jobs other people bought that were not charged, or are still settling", h1: maybe(a?.unpaid_usd, usd), h24: maybe(b?.unpaid_usd, usd), c1: "text-[var(--color-warn)]", c24: "text-[var(--color-warn)]" });
  return (
    <section className="space-y-2" aria-label="income and cost">
      <h2 className="font-bold">income and cost</h2>
      <Verdict t={t} />
      <table className="w-full border border-[var(--color-rule)] bg-[var(--color-card)]">
        <thead className="text-xs text-[var(--color-dim)]">
          <tr>
            <td className="p-2 sm:p-3" />
            <th scope="col" className="text-right font-normal p-2 sm:p-3 whitespace-nowrap">last hour</th>
            <th scope="col" className="text-right font-normal p-2 sm:p-3 whitespace-nowrap">last 24 hours</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.k} className="border-t border-[var(--color-rule)] align-top">
              <th scope="row" className="text-left font-normal p-2 sm:p-3">
                <div className={r.bold ? "font-bold" : ""}>{r.k}</div>
                <div className="text-xs text-[var(--color-dim)] [overflow-wrap:anywhere]">{r.sub}</div>
              </th>
              <td className={`text-right p-2 sm:p-3 text-base whitespace-nowrap ${r.bold ? "font-bold" : ""} ${r.c1 ?? ""}`}>{r.h1}</td>
              <td className={`text-right p-2 sm:p-3 text-base whitespace-nowrap ${r.bold ? "font-bold" : ""} ${r.c24 ?? ""}`}>{r.h24}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function Net({ m }: { m: Machine }) {
  const net = m.money_24h ? m.money_24h.customer_usd - m.cost_1h_usd * 24 : null;
  return <td className={`text-right px-2 ${profitTone(net)}`}>{net == null ? "?" : net === 0 ? "$0" : signed(net)}</td>;
}

function State({ m, now }: { m: Machine; now: number }) {
  if (!m.verified) return <span className="text-[var(--color-warn)]">not linked: run c0mpute node link on it</span>;
  if (!m.online) return <span className="text-[var(--color-warn)]">offline{m.last_seen_s != null ? `, seen ${ago(now - m.last_seen_s * 1000, now)}` : ""}</span>;
  if (m.paused) return <span className="text-[var(--color-warn)]">paused</span>;
  if (m.working) return <span className="accent">working: {what(m.last_type ?? "unknown")}</span>;
  return <span className="text-[var(--color-dim)]">waiting for work{m.last_job_at ? `, last job ${ago(m.last_job_at, now)}` : ""}</span>;
}

function PerMinute({ data }: { data: { t: number; jobs: number }[] }) {
  const max = Math.max(1, ...data.map((d) => d.jobs));
  const W = 720;
  const H = 70;
  const bw = W / Math.max(1, data.length);
  return (
    <section className="space-y-1" aria-label="jobs per minute, last hour">
      <div className="flex text-xs text-[var(--color-dim)]">
        <span>jobs per minute, last hour</span>
        <span className="ml-auto">peak {max}</span>
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full h-16" preserveAspectRatio="none" role="img" aria-label={`${data.reduce((s, d) => s + d.jobs, 0)} jobs in the last hour`}>
        {data.map((d, i) => (
          <rect key={d.t} x={i * bw + 0.5} width={Math.max(1, bw - 1)} y={H - (d.jobs / max) * H} height={(d.jobs / max) * H} fill="var(--color-accent)" opacity={i === data.length - 1 ? 0.5 : 0.85}>
            <title>{`${new Date(d.t).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}: ${d.jobs} jobs`}</title>
          </rect>
        ))}
      </svg>
    </section>
  );
}

function Split({ title, rows }: { title: string; rows: { k: string; jobs: number; value: number }[] }) {
  const total = rows.reduce((s, r) => s + r.jobs, 0) || 1;
  return (
    <section className="space-y-2" aria-label={title}>
      <h2 className="font-bold">{title}</h2>
      {rows.length === 0 && <p className="text-[var(--color-dim)] text-xs">nothing yet</p>}
      {rows.map((r) => (
        <div key={r.k} className="space-y-0.5 text-xs">
          <div className="flex">
            <span>{r.k}</span>
            <span className="ml-auto text-[var(--color-dim)]">
              {r.jobs.toLocaleString()} jobs, {usd(r.value)} at market price
            </span>
          </div>
          <div className="h-1.5 bg-[var(--color-rule)]">
            <div className="h-full bg-[var(--color-accent)]" style={{ width: `${(r.jobs / total) * 100}%` }} />
          </div>
        </div>
      ))}
    </section>
  );
}
