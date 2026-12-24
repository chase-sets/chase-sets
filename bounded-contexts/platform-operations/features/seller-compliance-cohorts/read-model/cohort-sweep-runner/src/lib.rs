//! Platform Operations' `platform-operations.seller-compliance-cohort-sweep` as a
//! leased scheduled job. It evaluates each seller whose sales, policy or due time
//! moved against the seller compliance cohort policy, and records the cohort and
//! its transitions. See the README for what differs from the incumbent.
//!
//! Instants are whole milliseconds since 1970, as a JavaScript date holds them.
use std::cmp::Ordering;

pub mod history;
pub mod policy;
#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;
pub mod window;

/// Why a seller has no evaluation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Stop {
    /// The incumbent throws, and records the seller's evaluation as failed.
    Evaluation,
    /// It took longer than a pass can wait for.
    Late,
    /// Two ids whose order under `localeCompare` was never measured.
    Collation,
}

/// A character's place under the worker's locale and whether it is uppercase.
fn weight(c: char) -> Option<(u8, bool)> {
    Some(match c {
        '_' => (0, false),
        '-' => (1, false),
        '0'..='9' => (2 + (c as u8 - b'0'), false),
        'a'..='z' => (12 + (c as u8 - b'a'), false),
        'A'..='Z' => (12 + (c as u8 - b'A'), true),
        _ => return None,
    })
}

/// `left.localeCompare(right)` for ids, as Marketplace's review support runner
/// measured it. Refuses a character outside those.
pub(crate) fn locale_compare(left: &str, right: &str) -> Result<Ordering, Stop> {
    let weights = |s: &str| {
        let weights: Option<Vec<_>> = s.chars().map(weight).collect();
        weights.ok_or(Stop::Collation)
    };
    let (left, right) = (weights(left)?, weights(right)?);
    let primary = left.iter().map(|w| w.0).cmp(right.iter().map(|w| w.0));
    Ok(primary.then_with(|| left.iter().map(|w| w.1).cmp(right.iter().map(|w| w.1))))
}
