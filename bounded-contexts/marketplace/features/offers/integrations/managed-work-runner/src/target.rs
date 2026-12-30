//! `evaluateBuyerOfferTarget` of Pricing's offer targets: the amount a policy
//! asks for at the current Market Price, or why it holds the offer instead.
use crate::{
    Refused,
    offer::Offer,
    policy::{Policy, maximum},
};
use chase_sets_projection_runner::time::{self, Parsed};
use serde_json::{Value, json};

/// `MAX_MARKET_ESTIMATE_FRESH_HOURS`.
const FRESH_MS: i64 = 336 * 60 * 60 * 1000;
/// `MONEY_AMOUNT_MAX` in cents.
const MONEY_MAX: i64 = 999_999_999_999;

/// A Product's Market Price row, its times in milliseconds.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Price {
    pub version: String,
    pub amount: String,
    pub currency: String,
    pub estimated: i64,
    pub fresh: i64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Target {
    /// The unit item amount, or the reason the offer is held.
    pub amount: Result<String, &'static str>,
    pub evidence: Value,
}

/// `price` is the one of the offer's own Product.
pub fn evaluate(
    offer: &Offer,
    policy: &Policy,
    selection: &Value,
    price: Option<&Price>,
    now: &str,
) -> Result<Target, Refused> {
    let terms = policy.terms.as_ref().ok_or(Refused)?;
    let adjustment = terms["adjustmentBps"].as_i64().ok_or(Refused)?;
    let iso = |at| time::iso(at).ok_or(Refused);
    let quoted = price
        .map(|price| {
            Ok(json!({
                "catalogItemId": offer.catalog_item,
                "productId": offer.product,
                "estimateVersion": price.version,
                "amount": price.amount,
                "currencyCode": price.currency,
                "estimatedAt": iso(price.estimated)?,
                "freshUntil": iso(price.fresh)?,
            }))
        })
        .transpose()?;
    let evidence = json!({
        "offerId": offer.id,
        "offerVersion": offer.version,
        "catalogItemId": offer.catalog_item,
        "productId": offer.product,
        "selectedOptions": selection["selectedOptions"],
        "quantity": selection["quantity"],
        "currency": terms["currency"],
        "adjustmentBps": adjustment,
        "maximumUnitItemAmount": selection["maximumUnitItemAmount"],
        "policyRevision": policy.revision,
        "marketPrice": quoted,
        "evaluatedAt": now,
    });
    let Parsed::Ms(now) = time::parse(now) else {
        return Err(Refused);
    };
    let currency = policy.currency().ok_or(Refused)?;
    let amount = amount(price, currency, adjustment, maximum(selection)?, now);
    Ok(Target { amount, evidence })
}

fn amount(
    price: Option<&Price>,
    currency: &str,
    adjustment: i64,
    maximum: i64,
    now: i64,
) -> Result<String, &'static str> {
    let price = price.ok_or("market-price-unavailable")?;
    let code = &price.currency;
    if code.len() != 3 || !code.bytes().all(|b| b.is_ascii_alphabetic()) {
        return Err("market-price-invalid");
    }
    if code.to_ascii_uppercase() != currency {
        return Err("market-price-currency-mismatch");
    }
    let amount = cents(&price.amount)
        .filter(|amount| *amount > 0 && money(*amount) == price.amount)
        .ok_or("market-price-invalid")?;
    let version = price.version.as_bytes();
    let versioned = (1..=19).contains(&version.len())
        && version[0] != b'0'
        && version.iter().all(u8::is_ascii_digit);
    if !versioned || price.fresh <= price.estimated || price.fresh - price.estimated > FRESH_MS {
        return Err("market-price-invalid");
    }
    if price.estimated > now || now >= price.fresh {
        return Err("market-price-stale");
    }
    let adjusted = amount * (10_000 + adjustment) / 10_000;
    if adjusted < 1 {
        return Err("target-below-minimum");
    }
    Ok(money(adjusted.min(maximum)))
}

/// When the Market Price behind an evaluation ends, as its evidence says. None
/// where it does not say so in a time that reads.
pub fn fresh_until(evidence: &Value) -> Option<i64> {
    match time::parse(evidence["marketPrice"]["freshUntil"].as_str()?) {
        Parsed::Ms(until) => Some(until),
        Parsed::NaN | Parsed::Unknown => None,
    }
}

/// `tryMoneyToCents` of digits, a dot and two more.
pub fn cents(text: &str) -> Option<i64> {
    let (whole, part) = text.split_once('.')?;
    let digits = |text: &str| !text.is_empty() && text.bytes().all(|b| b.is_ascii_digit());
    if part.len() != 2 || !digits(whole) || !digits(part) {
        return None;
    }
    // Leading zeros do not count, however many there are.
    let whole = whole.trim_start_matches('0');
    let whole: i64 = if whole.is_empty() {
        0
    } else {
        whole.parse().ok()?
    };
    let total = whole.checked_mul(100)?.checked_add(part.parse().ok()?)?;
    (total <= MONEY_MAX).then_some(total)
}

fn money(cents: i64) -> String {
    format!("{}.{:02}", cents / 100, cents % 100)
}
