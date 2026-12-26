//! OpenTelemetry for a pilot app that replaces a React host which exported it (feature `otlp`).
//! `chase-sets-observability` (infrastructure/observability/native) starts the exporters and makes
//! the request spans, for these apps and the native platform API alike. Here is what needs Corten or
//! this crate: the span's name from Corten's matched route, and the post-write counter.
use std::sync::OnceLock;

pub use chase_sets_observability::{Counter, KeyValue, Spans, SpansWithRemoteParent, Telemetry, counter, init, inject};
use corten::{
    http::{Request, Response},
    middleware::{MatchedPath, Middleware, Next},
};

pub use crate::post_write::label;

/// Names the request's span ([`Spans`]) by its method and the route it matched, as
/// marketplace-web's HTTP instrumentation names one: `GET /items/{id}`. An unknown address keeps
/// its method alone, so a scanner's paths make no names.
#[derive(Clone, Copy, Debug, Default)]
pub struct Traced;

impl Middleware for Traced {
    async fn call(&self, req: Request, next: impl Next) -> Response {
        if let Some(route) = req.extensions().get::<MatchedPath>() {
            chase_sets_observability::route(req.method(), route.as_str());
        }
        next.run(req).await
    }
}

/// Counts a post-write outcome as `chase_sets_post_write_consistency_events_total`
/// (`recordPostWriteConsistencyEvent`).
pub(crate) fn post_write(event: &crate::post_write::Event) {
    static EVENTS: OnceLock<Counter<u64>> = OnceLock::new();
    let labels: Vec<KeyValue> = event.labels().into_iter().map(|(key, value)| KeyValue::new(key, value)).collect();
    counter(&EVENTS, "chase_sets_post_write_consistency_events_total").add(1, &labels);
}
