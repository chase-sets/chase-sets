//! The leased Payments refund projection replay pass, its replay-only
//! recovery and the operator's blocked-stream retry. No bootstrap, wake,
//! readiness or serving change. Each stored refund fact becomes the statement
//! of the incumbent `buildRefundProjectionHandlers` with node-postgres's binds
//! over the passthrough payload. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::Value;
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "payments.payments-refund-projection";
pub const PROJECTION: &str = "payments-refund-projection";
pub const CHECKPOINT: &str = "payments-refund-projection:payments:v1";
pub const LEASE: &str = "projection-group:payments.payments-refund-projection";
pub const FAILED: &str = "payments.refund-failed";
pub const ISSUED: &str = "payments.refund-issued";
pub const REQUESTED: &str = "payments.refund-requested";
/// The worker graph's order (the handler set's sorted names), which the event
/// page binds.
pub const EVENT_TYPES: [&str; 3] = [FAILED, ISSUED, REQUESTED];
/// The handler set's default `streamPrefixes`: the context's own streams.
pub const STREAM_PREFIXES: &[&str] = &["payments."];

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "payments",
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
    rejected: "payments refund mutation rejected",
    interrupted: "payments refund transaction interrupted",
};

pub const REQUESTED_SQL: &str = r#"INSERT INTO payments_refund_pages (
           refund_id,
           payment_id,
           order_ids,
           amount,
           currency_code,
           reason,
           processor_name,
           processor_refund_reference,
           processor_status,
           status,
           failure_code,
           failure_message,
           remedy_id,
           coverage_id,
           liability_funding_kind,
           seller_funded_amount,
           platform_funded_amount,
           refund_trigger,
           reason_code,
           requested_at,
           updated_at,
           issued_at,
           failed_at,
           last_stream_version
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, NULL, 'requested', 'requested', NULL, NULL,
           $8, $9, $10, $11, $12, $13, $14, $15, $15, NULL, NULL, $16
         )
         ON CONFLICT (refund_id) DO UPDATE
         SET payment_id = EXCLUDED.payment_id,
             order_ids = EXCLUDED.order_ids,
             amount = EXCLUDED.amount,
             currency_code = EXCLUDED.currency_code,
             reason = EXCLUDED.reason,
             processor_name = EXCLUDED.processor_name,
             processor_status = EXCLUDED.processor_status,
             status = EXCLUDED.status,
             remedy_id = EXCLUDED.remedy_id,
             coverage_id = EXCLUDED.coverage_id,
             liability_funding_kind = EXCLUDED.liability_funding_kind,
             seller_funded_amount = EXCLUDED.seller_funded_amount,
             platform_funded_amount = EXCLUDED.platform_funded_amount,
             refund_trigger = EXCLUDED.refund_trigger,
             reason_code = EXCLUDED.reason_code,
             updated_at = EXCLUDED.updated_at,
             last_stream_version = EXCLUDED.last_stream_version
         WHERE payments_refund_pages.last_stream_version < EXCLUDED.last_stream_version"#;
pub const ISSUED_SQL: &str = r#"UPDATE payments_refund_pages
         SET processor_refund_reference = $2,
             processor_status = $3,
             status = 'issued',
             failure_code = NULL,
             failure_message = NULL,
             balance_credit_refund_amount = $6,
             issued_at = $4,
             updated_at = $4,
             last_stream_version = $5
         WHERE refund_id = $1
           AND last_stream_version < $5"#;
pub const FAILED_SQL: &str = r#"UPDATE payments_refund_pages
         SET processor_status = $2,
             status = 'failed',
             failure_code = $3,
             failure_message = $4,
             failed_at = $5,
             updated_at = $5,
             last_stream_version = $6
         WHERE refund_id = $1
           AND last_stream_version < $6"#;

/// The statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Clone, Debug, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

