//! `contracts/primitives/money.ts`: whole cents, and the throw for an amount
//! that is no money.
use crate::Stop;
use chase_sets_projection_runner::js;
use serde::{Serialize, Serializer};
use serde_json::Value;
use std::fmt;

/// `MONEY_AMOUNT_MAX_CENTS`.
const MAX: i128 = 999_999_999_999;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord)]
pub struct Cents(i128);

impl Cents {
    /// `centsToMoneyAmount`'s range.
    pub fn new(cents: i128) -> Result<Self, Stop> {
        if (0..=MAX).contains(&cents) {
            Ok(Self(cents))
        } else {
            Err(Stop::Poison)
        }
    }

    pub fn cents(self) -> i128 {
        self.0
    }

    /// `normalizeMoneyAmount` with `allowZero`. A value that is not text has
    /// no `trim`.
    pub fn parse(value: Option<&Value>) -> Result<Self, Stop> {
        Self::read(value.and_then(Value::as_str).ok_or(Stop::Poison)?)
    }

    /// `moneyToCents`
    pub fn read(text: &str) -> Result<Self, Stop> {
        let text = js::trim(text);
        let (whole, fraction) = text.split_once('.').unwrap_or((text, "00"));
        let digits = |part: &str| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit());
        if !digits(whole) || !digits(fraction) || fraction.len() > 2 {
            return Err(Stop::Poison);
        }
        // More digits than this reads is over the limit too.
        let cents = format!("{whole}{fraction:0<2}").parse();
        Self::new(cents.map_err(|_| Stop::Poison)?)
    }

    /// `parse` for an amount that must be greater than zero.
    pub fn positive(value: Option<&Value>) -> Result<Self, Stop> {
        Self::parse(value).and_then(|cents| {
            if cents.0 > 0 {
                Ok(cents)
            } else {
                Err(Stop::Poison)
            }
        })
    }

    pub fn plus(self, other: Self) -> Result<Self, Stop> {
        Self::new(self.0 + other.0)
    }

    /// The difference, which the incumbent refuses below zero.
    pub fn less(self, other: Self) -> Result<Self, Stop> {
        Self::new(self.0 - other.0)
    }

    pub fn times(self, count: i64) -> Result<Self, Stop> {
        self.0
            .checked_mul(i128::from(count))
            .ok_or(Stop::Poison)
            .and_then(Self::new)
    }

    /// `applyBasisPointsToMoneyAmount` with "ceil".
    pub fn share_up(self, bps: i64) -> Result<Self, Stop> {
        Self::new((self.0 * i128::from(bps) + 9_999) / 10_000)
    }

    /// `applyBasisPointsToMoneyAmount` with "floor".
    pub fn share_down(self, bps: i64) -> Result<Self, Stop> {
        Self::new(self.0 * i128::from(bps) / 10_000)
    }

    pub fn sum(amounts: impl IntoIterator<Item = Self>) -> Result<Self, Stop> {
        let mut amounts = amounts.into_iter();
        amounts.try_fold(Self::default(), |sum, amount| sum.plus(amount))
    }
}

impl fmt::Display for Cents {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}.{:02}", self.0 / 100, self.0 % 100)
    }
}

impl Serialize for Cents {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_str(self)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn text(value: Value) -> Result<String, Stop> {
        Cents::parse(Some(&value)).map(|cents| cents.to_string())
    }

    #[test]
    fn an_amount_is_read_as_the_incumbent_reads_it() {
        for (value, amount) in [
            ("0", "0.00"),
            ("7", "7.00"),
            ("7.5", "7.50"),
            (" 0012.34\n", "12.34"),
            ("9999999999.99", "9999999999.99"),
        ] {
            assert_eq!(text(json!(value)).unwrap(), amount, "{value}");
        }
        for value in [
            json!(""),
            json!("."),
            json!("1."),
            json!(".5"),
            json!("1.234"),
            json!("-1"),
            json!("+1"),
            json!("1e3"),
            json!("1 0"),
            json!("10000000000.00"),
            json!("9".repeat(60)),
            json!(12.34),
            json!(null),
        ] {
            assert_eq!(text(value.clone()), Err(Stop::Poison), "{value}");
        }
        assert_eq!(Cents::parse(None), Err(Stop::Poison));
        assert_eq!(Cents::positive(Some(&json!("0.00"))), Err(Stop::Poison));
    }

    #[test]
    fn a_share_rounds_to_a_whole_cent_the_way_it_is_asked() {
        let cents = |value| Cents::new(value).unwrap();
        assert_eq!(cents(101).share_up(100), Ok(cents(2)));
        assert_eq!(cents(100).share_up(100), Ok(cents(1)));
        assert_eq!(cents(199).share_down(100), Ok(cents(1)));
        assert_eq!(cents(5).less(cents(6)), Err(Stop::Poison));
        assert_eq!(cents(MAX).plus(cents(1)), Err(Stop::Poison));
        assert_eq!(cents(MAX).times(i64::MAX), Err(Stop::Poison));
    }
}
