//! The two policies an operator sets here: `rate-limit-policy/api/rate-limit-policy-route.ts` and
//! `support-requests/api/deadline-policy-route.ts`, with the resolver and the reads of
//! `platform-policy`.

use crate::list::{Row, not_found};
use chase_sets_api_mounts::{
    Answer, Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::{Pool, now};
use chase_sets_platform_public_rate_limit_window as limits;
use chase_sets_platform_support_deadline_window as deadlines;
use http::StatusCode;
use serde_json::{Value, json};

pub const LIMITS_NOT_FOUND: &str = "Policy document not found.";
pub const DEADLINES_NOT_FOUND: &str = "Support deadline policy document not found.";

const IN_FORCE: &str = "\
SELECT document_id, value, effective_from, effective_until FROM platform_policy_documents \
WHERE policy_key = $1 AND status = 'active' AND effective_from <= $2::timestamptz \
  AND (effective_until IS NULL OR $2::timestamptz < effective_until) \
ORDER BY effective_from DESC, updated_at DESC, document_id DESC LIMIT 1";

const DOCUMENT: &str = "\
SELECT document_id, policy_key, context_name, schema_summary, status, value, effective_from, \
    effective_until, created_at, updated_at \
FROM platform_policy_documents WHERE document_id = $1 AND policy_key = $2";

/// The last revision recorded comes first, and those of one moment by the number of their id.
const HISTORY: &str = "\
SELECT history_id::text AS history_id, event_id, document_id, policy_key, event_type, \
    actor_user_id, status, value, effective_from, effective_until, recorded_at \
FROM platform_policy_document_history WHERE document_id = $1 \
ORDER BY recorded_at DESC, platform_policy_document_history.history_id DESC";

#[derive(Clone, Copy, Debug)]
pub enum Policy {
    Limits,
    Deadlines,
}

impl Policy {
    fn key(self) -> &'static str {
        match self {
            Self::Limits => limits::POLICY_KEY,
            Self::Deadlines => deadlines::POLICY_KEY,
        }
    }

    /// What holds while no document does.
    pub fn launch(self) -> Value {
        match self {
            Self::Limits => limits::launch(),
            Self::Deadlines => hours(deadlines::launch()),
        }
    }

    /// The value a document stores, or what is answered when it is no such policy.
    fn decode(self, stored: Value) -> Result<Result<Value, Answer>, Failed> {
        Ok(match self {
            Self::Limits => match limits::decode(stored) {
                Err(limits::DecodeError::Coercion) => return Err(rows::unread()),
                read => read.map_err(|error| refused(&error.to_string())),
            },
            Self::Deadlines => match deadlines::decode(stored) {
                Err(deadlines::DecodeError::Coercion) => return Err(rows::unread()),
                read => read.map(hours).map_err(|error| refused(&error.to_string())),
            },
        })
    }

    fn missing(self) -> &'static str {
        match self {
            Self::Limits => LIMITS_NOT_FOUND,
            Self::Deadlines => DEADLINES_NOT_FOUND,
        }
    }
}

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

/// A domain error, as the API answers one.
fn refused(message: &str) -> Answer {
    Answer::error(StatusCode::BAD_REQUEST, "validation_failed", message)
}

async fn history(db: &Pool, id: &str) -> Result<Vec<Row>, Failed> {
    rows::all(db, HISTORY, &[Bind::Text(id)]).await
}

/// The document in force at a time, and what holds with it.
async fn read(
    db: &Pool,
    policy: Policy,
    at: &str,
) -> Result<Result<(Option<Row>, Value), Answer>, Failed> {
    let binds = [Bind::Text(policy.key()), Bind::Text(at)];
    let document = rows::all(db, IN_FORCE, &binds).await?.into_iter().next();
    let Some(mut document) = document else {
        return Ok(Ok((None, policy.launch())));
    };
    let stored = document.remove("value").unwrap_or_default();
    Ok(policy.decode(stored)?.map(|value| (Some(document), value)))
}

/// What holds now, or what is answered when the document in force is no such policy.
pub async fn in_force(db: &Pool, policy: Policy) -> Result<Result<Value, Answer>, Failed> {
    Ok(read(db, policy, &now()).await?.map(|(_, value)| value))
}

/// `GET /rate-limit-policy` and `GET /support-deadline-policy`
pub async fn current(db: &Pool, policy: Policy) -> Result<Answer, Failed> {
    let at = now();
    let (document, value) = match read(db, policy, &at).await? {
        Ok(held) => held,
        Err(refusal) => return Ok(refusal),
    };
    let Some(document) = document else {
        return Ok(told(policy, &at, value, None, Vec::new()));
    };
    let id = document.get("document_id").and_then(Value::as_str);
    let history = history(db, id.ok_or_else(rows::unread)?).await?;
    Ok(told(policy, &at, value, Some(&document), history))
}

fn told(
    policy: Policy,
    at: &str,
    value: Value,
    document: Option<&Row>,
    history: Vec<Row>,
) -> Answer {
    let of = |column: &str| document.and_then(|row| row.get(column)).cloned();
    Answer::ok(json!({
        "policy_key": policy.key(),
        "source": if document.is_some() { "policy" } else { "fallback" },
        "document_id": of("document_id"),
        "effective_from": of("effective_from"),
        "effective_until": of("effective_until"),
        "resolved_at": at,
        "value": value,
        "history": history,
    }))
}

/// `GET /rate-limit-policy/{id}` and `GET /support-deadline-policy/{id}`
pub async fn detail(db: &Pool, policy: Policy, id: &str) -> Result<Answer, Failed> {
    let binds = [Bind::Text(id), Bind::Text(policy.key())];
    let document = rows::all(db, DOCUMENT, &binds).await?.into_iter().next();
    let Some(mut document) = document else {
        return Ok(not_found(policy.missing()));
    };
    document.insert("history".into(), history(db, id).await?.into());
    Ok(Answer::ok(document.into()))
}

#[cfg(test)]
mod tests {
    use super::*;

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
            assert_eq!(policy.decode(stored.clone()), Ok(Ok(stored.clone())));
            stored[field] = json!("none");
            assert_eq!(policy.decode(stored), Ok(Err(refused(message))));
        }
        let mut stored = Policy::Limits.launch();
        stored["incidentMultiplier"] = json!({ "toString": 1 });
        assert_eq!(Policy::Limits.decode(stored), Err(rows::unread()));
        let mut stored = Policy::Deadlines.launch();
        stored["refund-status"]["supportReviewHours"] = json!({ "toString": 1 });
        assert_eq!(Policy::Deadlines.decode(stored), Err(rows::unread()));
    }

    #[test]
    fn a_deadline_is_told_without_how_long_a_case_may_be_opened() {
        let mut stored = Policy::Deadlines.launch();
        stored["product-damaged"]["postDeliveryOpenWindowDays"] = json!(30);
        stored["product-damaged"]["sellerResponseHours"] = json!("0x10");
        let read = Policy::Deadlines.decode(stored).unwrap().unwrap();
        assert_eq!(
            read["product-damaged"],
            json!({ "sellerResponseHours": 16, "supportReviewHours": 24 })
        );
    }
}
