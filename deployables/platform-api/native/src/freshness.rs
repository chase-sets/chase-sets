//! The metrics of the wait a read makes for its caller's own write, by the names and labels
//! `recordProjectionFreshnessAudit` gives them. Alerts name a route and a projection of theirs.
//!
//! What a caller can choose makes no label of its own: a context nobody has is `other`, and a number is
//! at most [`MOST`].

use crate::CONTEXTS;
use chase_sets_api_mounts::{Audit, Mount, Pending, READ_AFTER_WRITE, Rule};
use corten::http::HeaderMap;
use opentelemetry::{
    KeyValue, global,
    metrics::{Counter, Histogram, Meter},
};
use std::{collections::BTreeSet, sync::LazyLock, time::Duration};

const TARGET: &str = "chase-sets-read-target-context";
/// The two counts multiply, and a meter keeps only so many label sets.
const MOST: usize = 3;

/// The mounts below another one, or with more than two segments. Every other path begins with its mount:
/// `/api/marketplace`.
const DEEP: &[&str] = &[
    "/api/public/catalog/operator-session",
    "/api/public/commercial-terms",
    "/api/public/identity",
    "/api/public-presence/admin",
    "/api/fulfillment/provider",
    "/api/notifications/provider",
    "/api/payments/provider",
    "/api/settlement/provider",
];

/// Every context there is an event of.
static SOURCES: LazyLock<BTreeSet<&'static str>> = LazyLock::new(|| {
    let projections = CONTEXTS.iter().flat_map(|one| one.mount.projections);
    let subscriptions = projections.flat_map(|one| one.subscriptions);
    subscriptions.map(|one| one.source).collect()
});

#[derive(Clone)]
pub struct Freshness {
    evaluations: Counter<u64>,
    duration: Histogram<f64>,
    pending: Counter<u64>,
    lag: Histogram<f64>,
}

impl Freshness {
    pub fn for_service() -> Self {
        Self::for_meter(&global::meter("@chase-sets/observability"))
    }

    fn for_meter(meter: &Meter) -> Self {
        Self {
            evaluations: meter
                .u64_counter("chase_sets_projection_freshness_evaluations_total")
                .build(),
            duration: meter
                .f64_histogram("chase_sets_projection_freshness_wait_duration_ms")
                .with_unit("ms")
                .build(),
            pending: meter
                .u64_counter("chase_sets_projection_freshness_pending_total")
                .build(),
            lag: meter
                .f64_histogram("chase_sets_projection_freshness_pending_lag")
                .with_unit("{global_position}")
                .build(),
        }
    }

    pub fn record(
        &self,
        mount: &Mount,
        rule: &Rule,
        headers: &HeaderMap,
        audit: &Audit,
        elapsed: Duration,
    ) {
        let labels = Labels::of(rule, audit);
        for labels in labels.evaluations(mount, headers, audit) {
            self.evaluations.add(1, &labels);
            let ms = elapsed.as_secs_f64() * 1_000.0;
            self.duration.record(ms.round(), &labels);
        }
        for one in &audit.pending {
            let labels = labels.pending(one);
            self.pending.add(1, &labels);
            self.lag.record(one.lag, &labels);
        }
    }
}

/// What every label set of one wait begins with.
struct Labels {
    at: &'static str,
    common: [KeyValue; 6],
}

impl Labels {
    fn of(rule: &Rule, audit: &Audit) -> Self {
        let at = mount_path(rule.path);
        let (mode, route) = if audit.on.is_empty() {
            // The TypeScript API has no route to name either.
            ("target-context", "unmatched".into())
        } else {
            ("exact-dependency", route_path(rule.path, at))
        };
        let common = [
            KeyValue::new("type", "read-after-write.freshness"),
            KeyValue::new("outcome", audit.outcome),
            KeyValue::new("method", rule.method.to_string()),
            KeyValue::new("mount_path", at),
            KeyValue::new("route_path", route),
            KeyValue::new("wait_mode", mode),
        ];
        Self { at, common }
    }

