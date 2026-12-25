"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { SignInOptions } from "@/components/sign-in-options";
import type { OfferState, Trading } from "@/lib/fleet-live/trading";

// Mirrors lib/fleet-live/live.ts Live (loose: this is a client file).
type Who = { kind: "yours"; node: string; label: string | null } | { kind: "account"; peer: string } | { kind: "chat" } | { kind: "unlinked"; peer: string } | { kind: "unknown" };
type Paid = { state: "charged" | "unpaid" | "own" | "open" | "elsewhere" | "none"; reason?: string | null };
type WebFetchRow = { who: Who; jobs: number; charged_jobs: number; charged_usd: number; unpaid_jobs: number; unpaid_usd: number; open_jobs: number; own_jobs: number; unpaid_reason: string | null };
type Job = { paid?: Paid; job_id: string; node: string; type: string; at: number; busy_s: number; value_usd: number; who: Who };
type Money = { jobs: number; customer_usd: number; own_usd: number; unpaid_usd: number; own_jobs: number; if_paid_usd: number };
type OtherJobs = { type: string; who: Who; jobs_1h: number; jobs_24h: number; income_1h_usd: number; income_24h_usd: number; unpaid_1h_usd: number; unpaid_24h_usd: number };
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
  others?: OtherJobs[];
  trading?: Trading;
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

const OFFER: Record<OfferState, { text: string; tone: string }> = {
  sold: { text: "sold, working for a buyer", tone: "accent" },
  for_sale: { text: "for sale", tone: "accent" },
  checking: { text: "checking with the market", tone: "text-[var(--color-warn)]" },
  withdrawing: { text: "coming off sale", tone: "text-[var(--color-dim)]" },
  practice: { text: "practice only, not for sale", tone: "text-[var(--color-warn)]" },
};
const TONE = { good: "accent", bad: "text-[var(--color-warn)]", plain: "text-[var(--color-dim)]" };
const thing = (r: string) => (r === "cpu" ? "processor time" : r.startsWith("gpu") ? "graphics card" : r);

