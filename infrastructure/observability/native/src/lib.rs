//! OpenTelemetry for the native processes that take over from a TypeScript host. The TypeScript
//! hosts start `@chase-sets/observability`, which sends traces, logs and metrics over OTLP HTTP to
//! the cluster's collector, and the collector takes nothing else (no stdout). [`init`] installs a
//! `tracing` subscriber that writes stdout lines and exports the rest the same way.
//!
//! It reads the variables `loadObservabilityConfig` reads: on unless `OBSERVABILITY_ENABLED` is
//! `false`, to `OTEL_EXPORTER_OTLP_ENDPOINT` with `OTEL_EXPORTER_OTLP_HEADERS`, as
//! `OTEL_SERVICE_NAME` (else the name the process gives) at `OTEL_SERVICE_VERSION`, in
//! `DEPLOYMENT_ENVIRONMENT` (else `local`), with `OTEL_RESOURCE_ATTRIBUTES`, and sampling by
//! `OTEL_TRACES_SAMPLER` at `OTEL_TRACES_SAMPLER_ARG` (else 0.1 where `NODE_ENV` is `production`,
//! 1.0 elsewhere). Where it differs: with no endpoint set it exports nothing, where the TypeScript
//! package sends to `localhost:4318`, so a process run locally without a collector does not try one.
//!
//! Lines that do not reach the collector are counted by why, under the TypeScript package's name for it.
//!
//! [`Spans`] and [`route`] make each request a server span named by its route (`GET /items/{id}`),
//! never its path or query, and [`inject`] gives an API call the span's `traceparent`, so the API's
//! spans join the page's trace.
mod dropped;

use std::{
    collections::{BTreeMap, HashMap},
    io::IsTerminal,
    sync::{Mutex, OnceLock, PoisonError},
    time::Duration,
};

use http::{HeaderMap, Request, Response};
pub use opentelemetry::{
    KeyValue,
    metrics::{Counter, Histogram},
};
use opentelemetry::{
    global,
    propagation::{Extractor, Injector, TextMapPropagator as _},
    trace::{TraceContextExt as _, TracerProvider as _},
};
use opentelemetry_appender_tracing::layer::OpenTelemetryTracingBridge;
use opentelemetry_otlp::{
    LogExporter, MetricExporter, Protocol, SpanExporter, WithExportConfig, WithHttpConfig,
};
use opentelemetry_sdk::{
    Resource,
    logs::SdkLoggerProvider,
    metrics::SdkMeterProvider,
    propagation::TraceContextPropagator,
    trace::{Sampler, SdkTracer, SdkTracerProvider},
};
use tracing::{Instrument, Level, field::Empty};
use tracing_opentelemetry::OpenTelemetrySpanExt;
use tracing_subscriber::{
    Layer, filter::LevelFilter, filter::filter_fn, layer::SubscriberExt, util::SubscriberInitExt,
};

/// The instrumentation scope the TypeScript hosts' metrics are in (`OBSERVABILITY_SCOPE_NAME`).
const SCOPE: &str = "@chase-sets/observability";

/// What [`init`] exports, read from the environment.
#[derive(Debug, PartialEq)]
pub struct Config {
    pub service_name: String,
    pub service_version: Option<String>,
    pub environment: String,
    /// The collector's base address; the signals go to `/v1/traces`, `/v1/logs` and `/v1/metrics`.
    pub endpoint: String,
    pub headers: HashMap<String, String>,
    pub sampler: Sampling,
    pub resource: Vec<(String, String)>,
}

/// How traces are sampled (`OTEL_TRACES_SAMPLER`): by default a root span by ratio and a span with
/// a parent as its parent was.
#[derive(Debug, PartialEq)]
pub enum Sampling {
    AlwaysOn,
    AlwaysOff,
    Ratio(f64),
    ParentBasedRatio(f64),
}

