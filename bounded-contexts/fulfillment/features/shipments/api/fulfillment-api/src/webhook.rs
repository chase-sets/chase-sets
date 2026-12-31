//! What EasyPost reports of parcels and refunds, once it is certain that EasyPost sent it:
//! `createEasyPostPostageWebhookGateway` of infrastructure/easypost-postage, and how `route.ts` answers it.
//!
//! EasyPost sends a report again until it is answered with 200.

use crate::{
    carrier_events::{self, Trouble},
    changes::Stop,
    recovery::{FAILED, hex},
};
use chase_sets_api_mounts::{Answer, Call, Failed, coerce};
use chase_sets_event_store::{Pool, now};
use chase_sets_fulfillment_carrier_event_retry_runner::{REFUNDED, TRACKING};
use chase_sets_projection_runner::{
    js,
    time::{self, Parsed, days_from_civil, days_in_month},
};
use hmac::{Hmac, KeyInit, Mac};
use http::StatusCode;
use serde_json::{Value, json};
use sha2::Sha256;
use std::fmt;

/// How long ago a report may have been signed, and how far ahead of this clock, in milliseconds.
const OLDEST: i64 = 60_000;
const AHEAD: i64 = 30_000;

/// What reports are signed with.
pub struct Secret(String);

impl fmt::Debug for Secret {
    /// Without the secret.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Secret")
    }
}

impl Secret {
    /// None for an empty one.
    pub fn new(text: &str) -> Option<Self> {
        let text = js::trim(text);
        (!text.is_empty()).then(|| Self(text.to_owned()))
    }
}

/// Why a report is not looked at.
#[derive(Debug, PartialEq, Eq)]
enum Unheard {
    /// Nobody knows that EasyPost sent it, and whoever did is told why.
    Rejected(String),
    /// The same, but for a reason that only the log has: it is answered like a failure.
    Failed(&'static str),
    /// JavaScript may read what this host does not.
    Unclear,
}

/// `normalizeOptionalText(asString(value))`
fn named(value: Option<&Value>) -> Option<&str> {
    let text = js::trim(value?.as_str()?);
    (!text.is_empty()).then_some(text)
}

/// `verifyEasyPostWebhookSignature`, of a report that came at `now`.
fn verify(
    secret: &Secret,
    path: &str,
    body: &str,
    header: impl Fn(&str) -> Option<String>,
    now: i64,
) -> Result<(), Unheard> {
    let needed = |name: &str| {
        let value = header(name).map(|value| js::trim(&value).to_owned());
        value.filter(|value| !value.is_empty()).ok_or_else(|| {
            Unheard::Rejected(format!("EasyPost webhook header '{name}' is required."))
        })
    };
    let at = needed("x-timestamp")?;
    let signed = needed("x-path")?;
    if signed != path {
        return Err(Unheard::Failed("it was signed for another path"));
    }
    let age = match moment(&at) {
        Parsed::Ms(ms) => now - ms,
        Parsed::NaN => return Err(Unheard::Failed("its time is none")),
        Parsed::Unknown => return Err(Unheard::Unclear),
    };
    if !(-AHEAD..=OLDEST).contains(&age) {
        return Err(Unheard::Failed("it was signed at another time"));
    }
    let signature = needed("x-hmac-signature-v2")?.to_lowercase();
    let signature = signature
        .strip_prefix("hmac-sha256-hex=")
        .unwrap_or(&signature);
    let signature = bytes(signature)
        .ok_or_else(|| Unheard::Rejected("EasyPost webhook signature format is invalid.".into()))?;
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.0.as_bytes())
        .map_err(|_| Unheard::Failed("the secret is no key"))?;
    for part in [&*at, "POST", &*signed, body] {
        mac.update(part.as_bytes());
    }
    // In the same time wherever the two differ.
    mac.verify_slice(&signature)
        .map_err(|_| Unheard::Rejected("EasyPost webhook signature verification failed.".into()))
}

/// The 32 bytes that 64 small hexadecimal digits say.
fn bytes(text: &str) -> Option<Vec<u8>> {
    let digit = |byte: u8| match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        _ => None,
    };
    if text.len() != 64 {
        return None;
    }
    let (pairs, _) = text.as_bytes().as_chunks::<2>();
    pairs
        .iter()
        .map(|&[high, low]| Some(digit(high)? * 16 + digit(low)?))
        .collect()
}

