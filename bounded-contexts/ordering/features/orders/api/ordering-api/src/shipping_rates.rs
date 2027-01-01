//! What shipping costs, as an operator sets it at the policy console: `decodeShippingRates` of `shipping-rates.ts`.

use crate::NAME;
use chase_sets_api_mounts::money;
use chase_sets_ordering_offer_acceptance_runner::rates::POLICY_KEY;
use chase_sets_policy_documents::{Stop, governed::Governed};
use serde_json::{Value, json};

pub static GOVERNED: &[Governed] = &[Governed {
    key: POLICY_KEY,
    source: NAME,
    decode: judged,
}];

/// The six as the TypeScript compares them, by the alphabet.
const NAMES: [&str; 6] = [
    "expeditedParcelAmount",
    "letterAmount",
    "parcelAdditionalOunceAmount",
    OUNCES,
    "priorityParcelAmount",
    "standardParcelAmount",
];
const OUNCES: &str = "parcelIncludedOunces";

fn judged(value: &Value) -> Result<Value, Stop> {
    let refuse = |words: &str| Err(Stop::refused(words));
    let Some(rates) = value.as_object() else {
        return refuse("Shipping Rates must be an object of the six rates.");
    };
    let mut names: Vec<&str> = rates.keys().map(String::as_str).collect();
    names.sort_unstable();
    if names != NAMES {
        return refuse("Shipping Rates must carry exactly the six rates and nothing else.");
    }
    let is_whole = |ounces: &f64| ounces.fract() == 0.0 && (0.0..=1_000.0).contains(ounces);
    let Some(ounces) = rates[OUNCES].as_f64().filter(is_whole) else {
        return refuse(
            "Shipping Rates parcelIncludedOunces must be a whole number from 0 to 1000.",
        );
    };
    let amount = |name: &str| {
        let is_rate = |text: &&str| {
            let cents = money::cents(text).filter(|cents| (0..=10_000).contains(cents));
            cents.is_some_and(|cents| money::amount(cents) == *text)
        };
        rates[name].as_str().filter(is_rate).ok_or_else(|| {
            Stop::Refused(format!(
                "Shipping Rates {name} must be a two-decimal amount from 0.00 to 100.00."
            ))
        })
    };
    Ok(json!({
        "letterAmount": amount("letterAmount")?,
        "standardParcelAmount": amount("standardParcelAmount")?,
        "expeditedParcelAmount": amount("expeditedParcelAmount")?,
        "priorityParcelAmount": amount("priorityParcelAmount")?,
        OUNCES: ounces,
        "parcelAdditionalOunceAmount": amount("parcelAdditionalOunceAmount")?,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shipping_costs_what_is_written_as_six_rates() {
        let rates = json!({
            "letterAmount": "0.00", "standardParcelAmount": "100.00", "expeditedParcelAmount": "7.49",
            "priorityParcelAmount": "9.99", "parcelIncludedOunces": 1_000, "parcelAdditionalOunceAmount": "0.32",
        });
        assert!(judged(&rates).is_ok());
        for (name, wrong, words) in [
            (
                "letterAmount",
                json!("1.5"),
                "letterAmount must be a two-decimal amount from 0.00 to 100.00.",
            ),
            (
                "letterAmount",
                json!("-0.00"),
                "letterAmount must be a two-decimal amount from 0.00 to 100.00.",
            ),
            (
                "priorityParcelAmount",
                json!("100.01"),
                "priorityParcelAmount must be a two-decimal amount from 0.00 to 100.00.",
            ),
            (
                "parcelIncludedOunces",
                json!("4"),
                "parcelIncludedOunces must be a whole number from 0 to 1000.",
            ),
            (
                "parcelIncludedOunces",
                json!(1_001),
                "parcelIncludedOunces must be a whole number from 0 to 1000.",
            ),
            (
                "another",
                json!("1.00"),
                "must carry exactly the six rates and nothing else.",
            ),
        ] {
            let mut rates = rates.clone();
            rates[name] = wrong;
            assert_eq!(
                judged(&rates),
                Err(Stop::Refused(format!("Shipping Rates {words}")))
            );
        }
    }
}
