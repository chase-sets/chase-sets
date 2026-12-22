//! The leased Payments fraud alert replay pass, its replay-only recovery and
//! the operator's blocked-stream retry. No bootstrap, wake, readiness or
//! serving change. Each stored fraud signal becomes the one outbox insert of
//! the incumbent `buildPaymentFraudAlertProjectionHandlers`: the operations
//! alert `fraudAlertMessage` builds, enqueued as the Postgres notification
//! outbox writes its single `ops-alert` delivery. See the README for what it
//! does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "payments.payments-fraud-alert-projection";
pub const PROJECTION: &str = "payments-fraud-alert-projection";
pub const CHECKPOINT: &str = "payments-fraud-alert-projection:payments:v1";
pub const LEASE: &str = "projection-group:payments.payments-fraud-alert-projection";
pub const REVIEW_CLOSED: &str = "payments.payment-fraud-review-closed";
pub const REVIEW_OPENED: &str = "payments.payment-fraud-review-opened";
pub const WARNING_RECEIVED: &str = "payments.payment-fraud-warning-received";
/// The worker graph's order (sorted), which the event page binds.
pub const EVENT_TYPES: [&str; 3] = [REVIEW_CLOSED, REVIEW_OPENED, WARNING_RECEIVED];
/// The handler set's default `streamPrefixes`: the context's own streams.
pub const STREAM_PREFIXES: &[&str] = &["payments."];
/// The group's `ownedTables`. Its reset is replay-only: a replayed signal
/// upserts the same delivery, so a replay in order converges over the kept
/// rows.
pub const OWNED_TABLES: &[&str] = &["notification_outbox"];
/// The outbox's `DEFAULT_MAX_ATTEMPTS`; the handler passes none.
pub const MAX_ATTEMPTS: &str = "5";
pub const CHANNEL: &str = "ops-alert";
pub const CRITICALITY: &str = "operational";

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
    rejected: "payments fraud alert mutation rejected",
    interrupted: "payments fraud alert transaction interrupted",
};

/// `createPostgresNotificationOutbox`'s enqueue over the default table.
pub const ENQUEUE_SQL: &str = r#"INSERT INTO notification_outbox (
             delivery_id,
             idempotency_key,
             channel,
             message_type,
             criticality,
             correlation_id,
             message_json,
             channel_json,
             source_event_id,
             source_global_position,
             source_occurred_at,
             projection_name,
             status,
             attempt_count,
             max_attempts,
             next_attempt_at,
             created_at,
             updated_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::bigint, $11, $12, 'pending', 0, $13, $14, $15, $15)
           ON CONFLICT (delivery_id) DO UPDATE SET
             message_type = EXCLUDED.message_type,
             criticality = EXCLUDED.criticality,
             correlation_id = EXCLUDED.correlation_id,
             message_json = CASE
               WHEN notification_outbox.status = 'sent' THEN notification_outbox.message_json
               ELSE EXCLUDED.message_json
             END,
             channel_json = CASE
               WHEN notification_outbox.status = 'sent' THEN notification_outbox.channel_json
               ELSE EXCLUDED.channel_json
             END,
             source_event_id = EXCLUDED.source_event_id,
             source_global_position = EXCLUDED.source_global_position,
             source_occurred_at = EXCLUDED.source_occurred_at,
             projection_name = EXCLUDED.projection_name,
             max_attempts = GREATEST(notification_outbox.max_attempts, EXCLUDED.max_attempts),
             next_attempt_at = CASE
               WHEN notification_outbox.status = 'sent' THEN notification_outbox.next_attempt_at
               ELSE LEAST(notification_outbox.next_attempt_at, EXCLUDED.next_attempt_at)
             END,
             updated_at = EXCLUDED.updated_at"#;

/// The statement and its binds, each the text node-postgres sends for the
/// incumbent's value.
#[derive(Debug, PartialEq)]
pub struct Statement {
    pub sql: &'static str,
    pub values: Vec<String>,
}

