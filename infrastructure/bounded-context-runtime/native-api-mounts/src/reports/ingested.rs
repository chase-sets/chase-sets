//! How each delivery ended: `recordProviderWebhookIngestion` of infrastructure/observability, and what the platform API
//! logs beside it.

use super::{Class, label};
use opentelemetry::{KeyValue, global, metrics::Counter};
use std::sync::OnceLock;

/// How a delivery ended. No word of the provider's is in it but the name of the event and its kind.
#[derive(Clone, Copy, Debug, Default)]
pub struct Ingested<'a> {
    /// The context it is for.
    pub endpoint: &'static str,
    pub class: Option<Class>,
    /// Whether it changed nothing.
    pub is_ignored: bool,
    /// Whether the provider is to send it again.
    pub is_refused: bool,
    pub id: Option<&'a str>,
    pub kind: Option<&'a str>,
    /// The rule that will never let it in.
    pub invariant: Option<&'static str>,
    /// What kind of failure there was.
    pub cause: Option<&'static str>,
}

/// What is counted of one delivery.
#[derive(Clone, Copy, Debug)]
pub struct Counted {
    pub endpoint: &'static str,
    /// The kind of failure, or "none".
    pub class: &'static str,
    pub outcome: &'static str,
    pub status: i64,
    /// Whether the provider is to send it again.
    pub is_retryable: bool,
}

impl Counted {
    pub fn record(self) {
        self.of("none".to_owned(), "none");
    }

    fn of(self, kind: String, invariant: &'static str) {
        static INGESTED: OnceLock<Counter<u64>> = OnceLock::new();
        let ingested = INGESTED.get_or_init(|| {
            global::meter("@chase-sets/observability")
                .u64_counter("chase_sets_stripe_webhook_ingestion_total")
                .build()
        });
        let retryable = if self.is_retryable { "true" } else { "false" };
        ingested.add(
            1,
            &[
                KeyValue::new("endpoint", self.endpoint),
                KeyValue::new("failure_class", self.class),
                KeyValue::new("outcome", self.outcome),
                KeyValue::new("status_code", self.status),
                KeyValue::new("retryable", retryable),
                KeyValue::new("event_kind", kind),
                KeyValue::new("invariant_code", invariant),
            ],
        );
    }
}

impl<'a> Ingested<'a> {
    /// Instead of a rule's name, for JSON that cannot be held here. The provider sends it again, and an alert asks for
    /// this name, since only the TypeScript API can take it in.
    pub const UNREADABLE: &'static str = "unreadable_json";

    /// One that ended with `class`.
    pub fn classed(
        endpoint: &'static str,
        class: Class,
        id: Option<&'a str>,
        kind: Option<&'a str>,
    ) -> Self {
        Self {
            endpoint,
            class: Some(class),
            is_ignored: true,
            is_refused: class.is_refused(),
            id,
            kind,
            ..Self::default()
        }
    }

    pub fn record(self) {
        let status = if self.is_refused { 400 } else { 200 };
        let outcome = match self {
            Self {
                is_refused: true, ..
            } => "failed",
            Self {
                is_ignored: true, ..
            } => "ignored",
            _ => "processed",
        };
        let class = self.class.map_or("none", Class::name);
        let counted = Counted {
            endpoint: self.endpoint,
            class,
            outcome,
            status,
            is_retryable: self.is_refused,
        };
        counted.of(label(self.kind), self.invariant.unwrap_or("none"));
        macro_rules! log {
            ($level:ident, $words:literal) => {
                tracing::$level!(
                    r#type = "provider.webhook.ingestion",
                    endpoint = self.endpoint,
                    failure_class = class,
                    outcome,
                    status_code = status,
                    retryable = self.is_refused,
                    provider_event_id = self.id,
                    event_kind = self.kind,
                    invariant_code = self.invariant,
                    cause_code = self.cause,
                    $words
                )
            };
        }
        if self.is_refused {
            log!(error, "Provider webhook ingestion failed.");
        } else if self.class.is_some() {
            log!(warn, "Provider webhook ingestion classified.");
        } else {
            log!(info, "Provider webhook ingestion completed.");
        }
    }
}