/// `Date.parse`, also of the time EasyPost signs with, as a mail has it: `Tue, 19 Aug 2025 20:37:09 -0000`.
fn moment(text: &str) -> Parsed {
    match time::parse(text) {
        Parsed::Unknown => mailed(text).map_or(Parsed::Unknown, Parsed::Ms),
        known => known,
    }
}

fn mailed(text: &str) -> Option<i64> {
    const DAYS: [&str; 7] = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
    const MONTHS: [&str; 12] = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ];
    let number = |text: &str, digits: usize| {
        let is_whole = text.len() == digits && text.bytes().all(|byte| byte.is_ascii_digit());
        is_whole.then(|| text.parse::<i64>().ok()).flatten()
    };
    let parts: Vec<&str> = text.split(' ').collect();
    let &[weekday, day, month, year, clock, zone] = parts.as_slice() else {
        return None;
    };
    DAYS.contains(&weekday.strip_suffix(',')?).then_some(())?;
    let month = MONTHS.iter().position(|name| *name == month)? as i64 + 1;
    let (day, year) = (number(day, 2)?, number(year, 4)?);
    let clock: Vec<&str> = clock.split(':').collect();
    let &[hour, minute, second] = clock.as_slice() else {
        return None;
    };
    let (hour, minute, second) = (number(hour, 2)?, number(minute, 2)?, number(second, 2)?);
    let is_a_time = year >= 1970
        && (1..=days_in_month(year, month)).contains(&day)
        && hour < 24
        && minute < 60
        && second < 60;
    let ahead = match zone {
        "GMT" | "UTC" => 0,
        zone => {
            let (sign, zone) = match zone.split_at_checked(1)? {
                ("+", zone) => (1, zone),
                ("-", zone) => (-1, zone),
                _ => return None,
            };
            let zone = number(zone, 4)?;
            let (hours, minutes) = (zone / 100, zone % 100);
            (hours < 24 && minutes < 60).then_some(sign * (hours * 60 + minutes))?
        }
    };
    let days = is_a_time.then(|| days_from_civil(year, month, day))?;
    Some((((days * 24 + hour) * 60 + minute - ahead) * 60 + second) * 1_000)
}

/// A report as it is stored: `PostageProviderWebhookEvent`.
#[derive(Debug, PartialEq)]
pub struct Report {
    pub id: String,
    pub mode: &'static str,
    pub kind: &'static str,
    /// The carrier's name for what it is about.
    pub reference: String,
    pub tracking: Option<String>,
    pub status: Option<String>,
    pub detail: Option<String>,
    pub at: String,
    pub received: String,
    pub payload: Value,
    /// All of it but its payload, as `storedCarrierEvent` writes it.
    pub told: Value,
}

pub const PROVIDER: &str = "easypost";

impl Report {
    /// `normalizeEasyPostWebhookEvent`. None for what is about nothing here.
    pub fn read(payload: Value, received: String) -> Option<Self> {
        let own = |name: &str| named(payload.get(name)).map(str::to_owned);
        let (id, description) = (own("id")?, own("description")?);
        let result = payload.get("result").filter(|result| is_truthy(result))?;
        let of = |name: &str| named(result.get(name)).map(str::to_owned);
        let mode = |of: &Value| match of.get("mode").and_then(Value::as_str) {
            Some("production") => Some("production"),
            Some("test") => Some("test"),
            _ => None,
        };
        let mode = mode(result).or_else(|| mode(&payload)).unwrap_or("test");
        let at = of("updated_at")
            .or_else(|| own("updated_at"))
            .or_else(|| own("created_at"))
            .unwrap_or_else(|| received.clone());
        let reference = of("id");
        let is_tracker =
            description.starts_with("tracker.") && of("object").as_deref() == Some("Tracker");
        let kind = match reference {
            Some(_) if is_tracker => TRACKING,
            Some(_) if description.starts_with("refund.") => REFUNDED,
            _ => "provider-event",
        };
        let is_known = kind != "provider-event";
        let status = if is_known {
            of("status")
        } else {
            own("status")
        };
        let reference = reference.unwrap_or_else(|| id.clone());
        let tracking = is_known.then(|| of("tracking_code")).flatten();
        let detail = (kind == TRACKING).then(|| of("status_detail")).flatten();
        let mut told = json!({
            "providerEventId": id,
            "providerName": PROVIDER,
            "providerMode": mode,
            "eventKind": kind,
            "providerObjectReference": reference,
            "status": status,
            "occurredAt": at,
            "receivedAt": received,
        });
        if is_known {
            told["providerShipmentId"] = json!(of("shipment_id"));
            told["trackingIdentifier"] = json!(tracking);
        }
        if kind == TRACKING {
            told["statusDetail"] = json!(detail);
            told["message"] = json!(of("public_url"));
        }
        Some(Self {
            id,
            mode,
            kind,
            reference,
            tracking,
            status,
            detail,
            at,
            received,
            payload,
            told,
        })
    }