/// A fact this port does not write.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// `data.orderIds.join` throws because `orderIds` is not an array, which
    /// quarantines the stream.
    Poison(&'static str),
    /// An object or array the incumbent renders into text: `String` in the
    /// body, an element of `orderIds.join`, or an object anywhere in the
    /// message, whose `JSON.stringify` text keeps JavaScript's member order.
    /// This port does not build those, so the group stalls until an operator
    /// hands it back to the incumbent.
    Unrendered(&'static str),
}

/// The incumbent's enqueue for a stored fact, or `None` for another type.
/// `now` is the outbox clock's `toISOString()`, stamped on the new delivery.
pub fn plan(row: &Fact, now: &str) -> Result<Option<Statement>, Stop> {
    let kind = match row.kind.as_str() {
        WARNING_RECEIVED => "early-fraud-warning",
        REVIEW_OPENED => "fraud-review-opened",
        REVIEW_CLOSED => "fraud-review-closed",
        _ => return Ok(None),
    };
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    let message = message(row, data, kind)?;
    Ok(Some(Statement {
        sql: ENQUEUE_SQL,
        values: vec![
            message.delivery_id,
            message.idempotency_key,
            CHANNEL.to_owned(),
            message.message_type,
            CRITICALITY.to_owned(),
            message.correlation_id,
            message.message_json,
            message.channel_json,
            row.id.clone(),
            row.position.to_string(),
            row.occurred_at.clone(),
            PROJECTION.to_owned(),
            MAX_ATTEMPTS.to_owned(),
            now.to_owned(),
            now.to_owned(),
        ],
    }))
}

/// The notification `fraudAlertMessage` builds and its one delivery.
#[derive(Debug, PartialEq, Eq)]
pub struct Message {
    pub delivery_id: String,
    pub idempotency_key: String,
    pub message_type: String,
    pub correlation_id: String,
    pub message_json: String,
    pub channel_json: String,
}

/// `fraudAlertMessage`, `JSON.stringify` of it and of its channel, and
/// `createNotificationDeliveryId` for its one non-email channel.
pub fn message(row: &Fact, data: &Map<String, Value>, kind: &str) -> Result<Message, Stop> {
    // The join throws for anything but an array, which quarantines whatever
    // else the fact holds. JavaScript also throws rendering an object with its
    // own `toString` member; this port stalls on every object instead.
    let Some(Value::Array(order_ids)) = data.get("orderIds") else {
        return Err(Stop::Poison("orderIds"));
    };
    let order_ids = text(&join(order_ids)?);
    let payment_id = data.get("paymentId");
    let body = format!(
        "Stripe {kind} for payment {}.",
        template(payment_id, "paymentId")?
    );
    let payment_id = json(payment_id, "paymentId")?;
    let buyer = json(data.get("buyerAccountId"), "buyerAccountId")?;
    let provider_event = json(data.get("providerEventId"), "providerEventId")?;
    let signal = json(
        coalesce(&[
            data.get("earlyFraudWarningId"),
            data.get("providerReviewId"),
            data.get("providerEventId"),
        ]),
        "signalId",
    )?;
    let or_null = |name: &'static str| -> Result<Option<String>, Stop> {
        Ok(Some(
            json(coalesce(&[data.get(name)]), name)?.unwrap_or_else(|| "null".to_owned()),
        ))
    };
    let fallback = Value::String(row.occurred_at.clone());
    let occurred_at = json(
        coalesce(&[
            data.get("receivedAt"),
            data.get("openedAt"),
            data.get("closedAt"),
            Some(&fallback),
        ]),
        "occurredAt",
    )?;
    let kind_text = Some(text(kind));
    let template_data = object(&[
        ("kind", kind_text.clone()),
        ("paymentId", payment_id.clone()),
        ("buyerAccountId", buyer.clone()),
        ("orderIds", Some(order_ids.clone())),
        ("providerEventId", provider_event),
        ("signalId", signal.clone()),
        (
            "providerChargeReference",
            or_null("providerChargeReference")?,
        ),
        ("fraudType", or_null("fraudType")?),
        ("reason", or_null("reason")?),
        ("outcome", or_null("outcome")?),
        ("chargeDisputed", or_null("chargeDisputed")?),
        ("occurredAt", occurred_at),
    ]);
    let channel_json = object(&[
        ("channel", Some(text(CHANNEL))),
        (
            "payload",
            Some(object(&[
                ("context", Some(text("payments"))),
                ("kind", kind_text),
                ("paymentId", payment_id),
                ("buyerAccountId", buyer.clone()),
                ("orderIds", Some(order_ids)),
                ("signalId", signal),
            ])),
        ),
    ]);
    let message_type = format!("payments.{kind}");
    let idempotency_key = format!("payments:fraud-alert:{}", row.id);
    let correlation_id = row.trace_id.clone().unwrap_or_else(|| row.id.clone());
    let message_json = object(&[
        ("messageType", Some(text(&message_type))),
        ("criticality", Some(text(CRITICALITY))),
        ("title", Some(text("Stripe fraud signal received"))),
        ("body", Some(text(&body))),
        ("templateId", Some(text("payments-fraud-alert-v1"))),
        ("templateVersion", Some("1".to_owned())),
        ("locale", Some(text("en-US"))),
        ("templateData", Some(template_data)),
        ("channels", Some(format!("[{channel_json}]"))),
        ("idempotencyKey", Some(text(&idempotency_key))),
        ("correlationId", Some(text(&correlation_id))),
        ("actor", Some(object(&[("accountId", buyer)]))),
    ]);
    Ok(Message {
        delivery_id: format!(
            "notification-delivery:v1:{}:{}:1",
            encode_component(&idempotency_key),
            encode_component(CHANNEL)
        ),
        idempotency_key,
        message_type,
        correlation_id,
        message_json,
        channel_json,
    })
}

