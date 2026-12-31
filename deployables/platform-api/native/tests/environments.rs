//! What the chart gives this host in staging, in previews and in production: every name in it is one the host
//! knows, and a change that a context gains is answered there only once somebody decided so.

use chase_sets_api_mounts::{Asked, Rule};
use chase_sets_platform_api::{CONTEXTS, config::Config};
use corten::http::{HeaderMap, HeaderName, HeaderValue, Method, header::CONTENT_LENGTH};

const STAGING: &str = include_str!("../../../../infrastructure/helm/platform/values.staging.yaml");
const PREVIEW: &str = include_str!("../../../../infrastructure/helm/platform/values.preview.yaml");
const PRODUCTION: &str =
    include_str!("../../../../infrastructure/helm/platform/values.production.yaml");

/// The changes staging and previews make natively. Another one goes here, or to the previews' own while
/// `nativeApiStagingExcept` of `scripts/render-platform-helm-values.mjs` leaves it to the TypeScript API in
/// staging, by its own name or by its context's. Marketplace's three previews only ask, with a body: they store
/// nothing.
const CHANGES: &[&str] = &[
    "DELETE /api/marketplace/account/listing-availability/away-window",
    "DELETE /api/marketplace/account/listings/{id}/photos/{photoId}",
    "DELETE /api/marketplace/account/order-capacity",
    "PATCH /api/marketplace/account/offers/submitted/{id}/price",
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
    "POST /api/marketplace/account/listing-availability/away-window",
    "POST /api/marketplace/account/listing-availability/disable",
    "POST /api/marketplace/account/listing-availability/enable",
    "POST /api/marketplace/account/listing-draft-intents/{id}/claim",
    "POST /api/marketplace/account/listings",
    "POST /api/marketplace/account/listings/batch",
    "POST /api/marketplace/account/listings/batch/prepare",
    "POST /api/marketplace/account/listings/batch/retry",
    "POST /api/marketplace/account/listings/evidence-readiness/preview",
    "POST /api/marketplace/account/listings/preview",
    "POST /api/marketplace/account/listings/prices/bulk",
    "POST /api/marketplace/account/listings/{id}/certification-number",
    "POST /api/marketplace/account/listings/{id}/pause",
    "POST /api/marketplace/account/listings/{id}/photos/reorder",
    "POST /api/marketplace/account/listings/{id}/photos/{photoId}/classify",
    "POST /api/marketplace/account/listings/{id}/price",
    "POST /api/marketplace/account/listings/{id}/publish",
    "POST /api/marketplace/account/listings/{id}/purchase-limits",
    "POST /api/marketplace/account/listings/{id}/quantity-cap",
    "POST /api/marketplace/account/listings/{id}/withdraw",
    "POST /api/marketplace/account/offer-payment/commands",
    "POST /api/marketplace/account/offer-policies/{id}/commands",
    "POST /api/marketplace/account/offers/matches/{id}/accept",
    "POST /api/marketplace/account/offers/matches/{id}/decline",
    "POST /api/marketplace/account/offers/submitted",
    "POST /api/marketplace/account/offers/submitted/bulk",
    "POST /api/marketplace/account/offers/submitted/{id}/pause",
    "POST /api/marketplace/account/offers/submitted/{id}/resume",
    "POST /api/marketplace/account/offers/submitted/{id}/withdraw",
    "POST /api/marketplace/account/order-capacity",
    "POST /api/marketplace/account/unlisted-stock",
    "POST /api/marketplace/account/unlisted-stock/confirm",
    "POST /api/marketplace/account/unlisted-stock/prices",
    "POST /api/marketplace/guest/listing-draft-intents",
    "POST /api/marketplace/listing-evidence-policy/documents/{id}/rollback-draft",
    "POST /api/marketplace/listing-evidence-policy/drafts",
    "POST /api/marketplace/listing-gate-policy",
    "POST /api/marketplace/listings/{id}/report",
    "POST /api/marketplace/reviews",
    "POST /api/marketplace/reviews/{id}/reply",
    "POST /api/marketplace/reviews/{id}/report",
    "POST /api/marketplace/reviews/{id}/update",
    "POST /api/marketplace/reviews/{id}/withdraw",
    "POST /api/marketplace/terms/public-standard/listing-preview",
    "POST /api/notifications/center/read-all",
    "POST /api/notifications/center/{deliveryId}/read",
    "POST /api/notifications/preferences/{key}",
    "PUT /api/channels/publication/{connectionId}/settings",
    "PUT /api/channels/publication/{connectionId}/shipped-message",
    "PUT /api/channels/sale-earnings/stamp-cost",
    "PUT /api/marketplace/listing-gate-policy/{id}",
];

