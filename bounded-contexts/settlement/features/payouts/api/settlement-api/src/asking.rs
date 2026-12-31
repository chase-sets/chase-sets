//! What an operator asks for with a change to wallet adjustments: the bodies and the key of
//! `wallet-adjustment-route.ts`, read as JavaScript reads them and refused field by field.

use crate::{
    Stop, adjustment, conflict,
    page::{id, invalid},
};
use chase_sets_api_mounts::{Answer, Body, coerce, money};
use chase_sets_projection_runner::js;
use chase_sets_settlement_fulfillment_source_runner::wallet::signed_cents;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

/// `MAX_ADJUSTMENT_AMOUNT`
const MOST_CENTS: i64 = 100_000_000;
const LONGEST_EXPLANATION: usize = 500;
const MOST_REFERENCES: usize = 20;
const LONGEST_REFERENCE: usize = 200;
const LONGEST_KEY: usize = 200;

/// The JSON of a request. One that is not JSON asks for nothing.
pub async fn body(body: Body) -> Result<Value, Answer> {
    Ok(coerce::parse(&body.read().await?).unwrap_or_else(|| json!({})))
}

/// `first` is the field that is looked at first, which null does not have.
fn has_fields(body: &Value, first: &str) -> Result<(), Stop> {
    if body.is_null() {
        let told = format!("Cannot read properties of null (reading '{first}')");
        return Err(conflict(&told));
    }
    Ok(())
}

fn given<'a>(body: &'a Value, name: &str) -> Option<&'a Value> {
    body.get(name).filter(|value| !value.is_null())
}

/// An id that is no text is like an empty one.
fn typed<'a>(body: &'a Value, name: &str, prefix: &str, field: &str) -> Result<&'a str, Answer> {
    let text = body.get(name).and_then(Value::as_str).unwrap_or_default();
    id(text, prefix, field)
}

/// The length JavaScript counts.
fn length(text: &str) -> usize {
    text.encode_utf16().count()
}

/// The hexadecimal digits a text is known by.
pub fn digest(text: &str) -> String {
    let digest = Sha256::digest(text);
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// `refuseNamedApprovers`: who approves is who is signed in, so nobody else is named.
fn names_nobody(body: &Value) -> Result<(), Stop> {
    let names = ["approvedByUserId", "elevationApprovedByUserId"];
    has_fields(body, names[0])?;
    match names.into_iter().find(|name| given(body, name).is_some()) {
        None => Ok(()),
        Some(name) => Err(invalid(name, "approver_not_accepted", NAMED).into()),
    }
}

const NAMED: &str = "A request can't name an approver. Each approver signs in and approves the adjustment themselves.";

/// The money that is to be moved, whose it is and why.
#[derive(Debug, PartialEq)]
pub struct Money<'a> {
    pub account: &'a str,
    pub is_credit: bool,
    pub cents: i64,
    pub reason: &'static str,
}

impl<'a> Money<'a> {
    pub fn read(body: &'a Value) -> Result<Self, Stop> {
        has_fields(body, "targetAccountId")?;
        let account = typed(body, "targetAccountId", "acc", "accountId")?;
        let is_credit = is_credit(body.get("direction"))?;
        let cents = cents(body.get("amount"))?;
        currency(body.get("currencyCode"))?;
        Ok(Self {
            account,
            is_credit,
            cents,
            reason: reason(body.get("reasonCode"))?,
        })
    }
}

/// `parseDirection`
fn is_credit(value: Option<&Value>) -> Result<bool, Answer> {
    match value.and_then(Value::as_str) {
        Some("credit") => Ok(true),
        Some("debit") => Ok(false),
        _ => Err(invalid(
            "direction",
            "invalid_direction",
            "Direction must be either 'credit' or 'debit'.",
        )),
    }
}

/// `parseAmount`, in cents.
fn cents(value: Option<&Value>) -> Result<i64, Answer> {
    let cents = coerce::text(value).and_then(|text| signed_cents(&text));
    let Some(cents) = cents.filter(|cents| *cents > 0) else {
        return Err(invalid(
            "amount",
            "invalid_amount",
            "Amount must be a positive money value.",
        ));
    };
    if cents > MOST_CENTS {
        return Err(invalid(
            "amount",
            "amount_out_of_bounds",
            "Amount exceeds the maximum permitted adjustment.",
        ));
    }
    Ok(cents)
}

