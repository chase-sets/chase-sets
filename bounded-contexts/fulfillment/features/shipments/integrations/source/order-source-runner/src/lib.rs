//! The leased Fulfillment order source projection replay pass, its replay-only
//! recovery and the operator's blocked-stream retry. No bootstrap, readiness or
//! serving change. A stored order fact becomes the statements of the incumbent
//! `buildFulfillmentOrderProjectionHandlers`. An order ready for fulfillment
//! also creates its shipment, and a cancelled one cancels it, as the
//! incumbent's shipment commands do. The payment fraud source runner shares the
//! cancellation. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::Value;
use shipment::{Cancel, Origin};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

pub mod admission;
pub mod creation;
pub mod payment_hold;
#[cfg(feature = "native-postgres")]
pub mod postgres;
pub mod shipment;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "fulfillment.order-source-projection";
pub const PROJECTION: &str = "fulfillment-order-source-projection";
pub const CHECKPOINT: &str = "fulfillment-order-source-projection:ordering:v1";
pub const LEASE: &str = "projection-group:fulfillment.fulfillment-order-source-projection";
pub const CREATED: &str = "ordering.order.created";
pub const PENDING_PAYMENT: &str = "ordering.order.pending-payment-recorded";
pub const CANCELLED: &str = "ordering.order.cancelled";
pub const READY: &str = "ordering.order.ready-for-fulfillment-recorded";
/// The manifest subscription's order, which the event page binds.
pub const EVENT_TYPES: [&str; 4] = [CREATED, PENDING_PAYMENT, CANCELLED, READY];
/// The group's `ownedTables`. Its reset is replay-only.
pub const OWNED_TABLES: &[&str] = &[
    "fulfillment_order_sources",
    "fulfillment_order_source_lines",
];

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "ordering",
    target: "fulfillment",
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
    rejected: "fulfillment order source mutation rejected",
    interrupted: "fulfillment order source transaction interrupted",
};

// The incumbent's statements, byte for byte.
/// A new order, or the same one again over its row, which keeps the time it was
/// first ready.
pub const CREATED_SQL: &str = r#"INSERT INTO fulfillment_order_sources (
           order_id,
           buyer_account_id,
           seller_account_id,
           shipping_option,
           shipping_destination_snapshot,
           shipping_origin_snapshot,
           shipping_plan_snapshot,
           status,
           created_at,
           updated_at,
           ready_for_fulfillment_at,
           cancelled_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending-reservation', $8, $8, NULL, NULL)
         ON CONFLICT (order_id) DO UPDATE SET
           buyer_account_id = EXCLUDED.buyer_account_id,
           seller_account_id = EXCLUDED.seller_account_id,
           shipping_option = EXCLUDED.shipping_option,
           shipping_destination_snapshot = EXCLUDED.shipping_destination_snapshot,
           shipping_origin_snapshot = EXCLUDED.shipping_origin_snapshot,
           shipping_plan_snapshot = EXCLUDED.shipping_plan_snapshot,
           status = EXCLUDED.status,
           updated_at = EXCLUDED.updated_at,
           cancelled_at = EXCLUDED.cancelled_at"#;
/// A creation replaces the order's lines.
pub const DELETE_LINES_SQL: &str = "DELETE FROM fulfillment_order_source_lines WHERE order_id = $1";
/// One line of a created order.
pub const LINE_SQL: &str = r#"INSERT INTO fulfillment_order_source_lines (
             order_id,
             line_id,
             line_index,
             catalog_catalog_item_id,
             product_id,
             item_title,
             item_subtitle,
             product_summary,
             quantity,
             card_variant
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
           ON CONFLICT (order_id, line_id) DO UPDATE SET
             line_index = EXCLUDED.line_index,
             catalog_catalog_item_id = EXCLUDED.catalog_catalog_item_id,
             product_id = EXCLUDED.product_id,
             item_title = EXCLUDED.item_title,
             item_subtitle = EXCLUDED.item_subtitle,
             product_summary = EXCLUDED.product_summary,
             quantity = EXCLUDED.quantity,
             card_variant = EXCLUDED.card_variant"#;
/// An order waiting for its payment.
pub const PENDING_PAYMENT_SQL: &str = r#"UPDATE fulfillment_order_sources
         SET status = 'pending-payment',
             updated_at = $2
         WHERE order_id = $1"#;
/// A cancelled order.
pub const CANCELLED_SQL: &str = r#"UPDATE fulfillment_order_sources
         SET status = 'cancelled',
             cancelled_at = $2,
             updated_at = $2
         WHERE order_id = $1"#;
/// An order its seller can ship.
pub const READY_SQL: &str = r#"UPDATE fulfillment_order_sources
         SET status = 'ready-for-fulfillment',
             ready_for_fulfillment_at = $2,
             updated_at = $2
         WHERE order_id = $1"#;
/// The order's shipment by its stored events, whatever its id, age or state, which
/// is how a ready order finds that it has one. The literal event type is what lets
/// `fulfillment_shipment_created_order_idx` answer it.
pub const SHIPMENT_SQL: &str = r#"SELECT payload->>'shipmentId' AS shipment_id
     FROM event_store_events
     WHERE event_type = 'fulfillment.shipment.created'
       AND payload->>'orderId' = $1
     ORDER BY global_position ASC
     LIMIT 1"#;
/// Every shipment of the order by its stored events, the first one first, which is
/// how a cancellation finds them. The same index answers it.
pub const SHIPMENTS_SQL: &str = r#"SELECT payload->>'shipmentId' AS shipment_id
     FROM event_store_events
     WHERE event_type = 'fulfillment.shipment.created'
       AND payload->>'orderId' = $1
     ORDER BY global_position ASC"#;
