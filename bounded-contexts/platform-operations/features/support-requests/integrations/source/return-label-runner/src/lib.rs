//! The leased support return label source projection replay pass, its
//! replay-only recovery and the operator's blocked-stream retry. No bootstrap,
//! wake or readiness. Each stored Fulfillment return shipment fact becomes the
//! statement of the incumbent `buildSupportReturnLabelSourceProjectionHandlers`,
//! with the values node-postgres would bind. See the README for what it does
//! not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "support.return-label-source-projection";
pub const PROJECTION: &str = "support-return-label-source-projection";
pub const CHECKPOINT: &str = "support-return-label-source-projection:fulfillment:v1";
pub const LEASE: &str =
    "projection-group:platform-operations.support-return-label-source-projection";
pub const REQUESTED_V1: &str = "fulfillment.return-shipment.requested.v1";
pub const REQUESTED_V2: &str = "fulfillment.return-shipment.requested.v2";
pub const LABEL_READY: &str = "fulfillment.return-shipment.label-ready.v1";
pub const LABEL_FAILED: &str = "fulfillment.return-shipment.label-purchase-failed.v1";
pub const LABEL_VOIDED: &str = "fulfillment.return-shipment.label-voided.v1";
pub const CARRIER_ACCEPTED: &str = "fulfillment.return-shipment.carrier-accepted.v1";
pub const IN_TRANSIT: &str = "fulfillment.return-shipment.in-transit-recorded.v1";
pub const DELIVERED: &str = "fulfillment.return-shipment.delivered.v1";
pub const CANCELLED: &str = "fulfillment.return-shipment.cancelled.v1";
pub const EXPIRED: &str = "fulfillment.return-shipment.expired.v1";
/// The manifest subscription's order, which the event page binds.
pub const EVENT_TYPES: [&str; 10] = [
    REQUESTED_V1,
    REQUESTED_V2,
    LABEL_READY,
    LABEL_FAILED,
    LABEL_VOIDED,
    CARRIER_ACCEPTED,
    IN_TRANSIT,
    DELIVERED,
    CANCELLED,
    EXPIRED,
];
/// The group's `ownedTables`. Its reset is replay-only.
pub const OWNED_TABLES: &[&str] = &["support_return_label_sources"];

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "fulfillment",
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
    rejected: "support return label source mutation rejected",
    interrupted: "support return label source transaction interrupted",
};

/// The incumbent's statements, byte for byte.
pub const REQUESTED_SQL: &str = "INSERT INTO support_return_label_sources (\n         support_request_id, return_shipment_id, status, label_status, cost_payer,\n         ship_by_deadline_at, return_by_deadline_at, updated_at\n       ) VALUES ($1, $2, 'requested', 'pending', $3, $4::timestamptz, $5::timestamptz, $6::timestamptz)\n       ON CONFLICT (support_request_id) DO UPDATE SET\n         return_shipment_id = EXCLUDED.return_shipment_id,\n         cost_payer = EXCLUDED.cost_payer,\n         ship_by_deadline_at = EXCLUDED.ship_by_deadline_at,\n         return_by_deadline_at = EXCLUDED.return_by_deadline_at,\n         updated_at = EXCLUDED.updated_at";
pub const ADVANCE_SQL: &str = "UPDATE support_return_label_sources SET status = $2, updated_at = $3::timestamptz\n       WHERE return_shipment_id = $1";
pub const LABEL_READY_SQL: &str = "UPDATE support_return_label_sources\n         SET status = 'ready-to-ship', label_status = 'ready', tracking_identifier = $2,\n             label_document_url = $3, postage_amount_cents = $4, postage_currency = $5,\n             failure_reason = NULL, updated_at = $6::timestamptz\n         WHERE return_shipment_id = $1";
pub const LABEL_FAILED_SQL: &str = "UPDATE support_return_label_sources\n         SET label_status = 'failed', failure_reason = $2, updated_at = $3::timestamptz\n         WHERE return_shipment_id = $1";
pub const LABEL_VOIDED_SQL: &str = "UPDATE support_return_label_sources\n         SET label_status = 'voided', label_document_url = NULL, updated_at = $2::timestamptz\n         WHERE return_shipment_id = $1";

