//! How many drafts and photos a listing may have: `listing-gate-policy-route.ts` and
//! `listing-gate-policy.ts`.

use crate::{NAME, changes, documents};
use chase_sets_api_mounts::{Answer, Body, Failed, coerce};
use chase_sets_event_store::{Pool, now};
use chase_sets_policy_documents::{Change, Definition, Maker, Stop, body, governed::Governed};
use http::StatusCode;
use serde_json::{Map, Value, json};

pub const KEY: &str = "marketplace.listing-gate";
pub const MISSING: &str = "Policy document not found.";

pub const INVALID: &str = "Check the listing policy settings and try again.";

pub const POLICY: Definition = Definition {
    context: NAME,
    source: NAME,
    key: KEY,
    schema: "{ maxActiveAnonymousListingDrafts: integer 1-1000, anonymousListingDraftTtlDays: integer 1-365, maxListingEvidenceUploadBytes: integer 1-104857600, maxListingEvidenceCount: integer 1-200, maxListingEvidenceTotalBytes: integer 1-1073741824, evidenceGarbageCollectionSafeDelayHours: integer 1-8760 }",
};

/// As an operator sets it at the policy console.
pub const GOVERNED: Governed = Governed {
    key: KEY,
    source: NAME,
    decode: judged,
};

struct Limit {
    name: &'static str,
    /// What a refusal calls it.
    words: &'static str,
    most: i64,
    /// What the TypeScript is compiled with.
    usual: i64,
    /// Whether that counts where a stored policy does not say.
    may_be_absent: bool,
}

const fn limit(
    name: &'static str,
    words: &'static str,
    most: i64,
    usual: i64,
    may_be_absent: bool,
) -> Limit {
    Limit {
        name,
        words,
        most,
        usual,
        may_be_absent,
    }
}

const MEBIBYTE: i64 = 1024 * 1024;

/// `MarketplaceListingGatePolicyValue`, in its order.
const LIMITS: [Limit; 6] = [
    limit(
        "maxActiveAnonymousListingDrafts",
        "Maximum active anonymous listing drafts",
        1_000,
        20,
        false,
    ),
    limit(
        "anonymousListingDraftTtlDays",
        "Anonymous listing draft TTL in days",
        365,
        30,
        false,
    ),
    limit(
        "maxListingEvidenceUploadBytes",
        "Maximum listing photo upload size in bytes",
        100 * MEBIBYTE,
        10 * MEBIBYTE,
        false,
    ),
    limit(
        "maxListingEvidenceCount",
        "Maximum listing photo count",
        200,
        24,
        true,
    ),
    limit(
        "maxListingEvidenceTotalBytes",
        "Maximum listing photo total bytes",
        1_024 * MEBIBYTE,
        60 * MEBIBYTE,
        true,
    ),
    limit(
        "evidenceGarbageCollectionSafeDelayHours",
        "Evidence garbage-collection safe delay hours",
        8_760,
        24 * 7,
        true,
    ),
];

/// How many drafts a guest may keep, and for how many days.
pub async fn drafts(db: &Pool) -> Result<(i64, i64), Failed> {
    let Some(found) = documents::in_force(db, KEY, &now()).await? else {
        return Ok((LIMITS[0].usual, LIMITS[1].usual));
    };
    let value = decoded(&found.value)?;
    let of = |limit: &Limit| value[limit.name].as_i64().ok_or_else(documents::unread);
    Ok((of(&LIMITS[0])?, of(&LIMITS[1])?))
}

/// `GET /listing-gate-policy`
pub async fn in_force(db: &Pool) -> Result<Answer, Failed> {
    let now = now();
    let found = documents::in_force(db, KEY, &now).await?;
    let Some(found) = found else {
        let usual = LIMITS
            .iter()
            .map(|limit| (limit.name.to_owned(), limit.usual.into()));
        return Ok(Answer::ok(json!({
            "policy_key": KEY,
            "source": "fallback",
            "document_id": null,
            "effective_from": null,
            "effective_until": null,
            "resolved_at": now,
            "value": usual.collect::<Map<_, _>>(),
            "history": [],
        })));
    };
    let value = decoded(&found.value)?;
    // One that is gone by now has no history either.
    let document = documents::single(db, &found.id).await?;
    let mut document = document.unwrap_or_default();
    Ok(Answer::ok(json!({
        "policy_key": KEY,
        "source": "policy",
        "document_id": found.id,
        "effective_from": found.from,
        "effective_until": document.remove("effective_until"),
        "resolved_at": now,
        "value": value,
        "history": document.remove("history").unwrap_or_else(|| json!([])),
    })))
}

