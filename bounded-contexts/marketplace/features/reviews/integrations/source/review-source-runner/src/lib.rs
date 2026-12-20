//! The three Marketplace review source groups over Ordering, Fulfillment and
//! Support facts: fenced passes under each group's lease, replay-only
//! recovery and the operator's blocked-stream retry. No bootstrap, wake or
//! readiness. Each fact becomes the statement of the incumbent
//! `buildReview*SourceProjectionHandlers`, with the values node-postgres
//! would bind, followed by `syncReviewEligibilityForOrder` (and its
//! review-opportunity notification) where the incumbent calls it. See the
//! README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

pub mod eligibility;
pub mod notify;
#[cfg(feature = "native-postgres")]
pub mod postgres;
pub mod remedy;
pub mod sql;
#[cfg(test)]
mod tests;
pub mod time;

pub use sql::*;

/// One of the three review source groups, which the native host and the
/// leased entry points select by value.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Group {
    Orders,
    Shipments,
    Support,
}

pub const ORDER_CREATED: &str = "ordering.order.created";
pub const ORDER_PENDING: &str = "ordering.order.pending-payment-recorded";
pub const ORDER_CANCELLED: &str = "ordering.order.cancelled";
pub const ORDER_READY: &str = "ordering.order.ready-for-fulfillment-recorded";
pub const SHIPMENT_CREATED: &str = "fulfillment.shipment.created";
pub const SHIPMENT_DISPATCHED: &str = "fulfillment.shipment.dispatched";
pub const SHIPMENT_DELIVERED: &str = "fulfillment.shipment.delivered";
pub const SHIPMENT_RETURNED: &str = "fulfillment.shipment.returned";
pub const SHIPMENT_EXCEPTION: &str = "fulfillment.shipment.exception-raised";
pub const SUPPORT_OPENED: &str = "support.support-request.opened";
pub const SUPPORT_RESOLVED: &str = "support.support-request.resolved";
pub const SUPPORT_CANCELLED: &str = "support.support-request.cancelled";
pub const REMEDY_AUTHORIZED: &str = "support.support-request.remedy-authorized.v1";

/// Each manifest subscription's event types, in the order the page binds.
pub const ORDER_TYPES: [&str; 4] = [ORDER_CREATED, ORDER_PENDING, ORDER_CANCELLED, ORDER_READY];
pub const SHIPMENT_TYPES: [&str; 5] = [
    SHIPMENT_CREATED,
    SHIPMENT_DISPATCHED,
    SHIPMENT_DELIVERED,
    SHIPMENT_RETURNED,
    SHIPMENT_EXCEPTION,
];
pub const SUPPORT_TYPES: [&str; 4] = [
    SUPPORT_OPENED,
    SUPPORT_RESOLVED,
    SUPPORT_CANCELLED,
    REMEDY_AUTHORIZED,
];

const fn replay(
    subscription: &'static str,
    projection: &'static str,
    source: &'static str,
    version: i32,
    checkpoint: &'static str,
    lease: &'static str,
    event_types: &'static [&'static str],
) -> Replay {
    Replay {
        subscription,
        projection,
        source,
        target: "marketplace",
        version,
        revision: 1,
        checkpoint,
        lease,
        event_types,
        checkpoint_stride: NonZeroUsize::new(100).unwrap(),
        cascades: Cascades::Disabled,
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        transaction_seconds: None,
        pass_timeout: Duration::from_secs(40),
        rejected: "review source mutation rejected",
        interrupted: "review source transaction interrupted",
    }
}

/// `marketplace-review-order-source-projection`.
pub const ORDER_REPLAY: Replay = replay(
    "marketplace.review-order-source-projection",
    "marketplace-review-order-source-projection",
    "ordering",
    1,
    "marketplace-review-order-source-projection:ordering:v1",
    "projection-group:marketplace.marketplace-review-order-source-projection",
    &ORDER_TYPES,
);
/// `marketplace-review-shipment-source-projection`.
pub const SHIPMENT_REPLAY: Replay = replay(
    "marketplace.review-shipment-source-projection",
    "marketplace-review-shipment-source-projection",
    "fulfillment",
    1,
    "marketplace-review-shipment-source-projection:fulfillment:v1",
    "projection-group:marketplace.marketplace-review-shipment-source-projection",
    &SHIPMENT_TYPES,
);
/// `marketplace-review-support-source-projection`, which owns the
/// eligibility pages every group rewrites.
pub const SUPPORT_REPLAY: Replay = replay(
    "marketplace.review-support-source-projection",
    "marketplace-review-support-source-projection",
    "platform-operations",
    2,
    "marketplace-review-support-source-projection:platform-operations:v2",
    "projection-group:marketplace.marketplace-review-support-source-projection",
    &SUPPORT_TYPES,
);

