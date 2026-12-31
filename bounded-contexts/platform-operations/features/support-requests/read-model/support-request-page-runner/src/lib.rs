//! The leased Platform Operations support request projection replay pass, its
//! replay-only recovery and the operator's blocked-stream retry. No bootstrap,
//! wake, readiness or serving change. Each stored support fact becomes the one
//! statement of the incumbent `buildSupportRequestProjectionHandlers` over the
//! case's page, a remedy fact after reading that page, and then the Operations
//! Attention invalidation patch its `publishOperationsAttentionChanges`
//! wrapper records. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value, json};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;
use value::{Js, is, member, nullish, truthy};

pub mod clock;
pub mod deadlines;
pub mod order_refund;
#[cfg(feature = "native-postgres")]
pub mod postgres;
pub mod remedy;
pub mod resolution;
pub mod sql;
#[cfg(test)]
mod tests;
pub mod value;

use sql::*;

pub const SUBSCRIPTION: &str = "platform-operations.support-request-projection";
pub const PROJECTION: &str = "support-request-projection";
pub const CHECKPOINT: &str = "support-request-projection:platform-operations:v1";
pub const LEASE: &str = "projection-group:platform-operations.support-request-projection";

const AFFECTED: &str = "support.support-request.affected-line-items-recorded";
const CANCELLED: &str = "support.support-request.cancelled";
const CLOSED: &str = "support.support-request.closed";
const ESCALATED: &str = "support.support-request.escalated";
const EVIDENCE: &str = "support.support-request.evidence-submitted";
const OFFER_ACCEPTED: &str = "support.support-request.offer-accepted";
const OFFER_DECLINED: &str = "support.support-request.offer-declined";
const OPENED: &str = "support.support-request.opened";
const COVERAGE_REQUESTED: &str = "support.support-request.platform-coverage-requested.v1";
const REFUND_RELEASED: &str = "support.support-request.refund-released.v1";
const REMEDY_APPROVED: &str = "support.support-request.remedy-approved";
const REMEDY_AUTHORIZED: &str = "support.support-request.remedy-authorized.v1";
const REMEDY_COMPLETED: &str = "support.support-request.remedy-completed.v1";
const CORRECTION_REQUESTED: &str = "support.support-request.remedy-correction-requested";
const EFFECT_RECORDED: &str = "support.support-request.remedy-effect-recorded";
const RETRY_REQUESTED: &str = "support.support-request.remedy-effect-retry-requested";
const EFFECT_WAIVED: &str = "support.support-request.remedy-effect-waived";
const REMEDY_PROPOSED: &str = "support.support-request.remedy-proposed";
const RESOLVED: &str = "support.support-request.resolved";
const RESPONSE: &str = "support.support-request.response-recorded";
const RESPONSE_REMINDER: &str = "support.support-request.response-reminder-emitted";
const RETURN_DISPUTED: &str = "support.support-request.return-condition-disputed";
const RETURN_DECIDED: &str = "support.support-request.return-decided";
const RETURN_DELIVERED: &str = "support.support-request.return-delivered";
const RETURN_RELEASED: &str = "support.support-request.return-refund-released";
const REVIEW_REMINDER: &str = "support.support-request.review-reminder-emitted";

/// The worker graph's order (the handler set's sorted names), which the event
/// page binds.
pub const EVENT_TYPES: [&str; 26] = [
    AFFECTED,
    CANCELLED,
    CLOSED,
    ESCALATED,
    EVIDENCE,
    OFFER_ACCEPTED,
    OFFER_DECLINED,
    OPENED,
    COVERAGE_REQUESTED,
    REFUND_RELEASED,
    REMEDY_APPROVED,
    REMEDY_AUTHORIZED,
    REMEDY_COMPLETED,
    CORRECTION_REQUESTED,
    EFFECT_RECORDED,
    RETRY_REQUESTED,
    EFFECT_WAIVED,
    REMEDY_PROPOSED,
    RESOLVED,
    RESPONSE,
    RESPONSE_REMINDER,
    RETURN_DISPUTED,
    RETURN_DECIDED,
    RETURN_DELIVERED,
    RETURN_RELEASED,
    REVIEW_REMINDER,
];
/// The handler set's `streamPrefixes`: support facts keep their own prefix,
/// not the context's.
pub const STREAM_PREFIXES: &[&str] = &["support."];
/// The group's `ownedTables`. Its reset is replay-only.
pub const OWNED_TABLES: &[&str] = &["support_request_pages"];

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "platform-operations",
    target: "platform-operations",
    version: 1,
    revision: 1,
    checkpoint: CHECKPOINT,
    lease: LEASE,
    event_types: &EVENT_TYPES,
    checkpoint_stride: NonZeroUsize::new(100).unwrap(),
    cascades: Cascades::Disabled,
    statement_seconds: NonZeroU32::new(5).unwrap(),
    idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
    transaction_seconds: None,
    pass_timeout: Duration::from_secs(40),
    rejected: "support request mutation rejected",
    interrupted: "support request transaction interrupted",
};

