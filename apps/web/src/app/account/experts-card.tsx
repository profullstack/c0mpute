"use client";

import { useEffect, useState } from "react";

type Status = {
  coinpay: boolean;
  trial: { started_at: string; ends_at: string; days_left: number } | null;
  subscriptions: { plan: string; paid_until: string; active: boolean }[];
  usage: Record<string, number>;
  asks: { free_per_day: number; free_left: number; pack_asks: number };
  packs: { id: string; asks: number; price_usd: number }[];
};

const card = "border border-[var(--color-rule)] bg-[var(--color-card)] rounded-lg p-4 sm:p-5 space-y-3";
const day = (s: string) => s.slice(0, 10);

/** Experts on /account: free asks left today, pack asks, any plan or trial still running, and questions asked. */
export function ExpertsCard() {
  const [s, setS] = useState<Status | null>(null);
  useEffect(() => {
    fetch("/api/v1/experts/me")
      .then((r) => (r.ok ? r.json() : null))
      .then(setS)
      .catch(() => {});
  }, []);
  if (!s) return null;
  const asked = Object.entries(s.usage);
  const cheapest = s.packs[0];
  return (
    <section className={card}>
      <h2 className="font-bold">Experts</h2>
      <p>
        Free asks today: {s.asks.free_left} of {s.asks.free_per_day} left (more at 00:00 UTC). Pack asks: {s.asks.pack_asks.toLocaleString()}.
      </p>
      {s.trial && s.trial.days_left > 0 && (
        <p className="text-sm">
          Free trial: {s.trial.days_left} days left (ends {day(s.trial.ends_at)}); asks are not counted until then.
        </p>
      )}
      {s.subscriptions.length > 0 && (
        <ul className="text-sm space-y-1">
          {s.subscriptions.map((x) => (
            <li key={x.plan}>
              {x.plan === "all" ? "all experts" : x.plan}: {x.active ? `paid until ${day(x.paid_until)}` : `ended ${day(x.paid_until)}`}
            </li>
          ))}
        </ul>
      )}
      {asked.length > 0 && <p className="text-sm text-[var(--color-dim)]">Questions asked: {asked.map(([k, n]) => `${k} ${n}`).join(", ")}</p>}
      <p className="text-sm">
        <a href="/experts">browse experts</a>
        {cheapest && (
          <span className="text-[var(--color-dim)]">
            {" "}
            · ask packs from ${cheapest.price_usd} for {cheapest.asks} asks, bought on any expert&apos;s page
          </span>
        )}
      </p>
    </section>
  );
}
