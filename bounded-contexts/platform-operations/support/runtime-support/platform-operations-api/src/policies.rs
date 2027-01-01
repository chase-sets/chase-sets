//! The two policies an operator sets here: `rate-limit-policy/api/rate-limit-policy-route.ts` and
//! `support-requests/api/deadline-policy-route.ts`.

use crate::{NAME, policy_values, remedy_policy};
use chase_sets_api_mounts::{Answer, coerce};
use chase_sets_event_store::Pool;
use chase_sets_platform_public_rate_limit_window as limits;
use chase_sets_platform_support_deadline_window as deadlines;
use chase_sets_policy_documents::{
    self as documents, Definition, Maker, Stop,
    body::{Fields, NO_TEXT},
    governed::{Governed, decoded},
    reads::{self, Policy as _, Wrong},
};
use serde_json::{Map, Number, Value, json};

pub const LIMITS_NOT_FOUND: &str = "Policy document not found.";
pub const DEADLINES_NOT_FOUND: &str = "Support deadline policy document not found.";

#[derive(Clone, Copy, Debug)]
pub enum Policy {
    Limits,
    Deadlines,
}

impl Policy {
    /// What is said where there is no such document.
    pub fn missing(self) -> &'static str {
        match self {
            Self::Limits => LIMITS_NOT_FOUND,
            Self::Deadlines => DEADLINES_NOT_FOUND,
        }
    }
}

impl reads::Policy for Policy {
    fn definition(self) -> Definition {
        let (key, schema) = match self {
            Self::Limits => (
                limits::POLICY_KEY,
                "{ incidentMultiplier: number 0.1-10, surfaces: { [surfaceKey]: { max?: integer 1-1000000, windowMs?: integer 1000-86400000, disabled?: boolean } } }",
            ),
            Self::Deadlines => (
                deadlines::POLICY_KEY,
                "{ [flowType]: { sellerResponseHours: integer 4-336 or null (structural), supportReviewHours: integer 4-336 } } for every support flow type",
            ),
        };
        Definition {
            context: NAME,
            key,
            schema,
            source: documents::SOURCE,
        }
    }

    fn launch(self) -> Value {
        match self {
            Self::Limits => limits::launch(),
            Self::Deadlines => hours(deadlines::launch()),
        }
    }

    fn decode(self, stored: Value) -> Result<Value, Wrong> {
        match self {
            Self::Limits => limits::decode(stored).map_err(|error| match error {
                limits::DecodeError::Coercion => Wrong::Unread,
                error => Wrong::Refused(error.to_string()),
            }),
            Self::Deadlines => match deadlines::decode(stored) {
                Ok(value) => Ok(hours(value)),
                Err(deadlines::DecodeError::Coercion) => Err(Wrong::Unread),
                Err(error) => Err(Wrong::Refused(error.to_string())),
            },
        }
    }
}

/// Every policy of Platform Operations whose values can be judged here, as an operator sets it at the policy
/// console.
pub static GOVERNED: &[Governed] = &[
    Governed {
        key: limits::POLICY_KEY,
        source: documents::SOURCE,
        decode: |value| decoded(Policy::Limits, value),
    },
    Governed {
        key: deadlines::POLICY_KEY,
        source: documents::SOURCE,
        decode: |value| decoded(Policy::Deadlines, value),
    },
    Governed {
        key: remedy_policy::KEY,
        source: documents::SOURCE,
        decode: remedy_policy::judged,
    },
    policy_values::ALERTS,
    policy_values::COHORT,
];

/// The hours of each kind of case. The public read of the policy tells beside them how long after
/// the delivery a case may be opened, which is no part of it.
fn hours(told: deadlines::PublicDeadlineValue) -> Value {
    let flows = told.into_iter().map(|(name, flow)| {
        let own = ["sellerResponseHours", "supportReviewHours"];
        let own = own.map(|key| (key.to_owned(), flow[key].clone()));
        (name, Value::Object(own.into_iter().collect()))
    });
    Value::Object(flows.collect())
}

/// `POST` of a policy without an id, and `PUT` of the document that has one.
pub async fn change(
    db: &Pool,
    policy: Policy,
    id: Option<&str>,
    body: &Value,
    maker: &Maker,
) -> Result<Answer, Stop> {
    let value = asked(policy, body)?;
    documents::set(db, policy.definition(), id, body, &value, maker).await
}

