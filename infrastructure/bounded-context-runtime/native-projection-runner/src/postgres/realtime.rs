//! The incumbent's `recordRealtimeProjectionPatch` (platform-runtime
//! `realtime-outbox-store.ts`) in a handler's transaction: the same checks,
//! the same outbox, topic and topic-head statements under the same append
//! lock, and the same wake hint. The payload text is `JSON.stringify` of the
//! same value; object key order may differ, which neither its length nor a
//! reader that parses it can observe.
use super::{
    Error, Handler,
    handler::{Sent, rejection},
    lease::together,
    row::iso_millis,
};
use crate::js;
use bytes::BytesMut;
use chrono::{DateTime, Duration, Utc};
use serde_json::{Value, json};
use tokio_postgres::types::{Format, IsNull, ToSql, Type, to_sql_checked};

const APPEND_LOCK: i64 = -5927634652584768510;
const NOTIFY_CHANNEL: &str = "realtime_projection_patch";
const RETENTION_MS: i64 = 24 * 60 * 60 * 1000;
const MAX_CHANGES: usize = 500;
const MAX_PAYLOAD_BYTES: usize = 64 * 1024;
const MAX_TOPICS: usize = 16;
const MAX_TOPIC_LENGTH: usize = 160;
const MAX_SIGNAL_BYTES: usize = 4 * 1024;

const LOCK: &str = "SELECT pg_advisory_xact_lock($1::bigint)";
const UPSERT: &str = "INSERT INTO realtime_projection_outbox (
           source_global_position,
           projection_name,
           patch_key,
           topics,
           payload_json,
           payload_kind,
           payload_context,
           payload_projection,
           payload_bytes,
           recorded_at,
           expires_at
         ) VALUES ($1::bigint, $2, $3, $4::jsonb, $5, $8, $9, $2, $10, $6, $7)
         ON CONFLICT (projection_name, source_global_position, patch_key)
         DO UPDATE SET
           topics = EXCLUDED.topics,
           payload_json = EXCLUDED.payload_json,
           payload_kind = EXCLUDED.payload_kind,
           payload_context = EXCLUDED.payload_context,
           payload_projection = EXCLUDED.payload_projection,
           payload_bytes = EXCLUDED.payload_bytes,
           recorded_at = EXCLUDED.recorded_at,
           expires_at = EXCLUDED.expires_at
         RETURNING outbox_id";
const CLEAR_TOPICS: &str = "DELETE FROM realtime_projection_outbox_topics
         WHERE outbox_id = $1::bigint";
const CLEAR_HEADS: &str = "DELETE FROM realtime_projection_topic_heads
         WHERE outbox_id = $1::bigint
           AND NOT (topic = ANY($2::text[]))";
const ADD_TOPICS: &str = "INSERT INTO realtime_projection_outbox_topics (outbox_id, topic)
         SELECT $1::bigint, unnest($2::text[])
         ON CONFLICT DO NOTHING";
const ADVANCE_HEADS: &str =
    "INSERT INTO realtime_projection_topic_heads (topic, outbox_id, updated_at)
         SELECT requested.topic, $1::bigint, $3
         FROM unnest($2::text[]) AS requested(topic)
         ON CONFLICT (topic) DO UPDATE SET
           outbox_id = GREATEST(realtime_projection_topic_heads.outbox_id, EXCLUDED.outbox_id),
           updated_at = EXCLUDED.updated_at";
const NOTIFY: &str = "SELECT pg_notify($1, $2)";

/// One patch as an incumbent handler passed it: `topics` and `patch.topics`
/// are both checked, and the stored payload carries the normalized topics.
pub struct Patch<'a> {
    pub source_global_position: i64,
    pub projection_name: &'a str,
    pub patch_key: &'a str,
    pub topics: &'a [String],
    /// The fact's recorded time as `toISOString` renders it.
    pub recorded_at: &'a str,
    pub patch: &'a Value,
}

/// A text the server parses for a `jsonb` or `timestamptz` placeholder, as it
/// parses node-postgres's string bind.
#[derive(Debug)]
pub(super) struct Text<'a>(pub(super) &'a str);