/// One statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Debug, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// What the incumbent's handler does with a fact: each handler runs one
/// statement. None of them can throw on a parsed object payload.
#[derive(Debug, PartialEq)]
pub enum Step {
    Run(Statement),
    /// A member node-postgres would send as an array literal or an object's
    /// `JSON.stringify` text. The group stalls here rather than write a
    /// different value.
    Stall(&'static str),
}

/// `event.data` is not a JSON object. The incumbent's page read refuses such
/// a row before any handler runs, so its group stalls on it.
#[derive(Debug, PartialEq, Eq)]
pub struct NotAnObject;

/// One bind: a member sent as node-postgres sends it, or a literal.
enum Bind {
    Member(&'static str),
    Literal(&'static str),
}

/// The incumbent's step for a stored fact, or `None` for another type.
pub fn plan(row: &Fact) -> Result<Option<Step>, NotAnObject> {
    use Bind::{Literal, Member};
    let kind = row.kind.as_str();
    if !EVENT_TYPES.contains(&kind) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(NotAnObject)?;
    // `advance(returnShipmentId, status, occurredAt)`.
    let advance = |status: &'static str, at: &'static str| -> (&'static str, Vec<Bind>) {
        (
            ADVANCE_SQL,
            vec![Member("returnShipmentId"), Literal(status), Member(at)],
        )
    };
    let (sql, binds) = match kind {
        REQUESTED_V1 | REQUESTED_V2 => (
            REQUESTED_SQL,
            vec![
                Member("supportRequestId"),
                Member("returnShipmentId"),
                Member("costPayer"),
                Member("shipByDeadlineAt"),
                Member("returnByDeadlineAt"),
                Member("requestedAt"),
            ],
        ),
        LABEL_READY => (
            LABEL_READY_SQL,
            vec![
                Member("returnShipmentId"),
                Member("trackingIdentifier"),
                Member("labelDocumentUrl"),
                Member("postageAmountCents"),
                Member("postageCurrency"),
                Member("readyAt"),
            ],
        ),
        LABEL_FAILED => (
            LABEL_FAILED_SQL,
            vec![
                Member("returnShipmentId"),
                Member("failureReason"),
                Member("failedAt"),
            ],
        ),
        LABEL_VOIDED => (
            LABEL_VOIDED_SQL,
            vec![Member("returnShipmentId"), Member("voidedAt")],
        ),
        CARRIER_ACCEPTED => advance("carrier-accepted", "occurredAt"),
        IN_TRANSIT => advance("in-transit", "occurredAt"),
        DELIVERED => advance("delivered", "deliveredAt"),
        CANCELLED => advance("cancelled", "cancelledAt"),
        _ => advance("expired", "expiredAt"),
    };
    Ok(Some(
        evaluate(data, &binds)
            .map_or_else(Step::Stall, |values| Step::Run(Statement { sql, values })),
    ))
}

/// The binds in order, or the first member this port does not render.
fn evaluate(
    data: &Map<String, Value>,
    binds: &[Bind],
) -> Result<Vec<Option<String>>, &'static str> {
    binds
        .iter()
        .map(|b| match *b {
            Bind::Member(key) => bind(key, data.get(key)),
            Bind::Literal(text) => Ok(Some(text.to_owned())),
        })
        .collect()
}

/// A member as node-postgres's `prepareValue` sends it: SQL NULL for null or
/// undefined, a string as itself, and a number or boolean as its
/// `JSON.stringify` text (`String(n)` renders a finite number the same way).
/// An array (a PostgreSQL array literal) or an object (its text in jsonb key
/// order) is refused.
fn bind(key: &'static str, value: Option<&Value>) -> Result<Option<String>, &'static str> {
    Ok(match value {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Array(_) | Value::Object(_)) => return Err(key),
        Some(value) => Some(js::stringify(value)),
    })
}
