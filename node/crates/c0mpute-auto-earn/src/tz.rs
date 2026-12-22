//! Calendar boundaries for budget periods: a day, a week and a month in the
//! operator's IANA time zone, computed from a UTC timestamp.
//!
//! A budget day is a local calendar day, so it is 23 or 25 hours long when
//! the clocks change, and a period never resets because the process restarted
//! or the offset moved. Zone rules are POSIX TZ strings (the footer of every
//! TZif file): [`Zone::load`] reads the system tzdata footer when there is
//! one and falls back to a built-in table of current rules, so the same
//! config resolves on a box without tzdata. An unknown zone is an error, and
//! the budget treats that as "purchases disabled".

use std::fmt;

use serde::{Deserialize, Serialize};

pub const DAY_SECS: i64 = 86_400;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum TzError {
    UnknownZone(String),
    BadRule(String),
}

impl fmt::Display for TzError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            TzError::UnknownZone(z) => write!(f, "unknown time zone {z:?}"),
            TzError::BadRule(r) => write!(f, "cannot read time zone rule {r:?}"),
        }
    }
}

impl std::error::Error for TzError {}

/// A civil (proleptic Gregorian) date.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct Date {
    pub year: i32,
    pub month: u32,
    pub day: u32,
}

impl Date {
    pub fn new(year: i32, month: u32, day: u32) -> Self {
        Self { year, month, day }
    }

    /// Days since 1970-01-01 (Howard Hinnant's `days_from_civil`).
    pub fn to_days(self) -> i64 {
        let y = if self.month <= 2 {
            self.year as i64 - 1
        } else {
            self.year as i64
        };
        let era = if y >= 0 { y } else { y - 399 } / 400;
        let yoe = y - era * 400;
        let m = self.month as i64;
        let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + self.day as i64 - 1;
        let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
        era * 146_097 + doe - 719_468
    }

    pub fn from_days(days: i64) -> Self {
        let z = days + 719_468;
        let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
        let doe = z - era * 146_097;
        let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
        let y = yoe + era * 400;
        let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
        let mp = (5 * doy + 2) / 153;
        let d = doy - (153 * mp + 2) / 5 + 1;
        let m = if mp < 10 { mp + 3 } else { mp - 9 };
        let year = if m <= 2 { y + 1 } else { y };
        Self {
            year: year as i32,
            month: m as u32,
            day: d as u32,
        }
    }

    pub fn weekday(self) -> Weekday {
        // 1970-01-01 was a Thursday.
        Weekday::from_index((self.to_days() + 4).rem_euclid(7) as u32)
    }

    pub fn add_days(self, n: i64) -> Self {
        Self::from_days(self.to_days() + n)
    }

    pub fn first_of_month(self) -> Self {
        Self {
            year: self.year,
            month: self.month,
            day: 1,
        }
    }

    pub fn first_of_next_month(self) -> Self {
        if self.month == 12 {
            Self {
                year: self.year + 1,
                month: 1,
                day: 1,
            }
        } else {
            Self {
                year: self.year,
                month: self.month + 1,
                day: 1,
            }
        }
    }
}

impl fmt::Display for Date {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{:04}-{:02}-{:02}", self.year, self.month, self.day)
    }
}

pub fn is_leap(year: i32) -> bool {
    (year % 4 == 0 && year % 100 != 0) || year % 400 == 0
}

