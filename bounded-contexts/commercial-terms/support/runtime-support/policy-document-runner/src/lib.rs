//! The leased pass of Commercial Terms' policy document projection, its
//! replay-only recovery and the operator's blocked-stream retry. No bootstrap,
//! readiness, serving or policy cache change. Schedules and agreements keep
//! their documents on streams of their own, whose first facts are older than
//! the shared policy documents. [`document`] makes such a fact the shared one it
//! stands for, and the shared policy crate plans and writes its rows. See the
//! README for what it does not cover.
use chase_sets_platform_policy_projection_runner::{CREATED, PROJECTION, REVISED, STREAM_PREFIX};
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value, json};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SCHEDULE_CREATED: &str = "commercial-terms.schedule.created";
pub const SCHEDULE_REVISED: &str = "commercial-terms.schedule.revised";
pub const AGREEMENT_CREATED: &str = "commercial-terms.agreement.created";
pub const AGREEMENT_REVISED: &str = "commercial-terms.agreement.revised";
/// In the worker graph's order.
pub const EVENT_TYPES: [&str; 6] = [
    AGREEMENT_CREATED,
    AGREEMENT_REVISED,
    SCHEDULE_CREATED,
    SCHEDULE_REVISED,
    CREATED,
    REVISED,
];
pub const STREAM_PREFIXES: [&str; 3] = [
    STREAM_PREFIX,
    "commercial-terms.schedule-",
    "commercial-terms.agreement-",
];
pub const OWNED_TABLES: &[&str] = &[
    "platform_policy_documents",
    "platform_policy_document_history",
];

/// `priorValue`: the document as the facts before a revision left it.
pub const PRIOR_SQL: &str =
    "SELECT value::text, policy_key FROM platform_policy_documents WHERE document_id = $1";

pub const REPLAY: Replay = Replay {
    subscription: "commercial-terms.platform-policy-document-projection",
    projection: PROJECTION,
    source: "commercial-terms",
    target: "commercial-terms",
    version: 1,
    revision: 1,
    checkpoint: "platform-policy-document-projection:commercial-terms:v1",
    lease: "projection-group:commercial-terms.platform-policy-document-projection",
    event_types: &EVENT_TYPES,
    checkpoint_stride: NonZeroUsize::new(100).unwrap(),
    cascades: Cascades::Disabled,
    statement_seconds: NonZeroU32::new(5).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
    transaction_seconds: None,
    pass_timeout: Duration::from_secs(40),
    rejected: "commercial terms policy document rejected",
    interrupted: "commercial terms policy document transaction interrupted",
};

/// A fact this port does not apply.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The incumbent's handler throws, which quarantines the stream.
    Poison,
    /// A value that is not text where the incumbent spells one out. The group
    /// stalls until an operator hands it back to the incumbent.
    Unported,
}

/// Terms that had events of their own before the shared policy documents.
struct Terms {
    /// The member that names the document.
    id: &'static str,
    /// The member that says whom the terms are for. Only the fact that created
    /// them has it; a revision takes it from the document.
    target: &'static str,
    policy_key: fn(Option<&Value>) -> Result<String, Stop>,
    schema_summary: &'static str,
}

const SCHEDULE: Terms = Terms {
    id: "scheduleId",
    target: "accountType",
    policy_key: schedule_key,
    schema_summary: "{ label, accountType, marketplaceSalesFeePercentageBps, marketplaceSalesFeeFixedAmount, shippingAllowancePercentageBps }",
};
const AGREEMENT: Terms = Terms {
    id: "agreementId",
    target: "accountId",
    policy_key: agreement_key,
    schema_summary: "{ label, accountId, marketplaceSalesFeePercentageBps, marketplaceSalesFeeFixedAmount, shippingAllowancePercentageBps }",
};

const ALLOWANCE: &str = "shippingAllowancePercentageBps";
/// `DEFAULT_SHIPPING_ALLOWANCE_PERCENTAGE_BPS`, for terms created without one.
const DEFAULT_ALLOWANCE: i64 = 500;

/// The terms a fact of the older shape is about, and whether it created them.
fn older(kind: &str) -> Option<(&'static Terms, bool)> {
    Some(match kind {
        SCHEDULE_CREATED => (&SCHEDULE, true),
        SCHEDULE_REVISED => (&SCHEDULE, false),
        AGREEMENT_CREATED => (&AGREEMENT, true),
        AGREEMENT_REVISED => (&AGREEMENT, false),
        _ => return None,
    })
}

/// `commercialTermsSchedulePolicyKey`.
fn schedule_key(account_type: Option<&Value>) -> Result<String, Stop> {
    let account_type = account_type.and_then(Value::as_str).ok_or(Stop::Unported)?;
    Ok(format!("commercial-terms.schedule.{account_type}"))
}

