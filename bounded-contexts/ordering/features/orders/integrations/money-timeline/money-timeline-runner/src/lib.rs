//! The leased Ordering money timeline group: Payments' refund facts,
//! Platform Operations' support request lifecycle and Settlement's coverage
//! settlements into Ordering's order money pages, all three subscriptions
//! under the group's one lease in manifest order, with the group's
//! replay-only reset-and-replay recovery and the operator's blocked-stream
//! retry of any member. No bootstrap, wake or readiness. Each fact becomes the
//! incumbent `buildOrderingMoneyTimelineProjectionHandlers` handler's
//! statements, with the values node-postgres would bind.
pub const SUBSCRIPTION: &str = "ordering.order-money-timeline-projection";
pub const PROJECTION: &str = "ordering-order-money-timeline-projection";
pub const LEASE: &str = "projection-group:ordering.ordering-order-money-timeline-projection";
pub const PAYMENTS_KEY: &str = "ordering-order-money-timeline-projection:payments:v1";
pub const SUPPORT_KEY: &str = "ordering-order-money-timeline-projection:platform-operations:v1";
pub const SETTLEMENT_KEY: &str = "ordering-order-money-timeline-projection:settlement:v1";

pub const REFUND_REQUESTED: &str = "payments.refund-requested";
pub const REFUND_ISSUED: &str = "payments.refund-issued";
pub const REFUND_FAILED: &str = "payments.refund-failed";
pub const PAYMENT_REFUNDED: &str = "payments.payment-refunded";
pub const OPENED: &str = "support.support-request.opened";
pub const RESOLVED: &str = "support.support-request.resolved";
pub const RETURN_DECIDED: &str = "support.support-request.return-decided";
pub const CLOSED: &str = "support.support-request.closed";
pub const CANCELLED: &str = "support.support-request.cancelled";
pub const COVERAGE_SETTLED: &str = "settlement.protection-coverage.settled.v1";

pub const PAYMENTS_EVENT_TYPES: [&str; 4] = [
    REFUND_REQUESTED,
    REFUND_ISSUED,
    REFUND_FAILED,
    PAYMENT_REFUNDED,
];
pub const SUPPORT_EVENT_TYPES: [&str; 5] = [OPENED, RESOLVED, RETURN_DECIDED, CLOSED, CANCELLED];
pub const SETTLEMENT_EVENT_TYPES: [&str; 1] = [COVERAGE_SETTLED];
/// The subscriptions' manifest orders.
pub const PAYMENTS_ORDER: u32 = 74;
pub const SUPPORT_ORDER: u32 = 75;
pub const SETTLEMENT_ORDER: u32 = 76;
/// The group's `ownedTables`. Its reset is replay-only, so none is truncated.
pub const OWNED_TABLES: [&str; 4] = [
    "ordering_order_refund_timeline_pages",
    "ordering_order_refund_totals",
    "ordering_order_support_money_pages",
    "ordering_order_hold_reconciliations",
];

/// The incumbent's statements, verbatim, in the order the handlers appear.
pub const REQUESTED_SQL: &str = r#"INSERT INTO ordering_order_refund_timeline_pages (
             refund_id,
             order_id,
             payment_id,
             amount,
             currency_code,
             status,
             requested_at,
             issued_at,
             failed_at,
             last_stream_version
           ) VALUES ($1, $2, $3, $4, $5, 'requested', $6, NULL, NULL, $7)
           ON CONFLICT (refund_id, order_id) DO UPDATE
           SET payment_id = EXCLUDED.payment_id,
               amount = EXCLUDED.amount,
               currency_code = EXCLUDED.currency_code,
               status = EXCLUDED.status,
               requested_at = EXCLUDED.requested_at,
               issued_at = NULL,
               failed_at = NULL,
               last_stream_version = EXCLUDED.last_stream_version
           WHERE ordering_order_refund_timeline_pages.last_stream_version < EXCLUDED.last_stream_version"#;
pub const ISSUED_SQL: &str = r#"UPDATE ordering_order_refund_timeline_pages
         SET status = 'issued',
             issued_at = $2,
             failed_at = NULL,
             last_stream_version = $3
         WHERE refund_id = $1
           AND last_stream_version < $3"#;
pub const FAILED_SQL: &str = r#"UPDATE ordering_order_refund_timeline_pages
         SET status = 'failed',
             failed_at = $2,
             last_stream_version = $3
         WHERE refund_id = $1
           AND last_stream_version < $3"#;
pub const REFUNDED_SQL: &str = r#"INSERT INTO ordering_order_refund_totals (
             order_id,
             refunded_amount,
             currency_code,
             refunded_at
           ) VALUES ($1, $2, $3, $4)
           ON CONFLICT (order_id) DO UPDATE
           SET refunded_amount = EXCLUDED.refunded_amount,
               currency_code = EXCLUDED.currency_code,
               refunded_at = EXCLUDED.refunded_at
           WHERE ordering_order_refund_totals.refunded_at < EXCLUDED.refunded_at"#;
