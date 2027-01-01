//! The two policies an operator sets here: `wallets/api/clearance-policy-route.ts` and
//! `payouts/api/payout-bounds-policy-route.ts`.

use crate::{NAME, rules::Rules};
use chase_sets_api_mounts::{Answer, coerce};
use chase_sets_event_store::Pool;
use chase_sets_policy_documents::{
    self as documents, Definition, Maker, Stop,
    body::{Fields, NO_TEXT},
    governed::{Governed, decoded},
    reads::{self, Policy as _, Wrong},
};
use chase_sets_settlement_clearance_window as clearance;
use chase_sets_settlement_payout_policy_windows::{DecodeError, Policy as Payouts};
use serde_json::{Value, json};

pub const NOT_FOUND: &str = "Policy document not found.";

/// The document of a third policy, which these routes may not even look at: `guardStagingProofPolicy`.
pub const PROOF: &str = "settlement-staging-proof-credit-7806-ac6";
pub const OF_PROOF: &str = "proof_policy_invalid";

#[derive(Clone, Copy, Debug)]
pub enum Policy {
    /// How long the money of a sale waits.
    Clearance,
    /// The least and the most that is paid out at once.
    Bounds,
}

/// What a clearance is told as, in the order of the TypeScript.
fn days(held: clearance::ClearancePolicy) -> Value {
    json!({
        "baseClearanceDays": held.base_clearance_days,
        "extendedClearanceDays": held.extended_clearance_days,
        "highValueThresholdAmount": held.high_value_threshold_amount,
    })
}

impl reads::Policy for Policy {
    fn definition(self) -> Definition {
        let (key, schema) = match self {
            Self::Clearance => (
                clearance::POLICY_KEY,
                "{ baseClearanceDays: integer 0-30, extendedClearanceDays: integer 0-30 (>= base), highValueThresholdAmount: decimal string >= 0 }",
            ),
            Self::Bounds => (
                Payouts::Bounds.key(),
                "{ currencyCode: 'usd', minimumAmount: decimal string >= 0, maximumAmount: decimal string >= minimumAmount }",
            ),
        };
        Definition {
            context: NAME,
            key,
            schema,
            source: NAME,
        }
    }

    fn launch(self) -> Value {
        match self {
            Self::Clearance => days(clearance::ClearancePolicy::launch()),
            Self::Bounds => Payouts::Bounds.launch(),
        }
    }

    fn decode(self, stored: Value) -> Result<Value, Wrong> {
        match self {
            Self::Clearance => clearance::decode(stored)
                .map(days)
                .map_err(|error| match error {
                    clearance::DecodeError::Coercion => Wrong::Unread,
                    error => Wrong::Refused(error.to_string()),
                }),
            Self::Bounds => Payouts::Bounds.decode(stored).map_err(|error| match error {
                DecodeError::Coercion => Wrong::Unread,
                error => Wrong::Refused(error.to_string()),
            }),
        }
    }
}

/// Every policy of Settlement whose values can be judged here, as an operator sets it at the policy console.
pub static GOVERNED: &[Governed] = &[
    Governed {
        key: clearance::POLICY_KEY,
        source: NAME,
        decode: |value| decoded(Policy::Clearance, value),
    },
    Governed {
        key: Payouts::Bounds.key(),
        source: NAME,
        decode: |value| decoded(Policy::Bounds, value),
    },
    Governed {
        key: Payouts::Fee.key(),
        source: NAME,
        decode: |value| {
            let fee = Payouts::Fee.decode(value.clone());
            fee.map_err(|error| Stop::Refused(error.to_string()))
        },
    },
    Governed {
        key: "settlement.wallet-adjustment-limits",
        source: NAME,
        decode: |value| decoded(Rules::Limits, value),
    },
    Governed {
        key: "settlement.wallet-adjustment-controls",
        source: NAME,
        decode: |value| decoded(Rules::Controls, value),
    },
    Governed {
        key: "settlement.account-linkage-flags",
        source: NAME,
        decode: linkage,
    },
];

