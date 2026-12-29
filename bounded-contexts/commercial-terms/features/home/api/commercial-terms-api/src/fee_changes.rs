//! The changes to the two fees that are one policy for everyone: the writes of
//! `checkout-processing-fee` and `authenticity-fee`.

use crate::{
    body::{self, Fields, Window},
    changes::{Change, Document, Maker, Stop, history, missing, overlap},
};
use chase_sets_api_mounts::Answer;
use chase_sets_commercial_terms_public_fee_windows::{DecodeError, Policy};
use chase_sets_event_store::{Pool, create_id};
use http::StatusCode;
use serde_json::{Map, Number, Value, json};

/// The streams of these documents are named after what they are, and not after the context.
const SOURCE: &str = "platform-policy";
const ANY: &str = "any";
pub const NOT_ANY: &str = "Authenticity fee band category must be \"any\".";

const fn schema(policy: Policy) -> &'static str {
    match policy {
        Policy::Checkout => {
            "{ enabledJurisdictions: string[], base: { percentageBps, fixedAmount }, methodAdjustments: [{ paymentMethodCategory, percentageBpsDelta, fixedAmountDelta }] }"
        }
        Policy::Authenticity => {
            "{ optInThresholdAmount: string, bands: [{ minOrderValueAmount, category: \"any\", flatAmount, percentageBps, capAmount }] }"
        }
        Policy::Marketplace => "",
    }
}

