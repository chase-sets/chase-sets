//! What the chart gives this host in staging, in previews and in production: every name in it is one the host
//! knows. A change that a context gains is answered in a preview at once, and in staging only once somebody
//! decided so.

use chase_sets_api_mounts::{Asked, Rule};
use chase_sets_auth_api::persona::VERIFIER;
use chase_sets_platform_api::{CONTEXTS, called, config::Config, streams::ROUTES};
use corten::http::{HeaderMap, HeaderName, HeaderValue, Method, header::CONTENT_LENGTH};
use serde_json::Value;

const STAGING: &str = include_str!("../../../../infrastructure/helm/platform/values.staging.yaml");
const PREVIEW: &str = include_str!("../../../../infrastructure/helm/platform/values.preview.yaml");
const PRODUCTION: &str =
    include_str!("../../../../infrastructure/helm/platform/values.production.yaml");
/// Every tool as the TypeScript catalog has it.
const TOOLS: &str = include_str!("../src/agent_tools/services.json");
/// What the chart gives every environment that says nothing else.
const CHART: &str = include_str!("../../../../infrastructure/helm/platform/values.yaml");

/// The changes staging makes natively. Another one goes here, or stays with the TypeScript API there: by its own
/// name or by its context's in `nativeApiStagingExcept` of `scripts/render-platform-helm-values.mjs`.
/// Marketplace's three previews only ask, with a body: they store nothing.
const CHANGES: &[&str] = &[
    "DELETE /api/catalog/blueprints/{id}/components/{componentId}",
    "DELETE /api/catalog/components/{id}/dimension-rules/{dimensionId}",
    "DELETE /api/catalog/components/{id}/field-rules/{fieldId}",
    "DELETE /api/catalog/items/{id}",
    "DELETE /api/catalog/items/{id}/categories/{categoryId}",
    "DELETE /api/catalog/items/{id}/external-catalog-item-references/{providerKey}/{externalKey}",
    "DELETE /api/catalog/items/{id}/external-product-references/{providerKey}/{externalKey}",
    "DELETE /api/catalog/items/{id}/fields/{fieldId}",
    "DELETE /api/catalog/items/{id}/gtins/{gtin}",
    "DELETE /api/catalog/items/{id}/image-fallback",
    "DELETE /api/catalog/operator-session",
    "DELETE /api/catalog/product-contents/containers/{id}",
    "DELETE /api/identity/accounts/{id}/badges/{badgeKey}",
    "DELETE /api/identity/users/{id}/auth-methods/{authMethod}",
    "DELETE /api/marketplace/account/listing-availability/away-window",
    "DELETE /api/marketplace/account/listings/{id}/photos/{photoId}",
    "DELETE /api/marketplace/account/order-capacity",
    "DELETE /api/public-presence/admin/promo-bar-messages/{messageId}",
    "DELETE /api/public/catalog/operator-session/grant",
    "DELETE /api/settlement/accounts/{accountId}/payout-review-hold",
    "OPTIONS /mcp",
    "OPTIONS /mcp/resources",
    "OPTIONS /mcp/services",
    "OPTIONS /mcp/tools",
    "PATCH /api/catalog/source-observations/provider-profiles/{providerKey}/{profileVersion}/sections/{section}",
    "PATCH /api/inventory/storage-locations/{id}",
    "PATCH /api/marketplace/account/offers/submitted/{id}/price",
    "POST /api/authenticity/cases",
    "POST /api/authenticity/cases/{id}/forward",
    "POST /api/authenticity/cases/{id}/inbound-tracking",
    "POST /api/authenticity/cases/{id}/inspection/start",
    "POST /api/authenticity/cases/{id}/receive",
    "POST /api/authenticity/cases/{id}/return",
    "POST /api/authenticity/cases/{id}/verdict",
    "POST /api/catalog/alias-review/commands",
    "POST /api/catalog/attention-queue/commands",
    "POST /api/catalog/blueprints",
    "POST /api/catalog/blueprints/bulk-lifecycle/confirm",
    "POST /api/catalog/blueprints/bulk-lifecycle/preview",
    "POST /api/catalog/blueprints/{id}/archive",
    "POST /api/catalog/blueprints/{id}/components/{componentId}",
    "POST /api/catalog/blueprints/{id}/deprecate",
    "POST /api/catalog/blueprints/{id}/publish",
    "POST /api/catalog/categories",
    "POST /api/catalog/categories/bulk-lifecycle/confirm",
    "POST /api/catalog/categories/bulk-lifecycle/preview",
    "POST /api/catalog/categories/{id}/archive",
    "POST /api/catalog/categories/{id}/deprecate",
    "POST /api/catalog/categories/{id}/publish",
    "POST /api/catalog/components",
    "POST /api/catalog/components/bulk-lifecycle/confirm",
    "POST /api/catalog/components/bulk-lifecycle/preview",
    "POST /api/catalog/components/{id}/activate",
    "POST /api/catalog/components/{id}/archive",
    "POST /api/catalog/components/{id}/deprecate",
    "POST /api/catalog/components/{id}/dimension-rules",
    "POST /api/catalog/components/{id}/field-rules",
    "POST /api/catalog/dimensions",
    "POST /api/catalog/dimensions/bulk-lifecycle/confirm",
    "POST /api/catalog/dimensions/bulk-lifecycle/preview",
    "POST /api/catalog/dimensions/{id}/activate",
    "POST /api/catalog/dimensions/{id}/archive",
    "POST /api/catalog/dimensions/{id}/deprecate",
    "POST /api/catalog/dimensions/{id}/options",
    "POST /api/catalog/dimensions/{id}/options/{optionId}/deprecate",
    "POST /api/catalog/dimensions/{id}/options/{optionId}/reactivate",
    "POST /api/catalog/display-templates",
    "POST /api/catalog/display-templates/{id}/archive",
    "POST /api/catalog/display-templates/{id}/deprecate",
    "POST /api/catalog/display-templates/{id}/publish",
    "POST /api/catalog/fields",
    "POST /api/catalog/fields/bulk-lifecycle/confirm",
    "POST /api/catalog/fields/bulk-lifecycle/preview",
    "POST /api/catalog/fields/{id}/activate",
    "POST /api/catalog/fields/{id}/archive",
    "POST /api/catalog/fields/{id}/deprecate",
    "POST /api/catalog/items",
    "POST /api/catalog/items/bulk-edit/confirm",
    "POST /api/catalog/items/bulk-edit/preview",
    "POST /api/catalog/items/bulk-lifecycle/confirm",
    "POST /api/catalog/items/bulk-lifecycle/preview",
    "POST /api/catalog/items/bulk-publish/confirm",
    "POST /api/catalog/items/bulk-publish/preview",
    "POST /api/catalog/items/bulk-remove-drafts/confirm",
    "POST /api/catalog/items/bulk-remove-drafts/preview",
    "POST /api/catalog/items/{id}/archive",
    "POST /api/catalog/items/{id}/blueprint",
    "POST /api/catalog/items/{id}/categories/{categoryId}",
    "POST /api/catalog/items/{id}/detach-promotion-target-references",
    "POST /api/catalog/items/{id}/publish",
    "POST /api/catalog/operator-session/grant",
    "POST /api/catalog/product-measure-profiles",
    "POST /api/catalog/product-measure-profiles/preview",
    "POST /api/catalog/product-measure-profiles/{id}/archive",
    "POST /api/catalog/provider-scope-discovery/canonical-scope-record-proposals/{proposalId}/accept",
    "POST /api/catalog/provider-scope-discovery/refresh-schedule/{providerKey}/pause",
    "POST /api/catalog/provider-scope-discovery/refresh-schedule/{providerKey}/resume",
    "POST /api/catalog/provider-scope-mappings/commands",
    "POST /api/catalog/provider-scope-mappings/propose",
    "POST /api/catalog/reference-records",
    "POST /api/catalog/reference-records/bulk-lifecycle/confirm",
    "POST /api/catalog/reference-records/bulk-lifecycle/preview",
    "POST /api/catalog/reference-records/{id}/archive",
    "POST /api/catalog/reference-records/{id}/deprecate",
    "POST /api/catalog/reference-records/{id}/publish",
    "POST /api/catalog/reference-types",
    "POST /api/catalog/reference-types/bulk-lifecycle/confirm",
    "POST /api/catalog/reference-types/bulk-lifecycle/preview",
    "POST /api/catalog/reference-types/{id}/archive",
    "POST /api/catalog/reference-types/{id}/deprecate",
    "POST /api/catalog/reference-types/{id}/publish",
    "POST /api/catalog/scope-sync-batches/resolve-held-sets",
    "POST /api/catalog/scope-sync-batches/{batchId}/cancel",
    "POST /api/catalog/scope-sync-batches/{batchId}/resume",
    "POST /api/catalog/scope-sync-batches/{batchId}/units/{scopeRecordId}/retry",
    "POST /api/catalog/source-observations/admin/merge-candidates/{candidateId}/defer",
    "POST /api/catalog/source-observations/admin/merge-candidates/{candidateId}/ignore",
    "POST /api/catalog/source-observations/admin/merge-candidates/{candidateId}/promote",
    "POST /api/catalog/source-observations/admin/merge-candidates/{candidateId}/split",
    "POST /api/catalog/source-observations/admin/merge-candidates/{candidateId}/update",
    "POST /api/catalog/source-observations/bulk-defer/jobs",
    "POST /api/catalog/source-observations/bulk-promote/jobs",
    "POST /api/catalog/source-observations/bulk-promote/preview",
    "POST /api/catalog/source-observations/bulk-reject",
    "POST /api/catalog/source-observations/bulk-reject/jobs",
    "POST /api/catalog/source-observations/catalog-sync-scope/state",
    "POST /api/catalog/source-observations/integration-jobs/{jobId}/cancel",
    "POST /api/catalog/source-observations/integration-jobs/{jobId}/resume",
    "POST /api/catalog/source-observations/integration-jobs/{jobId}/retry",
    "POST /api/catalog/source-observations/merge-candidate-bulk-jobs",
    "POST /api/catalog/source-observations/merge-candidate-bulk-jobs/{jobId}/cancel",
    "POST /api/catalog/source-observations/provider-profiles/{providerKey}/{profileVersion}/activate",
    "POST /api/catalog/source-observations/provider-profiles/{providerKey}/{profileVersion}/clone",
    "POST /api/catalog/source-observations/provider-profiles/{providerKey}/{profileVersion}/deprecate",
    "POST /api/catalog/source-observations/provider-profiles/{providerKey}/{profileVersion}/retire",
    "POST /api/catalog/source-observations/provider-profiles/{providerKey}/{profileVersion}/rollback",
    "POST /api/catalog/source-observations/reapply",
    "POST /api/catalog/source-observations/reapply/impact",
    "POST /api/catalog/source-observations/reapply/preview",
    "POST /api/catalog/source-observations/{id}/reject",
    "POST /api/channels-webhooks/ebay/account-deletion",
    "POST /api/channels/connections",
    "POST /api/channels/connections/{connectionId}/attention/resolve",
    "POST /api/channels/connections/{connectionId}/automatic-sales",
    "POST /api/channels/connections/{connectionId}/drift/{channelListingId}/accept",
    "POST /api/channels/connections/{connectionId}/drift/{channelListingId}/repush",
    "POST /api/channels/connections/{connectionId}/listing-differences",
    "POST /api/channels/connections/{connectionId}/manual-sync/compose",
    "POST /api/channels/connections/{connectionId}/manual-sync/ingest",
    "POST /api/channels/connections/{connectionId}/manual-sync/resume-listings",
    "POST /api/channels/connections/{connectionId}/manual-sync/runs/{runId}/download",
    "POST /api/channels/connections/{connectionId}/manual-sync/runs/{runId}/release",
    "POST /api/channels/connections/{connectionId}/manual-sync/runs/{runId}/retry-clamp",
    "POST /api/channels/connections/{connectionId}/manual-sync/runs/{runId}/upload-attempt",
    "POST /api/channels/connections/{connectionId}/manual-sync/runs/{runId}/validation-cancelled",
    "POST /api/channels/connections/{connectionId}/manual-sync/runs/{runId}/verify",
    "POST /api/channels/connections/{connectionId}/orders-to-check",
    "POST /api/channels/connections/{id}/activate",
    "POST /api/channels/connections/{id}/connector-pairing/code",
    "POST /api/channels/connections/{id}/connector-pairing/unpair",
    "POST /api/channels/connections/{id}/disconnect",
    "POST /api/channels/connections/{id}/pause",
    "POST /api/channels/connections/{id}/resume",
    "POST /api/channels/ebay/connections/{id}/listing-labels",
    "POST /api/channels/ebay/connections/{id}/listing-matches",
    "POST /api/channels/ebay/connections/{id}/listing-photos",
    "POST /api/channels/ebay/connections/{id}/listing-stock",
    "POST /api/channels/ebay/connections/{id}/new-listings",
    "POST /api/channels/ebay/connections/{id}/orders/checked",
    "POST /api/channels/ebay/missing-cards",
    "POST /api/channels/order-history",
    "POST /api/channels/publication/{connectionId}/mappings/{dimension}/{sourceKey}/decision",
    "POST /api/channels/staff/ebay-account-deletion/lookup",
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
    "POST /api/experience/platform-feedback",
    "POST /api/experience/platform-feedback/bulk/archive",
    "POST /api/experience/platform-feedback/bulk/review",
    "POST /api/experience/platform-feedback/dismiss",
    "POST /api/experience/platform-feedback/{id}/archive",
    "POST /api/experience/platform-feedback/{id}/notes",
    "POST /api/experience/platform-feedback/{id}/review",
    "POST /api/experience/reported-content/{targetType}/{targetId}/acknowledge",
    "POST /api/experience/reported-content/{targetType}/{targetId}/actions",
    "POST /api/experience/risk-alerts/{alertId}/actions",
    "POST /api/fulfillment/provider/postage/webhooks",
    "POST /api/identity/account-capabilities/grant",
    "POST /api/identity/account-capabilities/revoke",
    "POST /api/identity/accounts",
    "POST /api/identity/accounts/{accountId}/profile-reports",
    "POST /api/identity/accounts/{accountId}/shipping-addresses",
    "POST /api/identity/accounts/{accountId}/shipping-addresses/{shippingAddressId}/archive",
    "POST /api/identity/accounts/{accountId}/shipping-addresses/{shippingAddressId}/default",
    "POST /api/identity/accounts/{id}/badges",
    "POST /api/identity/accounts/{id}/close",
    "POST /api/identity/accounts/{id}/reactivate",
    "POST /api/identity/accounts/{id}/suspend",
    "POST /api/identity/admin/consents/{policyKey}/activate",
    "POST /api/identity/admin/consents/{policyKey}/deactivate",
    "POST /api/identity/api-keys",
    "POST /api/identity/api-keys/{id}/revoke",
    "POST /api/identity/api-keys/{id}/rotate",
    "POST /api/identity/consents/agreements/accept",
    "POST /api/identity/consents/terms-of-service/accept",
    "POST /api/identity/consents/{id}/withdraw",
    "POST /api/identity/invitations",
    "POST /api/identity/invitations/{id}/cancel",
    "POST /api/identity/invitations/{id}/decline",
    "POST /api/identity/invitations/{id}/resend",
    "POST /api/identity/memberships",
    "POST /api/identity/memberships/{id}/reinstate",
    "POST /api/identity/memberships/{id}/revoke",
    "POST /api/identity/users",
    "POST /api/identity/users/{id}/auth-methods",
    "POST /api/identity/users/{id}/contact-methods",
    "POST /api/identity/users/{id}/contact-methods/{contactMethodId}/verify",
    "POST /api/identity/users/{id}/reactivate",
    "POST /api/identity/users/{id}/suspend",
    "POST /api/inventory/channel-skus/tcgplayer/confirm-printings",
    "POST /api/inventory/channel-skus/tcgplayer/form",
    "POST /api/inventory/channel-skus/tcgplayer/{skuId}/answer",
    "POST /api/inventory/channel-skus/tcgplayer/{skuId}/ignore",
    "POST /api/inventory/channel-skus/tcgplayer/{skuId}/start-over",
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
    "POST /api/inventory/items/{id}/slab-correction",
    "POST /api/inventory/items/{id}/slab-correction/draft",
    "POST /api/inventory/recovered-items/{id}/actions",
    "POST /api/inventory/restock-decisions/{id}/decision",
    "POST /api/inventory/stock-intake",
    "POST /api/inventory/stock-intake/cost-preview",
    "POST /api/inventory/storage-locations",
    "POST /api/inventory/switching-tools",
    "POST /api/inventory/switching-tools/activate",
    "POST /api/marketplace/account/bulk-reprice",
    "POST /api/marketplace/account/bulk-reprice/jobs/{jobId}/cancel",
    "POST /api/marketplace/account/cart",
    "POST /api/marketplace/account/cart/bulk",
    "POST /api/marketplace/account/cart/commands",
    "POST /api/marketplace/account/cart/readiness",
    "POST /api/marketplace/account/cart/{lineId}/fulfillment",
    "POST /api/marketplace/account/cart/{lineId}/quantity",
    "POST /api/marketplace/account/cart/{lineId}/remove",
    "POST /api/marketplace/account/checkout-sessions",
    "POST /api/marketplace/account/checkout-sessions/{sessionId}/authenticity-check-opt-in",
    "POST /api/marketplace/account/checkout-sessions/{sessionId}/cancel",
    "POST /api/marketplace/account/checkout-sessions/{sessionId}/fulfillment-preview",
    "POST /api/marketplace/account/checkout-sessions/{sessionId}/optimization-goal",
    "POST /api/marketplace/account/checkout-sessions/{sessionId}/shipping-address",
    "POST /api/marketplace/account/checkout-sessions/{sessionId}/shipping-option",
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
    "POST /api/marketplace/account/payment-methods/{instrumentId}/default",
    "POST /api/marketplace/account/pricing-health/{policyId}/apply-goal",
    "POST /api/marketplace/account/pricing-health/{policyId}/compare",
    "POST /api/marketplace/account/pricing-health/{policyId}/compute",
    "POST /api/marketplace/account/product-alert-intents/{id}/claim",
    "POST /api/marketplace/account/product-alerts",
    "POST /api/marketplace/account/product-alerts/{id}/delete",
    "POST /api/marketplace/account/product-alerts/{id}/pause",
    "POST /api/marketplace/account/product-alerts/{id}/resume",
    "POST /api/marketplace/account/purchases/checkout",
    "POST /api/marketplace/account/purchases/checkout/preview",
    "POST /api/marketplace/account/purchases/{id}/cancel",
    "POST /api/marketplace/account/purchases/{id}/cleanup-authority",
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
    "POST /api/marketplace/account/sales/channel-picks/preview",
    "POST /api/marketplace/account/sales/channel-picks/session",
    "POST /api/marketplace/account/sales/channel-postage/batch",
    "POST /api/marketplace/account/sales/channel-postage/buy",
    "POST /api/marketplace/account/sales/channel-postage/check",
    "POST /api/marketplace/account/sales/channel-postage/documents",
    "POST /api/marketplace/account/sales/channel-postage/drop",
    "POST /api/marketplace/account/sales/channel-postage/labels",
    "POST /api/marketplace/account/sales/channel-postage/packages/ship",
    "POST /api/marketplace/account/sales/channel-postage/packages/{packageId}/pack",
    "POST /api/marketplace/account/sales/channel-postage/packages/{packageId}/write-back/{recordId}/retry",
    "POST /api/marketplace/account/sales/channel-postage/preview",
    "POST /api/marketplace/account/sales/channel-postage/ready",
    "POST /api/marketplace/account/sales/channel-postage/return-label",
    "POST /api/marketplace/account/sales/channel-postage/return-label/buy",
    "POST /api/marketplace/account/sales/channel-postage/return-label/check",
    "POST /api/marketplace/account/sales/channel-postage/return-label/find",
    "POST /api/marketplace/account/sales/channel-postage/return-label/review",
    "POST /api/marketplace/account/sales/channel-postage/return-label/void",
    "POST /api/marketplace/account/sales/channel-postage/ship-to",
    "POST /api/marketplace/account/sales/channel-postage/ship-to/correct",
    "POST /api/marketplace/account/sales/channel-postage/void",
    "POST /api/marketplace/account/sales/shipments/{id}/cancel",
    "POST /api/marketplace/account/sales/shipments/{id}/deliver",
    "POST /api/marketplace/account/sales/shipments/{id}/dispatch",
    "POST /api/marketplace/account/sales/shipments/{id}/exception",
    "POST /api/marketplace/account/sales/shipments/{id}/label/purchase",
    "POST /api/marketplace/account/sales/shipments/{id}/label/void",
    "POST /api/marketplace/account/sales/shipments/{id}/pack",
    "POST /api/marketplace/account/sales/shipments/{id}/packing/lines/{lineId}",
    "POST /api/marketplace/account/sales/shipments/{id}/packing/start",
    "POST /api/marketplace/account/sales/shipments/{id}/return",
    "POST /api/marketplace/account/sales/{id}/cancel",
    "POST /api/marketplace/account/sell-list",
    "POST /api/marketplace/account/sell-list/commands",
    "POST /api/marketplace/account/sell-list/confirm",
    "POST /api/marketplace/account/sell-list/readiness",
    "POST /api/marketplace/account/sell-list/{lineId}/remove",
    "POST /api/marketplace/account/unlisted-stock",
    "POST /api/marketplace/account/unlisted-stock/confirm",
    "POST /api/marketplace/account/unlisted-stock/prices",
    "POST /api/marketplace/admin/postage-policies",
    "POST /api/marketplace/admin/postage-policies/preview",
    "POST /api/marketplace/admin/postage-policies/{id}/activate",
    "POST /api/marketplace/admin/postage-policies/{id}/clone",
    "POST /api/marketplace/admin/postage-policies/{id}/retire",
    "POST /api/marketplace/google-shopping/diagnostics/refresh-jobs",
    "POST /api/marketplace/google-shopping/maintenance/sync-jobs",
    "POST /api/marketplace/google-shopping/sync-jobs",
    "POST /api/marketplace/guest/cart",
    "POST /api/marketplace/guest/cart/bulk",
    "POST /api/marketplace/guest/cart/commands",
    "POST /api/marketplace/guest/cart/merge-to-account",
    "POST /api/marketplace/guest/cart/readiness",
    "POST /api/marketplace/guest/cart/{lineId}/fulfillment",
    "POST /api/marketplace/guest/cart/{lineId}/quantity",
    "POST /api/marketplace/guest/cart/{lineId}/remove",
    "POST /api/marketplace/guest/listing-draft-intents",
    "POST /api/marketplace/guest/product-alert-intents",
    "POST /api/marketplace/guest/sell-list",
    "POST /api/marketplace/guest/sell-list/commands",
    "POST /api/marketplace/guest/sell-list/merge-to-account",
    "POST /api/marketplace/guest/sell-list/readiness",
    "POST /api/marketplace/guest/sell-list/{lineId}/remove",
    "POST /api/marketplace/listing-evidence-policy/documents/{id}/rollback-draft",
    "POST /api/marketplace/listing-evidence-policy/drafts",
    "POST /api/marketplace/listing-evidence-policy/drafts/{id}/activate",
    "POST /api/marketplace/listing-evidence-policy/drafts/{id}/reject",
    "POST /api/marketplace/listing-evidence-policy/drafts/{id}/validate",
    "POST /api/marketplace/listing-gate-policy",
    "POST /api/marketplace/listings/{id}/report",
    "POST /api/marketplace/operations/return-intake/unidentified",
    "POST /api/marketplace/operations/return-intake/unidentified/{unidentifiedPackageId}/reconcile",
    "POST /api/marketplace/operations/return-intake/{returnShipmentId}/complete",
    "POST /api/marketplace/operations/return-intake/{returnShipmentId}/corrections",
    "POST /api/marketplace/operations/seller-shipping-support",
    "POST /api/marketplace/policies/offer-payment-consent/activate",
    "POST /api/marketplace/reviews",
    "POST /api/marketplace/reviews/{id}/reply",
    "POST /api/marketplace/reviews/{id}/report",
    "POST /api/marketplace/reviews/{id}/update",
    "POST /api/marketplace/reviews/{id}/withdraw",
    "POST /api/marketplace/support-requests",
    "POST /api/marketplace/support-requests/ops/escalate-overdue",
    "POST /api/marketplace/support-requests/ops/{id}/cancel",
    "POST /api/marketplace/support-requests/ops/{id}/close",
    "POST /api/marketplace/support-requests/ops/{id}/escalate",
    "POST /api/marketplace/support-requests/ops/{id}/evidence",
    "POST /api/marketplace/support-requests/ops/{id}/remedies/{remedyId}/effects",
    "POST /api/marketplace/support-requests/ops/{id}/remedies/{remedyId}/effects/{effect}/override",
    "POST /api/marketplace/support-requests/ops/{id}/remedies/{remedyId}/effects/{effect}/retry",
    "POST /api/marketplace/support-requests/ops/{id}/remedy-corrections",
    "POST /api/marketplace/support-requests/ops/{id}/remedy-proposals",
    "POST /api/marketplace/support-requests/ops/{id}/remedy-proposals/approve",
    "POST /api/marketplace/support-requests/ops/{id}/remedy-proposals/preview",
    "POST /api/marketplace/support-requests/ops/{id}/resolve",
    "POST /api/marketplace/support-requests/ops/{id}/responses",
    "POST /api/marketplace/support-requests/ops/{id}/return-delivery",
    "POST /api/marketplace/support-requests/ops/{id}/return-refund/release",
    "POST /api/marketplace/support-requests/{id}/cancel",
    "POST /api/marketplace/support-requests/{id}/close",
    "POST /api/marketplace/support-requests/{id}/escalate",
    "POST /api/marketplace/support-requests/{id}/evidence",
    "POST /api/marketplace/support-requests/{id}/offers/{offerId}/accept",
    "POST /api/marketplace/support-requests/{id}/offers/{offerId}/decline",
    "POST /api/marketplace/support-requests/{id}/resolve",
    "POST /api/marketplace/support-requests/{id}/responses",
    "POST /api/marketplace/support-requests/{id}/return-condition-dispute",
    "POST /api/marketplace/terms/public-standard/listing-preview",
    "POST /api/notifications/center/read-all",
    "POST /api/notifications/center/{deliveryId}/read",
    "POST /api/notifications/preferences/{key}",
    "POST /api/platform/policy-console/{policyKey}/revisions",
    "POST /api/platform/projections/groups/{contextName}/rebuild",
    "POST /api/platform/projections/groups/{contextName}/{projectionName}/rebuild",
    "POST /api/platform/projections/operations/{operationId}/cancel",
    "POST /api/platform/projections/refresh",
    "POST /api/platform/projections/refresh-checkpoint",
    "POST /api/platform/projections/{projectionKey}/blocked-streams/{streamId}/retry",
    "POST /api/platform/public-doc-reviews/{locale}/{articleSlug}/{policyKey}/confirm",
    "POST /api/platform/rate-limit-policy",
    "POST /api/platform/support-deadline-policy",
    "POST /api/public-presence/admin/promo-bar-messages",
    "POST /api/public-presence/admin/promo-bar-messages/{messageId}/activate",
    "POST /api/public-presence/admin/promo-bar-messages/{messageId}/deactivate",
    "POST /api/public-presence/admin/waitlist/referral-link/provision",
    "POST /api/public-presence/admin/waitlist/waves/{waveNumber}/admit",
    "POST /api/public-presence/analytics/waitlist",
    "POST /api/public-presence/waitlist",
    "POST /api/public-presence/waitlist/emails",
    "POST /api/public-presence/waitlist/{signupId}/cohort-quality",
    "POST /api/public/catalog/operator-session/catalog-observations/tcgplayer-sealed-products",
    "POST /api/public/catalog/operator-session/scope-observations/tcgplayer-set-names",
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
    "POST /api/settlement/wallet/prepaid/funding-refund-attention/{fundingId}/{index}/acknowledge",
    "POST /api/settlement/wallet/prepaid/kept-facts/{eventId}/return",
    "POST /api/settlement/wallet/prepaid/kept-facts/{eventId}/set-aside",
    "POST /channel-connector/oauth/connections/{id}/claim",
    "POST /channel-connector/oauth/connections/{id}/ingest",
    "POST /channel-connector/oauth/connections/{id}/report",
    "POST /channel-connector/oauth/register",
    "POST /channel-connector/oauth/revoke",
    "POST /channel-connector/oauth/token",
    "POST /mcp",
    "PUT /api/catalog/blueprints/{id}",
    "PUT /api/catalog/blueprints/{id}/dimensions",
    "PUT /api/catalog/blueprints/{id}/fields",
    "PUT /api/catalog/blueprints/{id}/product-resolution-rules",
    "PUT /api/catalog/categories/{id}",
    "PUT /api/catalog/components/{id}",
    "PUT /api/catalog/dimensions/{id}",
    "PUT /api/catalog/dimensions/{id}/options/order",
    "PUT /api/catalog/dimensions/{id}/options/{optionId}",
    "PUT /api/catalog/display-templates/{id}",
    "PUT /api/catalog/fields/{id}",
    "PUT /api/catalog/items/{id}/external-catalog-item-references/{providerKey}/{externalKey}",
    "PUT /api/catalog/items/{id}/external-product-references/{providerKey}/{externalKey}",
    "PUT /api/catalog/items/{id}/fields/{fieldId}",
    "PUT /api/catalog/items/{id}/gtins/{gtin}",
    "PUT /api/catalog/items/{id}/image-fallback",
    "PUT /api/catalog/items/{id}/image-urls",
    "PUT /api/catalog/items/{id}/metadata",
    "PUT /api/catalog/items/{id}/tags",
    "PUT /api/catalog/product-contents/containers/{id}",
    "PUT /api/catalog/product-measure-profiles/{id}",
    "PUT /api/catalog/reference-records/{id}",
    "PUT /api/catalog/reference-types/{id}",
    "PUT /api/channels/publication/{connectionId}/settings",
    "PUT /api/channels/publication/{connectionId}/shipped-message",
    "PUT /api/channels/sale-earnings/stamp-cost",
    "PUT /api/commercial-terms/agreements/{id}",
    "PUT /api/commercial-terms/authenticity-fee/{id}",
    "PUT /api/commercial-terms/checkout-processing-fee/{id}",
    "PUT /api/commercial-terms/schedules/{id}",
    "PUT /api/identity/accounts/{accountId}/shipping-addresses/{shippingAddressId}",
    "PUT /api/identity/accounts/{id}",
    "PUT /api/identity/memberships/{id}/role",
    "PUT /api/identity/preferences",
    "PUT /api/identity/users/{id}",
    "PUT /api/inventory/items/{itemId}/channel-stock-allocation",
    "PUT /api/marketplace/account/sales/channel-shipping-preferences",
    "PUT /api/marketplace/account/seller-shipping-setup",
    "PUT /api/marketplace/admin/postage-policies/{id}",
    "PUT /api/marketplace/guest/seller-shipping-setup",
    "PUT /api/marketplace/listing-gate-policy/{id}",
    "PUT /api/platform/rate-limit-policy/{id}",
    "PUT /api/platform/support-deadline-policy/{id}",
    "PUT /api/public-presence/admin/promo-bar-messages/{messageId}",
    "PUT /api/settlement/clearance-policy/{id}",
    "PUT /api/settlement/payout-bounds-policy/{id}",
];