    fn with(&self, more: &[KeyValue]) -> Vec<KeyValue> {
        [&self.common, more].concat()
    }

    /// One for each projection it waited for and each context the receipt names.
    fn evaluations(&self, mount: &Mount, headers: &HeaderMap, audit: &Audit) -> Vec<Vec<KeyValue>> {
        let all = [(mount.name, "none")];
        let targets = if audit.on.is_empty() {
            &all
        } else {
            &audit.on[..]
        };
        let mut sources: BTreeSet<_> = audit.sources.iter().map(|one| source(one)).collect();
        if sources.is_empty() {
            sources.insert("none");
        }
        let has_receipt = headers.contains_key(READ_AFTER_WRITE);
        let receipt = if has_receipt { "present" } else { "missing" };
        let one = |(context, projection), source| {
            self.with(&[
                KeyValue::new("target_context", context),
                KeyValue::new("projection", projection),
                KeyValue::new("source_context", source),
                KeyValue::new("receipt", receipt),
                KeyValue::new("target_context_header", target(headers, self.at)),
                KeyValue::new("receipt_source_count", number(audit.sources.len())),
                KeyValue::new("receipt_event_count", number(audit.events)),
            ])
        };
        let of = |target: &(&'static str, &'static str)| {
            let target = *target;
            sources.iter().map(move |source| (target, *source))
        };
        let pairs = targets.iter().flat_map(of);
        pairs.map(|(target, source)| one(target, source)).collect()
    }

    fn pending(&self, one: &Pending) -> Vec<KeyValue> {
        self.with(&[
            KeyValue::new("target_context", one.context),
            KeyValue::new("projection", one.projection),
            KeyValue::new("source_context", one.source),
            KeyValue::new("state", one.state),
            // Only the process that applies events knows an error's words.
            KeyValue::new("last_error", "none"),
        ])
    }
}

fn number(count: usize) -> i64 {
    count.min(MOST) as i64
}

fn source(name: &str) -> &'static str {
    SOURCES.get(name).copied().unwrap_or("other")
}

/// Whether the caller says which context it reads, and whether that one is mounted here.
fn target(headers: &HeaderMap, at: &str) -> &'static str {
    let Some(named) = headers.get(TARGET).filter(|value| !value.is_empty()) else {
        return "missing";
    };
    let is_here = |mount: &Mount| {
        named == mount.name && mount.rules.iter().any(|rule| mount_path(rule.path) == at)
    };
    if CONTEXTS.iter().any(|one| is_here(one.mount)) {
        "present_valid"
    } else {
        "present_invalid"
    }
}

