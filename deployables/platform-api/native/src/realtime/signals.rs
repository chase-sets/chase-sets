//! The `realtime.*` metrics and log lines of the TypeScript API (`recordRealtime...` of
//! `infrastructure/observability`). Those of its wakes and of the reads its streams share are not among
//! them: nothing wakes a stream here, and the streams share one question and no reads.

use opentelemetry::{
    KeyValue, global,
    metrics::{Counter, Histogram, Meter, UpDownCounter},
};
use std::{sync::Arc, time::Instant};

/// `MAX_COUNT_LABEL`
const MOST: usize = 32;
pub const PATCH: &str = "projection.patch";
pub const REQUIRED: &str = "sync.required";

pub struct Signals {
    connections: Counter<u64>,
    active: UpDownCounter<i64>,
    duration: Histogram<f64>,
    rejected: Counter<u64>,
    batches: Histogram<f64>,
    messages: Counter<u64>,
    bytes: Histogram<f64>,
    required: Counter<u64>,
    lag: Histogram<f64>,
}

/// `boundedCountLabel`
fn count(name: &'static str, of: usize) -> KeyValue {
    KeyValue::new(name, of.min(MOST).to_string())
}

/// What a topic is about, without whose it is.
fn family(topic: &str) -> String {
    topic.split(':').next().unwrap_or_default().to_owned()
}

impl Signals {
    pub fn for_service() -> Self {
        Self::for_meter(&global::meter("@chase-sets/observability"))
    }

    fn for_meter(meter: &Meter) -> Self {
        let counter = |name| meter.u64_counter(name).build();
        let histogram = |name, unit| meter.f64_histogram(name).with_unit(unit).build();
        Self {
            connections: counter("chase_sets_realtime_connections_total"),
            active: meter
                .i64_up_down_counter("chase_sets_realtime_active_connections")
                .build(),
            duration: histogram("chase_sets_realtime_stream_duration_ms", "ms"),
            rejected: counter("chase_sets_realtime_authorization_rejected_total"),
            batches: histogram("chase_sets_realtime_batch_messages", "{message}"),
            messages: counter("chase_sets_realtime_messages_total"),
            bytes: histogram("chase_sets_realtime_payload_bytes", "By"),
            required: counter("chase_sets_realtime_sync_required_total"),
            lag: histogram("chase_sets_realtime_topic_lag", "{message}"),
        }
    }

    pub fn rejected(&self, reason: &'static str, topics: usize) {
        let labels = [
            KeyValue::new("reason", reason),
            count("topic_count", topics),
        ];
        self.rejected.add(1, &labels);
        tracing::warn!(
            r#type = "realtime.authorization.rejected",
            reason,
            topicCount = topics,
            "Realtime SSE subscription rejected."
        );
    }

    /// One read of all the stores a stream needs.
    pub fn read(&self, messages: usize, expired: usize, stores: usize) {
        let labels = [
            count("store_count", stores),
            count("expired_context_count", expired),
        ];
        self.batches.record(messages as f64, &labels);
    }

    /// How far a topic's last patch is ahead of what a stream has looked at.
    pub fn lag(&self, context: &'static str, topic: &str, newest: Option<i64>, read: i64) {
        let lag = newest.map_or(0, |newest| newest.saturating_sub(read).max(0));
        let labels = [
            KeyValue::new("context", context),
            KeyValue::new("topic_family", family(topic)),
        ];
        self.lag.record(lag as f64, &labels);
    }

    pub fn sent(&self, context: &'static str, bytes: usize) {
        let labels = [
            KeyValue::new("context", context),
            KeyValue::new("event_kind", PATCH),
        ];
        self.messages.add(1, &labels);
        self.bytes.record(bytes as f64, &labels);
    }

    pub fn required(&self, reason: &'static str, contexts: &[&'static str], bytes: usize) {
        for context in contexts {
            let context = KeyValue::new("context", *context);
            let labels = [context.clone(), KeyValue::new("reason", reason)];
            self.required.add(1, &labels);
            let labels = [context, KeyValue::new("event_kind", REQUIRED)];
            self.bytes.record(bytes as f64, &labels);
        }
        tracing::warn!(
            r#type = "realtime.sync.required",
            reason,
            contexts = contexts.join(","),
            payloadBytes = bytes,
            "Realtime SSE sync required."
        );
    }
}

/// An open stream, which is counted until this is dropped.
pub struct Opened {
    signals: Arc<Signals>,
    since: Instant,
}

impl Opened {
    pub fn new(signals: &Arc<Signals>, stores: usize, topics: usize) -> Self {
        let labels = [count("store_count", stores), count("topic_count", topics)];
        signals.connections.add(1, &labels);
        signals.active.add(1, &[]);
        tracing::info!(
            r#type = "realtime.connection.opened",
            storeCount = stores,
            topicCount = topics,
            "Realtime SSE connection opened."
        );
        Self {
            signals: Arc::clone(signals),
            since: Instant::now(),
        }
    }
}

impl Drop for Opened {
    fn drop(&mut self) {
        let took = self.since.elapsed();
        self.signals.active.add(-1, &[]);
        self.signals
            .duration
            .record(took.as_secs_f64() * 1_000.0, &[]);
        tracing::info!(
            r#type = "realtime.connection.closed",
            durationMs = u64::try_from(took.as_millis()).unwrap_or(u64::MAX),
            "Realtime SSE connection closed."
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn labels_stay_few() {
        for (of, told) in [(0, "0"), (32, "32"), (33, "32"), (4_000, "32")] {
            assert_eq!(count("topic_count", of), KeyValue::new("topic_count", told));
        }
        assert_eq!(family("public-account:acc_9"), "public-account");
        assert_eq!(family("item:cat_1:more"), "item");
    }

    /// Every metric named here is one of the TypeScript API's, and the ones left out are those of its wakes.
    #[test]
    fn the_names_and_units_are_the_incumbents() {
        let incumbent = include_str!("../../../../../infrastructure/observability/index.ts")
            .replace("\r\n", "\n");
        let here = include_str!("signals.rs");
        let of = |line: &str| {
            let (_, name) = line.split_once("(\"chase_sets_realtime_")?;
            name.split_once('"').map(|(name, _)| name.to_owned())
        };
        let mut left = Vec::new();
        let mut kept = 0;
        for name in incumbent.lines().filter_map(of) {
            let name = format!("\"chase_sets_realtime_{name}\"");
            if here.contains(&name) {
                kept += 1;
            } else {
                left.push(name);
            }
        }
        assert_eq!(kept, 9);
        assert_eq!(
            left,
            [
                "\"chase_sets_realtime_wake_waits_total\"",
                "\"chase_sets_realtime_wake_notifications_total\"",
                "\"chase_sets_realtime_read_hub_total\""
            ]
        );
        for (name, unit) in [
            ("stream_duration_ms", "ms"),
            ("batch_messages", "{message}"),
            ("payload_bytes", "By"),
            ("topic_lag", "{message}"),
        ] {
            let name = format!("chase_sets_realtime_{name}");
            assert!(incumbent.contains(&format!("(\"{name}\", {{\n  unit: \"{unit}\",\n}});")));
            assert!(here.contains(&format!("histogram(\"{name}\", \"{unit}\")")));
        }
        assert!(incumbent.contains(&format!("const MAX_COUNT_LABEL = {MOST};")));
    }
}
