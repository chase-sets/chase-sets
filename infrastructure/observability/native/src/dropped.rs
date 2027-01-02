//! Counts the log lines that never reach the collector, as the TypeScript package does
//! (`chase_sets_observability_log_export_dropped_total`). The SDK says how many its full queue dropped only as it
//! stops, and of an export that failed only that it did.
//!
//! What is written after the export has stopped, or is still waiting when the time to stop runs out, is not counted.

use std::{
    sync::{
        Arc, OnceLock,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use opentelemetry::{InstrumentationScope, KeyValue, logs::Severity, metrics::Counter};
use opentelemetry_sdk::{
    Resource,
    error::{OTelSdkError, OTelSdkResult},
    logs::{
        BatchConfigBuilder, BatchLogProcessor, LogBatch, LogExporter, LogProcessor, SdkLogRecord,
    },
};

/// How many lines wait at most, which is what the SDK lets wait by default.
const QUEUE: usize = 2_048;

/// Hears of lines that were dropped: how many and why.
type Tell = fn(u64, &'static str);

/// What sends the lines to `exporter` in batches and counts those that are lost.
pub fn counting<E: LogExporter + 'static>(exporter: E) -> impl LogProcessor + 'static {
    Queue::new(exporter, QUEUE, count)
}

fn count(lines: u64, reason: &'static str) {
    static DROPPED: OnceLock<Counter<u64>> = OnceLock::new();
    let name = "chase_sets_observability_log_export_dropped_total";
    crate::counter(&DROPPED, name).add(lines, &[KeyValue::new("reason", reason)]);
}

/// The SDK's batches behind a count of what waits for them. It lets in no more than they have room for, so they
/// drop nothing themselves.
#[derive(Debug)]
struct Queue {
    batches: BatchLogProcessor,
    waiting: Arc<AtomicUsize>,
    room: usize,
    tell: Tell,
}

impl Queue {
    fn new<E: LogExporter + 'static>(exporter: E, room: usize, tell: Tell) -> Self {
        let waiting = Arc::new(AtomicUsize::new(0));
        let sending = Sending {
            exporter,
            waiting: Arc::clone(&waiting),
            tell,
        };
        let config = BatchConfigBuilder::default().with_max_queue_size(room);
        let batches = BatchLogProcessor::builder(sending).with_batch_config(config.build());
        Self {
            batches: batches.build(),
            waiting,
            room,
            tell,
        }
    }
}

impl LogProcessor for Queue {
    fn emit(&self, record: &mut SdkLogRecord, scope: &InstrumentationScope) {
        if self.waiting.fetch_add(1, Ordering::AcqRel) >= self.room {
            self.waiting.fetch_sub(1, Ordering::AcqRel);
            (self.tell)(1, "queue_full");
            return;
        }
        self.batches.emit(record, scope);
    }

    fn force_flush(&self) -> OTelSdkResult {
        self.batches.force_flush()
    }

    fn shutdown_with_timeout(&self, timeout: Duration) -> OTelSdkResult {
        self.batches.shutdown_with_timeout(timeout)
    }

    fn event_enabled(&self, level: Severity, target: &str, name: Option<&str>) -> bool {
        self.batches.event_enabled(level, target, name)
    }

    fn set_resource(&mut self, resource: &Resource) {
        self.batches.set_resource(resource);
    }
}

/// The exporter, with what becomes of each batch.
#[derive(Debug)]
struct Sending<E> {
    exporter: E,
    waiting: Arc<AtomicUsize>,
    tell: Tell,
}

impl<E: LogExporter> LogExporter for Sending<E> {
    async fn export(&self, batch: LogBatch<'_>) -> OTelSdkResult {
        let lines = batch.iter().count();
        // They have left the queue.
        self.waiting.fetch_sub(lines, Ordering::AcqRel);
        let sent = self.exporter.export(batch).await;
        if let Err(error) = &sent {
            (self.tell)(lines as u64, reason(error));
        }
        sent
    }

    fn shutdown_with_timeout(&self, timeout: Duration) -> OTelSdkResult {
        self.exporter.shutdown_with_timeout(timeout)
    }

    fn event_enabled(&self, level: Severity, target: &str, name: Option<&str>) -> bool {
        self.exporter.event_enabled(level, target, name)
    }

    fn set_resource(&mut self, resource: &Resource) {
        self.exporter.set_resource(resource);
    }
}

/// `rejected` is an answer that is not a success, `failed` no answer within the time allowed. The exporter says
/// which only in words, so the tests hold them.
fn reason(error: &OTelSdkError) -> &'static str {
    match error {
        OTelSdkError::InternalFailure(why)
            if why.starts_with("HTTP export failed with status code") =>
        {
            "rejected"
        }
        _ => "failed",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use opentelemetry::logs::{LogRecord as _, Logger as _, LoggerProvider as _};
    use opentelemetry_otlp::{Protocol, WithExportConfig as _};
    use opentelemetry_sdk::logs::SdkLoggerProvider;
    use std::sync::{
        Mutex,
        mpsc::{Receiver, Sender, channel},
    };

    type Told = Mutex<Vec<(u64, &'static str)>>;

    fn write(provider: &SdkLoggerProvider, lines: usize) {
        let logger = provider.logger("test");
        for _ in 0..lines {
            let mut record = logger.create_log_record();
            record.set_body("a line".into());
            logger.emit(record);
        }
    }

    #[test]
    fn the_name_and_the_reasons_are_the_typescript_packages() {
        let incumbent = include_str!("../../index.ts");
        for said in [
            "\"chase_sets_observability_log_export_dropped_total\"",
            "\"queue_full\"",
            "\"rejected\"",
            "\"failed\"",
        ] {
            assert!(incumbent.contains(said), "{said}");
        }
    }

    /// Says how many lines each batch has and answers it when it is told how.
    #[derive(Debug)]
    struct Held {
        begun: Sender<usize>,
        answers: Mutex<Receiver<OTelSdkResult>>,
    }

    impl LogExporter for Held {
        async fn export(&self, batch: LogBatch<'_>) -> OTelSdkResult {
            self.begun.send(batch.iter().count()).unwrap();
            self.answers.lock().unwrap().recv().unwrap()
        }
    }

    #[test]
    fn lines_beyond_the_queue_and_those_of_a_lost_batch_are_counted_by_why() {
        static TOLD: Told = Mutex::new(Vec::new());
        let told = || std::mem::take(&mut *TOLD.lock().unwrap());
        let (begun, batches) = channel();
        let (answer, answers) = channel();
        let held = Held {
            begun,
            answers: Mutex::new(answers),
        };
        let queue = Queue::new(held, 2, |lines, why| {
            TOLD.lock().unwrap().push((lines, why))
        });
        let provider = SdkLoggerProvider::builder()
            .with_log_processor(queue)
            .build();
        let next = || batches.recv_timeout(Duration::from_secs(20)).unwrap();

        // A batch that is under way has left the queue: two more wait and the third has no room.
        write(&provider, 1);
        assert_eq!(next(), 1);
        write(&provider, 3);
        assert_eq!(told(), [(1, "queue_full")]);

        let refused = "HTTP export failed with status code: 503";
        answer
            .send(Err(OTelSdkError::InternalFailure(refused.to_owned())))
            .unwrap();
        assert_eq!(next(), 2);
        assert_eq!(told(), [(1, "rejected")]);
        answer
            .send(Err(OTelSdkError::Timeout(Duration::from_secs(1))))
            .unwrap();
        provider.force_flush().unwrap();
        assert_eq!(told(), [(2, "failed")]);
        // There is room again, and what is delivered is not counted.
        answer.send(Ok(())).unwrap();
        write(&provider, 1);
        provider.shutdown().unwrap();
        assert!(told().is_empty());
    }

    /// Nobody listens there. The crate's test of all three signals has one that answers and refuses.
    #[test]
    fn a_collector_that_does_not_answer_is_a_failure() {
        static TOLD: Told = Mutex::new(Vec::new());
        let nobody = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = nobody.local_addr().unwrap();
        drop(nobody);
        let exporter = opentelemetry_otlp::LogExporter::builder()
            .with_http()
            .with_protocol(Protocol::HttpBinary)
            .with_endpoint(format!("http://{address}/v1/logs"))
            .build()
            .unwrap();
        let queue = Queue::new(exporter, 8, |lines, why| {
            TOLD.lock().unwrap().push((lines, why));
        });
        let provider = SdkLoggerProvider::builder()
            .with_log_processor(queue)
            .build();
        write(&provider, 3);
        let _ = provider.shutdown_with_timeout(Duration::from_secs(20));
        let told = TOLD.lock().unwrap();
        assert_eq!(told.iter().map(|(lines, _)| lines).sum::<u64>(), 3);
        assert!(told.iter().all(|(_, why)| *why == "failed"), "{told:?}");
    }
}