/// `decodeAccountLinkageFlagPolicyValue`: from how many accounts on a shared payment method or address is flagged.
fn linkage(stored: &Value) -> Result<Value, Stop> {
    let Some(stored) = stored.as_object() else {
        return Err(Stop::refused(
            "Account-linkage flag policy value must be an object.",
        ));
    };
    let least = stored.get("minimumClusterSize");
    let least = least.map_or(Some(f64::NAN), coerce::number);
    let least = least.ok_or_else(|| Stop::refused(NO_TEXT))?;
    if least.fract() != 0.0 || !(2.0..=1000.0).contains(&least) {
        return Err(Stop::refused(
            "Account-linkage minimum cluster size must be between 2 and 1000.",
        ));
    }
    let is_on = |name| stored.get(name).and_then(Value::as_bool);
    let (Some(method), Some(address)) = (
        is_on("sharedInstrumentEnabled"),
        is_on("sharedAddressEnabled"),
    ) else {
        return Err(Stop::refused(
            "Account-linkage per-signal enablement values must be booleans.",
        ));
    };
    Ok(json!({
        "minimumClusterSize": least,
        "sharedInstrumentEnabled": method,
        "sharedAddressEnabled": address,
    }))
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
    if id == Some(PROOF) {
        return Err(Stop::refused(OF_PROOF));
    }
    check(policy, &value)?;
    documents::set(db, policy.definition(), id, body, &value, maker).await
}

/// `policyValueFromBody` of each route. A day that is no number is null here.
fn asked(policy: Policy, body: &Value) -> Result<Value, Stop> {
    let first = match policy {
        Policy::Clearance => "baseClearanceDays",
        Policy::Bounds => "minimumAmount",
    };
    let body = Fields::of(body, first)?;
    let is_given = |name: &str| body.get(name).is_some_and(|value| !value.is_null());
    let number = |name| {
        if is_given(name) {
            body.number(name)
        } else {
            Ok(0.0)
        }
    };
    let amount = |name| {
        if is_given(name) {
            body.text(name)
        } else {
            Ok("0.00".to_owned())
        }
    };
    Ok(match policy {
        Policy::Clearance => json!({
            "baseClearanceDays": number("baseClearanceDays")?,
            "extendedClearanceDays": number("extendedClearanceDays")?,
            "highValueThresholdAmount": amount("highValueThresholdAmount")?,
        }),
        Policy::Bounds => json!({
            "currencyCode": "usd",
            "minimumAmount": amount("minimumAmount")?,
            "maximumAmount": amount("maximumAmount")?,
        }),
    })
}

