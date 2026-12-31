//! The leased Checkout payment summary replay pass, its truncating
//! reset-and-replay recovery and the operator's blocked-stream retry. No
//! bootstrap, wake or readiness. Each stored Payments fact becomes the
//! incumbent `buildCheckoutPaymentSummaryProjectionHandlers` write with the
//! values node-postgres would bind. See the README for what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay};
use serde_json::Value;
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "checkout.checkout.payment-summary-projection";
pub const PROJECTION: &str = "checkout.payment-summary-projection";
pub const CHECKPOINT: &str = "checkout.payment-summary-projection:payments:v1";
pub const LEASE: &str = "projection-group:checkout.checkout.payment-summary-projection";
pub const CREATED: &str = "payments.payment-created";
pub const CAPTURED: &str = "payments.payment-captured";
pub const FAILED: &str = "payments.payment-failed";
pub const CANCELLED: &str = "payments.payment-cancelled";
pub const REFUNDED: &str = "payments.payment-refunded";
pub const DISPUTED: &str = "payments.payment-disputed";
/// The worker graph's order, which the event page binds.
pub const EVENT_TYPES: [&str; 6] = [CREATED, CAPTURED, FAILED, CANCELLED, REFUNDED, DISPUTED];
/// The group's `ownedTables`, and the incumbent's default reset over them.
pub const OWNED_TABLES: &[&str] = &["checkout_payment_summary_pages"];
pub const TRUNCATE: &str = "TRUNCATE TABLE checkout_payment_summary_pages";

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "payments",
    target: "checkout",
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
    rejected: "payment summary mutation rejected",
    interrupted: "payment summary transaction interrupted",
};

pub const CREATE: &str = "INSERT INTO checkout_payment_summary_pages (
           payment_id,
           buyer_account_id,
           order_ids,
           amount,
           currency_code,
           processor_client_secret,
           status,
           created_at,
           updated_at,
           last_stream_version,
           marketplace_checkout_fee_amount
         ) VALUES ($1, $2, $3, $4, $5, $6, 'pending-confirmation', $7, $7, $8, $9)
         ON CONFLICT (payment_id) DO UPDATE
         SET buyer_account_id = EXCLUDED.buyer_account_id,
             order_ids = EXCLUDED.order_ids,
             amount = EXCLUDED.amount,
             currency_code = EXCLUDED.currency_code,
             processor_client_secret = EXCLUDED.processor_client_secret,
             status = EXCLUDED.status,
             created_at = EXCLUDED.created_at,
             updated_at = EXCLUDED.updated_at,
             last_stream_version = EXCLUDED.last_stream_version,
             marketplace_checkout_fee_amount = EXCLUDED.marketplace_checkout_fee_amount
         WHERE checkout_payment_summary_pages.last_stream_version < EXCLUDED.last_stream_version";

/// `updatePaymentStatus`: captured, failed, cancelled and disputed.
pub const STATUS: &str = "UPDATE checkout_payment_summary_pages
        SET status = $2,
            updated_at = $3,
            last_stream_version = $4
      WHERE payment_id = $1
        AND last_stream_version < $4";

/// `updatePaymentRefundStatus`.
pub const REFUND: &str = "UPDATE checkout_payment_summary_pages
        SET status = CASE WHEN amount::numeric = $2::numeric THEN 'refunded' ELSE 'partially-refunded' END,
            updated_at = $3,
            last_stream_version = $4
      WHERE payment_id = $1
        AND last_stream_version < $4";

