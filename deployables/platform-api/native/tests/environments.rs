//! What the chart gives this host in staging, in previews and in production: every name in it is one the host
//! knows. A change that a context gains is answered in a preview at once, and in staging only once somebody
//! decided so.

use chase_sets_api_mounts::{Asked, Rule};
use chase_sets_platform_api::{CONTEXTS, config::Config};
use corten::http::{HeaderMap, HeaderName, HeaderValue, Method, header::CONTENT_LENGTH};

const STAGING: &str = include_str!("../../../../infrastructure/helm/platform/values.staging.yaml");
const PREVIEW: &str = include_str!("../../../../infrastructure/helm/platform/values.preview.yaml");
const PRODUCTION: &str =
    include_str!("../../../../infrastructure/helm/platform/values.production.yaml");

/// The changes staging makes natively. Another one goes here, or stays with the TypeScript API there: by its own
/// name or by its context's in `nativeApiStagingExcept` of `scripts/render-platform-helm-values.mjs`.
/// Marketplace's three previews only ask, with a body: they store nothing.
const CHANGES: &[&str] = &[
    "DELETE /api/marketplace/account/listing-availability/away-window",
    "DELETE /api/marketplace/account/listings/{id}/photos/{photoId}",
    "DELETE /api/marketplace/account/order-capacity",
    "DELETE /api/public-presence/admin/promo-bar-messages/{messageId}",
    "PATCH /api/inventory/storage-locations/{id}",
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
    "POST /api/commercial-terms/agreements",
    "POST /api/commercial-terms/authenticity-fee",
    "POST /api/commercial-terms/checkout-processing-fee",
    "POST /api/commercial-terms/resolutions/preview",
    "POST /api/commercial-terms/schedules",
    "POST /api/customer-feedback/cases/{caseId}/follow-up",
    "POST /api/customer-feedback/cases/{caseId}/reopen",
    "POST /api/customer-feedback/privacy/responses/{invitationId}/holds",
    "POST /api/customer-feedback/privacy/responses/{invitationId}/holds/{holdId}/release",
    "POST /api/customer-feedback/privacy/responses/{invitationId}/redactions",
    "POST /api/customer-feedback/privacy/retention/runs",
    "POST /api/inventory/channel-skus/tcgplayer/form",
    "POST /api/inventory/channel-skus/tcgplayer/{skuId}/answer",
    "POST /api/inventory/channel-skus/tcgplayer/{skuId}/ignore",
    "POST /api/inventory/checkout-reservations/{id}/extend",
    "POST /api/inventory/checkout-reservations/{id}/release",
    "POST /api/inventory/holds/{id}/release",
    "POST /api/inventory/import-batches",
    "POST /api/inventory/import-batches/account-sku-mappings/resolve-inventory-items",
    "POST /api/inventory/import-batches/{id}/commit",
    "POST /api/inventory/import-batches/{id}/rows/{rowId}/resolve",
    "POST /api/inventory/items",
    "POST /api/inventory/items/listing-stock/ensure",
    "POST /api/inventory/items/{id}/adjustments",
    "POST /api/inventory/items/{id}/holds",
    "POST /api/inventory/items/{id}/offline-sales",
    "POST /api/inventory/recovered-items/{id}/actions",
    "POST /api/inventory/restock-decisions/{id}/decision",
    "POST /api/inventory/stock-intake",
    "POST /api/inventory/stock-intake/cost-preview",
    "POST /api/inventory/storage-locations",
    "POST /api/inventory/switching-tools",
    "POST /api/inventory/switching-tools/activate",
    "POST /api/marketplace/account/bulk-reprice",
    "POST /api/marketplace/account/bulk-reprice/jobs/{jobId}/cancel",
    "POST /api/marketplace/account/economics/overrides/clear",
    "POST /api/marketplace/account/economics/overrides/clear-all",
    "POST /api/marketplace/account/economics/overrides/set",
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
    "POST /api/marketplace/account/pricing-health/{policyId}/apply-goal",
    "POST /api/marketplace/account/pricing-health/{policyId}/compare",
    "POST /api/marketplace/account/pricing-health/{policyId}/compute",
    "POST /api/marketplace/account/product-alert-intents/{id}/claim",
    "POST /api/marketplace/account/product-alerts",
    "POST /api/marketplace/account/product-alerts/{id}/delete",
    "POST /api/marketplace/account/product-alerts/{id}/pause",
    "POST /api/marketplace/account/product-alerts/{id}/resume",
    "POST /api/marketplace/account/recommendations/apply",
    "POST /api/marketplace/account/recommendations/dismiss",
    "POST /api/marketplace/account/recommendations/refresh",
    "POST /api/marketplace/account/recommendations/{id}/publish",
    "POST /api/marketplace/account/repricing-policies",
    "POST /api/marketplace/account/repricing-policies/dry-runs",
    "POST /api/marketplace/account/repricing-policies/halt",
    "POST /api/marketplace/account/repricing-policies/presets/compile",
    "POST /api/marketplace/account/repricing-policies/scope-preview",
    "POST /api/marketplace/account/repricing-policies/{policyId}/delete",
    "POST /api/marketplace/account/repricing-policies/{policyId}/pause",
    "POST /api/marketplace/account/repricing-policies/{policyId}/resume",
    "POST /api/marketplace/account/repricing-policies/{policyId}/revise",
    "POST /api/marketplace/account/repricing-policies/{policyId}/shipping-terms",
    "POST /api/marketplace/account/unlisted-stock",
    "POST /api/marketplace/account/unlisted-stock/confirm",
    "POST /api/marketplace/account/unlisted-stock/prices",
    "POST /api/marketplace/google-shopping/diagnostics/refresh-jobs",
    "POST /api/marketplace/google-shopping/maintenance/sync-jobs",
    "POST /api/marketplace/google-shopping/sync-jobs",
    "POST /api/marketplace/guest/listing-draft-intents",
    "POST /api/marketplace/guest/product-alert-intents",
    "POST /api/marketplace/listing-evidence-policy/documents/{id}/rollback-draft",
    "POST /api/marketplace/listing-evidence-policy/drafts",
    "POST /api/marketplace/listing-evidence-policy/drafts/{id}/activate",
    "POST /api/marketplace/listing-evidence-policy/drafts/{id}/reject",
    "POST /api/marketplace/listing-evidence-policy/drafts/{id}/validate",
    "POST /api/marketplace/listing-gate-policy",
    "POST /api/marketplace/listings/{id}/report",
    "POST /api/marketplace/policies/offer-payment-consent/activate",
    "POST /api/marketplace/reviews",
    "POST /api/marketplace/reviews/{id}/reply",
    "POST /api/marketplace/reviews/{id}/report",
    "POST /api/marketplace/reviews/{id}/update",
    "POST /api/marketplace/reviews/{id}/withdraw",
    "POST /api/marketplace/terms/public-standard/listing-preview",
    "POST /api/notifications/center/read-all",
    "POST /api/notifications/center/{deliveryId}/read",
    "POST /api/notifications/preferences/{key}",
    "POST /api/public-presence/admin/promo-bar-messages",
    "POST /api/public-presence/admin/promo-bar-messages/{messageId}/activate",
    "POST /api/public-presence/admin/promo-bar-messages/{messageId}/deactivate",
    "POST /api/public-presence/admin/waitlist/referral-link/provision",
    "POST /api/public-presence/admin/waitlist/waves/{waveNumber}/admit",
    "POST /api/public-presence/analytics/waitlist",
    "POST /api/public-presence/waitlist",
    "POST /api/public-presence/waitlist/{signupId}/cohort-quality",
    "PUT /api/channels/publication/{connectionId}/settings",
    "PUT /api/channels/publication/{connectionId}/shipped-message",
    "PUT /api/channels/sale-earnings/stamp-cost",
    "PUT /api/commercial-terms/agreements/{id}",
    "PUT /api/commercial-terms/authenticity-fee/{id}",
    "PUT /api/commercial-terms/checkout-processing-fee/{id}",
    "PUT /api/commercial-terms/schedules/{id}",
    "PUT /api/inventory/items/{itemId}/channel-stock-allocation",
    "PUT /api/marketplace/listing-gate-policy/{id}",
    "PUT /api/public-presence/admin/promo-bar-messages/{messageId}",
];

