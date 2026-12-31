//! A provider's event as it is kept: the two stores of provider events in `services.ts`. The provider's
//! id of it is the row's key, so telling it again changes nothing.

use super::Stop;
use chase_sets_event_store::{Session, Type};
use serde_json::Value;

const EMAIL: &str = "INSERT INTO notification_email_provider_events (provider_event_id, provider_name, \
    event_kind, provider_object_reference, recipients_json, occurred_at, received_at, payload_json) \
    VALUES ($1, $2, $3, $4, $5, $6::timestamptz, $7::timestamptz, $8) \
    ON CONFLICT (provider_event_id) DO NOTHING";

const MESSAGE: &str = "INSERT INTO notification_mobile_message_provider_events (provider_event_id, \
    provider_name, event_kind, provider_object_reference, delivery_id, status, failure_code, \
    failure_message, from_phone_number, to_phone_number, message_body, occurred_at, received_at, \
    payload_json) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::timestamptz, \
    $13::timestamptz, $14) ON CONFLICT (provider_event_id) DO NOTHING";

/// The members of an event in the order TypeScript writes them, and which of them have a column.
#[derive(Debug)]
pub struct Event {
    into: &'static str,
    payload: Value,
    columns: &'static [&'static str],
}

impl Event {
    /// `EmailProviderWebhookEvent`
    pub fn of_email(payload: Value) -> Self {
        Self {
            into: EMAIL,
            payload,
            columns: &[
                "providerEventId",
                "providerName",
                "eventKind",
                "providerMessageId",
                "recipients",
                "occurredAt",
                "receivedAt",
            ],
        }
    }

    /// `MobileMessageProviderWebhookEvent`
    pub fn of_message(payload: Value) -> Self {
        Self {
            into: MESSAGE,
            payload,
            columns: &[
                "providerEventId",
                "providerName",
                "eventKind",
                "providerMessageId",
                "deliveryId",
                "status",
                "failureCode",
                "failureMessage",
                "fromPhoneNumber",
                "toPhoneNumber",
                "body",
                "occurredAt",
                "receivedAt",
            ],
        }
    }

    pub fn kind(&self) -> &Value {
        &self.payload["eventKind"]
    }

    pub fn message_id(&self) -> &Value {
        &self.payload["providerMessageId"]
    }

    #[cfg(test)]
    pub fn payload(&self) -> &Value {
        &self.payload
    }

    /// Whether it was new.
    pub async fn record(&self, db: &mut Session) -> Result<bool, Stop> {
        let text = |value: &Value| match value {
            Value::Null => None,
            Value::String(text) => Some(text.clone()),
            value => Some(value.to_string()),
        };
        let mut values: Vec<_> = (self.columns.iter())
            .map(|name| text(&self.payload[*name]))
            .collect();
        values.push(Some(self.payload.to_string()));
        let values: Vec<_> = values.iter().map(|it| (it as _, Type::TEXT)).collect();
        let rows = db.execute(self.into, &values).await;
        rows.map(|rows| rows > 0)
            .map_err(|why| Stop::Failed(why.to_string()))
    }
}