/// `parseCurrency`: there is one, which nobody has to name.
fn currency(value: Option<&Value>) -> Result<(), Answer> {
    let named = js::trim(value.and_then(Value::as_str).unwrap_or_default());
    if named.is_empty() || named.to_lowercase() == "usd" {
        return Ok(());
    }
    Err(invalid(
        "currencyCode",
        "unsupported_currency",
        "Currency is not supported.",
    ))
}

/// `parseReasonCode`
fn reason(value: Option<&Value>) -> Result<&'static str, Answer> {
    let refused = |message| invalid("reasonCode", "invalid_reason_code", message);
    let Some(given) = value.and_then(Value::as_str) else {
        return Err(refused("A wallet-adjustment reason code is required."));
    };
    let reason = adjustment::REASONS
        .into_iter()
        .find(|reason| *reason == js::trim(given));
    reason.ok_or_else(|| refused("Reason code is not in the supported taxonomy."))
}

/// `parseExplanation`
fn explanation(value: Option<&Value>) -> Result<Option<&str>, Answer> {
    let refused = |code, message| invalid("explanation", code, message);
    let text = match value {
        None => return Ok(None),
        Some(Value::String(text)) => js::trim(text),
        Some(_) => {
            return Err(refused("invalid_explanation", "Explanation must be text."));
        }
    };
    if length(text) > LONGEST_EXPLANATION {
        return Err(refused(
            "explanation_too_long",
            "Explanation exceeds the maximum length.",
        ));
    }
    Ok(Some(text).filter(|text| !text.is_empty()))
}

/// `parseEvidenceReferences`
fn evidence(value: Option<&Value>) -> Result<Vec<String>, Answer> {
    let refused = |code, message| invalid("evidenceReferences", code, message);
    let references = match value {
        None => return Ok(Vec::new()),
        Some(Value::Array(references)) => references,
        Some(_) => {
            return Err(refused(
                "invalid_evidence_references",
                "Evidence references must be a list.",
            ));
        }
    };
    if references.len() > MOST_REFERENCES {
        return Err(refused(
            "too_many_evidence_references",
            "Too many evidence references were provided.",
        ));
    }
    let mut read = Vec::new();
    for reference in references {
        let Some(reference) = reference.as_str().map(js::trim) else {
            return Err(refused(
                "invalid_evidence_references",
                "Each evidence reference must be text.",
            ));
        };
        if length(reference) > LONGEST_REFERENCE {
            return Err(refused(
                "evidence_reference_too_long",
                "An evidence reference exceeds the maximum length.",
            ));
        }
        if !reference.is_empty() {
            read.push(reference.to_owned());
        }
    }
    Ok(read)
}

/// The revision of the balance that was previewed.
fn revision(value: Option<&Value>) -> Result<Option<&str>, Answer> {
    let field = "expectedBalanceRevision";
    match value {
        None => Ok(None),
        Some(Value::String(text)) => Ok(Some(js::trim(text)).filter(|text| !text.is_empty())),
        Some(_) => Err(invalid(field, "invalid_value", "Field must be text.")),
    }
}

/// `readIdempotencyHeader`
fn header(value: Option<&str>) -> Result<Option<&str>, Answer> {
    let key = value.map(js::trim).filter(|key| !key.is_empty());
    if key.is_some_and(|key| length(key) > LONGEST_KEY) {
        return Err(invalid(
            "Idempotency-Key",
            "idempotency_key_too_long",
            "Idempotency-Key header exceeds the maximum length.",
        ));
    }
    Ok(key)
}

/// `POST /wallet-adjustments`
#[derive(Debug, PartialEq)]
pub struct Asked<'a> {
    pub money: Money<'a>,
    pub explanation: Option<&'a str>,
    pub evidence: Vec<String>,
    pub revision: Option<&'a str>,
    /// What tells this request from every other: who asks for what, and the key they sent.
    pub key: String,
}

