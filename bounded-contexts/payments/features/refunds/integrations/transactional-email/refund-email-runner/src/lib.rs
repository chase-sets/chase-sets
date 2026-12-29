//! The leased Payments refund email replay pass, its replay-only recovery and
//! the operator's blocked-stream retry. No bootstrap, wake, readiness or
//! serving change. Each stored issued or failed refund whose orders have a
//! buyer email in Payments' order inputs becomes the one outbox insert of the
//! incumbent `buildRefundTransactionalEmailProjectionHandlers`: the email
//! `mapRefundIssuedToTransactionalEmail` or
//! `mapRefundFailedToTransactionalEmail` builds, enqueued as the Postgres
//! notification outbox writes its single email delivery. See the README for
//! what it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "payments.payments-refund-transactional-email-projection";
pub const PROJECTION: &str = "payments-refund-transactional-email-projection";
pub const CHECKPOINT: &str = "payments-refund-transactional-email-projection:payments:v1";
pub const LEASE: &str = "projection-group:payments.payments-refund-transactional-email-projection";
pub const ISSUED: &str = "payments.refund-issued";
pub const FAILED: &str = "payments.refund-failed";
/// The worker graph's event types, which the event page binds.
pub const EVENT_TYPES: [&str; 2] = [FAILED, ISSUED];
/// The handler set's default `streamPrefixes`: the context's own streams.
pub const STREAM_PREFIXES: &[&str] = &["payments."];
/// The outbox's `DEFAULT_MAX_ATTEMPTS`; the handler passes none.
pub const MAX_ATTEMPTS: &str = "5";
pub const CHANNEL: &str = "email";
pub const CRITICALITY: &str = "commerce";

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
    rejected: "payments refund email mutation rejected",
    interrupted: "payments refund email transaction interrupted",
};

