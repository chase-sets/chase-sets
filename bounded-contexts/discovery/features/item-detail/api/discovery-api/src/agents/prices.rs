//! Prices as agents name them: whole numbers of a currency's smallest unit. `resolveUcpCurrency` and
//! what stands beside it.

use chase_sets_projection_runner::js;
use serde_json::Value;
use std::{
    cmp::Reverse,
    collections::{BTreeMap, HashMap},
    sync::LazyLock,
};

/// The currencies the TypeScript API knows, with their decimals. Its own test writes the file.
static CURRENCIES: LazyLock<BTreeMap<String, usize>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("currencies.json")).expect("the currencies are JSON")
});

/// `Number.MAX_SAFE_INTEGER`
const SAFE: u64 = (1 << 53) - 1;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Currency {
    pub code: &'static str,
    decimals: usize,
}

/// `resolveUcpCurrency`
pub fn currency(value: &Value) -> Option<Currency> {
    let code = js::trim(value.as_str()?).to_uppercase();
    let (code, decimals) = CURRENCIES.get_key_value(&code)?;
    Some(Currency {
        code,
        decimals: *decimals,
    })
}

/// `readMinorBound`
pub fn bound(value: &Value) -> Option<u64> {
    let number = value.as_f64()?;
    let is_whole = number.fract() == 0.0 && (0.0..=SAFE as f64).contains(&number);
    is_whole.then_some(number as u64)
}

/// `minorBoundToDecimal`
pub fn decimal(bound: u64, currency: Currency) -> String {
    let Currency { decimals, .. } = currency;
    let digits = format!("{bound:0width$}", width = decimals + 1);
    match digits.split_at(digits.len() - decimals) {
        (whole, "") => whole.into(),
        (whole, fraction) => format!("{whole}.{fraction}"),
    }
}

/// `toUcpMinorUnits`: None for a price that its currency cannot express.
fn minor(amount: &str, currency: Currency) -> Option<u64> {
    let amount = js::trim(amount);
    let (whole, fraction) = match amount.split_once('.') {
        Some((_, "")) => return None,
        Some(parts) => parts,
        None => (amount, ""),
    };
    let is_plain = |text: &str| text.bytes().all(|byte| byte.is_ascii_digit());
    if whole.is_empty() || !is_plain(whole) || !is_plain(fraction) {
        return None;
    }
    let kept = fraction.len().min(currency.decimals);
    let (kept, dropped) = fraction.split_at(kept);
    if dropped.bytes().any(|byte| byte != b'0') {
        return None;
    }
    let digits = format!("{whole}{kept:0<width$}", width = currency.decimals);
    let digits = digits.trim_start_matches('0');
    // More digits than any safe number has, however many there are.
    if digits.len() > 16 {
        return None;
    }
    let minor = if digits.is_empty() {
        0
    } else {
        digits.parse().ok()?
    };
    (minor <= SAFE).then_some(minor)
}

/// A listing that can be told with a price.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Priced<'a> {
    pub listing: &'a Value,
    pub minor: u64,
}

/// The listings of an item in the one currency it is told in. There is at least one.
#[derive(Clone, Debug, PartialEq)]
pub struct Presentment<'a> {
    pub currency: &'static str,
    pub listings: Vec<Priced<'a>>,
    /// Whether the item has listings with a price that are not among these.
    pub omits: bool,
}