/// The changes a preview's host leaves to the TypeScript API, though it answers their context. It makes every other one.
const NOT_IN_PREVIEWS: &[&str] = &[
    // Those of photos need a bucket and the program that draws them, and no preview gives the host either. Correcting
    // a graded card needs the bucket, for its photos go along. The others ask Stripe or check what it sent, and no
    // preview gives it a key. The connector's drill signs in in staging alone.
    "POST /api/auth/staging-persona-sign-in",
    "POST /api/inventory/items/{id}/slab-correction",
    "POST /api/inventory/items/{id}/slab-correction/draft",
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
    "POST /api/marketplace/operations/return-intake/evidence",
    "POST /api/marketplace/support-requests/participant-attempts/{attemptId}/attachments",
    "POST /api/marketplace/support-requests/{id}/attachments",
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
    // And this starts a payment after it has made the orders.
    "POST /api/marketplace/account/checkout-sessions/{sessionId}/confirm",
];

/// The tools of agents that previews leave to the TypeScript API although they are written here. A tool whose route
/// is not answered goes here with it.
const TOOLS_NOT_IN_PREVIEWS: &[&str] = &[
    // Without `catalog-providers`.
    "catalog.confirm-scope-sync-batch",
    "catalog.create-scopes-from-proposals",
    "catalog.preview-scope-sync-batch",
    "catalog.run-provider-refresh",
    // Without the account at the carrier.
    "checkout.select-saved-address",
    "fulfillment.advance-shipment",
    "fulfillment.purchase-label",
    "fulfillment.void-label",
    // Without `seller-desk`.
    "marketplace.get-seller-attention-queue",
    // Without a key of this host's own at Stripe.
    "payments.confirm-payment-method-setup",
    "payments.start-payment-method-setup",
    "settlement.create-payout-onboarding-link",
    "settlement.refresh-readiness",
    "settlement.request-payout",
];