pub const OPENED_SQL: &str = r#"INSERT INTO ordering_order_support_money_pages (
           support_request_id,
           order_id,
           buyer_account_id,
           seller_account_id,
           flow_type,
           status,
           resolution_type,
           refund_amount,
           active_hold,
           opened_at,
           resolved_at,
           released_at,
           last_stream_version
         ) VALUES ($1, $2, $3, $4, $5, $6, NULL, NULL, TRUE, $7, NULL, NULL, $8)
         ON CONFLICT (support_request_id) DO UPDATE
         SET order_id = EXCLUDED.order_id,
             buyer_account_id = EXCLUDED.buyer_account_id,
             seller_account_id = EXCLUDED.seller_account_id,
             flow_type = EXCLUDED.flow_type,
             status = EXCLUDED.status,
             resolution_type = NULL,
             refund_amount = NULL,
             active_hold = TRUE,
             opened_at = EXCLUDED.opened_at,
             resolved_at = NULL,
             released_at = NULL,
             last_stream_version = EXCLUDED.last_stream_version
         WHERE ordering_order_support_money_pages.last_stream_version < EXCLUDED.last_stream_version"#;
pub const RESOLVED_SQL: &str = r#"UPDATE ordering_order_support_money_pages
         SET status = 'resolved',
             resolution_type = $2,
             refund_amount = $3,
             active_hold = $4,
             resolved_at = $5,
             released_at = CASE WHEN $4 THEN released_at ELSE $5 END,
             last_stream_version = $6
         WHERE support_request_id = $1
           AND last_stream_version < $6"#;
pub const RETURN_DECIDED_SQL: &str = r#"UPDATE ordering_order_support_money_pages
         SET refund_amount = COALESCE($2, refund_amount),
             active_hold = CASE WHEN $3 THEN FALSE ELSE active_hold END,
             released_at = CASE WHEN $3 THEN $4 ELSE released_at END,
             last_stream_version = $5
         WHERE support_request_id = $1
           AND last_stream_version < $5"#;
pub const CLOSED_SQL: &str = r#"UPDATE ordering_order_support_money_pages
         SET status = 'closed',
             active_hold = CASE
               WHEN resolution_type IN ('full-refund', 'partial-refund', 'return-for-refund', 'cancel-order')
                 THEN active_hold
               ELSE FALSE
             END,
             released_at = CASE
               WHEN resolution_type IN ('full-refund', 'partial-refund', 'return-for-refund', 'cancel-order')
                 THEN released_at
               ELSE $2
             END,
             last_stream_version = $3
         WHERE support_request_id = $1
           AND last_stream_version < $3"#;
pub const CANCELLED_SQL: &str = r#"UPDATE ordering_order_support_money_pages
         SET status = 'cancelled',
             active_hold = FALSE,
             released_at = $2,
             last_stream_version = $3
         WHERE support_request_id = $1
           AND last_stream_version < $3"#;
pub const COVERAGE_SQL: &str = r#"INSERT INTO ordering_order_hold_reconciliations (
           support_request_id,
           reconciled_at,
           last_stream_version
         ) VALUES ($1, $2, $3)
         ON CONFLICT (support_request_id) DO UPDATE
         SET reconciled_at = EXCLUDED.reconciled_at,
             last_stream_version = EXCLUDED.last_stream_version
         WHERE ordering_order_hold_reconciliations.reconciled_at < EXCLUDED.reconciled_at"#;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

const fn replay(
    source: &'static str,
    checkpoint: &'static str,
    event_types: &'static [&'static str],
) -> Replay {
    Replay {
        subscription: SUBSCRIPTION,
        projection: PROJECTION,
        source,
        target: "ordering",
        version: 1,
        revision: 1,
        checkpoint,
        lease: LEASE,
        event_types,
        checkpoint_stride: NonZeroUsize::new(100).unwrap(),
        cascades: Cascades::Disabled,
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        transaction_seconds: None,
        pass_timeout: Duration::from_secs(40),
        rejected: "money timeline mutation rejected",
        interrupted: "money timeline transaction interrupted",
    }
}

pub const PAYMENTS: Replay = replay("payments", PAYMENTS_KEY, &PAYMENTS_EVENT_TYPES);
pub const SUPPORT: Replay = replay("platform-operations", SUPPORT_KEY, &SUPPORT_EVENT_TYPES);
pub const SETTLEMENT: Replay = replay("settlement", SETTLEMENT_KEY, &SETTLEMENT_EVENT_TYPES);

