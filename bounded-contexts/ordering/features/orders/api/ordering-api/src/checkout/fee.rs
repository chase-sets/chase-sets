//! What a buyer pays to have their cards checked: `authenticity-check-fee.ts`.

use crate::changes::Stop;
use chase_sets_api_mounts::{Failed, rows};
use chase_sets_ordering_offer_acceptance_runner::{money::Cents, order::Authenticity};
use serde_json::{Value, json};

const VERSION: &str = "authenticity-check-fee-v1";

/// `AuthenticityCheckFeeQuote`
#[derive(Clone, Debug, PartialEq)]
pub struct Quote {
    pub is_eligible: bool,
    pub fee: Cents,
    value: Cents,
    threshold: Cents,
    quoted_at: String,
}

impl Quote {
    /// `quoteAuthenticityCheckFee` by the policy in force, as its owner reads it.
    pub fn of(value: Cents, policy: &Value, now: &str) -> Result<Self, Stop> {
        let threshold = amount(policy, "optInThresholdAmount")?;
        let bands = policy["bands"].as_array().ok_or_else(rows::unread)?;
        let mut band: Option<(Cents, &Value)> = None;
        for other in bands.iter().filter(|_| value >= threshold) {
            let minimum = amount(other, "minOrderValueAmount")?;
            if value >= minimum && band.is_none_or(|(best, _)| minimum > best) {
                band = Some((minimum, other));
            }
        }
        let fee = match band {
            Some((_, band)) => {
                let share = band["percentageBps"].as_i64().ok_or_else(rows::unread)?;
                let fee = amount(band, "flatAmount")?.plus(value.share_up(share)?)?;
                fee.min(amount(band, "capAmount")?)
            }
            None => Cents::default(),
        };
        Ok(Self {
            is_eligible: band.is_some(),
            fee,
            value,
            threshold,
            quoted_at: now.to_owned(),
        })
    }

    pub fn fingerprint(&self) -> String {
        let eligible = if self.is_eligible {
            "eligible"
        } else {
            "ineligible"
        };
        let Self {
            value,
            threshold,
            fee,
            ..
        } = self;
        format!("{VERSION}|{eligible}|{value}|{threshold}|any|{fee}")
    }

    pub fn told(&self) -> Value {
        json!({
            "eligible": self.is_eligible,
            "order_value_amount": self.value,
            "threshold_amount": self.threshold,
            "fee_amount": self.fee,
            "policy_version": VERSION,
            "quote_fingerprint": self.fingerprint(),
            "quoted_at": self.quoted_at,
        })
    }

    /// What an order keeps of it.
    pub fn kept(&self) -> Authenticity {
        Authenticity {
            fee: self.fee,
            snapshot: json!({
                "feeAmount": self.fee,
                "payer": "buyer",
                "policyVersion": VERSION,
                "thresholdAmount": self.threshold,
                "orderValueAmount": self.value,
                "quotedAt": self.quoted_at,
            }),
        }
    }
}

fn amount(of: &Value, name: &str) -> Result<Cents, Failed> {
    let text = of[name].as_str().ok_or_else(rows::unread)?;
    Cents::read(text).map_err(|_| rows::unread())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_fee_is_the_one_of_the_highest_band_reached() {
        let band = |minimum: &str, flat: &str, share: i64, cap: &str| {
            json!({
                "minOrderValueAmount": minimum, "flatAmount": flat, "percentageBps": share,
                "capAmount": cap,
            })
        };
        let policy = json!({
            "optInThresholdAmount": "100.00",
            "bands": [
                band("500.00", "20.00", 100, "50.00"),
                band("0.00", "8.00", 200, "50.00"),
                band("900.00", "90.00", 0, "60.00"),
            ],
        });
        let quote = |value: &str| Quote::of(Cents::read(value).unwrap(), &policy, "now").unwrap();
        for (value, is_eligible, fee) in [
            ("99.99", false, "0.00"),
            ("100.00", true, "10.00"),
            // A part of a cent is a whole one.
            ("100.01", true, "10.01"),
            ("500.00", true, "25.00"),
            ("900.00", true, "60.00"),
        ] {
            let quote = quote(value);
            assert_eq!(
                (quote.is_eligible, quote.fee.to_string()),
                (is_eligible, fee.to_owned())
            );
        }
        assert_eq!(
            quote("100").fingerprint(),
            "authenticity-check-fee-v1|eligible|100.00|100.00|any|10.00"
        );
        let told = quote("1.00").told();
        assert_eq!(
            told["quote_fingerprint"],
            "authenticity-check-fee-v1|ineligible|1.00|100.00|any|0.00"
        );
    }
}
