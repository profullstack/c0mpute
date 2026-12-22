//! Fixed-point money. Every amount is integer micro-USD, the same unit as
//! `c0mpute-core::payments` (`Micros`); nothing here is a float.
//!
//! Ratios are basis points (1/100 of a percent). Fees round down (the
//! convention of `ads::billing::split`: `gross * FEE_BPS / BPS`), asks round
//! up to the venue's tick, costs and reservations round up.

use std::fmt;

/// Micro-USD (1 USD = 1_000_000).
pub type Micros = u64;

pub const MICROS_PER_USD: u64 = 1_000_000;
pub const CENT: Micros = 10_000;
/// Basis points in one.
pub const BPS: u64 = 10_000;

/// c0mpute's one market fee, in basis points: 5%. The same number as
/// `apps/web/src/lib/market.ts` (`MARKET_FEE_PCT`) and
/// `c0mpute-core::ads::billing::FEE_BPS`; a test in each place pins them
/// together. Auto Earn never adds a second fee on top.
pub const NATIVE_FEE_BPS: u64 = 500;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum MoneyError {
    NotAnAmount(String),
    TooManyDecimals(String),
    Overflow,
    /// `1 - fee - margin` is zero or negative: no price satisfies the target.
    InvalidDenominator {
        fee_bps: u64,
        margin_bps: u64,
    },
    ZeroTick,
}

impl fmt::Display for MoneyError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            MoneyError::NotAnAmount(s) => write!(f, "not a USD amount: {s:?}"),
            MoneyError::TooManyDecimals(s) => {
                write!(f, "USD amounts have at most 6 decimals: {s:?}")
            }
            MoneyError::Overflow => write!(f, "amount too large"),
            MoneyError::InvalidDenominator {
                fee_bps,
                margin_bps,
            } => write!(
                f,
                "fee {fee_bps} bps plus margin {margin_bps} bps leaves nothing: no price reaches the target"
            ),
            MoneyError::ZeroTick => write!(f, "tick size is zero"),
        }
    }
}

impl std::error::Error for MoneyError {}

/// Parse a decimal USD amount ("0.004", "12", "1.5") into micro-USD. No sign,
/// no exponent, at most six decimals.
pub fn parse_usd(s: &str) -> Result<Micros, MoneyError> {
    let t = s.trim();
    if t.is_empty() || t.len() > 24 {
        return Err(MoneyError::NotAnAmount(s.to_string()));
    }
    let (int, frac) = match t.split_once('.') {
        Some((i, f)) => (i, f),
        None => (t, ""),
    };
    if int.is_empty() && frac.is_empty() {
        return Err(MoneyError::NotAnAmount(s.to_string()));
    }
    if !int.chars().all(|c| c.is_ascii_digit()) || !frac.chars().all(|c| c.is_ascii_digit()) {
        return Err(MoneyError::NotAnAmount(s.to_string()));
    }
    if frac.len() > 6 {
        return Err(MoneyError::TooManyDecimals(s.to_string()));
    }
    let whole: u64 = if int.is_empty() {
        0
    } else {
        int.parse().map_err(|_| MoneyError::Overflow)?
    };
    let mut padded = frac.to_string();
    while padded.len() < 6 {
        padded.push('0');
    }
    let frac_micros: u64 = padded
        .parse()
        .map_err(|_| MoneyError::NotAnAmount(s.to_string()))?;
    whole
        .checked_mul(MICROS_PER_USD)
        .and_then(|w| w.checked_add(frac_micros))
        .ok_or(MoneyError::Overflow)
}

/// Micro-USD as a decimal string with at least two decimals ("0.45", "12.00",
/// "0.004").
pub fn format_usd(m: Micros) -> String {
    let whole = m / MICROS_PER_USD;
    let frac = m % MICROS_PER_USD;
    let mut digits = format!("{frac:06}");
    while digits.len() > 2 && digits.ends_with('0') {
        digits.pop();
    }
    format!("{whole}.{digits}")
}

/// A signed amount ("-0.08", "0.18").
pub fn format_signed(m: i64) -> String {
    if m < 0 {
        format!("-{}", format_usd(m.unsigned_abs()))
    } else {
        format_usd(m as u64)
    }
}

fn mul_div_floor(a: u64, b: u64, d: u64) -> u64 {
    ((a as u128) * (b as u128) / (d as u128)) as u64
}

