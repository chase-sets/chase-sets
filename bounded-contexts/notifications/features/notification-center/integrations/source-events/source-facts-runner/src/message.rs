//! A `NotificationMessage` and its outbox rows, as the incumbent's outbox
//! writes them.
use crate::value::{Js, encode_component};
use chase_sets_projection_runner::{Fact, js};
use serde_json::Value;

/// The outbox's `DEFAULT_MAX_ATTEMPTS`; the handlers pass none.
pub const MAX_ATTEMPTS: &str = "5";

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

/// One enqueue's binds, each the text node-postgres sends for the incumbent's
/// value.
pub type Enqueue = [String; 15];

/// One channel's name and its JSON text.
#[derive(Debug, PartialEq, Eq)]
pub struct Channel {
    pub name: &'static str,
    pub json: String,
}

/// A web channel to an account.
pub fn web(account: &Js, href: Option<&str>) -> Channel {
    web_to("accountId", account, href)
}

pub fn web_to(kind: &'static str, recipient: &Js, href: Option<&str>) -> Channel {
    Channel {
        name: "web",
        json: object(&[
            ("channel", Some(text("web"))),
            ("recipient", Some(object(&[(kind, recipient.json())]))),
            ("actionHref", href.map(text)),
        ]),
    }
}

/// An email channel to one address, with the members the mapper gives beside
/// it.
pub fn email(address: &str, rest: &[(&str, Option<String>)]) -> Channel {
    let mut fields = vec![
        ("channel", Some(text("email"))),
        (
            "to",
            Some(format!("[{}]", object(&[("email", Some(text(address)))]))),
        ),
    ];
    fields.extend_from_slice(rest);
    Channel {
        name: "email",
        json: object(&fields),
    }
}

/// One notification. An undefined member is left out of its JSON.
#[derive(Debug)]
pub struct Message {
    pub message_type: &'static str,
    pub criticality: &'static str,
    pub category: Option<&'static str>,
    pub recipient: Js,
    pub title: String,
    pub body: String,
    pub href: Option<String>,
    pub template_id: &'static str,
    pub template_version: Js,
    pub template_data: String,
    pub channels: Vec<Channel>,
    pub key: String,
    /// `actor.accountId`; no mapper names a user.
    pub actor: Js,
}

impl Message {
    pub fn json(&self, correlation: &str) -> String {
        let channels: Vec<&str> = self.channels.iter().map(|c| c.json.as_str()).collect();
        object(&[
            ("messageType", Some(text(self.message_type))),
            ("criticality", Some(text(self.criticality))),
            ("category", self.category.map(text)),
            ("recipientAccountId", self.recipient.json()),
            ("title", Some(text(&self.title))),
            ("body", Some(text(&self.body))),
            ("actionHref", self.href.as_deref().map(text)),
            ("templateId", Some(text(self.template_id))),
            ("templateVersion", self.template_version.json()),
            ("locale", Some(text("en"))),
            ("templateData", Some(self.template_data.clone())),
            ("channels", Some(format!("[{}]", channels.join(",")))),
            ("idempotencyKey", Some(text(&self.key))),
            ("correlationId", Some(text(correlation))),
            (
                "actor",
                Some(object(&[
                    ("userId", Some("null".to_owned())),
                    ("accountId", self.actor.json()),
                ])),
            ),
        ])
    }

    /// The message's rows in its channel order. `now` is the outbox clock's
    /// `toISOString()`, which stamps every row of the message, and `projection`
    /// the group that tells it.
    pub fn enqueues(&self, row: &Fact, projection: &str, now: &str) -> Vec<Enqueue> {
        let correlation = row.trace_id.as_deref().unwrap_or(&row.id);
        let json = self.json(correlation);
        self.channels
            .iter()
            .enumerate()
            .map(|(index, channel)| {
                [
                    // `createNotificationDeliveryId`: no mapper makes email a
                    // message's only channel, so every delivery takes the
                    // encoded form.
                    format!(
                        "notification-delivery:v1:{}:{}:{}",
                        encode_component(&self.key),
                        channel.name,
                        index + 1
                    ),
                    self.key.clone(),
                    channel.name.to_owned(),
                    self.message_type.to_owned(),
                    self.criticality.to_owned(),
                    correlation.to_owned(),
                    json.clone(),
                    channel.json.clone(),
                    row.id.clone(),
                    row.position.to_string(),
                    row.occurred_at.clone(),
                    projection.to_owned(),
                    MAX_ATTEMPTS.to_owned(),
                    now.to_owned(),
                    now.to_owned(),
                ]
            })
            .collect()
    }
}

pub fn text(s: &str) -> String {
    js::stringify(&Value::String(s.to_owned()))
}

/// `JSON.stringify` of an object literal in its member order, omitting the
/// undefined members.
pub fn object(fields: &[(&str, Option<String>)]) -> String {
    let body: Vec<String> = fields
        .iter()
        .filter_map(|(k, v)| v.as_ref().map(|v| format!("{}:{v}", text(k))))
        .collect();
    format!("{{{}}}", body.join(","))
}
