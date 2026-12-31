//! The four Marketplace seller-metrics source groups over Ordering,
//! Fulfillment, Support and Payments facts: fenced passes under each group's lease,
//! replay-only recovery and the operator's blocked-stream retry. No
//! bootstrap, wake or readiness. Each fact becomes the statement of the
//! incumbent `buildSellerMetrics*SourceProjectionHandlers`, with the values
//! node-postgres would bind, followed by `refreshSellerBehavioralMetrics`
//! where the incumbent calls it. See the README for what it does not cover.
use chase_sets_payment_dispute_report_runner as disputes;
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

pub mod policy;
#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

/// One of the four seller-metrics source groups, which the native host and
/// the leased entry points select by value.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Group {
    Orders,
    Shipments,
    Support,
    Disputes,
}

pub const ORDER_CREATED: &str = "ordering.order.created";
pub const ORDER_CANCELLED: &str = "ordering.order.cancelled";
pub const ORDER_READY: &str = "ordering.order.ready-for-fulfillment-recorded";
pub const SHIPMENT_CREATED: &str = "fulfillment.shipment.created";
pub const SHIPMENT_DISPATCHED: &str = "fulfillment.shipment.dispatched";
pub const SUPPORT_RESOLVED: &str = "support.support-request.resolved";

/// Each manifest subscription's event types, in the order the page binds.
pub const ORDER_TYPES: [&str; 3] = [ORDER_CREATED, ORDER_CANCELLED, ORDER_READY];
pub const SHIPMENT_TYPES: [&str; 2] = [SHIPMENT_CREATED, SHIPMENT_DISPATCHED];
pub const SUPPORT_TYPES: [&str; 1] = [SUPPORT_RESOLVED];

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
        rejected: "seller metrics source mutation rejected",
        interrupted: "seller metrics source transaction interrupted",
    }
}

/// `marketplace-seller-metrics-order-source-projection`. It owns the order
/// sources and the summary pages; every group refreshes the summaries.
pub const ORDER_REPLAY: Replay = replay(
    "marketplace.seller-metrics-order-source-projection",
    "marketplace-seller-metrics-order-source-projection",
    "ordering",
    1,
    "marketplace-seller-metrics-order-source-projection:ordering:v1",
    "projection-group:marketplace.marketplace-seller-metrics-order-source-projection",
    &ORDER_TYPES,
);
pub const SHIPMENT_REPLAY: Replay = replay(
    "marketplace.seller-metrics-shipment-source-projection",
    "marketplace-seller-metrics-shipment-source-projection",
    "fulfillment",
    1,
    "marketplace-seller-metrics-shipment-source-projection:fulfillment:v1",
    "projection-group:marketplace.marketplace-seller-metrics-shipment-source-projection",
    &SHIPMENT_TYPES,
);
pub const SUPPORT_REPLAY: Replay = replay(
    "marketplace.seller-metrics-support-source-projection",
    "marketplace-seller-metrics-support-source-projection",
    "platform-operations",
    2,
    "marketplace-seller-metrics-support-source-projection:platform-operations:v2",
    "projection-group:marketplace.marketplace-seller-metrics-support-source-projection",
    &SUPPORT_TYPES,
);

/// The disputes of payments, for the time an order was held by one.
pub const DISPUTE_REPLAY: Replay = replay(
    "marketplace.seller-metrics-payment-dispute-source-projection",
    "marketplace-seller-metrics-payment-dispute-source-projection",
    "payments",
    1,
    "marketplace-seller-metrics-payment-dispute-source-projection:payments:v1",
    "projection-group:marketplace.marketplace-seller-metrics-payment-dispute-source-projection",
    &disputes::EVENT_TYPES,
);

pub const ORDER_CREATED_SQL: &str = r#"INSERT INTO marketplace_seller_metrics_order_sources (
           order_id,
           seller_account_id,
           created_at,
           ready_for_fulfillment_at,
           cancelled_at,
           cancellation_reason,
           updated_at
         ) VALUES ($1, $2, $3, NULL, NULL, NULL, $3)
         ON CONFLICT (order_id) DO UPDATE SET
           seller_account_id = EXCLUDED.seller_account_id,
           updated_at = EXCLUDED.updated_at"#;

pub const ORDER_READY_SQL: &str = r#"UPDATE marketplace_seller_metrics_order_sources
         SET ready_for_fulfillment_at = $2,
             updated_at = $2
         WHERE order_id = $1
         RETURNING seller_account_id"#;

