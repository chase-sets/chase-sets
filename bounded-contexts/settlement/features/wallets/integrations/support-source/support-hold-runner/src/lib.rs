//! The leased Settlement support hold group: Payments' dispute, fraud and
//! refund facts, Settlement's coverage settlements and refund debits and
//! Platform Operations' support request lifecycle into
//! `settlement_support_holds` and the refunds it waits for, all three subscriptions
//! under the group's one lease in manifest order, with the group's replay-only
//! reset-and-replay recovery and the operator's blocked-stream retry of any
//! member. No bootstrap, wake or readiness.
pub const SUBSCRIPTION: &str = "settlement.support-hold-projection";
pub const PROJECTION: &str = "settlement-support-hold-projection";
pub const LEASE: &str = "projection-group:settlement.settlement-support-hold-projection";
pub const PAYMENTS_KEY: &str = "settlement-support-hold-projection:payments:v1";
pub const SETTLEMENT_KEY: &str = "settlement-support-hold-projection:settlement:v1";
pub const SUPPORT_KEY: &str = "settlement-support-hold-projection:platform-operations:v1";
pub const PAYMENTS_EVENT_TYPES: [&str; 5] = [
    DISPUTED,
    FRAUD_WARNING,
    REVIEW_OPENED,
    REVIEW_CLOSED,
    REFUNDED,
];
pub const SETTLEMENT_EVENT_TYPES: [&str; 2] = [COVERAGE_SETTLED, LEDGER_ENTRY_POSTED];
pub const SUPPORT_EVENT_TYPES: [&str; 6] = [
    OPENED,
    ESCALATED,
    RESOLVED,
    CLOSED,
    CANCELLED,
    REMEDY_RELEASED,
];
/// The subscriptions' manifest orders.
pub const PAYMENTS_ORDER: u32 = 11;
pub const SETTLEMENT_ORDER: u32 = 13;
pub const SUPPORT_ORDER: u32 = 80;
pub const OWNED_TABLES: [&str; 2] = [
    "settlement_support_holds",
    "settlement_support_hold_refunds",
];

pub const DISPUTED: &str = "payments.payment-disputed";
pub const FRAUD_WARNING: &str = "payments.payment-fraud-warning-received";
pub const REVIEW_OPENED: &str = "payments.payment-fraud-review-opened";
pub const REVIEW_CLOSED: &str = "payments.payment-fraud-review-closed";
pub const REFUNDED: &str = "payments.payment-refunded";
pub const COVERAGE_SETTLED: &str = "settlement.protection-coverage.settled.v1";
pub const LEDGER_ENTRY_POSTED: &str = "settlement.wallet.ledger-entry-posted";
pub const OPENED: &str = "support.support-request.opened";
pub const ESCALATED: &str = "support.support-request.escalated";
pub const RESOLVED: &str = "support.support-request.resolved";
pub const CLOSED: &str = "support.support-request.closed";
pub const CANCELLED: &str = "support.support-request.cancelled";
pub const REMEDY_RELEASED: &str = "support.support-request.refund-released.v1";

/// The incumbent's statements, verbatim.
pub const FRAUD_INSERT_SQL: &str = r#"INSERT INTO settlement_support_holds (
         support_request_id,
         hold_id,
         order_id,
         buyer_account_id,
         seller_account_id,
         flow_type,
         status,
         resolution_type,
         active,
         opened_at,
         updated_at,
         released_at,
         release_reason,
         last_stream_version
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, TRUE, $8, $8, NULL, NULL, $9)
       ON CONFLICT (support_request_id) DO UPDATE
       SET hold_id = EXCLUDED.hold_id,
           order_id = EXCLUDED.order_id,
           buyer_account_id = EXCLUDED.buyer_account_id,
           seller_account_id = EXCLUDED.seller_account_id,
           flow_type = EXCLUDED.flow_type,
           status = EXCLUDED.status,
           active = TRUE,
           updated_at = EXCLUDED.updated_at,
           released_at = NULL,
           release_reason = NULL,
           last_stream_version = EXCLUDED.last_stream_version
       WHERE settlement_support_holds.last_stream_version < EXCLUDED.last_stream_version"#;