impl<'a> Asked<'a> {
    pub fn read(body: &'a Value, key: Option<&str>, by: &str) -> Result<Self, Stop> {
        names_nobody(body)?;
        let money = Money::read(body)?;
        let explanation = explanation(given(body, "explanation"))?;
        let evidence = evidence(given(body, "evidenceReferences"))?;
        let revision = revision(given(body, "expectedBalanceRevision"))?;
        let header = header(key)?;
        // `requestIdempotencyKey`
        let canonical = json!({
            "targetAccountId": money.account,
            "direction": adjustment::direction(money.is_credit),
            "amount": money::amount(money.cents),
            "currencyCode": "usd",
            "reasonCode": money.reason,
            "explanation": explanation,
            "evidenceReferences": evidence,
        });
        let digest = digest(&js::stringify(&canonical));
        let mut key = format!("{by}:request:{}", &digest[..32]);
        if let Some(header) = header {
            key = format!("{key}:{header}");
        }
        Ok(Self {
            money,
            explanation,
            evidence,
            revision,
            key,
        })
    }
}

/// The body of `/approve`, which has nothing to say.
pub fn approval(body: &Value) -> Result<(), Stop> {
    names_nobody(body)
}

/// Why it is rejected: the body of `/reject`.
pub fn rejection(body: &Value) -> Result<Option<&str>, Stop> {
    has_fields(body, "rejectionReason")?;
    Ok(explanation(given(body, "rejectionReason"))?)
}

