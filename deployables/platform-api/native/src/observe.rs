//! The HTTP count, duration and log line the TypeScript API writes for each request, for the ones
//! this process answers. A relayed request is counted there, once, and here by why it was relayed. Beside them
//! the event store's.

use crate::{
    native::{HandedOver, Matched},
    ownership::Left,
};
use chase_sets_api_mounts::Rule;
use chase_sets_event_store::Operation;
use corten::http::{Method, Request, Response, StatusCode};
use opentelemetry::{
    KeyValue, global,
    metrics::{Counter, Histogram, Meter},
};
use std::{
    collections::HashSet,
    future::Future,
    pin::Pin,
    sync::{LazyLock, Mutex, PoisonError},
    task::{Context, Poll},
    time::{Duration, Instant},
};

const SCOPE: &str = "@chase-sets/observability";

/// The layer right around Corten and inside the request's span, so what Corten refuses by itself is
/// counted too and the log line carries the trace.
#[derive(Clone)]
pub struct Observed {
    requests: Counter<u64>,
    duration: Histogram<f64>,
}

impl Observed {
    pub fn for_service() -> Self {
        Self::for_meter(&global::meter(SCOPE))
    }

    pub fn for_meter(meter: &Meter) -> Self {
        Self {
            requests: meter
                .u64_counter("chase_sets_http_server_requests_total")
                .build(),
            duration: meter
                .f64_histogram("chase_sets_http_server_request_duration_ms")
                .with_unit("ms")
                .build(),
        }
    }

    fn record(&self, method: &Method, rule: &Rule, status: StatusCode, elapsed: Duration) {
        let route = label(rule.path);
        let class = format!("{}xx", status.as_u16() / 100);
        let labels = [
            KeyValue::new("method", method.to_string()),
            KeyValue::new("route", route.clone()),
            KeyValue::new("status_class", class.clone()),
        ];
        self.requests.add(1, &labels);
        self.duration
            .record(elapsed.as_secs_f64() * 1_000.0, &labels);
        tracing::info!(
            r#type = "http.request.completed",
            %method,
            route,
            status = status.as_u16(),
            statusClass = class,
            durationMs = u64::try_from(elapsed.as_millis()).unwrap_or(u64::MAX),
            "HTTP request completed."
        );
    }
}

impl<S> tower::Layer<S> for Observed {
    type Service = Watched<S>;

    fn layer(&self, inner: S) -> Watched<S> {
        Watched {
            inner,
            observed: self.clone(),
        }
    }
}

#[derive(Clone)]
pub struct Watched<S> {
    inner: S,
    observed: Observed,
}

impl<S> tower::Service<Request> for Watched<S>
where
    S: tower::Service<Request, Response = Response>,
    S::Future: Send + 'static,
{
    type Response = Response;
    type Error = S::Error;
    type Future = Pin<Box<dyn Future<Output = Result<Response, S::Error>> + Send>>;

    fn poll_ready(&mut self, cx: &mut Context<'_>) -> Poll<Result<(), S::Error>> {
        self.inner.poll_ready(cx)
    }

    fn call(&mut self, request: Request) -> Self::Future {
        let matched = request.extensions().get::<Matched>();
        let rule = matched.map(|matched| matched.owned.rule);
        let method = request.method().clone();
        let answering = self.inner.call(request);
        let Some(rule) = rule else {
            // This host's own health.
            return Box::pin(answering);
        };
        let observed = self.observed.clone();
        Box::pin(async move {
            tracing::Span::current().record("http.route", rule.path);
            let started = Instant::now();
            let response = answering.await?;
            if response.extensions().get::<HandedOver>().is_some() {
                return Ok(response);
            }
            observed.record(&method, rule, response.status(), started.elapsed());
            Ok(response)
        })
    }
}

