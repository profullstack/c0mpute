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
    if (s.eta_s != null) parts.push(`~${s.eta_s} s left`);
    if (s.source) parts.push(`from ${s.source}`);
    return parts.join(" · ");
  }
  return `Picking a node with room for ${id}…`;
}

/**
 * "Install" for one hosted model on /models: POST /v1/models/{id}/load with
 * the session (the network picks the node), then follow
 * /v1/models/{id}/load/events into a <progress> bar. Rendered only with JS;
 * without it the row shows its status badge.
 */
export function LoadButton({ id, initial }: { id: string; initial: string }) {
  const [ready, setReady] = useState(false);
  const [s, setS] = useState<LoadState | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => setReady(true), []);
  if (!ready || initial === "warm") return null;

  async function load() {
    setBusy(true);
    setS({ status: "loading" });
    const r = await fetch(`/v1/models/${id}/load`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }).catch(() => null);
    if (!r || r.status === 401) {
      setS({ status: "error", error: r ? "sign in to install models" : "could not reach c0mpute.com" });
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
      if ((e as MessageEvent).data) on(e as MessageEvent);
      es.close();
      setBusy(false);
    });
  }

  return (
    <div className="mt-1 space-y-1">
      {!s && (
        <button type="button" onClick={load} disabled={busy} className="text-xs border border-[var(--color-rule)] px-2" aria-label={`install ${id}`}>
          Install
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
            <button type="button" onClick={() => setS(null)} className="text-xs border border-[var(--color-rule)] px-2">
              Try again
            </button>
          )}
        </>
      )}
    </div>
  );
}
