// Activity history and the 30-day projection on /leaderboard. Pure: no I/O, no clock.
//
// Rules, so a projection is never a sales pitch:
//  - Revenue is what buyers outside c0mpute were charged. What our own
//    accounts were charged is counted apart (house_usd) and never projected.
//  - A partial day is never scaled up: two busy hours are not a busy month.
//    Until there are TREND_MIN_DAYS full days the projection is a flat run
//    rate, total so far over days elapsed (at least one), with no growth in it.
//  - After that it is a straight-line fit over the full days with an 80%
//    range. Nothing compounds.
export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;
export const FORECAST_DAYS = 30;
/** Full UTC days needed before a growth trend is fitted. */
export const TREND_MIN_DAYS = 7;
/** Longest daily history published. */
export const HISTORY_DAYS = 90;

export interface ActivityPoint {
  /** Start of the hour or UTC day, ISO time. */
  start: string;
  /** Jobs nodes completed, paid or not. */
  jobs: number;
  /** Sales: jobs an outside buyer was charged for. */
  sales: number;
  /** What outside buyers were charged. */
  revenue_usd: number;
  /** What c0mpute's own accounts were charged: not revenue. */
  house_usd: number;
}

/** Counts for one hour (`hour` = epoch hours). Hours may repeat: they are summed. */
export interface HourInput {
  hour: number;
  jobs?: number;
  sales?: number;
  revenue_usd?: number;
  house_usd?: number;
}

export interface Activity {
  /** Counting starts here. */
  from: string;
  hourly: ActivityPoint[];
  daily: ActivityPoint[];
}

export type Metric = "revenue_usd" | "sales" | "jobs";
export const METRICS: readonly Metric[] = ["revenue_usd", "sales", "jobs"];

export interface ForecastPoint {
  day: string;
  value: number;
  /** 80% range; null while there is too little history to give one. */
  low: number | null;
  high: number | null;
}
export interface MetricForecast {
  total: number;
  low: number | null;
  high: number | null;
  /** Change per day in the fitted trend; 0 for a run rate. */
  per_day_change: number;
  days: ForecastPoint[];
}
export interface Forecast {
  method: "run_rate" | "trend";
  /** Full UTC days of history behind it. */
  full_days: number;
  trend_min_days: number;
  horizon_days: number;
  metrics: Record<Metric, MetricForecast>;
}

const round6 = (n: number) => Math.round(n * 1e6) / 1e6;

/** Hourly (last 24h) and daily series with quiet periods filled in as zero, from `fromMs` to `nowMs`. */
export function buildActivity(rows: HourInput[], fromMs: number, nowMs: number): Activity {
  const start = Math.max(fromMs, (Math.floor(nowMs / DAY_MS) - HISTORY_DAYS + 1) * DAY_MS);
  const series = (size: number, first: number): ActivityPoint[] => {
    const a = Math.floor(first / size);
    const z = Math.floor(nowMs / size);
    const out = Array.from({ length: Math.max(0, z - a + 1) }, (_, i) => ({ start: new Date((a + i) * size).toISOString(), jobs: 0, sales: 0, revenue_usd: 0, house_usd: 0 }));
    for (const r of rows) {
      const p = out[Math.floor((r.hour * HOUR_MS) / size) - a];
      if (!p) continue;
      p.jobs += r.jobs ?? 0;
      p.sales += r.sales ?? 0;
      p.revenue_usd += r.revenue_usd ?? 0;
      p.house_usd += r.house_usd ?? 0;
    }
    return out.map((p) => ({ ...p, revenue_usd: round6(p.revenue_usd), house_usd: round6(p.house_usd) }));
  };
  return {
    from: new Date(start).toISOString(),
    hourly: series(HOUR_MS, Math.max(start, nowMs - 23 * HOUR_MS)),
    daily: series(DAY_MS, start),
  };
}

/**
 * A running total read now and then, as amounts per hour. A later, lower
 * reading corrects an earlier one (two ledgers are read a moment apart), so
 * noise never turns into income.
 */