/// An object with these numbers and texts. One that is no number is left out, which its policy
/// refuses as it does `NaN`.
fn object(fields: impl IntoIterator<Item = (&'static str, Part)>) -> Value {
    let fields = fields.into_iter().filter_map(|(name, part)| {
        let value = match part {
            Part::Text(text) => text.into(),
            Part::Number(number) => Number::from_f64(number)?.into(),
        };
        Some((name.to_owned(), value))
    });
    fields.collect::<Map<_, _>>().into()
}

enum Part {
    Text(String),
    Number(f64),
}

/// `policyValueFromBody` of each route.
fn value(policy: Policy, body: Fields<'_>) -> Result<Value, Stop> {
    let given = if policy == Policy::Checkout {
        let none = Value::Object(Map::new());
        let base = body.get("base").filter(|base| !base.is_null());
        let base = Fields::of(base.unwrap_or(&none), "percentageBps")?;
        let codes = body
            .get("enabledJurisdictions")
            .filter(|codes| codes.is_array());
        json!({
            "enabledJurisdictions": codes,
            "base": object([
                ("percentageBps", Part::Number(base.number("percentageBps")?)),
                ("fixedAmount", Part::Text(base.text("fixedAmount")?)),
            ]),
            "methodAdjustments": body.each("methodAdjustments", |one| {
                let one = Fields::of(one, "paymentMethodCategory")?;
                Ok(object([
                    ("paymentMethodCategory", Part::Text(one.text("paymentMethodCategory")?)),
                    ("percentageBpsDelta", Part::Number(one.number("percentageBpsDelta")?)),
                    ("fixedAmountDelta", Part::Text(one.text("fixedAmountDelta")?)),
                ]))
            })?,
        })
    } else {
        json!({
            "optInThresholdAmount": body.text("optInThresholdAmount")?,
            "bands": body.each("bands", |one| {
                let one = Fields::of(one, "minOrderValueAmount")?;
                let least = one.text("minOrderValueAmount")?;
                // A stored band of a category that is no more is still read. None is stored anew.
                if one.get("category").and_then(Value::as_str) != Some(ANY) {
                    return Err(Stop::refused(NOT_ANY));
                }
                Ok(object([
                    ("minOrderValueAmount", Part::Text(least)),
                    ("category", Part::Text(ANY.into())),
                    ("flatAmount", Part::Text(one.text("flatAmount")?)),
                    ("percentageBps", Part::Number(one.number("percentageBps")?)),
                    ("capAmount", Part::Text(one.text("capAmount")?)),
                ]))
            })?,
        })
    };
    policy.decode(given).map_err(|error| match error {
        DecodeError::Domain(message) => Stop::Refused(message.into_owned()),
        error => Stop::Refused(error.to_string()),
    })
}

/// `POST` of a fee without an id, and `PUT` of the document that has one.
pub async fn change(
    db: &Pool,
    policy: Policy,
    id: Option<&str>,
    body: &Value,
    maker: &Maker,
) -> Result<Answer, Stop> {
    let body = Fields::of(body, "effectiveFrom")?;
    let window = Window::read(body)?;
    let value = value(policy, body)?;
    let is_active = body::is_active(&body.text("status")?)?;
    if is_active && let Some(other) = overlap(db, policy.key(), &window, id).await? {
        return Err(Stop::Refused(format!(
            "Active policy document {other} already covers policy '{}' for that effective window.",
            policy.key()
        )));
    }
    let made = id.map_or_else(|| create_id("pol"), str::to_owned);
    let stream = format!("platform-policy.document-{made}");
    let (document, version) = match id {
        None => (Document::new(made.clone(), policy.key(), schema(policy)), 0),
        Some(_) => {
            let history = history(db, &stream).await?;
            let document = Document::stored(&history)?;
            of_policy(&document, policy)?;
            (document, history.len())
        }
    };
    let change = Change {
        is_active,
        window: &window,
        value: &value,
    };
    let event = maker.document(&document, &change);
    maker
        .append(db, SOURCE, &[(&stream, version, event)])
        .await?;
    let status = if id.is_some() {
        StatusCode::OK
    } else {
        StatusCode::CREATED
    };
    Ok(Answer::new(
        status,
        json!({ "id": made, "version": version + 1 }),
    ))
}

/// A document is one of the fee whose route it is changed by, or there is none.
fn of_policy(document: &Document, policy: Policy) -> Result<(), Stop> {
    (document.policy == policy.key())
        .then_some(())
        .ok_or_else(missing)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn told(policy: Policy, body: &Value) -> Result<Value, String> {
        let read = Fields::of(body, "").and_then(|body| value(policy, body));
        read.map_err(|stop| match stop {
            Stop::Refused(message) => message,
            other => panic!("{other:?}"),
        })
    }

    #[test]
    fn a_checkout_fee_is_stored_as_it_is_read() {
        let mut body = json!({
            "enabledJurisdictions": [" us"],
            "base": { "percentageBps": "290", "fixedAmount": 0.3 },
            "methodAdjustments": [{ "paymentMethodCategory": "card", "percentageBpsDelta": "-10", "fixedAmountDelta": "-0.1" }],
            "more": 1,
        });
        assert_eq!(
            told(Policy::Checkout, &body),
            Ok(json!({
                "enabledJurisdictions": ["US"],
                "base": { "percentageBps": 290, "fixedAmount": "0.30" },
                "methodAdjustments": [{ "paymentMethodCategory": "card", "percentageBpsDelta": -10, "fixedAmountDelta": "-0.10" }],
            }))
        );
        body["methodAdjustments"][0]["percentageBpsDelta"] = "x".into();
        let whole = "Method adjustment percentage delta must be a whole number of basis points.";
        assert_eq!(told(Policy::Checkout, &body), Err(whole.into()));
        body["methodAdjustments"][0] = Value::Null;
        let nothing = "Cannot read properties of null (reading 'paymentMethodCategory')";
        assert_eq!(told(Policy::Checkout, &body), Err(nothing.into()));
        body["methodAdjustments"] = Value::Null;
        let list = "Checkout processing-fee policy method adjustments must be a list.";
        assert_eq!(told(Policy::Checkout, &body), Err(list.into()));
        let share =
            "Checkout processing-fee base percentage must be a whole number of basis points.";
        for base in [Value::Null, json!("290"), json!([])] {
            body["base"] = base;
            assert_eq!(told(Policy::Checkout, &body), Err(share.into()));
        }
    }

    #[test]
    fn an_authenticity_fee_has_no_band_of_an_old_category() {
        let band = |category: Value| {
            json!({ "optInThresholdAmount": 100, "bands": [
                { "minOrderValueAmount": 0, "category": category, "flatAmount": "8", "percentageBps": 200, "capAmount": 50 }
            ] })
        };
        let stored = told(Policy::Authenticity, &band(json!("any"))).unwrap();
        assert_eq!(stored, Policy::Authenticity.launch());
        for old in [json!("raw"), json!("graded"), json!(["any"]), Value::Null] {
            assert_eq!(told(Policy::Authenticity, &band(old)), Err(NOT_ANY.into()));
        }
        let nothing = "Cannot read properties of null (reading 'minOrderValueAmount')";
        let body = json!({ "optInThresholdAmount": "x", "bands": [null] });
        assert_eq!(told(Policy::Authenticity, &body), Err(nothing.into()));
        let threshold = "Authenticity fee opt-in threshold must be a valid decimal.";
        assert_eq!(
            told(Policy::Authenticity, &json!({})),
            Err(threshold.into())
        );
    }

    #[test]
    fn a_document_is_changed_by_the_route_of_its_own_fee() {
        let checkout = Document::new("pol_1".into(), Policy::Checkout.key(), "");
        assert_eq!(of_policy(&checkout, Policy::Checkout), Ok(()));
        assert_eq!(of_policy(&checkout, Policy::Authenticity), Err(missing()));
    }
}
