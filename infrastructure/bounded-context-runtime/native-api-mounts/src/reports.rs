//! What a payment provider reports by itself, whichever context it is for: how a delivery is answered, and when what it
//! tells of happened. infrastructure/http/provider-errors.ts and `stripeEventOccurredAt` of
//! infrastructure/stripe-config/wire.ts.
//!
//! The provider sends a delivery again until it is answered with 200. So what cannot be done now is answered with 400,
//! and what will never be done with 200.

#[cfg(feature = "reports")]
mod ingested;
#[cfg(feature = "reports")]
pub use ingested::{Counted, Ingested};

use crate::Answer;
use chase_sets_event_store::now;
use chase_sets_projection_runner::{
    js,
    time::{self, Parsed},
};
use http::StatusCode;
use serde_json::{Value, json};

/// JavaScript throws, or this host cannot tell what it would do.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Unclear;

/// `ProviderWebhookFailureClass`
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Class {
    /// With why, for whoever sent it.
    Signature(&'static str),
    Unknown,
    Schema,
    Failure,
    /// It was taken in before.
    Repeated,
}

impl Class {
    pub fn name(self) -> &'static str {
        match self {
            Self::Signature(_) => "signature-invalid",
            Self::Unknown => "unknown-event",
            Self::Schema => "schema-mismatch",
            Self::Failure => "handler-failure",
            Self::Repeated => "inbox-conflict",
        }
    }

    /// Whether the provider is to send it again.
    pub fn is_refused(self) -> bool {
        matches!(self, Self::Signature(_) | Self::Failure)
    }

    /// `providerWebhookFailureResponse`
    pub fn answer(self) -> Answer {
        let (code, message) = match self {
            Self::Signature(why) => ("provider_webhook_signature_invalid", why),
            Self::Failure => (
                "provider_webhook_handler_failure",
                "Provider webhook handler failed.",
            ),
            _ => {
                return Answer::ok(json!({
                    "received": true,
                    "ignored": true,
                    "failure_class": self.name(),
                }));
            }
        };
        let error = json!({
            "code": code,
            "message": message,
            "failure_class": self.name(),
            "retryable": true,
        });
        Answer::new(StatusCode::BAD_REQUEST, json!({ "error": error }))
    }
}

/// `value?.trim() || null` of what may be no text.
pub fn named(value: &Value) -> Option<&str> {
    value.as_str().map(js::trim).filter(|name| !name.is_empty())
}

/// This host's clock, as a delivery is signed with one.
pub fn now_in_seconds() -> i64 {
    match time::parse(&now()) {
        Parsed::Ms(ms) => ms.div_euclid(1_000),
        Parsed::NaN | Parsed::Unknown => 0,
    }
}

/// The milliseconds since 1970 that Stripe tells in seconds or in words, or None where it tells no time.
fn millis(told: &Value) -> Result<Option<f64>, Unclear> {
    let seconds = |seconds: f64| Ok(Some(seconds * 1_000.0));
    match told {
        Value::Number(told) => seconds(told.as_f64().ok_or(Unclear)?),
        Value::String(told) => {
            let digits = js::trim(told);
            if !digits.is_empty() && digits.bytes().all(|byte| byte.is_ascii_digit()) {
                return seconds(digits.parse().map_err(|_| Unclear)?);
            }
            // V8 reads no time without a digit, and a day alone as its start in UTC.
            if !told.bytes().any(|byte| byte.is_ascii_digit()) {
                return Ok(None);
            }
            let is_a_day = told.len() == 10 && !told.contains(char::is_whitespace);
            let start = is_a_day.then(|| format!("{told}T00:00:00Z"));
            match time::parse(start.as_deref().unwrap_or(told)) {
                Parsed::Ms(ms) => Ok(Some(ms as f64)),
                Parsed::NaN => Ok(None),
                Parsed::Unknown => Err(Unclear),
            }
        }
        _ => Ok(None),
    }
}