impl<'a> Presentment<'a> {
    /// `selectPresentment`: in what was asked for if anything is sold in it, or else in what most is.
    pub fn of(listings: &'a [Value], asked: Option<Currency>) -> Option<Self> {
        let priced = |listing: &'a Value| {
            let currency = currency(&listing["price_currency_code"])?;
            let minor = minor(listing["price_amount"].as_str()?, currency)?;
            Some((currency.code, Priced { listing, minor }))
        };
        let priced: Vec<_> = listings.iter().filter_map(priced).collect();
        let mut counts: HashMap<&'static str, usize> = HashMap::new();
        for (code, _) in &priced {
            *counts.entry(code).or_default() += 1;
        }
        let asked = asked.map(|currency| currency.code);
        let most = || {
            let counts = counts.iter();
            let (code, _) = counts.max_by_key(|(code, count)| (**count, Reverse(**code)))?;
            Some(*code)
        };
        let currency = asked
            .filter(|code| counts.contains_key(code))
            .or_else(most)?;
        let told = priced.into_iter().filter(|(code, _)| *code == currency);
        let told: Vec<_> = told.map(|(_, priced)| priced).collect();
        let is_priced = |listing: &&Value| {
            let amount = listing["price_amount"].as_str();
            amount.is_some_and(|amount| !js::trim(amount).is_empty())
        };
        // Every one that is told has a price.
        let omits = listings.iter().filter(is_priced).count() > told.len();
        Some(Self {
            currency,
            listings: told,
            omits,
        })
    }

    /// `boundPresentment`: what is within the bounds, and whether they were left out of account because
    /// they are in no currency or another one. None when nothing is left.
    pub fn within(mut self, bounds: Bounds) -> Option<(Self, bool)> {
        if bounds.least.is_none() && bounds.most.is_none() {
            return Some((self, false));
        }
        if bounds.currency.map(|currency| currency.code) != Some(self.currency) {
            return Some((self, true));
        }
        self.listings.retain(|one| {
            bounds.least.is_none_or(|least| one.minor >= least)
                && bounds.most.is_none_or(|most| one.minor <= most)
        });
        (!self.listings.is_empty()).then_some((self, false))
    }

    /// The lowest and the highest price.
    pub fn range(&self) -> [u64; 2] {
        let minors = || self.listings.iter().map(|one| one.minor);
        [
            minors().min().unwrap_or_default(),
            minors().max().unwrap_or_default(),
        ]
    }
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct Bounds {
    pub least: Option<u64>,
    pub most: Option<u64>,
    pub currency: Option<Currency>,
}

