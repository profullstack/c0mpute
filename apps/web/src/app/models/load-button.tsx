"use client";

import { useEffect, useState } from "react";

export type LoadState = {
  status?: string;
  node?: string | null;
  phase?: string | null;
  source?: string | null;
  bytes_done?: number | null;
  bytes_total?: number | null;
  percent?: number | null;
  eta_s?: number | null;
  error?: string;
};

const mb = (b: number) => (b >= 1024 ** 3 ? `${(b / 1024 ** 3).toFixed(1)} GB` : `${Math.round(b / 1024 ** 2)} MB`);

/** "40 s", "12 min", "3.5 h". */
export const duration = (s: number) => (s < 90 ? `${Math.round(s)} s` : s < 5400 ? `${Math.round(s / 60)} min` : `${(s / 3600).toFixed(1)} h`);

/** The line under a row while a model installs (pure, tested). */
export function progressText(id: string, s: LoadState): string {
  const node = s.node ?? "a c0mpute node";
  if (s.status === "warm") return `Ready on ${node}`;
  if (s.status === "error") return `Failed: ${s.error ?? "the install failed"}`;
  if (s.phase === "loading") return `Loading into memory on ${node}…`;
  if (s.phase === "starting") return `Starting the install on ${node}…`;
  if (s.status === "loading" || s.phase === "downloading") {
    const parts = [`Installing ${id} on ${node}…`];
    if (s.percent != null) parts.push(`${Math.round(s.percent)}%`);
    if (s.bytes_done != null && s.bytes_total != null) parts.push(`${mb(s.bytes_done)} / ${mb(s.bytes_total)}`);
    if (s.eta_s != null) parts.push(`~${duration(s.eta_s)} left`);
    if (s.source) parts.push(`from ${s.source}`);
    return parts.join(" · ");
  }
  return `Picking a node with room for ${id}…`;
}

const PENDING = "c0mpute-install";

// Storage can be blocked; then the click just has to be repeated after sign-in.
const pending = {
  get: () => {
    try {
      return sessionStorage.getItem(PENDING);
    } catch {
      return null;
    }
  },
  set: (id: string) => {
    try {
      sessionStorage.setItem(PENDING, id);
    } catch {}
  },
  clear: () => {
    try {
      sessionStorage.removeItem(PENDING);
    } catch {}
  },
};

/** Where a signed-out click goes: sign in, then back to the model's section. */
export const signInUrl = (section: string) => `/signin?next=${encodeURIComponent(`/models#${section}`)}`;

/** What the button says for a model's status. */
export const buttonLabel = (status: string) => (status === "loading" ? "Show install progress" : status === "error" ? "Try install again" : "Install");

const BTN = "inline-block text-sm font-bold px-4 py-2 min-w-28 cursor-pointer bg-[var(--color-accent)] text-[var(--color-bg)] hover:opacity-80 disabled:opacity-50";

/**
 * "Install" for one hosted model on /models: POST /v1/models/{id}/load with
 * the session (the network picks the node), then follow
 * /v1/models/{id}/load/events into a <progress> bar. Always rendered, signed
 * in or not: signed out, the click goes through sign-in and comes back to
 * finish the install it started.
 */
export function LoadButton({ id, initial, section }: { id: string; initial: string; section: string }) {
  const [s, setS] = useState<LoadState | null>(null);
  const [busy, setBusy] = useState(false);
  // Back from sign-in: carry on with the install the click asked for.
  useEffect(() => {
    if (pending.get() !== id) return;
    pending.clear();
    void load(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);
  if (initial === "warm") return null;

  async function load(resumed = false) {
    setBusy(true);
    setS({ status: "loading" });
    const r = await fetch(`/v1/models/${id}/load`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }).catch(() => null);
    if (r?.status === 401) {
      if (resumed) {
        // Back from sign-in and still signed out: say so rather than loop.
        setS({ status: "error", error: "sign in to install models" });
        setBusy(false);
        return;
      }
      pending.set(id);
      window.location.assign(signInUrl(section));
      return;
    }
    if (!r) {
      setS({ status: "error", error: "could not reach c0mpute.com" });
      setBusy(false);
      return;
    }
    const first = (await r.json().catch(() => ({}))) as LoadState & { error?: unknown };
    if (!r.ok) {
      const e = first.error as { message?: string } | string | undefined;
      setS({ status: "error", error: (typeof e === "string" ? e : e?.message) ?? `HTTP ${r.status}` });
      setBusy(false);
      return;
    }
    setS(first);
    if (first.status === "warm") return setBusy(false);
    const es = new EventSource(`/v1/models/${id}/load/events`);
    const on = (e: MessageEvent) => {
      const v = JSON.parse(e.data) as LoadState;
      setS(v);
      if (v.status === "warm" || v.status === "error") {
        es.close();
        setBusy(false);
      }
    };
    es.onmessage = on;
    es.addEventListener("done", on as EventListener);
    es.addEventListener("error", (e) => {
      // Only a message from the server ends it; a dropped connection reconnects by itself.
      if ((e as MessageEvent).data) on(e as MessageEvent);
      else if (es.readyState === EventSource.CLOSED) {
        setS({ status: "error", error: "lost the connection; the install may still be running" });
        setBusy(false);
      }
    });
  }

  return (
    <div className="mt-2 mb-1 space-y-1">
      {!s && (
        <button type="button" onClick={() => load()} disabled={busy} className={BTN} aria-label={`${buttonLabel(initial)}: ${id}`}>
          {buttonLabel(initial)}
        </button>
      )}
      {s && (
        <>
          {s.status !== "warm" && s.status !== "error" && <progress className="w-full" max={100} value={s.percent ?? undefined} aria-label={`installing ${id}`} />}
          <p aria-live="polite" className={s.status === "warm" ? "text-[var(--color-accent)]" : s.status === "error" ? "text-[var(--color-warn,#c33)]" : "text-[var(--color-dim)]"}>
            {s.status === "warm" && <span className="mr-1 px-1 border border-current">Warm</span>}
            {progressText(id, s)}
          </p>
          {s.status === "error" && (
            <button type="button" onClick={() => setS(null)} className={BTN}>
              Try again
            </button>
          )}
        </>
      )}
    </div>
  );
}
