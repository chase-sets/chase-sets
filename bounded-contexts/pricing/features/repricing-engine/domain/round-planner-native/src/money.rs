//! Exact cents, from `contracts/primitives/money.ts`. An `i128` holds every
//! product the planner forms from amounts in range; one that does not fit is
//! refused, never wrapped.

use crate::{Refusal, Result, js, number};

const MAX_CENTS: i128 = 999_999_999_999;
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;
const TOO_LARGE: Refusal = Refusal::Unread("an amount beyond 128 bits");

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Rounding {
    Ceil,
    Nearest,
}

/// `tryMoneyToCents`.
pub(crate) fn try_cents(text: &str) -> Option<i128> {
    parse(text, false)
}

/// `moneyToCents`.
pub(crate) fn cents(text: &str) -> Result<i128> {
    parse(text, false).ok_or_else(|| {
        Refusal::thrown("Money amount must be a non-negative decimal at or below 9999999999.99.")
    })
}

/// `signedMoneyToCents`.
pub(crate) fn signed_cents(text: &str) -> Result<i128> {
    parse(text, true).ok_or_else(|| {
        Refusal::thrown("Money amount must be a signed decimal at or below 9999999999.99.")
    })
}

fn parse(text: &str, signed: bool) -> Option<i128> {
    let text = js::trim(text);
    let (negative, digits) = match text.strip_prefix('-') {
        Some(rest) if signed => (true, rest),
        _ => (false, text),
    };
    let (whole, fraction) = match digits.split_once('.') {
        Some((whole, fraction)) if (1..=2).contains(&fraction.len()) => (whole, fraction),
        Some(_) => return None,
        None => (digits, ""),
    };
    if whole.is_empty() || !number::digits(whole) || !number::digits(fraction) {
        return None;
    }
    let whole = whole.trim_start_matches('0');
    // Eleven digits of whole units are already beyond the largest amount.
    if whole.len() > 10 {
        return None;
    }
    let value = |digits: &str| {
        digits
            .bytes()
            .fold(0, |n, digit| n * 10 + i128::from(digit - b'0'))
    };
    let tenths = if fraction.len() == 1 { 10 } else { 1 };
    let cents = value(whole) * 100 + value(fraction) * tenths;
    Some(if negative { -cents } else { cents })
}

/// The range check of `centsToMoneyAmount`.
pub(crate) fn in_range(cents: i128) -> Result<i128> {
    if (0..=MAX_CENTS).contains(&cents) {
        Ok(cents)
    } else {
        Err(Refusal::thrown(
            "Money cents must be between 0 and 999999999999.",
        ))
    }
}

/// `centsToMoneyAmount`.
pub(crate) fn amount(cents: i128) -> Result<String> {
    in_range(cents).map(|cents| format!("{}.{:02}", cents / 100, cents % 100))
}

/// `centsToSignedMoneyAmount`.
pub(crate) fn signed_amount(cents: i128) -> Result<String> {
    if !(-MAX_CENTS..=MAX_CENTS).contains(&cents) {
        return Err(Refusal::thrown(
            "Money cents must be between -999999999999 and 999999999999.",
        ));
    }
    let sign = if cents < 0 { "-" } else { "" };
    let cents = cents.abs();
    Ok(format!("{sign}{}.{:02}", cents / 100, cents % 100))
}

/// `toMoneyAmount`, left in cents.
pub(crate) fn from_price(price: f64) -> Result<i128> {
    in_range(safe_integer(number::round(price * 100.0), "Money cents")?)
}

/// `toSignedMoneyAmount`.
pub(crate) fn signed_from_price(price: f64) -> Result<String> {
    signed_amount(safe_integer(number::round(price * 100.0), "Money cents")?)
}

fn safe_integer(value: f64, field: &str) -> Result<i128> {
    if value.fract() == 0.0 && value.abs() <= MAX_SAFE_INTEGER {
        Ok(value as i128)
    } else {
        Err(Refusal::Thrown(format!("{field} must be a safe integer.")))
    }
}

/// `BigInt` of a number.
pub(crate) fn big(value: f64) -> Result<i128> {
    if value.fract() != 0.0 || !value.is_finite() {
        return Err(Refusal::Thrown(format!(
            "The number {} cannot be converted to a BigInt because it is not an integer",
            number::text(value)
        )));
    }
    if value.abs() < 1e30 {
        Ok(value as i128)
    } else {
        Err(TOO_LARGE)
    }
}

pub(crate) fn times(left: i128, right: i128) -> Result<i128> {
    left.checked_mul(right).ok_or(TOO_LARGE)
}

/// `roundRational`.
pub(crate) fn divide(numerator: i128, denominator: i128, rounding: Rounding) -> Result<i128> {
    if numerator < 0 {
        return Err(Refusal::thrown(
            "Rounding numerator must be zero or greater.",
        ));
    }
    if denominator <= 0 {
        return Err(Refusal::thrown(
            "Rounding denominator must be greater than zero.",
        ));
    }
    let (quotient, rest) = (numerator / denominator, numerator % denominator);
    let up = match rounding {
        Rounding::Ceil => rest > 0,
        Rounding::Nearest => rest >= denominator - rest,
    };
    Ok(quotient + i128::from(up))
}

/// A percentage of some cents, taken in whole basis points to the nearest cent.
pub(crate) fn percent_of(cents: i128, percent: f64) -> Result<i128> {
    basis_points_of(cents, number::round(percent * 100.0))
}

pub(crate) fn basis_points_of(cents: i128, basis_points: f64) -> Result<i128> {
    divide(times(cents, big(basis_points)?)?, 10_000, Rounding::Nearest)
}

/// A percentage of some cents at every digit it was authored with, rounded up.
pub(crate) fn exact_percent_of(cents: i128, percent: f64) -> Result<i128> {
    let text = number::text(percent);
    let (whole, fraction) = text.split_once('.').unwrap_or((&text, ""));
    let digits = format!("{whole}{fraction}")
        .parse()
        .map_err(|_| Refusal::Unread("a percentage written with an exponent"))?;
    let scale = u32::try_from(fraction.len())
        .ok()
        .and_then(|digits| 10_i128.checked_pow(digits))
        .ok_or(TOO_LARGE)?;
    divide(times(cents, digits)?, times(100, scale)?, Rounding::Ceil)
}

/// `applyMoneyRatio` of a cost and its margin in basis points, to the nearest
/// cent. A margin has no upper bound here; policies allow up to 1,000 percent.
pub(crate) fn margin(cost: &str, basis_points: f64) -> Result<i128> {
    let numerator = safe_integer(basis_points, "Money ratio numerator")?;
    if numerator < 0 {
        return Err(Refusal::thrown(
            "Money ratio numerator must be zero or greater.",
        ));
    }
    in_range(divide(
        times(cents(cost)?, numerator)?,
        10_000,
        Rounding::Nearest,
    )?)
}
