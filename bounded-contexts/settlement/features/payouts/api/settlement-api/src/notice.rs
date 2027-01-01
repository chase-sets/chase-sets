//! What a seller is told when their payouts go somewhere else than before: `payoutDestinationNotice` of
//! `payout-readiness/api/runtime.ts`, as the Postgres notification outbox stores it.

use chase_sets_api_mounts::coerce::encode_uri_component;
use chase_sets_event_store::{DbError, Param, Session, Type, now};
use chase_sets_projection_runner::js;
use serde_json::{Value, json};

const KIND: &str = "settlement.payout-destination-changed";
const CRITICALITY: &str = "security";
const TEMPLATE: &str = "settlement_payout_destination_changed";
const PROJECTION: &str = "settlement-payout-destination-friction";
const TITLE: &str = "Payout destination changed";
const BODY: &str = "The payout destination for your Chase Sets account changed. If this was not you, contact support before requesting a payout.";
const SETTINGS: &str = "/account/desk/settings";

/// `enqueueNotification`. The times are when it was seen and when it is stored.
const ENQUEUE: &str = "INSERT INTO notification_outbox ( \
        delivery_id, idempotency_key, channel, message_type, criticality, correlation_id, message_json, \
        channel_json, source_event_id, source_global_position, source_occurred_at, projection_name, status, \
        attempt_count, max_attempts, next_attempt_at, created_at, updated_at) \
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $2, 0, $9::text::timestamptz, $10, 'pending', 0, 5, \
        $11::text::timestamptz, $11::text::timestamptz, $11::text::timestamptz) \
    ON CONFLICT (delivery_id) DO UPDATE SET \
        message_type = EXCLUDED.message_type, \
        criticality = EXCLUDED.criticality, \
        correlation_id = EXCLUDED.correlation_id, \
        message_json = CASE WHEN notification_outbox.status = 'sent' THEN notification_outbox.message_json \
            ELSE EXCLUDED.message_json END, \
        channel_json = CASE WHEN notification_outbox.status = 'sent' THEN notification_outbox.channel_json \
            ELSE EXCLUDED.channel_json END, \
        source_event_id = EXCLUDED.source_event_id, \
        source_global_position = EXCLUDED.source_global_position, \
        source_occurred_at = EXCLUDED.source_occurred_at, \
        projection_name = EXCLUDED.projection_name, \
        max_attempts = GREATEST(notification_outbox.max_attempts, EXCLUDED.max_attempts), \
        next_attempt_at = CASE WHEN notification_outbox.status = 'sent' THEN notification_outbox.next_attempt_at \
            ELSE LEAST(notification_outbox.next_attempt_at, EXCLUDED.next_attempt_at) END, \
        updated_at = EXCLUDED.updated_at";

/// The message, and each way it goes: by email where there is an address, and always on the site.
fn message(account: &str, email: Option<&str>, at: &str) -> (Value, Vec<Value>) {
    let mut channels = Vec::new();
    let email = email.map(js::trim).filter(|email| !email.is_empty());
    if let Some(email) = email {
        channels.push(json!({
            "channel": "email",
            "to": [{ "email": email }],
            "subject": TITLE,
            "templateId": TEMPLATE,
            "templateVersion": 1,
            "templateData": { "changedAt": at },
        }));
    }
    channels.push(json!({
        "channel": "web",
        "recipient": { "accountId": account },
        "title": TITLE,
        "body": BODY,
        "actionHref": SETTINGS,
    }));
    let message = json!({
        "messageType": KIND,
        "criticality": CRITICALITY,
        "title": TITLE,
        "body": BODY,
        "actionHref": SETTINGS,
        "templateId": TEMPLATE,
        "templateVersion": 1,
        "locale": "en",
        "templateData": { "changedAt": at },
        "channels": channels,
        "idempotencyKey": key(account, at),
        "correlationId": correlation(account),
        "actor": { "userId": null, "accountId": account },
    });
    (message, channels)
}

fn key(account: &str, at: &str) -> String {
    format!("settlement:payout-destination-changed:{account}:{at}")
}

fn correlation(account: &str) -> String {
    format!("settlement:payout-destination:{account}")
}

/// `createNotificationDeliveryId`: a message that goes two ways is delivered under two names.
fn delivery(key: &str, channel: &str, index: usize) -> String {
    let key = encode_uri_component(key);
    format!("notification-delivery:v1:{key}:{channel}:{}", index + 1)
}

/// Puts the message in Settlement's own outbox, in the transaction the session has open.
pub async fn send(
    db: &mut Session,
    account: &str,
    email: Option<&str>,
    at: &str,
) -> Result<(), DbError> {
    let (message, channels) = message(account, email, at);
    let message = js::stringify(&message);
    let (key, correlation, now) = (key(account, at), correlation(account), now());
    for (index, channel) in channels.iter().enumerate() {
        let name = channel["channel"].as_str().ok_or(DbError::Column)?;
        let delivery = delivery(&key, name, index);
        let channel = js::stringify(channel);
        let params: [Param<'_>; 11] = [
            (&delivery, Type::TEXT),
            (&key, Type::TEXT),
            (&name, Type::TEXT),
            (&KIND, Type::TEXT),
            (&CRITICALITY, Type::TEXT),
            (&correlation, Type::TEXT),
            (&message, Type::TEXT),
            (&channel, Type::TEXT),
            (&at, Type::TEXT),
            (&PROJECTION, Type::TEXT),
            (&now, Type::TEXT),
        ];
        db.execute(ENQUEUE, &params).await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_message_goes_by_email_only_to_an_address() {
        let (told, channels) = message("acc_1", Some("a@example.test"), "then");
        let names: Vec<_> = channels.iter().map(|channel| &channel["channel"]).collect();
        assert_eq!(names, ["email", "web"]);
        assert_eq!(told["channels"], Value::Array(channels));
        let (_, channels) = message("acc_1", Some(" a@example.test\n"), "then");
        assert_eq!(channels[0]["to"], json!([{ "email": "a@example.test" }]));
        for none in [None, Some(""), Some(" \u{a0}\n")] {
            let (_, channels) = message("acc_1", none, "then");
            assert_eq!(channels.len(), 1, "{none:?}");
        }
        assert_eq!(
            delivery(&key("acc_1", "2026-01-02T03:04:05.000Z"), "web", 0),
            "notification-delivery:v1:settlement%3Apayout-destination-changed%3Aacc_1%3A2026-01-02T03%3A04%3A05.000Z:web:1"
        );
    }
}