/// `gateAfterReturnDecision`: where a return's refund stands once support has decided on it.
fn gate_after(outcome: Option<&Value>) -> &'static str {
    match is(outcome, "none") {
        true => "return-refund-declined",
        false => "return-refund-released",
    }
}

/// `OPERATIONS_ATTENTION_REALTIME_TOPIC`, the one topic of the queue.
pub const ATTENTION_TOPIC: &str = "platform-operations:admin:operations-attention";
/// The queue source the services wrap this projection's handlers with.
pub const ATTENTION_SOURCE: &str = "support-request-deadline";

/// `platformOperationsRealtimeTopicPolicyManifest`'s one policy,
/// `platform-operations-attention`.
pub fn attention_topic(topic: &str) -> bool {
    topic == ATTENTION_TOPIC
}

/// `createOperationsAttentionInvalidationPatch` for this projection: it names
/// only the source, never the case, so it is the same for every fact.
pub fn invalidation() -> Value {
    json!({
        "kind": "projection.patch",
        "context": "platform-operations",
        "projection": PROJECTION,
        "topics": [ATTENTION_TOPIC],
        "changes": [{
            "op": "summary",
            "entity": "platformOperations.operationsAttention",
            "id": ATTENTION_SOURCE,
            "value": { "source": ATTENTION_SOURCE },
        }],
    })
}

/// The typed-id prefixes `deriveDisplayReference` accepts and their display form.
const DISPLAY_PREFIXES: [(&str, &str); 5] = [
    ("ord", "ORD"),
    ("shp", "SHP"),
    ("pyo", "PYO"),
    ("sup", "SUP"),
    ("wad", "WAD"),
];
/// The suffix the incumbent tries first. A collision on it raises 23505 inside
/// the projection transaction, so the incumbent's retries with ten and twelve
/// characters run in an aborted transaction and fail (25P02): both sides
/// quarantine the stream, and this port never retries.
const DISPLAY_SUFFIX: usize = 8;

/// `deriveDisplayReferenceOrRaw(id, { suffixLength: 8 })`: the display prefix
/// and the last eight characters of the upper-cased ULID, or the id itself
/// where it is not a typed ULID with a display prefix.
pub fn display_reference(id: &str) -> String {
    let parts: Vec<&str> = id.split('_').collect();
    let [prefix, ulid] = parts.as_slice() else {
        return id.to_owned();
    };
    let Some((_, display)) = DISPLAY_PREFIXES.iter().find(|(p, _)| p == prefix) else {
        return id.to_owned();
    };
    // `String.prototype.toUpperCase`, whose full mapping Rust shares.
    let upper = ulid.to_uppercase();
    let crockford = |b: u8| b.is_ascii_digit() || (b.is_ascii_uppercase() && !b"ILOU".contains(&b));
    if upper.len() != 26 || !upper.bytes().all(crockford) {
        return id.to_owned();
    }
    format!("{display}-{}", &upper[26 - DISPLAY_SUFFIX..])
}

/// A statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Clone, Debug, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// A fact this port does not write.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The incumbent handler throws, which quarantines the stream.
    Poison,
    /// An array or object where the incumbent binds or renders a scalar, or a
    /// string where it counts or spreads. The group stalls.
    Coercion,
    /// Remedy facts to sort by a time or id that is not text. The group stalls.
    Order,
    /// Remedy facts to sort by text beyond printable ASCII. The group stalls.
    Collation,
    /// A completion time in a form this port does not read. The group stalls.
    Time,
}

/// node-postgres's `prepareValue` for a payload member: undefined and null
/// bind NULL, a string as itself, a number or boolean through `String`.
/// Arrays and objects are refused.
pub fn bind(value: Js<'_>) -> Result<Option<String>, Stop> {
    Ok(match value {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Array(_) | Value::Object(_)) => return Err(Stop::Coercion),
        Some(scalar) => Some(js::stringify(scalar)),
    })
}

/// `value ? JSON.stringify(value) : null`.
fn present(value: Js<'_>) -> Option<String> {
    value.filter(|v| truthy(Some(*v))).map(js::stringify)
}

/// `JSON.stringify(value ?? [])`.
fn or_empty(value: Js<'_>) -> Option<String> {
    Some(match value {
        Some(value) if !nullish(Some(value)) => js::stringify(value),
        _ => "[]".into(),
    })
}

/// `JSON.stringify([value])`, of a value the handler has already read into.
fn one(value: Js<'_>) -> Option<String> {
    value.map(|value| format!("[{}]", js::stringify(value)))
}

/// What a handled fact does.
#[derive(Clone, Debug, PartialEq)]
pub enum Planned {
    /// Only the attention patch.
    Nothing,
    /// One statement over the page.
    Write(Statement),
    /// A remedy fact, which reads the page of this case first (`LOAD_SQL`) and
    /// then writes what [`over`] decides.
    Page(Option<String>),
}