impl ToSql for Text<'_> {
    fn accepts(ty: &Type) -> bool {
        matches!(*ty, Type::JSONB | Type::TIMESTAMPTZ)
    }
    fn encode_format(&self, _: &Type) -> Format {
        Format::Text
    }
    fn to_sql(
        &self,
        _: &Type,
        out: &mut BytesMut,
    ) -> Result<IsNull, Box<dyn std::error::Error + Sync + Send>> {
        out.extend_from_slice(self.0.as_bytes());
        Ok(IsNull::No)
    }
    to_sql_checked!();
}

/// A `topicPolicyManifest`'s policies: whether a topic within the length
/// limit matches one of them.
pub type TopicPolicy = fn(&str) -> bool;

/// Writes the patch under the platform topic policies, which the incumbent
/// applies when the caller names no manifest (see [`record_with`]).
pub async fn record(handler: &Handler<'_>, input: &Patch<'_>) -> Result<(), Error> {
    record_with(handler, input, platform_topic).await
}

/// Writes the patch, or refuses it as the incumbent's checks do, validating
/// its topics against the caller's `topicPolicyManifest`. Each check the
/// incumbent throws on (a plain Error, so a permanent failure that
/// quarantines the stream) is `Error::Handler` here.
pub async fn record_with(
    handler: &Handler<'_>,
    input: &Patch<'_>,
    policy: TopicPolicy,
) -> Result<(), Error> {
    record_behind(handler, &[], input, policy).await
}

/// `record_with`, sent together with the handler's last writes and behind them: a round
/// trip less than waiting for those first. A write that fails is the failure.
pub async fn record_behind(
    handler: &Handler<'_>,
    writes: &[Sent<'_>],
    input: &Patch<'_>,
    policy: TopicPolicy,
) -> Result<(), Error> {
    let topics = normalize(input.topics.iter().map(String::as_str));
    if topics.len() > MAX_TOPICS || !topics.iter().all(|t| valid_topic(t, policy)) {
        return Err(Error::Handler);
    }
    let payload = checked_payload(input, &topics).ok_or(Error::Handler)?;
    let recorded = DateTime::parse_from_rfc3339(input.recorded_at).map_err(|_| Error::State)?;
    let expires = iso_millis(recorded.with_timezone(&Utc) + Duration::milliseconds(RETENTION_MS))
        .ok_or(Error::State)?;
    let kind = input.patch["kind"].as_str().ok_or(Error::Handler)?;
    let context = input.patch["context"].as_str().ok_or(Error::Handler)?;
    let bytes = i32::try_from(payload.len()).map_err(|_| Error::Handler)?;
    let topics_json = Value::from(topics.clone()).to_string();

    let signal = wake_signal(context, input.projection_name, &topics);
    let lock = handler.prepare(LOCK).await?;
    let upsert = handler.prepare(UPSERT).await?;
    let clear_topics = handler.prepare(CLEAR_TOPICS).await?;
    let clear_heads = handler.prepare(CLEAR_HEADS).await?;
    let add_topics = handler.prepare(ADD_TOPICS).await?;
    let heads = handler.prepare(ADVANCE_HEADS).await?;
    let notify = handler.prepare(NOTIFY).await?;

    // Each group of statements is sent at once and in this order, which PostgreSQL keeps:
    // the row is written only after the lock is held, by a statement that sees everything
    // stored before. After one that fails, PostgreSQL refuses the rest.
    let client = handler.sending().await?;
    let (written, locked, rows) = tokio::join!(
        biased;
        together(writes.iter().map(|(stmt, params)| client.query(*stmt, params))),
        async { client.execute(&lock, &[&APPEND_LOCK]).await },
        async { client.query(
            &upsert,
            &[
                &input.source_global_position,
                &input.projection_name,
                &input.patch_key,
                &Text(&topics_json),
                &payload,
                &Text(input.recorded_at),
                &Text(&expires),
                &kind,
                &context,
                &bytes,
            ],
        ).await },
    );
    for done in written {
        done.map_err(rejection)?;
    }
    locked.map_err(rejection)?;
    let rows = rows.map_err(rejection)?;
    let [row] = rows.as_slice() else {
        return Err(Error::State);
    };
    let outbox: i64 = row.try_get(0).map_err(|_| Error::State)?;

    let client = handler.sending().await?;
    let (cleared, dropped, added, advanced, notified) = tokio::join!(
        biased;
        async { client.execute(&clear_topics, &[&outbox]).await },
        async { client.execute(&clear_heads, &[&outbox, &topics]).await },
        async { client.execute(&add_topics, &[&outbox, &topics]).await },
        async { client.execute(&heads, &[&outbox, &topics, &Text(input.recorded_at)]).await },
        // A wake hint only. The incumbent skips one it cannot serialize within
        // its limit and never lets the hint abort the outbox write.
        async {
            match &signal {
                Some(signal) => client.execute(&notify, &[&NOTIFY_CHANNEL, signal]).await,
                None => Ok(0),
            }
        },
    );
    for done in [cleared, dropped, added, advanced, notified] {
        done.map_err(rejection)?;
    }
    Ok(())
}

/// `normalizeRealtimeTopics`: trimmed, non-blank, distinct and sorted.
fn normalize<'a>(topics: impl Iterator<Item = &'a str>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for topic in topics.map(js::trim).filter(|t| !t.is_empty()) {
        if !out.iter().any(|t| t == topic) {
            out.push(topic.to_owned());
        }
    }
    js::sort(&mut out);
    out
}

