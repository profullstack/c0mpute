"use client";

import { useCallback, useEffect, useState } from "react";
import { NotifyMe } from "@/components/notify-me";

type Kind = "shell" | "desktop" | "browser" | "mac" | "w3bs";
/** SSH boxes: the renter gives a public key and gets an ssh command. */
const sshKind = (k: Kind) => k === "shell" || k === "w3bs";
const label = (k: Kind) => (k === "w3bs" ? "W3BS OS box" : k);
type Rental = {
  id: string;
  kind: Kind;
  minutes?: number;
  minutes_paid?: number;
  /** Metered desktops (DIP 0048). */
  free_minutes_used?: number;
  /** VM desktops (DIP 0049): the environment, and whether it is a VM where the user has sudo. */
  desktop_env?: string;
  vm?: boolean;
  usd_per_hour?: number | null;
  browser?: { link: string; view_link: string };
  /** A shell reached over the c0mpute network (issue #725). */
  ssh?: { proxy_command: string; command: string };
  status: string;
  days: number;
  days_paid: number;
  charged_usd: number;
  price_usd_per_day?: number;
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
// Rent-a-desktop (DIP 0048): free minutes a day, then the host's hourly rate (this is the default).
const DESKTOP_FREE_MINUTES = 120;
const DESKTOP_USD_PER_HOUR = 0.2;
/** A desktop sold by the minute (an older one sold by the day has no minute cap). */
const DESKTOP_NAMES: Record<string, string> = { xfce: "Xfce", kde: "KDE Plasma", gnome: "GNOME" };
const meteredDesktop = (r: Rental) => r.kind === "desktop" && (r.minutes ?? 0) > 0;

/**
 * Buy a shell, desktop, W3BS OS box, Mac or browser session and manage this
 * account's rentals. `available: false` (a Mac when none is free) shows the
 * waitlist instead of the buy button, and still lists the renter's own
 * rentals. `prices` overrides `price` per kind in the kind picker.
 */
export function RentPanel(p: { kind?: Kind; price: number; prices?: Partial<Record<Kind, number>>; next: string; available?: boolean }) {
  const [rentals, setRentals] = useState<Rental[] | null | undefined>(undefined);
  const [kind, setKind] = useState<Kind>(p.kind ?? "shell");
  const [days, setDays] = useState(1);
  const [minutes, setMinutes] = useState(30);
  const [deskMinutes, setDeskMinutes] = useState(120);
  // "" is the standard desktop (a container); a name is a VM of your own with that environment.
  const [deskEnv, setDeskEnv] = useState("");
  const [deskEnvs, setDeskEnvs] = useState<string[]>([]);
  const [key, setKey] = useState("");
  const [sla, setSla] = useState(false);
  // Where the login details are emailed when the box is up (empty: the confirmed alert address, if any).
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<ApiError | null>(null);

  const load = useCallback(async () => {
    const r = await fetch("/api/v1/rentals", { cache: "no-store" });
    if (r.status === 401) return setRentals(null);
    if (r.ok) {
      const body = (await r.json()) as { data: Rental[]; desktop?: { desktops?: string[] } };
      setRentals(body.data);
      setDeskEnvs(body.desktop?.desktops ?? []);
    }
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
  // No Mac free: the waitlist needs no account, so show it signed out too.
  if (rentals === null && p.kind === "mac" && p.available === false)
    return (
      <section className={card} id="notify">
        <h2 className="font-bold">No Mac is free right now</h2>
        <p className="text-sm">
          We lease a Mac only when one is free: one renter per Mac, for at least a whole day (Apple&apos;s license). Leave your email and we will tell you once, when one is.
        </p>
        <NotifyMe topic="rent-mac" source="rent-mac" what="a Mac to rent" />
      </section>
    );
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

  const price = p.prices?.[kind] ?? p.price;
  const total = Math.round(days * price * 100) / 100;
  const browser = kind === "browser";
  const mac = kind === "mac";
  const desk = kind === "desktop";
  const cap = Math.round(Math.ceil(minutes / 5) * 5 * PER_MINUTE * 1000) / 1000;
  return (
    <div className="space-y-6">
      {mac && p.available === false ? (
        <section className={card} id="notify">
          <h2 className="font-bold">No Mac is free right now</h2>
          <p className="text-sm">
            We lease a Mac only when one is free: one renter per Mac, for at least a whole day (Apple&apos;s license). Leave your email and we will tell you once, when one is.
          </p>
          <NotifyMe topic="rent-mac" source="rent-mac" what="a Mac to rent" />
        </section>
      ) : (
      <section className={card} id="buy">
        <h2 className="font-bold">{browser ? "Start a remote browser" : `Rent a ${label(kind)}`}</h2>
        {!p.kind && (
          <div className="flex gap-2 text-sm" role="radiogroup" aria-label="kind">
            {(["shell", "desktop", "w3bs"] as const).map((k) => (
              <button key={k} type="button" role="radio" aria-checked={kind === k} className={kind === k ? btn : quiet} onClick={() => setKind(k)}>
                {label(k)}
              </button>
            ))}
          </div>
        )}
        {browser ? (
          <label className="block text-sm">
            at most{" "}
            <input type="number" min={5} max={720} step={5} value={minutes} onChange={(e) => setMinutes(Math.max(5, Math.min(720, Math.floor(Number(e.target.value) || 5))))} className="w-24 ml-2 bg-transparent border border-[var(--color-rule)] px-2 py-1" /> minutes
          </label>
        ) : desk ? (
          <label className="block text-sm">
            run for at most{" "}
            <input type="number" min={5} max={43200} step={5} value={deskMinutes} onChange={(e) => setDeskMinutes(Math.max(5, Math.min(43200, Math.floor(Number(e.target.value) || 5))))} className="w-24 ml-2 bg-transparent border border-[var(--color-rule)] px-2 py-1" /> minutes
            <span className="block mt-3">
              desktop{" "}
              <select value={deskEnvs.includes(deskEnv) ? deskEnv : ""} onChange={(e) => setDeskEnv(e.target.value)} className="ml-2 bg-transparent border border-[var(--color-rule)] px-2 py-1">
                <option value="">standard (Xfce, no root)</option>
                {deskEnvs.map((d) => (
                  <option key={d} value={d}>
                    {DESKTOP_NAMES[d] ?? d}: your own VM, with sudo
                  </option>
                ))}
              </select>
            </span>
          </label>
        ) : (
        <label className="block text-sm">
          days{" "}
          <input type="number" min={1} max={30} value={days} onChange={(e) => setDays(Math.max(1, Math.min(30, Math.floor(Number(e.target.value) || 1))))} className="w-20 ml-2 bg-transparent border border-[var(--color-rule)] px-2 py-1" />
        </label>
        )}
        {mac && (
          <label className="flex gap-2 items-start text-xs leading-5">
            <input type="checkbox" checked={sla} onChange={(e) => setSla(e.target.checked)} className="mt-1" />
            <span>
              I will use this Mac only for software development, building and testing, and I agree to Apple&apos;s{" "}
              <a href="https://www.apple.com/legal/sla/" target="_blank" rel="noreferrer">
                macOS Software License Agreement
              </a>{" "}
              (its section 3 covers leased Macs).
            </span>
          </label>
        )}
        {!browser && (
          <label className="block text-sm space-y-1">
            <span>email for the login details (optional): we send the user name, password, address and how to connect when it is up</span>
            <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" placeholder="you@example.com" className="w-full bg-transparent border border-[var(--color-rule)] px-2 py-1" />
          </label>
        )}
        {sshKind(kind) && (
          <label className="block text-sm space-y-1">
            <span>your SSH public key (the contents of ~/.ssh/id_ed25519.pub)</span>
            <textarea value={key} onChange={(e) => setKey(e.target.value)} rows={3} spellCheck={false} placeholder="ssh-ed25519 AAAA... you@laptop" className="w-full bg-transparent border border-[var(--color-rule)] px-2 py-1 font-mono text-xs" />
          </label>
        )}
        {browser ? (
          <p className="text-sm">
            <strong className="accent">${PER_MINUTE}/minute</strong>, billed in 5-minute blocks while it runs, from the moment it is up. At most <strong>${cap}</strong> for {Math.ceil(minutes / 5) * 5} minutes; stop it sooner and pay less. Nothing is charged if it does not start.
          </p>
        ) : desk ? (
          <p className="text-sm">
            {deskEnvs.length > 0 ? "Pick GNOME, KDE or Xfce and you get a whole VM of your own, logged in as a normal user with passwordless sudo. " : ""}
            <strong className="accent">{DESKTOP_FREE_MINUTES} minutes free every day</strong>, no balance needed. After that, pay as you go: from <strong>${DESKTOP_USD_PER_HOUR}/hour</strong>, billed in 5-minute blocks at the rate of the host that takes it (the cheapest one ready). Stop it sooner and pay less; with no balance it stops when the free minutes run out.
          </p>
        ) : (
          <p className="text-sm">
            <strong className="accent">${total}</strong> for {days} day{days === 1 ? "" : "s"} (${price}/day), charged from your balance once the box is up. Nothing is charged if it does not start.
          </p>
        )}
        <p>
          <button
            className={btn}
            disabled={busy || (sshKind(kind) && !key.trim()) || (mac && !sla)}
            onClick={() => call("/api/v1/rentals", browser ? { kind, minutes } : desk ? { kind, minutes: deskMinutes, ...(deskEnvs.includes(deskEnv) ? { desktop: deskEnv } : {}), ...(email.trim() ? { email: email.trim() } : {}) } : { kind, days, ...(sshKind(kind) ? { ssh_key: key.trim() } : {}), ...(mac ? { accept_apple_sla: true } : {}), ...(email.trim() ? { email: email.trim() } : {}) })}
          >
            {busy ? "working…" : browser ? `start a browser (up to $${cap})` : desk ? "start a desktop" : `rent a ${label(kind)} for $${total}`}
          </button>
        </p>
        {err && (
          <p className="text-sm text-[var(--color-danger,#e66)]" role="alert">
            {err.message}{" "}
            {err.code === "no_account" && <a href={`/api/auth/coinpay/login?link=1&next=${encodeURIComponent(p.next)}`}>connect CoinPay</a>}
            {err.top_up_url && err.code !== "no_account" && <a href={err.top_up_url}>top up your balance</a>}
            {err.code === "no_mac_available" && <a href="/rent/mac#notify">get notified</a>}
          </p>
        )}
      </section>
      )}

      <section className="space-y-3" aria-live="polite">
        <h2 className="font-bold">your rentals</h2>
        {rentals.length === 0 && <p className="text-sm text-[var(--color-dim)]">none yet</p>}
        <ul className="space-y-3">
          {rentals.map((r) => (
            <li key={r.id} className={card}>
              <p className="flex flex-wrap justify-between gap-2 text-sm">
                <span>
                  <strong>{label(r.kind)}</strong> <code className="text-xs">{r.id}</code>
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
                  ) : sshKind(r.kind) ? (
                    <>
                      <pre className="text-xs overflow-x-auto p-2 border border-[var(--color-rule)]">{r.connect}</pre>
                      {r.ssh && (
                        <p className="text-xs text-[var(--color-dim)]">
                          Over the c0mpute network with your own key, from any machine with the <a href="/cli">c0mpute CLI</a>: <code>c0mpute rent ssh {r.id}</code>, or in{" "}
                          <code>~/.ssh/config</code>: <code>Host {r.id}</code> <code>User {r.user}</code> <code>ProxyCommand {r.ssh.proxy_command}</code>, then <code>ssh {r.id}</code>.
                        </p>
                      )}
                    </>
                  ) : (
                    <>
                      <p>
                        <a href={r.connect}>{r.kind === "mac" ? "open the Mac →" : "open the desktop →"}</a>{" "}
                        <span className="text-[var(--color-dim)] text-xs">(works on a phone; add it to your home screen)</span>
                      </p>
                      <p className="text-xs text-[var(--color-dim)]">
                        {r.kind === "mac" ? (
                          <>
                            Sign in to macOS as <code>{r.user}</code> with password <code>{r.password}</code>. VNC client or Screen Sharing instead: <code>c0mpute rent connect {r.id}</code>.
                          </>
                        ) : (
                          <>
                            {r.vm ? (
                              <>
                                Your own VM ({DESKTOP_NAMES[r.desktop_env ?? ""] ?? r.desktop_env}): you are <code>{r.user}</code> with passwordless sudo, and your login password is the one below.{" "}
                              </>
                            ) : null}
                            VNC client instead: <code>c0mpute rent connect {r.id}</code> (password <code>{r.password}</code>).
                          </>
                        )}{" "}
                        Anyone with the open link can use it until it ends.
                      </p>
                    </>
                  )}
                  <p className="text-xs text-[var(--color-dim)]">
                    {meteredDesktop(r)
                      ? `${r.minutes_paid} of ${r.minutes} minutes used, ${r.free_minutes_used ?? 0} free ($${r.charged_usd} charged${r.usd_per_hour ? ` at $${r.usd_per_hour}/hour` : ""}) · runs through ${r.expires_at?.replace("T", " ").slice(11, 16)} UTC`
                      : r.kind === "browser"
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
                  {r.status === "running" && meteredDesktop(r) && (
                    <button className={quiet} disabled={busy} onClick={() => call(`/api/v1/rentals/${r.id}/extend`, { minutes: 60 })}>
                      +60 minutes (cap)
                    </button>
                  )}
                  {r.status === "running" && r.kind !== "browser" && !meteredDesktop(r) && (
                    <button className={quiet} disabled={busy} onClick={() => call(`/api/v1/rentals/${r.id}/extend`, { days: 1 })}>
                      +1 day (${r.price_usd_per_day ?? p.price})
                    </button>
                  )}
                  {r.status !== "stopping" && (
                    <button
                      className={quiet}
                      disabled={busy}
                      onClick={() =>
                        confirm(r.kind === "mac" ? "End this rental now? The Mac is wiped and unused days are not refunded (it stays reserved for you until they run out)." : "End this rental now? Everything on the box is deleted and unused days are not refunded.") &&
                        call(`/api/v1/rentals/${r.id}/stop`)
                      }
                    >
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