/// Those that staging leaves besides.
const TOOLS_NOT_IN_STAGING: &[&str] = &[
    // With `auth:writes`.
    "auth.revoke-session",
    "auth.switch-session-account",
    // With `auth:writes`, which sends the link.
    "identity.create-and-send-invitation",
    "identity.resend-and-send-invitation",
];

/// The tools staging answers natively that change something or tell what not everybody may know. A tool whose route is
/// native already would be answered with its release, so it goes here, or its route into the exceptions, when that was
/// decided.
const RISKY_TOOLS_IN_STAGING: &[&str] = &[
    "catalog.archive-blueprint",
    "catalog.archive-category",
    "catalog.archive-item",
    "catalog.archive-product-measure-profile",
    "catalog.assign-blueprint",
    "catalog.assign-category",
    "catalog.attach-component",
    "catalog.cancel-merge-candidate-bulk-job",
    "catalog.cancel-scope-sync-batch",
    "catalog.clear-field-value",
    "catalog.clear-image-fallback",
    "catalog.confirm-bulk-blueprint-lifecycle",
    "catalog.confirm-bulk-catalog-item-edit",
    "catalog.confirm-bulk-catalog-item-lifecycle",
    "catalog.confirm-bulk-category-lifecycle",
    "catalog.confirm-bulk-publish-catalog-items",
    "catalog.create-blueprint",
    "catalog.create-category",
    "catalog.create-item",
    "catalog.create-product-measure-profile",
    "catalog.create-reference-record",
    "catalog.deprecate-blueprint",
    "catalog.deprecate-category",
    "catalog.detach-component",
    "catalog.detach-promotion-target-reference",
    "catalog.link-external-catalog-item-reference",
    "catalog.link-external-product-reference",
    "catalog.pause-provider-refresh",
    "catalog.propose-scope-mapping",
    "catalog.publish-blueprint",
    "catalog.publish-category",
    "catalog.publish-item",
    "catalog.publish-reference-record",
    "catalog.remove-category",
    "catalog.remove-draft-item",
    "catalog.replace-product-contents",
    "catalog.resume-provider-refresh",
    "catalog.resume-scope-sync-batch",
    "catalog.retry-scope-sync-unit",
    "catalog.review-scope-mappings",
    "catalog.revise-blueprint",
    "catalog.revise-category",
    "catalog.revise-item-metadata",
    "catalog.revise-product-measure-profile",
    "catalog.set-blueprint-dimensions",
    "catalog.set-blueprint-fields",
    "catalog.set-blueprint-product-resolution-rules",
    "catalog.set-field-value",
    "catalog.set-image-fallback",
    "catalog.set-image-urls",
    "catalog.set-tags",
    "catalog.unlink-external-catalog-item-reference",
    "catalog.unlink-external-product-reference",
    "checkout.add-cart-line",
    "checkout.cancel-session",
    "checkout.remove-cart-line",
    "checkout.update-cart-line",
    "discovery.enqueue-google-shopping-diagnostics-refresh",
    "discovery.enqueue-google-shopping-dry-run-full-sync",
    "discovery.enqueue-google-shopping-dry-run-maintenance-sync",
    "fulfillment.cancel-shipment",
    "fulfillment.complete-return-intake",
    "fulfillment.correct-return-intake",
    "fulfillment.dispatch-shipment",
    "fulfillment.raise-shipment-exception",
    "fulfillment.reconcile-unidentified-return-package",
    "fulfillment.record-unidentified-return-package",
    "fulfillment.update-channel-shipping-preferences",
    "identity.add-user-contact-method",
    "identity.assign-account-badge",
    "identity.cancel-invitation",
    "identity.change-membership-role",
    "identity.close-account",
    "identity.create-invitation",
    "identity.decline-invitation",
    "identity.disable-user-auth-method",
    "identity.enable-user-auth-method",
    "identity.reactivate-account",
    "identity.reactivate-user",
    "identity.reinstate-membership",
    "identity.remove-account-badge",
    "identity.resend-invitation",
    "identity.revoke-api-key",
    "identity.revoke-membership",
    "identity.suspend-account",
    "identity.suspend-user",
    "identity.update-account-profile",
    "identity.update-user-profile",
    "identity.verify-user-contact-method",
    "inventory.add-stock",
    "inventory.adjust-item",
    "inventory.commit-import-batch",
    "inventory.complete-recovered-item-authenticity-review",
    "inventory.correct-recovered-item-source",
    "inventory.create-import-batch",
    "inventory.decide-recovered-item-disposition",
    "inventory.identify-recovered-item",
    "inventory.inspect-recovered-item",
    "inventory.merge-recovered-item",
    "inventory.record-recovered-item-disposition-authority",
    "inventory.record-recovered-item-value",
    "inventory.require-recovered-item-authenticity-review",
    "marketplace.accept-offer",
    "marketplace.activate-listing-evidence-policy-draft",
    "marketplace.confirm-unlisted-stock-listings",
    "marketplace.counter-offer",
    "marketplace.create-listing",
    "marketplace.create-listing-evidence-policy-draft",
    "marketplace.create-listing-evidence-policy-rollback-draft",
    "marketplace.decline-offer",
    "marketplace.publish-listing",
    "marketplace.reject-listing-evidence-policy-draft",
    "marketplace.set-unlisted-stock-prices",
    "marketplace.start-unlisted-stock-review",
    "marketplace.submit-offer",
    "marketplace.unpublish-listing",
    "marketplace.update-listing-price",
    "marketplace.update-offer-price",
    "marketplace.validate-listing-evidence-policy-draft",
    "ordering.activate-postage-policy",
    "ordering.clone-postage-policy",
    "ordering.create-postage-policy",
    "ordering.retire-postage-policy",
    "ordering.revise-postage-policy",
    "settlement.release-support-hold",
    "settlement.return-kept-funding-facts",
    "settlement.set-aside-kept-funding-fact",
];