fn mul_div_ceil(a: u64, b: u64, d: u64) -> u64 {
    let n = (a as u128) * (b as u128);
    let d = d as u128;
    n.div_ceil(d) as u64
}

/// `amount * bps / 10_000`, rounded down. This is how a percentage fee is
/// taken (the payer of the fee keeps the remainder).
pub fn bps_floor(amount: Micros, bps: u64) -> Micros {
    mul_div_floor(amount, bps, BPS)
}

/// `amount * bps / 10_000`, rounded up. This is how a cost or a liability is
/// estimated.
pub fn bps_ceil(amount: Micros, bps: u64) -> Micros {
    mul_div_ceil(amount, bps, BPS)
}

/// Round `amount` up to a multiple of `tick`.
pub fn round_up_to_tick(amount: Micros, tick: Micros) -> Result<Micros, MoneyError> {
    if tick == 0 {
        return Err(MoneyError::ZeroTick);
    }
    let n = amount.div_ceil(tick);
    n.checked_mul(tick).ok_or(MoneyError::Overflow)
}

/// The lowest gross price that still leaves `margin_bps` of the gross to the
/// operator after a single percentage fee and `cost`:
/// `gross = cost / (1 - fee - margin)`, rounded up to `tick`.
///
/// Example (the PRD fixture): cost 0.28, fee 10%, margin 15% gives
/// 0.28 / 0.75 = 0.3733.., which is 0.38 at a one-cent tick.
pub fn gross_floor(
    cost: Micros,
    fee_bps: u64,
    margin_bps: u64,
    tick: Micros,
) -> Result<Micros, MoneyError> {
    let taken = fee_bps
        .checked_add(margin_bps)
        .ok_or(MoneyError::Overflow)?;
    if taken >= BPS {
        return Err(MoneyError::InvalidDenominator {
            fee_bps,
            margin_bps,
        });
    }
    let raw = mul_div_ceil(cost, BPS, BPS - taken);
    round_up_to_tick(raw, tick)
}

/// What is left of `gross` for the operator: gross, less the fee, less cost.
/// Negative when the trade loses money.
pub fn operator_net(gross: Micros, fee: Micros, cost: Micros) -> i64 {
    gross as i64 - fee as i64 - cost as i64
}

/// Does `net / gross` reach `min_margin_bps`? Exact (cross-multiplied), so a
/// margin of 14.9999% never passes a 15% floor through rounding.
pub fn margin_meets(net: i64, gross: Micros, min_margin_bps: u64) -> bool {
    if gross == 0 || net <= 0 {
        return false;
    }
    (net as i128) * (BPS as i128) >= (min_margin_bps as i128) * (gross as i128)
}

/// `net / gross` in basis points, rounded to nearest (for display: 2571 is
/// 25.71%). Zero when gross is zero; negative for a loss.
pub fn margin_bps_rounded(net: i64, gross: Micros) -> i64 {
    if gross == 0 {
        return 0;
    }
    let n = (net as i128) * (BPS as i128) * 2;
    let d = gross as i128;
    let twice = n / d;
    let rounded = if twice >= 0 {
        (twice + 1) / 2
    } else {
        (twice - 1) / 2
    };
    rounded as i64
}

/// Basis points as a percentage with two decimals ("25.71%").
pub fn format_bps(bps: i64) -> String {
    let sign = if bps < 0 { "-" } else { "" };
    let a = bps.unsigned_abs();
    format!("{sign}{}.{:02}%", a / 100, a % 100)
}