fn mount_path(path: &'static str) -> &'static str {
    let is_below = |at: &&&str| path.strip_prefix(**at).is_some_and(is_whole);
    if let Some(at) = DEEP.iter().find(is_below) {
        return at;
    }
    let mut slashes = path.match_indices('/').skip(2);
    slashes.next().map_or(path, |(at, _)| &path[..at])
}

fn is_whole(rest: &str) -> bool {
    rest.is_empty() || rest.starts_with('/')
}

/// `/account/checkout-sessions/:sessionId`, as `readFreshnessRoutes` names it.
fn route_path(path: &str, at: &str) -> String {
    match path[at.len()..].replace('{', ":").replace('}', "") {
        rest if rest.is_empty() => "/".into(),
        rest => rest,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chase_sets_api_mounts::Waits;
    use corten::http::{HeaderValue, Method};
    use serde_json::Value;
    use std::collections::BTreeMap;

    const ALERTS: &str = include_str!(
        "../../../../infrastructure/observability/stack/grafana/provisioning/alerting/platform-api-alerts.yml"
    );

    /// Every context's `context.json`, which says where it is mounted and which routes name what they wait for.
    fn manifests() -> Vec<Value> {
        let contexts = concat!(env!("CARGO_MANIFEST_DIR"), "/../../../bounded-contexts");
        let found = std::fs::read_dir(contexts).unwrap();
        let read = |one: std::io::Result<std::fs::DirEntry>| {
            let text = std::fs::read_to_string(one.unwrap().path().join("context.json")).ok()?;
            Some(serde_json::from_str(&text).unwrap())
        };
        found.filter_map(read).collect()
    }

    /// Each mount with the routes it names.
    fn mounts(of: &Value, found: &mut BTreeMap<String, Vec<String>>) {
        if let Some(at) = of["mountPath"].as_str() {
            let routes = of["readFreshnessRoutes"].as_array();
            let routes = routes.into_iter().flatten();
            let routes = routes.map(|route| route["routePath"].as_str().unwrap().to_owned());
            found.entry(at.to_owned()).or_default().extend(routes);
        }
        match of {
            Value::Object(members) => members.values().for_each(|one| mounts(one, found)),
            Value::Array(items) => items.iter().for_each(|one| mounts(one, found)),
            _ => {}
        }
    }

    fn rules() -> impl Iterator<Item = (&'static Mount, &'static Rule)> {
        let mounts = CONTEXTS.iter().map(|one| one.mount);
        let rules = mounts.flat_map(|mount| mount.rules.iter().map(move |rule| (mount, rule)));
        rules.filter(|(_, rule)| rule.method == Method::GET && rule.waits != Waits::None)
    }

    #[test]
    fn a_wait_is_labelled_with_the_mount_and_the_route_the_contexts_name() {
        let mut named = BTreeMap::new();
        for manifest in manifests() {
            mounts(&manifest, &mut named);
        }
        let shape = |path: &str| {
            let parts = path.split('/');
            let parts = parts.map(|part| if part.starts_with(':') { ":" } else { part });
            parts.collect::<Vec<_>>().join("/")
        };
        let mut checked = 0;
        for (_, rule) in rules() {
            let is_below = |at: &&String| rule.path.strip_prefix(&***at).is_some_and(is_whole);
            let at = named.keys().filter(is_below).max_by_key(|at| at.len());
            let at = at.unwrap_or_else(|| panic!("{} is mounted nowhere", rule.path));
            assert_eq!(mount_path(rule.path), at, "{}", rule.path);
            let route = route_path(rule.path, at);
            for one in named[at].iter().filter(|one| shape(one) == shape(&route)) {
                assert_eq!(&route, one);
                checked += 1;
            }
        }
        assert!(checked > 0);
    }

    #[test]
    fn every_route_an_alert_names_is_labelled_that_way() {
        let label = |text: &str, name: &str| {
            let (_, rest) = text.split_once(&format!("{name}=\""))?;
            Some(rest.split_once('"')?.0.to_owned())
        };
        let alerts = ALERTS.split("chase_sets_projection_freshness_").skip(1);
        let mut checked = 0;
        for alert in alerts.filter(|one| one.contains("route_path=\"")) {
            let (labels, _) = alert.split_once('}').unwrap();
            let route = label(labels, "route_path").unwrap();
            let context = label(labels, "target_context").unwrap();
            let is_it = |(mount, rule): &(&Mount, &Rule)| {
                mount.name == context && route_path(rule.path, mount_path(rule.path)) == route
            };
            let (mount, rule) = rules().find(is_it).unwrap_or_else(|| panic!("{route}"));
            if let Some(projection) = label(labels, "projection") {
                let waits = match rule.waits {
                    Waits::On(names) | Waits::Through { on: names, .. } => names,
                    Waits::None | Waits::All => &[],
                };
                assert!(waits.contains(&&*projection), "{route} {projection}");
                let source = label(labels, "source_context").unwrap();
                let mut projections = mount.projections.iter();
                let of = projections.find(|one| one.name == projection).unwrap();
                assert!(of.subscriptions.iter().any(|one| one.source == source));
            }
            checked += 1;
        }
        assert!(checked > 0);
    }

    fn told(labels: &[KeyValue]) -> BTreeMap<String, String> {
        let one = |label: &KeyValue| (label.key.to_string(), label.value.to_string());
        labels.iter().map(one).collect()
    }

    fn expected(labels: &[(&str, &str)]) -> BTreeMap<String, String> {
        let one = |(name, value): &(&str, &str)| (name.to_string(), value.to_string());
        labels.iter().map(one).collect()
    }

    const SESSION: &str = "/api/marketplace/account/checkout-sessions/{sessionId}";

    #[test]
    fn a_wait_has_the_labels_of_the_typescript_api() {
        let (mount, rule) = rules().find(|(_, rule)| rule.path == SESSION).unwrap();
        let mut headers = HeaderMap::new();
        headers.insert(READ_AFTER_WRITE, HeaderValue::from_static("a receipt"));
        headers.insert(TARGET, HeaderValue::from_static("checkout"));
        let mut audit = Audit {
            outcome: "timeout",
            on: vec![("checkout", "checkout.session-projection")],
            sources: vec!["checkout".into(), "made up".into(), "as well".into()],
            events: 1_000,
            pending: vec![Pending {
                context: "checkout",
                projection: "checkout.session-projection",
                source: "checkout",
                state: "behind",
                lag: 3.0,
            }],
        };
        let labels = Labels::of(rule, &audit);
        let evaluations = labels.evaluations(mount, &headers, &audit);
        // The two that nobody has are one.
        assert_eq!(evaluations.len(), 2);
        assert_eq!(
            told(&evaluations[0]),
            expected(&[
                ("type", "read-after-write.freshness"),
                ("outcome", "timeout"),
                ("method", "GET"),
                ("mount_path", "/api/marketplace"),
                ("route_path", "/account/checkout-sessions/:sessionId"),
                ("target_context", "checkout"),
                ("projection", "checkout.session-projection"),
                ("source_context", "checkout"),
                ("wait_mode", "exact-dependency"),
                ("receipt", "present"),
                ("target_context_header", "present_valid"),
                ("receipt_source_count", "3"),
                ("receipt_event_count", "3"),
            ])
        );
        assert_eq!(told(&evaluations[1])["source_context"], "other");
        assert_eq!(
            told(&labels.pending(&audit.pending[0])),
            expected(&[
                ("type", "read-after-write.freshness"),
                ("outcome", "timeout"),
                ("method", "GET"),
                ("mount_path", "/api/marketplace"),
                ("route_path", "/account/checkout-sessions/:sessionId"),
                ("target_context", "checkout"),
                ("projection", "checkout.session-projection"),
                ("source_context", "checkout"),
                ("wait_mode", "exact-dependency"),
                ("state", "behind"),
                ("last_error", "none"),
            ])
        );

        audit = Audit {
            outcome: "missing-receipt",
            sources: Vec::new(),
            events: 0,
            pending: Vec::new(),
            ..audit
        };
        for (named, is) in [("identity", "present_invalid"), ("", "missing")] {
            headers.insert(TARGET, HeaderValue::from_static(named));
            headers.remove(READ_AFTER_WRITE);
            let labels = Labels::of(rule, &audit).evaluations(mount, &headers, &audit);
            assert_eq!(labels.len(), 1);
            let labels = told(&labels[0]);
            assert_eq!(labels["source_context"], "none");
            assert_eq!(labels["receipt"], "missing");
            assert_eq!(labels["target_context_header"], is);
        }

        // One that waits for all of its context names no route.
        audit.on.clear();
        let labels = Labels::of(rule, &audit).evaluations(mount, &headers, &audit);
        let labels = told(&labels[0]);
        assert_eq!(labels["route_path"], "unmatched");
        assert_eq!(labels["wait_mode"], "target-context");
        assert_eq!(labels["target_context"], "checkout");
        assert_eq!(labels["projection"], "none");
    }
}