/// One incumbent statement and the values node-postgres would bind: SQL NULL
/// or its text.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// A read that ends a fact before any of its statements run.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Stop {
    /// A shape this port does not bind or render (a payload that is not an
    /// object, an array or object member, a list given as a string the
    /// incumbent iterates by character, or a currency code whose case mapping
    /// is outside ASCII): the member stalls without writing.
    Stall(&'static str),
    /// A read that throws in the incumbent: both sides poison the stream.
    Throw(&'static str),
}

/// A payload member as JavaScript reads it: `None` is `undefined`.
type Read<'v> = Option<&'v Value>;

/// A property read: `undefined` on any value without it, and a TypeError on
/// null or undefined.
fn prop<'v>(value: Read<'v>, key: &str, field: &'static str) -> Result<Read<'v>, Stop> {
    match value {
        None | Some(Value::Null) => Err(Stop::Throw(field)),
        Some(Value::Object(fields)) => Ok(fields.get(key)),
        Some(_) => Ok(None),
    }
}

/// node-postgres's `prepareValue`: undefined and null are NULL, a string
/// itself, and a number or boolean its JavaScript `toString`. Arrays and
/// objects (a PostgreSQL array literal or JSON text) are not ported.
fn bind(value: Read<'_>, field: &'static str) -> Result<Option<String>, Stop> {
    Ok(match value {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Bool(b)) => Some(b.to_string()),
        Some(n @ Value::Number(_)) => Some(js::stringify(n)),
        Some(Value::Array(_) | Value::Object(_)) => return Err(Stop::Stall(field)),
    })
}

/// `currencyCode`: `String(value ?? "USD").trim().toUpperCase() || "USD"`.
/// Only ASCII case mapping is ported; an array or object is not rendered.
pub fn currency_code(value: Read<'_>) -> Result<String, Stop> {
    let text = match value {
        None | Some(Value::Null) => return Ok("USD".into()),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(n @ Value::Number(_)) => js::stringify(n),
        Some(Value::Array(_) | Value::Object(_)) => return Err(Stop::Stall("currencyCode")),
    };
    let trimmed = js::trim(&text);
    if !trimmed.is_ascii() {
        return Err(Stop::Stall("currencyCode"));
    }
    Ok(if trimmed.is_empty() {
        "USD".into()
    } else {
        trimmed.to_ascii_uppercase()
    })
}

/// A list the handler iterates with `for...of`: an array, a non-empty string
/// iterated by character (not ported), or a TypeError on anything else, including the
/// `.length` or iteration of null and undefined.
fn list<'v>(value: Read<'v>, field: &'static str) -> Result<&'v [Value], Stop> {
    match value {
        Some(Value::Array(items)) => Ok(items),
        // Iterating `""` runs no rows.
        Some(Value::String(s)) if s.is_empty() => Ok(&[]),
        Some(Value::String(_)) => Err(Stop::Stall(field)),
        _ => Err(Stop::Throw(field)),
    }
}

fn run(sql: &'static str, values: Vec<Option<String>>) -> Statement {
    Statement { sql, values }
}

/// The incumbent's handler for a fact of this group, as the statements it
/// runs in order, or None for a type the group does not handle.
pub fn plan(fact: &Fact) -> Option<Result<Vec<Statement>, Stop>> {
    let kind = fact.kind.as_str();
    if ![
        &PAYMENTS_EVENT_TYPES[..],
        &SUPPORT_EVENT_TYPES[..],
        &SETTLEMENT_EVENT_TYPES[..],
    ]
    .iter()
    .any(|types| types.contains(&kind))
    {
        return None;
    }
    let Value::Object(data) = &fact.payload else {
        return Some(Err(Stop::Stall("payload")));
    };
    let version = fact.version.to_string();
    Some(match kind {
        REFUND_REQUESTED => requested(data, &version),
        REFUND_ISSUED => keyed(ISSUED_SQL, data, "refundId", "issuedAt", &version),
        REFUND_FAILED => keyed(FAILED_SQL, data, "refundId", "failedAt", &version),
        PAYMENT_REFUNDED => refunded(data),
        OPENED => opened(data, &version),
        RESOLVED => resolved(data, &version),
        RETURN_DECIDED => return_decided(data, &version),
        CLOSED => keyed(CLOSED_SQL, data, "supportRequestId", "closedAt", &version),
        CANCELLED => keyed(
            CANCELLED_SQL,
            data,
            "supportRequestId",
            "cancelledAt",
            &version,
        ),
        _ => keyed(
            COVERAGE_SQL,
            data,
            "supportRequestId",
            "occurredAt",
            &version,
        ),
    })
}

