//! The leased Payments Fulfillment dispute evidence source projection replay
//! pass, its replay-only recovery and the operator's blocked-stream retry. No
//! bootstrap, wake or readiness. Each stored Fulfillment fact becomes the
//! statement of the incumbent
//! `buildPaymentsFulfillmentDisputeEvidenceProjectionHandlers`, with the values
//! node-postgres would bind. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "payments.fulfillment-dispute-evidence-source-projection";
pub const PROJECTION: &str = "payments-fulfillment-dispute-evidence-source-projection";
pub const CHECKPOINT: &str =
    "payments-fulfillment-dispute-evidence-source-projection:fulfillment:v1";
pub const LEASE: &str =
    "projection-group:payments.payments-fulfillment-dispute-evidence-source-projection";
pub const CREATED: &str = "fulfillment.shipment.created";
pub const LABELLED: &str = "fulfillment.shipment.label-attached";
pub const DISPATCHED: &str = "fulfillment.shipment.dispatched";
pub const DELIVERED: &str = "fulfillment.shipment.delivered";
pub const CANCELLED: &str = "fulfillment.shipment.cancelled";
pub const RETURNED: &str = "fulfillment.shipment.returned";
/// The manifest subscription's order, which the event page binds.
pub const EVENT_TYPES: [&str; 6] = [
    CREATED, LABELLED, DISPATCHED, DELIVERED, CANCELLED, RETURNED,
];
/// The group's `ownedTables`. Its reset is replay-only.
pub const OWNED_TABLES: &[&str] = &["payments_fulfillment_dispute_evidence_sources"];

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "fulfillment",
    target: "payments",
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
    rejected: "payments dispute evidence source mutation rejected",
    interrupted: "payments dispute evidence source transaction interrupted",
};

/// The incumbent's statements, byte for byte.
pub const UPSERT: &str = "INSERT INTO payments_fulfillment_dispute_evidence_sources (\n           shipment_id,\n           order_id,\n           buyer_account_id,\n           seller_account_id,\n           status,\n           shipping_destination_snapshot,\n           lines,\n           updated_at\n         ) VALUES ($1, $2, $3, $4, 'created', $5::jsonb, $6::jsonb, $7)\n         ON CONFLICT (shipment_id) DO UPDATE\n         SET order_id = EXCLUDED.order_id,\n             buyer_account_id = EXCLUDED.buyer_account_id,\n             seller_account_id = EXCLUDED.seller_account_id,\n             shipping_destination_snapshot = EXCLUDED.shipping_destination_snapshot,\n             lines = EXCLUDED.lines,\n             updated_at = EXCLUDED.updated_at";
pub const LABEL_SQL: &str = "UPDATE payments_fulfillment_dispute_evidence_sources\n         SET status = 'label-attached',\n             shipping_method = $2,\n             carrier_name = $3,\n             tracking_identifier = $4,\n             label_attached_at = $5,\n             updated_at = $5\n         WHERE shipment_id = $1";
pub const DISPATCH_SQL: &str = "UPDATE payments_fulfillment_dispute_evidence_sources\n         SET status = 'dispatched',\n             dispatched_at = $2,\n             updated_at = $2\n         WHERE shipment_id = $1";
pub const DELIVER_SQL: &str = "UPDATE payments_fulfillment_dispute_evidence_sources\n         SET order_id = $2,\n             buyer_account_id = $3,\n             status = 'delivered',\n             shipping_destination_snapshot = $4::jsonb,\n             tracking_identifier = COALESCE($5, tracking_identifier),\n             delivered_at = $6,\n             updated_at = $6\n         WHERE shipment_id = $1";
pub const TERMINAL_SQL: &str = "UPDATE payments_fulfillment_dispute_evidence_sources\n     SET status = $2,\n         updated_at = $3\n     WHERE shipment_id = $1";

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
    /// A scalar bind node-postgres would send as an array literal or an
    /// object's `JSON.stringify` text. The group stalls here rather than write
    /// a different value.
    Stall(&'static str),
}

/// `event.data` is not a JSON object. The incumbent's page read refuses such
/// a row before any handler runs, so its group stalls on it.
#[derive(Debug, PartialEq, Eq)]
pub struct NotAnObject;

/// One bind: a member sent as node-postgres sends it, a literal, or a
/// member's `JSON.stringify` text after `?? fallback`.
enum Bind<'a> {
    Member(&'static str),
    Literal(&'static str),
    Json(&'static str, &'a str),
}

/// The incumbent's step for a stored fact, or `None` for another type.
pub fn plan(row: &Fact) -> Result<Option<Step>, NotAnObject> {
    use Bind::{Json, Literal, Member};
    let kind = row.kind.as_str();
    if !EVENT_TYPES.contains(&kind) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(NotAnObject)?;
    let (sql, binds): (&'static str, &[Bind<'_>]) = match kind {
        CREATED => (
            UPSERT,
            &[
                Member("shipmentId"),
                Member("orderId"),
                Member("buyerAccountId"),
                Member("sellerAccountId"),
                Json("shippingDestinationSnapshot", "null"),
                Json("lines", "[]"),
                Member("createdAt"),
            ],
        ),
        LABELLED => (
            LABEL_SQL,
            &[
                Member("shipmentId"),
                Member("shippingMethod"),
                Member("carrierName"),
                Member("trackingIdentifier"),
                Member("attachedAt"),
            ],
        ),
        DISPATCHED => (
            DISPATCH_SQL,
            &[Member("shipmentId"), Member("dispatchedAt")],
        ),
        DELIVERED => (
            DELIVER_SQL,
            &[
                Member("shipmentId"),
                Member("orderId"),
                Member("buyerAccountId"),
                Json("shippingDestinationSnapshot", "null"),
                Member("trackingIdentifier"),
                Member("deliveredAt"),
            ],
        ),
        CANCELLED => (
            TERMINAL_SQL,
            &[
                Member("shipmentId"),
                Literal("cancelled"),
                Member("cancelledAt"),
            ],
        ),
        _ => (
            TERMINAL_SQL,
            &[
                Member("shipmentId"),
                Literal("returned"),
                Member("returnedAt"),
            ],
        ),
    };
    Ok(Some(
        evaluate(data, binds)
            .map_or_else(Step::Stall, |values| Step::Run(Statement { sql, values })),
    ))
}

/// The binds in order, or the first member this port does not render.
fn evaluate(
    data: &Map<String, Value>,
    binds: &[Bind<'_>],
) -> Result<Vec<Option<String>>, &'static str> {
    binds
        .iter()
        .map(|b| match *b {
            Bind::Member(key) => bind(key, data.get(key)),
            Bind::Literal(text) => Ok(Some(text.to_owned())),
            // `JSON.stringify(member ?? fallback)`: a parsed value always
            // renders, null and undefined as the fallback.
            Bind::Json(key, fallback) => Ok(Some(
                data.get(key)
                    .filter(|v| !v.is_null())
                    .map_or_else(|| fallback.to_owned(), js::stringify),
            )),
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