export function hourlyFromCumulative(rows: { hour: number; usd: number; jobs: number }[]): HourInput[] {
  const s = [...rows].sort((a, b) => a.hour - b.hour).map((r) => ({ ...r }));
  for (let i = s.length - 2; i >= 0; i--) {
    s[i].usd = Math.min(s[i].usd, s[i + 1].usd);
    s[i].jobs = Math.min(s[i].jobs, s[i + 1].jobs);
  }
  return s.map((r, i) => ({ hour: r.hour, revenue_usd: Math.max(0, r.usd - (s[i - 1]?.usd ?? 0)), sales: Math.max(0, r.jobs - (s[i - 1]?.jobs ?? 0)) }));
}

/** Two-sided 80% Student t, close enough from 5 degrees of freedom up. */
const t80 = (df: number) => 1.2816 + 0.85 / df + 0.7 / (df * df);

function trend(y: number[], firstFuture: number): { total: number; low: number; high: number; slope: number; points: { value: number; low: number; high: number }[] } {
  const n = y.length;
  const mx = (n - 1) / 2;
  const my = y.reduce((a, v) => a + v, 0) / n;
  const sxx = y.reduce((a, _, i) => a + (i - mx) ** 2, 0);
  const slope = y.reduce((a, v, i) => a + (i - mx) * (v - my), 0) / sxx;
  const at = (x: number) => my + slope * (x - mx);
  const s2 = y.reduce((a, v, i) => a + (v - at(i)) ** 2, 0) / (n - 2);
  const t = t80(n - 2);
  const xs = Array.from({ length: FORECAST_DAYS }, (_, i) => firstFuture + i);
  const points = xs.map((x) => {
    const half = t * Math.sqrt(s2 * (1 + 1 / n + (x - mx) ** 2 / sxx));
    return { value: Math.max(0, at(x)), low: Math.max(0, at(x) - half), high: Math.max(0, at(x) + half) };
  });
  const total = points.reduce((a, p) => a + p.value, 0);
  const h = xs.length;
  const half = t * Math.sqrt(s2 * (h + h ** 2 / n + xs.reduce((a, x) => a + (x - mx), 0) ** 2 / sxx));
  return { total, low: Math.max(0, total - half), high: total + half, slope, points };
}

/** The next 30 UTC days, starting tomorrow. */
export function buildForecast(a: Activity, nowMs: number): Forecast {
  const fromMs = Date.parse(a.from);
  const today = Math.floor(nowMs / DAY_MS) * DAY_MS;
  // Today is unfinished, and so is the first day unless counting began at midnight.
  const full = a.daily.filter((d) => Date.parse(d.start) >= fromMs && Date.parse(d.start) < today);
  const useTrend = full.length >= TREND_MIN_DAYS;
  const elapsed = Math.max(1, (nowMs - fromMs) / DAY_MS);
  const day = (i: number) => new Date(today + (i + 1) * DAY_MS).toISOString().slice(0, 10);

  const one = (m: Metric): MetricForecast => {
    if (useTrend) {
      const f = trend(full.map((d) => d[m]), full.length + 1);
      return {
        total: round6(f.total),
        low: round6(f.low),
        high: round6(f.high),
        per_day_change: round6(f.slope),
        days: f.points.map((p, i) => ({ day: day(i), value: round6(p.value), low: round6(p.low), high: round6(p.high) })),
      };
    }
    const rate = a.daily.reduce((s, d) => s + d[m], 0) / elapsed;
    return {
      total: round6(rate * FORECAST_DAYS),
      low: null,
      high: null,
      per_day_change: 0,
      days: Array.from({ length: FORECAST_DAYS }, (_, i) => ({ day: day(i), value: round6(rate), low: null, high: null })),
    };
  };
  return {
    method: useTrend ? "trend" : "run_rate",
    full_days: full.length,
    trend_min_days: TREND_MIN_DAYS,
    horizon_days: FORECAST_DAYS,
    metrics: { revenue_usd: one("revenue_usd"), sales: one("sales"), jobs: one("jobs") },
  };
}
