//! Small shared pieces for the marketplace adapters: strict readers for
//! provider JSON, money conversion, and validation of anything that came
//! from a market before it is used as a command-line argument.

use serde_json::Value;

use crate::adapter::{AdapterError, Reply};
use crate::money::{MICROS_PER_USD, Micros};

/// Parse a provider reply as JSON. A body that is not JSON is a parse error:
/// the caller quarantines what depends on it and guesses nothing.
pub fn json(reply: &Reply) -> Result<Value, AdapterError> {
    serde_json::from_str(reply.body.trim()).map_err(|e| AdapterError::Parse {
        detail: format!("not JSON: {e}"),
    })
}

/// The first of `keys` present on an object, as a string (numbers are rendered).
pub fn text(v: &Value, keys: &[&str]) -> Option<String> {
    for k in keys {
        match v.get(*k) {
            Some(Value::String(s)) => return Some(s.clone()),
            Some(Value::Number(n)) => return Some(n.to_string()),
            _ => {}
        }
    }
    None
}

pub fn number(v: &Value, keys: &[&str]) -> Option<f64> {
    for k in keys {
        match v.get(*k) {
            Some(Value::Number(n)) => return n.as_f64(),
            Some(Value::String(s)) => {
                if let Ok(f) = s.trim().parse::<f64>() {
                    return Some(f);
                }
            }
            _ => {}
        }
    }
    None
}

pub fn integer(v: &Value, keys: &[&str]) -> Option<i64> {
    for k in keys {
        match v.get(*k) {
            Some(Value::Number(n)) => return n.as_i64().or_else(|| n.as_f64().map(|f| f as i64)),
            Some(Value::String(s)) => {
                if let Ok(i) = s.trim().parse::<i64>() {
                    return Some(i);
                }
            }
            _ => {}
        }
    }
    None
}

pub fn boolean(v: &Value, keys: &[&str]) -> Option<bool> {
    for k in keys {
        if let Some(Value::Bool(b)) = v.get(*k) {
            return Some(*b);
        }
    }
    None
}

/// The array a reply carries: the reply itself, or the array under one of `keys`.
pub fn list<'a>(v: &'a Value, keys: &[&str]) -> Option<&'a Vec<Value>> {
    if let Value::Array(a) = v {
        return Some(a);
    }
    for k in keys {
        if let Some(Value::Array(a)) = v.get(*k) {
            return Some(a);
        }
    }
    None
}

/// A decimal USD figure from provider JSON as micro-USD, rounded to nearest.
/// Refuses negatives, NaN and anything absurdly large.
pub fn usd_to_micros(usd: f64) -> Option<Micros> {
    if !usd.is_finite() || usd < 0.0 || usd > 1.0e9 {
        return None;
    }
    Some((usd * MICROS_PER_USD as f64).round() as Micros)
}

/// Micro-USD as a plain decimal for a command-line argument ("0.4", "12").
pub fn micros_arg(m: Micros) -> String {
    let whole = m / MICROS_PER_USD;
    let frac = m % MICROS_PER_USD;
    if frac == 0 {
        return whole.to_string();
    }
    let mut digits = format!("{frac:06}");
    while digits.ends_with('0') {
        digits.pop();
    }
    format!("{whole}.{digits}")
}

/// A conversion rate for a token, and when it was observed. An adapter that
/// prices in a token refuses to quote or post a price without a fresh one.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Fx {
    /// Micro-USD for one whole unit of the asset.
    pub usd_micros_per_unit: Micros,
    pub observed_at: i64,
}

impl Fx {
    pub const MAX_AGE_SECS: i64 = 600;

    pub fn is_fresh(&self, now: i64) -> bool {
        now - self.observed_at <= Self::MAX_AGE_SECS && self.usd_micros_per_unit > 0
    }
}

/// The fresh rate, or the structured refusal every token-priced operation returns without one.
pub fn fresh_fx(fx: Option<Fx>, asset: &str, now: i64) -> Result<Fx, AdapterError> {
    match fx {
        Some(f) if f.is_fresh(now) => Ok(f),
        Some(_) => Err(AdapterError::Unsafe {
            detail: format!("the {asset} conversion rate is stale"),
        }),
        None => Err(AdapterError::Unsafe {
            detail: format!("no {asset} conversion rate is configured"),
        }),
    }
}