pub const ORDER_CANCELLED_SQL: &str = r#"UPDATE marketplace_seller_metrics_order_sources
         SET cancelled_at = $2,
             cancellation_reason = $3,
             updated_at = $2
         WHERE order_id = $1
         RETURNING seller_account_id"#;

pub const SHIPMENT_CREATED_SQL: &str = r#"INSERT INTO marketplace_seller_metrics_shipment_sources (
           shipment_id,
           order_id,
           seller_account_id,
           created_at,
           dispatched_at,
           updated_at
         ) VALUES ($1, $2, $3, $4, NULL, $4)
         ON CONFLICT (shipment_id) DO UPDATE SET
           order_id = EXCLUDED.order_id,
           seller_account_id = EXCLUDED.seller_account_id,
           updated_at = EXCLUDED.updated_at"#;

pub const SHIPMENT_DISPATCHED_SQL: &str = r#"UPDATE marketplace_seller_metrics_shipment_sources
         SET dispatched_at = $2,
             updated_at = $2
         WHERE shipment_id = $1
         RETURNING seller_account_id"#;

pub const SUPPORT_RESOLVED_SQL: &str = r#"INSERT INTO marketplace_seller_metrics_support_request_sources (
           support_request_id,
           order_id,
           seller_account_id,
           resolution_type,
           flow_type,
           responsibility,
           resolved_at,
           updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $7)
         ON CONFLICT (support_request_id) DO UPDATE SET
           order_id = EXCLUDED.order_id,
           seller_account_id = EXCLUDED.seller_account_id,
           resolution_type = EXCLUDED.resolution_type,
           flow_type = EXCLUDED.flow_type,
           responsibility = EXCLUDED.responsibility,
           resolved_at = EXCLUDED.resolved_at,
           updated_at = EXCLUDED.updated_at"#;

/// The sellers of a dispute's orders that have a summary, each with the time to compute it for. A
/// report can come late, and the window never moves back for one.
pub const DISPUTED_SELLERS_SQL: &str = r#"SELECT source.seller_account_id,
                to_char(GREATEST($2::timestamptz, MAX(summary.computed_at)) AT TIME ZONE 'UTC',
                        'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS now
         FROM marketplace_seller_metrics_order_sources AS source
         JOIN marketplace_seller_metrics_summary_pages AS summary USING (seller_account_id)
         WHERE source.order_id = ANY($1)
         GROUP BY source.seller_account_id
         ORDER BY source.seller_account_id"#;

/// `refreshSellerBehavioralMetrics`' three reads and its upsert.
pub const ORDER_COUNTS_SQL: &str = r#"SELECT
       COUNT(*)::int AS orders_created_count,
       COUNT(*) FILTER (
         WHERE cancellation_reason = $4
           AND NOT EXISTS (
           SELECT 1 FROM marketplace_seller_metrics_payment_disputes AS dispute
           WHERE dispute.order_id = o.order_id
             AND dispute.disputed_at <= o.cancelled_at
             AND (dispute.state <> 'won' OR o.cancelled_at < dispute.ended_at)
         )
       )::int AS seller_cancelled_count
     FROM marketplace_seller_metrics_order_sources AS o
     WHERE seller_account_id = $1
       AND created_at >= $2::timestamptz - make_interval(days => $3)"#;

pub const SHIPMENT_COUNTS_SQL: &str = r#"SELECT
       COUNT(*)::int AS shipments_dispatched_count,
       COUNT(*) FILTER (
         WHERE o.ready_for_fulfillment_at IS NOT NULL
           AND s.dispatched_at <= GREATEST(o.ready_for_fulfillment_at, held.ended_at) + make_interval(hours => $4)
       )::int AS shipments_on_time_count
     FROM marketplace_seller_metrics_shipment_sources s
     LEFT JOIN marketplace_seller_metrics_order_sources o ON o.order_id = s.order_id
     LEFT JOIN LATERAL (
       SELECT MAX(dispute.ended_at) AS ended_at
       FROM marketplace_seller_metrics_payment_disputes AS dispute
       WHERE dispute.order_id = s.order_id
         AND dispute.state = 'won'
         AND dispute.disputed_at IS NOT NULL
         AND dispute.ended_at <= s.dispatched_at
     ) AS held ON true
     WHERE s.seller_account_id = $1
       AND s.dispatched_at IS NOT NULL
       AND s.dispatched_at >= $2::timestamptz - make_interval(days => $3)"#;

pub const SUPPORT_COUNTS_SQL: &str = r#"SELECT
       COUNT(*)::int AS resolved_count,
       COUNT(DISTINCT order_id)::int AS resolved_order_count,
       COUNT(DISTINCT order_id) FILTER (WHERE responsibility = 'seller')::int AS seller_responsible_order_count,
       COUNT(*) FILTER (WHERE responsibility IS NULL)::int AS missing_responsibility_count
     FROM marketplace_seller_metrics_support_request_sources
     WHERE seller_account_id = $1
       AND resolved_at IS NOT NULL
       AND resolved_at >= $2::timestamptz - make_interval(days => $3)"#;

pub const SUMMARY_SQL: &str = r#"INSERT INTO marketplace_seller_metrics_summary_pages (
       seller_account_id,
       window_days,
       orders_created_count,
       seller_cancelled_count,
       cancellation_rate,
       shipments_dispatched_count,
       shipments_on_time_count,
       on_time_shipment_rate,
       disputes_resolved_count,
       disputes_against_seller_count,
       dispute_rate,
       missing_responsibility_count,
       computed_at,
       updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $13)
     ON CONFLICT (seller_account_id) DO UPDATE SET
       window_days = EXCLUDED.window_days,
       orders_created_count = EXCLUDED.orders_created_count,
       seller_cancelled_count = EXCLUDED.seller_cancelled_count,
       cancellation_rate = EXCLUDED.cancellation_rate,
       shipments_dispatched_count = EXCLUDED.shipments_dispatched_count,
       shipments_on_time_count = EXCLUDED.shipments_on_time_count,
       on_time_shipment_rate = EXCLUDED.on_time_shipment_rate,
       disputes_resolved_count = EXCLUDED.disputes_resolved_count,
       disputes_against_seller_count = EXCLUDED.disputes_against_seller_count,
       dispute_rate = EXCLUDED.dispute_rate,
       missing_responsibility_count = EXCLUDED.missing_responsibility_count,
       computed_at = EXCLUDED.computed_at,
       updated_at = EXCLUDED.updated_at"#;

