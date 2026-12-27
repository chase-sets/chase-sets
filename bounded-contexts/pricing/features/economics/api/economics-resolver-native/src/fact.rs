//! What an answer is made of: canonical JSON hashes, cents and facts.

use chase_sets_pricing_economics_override_runner::canonical_money;
use chase_sets_projection_runner::js;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::instant::Instant;

/// `MONEY_AMOUNT_MAX_CENTS`.
pub(crate) const MAX_CENTS: i128 = 999_999_999_999;

/// `canonicalSha256`.
pub(crate) fn hash(value: &Value) -> String {
    revision(Sha256::new().chain_update(js::identity(value)))
}

/// `canonicalSha256` of an object as far as the members that sort before the
/// rest, so what many answers share is hashed once.
pub(crate) fn begin(first: &Value) -> Sha256 {
    let text = js::identity(first);
    Sha256::new().chain_update(&text[..text.len() - 1])
}

/// The hash of an object `begin` began, once the rest of its members are known.
pub(crate) fn finish(begun: &Sha256, rest: &Value) -> String {
    let text = js::identity(rest);
    revision(begun.clone().chain_update(",").chain_update(&text[1..]))
}

fn revision(hasher: Sha256) -> String {
    let hex: String = hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    format!("sha256:{hex}")
}

/// The cents of a canonical amount, or None for a text of another form.
pub(crate) fn cents(amount: &str) -> Option<i64> {
    canonical_money(amount, false).then(|| digits(amount))
}

/// `cents` of an amount that may be below zero.
pub(crate) fn signed_cents(amount: &str) -> Option<i64> {
    canonical_money(amount, true).then(|| match amount.strip_prefix('-') {
        Some(amount) => -digits(amount),
        None => digits(amount),
    })
}

fn digits(amount: &str) -> i64 {
    amount
        .bytes()
        .filter(u8::is_ascii_digit)
        .fold(0, |cents, digit| cents * 10 + i64::from(digit - b'0'))
}

/// A share of some cents in basis points, rounded up.
pub(crate) fn share_up(cents: i64, basis_points: i64) -> i128 {
    (i128::from(cents) * i128::from(basis_points) + 9_999) / 10_000
}

pub(crate) fn money(amount: &str, currency: &str) -> Value {
    json!({ "amount": amount, "currency": currency })
}

/// An `EconomicsFact` no override has changed.
pub(crate) fn fact(value: impl Into<Value>, source: Value, observed_at: &Instant) -> Value {
    let value = value.into();
    json!({
        "sourceValue": value,
        "source": source,
        "effectiveValue": value,
        "override": null,
        "observedAt": observed_at,
    })
}

/// `requireNonEmptyString`.
pub(crate) fn named(text: &str) -> bool {
    !text.is_empty() && js::trim(text) == text
}