pub const RELEASE_REVIEW_SQL: &str = r#"UPDATE settlement_support_holds
     SET status = 'closed',
         active = FALSE,
         updated_at = $2,
         released_at = $2,
         release_reason = 'stripe-review-approved',
         last_stream_version = $3
     WHERE support_request_id LIKE $1
       AND flow_type = 'stripe-radar-review'
       AND last_stream_version < $3"#;
pub const RELEASE_CHARGEBACK_SQL: &str = r#"UPDATE settlement_support_holds
     SET status = 'won',
         active = FALSE,
         updated_at = $2,
         released_at = $2,
         release_reason = $4,
         last_stream_version = $3
     WHERE support_request_id LIKE $1
       AND flow_type = 'stripe-chargeback'
       AND last_stream_version <= $3"#;
pub const RELEASE_WARNINGS_SQL: &str = r#"UPDATE settlement_support_holds AS warning
       SET status = 'won',
           active = FALSE,
           updated_at = $2,
           released_at = $2,
           release_reason = 'stripe-dispute-won'
       WHERE warning.order_id = $1
         AND warning.flow_type = 'stripe-early-fraud-warning'
         AND warning.active
         AND EXISTS (
           SELECT 1
           FROM settlement_support_holds AS dispute
           WHERE dispute.order_id = warning.order_id
             AND dispute.seller_account_id = warning.seller_account_id
             AND dispute.flow_type = 'stripe-chargeback'
             AND dispute.release_reason = 'stripe-dispute-won'
         )"#;
pub const REFUND_POSTED_SQL: &str = r#"INSERT INTO settlement_support_hold_refunds (posting_id, support_request_id, posted_at)
     VALUES ($1, $2, $3)
     ON CONFLICT (posting_id) DO UPDATE
     SET support_request_id = EXCLUDED.support_request_id,
         posted_at = EXCLUDED.posted_at"#;
pub const REFUND_NAMED_SQL: &str = r#"INSERT INTO settlement_support_hold_refunds (posting_id, order_id, refund_id)
             VALUES ($1, $2, $3)
             ON CONFLICT (posting_id) DO UPDATE
             SET order_id = EXCLUDED.order_id,
                 refund_id = EXCLUDED.refund_id"#;
pub const RELEASE_REFUNDED_SQL: &str = r#"UPDATE settlement_support_holds AS hold
     SET active = FALSE,
         updated_at = GREATEST(hold.updated_at, refund.posted_at),
         released_at = GREATEST(hold.updated_at, refund.posted_at),
         release_reason = CASE WHEN refund.support_request_id IS NULL THEN 'support-refund-posted' ELSE 'coverage-reconciled' END
     FROM settlement_support_hold_refunds AS refund
     WHERE (hold.support_request_id = $1 OR hold.order_id = $2)
       AND hold.active
       AND hold.resolution_type IN ('full-refund', 'partial-refund', 'return-for-refund', 'cancel-order')
       AND refund.posted_at IS NOT NULL
       AND (
         refund.support_request_id = hold.support_request_id
         OR (
           refund.order_id = hold.order_id
           AND refund.refund_id IN (
             hold.refund_id,
             'rfd_support_' || regexp_replace(hold.support_request_id, '^sup_', ''),
             CASE WHEN hold.resolution_type = 'cancel-order' THEN 'rfd_cancelled_' || regexp_replace(hold.order_id, '^ord_', '') END
           )
         )
       )"#;
pub const OPENED_SQL: &str = r#"INSERT INTO settlement_support_holds (
           support_request_id,
           hold_id,
           order_id,
           buyer_account_id,
           seller_account_id,
           flow_type,
           status,
           resolution_type,
           active,
           opened_at,
           updated_at,
           released_at,
           release_reason,
           last_stream_version
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, NULL, TRUE, $8, $8, NULL, NULL, $9)
         ON CONFLICT (support_request_id) DO UPDATE
         SET hold_id = EXCLUDED.hold_id,
             order_id = EXCLUDED.order_id,
             buyer_account_id = EXCLUDED.buyer_account_id,
             seller_account_id = EXCLUDED.seller_account_id,
             flow_type = EXCLUDED.flow_type,
             status = EXCLUDED.status,
             active = TRUE,
             updated_at = EXCLUDED.updated_at,
             released_at = NULL,
             release_reason = NULL,
             last_stream_version = EXCLUDED.last_stream_version
         WHERE settlement_support_holds.last_stream_version < EXCLUDED.last_stream_version"#;