/// The changes only previews make natively.
const IN_PREVIEWS: &[&str] = &[
    "DELETE /api/settlement/accounts/{accountId}/payout-review-hold",
    "POST /api/channels/connections/{connectionId}/manual-sync/compose",
    "POST /api/channels/connections/{connectionId}/manual-sync/ingest",
    "POST /api/channels/connections/{connectionId}/manual-sync/resume-listings",
    "POST /api/channels/connections/{connectionId}/manual-sync/runs/{runId}/download",
    "POST /api/channels/connections/{connectionId}/manual-sync/runs/{runId}/release",
    "POST /api/channels/connections/{connectionId}/manual-sync/runs/{runId}/retry-clamp",
    "POST /api/channels/connections/{connectionId}/manual-sync/runs/{runId}/upload-attempt",
    "POST /api/channels/connections/{connectionId}/manual-sync/runs/{runId}/validation-cancelled",
    "POST /api/channels/connections/{connectionId}/manual-sync/runs/{runId}/verify",
    "POST /api/marketplace/account/cart",
    "POST /api/marketplace/account/cart/bulk",
    "POST /api/marketplace/account/cart/commands",
    "POST /api/marketplace/account/cart/{lineId}/fulfillment",
    "POST /api/marketplace/account/cart/{lineId}/quantity",
    "POST /api/marketplace/account/cart/{lineId}/remove",
    "POST /api/marketplace/account/payment-methods/{instrumentId}/default",
    "POST /api/marketplace/account/product-alert-intents/{id}/claim",
    "POST /api/marketplace/account/product-alerts",
    "POST /api/marketplace/account/product-alerts/{id}/delete",
    "POST /api/marketplace/account/product-alerts/{id}/pause",
    "POST /api/marketplace/account/product-alerts/{id}/resume",
    "POST /api/marketplace/guest/cart",
    "POST /api/marketplace/guest/cart/bulk",
    "POST /api/marketplace/guest/cart/commands",
    "POST /api/marketplace/guest/cart/merge-to-account",
    "POST /api/marketplace/guest/cart/{lineId}/fulfillment",
    "POST /api/marketplace/guest/cart/{lineId}/quantity",
    "POST /api/marketplace/guest/cart/{lineId}/remove",
    "POST /api/marketplace/account/sell-list",
    "POST /api/marketplace/account/sell-list/commands",
    "POST /api/marketplace/account/sell-list/{lineId}/remove",
    "POST /api/marketplace/guest/sell-list",
    "POST /api/marketplace/guest/sell-list/commands",
    "POST /api/marketplace/guest/sell-list/{lineId}/remove",
    "POST /api/marketplace/account/checkout-sessions",
    "POST /api/marketplace/account/checkout-sessions/{sessionId}/authenticity-check-opt-in",
    "POST /api/marketplace/account/checkout-sessions/{sessionId}/cancel",
    "POST /api/marketplace/account/checkout-sessions/{sessionId}/fulfillment-preview",
    "POST /api/marketplace/account/checkout-sessions/{sessionId}/optimization-goal",
    "POST /api/marketplace/account/checkout-sessions/{sessionId}/shipping-option",
    // These two only ask, with a body: they store nothing.
    "POST /api/marketplace/account/cart/readiness",
    "POST /api/marketplace/guest/cart/readiness",
    "POST /api/marketplace/account/purchases/checkout",
    "POST /api/marketplace/account/purchases/checkout/preview",
    "POST /api/marketplace/account/purchases/{id}/cancel",
    // This one only asks as well.
    "POST /api/marketplace/account/purchases/{id}/cleanup-authority",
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
    "POST /api/settlement/accounts/{accountId}/support-holds/{supportRequestId}/release",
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
            "/api/settlement/accounts/{accountId}/support-holds",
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
            Some(Asked::Larger(_)) => Some((CONTENT_LENGTH, HeaderValue::from_static("0"))),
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
fn a_change_is_native_only_where_that_was_decided() {
    assert_eq!(changes(STAGING), CHANGES, "staging");
    let mut in_previews = [CHANGES, IN_PREVIEWS].concat();
    in_previews.sort_unstable();
    assert_eq!(changes(PREVIEW), in_previews, "preview");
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