impl Config {
    /// The configuration in the environment, or `None` when observability is off or no collector
    /// is named. `service_name` and `service_version` are the process's own defaults.
    pub fn from_env(service_name: &str, service_version: &str) -> Option<Self> {
        Self::from(
            |name| std::env::var(name).ok(),
            service_name,
            service_version,
        )
    }

    fn from(
        var: impl Fn(&str) -> Option<String>,
        service_name: &str,
        service_version: &str,
    ) -> Option<Self> {
        let set = |name: &str| {
            var(name)
                .map(|v| v.trim().to_owned())
                .filter(|v| !v.is_empty())
        };
        if var("OBSERVABILITY_ENABLED").as_deref() == Some("false") {
            return None;
        }
        let endpoint = set("OTEL_EXPORTER_OTLP_ENDPOINT")?
            .trim_end_matches('/')
            .to_owned();
        let production = var("NODE_ENV").as_deref() == Some("production");
        let ratio = set("OTEL_TRACES_SAMPLER_ARG")
            .and_then(|v| v.parse::<f64>().ok())
            .filter(|r| (0.0..=1.0).contains(r))
            .unwrap_or(if production { 0.1 } else { 1.0 });
        let sampler = match set("OTEL_TRACES_SAMPLER").as_deref() {
            Some("always_on") => Sampling::AlwaysOn,
            Some("always_off") => Sampling::AlwaysOff,
            Some("traceidratio") => Sampling::Ratio(ratio),
            _ => Sampling::ParentBasedRatio(ratio),
        };
        Some(Self {
            service_name: set("OTEL_SERVICE_NAME").unwrap_or_else(|| service_name.to_owned()),
            service_version: set("OTEL_SERVICE_VERSION")
                .or_else(|| Some(service_version.to_owned())),
            environment: set("DEPLOYMENT_ENVIRONMENT").unwrap_or_else(|| "local".to_owned()),
            endpoint,
            headers: pairs(set("OTEL_EXPORTER_OTLP_HEADERS").as_deref())
                .into_iter()
                .collect(),
            sampler,
            resource: pairs(set("OTEL_RESOURCE_ATTRIBUTES").as_deref()),
        })
    }
}

/// `a=1,b=2` as its pairs, each name and value trimmed and percent-decoded, as the OTLP
/// specification writes the header and resource variables. A pair without `=` or a name is skipped.
fn pairs(value: Option<&str>) -> Vec<(String, String)> {
    let decode = |s: &str| {
        percent_encoding::percent_decode_str(s.trim())
            .decode_utf8_lossy()
            .into_owned()
    };
    value
        .unwrap_or_default()
        .split(',')
        .filter_map(|entry| {
            let (name, value) = entry.split_once('=')?;
            let name = decode(name);
            (!name.is_empty()).then(|| (name, decode(value)))
        })
        .collect()
}

/// What [`init`] started: flushed and stopped when dropped, at the end of `main`.
pub struct Telemetry {
    tracer: SdkTracerProvider,
    logger: SdkLoggerProvider,
    meter: SdkMeterProvider,
}

impl Drop for Telemetry {
    fn drop(&mut self) {
        // Each flushes what it holds; what a collector that is gone by now loses, nothing can
        // report but stdout.
        let _ = self.tracer.shutdown();
        let _ = self.logger.shutdown();
        let _ = self.meter.shutdown();
    }
}

/// Installs the subscriber when [`Config::from_env`] names a collector: stdout lines (events at
/// `INFO` and above, without the spans they are in), and traces, logs and metrics to the collector.
/// Without one it installs nothing, so the process can install its own. Call it first in `main` and
/// keep what it returns until the server has stopped.
pub fn init(service_name: &str, service_version: &str) -> Option<Telemetry> {
    init_from(service_name, service_version, None)
}

/// As [`init`], but for the spans and events of one module alone (its `module_path!`), whatever a
/// linked crate logs.
pub fn init_only(
    service_name: &str,
    service_version: &str,
    module: &'static str,
) -> Option<Telemetry> {
    init_from(service_name, service_version, Some(module))
}

