use serde_json::{Map, Value};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

const WORK_SIGNAL_KINDS: &[&str] = &[
    "event-store.commit",
    "projection.wake-intent",
    "projection.checkpoint-ready",
    "projection-operation.event",
    "durable-job.event",
    "realtime.outbox-wake",
    "scheduled-runner.due",
    "reconciliation.requested",
];

const SENSITIVE_KEY_WORDS: &[&str] = &[
    "email",
    "guestEmail",
    "payment",
    "card",
    "pan",
    "cvc",
    "cvv",
    "password",
    "secret",
    "privatePayload",
    "providerPayload",
    "eventPayload",
    "rawPayload",
    "payloadJson",
    "phone",
    "address",
    "tenantId",
    "userId",
    "accountId",
    "streamId",
    "sessionId",
];

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum DurableJobWake {
    Wake,
    Ignore,
    /// A notification outside the timestamp format proved for native execution.
    /// Do not reinterpret it as a legacy notification or advance a cursor.
    UnclassifiedTimestamp,
}

enum WorkSignal<'a> {
    Composite {
        kind: &'a str,
        payload: &'a Map<String, Value>,
    },
    Legacy,
    UnclassifiedTimestamp,
}

/// Notifications are hints to reread the already authorized job, not grants,
/// status data or evidence of a committed cursor.
pub fn durable_job_wake(
    listen_channel: &str,
    received_channel: &str,
    message: Option<&str>,
    job_id: &str,
) -> DurableJobWake {
    if received_channel != listen_channel {
        return DurableJobWake::Ignore;
    }
    let Some(parsed) = message.and_then(|input| serde_json::from_str::<Value>(input).ok()) else {
        return DurableJobWake::Ignore;
    };
    match durable_job_wake_identity(&parsed) {
        Ok(Some(identity)) if identity == job_id => DurableJobWake::Wake,
        Ok(_) => DurableJobWake::Ignore,
        Err(()) => DurableJobWake::UnclassifiedTimestamp,
    }
}

pub(crate) fn durable_job_wake_identity(value: &Value) -> Result<Option<&str>, ()> {
    match classify_work_signal(value) {
        WorkSignal::Composite { kind, payload } => Ok((kind == "durable-job.event")
            .then(|| payload.get("jobId").and_then(Value::as_str))
            .flatten()),
        WorkSignal::Legacy => Ok(value.get("jobId").and_then(Value::as_str)),
        WorkSignal::UnclassifiedTimestamp => Err(()),
    }
}

fn classify_work_signal(value: &Value) -> WorkSignal<'_> {
    let Some(envelope) = value.as_object() else {
        return WorkSignal::Legacy;
    };
    if envelope.get("schemaVersion").and_then(Value::as_f64) != Some(1.0)
        || !envelope
            .get("payloadVersion")
            .and_then(Value::as_f64)
            .is_some_and(|version| version.is_finite() && version >= 1.0 && version.fract() == 0.0)
        || !envelope
            .get("source")
            .and_then(Value::as_str)
            .is_some_and(|source| !source.trim_matches(ecmascript_whitespace).is_empty())
    {
        return WorkSignal::Legacy;
    }
    let Some(kind) = envelope.get("kind").and_then(Value::as_str) else {
        return WorkSignal::Legacy;
    };
    let Some(payload) = envelope.get("payload").and_then(Value::as_object) else {
        return WorkSignal::Legacy;
    };
    let Some(emitted_at) = envelope.get("emittedAt").and_then(Value::as_str) else {
        return WorkSignal::Legacy;
    };
    if !WORK_SIGNAL_KINDS.contains(&kind) || !safe_payload(payload) || emitted_at.is_empty() {
        return WorkSignal::Legacy;
    }
    // Actual emitters produce JavaScript toISOString() or the native equivalent.
    // Keep other spellings unclassified until JS Date acceptance is proved.
    let bytes = emitted_at.as_bytes();
    if bytes.len() != 24
        || bytes[10] != b'T'
        || bytes[19] != b'.'
        || bytes[23] != b'Z'
        || bytes[17] > b'5'
        || OffsetDateTime::parse(emitted_at, &Rfc3339).is_err()
    {
        return WorkSignal::UnclassifiedTimestamp;
    }
    WorkSignal::Composite { kind, payload }
}

fn safe_payload(payload: &Map<String, Value>) -> bool {
    payload.iter().all(|(key, value)| {
        // The incumbent uses ASCII word boundaries, with underscores also
        // acting as separators. Do not reject words embedded in longer keys.
        !key.split(|character: char| !character.is_ascii_alphanumeric())
            .any(|word| {
                SENSITIVE_KEY_WORDS
                    .iter()
                    .any(|denied| word.eq_ignore_ascii_case(denied))
            })
            && match value {
                Value::Object(nested) => safe_payload(nested),
                Value::Array(items) => items.iter().all(|item| match item {
                    Value::Object(nested) => safe_payload(nested),
                    Value::Array(_) => false,
                    _ => true,
                }),
                _ => true,
            }
    })
}

fn ecmascript_whitespace(character: char) -> bool {
    matches!(
        character,
        '\u{0009}'..='\u{000d}'
            | ' '
            | '\u{00a0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200a}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202f}'
            | '\u{205f}'
            | '\u{3000}'
            | '\u{feff}'
    )
}

#[cfg(test)]
mod tests {
    use super::{DurableJobWake, durable_job_wake};
    use serde_json::Value;

    #[test]
    fn matches_the_incumbent_notification_corpus() {
        let rows: Vec<Value> =
            serde_json::from_str(include_str!("../../durable-job-wake-parity.json")).unwrap();
        for row in rows {
            let expected = if row["wakes"].as_bool().unwrap() {
                DurableJobWake::Wake
            } else {
                DurableJobWake::Ignore
            };
            assert_eq!(
                durable_job_wake(
                    row["listenChannel"]
                        .as_str()
                        .unwrap_or("durable_job_events"),
                    row["channel"].as_str().unwrap(),
                    row["payload"].as_str(),
                    "job_1",
                ),
                expected,
                "{}",
                row["name"],
            );
        }
    }

    #[test]
    fn does_not_fall_back_to_legacy_on_unclassified_emitted_at() {
        for emitted_at in ["2026-12-03", "2026-12-03T00:00:60.000Z", "not a timestamp"] {
            let input = serde_json::json!({
                "schemaVersion": 1,
                "payloadVersion": 1,
                "kind": "projection-operation.event",
                "source": "synthetic-wake-test",
                "emittedAt": emitted_at,
                "jobId": "job_1",
                "payload": {}
            })
            .to_string();
            assert_eq!(
                durable_job_wake("jobs", "jobs", Some(&input), "job_1"),
                DurableJobWake::UnclassifiedTimestamp
            );
            assert_eq!(
                durable_job_wake("jobs", "other", Some(&input), "job_1"),
                DurableJobWake::Ignore
            );
        }
    }
}