/// The incumbent's write for a handled fact, `None` for another type.
pub fn plan(row: &Fact) -> Result<Option<Planned>, Stop> {
    let kind = row.kind.as_str();
    if !EVENT_TYPES.contains(&kind) {
        return Ok(None);
    }
    if !row.payload.is_object() {
        return Err(Stop::Data);
    }
    let of = |name: &str| row.payload.get(name);
    let id = || bind(of("supportRequestId"));
    let binds = |names: &[&str]| -> Result<Vec<Option<String>>, Stop> {
        names.iter().map(|name| bind(of(name))).collect()
    };
    let write = |sql, values| Ok(Some(Planned::Write(Statement { sql, values })));
    match kind {
        COVERAGE_REQUESTED => Ok(Some(Planned::Nothing)),
        OPENED => {
            let mut values = binds(&[
                "supportRequestId",
                "orderId",
                "buyerAccountId",
                "sellerAccountId",
                "flowType",
                "status",
                "priority",
                "openedByAccountId",
                "openedByRole",
                "openedAt",
                "sellerResponseDueAt",
                "supportReviewDueAt",
                "sellerConditionAttestationDueAt",
            ])?;
            values.push(or_empty(of("orderReturnContext")));
            values.push(present(of("returnInvestigation")));
            values.push(of("checklist").map(js::stringify));
            // An id that is not text derives nothing and is its own reference.
            values.push(match of("supportRequestId") {
                Some(Value::String(id)) => Some(display_reference(id)),
                other => bind(other)?,
            });
            write(OPENED_SQL, values)
        }
        EVIDENCE => {
            let evidence = of("evidence");
            let at = member(evidence, "submittedAt")?;
            write(
                EVIDENCE_SQL,
                vec![
                    id()?,
                    bind(of("status"))?,
                    bind(of("priority"))?,
                    bind(at)?,
                    bind(of("sellerConditionAttestationDueAt"))?,
                    present(of("returnInvestigation")),
                    of("updatedChecklist").map(js::stringify),
                    one(evidence),
                ],
            )
        }
        AFFECTED => write(AFFECTED_SQL, vec![id()?, or_empty(of("affectedLineItems"))]),
        RESPONSE => {
            let response = of("response");
            let at = member(response, "submittedAt")?;
            write(
                RESPONSE_SQL,
                vec![
                    id()?,
                    bind(of("status"))?,
                    bind(at)?,
                    one(response),
                    present(of("offer")),
                ],
            )
        }
        OFFER_ACCEPTED | OFFER_DECLINED => {
            let offer = of("offer");
            let offer_id = member(offer, "offerId")?;
            let at = member(offer, "decidedAt")?;
            let rest = [bind(offer_id)?, bind(at)?, offer.map(js::stringify)];
            if kind == OFFER_ACCEPTED {
                write(OFFER_ACCEPTED_SQL, [vec![id()?], rest.into()].concat())
            } else {
                write(
                    OFFER_DECLINED_SQL,
                    [vec![id()?, bind(of("status"))?], rest.into()].concat(),
                )
            }
        }
        ESCALATED => write(
            ESCALATED_SQL,
            binds(&[
                "supportRequestId",
                "escalatedAt",
                "escalatedByAccountId",
                "escalatedByRole",
                "reason",
            ])?,
        ),
        RESOLVED => {
            let resolution = resolution::normalize(of("resolution"), of("flowType"))?;
            let gate = is(resolution.get("resolutionType"), "return-for-refund")
                .then(|| "awaiting-return-delivery".to_owned());
            write(
                RESOLVED_SQL,
                vec![
                    id()?,
                    bind(resolution.get("resolvedAt"))?,
                    Some(js::stringify(&resolution)),
                    bind(of("autoCloseDueAt"))?,
                    gate,
                ],
            )
        }
        CLOSED => write(CLOSED_SQL, binds(&["supportRequestId", "closedAt"])?),
        CANCELLED => write(
            CANCELLED_SQL,
            binds(&["supportRequestId", "cancelledAt", "reason"])?,
        ),
        RESPONSE_REMINDER => write(
            RESPONSE_REMINDER_SQL,
            binds(&["supportRequestId", "remindedAt"])?,
        ),
        REVIEW_REMINDER => write(
            REVIEW_REMINDER_SQL,
            binds(&["supportRequestId", "remindedAt"])?,
        ),
        RETURN_DELIVERED => write(
            RETURN_DELIVERED_SQL,
            binds(&[
                "supportRequestId",
                "deliveredAt",
                "returnRefundReleaseDueAt",
            ])?,
        ),
        RETURN_DISPUTED => write(
            RETURN_DISPUTED_SQL,
            binds(&["supportRequestId", "disputedAt"])?,
        ),
        RETURN_DECIDED => write(
            RETURN_DECIDED_SQL,
            vec![id()?, Some(gate_after(of("outcome")).to_owned())],
        ),
        RETURN_RELEASED => write(RETURN_RELEASED_SQL, vec![id()?]),
        _ => Ok(Some(Planned::Page(id()?))),
    }
}

/// A remedy fact's write over the page it read, or none where the fact is not
/// about that page's remedy.
pub fn over(row: &Fact, page: &Map<String, Value>) -> Result<Option<Statement>, Stop> {
    remedy::decide(&row.kind, Some(&row.payload), page)
}
