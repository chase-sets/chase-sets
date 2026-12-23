//! The leased Fulfillment payment fraud source projection replay pass, its
//! replay-only recovery and the operator's blocked-stream retry. No bootstrap,
//! readiness or serving change. A review a payment opens or closes becomes the
//! incumbent `buildFulfillmentOrderProjectionHandlers` statement for its hold. An
//! early fraud warning cancels the shipment of each order it names, through the
//! order source runner's cancellation. See the README for what it does not cover.
pub use chase_sets_fulfillment_order_source_runner::{Statement, Stop};
use chase_sets_fulfillment_order_source_runner::{
    bind,
    shipment::{Cancel, Origin},
};
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::borrow::Cow;
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "fulfillment.payment-fraud-source-projection";
pub const PROJECTION: &str = "fulfillment-payment-fraud-source-projection";
pub const CHECKPOINT: &str = "fulfillment-payment-fraud-source-projection:payments:v1";
pub const LEASE: &str = "projection-group:fulfillment.fulfillment-payment-fraud-source-projection";
pub const WARNING: &str = "payments.payment-fraud-warning-received";
pub const OPENED: &str = "payments.payment-fraud-review-opened";
pub const CLOSED: &str = "payments.payment-fraud-review-closed";
/// The manifest subscription's order, which the event page binds.
pub const EVENT_TYPES: [&str; 3] = [WARNING, OPENED, CLOSED];
/// The group's `ownedTables`. Its reset is replay-only.
pub const OWNED_TABLES: &[&str] = &["fulfillment_payment_fraud_review_holds"];

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "payments",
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
    rejected: "fulfillment payment fraud source mutation rejected",
    interrupted: "fulfillment payment fraud source transaction interrupted",
};

// The incumbent's statements, byte for byte.
/// A review a payment's processor opened, unless a later version of the
/// payment already wrote the hold.
pub const OPENED_SQL: &str = r#"INSERT INTO fulfillment_payment_fraud_review_holds (
           provider_review_id,
           payment_id,
           order_ids,
           buyer_account_id,
           status,
           outcome,
           opened_at,
           closed_at,
           updated_at,
           last_stream_version
         ) VALUES ($1, $2, $3::jsonb, $4, 'opened', NULL, $5, NULL, $5, $6)
         ON CONFLICT (provider_review_id) DO UPDATE
         SET payment_id = EXCLUDED.payment_id,
             order_ids = EXCLUDED.order_ids,
             buyer_account_id = EXCLUDED.buyer_account_id,
             status = 'opened',
             outcome = NULL,
             opened_at = EXCLUDED.opened_at,
             closed_at = NULL,
             updated_at = EXCLUDED.updated_at,
             last_stream_version = EXCLUDED.last_stream_version
         WHERE fulfillment_payment_fraud_review_holds.last_stream_version < EXCLUDED.last_stream_version"#;
/// The review's outcome, under the same guard.
pub const CLOSED_SQL: &str = r#"UPDATE fulfillment_payment_fraud_review_holds
         SET status = 'closed',
             outcome = $2,
             closed_at = $3,
             updated_at = $3,
             last_stream_version = $4
         WHERE provider_review_id = $1
           AND last_stream_version < $4"#;

/// An early fraud warning: the orders whose shipments it cancels, in turn.
#[derive(Debug, PartialEq)]
pub struct Warning<'a> {
    pub orders: Vec<Cow<'a, Value>>,
    pub at: Option<&'a Value>,
}

impl Warning<'_> {
    pub fn cancels(&self) -> impl Iterator<Item = Cancel<'_>> {
        self.orders.iter().map(|order| Cancel {
            order: Some(order),
            at: self.at,
            reason: &Value::Null,
            origin: Origin::FraudWarning,
        })
    }
}

/// The incumbent's step for a stored fact.
#[derive(Debug, PartialEq)]
pub enum Planned<'a> {
    Write(Statement),
    Warning(Warning<'a>),
}

/// The incumbent's statement or signal for a handled fact, or `None` for
/// another type.
pub fn plan(row: &Fact) -> Result<Option<Planned<'_>>, Stop> {
    let kind = row.kind.as_str();
    if !EVENT_TYPES.contains(&kind) {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    let of = |name: &str| bind(data.get(name));
    let version = Some(row.version.to_string());
    Ok(Some(match kind {
        WARNING => Planned::Warning(Warning {
            orders: orders(data)?,
            at: data.get("receivedAt"),
        }),
        OPENED => {
            let orders = data.get("orderIds").filter(|orders| !orders.is_null());
            Planned::Write(Statement {
                sql: OPENED_SQL,
                values: vec![
                    of("providerReviewId")?,
                    of("paymentId")?,
                    Some(orders.map_or_else(|| "[]".to_owned(), js::stringify)),
                    of("buyerAccountId")?,
                    of("openedAt")?,
                    version,
                ],
            })
        }
        _ => Planned::Write(Statement {
            sql: CLOSED_SQL,
            values: vec![
                of("providerReviewId")?,
                of("outcome")?,
                of("closedAt")?,
                version,
            ],
        }),
    }))
}

/// `data.orderIds ?? []` as `for...of` walks it: a string gives its characters,
/// and what is not iterable throws.
fn orders(data: &Map<String, Value>) -> Result<Vec<Cow<'_, Value>>, Stop> {
    Ok(match data.get("orderIds") {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(orders)) => orders.iter().map(Cow::Borrowed).collect(),
        Some(Value::String(text)) => text
            .chars()
            .map(|c| Cow::Owned(c.to_string().into()))
            .collect(),
        Some(_) => return Err(Stop::Poison),
    })
}
