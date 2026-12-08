use corten::http::{Method, Request, Response, StatusCode};
use corten_discovery_api::SUGGEST_PATH;
use opentelemetry::{
    KeyValue, global,
    metrics::{Counter, Histogram, Meter},
};
use std::{
    future::Future,
    pin::Pin,
    task::{Context, Poll},
    time::{Duration, Instant},
};
use tower::{Layer, Service};

const SCOPE: &str = "@chase-sets/observability";
const POLICY_KEY: &str = "discovery.query-vocabulary";
const CONTEXT: &str = "discovery";

pub fn stale_vocabulary_reporter() -> impl Fn(Duration) + Send + Sync + 'static {
    stale_vocabulary_reporter_for(&global::meter(SCOPE))
}

fn stale_vocabulary_reporter_for(meter: &Meter) -> impl Fn(Duration) + Send + Sync + use<> {
    let histogram = meter.f64_histogram("chase_sets_platform_policy_stale_served_age_ms").with_unit("ms").build();
    move |age| {
        let age_ms = (age.as_secs_f64() * 1_000.0).round();
        histogram.record(age_ms, &[KeyValue::new("policy_key", POLICY_KEY), KeyValue::new("context", CONTEXT)]);
        tracing::warn!(policy_key = POLICY_KEY, context = CONTEXT, age_ms, "Discovery served stale suggestion vocabulary");
    }
}

#[derive(Clone)]
pub struct HttpRequests {
    requests: Counter<u64>,
    duration: Histogram<f64>,
}

impl HttpRequests {
    pub fn for_service() -> Self {
        Self::for_meter(&global::meter(SCOPE))
    }

    fn for_meter(meter: &Meter) -> Self {
        Self {
            requests: meter.u64_counter("chase_sets_http_server_requests_total").build(),
            duration: meter.f64_histogram("chase_sets_http_server_request_duration_ms").with_unit("ms").build(),
        }
    }

    fn record(&self, method: &'static str, status: StatusCode, elapsed: Duration) {
        let status_class = format!("{}xx", status.as_u16() / 100);
        let labels =
            [KeyValue::new("method", method), KeyValue::new("route", SUGGEST_PATH), KeyValue::new("status_class", status_class)];
        self.requests.add(1, &labels);
        self.duration.record(elapsed.as_secs_f64() * 1_000.0, &labels);
    }
}

impl<S> Layer<S> for HttpRequests {
    type Service = Measured<S>;
    fn layer(&self, inner: S) -> Measured<S> {
        Measured { inner, metrics: self.clone() }
    }
}

#[derive(Clone)]
pub struct Measured<S> {
    inner: S,
    metrics: HttpRequests,
}

