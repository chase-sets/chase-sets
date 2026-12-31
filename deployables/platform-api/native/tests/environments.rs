//! What the chart gives this host in staging, in previews and in production: every name in it is one the host
//! knows. A change that a context gains is answered in a preview at once, and in staging only once somebody
//! decided so.

use chase_sets_api_mounts::{Asked, Rule};
use chase_sets_platform_api::{CONTEXTS, config::Config};
use corten::http::{HeaderMap, HeaderName, HeaderValue, Method};

const STAGING: &str = include_str!("../../../../infrastructure/helm/platform/values.staging.yaml");
const PREVIEW: &str = include_str!("../../../../infrastructure/helm/platform/values.preview.yaml");
const PRODUCTION: &str =
    include_str!("../../../../infrastructure/helm/platform/values.production.yaml");

/// The changes staging makes natively. Another one goes here, or stays with the TypeScript API there: by its own
/// name or by its context's in `nativeApiStagingExcept` of `scripts/render-platform-helm-values.mjs`.
const CHANGES: &[&str] = &[
    "POST /api/channels/connections",
    "POST /api/channels/connections/{connectionId}/attention/resolve",
    "POST /api/channels/connections/{connectionId}/automatic-sales",
    "POST /api/channels/connections/{connectionId}/drift/{channelListingId}/accept",
    "POST /api/channels/connections/{connectionId}/drift/{channelListingId}/repush",
    "POST /api/channels/connections/{connectionId}/listing-differences",
    "POST /api/channels/connections/{connectionId}/orders-to-check",
    "POST /api/channels/connections/{id}/pause",
    "POST /api/channels/connections/{id}/resume",
    "POST /api/channels/order-history",
    "POST /api/channels/publication/{connectionId}/mappings/{dimension}/{sourceKey}/decision",
    "POST /api/collections/account/list-additions",
    "POST /api/collections/account/list-operations",
    "POST /api/collections/account/list-operations/anonymous",
    "POST /api/collections/account/list-operations/{id}/apply",
    "POST /api/collections/account/list-operations/{id}/begin-send",
    "POST /api/collections/account/list-operations/{id}/confirm",
    "POST /api/collections/account/saved-list-intents/{id}/claim",
    "POST /api/collections/guest/saved-list-intents",
    "POST /api/notifications/center/read-all",
    "POST /api/notifications/center/{deliveryId}/read",
    "POST /api/notifications/preferences/{key}",
    "PUT /api/channels/publication/{connectionId}/settings",
    "PUT /api/channels/publication/{connectionId}/shipped-message",
    "PUT /api/channels/sale-earnings/stamp-cost",
];

/// The reads production answers natively, by context. A context's next read reaches production with the
/// release that has it, so it goes here, or into `nativeApiProductionExcept` of
/// `scripts/render-platform-helm-values.mjs` until it was in staging for a while.
const PRODUCTION_READS: &[(&str, &[&str])] = &[
    (
        "collections",
        &[
            "/api/collections/account/list-operations",
            "/api/collections/account/list-operations/{id}",
            "/api/collections/account/lists/recent",
            "/api/collections/account/saved-list-intents/{id}",
            "/api/collections/saved-lists",
            "/api/collections/saved-lists/{listId}",
            "/api/collections/saved-lists/{listId}/valuation",
        ],
    ),
    (
        "notifications",
        &[
            "/api/notifications/center",
            "/api/notifications/center/unread-count",
            "/api/notifications/preferences",
        ],
    ),
    (
        "settlement",
        &[
            "/api/settlement/account-status",
            "/api/settlement/accounts/{accountId}/payout-review-hold",
            "/api/settlement/clearance-policy",
            "/api/settlement/clearance-policy/{id}",
            "/api/settlement/payout-bounds-policy",
            "/api/settlement/payout-bounds-policy/{id}",
            "/api/settlement/payout-readiness",
            "/api/settlement/payout-setup/progress",
            "/api/settlement/payouts",
            "/api/settlement/payouts/provider-idempotency",
            "/api/settlement/payouts/quick-amounts",
            "/api/settlement/payouts/reconciliation",
            "/api/settlement/payouts/reconciliation/jobs/{jobId}",
            "/api/settlement/payouts/reconciliation/runs",
            "/api/settlement/payouts/{id}",
            "/api/settlement/payouts/{id}/timeline",
            "/api/settlement/wallet",
            "/api/settlement/wallet-adjustments",
            "/api/settlement/wallet-adjustments/accounts/{accountId}/adjustments",
            "/api/settlement/wallet-adjustments/accounts/{accountId}/ledger",
            "/api/settlement/wallet-adjustments/accounts/{accountId}/summary",
            "/api/settlement/wallet-adjustments/reconciliation",
            "/api/settlement/wallet-adjustments/{adjustmentId}",
            "/api/settlement/wallet/adjustments/{reference}",
            "/api/settlement/wallet/entries",
            "/api/settlement/wallet/prepaid-funding-candidates",
            "/api/settlement/wallet/prepaid-funding-candidates/{fundingId}",
            "/api/settlement/wallet/prepaid/accounts/{accountId}",
            "/api/settlement/wallet/prepaid/attention",
        ],
    ),
];