/// `recordPlatformPolicyStaleServed`: a request was limited by rules this old, because they could not be read again.
pub fn stale_limits(age: Duration) {
    static AGE: LazyLock<Histogram<f64>> = LazyLock::new(|| stale_age(&global::meter(SCOPE)));
    record_stale(&AGE, age);
}

fn stale_age(meter: &Meter) -> Histogram<f64> {
    meter
        .f64_histogram("chase_sets_platform_policy_stale_served_age_ms")
        .with_unit("ms")
        .build()
}

fn record_stale(histogram: &Histogram<f64>, age: Duration) {
    let policy = [
        KeyValue::new("policy_key", "platform-operations.rate-limits"),
        KeyValue::new("context", "platform-operations"),
    ];
    histogram.record((age.as_secs_f64() * 1_000.0).round(), &policy);
}

/// The requests this process leaves to the TypeScript API, by the route they ask for and why. With the requests it
/// answers they are all that reached it, but for its own health.
pub struct Handovers {
    requests: Counter<u64>,
    /// Those the log has named.
    told: Mutex<HashSet<(&'static str, Left)>>,
    is_refused: bool,
}

impl Handovers {
    /// With `is_refused` the TypeScript API is asked nothing, and the log names each of them that it would answer.
    pub fn for_service(is_refused: bool) -> Self {
        let meter = global::meter(SCOPE);
        Self {
            requests: meter
                .u64_counter("chase_sets_api_relayed_requests_total")
                .build(),
            told: Mutex::default(),
            is_refused,
        }
    }

    /// Counts a request. False where it is not to be relayed.
    pub fn count(&self, method: &Method, left: Left) -> bool {
        let (method, reason) = (named(method), left.why.name());
        let route = route_of(left);
        self.requests.add(
            1,
            &[
                KeyValue::new("method", method),
                KeyValue::new("route", route.clone()),
                KeyValue::new("reason", reason),
            ],
        );
        let is_first = || {
            let mut told = self.told.lock().unwrap_or_else(PoisonError::into_inner);
            told.insert((method, left))
        };
        if self.is_refused && left.is_unknown() {
            if is_first() {
                tracing::info!(
                    r#type = "platform-api.native.unknown-address",
                    method,
                    route,
                    reason,
                    "Nobody has an address like this one. Only the first is logged."
                );
            }
            return false;
        }
        if self.is_refused {
            tracing::warn!(
                r#type = "platform-api.native.relay-refused",
                method,
                route,
                reason,
                "A request that only the TypeScript API answers was refused."
            );
            return false;
        }
        if is_first() {
            tracing::info!(
                r#type = "platform-api.native.relayed",
                method,
                route,
                reason,
                "Requests like this one go to the TypeScript API. Only the first is logged."
            );
        }
        true
    }
}

/// What was asked for, as far as this build knows it.
fn route_of(left: Left) -> String {
    match (left.route, left.area) {
        (Some(route), _) => label(route),
        (None, Some(area)) => format!("{area}/*"),
        (None, None) => "none".to_owned(),
    }
}

/// A caller may make up a method, so only those a route can have are named.
fn named(method: &Method) -> &'static str {
    const NAMED: [&str; 7] = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];
    let named = NAMED.into_iter().find(|name| method.as_str() == *name);
    named.unwrap_or("other")
}

/// The metrics of `observeEventStoreOperation`, with the operation's name as a label. How many events there were
/// and of which type is left out.
pub fn stored(operation: Operation) {
    static METRICS: LazyLock<(Counter<u64>, Histogram<f64>)> = LazyLock::new(|| {
        let meter = global::meter(SCOPE);
        let count = meter.u64_counter("chase_sets_event_store_operations_total");
        let duration = meter
            .f64_histogram("chase_sets_event_store_operation_duration_ms")
            .with_unit("ms");
        (count.build(), duration.build())
    });
    let (count, duration) = &*METRICS;
    let name = KeyValue::new("operation", operation.name);
    let status = KeyValue::new("status", if operation.is_ok { "ok" } else { "error" });
    count.add(1, &[name.clone(), status]);
    duration.record(operation.took.as_secs_f64() * 1_000.0, &[name]);
}

