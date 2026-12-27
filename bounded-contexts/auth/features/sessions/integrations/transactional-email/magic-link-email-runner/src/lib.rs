//! The leased Auth sign-in link email replay pass, its replay-only recovery and
//! the operator's blocked-stream retry. No bootstrap, wake, readiness or serving
//! change. Each stored link request whose token is still waiting to be sent
//! becomes the one outbox insert of the incumbent
//! `buildAuthSessionTransactionalEmailProjectionHandlers`, and the token is then
//! cleared from Auth's link row in the same transaction. See the README for what
//! it does not cover.
use chase_sets_projection_runner::{Cascades, Fact, Replay, js};
use serde_json::{Map, Value};
use std::num::{NonZeroU32, NonZeroUsize};
use std::time::Duration;

pub mod link;
#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

pub const SUBSCRIPTION: &str = "auth.auth-session-transactional-email-projection";
pub const PROJECTION: &str = "auth-session-transactional-email-projection";
pub const CHECKPOINT: &str = "auth-session-transactional-email-projection:auth:v1";
pub const LEASE: &str = "projection-group:auth.auth-session-transactional-email-projection";
pub const REQUESTED: &str = "auth.magic-link.requested";
/// The worker graph's event types, which the event page binds.
pub const EVENT_TYPES: [&str; 1] = [REQUESTED];
/// The handler set's default `streamPrefixes`: the context's own streams.
pub const STREAM_PREFIXES: &[&str] = &["auth."];
/// The outbox's `DEFAULT_MAX_ATTEMPTS`; the handler passes none.
pub const MAX_ATTEMPTS: &str = "5";
pub const CHANNEL: &str = "email";
pub const CRITICALITY: &str = "security";
pub const TEMPLATE_ID: &str = "auth_magic_link";
pub const SUBJECT: &str = "Your Chase Sets sign-in link";

pub const REPLAY: Replay = Replay {
    subscription: SUBSCRIPTION,
    projection: PROJECTION,
    source: "auth",
    target: "auth",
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
    rejected: "auth sign-in email mutation rejected",
    interrupted: "auth sign-in email transaction interrupted",
};

/// The incumbent's read of a link's waiting token, verbatim.
pub const TOKEN_SQL: &str = "SELECT delivery_token
     FROM identity_magic_link_tokens
     WHERE token_id = $1
       AND consumed_at IS NULL
       AND expires_at > now()";

/// The incumbent's clear of a queued link's token, verbatim.
pub const CLEAR_SQL: &str = "UPDATE identity_magic_link_tokens
     SET delivery_token = NULL
     WHERE token_id = $1";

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

/// The enqueue's binds, each the text node-postgres sends for the incumbent's
/// value. They hold a live sign-in link, so nothing outside a test formats them.
#[cfg_attr(test, derive(Debug))]
#[derive(PartialEq)]
pub struct Statement {
    pub values: Vec<String>,
}

/// A fact this port does not write.
#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    /// `event.data` is not a JSON object. The incumbent's page read refuses
    /// such a row before any handler runs, so its group stalls on it.
    Data,
    /// A value the incumbent renders or reads in a way this port does not
    /// evaluate. The group stalls until an operator hands it back.
    Unported(&'static str),
}

/// A link request the incumbent looks a token up for.
#[derive(Debug, PartialEq, Eq)]
pub struct Request {
    pub token_id: String,
}

/// The link a fact requests, or `None` where the incumbent finds no token:
/// another type, or a link id that is absent or null, which its lookup compares
/// with NULL.
pub fn request(row: &Fact) -> Result<Option<Request>, Stop> {
    if row.kind != REQUESTED {
        return Ok(None);
    }
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    let token_id = match data.get("tokenId") {
        None | Some(Value::Null) => return Ok(None),
        Some(Value::String(id)) => id.clone(),
        // node-postgres sends a number or boolean as its text.
        Some(value @ (Value::Bool(_) | Value::Number(_))) => js::stringify(value),
        Some(Value::Array(_) | Value::Object(_)) => return Err(Stop::Unported("tokenId")),
    };
    Ok(Some(Request { token_id }))
}

/// The incumbent's enqueue for a request whose link still has `token` waiting.
/// `now` is the outbox clock's `toISOString()`, stamped on the new delivery.
pub fn plan(row: &Fact, request: &Request, token: &str, now: &str) -> Result<Statement, Stop> {
    let data = row.payload.as_object().ok_or(Stop::Data)?;
    let link = link::build(token, data)?;
    let key = format!("auth:magic-link:{}", request.token_id);
    let correlation_id = row.trace_id.as_deref().unwrap_or(&row.id);
    let subject = text(SUBJECT);
    let template_id = text(TEMPLATE_ID);
    let template_data = object(&[("magicLink", Some(text(&link)))]);
    let channel_json = object(&[
        ("channel", Some(text(CHANNEL))),
        (
            "to",
            Some(format!("[{}]", object(&[("email", email(data)?)]))),
        ),
        ("subject", Some(subject.clone())),
        ("templateId", Some(template_id.clone())),
        ("templateVersion", Some("1".to_owned())),
        ("templateData", Some(template_data.clone())),
    ]);
    let message_json = object(&[
        ("messageType", Some(text(REQUESTED))),
        ("criticality", Some(text(CRITICALITY))),
        ("title", Some(subject.clone())),
        ("body", Some(subject)),
        ("templateId", Some(template_id)),
        ("templateVersion", Some("1".to_owned())),
        ("locale", Some(text("en"))),
        ("templateData", Some(template_data)),
        ("channels", Some(format!("[{channel_json}]"))),
        ("idempotencyKey", Some(text(&key))),
        ("correlationId", Some(text(correlation_id))),
        (
            "actor",
            Some(object(&[
                ("userId", Some("null".to_owned())),
                ("accountId", Some("null".to_owned())),
            ])),
        ),
    ]);
    Ok(Statement {
        values: vec![
            // `createNotificationDeliveryId`: a message's only email channel
            // is delivered under its idempotency key.
            key.clone(),
            key,
            CHANNEL.to_owned(),
            REQUESTED.to_owned(),
            CRITICALITY.to_owned(),
            correlation_id.to_owned(),
            message_json,
            channel_json,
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

/// The recipient's `JSON.stringify` text as the fact stores it; `None` is
/// undefined, which the serializer omits. An object anywhere inside stalls: its
/// text keeps JavaScript's member order, which a parsed value does not carry.
fn email(data: &Map<String, Value>) -> Result<Option<String>, Stop> {
    fn ordered(value: &Value) -> bool {
        match value {
            Value::Object(_) => false,
            Value::Array(items) => items.iter().all(ordered),
            _ => true,
        }
    }
    match data.get("email") {
        None => Ok(None),
        Some(value) if ordered(value) => Ok(Some(js::stringify(value))),
        Some(_) => Err(Stop::Unported("email")),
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
