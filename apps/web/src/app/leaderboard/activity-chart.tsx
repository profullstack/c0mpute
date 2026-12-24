"use client";

import { useState } from "react";

export interface ChartPoint {
  /** Full label for the readout and table ("Dec 24, 18:00 UTC"). */
  label: string;
  /** Short axis label. */
  tick: string;
  value: number;
  projected?: boolean;
  low?: number | null;
  high?: number | null;
}

const BAR = "#0aac23";
// Drawn near its real size (half the page), so axis text stays readable.
const W = 440;
const H = 200;
const pad = { l: 50, r: 14, t: 12, b: 26 };

const fmt = (v: number, unit: "usd" | "count") =>
  unit === "usd"
    ? `$${v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: v > 0 && v < 0.1 ? 4 : 2 })}`
    : v.toLocaleString("en-US", { maximumFractionDigits: v < 10 ? 1 : 0 });
const axis = (v: number, unit: "usd" | "count") => (v >= 10_000 ? `${unit === "usd" ? "$" : ""}${(v / 1000).toLocaleString("en-US", { maximumFractionDigits: 1 })}K` : unit === "usd" && v >= 1 ? `$${v.toLocaleString("en-US")}` : fmt(v, unit));

/** Smallest 1, 2 or 5 step that covers `max` in at most four. */
function niceStep(max: number) {
  const raw = max / 4;
  const mag = 10 ** Math.floor(Math.log10(raw));
  return ([1, 2, 5, 10].find((m) => m * mag >= raw) ?? 10) * mag;
}

/** One measure over time as bars; projected bars are faint, with their range as a line. */
export default function ActivityChart({ title, note, unit, points, empty }: { title: string; note: string; unit: "usd" | "count"; points: ChartPoint[]; empty: string }) {
  const [active, setActive] = useState<number | null>(null);
  const max = Math.max(0, ...points.map((p) => Math.max(p.value, p.high ?? 0)));
  const step = max > 0 ? niceStep(max) : 0;
  const top = step ? Math.ceil(max / step - 1e-9) * step : 1;
  const ticks = step ? Array.from({ length: Math.round(top / step) + 1 }, (_, i) => i * step) : [0];
  const y = (v: number) => pad.t + (H - pad.t - pad.b) * (1 - v / top);
  const slot = (W - pad.l - pad.r) / Math.max(1, points.length);
  const bw = Math.max(1, Math.min(24, slot - 2));
  const mid = (i: number) => pad.l + i * slot + slot / 2;
  const every = Math.ceil(points.length / 6);
  const hasProjection = points.some((p) => p.projected);
  const hasRange = points.some((p) => p.projected && p.high != null);
  const h = active === null ? null : points[active];
  const range = (p: ChartPoint) => (p.low != null && p.high != null ? `${fmt(p.low, unit)} to ${fmt(p.high, unit)}` : null);

  const bar = (p: ChartPoint, i: number) => {
    const height = y(0) - y(p.value);
    if (height <= 0) return null;
    const r = Math.min(4, bw / 2, height);
    const x = mid(i) - bw / 2;
    return (
      <path
        d={`M${x},${y(0)}V${y(p.value) + r}Q${x},${y(p.value)} ${x + r},${y(p.value)}H${x + bw - r}Q${x + bw},${y(p.value)} ${x + bw},${y(p.value) + r}V${y(0)}Z`}
        fill={BAR}
        fillOpacity={p.projected ? 0.4 : 1}
      />
    );
  };

  return (
    <section className="min-w-0 space-y-3 rounded-2xl border border-[var(--color-rule)] bg-[var(--color-card)] p-5">
      <div>
        <h3 className="text-sm font-semibold">{title}</h3>
        <p className="mt-1 text-xs text-[var(--color-dim)]">{note}</p>
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-[var(--color-dim)]">
        {hasProjection && (
          <>
            <span className="flex items-center gap-1.5"><span className="inline-block h-3 w-3 rounded-sm" style={{ background: BAR }} /> recorded</span>
            <span className="flex items-center gap-1.5"><span className="inline-block h-3 w-3 rounded-sm" style={{ background: BAR, opacity: 0.4 }} /> projected</span>
            {hasRange && <span className="flex items-center gap-1.5"><span className="inline-block h-3 w-px bg-[var(--color-fg)]" /> 80% range</span>}
          </>
        )}
      </div>
      <p className="min-h-4 text-xs text-[var(--color-dim)]" aria-live="polite">
        {h && (
          <>
            <strong className="text-[var(--color-fg)]">{fmt(h.value, unit)}</strong> {h.projected ? "projected, " : ""}{h.label}
            {range(h) ? ` (${range(h)})` : ""}
          </>
        )}
      </p>
      <div className="relative">
        <svg
          viewBox={`0 0 ${W} ${H}`}
          className="h-auto w-full"
          role="img"
          tabIndex={0}
          aria-label={`${title}. Use the arrow keys to read each bar, or open the table below.`}
          onMouseLeave={() => setActive(null)}
          onBlur={() => setActive(null)}
          onKeyDown={(e) => {
            const d = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
            if (!d || !points.length) return;
            e.preventDefault();
            setActive((a) => (a === null ? (d > 0 ? 0 : points.length - 1) : Math.min(points.length - 1, Math.max(0, a + d))));
          }}
        >
          {ticks.map((v) => (
            <g key={v}>
              <line x1={pad.l} x2={W - pad.r} y1={y(v)} y2={y(v)} stroke="var(--color-rule)" strokeWidth={1} />
              <text x={pad.l - 8} y={y(v) + 4} textAnchor="end" fontSize={11} fill="var(--color-dim)">{axis(v, unit)}</text>
            </g>
          ))}
          {points.map((p, i) => (
            <g key={p.label}>
              {active === i && <rect x={pad.l + i * slot} y={pad.t} width={slot} height={H - pad.t - pad.b} fill="var(--color-rule)" />}
              {bar(p, i)}
              {p.projected && p.low != null && p.high != null && <line x1={mid(i)} x2={mid(i)} y1={y(p.low)} y2={y(p.high)} stroke="var(--color-fg)" strokeOpacity={0.6} strokeWidth={1} />}
              {i % every === 0 && <text x={mid(i)} y={H - 8} textAnchor="middle" fontSize={11} fill="var(--color-dim)">{p.tick}</text>}
              <rect x={pad.l + i * slot} y={pad.t} width={slot} height={H - pad.t - pad.b} fill="transparent" onMouseEnter={() => setActive(i)} onTouchStart={() => setActive(i)} />
            </g>
          ))}
        </svg>
        {max === 0 && <p className="pointer-events-none absolute inset-0 flex items-center justify-center px-8 text-center text-xs text-[var(--color-dim)]">{empty}</p>}
      </div>
      <details className="text-xs">
        <summary className="cursor-pointer text-[var(--color-dim)]">table view</summary>
        <div className="mt-2 max-h-72 overflow-auto">
          <table className="w-full tabular-nums">
            <thead className="text-[var(--color-dim)]">
              <tr>
                <th className="py-1 text-left font-normal">when</th>
                <th className="text-right font-normal">{title.toLowerCase()}</th>
                {hasRange && <th className="text-right font-normal">80% range</th>}
              </tr>
            </thead>
            <tbody>
              {points.map((p) => (
                <tr key={p.label} className="border-t border-[var(--color-rule)]">
                  <td className="py-1">{p.label}{p.projected ? " (projected)" : ""}</td>
                  <td className="text-right">{fmt(p.value, unit)}</td>
                  {hasRange && <td className="text-right">{range(p) ?? "\u2014"}</td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </section>
  );
}
