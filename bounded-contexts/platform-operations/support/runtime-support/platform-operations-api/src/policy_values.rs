//! What an operator can set at the policy console of when an account is looked at for its risk and of which sellers
//! have to comply: `risk-alert-threshold-policy.ts` and `seller-compliance-cohort-policy.ts`.

use chase_sets_policy_documents::{
    SOURCE, Stop,
    governed::{Governed, beside, number},
};
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};

pub const ALERTS: Governed = Governed {
    key: "platform-operations.risk-alert-thresholds",
    source: SOURCE,
    decode: alerts,
};
pub const COHORT: Governed = Governed {
    key: "platform-operations.seller-compliance-cohort",
    source: SOURCE,
    decode: cohort,
};

pub const NO_ALERTS: &str = "Risk-alert threshold policy value must be an object.";
pub const NO_COHORT: &str = "Seller compliance cohort policy value must be an object.";
pub const NO_RULES: &str = "classificationRules must be a non-empty array or null.";
pub const NO_RULE: &str = "classificationRules entries must be objects.";
pub const PART_OF_RULE: &str = "classificationRules entries require source and value.";
pub const NO_CURRENCY: &str = "currencyCode must be three uppercase letters or null.";
pub const LOOKS_BACK_LESS: &str = "lookbackMonths must be at least windowMonths.";
pub const DISCLOSES_LESS: &str = "disclosureGrossCents must be at least qualifyingGrossCents.";
pub const NOT_WHOLE: &str = "activated policy requires every interpretive field to be configured.";

fn is_currency(code: &str) -> bool {
    code.len() == 3 && code.bytes().all(|byte| byte.is_ascii_uppercase())
}

/// What one threshold is called and may be. The currency has no range.
type Threshold = (&'static str, &'static str, Option<(i64, i64)>);
const DAYS: Option<(i64, i64)> = Some((1, 180));
const HOURS: Option<(i64, i64)> = Some((1, 168));
const COUNT: Option<(i64, i64)> = Some((1, 100_000));
const CENTS: Option<(i64, i64)> = Some((0, 100_000_000));
const THRESHOLDS: [Threshold; 13] = [
    (
        "chargebackLookbackDays",
        "Chargeback lookback window (days)",
        DAYS,
    ),
    ("chargebackMinCount", "Chargeback minimum count", COUNT),
    (
        "chargebackMinRateBps",
        "Chargeback minimum rate (bps)",
        Some((1, 10_000)),
    ),
    ("newSellerAgeDays", "New-seller account age (days)", DAYS),
    (
        "newSellerListingWindowHours",
        "New-seller listing window (hours)",
        HOURS,
    ),
    (
        "newSellerListingValue24hCents",
        "New-seller listing minimum value (cents)",
        CENTS,
    ),
    (
        "newSellerListingValueCurrencyCode",
        "New-seller listing minimum value currency",
        None,
    ),
    ("reviewWindowHours", "Review window (hours)", HOURS),
    ("review24hCount", "Review minimum count", COUNT),
    (
        "medianReviewerAgeDays",
        "Maximum median reviewer age (days)",
        DAYS,
    ),
    ("youngBuyerAgeDays", "Young-buyer account age (days)", DAYS),
    (
        "youngBuyerSpendWindowHours",
        "Young-buyer spend window (hours)",
        HOURS,
    ),
    (
        "youngBuyerSpend24hCents",
        "Young-buyer minimum spend (cents)",
        CENTS,
    ),
];

/// `decodeRiskAlertThresholdPolicyValue`
fn alerts(value: &Value) -> Result<Value, Stop> {
    let value = value.as_object().ok_or_else(|| Stop::refused(NO_ALERTS))?;
    // A name without a letter counts as none there.
    let other = beside(value, &THRESHOLDS.map(|(name, ..)| name));
    if let Some(other) = other.filter(|other| !other.is_empty()) {
        return Err(Stop::Refused(format!(
            "Risk-alert threshold policy contains unexpected field '{other}'."
        )));
    }
    let mut told = Map::new();
    for (name, words, range) in THRESHOLDS {
        let read = match range {
            None => {
                let code = value.get(name).and_then(Value::as_str);
                let code = code.map(|code| js::trim(code).to_uppercase());
                let code = code.filter(|code| is_currency(code)).ok_or_else(|| {
                    Stop::Refused(format!("{words} must be a three-letter ISO-4217 code."))
                })?;
                Value::from(code)
            }
            Some((least, most)) => {
                let number = number(value, name)?;
                if number.fract() != 0.0 || !(least as f64..=most as f64).contains(&number) {
                    return Err(Stop::Refused(format!(
                        "{words} must be a whole number between {least} and {most}."
                    )));
                }
                Value::from(number as i64)
            }
        };
        told.insert(name.into(), read);
    }
    Ok(told.into())
}

