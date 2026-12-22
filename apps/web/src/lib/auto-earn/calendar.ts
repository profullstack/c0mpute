// Calendar buckets for the Auto Earn budget: which local day, week and month
// an instant falls in for an IANA time zone, and where those periods start
// and end in UTC. The zone rules come from the runtime (Intl), so a day that
// loses or gains an hour to a clock change is 23 or 25 hours long here too.
//
// The keys are the same strings the Rust ledger writes
// (node/crates/c0mpute-auto-earn/src/tz.rs): daily:YYYY-MM-DD,
// weekly:YYYY-MM-DD (the local date the week starts on) and monthly:YYYY-MM.

export const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"] as const;
export type Weekday = (typeof WEEKDAYS)[number];
export type Period = "daily" | "weekly" | "monthly";
export const PERIODS: readonly Period[] = ["daily", "weekly", "monthly"];
export type Bucket = { period: Period; key: string; start_utc: number; end_utc: number };
export type Buckets = { daily: Bucket; weekly: Bucket; monthly: Bucket };

export const isWeekday = (v: unknown): v is Weekday => typeof v === "string" && (WEEKDAYS as readonly string[]).includes(v);

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone, calendar: "gregory", numberingSystem: "latn", year: "numeric", month: "2-digit", day: "2-digit" });
    if (formatters.size > 64) formatters.clear();
    formatters.set(timeZone, f);
  }
  return f;
}

/** Is this an IANA zone the runtime knows? An unknown zone disables purchases; it never falls back to UTC. */
export function validTimeZone(tz: unknown): tz is string {
  if (typeof tz !== "string" || tz.length === 0 || tz.length > 64) return false;
  try {
    formatter(tz);
    return true;
  } catch {
    return false;
  }
}

type Ymd = { y: number; m: number; d: number };

/** The local calendar date at an instant. */
function localDate(timeZone: string, utcSeconds: number): Ymd {
  const out = { y: 0, m: 0, d: 0 };
  for (const p of formatter(timeZone).formatToParts(new Date(utcSeconds * 1000))) {
    if (p.type === "year") out.y = Number(p.value);
    else if (p.type === "month") out.m = Number(p.value);
    else if (p.type === "day") out.d = Number(p.value);
  }
  return out;
}

/** Days since 1970-01-01 for a calendar date (the date read as UTC). */
const dayNumber = (x: Ymd) => Math.round(Date.UTC(x.y, x.m - 1, x.d) / 86_400_000);
function fromDayNumber(n: number): Ymd {
  const t = new Date(n * 86_400_000);
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() };
}
const pad = (n: number, w = 2) => String(n).padStart(w, "0");
const iso = (x: Ymd) => `${pad(x.y, 4)}-${pad(x.m)}-${pad(x.d)}`;

const midnights = new Map<string, number>();
/**
 * The first instant (UTC seconds) whose local date is `date` or later. When
 * local midnight does not exist (the clock jumps over it) that is the first
 * instant of the date; when it happens twice it is the earlier one.
 */
function localMidnight(timeZone: string, date: Ymd): number {
  const want = dayNumber(date);
  const memo = `${timeZone}|${want}`;
  const hit = midnights.get(memo);
  if (hit !== undefined) return hit;
  // Offsets run from UTC-12 to UTC+14, so local midnight is within this window.
  let lo = want * 86_400 - 15 * 3600; // local date is still the day before
  let hi = want * 86_400 + 13 * 3600; // local date has arrived
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (dayNumber(localDate(timeZone, mid)) >= want) hi = mid;
    else lo = mid;
  }
  if (midnights.size > 4096) midnights.clear();
  midnights.set(memo, hi);
  return hi;
}

/** The daily, weekly and monthly buckets an instant falls in. Throws RangeError on an unknown zone. */
export function bucketsAt(timeZone: string, weekStarts: Weekday, utcSeconds: number): Buckets {
  const today = localDate(timeZone, Math.floor(utcSeconds));
  const n = dayNumber(today);
  // 1970-01-01 was a Thursday (index 4).
  const weekday = (((n + 4) % 7) + 7) % 7;
  const back = (weekday - WEEKDAYS.indexOf(weekStarts) + 7) % 7;
  const weekStart = fromDayNumber(n - back);
  const monthStart = { y: today.y, m: today.m, d: 1 };
  const nextMonth = today.m === 12 ? { y: today.y + 1, m: 1, d: 1 } : { y: today.y, m: today.m + 1, d: 1 };
  return {
    daily: { period: "daily", key: `daily:${iso(today)}`, start_utc: localMidnight(timeZone, today), end_utc: localMidnight(timeZone, fromDayNumber(n + 1)) },
    weekly: {
      period: "weekly",
      key: `weekly:${iso(weekStart)}`,
      start_utc: localMidnight(timeZone, weekStart),
      end_utc: localMidnight(timeZone, fromDayNumber(n - back + 7)),
    },
    monthly: {
      period: "monthly",
      key: `monthly:${pad(today.y, 4)}-${pad(today.m)}`,
      start_utc: localMidnight(timeZone, monthStart),
      end_utc: localMidnight(timeZone, nextMonth),
    },
  };
}