/// `SELLER_CAUSED_CANCELLATION_REASON`.
pub const SELLER_CANCELLED: &str = "seller-cancelled";
/// `SELLER_METRICS_RESPONSIBILITY_VALUES`.
pub const RESPONSIBILITIES: [&str; 6] = [
    "seller",
    "buyer",
    "carrier",
    "platform",
    "shared",
    "undetermined",
];

#[derive(Debug, PartialEq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// The handler throws, which quarantines the stream.
    Poison,
    /// A member node-postgres would send as JSON or an array literal. This
    /// port does not reproduce that text and stalls instead.
    Bind(&'static str),
}

/// The value the incumbent passes as `now` to the summary recompute: the
/// bound text, and the JavaScript value itself when it is a string (the
/// policy window parses it with `Date.parse`).
#[derive(Debug, PartialEq)]
pub struct Now {
    pub text: Option<String>,
    pub string: Option<String>,
}

#[derive(Debug, PartialEq)]
pub enum Refresh {
    /// No recompute (`fulfillment.shipment.created`).
    None,
    /// Recompute for this bound seller id.
    Seller(Option<String>),
    /// Recompute for the `seller_account_id` the write returns, if any.
    Returned,
}

#[derive(Debug, PartialEq)]
pub struct Step {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
    pub refresh: Refresh,
    pub now: Now,
}