impl Bounds {
    /// `readPriceBound`
    pub fn of(price: &Value, currency: Option<Currency>) -> Self {
        Self {
            least: bound(&price["min"]),
            most: bound(&price["max"]),
            currency,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn known(code: &str) -> Currency {
        currency(&code.into()).unwrap()
    }

    #[test]
    fn a_currency_is_one_the_incumbent_knows_in_any_case() {
        assert_eq!(known(" usd ").code, "USD");
        assert_eq!(known("u\u{17f}d").code, "USD");
        assert_eq!(known("JPY").decimals, 0);
        assert_eq!(known("KWD").decimals, 3);
        for no in [
            json!("US"),
            json!("USDT"),
            json!("ZZZ"),
            json!(""),
            json!(840),
            json!(null),
            json!(["USD"]),
        ] {
            assert_eq!(currency(&no), None, "{no}");
        }
    }

    #[test]
    fn a_price_is_told_in_the_smallest_unit_or_not_at_all() {
        for (amount, code, expected) in [
            ("12.34", "USD", Some(1234)),
            (" 12.3 ", "USD", Some(1230)),
            ("12", "USD", Some(1200)),
            ("0", "USD", Some(0)),
            ("000012.3400", "USD", Some(1234)),
            ("12.345", "USD", None),
            ("12.000", "JPY", Some(12)),
            ("12.5", "JPY", None),
            ("1.234", "KWD", Some(1234)),
            ("90071992547409.91", "USD", Some(SAFE)),
            ("90071992547409.92", "USD", None),
            ("99999999999999999999999", "USD", None),
            ("", "USD", None),
            (".5", "USD", None),
            ("5.", "USD", None),
            ("-1", "USD", None),
            ("1e3", "USD", None),
            ("1.2.3", "USD", None),
            ("1,234", "USD", None),
        ] {
            assert_eq!(minor(amount, known(code)), expected, "{amount} {code}");
        }
    }

    #[test]
    fn a_bound_is_a_whole_number_and_goes_to_the_search_as_a_decimal() {
        for (sent, expected) in [
            (json!(0), Some(0)),
            (json!(1500), Some(1500)),
            (json!(1500.0), Some(1500)),
            (json!(SAFE), Some(SAFE)),
            (json!(SAFE + 1), None),
            (json!(-1), None),
            (json!(1.5), None),
            (json!("1500"), None),
            (json!(null), None),
        ] {
            assert_eq!(bound(&sent), expected, "{sent}");
        }
        for (bound, code, expected) in [
            (0, "USD", "0.00"),
            (5, "USD", "0.05"),
            (1500, "USD", "15.00"),
            (1500, "JPY", "1500"),
            (1, "KWD", "0.001"),
        ] {
            assert_eq!(decimal(bound, known(code)), expected);
        }
    }

    fn listings(prices: &[(&str, &str)]) -> Vec<Value> {
        let told = |(amount, code): &(&str, &str)| json!({ "price_amount": amount, "price_currency_code": code });
        prices.iter().map(told).collect()
    }

    fn told(listings: &[Value], asked: Option<&str>) -> Option<(&'static str, Vec<u64>, bool)> {
        let told = Presentment::of(listings, asked.map(known))?;
        let minors = told.listings.iter().map(|one| one.minor).collect();
        Some((told.currency, minors, told.omits))
    }

    #[test]
    fn an_item_is_told_in_one_currency() {
        let mixed = listings(&[("3", "CAD"), ("2", "USD"), ("1", "USD"), ("9", "EUR")]);
        assert_eq!(told(&mixed, None), Some(("USD", vec![200, 100], true)));
        assert_eq!(told(&mixed, Some("CAD")), Some(("CAD", vec![300], true)));
        assert_eq!(
            told(&mixed, Some("JPY")),
            Some(("USD", vec![200, 100], true))
        );
        // As often, the first by its code.
        let even = listings(&[("3", "USD"), ("2", "CAD")]);
        assert_eq!(told(&even, None), Some(("CAD", vec![200], true)));
        // What has no price is not missed, and what cannot be told is.
        let mut plain = listings(&[("3", "USD"), (" ", "USD")]);
        plain.push(json!({ "price_amount": null, "price_currency_code": "USD" }));
        assert_eq!(told(&plain, None), Some(("USD", vec![300], false)));
        plain.extend(listings(&[("3.005", "USD")]));
        assert_eq!(told(&plain, None), Some(("USD", vec![300], true)));
        assert_eq!(told(&listings(&[("3", "ZZZ")]), None), None);
        assert_eq!(told(&[], None), None);
    }

    #[test]
    fn bounds_leave_out_what_is_outside_them_and_count_only_in_their_own_currency() {
        let listed = listings(&[("3", "USD"), ("2", "USD"), ("1", "USD")]);
        let within = |price: Value, code: Option<&str>| {
            let told = Presentment::of(&listed, None).unwrap();
            let (told, is_ignored) = told.within(Bounds::of(&price, code.map(known)))?;
            Some((told.range(), told.listings.len(), is_ignored))
        };
        let usd = Some("USD");
        assert_eq!(within(json!(null), usd), Some(([100, 300], 3, false)));
        assert_eq!(
            within(json!({ "min": 200 }), usd),
            Some(([200, 300], 2, false))
        );
        assert_eq!(
            within(json!({ "min": 200, "max": 200 }), usd),
            Some(([200, 200], 1, false))
        );
        assert_eq!(within(json!({ "max": 99 }), usd), None);
        for other in [None, Some("CAD")] {
            assert_eq!(
                within(json!({ "max": 99 }), other),
                Some(([100, 300], 3, true))
            );
        }
        assert_eq!(
            within(json!({ "max": "99" }), None),
            Some(([100, 300], 3, false))
        );
    }
}