/// `GET /listing-gate-policy/{id}`: one document of this policy, whatever became of it.
pub async fn single(db: &Pool, id: &str) -> Result<Answer, Failed> {
    let document = documents::single(db, id).await?;
    let document = document.filter(|document| document.get("policy_key") == Some(&KEY.into()));
    Ok(match document {
        Some(document) => Answer::ok(document.into()),
        None => Answer::error(StatusCode::NOT_FOUND, "not_found", MISSING),
    })
}

/// `POST /listing-gate-policy`, and `PUT` of the document that has `id`. Every refusal has the same words. A field
/// that JavaScript cannot make a number of, and another writer who was first, are failures.
pub async fn change(
    db: &Pool,
    maker: &Maker,
    id: Option<&str>,
    body: Body,
) -> Result<Answer, Failed> {
    let body = match changes::fields(body).await {
        Ok(body) => body,
        Err(refused) => return Ok(refused),
    };
    let asked = body::Fields::of(&body, LIMITS[0].name).and_then(|body| {
        let value = asked(body)?;
        Ok(value.map(|value| (body, value)))
    });
    let Some((fields, value)) = asked.map_err(failed)? else {
        return Ok(invalid());
    };
    let is_active = fields
        .get("status")
        .is_none_or(|status| status != "inactive");
    let window = match body::Window::read(fields, &now(), &documents::WINDOW) {
        Ok(window) => window,
        Err(stop) => return refused(stop),
    };
    let change = Change {
        is_active,
        window: &window,
        value: &value,
    };
    let changed = chase_sets_policy_documents::change(db, POLICY, id, &change, maker).await;
    changed.or_else(refused)
}

fn invalid() -> Answer {
    Answer::error(
        StatusCode::BAD_REQUEST,
        "listing_gate_policy_invalid",
        INVALID,
    )
}

/// What the rules of every policy refuse, such as two documents at one time.
fn refused(stop: Stop) -> Result<Answer, Failed> {
    match stop {
        Stop::Refused(_) => Ok(invalid()),
        stop => Err(failed(stop)),
    }
}

fn failed(stop: Stop) -> Failed {
    match stop {
        Stop::Failed(failed) => failed,
        _ => Failed("a change of the listing gate policy was refused".into()),
    }
}

/// `policyValueFromBody` as a policy: none where a number is out of its limits, or is no number.
fn asked(body: body::Fields<'_>) -> Result<Option<Value>, Stop> {
    let mut numbers = Vec::new();
    for limit in &LIMITS {
        let usual = if limit.may_be_absent { limit.usual } else { 0 };
        let said = body.get(limit.name).is_some_and(|value| !value.is_null());
        numbers.push(if said {
            body.number(limit.name)?
        } else {
            usual as f64
        });
    }
    if !numbers.iter().all(|number| number.is_finite()) {
        return Ok(None);
    }
    let whole = LIMITS.iter().zip(numbers).map(|(limit, number)| {
        let number = limit.whole(number)?;
        Some((limit.name.to_owned(), number.into()))
    });
    Ok(whole.collect::<Option<Map<_, _>>>().map(Value::from))
}

impl Limit {
    /// `normalizePositiveInteger`
    fn whole(&self, number: f64) -> Option<i64> {
        let is_one = number.fract() == 0.0 && (1.0..=self.most as f64).contains(&number);
        is_one.then_some(number as i64)
    }
}

/// A stored value as a policy. One that is none cannot be read.
fn decoded(stored: &Value) -> Result<Value, Failed> {
    judged(stored).map_err(|_| documents::unread())
}