pub fn days_in_month(year: i32, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        _ => {
            if is_leap(year) {
                29
            } else {
                28
            }
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Weekday {
    Sunday,
    Monday,
    Tuesday,
    Wednesday,
    Thursday,
    Friday,
    Saturday,
}

impl Weekday {
    /// 0 is Sunday.
    pub fn from_index(i: u32) -> Self {
        match i % 7 {
            0 => Weekday::Sunday,
            1 => Weekday::Monday,
            2 => Weekday::Tuesday,
            3 => Weekday::Wednesday,
            4 => Weekday::Thursday,
            5 => Weekday::Friday,
            _ => Weekday::Saturday,
        }
    }

    pub fn index(self) -> u32 {
        match self {
            Weekday::Sunday => 0,
            Weekday::Monday => 1,
            Weekday::Tuesday => 2,
            Weekday::Wednesday => 3,
            Weekday::Thursday => 4,
            Weekday::Friday => 5,
            Weekday::Saturday => 6,
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "sunday" | "sun" => Some(Weekday::Sunday),
            "monday" | "mon" => Some(Weekday::Monday),
            "tuesday" | "tue" => Some(Weekday::Tuesday),
            "wednesday" | "wed" => Some(Weekday::Wednesday),
            "thursday" | "thu" => Some(Weekday::Thursday),
            "friday" | "fri" => Some(Weekday::Friday),
            "saturday" | "sat" => Some(Weekday::Saturday),
            _ => None,
        }
    }
}

/// When a daylight rule fires: "the `week`-th `weekday` of `month`" (week 5 is
/// the last one) at `time_secs` local wall time, or a fixed day of the year.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum RuleDay {
    /// `Mm.w.d`
    MonthWeekDay { month: u32, week: u32, weekday: u32 },
    /// `Jn`: day 1..=365, February 29 never counted.
    JulianNoLeap(u32),
    /// `n`: day 0..=365, February 29 counted.
    ZeroBased(u32),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Rule {
    day: RuleDay,
    time_secs: i64,
}

impl Rule {
    /// Local wall-clock seconds since the epoch at which the rule fires in `year`.
    fn local_secs(&self, year: i32) -> i64 {
        let days = match self.day {
            RuleDay::MonthWeekDay {
                month,
                week,
                weekday,
            } => {
                let first = Date::new(year, month, 1);
                let first_wd = first.weekday().index();
                let mut d = 1 + (7 + weekday - first_wd) % 7 + (week - 1) * 7;
                let dim = days_in_month(year, month);
                while d > dim {
                    d -= 7;
                }
                Date::new(year, month, d).to_days()
            }
            RuleDay::JulianNoLeap(n) => {
                let mut d = n as i64 - 1;
                if is_leap(year) && n >= 60 {
                    d += 1;
                }
                Date::new(year, 1, 1).to_days() + d
            }
            RuleDay::ZeroBased(n) => Date::new(year, 1, 1).to_days() + n as i64,
        };
        days * DAY_SECS + self.time_secs
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Dst {
    /// Seconds east of UTC while daylight time is in force.
    offset: i64,
    start: Rule,
    end: Rule,
}

/// A zone's current rules.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Zone {
    name: String,
    /// Seconds east of UTC in standard time.
    std_offset: i64,
    dst: Option<Dst>,
}

struct Cursor<'a> {
    s: &'a [u8],
    i: usize,
}

impl<'a> Cursor<'a> {
    fn peek(&self) -> Option<u8> {
        self.s.get(self.i).copied()
    }

    fn eat(&mut self, c: u8) -> bool {
        if self.peek() == Some(c) {
            self.i += 1;
            true
        } else {
            false
        }
    }

    fn done(&self) -> bool {
        self.i >= self.s.len()
    }

    fn name(&mut self) -> Option<()> {
        if self.eat(b'<') {
            let start = self.i;
            while let Some(c) = self.peek() {
                if c == b'>' {
                    break;
                }
                self.i += 1;
            }
            if self.i == start || !self.eat(b'>') {
                return None;
            }
            Some(())
        } else {
            let start = self.i;
            while let Some(c) = self.peek() {
                if c.is_ascii_alphabetic() {
                    self.i += 1;
                } else {
                    break;
                }
            }
            if self.i - start < 3 { None } else { Some(()) }
        }
    }

    fn number(&mut self) -> Option<i64> {
        let start = self.i;
        let mut n: i64 = 0;
        while let Some(c) = self.peek() {
            if c.is_ascii_digit() {
                n = n.checked_mul(10)?.checked_add((c - b'0') as i64)?;
                self.i += 1;
            } else {
                break;
            }
        }
        if self.i == start { None } else { Some(n) }
    }

    /// `[+-]hh[:mm[:ss]]` in seconds, sign applied.
    fn time(&mut self) -> Option<i64> {
        let neg = if self.eat(b'-') {
            true
        } else {
            self.eat(b'+');
            false
        };
        let h = self.number()?;
        let mut secs = h * 3600;
        if self.eat(b':') {
            secs += self.number()? * 60;
            if self.eat(b':') {
                secs += self.number()?;
            }
        }
        Some(if neg { -secs } else { secs })
    }

    fn rule(&mut self) -> Option<Rule> {
        let day = if self.eat(b'M') {
            let month = self.number()? as u32;
            if !self.eat(b'.') {
                return None;
            }
            let week = self.number()? as u32;
            if !self.eat(b'.') {
                return None;
            }
            let weekday = self.number()? as u32;
            if !(1..=12).contains(&month) || !(1..=5).contains(&week) || weekday > 6 {
                return None;
            }
            RuleDay::MonthWeekDay {
                month,
                week,
                weekday,
            }
        } else if self.eat(b'J') {
            let n = self.number()? as u32;
            if !(1..=365).contains(&n) {
                return None;
            }
            RuleDay::JulianNoLeap(n)
        } else {
            let n = self.number()? as u32;
            if n > 365 {
                return None;
            }
            RuleDay::ZeroBased(n)
        };
        let time_secs = if self.eat(b'/') { self.time()? } else { 7200 };
        Some(Rule { day, time_secs })
    }
}

/// Current rules of the zones operators most often name, as POSIX TZ strings.
/// The system tzdata wins when it is installed ([`Zone::load`]); this table
/// is the fallback and what the tests use, so they do not depend on the host.
const BUILTIN: &[(&str, &str)] = &[
    ("UTC", "UTC0"),
    ("Etc/UTC", "UTC0"),
    ("America/Los_Angeles", "PST8PDT,M3.2.0,M11.1.0"),
    ("America/Vancouver", "PST8PDT,M3.2.0,M11.1.0"),
    ("America/Denver", "MST7MDT,M3.2.0,M11.1.0"),
    ("America/Phoenix", "MST7"),
    ("America/Chicago", "CST6CDT,M3.2.0,M11.1.0"),
    ("America/New_York", "EST5EDT,M3.2.0,M11.1.0"),
    ("America/Toronto", "EST5EDT,M3.2.0,M11.1.0"),
    ("America/Anchorage", "AKST9AKDT,M3.2.0,M11.1.0"),
    ("Pacific/Honolulu", "HST10"),
    ("America/Mexico_City", "CST6"),
    ("America/Sao_Paulo", "<-03>3"),
    ("America/Argentina/Buenos_Aires", "<-03>3"),
    ("Europe/London", "GMT0BST,M3.5.0/1,M10.5.0"),
    ("Europe/Lisbon", "WET0WEST,M3.5.0/1,M10.5.0"),
    ("Europe/Berlin", "CET-1CEST,M3.5.0,M10.5.0/3"),
    ("Europe/Paris", "CET-1CEST,M3.5.0,M10.5.0/3"),
    ("Europe/Madrid", "CET-1CEST,M3.5.0,M10.5.0/3"),
    ("Europe/Rome", "CET-1CEST,M3.5.0,M10.5.0/3"),
    ("Europe/Amsterdam", "CET-1CEST,M3.5.0,M10.5.0/3"),
    ("Europe/Vienna", "CET-1CEST,M3.5.0,M10.5.0/3"),
    ("Europe/Zurich", "CET-1CEST,M3.5.0,M10.5.0/3"),
    ("Europe/Stockholm", "CET-1CEST,M3.5.0,M10.5.0/3"),
    ("Europe/Warsaw", "CET-1CEST,M3.5.0,M10.5.0/3"),
    ("Europe/Prague", "CET-1CEST,M3.5.0,M10.5.0/3"),
    ("Europe/Helsinki", "EET-2EEST,M3.5.0/3,M10.5.0/4"),
    ("Europe/Kyiv", "EET-2EEST,M3.5.0/3,M10.5.0/4"),
    ("Europe/Athens", "EET-2EEST,M3.5.0/3,M10.5.0/4"),
    ("Europe/Istanbul", "<+03>-3"),
    ("Europe/Moscow", "MSK-3"),
    ("Asia/Dubai", "<+04>-4"),
    ("Asia/Kolkata", "IST-5:30"),
    ("Asia/Singapore", "<+08>-8"),
    ("Asia/Shanghai", "CST-8"),
    ("Asia/Hong_Kong", "HKT-8"),
    ("Asia/Tokyo", "JST-9"),
    ("Asia/Seoul", "KST-9"),
    ("Australia/Sydney", "AEST-10AEDT,M10.1.0,M4.1.0/3"),
    ("Australia/Melbourne", "AEST-10AEDT,M10.1.0,M4.1.0/3"),
    ("Australia/Brisbane", "AEST-10"),
    ("Australia/Perth", "AWST-8"),
    ("Pacific/Auckland", "NZST-12NZDT,M9.5.0,M4.1.0/3"),
    ("Africa/Johannesburg", "SAST-2"),
    ("Africa/Lagos", "WAT-1"),
];

impl Zone {
    pub fn utc() -> Self {
        Self {
            name: "UTC".to_string(),
            std_offset: 0,
            dst: None,
        }
    }

    pub fn name(&self) -> &str {
        &self.name
    }

    /// Parse a POSIX TZ rule string ("PST8PDT,M3.2.0,M11.1.0"). POSIX
    /// offsets are hours *west* of UTC; they are stored here east-positive.
    pub fn from_posix(name: &str, rule: &str) -> Result<Self, TzError> {
        let bad = || TzError::BadRule(rule.to_string());
        let mut c = Cursor {
            s: rule.as_bytes(),
            i: 0,
        };
        c.name().ok_or_else(bad)?;
        let std_west = c.time().ok_or_else(bad)?;
        let std_offset = -std_west;
        if c.done() {
            return Ok(Self {
                name: name.to_string(),
                std_offset,
                dst: None,
            });
        }
        c.name().ok_or_else(bad)?;
        let dst_offset = match c.peek() {
            Some(b',') | None => std_offset + 3600,
            _ => -c.time().ok_or_else(bad)?,
        };
        if !c.eat(b',') {
            return Err(bad());
        }
        let start = c.rule().ok_or_else(bad)?;
        if !c.eat(b',') {
            return Err(bad());
        }
        let end = c.rule().ok_or_else(bad)?;
        if !c.done() || std_offset.abs() > 26 * 3600 || dst_offset.abs() > 26 * 3600 {
            return Err(bad());
        }
        Ok(Self {
            name: name.to_string(),
            std_offset,
            dst: Some(Dst {
                offset: dst_offset,
                start,
                end,
            }),
        })
    }

    /// The built-in rule for `name`, if the table has one.
    pub fn builtin(name: &str) -> Option<Self> {
        BUILTIN
            .iter()
            .find(|(n, _)| *n == name)
            .and_then(|(n, rule)| Self::from_posix(n, rule).ok())
    }

    /// Resolve an IANA name: the system tzdata footer first (it follows rule
    /// changes), then the built-in table.
    pub fn load(name: &str) -> Result<Self, TzError> {
        if !valid_zone_name(name) {
            return Err(TzError::UnknownZone(name.to_string()));
        }
        if let Some(z) = system_zone(name) {
            return Ok(z);
        }
        Self::builtin(name).ok_or_else(|| TzError::UnknownZone(name.to_string()))
    }

    /// Seconds east of UTC at the instant `utc`.
    pub fn offset_at(&self, utc: i64) -> i64 {
        let Some(dst) = self.dst else {
            return self.std_offset;
        };
        // The rule year is the local year; an instant near New Year can fall
        // in the neighbouring year's window, so check the three around it.
        let year = Date::from_days((utc + self.std_offset).div_euclid(DAY_SECS)).year;
        for y in [year - 1, year, year + 1] {
            // Start is given in standard wall time, end in daylight wall time.
            let start = dst.start.local_secs(y) - self.std_offset;
            let mut end = dst.end.local_secs(y) - dst.offset;
            if end <= start {
                // Southern hemisphere: daylight time runs over New Year.
                end = dst.end.local_secs(y + 1) - dst.offset;
            }
            if utc >= start && utc < end {
                return dst.offset;
            }
        }
        self.std_offset
    }

    /// The local calendar date at the instant `utc`.
    pub fn date_at(&self, utc: i64) -> Date {
        Date::from_days((utc + self.offset_at(utc)).div_euclid(DAY_SECS))
    }

    /// The UTC instant at which local midnight of `date` begins. When
    /// midnight is skipped by a clock change, the first instant of that day;
    /// when it happens twice, the earlier one.
    pub fn midnight_utc(&self, date: Date) -> i64 {
        let local = date.to_days() * DAY_SECS;
        let mut candidates = vec![local - self.std_offset];
        if let Some(dst) = self.dst {
            candidates.push(local - dst.offset);
        }
        candidates.sort_unstable();
        for c in &candidates {
            if c + self.offset_at(*c) == local {
                return *c;
            }
        }
        // Midnight does not exist on this date: the day starts at the
        // transition, which is the earliest instant whose local date is `date`.
        let mut lo = candidates[0] - DAY_SECS;
        let mut hi = candidates[candidates.len() - 1] + DAY_SECS;
        while hi - lo > 1 {
            let mid = lo + (hi - lo) / 2;
            if self.date_at(mid) >= date {
                hi = mid;
            } else {
                lo = mid;
            }
        }
        hi
    }
}

fn valid_zone_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && !name.starts_with('/')
        && !name.contains("..")
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '_' | '-' | '+'))
}