/// One row per order id, in order. The amount is the refund's only when it
/// names exactly one order.
fn requested(data: &Map<String, Value>, version: &str) -> Result<Vec<Statement>, Stop> {
    let orders = list(data.get("orderIds"), "orderIds")?;
    let amount = if orders.len() == 1 {
        bind(data.get("amount"), "amount")?
    } else {
        None
    };
    let mut statements = Vec::with_capacity(orders.len());
    for order in orders {
        statements.push(run(
            REQUESTED_SQL,
            vec![
                bind(data.get("refundId"), "refundId")?,
                bind(Some(order), "orderIds")?,
                bind(data.get("paymentId"), "paymentId")?,
                amount.clone(),
                Some(currency_code(data.get("currencyCode"))?),
                bind(data.get("requestedAt"), "requestedAt")?,
                Some(version.to_owned()),
            ],
        ));
    }
    Ok(statements)
}

/// `refundedOrderAmounts ?? orderRefundAmounts ?? []`: one cumulative total
/// per order, in order.
fn refunded(data: &Map<String, Value>) -> Result<Vec<Statement>, Stop> {
    let nullish = |v: Read<'_>| matches!(v, None | Some(Value::Null));
    let mut amounts = data.get("refundedOrderAmounts");
    if nullish(amounts) {
        amounts = data.get("orderRefundAmounts");
    }
    let amounts: &[Value] = if nullish(amounts) {
        &[]
    } else {
        list(amounts, "refundedOrderAmounts")?
    };
    // A null entry throws when the loop reaches it, and any earlier entry
    // either runs or is rejected first: both quarantine, so it wins over a stall.
    if amounts.iter().any(Value::is_null) {
        return Err(Stop::Throw("refundedOrderAmounts"));
    }
    let mut statements = Vec::with_capacity(amounts.len());
    for entry in amounts {
        statements.push(run(
            REFUNDED_SQL,
            vec![
                bind(
                    prop(Some(entry), "orderId", "refundedOrderAmounts")?,
                    "orderId",
                )?,
                bind(
                    prop(Some(entry), "amount", "refundedOrderAmounts")?,
                    "amount",
                )?,
                Some(currency_code(data.get("currencyCode"))?),
                bind(data.get("refundedAt"), "refundedAt")?,
            ],
        ));
    }
    Ok(statements)
}

fn opened(data: &Map<String, Value>, version: &str) -> Result<Vec<Statement>, Stop> {
    let mut values = [
        "supportRequestId",
        "orderId",
        "buyerAccountId",
        "sellerAccountId",
        "flowType",
        "status",
        "openedAt",
    ]
    .into_iter()
    .map(|key| bind(data.get(key), key))
    .collect::<Result<Vec<_>, _>>()?;
    values.push(Some(version.to_owned()));
    Ok(vec![run(OPENED_SQL, values)])
}

/// The refund resolutions that keep the hold.
const REFUND_RESOLUTIONS: [&str; 4] = [
    "full-refund",
    "partial-refund",
    "return-for-refund",
    "cancel-order",
];

fn resolved(data: &Map<String, Value>, version: &str) -> Result<Vec<Statement>, Stop> {
    let resolution = data.get("resolution");
    let kind = prop(resolution, "resolutionType", "resolution")?;
    // `Set.has` matches only the same string.
    let hold = kind
        .and_then(Value::as_str)
        .is_some_and(|k| REFUND_RESOLUTIONS.contains(&k));
    Ok(vec![run(
        RESOLVED_SQL,
        vec![
            bind(data.get("supportRequestId"), "supportRequestId")?,
            bind(kind, "resolutionType")?,
            bind(
                prop(resolution, "refundAmount", "resolution")?,
                "refundAmount",
            )?,
            Some(hold.to_string()),
            bind(prop(resolution, "resolvedAt", "resolution")?, "resolvedAt")?,
            Some(version.to_owned()),
        ],
    )])
}

/// Support's decision on a return: its amount, unless it names none. One that refunds nothing
/// also ends the hold.
fn return_decided(data: &Map<String, Value>, version: &str) -> Result<Vec<Statement>, Stop> {
    let nothing = data.get("outcome").and_then(Value::as_str) == Some("none");
    let amount = match nothing {
        true => Some("0.00".to_owned()),
        false => bind(data.get("refundAmount"), "refundAmount")?,
    };
    Ok(vec![run(
        RETURN_DECIDED_SQL,
        vec![
            bind(data.get("supportRequestId"), "supportRequestId")?,
            amount,
            Some(nothing.to_string()),
            bind(data.get("decidedAt"), "decidedAt")?,
            Some(version.to_owned()),
        ],
    )])
}

/// An update or reconciliation keyed by one member, with its time member and
/// the version.
fn keyed(
    sql: &'static str,
    data: &Map<String, Value>,
    key: &'static str,
    at: &'static str,
    version: &str,
) -> Result<Vec<Statement>, Stop> {
    Ok(vec![run(
        sql,
        vec![
            bind(data.get(key), key)?,
            bind(data.get(at), at)?,
            Some(version.to_owned()),
        ],
    )])
}
