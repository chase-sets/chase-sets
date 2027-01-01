//! What an operator can set at the policy console of how fast a batch of prices goes, of how many reports take a
//! listing off sale and of how a seller is measured: `bulk-price-update-policy.ts`,
//! `listing-report-auto-unlist-policy.ts` and `behavioral-metrics-policy.ts`.

use crate::{NAME, listing_reports};
use chase_sets_marketplace_listing_command_runner::batch;
use chase_sets_policy_documents::{
    Stop,
    governed::{Governed, beside, number},
};
use serde_json::{Map, Value, json};

pub const PACE: Governed = Governed {
    key: batch::POLICY,
    source: NAME,
    decode: pace,
};
pub const REPORTS: Governed = Governed {
    key: listing_reports::KEY,
    source: NAME,
    decode: reports,
};
pub const METRICS: Governed = Governed {
    key: "marketplace.seller-behavioral-metrics",
    source: NAME,
    decode: metrics,
};

pub const NO_PACE: &str = "Marketplace bulk listing price-update policy value must be an object.";
pub const NO_REPORTS: &str = "Listing Report Auto-Unlist Policy value must be an object.";
pub const NO_METRICS: &str =
    "Marketplace seller-behavioral-metrics policy value must be an object.";

fn object<'a>(value: &'a Value, refusal: &str) -> Result<&'a Map<String, Value>, Stop> {
    value.as_object().ok_or_else(|| Stop::refused(refusal))
}

fn whole(number: f64, words: &str, least: i64, most: i64) -> Result<i64, Stop> {
    if number.fract() != 0.0 {
        return Err(Stop::Refused(format!("{words} must be a whole number.")));
    }
    if !(least as f64..=most as f64).contains(&number) {
        return Err(Stop::Refused(format!(
            "{words} must be between {least} and {most}."
        )));
    }
    Ok(number as i64)
}

/// `decodeMarketplaceListingBulkPriceUpdatePolicyValue`
fn pace(value: &Value) -> Result<Value, Stop> {
    let value = object(value, NO_PACE)?;
    Ok(json!({
        "chunkSize": whole(number(value, "chunkSize")?, "Chunk size", 1, 500)?,
        "yieldIntervalMs": whole(
            number(value, "yieldIntervalMs")?,
            "Yield interval in milliseconds",
            0,
            60_000,
        )?,
    }))
}

/// `decodeMarketplaceListingReportAutoUnlistPolicyValue`, which takes a number only as a number.
pub fn reports(value: &Value) -> Result<Value, Stop> {
    let value = object(value, NO_REPORTS)?;
    if let Some(other) = beside(value, &["distinctReporterThreshold", "windowDays"]) {
        return Err(Stop::Refused(format!(
            "Listing Report Auto-Unlist Policy does not accept {other}."
        )));
    }
    let number = |name| value.get(name).and_then(Value::as_f64).unwrap_or(f64::NAN);
    Ok(json!({
        "distinctReporterThreshold": whole(
            number("distinctReporterThreshold"),
            "Distinct reporter threshold",
            2,
            100,
        )?,
        "windowDays": whole(number("windowDays"), "Window in days", 1, 90)?,
    }))
}