/// The POSIX rule in the footer of the system's TZif file for `name`.
fn system_zone(name: &str) -> Option<Zone> {
    for root in [
        "/usr/share/zoneinfo",
        "/usr/lib/zoneinfo",
        "/usr/share/lib/zoneinfo",
        "/etc/zoneinfo",
    ] {
        let path = std::path::Path::new(root).join(name);
        let Ok(bytes) = std::fs::read(&path) else {
            continue;
        };
        if bytes.len() < 44 || &bytes[..4] != b"TZif" || bytes[bytes.len() - 1] != b'\n' {
            continue;
        }
        let body = &bytes[..bytes.len() - 1];
        let Some(nl) = body.iter().rposition(|b| *b == b'\n') else {
            continue;
        };
        let Ok(rule) = std::str::from_utf8(&body[nl + 1..]) else {
            continue;
        };
        if rule.is_empty() {
            continue;
        }
        if let Ok(z) = Zone::from_posix(name, rule) {
            return Some(z);
        }
    }
    None
}

/// A budget period.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Period {
    Daily,
    Weekly,
    Monthly,
}

impl Period {
    pub const ALL: [Period; 3] = [Period::Daily, Period::Weekly, Period::Monthly];

    pub fn as_str(self) -> &'static str {
        match self {
            Period::Daily => "daily",
            Period::Weekly => "weekly",
            Period::Monthly => "monthly",
        }
    }
}