pub const ESCALATED_SQL: &str = r#"UPDATE settlement_support_holds
         SET status = 'ready-for-support',
             updated_at = $2,
             last_stream_version = $3
         WHERE support_request_id = $1
           AND last_stream_version < $3"#;
pub const RESOLVED_SQL: &str = r#"UPDATE settlement_support_holds
         SET status = 'resolved',
             resolution_type = $2,
             active = $3,
             updated_at = $4,
             released_at = CASE WHEN $3 THEN released_at ELSE $4 END,
             release_reason = CASE WHEN $3 THEN release_reason ELSE 'support-resolved' END,
             last_stream_version = $5
         WHERE support_request_id = $1
           AND last_stream_version < $5"#;
pub const CLOSED_SQL: &str = r#"UPDATE settlement_support_holds
         SET status = 'closed',
             active = CASE
               WHEN resolution_type IN ('full-refund', 'partial-refund', 'return-for-refund', 'cancel-order') THEN active
               ELSE FALSE
             END,
             updated_at = $2,
             released_at = CASE
               WHEN resolution_type IN ('full-refund', 'partial-refund', 'return-for-refund', 'cancel-order') THEN released_at
               ELSE $2
             END,
             release_reason = CASE
               WHEN resolution_type IN ('full-refund', 'partial-refund', 'return-for-refund', 'cancel-order') THEN release_reason
               ELSE 'support-closed'
             END,
             last_stream_version = $3
         WHERE support_request_id = $1
           AND last_stream_version < $3"#;
pub const CANCELLED_SQL: &str = r#"UPDATE settlement_support_holds
         SET status = 'cancelled',
             active = FALSE,
             updated_at = $2,
             released_at = $2,
             release_reason = 'support-cancelled',
             last_stream_version = $3
         WHERE support_request_id = $1
           AND last_stream_version < $3"#;
pub const REMEDY_REFUND_SQL: &str = r#"UPDATE settlement_support_holds
           SET refund_id = $2
           WHERE support_request_id = $1"#;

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
        target: "settlement",
        version: 1,
        revision: 2,
        checkpoint,
        lease: LEASE,
        event_types,
        checkpoint_stride: NonZeroUsize::new(100).unwrap(),
        cascades: Cascades::Disabled,
        statement_seconds: NonZeroU32::new(5).unwrap(),
        idle_transaction_seconds: NonZeroU32::new(8).unwrap(),
        transaction_seconds: None,
        pass_timeout: Duration::from_secs(40),
        rejected: "support hold mutation rejected",
        interrupted: "support hold transaction interrupted",
    }
}

pub const PAYMENTS: Replay = replay("payments", PAYMENTS_KEY, &PAYMENTS_EVENT_TYPES);
pub const SETTLEMENT: Replay = replay("settlement", SETTLEMENT_KEY, &SETTLEMENT_EVENT_TYPES);
pub const SUPPORT: Replay = replay("platform-operations", SUPPORT_KEY, &SUPPORT_EVENT_TYPES);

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
    /// object, an array or object member, or orders given as a string the
    /// incumbent iterates by character): the member stalls without writing.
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
/// itself, and a number or boolean its JavaScript `toString`.
fn bind(value: Read<'_>, field: &'static str) -> Result<Option<String>, Stop> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(other) => text(Some(other), field).map(Some),
    }
}

/// `String(value)` as a template literal renders a primitive. Arrays and
/// objects are not ported.
fn text(value: Read<'_>, field: &'static str) -> Result<String, Stop> {
    Ok(match value {
        None => "undefined".into(),
        Some(Value::Null) => "null".into(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(n @ Value::Number(_)) => js::stringify(n),
        Some(Value::Array(_) | Value::Object(_)) => return Err(Stop::Stall(field)),
    })
}

/// JavaScript's truthiness of a payload value.
fn truthy(value: Read<'_>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64() != Some(0.0),
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Array(_) | Value::Object(_)) => true,
    }
}

/// `SameValueZero` between a payload value and a member of a `Set` built
/// from a payload array. Arrays and objects are distinct references.
fn same_value_zero(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::String(x), Value::String(y)) => x == y,
        (Value::Number(x), Value::Number(y)) => x.as_f64() == y.as_f64(),
        (Value::Bool(x), Value::Bool(y)) => x == y,
        (Value::Null, Value::Null) => true,
        _ => false,
    }
}

