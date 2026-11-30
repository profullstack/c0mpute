"use client";

import { useCallback, useEffect, useState } from "react";

type Kind = "shell" | "desktop" | "browser" | "mac";
type Rental = {
  id: string;
  kind: Kind;
  minutes?: number;
  minutes_paid?: number;
  browser?: { link: string; view_link: string };
  status: string;
  days: number;
  days_paid: number;
  charged_usd: number;
  expires_at: string | null;
  connect: string | null;
  user: string;
  password?: string | null;
  error: string | null;
  created_at: string;
};
type ApiError = { message?: string; code?: string; top_up_url?: string };

const card = "border border-[var(--color-rule)] bg-[var(--color-card)] rounded-lg p-4 sm:p-5 space-y-3";
const btn = "border border-[var(--color-accent)] px-3 py-1.5 accent hover:bg-[var(--color-accent-dim)] disabled:opacity-50";
const quiet = "border border-[var(--color-rule)] px-3 py-1.5 text-[var(--color-dim)] hover:text-[var(--color-fg)] disabled:opacity-50";
const ACTIVE = ["pending", "starting", "running", "stopping"];

/** Browser sessions (DIP 0041): per minute, in 5-minute blocks. */
const PER_MINUTE = 0.005;

/** Buy a shell, desktop or browser session and manage this account's rentals. */
export function RentPanel(p: { kind?: Kind; price: number; next: string }) {
  const [rentals, setRentals] = useState<Rental[] | null | undefined>(undefined);
  const [kind, setKind] = useState<Kind>(p.kind ?? "shell");
  const [days, setDays] = useState(1);
  const [minutes, setMinutes] = useState(30);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<ApiError | null>(null);

  const load = useCallback(async () => {
    const r = await fetch("/api/v1/rentals", { cache: "no-store" });
    if (r.status === 401) return setRentals(null);
    if (r.ok) setRentals(((await r.json()) as { data: Rental[] }).data);
  }, []);
  useEffect(() => {
    load();
  }, [load]);
  const waiting = rentals?.some((r) => r.status === "pending" || r.status === "starting" || r.status === "stopping");
  useEffect(() => {
    if (!waiting) return;
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  }, [waiting, load]);

  async function call(url: string, body?: unknown) {
    setBusy(true);
    setErr(null);
    try {
      const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) setErr((j as { error?: ApiError }).error ?? { message: `HTTP ${r.status}` });
      await load();
    } finally {
      setBusy(false);
    }
  }

  if (rentals === undefined) return <section className={card}>loading…</section>;
  if (rentals === null)
    return (
      <section className={card}>
        <h2 className="font-bold">Sign in to rent</h2>
        <p className="text-sm">Rentals are paid from your c0mpute balance, which you top up with CoinPay. Sign in, then come back here.</p>
        <p>
          <a className={btn} href={`/api/auth/coinpay/login?next=${encodeURIComponent(p.next)}`}>
            sign in with CoinPay
          </a>
        </p>
      </section>
    );

  const total = days * p.price;
  const browser = kind === "browser";
  const cap = Math.round(Math.ceil(minutes / 5) * 5 * PER_MINUTE * 1000) / 1000;
  return (
    <div className="space-y-6">
      <section className={card} id="buy">
        <h2 className="font-bold">{browser ? "Start a remote browser" : `Rent a ${kind}`}</h2>
        {!p.kind && (
          <div className="flex gap-2 text-sm" role="radiogroup" aria-label="kind">
            {(["shell", "desktop"] as const).map((k) => (
              <button key={k} type="button" role="radio" aria-checked={kind === k} className={kind === k ? btn : quiet} onClick={() => setKind(k)}>
                {k}
              </button>
            ))}
          </div>
        )}
        {browser ? (
          <label className="block text-sm">
            at most{" "}
            <input type="number" min={5} max={720} step={5} value={minutes} onChange={(e) => setMinutes(Math.max(5, Math.min(720, Math.floor(Number(e.target.value) || 5))))} className="w-24 ml-2 bg-transparent border border-[var(--color-rule)] px-2 py-1" /> minutes
          </label>
        ) : (
        <label className="block text-sm">
          days{" "}
          <input type="number" min={1} max={30} value={days} onChange={(e) => setDays(Math.max(1, Math.min(30, Math.floor(Number(e.target.value) || 1))))} className="w-20 ml-2 bg-transparent border border-[var(--color-rule)] px-2 py-1" />
        </label>
        )}
        {(kind === "shell" || kind === "mac") && (
          <label className="block text-sm space-y-1">
            <span>your SSH public key (the contents of ~/.ssh/id_ed25519.pub)</span>
            <textarea value={key} onChange={(e) => setKey(e.target.value)} rows={3} spellCheck={false} placeholder="ssh-ed25519 AAAA... you@laptop" className="w-full bg-transparent border border-[var(--color-rule)] px-2 py-1 font-mono text-xs" />
          </label>
        )}
        {browser ? (
          <p className="text-sm">
            <strong className="accent">${PER_MINUTE}/minute</strong>, billed in 5-minute blocks while it runs, from the moment it is up. At most <strong>${cap}</strong> for {Math.ceil(minutes / 5) * 5} minutes; stop it sooner and pay less. Nothing is charged if it does not start.
          </p>
        ) : (
          <p className="text-sm">
            <strong className="accent">${total}</strong> for {days} day{days === 1 ? "" : "s"} (${p.price}/day), charged from your balance once the box is up. Nothing is charged if it does not start.
          </p>
        )}
        <p>
          <button className={btn} disabled={busy || ((kind === "shell" || kind === "mac") && !key.trim())} onClick={() => call("/api/v1/rentals", browser ? { kind, minutes } : { kind, days, ...(kind === "shell" || kind === "mac" ? { ssh_key: key.trim() } : {}) })}>
            {busy ? "working…" : browser ? `start a browser (up to $${cap})` : `rent ${kind} for $${total}`}
          </button>
        </p>
        {err && (
          <p className="text-sm text-[var(--color-danger,#e66)]" role="alert">
            {err.message}{" "}
            {err.code === "no_account" && <a href={`/api/auth/coinpay/login?link=1&next=${encodeURIComponent(p.next)}`}>connect CoinPay</a>}
            {err.top_up_url && err.code !== "no_account" && <a href={err.top_up_url}>top up your balance</a>}
          </p>
        )}
      </section>

      <section className="space-y-3" aria-live="polite">
        <h2 className="font-bold">your rentals</h2>
        {rentals.length === 0 && <p className="text-sm text-[var(--color-dim)]">none yet</p>}
        <ul className="space-y-3">
          {rentals.map((r) => (
            <li key={r.id} className={card}>
              <p className="flex flex-wrap justify-between gap-2 text-sm">
                <span>
                  <strong>{r.kind}</strong> <code className="text-xs">{r.id}</code>
                </span>
                <span className={r.status === "running" ? "accent" : "text-[var(--color-dim)]"}>{r.status === "pending" || r.status === "starting" ? `${r.status}… (a minute or two)` : r.status}</span>
              </p>
              {r.status === "running" && r.connect && (
                <div className="text-sm space-y-1">
                  {r.kind === "browser" ? (
                    <>
                      <p>
                        <a href={r.connect}>watch and drive it →</a> <span className="text-[var(--color-dim)] text-xs">(works on a phone)</span>
                      </p>
                      {r.browser?.view_link && (
                        <p className="text-xs">
                          watch-only link to share:{" "}
                          <button className="underline" onClick={() => navigator.clipboard?.writeText(r.browser!.view_link)}>
                            copy
                          </button>
                        </p>
                      )}
                      <p className="text-xs text-[var(--color-dim)]">
                        From code: <code>c0mpute rent cdp {r.id}</code>, then Puppeteer or Playwright on <code>http://127.0.0.1:9222</code>. Anyone with the drive link can use it until it ends.
                      </p>
                    </>
                  ) : r.kind === "shell" ? (
                    <pre className="text-xs overflow-x-auto p-2 border border-[var(--color-rule)]">{r.connect}</pre>
                  ) : (
                    <>
                      <p>
                        <a href={r.connect}>open the desktop →</a>{" "}
                        <span className="text-[var(--color-dim)] text-xs">(works on a phone; add it to your home screen)</span>
                      </p>
                      <p className="text-xs text-[var(--color-dim)]">
                        VNC client instead: <code>c0mpute rent connect {r.id}</code> (password <code>{r.password}</code>). Anyone with the
                        open link can use the desktop until it ends.
                      </p>
                      {r.kind === "mac" && (
                        <p className="text-xs text-[var(--color-dim)]">
                          Shell: <code>c0mpute rent ssh {r.id}</code> (user <code>admin</code>, your key; the same password unlocks the screen).
                        </p>
                      )}
                    </>
                  )}
                  <p className="text-xs text-[var(--color-dim)]">
                    {r.kind === "browser"
                      ? `${r.minutes_paid} of ${r.minutes} minutes paid ($${r.charged_usd}) · paid through ${r.expires_at?.replace("T", " ").slice(11, 16)} UTC`
                      : `until ${r.expires_at?.replace("T", " ").slice(0, 16)} UTC · ${r.days_paid} day${r.days_paid === 1 ? "" : "s"} paid ($${r.charged_usd})`}
                  </p>
                </div>
              )}
              {r.error && <p className="text-xs text-[var(--color-dim)]">{r.error}</p>}
              {ACTIVE.includes(r.status) && (
                <p className="flex flex-wrap gap-2 text-sm">
                  {r.status === "running" && r.kind === "browser" && (
                    <button className={quiet} disabled={busy} onClick={() => call(`/api/v1/rentals/${r.id}/extend`, { minutes: 30 })}>
                      +30 minutes (cap)
                    </button>
                  )}
                  {r.status === "running" && r.kind !== "browser" && (
                    <button className={quiet} disabled={busy} onClick={() => call(`/api/v1/rentals/${r.id}/extend`, { days: 1 })}>
                      +1 day (${p.price})
                    </button>
                  )}
                  {r.status !== "stopping" && (
                    <button className={quiet} disabled={busy} onClick={() => confirm("End this rental now? Everything on the box is deleted and unused days are not refunded.") && call(`/api/v1/rentals/${r.id}/stop`)}>
                      stop
                    </button>
                  )}
                </p>
              )}
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