/// `/api/x/{listId}/lines` as the TypeScript API labels it: `/api/x/:id/lines`.
fn label(template: &str) -> String {
    template
        .split('/')
        .map(|segment| {
            if segment.starts_with('{') {
                ":id"
            } else {
                segment
            }
        })
        .collect::<Vec<_>>()
        .join("/")
}

#[cfg(test)]
mod tests {
    use super::*;
    use opentelemetry::metrics::{HistogramBuilder, InstrumentProvider, SyncInstrument};
    use std::sync::Arc;

    /// Keeps what histograms are told, each with its name and unit.
    #[derive(Default)]
    struct Kept(Arc<Mutex<Vec<String>>>);

    impl InstrumentProvider for Kept {
        fn f64_histogram(&self, made: HistogramBuilder<'_, Histogram<f64>>) -> Histogram<f64> {
            let name = format!("{} {}", made.name, made.unit.unwrap_or_default());
            Histogram::new(Arc::new(KeptHistogram(name, Arc::clone(&self.0))))
        }
    }

    struct KeptHistogram(String, Arc<Mutex<Vec<String>>>);

    impl SyncInstrument<f64> for KeptHistogram {
        fn measure(&self, value: f64, labels: &[KeyValue]) {
            let labels = labels.iter();
            let labels = labels.map(|label| format!(" {}={}", label.key, label.value));
            let labels = labels.collect::<String>();
            self.1
                .lock()
                .unwrap()
                .push(format!("{} {value}{labels}", self.0));
        }
    }

    #[test]
    fn the_age_of_rules_that_cannot_be_read_again_is_told_as_the_typescript_api_tells_it() {
        let kept = Kept::default();
        let told = Arc::clone(&kept.0);
        let histogram = stale_age(&Meter::new(Arc::new(kept)));
        record_stale(&histogram, Duration::from_micros(1_234_567));
        let name = "chase_sets_platform_policy_stale_served_age_ms";
        let of = "policy_key=platform-operations.rate-limits context=platform-operations";
        assert_eq!(*told.lock().unwrap(), [format!("{name} ms 1235 {of}")]);

        let incumbent =
            include_str!("../../../../infrastructure/observability/index.ts").replace("\r\n", "\n");
        assert!(incumbent.contains(&format!("lazyHistogram(\"{name}\", {{\n  unit: \"ms\"")));
        for label in ["policy_key:", "context:"] {
            let (_, records) = incumbent
                .split_once("export function recordPlatformPolicyStaleServed(")
                .unwrap();
            let (records, _) = records.split_once("\n}\n").unwrap();
            assert!(records.contains(label), "{records}");
        }
    }

    #[test]
    fn what_has_no_route_is_labelled_by_how_it_begins() {
        let left = |route, area| {
            let why = crate::ownership::Why::NoRule;
            route_of(Left { route, area, why })
        };
        assert_eq!(left(Some("/api/x/{id}"), None), "/api/x/:id");
        assert_eq!(left(None, Some("/api/x")), "/api/x/*");
        assert_eq!(left(None, None), "none");
    }

    #[test]
    fn a_route_is_labelled_without_its_values() {
        assert_eq!(
            label("/api/collections/saved-lists"),
            "/api/collections/saved-lists"
        );
        assert_eq!(
            label("/api/collections/saved-lists/{listId}/valuation"),
            "/api/collections/saved-lists/:id/valuation"
        );
    }

    #[test]
    fn a_method_somebody_made_up_is_no_label() {
        assert_eq!(named(&Method::DELETE), "DELETE");
        for odd in ["get", "TRACE", "CARD-4111"] {
            assert_eq!(named(&odd.parse().unwrap()), "other");
        }
    }
}