/// A fact this port does not write. The incumbent handler itself never
/// throws over a parsed object payload; only PostgreSQL rejects its
/// statements, which quarantines the stream on both sides.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// A bind that is an array, which node-postgres sends as a PostgreSQL
    /// array literal. This port does not build those; the group stalls.
    ArrayBind(&'static str),
    /// A bind that is an object, which node-postgres sends as its
    /// `JSON.stringify` text in JavaScript's member order. The group stalls.
    ObjectBind(&'static str),
}

/// node-postgres's `prepareValue` for a payload member: undefined and null
/// bind NULL, a string as itself, a number or boolean through `String`.
/// Arrays and objects are refused (see [`Stop`]).
pub fn bind(value: Option<&Value>, name: &'static str) -> Result<Option<String>, Stop> {
    Ok(match value {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Bool(b)) => Some(b.to_string()),
        Some(number @ Value::Number(_)) => Some(js::stringify(number)),
        Some(Value::Array(_)) => return Err(Stop::ArrayBind(name)),
        Some(Value::Object(_)) => return Err(Stop::ObjectBind(name)),
    })
}

/// A property read through optional chaining: an object's own member,
/// otherwise `undefined` (none of the names read here is inherited by a
/// primitive or an array).
fn member<'a>(value: Option<&'a Value>, key: &str) -> Option<&'a Value> {
    match value {
        Some(Value::Object(map)) => map.get(key),
        _ => None,
    }
}

/// The incumbent's statement for a handled fact, `None` for another type.
/// The version guards are in the SQL.
pub fn plan(row: &Fact) -> Result<Option<Statement>, Stop> {
    if !EVENT_TYPES.contains(&row.kind.as_str()) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    let version = Some(row.version.to_string());
    let get = |key: &str| data.get(key);
    let statement = match row.kind.as_str() {
        REQUESTED => {
            // `causationColumns(data.causation)`: each `?.` member `?? null`.
            let causation = get("causation");
            let allocation = member(causation, "allocation");
            Statement {
                sql: REQUESTED_SQL,
                values: vec![
                    bind(get("refundId"), "refundId")?,
                    bind(get("paymentId"), "paymentId")?,
                    // `JSON.stringify(data.orderIds)`; undefined stays undefined.
                    get("orderIds").map(js::stringify),
                    bind(get("amount"), "amount")?,
                    bind(get("currencyCode"), "currencyCode")?,
                    bind(get("reason"), "reason")?,
                    bind(get("processorName"), "processorName")?,
                    bind(member(causation, "remedyId"), "remedyId")?,
                    bind(member(causation, "coverageId"), "coverageId")?,
                    bind(member(allocation, "fundingKind"), "fundingKind")?,
                    bind(
                        member(allocation, "sellerFundedAmount"),
                        "sellerFundedAmount",
                    )?,
                    bind(
                        member(allocation, "platformFundedAmount"),
                        "platformFundedAmount",
                    )?,
                    bind(member(causation, "refundTrigger"), "refundTrigger")?,
                    bind(member(causation, "reasonCode"), "reasonCode")?,
                    bind(get("requestedAt"), "requestedAt")?,
                    version,
                ],
            }
        }
        ISSUED => Statement {
            sql: ISSUED_SQL,
            values: vec![
                bind(get("refundId"), "refundId")?,
                bind(get("processorRefundReference"), "processorRefundReference")?,
                bind(get("processorStatus"), "processorStatus")?,
                bind(get("issuedAt"), "issuedAt")?,
                version,
                bind(
                    get("balanceCreditRefundAmount"),
                    "balanceCreditRefundAmount",
                )?,
            ],
        },
        _ => Statement {
            sql: FAILED_SQL,
            values: vec![
                bind(get("refundId"), "refundId")?,
                bind(get("processorStatus"), "processorStatus")?,
                bind(get("failureCode"), "failureCode")?,
                bind(get("failureMessage"), "failureMessage")?,
                bind(get("failedAt"), "failedAt")?,
                version,
            ],
        },
    };
    Ok(Some(statement))
}
