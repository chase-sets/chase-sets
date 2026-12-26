//! `channels-drift-reconciliation` as a leased job. Every minute it takes the
//! connections whose turn has come, compares what each one's newest Live export
//! shows with what Chase Sets wants of its listings, and keeps the differences
//! for the seller. It works on what the seller's extension already uploaded and
//! asks TCGplayer nothing. See the README for where it differs from the
//! incumbent.
pub mod age;
pub mod generation;
pub mod history;
pub mod material;
pub mod policy;
#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

use serde_json::Value;

/// A stored record the incumbent refuses.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Invalid;

pub(crate) const SAFE_INTEGER: i64 = 9_007_199_254_740_991;

/// A JSON number that is a whole one in these bounds.
pub(crate) fn whole(value: &Value, least: i64, most: i64) -> Option<i64> {
    let number = value.as_f64()?;
    let whole = number.fract() == 0.0 && number.abs() <= SAFE_INTEGER as f64;
    whole
        .then_some(number as i64)
        .filter(|number| (least..=most).contains(number))
}

/// `/^[a-f0-9]{64}$/`.
pub(crate) fn is_digest(text: &str) -> bool {
    let hex = |digit: u8| digit.is_ascii_digit() || (b'a'..=b'f').contains(&digit);
    text.len() == 64 && text.bytes().all(hex)
}