/// An id that came from a provider is used as an argument only if it is a
/// plain token: letters, digits, `_`, `-`, `.`, `:`; never empty, never
/// starting with `-` (it must not read as a flag).
pub fn safe_id(s: &str) -> Result<&str, AdapterError> {
    let ok = !s.is_empty()
        && s.len() <= 128
        && !s.starts_with('-')
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.' | ':'));
    if ok {
        Ok(s)
    } else {
        Err(AdapterError::Unsafe {
            detail: format!("refusing to use {s:?} as an argument"),
        })
    }
}

/// A provider id that must be a plain decimal number.
pub fn numeric_id(s: &str) -> Result<&str, AdapterError> {
    if !s.is_empty() && s.len() <= 20 && s.chars().all(|c| c.is_ascii_digit()) {
        Ok(s)
    } else {
        Err(AdapterError::Unsafe {
            detail: format!("{s:?} is not a numeric id"),
        })
    }
}

/// Compare a found version with the pinned one: same major, and not older.
/// Versions are dotted numbers with an optional leading `v`.
pub fn version_supported(found: &str, pinned: &str) -> bool {
    fn parts(s: &str) -> Vec<u64> {
        s.trim()
            .trim_start_matches('v')
            .split(['.', '-', '+'])
            .map_while(|p| p.parse::<u64>().ok())
            .collect()
    }
    let (f, p) = (parts(found), parts(pinned));
    if f.is_empty() || p.is_empty() || f[0] != p[0] {
        return false;
    }
    f >= p
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn readers_are_strict_and_tolerant_of_numbers_as_strings() {
        let v: Value = serde_json::from_str(
            r#"{"id": 42, "name": "box", "price": "0.4", "n": 3.0, "on": true, "items": [1,2]}"#,
        )
        .unwrap();
        assert_eq!(text(&v, &["missing", "id"]).as_deref(), Some("42"));
        assert_eq!(text(&v, &["name"]).as_deref(), Some("box"));
        assert_eq!(number(&v, &["price"]), Some(0.4));
        assert_eq!(integer(&v, &["n"]), Some(3));
        assert_eq!(boolean(&v, &["on"]), Some(true));
        assert_eq!(list(&v, &["items"]).unwrap().len(), 2);
        assert!(list(&v, &["nope"]).is_none());
        assert!(json(&Reply::ok("<html>")).is_err());
    }

    #[test]
    fn money_conversion_round_trips_and_refuses_nonsense() {
        assert_eq!(usd_to_micros(0.4), Some(400_000));
        assert_eq!(usd_to_micros(0.1 + 0.2), Some(300_000));
        assert_eq!(usd_to_micros(-1.0), None);
        assert_eq!(usd_to_micros(f64::NAN), None);
        assert_eq!(micros_arg(400_000), "0.4");
        assert_eq!(micros_arg(12_000_000), "12");
        assert_eq!(micros_arg(1), "0.000001");
    }

    #[test]
    fn market_data_never_becomes_a_flag() {
        assert!(safe_id("akash1abc-DEF_9.x:1").is_ok());
        assert!(safe_id("--price_gpu").is_err());
        assert!(safe_id("1; rm -rf /").is_err());
        assert!(safe_id("").is_err());
        assert!(numeric_id("12345").is_ok());
        assert!(numeric_id("12a").is_err());
        assert!(numeric_id("-1").is_err());
    }

    #[test]
    fn versions_and_fx_freshness() {
        assert!(version_supported("v1.0.14", "1.0.14"));
        assert!(version_supported("1.2.0", "1.0.14"));
        assert!(!version_supported("1.0.13", "1.0.14"));
        assert!(!version_supported("2.0.0", "1.0.14"));
        assert!(!version_supported("garbage", "1.0.14"));
        let fx = Fx {
            usd_micros_per_unit: 250_000,
            observed_at: 1000,
        };
        assert!(fresh_fx(Some(fx), "GLM", 1600).is_ok());
        assert!(fresh_fx(Some(fx), "GLM", 1601).is_err());
        assert!(fresh_fx(None, "GLM", 0).is_err());
    }
}