/// Where [`init_only`] found no collector: stdout lines alone, of this module.
pub fn print_only(module: &'static str) {
    let stdout = tracing_subscriber::fmt::layer()
        .with_target(false)
        .with_ansi(false);
    // Another subscriber is there already where this fails, and prints what it prints.
    let _ = tracing_subscriber::registry()
        .with(LevelFilter::INFO)
        .with(filter_fn(move |meta| is_of(Some(module), meta)))
        .with(stdout)
        .try_init();
}

fn init_from(
    service_name: &str,
    service_version: &str,
    module: Option<&'static str>,
) -> Option<Telemetry> {
    let config = Config::from_env(service_name, service_version)?;
    match start(&config, module) {
        Ok(telemetry) => Some(telemetry),
        Err(error) => {
            // No subscriber is installed yet, so the line goes to stderr directly.
            eprintln!("OpenTelemetry export is off: {error}");
            None
        }
    }
}

fn start(
    config: &Config,
    module: Option<&'static str>,
) -> Result<Telemetry, Box<dyn std::error::Error>> {
    let mut attributes = vec![KeyValue::new(
        "deployment.environment",
        config.environment.clone(),
    )];
    if let Some(version) = &config.service_version {
        attributes.push(KeyValue::new("service.version", version.clone()));
    }
    attributes.extend(
        config
            .resource
            .iter()
            .map(|(k, v)| KeyValue::new(k.clone(), v.clone())),
    );
    let resource = Resource::builder_empty()
        .with_attributes(attributes)
        .with_service_name(config.service_name.clone())
        .build();
    let url = |signal: &str| format!("{}/v1/{signal}", config.endpoint);

    let spans = SpanExporter::builder()
        .with_http()
        .with_protocol(Protocol::HttpBinary)
        .with_endpoint(url("traces"))
        .with_headers(config.headers.clone())
        .build()?;
    let logs = LogExporter::builder()
        .with_http()
        .with_protocol(Protocol::HttpBinary)
        .with_endpoint(url("logs"))
        .with_headers(config.headers.clone())
        .build()?;
    let metrics = MetricExporter::builder()
        .with_http()
        .with_protocol(Protocol::HttpBinary)
        .with_endpoint(url("metrics"))
        .with_headers(config.headers.clone())
        .build()?;

    let sampler = match config.sampler {
        Sampling::AlwaysOn => Sampler::AlwaysOn,
        Sampling::AlwaysOff => Sampler::AlwaysOff,
        Sampling::Ratio(r) => Sampler::TraceIdRatioBased(r),
        Sampling::ParentBasedRatio(r) => {
            Sampler::ParentBased(Box::new(Sampler::TraceIdRatioBased(r)))
        }
    };
    let tracer = SdkTracerProvider::builder()
        .with_batch_exporter(spans)
        .with_sampler(sampler)
        .with_resource(resource.clone())
        .build();
    let logger = SdkLoggerProvider::builder()
        .with_log_processor(dropped::counting(logs))
        .with_resource(resource.clone())
        .build();
    let meter = SdkMeterProvider::builder()
        .with_periodic_exporter(metrics)
        .with_resource(resource)
        .build();
    global::set_meter_provider(meter.clone());
    global::set_text_map_propagator(TraceContextPropagator::new());

    install(tracer.tracer(SCOPE), &logger, module)?;
    Ok(Telemetry {
        tracer,
        logger,
        meter,
    })
}

/// The exporters' own crates are left out of the export, so a failed export does not export its
/// own failure.
fn exported(meta: &tracing::Metadata<'_>) -> bool {
    !meta.target().starts_with("opentelemetry") && *meta.level() <= Level::INFO
}

/// Whether something belongs to the one module that is let through, if there is one.
fn is_of(module: Option<&'static str>, meta: &tracing::Metadata<'_>) -> bool {
    module.is_none_or(|module| meta.target() == module)
}