/// `fraudHoldSourceId`: runs of characters outside `[a-zA-Z0-9_]` become one
/// underscore, then leading and trailing underscores are removed.
fn fraud_source_id(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut run = false;
    for c in raw.chars() {
        if c.is_ascii_alphanumeric() || c == '_' {
            out.push(c);
            run = false;
        } else if !run {
            out.push('_');
            run = true;
        }
    }
    out.trim_matches('_').to_owned()
}

/// `createSettlementSupportHoldId`.
fn hold_id(support_request_id: &str) -> String {
    format!(
        "hold_{}",
        support_request_id
            .strip_prefix("sup_")
            .unwrap_or(support_request_id)
    )
}

fn run(sql: &'static str, values: Vec<Option<String>>) -> Statement {
    Statement { sql, values }
}

/// A fraud hold's status: the handler's literal, or a payload member.
#[derive(Clone, Copy)]
enum Status<'v> {
    Literal(&'static str),
    Member(Read<'v>),
}

/// The fact's orders, iterated as the incumbent iterates them.
fn orders(data: &Map<String, Value>) -> Result<&[Value], Stop> {
    match data.get("orderIds") {
        Some(Value::Array(items)) => Ok(items),
        Some(Value::String(_)) => Err(Stop::Stall("orderIds")),
        _ => Err(Stop::Throw("orderIds")),
    }
}

/// `insertFraudHolds`: the orders as a `Set`, the payouts filtered to it,
/// then one upsert per kept payout in order.
fn fraud_holds(
    data: &Map<String, Value>,
    source: Read<'_>,
    flow_type: &'static str,
    status: Status<'_>,
    opened: Read<'_>,
    version: &str,
) -> Result<Vec<Statement>, Stop> {
    let orders = orders(data)?;
    let Some(Value::Array(payouts)) = data.get("sellerPayouts") else {
        return Err(Stop::Throw("sellerPayouts"));
    };
    let mut kept = Vec::new();
    for payout in payouts {
        let order = prop(Some(payout), "orderId", "sellerPayouts")?;
        if order.is_some_and(|order| orders.iter().any(|o| same_value_zero(o, order))) {
            kept.push(payout);
        }
    }
    let buyer = data.get("buyerAccountId");
    let mut statements = Vec::with_capacity(kept.len());
    for payout in kept {
        let order = prop(Some(payout), "orderId", "sellerPayouts")?;
        let seller = prop(Some(payout), "sellerAccountId", "sellerPayouts")?;
        let id = fraud_source_id(&format!(
            "fraud_{}_{}_{}",
            text(source, "sourceId")?,
            text(order, "orderId")?,
            text(seller, "sellerAccountId")?
        ));
        let hold = hold_id(&id);
        statements.push(run(
            FRAUD_INSERT_SQL,
            vec![
                Some(id),
                Some(hold),
                bind(order, "orderId")?,
                bind(buyer, "buyerAccountId")?,
                bind(seller, "sellerAccountId")?,
                Some(flow_type.to_owned()),
                match status {
                    Status::Literal(status) => Some(status.to_owned()),
                    Status::Member(status) => bind(status, "status")?,
                },
                bind(opened, "openedAt")?,
                Some(version.to_owned()),
            ],
        ));
    }
    Ok(statements)
}

/// `releaseWarningsOfWonDisputes`: one release per order of the fact.
fn release_warnings(data: &Map<String, Value>, at: Read<'_>) -> Result<Vec<Statement>, Stop> {
    orders(data)?
        .iter()
        .map(|order| {
            Ok(run(
                RELEASE_WARNINGS_SQL,
                vec![bind(Some(order), "orderId")?, bind(at, "releasedAt")?],
            ))
        })
        .collect()
}

/// `releaseRefundedSupportHolds` for a request or an order.
fn release_refunded(request: Read<'_>, order: Read<'_>) -> Result<Statement, Stop> {
    Ok(run(
        RELEASE_REFUNDED_SQL,
        vec![bind(request, "supportRequestId")?, bind(order, "orderId")?],
    ))
}

/// A release of every hold whose source id starts with the source's prefix.
fn release(
    sql: &'static str,
    source: Read<'_>,
    at: Read<'_>,
    version: &str,
) -> Result<Vec<Statement>, Stop> {
    let prefix = fraud_source_id(&format!("fraud_{}__", text(source, "sourceId")?));
    Ok(vec![run(
        sql,
        vec![
            Some(format!("{prefix}%")),
            bind(at, "releasedAt")?,
            Some(version.to_owned()),
        ],
    )])
}

/// A support request update: its id, its time member, and the version.
fn lifecycle(
    sql: &'static str,
    data: &Map<String, Value>,
    at: &'static str,
    version: &str,
) -> Result<Vec<Statement>, Stop> {
    Ok(vec![run(
        sql,
        vec![
            bind(data.get("supportRequestId"), "supportRequestId")?,
            bind(data.get(at), at)?,
            Some(version.to_owned()),
        ],
    )])
}

/// The incumbent's handler for a fact of this group, as the statements it
/// runs in order, or None for a type the group does not handle.
pub fn plan(fact: &Fact) -> Option<Result<Vec<Statement>, Stop>> {
    let kind = fact.kind.as_str();
    if ![
        &PAYMENTS_EVENT_TYPES[..],
        &SETTLEMENT_EVENT_TYPES[..],
        &SUPPORT_EVENT_TYPES[..],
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
        FRAUD_WARNING => fraud_warning(data, &version),
        REVIEW_OPENED => fraud_holds(
            data,
            data.get("providerReviewId"),
            "stripe-radar-review",
            Status::Literal("opened"),
            data.get("openedAt"),
            &version,
        ),
        REVIEW_CLOSED => {
            if data.get("outcome").and_then(Value::as_str) == Some("approved") {
                release(
                    RELEASE_REVIEW_SQL,
                    data.get("providerReviewId"),
                    data.get("closedAt"),
                    &version,
                )
            } else {
                Ok(Vec::new())
            }
        }
        DISPUTED => {
            // `providerDisputeId ?? paymentId ?? event.id`.
            let event_id = Value::String(fact.id.clone());
            let nullish = |v: Read<'_>| matches!(v, None | Some(Value::Null));
            let mut source = data.get("providerDisputeId");
            if nullish(source) {
                source = data.get("paymentId");
            }
            let source = if nullish(source) {
                Some(&event_id)
            } else {
                source
            };
            disputed(data, source, &version)
        }
        REFUNDED => refunded(data, &version),
        COVERAGE_SETTLED => coverage_settled(data),
        LEDGER_ENTRY_POSTED => ledger_entry_posted(data),
        OPENED => opened(data, &version),
        ESCALATED => lifecycle(ESCALATED_SQL, data, "escalatedAt", &version),
        RESOLVED => resolved(data, &version),
        CLOSED => lifecycle(CLOSED_SQL, data, "closedAt", &version),
        REMEDY_RELEASED => remedy_released(data),
        _ => lifecycle(CANCELLED_SQL, data, "cancelledAt", &version),
    })
}