/// Hours a rate applies to when billing rounds a duration up to
/// `increment_secs`, as a cost: `rate_per_hour * ceil(secs / increment) *
/// increment / 3600`, rounded up to the micro.
pub fn metered_cost(rate_per_hour: Micros, secs: u64, increment_secs: u64) -> Micros {
    let inc = increment_secs.max(1);
    let billed = secs.div_ceil(inc) * inc;
    mul_div_ceil(rate_per_hour, billed, 3600)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn usd(s: &str) -> Micros {
        parse_usd(s).unwrap()
    }

    #[test]
    fn parses_and_formats() {
        assert_eq!(usd("0.45"), 450_000);
        assert_eq!(usd("12"), 12_000_000);
        assert_eq!(usd(".5"), 500_000);
        assert_eq!(format_usd(450_000), "0.45");
        assert_eq!(format_usd(12_000_000), "12.00");
        assert_eq!(format_usd(4_000), "0.004");
        assert_eq!(format_signed(-80_000), "-0.08");
        assert!(parse_usd("-1").is_err());
        assert!(parse_usd("1e3").is_err());
        assert!(parse_usd("0.0000001").is_err());
        assert!(parse_usd("").is_err());
    }

    /// PRD section 5: gross 0.40, combined fee 10%, costs 0.28 yield 0.08 net
    /// and a 20% margin; at a 15% target the floor is 0.38; when costs rise
    /// to 0.34 the floor is 0.46.
    #[test]
    fn the_prd_price_floor_fixture() {
        let gross = usd("0.40");
        let fee = bps_floor(gross, 1000);
        assert_eq!(fee, usd("0.04"));
        let net = operator_net(gross, fee, usd("0.28"));
        assert_eq!(net, 80_000);
        assert_eq!(margin_bps_rounded(net, gross), 2000);
        assert!(margin_meets(net, gross, 1500));
        assert_eq!(
            gross_floor(usd("0.28"), 1000, 1500, CENT).unwrap(),
            usd("0.38")
        );
        assert_eq!(
            gross_floor(usd("0.34"), 1000, 1500, CENT).unwrap(),
            usd("0.46")
        );
    }

    #[test]
    fn a_floor_price_always_meets_its_own_target() {
        for cost in [1u64, 999, 280_000, 340_000, 1_234_567, 99_999_999] {
            for (fee, margin) in [
                (0u64, 0u64),
                (500, 1500),
                (1000, 1500),
                (2500, 5000),
                (0, 9999),
            ] {
                let g = gross_floor(cost, fee, margin, 1).unwrap();
                let net = operator_net(g, bps_floor(g, fee), cost);
                assert!(
                    margin_meets(net, g, margin) || margin == 0 && net >= 0,
                    "cost {cost} fee {fee} margin {margin} gross {g} net {net}"
                );
            }
        }
    }

    #[test]
    fn invalid_denominators_are_refused() {
        assert!(matches!(
            gross_floor(1, 5000, 5000, CENT),
            Err(MoneyError::InvalidDenominator { .. })
        ));
        assert!(matches!(
            gross_floor(1, 9000, 2000, CENT),
            Err(MoneyError::InvalidDenominator { .. })
        ));
        assert!(matches!(gross_floor(1, 0, 0, 0), Err(MoneyError::ZeroTick)));
    }

    /// PRD section 8.1: two hours at 0.20 plus 0.05 mandatory charges for a
    /// backed 0.70 sale with a 0.07 fee: 0.45 gross spend, 0.18 net, 25.71%.
    /// At 0.25 an hour: 0.08 net, 11.43%, under the 15% floor.
    #[test]
    fn the_prd_resale_fixture() {
        let sale = usd("0.70");
        let fee = usd("0.07");
        let cost = metered_cost(usd("0.20"), 7200, 3600) + usd("0.05");
        assert_eq!(cost, usd("0.45"));
        let net = operator_net(sale, fee, cost);
        assert_eq!(net, 180_000);
        assert_eq!(format_bps(margin_bps_rounded(net, sale)), "25.71%");
        assert!(margin_meets(net, sale, 1500));

        let cost = metered_cost(usd("0.25"), 7200, 3600) + usd("0.05");
        let net = operator_net(sale, fee, cost);
        assert_eq!(net, 80_000);
        assert_eq!(format_bps(margin_bps_rounded(net, sale)), "11.43%");
        assert!(!margin_meets(net, sale, 1500));
    }

    #[test]
    fn metering_rounds_up_to_the_billing_increment() {
        assert_eq!(metered_cost(3_600_000, 1, 1), 1_000);
        assert_eq!(metered_cost(3_600_000, 1, 3600), 3_600_000);
        assert_eq!(metered_cost(200_000, 3601, 3600), 400_000);
        assert_eq!(metered_cost(1, 1, 1), 1);
    }

    #[test]
    fn a_loss_has_a_negative_margin_and_never_meets_a_floor() {
        assert_eq!(margin_bps_rounded(-50_000, 500_000), -1000);
        assert!(!margin_meets(-1, 500_000, 0));
        assert!(!margin_meets(0, 500_000, 0));
        assert_eq!(format_bps(-1000), "-10.00%");
    }
}