/// Whether a value is one of its policy. It is stored as it was asked for, and read into its own form by whoever
/// looks at it.
fn check(policy: Policy, value: &Value) -> Result<(), Stop> {
    let mut fields = value.as_object().into_iter().flatten();
    if let Some((name, _)) = fields.find(|(_, value)| value.is_null()) {
        return Err(Stop::no_number(name));
    }
    match policy.decode(value.clone()) {
        Ok(_) => Ok(()),
        Err(Wrong::Refused(message)) => Err(Stop::Refused(message)),
        Err(Wrong::Unread) => Err(Stop::refused(NO_TEXT)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stored(policy: Policy, body: &Value) -> Result<Value, String> {
        let told = asked(policy, body).and_then(|value| check(policy, &value).map(|()| value));
        told.map_err(|stop| match stop {
            Stop::Refused(message) => message,
            other => panic!("{other:?}"),
        })
    }

    #[test]
    fn a_value_is_stored_as_it_was_asked_for() {
        let odd = json!({
            "baseClearanceDays": "0x2",
            "extendedClearanceDays": [" 7 "],
            "highValueThresholdAmount": " 250.5 ",
            "more": 1,
        });
        let told = json!({
            "baseClearanceDays": 2.0,
            "extendedClearanceDays": 7.0,
            "highValueThresholdAmount": " 250.5 ",
        });
        assert_eq!(stored(Policy::Clearance, &odd), Ok(told));
        for nothing in [
            json!({}),
            json!([]),
            json!("text"),
            json!({ "baseClearanceDays": null }),
        ] {
            let told = json!({
                "baseClearanceDays": 0.0,
                "extendedClearanceDays": 0.0,
                "highValueThresholdAmount": "0.00",
            });
            assert_eq!(stored(Policy::Clearance, &nothing), Ok(told), "{nothing}");
        }
        let odd = json!({ "currencyCode": "eur", "minimumAmount": 5, "maximumAmount": [" 10.5"] });
        let told = json!({ "currencyCode": "usd", "minimumAmount": "5", "maximumAmount": " 10.5" });
        assert_eq!(stored(Policy::Bounds, &odd), Ok(told));
    }

    #[test]
    fn what_is_no_such_policy_is_refused_before_it_is_stored() {
        let odd = json!({ "toString": 1 });
        let days = |name| {
            format!("{name} clearance days must be a whole number of days between 0 and 30.")
        };
        let (base, extended) = (days("Base"), days("Extended"));
        let none = |name| format!("Policy value '{name}' must be a number.");
        let (no_base, no_extended) = (none("baseClearanceDays"), none("extendedClearanceDays"));
        for (body, message) in [
            (
                json!(null),
                "Cannot read properties of null (reading 'baseClearanceDays')",
            ),
            // One that has no text is refused before one that is no number, and that before a wrong one.
            (
                json!({ "baseClearanceDays": "x", "highValueThresholdAmount": odd }),
                NO_TEXT,
            ),
            (
                json!({ "baseClearanceDays": 31, "extendedClearanceDays": "x" }),
                &*no_extended,
            ),
            (
                json!({ "baseClearanceDays": "x", "extendedClearanceDays": "x" }),
                &*no_base,
            ),
            (json!({ "baseClearanceDays": 31 }), &*base),
            (json!({ "baseClearanceDays": 0.5 }), &*base),
            (json!({ "extendedClearanceDays": -1 }), &*extended),
            (
                json!({ "baseClearanceDays": 3, "extendedClearanceDays": 2 }),
                "Extended clearance days must be at least the base clearance days.",
            ),
            (
                json!({ "highValueThresholdAmount": "-1" }),
                "High-value threshold amount must be a valid decimal.",
            ),
        ] {
            assert_eq!(
                stored(Policy::Clearance, &body),
                Err(message.into()),
                "{body}"
            );
        }
        for (body, message) in [
            (
                json!(null),
                "Cannot read properties of null (reading 'minimumAmount')",
            ),
            (
                json!({}),
                "Payout maximum amount must be greater than zero.",
            ),
            (
                json!({ "minimumAmount": "x" }),
                "Payout minimum amount must be a valid decimal.",
            ),
            (json!({ "maximumAmount": odd }), NO_TEXT),
            (
                json!({ "minimumAmount": "2", "maximumAmount": "1.99" }),
                "Payout minimum amount must not exceed the payout maximum amount.",
            ),
        ] {
            assert_eq!(stored(Policy::Bounds, &body), Err(message.into()), "{body}");
        }
    }

    #[test]
    fn what_is_flagged_of_linked_accounts_is_read_as_in_javascript() {
        let value = |least: Value, method: Value, address: Value| {
            json!({
                "minimumClusterSize": least,
                "sharedInstrumentEnabled": method,
                "sharedAddressEnabled": address,
                "more": 1,
            })
        };
        let (yes, no) = (json!(true), json!(false));
        for (least, read) in [
            (json!(2), 2.0),
            (json!(" 0x10 "), 16.0),
            (json!(["1e3"]), 1000.0),
        ] {
            let told = linkage(&value(least, no.clone(), yes.clone()));
            let mut right = value(json!(read), no.clone(), yes.clone());
            right.as_object_mut().unwrap().remove("more");
            assert_eq!(told, Ok(right));
        }

        let size = "Account-linkage minimum cluster size must be between 2 and 1000.";
        let signal = "Account-linkage per-signal enablement values must be booleans.";
        let no_object = "Account-linkage flag policy value must be an object.";
        let none = || json!(null);
        for (odd, message) in [
            (none(), no_object),
            (json!([]), no_object),
            (json!("text"), no_object),
            (json!({}), size),
            (value(none(), yes.clone(), yes.clone()), size),
            (value(json!(1), none(), yes.clone()), size),
            (value(json!(1001), yes.clone(), yes.clone()), size),
            (value(json!(2.5), yes.clone(), yes.clone()), size),
            (value(json!("x"), yes.clone(), yes.clone()), size),
            (
                value(json!({ "toString": 1 }), none(), yes.clone()),
                NO_TEXT,
            ),
            (value(json!(2), none(), yes.clone()), signal),
            (value(json!(2), yes.clone(), json!("true")), signal),
        ] {
            assert_eq!(linkage(&odd), Err(Stop::refused(message)), "{odd}");
        }
    }

    #[test]
    fn a_document_that_is_no_such_policy_is_refused_and_one_nobody_can_look_at_fails() {
        for (policy, field, message) in [
            (
                Policy::Clearance,
                "highValueThresholdAmount",
                "High-value threshold amount must be a valid decimal.",
            ),
            (
                Policy::Bounds,
                "maximumAmount",
                "Payout maximum amount must be a valid decimal.",
            ),
        ] {
            let launch = policy.launch();
            assert_eq!(policy.decode(launch.clone()), Ok(launch.clone()));
            let with = |value| {
                let mut stored = launch.clone();
                stored[field] = value;
                policy.decode(stored)
            };
            assert_eq!(with(json!("none")), Err(Wrong::Refused(message.into())));
            assert_eq!(with(json!({ "toString": 1 })), Err(Wrong::Unread));
        }
    }
}