    /// What it is recognized by when it comes again: `fulfillmentMutationRequestHash`.
    pub fn hash(&self) -> String {
        hex(js::stringify(&canonical(json!({
            "schemaVersion": 1,
            "providerName": PROVIDER,
            "providerMode": self.mode,
            "eventKind": self.kind,
            "providerObjectReference": self.reference,
            "trackingIdentifier": self.tracking,
            "status": self.status,
            "statusDetail": self.detail,
            "occurredAt": self.at,
            "payload": self.payload,
        }))))
    }
}

/// `canonicalize` of mutation-attempt.ts: the fields of each object by their code points, but as JavaScript keeps
/// them, which has those that count something first.
fn canonical(value: Value) -> Value {
    let counts = |name: &str| {
        let number = name
            .parse::<u32>()
            .ok()
            .filter(|number| *number < u32::MAX)?;
        (number.to_string() == name).then_some(number)
    };
    match value {
        Value::Array(items) => items.into_iter().map(canonical).collect(),
        Value::Object(fields) => {
            let mut fields: Vec<_> = fields.into_iter().collect();
            fields.sort_by_cached_key(|(name, _)| {
                let number = counts(name);
                (number.is_none(), number, name.clone())
            });
            let fields = fields.into_iter();
            Value::Object(
                fields
                    .map(|(name, value)| (name, canonical(value)))
                    .collect(),
            )
        }
        other => other,
    }
}

/// `Boolean(value)`
fn is_truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(is_true) => *is_true,
        Value::Number(number) => number.as_f64().is_some_and(|number| number != 0.0),
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

fn rejected(why: &str) -> Answer {
    Answer::error(StatusCode::BAD_REQUEST, "postage_webhook_rejected", why)
}

/// `errorMessage`: the answer hides why, so the log is the only trace.
fn failed(why: &str) -> Answer {
    let words = Stop::Failed(Failed(why.to_owned())).words();
    debug_assert_eq!(words, FAILED);
    Answer::error(
        StatusCode::INTERNAL_SERVER_ERROR,
        "postage_webhook_processing_failed",
        &words,
    )
}