/// `policyValueFromBody` of each route, and whether it is such a policy. It is stored as it was asked for, and
/// read into its own form by whoever looks at it.
fn asked(policy: Policy, body: &Value) -> Result<Value, Stop> {
    let first = match policy {
        Policy::Limits => "surfaces",
        Policy::Deadlines => "flows",
    };
    let body = Fields::of(body, first)?;
    let given = body.get(first).cloned();
    let value = match policy {
        Policy::Limits => json!({
            "surfaces": surfaces(given.as_ref())?,
            "incidentMultiplier": match body.get("incidentMultiplier") {
                None | Some(Value::Null) => json!(1),
                Some(multiplier) => number(multiplier)?,
            },
        }),
        Policy::Deadlines => given.unwrap_or_default(),
    };
    if let Policy::Limits = policy
        && let Some(name) = no_number(&value)
    {
        return Err(Stop::no_number(name));
    }
    let refusal = match policy {
        Policy::Limits => limits::decode(value.clone())
            .err()
            .map(|error| error.to_string()),
        Policy::Deadlines => deadlines::decode(value.clone())
            .err()
            .map(|error| error.to_string()),
    };
    refusal.map_or(Ok(value), |refusal| Err(Stop::Refused(refusal)))
}

/// What each surface is given instead of its own rule. What is no object gives nothing.
fn surfaces(given: Option<&Value>) -> Result<Value, Stop> {
    let mut told = Map::new();
    for (name, rule) in given.and_then(Value::as_object).into_iter().flatten() {
        let mut kept = Map::new();
        let given = |field: &str| rule.get(field).filter(|value| !value.is_null());
        for field in ["max", "windowMs"] {
            if let Some(value) = given(field) {
                kept.insert(field.into(), number(value)?);
            }
        }
        if let Some(value) = given("disabled") {
            kept.insert("disabled".into(), is_true(value).into());
        }
        // JavaScript takes this one for something else than a name.
        if name != "__proto__" {
            told.insert(name.clone(), kept.into());
        }
    }
    Ok(told.into())
}

/// The first of these limits that is no number, in the order JavaScript walks them: the names that are a place
/// in a list come before the others.
fn no_number(limits: &Value) -> Option<&'static str> {
    if limits["incidentMultiplier"].is_null() {
        return Some("incidentMultiplier");
    }
    let place = |name: &str| {
        name.parse()
            .ok()
            .filter(|place: &u32| place.to_string() == name)
    };
    let surfaces = limits["surfaces"].as_object().into_iter().flatten();
    surfaces
        .filter_map(|(name, rule)| {
            let is_none = |field: &&str| rule.get(*field).is_some_and(Value::is_null);
            Some((place(name), ["max", "windowMs"].into_iter().find(is_none)?))
        })
        .min_by_key(|&(place, _)| place.unwrap_or(u32::MAX))
        .map(|(_, field)| field)
}

/// `Number(value)` as JSON keeps it, which is null for what is no number.
fn number(value: &Value) -> Result<Value, Stop> {
    let number = coerce::number(value).ok_or_else(|| Stop::refused(NO_TEXT))?;
    Ok(Number::from_f64(number).map_or(Value::Null, Value::Number))
}