/// `decodeMarketplaceListingGatePolicyValue`
fn judged(stored: &Value) -> Result<Value, Stop> {
    let stored = stored
        .as_object()
        .ok_or_else(|| Stop::refused("Marketplace listing-gate policy value must be an object."))?;
    let mut value = Map::new();
    for limit in &LIMITS {
        let said = match stored.get(limit.name) {
            None | Some(Value::Null) if limit.may_be_absent => limit.usual as f64,
            None => f64::NAN,
            Some(said) => coerce::number(said).ok_or_else(|| Stop::refused(body::NO_TEXT))?,
        };
        let Limit { words, most, .. } = limit;
        let whole = limit.whole(said).ok_or_else(|| {
            Stop::Refused(if said.fract() == 0.0 && said > 0.0 {
                format!("{words} cannot exceed {most}.")
            } else {
                format!("{words} must be a positive whole number.")
            })
        })?;
        value.insert(limit.name.to_owned(), whole.into());
    }
    Ok(value.into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_projection_runner::js;

    fn stored() -> Value {
        json!({
            "maxActiveAnonymousListingDrafts": 1,
            "anonymousListingDraftTtlDays": 365.0,
            "maxListingEvidenceUploadBytes": "0x10",
            "note": 1,
        })
    }

    #[test]
    fn a_policy_is_told_in_whole_numbers_and_in_one_order() {
        assert_eq!(
            js::stringify(&decoded(&stored()).unwrap()),
            js::stringify(&json!({
                "maxActiveAnonymousListingDrafts": 1,
                "anonymousListingDraftTtlDays": 365,
                "maxListingEvidenceUploadBytes": 16,
                "maxListingEvidenceCount": 24,
                "maxListingEvidenceTotalBytes": 62_914_560,
                "evidenceGarbageCollectionSafeDelayHours": 168,
            }))
        );
    }

    #[test]
    fn a_policy_is_asked_for_as_javascript_reads_numbers() {
        let asked = |body: &Value| asked(body::Fields::of(body, "").unwrap());
        let mut body = stored();
        let usual = asked(&body).unwrap().unwrap();
        assert_eq!(
            js::stringify(&usual),
            js::stringify(&decoded(&body).unwrap())
        );
        body["maxListingEvidenceCount"] = json!([7]);
        assert_eq!(asked(&body).unwrap().unwrap()["maxListingEvidenceCount"], 7);
        for (name, value) in [
            ("maxActiveAnonymousListingDrafts", Value::Null),
            ("maxListingEvidenceCount", json!("")),
            ("maxListingEvidenceTotalBytes", json!(1.5)),
        ] {
            let mut body = stored();
            body[name] = value;
            assert_eq!(asked(&body).unwrap(), None, "{body}");
        }
        for value in [json!("ten"), json!({}), json!([1, 2]), json!("Infinity")] {
            let mut body = stored();
            body["anonymousListingDraftTtlDays"] = json!(0);
            body["maxListingEvidenceCount"] = value;
            assert_eq!(asked(&body).unwrap(), None, "{body}");
        }
        assert_eq!(asked(&json!([])).unwrap(), None);
        body["evidenceGarbageCollectionSafeDelayHours"] = json!({ "valueOf": 1, "toString": 1 });
        assert!(asked(&body).is_err());
    }

    #[test]
    fn a_policy_past_its_limits_is_none() {
        for (name, value) in [
            ("maxActiveAnonymousListingDrafts", json!(0)),
            ("maxActiveAnonymousListingDrafts", json!(1_001)),
            ("maxActiveAnonymousListingDrafts", Value::Null),
            ("anonymousListingDraftTtlDays", json!(1.5)),
            ("maxListingEvidenceUploadBytes", json!("ten")),
            ("maxListingEvidenceCount", json!(201)),
            ("maxListingEvidenceCount", json!("")),
            ("evidenceGarbageCollectionSafeDelayHours", json!({})),
        ] {
            let mut stored = stored();
            stored[name] = value;
            assert!(decoded(&stored).is_err(), "{stored}");
        }
        for stored in [json!({}), json!([]), Value::Null] {
            assert!(decoded(&stored).is_err(), "{stored}");
        }
    }

    #[test]
    fn the_first_limit_that_is_passed_is_named() {
        let told = |name: &str, value: Value| {
            let mut stored = stored();
            stored[name] = value;
            match judged(&stored).unwrap_err() {
                Stop::Refused(words) => words,
                other => panic!("{other:?}"),
            }
        };
        for (name, value, words) in [
            (
                "maxActiveAnonymousListingDrafts",
                json!(1_001),
                "Maximum active anonymous listing drafts cannot exceed 1000.",
            ),
            (
                "maxActiveAnonymousListingDrafts",
                Value::Null,
                "Maximum active anonymous listing drafts must be a positive whole number.",
            ),
            (
                "anonymousListingDraftTtlDays",
                json!("Infinity"),
                "Anonymous listing draft TTL in days must be a positive whole number.",
            ),
            (
                "maxListingEvidenceTotalBytes",
                json!(1.5),
                "Maximum listing photo total bytes must be a positive whole number.",
            ),
            (
                "maxListingEvidenceCount",
                json!({ "valueOf": 1, "toString": 1 }),
                body::NO_TEXT,
            ),
        ] {
            assert_eq!(told(name, value), words, "{name}");
        }
    }
}