/// The subscriber: stdout for events only (so a line does not carry the request's span), the
/// request spans to the tracer, and the events to the logs.
fn install(
    tracer: SdkTracer,
    logger: &SdkLoggerProvider,
    module: Option<&'static str>,
) -> Result<(), Box<dyn std::error::Error>> {
    let color = std::io::stdout().is_terminal()
        && std::env::var_os("NO_COLOR").is_none_or(|v| v.is_empty());
    let stdout = tracing_subscriber::fmt::layer()
        .with_target(false)
        .with_ansi(color)
        .with_filter(filter_fn(|meta| {
            meta.is_event() && *meta.level() <= Level::INFO
        }));
    let spans = tracing_opentelemetry::layer()
        .with_tracer(tracer)
        .with_filter(filter_fn(exported));
    let logs = OpenTelemetryTracingBridge::new(logger)
        .with_filter(filter_fn(|meta| meta.is_event() && exported(meta)));
    tracing_subscriber::registry()
        .with(LevelFilter::INFO)
        .with(filter_fn(move |meta| is_of(module, meta)))
        .with(stdout)
        .with(spans)
        .with(logs)
        .try_init()?;
    Ok(())
}

/// A server span around each request ([`Spanned`]). Place it outside the router, so the error page
/// and every API call a request makes are in it. The route is not matched yet there, so [`route`]
/// names the span.
#[derive(Clone, Copy, Debug, Default)]
pub struct Spans;

impl<S> tower_layer::Layer<S> for Spans {
    type Service = Spanned<S>;

    fn layer(&self, inner: S) -> Spanned<S> {
        Spanned {
            inner,
            accept_remote_parent: false,
        }
    }
}

/// For an API behind a traced caller. Leave the existing web-app layer's
/// incoming propagation policy unchanged.
#[derive(Clone, Copy, Debug, Default)]
pub struct SpansWithRemoteParent;

impl<S> tower_layer::Layer<S> for SpansWithRemoteParent {
    type Service = Spanned<S>;

    fn layer(&self, inner: S) -> Spanned<S> {
        Spanned {
            inner,
            accept_remote_parent: true,
        }
    }
}

struct IncomingHeaders<'a>(&'a HeaderMap);

// Match the incumbent W3C parser's wire shape before handing context to the
// SDK. The SDK accepts undersized hex fields and a trailing separator on v00.
fn valid_trace_parent_wire(value: &str) -> bool {
    let value = value.strip_prefix([' ', '\t']).unwrap_or(value);
    let mut parts = value.splitn(5, '-');
    let (Some(version), Some(trace), Some(parent), Some(flags)) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return false;
    };
    let extension = parts.next();
    let flags = if extension.is_none() {
        flags.strip_suffix([' ', '\t']).unwrap_or(flags)
    } else {
        flags
    };
    let hex = |field: &str, width| {
        field.len() == width
            && field
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    };
    hex(version, 2)
        && version != "ff"
        && hex(trace, 32)
        && hex(parent, 16)
        && hex(flags, 2)
        && (version != "00" || extension.is_none())
}

impl Extractor for IncomingHeaders<'_> {
    fn get(&self, key: &str) -> Option<&str> {
        let values = self.0.get_all(key);
        let mut values = values.iter();
        let first = values.next()?.to_str().ok()?;
        (values.next().is_none() && (key != "traceparent" || valid_trace_parent_wire(first)))
            .then_some(first)
    }

    fn keys(&self) -> Vec<&str> {
        self.0.keys().map(|key| key.as_str()).collect()
    }
}

/// The service [`Spans`] makes: the request's span, named by its method until [`route`] names it
/// by its route, with the answer's status, and an error for a 5xx.
#[derive(Clone, Debug)]
pub struct Spanned<S> {
    inner: S,
    accept_remote_parent: bool,
}