/// `decodeMarketplaceSellerBehavioralMetricsPolicyValue`
fn metrics(value: &Value) -> Result<Value, Stop> {
    let value = object(value, NO_METRICS)?;
    let whole = |name, words, least, most| whole(number(value, name)?, words, least, most);
    let days = whole("windowDays", "Window days", 7, 365)?;
    let orders = whole(
        "minDisplayOrderCount",
        "Minimum display order count",
        1,
        1000,
    )?;
    let hours = whole("dispatchWindowHours", "Dispatch window hours", 1, 720)?;
    let Some(Value::Bool(is_told)) = value.get("buyerFacingChipsEnabled") else {
        return Err(Stop::refused(
            "Buyer-facing chips enabled must be a boolean.",
        ));
    };
    Ok(json!({
        "windowDays": days,
        "minDisplayOrderCount": orders,
        "dispatchWindowHours": hours,
        "buyerFacingChipsEnabled": is_told,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_policy_documents::body::NO_TEXT;

    fn refused(decode: fn(&Value) -> Result<Value, Stop>, launch: &Value, cases: &[(Value, &str)]) {
        assert_eq!(decode(launch), Ok(launch.clone()));
        for (parts, words) in cases {
            let mut value = launch.clone();
            for (name, part) in parts.as_object().unwrap() {
                value[name] = part.clone();
            }
            assert_eq!(decode(&value), Err(Stop::refused(words)), "{parts}");
        }
    }

    #[test]
    fn a_pace_is_two_whole_numbers_within_their_range() {
        let launch = json!({ "chunkSize": 50, "yieldIntervalMs": 25 });
        let size = "Chunk size must be between 1 and 500.";
        let pause = "Yield interval in milliseconds must be between 0 and 60000.";
        refused(
            pace,
            &launch,
            &[
                (
                    json!({ "chunkSize": 1.5 }),
                    "Chunk size must be a whole number.",
                ),
                (
                    json!({ "chunkSize": "1e999" }),
                    "Chunk size must be a whole number.",
                ),
                (json!({ "chunkSize": null, "yieldIntervalMs": "x" }), size),
                (json!({ "chunkSize": 501 }), size),
                (json!({ "yieldIntervalMs": -1 }), pause),
                (json!({ "yieldIntervalMs": 1e21 }), pause),
                (json!({ "yieldIntervalMs": { "toString": 1 } }), NO_TEXT),
            ],
        );
        let odd = json!({ "yieldIntervalMs": null, "chunkSize": [" 0x10 "], "more": 1 });
        assert_eq!(
            pace(&odd),
            Ok(json!({ "chunkSize": 16, "yieldIntervalMs": 0 }))
        );
        for none in [json!(null), json!([]), json!("x")] {
            assert_eq!(pace(&none), Err(Stop::refused(NO_PACE)));
        }
    }

    #[test]
    fn what_takes_a_listing_off_sale_is_two_numbers_and_nothing_else() {
        let launch = json!({ "distinctReporterThreshold": 3, "windowDays": 7 });
        let least = "Distinct reporter threshold must be between 2 and 100.";
        refused(
            reports,
            &launch,
            &[
                (
                    json!({ "more": 1, "10": 1, "windowDays": 0 }),
                    "Listing Report Auto-Unlist Policy does not accept 10.",
                ),
                (
                    json!({ "": 1 }),
                    "Listing Report Auto-Unlist Policy does not accept .",
                ),
                (
                    json!({ "distinctReporterThreshold": 1, "windowDays": "7" }),
                    least,
                ),
                (
                    json!({ "windowDays": "7" }),
                    "Window in days must be a whole number.",
                ),
                (
                    json!({ "windowDays": 91 }),
                    "Window in days must be between 1 and 90.",
                ),
            ],
        );
        assert_eq!(reports(&json!([])), Err(Stop::refused(NO_REPORTS)));
    }

    #[test]
    fn a_seller_is_measured_by_three_whole_numbers_and_told_of_or_not() {
        let launch = json!({
            "windowDays": 90,
            "minDisplayOrderCount": 10,
            "dispatchWindowHours": 48,
            "buyerFacingChipsEnabled": false,
        });
        let told = "Buyer-facing chips enabled must be a boolean.";
        let orders = "Minimum display order count must be between 1 and 1000.";
        refused(
            metrics,
            &launch,
            &[
                (
                    json!({ "windowDays": 6 }),
                    "Window days must be between 7 and 365.",
                ),
                (
                    json!({ "minDisplayOrderCount": 0, "dispatchWindowHours": 0 }),
                    orders,
                ),
                (
                    json!({ "dispatchWindowHours": 721, "buyerFacingChipsEnabled": 1 }),
                    "Dispatch window hours must be between 1 and 720.",
                ),
                (json!({ "buyerFacingChipsEnabled": "true" }), told),
            ],
        );
        assert_eq!(metrics(&json!(7)), Err(Stop::refused(NO_METRICS)));
    }
}