/// Takes in what EasyPost reports at `path`. Without a secret of its own the host leaves it to the TypeScript API.
pub async fn hear(
    db: &Pool,
    secret: Option<&Secret>,
    path: &str,
    call: Call,
) -> Result<Answer, Failed> {
    let headers = call.headers;
    let header = |name: &str| chase_sets_api_mounts::text_of(&headers, name);
    // Only a request whose body was read can be handed on.
    let body = match call.body.read().await {
        Ok(body) => body,
        Err(refused) => return Ok(refused),
    };
    let Some(secret) = secret else {
        return Ok(Answer::relayed());
    };
    let received = now();
    let Parsed::Ms(at) = time::parse(&received) else {
        return Err(Failed("a clock that tells no time".into()));
    };
    // As `Request.text` has it.
    let text = String::from_utf8_lossy(&body);
    let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
    match verify(secret, path, text, header, at) {
        Ok(()) => {}
        Err(Unheard::Rejected(why)) => return Ok(rejected(&why)),
        Err(Unheard::Failed(why)) => return Ok(failed(why)),
        Err(Unheard::Unclear) => return Ok(Answer::relayed()),
    }
    let Some(payload) = coerce::parse(&body) else {
        return Ok(Answer::relayed());
    };
    if payload.is_null() {
        return Ok(failed("a report that says nothing"));
    }
    let Some(report) = Report::read(payload, received) else {
        return Ok(Answer::ok(json!({
            "status": "ignored", "processingResult": "ignored",
        })));
    };
    let taken = carrier_events::take_in(db, &call.commits, &report).await;
    Ok(match taken {
        Ok(told) => Answer::ok(told),
        Err(Trouble(why)) => failed(&why),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const PATH: &str = "/api/fulfillment/provider/postage/webhooks";
    const SIGNED: &str = "Tue, 19 Aug 2025 20:37:09 -0000";
    const BODY: &str = r#"{"id":"evt_1"}"#;
    /// 2025-08-19T20:37:09Z
    const AT: i64 = 1_755_635_829_000;

    fn secret() -> Secret {
        Secret::new(" a secret ").unwrap()
    }

    fn sign(at: &str, path: &str, body: &str) -> String {
        let mut mac = Hmac::<Sha256>::new_from_slice(b"a secret").unwrap();
        mac.update(format!("{at}POST{path}{body}").as_bytes());
        let digest = mac.finalize().into_bytes();
        digest.iter().map(|byte| format!("{byte:02x}")).collect()
    }

    fn heard(headers: &[(&str, &str)], body: &str, now: i64) -> Result<(), Unheard> {
        let header = |name: &str| {
            let found = headers.iter().find(|(own, _)| *own == name);
            found.map(|(_, value)| (*value).to_owned())
        };
        verify(&secret(), PATH, body, header, now)
    }

    #[test]
    fn a_report_is_heard_when_it_was_signed_with_the_secret() {
        let right = sign(SIGNED, PATH, BODY);
        let named = format!("HMAC-SHA256-HEX={}", right.to_uppercase());
        for signature in [&right, &named] {
            let headers = [
                ("x-timestamp", SIGNED),
                ("x-path", PATH),
                ("x-hmac-signature-v2", signature),
            ];
            assert_eq!(heard(&headers, BODY, AT), Ok(()));
            assert_eq!(heard(&headers, BODY, AT + OLDEST), Ok(()));
            assert_eq!(heard(&headers, BODY, AT - AHEAD), Ok(()));
            for late in [AT + OLDEST + 1, AT - AHEAD - 1] {
                assert!(matches!(
                    heard(&headers, BODY, late),
                    Err(Unheard::Failed(_))
                ));
            }
            let other = heard(&headers, r#"{"id":"evt_2"}"#, AT);
            let why = "EasyPost webhook signature verification failed.";
            assert_eq!(other, Err(Unheard::Rejected(why.into())));
        }
    }

    #[test]
    fn what_was_signed_for_something_else_is_not_heard() {
        let right = sign(SIGNED, PATH, BODY);
        let elsewhere = sign(SIGNED, "/other", BODY);
        let rejects = |why: &str| Err(Unheard::Rejected(why.into()));
        let needs = |name: &str| rejects(&format!("EasyPost webhook header '{name}' is required."));
        let no_format = || rejects("EasyPost webhook signature format is invalid.");
        let heard = |at, path, signature| {
            let all = [
                ("x-timestamp", at),
                ("x-path", path),
                ("x-hmac-signature-v2", signature),
            ];
            heard(&all, BODY, AT)
        };
        assert_eq!(heard(" ", PATH, &right), needs("x-timestamp"));
        assert_eq!(heard(SIGNED, "", &right), needs("x-path"));
        assert_eq!(heard(SIGNED, PATH, " "), needs("x-hmac-signature-v2"));
        let (longer, no_digits, nothing) = (format!("{right}0"), "g".repeat(64), "0".repeat(64));
        for signature in ["00", &right[1..], &longer, &no_digits] {
            assert_eq!(heard(SIGNED, PATH, signature), no_format());
        }
        let wrong = "EasyPost webhook signature verification failed.";
        assert_eq!(heard(SIGNED, PATH, &nothing), rejects(wrong));
        assert_eq!(heard(SIGNED, PATH, &elsewhere), rejects(wrong));
        assert!(matches!(
            heard(SIGNED, "/other", &elsewhere),
            Err(Unheard::Failed(_))
        ));
        assert_eq!(heard("yesterday", PATH, &right), Err(Unheard::Unclear));
    }

    #[test]
    fn a_time_is_read_as_a_mail_has_it() {
        for (text, ms) in [
            (SIGNED, AT),
            ("Tue, 19 Aug 2025 20:37:09 GMT", AT),
            ("Tue, 19 Aug 2025 22:07:09 +0130", AT),
            ("Tue, 19 Aug 2025 15:37:09 -0500", AT),
            ("2025-08-19T20:37:09Z", AT),
        ] {
            assert!(
                matches!(moment(text), Parsed::Ms(own) if own == ms),
                "{text}"
            );
        }
        for text in [
            "Tue, 31 Feb 2025 20:37:09 -0000",
            "Tue, 19 Aug 2025 24:37:09 -0000",
            "Tue, 19 Aug 2025 20:37:09",
            "Tue, 19 Aug 2025 20:37:09 -00:00",
            "19 Aug 2025 20:37:09 -0000",
        ] {
            assert!(matches!(moment(text), Parsed::Unknown), "{text}");
        }
    }

    #[test]
    fn a_report_is_about_a_parcel_a_refund_or_something_else() {
        let read = |payload: Value| Report::read(payload, "2026-01-02T03:04:05.678Z".into());
        let tracker = read(json!({
            "id": " evt_1 ", "description": "tracker.updated", "mode": "production",
            "created_at": "2026-01-01T00:00:00Z",
            "result": {
                "id": "trk_1", "object": "Tracker", "tracking_code": " 9400 ", "status": "delivered",
                "status_detail": "", "shipment_id": "shp_1", "public_url": "https://track.example/1",
                "updated_at": "2026-01-01T01:00:00Z",
            },
        }))
        .unwrap();
        assert_eq!((&*tracker.id, tracker.kind), ("evt_1", TRACKING));
        assert_eq!(tracker.mode, "production");
        let told = json!({
            "providerEventId": "evt_1", "providerName": "easypost", "providerMode": "production",
            "eventKind": "tracking-status", "providerObjectReference": "trk_1", "status": "delivered",
            "occurredAt": "2026-01-01T01:00:00Z", "receivedAt": "2026-01-02T03:04:05.678Z",
            "providerShipmentId": "shp_1", "trackingIdentifier": "9400", "statusDetail": null,
            "message": "https://track.example/1",
        });
        assert_eq!(tracker.told, told);

        let refund = read(json!({
            "id": "evt_2", "description": "refund.successful", "updated_at": "2026-01-01T02:00:00Z",
            "result": { "id": "rfnd_1", "mode": "test", "status": "refunded" },
        }))
        .unwrap();
        assert_eq!((refund.kind, refund.mode), (REFUNDED, "test"));
        assert_eq!(refund.at, "2026-01-01T02:00:00Z");
        assert!(refund.told.get("message").is_none());
        assert!(refund.told["trackingIdentifier"].is_null());

        for (payload, reference, status) in [
            (
                json!({ "id": "evt_3", "description": "batch.created", "status": "pending", "result": { "id": "batch_1", "status": "x" } }),
                "batch_1",
                Some("pending"),
            ),
            (
                json!({ "id": "evt_3", "description": "tracker.updated", "result": { "id": "trk_1" } }),
                "trk_1",
                None,
            ),
            (
                json!({ "id": "evt_3", "description": "refund.successful", "result": [] }),
                "evt_3",
                None,
            ),
        ] {
            let other = read(payload).unwrap();
            assert_eq!(other.kind, "provider-event");
            assert_eq!(other.reference, reference);
            assert_eq!(other.status.as_deref(), status);
            assert_eq!(other.at, other.received);
            assert!(other.told.get("trackingIdentifier").is_none());
        }
        for payload in [
            json!(5),
            json!([]),
            json!({ "id": "evt_4", "description": "tracker.updated" }),
            json!({ "id": "evt_4", "description": "tracker.updated", "result": 0 }),
            json!({ "id": 4, "description": "tracker.updated", "result": {} }),
            json!({ "id": "evt_4", "description": " ", "result": {} }),
        ] {
            assert_eq!(read(payload), None);
        }
    }

    #[test]
    fn a_report_is_known_by_what_it_says_in_any_order() {
        let told = r#"{"b":[{"d":1.0,"c":null}],"10":"x","2":"y","02":"z","4294967295":0,"é":1,"~":2,"\ud83d\ude00":3,"\uff5e":4}"#;
        let ordered = r#"{"2":"y","10":"x","02":"z","4294967295":0,"b":[{"c":null,"d":1}],"~":2,"é":1,"～":4,"😀":3}"#;
        let told = canonical(serde_json::from_str(told).unwrap());
        assert_eq!(js::stringify(&told), ordered);
    }

    #[test]
    fn nothing_says_the_secret() {
        assert_eq!(format!("{:?}", secret()), "Secret");
        assert!(Secret::new(" ").is_none());
    }
}