/// `commercialTermsAgreementPolicyKey`, which throws on anything but an account id.
fn agreement_key(account: Option<&Value>) -> Result<String, Stop> {
    let account = js::trim(account.and_then(Value::as_str).unwrap_or(""));
    if !account.starts_with("acc_") {
        return Err(Stop::Poison);
    }
    Ok(format!(
        "commercial-terms.agreement.{}",
        account.to_lowercase().replace('_', "-")
    ))
}

fn data(row: &Fact) -> Result<&Map<String, Value>, Stop> {
    row.payload.as_object().ok_or(Stop::Data)
}

/// The member that names who made the change.
fn actor(kind: &str) -> &'static str {
    match older(kind) {
        Some((_, true)) => "createdByUserId",
        Some((_, false)) => "revisedByUserId",
        None => "actorUserId",
    }
}

/// Whether a fact says who made the change. For one that does not, the
/// incumbent records the user who appended it.
pub fn names_actor(row: &Fact) -> bool {
    row.payload
        .get(actor(&row.kind))
        .is_some_and(|actor| !actor.is_null())
}

/// The document a revision of the older shape is of, `None` for any other
/// fact. The incumbent throws when it finds no such document, and so when the
/// revision names none.
pub fn revises(row: &Fact) -> Result<Option<&str>, Stop> {
    let Some((terms, false)) = older(&row.kind) else {
        return Ok(None);
    };
    match data(row)?.get(terms.id) {
        None | Some(Value::Null) => Err(Stop::Poison),
        Some(Value::String(document)) => Ok(Some(document)),
        Some(_) => Err(Stop::Unported),
    }
}

/// The row of [`PRIOR_SQL`].
#[derive(Clone, Debug, PartialEq)]
pub struct Prior {
    pub value: Value,
    pub policy_key: String,
}

/// The shared policy fact the incumbent's handlers apply for a stored one, as
/// `legacy-policy-events.ts` makes it of the older shapes. `prior` is the
/// document [`revises`] names, and `appender` the user who appended a fact that
/// names no actor.
pub fn document(row: &Fact, prior: Option<&Prior>, appender: Option<&str>) -> Result<Fact, Stop> {
    let stored = data(row)?;
    let actor = match stored.get(actor(&row.kind)) {
        None | Some(Value::Null) => json!(appender),
        Some(actor) => actor.clone(),
    };
    let Some((terms, created)) = older(&row.kind) else {
        let mut payload = row.payload.clone();
        payload["actorUserId"] = actor;
        return Ok(restated(row, &row.kind, payload));
    };

    // A member the incumbent leaves undefined is not part of the stored value.
    let mut value = Map::new();
    let mut keep = |name: &str, member: Option<&Value>| {
        if let Some(member) = member {
            value.insert(name.to_owned(), member.clone());
        }
    };
    for name in [
        "label",
        "marketplaceSalesFeePercentageBps",
        "marketplaceSalesFeeFixedAmount",
        ALLOWANCE,
    ] {
        keep(name, stored.get(name));
    }
    let policy_key = if created {
        let target = stored.get(terms.target);
        keep(terms.target, target);
        if stored.get(ALLOWANCE).is_none_or(Value::is_null) {
            keep(ALLOWANCE, Some(&json!(DEFAULT_ALLOWANCE)));
        }
        (terms.policy_key)(target)?
    } else {
        // Without a document, or with one whose value is null, there is
        // nothing to take the target from.
        let prior = prior
            .filter(|prior| !prior.value.is_null())
            .ok_or(Stop::Poison)?;
        keep(terms.target, prior.value.get(terms.target));
        prior.policy_key.clone()
    };

    let mut payload = json!({
        "policyKey": policy_key,
        "value": value,
        "actorUserId": actor,
    });
    for (name, member) in [
        ("documentId", terms.id),
        ("status", "status"),
        ("effectiveFrom", "effectiveFrom"),
        ("effectiveUntil", "effectiveUntil"),
    ] {
        if let Some(member) = stored.get(member) {
            payload[name] = member.clone();
        }
    }
    if created {
        payload["contextName"] = json!("commercial-terms");
        payload["schemaSummary"] = json!(terms.schema_summary);
    }
    Ok(restated(
        row,
        if created { CREATED } else { REVISED },
        payload,
    ))
}

/// The stored fact with another type and payload.
fn restated(row: &Fact, kind: &str, payload: Value) -> Fact {
    Fact {
        id: row.id.clone(),
        stream: row.stream.clone(),
        version: row.version,
        position: row.position,
        kind: kind.to_owned(),
        payload,
        recorded_at: row.recorded_at.clone(),
        occurred_at: row.occurred_at.clone(),
        trace_id: row.trace_id.clone(),
    }
}