/// `resolveRealtimeTopicPolicy`: a topic past the length limit matches no
/// policy.
fn valid_topic(topic: &str, policy: TopicPolicy) -> bool {
    js::length(topic) <= MAX_TOPIC_LENGTH && policy(topic)
}

/// The platform topic policies (Discovery and Marketplace) the incumbent
/// validates against when the caller names no manifest.
pub fn platform_topic(topic: &str) -> bool {
    fn id(s: &str) -> bool {
        let b = s.as_bytes();
        !b.is_empty()
            && b.len() <= 128
            && b[0].is_ascii_alphanumeric()
            && b[1..]
                .iter()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'.' | b'-'))
    }
    let segments: Vec<&str> = topic.split(':').collect();
    match segments.as_slice() {
        _ if topic == "public:market" => true,
        [family, entity] => matches!(*family, "item" | "listing" | "public-account") && id(entity),
        ["account", account, surface] => {
            id(account) && matches!(*surface, "listings" | "offers" | "offer-matches")
        }
        _ => false,
    }
}

/// `assertValidRealtimeProjectionPatch` and the size limits; the payload text
/// to store, or None where the incumbent throws.
fn checked_payload(input: &Patch<'_>, topics: &[String]) -> Option<String> {
    let patch = input.patch.as_object()?;
    if patch.get("kind")? != "projection.patch"
        || js::trim(patch.get("context")?.as_str()?).is_empty()
        || patch.get("projection")?.as_str()? != input.projection_name
    {
        return None;
    }
    let listed = patch
        .get("topics")?
        .as_array()?
        .iter()
        .map(Value::as_str)
        .collect::<Option<Vec<_>>>()?;
    if normalize(listed.into_iter()) != topics || topics.is_empty() {
        return None;
    }
    let changes = patch.get("changes")?.as_array()?;
    if changes.is_empty() || changes.len() > MAX_CHANGES {
        return None;
    }
    for change in changes {
        let change = change.as_object()?;
        let named = |key| change.get(key).and_then(Value::as_str).map(js::trim);
        if named("entity")?.is_empty() || named("id")?.is_empty() {
            return None;
        }
        let op = change.get("op").and_then(Value::as_str);
        if matches!(op, Some("upsert" | "summary")) && !change.contains_key("value") {
            return None;
        }
    }
    let mut stored = patch.clone();
    stored.insert("topics".into(), Value::from(topics.to_vec()));
    let payload = js::stringify(&Value::Object(stored));
    (payload.len() <= MAX_PAYLOAD_BYTES).then_some(payload)
}

