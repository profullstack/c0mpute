"use client";

import { useEffect, useState } from "react";

type S = { status?: string; node?: string | null; phase?: string | null; bytes_done?: number | null; bytes_total?: number | null; percent?: number | null; eta_s?: number | null; error?: string };

const mb = (b: number) => (b >= 1024 ** 3 ? `${(b / 1024 ** 3).toFixed(1)} GB` : `${Math.round(b / 1024 ** 2)} MB`);

/** The line under a row while a model loads (pure, tested). */
export function progressText(id: string, s: S): string {
  const node = s.node ?? "a c0mpute node";
  if (s.status === "warm") return `Ready on ${node}`;
  if (s.status === "error") return `Failed: ${s.error ?? "load failed"}`;
  if (s.phase === "loading") return `Loading into memory on ${node}…`;
  if (s.status === "loading" || s.phase === "downloading") {
    const parts = [`Installing ${id} on ${node}…`];
    if (s.percent != null) parts.push(`${Math.round(s.percent)}%`);
    if (s.bytes_done != null && s.bytes_total != null) parts.push(`${mb(s.bytes_done)} / ${mb(s.bytes_total)}`);
    if (s.eta_s != null) parts.push(`~${s.eta_s} s left`);
    return parts.join(" · ");
  }
  return `Waiting for a node to start loading ${id}…`;
}

/**
 * "Load" for one SIE model on /models: POST /v1/models/{id}/load with the
 * session, then follow /v1/models/{id}/load/events into a <progress> bar.
 * Rendered only with JS; without it the row shows its status badge.
 */
export function LoadButton({ id, initial }: { id: string; initial: string }) {
  const [ready, setReady] = useState(false);
  const [s, setS] = useState<S | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => setReady(true), []);
  if (!ready || initial === "warm") return null;

  async function load() {
    setBusy(true);
    setS({ status: "loading" });
    const r = await fetch(`/v1/models/${id}/load`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }).catch(() => null);
    if (!r || r.status === 401) {
      setS({ status: "error", error: "sign in to load models" });
      setBusy(false);
      return;
    }
    const first = (await r.json().catch(() => ({}))) as S;
    if (!r.ok) {
      setS({ status: "error", error: (first as { error?: { message?: string } }).error?.message ?? `HTTP ${r.status}` });
      setBusy(false);
      return;
    }
    setS(first);
    if (first.status === "warm") return setBusy(false);
    const es = new EventSource(`/v1/models/${id}/load/events`);
    es.onmessage = (e) => {
      const v = JSON.parse(e.data) as S;
      setS(v);
      if (v.status === "warm" || v.status === "error") {
        es.close();
        setBusy(false);
      }
    };
    es.onerror = () => {
      es.close();
      setBusy(false);
    };
  }

  return (
    <div className="mt-1 space-y-1">
      {!s && (
        <button type="button" onClick={load} disabled={busy} className="text-xs border border-[var(--color-rule)] px-2">
          Load
        </button>
      )}
      {s && (
        <>
          {s.status !== "warm" && s.status !== "error" && <progress className="w-full" max={100} value={s.percent ?? undefined} aria-label={`loading ${id}`} />}
          <p aria-live="polite" className={s.status === "warm" ? "text-[var(--color-accent)]" : "text-[var(--color-dim)]"}>
            {s.status === "warm" && <span className="mr-1 px-1 border border-current">Warm</span>}
            {progressText(id, s)}
          </p>
        </>
      )}
    </div>
  );
}