/// The refund handlers' `findBuyerEmailForOrders`'s read of Payments' order inputs, which the
/// handler runs on the context pool inside its transaction.
pub const RECIPIENT_SQL: &str = r#"SELECT buyer_email, buyer_account_id
     FROM payments_order_inputs
     WHERE order_id = ANY($1)
       AND buyer_email IS NOT NULL
     ORDER BY order_id ASC
     LIMIT 1"#;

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
    /// The incumbent throws, which quarantines the stream: `orderIds` is
    /// absent or null, so its recipient read has no `length` to read, or an
    /// amount of a refund with a wallet part is no money it can subtract.
    Poison(&'static str),
    /// A value the incumbent renders into text this port does not build: an
    /// `orderIds` that is not an array of strings (node-postgres turns it
    /// into the array literal the read binds, and the message joins it), a
    /// template substitution of an object or array, or a member whose
    /// `JSON.stringify` text keeps JavaScript's member order. The group stalls
    /// until an operator hands it back to the incumbent.
    Unrendered(&'static str),
}

/// The read the incumbent makes for a stored fact, or `None` where it reads
/// and writes nothing (another type, or no orders). The result is the
/// PostgreSQL array literal node-postgres sends for `orderIds`.
pub fn lookup(row: &Fact) -> Result<Option<String>, Stop> {
    if row.kind != ISSUED && row.kind != FAILED {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    match data.get("orderIds") {
        None | Some(Value::Null) => Err(Stop::Poison("orderIds")),
        // `"".length === 0`.
        Some(Value::String(s)) if s.is_empty() => Ok(None),
        Some(Value::Array(ids)) if ids.is_empty() => Ok(None),
        Some(Value::Array(ids)) => {
            let ids: Option<Vec<&str>> = ids.iter().map(Value::as_str).collect();
            ids.map(|ids| Some(array_literal(&ids)))
                .ok_or(Stop::Unrendered("orderIds"))
        }
        Some(_) => Err(Stop::Unrendered("orderIds")),
    }
}

/// node-postgres's `arrayString` over strings: each element quoted, with its
/// backslashes and quotes escaped.
pub fn array_literal(ids: &[&str]) -> String {
    let items: Vec<String> = ids
        .iter()
        .map(|id| format!("\"{}\"", id.replace('\\', "\\\\").replace('"', "\\\"")))
        .collect();
    format!("{{{}}}", items.join(","))
}

/// `row?.buyer_email?.trim() ? row.buyer_email.trim() : null` over the read's
/// first row, with JavaScript's whitespace.
pub fn recipient(email: Option<&str>) -> Option<String> {
    let email = js::trim(email?);
    (!email.is_empty()).then(|| email.to_owned())
}

/// The incumbent's enqueue for a refund whose recipient resolved to `email`
/// and `account` (`buyer_account_id`). `now` is the outbox clock's
/// `toISOString()`, stamped on the new delivery.
pub fn plan(row: &Fact, email: &str, account: Option<&str>, now: &str) -> Result<Statement, Stop> {
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    let message = message(row, data, email, account)?;
    Ok(Statement {
        sql: ENQUEUE_SQL,
        values: vec![
            // `createNotificationDeliveryId`: a message's only email channel
            // is delivered under its idempotency key.
            message.idempotency_key.clone(),
            message.idempotency_key,
            CHANNEL.to_owned(),
            row.kind.clone(),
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
    })
}

/// The notification `mapRefundIssuedToTransactionalEmail` or
/// `mapRefundFailedToTransactionalEmail` builds through
/// `createTransactionalEmailNotificationMessage`, and its one email channel.
#[derive(Debug, PartialEq, Eq)]
pub struct Message {
    pub idempotency_key: String,
    pub correlation_id: String,
    pub message_json: String,
    pub channel_json: String,
}

/// The template id and subject lead of each refund outcome.
fn outcome(kind: &str) -> Option<(&'static str, &'static str)> {
    match kind {
        ISSUED => Some(("refund_issued", "Refund issued for ")),
        FAILED => Some(("refund_failed", "Refund needs review for ")),
        _ => None,
    }
}

pub fn message(
    row: &Fact,
    data: &Map<String, Value>,
    email: &str,
    account: Option<&str>,
) -> Result<Message, Stop> {
    let (template_id, lead) = outcome(&row.kind).ok_or(Stop::Data)?;
    // The read admitted only an array of strings.
    let ids: Vec<&str> = match data.get("orderIds") {
        Some(Value::Array(ids)) => ids.iter().filter_map(Value::as_str).collect(),
        _ => return Err(Stop::Unrendered("orderIds")),
    };
    let refund_id = data.get("refundId");
    let payment_id = data.get("paymentId");
    // One order names it; several name the payment.
    let named = if ids.len() == 1 {
        ids[0].to_owned()
    } else {
        template(payment_id, "paymentId")?
    };
    let subject = format!("{lead}{named}");
    let idempotency_key = format!(
        "payments:{template_id}:{}",
        template(refund_id, "refundId")?
    );
    let correlation_id = row.trace_id.clone().unwrap_or_else(|| row.id.clone());
    let mut template_fields = vec![
        ("refundId", json(refund_id, "refundId")?),
        ("paymentId", json(payment_id, "paymentId")?),
        ("orderIds", Some(text(&ids.join(", ")))),
        ("amount", json(data.get("amount"), "amount")?),
        (
            "currencyCode",
            json(data.get("currencyCode"), "currencyCode")?,
        ),
    ];
    if row.kind == ISSUED {
        template_fields.extend(parts(data)?);
    }
    let template_data = object(&template_fields);
    let subject_text = text(&subject);
    let template_id = text(template_id);
    let channel_json = object(&[
        ("channel", Some(text(CHANNEL))),
        (
            "to",
            Some(format!("[{}]", object(&[("email", Some(text(email)))]))),
        ),
        ("subject", Some(subject_text.clone())),
        ("templateId", Some(template_id.clone())),
        ("templateVersion", Some("1".to_owned())),
        ("templateData", Some(template_data.clone())),
    ]);
    let message_json = object(&[
        ("messageType", Some(text(&row.kind))),
        ("criticality", Some(text(CRITICALITY))),
        (
            "recipientAccountId",
            Some(account.map_or_else(|| "null".to_owned(), text)),
        ),
        ("title", Some(subject_text.clone())),
        ("body", Some(subject_text)),
        ("templateId", Some(template_id)),
        ("templateVersion", Some("1".to_owned())),
        ("locale", Some(text("en"))),
        ("templateData", Some(template_data)),
        ("channels", Some(format!("[{channel_json}]"))),
        ("idempotencyKey", Some(text(&idempotency_key))),
        ("correlationId", Some(text(&correlation_id))),
        (
            "actor",
            Some(object(&[
                ("userId", Some("null".to_owned())),
                ("accountId", Some("null".to_owned())),
            ])),
        ),
    ]);
    Ok(Message {
        idempotency_key,
        correlation_id,
        message_json,
        channel_json,
    })
}

/// The card's and the wallet's part of an issued refund, which only a refund
/// with a wallet part names.
fn parts(data: &Map<String, Value>) -> Result<Vec<(&'static str, Option<String>)>, Stop> {
    const WALLET: &str = "balanceCreditRefundAmount";
    let part = match data.get(WALLET) {
        None | Some(Value::Null | Value::Bool(false)) => return Ok(Vec::new()),
        Some(Value::Number(number)) if number.as_f64() == Some(0.0) => return Ok(Vec::new()),
        Some(Value::String(text)) if text.is_empty() => return Ok(Vec::new()),
        part => part,
    };
    let wallet = cents(part).ok_or(Stop::Poison(WALLET))?;
    if wallet == 0 {
        return Ok(Vec::new());
    }
    let amount = cents(data.get("amount")).ok_or(Stop::Poison("amount"))?;
    let processor = amount - wallet;
    // `centsToMoneyAmount` refuses less than nothing.
    if processor < 0 {
        return Err(Stop::Poison("amount"));
    }
    let processor = format!("{}.{:02}", processor / 100, processor % 100);
    Ok(vec![
        ("processorRefundAmount", Some(text(&processor))),
        (WALLET, json(part, WALLET)?),
    ])
}

/// `moneyToCents`: a decimal of at most two places from 0 to 9999999999.99, and
/// `None` for anything else, which it throws for.
fn cents(value: Option<&Value>) -> Option<i64> {
    let text = js::trim(value?.as_str()?);
    let (whole, places) = text.split_once('.').unwrap_or((text, "00"));
    let digits = |part: &str| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit());
    if !digits(whole) || !digits(places) || places.len() > 2 {
        return None;
    }
    let whole = whole.trim_start_matches('0');
    if whole.len() > 10 {
        return None;
    }
    format!("{whole}{places:0<2}").parse().ok()
}

/// A value the message renders: a member of the event's data.
pub trait Rendered {
    fn value(&self) -> Option<Value>;
}
impl Rendered for Option<&Value> {
    fn value(&self) -> Option<Value> {
        self.cloned()
    }
}

/// A member's `JSON.stringify` text; `None` is undefined, which the
/// serializer omits. An object anywhere inside stalls: its text keeps
/// JavaScript's member order, which a parsed value does not carry.
fn json(value: impl Rendered, name: &'static str) -> Result<Option<String>, Stop> {
    fn ordered(value: &Value) -> bool {
        match value {
            Value::Object(_) => false,
            Value::Array(items) => items.iter().all(ordered),
            _ => true,
        }
    }
    match value.value() {
        None => Ok(None),
        Some(value) if ordered(&value) => Ok(Some(js::stringify(&value))),
        Some(_) => Err(Stop::Unrendered(name)),
    }
}

/// A template literal's substitution of a primitive; undefined is
/// `undefined`. An object or array stalls.
fn template(value: impl Rendered, name: &'static str) -> Result<String, Stop> {
    match value.value() {
        None => Ok("undefined".to_owned()),
        Some(Value::Null) => Ok("null".to_owned()),
        Some(Value::Bool(b)) => Ok(b.to_string()),
        Some(value @ Value::Number(_)) => Ok(js::stringify(&value)),
        Some(Value::String(s)) => Ok(s),
        Some(Value::Array(_) | Value::Object(_)) => Err(Stop::Unrendered(name)),
    }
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
