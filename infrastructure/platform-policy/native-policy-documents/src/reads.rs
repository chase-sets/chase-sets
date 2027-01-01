//! What staff read of a policy: `resolvePolicy` of `resolver.ts`, `getPolicyDocument` of `queries.ts`, and what each
//! route tells of the two.

use crate::{Definition, refused};
use chase_sets_api_mounts::{
    Answer, Failed,
    rows::{self, Bind},
};
use chase_sets_event_store::{Pool, now};
use http::StatusCode;
use serde_json::{Map, Value, json};

type Row = Map<String, Value>;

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

/// Why the value of a document is of no use.
#[derive(Clone, Debug, PartialEq)]
pub enum Wrong {
    /// It is no such policy, and this is why.
    Refused(String),
    /// JavaScript fails to look at it.
    Unread,
}

/// A policy as its context reads it.
pub trait Policy: Copy + Send {
    fn definition(self) -> Definition;
    /// What holds while no document does.
    fn launch(self) -> Value;
    fn decode(self, stored: Value) -> Result<Value, Wrong>;
}

/// Every revision of a document.
pub async fn history(db: &Pool, id: &str) -> Result<Vec<Row>, Failed> {
    rows::all(db, HISTORY, &[Bind::Text(id)]).await
}

/// The document of a policy that is in force at a time.
pub async fn document_at(db: &Pool, key: &str, time: &str) -> Result<Option<Row>, Failed> {
    let binds = [Bind::Text(key), Bind::Text(time)];
    Ok(rows::all(db, IN_FORCE, &binds).await?.into_iter().next())
}

/// The document in force at a time, and what holds with it.
async fn at(
    db: &Pool,
    policy: impl Policy,
    at: &str,
) -> Result<Result<(Option<Row>, Value), Answer>, Failed> {
    let Some(mut document) = document_at(db, policy.definition().key, at).await? else {
        return Ok(Ok((None, policy.launch())));
    };
    let stored = document.remove("value").unwrap_or_default();
    match policy.decode(stored) {
        Ok(value) => Ok(Ok((Some(document), value))),
        Err(Wrong::Refused(message)) => Ok(Err(refused(&message))),
        Err(Wrong::Unread) => Err(rows::unread()),
    }
}

/// What holds now, or what is answered when the document in force is no such policy.
pub async fn in_force(db: &Pool, policy: impl Policy) -> Result<Result<Value, Answer>, Failed> {
    Ok(at(db, policy, &now()).await?.map(|(_, value)| value))
}

/// What holds now, the document that says so, and how that document came to be.
pub async fn current(db: &Pool, policy: impl Policy) -> Result<Answer, Failed> {
    let time = now();
    let (document, value) = match at(db, policy, &time).await? {
        Ok(held) => held,
        Err(refusal) => return Ok(refusal),
    };
    let of = |column: &str| document.as_ref().and_then(|row| row.get(column)).cloned();
    let id = of("document_id");
    let history = match &document {
        None => Vec::new(),
        Some(_) => {
            let id = id.as_ref().and_then(Value::as_str);
            history(db, id.ok_or_else(rows::unread)?).await?
        }
    };
    Ok(Answer::ok(json!({
        "policy_key": policy.definition().key,
        "source": if document.is_some() { "policy" } else { "fallback" },
        "document_id": id,
        "effective_from": of("effective_from"),
        "effective_until": of("effective_until"),
        "resolved_at": time,
        "value": value,
        "history": history,
    })))
}

/// One document of a policy as it is stored, with its history. `missing` is said where there is none.
pub async fn document(
    db: &Pool,
    policy: impl Policy,
    id: &str,
    missing: &str,
) -> Result<Answer, Failed> {
    let binds = [Bind::Text(id), Bind::Text(policy.definition().key)];
    let document = rows::all(db, DOCUMENT, &binds).await?.into_iter().next();
    let Some(mut document) = document else {
        return Ok(Answer::error(StatusCode::NOT_FOUND, "not_found", missing));
    };
    document.insert("history".into(), history(db, id).await?.into());
    Ok(Answer::ok(document.into()))
}