/// The changes a preview's host leaves to the TypeScript API, though it answers their context. It makes every other one.
const NOT_IN_PREVIEWS: &[&str] = &[
    // They ask Stripe or check what it sent, and no preview gives the host a key.
    "POST /api/marketplace/account/checkout/recover",
    "POST /api/marketplace/account/payment-methods/reconcile",
    "POST /api/marketplace/account/payment-methods/setup-sessions",
    "POST /api/marketplace/account/payment-methods/setup-sessions/{processorSetupReference}/reconcile",
    "POST /api/marketplace/account/payment-methods/{instrumentId}/remove",
    "POST /api/marketplace/account/payments",
    "POST /api/marketplace/account/wallet-fundings",
    "POST /api/marketplace/account/wallet-fundings/{fundingId}/check",
    "POST /api/marketplace/account/wallet-fundings/{fundingId}/refunds",
    "POST /api/marketplace/admin/refunds/{refundId}/resume",
    "POST /api/payments/provider/webhooks",
    "POST /api/settlement/payout-setup/account-management-embedded-session",
    "POST /api/settlement/payout-setup/embedded-session",
    "POST /api/settlement/payout-setup/notification-banner-session",
    "POST /api/settlement/payout-setup/refresh",
    "POST /api/settlement/payouts",
    "POST /api/settlement/payouts/preview",
    "POST /api/settlement/provider/money-movement/webhooks",
    "POST /api/settlement/wallet/prepaid/funding-refunds/{fundingId}/{refundId}/recheck",
    "POST /api/settlement/wallet/prepaid/funding-refunds/{fundingId}/{refundId}/settle-outside-refund",
];