/// `a ?? b ?? c`: the first operand that is neither undefined nor null, or
/// the last one as it is.
fn coalesce<'a>(operands: &[Option<&'a Value>]) -> Option<&'a Value> {
    let last = operands.last().copied().flatten();
    operands
        .iter()
        .copied()
        .flatten()
        .find(|value| !value.is_null())
        .or(last)
}

/// Whether `JSON.stringify` writes the value in an order this port keeps:
/// anything without an object inside it.
fn ordered(value: &Value) -> bool {
    match value {
        Value::Object(_) => false,
        Value::Array(items) => items.iter().all(ordered),
        _ => true,
    }
}

/// A member's `JSON.stringify` text; `None` is undefined, which the
/// serializer omits.
fn json(value: Option<&Value>, name: &'static str) -> Result<Option<String>, Stop> {
    match value {
        None => Ok(None),
        Some(value) if ordered(value) => Ok(Some(js::stringify(value))),
        Some(_) => Err(Stop::Unrendered(name)),
    }
}

/// `String` of a primitive.
fn primitive(value: &Value, name: &'static str) -> Result<String, Stop> {
    match value {
        Value::Null => Ok("null".to_owned()),
        Value::Bool(b) => Ok(b.to_string()),
        Value::Number(_) => Ok(js::stringify(value)),
        Value::String(s) => Ok(s.clone()),
        Value::Array(_) | Value::Object(_) => Err(Stop::Unrendered(name)),
    }
}

/// A template literal's substitution: undefined is `undefined`.
fn template(value: Option<&Value>, name: &'static str) -> Result<String, Stop> {
    match value {
        None => Ok("undefined".to_owned()),
        Some(value) => primitive(value, name),
    }
}

/// `Array.prototype.join(",")`: null elements are empty.
fn join(items: &[Value]) -> Result<String, Stop> {
    let parts = items
        .iter()
        .map(|item| match item {
            Value::Null => Ok(String::new()),
            item => primitive(item, "orderIds"),
        })
        .collect::<Result<Vec<_>, _>>()?;
    Ok(parts.join(","))
}

fn text(s: &str) -> String {
    js::stringify(&Value::String(s.to_owned()))
}

/// `JSON.stringify` of an object literal in its member order, omitting the
/// undefined members.
fn object(fields: &[(&str, Option<String>)]) -> String {
    let body: Vec<String> = fields
        .iter()
        .filter_map(|(k, v)| v.as_ref().map(|v| format!("{}:{v}", text(k))))
        .collect();
    format!("{{{}}}", body.join(","))
}

/// `encodeURIComponent` of a well-formed string.
fn encode_component(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}