impl<S> Service<Request> for Measured<S>
where
    S: Service<Request, Response = Response> + Send,
    S::Future: Send + 'static,
{
    type Response = Response;
    type Error = S::Error;
    type Future = Pin<Box<dyn Future<Output = Result<Response, S::Error>> + Send>>;

    fn poll_ready(&mut self, cx: &mut Context<'_>) -> Poll<Result<(), S::Error>> {
        self.inner.poll_ready(cx)
    }

    fn call(&mut self, req: Request) -> Self::Future {
        let method = if req.uri().path() == SUGGEST_PATH {
            match *req.method() {
                Method::GET => Some("GET"),
                Method::HEAD => Some("HEAD"),
                _ => None,
            }
        } else {
            None
        };
        let started = Instant::now();
        let answer = self.inner.call(req);
        let metrics = self.metrics.clone();
        Box::pin(async move {
            let response = answer.await?;
            if let Some(method) = method {
                metrics.record(method, response.status(), started.elapsed());
            }
            Ok(response)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use corten::http::Body;
    use opentelemetry::metrics::MeterProvider;
    use opentelemetry_sdk::metrics::{
        InMemoryMetricExporter, SdkMeterProvider,
        data::{AggregatedMetrics, MetricData},
    };
    use std::collections::HashMap;
    use tower::ServiceExt;

    #[test]
    fn stale_vocabulary_exports_the_existing_histogram_and_only_bounded_labels() {
        let exporter = InMemoryMetricExporter::default();
        let provider = SdkMeterProvider::builder().with_periodic_exporter(exporter.clone()).build();
        let meter = provider.meter(SCOPE);
        let emit = stale_vocabulary_reporter_for(&meter);
        emit(Duration::from_micros(1_234_600));
        provider.force_flush().unwrap();
        let batches = exporter.get_finished_metrics().unwrap();
        let scope = batches
            .iter()
            .flat_map(|batch| batch.scope_metrics())
            .find(|m| m.scope().name() == "@chase-sets/observability")
            .unwrap();
        let sample = scope.metrics().find(|metric| metric.name() == "chase_sets_platform_policy_stale_served_age_ms").unwrap();
        assert_eq!(sample.unit(), "ms");
        let AggregatedMetrics::F64(MetricData::Histogram(histogram)) = sample.data() else { panic!("expected a histogram") };
        let points: Vec<_> = histogram.data_points().collect();
        assert_eq!(points.len(), 1);
        assert_eq!(points[0].count(), 1);
        assert_eq!(points[0].sum(), 1235.0);
        let labels: HashMap<_, _> =
            points[0].attributes().map(|attribute| (attribute.key.as_str(), attribute.value.as_str())).collect();
        assert_eq!(labels.len(), 2);
        assert_eq!(labels["policy_key"], "discovery.query-vocabulary");
        assert_eq!(labels["context"], "discovery");
    }

    #[tokio::test]
    async fn the_suggestion_http_metrics_keep_both_method_and_status_without_query_or_health_labels() {
        let exporter = InMemoryMetricExporter::default();
        let provider = SdkMeterProvider::builder().with_periodic_exporter(exporter.clone()).build();
        let meter = provider.meter(SCOPE);
        let service = HttpRequests::for_meter(&meter).layer(tower::service_fn(|request: Request| async move {
            let status = if request.method() == Method::HEAD { StatusCode::SERVICE_UNAVAILABLE } else { StatusCode::OK };
            Ok::<_, std::convert::Infallible>(Response::builder().status(status).body(Body::empty()).unwrap())
        }));
        for (method, path) in [
            ("GET", "/api/marketplace/items/suggest?q=private-query"),
            ("HEAD", "/api/marketplace/items/suggest?q=private-query"),
            ("POST", "/api/marketplace/items/suggest"),
            ("GET", "/health/ready"),
            ("GET", "/api/marketplace/items/suggestion"),
        ] {
            service.clone().oneshot(Request::builder().method(method).uri(path).body(Body::empty()).unwrap()).await.unwrap();
        }

        provider.force_flush().unwrap();
        let batches = exporter.get_finished_metrics().unwrap();
        let scope = batches.iter().flat_map(|batch| batch.scope_metrics()).find(|m| m.scope().name() == SCOPE).unwrap();
        let requests = scope.metrics().find(|metric| metric.name() == "chase_sets_http_server_requests_total").unwrap();
        let AggregatedMetrics::U64(MetricData::Sum(requests)) = requests.data() else { panic!("expected a counter") };
        let duration = scope.metrics().find(|metric| metric.name() == "chase_sets_http_server_request_duration_ms").unwrap();
        assert_eq!(duration.unit(), "ms");
        let AggregatedMetrics::F64(MetricData::Histogram(duration)) = duration.data() else { panic!("expected a histogram") };

        let assert_point = |attributes: Vec<&KeyValue>| {
            let labels: HashMap<_, _> =
                attributes.iter().map(|attribute| (attribute.key.as_str(), attribute.value.as_str())).collect();
            assert_eq!(labels.len(), 3);
            assert_eq!(labels["route"], "/api/marketplace/items/suggest");
            match labels["method"].as_ref() {
                "GET" => assert_eq!(labels["status_class"], "2xx"),
                "HEAD" => assert_eq!(labels["status_class"], "5xx"),
                method => panic!("unexpected method {method}"),
            }
        };
        assert_eq!(requests.data_points().count(), 2);
        for point in requests.data_points() {
            assert_eq!(point.value(), 1);
            assert_point(point.attributes().collect());
        }
        assert_eq!(duration.data_points().count(), 2);
        for point in duration.data_points() {
            assert_eq!(point.count(), 1);
            assert!(point.sum() >= 0.0);
            assert_point(point.attributes().collect());
        }
    }
}