fn fraud_warning(data: &Map<String, Value>, version: &str) -> Result<Vec<Statement>, Stop> {
    let at = data.get("receivedAt");
    let mut statements = fraud_holds(
        data,
        data.get("earlyFraudWarningId"),
        "stripe-early-fraud-warning",
        Status::Literal("opened"),
        at,
        version,
    )?;
    statements.extend(release_warnings(data, at)?);
    Ok(statements)
}

fn disputed(
    data: &Map<String, Value>,
    source: Read<'_>,
    version: &str,
) -> Result<Vec<Statement>, Stop> {
    let at = data.get("disputedAt");
    let state = data.get("disputeLifecycleState");
    let mut statements = fraud_holds(
        data,
        source,
        "stripe-chargeback",
        Status::Member(state),
        at,
        version,
    )?;
    if state.and_then(Value::as_str) == Some("won") {
        let decided = data.get("disputeMessage").and_then(Value::as_str) == Some("won");
        let mut closed = release(RELEASE_CHARGEBACK_SQL, source, at, version)?;
        closed[0].values.push(Some(
            if decided {
                "stripe-dispute-won"
            } else {
                "stripe-inquiry-closed"
            }
            .to_owned(),
        ));
        statements.append(&mut closed);
        statements.extend(release_warnings(data, at)?);
    }
    Ok(statements)
}