impl<S, B, R> tower_service::Service<Request<B>> for Spanned<S>
where
    S: tower_service::Service<Request<B>, Response = Response<R>>,
    S::Future: Send + 'static,
{
    type Response = Response<R>;
    type Error = S::Error;
    type Future =
        std::pin::Pin<Box<dyn std::future::Future<Output = Result<Response<R>, S::Error>> + Send>>;

    fn poll_ready(
        &mut self,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Result<(), S::Error>> {
        self.inner.poll_ready(cx)
    }

    fn call(&mut self, req: Request<B>) -> Self::Future {
        let method = req.method().as_str().to_owned();
        let span = tracing::info_span!(
            "request",
            otel.name = method.as_str(),
            otel.kind = "server",
            otel.status_code = Empty,
            http.request.method = method.as_str(),
            http.route = Empty,
            http.response.status_code = Empty,
        );
        if self.accept_remote_parent {
            let parent = TraceContextPropagator::new().extract_with_context(
                &opentelemetry::Context::new(),
                &IncomingHeaders(req.headers()),
            );
            if parent.span().span_context().is_valid() {
                let _ = span.set_parent(parent);
            }
        }
        let answer = self.inner.call(req).instrument(span.clone());
        Box::pin(async move {
            let res = answer.await?;
            let status = res.status();
            span.record("http.response.status_code", status.as_u16());
            if status.is_server_error() {
                span.record("otel.status_code", "ERROR");
            }
            Ok(res)
        })
    }
}

/// Names the request's span ([`Spans`]) by its method and the route it matched, as the TypeScript
/// hosts' HTTP instrumentation names one: `GET /items/{id}`. Call it inside the span. A request that
/// matched no route keeps its method alone, so a scanner's paths make no names.
pub fn route(method: &http::Method, route: &str) {
    let span = tracing::Span::current();
    span.record("http.route", route);
    // The span started when [`Spanned`] entered it, and a started span takes a new name only this
    // way: a late `otel.name` record changes nothing.
    span.context()
        .span()
        .update_name(format!("{method} {route}"));
}

/// The current span's `traceparent` (and `tracestate`), for a call to the API made in it: none
/// when nothing is exported or the span is not sampled.
pub fn inject() -> Vec<(&'static str, String)> {
    struct Headers(Vec<(&'static str, String)>);
    impl Injector for Headers {
        fn set(&mut self, key: &str, value: String) {
            let key = match key {
                "traceparent" => "traceparent",
                "tracestate" => "tracestate",
                _ => return,
            };
            self.0.push((key, value));
        }
    }
    let context = tracing::Span::current().context();
    let mut headers = Headers(Vec::new());
    global::get_text_map_propagator(|propagator| propagator.inject_context(&context, &mut headers));
    headers.0
}

/// A counter in the TypeScript hosts' scope, made once; it counts nothing until [`init`] sets the
/// meter provider.
pub fn counter(cell: &'static OnceLock<Counter<u64>>, name: &'static str) -> &'static Counter<u64> {
    cell.get_or_init(|| global::meter(SCOPE).u64_counter(name).build())
}

/// A value that is read at each export, for each set of labels, in the TypeScript hosts' scope. Call it
/// once, after [`init`].
pub fn gauge<I: IntoIterator<Item = (f64, Vec<KeyValue>)>>(
    name: &'static str,
    read: impl Fn() -> I + Send + Sync + 'static,
) {
    let meter = global::meter(SCOPE);
    // The provider keeps the callback; what is returned only names it.
    let _ = meter
        .f64_observable_gauge(name)
        .with_callback(move |observer| {
            for (value, labels) in read() {
                observer.observe(value, &labels);
            }
        })
        .build();
}

/// One more in the counter `name` of the TypeScript hosts' scope, for who learns its name only as it counts.
pub fn count(name: &'static str, labels: &[(&'static str, &str)]) {
    static COUNTERS: Mutex<BTreeMap<&str, Counter<u64>>> = Mutex::new(BTreeMap::new());
    let make = || global::meter(SCOPE).u64_counter(name).build();
    kept(&COUNTERS, name, make).add(1, &bounded(labels));
}

