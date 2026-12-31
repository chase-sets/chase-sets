//! What Twilio tells of a message, or sends us: `parseTwilioMessagingWebhook`.

use super::{Parts, Stop, record::Event};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use chase_sets_projection_runner::js;
use reqwest::Url;
use ring::hmac;
use serde_json::json;
use std::collections::HashMap;
use subtle::ConstantTimeEq as _;

pub struct Twilio(hmac::Key);

impl Twilio {
    pub fn new(token: &str) -> Self {
        Self(hmac::Key::new(
            hmac::HMAC_SHA1_FOR_LEGACY_USE_ONLY,
            token.as_bytes(),
        ))
    }

    /// None for a request that names no message.
    pub fn event(
        &self,
        call: &Parts,
        sent: &[u8],
        received_at: String,
    ) -> Result<Option<Event>, Stop> {
        let form = form(sent);
        let url = self.signed_address(call, &form)?;
        let said = |name: &str| form.get(name).map(String::as_str);
        let id = said("MessageSid").or(said("SmsSid")).unwrap_or_default();
        if id.is_empty() {
            return Ok(None);
        }
        let mut asked = url.query_pairs();
        let delivery = asked.find(|(name, _)| name == "deliveryId");
        let status = known(said("MessageStatus").or(said("SmsStatus")));
        let body = known(said("Body"));
        let kind = if status.is_some() {
            "delivery-status"
        } else {
            "inbound-message"
        };
        let status = status.or(body.map(|_| "received"));
        let occurred_at = known(said("Timestamp")).unwrap_or(&received_at);
        Ok(Some(Event::of_message(json!({
            "providerEventId": format!("twilio:{id}:{kind}:{}", status.unwrap_or("unknown")),
            "providerName": "twilio",
            "eventKind": kind,
            "providerMessageId": id,
            "deliveryId": known(delivery.as_ref().map(|(_, value)| &**value)),
            "status": status,
            "failureCode": known(said("ErrorCode")),
            "failureMessage": known(said("ErrorMessage")),
            "fromPhoneNumber": known(said("From")),
            "toPhoneNumber": known(said("To")),
            "body": body,
            "occurredAt": occurred_at,
            "receivedAt": received_at,
        }))))
    }

    /// `verifyTwilioSignature`: Twilio signs the address it was told to call and, after it, every name and
    /// value of the form, sorted by the names. Gives that address.
    fn signed_address(&self, call: &Parts, form: &HashMap<String, String>) -> Result<Url, Stop> {
        let signature = known(call.signature.as_deref())
            .ok_or_else(|| Stop::refused("Twilio webhook signature is required."))?;
        let wrong = || Stop::refused("Twilio webhook signature verification failed.");
        // The query as `new URL()` writes it. The host stays as the caller wrote it.
        let query = Url::parse(&format!("https://local.invalid/?{}", call.query));
        let query = query.map_err(|_| wrong())?;
        let query = query.query().filter(|query| !query.is_empty());
        let query = query.map(|query| format!("?{query}")).unwrap_or_default();
        let origin = call.origin.as_deref().ok_or_else(wrong)?;
        let address = format!("{origin}{}{query}", call.path);

        let mut entries: Vec<_> = form.iter().collect();
        // As JavaScript compares texts, which is not by their bytes.
        entries.sort_by(|(a, _), (b, _)| a.encode_utf16().cmp(b.encode_utf16()));
        let mut signed = hmac::Context::with_key(&self.0);
        signed.update(address.as_bytes());
        for (name, value) in entries {
            signed.update(name.as_bytes());
            signed.update(value.as_bytes());
        }
        let expected = STANDARD.encode(signed.sign());
        // Whether the lengths differ is no secret.
        if !bool::from(expected.as_bytes().ct_eq(signature.as_bytes())) {
            return Err(wrong());
        }
        Url::parse(&address).map_err(|_| wrong())
    }
}

/// `new URLSearchParams(body)`, where the last value of a name counts.
fn form(sent: &[u8]) -> HashMap<String, String> {
    let text = String::from_utf8_lossy(sent);
    let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
    let text = text.strip_prefix('?').unwrap_or(text);
    form_urlencoded::parse(text.as_bytes())
        .into_owned()
        .collect()
}

/// `normalizeOptional`
fn known(value: Option<&str>) -> Option<&str> {
    value.map(js::trim).filter(|value| !value.is_empty())
}