/// The wallet debit each order's refund would post, named by its refund.
fn refunded(data: &Map<String, Value>, version: &str) -> Result<Vec<Statement>, Stop> {
    let refund = data.get("refundId");
    if !truthy(refund) {
        return Ok(Vec::new());
    }
    let payment = data.get("paymentId");
    let mut statements = Vec::new();
    for order in orders(data)? {
        let order = Some(order);
        let posting = format!(
            "led_refund_{}_{}_{version}",
            text(payment, "paymentId")?,
            text(order, "orderId")?
        );
        statements.push(run(
            REFUND_NAMED_SQL,
            vec![
                Some(posting),
                bind(order, "orderId")?,
                bind(refund, "refundId")?,
            ],
        ));
        statements.push(release_refunded(None, order)?);
    }
    Ok(statements)
}

fn coverage_settled(data: &Map<String, Value>) -> Result<Vec<Statement>, Stop> {
    let request = data.get("supportRequestId");
    Ok(vec![
        run(
            REFUND_POSTED_SQL,
            vec![
                bind(data.get("coverageId"), "coverageId")?,
                bind(request, "supportRequestId")?,
                bind(data.get("occurredAt"), "occurredAt")?,
            ],
        ),
        release_refunded(request, None)?,
    ])
}

/// Only a refund's debit moves a hold.
fn ledger_entry_posted(data: &Map<String, Value>) -> Result<Vec<Statement>, Stop> {
    let is = |key: &str, value: &str| data.get(key).and_then(Value::as_str) == Some(value);
    if !is("kind", "refund") || !is("direction", "debit") {
        return Ok(Vec::new());
    }
    Ok(vec![
        run(
            REFUND_POSTED_SQL,
            vec![
                bind(data.get("ledgerEntryId"), "ledgerEntryId")?,
                None,
                bind(data.get("postedAt"), "postedAt")?,
            ],
        ),
        release_refunded(None, data.get("orderId"))?,
    ])
}

fn remedy_released(data: &Map<String, Value>) -> Result<Vec<Statement>, Stop> {
    if truthy(data.get("coverageId")) {
        return Ok(Vec::new());
    }
    // `remedyId.replace(...)` throws unless it is a string.
    let Some(Value::String(remedy)) = data.get("remedyId") else {
        return Err(Stop::Throw("remedyId"));
    };
    let request = data.get("supportRequestId");
    Ok(vec![
        run(
            REMEDY_REFUND_SQL,
            vec![
                bind(request, "supportRequestId")?,
                Some(format!(
                    "rfd_{}",
                    remedy.strip_prefix("rmd_").unwrap_or(remedy)
                )),
            ],
        ),
        release_refunded(request, None)?,
    ])
}

fn opened(data: &Map<String, Value>, version: &str) -> Result<Vec<Statement>, Stop> {
    let id = data.get("supportRequestId");
    // `supportRequestId.replace(...)` throws unless it is a string.
    let Some(Value::String(request)) = id else {
        return Err(Stop::Throw("supportRequestId"));
    };
    Ok(vec![run(
        OPENED_SQL,
        vec![
            Some(request.clone()),
            Some(hold_id(request)),
            bind(data.get("orderId"), "orderId")?,
            bind(data.get("buyerAccountId"), "buyerAccountId")?,
            bind(data.get("sellerAccountId"), "sellerAccountId")?,
            bind(data.get("flowType"), "flowType")?,
            bind(data.get("status"), "status")?,
            bind(data.get("openedAt"), "openedAt")?,
            Some(version.to_owned()),
        ],
    )])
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
    let keep = kind
        .and_then(Value::as_str)
        .is_some_and(|k| REFUND_RESOLUTIONS.contains(&k));
    let request = data.get("supportRequestId");
    let mut statements = vec![run(
        RESOLVED_SQL,
        vec![
            bind(request, "supportRequestId")?,
            bind(kind, "resolutionType")?,
            Some(keep.to_string()),
            bind(prop(resolution, "resolvedAt", "resolution")?, "resolvedAt")?,
            Some(version.to_owned()),
        ],
    )];
    if keep {
        statements.push(release_refunded(request, None)?);
    }
    Ok(statements)
}
