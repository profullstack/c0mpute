"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import type { ActiveRental, AnonymousRental } from "@/lib/rentals/active";

type Answer = { missing: string[] } & ({ view: "admin"; data: ActiveRental[] } | { view: "anonymous"; data: AnonymousRental[] });

const REFRESH_MS = 30_000;
const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "—");
const usd = (n: number | null) => (n === null ? "—" : `$${n.toFixed(2)}`);
const TH = "text-left font-normal text-[var(--color-dim)] pr-4 py-2 whitespace-nowrap";
const TD = "pr-4 py-2 align-top whitespace-nowrap";

export function ActiveList() {
  const [answer, setAnswer] = useState<Answer | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [signIn, setSignIn] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/v1/rentals/active", { cache: "no-store" });
      const j = await res.json().catch(() => ({}));
      setSignIn(res.status === 401);
      if (!res.ok) {
        if (res.status === 401) setAnswer(null);
        setError(res.status === 401 ? null : (j.error?.message ?? `HTTP ${res.status}`));
        return;
      }
      setError(null);
      setAnswer(j as Answer);
    } catch {
      setError("could not reach c0mpute; trying again in 30 seconds");
    }
  }, []);

  useEffect(() => {
    load();
    const t = setInterval(load, REFRESH_MS);
    return () => clearInterval(t);
  }, [load]);

  if (signIn)
    return (
      <p>
        <Link href="/signin">Sign in</Link> to see active rentals.
      </p>
    );
  if (!answer) return <p role="status">{error ?? "loading…"}</p>;

  const counts = new Map<string, number>();
  for (const r of answer.data) counts.set(r.what, (counts.get(r.what) ?? 0) + 1);
  return (
    <div className="space-y-4">
      {error && <p role="alert">{error}</p>}
      {answer.missing.length > 0 && <p role="alert">Could not read: {answer.missing.join(", ")}. This list is incomplete.</p>}
      <p>
        <strong className="accent">{answer.data.length}</strong> active{counts.size > 0 && `: ${[...counts].map(([k, n]) => `${n} ${k}`).join(", ")}`}
      </p>
      <p className="text-xs text-[var(--color-dim)]">
        {answer.view === "admin" ? "Admin view. Other users see only the type, status and rough age." : "Anonymized: no renters, addresses or exact times."} Updates every 30 seconds.
      </p>
      {answer.data.length > 0 && (
        <div className="overflow-x-auto" tabIndex={0} role="region" aria-label="active rentals">
          {answer.view === "admin" ? <AdminTable rows={answer.data} /> : <AnonymousTable rows={answer.data} />}
        </div>
      )}
    </div>
  );
}

function AdminTable({ rows }: { rows: ActiveRental[] }) {
  return (
    <table className="w-full text-xs">
      <thead>
        <tr>
          {["type", "status", "renter", "host", "address", "per day", "charged", "started", "ends", "id"].map((h) => (
            <th key={h} scope="col" className={TH}>
              {h}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={`${r.kind}:${r.id}`} className="border-t border-[var(--color-line)]">
            <td className={TD}>{r.what}</td>
            <td className={TD}>{r.status}</td>
            <td className={TD} title={r.user_id}>
              {r.renter ?? r.user_id}
            </td>
            <td className={TD} title={r.host ?? undefined}>
              {r.host ? (r.host.length > 16 ? `…${r.host.slice(-8)}` : r.host) : "—"}
            </td>
            <td className={TD}>{r.address ?? "—"}</td>
            <td className={TD}>{usd(r.usd_per_day)}</td>
            <td className={TD}>{usd(r.charged_usd)}</td>
            <td className={TD}>{when(r.started_at)}</td>
            <td className={TD}>{when(r.ends_at)}</td>
            <td className={TD}>{r.id}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function AnonymousTable({ rows }: { rows: AnonymousRental[] }) {
  return (
    <table className="w-full text-xs">
      <thead>
        <tr>
          {["type", "status", "running for"].map((h) => (
            <th key={h} scope="col" className={TH}>
              {h}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((r, i) => (
          <tr key={i} className="border-t border-[var(--color-line)]">
            <td className={TD}>{r.what}</td>
            <td className={TD}>{r.status}</td>
            <td className={TD}>{r.status === "starting" ? "—" : r.age}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