#[derive(Clone, Copy)]
enum Part {
    Text,
    Flag,
    Cents,
    /// From one up to this many.
    Whole(i64),
    OneOf(&'static str, &'static [&'static str]),
    Rules,
}

const TREATMENT: &str = "treatment";
/// Each part of the policy that may be left open, in the order they are read.
const PARTS: [(&str, Part); 14] = [
    ("currencyCode", Part::Text),
    ("qualifyingTransactionCount", Part::Whole(1_000_000)),
    ("qualifyingGrossCents", Part::Cents),
    ("disclosureGrossCents", Part::Cents),
    ("windowMonths", Part::Whole(24)),
    ("lookbackMonths", Part::Whole(60)),
    ("comparisonIsInclusive", Part::Flag),
    ("saleUnit", Part::OneOf("value", &["captured-order"])),
    (
        "qualifyingGrossBasis",
        Part::OneOf("value", &["item-gross", "item-gross-plus-shipping"]),
    ),
    (
        "refundTreatment",
        Part::OneOf(TREATMENT, &["exclude-refunded", "count-refunded"]),
    ),
    (
        "postCaptureCancellationTreatment",
        Part::OneOf(
            TREATMENT,
            &[
                "exclude-cancelled",
                "exclude-if-fully-refunded",
                "count-cancelled",
            ],
        ),
    ),
    (
        "mixedLineTreatment",
        Part::OneOf(TREATMENT, &["exclude-mixed", "count-mixed"]),
    ),
    (
        "unclassifiableTreatment",
        Part::OneOf(
            TREATMENT,
            &["exclude-unclassifiable", "count-unclassifiable"],
        ),
    ),
    ("classificationRules", Part::Rules),
];

/// The digits of `MONEY_AMOUNT_MAX_CENTS`, which is the largest number that has so many.
const MOST_DIGITS: usize = 12;
/// `Number.MAX_SAFE_INTEGER`
const SAFE: f64 = 9_007_199_254_740_991.0;

/// Cents as a text of digits, or as a number JavaScript counts to one by one.
fn cents(name: &str, given: &Value) -> Result<Value, Stop> {
    let digits = match given {
        Value::String(text) => Some(text.clone()),
        given => given
            .as_f64()
            .filter(|number| number.fract() == 0.0 && (0.0..=SAFE).contains(number))
            .map(|number| (number as i64).to_string()),
    };
    let digits = digits
        .filter(|text| !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit()))
        .ok_or_else(|| {
            Stop::Refused(format!(
                "{name} must be non-negative integer cents or null."
            ))
        })?;
    let digits = digits.trim_start_matches('0');
    if digits.len() > MOST_DIGITS {
        return Err(Stop::Refused(format!("{name} exceeds the money bound.")));
    }
    Ok(if digits.is_empty() { "0" } else { digits }.into())
}

fn rule(entry: &Value) -> Result<Value, Stop> {
    let entry = entry.as_object().ok_or_else(|| Stop::refused(NO_RULE))?;
    let text = |name| entry.get(name).and_then(Value::as_str);
    let known = [
        "productId",
        "catalogItemId",
        "selectedOptionId",
        "gradedCard",
    ];
    match (text("source"), text("value")) {
        (Some(source), Some(value)) if known.contains(&source) && !value.is_empty() => {
            Ok(json!({ "source": source, "value": value }))
        }
        _ => Err(Stop::refused(PART_OF_RULE)),
    }
}

impl Part {
    fn read(self, name: &str, given: &Value) -> Result<Value, Stop> {
        let (is_one, words) = match self {
            Self::Cents => return cents(name, given),
            Self::Rules => {
                let rules = given.as_array().filter(|rules| !rules.is_empty());
                let rules = rules.ok_or_else(|| Stop::refused(NO_RULES))?;
                return rules.iter().map(rule).collect();
            }
            Self::Whole(most) => {
                let number = given
                    .as_f64()
                    .filter(|number| number.fract() == 0.0 && (1.0..=most as f64).contains(number));
                return number.map(|number| (number as i64).into()).ok_or_else(|| {
                    Stop::Refused(format!(
                        "{name} must be an integer between 1 and {most} or null."
                    ))
                });
            }
            Self::Text => (
                given.as_str().is_some_and(|text| !text.is_empty()),
                "must be a non-empty string or null".to_owned(),
            ),
            Self::Flag => (given.is_boolean(), "must be a boolean or null".to_owned()),
            Self::OneOf(what, known) => (
                given.as_str().is_some_and(|text| known.contains(&text)),
                format!("contains an unsupported {what}"),
            ),
        };
        if is_one {
            return Ok(given.clone());
        }
        Err(Stop::Refused(format!("{name} {words}.")))
    }
}

/// `decodeSellerComplianceCohortPolicyValue`
fn cohort(value: &Value) -> Result<Value, Stop> {
    let value = value.as_object().ok_or_else(|| Stop::refused(NO_COHORT))?;
    let activated = value.get("activated").and_then(Value::as_bool);
    let activated = activated.ok_or_else(|| Stop::refused("activated must be a boolean."))?;
    let mut told = Map::from_iter([("activated".to_owned(), activated.into())]);
    for (name, part) in PARTS {
        let given = value.get(name).filter(|given| !given.is_null());
        let read = given.map_or(Ok(Value::Null), |given| part.read(name, given))?;
        told.insert(name.into(), read);
    }
    let told = Value::from(told);
    let less = |one: &str, other: &str| {
        let count = |name: &str| match &told[name] {
            Value::String(digits) => digits.parse().ok(),
            number => number.as_i64(),
        };
        matches!((count(one), count(other)), (Some(one), Some(other)) if one < other)
    };
    let refusal = if told["currencyCode"]
        .as_str()
        .is_some_and(|code| !is_currency(code))
    {
        NO_CURRENCY
    } else if less("lookbackMonths", "windowMonths") {
        LOOKS_BACK_LESS
    } else if less("disclosureGrossCents", "qualifyingGrossCents") {
        DISCLOSES_LESS
    } else if activated && PARTS.iter().any(|(name, _)| told[*name].is_null()) {
        NOT_WHOLE
    } else {
        return Ok(told);
    };
    Err(Stop::refused(refusal))
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_policy_documents::body::NO_TEXT;

    fn with(value: &Value, parts: &Value) -> Value {
        let mut value = value.clone();
        for (name, part) in parts.as_object().unwrap() {
            value[name] = part.clone();
        }
        value
    }

    #[test]
    fn a_threshold_is_refused_by_its_name_and_the_first_wrong_one_is_told() {
        let launch = json!({
            "chargebackLookbackDays": 30,
            "chargebackMinCount": 2,
            "chargebackMinRateBps": 200,
            "newSellerAgeDays": 30,
            "newSellerListingWindowHours": 24,
            "newSellerListingValue24hCents": 250_000,
            "newSellerListingValueCurrencyCode": "USD",
            "reviewWindowHours": 24,
            "review24hCount": 5,
            "medianReviewerAgeDays": 7,
            "youngBuyerAgeDays": 7,
            "youngBuyerSpendWindowHours": 24,
            "youngBuyerSpend24hCents": 200_000,
        });
        assert_eq!(alerts(&launch), Ok(launch.clone()));
        let odd = json!({
            "": 1,
            "newSellerListingValueCurrencyCode": " eur ",
            "reviewWindowHours": ["0x10"],
            "youngBuyerSpend24hCents": null,
        });
        let read = alerts(&with(&launch, &odd)).unwrap();
        assert_eq!(read[""], Value::Null);
        assert_eq!(read["newSellerListingValueCurrencyCode"], "EUR");
        assert_eq!(read["reviewWindowHours"], 16);
        assert_eq!(read["youngBuyerSpend24hCents"], 0);

        let unexpected = "Risk-alert threshold policy contains unexpected field '3'.";
        let currency =
            "New-seller listing minimum value currency must be a three-letter ISO-4217 code.";
        let days = "Chargeback lookback window (days) must be a whole number between 1 and 180.";
        let spend =
            "Young-buyer minimum spend (cents) must be a whole number between 0 and 100000000.";
        for (parts, words) in [
            (
                json!({ "": 1, "more": 1, "3": 1, "chargebackLookbackDays": 0 }),
                unexpected,
            ),
            (
                json!({ "chargebackLookbackDays": 0, "chargebackMinCount": 0 }),
                days,
            ),
            (json!({ "chargebackLookbackDays": 1.5 }), days),
            (
                json!({ "newSellerListingValueCurrencyCode": "US" }),
                currency,
            ),
            (
                json!({ "newSellerListingValueCurrencyCode": 1, "reviewWindowHours": 0 }),
                currency,
            ),
            (json!({ "youngBuyerSpend24hCents": -1 }), spend),
            (
                json!({ "youngBuyerSpend24hCents": { "toString": 1 } }),
                NO_TEXT,
            ),
        ] {
            assert_eq!(
                alerts(&with(&launch, &parts)),
                Err(Stop::refused(words)),
                "{parts}"
            );
        }
        assert_eq!(alerts(&json!([])), Err(Stop::refused(NO_ALERTS)));
    }

    #[test]
    fn a_cohort_may_be_open_until_it_is_activated() {
        let open = json!({ "activated": false });
        let read = cohort(&with(&open, &json!({ "more": 1 }))).unwrap();
        assert_eq!(read.as_object().unwrap().len(), 15);
        assert_eq!(cohort(&read), Ok(read.clone()));
        let whole = json!({
            "activated": true,
            "currencyCode": "USD",
            "qualifyingTransactionCount": 200,
            "qualifyingGrossCents": "500000",
            "disclosureGrossCents": "2000000",
            "windowMonths": 12,
            "lookbackMonths": 24,
            "comparisonIsInclusive": true,
            "saleUnit": "captured-order",
            "qualifyingGrossBasis": "item-gross",
            "refundTreatment": "exclude-refunded",
            "postCaptureCancellationTreatment": "exclude-if-fully-refunded",
            "mixedLineTreatment": "count-mixed",
            "unclassifiableTreatment": "count-unclassifiable",
            "classificationRules": [{ "source": "productId", "value": "one" }],
        });
        assert_eq!(cohort(&whole), Ok(whole.clone()));
        let odd = json!({
            "qualifyingGrossCents": 0,
            "disclosureGrossCents": "000999999999999",
            "classificationRules": [{ "value": " ", "more": 1, "source": "gradedCard" }],
        });
        let read = cohort(&with(&whole, &odd)).unwrap();
        assert_eq!(read["qualifyingGrossCents"], "0");
        assert_eq!(read["disclosureGrossCents"], "999999999999");
        assert_eq!(
            read["classificationRules"],
            json!([{ "source": "gradedCard", "value": " " }])
        );

        let cents = "qualifyingGrossCents must be non-negative integer cents or null.";
        let months = "windowMonths must be an integer between 1 and 24 or null.";
        for (parts, words) in [
            (json!({ "activated": null }), "activated must be a boolean."),
            (
                json!({ "currencyCode": "" }),
                "currencyCode must be a non-empty string or null.",
            ),
            // What one part is comes before how the parts stand to each other.
            (
                json!({ "currencyCode": "usd", "windowMonths": "12" }),
                months,
            ),
            (
                json!({ "currencyCode": "usd", "lookbackMonths": 1 }),
                NO_CURRENCY,
            ),
            (json!({ "windowMonths": 25 }), months),
            (json!({ "qualifyingGrossCents": -1 }), cents),
            (json!({ "qualifyingGrossCents": 1e21 }), cents),
            (json!({ "qualifyingGrossCents": " 7" }), cents),
            (
                json!({ "qualifyingGrossCents": 1_000_000_000_000_i64 }),
                "qualifyingGrossCents exceeds the money bound.",
            ),
            (
                json!({ "comparisonIsInclusive": 1 }),
                "comparisonIsInclusive must be a boolean or null.",
            ),
            (
                json!({ "saleUnit": "order" }),
                "saleUnit contains an unsupported value.",
            ),
            (
                json!({ "refundTreatment": ["count-refunded"] }),
                "refundTreatment contains an unsupported treatment.",
            ),
            (json!({ "classificationRules": [] }), NO_RULES),
            (
                json!({ "classificationRules": [{ "source": "gradedCard" }, 1] }),
                PART_OF_RULE,
            ),
            (json!({ "classificationRules": [[], {}] }), NO_RULE),
            (
                json!({ "lookbackMonths": 11, "disclosureGrossCents": 1 }),
                LOOKS_BACK_LESS,
            ),
            (
                json!({ "disclosureGrossCents": 1, "saleUnit": null }),
                DISCLOSES_LESS,
            ),
            (json!({ "saleUnit": null }), NOT_WHOLE),
        ] {
            assert_eq!(
                cohort(&with(&whole, &parts)),
                Err(Stop::refused(words)),
                "{parts}"
            );
        }
        assert_eq!(cohort(&Value::Null), Err(Stop::refused(NO_COHORT)));
    }
}
