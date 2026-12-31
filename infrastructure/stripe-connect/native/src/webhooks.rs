//! What Stripe's webhooks carry, once it is certain that Stripe sent it: `readStripeWebhookEvent` of
//! `stripe-config/wire.ts`.
use crate::trim;
use ring::hmac;
use serde::de::IgnoredAny;
use serde_json::Value;
use std::fmt;

/// How far from now a delivery may have been signed, in seconds.
const TOLERANCE: f64 = 300.0;

/// What the deliveries to one endpoint are signed with: the secret that is in use, and those it follows.
pub struct Secrets(Vec<hmac::Key>);

impl fmt::Debug for Secrets {
    /// Without the secrets.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Secrets").finish_non_exhaustive()
    }
}

/// Why a delivery is not looked at.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refused {
    /// Nobody knows that Stripe sent it. Whoever did is told why.
    Signature(&'static str),
    /// It is no event.
    Malformed,
    /// It is JSON that cannot be held here, such as half of a surrogate pair. Whether it is an event is not known.
    Unreadable,
}

impl Secrets {
    pub fn new<'a>(secrets: impl IntoIterator<Item = &'a str>) -> Self {
        let key = |secret: &str| hmac::Key::new(hmac::HMAC_SHA256, secret.as_bytes());
        Self(secrets.into_iter().map(key).collect())
    }

    /// The event of a delivery that was signed close to `now`, in seconds. It has an `id` and a `type`, which are
    /// text.
    pub fn event(&self, body: &[u8], signature: Option<&str>, now: i64) -> Result<Value, Refused> {
        let body = String::from_utf8_lossy(body);
        let body = body.strip_prefix('\u{feff}').unwrap_or(&body);
        self.verify(body, signature, now)
            .map_err(Refused::Signature)?;
        let event: Value = serde_json::from_str(body).map_err(|_| {
            match serde_json::from_str::<IgnoredAny>(body) {
                Ok(_) => Refused::Unreadable,
                Err(_) => Refused::Malformed,
            }
        })?;
        if event["id"].is_string() && event["type"].is_string() {
            Ok(event)
        } else {
            Err(Refused::Malformed)
        }
    }

    /// `verifyStripeSignature`
    fn verify(&self, body: &str, header: Option<&str>, now: i64) -> Result<(), &'static str> {
        let header = header.filter(|header| !header.is_empty());
        let header = header.ok_or("Stripe-Signature header is required.")?;
        let named = |name: &'static str| {
            let parts = header.split(',');
            let parts = parts.filter(move |part| trim(part).starts_with(name));
            parts.map(|part| trim(part.split('=').nth(1).unwrap_or_default()))
        };
        // Stripe signs with each of its secrets while one follows another.
        let signatures: Vec<_> = named("v1=").filter(|one| !one.is_empty()).collect();
        let at = named("t=").next().filter(|at| !at.is_empty());
        let (Some(at), false) = (at, signatures.is_empty()) else {
            return Err("Stripe webhook signature is malformed.");
        };
        let signed = seconds(at).ok_or("Stripe webhook signature timestamp is malformed.")?;
        if (now as f64 - signed).abs() > TOLERANCE {
            return Err("Stripe webhook signature timestamp is outside tolerance.");
        }
        let payload = format!("{at}.{body}");
        let is_right = self.0.iter().any(|key| {
            let mut signatures = signatures.iter();
            signatures.any(|one| hmac::verify(key, payload.as_bytes(), &bytes(one)).is_ok())
        });
        is_right
            .then_some(())
            .ok_or("Stripe webhook signature verification failed.")
    }
}

/// `Number.parseInt` with ten digits, for text without space around it.
fn seconds(text: &str) -> Option<f64> {
    let digits = text.strip_prefix(['+', '-']).unwrap_or(text);
    let length = digits.bytes().take_while(u8::is_ascii_digit).count();
    let value: f64 = digits[..length].parse().ok()?;
    value
        .is_finite()
        .then_some(if text.starts_with('-') { -value } else { value })
}

/// `Buffer.from(text, "hex")`: up to the first pair that is none.
fn bytes(text: &str) -> Vec<u8> {
    let digit = |byte: u8| char::from(byte).to_digit(16);
    let (pairs, _) = text.as_bytes().as_chunks::<2>();
    pairs
        .iter()
        .map_while(|&[high, low]| u8::try_from(digit(high)? * 16 + digit(low)?).ok())
        .collect()
}