/// Why it is reversed: the body of `/reverse`.
pub fn reversal(body: &Value) -> Result<Option<&str>, Stop> {
    names_nobody(body)?;
    Ok(explanation(given(body, "explanation"))?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use http::StatusCode;

    fn code<T>(told: Result<T, Stop>) -> String {
        let Err(Stop::Refused(refused)) = told else {
            panic!("it was not refused");
        };
        let error = &refused.body["error"];
        if refused.status == StatusCode::CONFLICT {
            return error["message"].as_str().unwrap().to_owned();
        }
        assert_eq!(refused.status, StatusCode::BAD_REQUEST);
        let detail = &error["details"][0];
        let text = |name: &str| detail[name].as_str().unwrap();
        format!("{} {}", text("field"), text("code"))
    }

    fn with(change: Value) -> Value {
        let mut body = json!({
            "targetAccountId": " acc_1 ",
            "direction": "credit",
            "amount": "5",
            "reasonCode": "fee-correction",
        });
        for (name, value) in change.as_object().unwrap() {
            body[name] = value.clone();
        }
        body
    }

    #[test]
    fn every_part_of_a_request_is_looked_at_in_order() {
        let long = "x".repeat(501);
        let whole = json!({
            "targetAccountId": 5,
            "direction": "Credit",
            "amount": "0",
            "currencyCode": "eur",
            "reasonCode": "fee",
            "explanation": long,
            "evidenceReferences": "one",
            "expectedBalanceRevision": 5,
        });
        let mut body = whole;
        let key = "k".repeat(201);
        for (told, field, right) in [
            (
                "accountId invalid_id_prefix",
                "targetAccountId",
                json!("acc_1"),
            ),
            ("direction invalid_direction", "direction", json!("debit")),
            ("amount invalid_amount", "amount", json!(5)),
            (
                "currencyCode unsupported_currency",
                "currencyCode",
                json!(" USD "),
            ),
            (
                "reasonCode invalid_reason_code",
                "reasonCode",
                json!(" fee-correction "),
            ),
            ("explanation explanation_too_long", "explanation", json!("")),
            (
                "evidenceReferences invalid_evidence_references",
                "evidenceReferences",
                json!(null),
            ),
            (
                "expectedBalanceRevision invalid_value",
                "expectedBalanceRevision",
                json!(" "),
            ),
        ] {
            assert_eq!(code(Asked::read(&body, Some(&key), "usr_1")), told);
            body[field] = right;
        }
        assert_eq!(
            code(Asked::read(&body, Some(&key), "usr_1")),
            "Idempotency-Key idempotency_key_too_long"
        );
        let asked = Asked::read(&body, Some(" \u{a0}"), "usr_1").unwrap();
        assert_eq!(
            asked.money,
            Money {
                account: "acc_1",
                is_credit: false,
                cents: 500,
                reason: "fee-correction",
            }
        );
        assert_eq!((asked.explanation, asked.revision), (None, None));
        assert_eq!(asked.evidence, [] as [String; 0]);
    }

    #[test]
    fn null_has_no_fields_and_no_other_body_has_any() {
        let told = |first| format!("Cannot read properties of null (reading '{first}')");
        let null = Value::Null;
        assert_eq!(code(Money::read(&null)), told("targetAccountId"));
        assert_eq!(code(rejection(&null)), told("rejectionReason"));
        assert_eq!(code(approval(&null)), told("approvedByUserId"));
        assert_eq!(code(reversal(&null)), told("approvedByUserId"));
        assert_eq!(
            code(Asked::read(&null, None, "usr_1")),
            told("approvedByUserId")
        );
        for nothing in [json!([]), json!("x"), json!({})] {
            assert_eq!(code(Money::read(&nothing)), "accountId invalid_id_prefix");
            assert!(approval(&nothing).is_ok());
            assert!(matches!(rejection(&nothing), Ok(None)));
            assert!(matches!(reversal(&nothing), Ok(None)));
        }
    }

    #[test]
    fn an_amount_is_money_that_can_be_adjusted() {
        for (given, told) in [
            (json!(" 12.3 "), 1_230),
            (json!(0.01), 1),
            (json!(["7"]), 700),
            (json!("1000000"), MOST_CENTS),
        ] {
            assert_eq!(cents(Some(&given)), Ok(told));
        }
        for (given, told) in [
            (json!(null), "invalid_amount"),
            (json!("-1"), "invalid_amount"),
            (json!("1e3"), "invalid_amount"),
            (json!(0.001), "invalid_amount"),
            (json!({ "toString": 1 }), "invalid_amount"),
            (json!("10000000000"), "invalid_amount"),
            (json!("1000000.01"), "amount_out_of_bounds"),
        ] {
            let refused = cents(Some(&given)).unwrap_err();
            assert_eq!(refused.body["error"]["details"][0]["code"], told);
        }
    }

    #[test]
    fn evidence_is_a_short_list_of_short_texts() {
        let read = |value: Value| evidence(Some(&value));
        assert_eq!(read(json!([" a ", " ", "b"])).unwrap(), ["a", "b"]);
        let long = "x".repeat(201);
        for (given, told) in [
            (json!(vec!["a"; 21]), "too_many_evidence_references"),
            (json!(["a", null]), "invalid_evidence_references"),
            (json!([long]), "evidence_reference_too_long"),
        ] {
            let refused = read(given).unwrap_err();
            assert_eq!(refused.body["error"]["details"][0]["code"], told);
        }
        // As JavaScript counts: two for what is past the first plane.
        assert!(explanation(Some(&json!("\u{1f600}".repeat(250)))).is_ok());
        assert!(explanation(Some(&json!("\u{1f600}".repeat(251)))).is_err());
    }

    /// The digest is Node's of the same request.
    #[test]
    fn a_request_is_known_by_what_it_asks_for() {
        let key = |body: &Value, header| Asked::read(body, header, "usr_1").unwrap().key;
        let plain = with(json!({}));
        let same = with(json!({ "amount": 5.0, "currencyCode": "usd", "explanation": null }));
        assert_eq!(key(&plain, None), key(&same, Some("")));
        assert_eq!(
            key(&plain, None),
            "usr_1:request:999aa91cb0f85890633d135fa0d501dc"
        );
        assert_eq!(key(&plain, Some(" k ")), format!("{}:k", key(&plain, None)));
        let other = with(json!({ "evidenceReferences": ["a"] }));
        assert_ne!(key(&plain, None), key(&other, None));
    }

    #[test]
    fn nobody_names_who_approves() {
        let mut body = with(json!({
            "approvedByUserId": "usr_1",
            "elevationApprovedByUserId": "",
            "direction": "up",
            "explanation": 5,
        }));
        let refused = |body: &Value| {
            let told = [
                code(Asked::read(body, None, "usr_1")),
                code(approval(body)),
                code(reversal(body)),
            ];
            assert!(told.iter().all(|one| *one == told[0]), "{told:?}");
            told[0].clone()
        };
        assert_eq!(refused(&body), "approvedByUserId approver_not_accepted");
        body["approvedByUserId"] = json!(null);
        assert_eq!(
            refused(&body),
            "elevationApprovedByUserId approver_not_accepted"
        );
        body["elevationApprovedByUserId"] = json!(null);
        assert!(approval(&body).is_ok());
        assert_eq!(code(reversal(&body)), "explanation invalid_explanation");
        body["explanation"] = json!(" why ");
        assert!(matches!(reversal(&body), Ok(Some("why"))));
        // A preview and a rejection do not look for a name.
        body["approvedByUserId"] = json!("usr_1");
        body["direction"] = json!("debit");
        assert!(Money::read(&body).is_ok());
        assert!(rejection(&body).is_ok());
    }
}