/// The reads production answers natively, by context. A context's next read reaches production with the
/// release that has it, so it goes here, or into `nativeApiProductionExcept` of
/// `scripts/render-platform-helm-values.mjs` until it was in staging for a while.
const PRODUCTION_READS: &[(&str, &[&str])] = &[
    (
        "catalog",
        &[
            "/api/catalog/alias-review",
            "/api/catalog/blueprints",
            "/api/catalog/blueprints/{id}",
            "/api/catalog/bulk-authoring-jobs/active",
            "/api/catalog/bulk-authoring-jobs/{jobId}",
            "/api/catalog/categories",
            "/api/catalog/categories/{id}",
            "/api/catalog/components",
            "/api/catalog/components/{id}",
            "/api/catalog/dimensions",
            "/api/catalog/dimensions/{id}",
            "/api/catalog/display-templates",
            "/api/catalog/display-templates/{id}",
            "/api/catalog/fields",
            "/api/catalog/fields/{id}",
            "/api/catalog/items",
            "/api/catalog/items/gtin-lookup/{gtin}",
            "/api/catalog/items/{id}",
            "/api/catalog/product-contents/contained/{id}",
            "/api/catalog/product-contents/containers/{id}",
            "/api/catalog/product-contents/containers/{id}/authoring",
            "/api/catalog/product-contents/content-types",
            "/api/catalog/product-contents/inclusion-policies",
            "/api/catalog/product-measure-profiles",
            "/api/catalog/provider-scope-discovery/canonical-scope-record-proposals",
            "/api/catalog/provider-scope-discovery/refresh-schedule",
            "/api/catalog/provider-scope-discovery/scope-observations",
            "/api/catalog/provider-scope-mappings/coverage/{scopeRecordId}",
            "/api/catalog/provider-scope-mappings/inbox",
            "/api/catalog/reference-records",
            "/api/catalog/reference-records/{id}",
            "/api/catalog/reference-types",
            "/api/catalog/reference-types/{id}",
            "/api/catalog/scope-records",
            "/api/catalog/scope-records/{id}",
            "/api/catalog/scope-records/{id}/journey",
            "/api/catalog/scope-sync-batches/{batchId}",
            "/api/catalog/source-observations",
            "/api/catalog/source-observations/bulk-jobs/active",
            "/api/catalog/source-observations/bulk-jobs/{jobId}",
            "/api/catalog/source-observations/bulk-jobs/{jobId}/outcome",
            "/api/catalog/source-observations/catalog-sync-scope/runs/{syncRunId}",
            "/api/catalog/source-observations/integration-jobs/active",
            "/api/catalog/source-observations/integration-jobs/{jobId}",
            "/api/catalog/source-observations/merge-candidate-bulk-jobs/failed",
            "/api/catalog/source-observations/merge-candidates",
            "/api/catalog/source-observations/provider-profiles",
            "/api/catalog/source-observations/provider-profiles/{providerKey}/{profileVersion}/lifecycle-impact",
            "/api/catalog/source-observations/scopes/{scopeRecordId}/promotion",
            "/api/catalog/source-observations/{id}",
            "/api/catalog/source-observations/{id}/evidence",
        ],
    ),
    (
        "channels",
        &[
            "/api/channels/connections",
            "/api/channels/connections/providers",
            "/api/channels/connections/sync/holds",
            "/api/channels/connections/{connectionId}/attention",
            "/api/channels/connections/{connectionId}/automatic-sales",
            "/api/channels/connections/{connectionId}/drift",
            "/api/channels/connections/{connectionId}/listing-differences",
            "/api/channels/connections/{connectionId}/outbound-operations",
            "/api/channels/connections/{id}",
            "/api/channels/connections/{id}/market-coverage",
            "/api/channels/order-history",
            "/api/channels/publication",
            "/api/channels/publication/{connectionId}",
            "/api/channels/sale-earnings",
        ],
    ),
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
        "fulfillment",
        &[
            "/api/marketplace/account/sales/channel-picks/ready",
            "/api/marketplace/account/sales/channel-shipping-preferences",
            "/api/marketplace/account/sales/shipments",
            "/api/marketplace/account/sales/shipments/command-center",
            "/api/marketplace/account/sales/shipments/packing-slips",
            "/api/marketplace/account/sales/shipments/{id}",
            "/api/marketplace/account/sales/shipments/{id}/mutation-recovery",
            "/api/marketplace/account/seller-shipping-setup",
            "/api/marketplace/account/shipments",
            "/api/marketplace/account/shipments/{id}",
            "/api/marketplace/guest/seller-shipping-setup",
            "/api/marketplace/operations/accounts/{accountId}/seller-shipping-support",
            "/api/marketplace/operations/accounts/{accountId}/unshipped-orders",
            "/api/marketplace/operations/return-intake",
            "/api/marketplace/operations/return-intake/resolve",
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
            "/api/identity/consents/agreements",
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
        "pricing",
        &[
            "/api/marketplace/account/bulk-reprice",
            "/api/marketplace/account/bulk-reprice/jobs/{jobId}",
            "/api/marketplace/account/bulk-reprice/jobs/{jobId}/results.csv",
            "/api/marketplace/account/bulk-reprice/template.csv",
            "/api/marketplace/account/pricing-health",
            "/api/marketplace/account/recommendation-jobs/{jobId}",
            "/api/marketplace/account/recommendations",
            "/api/marketplace/account/recommendations/{id}",
            "/api/marketplace/account/repricing-policies",
            "/api/marketplace/account/repricing-policies/attention-summary",
            "/api/marketplace/account/repricing-policies/authoring-prerequisites",
            "/api/marketplace/account/repricing-policies/budget",
            "/api/marketplace/account/repricing-policies/categories",
            "/api/marketplace/account/repricing-policies/configuration-requests",
            "/api/marketplace/account/repricing-policies/dry-runs",
            "/api/marketplace/account/repricing-policies/dry-runs/{dryRunId}",
            "/api/marketplace/account/repricing-policies/dry-runs/{dryRunId}/traces",
            "/api/marketplace/account/repricing-policies/halt",
            "/api/marketplace/account/repricing-policies/{policyId}",
            "/api/marketplace/account/repricing-policies/{policyId}/activity",
            "/api/marketplace/market-rollups/{catalogItemId}/{productId}/series",
            "/api/marketplace/market-rollups/{catalogItemId}/{productId}/stats",
            "/api/marketplace/public/market-pages",
            "/api/marketplace/public/market-pages/{slug}",
        ],
    ),
    (
        "public-presence",
        &[
            "/api/public-presence/admin/promo-bar-messages",
            "/api/public-presence/admin/waitlist",
            "/api/public-presence/admin/waitlist/campaign-analytics",
            "/api/public-presence/admin/waitlist/export",
            "/api/public-presence/admin/waitlist/metrics",
            "/api/public-presence/policy-values",
            "/api/public-presence/promo-bar-messages",
            "/api/public-presence/waitlist/count",
            "/api/public-presence/waitlist/{signupId}/referral-summary",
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

/// The platform's own database, which also turns open streams on where the limiter does not keep them away.
const CONTROL: &str = "PLATFORM_CONTROL_DATABASE_URL";

fn is_given_control(values: &str) -> bool {
    let named = format!("- \"{CONTROL}\"");
    values.lines().any(|line| line.trim() == named)
}

/// How a host is told of the bucket of listings' photos, which takes more than any text.
const PHOTO_STORAGE: &str = "MARKETPLACE_LISTING_PHOTO_STORAGE_KIND";
const PHOTO_BASE: &str = "MARKETPLACE_LISTING_PHOTO_PUBLIC_BASE_URL";
const PHOTO_ENDPOINT: &str = "MARKETPLACE_LISTING_PHOTO_S3_ENDPOINT";

/// The public keys the business signs with, which a preview is told in so many words.
const SIGNING_KEYS: &str = "UCP_BUSINESS_SIGNING_PUBLIC_JWKS";

/// What decides whether the Catalog's promotions run, and with it who answers them.
fn is_control(name: &str) -> bool {
    name.starts_with("CATALOG_INTEGRATION_")
}

/// What eBay's two mounts read. A host checks it when it starts, so a made-up text will not do, and no route of theirs
/// goes anywhere else without it.
fn is_of_ebay(name: &str) -> bool {
    name.starts_with("EBAY_") || name == "CHANNELS_CREDENTIAL_KEYRING_JSON"
}

/// A setting as the environment or the chart writes it for the TypeScript API and the worker, which is the same.
fn charted(values: &str, name: &str) -> Option<String> {
    let given = || {
        let entry = format!("- name: \"{name}\"\n        value: \"");
        let mut said = CHART
            .split(&entry)
            .skip(1)
            .filter_map(|rest| rest.split('"').next());
        let value = said.next()?;
        assert!(said.all(|other| other == value), "{name} differs");
        Some(value.to_owned())
    };
    setting(values, name).or_else(given)
}

/// Whether the chart gives this host a setting of the TypeScript API.
fn is_given(values: &str, name: &str) -> bool {
    let (_, named) = values.split_once("componentEnv:\n").unwrap();
    let mut names = named
        .lines()
        .map_while(|line| line.trim().strip_prefix("- \"")?.strip_suffix('"'));
    names.any(|given| given == name)
}

/// How a host with these values starts. Every context's database has one address here, whether or not the chart gives
/// it one, and the platform's own only where the chart does.
fn configured(values: &str) -> Config {
    lacking(values, "")
}

/// The same where somebody has not given the environment one of its settings.
fn lacking(values: &str, absent: &str) -> Config {
    // The chart tells it to a host that makes Auth's changes.
    let is_named = |list: &str, one: &str| {
        setting(values, list).is_some_and(|said| said.split(',').any(|it| it.trim() == one))
    };
    let has_drill = values.contains(VERIFIER)
        && is_named("PLATFORM_API_NATIVE_CONTEXTS", "auth")
        && !is_named("PLATFORM_API_NATIVE_EXCEPT", "auth:writes");
    let var = |name: &str| match name {
        "PLATFORM_API_NATIVE_CONTEXTS" | "PLATFORM_API_NATIVE_EXCEPT" => setting(values, name),
        CONTROL if is_given_control(values) => {
            Some("postgresql://nobody@localhost:1/control".into())
        }
        "PLATFORM_API_UPSTREAM" => Some("http://localhost:8081".into()),
        "HOSTS" => Some("localhost".into()),
        "DATABASE_URL" => Some("postgresql://nobody@localhost:1/none".into()),
        "REALTIME_STREAM_LIMITER" => charted(values, name),
        // Set where the connector's drill signs in, and no host starts with it that is not staging's.
        VERIFIER => has_drill.then(|| "0".repeat(64)),
        "DEPLOYMENT_ENVIRONMENT" if has_drill => Some("staging".into()),
        PHOTO_STORAGE => is_given(values, name).then(|| "s3".into()),
        PHOTO_BASE | PHOTO_ENDPOINT => is_given(values, name).then(|| "https://localhost".into()),
        // No environment has a key that the business signs with, and a host starts on no other text than keys.
        SIGNING_KEYS => {
            setting(values, name).or_else(|| is_given(values, name).then(|| "[]".into()))
        }
        // The host leaves the search to the TypeScript API over a number that it cannot read.
        _ if is_control(name) || name.starts_with("DISCOVERY_") => charted(values, name),
        _ => None,
    };
    let settings = |name: &str| {
        let mut known = CONTEXTS.iter().flat_map(|context| context.settings);
        let is_one = known.any(|setting| setting.name == name);
        let is_one = is_one && !is_control(name) && !is_of_ebay(name);
        let is_one = is_one && name != VERIFIER && name != absent && is_given(values, name);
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
fn the_connectors_drill_signs_in_in_staging_alone() {
    let told = [STAGING, PREVIEW, PRODUCTION].map(|values| values.contains(VERIFIER));
    assert_eq!(told, [true, false, false]);
}

/// Only staging's host is given an application at eBay, its sandbox's. Nobody signs in there through this host yet, or sets
/// up their shipping.
#[test]
fn staging_alone_answers_for_ebay_and_asks_it_only_whose_key_a_notice_has() {
    let of = |values| -> Vec<_> {
        let all = owned(values).into_iter();
        all.filter(|(name, _)| name.starts_with("ebay-")).collect()
    };
    assert!(of(PREVIEW).is_empty() && of(PRODUCTION).is_empty());
    let paths: Vec<_> = of(STAGING)
        .into_iter()
        .flat_map(|(_, rules)| rules)
        .map(|rule| rule.path)
        .collect();
    assert!(paths.contains(&"/api/channels-webhooks/ebay/account-deletion"));
    assert!(paths.contains(&"/api/channels/ebay/consent"));
    for asked in ["/start", "/callback", "/declined", "/setup"] {
        assert!(!paths.iter().any(|path| path.ends_with(asked)), "{asked}");
    }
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
    let mut kept = NOT_IN_PREVIEWS.to_vec();
    kept.sort_unstable();
    assert_eq!(left, kept);
}

#[test]
fn a_read_is_native_in_production_only_where_that_was_decided() {
    let decided: Vec<_> = PRODUCTION_READS
        .iter()
        .map(|&(name, paths)| (name, paths.to_vec()))
        .collect();
    assert_eq!(reads(PRODUCTION), decided);
}

/// Staging signs nobody in here. Signing in with another company begins and ends with a `GET`, so what leaves the
/// changes to the TypeScript API does not cover it.
#[test]
fn staging_reads_who_somebody_is_and_signs_nobody_in() {
    let all = reads(STAGING);
    let (_, auth) = all.iter().find(|(name, _)| *name == "auth").unwrap();
    assert_eq!(
        auth,
        &[
            "/api/auth/admin/session",
            "/api/auth/guest-checkout/contact",
            "/api/auth/passkeys",
            "/api/auth/password",
            "/api/auth/session",
            "/api/auth/sessions",
            "/api/auth/sessions/{id}",
            "/api/auth/social/providers",
        ],
    );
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

/// So that a context this host gains is tried in the browser suites that it answers alone.
#[test]
fn the_development_stack_knows_every_context() {
    let listed = include_str!("../../../../scripts/dev-native-api.mjs")
        .split_once("export const contextsInNoPreview = [")
        .and_then(|(_, rest)| rest.split_once("];"))
        .expect("the list")
        .0
        .replace("healthContext", "\"platform-health\"");
    let mut known: Vec<_> = listed.split('"').skip(1).step_by(2).collect();
    let previews = setting(PREVIEW, "PLATFORM_API_NATIVE_CONTEXTS").expect("previews name some");
    known.extend(previews.split(','));
    known.sort_unstable();
    let mut all: Vec<_> = CONTEXTS.iter().map(|one| one.mount.name).collect();
    all.sort_unstable();
    assert_eq!(known, all);
}

#[test]
fn production_makes_no_change_natively() {
    assert_eq!(changes(PRODUCTION), [""; 0]);
}

/// A context that reads the platform's own database brings its setting along, and that alone would turn streams on.
/// Staging and previews count the calls of agents' tools there, and previews their open streams.
#[test]
fn production_counts_nothing_natively() {
    for values in [STAGING, PREVIEW] {
        assert!(configured(values).streams.is_some());
    }
    assert!(configured(PRODUCTION).streams.is_none());
    // Only changes read it, and production makes none.
    assert!(!is_given_control(PRODUCTION));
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

/// Calls of agents' tools are counted where streams are, so a host that answers those would answer these too.
#[test]
fn only_previews_answer_with_streams() {
    for (values, all) in [(STAGING, 0), (PREVIEW, ROUTES.len()), (PRODUCTION, 0)] {
        let config = configured(values);
        let rules = config.ownership.answered();
        let streams = rules.filter(|rule| ROUTES.contains(&rule.path));
        assert_eq!(streams.count(), all);
    }
}

/// The tools that do more than read what is harmless, by what their contexts say.
fn risky() -> Vec<String> {
    let catalog: Value = serde_json::from_str(TOOLS).unwrap();
    let services = catalog["services"].as_array().unwrap().iter();
    let tools = services.flat_map(|service| service["tools"].as_array().unwrap());
    let risky = tools.filter(|tool| tool["risk"] != "read");
    let names = risky.map(|tool| tool["name"].as_str().unwrap().to_owned());
    names.collect()
}

/// What a tool needs and a host lacks leaves the tool to the TypeScript API without a word, so it is said here.
#[tokio::test]
async fn agents_are_answered_by_every_tool_but_these() {
    let [answered, left] = called(&configured(PREVIEW)).unwrap();
    assert_eq!(left, TOOLS_NOT_IN_PREVIEWS);
    assert!(answered.len() > 200, "{}", answered.len());

    // Without the key of who knows what words mean, each tool that searches goes where the item search goes.
    let [fewer, left] = called(&lacking(PREVIEW, "VOYAGE_API_KEY")).unwrap();
    let went = left
        .iter()
        .filter(|name| !TOOLS_NOT_IN_PREVIEWS.contains(*name));
    assert!(
        went.eq([
            "discovery.get-chatgpt-product-feed",
            "discovery.search-market"
        ]
        .iter())
    );
    assert_eq!(fewer.len() + 2, answered.len());

    let [answered, left] = called(&configured(STAGING)).unwrap();
    let mut both = [TOOLS_NOT_IN_PREVIEWS, TOOLS_NOT_IN_STAGING].concat();
    both.sort_unstable();
    assert_eq!(left, both);
    let risky = risky();
    let careful = answered
        .into_iter()
        .filter(|name| risky.iter().any(|one| one == name));
    assert_eq!(careful.collect::<Vec<_>>(), RISKY_TOOLS_IN_STAGING);
    assert_eq!(called(&configured(PRODUCTION)), None);
}