/// The `realtime.outbox-wake` work signal, or None past its byte limit.
fn wake_signal(context: &str, projection: &str, topics: &[String]) -> Option<String> {
    let emitted = iso_millis(Utc::now())?;
    // serde_json maps sort their keys here; write the envelope in the
    // incumbent's insertion order so the NOTIFY text matches byte for byte.
    let payload = json!({"context": context, "projection": projection, "topics": topics});
    let text = format!(
        "{{\"schemaVersion\":1,\"payloadVersion\":1,\"kind\":\"realtime.outbox-wake\",\"source\":\"realtime-outbox\",\"emittedAt\":{},\"payload\":{}}}",
        js::stringify(&Value::from(emitted)),
        js::stringify(&payload),
    );
    (text.len() <= MAX_SIGNAL_BYTES).then_some(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn patch(topics: &[&str]) -> Value {
        json!({
            "kind": "projection.patch", "context": "discovery", "projection": "p",
            "topics": topics, "changes": [{"op": "remove", "entity": "e", "id": "1"}],
        })
    }

    fn input<'a>(patch: &'a Value, topics: &'a [String]) -> Patch<'a> {
        Patch {
            source_global_position: 1,
            projection_name: "p",
            patch_key: "k",
            topics,
            recorded_at: "2026-01-01T00:00:00.000Z",
            patch,
        }
    }

    #[test]
    fn normalizes_and_checks_topics_as_the_platform_policies_do() {
        let topics =
            normalize([" public:market", "item:b", "item:b", "", "account:a:offers"].into_iter());
        assert_eq!(topics, ["account:a:offers", "item:b", "public:market"]);
        for valid in [
            "public:market",
            "item:cat_1",
            "listing:l.1",
            "public-account:a-1",
            "account:a:offer-matches",
        ] {
            assert!(valid_topic(valid, platform_topic), "{valid}");
        }
        for invalid in [
            "item:",
            "item:_a",
            "item:a b",
            "account:a",
            "account:a:other",
            "private:x",
            "public:market:x",
        ] {
            assert!(!valid_topic(invalid, platform_topic), "{invalid}");
        }
        assert!(!valid_topic(
            &format!("item:{}", "a".repeat(129)),
            platform_topic
        ));
        // The length limit applies before any caller's policy.
        let any: TopicPolicy = |_| true;
        assert!(valid_topic(&"x".repeat(MAX_TOPIC_LENGTH), any));
        assert!(!valid_topic(&"x".repeat(MAX_TOPIC_LENGTH + 1), any));
    }

    #[test]
    fn stores_normalized_topics_and_refuses_what_the_incumbent_throws_on() {
        let listed = patch(&["item:b", "public:market", "item:b"]);
        let topics = normalize(["public:market", "item:b"].into_iter());
        let stored: Value =
            serde_json::from_str(&checked_payload(&input(&listed, &topics), &topics).unwrap())
                .unwrap();
        assert_eq!(stored["topics"], json!(["item:b", "public:market"]));

        let mismatched = patch(&["item:c"]);
        assert!(checked_payload(&input(&mismatched, &topics), &topics).is_none());
        let mut upsert = patch(&["item:b", "public:market"]);
        upsert["changes"][0]["op"] = json!("upsert");
        assert!(checked_payload(&input(&upsert, &topics), &topics).is_none());
        upsert["changes"][0]["value"] = Value::Null;
        assert!(checked_payload(&input(&upsert, &topics), &topics).is_some());
        let mut blank = patch(&["item:b", "public:market"]);
        blank["changes"][0]["id"] = json!("\u{feff} ");
        assert!(checked_payload(&input(&blank, &topics), &topics).is_none());
        let mut large = patch(&["item:b", "public:market"]);
        large["changes"][0]["value"] = json!("x".repeat(MAX_PAYLOAD_BYTES));
        assert!(checked_payload(&input(&large, &topics), &topics).is_none());
    }

    #[test]
    fn signals_a_wake_only_within_its_limit() {
        let topics = vec!["item:a".to_owned()];
        let text = wake_signal("discovery", "p", &topics).unwrap();
        let (head, tail) = text.split_once("\"emittedAt\":").unwrap();
        assert_eq!(
            head,
            r#"{"schemaVersion":1,"payloadVersion":1,"kind":"realtime.outbox-wake","source":"realtime-outbox","#
        );
        assert!(tail.ends_with(
            r#","payload":{"context":"discovery","projection":"p","topics":["item:a"]}}"#
        ));
        let signal: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(
            signal["payload"],
            json!({"context": "discovery", "projection": "p", "topics": ["item:a"]})
        );
        let many: Vec<String> = (0..40)
            .map(|i| format!("item:{}{i}", "a".repeat(120)))
            .collect();
        assert!(wake_signal("discovery", "p", &many).is_none());
    }
}
