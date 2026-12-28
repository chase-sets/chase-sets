//! The fees that are one policy for everyone: the resolver of `platform-policy`, and the reads of
//! `marketplace-sales-fee`, `checkout-processing-fee` and `authenticity-fee`.

use crate::{Row, history, refused, single};
use chase_sets_api_mounts::{
    Answer, Failed,
    rows::{self, Bind},
};
use chase_sets_commercial_terms_public_fee_windows::{DecodeError, Policy};
use chase_sets_event_store::{Pool, now};
use serde_json::{Value, json};

pub const CHECKOUT_NOT_FOUND: &str = "Checkout processing-fee document not found.";
pub const AUTHENTICITY_NOT_FOUND: &str = "Authenticity fee document not found.";

const IN_FORCE: &str = "\
SELECT document_id, value, effective_from, effective_until FROM platform_policy_documents \
WHERE policy_key = $1 AND status = 'active' AND effective_from <= $2::timestamptz \
  AND (effective_until IS NULL OR $2::timestamptz < effective_until) \
ORDER BY effective_from DESC, updated_at DESC, document_id DESC LIMIT 1";

const SINGLE: &str = "\
SELECT document_id, policy_key, context_name, schema_summary, status, value, effective_from, \
    effective_until, created_at, updated_at \
FROM platform_policy_documents WHERE document_id = $1 AND policy_key = $2";

fn revisions() -> String {
    history("document_id, policy_key", "value")
}

/// A policy at one moment. Without a document it is what it was at launch.
struct InForce {
    at: String,
    value: Value,
    document: Option<Row>,
}

impl InForce {
    fn told(&self, column: &str) -> Value {
        let document = self.document.as_ref();
        document
            .and_then(|row| row.get(column))
            .cloned()
            .unwrap_or_default()
    }

    fn source(&self) -> &'static str {
        match self.document {
            Some(_) => "policy",
            None => "fallback",
        }
    }
}

/// `resolvePolicy`, or what is answered when the document in force holds no such policy.
async fn in_force(db: &Pool, policy: Policy) -> Result<Result<InForce, Answer>, Failed> {
    let at = now();
    let binds = [Bind::Text(policy.key()), Bind::Text(&at)];
    let mut document = rows::all(db, IN_FORCE, &binds).await?.into_iter().next();
    let stored = document.as_mut().and_then(|row| row.get_mut("value"));
    let value = match stored.map(|value| policy.decode(value.take())) {
        None => policy.launch(),
        Some(Ok(value)) => value,
        Some(Err(DecodeError::Domain(message))) => return Ok(Err(refused(&message))),
        Some(Err(DecodeError::Coercion)) => return Err(rows::unread()),
    };
    Ok(Ok(InForce {
        at,
        value,
        document,
    }))
}

/// `GET /api/public/commercial-terms/marketplace-sales-fee-schedule`
pub async fn published(db: &Pool) -> Result<Answer, Failed> {
    let fees = match in_force(db, Policy::Marketplace).await? {
        Ok(fees) => fees,
        Err(refusal) => return Ok(refusal),
    };
    Ok(Answer::ok(json!({
        "value": fees.value,
        "source": fees.source(),
        "documentId": fees.told("document_id"),
        "effectiveFrom": fees.told("effective_from"),
        "resolvedAt": fees.at,
    })))
}

/// `GET /checkout-processing-fee` and `GET /authenticity-fee`
pub async fn current(db: &Pool, policy: Policy) -> Result<Answer, Failed> {
    let fees = match in_force(db, policy).await? {
        Ok(fees) => fees,
        Err(refusal) => return Ok(refusal),
    };
    let id = fees.told("document_id");
    let history = match id.as_str() {
        Some(id) => rows::all(db, &revisions(), &[Bind::Text(id)]).await?,
        None => Vec::new(),
    };
    Ok(Answer::ok(json!({
        "policy_key": policy.key(),
        "source": fees.source(),
        "document_id": id,
        "effective_from": fees.told("effective_from"),
        "effective_until": fees.told("effective_until"),
        "resolved_at": fees.at,
        "value": fees.value,
        "history": history,
    })))
}

/// `GET /checkout-processing-fee/{id}` and `GET /authenticity-fee/{id}`
pub async fn detail(db: &Pool, policy: Policy, id: &str, missing: &str) -> Result<Answer, Failed> {
    let binds = [Bind::Text(id), Bind::Text(policy.key())];
    single(db, SINGLE, &binds, &revisions(), missing).await
}
