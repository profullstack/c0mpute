import { describe, expect, test } from "bun:test";
import { bucketsAt, validTimeZone } from "./calendar";

const utc = (y: number, mo: number, d: number, h = 0, mi = 0) => Date.UTC(y, mo - 1, d, h, mi) / 1000;
const LA = "America/Los_Angeles";

describe("auto-earn calendar", () => {
  test("a Tuesday in December: day, week and month keys and the month's bounds", () => {
    const b = bucketsAt(LA, "monday", utc(2026, 12, 22, 20));
    expect(b.daily.key).toBe("daily:2026-12-22");
    expect(b.weekly.key).toBe("weekly:2026-12-21");
    expect(b.monthly.key).toBe("monthly:2026-12");
    expect(b.monthly.start_utc).toBe(utc(2026, 12, 1, 8));
    expect(b.monthly.end_utc).toBe(utc(2027, 1, 1, 8));
    expect(b.daily.start_utc).toBe(utc(2026, 12, 22, 8));
    expect(b.daily.end_utc).toBe(utc(2026, 12, 23, 8));
    expect(b.weekly.start_utc).toBe(utc(2026, 12, 21, 8));
    expect(b.weekly.end_utc).toBe(utc(2026, 12, 28, 8));
    expect(b.daily.period).toBe("daily");
  });

  test("the year turns at local midnight, not at UTC midnight", () => {
    expect(bucketsAt(LA, "monday", utc(2027, 1, 1, 7, 59)).monthly.key).toBe("monthly:2026-12");
    expect(bucketsAt(LA, "monday", utc(2027, 1, 1, 8, 0)).monthly.key).toBe("monthly:2027-01");
    expect(bucketsAt(LA, "monday", utc(2027, 1, 1, 8, 0)).daily.key).toBe("daily:2027-01-01");
  });

  test("the leap day exists", () => {
    expect(bucketsAt(LA, "monday", utc(2028, 3, 1, 7, 59)).daily.key).toBe("daily:2028-02-29");
    expect(bucketsAt(LA, "monday", utc(2028, 3, 1, 7, 59)).monthly.key).toBe("monthly:2028-02");
  });

  test("a clock-change day is 23 or 25 hours long", () => {
    const spring = bucketsAt(LA, "monday", utc(2027, 3, 14, 20)).daily;
    expect(spring.key).toBe("daily:2027-03-14");
    expect(spring.end_utc - spring.start_utc).toBe(23 * 3600);
    const fall = bucketsAt(LA, "monday", utc(2027, 11, 7, 20)).daily;
    expect(fall.key).toBe("daily:2027-11-07");
    expect(fall.end_utc - fall.start_utc).toBe(25 * 3600);
  });

  test("the week starts on the configured weekday", () => {
    expect(bucketsAt(LA, "sunday", utc(2026, 12, 22, 20)).weekly.key).toBe("weekly:2026-12-20");
    expect(bucketsAt(LA, "tuesday", utc(2026, 12, 22, 20)).weekly.key).toBe("weekly:2026-12-22");
    expect(bucketsAt(LA, "wednesday", utc(2026, 12, 22, 20)).weekly.key).toBe("weekly:2026-12-16");
  });

  test("a zone ahead of UTC is already in the next year", () => {
    const b = bucketsAt("Australia/Sydney", "monday", utc(2027, 12, 31, 20));
    expect(b.daily.key).toBe("daily:2028-01-01");
    expect(b.monthly.key).toBe("monthly:2028-01");
    expect(b.daily.start_utc).toBe(utc(2027, 12, 31, 13));
  });

  test("every instant lies inside its own buckets", () => {
    for (const tz of [LA, "Australia/Sydney", "UTC", "Asia/Kolkata", "Pacific/Kiritimati"]) {
      for (let t = utc(2027, 2, 25); t < utc(2027, 4, 5); t += 5 * 3600 + 17) {
        const b = bucketsAt(tz, "monday", t);
        for (const x of [b.daily, b.weekly, b.monthly]) {
          expect(x.start_utc <= t && t < x.end_utc).toBe(true);
          expect(bucketsAt(tz, "monday", x.start_utc)[x.period].key).toBe(x.key);
          expect(bucketsAt(tz, "monday", x.start_utc - 1)[x.period].key).not.toBe(x.key);
        }
      }
    }
  });

  test("unknown zones are refused, never read as UTC", () => {
    expect(validTimeZone("America/Los_Angeles")).toBe(true);
    expect(validTimeZone("Mars/Olympus_Mons")).toBe(false);
    expect(validTimeZone("")).toBe(false);
    expect(validTimeZone(undefined)).toBe(false);
  });
});