function OutsideMarkets({ t, now }: { t?: Trading; now: number }) {
  if (!t || t.live + t.practice + t.silent === 0) return null;
  return (
    <section className="space-y-2" aria-label="selling on outside markets">
      <h2 className="font-bold">selling on outside markets</h2>
      <p className="text-[var(--color-dim)]">
        {t.live} trading for real, {t.practice} practising{t.silent ? `, ${t.silent} not reporting` : ""}. Paid in 30 days: {usd(t.earned_30d_usd)}, on its way: {usd(t.coming_30d_usd)}.
      </p>
      {t.offers.length === 0 ? (
        <p className="text-[var(--color-dim)]">Nothing is for sale right now.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead className="text-[var(--color-dim)]">
              <tr>
                <th className="text-left font-normal py-1">machine</th>
                <th className="text-left font-normal">market</th>
                <th className="text-left font-normal">selling</th>
                <th className="text-left font-normal">now</th>
                <th className="text-right font-normal">price an hour</th>
              </tr>
            </thead>
            <tbody>
              {t.offers.map((o) => (
                <tr key={`${o.node}|${o.market}|${o.resource}`} className="border-t border-[var(--color-rule)]">
                  <td className="py-1">{name(o)}</td>
                  <td>{o.market}</td>
                  <td>{thing(o.resource)}</td>
                  <td className={OFFER[o.state].tone}>{OFFER[o.state].text}</td>
                  <td className="text-right">{o.ask_usd == null ? "?" : usd(o.ask_usd)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {t.events.length > 0 && (
        <ul className="text-xs space-y-1">
          {t.events.map((e) => (
            <li key={e.id}>
              <span className="text-[var(--color-dim)]">{ago(e.at * 1000, now)}</span> {name(e)} · <span className={TONE[e.tone]}>{e.text}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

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

      <Others rows={live.others} />

      <PerMinute data={live.per_minute} />

      <section className="space-y-2" aria-label="machines">
        <h2 className="font-bold">machines</h2>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[1100px] text-xs">
            <thead className="text-[var(--color-dim)]">
              <tr>
                <td colSpan={2} />
                <th colSpan={6} scope="colgroup" className="text-center font-normal py-1 border-l border-[var(--color-rule)]">last hour</th>
                <th colSpan={6} scope="colgroup" className="text-center font-normal py-1 border-l border-[var(--color-rule)]">last 24 hours</th>
                <td className="border-l border-[var(--color-rule)]" />
              </tr>
              <tr className="align-bottom">
                <th className="text-left font-normal py-1">machine</th>
                <th className="text-left font-normal">now</th>
                {[1, 24].flatMap((w) =>
                  ["jobs", "cost", "real income", "real profit", "income if we paid", "profit if we paid"].map((h, k) => (
                    <th key={`${w}${h}`} className={`text-right font-normal px-1.5 ${k ? "" : "border-l border-[var(--color-rule)]"}`}>{h}</th>
                  )),
                )}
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
                    <div className="text-[var(--color-dim)]">busy {Math.round(m.busy_1h * 100)}%</div>
                  </td>
                  <Window jobs={m.jobs_1h} m={m.money_1h} cost={m.cost_1h_usd} />
                  <Window jobs={m.jobs_24h} m={m.money_24h} cost={m.cost_1h_usd * 24} />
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

      <OutsideMarkets t={live.trading} now={now} />

      {live.buyers && live.buyers.length > 0 && (
        <section className="space-y-2">
          <h2 className="font-bold">buying for users</h2>
          <p className="text-[var(--color-dim)]">
            Some of your machines and gateways also buy jobs for users. They buy under a second id, listed here; the machine itself is counted once, above.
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
        Only &quot;real income&quot; is money. &quot;If we paid&quot; and the price of a job are market prices. More on <a href="/dashboard/earnings">earnings</a>. Who a job was for comes from the buying node&apos;s account link: chat jobs are bought by gateways for chat users, who are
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

/** The least the fleet should earn: income at twice what it costs. */
const TARGET_X = 2;
const times = (income: number | null, cost: number) => (income == null || cost <= 0 ? null : income / cost);
const timesText = (x: number) => `${x >= 10 ? Math.round(x) : x.toFixed(1)}x`;
const timesTone = (x: number | null) => (x == null ? "text-[var(--color-dim)]" : x >= TARGET_X ? "accent" : "text-[var(--color-warn)]");
const profitTone = (n: number | null) => (n == null || n === 0 ? "text-[var(--color-dim)]" : n < 0 ? "text-[var(--color-warn)]" : "accent");

/** The same four lines twice: with only other people's jobs, and as if our own jobs were paid too. */
function MoneyTable({ t }: { t: Live["totals"] }) {
  const a = t.money_1h;
  const b = t.money_24h;
  const less = (income: number | undefined, cost: number) => (income == null ? null : income - cost);
  return (
    <section className="space-y-3" aria-label="income and cost">
      <h2 className="font-bold">are we making money?</h2>
      <div className="grid lg:grid-cols-2 gap-4">
        <Scenario
          title="real money"
          sub="only jobs other people bought"
          jobs={[a ? a.jobs - a.own_jobs : null, b ? b.jobs - b.own_jobs : null]}
          income={[a?.customer_usd ?? null, b?.customer_usd ?? null]}
          cost={[t.cost_1h_usd, t.cost_24h_usd]}
          profit={[less(a?.customer_usd, t.cost_1h_usd), less(b?.customer_usd, t.cost_24h_usd)]}
        />
        <Scenario
          title="if our own jobs were paid too"
          sub="every job at its market price, as if we were customers"
          jobs={[a?.jobs ?? null, b?.jobs ?? null]}
          income={[a?.if_paid_usd ?? null, b?.if_paid_usd ?? null]}
          cost={[t.cost_1h_usd, t.cost_24h_usd]}
          profit={[less(a?.if_paid_usd, t.cost_1h_usd), less(b?.if_paid_usd, t.cost_24h_usd)]}
        />
      </div>
      <p className="text-xs text-[var(--color-dim)]">
        Income is after the 5% fee. Cost is what all the machines cost to run, busy or not{t.cost_estimated ? `; ${t.cost_estimated} of ${t.machines} are estimated from hardware, set real costs on /dashboard/earnings` : ""}.
        Break even is 1x; the goal is {TARGET_X}x, {usd((t.cost_24h_usd * TARGET_X) / 0.95)} a day charged to customers at today&apos;s cost. Rentals are not counted. Chat is bought by our gateways, so it counts as ours, whoever typed it.
      </p>
    </section>
  );
}

type Pair = [number | null, number | null];
function Scenario({ title, sub, jobs, income, cost, profit }: { title: string; sub: string; jobs: Pair; income: Pair; cost: Pair; profit: Pair }) {
  const ratio: Pair = [times(income[0], cost[0] ?? 0), times(income[1], cost[1] ?? 0)];
  const rows: { k: string; v: Pair; f: (n: number) => string; bold?: boolean; tone?: (n: number | null) => string }[] = [
    { k: "jobs", v: jobs, f: (n) => n.toLocaleString() },
    { k: "income", v: income, f: usd },
    { k: "cost", v: cost, f: usd },
    { k: "profit or loss", v: profit, f: signed, bold: true, tone: profitTone },
    { k: `income vs cost (goal: ${TARGET_X}x or more)`, v: ratio, f: timesText, bold: true, tone: timesTone },
  ];
  return (
    <table className="w-full border border-[var(--color-rule)] bg-[var(--color-card)]">
      <thead>
        <tr className="align-bottom">
          <th scope="col" className="text-left font-normal p-2 sm:p-3">
            <div className="font-bold">{title}</div>
            <div className="text-xs text-[var(--color-dim)]">{sub}</div>
          </th>
          <th scope="col" className="text-right font-normal text-xs text-[var(--color-dim)] p-2 sm:p-3">last hour</th>
          <th scope="col" className="text-right font-normal text-xs text-[var(--color-dim)] p-2 sm:p-3">last 24 hours</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.k} className={`border-t border-[var(--color-rule)] ${r.bold ? "font-bold" : ""}`}>
            <th scope="row" className={`text-left p-2 sm:p-3 ${r.bold ? "" : "font-normal"}`}>{r.k}</th>
            {r.v.map((n, i) => (
              <td key={i} className={`text-right p-2 sm:p-3 text-base whitespace-nowrap ${r.tone?.(n) ?? ""}`}>{n == null ? "?" : r.f(n)}</td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** Every job somebody else bought, by what it was and who bought it. */
function Others({ rows }: { rows?: OtherJobs[] }) {
  return (
    <section className="space-y-2" aria-label="jobs that are not ours">
      <h2 className="font-bold">jobs that are not ours</h2>
      {!rows ? (
        <p className="text-[var(--color-dim)]">The job ledger did not answer.</p>
      ) : rows.length === 0 ? (
        <p className="text-[var(--color-dim)]">None in the last hour. None in the last 24 hours.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[720px] text-xs">
            <thead className="text-[var(--color-dim)]">
              <tr>
                <td colSpan={2} />
                <th colSpan={3} scope="colgroup" className="text-center font-normal py-1 border-l border-[var(--color-rule)]">last hour</th>
                <th colSpan={3} scope="colgroup" className="text-center font-normal py-1 border-l border-[var(--color-rule)]">last 24 hours</th>
              </tr>
              <tr>
                <th className="text-left font-normal py-1">what</th>
                <th className="text-left font-normal">who</th>
                {[0, 1].flatMap((i) => ["jobs", "income", "not paid"].map((h, k) => <th key={`${i}${h}`} className={`text-right font-normal px-2 ${k ? "" : "border-l border-[var(--color-rule)]"}`}>{h}</th>))}
              </tr>
            </thead>
            <tbody>
              {rows.slice(0, 100).map((r, i) => (
                <tr key={i} className="border-t border-[var(--color-rule)]">
                  <td className="py-1">{what(r.type)}</td>
                  <td>{whoText(r.who)}</td>
                  {([[r.jobs_1h, r.income_1h_usd, r.unpaid_1h_usd], [r.jobs_24h, r.income_24h_usd, r.unpaid_24h_usd]] as const).flatMap(([jobs, income, unpaid], w) => [
                    <td key={`${w}j`} className="text-right px-2 border-l border-[var(--color-rule)]">{jobs.toLocaleString()}</td>,
                    <td key={`${w}i`} className={`text-right px-2 ${income ? "accent" : ""}`}>{usd(income)}</td>,
                    <td key={`${w}u`} className={`text-right px-2 ${unpaid ? "text-[var(--color-warn)]" : "text-[var(--color-dim)]"}`}>{usd(unpaid)}</td>,
                  ])}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

/** One machine over one window: the same numbers as the two tables above. */
function Window({ jobs, m, cost }: { jobs: number; m: Money | null; cost: number }) {
  const cell = "text-right px-1.5 whitespace-nowrap";
  const real = m ? m.customer_usd - cost : null;
  const paid = m ? m.if_paid_usd - cost : null;
  const x = m ? times(m.if_paid_usd, cost) : null;
  return (
    <>
      <td className={`${cell} border-l border-[var(--color-rule)]`}>{jobs.toLocaleString()}</td>
      <td className={cell}>{usd(cost)}</td>
      <td className={cell}>{m ? usd(m.customer_usd) : "?"}</td>
      <td className={`${cell} ${profitTone(real)}`}>{real == null ? "?" : signed(real)}</td>
      <td className={cell}>{m ? usd(m.if_paid_usd) : "?"}</td>
      <td className={`${cell} ${x == null ? profitTone(paid) : timesTone(x)}`}>
        {paid == null ? "?" : signed(paid)}
        {x != null && <div>{timesText(x)}</div>}
      </td>
    </>
  );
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
