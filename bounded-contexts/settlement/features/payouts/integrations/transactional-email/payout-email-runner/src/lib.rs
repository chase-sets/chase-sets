//! The leased Settlement payout-completed email replay pass, its replay-only
//! recovery and the operator's blocked-stream retry. No bootstrap, wake,
//! readiness or serving change. Each stored completed payout becomes the one
//! outbox insert of the incumbent
//! `buildSettlementPayoutTransactionalEmailProjectionHandlers`: the email
//! `mapPayoutCompletedToTransactionalEmail` builds, enqueued as the Postgres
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

pub const SUBSCRIPTION: &str = "settlement.settlement-payout-transactional-email-projection";
pub const PROJECTION: &str = "settlement-payout-transactional-email-projection";
pub const CHECKPOINT: &str = "settlement-payout-transactional-email-projection:settlement:v1";
pub const LEASE: &str =
    "projection-group:settlement.settlement-payout-transactional-email-projection";
pub const COMPLETED: &str = "settlement.payout.completed";
/// The worker graph's event types, which the event page binds.
pub const EVENT_TYPES: [&str; 1] = [COMPLETED];
/// The handler set's default `streamPrefixes`: the context's own streams.
pub const STREAM_PREFIXES: &[&str] = &["settlement."];
/// The outbox's `DEFAULT_MAX_ATTEMPTS`; the handler passes none.
pub const MAX_ATTEMPTS: &str = "5";
pub const CHANNEL: &str = "email";
pub const CRITICALITY: &str = "commerce";
pub const TEMPLATE_ID: &str = "payout_completed";

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "settlement",
    target: "settlement",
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
    rejected: "settlement payout email mutation rejected",
    interrupted: "settlement payout email transaction interrupted",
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
    /// The incumbent's recipient read throws: no destination snapshot to read
    /// `email` from, or an email that is not a string to `trim`. That
    /// quarantines the stream.
    Poison(&'static str),
    /// An object or array the incumbent renders into text: a template
    /// substitution, or a member whose `JSON.stringify` text keeps
    /// JavaScript's member order. This port does not build those, so the
    /// group stalls until an operator hands it back to the incumbent.
    Unrendered(&'static str),
}

/// The incumbent's enqueue for a stored fact, or `None` where it writes
/// nothing (another type, or no recipient email). `now` is the outbox
/// clock's `toISOString()`, stamped on the new delivery.
pub fn plan(row: &Fact, now: &str) -> Result<Option<Statement>, Stop> {
    if row.kind != COMPLETED {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    let Some(email) = recipient(data)? else {
        return Ok(None);
    };
    let message = message(row, data, &email)?;
    Ok(Some(Statement {
        sql: ENQUEUE_SQL,
        values: vec![
            // `createNotificationDeliveryId`: a message's only email channel
            // is delivered under its idempotency key.
            message.idempotency_key.clone(),
            message.idempotency_key,
            CHANNEL.to_owned(),
            COMPLETED.to_owned(),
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

/// `data.notificationEmail?.trim() || null`. An absent or null email reads
/// as undefined; calling `trim` on anything but a string throws.
pub fn recipient(data: &Map<String, Value>) -> Result<Option<String>, Stop> {
    match data.get("notificationEmail") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(email)) => {
            let email = js::trim(email);
            Ok((!email.is_empty()).then(|| email.to_owned()))
        }
        Some(_) => Err(Stop::Poison("notificationEmail")),
    }
}

/// The notification `mapPayoutCompletedToTransactionalEmail` builds through
/// `createTransactionalEmailNotificationMessage`, and its one email channel.
#[derive(Debug, PartialEq, Eq)]
pub struct Message {
    pub idempotency_key: String,
    pub correlation_id: String,
    pub message_json: String,
    pub channel_json: String,
}

/// The fee the incumbent fills in when the fact has none.
const NO_FEE: &str = "0.00";

pub fn message(row: &Fact, data: &Map<String, Value>, email: &str) -> Result<Message, Stop> {
    let payout_id = data.get("payoutId");
    let reference = display_reference(payout_id).value();
    let reference = reference.as_ref();
    let amount = data.get("amount");
    let no_fee = Value::String(NO_FEE.to_owned());
    let requested = coalesce(&[data.get("requestedAmount"), amount]);
    let fee = coalesce(&[data.get("feeAmount"), Some(&no_fee)]);
    let net = coalesce(&[data.get("netAmount"), amount]);
    let subject = format!(
        "Payout {} completed",
        template(reference, "payoutReference")?
    );
    let idempotency_key = format!(
        "settlement:payout_completed:{}",
        template(payout_id, "payoutId")?
    );
    let correlation_id = row.trace_id.clone().unwrap_or_else(|| row.id.clone());
    let net_json = json(net, "netAmount")?;
    let template_data = object(&[
        ("payoutReference", json(reference, "payoutReference")?),
        ("amount", net_json.clone()),
        ("requestedAmount", json(requested, "requestedAmount")?),
        ("feeAmount", json(fee, "feeAmount")?),
        ("netAmount", net_json),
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
        ("messageType", Some(text(COMPLETED))),
        ("criticality", Some(text(CRITICALITY))),
        (
            "recipientAccountId",
            json(data.get("accountId"), "recipientAccountId")?,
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

/// `a ?? b`: the first operand that is neither undefined nor null, or the
/// last one as it is.
fn coalesce<'a>(operands: &[Option<&'a Value>]) -> Option<&'a Value> {
    let last = operands.last().copied().flatten();
    operands
        .iter()
        .copied()
        .flatten()
        .find(|value| !value.is_null())
        .or(last)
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