/// Each group's `ownedTables`. Every reset is replay-only.
pub const OWNED_TABLES: [(&str, &str); 3] = [
    (
        "marketplace-review-order-source-projection",
        "marketplace_review_order_sources",
    ),
    (
        "marketplace-review-shipment-source-projection",
        "marketplace_review_shipment_sources",
    ),
    (
        "marketplace-review-support-source-projection",
        "marketplace_review_eligibility_pages",
    ),
];

/// Every table the groups write: the four sources and the shared
/// eligibility pages.
pub const WRITTEN_TABLES: [&str; 5] = [
    "marketplace_review_order_sources",
    "marketplace_review_shipment_sources",
    "marketplace_review_support_request_sources",
    "marketplace_review_remedy_sources",
    "marketplace_review_eligibility_pages",
];

/// The written tables whose `review_opportunity_changed` trigger marks the
/// order in `OPPORTUNITY_WORK` in the same statement, with the writer's
/// privileges, so the runner's role needs that table too.
pub const TRIGGERED_TABLES: [&str; 2] = [
    "marketplace_review_order_sources",
    "marketplace_review_eligibility_pages",
];
pub const OPPORTUNITY_WORK: &str = "marketplace_review_opportunity_work";

/// The two directions a support request can hold.
pub const DIRECTIONS: [&str; 2] = ["buyer-to-seller", "seller-to-buyer"];

#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The handler throws, which quarantines the stream.
    Poison,
    /// A member node-postgres would send as JSON or an array literal, or a
    /// non-string order id or time the eligibility sync would use. This port
    /// does not reproduce what the incumbent does with those and stalls.
    Bind(&'static str),
    /// A remedy time `time::parse` does not evaluate.
    Time,
}

/// What follows the statement.
#[derive(Debug, PartialEq, Eq)]
pub enum Then {
    None,
    /// `syncReviewEligibilityForOrder(db, order, at, notify)`.
    Sync {
        order: Option<String>,
        at: Option<String>,
    },
    /// `recordDeliveredShipmentReviewEligibility`: the order of a shipment
    /// stored as delivered, then the sync at the delivery time.
    Delivered {
        shipment: Option<String>,
        at: Option<String>,
    },
    /// The remedy's request's order, then the sync at the remedy time.
    Remedy {
        support: String,
        at: String,
    },
}

#[derive(Debug, PartialEq, Eq)]
pub struct Step {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
    pub then: Then,
}