fn iso(ms: f64) -> Result<String, Unclear> {
    let ms = ms.trunc();
    let is_a_time = ms.abs() <= 8.64e15;
    let at = is_a_time.then(|| time::iso(ms as i64)).flatten();
    at.ok_or(Unclear)
}

/// `stripeTimestampToIso`
pub fn moment(told: &Value) -> Result<Option<String>, Unclear> {
    millis(told)?.map(iso).transpose()
}

/// `stripeEventOccurredAt`
pub fn occurred_at(created: &Value) -> Result<String, Unclear> {
    match millis(created)?.filter(|ms| ms.is_finite()) {
        Some(ms) => iso(ms),
        None => Ok(now()),
    }
}

/// `boundedMetricLabel`
pub fn label(kind: Option<&str>) -> String {
    let kind = kind.map(js::trim).unwrap_or_default();
    let mut label = String::new();
    let mut is_replaced = false;
    for char in kind.chars() {
        if char.is_ascii_alphanumeric() || "_.-".contains(char) {
            label.push(char);
            is_replaced = false;
        } else if !is_replaced {
            label.push('_');
            is_replaced = true;
        }
    }
    label.truncate(80);
    if label.is_empty() {
        "none".into()
    } else {
        label
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_event_has_a_time_in_seconds_or_in_words() {
        for (created, told) in [
            (json!(1.0005), "1970-01-01T00:00:01.000Z"),
            (json!(" 12 "), "1970-01-01T00:00:12.000Z"),
            (json!("2026-01-02T03:04:05Z"), "2026-01-02T03:04:05.000Z"),
            (json!("2026-01-02"), "2026-01-02T00:00:00.000Z"),
        ] {
            assert_eq!(occurred_at(&created), Ok(told.into()));
        }
        for created in [json!(1e300), json!("2026-02-30"), json!("2 Jan 2026")] {
            assert_eq!(occurred_at(&created), Err(Unclear));
        }
        for created in [json!(null), json!(true), json!(""), json!("soon")] {
            assert!(*occurred_at(&created).unwrap() >= now()[..10]);
        }
    }

    #[test]
    fn a_time_that_may_be_missing_is_read_the_same_way() {
        for (told, is) in [
            (json!(1_785_801_600), Some("2026-08-04T00:00:00.000Z")),
            (json!("2027-01-02"), Some("2027-01-02T00:00:00.000Z")),
            (json!("soon"), None),
            (json!(null), None),
        ] {
            assert_eq!(moment(&told), Ok(is.map(str::to_owned)), "{told}");
        }
        for told in [json!(1e14), json!("9".repeat(400))] {
            assert_eq!(moment(&told), Err(Unclear));
        }
    }

    #[test]
    fn stripe_sends_again_what_could_not_be_done() {
        let told = |class: Class| {
            let answer = class.answer();
            (answer.status.as_u16(), answer.body.clone())
        };
        for class in [Class::Unknown, Class::Schema, Class::Repeated] {
            let ignored =
                json!({ "received": true, "ignored": true, "failure_class": class.name() });
            assert_eq!(told(class), (200, ignored));
        }
        let error = json!({ "error": {
            "code": "provider_webhook_signature_invalid",
            "message": "Why.",
            "failure_class": "signature-invalid",
            "retryable": true,
        } });
        assert_eq!(told(Class::Signature("Why.")), (400, error));
        assert_eq!(told(Class::Failure).0, 400);
    }

    #[test]
    fn a_label_is_short_and_plain() {
        for (kind, told) in [
            (None, "none"),
            (Some(" "), "none"),
            (Some("payout.paid"), "payout.paid"),
            (
                Some("v2.core.account[requirements].updated"),
                "v2.core.account_requirements_.updated",
            ),
            (Some("é é"), "_"),
        ] {
            assert_eq!(label(kind), told);
        }
        assert_eq!(label(Some(&"a".repeat(99))).len(), 80);
    }
}
