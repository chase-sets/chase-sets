//! What the chart gives this host in staging, in previews and in production: every name in it is one the host
//! knows, and a change that a context gains is answered there only once somebody decided so.

use chase_sets_api_mounts::Asked;
use chase_sets_platform_api::{CONTEXTS, config::Config};
use corten::http::{HeaderMap, HeaderName, HeaderValue, Method};

const STAGING: &str = include_str!("../../../../infrastructure/helm/platform/values.staging.yaml");
const PREVIEW: &str = include_str!("../../../../infrastructure/helm/platform/values.preview.yaml");
const PRODUCTION: &str =
    include_str!("../../../../infrastructure/helm/platform/values.production.yaml");

/// The changes staging and previews make natively. Another one goes here, or to the previews' own while
/// `nativeApiStagingExcept` of `scripts/render-platform-helm-values.mjs` leaves it to the TypeScript API in
/// staging, by its own name or by its context's.
const CHANGES: &[&str] = &[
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
];

/// The changes only previews make natively.
const IN_PREVIEWS: &[&str] = &[
    "DELETE /api/settlement/accounts/{accountId}/payout-review-hold",
    "POST /api/marketplace/account/payment-methods/{instrumentId}/default",
    "POST /api/marketplace/account/product-alert-intents/{id}/claim",
    "POST /api/marketplace/account/product-alerts",
    "POST /api/marketplace/account/product-alerts/{id}/delete",
    "POST /api/marketplace/account/product-alerts/{id}/pause",
    "POST /api/marketplace/account/product-alerts/{id}/resume",
    "POST /api/marketplace/account/purchases/{id}/cancel",
    "POST /api/marketplace/account/sales/{id}/cancel",
    "POST /api/marketplace/admin/postage-policies",
    "POST /api/marketplace/admin/postage-policies/preview",
    "POST /api/marketplace/admin/postage-policies/{id}/activate",
    "POST /api/marketplace/admin/postage-policies/{id}/clone",
    "POST /api/marketplace/admin/postage-policies/{id}/retire",
    "POST /api/marketplace/google-shopping/diagnostics/refresh-jobs",
    "POST /api/marketplace/google-shopping/maintenance/sync-jobs",
    "POST /api/marketplace/google-shopping/sync-jobs",
    "POST /api/marketplace/guest/product-alert-intents",
    "POST /api/settlement/accounts/{accountId}/payout-review-hold",
    "POST /api/settlement/clearance-policy",
    "POST /api/settlement/payout-bounds-policy",
    "POST /api/settlement/payouts/reconciliation/run",
    "POST /api/settlement/wallet-adjustments",
    "POST /api/settlement/wallet-adjustments/preview",
    "POST /api/settlement/wallet-adjustments/{adjustmentId}/approve",
    "POST /api/settlement/wallet-adjustments/{adjustmentId}/reject",
    "POST /api/settlement/wallet-adjustments/{adjustmentId}/reverse",
    "POST /api/settlement/wallet/negative-balances/evaluate-collections",
    "POST /api/settlement/wallet/prepaid/kept-facts/{eventId}/return",
    "POST /api/settlement/wallet/prepaid/kept-facts/{eventId}/set-aside",
    "PUT /api/marketplace/admin/postage-policies/{id}",
    "PUT /api/settlement/clearance-policy/{id}",
    "PUT /api/settlement/payout-bounds-policy/{id}",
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

/// The routes that change something and that a host with these values answers.
fn changes(values: &str) -> Vec<String> {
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
    let mut changes = Vec::new();
    for mount in contexts.iter().map(|context| context.mount) {
        let needed = mount.relayed.iter().filter_map(|one| match one.asked {
            Some(Asked::NoHeader(name)) => Some((
                HeaderName::from_static(name),
                HeaderValue::from_static("some"),
            )),
            _ => None,
        });
        let headers: HeaderMap = needed.collect();
        for rule in mount.rules.iter().filter(|rule| rule.method != Method::GET) {
            let owned = config
                .ownership
                .route(&rule.method, rule.path, None, &headers);
            if owned.is_some() {
                changes.push(format!("{} {}", rule.method, rule.path));
            }
        }
    }
    changes.sort();
    changes
}

#[test]
fn a_change_is_native_only_where_that_was_decided() {
    assert_eq!(changes(STAGING), CHANGES, "staging");
    let mut in_previews = [CHANGES, IN_PREVIEWS].concat();
    in_previews.sort_unstable();
    assert_eq!(changes(PREVIEW), in_previews, "preview");
}

#[test]
fn production_makes_no_change_natively() {
    assert_eq!(changes(PRODUCTION), [""; 0]);
}