/// One period instance: its key ("daily:2026-12-22", "weekly:2026-12-21",
/// "monthly:2026-12") and its UTC bounds `[start, end)`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Bucket {
    pub period: Period,
    pub key: String,
    pub start_utc: i64,
    pub end_utc: i64,
}

/// The bucket of `period` that contains the instant `utc`.
pub fn bucket_at(zone: &Zone, week_starts: Weekday, period: Period, utc: i64) -> Bucket {
    let date = zone.date_at(utc);
    let (first, next, key) = match period {
        Period::Daily => (date, date.add_days(1), format!("daily:{date}")),
        Period::Weekly => {
            let back = (7 + date.weekday().index() - week_starts.index()) % 7;
            let first = date.add_days(-(back as i64));
            (first, first.add_days(7), format!("weekly:{first}"))
        }
        Period::Monthly => {
            let first = date.first_of_month();
            (
                first,
                date.first_of_next_month(),
                format!("monthly:{:04}-{:02}", first.year, first.month),
            )
        }
    };
    Bucket {
        period,
        key,
        start_utc: zone.midnight_utc(first),
        end_utc: zone.midnight_utc(next),
    }
}

/// Seconds since the epoch for a UTC civil time (tests and fixtures).
pub fn utc(year: i32, month: u32, day: u32, hour: u32, minute: u32) -> i64 {
    Date::new(year, month, day).to_days() * DAY_SECS + hour as i64 * 3600 + minute as i64 * 60
}

