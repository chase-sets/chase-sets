//! Prices as people read them: `formatMoney` in English as the United States write it.

use chase_sets_api_mounts::{Failed, money};
use chase_sets_projection_runner::js;
use std::{collections::BTreeMap, sync::LazyLock};

/// What stands before an amount, for each currency that has a sign of its own. The TypeScript API's own
/// test writes the file.
static SIGNS: LazyLock<BTreeMap<String, String>> =
    LazyLock::new(|| serde_json::from_str(include_str!("signs.json")).expect("the signs are JSON"));

/// `priceDisplay`
pub fn price(amount: Option<&str>, currency: Option<&str>) -> Result<String, Failed> {
    let some = |text: &&str| !text.is_empty();
    match (amount.filter(some), currency.filter(some)) {
        (Some(amount), Some(currency)) => money(amount, currency),
        _ => Ok("Not currently listed".into()),
    }
}

/// `formatMoney`: always two decimals. What is no amount of money is told as it is.
fn money(amount: &str, currency: &str) -> Result<String, Failed> {
    let code = js::trim(currency).to_uppercase();
    let Some(cents) = money::cents(amount) else {
        return Ok(js::trim(&format!("{amount} {code}")).to_owned());
    };
    let sign = match SIGNS.get(&code) {
        Some(sign) => sign.clone(),
        None if code.len() == 3 && code.bytes().all(|byte| byte.is_ascii_uppercase()) => {
            format!("{code}\u{a0}")
        }
        None => return Err(Failed("a price has a currency that cannot be one".into())),
    };
    let amount = money::amount(cents);
    let (minus, amount) = match amount.strip_prefix('-') {
        Some(amount) => ("-", amount),
        None => ("", amount.as_str()),
    };
    let (whole, part) = amount.split_once('.').unwrap_or((amount, "00"));
    let mut told = format!("{minus}{sign}");
    for (at, digit) in whole.chars().enumerate() {
        if at > 0 && (whole.len() - at).is_multiple_of(3) {
            told.push(',');
        }
        told.push(digit);
    }
    Ok(format!("{told}.{part}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_price_is_shown_as_the_shop_shows_it() {
        for (amount, currency, expected) in [
            ("145.00", "USD", "$145.00"),
            ("0.5", " usd ", "$0.50"),
            ("999.99", "USD", "$999.99"),
            ("1000", "EUR", "\u{20ac}1,000.00"),
            ("1234567.89", "CAD", "CA$1,234,567.89"),
            ("-1234.50", "GBP", "-\u{a3}1,234.50"),
            ("1500", "JPY", "\u{a5}1,500.00"),
            ("7.00", "XXQ", "XXQ\u{a0}7.00"),
            ("7.001", "usd", "7.001 USD"),
        ] {
            let told = price(Some(amount), Some(currency)).unwrap();
            assert_eq!(told, expected, "{amount} {currency}");
        }
        for nothing in [
            (None, Some("USD")),
            (Some("1"), None),
            (Some(""), Some("USD")),
        ] {
            assert_eq!(price(nothing.0, nothing.1).unwrap(), "Not currently listed");
        }
        for wrong in ["US", "US1", "DOLLAR"] {
            assert!(price(Some("1.00"), Some(wrong)).is_err(), "{wrong}");
        }
        // What is no money needs no currency.
        assert_eq!(price(Some("soon"), Some("US")).unwrap(), "soon US");
    }
}
