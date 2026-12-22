//! The leased Payments payment-captured email replay pass, its replay-only
//! recovery and the operator's blocked-stream retry. No bootstrap, wake,
//! readiness or serving change. Each stored capture whose orders have a buyer
//! email in Payments' order inputs becomes the one outbox insert of the
//! incumbent `buildPaymentTransactionalEmailProjectionHandlers`: the email
//! `mapPaymentCapturedToTransactionalEmail` builds, enqueued as the Postgres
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

pub const SUBSCRIPTION: &str = "payments.payments-payment-transactional-email-projection";
pub const PROJECTION: &str = "payments-payment-transactional-email-projection";
pub const CHECKPOINT: &str = "payments-payment-transactional-email-projection:payments:v1";
pub const LEASE: &str = "projection-group:payments.payments-payment-transactional-email-projection";
pub const CAPTURED: &str = "payments.payment-captured";
/// The worker graph's event types, which the event page binds.
pub const EVENT_TYPES: [&str; 1] = [CAPTURED];
/// The handler set's default `streamPrefixes`: the context's own streams.
pub const STREAM_PREFIXES: &[&str] = &["payments."];
/// The outbox's `DEFAULT_MAX_ATTEMPTS`; the handler passes none.
pub const MAX_ATTEMPTS: &str = "5";
pub const CHANNEL: &str = "email";
pub const CRITICALITY: &str = "commerce";
pub const TEMPLATE_ID: &str = "payment_captured";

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
    rejected: "payments payment email mutation rejected",
    interrupted: "payments payment email transaction interrupted",
};

/// `findBuyerEmailForOrders`'s read of Payments' order inputs, which the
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
    /// The incumbent's recipient read throws: `orderIds` is absent or null,
    /// so it has no `length` to read. That quarantines the stream.
    Poison(&'static str),
    /// A value the incumbent renders into text this port does not build: an
    /// `orderIds` that is not an array of strings (node-postgres turns it
    /// into the array literal the read binds), a template substitution of an
    /// object or array, or a member whose `JSON.stringify` text keeps
    /// JavaScript's member order. The group stalls until an operator hands it
    /// back to the incumbent.
    Unrendered(&'static str),
}

/// The read the incumbent makes for a stored fact, or `None` where it reads
/// and writes nothing (another type, or no orders). The result is the
/// PostgreSQL array literal node-postgres sends for `orderIds`.
pub fn lookup(row: &Fact) -> Result<Option<String>, Stop> {
    if row.kind != CAPTURED {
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

/// The incumbent's enqueue for a capture whose recipient resolved to `email`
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
            CAPTURED.to_owned(),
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

/// The notification `mapPaymentCapturedToTransactionalEmail` builds
/// through `createTransactionalEmailNotificationMessage`, and its one
/// email channel.
#[derive(Debug, PartialEq, Eq)]
pub struct Message {
    pub idempotency_key: String,
    pub correlation_id: String,
    pub message_json: String,
    pub channel_json: String,
}

pub fn message(
    row: &Fact,
    data: &Map<String, Value>,
    email: &str,
    account: Option<&str>,
) -> Result<Message, Stop> {
    let payment_id = data.get("paymentId");
    // A payment over exactly one order borrows that order's reference; the
    // read admitted only string orders.
    let reference: Option<Value> = match data.get("orderIds") {
        Some(Value::Array(ids)) if ids.len() == 1 => display_reference(ids.first()).value(),
        _ => payment_id.cloned(),
    };
    let reference = reference.as_ref();
    let subject = format!(
        "Payment received for {}",
        template(reference, "paymentReference")?
    );
    let idempotency_key = format!(
        "payments:payment_captured:{}",
        template(payment_id, "paymentId")?
    );
    let correlation_id = row.trace_id.clone().unwrap_or_else(|| row.id.clone());
    let template_data = object(&[
        ("paymentReference", json(reference, "paymentReference")?),
        ("amount", json(data.get("amount"), "amount")?),
        (
            "currencyCode",
            json(data.get("currencyCode"), "currencyCode")?,
        ),
    ]);
    let subject_text = text(&subject);
    let template_id = text(TEMPLATE_ID);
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
        ("messageType", Some(text(CAPTURED))),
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

const CROCKFORD: &str = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/// `deriveDisplayReferenceOrRaw` with the default suffix: a typed ULID with a
/// known prefix becomes its display reference, and anything else, including
/// a value that is not a string, is returned as it is.
pub fn display_reference(id: Option<&Value>) -> Option<Reference<'_>> {
    let Some(Value::String(raw)) = id else {
        return id.map(Reference::Raw);
    };
    let mut parts = raw.split('_');
    let (Some(prefix), Some(ulid), None) = (parts.next(), parts.next(), parts.next()) else {
        return Some(Reference::Raw(id.unwrap()));
    };
    let display = match prefix {
        "ord" => "ORD",
        "shp" => "SHP",
        "pyo" => "PYO",
        "sup" => "SUP",
        "wad" => "WAD",
        _ => return Some(Reference::Raw(id.unwrap())),
    };
    // `toUpperCase` is the default Unicode mapping, as Rust's is; the pattern
    // then admits only 26 ASCII Crockford characters, case-insensitively.
    let normalized = ulid.to_uppercase();
    if ulid.is_empty()
        || normalized.len() != 26
        || !normalized.chars().all(|c| CROCKFORD.contains(c))
    {
        return Some(Reference::Raw(id.unwrap()));
    }
    Some(Reference::Derived(format!(
        "{display}-{}",
        &normalized[18..]
    )))
}

/// A display reference, or the id the incumbent falls back to.
#[derive(Debug, PartialEq)]
pub enum Reference<'a> {
    Derived(String),
    Raw(&'a Value),
}

/// A value the message renders: a member of the event's data, or a derived
/// display reference.
pub trait Rendered {
    fn value(&self) -> Option<Value>;
}
impl Rendered for Option<&Value> {
    fn value(&self) -> Option<Value> {
        self.cloned()
    }
}
impl Rendered for Option<Reference<'_>> {
    fn value(&self) -> Option<Value> {
        match self {
            None => None,
            Some(Reference::Derived(s)) => Some(Value::String(s.clone())),
            Some(Reference::Raw(v)) => Some((*v).clone()),
        }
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