/// A setting as the chart writes it, or nothing.
fn setting(values: &str, name: &str) -> Option<String> {
    let mut said = values.lines().filter_map(|line| {
        let value = line.trim().strip_prefix(name)?.strip_prefix(": ")?;
        Some(value.trim_matches('"').to_owned())
    });
    let value = said.next();
    assert_eq!(said.next(), None, "{name} is set twice");
    value
}

/// The rules that a host with these values answers, by context.
fn owned(values: &str) -> Vec<(&'static str, Vec<&'static Rule>)> {
    let var = |name: &str| match name {
        "PLATFORM_API_NATIVE_CONTEXTS" | "PLATFORM_API_NATIVE_EXCEPT" => setting(values, name),
        "PLATFORM_API_UPSTREAM" => Some("http://localhost:8081".into()),
        "HOSTS" => Some("localhost".into()),
        "DATABASE_URL" => Some("postgresql://nobody@localhost:1/none".into()),
        _ => None,
    };
    let named = setting(values, "PLATFORM_API_NATIVE_CONTEXTS").unwrap();
    let settings = |name: &str| {
        let mut known = CONTEXTS.iter().flat_map(|context| context.settings);
        let is_one = known.any(|setting| setting.name == name);
        is_one.then(|| "something".to_owned())
    };
    let config = Config::from(|name| var(name).or_else(|| settings(name)), CONTEXTS).unwrap();
    let contexts = config.ownership.contexts();
    assert_eq!(contexts.len(), named.split(',').count());
    let rules = contexts.iter().map(|context| {
        let mount = context.mount;
        let needed = mount.relayed.iter().filter_map(|one| match one.asked {
            Some(Asked::NoHeader(name)) => Some((
                HeaderName::from_static(name),
                HeaderValue::from_static("some"),
            )),
            _ => None,
        });
        let headers: HeaderMap = needed.collect();
        let is_owned = |rule: &&Rule| {
            let ownership = &config.ownership;
            ownership
                .route(&rule.method, rule.path, None, &headers)
                .is_some()
        };
        (mount.name, mount.rules.iter().filter(is_owned).collect())
    });
    rules.collect()
}

/// The routes that change something and that a host with these values answers.
fn changes(values: &str) -> Vec<String> {
    let rules = owned(values).into_iter().flat_map(|(_, rules)| rules);
    let changing = rules.filter(|rule| rule.method != Method::GET);
    let mut changes: Vec<String> = changing
        .map(|rule| format!("{} {}", rule.method, rule.path))
        .collect();
    changes.sort();
    changes
}

/// The reads that a host with these values answers, by context.
fn reads(values: &str) -> Vec<(&'static str, Vec<&'static str>)> {
    let of = |(name, rules): (_, Vec<&'static Rule>)| {
        let reading = rules.iter().filter(|rule| rule.method == Method::GET);
        let mut paths: Vec<_> = reading.map(|rule| rule.path).collect();
        paths.sort_unstable();
        (name, paths)
    };
    owned(values).into_iter().map(of).collect()
}

#[test]
fn a_change_is_native_in_staging_only_where_that_was_decided() {
    assert_eq!(changes(STAGING), CHANGES);
}

/// A preview is where a change can be tried before staging makes it, so its host leaves none of its contexts'
/// changes to the TypeScript API.
#[test]
fn a_preview_makes_every_change_of_the_contexts_it_answers() {
    assert_eq!(setting(PREVIEW, "PLATFORM_API_NATIVE_EXCEPT"), None);
    let named = setting(PREVIEW, "PLATFORM_API_NATIVE_CONTEXTS").unwrap();
    let mounts = CONTEXTS.iter().map(|context| context.mount);
    let mut all: Vec<String> = mounts
        .filter(|mount| named.split(',').any(|name| name == mount.name))
        .flat_map(|mount| mount.rules)
        .filter(|rule| rule.method != Method::GET)
        .map(|rule| format!("{} {}", rule.method, rule.path))
        .collect();
    all.sort();
    assert_eq!(changes(PREVIEW), all);
}

#[test]
fn a_read_is_native_in_production_only_where_that_was_decided() {
    let decided: Vec<_> = PRODUCTION_READS
        .iter()
        .map(|&(name, paths)| (name, paths.to_vec()))
        .collect();
    assert_eq!(reads(PRODUCTION), decided);
}

#[test]
fn production_makes_no_change_natively() {
    assert_eq!(changes(PRODUCTION), [""; 0]);
}

/// It tells how this process is, and whoever asks means the TypeScript API behind it.
#[test]
fn no_environment_answers_for_the_health_of_the_typescript_api() {
    for values in [STAGING, PREVIEW, PRODUCTION] {
        let named = setting(values, "PLATFORM_API_NATIVE_CONTEXTS").unwrap();
        assert!(
            !named
                .split(',')
                .any(|name| name.trim() == "platform-health")
        );
    }
}
