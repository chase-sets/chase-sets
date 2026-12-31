//! What is to be sent to somebody: `enqueueNotification` of `infrastructure/notification-outbox`, for a delivery
//! that nobody has asked for before. Nothing is sent here. The worker sends what is stored.

use crate::changes::{Ended, late};
use chase_sets_api_mounts::coerce;
use chase_sets_event_store::{Session, ToSql, Type, now};
use serde_json::Value;

const SEND: &str = "INSERT INTO notification_outbox \
        (delivery_id, idempotency_key, channel, message_type, criticality, correlation_id, message_json, \
        channel_json, source_event_id, source_global_position, source_occurred_at, projection_name, status, \
        attempt_count, max_attempts, next_attempt_at, created_at, updated_at) \
    VALUES ($1, $2, $3, $4, 'security', $5, $6, $7, $8, 0, $9::text::timestamptz, $10, 'pending', 0, $12, \
        $11::text::timestamptz, $11::text::timestamptz, $11::text::timestamptz)";

/// Where a message comes from.
pub struct Source<'a> {
    pub id: &'a str,
    pub projection: &'a str,
    pub at: &'a str,
    /// How often it is tried to be sent.
    pub tries: i32,
}

/// `DEFAULT_MAX_ATTEMPTS`
pub const TRIES: i32 = 5;

/// Keeps one delivery for each channel of a message.
pub async fn send(
    session: &mut Session,
    message: &Value,
    source: &Source<'_>,
) -> Result<(), Ended> {
    let of = |name: &str| message[name].as_str().unwrap_or_default();
    let key = of("idempotencyKey");
    let channels = message["channels"]
        .as_array()
        .map_or(&[][..], Vec::as_slice);
    let (text, at) = (message.to_string(), now());
    for (index, channel) in channels.iter().enumerate() {
        let sort = channel["channel"].as_str().unwrap_or_default();
        let id = delivery(key, sort, index, channels.len());
        let channel = channel.to_string();
        let params = [
            id.as_str(),
            key,
            sort,
            of("messageType"),
            of("correlationId"),
            &text,
            &channel,
            source.id,
            source.at,
            source.projection,
            &at,
        ];
        let texts = params
            .iter()
            .map(|it| (it as &(dyn ToSql + Sync), Type::TEXT));
        let mut params = texts.collect::<Vec<_>>();
        params.push((&source.tries, Type::INT4));
        session.execute(SEND, &params).await.map_err(late)?;
    }
    Ok(())
}

/// `createNotificationDeliveryId`: a single email goes by the key of its message.
fn delivery(key: &str, sort: &str, index: usize, count: usize) -> String {
    if count == 1 && sort == "email" {
        return key.to_owned();
    }
    let key = coerce::encode_uri_component(key);
    format!("notification-delivery:v1:{key}:{sort}:{}", index + 1)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_delivery_is_named_by_its_message_and_its_place() {
        assert_eq!(delivery("auth:a:1", "email", 0, 1), "auth:a:1");
        let second = "notification-delivery:v1:auth%3Aa%3A1:email:2";
        assert_eq!(delivery("auth:a:1", "email", 1, 2), second);
        let text = "notification-delivery:v1:auth%3Aa%3A1:sms:1";
        assert_eq!(delivery("auth:a:1", "sms", 0, 1), text);
    }
}