/// How long something took, in the histogram `name` of the TypeScript hosts' scope, as [`count`] counts.
pub fn took(name: &'static str, took: Duration, labels: &[(&'static str, &str)]) {
    static HISTOGRAMS: Mutex<BTreeMap<&str, Histogram<f64>>> = Mutex::new(BTreeMap::new());
    let make = || {
        let meter = global::meter(SCOPE);
        meter.f64_histogram(name).with_unit("ms").build()
    };
    let histogram = kept(&HISTOGRAMS, name, make);
    histogram.record(took.as_secs_f64() * 1_000.0, &bounded(labels));
}

fn kept<T: Clone>(
    made: &Mutex<BTreeMap<&'static str, T>>,
    name: &'static str,
    make: impl FnOnce() -> T,
) -> T {
    let mut made = made.lock().unwrap_or_else(PoisonError::into_inner);
    made.entry(name).or_insert_with(make).clone()
}

fn bounded(labels: &[(&'static str, &str)]) -> Vec<KeyValue> {
    let labels = labels.iter();
    let labels = labels.map(|(name, value)| KeyValue::new(*name, label(value)));
    labels.collect()
}

/// `boundedMetricLabel`.
fn label(value: &str) -> String {
    let mut label = String::new();
    let mut is_gap = false;
    for letter in value.trim().chars() {
        let is_plain = letter.is_ascii_alphanumeric() || "_.-".contains(letter);
        if is_plain || !is_gap {
            label.push(if is_plain { letter } else { '_' });
        }
        is_gap = !is_plain;
    }
    label.truncate(80);
    if label.is_empty() {
        return "none".into();
    }
    label
}

/// How long something took, in the TypeScript hosts' scope, under the name and the labels they record it by.
pub fn duration(
    cell: &'static OnceLock<Histogram<f64>>,
    name: &'static str,
    took: std::time::Duration,
    labels: &[(&'static str, &'static str)],
) {
    let histogram = cell.get_or_init(|| {
        let meter = global::meter(SCOPE);
        let histogram = meter.f64_histogram(name);
        histogram.with_unit("ms").build()
    });
    let labels: Vec<_> = labels
        .iter()
        .map(|(name, value)| KeyValue::new(*name, *value))
        .collect();
    histogram.record(took.as_secs_f64() * 1_000.0, &labels);
}

#[cfg(test)]
mod tests {
    use super::*;
    use tower::ServiceExt as _;
    use tower_layer::Layer as _;

    #[test]
    fn a_label_is_bounded_as_the_typescript_hosts_bound_it() {
        assert_eq!(label(" a b//c:d-e_f.1 "), "a_b_c_d-e_f.1");
        assert_eq!(label("Pok\u{e9}mon"), "Pok_mon");
        assert_eq!(label(" "), "none");
        assert_eq!(label(&"a".repeat(81)), "a".repeat(80));
    }

    fn config(vars: &[(&str, &str)]) -> Option<Config> {
        let vars: HashMap<String, String> = vars
            .iter()
            .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
            .collect();
        Config::from(|name| vars.get(name).cloned(), "marketplace-web", "0.1.0")
    }

    #[test]
    fn it_is_off_without_a_collector_or_when_switched_off() {
        assert_eq!(config(&[]), None);
        assert_eq!(config(&[("OTEL_EXPORTER_OTLP_ENDPOINT", "  ")]), None);
        assert_eq!(
            config(&[
                ("OTEL_EXPORTER_OTLP_ENDPOINT", "http://c:4318"),
                ("OBSERVABILITY_ENABLED", "false")
            ]),
            None
        );
    }

    #[test]
    fn it_reads_what_the_typescript_hosts_read() {
        let on = config(&[
            ("OTEL_EXPORTER_OTLP_ENDPOINT", "http://collector:4318/"),
            ("OTEL_EXPORTER_OTLP_HEADERS", "x-token=a%3Db, =skipped,bad"),
            (
                "OTEL_RESOURCE_ATTRIBUTES",
                "cloud.provider=digitalocean,chase_sets.environment_slug=staging",
            ),
            ("DEPLOYMENT_ENVIRONMENT", "staging"),
            ("NODE_ENV", "production"),
        ])
        .unwrap();
        assert_eq!(on.endpoint, "http://collector:4318");
        assert_eq!(on.service_name, "marketplace-web");
        assert_eq!(on.service_version.as_deref(), Some("0.1.0"));
        assert_eq!(on.environment, "staging");
        assert_eq!(
            on.headers,
            HashMap::from([("x-token".to_owned(), "a=b".to_owned())])
        );
        assert_eq!(
            on.resource[1],
            (
                "chase_sets.environment_slug".to_owned(),
                "staging".to_owned()
            )
        );
        assert_eq!(
            on.sampler,
            Sampling::ParentBasedRatio(0.1),
            "production samples a tenth"
        );

        let local = config(&[
            ("OTEL_EXPORTER_OTLP_ENDPOINT", "http://c:4318"),
            ("OTEL_SERVICE_NAME", "pilot"),
        ])
        .unwrap();
        assert_eq!(
            (local.service_name.as_str(), local.environment.as_str()),
            ("pilot", "local")
        );
        assert_eq!(local.sampler, Sampling::ParentBasedRatio(1.0));
        let ratio = config(&[
            ("OTEL_EXPORTER_OTLP_ENDPOINT", "http://c:4318"),
            ("OTEL_TRACES_SAMPLER", "traceidratio"),
            ("OTEL_TRACES_SAMPLER_ARG", "0.25"),
        ]);
        assert_eq!(ratio.unwrap().sampler, Sampling::Ratio(0.25));
    }

    #[tokio::test]
    async fn only_the_opt_in_server_span_joins_an_unambiguous_w3c_parent() {
        const TRACE_ID: &str = "4bf92f3577b34da6a3ce929d0e0e4736";
        const PARENT: &str = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
        let provider = SdkTracerProvider::builder().build();
        let tracer = provider.tracer("parent-propagation-test");
        let subscriber =
            tracing_subscriber::registry().with(tracing_opentelemetry::layer().with_tracer(tracer));
        let _subscriber = tracing::subscriber::set_default(subscriber);

        for (opt_in, headers, joins) in [
            (true, &[PARENT][..], true),
            (
                true,
                &["01-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01-extra"][..],
                true,
            ),
            (false, &[PARENT][..], false),
            (true, &[PARENT, PARENT][..], false),
            (true, &["malformed"][..], false),
            (
                true,
                &["0-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"][..],
                false,
            ),
            (
                true,
                &["00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-1"][..],
                false,
            ),
            (
                true,
                &["00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01-"][..],
                false,
            ),
            (
                true,
                &["00-4BF92F3577B34DA6A3CE929D0E0E4736-00f067aa0ba902b7-01"][..],
                false,
            ),
            (true, &[][..], false),
        ] {
            let inner = tower::service_fn(|_: Request<()>| async {
                let context = tracing::Span::current().context();
                let span = context.span();
                assert!(span.span_context().is_valid());
                let trace_id = span.span_context().trace_id().to_string();
                Ok::<_, std::convert::Infallible>(
                    Response::builder()
                        .header("x-test-trace-id", trace_id)
                        .body(())
                        .unwrap(),
                )
            });
            let layer = if opt_in {
                SpansWithRemoteParent.layer(inner)
            } else {
                Spans.layer(inner)
            };
            let mut request = Request::builder().uri("/api/marketplace/items/suggest");
            for header in headers {
                request = request.header("traceparent", *header);
            }
            let response = layer.oneshot(request.body(()).unwrap()).await.unwrap();
            assert_eq!(response.headers()["x-test-trace-id"] == TRACE_ID, joins);
        }
    }

    #[test]
    fn one_module_can_be_let_through_alone() {
        #[derive(Clone, Default)]
        struct Heard(std::sync::Arc<std::sync::Mutex<Vec<String>>>);
        impl<S: tracing::Subscriber> Layer<S> for Heard {
            fn on_event(
                &self,
                event: &tracing::Event<'_>,
                _: tracing_subscriber::layer::Context<'_, S>,
            ) {
                let target = event.metadata().target().to_owned();
                self.0.lock().unwrap().push(target);
            }
        }
        for (module, expected) in [
            (Some("host::telemetry"), &["host::telemetry"][..]),
            (None, &["host::telemetry", "catalog_api::wakes"][..]),
        ] {
            let heard = Heard::default();
            let subscriber = tracing_subscriber::registry()
                .with(filter_fn(move |meta| is_of(module, meta)))
                .with(heard.clone());
            tracing::subscriber::with_default(subscriber, || {
                tracing::info!(target: "host::telemetry", "ended");
                tracing::warn!(target: "catalog_api::wakes", "an error's text");
            });
            assert_eq!(*heard.0.lock().unwrap(), expected);
        }
    }

    /// The exporters, started inside the runtime as `main` starts them, send each signal to its
    /// address under the collector's, and stopping them (as `main` does on its way out) does not
    /// panic the runtime. The collector takes no logs here, and the metrics say that they were lost.
    #[tokio::test(flavor = "multi_thread")]
    async fn it_sends_traces_logs_and_metrics_to_the_collector() {
        use std::io::{Read, Write};
        // A collector that keeps what it is sent and takes all but the logs.
        let collector = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = collector.local_addr().unwrap();
        let posts = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let seen = posts.clone();
        std::thread::spawn(move || {
            for stream in collector.incoming() {
                let Ok(mut stream) = stream else { return };
                let seen = seen.clone();
                std::thread::spawn(move || {
                    let mut request = Vec::new();
                    let mut buffer = [0u8; 8192];
                    loop {
                        let Ok(read) = stream.read(&mut buffer) else {
                            return;
                        };
                        if read == 0 {
                            return;
                        }
                        request.extend_from_slice(&buffer[..read]);
                        let Some(end) = request.windows(4).position(|w| w == b"\r\n\r\n") else {
                            continue;
                        };
                        let head = String::from_utf8_lossy(&request[..end]).into_owned();
                        let length = head
                            .lines()
                            .find_map(|line| {
                                line.to_ascii_lowercase()
                                    .strip_prefix("content-length:")
                                    .map(|v| v.trim().to_owned())
                            })
                            .and_then(|v| v.parse::<usize>().ok())
                            .unwrap_or(0);
                        if request.len() < end + 4 + length {
                            continue;
                        }
                        let status = if head.starts_with("POST /v1/logs ") {
                            "503 Service Unavailable"
                        } else {
                            "200 OK"
                        };
                        let whole = request.drain(..end + 4 + length).collect::<Vec<_>>();
                        let whole = String::from_utf8_lossy(&whole).into_owned();
                        seen.lock().unwrap().push(whole);
                        let answer = format!("HTTP/1.1 {status}\r\ncontent-length: 0\r\n\r\n");
                        if stream.write_all(answer.as_bytes()).is_err() {
                            return;
                        }
                    }
                });
            }
        });

        let endpoint = format!("http://{address}");
        let config = Config::from(
            |name| (name == "OTEL_EXPORTER_OTLP_ENDPOINT").then(|| endpoint.clone()),
            "marketplace-web",
            "0.1.0",
        )
        .unwrap();
        let telemetry = start(&config, None).expect("the exporters start");
        tracing::info_span!("request", otel.name = "GET /search")
            .in_scope(|| tracing::info!("served"));
        static EVENTS: OnceLock<Counter<u64>> = OnceLock::new();
        counter(&EVENTS, "chase_sets_test_events_total")
            .add(1, &[KeyValue::new("context", "test")]);
        drop(telemetry);

        let posts = posts.lock().unwrap().clone();
        for signal in ["traces", "logs", "metrics"] {
            assert!(
                posts
                    .iter()
                    .any(|post| post.starts_with(&format!("POST /v1/{signal} "))),
                "{signal}: {posts:?}"
            );
        }
        let lost = "chase_sets_observability_log_export_dropped_total";
        assert!(
            posts
                .iter()
                .any(|post| post.contains(lost) && post.contains("rejected")),
            "{posts:?}"
        );
    }
}