/// The step for a fact of the order, shipment and support groups, or `None` for a type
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
    let now = |key| -> Result<Now, Stop> {
        Ok(Now {
            text: bind(data, key)?,
            string: data.get(key).and_then(Value::as_str).map(str::to_owned),
        })
    };
    Ok(Some(match row.kind.as_str() {
        ORDER_CREATED => {
            let seller = b("sellerAccountId")?;
            Step {
                sql: ORDER_CREATED_SQL,
                values: vec![b("orderId")?, seller.clone(), Some(row.recorded_at.clone())],
                refresh: Refresh::Seller(seller),
                now: Now {
                    text: Some(row.recorded_at.clone()),
                    string: Some(row.recorded_at.clone()),
                },
            }
        }
        ORDER_READY => {
            let at = now("readyForFulfillmentAt")?;
            Step {
                sql: ORDER_READY_SQL,
                values: vec![b("orderId")?, at.text.clone()],
                refresh: Refresh::Returned,
                now: at,
            }
        }
        ORDER_CANCELLED => {
            let at = now("cancelledAt")?;
            Step {
                sql: ORDER_CANCELLED_SQL,
                values: vec![b("orderId")?, at.text.clone(), b("reason")?],
                refresh: Refresh::Returned,
                now: at,
            }
        }
        SHIPMENT_CREATED => Step {
            sql: SHIPMENT_CREATED_SQL,
            values: vec![
                b("shipmentId")?,
                b("orderId")?,
                b("sellerAccountId")?,
                b("createdAt")?,
            ],
            refresh: Refresh::None,
            now: Now {
                text: None,
                string: None,
            },
        },
        SHIPMENT_DISPATCHED => {
            let at = now("dispatchedAt")?;
            Step {
                sql: SHIPMENT_DISPATCHED_SQL,
                values: vec![b("shipmentId")?, at.text.clone()],
                refresh: Refresh::Returned,
                now: at,
            }
        }
        _ => support(data)?,
    }))
}

/// `support.support-request.resolved`. Reading a member of a null or missing
/// `resolution` throws; any other non-object reads every member as undefined.
fn support(data: &Map<String, Value>) -> Result<Step, Stop> {
    let empty = Map::new();
    let resolution = match data.get("resolution") {
        None | Some(Value::Null) => return Err(Stop::Poison),
        Some(Value::Object(resolution)) => resolution,
        Some(_) => &empty,
    };
    // normalizeConsumedResponsibility runs before any bind.
    let responsibility = match resolution.get("responsibility") {
        Some(Value::String(value)) if RESPONSIBILITIES.contains(&value.as_str()) => {
            Some(value.clone())
        }
        _ => None,
    };
    let seller = bind(data, "sellerAccountId")?;
    let resolved_at = Now {
        text: bind(resolution, "resolvedAt")?,
        string: resolution
            .get("resolvedAt")
            .and_then(Value::as_str)
            .map(str::to_owned),
    };
    Ok(Step {
        sql: SUPPORT_RESOLVED_SQL,
        values: vec![
            bind(data, "supportRequestId")?,
            bind(data, "orderId")?,
            seller.clone(),
            bind(resolution, "resolutionType")?,
            bind(data, "flowType")?,
            responsibility,
            resolved_at.text.clone(),
        ],
        refresh: Refresh::Seller(seller),
        now: resolved_at,
    })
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

/// The counts the recompute reads, as `::int`.
#[derive(Debug, Default, Clone, Copy, PartialEq)]
pub struct Counts {
    pub orders_created: i32,
    pub seller_cancelled: i32,
    pub shipments_dispatched: i32,
    pub shipments_on_time: i32,
    pub resolved: i32,
    pub resolved_orders: i32,
    pub seller_responsible_orders: i32,
    pub missing_responsibility: i32,
}

/// The summary upsert's thirteen values, or `None` where the incumbent throws
/// on its double-count guard.
pub fn summary(
    seller: &str,
    window_days: i64,
    counts: &Counts,
    now: &str,
) -> Option<Vec<Option<String>>> {
    if counts.seller_responsible_orders > counts.resolved_orders {
        return None;
    }
    let n = |v: i32| Some(v.to_string());
    Some(vec![
        Some(seller.to_owned()),
        Some(window_days.to_string()),
        n(counts.orders_created),
        n(counts.seller_cancelled),
        rate(counts.seller_cancelled, counts.orders_created),
        n(counts.shipments_dispatched),
        n(counts.shipments_on_time),
        rate(counts.shipments_on_time, counts.shipments_dispatched),
        n(counts.resolved),
        n(counts.seller_responsible_orders),
        rate(counts.seller_responsible_orders, counts.orders_created),
        n(counts.missing_responsibility),
        Some(now.to_owned()),
    ])
}

/// `rate`: `(numerator / denominator).toFixed(4)` when the denominator is
/// positive, else null.
pub fn rate(numerator: i32, denominator: i32) -> Option<String> {
    (denominator > 0).then(|| js::to_fixed_4(f64::from(numerator) / f64::from(denominator)))
}