/// The step for a fact of one of the three groups, or `None` for a type
/// none of their handlers take.
pub fn plan(row: &Fact) -> Result<Option<Step>, Stop> {
    if ![ORDER_TYPES.as_slice(), &SHIPMENT_TYPES, &SUPPORT_TYPES]
        .iter()
        .any(|types| types.contains(&row.kind.as_str()))
    {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    let b = |key| bind(data, key);
    // The order id and time the sync binds and parses: a string or absent.
    let sync = |order: &'static str, at: &'static str| -> Result<Then, Stop> {
        Ok(Then::Sync {
            order: text(data.get(order), order)?,
            at: text(data.get(at), at)?,
        })
    };
    let step = |sql, values, then| Ok(Some(Step { sql, values, then }));
    match row.kind.as_str() {
        ORDER_CREATED => {
            // `shippingDestinationSnapshot?.email ?? null`: a primitive or
            // array snapshot has no email.
            let email = match data.get("shippingDestinationSnapshot") {
                Some(Value::Object(snapshot)) => bind(snapshot, "email")?,
                _ => None,
            };
            let values = vec![
                b("orderId")?,
                b("buyerAccountId")?,
                b("sellerAccountId")?,
                Some(row.recorded_at.clone()),
                email,
            ];
            step(
                ORDER_CREATED_SQL,
                values,
                Then::Sync {
                    order: text(data.get("orderId"), "orderId")?,
                    at: Some(row.recorded_at.clone()),
                },
            )
        }
        ORDER_PENDING => step(
            ORDER_PENDING_SQL,
            vec![b("orderId")?, b("pendingPaymentAt")?],
            Then::None,
        ),
        ORDER_CANCELLED => step(
            ORDER_CANCELLED_SQL,
            vec![b("orderId")?, b("cancelledAt")?],
            sync("orderId", "cancelledAt")?,
        ),
        ORDER_READY => step(
            ORDER_READY_SQL,
            vec![b("orderId")?, b("readyForFulfillmentAt")?],
            Then::None,
        ),
        SHIPMENT_CREATED => step(
            SHIPMENT_CREATED_SQL,
            vec![b("shipmentId")?, b("orderId")?, b("createdAt")?],
            Then::None,
        ),
        SHIPMENT_DISPATCHED => step(
            SHIPMENT_DISPATCHED_SQL,
            vec![b("shipmentId")?, b("dispatchedAt")?],
            Then::None,
        ),
        SHIPMENT_DELIVERED => step(
            SHIPMENT_DELIVERED_SQL,
            vec![b("shipmentId")?, b("deliveredAt")?],
            Then::Delivered {
                shipment: b("shipmentId")?,
                at: text(data.get("deliveredAt"), "deliveredAt")?,
            },
        ),
        SHIPMENT_RETURNED => step(
            SHIPMENT_RETURNED_SQL,
            vec![b("shipmentId")?, b("returnedAt")?],
            Then::None,
        ),
        SHIPMENT_EXCEPTION => step(
            SHIPMENT_EXCEPTION_SQL,
            vec![b("shipmentId")?, b("raisedAt")?],
            Then::None,
        ),
        SUPPORT_OPENED => {
            // `reviewDirections?.filter(...)`: absent or null is empty, an
            // array keeps the two known strings, anything else has no filter.
            let directions: Vec<&str> = match data.get("reviewDirections") {
                None | Some(Value::Null) => Vec::new(),
                Some(Value::Array(items)) => items
                    .iter()
                    .filter_map(Value::as_str)
                    .filter(|d| DIRECTIONS.contains(d))
                    .collect(),
                Some(_) => return Err(Stop::Poison),
            };
            let directions = if directions.is_empty() {
                DIRECTIONS.to_vec()
            } else {
                directions
            };
            step(
                SUPPORT_OPENED_SQL,
                vec![
                    b("supportRequestId")?,
                    b("orderId")?,
                    b("openedAt")?,
                    Some(array_literal(&directions)),
                ],
                sync("orderId", "openedAt")?,
            )
        }
        SUPPORT_CANCELLED => step(
            SUPPORT_CANCELLED_SQL,
            vec![b("supportRequestId")?, b("orderId")?, b("cancelledAt")?],
            sync("orderId", "cancelledAt")?,
        ),
        SUPPORT_RESOLVED => {
            // Reading a member of a missing or null resolution throws; any
            // other non-object reads every member as undefined.
            let empty = Map::new();
            let resolution = match data.get("resolution") {
                None | Some(Value::Null) => return Err(Stop::Poison),
                Some(Value::Object(resolution)) => resolution,
                Some(_) => &empty,
            };
            let responsibility = resolution
                .get("responsibility")
                .and_then(Value::as_str)
                .map(str::to_owned);
            step(
                SUPPORT_RESOLVED_SQL,
                vec![
                    b("supportRequestId")?,
                    b("orderId")?,
                    responsibility,
                    bind(resolution, "resolutionType")?,
                    bind(resolution, "resolvedAt")?,
                ],
                Then::Sync {
                    order: text(data.get("orderId"), "orderId")?,
                    at: text(resolution.get("resolvedAt"), "resolvedAt")?,
                },
            )
        }
        _ => {
            let remedy = remedy::normalize(data).map_err(|refused| match refused {
                remedy::Refused::Throw => Stop::Poison,
                remedy::Refused::Time => Stop::Time,
            })?;
            step(
                REMEDY_SQL,
                vec![
                    Some(remedy.support_request_id.clone()),
                    Some(remedy.remedy_id),
                    remedy.coverage_id,
                    Some(remedy.kind),
                    Some(remedy.occurred_at.clone()),
                ],
                Then::Remedy {
                    support: remedy.support_request_id,
                    at: remedy.occurred_at,
                },
            )
        }
    }
}

/// A member as node-postgres's `prepareValue` sends it: SQL NULL for null or
/// undefined, a string as itself, and a number or boolean as its
/// `JSON.stringify` text (`String(n)` renders a finite number the same way).
/// An array (a PostgreSQL array literal) or an object (its JSON text) is
/// refused.
fn bind(data: &Map<String, Value>, key: &'static str) -> Result<Option<String>, Stop> {
    Ok(match data.get(key) {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Array(_) | Value::Object(_)) => return Err(Stop::Bind(key)),
        Some(value) => Some(js::stringify(value)),
    })
}

/// A value the sync uses as text: a string, or absent (null or undefined).
fn text(value: Option<&Value>, key: &'static str) -> Result<Option<String>, Stop> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.clone())),
        Some(_) => Err(Stop::Bind(key)),
    }
}

/// node-postgres's `arrayString` of strings: each element quoted, with `\`
/// and `"` escaped.
pub fn array_literal(items: &[&str]) -> String {
    let quoted: Vec<String> = items
        .iter()
        .map(|item| format!("\"{}\"", item.replace('\\', "\\\\").replace('"', "\\\"")))
        .collect();
    format!("{{{}}}", quoted.join(","))
}