#[cfg(test)]
mod tests {
    use super::*;

    fn la() -> Zone {
        Zone::builtin("America/Los_Angeles").unwrap()
    }

    #[test]
    fn civil_dates_round_trip() {
        assert_eq!(Date::new(1970, 1, 1).to_days(), 0);
        assert_eq!(Date::new(2000, 3, 1).to_days(), 11_017);
        for d in [
            -800_000i64,
            -1,
            0,
            59,
            60,
            11_016,
            11_017,
            20_000,
            20_809,
            60_000,
        ] {
            assert_eq!(Date::from_days(d).to_days(), d);
        }
        assert_eq!(Date::new(2026, 12, 22).weekday(), Weekday::Tuesday);
        assert_eq!(Date::new(2028, 2, 29).add_days(1), Date::new(2028, 3, 1));
        assert_eq!(Date::new(2027, 2, 28).add_days(1), Date::new(2027, 3, 1));
        assert!(is_leap(2028) && !is_leap(2100) && is_leap(2000) && !is_leap(2027));
    }

    #[test]
    fn every_builtin_rule_parses() {
        for (name, rule) in BUILTIN {
            Zone::from_posix(name, rule).unwrap_or_else(|e| panic!("{name}: {e}"));
        }
        assert!(Zone::from_posix("x", "garbage").is_err());
        assert!(Zone::from_posix("x", "PST8PDT").is_err());
        assert!(Zone::load("../etc/passwd").is_err());
        assert!(Zone::load("Nowhere/Land").is_err());
    }

