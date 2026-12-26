use serde_json::{Map, Value};

use crate::fact::{cents, money, share_up};

/// What each unit sold costs one way: a share of its price and a fixed amount,
/// perhaps with a cap.
#[derive(Debug)]
pub(crate) struct Overhead {
    relative_bps: i64,
    fixed: String,
    fixed_cents: i64,
    cap: Option<String>,
    cap_cents: Option<i64>,
}

impl Overhead {
    /// None for an amount that is not canonical.
    pub fn new(relative_bps: i64, fixed: &str, cap: Option<&str>) -> Option<Self> {
        Some(Self {
            relative_bps,
            fixed: fixed.to_owned(),
            fixed_cents: cents(fixed)?,
            cap: cap.map(str::to_owned),
            cap_cents: match cap {
                Some(cap) => Some(cents(cap)?),
                None => None,
            },
        })
    }

    /// In cents, without the cap.
    pub fn uncapped(&self, price: i64) -> i128 {
        share_up(price, self.relative_bps) + i128::from(self.fixed_cents)
    }

    /// In cents, of the platform's fee: its cap covers both parts together.
    pub fn capped(&self, price: i64) -> i128 {
        self.at_most_cap(self.uncapped(price))
    }

    /// In cents, of the seller's handling: its cap covers only the share.
    pub fn share_capped(&self, price: i64) -> i128 {
        self.at_most_cap(share_up(price, self.relative_bps)) + i128::from(self.fixed_cents)
    }

    fn at_most_cap(&self, cents: i128) -> i128 {
        self.cap_cents.map_or(cents, |cap| cents.min(cap.into()))
    }

    /// The share, the fixed amount and the cap as facts of these names.
    pub fn facts(
        &self,
        names: &[&str],
        currency: &str,
        fact: impl Fn(Value) -> Value,
    ) -> Map<String, Value> {
        let values = [
            self.relative_bps.into(),
            money(&self.fixed, currency),
            self.cap.as_deref().map(|cap| money(cap, currency)).into(),
        ];
        names
            .iter()
            .zip(values)
            .map(|(name, value)| ((*name).to_owned(), fact(value)))
            .collect()
    }
}