/// `Boolean(value)`
fn is_true(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(number) => number.as_f64() != Some(0.0),
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stored(policy: Policy, body: &Value) -> Result<Value, String> {
        asked(policy, body).map_err(|stop| match stop {
            Stop::Refused(message) => message,
            other => panic!("{other:?}"),
        })
    }

    #[test]
    fn limits_are_stored_as_they_were_asked_for() {
        let body = json!({
            "incidentMultiplier": " 2 ",
            "surfaces": {
                " a ": { "max": "0x10", "windowMs": [2000], "disabled": 0, "more": 1 },
                "b": { "windowMs": null, "disabled": "no" },
                "c": null,
                "d": "text",
                "__proto__": { "max": "ten" },
            },
            "more": 1,
        });
        let told = stored(Policy::Limits, &body).unwrap();
        let wanted = json!({
            "surfaces": {
                " a ": { "max": 16.0, "windowMs": 2000.0, "disabled": false },
                "b": { "disabled": true },
                "c": {},
                "d": {},
            },
            "incidentMultiplier": 2.0,
        });
        assert_eq!(told, wanted);
        for (none, multiplier) in [
            (json!({}), json!(1)),
            (
                json!({ "surfaces": [1], "incidentMultiplier": null }),
                json!(1),
            ),
            (
                json!({ "surfaces": "a", "incidentMultiplier": "3" }),
                json!(3.0),
            ),
            (json!([]), json!(1)),
            (json!("text"), json!(1)),
        ] {
            let told = stored(Policy::Limits, &none);
            let wanted = json!({ "surfaces": {}, "incidentMultiplier": multiplier });
            assert_eq!(told, Ok(wanted), "{none}");
        }
    }

    #[test]
    fn what_is_no_such_policy_is_refused_before_it_is_stored() {
        let range = "Rate-limit incident multiplier must be between 0.1 and 10.";
        let max =
            "Rate-limit policy 'max' for surface 'a' must be a whole number between 1 and 1000000.";
        let empty = "Rate-limit policy surface keys must be non-empty.";
        let odd = json!({ "toString": 1 });
        let none = |name| format!("Policy value '{name}' must be a number.");
        let [multiplier, most, wide] = ["incidentMultiplier", "max", "windowMs"].map(none);
        let (multiplier, most, wide) = (&*multiplier, &*most, &*wide);
        for (body, message) in [
            (
                json!(null),
                "Cannot read properties of null (reading 'surfaces')",
            ),
            (json!({ "incidentMultiplier": 0 }), range),
            (json!({ "incidentMultiplier": [2, 3] }), multiplier),
            (
                json!({ "surfaces": { "a": { "max": "x" } }, "incidentMultiplier": "Infinity" }),
                multiplier,
            ),
            // One that has no text is refused before any of them, and any of them before a wrong one.
            (
                json!({ "surfaces": { "a": { "max": "x" }, "b": { "max": odd } } }),
                NO_TEXT,
            ),
            (
                json!({ "surfaces": { "a": { "max": 0 }, "b": { "windowMs": "x", "max": "x" } } }),
                most,
            ),
            (
                json!({ "surfaces": { "a": { "max": "x" }, "10": { "windowMs": "x" } } }),
                wide,
            ),
            (
                json!({ "surfaces": { "01": { "max": "x" }, "a": { "windowMs": "x" } } }),
                most,
            ),
            (json!({ "incidentMultiplier": odd }), NO_TEXT),
            (json!({ "surfaces": { "a": { "max": 0 } } }), max),
            (json!({ "surfaces": { " a": { "max": 1.5 } } }), max),
            (json!({ "surfaces": { "a": { "windowMs": odd } } }), NO_TEXT),
            (json!({ "surfaces": { " ": {} } }), empty),
        ] {
            let told = stored(Policy::Limits, &body).err().unwrap_or_default();
            assert_eq!(told, message, "{body}");
        }
        let object = "Support deadline policy value must be an object.";
        for (body, message) in [
            (
                json!(null),
                "Cannot read properties of null (reading 'flows')",
            ),
            (json!({}), object),
            (json!([]), object),
            (json!({ "flows": [] }), object),
            (
                json!({ "flows": {} }),
                "Support deadline policy value is missing an entry for 'product-not-received'.",
            ),
        ] {
            assert_eq!(
                stored(Policy::Deadlines, &body),
                Err(message.into()),
                "{body}"
            );
        }
    }

    #[test]
    fn deadlines_are_stored_whole() {
        let mut flows = Policy::Deadlines.launch();
        flows["product-damaged"]["supportReviewHours"] = json!("0x10");
        flows["more"] = json!({ "a": [1] });
        let told = stored(Policy::Deadlines, &json!({ "flows": flows }));
        assert_eq!(told, Ok(flows.clone()));
        flows["product-damaged"]["supportReviewHours"] = json!({ "toString": 1 });
        let told = stored(Policy::Deadlines, &json!({ "flows": flows }));
        assert_eq!(told, Err(NO_TEXT.into()));
    }

    #[test]
    fn a_document_that_is_no_such_policy_is_refused_and_one_nobody_can_look_at_fails() {
        for (policy, field, message) in [
            (
                Policy::Limits,
                "incidentMultiplier",
                "Rate-limit incident multiplier must be between 0.1 and 10.",
            ),
            (
                Policy::Deadlines,
                "product-not-received",
                "Support deadline policy value is missing an entry for 'product-not-received'.",
            ),
        ] {
            let mut stored = policy.launch();
            assert_eq!(policy.decode(stored.clone()), Ok(stored.clone()));
            stored[field] = json!("none");
            assert_eq!(policy.decode(stored), Err(Wrong::Refused(message.into())));
        }
        let mut stored = Policy::Limits.launch();
        stored["incidentMultiplier"] = json!({ "toString": 1 });
        assert_eq!(Policy::Limits.decode(stored), Err(Wrong::Unread));
        let mut stored = Policy::Deadlines.launch();
        stored["refund-status"]["supportReviewHours"] = json!({ "toString": 1 });
        assert_eq!(Policy::Deadlines.decode(stored), Err(Wrong::Unread));
    }

    #[test]
    fn a_deadline_is_told_without_how_long_a_case_may_be_opened() {
        let mut stored = Policy::Deadlines.launch();
        stored["product-damaged"]["postDeliveryOpenWindowDays"] = json!(30);
        stored["product-damaged"]["sellerResponseHours"] = json!("0x10");
        let read = Policy::Deadlines.decode(stored).unwrap();
        assert_eq!(
            read["product-damaged"],
            json!({ "sellerResponseHours": 16, "supportReviewHours": 24 })
        );
    }
}