    #[test]
    fn los_angeles_offsets_follow_the_us_rule() {
        let z = la();
        // 2027: daylight time starts March 14 02:00 PST, ends November 7 02:00 PDT.
        assert_eq!(z.offset_at(utc(2027, 1, 15, 12, 0)), -8 * 3600);
        assert_eq!(z.offset_at(utc(2027, 3, 14, 9, 59)), -8 * 3600);
        assert_eq!(z.offset_at(utc(2027, 3, 14, 10, 0)), -7 * 3600);
        assert_eq!(z.offset_at(utc(2027, 7, 1, 0, 0)), -7 * 3600);
        assert_eq!(z.offset_at(utc(2027, 11, 7, 8, 59)), -7 * 3600);
        assert_eq!(z.offset_at(utc(2027, 11, 7, 9, 0)), -8 * 3600);
    }

    #[test]
    fn a_day_is_23_or_25_hours_when_the_clocks_change() {
        let z = la();
        let spring = bucket_at(&z, Weekday::Monday, Period::Daily, utc(2027, 3, 14, 20, 0));
        assert_eq!(spring.key, "daily:2027-03-14");
        assert_eq!(spring.end_utc - spring.start_utc, 23 * 3600);
        let autumn = bucket_at(&z, Weekday::Monday, Period::Daily, utc(2027, 11, 7, 20, 0));
        assert_eq!(autumn.key, "daily:2027-11-07");
        assert_eq!(autumn.end_utc - autumn.start_utc, 25 * 3600);
        let plain = bucket_at(&z, Weekday::Monday, Period::Daily, utc(2027, 6, 1, 20, 0));
        assert_eq!(plain.end_utc - plain.start_utc, 24 * 3600);
    }