/// The reads production answers natively, by context. A context's next read reaches production with the
/// release that has it, so it goes here, or into `nativeApiProductionExcept` of
/// `scripts/render-platform-helm-values.mjs` until it was in staging for a while.
const PRODUCTION_READS: &[(&str, &[&str])] = &[
    (
        "checkout",
        &[
            "/api/marketplace/account/cart",
            "/api/marketplace/account/cart/delivered-quote",
            "/api/marketplace/account/checkout-payment-affordances",
            "/api/marketplace/account/checkout-payment-summaries/{paymentId}",
            "/api/marketplace/account/checkout-sessions/{sessionId}",
            "/api/marketplace/account/checkout-sessions/{sessionId}/payment-confirmation",
            "/api/marketplace/account/command-attempts/{attemptId}",
            "/api/marketplace/account/sell-list",
            "/api/marketplace/account/sell-list/composite-review",
            "/api/marketplace/account/sell-list/confirmations/{confirmationId}",
            "/api/marketplace/account/sell-list/offer-matches/{offerId}",
            "/api/marketplace/account/sell-list/payout-readiness",
            "/api/marketplace/account/sell-list/ship-from-addresses",
            "/api/marketplace/guest/cart",
            "/api/marketplace/guest/command-attempts/{attemptId}",
            "/api/marketplace/guest/sell-list",
            "/api/marketplace/guest/sell-list/composite-review",
            "/api/marketplace/support/checkout-references/{supportReference}",
        ],
    ),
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
        "commercial-terms",
        &[
            "/api/commercial-terms/agreements",
            "/api/commercial-terms/agreements/account-options",
            "/api/commercial-terms/agreements/{id}",
            "/api/commercial-terms/authenticity-fee",
            "/api/commercial-terms/authenticity-fee/{id}",
            "/api/commercial-terms/checkout-processing-fee",
            "/api/commercial-terms/checkout-processing-fee/{id}",
            "/api/commercial-terms/home",
            "/api/commercial-terms/schedules",
            "/api/commercial-terms/schedules/{id}",
            "/api/public/commercial-terms/marketplace-sales-fee-schedule",
        ],
    ),
    (
        "customer-feedback",
        &[
            "/api/customer-feedback",
            "/api/customer-feedback/attention",
            "/api/customer-feedback/attention/export",
            "/api/customer-feedback/export",
            "/api/customer-feedback/export/{exportId}",
            "/api/customer-feedback/privacy/audit",
            "/api/customer-feedback/privacy/responses/{invitationId}",
        ],
    ),
    (
        "identity",
        &[
            "/api/identity/access-hub",
            "/api/identity/access-hub/accounts/{accountId}",
            "/api/identity/access-hub/users/{userId}/account",
            "/api/identity/account-capabilities/{accountId}/{capabilityKey}",
            "/api/identity/account-management/attempts",
            "/api/identity/accounts",
            "/api/identity/accounts/{accountId}/shipping-addresses",
            "/api/identity/accounts/{id}",
            "/api/identity/api-keys",
            "/api/identity/api-keys/{id}",
            "/api/identity/consents",
            "/api/identity/consents/terms-of-service",
            "/api/identity/current-actor-display",
            "/api/identity/invitations",
            "/api/identity/invitations/{id}",
            "/api/identity/memberships",
            "/api/identity/memberships/{id}",
            "/api/identity/preferences",
            "/api/identity/users",
            "/api/identity/users/{id}",
            "/api/public/identity/founders-cohort",
        ],
    ),
    (
        "inventory",
        &[
            "/api/inventory/catalog-items/{id}",
            "/api/inventory/channel-skus",
            "/api/inventory/channel-skus/items",
            "/api/inventory/import-batches",
            "/api/inventory/import-batches/exports/native-csv",
            "/api/inventory/import-batches/jobs/{jobId}",
            "/api/inventory/import-batches/sources",
            "/api/inventory/import-batches/templates/native-csv",
            "/api/inventory/import-batches/{id}",
            "/api/inventory/items",
            "/api/inventory/items/{id}",
            "/api/inventory/items/{itemId}/channel-stock-allocation",
            "/api/inventory/mutation-attempts/{id}",
            "/api/inventory/recovered-items",
            "/api/inventory/recovered-items/metrics",
            "/api/inventory/recovered-items/{id}",
            "/api/inventory/restock-decisions",
            "/api/inventory/stock-intake/cards",
            "/api/inventory/storage-locations",
            "/api/inventory/switching-tools",
            "/api/inventory/switching-tools/template.csv",
            "/api/inventory/turnaround",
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
        "ordering",
        &[
            "/api/marketplace/account/purchases",
            "/api/marketplace/account/purchases/accepted-offers",
            "/api/marketplace/account/purchases/checkout/orders",
            "/api/marketplace/account/purchases/{id}",
            "/api/marketplace/account/sales",
            "/api/marketplace/account/sales/order-capacity",
            "/api/marketplace/account/sales/{id}",
            "/api/marketplace/admin/postage-policies",
            "/api/marketplace/admin/postage-policies/active",
            "/api/marketplace/admin/postage-policies/{id}",
        ],
    ),
    (
        "payments",
        &[
            "/api/marketplace/account/checkout/payment-start/{sessionId}",
            "/api/marketplace/account/checkout/preview-status",
            "/api/marketplace/account/checkout/recovery",
            "/api/marketplace/account/checkout/saved-instruments",
            "/api/marketplace/account/checkout/status",
            "/api/marketplace/account/marketplace-checkout-fee-policy",
            "/api/marketplace/account/order-inputs",
            "/api/marketplace/account/payment-methods",
            "/api/marketplace/account/payments/{id}",
            "/api/marketplace/account/payments/{id}/timeline",
            "/api/marketplace/account/wallet-fundings",
            "/api/marketplace/account/wallet-fundings/availability",
            "/api/marketplace/account/wallet-fundings/{fundingId}",
        ],
    ),
    (
        "platform-operations",
        &[
            "/api/experience/platform-feedback",
            "/api/experience/platform-feedback/export",
            "/api/experience/platform-feedback/metrics",
            "/api/experience/platform-feedback/prompt",
            "/api/experience/platform-feedback/{id}",
            "/api/experience/reported-content",
            "/api/experience/reported-content/metrics",
            "/api/experience/reported-content/{targetType}/{targetId}",
            "/api/experience/risk-alerts",
            "/api/experience/risk-alerts/metrics",
            "/api/experience/risk-alerts/{alertId}",
            "/api/marketplace/support-requests/flows",
            "/api/marketplace/support-requests/ops",
            "/api/marketplace/support-requests/ops/{id}",
            "/api/marketplace/support-requests/ops/{id}/return-decision",
            "/api/marketplace/support-requests/orders/{orderId}",
            "/api/marketplace/support-requests/participant-attempts/{attemptId}",
            "/api/marketplace/support-requests/purchases",
            "/api/marketplace/support-requests/sales",
            "/api/marketplace/support-requests/{id}",
            "/api/marketplace/support-requests/{id}/participant-attempts/{attemptId}",
            "/api/marketplace/support-requests/{id}/return-decision",
            "/api/platform/commercial-terms-attention",
            "/api/platform/insights/ops/reconciliation-runs",
            "/api/platform/public-doc-reviews",
            "/api/platform/rate-limit-policy",
            "/api/platform/rate-limit-policy/{id}",
            "/api/platform/support-deadline-policy",
            "/api/platform/support-deadline-policy/{id}",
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

/// How a host with these values starts. Every database has one address here, whether or not the chart gives it one.
fn configured(values: &str) -> Config {
    let var = |name: &str| match name {
        "PLATFORM_API_NATIVE_CONTEXTS" | "PLATFORM_API_NATIVE_EXCEPT" => setting(values, name),
        "PLATFORM_API_UPSTREAM" => Some("http://localhost:8081".into()),
        "HOSTS" => Some("localhost".into()),
        // No environment has one yet. With it the queued decisions of the Catalog go to the TypeScript API.
        "CATALOG_PROVIDER_SEND_WINDOW_ENABLED" => Some("false".into()),
        "DATABASE_URL" => Some("postgresql://nobody@localhost:1/none".into()),
        _ => None,
    };
    let settings = |name: &str| {
        let mut known = CONTEXTS.iter().flat_map(|context| context.settings);
        let is_one = known.any(|setting| setting.name == name);
        is_one.then(|| "something".to_owned())
    };
    Config::from(|name| var(name).or_else(|| settings(name)), CONTEXTS).unwrap()
}

/// The rules that a host with these values answers, by context.
fn owned(values: &str) -> Vec<(&'static str, Vec<&'static Rule>)> {
    let named = setting(values, "PLATFORM_API_NATIVE_CONTEXTS").unwrap();
    let config = configured(values);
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
fn a_change_is_native_in_staging_only_where_that_was_decided() {
    assert_eq!(changes(STAGING), CHANGES);
}

/// A preview is where a change can be tried before staging makes it.
#[test]
fn a_preview_makes_every_change_of_the_contexts_it_answers() {
    assert_eq!(setting(PREVIEW, "PLATFORM_API_NATIVE_EXCEPT"), None);
    let named = setting(PREVIEW, "PLATFORM_API_NATIVE_CONTEXTS").unwrap();
    let mounts = CONTEXTS.iter().map(|context| context.mount);
    let mounts = mounts.filter(|mount| named.split(',').any(|name| name == mount.name));
    let made = changes(PREVIEW);
    let mut left: Vec<String> = mounts
        .flat_map(|mount| mount.rules)
        .filter(|rule| rule.method != Method::GET)
        .map(|rule| format!("{} {}", rule.method, rule.path))
        .filter(|change| !made.contains(change))
        .collect();
    left.sort();
    assert_eq!(left, NOT_IN_PREVIEWS);
}

#[test]
fn a_read_is_native_in_production_only_where_that_was_decided() {
    let decided: Vec<_> = PRODUCTION_READS
        .iter()
        .map(|&(name, paths)| (name, paths.to_vec()))
        .collect();
    assert_eq!(reads(PRODUCTION), decided);
}

/// A read that follows a change waits for the events of it that a projection handles, and only the database of the
/// context that made the change tells which those are. Without it the read waits for a checkpoint, and may be 503
/// where the TypeScript API answers. `reads` of a crate names what is missing here.
#[test]
fn a_host_opens_the_database_of_every_context_its_reads_wait_for() {
    for values in [STAGING, PREVIEW, PRODUCTION] {
        let config = configured(values);
        let opened = &config.databases.urls;
        let mut missing = Vec::new();
        for context in config.ownership.contexts() {
            let subscriptions = context.mount.projections.iter();
            for one in subscriptions.flat_map(|projection| projection.subscriptions) {
                if !opened.contains_key(one.source) {
                    missing.push((context.mount.name, one.source));
                }
            }
        }
        assert_eq!(missing, [], "a context and a source it waits for");
    }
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
