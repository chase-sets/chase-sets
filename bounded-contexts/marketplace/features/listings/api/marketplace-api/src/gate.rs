//! How many drafts and photos a listing may have: `listing-gate-policy-route.ts` and
//! `listing-gate-policy.ts`.

use crate::documents;
use chase_sets_api_mounts::{Answer, Failed, coerce};
use chase_sets_event_store::{Pool, now};
use http::StatusCode;
use serde_json::{Map, Value, json};

pub const KEY: &str = "marketplace.listing-gate";
pub const MISSING: &str = "Policy document not found.";

struct Limit {
    name: &'static str,
    most: i64,
    /// What the TypeScript is compiled with.
    usual: i64,
    /// Whether that counts where a stored policy does not say.
    may_be_absent: bool,
}

const fn limit(name: &'static str, most: i64, usual: i64, may_be_absent: bool) -> Limit {
    Limit {
        name,
        most,
        usual,
        may_be_absent,
    }
}

const MEBIBYTE: i64 = 1024 * 1024;

/// `MarketplaceListingGatePolicyValue`, in its order.
const LIMITS: [Limit; 6] = [
    limit("maxActiveAnonymousListingDrafts", 1_000, 20, false),
    limit("anonymousListingDraftTtlDays", 365, 30, false),
    limit(
        "maxListingEvidenceUploadBytes",
        100 * MEBIBYTE,
        10 * MEBIBYTE,
        false,
    ),
    limit("maxListingEvidenceCount", 200, 24, true),
    limit(
        "maxListingEvidenceTotalBytes",
        1_024 * MEBIBYTE,
        60 * MEBIBYTE,
        true,
    ),
    limit(
        "evidenceGarbageCollectionSafeDelayHours",
        8_760,
        24 * 7,
        true,
    ),
];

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

/// `decodeMarketplaceListingGatePolicyValue`
fn decoded(stored: &Value) -> Result<Value, Failed> {
    let stored = stored.as_object().ok_or_else(documents::unread)?;
    let mut value = Map::new();
    for limit in &LIMITS {
        let said = match stored.get(limit.name) {
            None | Some(Value::Null) if limit.may_be_absent => limit.usual as f64,
            said => said.and_then(coerce::number).unwrap_or(f64::NAN),
        };
        if said.fract() != 0.0 || !(1.0..=limit.most as f64).contains(&said) {
            return Err(documents::unread());
        }
        value.insert(limit.name.to_owned(), (said as i64).into());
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
}