    #[test]
    fn weeks_start_on_the_configured_day_and_months_on_the_first() {
        let z = la();
        // 2026-12-22 20:00 UTC is Tuesday 12:00 in Los Angeles.
        let now = utc(2026, 12, 22, 20, 0);
        assert_eq!(
            bucket_at(&z, Weekday::Monday, Period::Weekly, now).key,
            "weekly:2026-12-21"
        );
        assert_eq!(
            bucket_at(&z, Weekday::Sunday, Period::Weekly, now).key,
            "weekly:2026-12-20"
        );
        let month = bucket_at(&z, Weekday::Monday, Period::Monthly, now);
        assert_eq!(month.key, "monthly:2026-12");
        assert_eq!(month.start_utc, utc(2026, 12, 1, 8, 0));
        assert_eq!(month.end_utc, utc(2027, 1, 1, 8, 0));
        // 07:59 UTC on January 1 is still December 31 in Los Angeles.
        assert_eq!(
            bucket_at(&z, Weekday::Monday, Period::Monthly, utc(2027, 1, 1, 7, 59)).key,
            "monthly:2026-12"
        );
        assert_eq!(
            bucket_at(&z, Weekday::Monday, Period::Monthly, utc(2027, 1, 1, 8, 0)).key,
            "monthly:2027-01"
        );
        assert_eq!(
            bucket_at(&z, Weekday::Monday, Period::Daily, utc(2028, 3, 1, 7, 59)).key,
            "daily:2028-02-29"
        );
    }

    #[test]
    fn southern_daylight_time_runs_over_new_year() {
        let z = Zone::builtin("Australia/Sydney").unwrap();
        assert_eq!(z.offset_at(utc(2027, 1, 10, 0, 0)), 11 * 3600);
        assert_eq!(z.offset_at(utc(2027, 7, 10, 0, 0)), 10 * 3600);
        assert_eq!(z.offset_at(utc(2027, 12, 31, 23, 0)), 11 * 3600);
        let b = bucket_at(&z, Weekday::Monday, Period::Daily, utc(2027, 12, 31, 20, 0));
        assert_eq!(b.key, "daily:2028-01-01");
        assert_eq!(b.end_utc - b.start_utc, 24 * 3600);
    }

    #[test]
    fn every_instant_falls_in_exactly_the_bucket_that_claims_it() {
        for name in [
            "America/Los_Angeles",
            "Europe/Berlin",
            "Australia/Sydney",
            "Asia/Kolkata",
            "UTC",
        ] {
            let z = Zone::builtin(name).unwrap();
            let mut t = utc(2026, 12, 1, 0, 0);
            let end = utc(2028, 4, 1, 0, 0);
            let mut prev_end: Option<i64> = None;
            while t < end {
                let b = bucket_at(&z, Weekday::Monday, Period::Daily, t);
                assert!(b.start_utc <= t && t < b.end_utc, "{name} {t} {b:?}");
                if let Some(p) = prev_end {
                    if b.start_utc > p {
                        panic!("{name}: gap between buckets at {t}");
                    }
                }
                prev_end = Some(b.end_utc);
                t += 5 * 3600 + 17 * 60;
            }
        }
    }
}