/// The order a shipment is created from.
pub const ORDER_SQL: &str = r#"SELECT
       order_id,
       buyer_account_id,
       seller_account_id,
       shipping_option,
       shipping_destination_snapshot,
       shipping_origin_snapshot,
       shipping_plan_snapshot,
       status
     FROM fulfillment_order_sources
     WHERE order_id = $1"#;
/// Its lines, in the order the order lists them.
pub const LINES_SQL: &str = r#"SELECT
       line_id AS order_line_id,
       catalog_catalog_item_id,
       product_id,
     item_title,
     item_subtitle,
     product_summary,
     quantity
     FROM fulfillment_order_source_lines
     WHERE order_id = $1
     ORDER BY line_index ASC, line_id ASC"#;

/// A statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// A fact this port does not apply.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The incumbent's handler or command throws, which quarantines the stream.
    Poison,
    /// An array or object where the incumbent binds or renders a scalar. The
    /// group stalls rather than guess its text.
    Coercion,
    /// A time `Date.parse` might read and this port does not evaluate. The
    /// group stalls.
    Time,
    /// The shipment is reserved for an order group, which the incumbent makes
    /// transient: the group retries the fact until the reservation settles.
    Busy,
}

/// What a fact asks of the order's shipment once its row is written.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Signal<'a> {
    /// `createShipmentForReadyOrder`.
    Ready {
        order: Option<&'a Value>,
        at: Option<&'a Value>,
    },
    /// `cancelShipmentForCancelledOrder`.
    Cancelled(Cancel<'a>),
}

/// The incumbent's step for a stored fact.
#[derive(Debug, PartialEq)]
pub struct Planned<'a> {
    pub statements: Vec<Statement>,
    pub signal: Option<Signal<'a>>,
}

/// node-postgres's `prepareValue` for a payload member: undefined and null
/// bind NULL, a string as itself, a number or boolean through `String`.
pub fn bind(value: Option<&Value>) -> Result<Option<String>, Stop> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(_) => text(value).map(Some),
    }
}

/// `String(value)` of a payload member. An array or object is refused.
pub fn text(value: Option<&Value>) -> Result<String, Stop> {
    Ok(match value {
        None => "undefined".to_owned(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(_) | Value::Object(_)) => return Err(Stop::Coercion),
        Some(scalar) => js::stringify(scalar),
    })
}

/// The incumbent's statements and signal for a handled fact, or `None` for
/// another type.
pub fn plan(row: &Fact) -> Result<Option<Planned<'_>>, Stop> {
    let kind = row.kind.as_str();
    if !EVENT_TYPES.contains(&kind) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    let order = data.get("orderId");
    let update = |sql, at: Option<&Value>| -> Result<_, Stop> {
        let values = vec![bind(order)?, bind(at)?];
        Ok(vec![Statement { sql, values }])
    };
    let (statements, signal) = match kind {
        CREATED => (created(row)?, None),
        PENDING_PAYMENT => (
            update(PENDING_PAYMENT_SQL, data.get("pendingPaymentAt"))?,
            None,
        ),
        CANCELLED => {
            let at = data.get("cancelledAt");
            let cancel = Cancel {
                order,
                at,
                reason: data.get("reason").unwrap_or(&Value::Null),
                origin: Origin::OrderCancelled,
            };
            (update(CANCELLED_SQL, at)?, Some(Signal::Cancelled(cancel)))
        }
        _ => {
            let at = data.get("readyForFulfillmentAt");
            (update(READY_SQL, at)?, Some(Signal::Ready { order, at }))
        }
    };
    Ok(Some(Planned { statements, signal }))
}

fn created(row: &Fact) -> Result<Vec<Statement>, Stop> {
    let of = |name: &str| row.payload.get(name);
    // `JSON.stringify` of undefined is undefined, which binds NULL.
    let json = |name: &str| of(name).map(js::stringify);
    let plan = match of("shippingPlanSnapshot") {
        None | Some(Value::Null) => "{}".to_owned(),
        Some(plan) => js::stringify(plan),
    };
    let order = bind(of("orderId"))?;
    let mut statements = vec![
        Statement {
            sql: CREATED_SQL,
            values: vec![
                order.clone(),
                bind(of("buyerAccountId"))?,
                bind(of("sellerAccountId"))?,
                bind(of("shippingOption"))?,
                json("shippingDestinationSnapshot"),
                json("shippingOriginSnapshot"),
                Some(plan),
                Some(row.recorded_at.clone()),
            ],
        },
        Statement {
            sql: DELETE_LINES_SQL,
            values: vec![order.clone()],
        },
    ];
    let lines = of("lines").and_then(Value::as_array).ok_or(Stop::Poison)?;
    for (index, line) in lines.iter().enumerate() {
        // Reading a member of null throws. Of another scalar it is undefined.
        if line.is_null() {
            return Err(Stop::Poison);
        }
        let of = |name: &str| bind(line.get(name));
        statements.push(Statement {
            sql: LINE_SQL,
            values: vec![
                order.clone(),
                of("lineId")?,
                Some(index.to_string()),
                of("catalogItemId")?,
                of("productId")?,
                of("itemTitle")?,
                of("itemSubtitle")?,
                of("productSummary")?,
                of("quantity")?,
                of("cardVariant")?,
            ],
        });
    }
    Ok(statements)
}
