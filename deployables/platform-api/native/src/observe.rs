//! The HTTP count, duration and log line the TypeScript API writes for each request, for the ones
//! this process answers. A relayed request is counted there, once.

use crate::native::{HandedOver, Matched};
use chase_sets_api_mounts::Rule;
use corten::http::{Method, Request, Response, StatusCode};
use opentelemetry::{
    KeyValue, global,
    metrics::{Counter, Histogram, Meter},
};
use std::{
    convert::Infallible,
    future::Future,
    pin::Pin,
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
    S: tower::Service<Request, Response = Response, Error = Infallible>,
    S::Future: Send + 'static,
{
    type Response = Response;
    type Error = Infallible;
    type Future = Pin<Box<dyn Future<Output = Result<Response, Infallible>> + Send>>;

    fn poll_ready(&mut self, cx: &mut Context<'_>) -> Poll<Result<(), Infallible>> {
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
}
