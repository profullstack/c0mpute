"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { SignInOptions } from "@/components/sign-in-options";

type Pack = { id: string; asks: number; price_usd: number };
type Status = {
  coinpay: boolean;
  trial: { started_at: string; ends_at: string; days_left: number } | null;
  subscriptions: { plan: string; paid_until: string; active: boolean }[];
  experts: { slug: string; state: string; allowed: boolean }[];
  asks: { free_per_day: number; free_used: number; free_left: number; resets_at: string; pack_asks: number };
  packs: Pack[];
};
type Turn = { role: "user" | "assistant"; content: string; error?: boolean };

const card = "border border-[var(--color-rule)] bg-[var(--color-card)] rounded-lg p-4 sm:p-5 space-y-3";
const btn = "border border-[var(--color-accent)] px-3 py-1.5 accent hover:bg-[var(--color-accent-dim)] disabled:opacity-50";
const quiet = "border border-[var(--color-rule)] px-3 py-1.5 text-[var(--color-dim)] hover:text-[var(--color-fg)] disabled:opacity-50 text-left";
const day = (s: string) => s.slice(0, 10);
const perAsk = (p: Pack) => `$${(p.price_usd / p.asks).toFixed(2)} an ask`;

/** Free asks and pack asks left, the ask packs to buy, and a small chat with one expert. */
export function ExpertPanel(p: { slug: string; name: string; disclaimer: string | null; examples: string[]; freePerDay: number; packs: Pack[] }) {
  const [status, setStatus] = useState<Status | null | undefined>(undefined);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [pack, setPack] = useState<string>(p.packs[0]?.id ?? "");
  const [email, setEmail] = useState("");
  const [payErr, setPayErr] = useState<string | null>(null);
  const [paying, setPaying] = useState(false);
  const [out, setOut] = useState(false);
  const box = useRef<HTMLTextAreaElement>(null);

  const load = useCallback(async () => {
    const r = await fetch("/api/v1/experts/me");
    if (r.status === 401) return setStatus(null);
    if (r.ok) setStatus(await r.json());
  }, []);
  useEffect(() => {
    load();
    // CoinPay confirms a pack a few seconds after the redirect back.
    if (new URLSearchParams(location.search).get("paid") === "1") {
      const a = setTimeout(load, 4000);
      const b = setTimeout(load, 15000);
      return () => {
        clearTimeout(a);
        clearTimeout(b);
      };
    }
  }, [load]);

  const mine = status?.experts.find((e) => e.slug === p.slug);
  const active = status?.subscriptions.filter((s) => s.active && (s.plan === p.slug || s.plan === "all")) ?? [];
  const next = `/experts/${p.slug}`;

  async function ask(text: string) {
    const q = text.trim();
    if (!q || busy) return;
    const history = [...turns.filter((t) => !t.error), { role: "user" as const, content: q }];
    setTurns([...turns, { role: "user", content: q }]);
    setInput("");
    setBusy(true);
    try {
      const r = await fetch(`/api/v1/experts/${p.slug}/ask`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ messages: history.slice(-12).map(({ role, content }) => ({ role, content })) }),
      });
      const j = await r.json().catch(() => ({}));
      if (r.status === 402 && j?.error?.reason === "out_of_asks") setOut(true);
      if (!r.ok) throw new Error(j?.error?.message || `HTTP ${r.status}`);
      const answer = j?.choices?.[0]?.message?.content || "(empty answer: try again or rephrase)";
      setTurns((t) => [...t, { role: "assistant", content: answer }]);
    } catch (e) {
      setTurns((t) => [...t, { role: "assistant", content: e instanceof Error ? e.message : String(e), error: true }]);
    } finally {
      setBusy(false);
      load();
    }
  }

  async function buy(e: React.FormEvent) {
    e.preventDefault();
    setPayErr(null);
    setPaying(true);
    try {
      const r = await fetch("/api/v1/experts/packs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pack, email, next }) });
      const j = await r.json().catch(() => ({}));
      if (r.ok && j.url) location.href = j.url;
      else setPayErr(j?.error?.message || `could not open checkout (HTTP ${r.status})`);
    } catch (err) {
      setPayErr(err instanceof Error ? err.message : String(err));
    } finally {
      setPaying(false);
    }
  }

  if (status === undefined) return <section className={card}>loading…</section>;

  if (status === null)
    return (
      <section className={card}>
        <h2 className="font-bold">Ask {p.name}</h2>
        <p className="text-sm">
          Sign in to ask: every account gets <strong className="accent">{p.freePerDay} free asks a day</strong>. A passkey is enough, no payment details.
        </p>
        <SignInOptions next={next} />
        <Examples examples={p.examples} />
      </section>
    );

  const a = status.asks;
  const covered = active.length > 0 || mine?.state === "trial";
  const noAsks = !covered && a.free_left === 0 && a.pack_asks === 0;
  const packs = status.packs.length ? status.packs : p.packs;

  return (
    <>
      <section className={card} aria-live="polite">
        <h2 className="font-bold">Ask {p.name}</h2>
        <p className="text-sm text-[var(--color-dim)]">
          {active.length > 0 ? (
            <>Subscribed ({active[0].plan === "all" ? "all experts" : p.name}) until {day(active[0].paid_until)}: asks are not counted.</>
          ) : mine?.state === "trial" && status.trial ? (
            <>
              Free trial: {status.trial.days_left} days left (ends {day(status.trial.ends_at)}). After it: {a.free_per_day} free asks a day, then ask packs.
            </>
          ) : (
            <>
              <strong className={a.free_left > 0 ? "accent" : ""}>
                {a.free_left} of {a.free_per_day}
              </strong>{" "}
              free asks left today (more at 00:00 UTC) · <strong className={a.pack_asks > 0 ? "accent" : ""}>{a.pack_asks.toLocaleString()}</strong> pack asks
              {a.free_left === 0 && a.pack_asks > 0 ? ": your next question spends one" : ""}
              {noAsks ? (
                <>
                  . <a href="#packs">Buy an ask pack</a> to keep asking.
                </>
              ) : (
                ""
              )}
            </>
          )}
        </p>

        <ol className="space-y-3">
          {turns.map((t, i) => (
            <li key={i} className={t.role === "user" ? "text-[var(--color-dim)]" : ""}>
              <span className="text-xs accent">{t.role === "user" ? "you" : p.name.toLowerCase()}</span>
              <div className="whitespace-pre-wrap text-sm leading-6 break-words" style={t.error ? { color: "var(--color-warn)" } : undefined}>
                {t.content}
              </div>
              {t.role === "assistant" && !t.error && p.disclaimer && <p className="text-xs mt-1" style={{ color: "var(--color-warn)" }}>{p.disclaimer}</p>}
            </li>
          ))}
          {busy && <li className="text-sm text-[var(--color-dim)]">thinking on the network… (usually 10-90 s)</li>}
        </ol>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            ask(input);
          }}
          className="space-y-2"
        >
          <label className="sr-only" htmlFor="expert-q">
            Your question
          </label>
          <textarea
            id="expert-q"
            ref={box}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) ask(input);
            }}
            rows={4}
            maxLength={20000}
            placeholder={p.examples[0]}
            className="w-full bg-[var(--color-bg)] border border-[var(--color-rule)] p-2 text-sm"
          />
          <button className={btn} disabled={busy || !input.trim()}>
            {busy ? "asking…" : "ask"}
          </button>
        </form>
        {turns.length === 0 && (
          <Examples
            examples={p.examples}
            onPick={(q) => {
              setInput(q);
              box.current?.focus();
            }}
          />
        )}
      </section>

      {!covered && packs.length > 0 && (
        <section id="packs" className={`${card} ${out || noAsks ? "!border-[var(--color-accent)]" : ""}`}>
          <h2 className="font-bold">Ask packs</h2>
          <p className="text-sm text-[var(--color-dim)]">
            Pay as you go: buy a pack, spend one ask per question once the day&apos;s {a.free_per_day} free asks are gone. Pack asks work on every expert and never expire. Nothing renews.
          </p>
          <form onSubmit={buy} className="space-y-3 text-sm">
            <fieldset className="grid gap-2 sm:grid-cols-3">
              <legend className="sr-only">Pack</legend>
              {packs.map((x) => (
                <label key={x.id} className={`flex flex-col gap-0.5 border px-3 py-2 cursor-pointer ${pack === x.id ? "border-[var(--color-accent)]" : "border-[var(--color-rule)]"}`}>
                  <span className="flex gap-2 items-center">
                    <input type="radio" name="pack" checked={pack === x.id} onChange={() => setPack(x.id)} />
                    <strong className="accent">{x.asks.toLocaleString()} asks</strong>
                  </span>
                  <span>${x.price_usd}</span>
                  <span className="text-xs text-[var(--color-dim)]">{perAsk(x)}</span>
                </label>
              ))}
            </fieldset>
            <label className="block">
              Receipt email{" "}
              <input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} className="bg-[var(--color-bg)] border border-[var(--color-rule)] px-2 py-1 w-full sm:w-72" />
            </label>
            <button className={btn} disabled={paying || !pack}>
              {paying ? "opening checkout…" : "buy with CoinPay"}
            </button>
            {payErr && <p style={{ color: "var(--color-warn)" }}>{payErr}</p>}
            <p className="text-xs text-[var(--color-dim)]">
              The asks are added to this c0mpute account when CoinPay confirms the payment, usually within a minute. A question that gets no answer does not cost an ask.
            </p>
          </form>
        </section>
      )}
    </>
  );
}

function Examples({ examples, onPick }: { examples: string[]; onPick?: (q: string) => void }) {
  return (
    <div className="space-y-1">
      <p className="text-xs text-[var(--color-dim)]">example questions</p>
      <ul className="grid gap-1.5">
        {examples.map((q) => (
          <li key={q}>
            {onPick ? (
              <button type="button" className={`${quiet} w-full text-sm`} onClick={() => onPick(q)}>
                {q}
              </button>
            ) : (
              <span className="text-sm text-[var(--color-dim)]">· {q}</span>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
