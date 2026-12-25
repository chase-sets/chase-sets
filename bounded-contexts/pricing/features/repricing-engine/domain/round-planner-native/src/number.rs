//! JavaScript's number and text primitives where Rust's differ.

use std::cmp::Ordering;

use crate::{
    Refusal, Result,
    time::{self, Parsed},
};

/// `Math.round`: the nearest integer, halves up.
pub(crate) fn round(x: f64) -> f64 {
    let up = x.ceil();
    if up - 0.5 <= x { up } else { up - 1.0 }
}

/// `Math.max` of two numbers: NaN wins, and 0 is above -0.
pub(crate) fn max(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if a > b || (a == b && a.is_sign_positive()) {
        a
    } else {
        b
    }
}

/// `Math.min` of two numbers: NaN wins, and -0 is below 0.
pub(crate) fn min(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else if a < b || (a == b && a.is_sign_negative()) {
        a
    } else {
        b
    }
}

/// The order `Array.prototype.sort` gives a `left - right` comparator.
pub(crate) fn order(left: f64, right: f64) -> Ordering {
    left.partial_cmp(&right).unwrap_or(Ordering::Equal)
}

/// `<` between two texts, by UTF-16 code units.
pub(crate) fn text_order(left: &str, right: &str) -> Ordering {
    left.encode_utf16().cmp(right.encode_utf16())
}

/// `String` of a number.
pub(crate) fn text(value: f64) -> String {
    ryu_js::Buffer::new().format(value).to_owned()
}

pub(crate) fn digits(text: &str) -> bool {
    text.bytes().all(|byte| byte.is_ascii_digit())
}

/// `Number` of a plain decimal text, the only form a price column renders.
pub(crate) fn decimal(value: &str) -> Result<f64> {
    let unsigned = value.strip_prefix('-').unwrap_or(value);
    let (whole, fraction) = unsigned.split_once('.').unwrap_or((unsigned, "0"));
    let plain = !whole.is_empty() && !fraction.is_empty() && digits(whole) && digits(fraction);
    plain
        .then(|| value.parse().ok())
        .flatten()
        .ok_or(Refusal::Unread("a curve price that is not a plain decimal"))
}

/// `Date.parse`: milliseconds since the epoch, or NaN.
pub(crate) fn date(text: &str) -> Result<f64> {
    match time::parse(text) {
        Parsed::Ms(ms) => Ok(ms as f64),
        Parsed::NaN => Ok(f64::NAN),
        Parsed::Unknown => Err(Refusal::Unread("a time in an unexpected form")),
    }
}