/// The statement and its binds: `None` is SQL NULL, otherwise the text
/// node-postgres sends for the incumbent's value.
#[derive(Debug, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<Option<String>>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Refusal {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// A payload array bound directly, which node-postgres sends as a
    /// PostgreSQL array literal. This port does not build those; the group
    /// stalls until an operator hands it back to the incumbent.
    ArrayBind(&'static str),
    /// A payload object bound directly, which node-postgres sends as its
    /// `JSON.stringify` text in the member order JavaScript gives the parsed
    /// jsonb. This port does not rebuild that order; the group stalls until
    /// an operator hands it back to the incumbent.
    ObjectBind(&'static str),
}

/// The incumbent's write for the stored fact, or `None` when it writes
/// nothing: another type, or a status fact without a truthy time (or, for a
/// refund, without a truthy refunded amount).
pub fn statement(row: &Fact) -> Result<Option<Statement>, Refusal> {
    plan(&row.kind, &row.payload, row.version)
}

/// The incumbent handler for `kind` with the payload members and
/// `event.streamVersion` it binds.
pub fn plan(kind: &str, data: &Value, version: i64) -> Result<Option<Statement>, Refusal> {
    let status = match kind {
        CREATED | REFUNDED => None,
        CAPTURED => Some("captured"),
        FAILED => Some("failed"),
        CANCELLED => Some("cancelled"),
        DISPUTED => Some("disputed"),
        _ => return Ok(None),
    };
    if !data.is_object() {
        return Err(Refusal::Data);
    }
    let member = |name: &'static str| bind(data.get(name), name);
    let version = Some(version.to_string());
    if kind == CREATED {
        return Ok(Some(Statement {
            sql: CREATE,
            values: vec![
                member("paymentId")?,
                member("buyerAccountId")?,
                // `JSON.stringify(data.orderIds)`: undefined stays undefined
                // (NULL, which the NOT NULL column refuses on both sides), any
                // other value becomes its JSON text for the jsonb column.
                data.get("orderIds").map(stringify),
                member("amount")?,
                member("currencyCode")?,
                member("processorClientSecret")?,
                member("createdAt")?,
                version,
                member("marketplaceCheckoutFeeAmount")?,
            ],
        }));
    }
    let Some(at) = time(data).filter(|v| truthy(v)) else {
        return Ok(None);
    };
    let at = bind(Some(at), "time")?;
    Ok(Some(match status {
        Some(status) => Statement {
            sql: STATUS,
            values: vec![member("paymentId")?, Some(status.to_owned()), at, version],
        },
        None => {
            let Some(amount) = data.get("refundedAmount").filter(|v| truthy(v)) else {
                return Ok(None);
            };
            Statement {
                sql: REFUND,
                values: vec![
                    member("paymentId")?,
                    bind(Some(amount), "refundedAmount")?,
                    at,
                    version,
                ],
            }
        }
    }))
}

/// `timestampForStatus`: the first of these members that is neither
/// undefined nor null (`??`), whatever its type.
fn time(data: &Value) -> Option<&Value> {
    [
        "capturedAt",
        "failedAt",
        "cancelledAt",
        "refundedAt",
        "disputedAt",
    ]
    .into_iter()
    .filter_map(|name| data.get(name))
    .find(|v| !v.is_null())
}

/// JavaScript truthiness of a present, non-null value.
fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|n| n != 0.0 && !n.is_nan()),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// node-postgres's `prepareValue` for a payload member: undefined and null
/// bind NULL, a string as itself, a number or boolean through `String`.
/// Arrays and objects are refused (see [`Refusal`]).
fn bind(value: Option<&Value>, name: &'static str) -> Result<Option<String>, Refusal> {
    Ok(match value {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) => Some(s.clone()),
        Some(Value::Bool(b)) => Some(b.to_string()),
        Some(Value::Number(n)) => Some(number(n.as_f64().unwrap_or(f64::NAN))),
        Some(Value::Array(_)) => return Err(Refusal::ArrayBind(name)),
        Some(Value::Object(_)) => return Err(Refusal::ObjectBind(name)),
    })
}

/// JavaScript's `String(n)`.
fn number(n: f64) -> String {
    ryu_js::Buffer::new().format(n).to_owned()
}

/// `JSON.stringify` of a value parsed from stored JSON. Numbers take
/// JavaScript's form (`1.0` becomes `1`, integers past 2^53 round, and a
/// non-finite number is `null`). Member order can differ from the
/// incumbent's; the jsonb column does not keep it.
pub fn stringify(value: &Value) -> String {
    let mut out = String::new();
    write(value, &mut out);
    out
}

fn write(value: &Value, out: &mut String) {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        Value::Number(n) => match n.as_f64().filter(|n| n.is_finite()) {
            Some(n) => out.push_str(&number(n)),
            None => out.push_str("null"),
        },
        Value::String(s) => out.push_str(&Value::String(s.clone()).to_string()),
        Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write(item, out);
            }
            out.push(']');
        }
        Value::Object(members) => {
            out.push('{');
            for (i, (key, item)) in members.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&Value::String(key.clone()).to_string());
                out.push(':');
                write(item, out);
            }
            out.push('}');
        }
    }
}
