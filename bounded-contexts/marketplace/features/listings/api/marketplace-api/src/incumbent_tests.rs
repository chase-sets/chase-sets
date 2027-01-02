//! The TypeScript this crate follows, and what the context says about itself. When one of the
//! pinned parts changes, carry the change over, or see that nothing here depends on it, and then
//! take the hash the failure names.

use crate::{
    CONTEXT, agents, authored_text::Rejection, authoring, batch_changes, batch_prepare, batches,
    batches::sha256, commands, consent, drafts, evidence_policy, evidence_steps, gate, listing,
    listing_changes, listing_photo_changes, listing_photo_files, listing_reports, listings,
    offer_acceptance, offer_changes, offers, policy_changes, previews, public, reports, reviews,
    routes, seller_settings, time_away, unlisted, unlisted_changes,
};
use chase_sets_api_mounts::{Access, Refusals, Rule, Waits};
use chase_sets_marketplace_listing_runner::LISTING;
use http::Method;
use serde_json::Value;

const API: &str = include_str!("../../../../../api.ts");
const AGENTS: &str = include_str!("../../mcp.ts");
const CONSUMER: &str = include_str!("../../listing-consumer.ts");
const OFFER_AGENTS: &str = include_str!("../../../../offers/api/mcp.ts");
const OFFER_SHAPE: &str = include_str!("../../../../offers/api/response-shape.ts");
const REVIEW_AGENTS: &str = include_str!("../../../../reviews/api/mcp.ts");
const UNLISTED_AGENTS: &str = include_str!("../../../../unlisted-stock/api/mcp.ts");
const EVIDENCE_AGENTS: &str = include_str!("../../../../listing-evidence-policy/api/mcp.ts");
const CALLED: &str = include_str!("../../../../../../../infrastructure/platform-runtime/mcp.ts");
const INDEX: &str = include_str!("../../../../../index.ts");
const ROUTES: &str = include_str!("../../route.ts");
const PAGES: &str = include_str!("../../page-query.ts");
const ERRORS: &str = include_str!("../../listing-errors.ts");
const RUNTIME: &str = include_str!("../../runtime.ts");
const PHOTO_LINE: &str = include_str!("../../listing-photo-line.ts");
const PHOTO_BUDGET: &str = include_str!("../../../domain/evidence-governance.ts");
const REQUESTS: &str = include_str!("../../listing-request-error.ts");
const SHIPS_FROM: &str = include_str!("../../../domain/ship-from-address.ts");
const FEE_QUOTES: &str = include_str!("../../../../../support/runtime-support/fee-quotes.ts");
const QUERIES: &str = include_str!("../../../read-model/queries.ts");
const STORED_PHOTOS: &str = include_str!("../../../read-model/stored-photos.ts");
const RESOLVER: &str = include_str!("../../evidence-requirement-resolver.ts");
const TOLD: &str = include_str!("../../evidence-readiness.ts");
const READINESS: &str = include_str!("../../../domain/listing-evidence-readiness.ts");
const COVERAGE: &str = include_str!("../../../domain/evidence-coverage.ts");
const VALUES: &str = include_str!("../../../domain/public-values.ts");
const GALLERY: &str = include_str!("../../../domain/evidence-gallery.ts");
const DOMAIN: &str = include_str!("../../../domain/domain.ts");
const SOLD: &str = include_str!("../../../domain/evidence-snapshot.ts");
const PHOTO_VIEWS: &str = include_str!("../../../domain/photo-views.ts");
const SHOWN: &str = include_str!("../../../domain/active-listing-photos.ts");
const AWAY: &str = include_str!("../../../domain/seller-listing-availability.ts");
const CAPACITY: &str = include_str!("../../../domain/seller-order-capacity.ts");
const SHELF: &str = include_str!("../../../domain/inventory-listing-capacity.ts");
const FEE_LOCKS: &str = include_str!("../../../domain/fee-lock.ts");
const MADE: &str = include_str!("../../../read-model/created-listings.ts");
const REFUSALS: &str = include_str!("../../../ui/listing-error-contract.ts");
const TARGET_PRICE: &str = include_str!("../../../domain/target-price.ts");
const TARGETS: &str = include_str!("../../target-runtime.ts");
const QUESTION: &str = include_str!("../../target-validation.ts");
const RECOVERY: &str = include_str!("../../listing-recovery.ts");
const BATCHES: &str = include_str!("../../listing-batch.ts");
const ATTEMPTS: &str = include_str!("../../listing-attempt.ts");
const CONTRACTS: &str = include_str!("../../../ui/contracts.ts");
const ATTEMPT_CONTRACTS: &str = include_str!("../../../../mutation-recovery/domain/contracts.ts");
const POLICY: &str = include_str!("../../../../listing-evidence-policy/domain/policy.ts");
const POLICIES: &str = include_str!("../../../../listing-evidence-policy/api/runtime.ts");
const RESOLVED: &str =
    include_str!("../../../../../../../infrastructure/platform-policy/resolver.ts");
const DOCUMENTS: &str =
    include_str!("../../../../../../../infrastructure/platform-policy/queries.ts");
const STREAM: &str = include_str!("../../../../../../../contracts/event-core/complete-stream.ts");
const LISTS: &str =
    include_str!("../../../../../../../infrastructure/event-core-postgres/list-query.ts");
const REVIEW_API: &str = include_str!("../../../../reviews/api/http.ts");
const METRICS_API: &str = include_str!("../../../../seller-metrics/api/http.ts");
const OFFER_ROUTES: &str = include_str!("../../../../offers/api/route.ts");
const OFFER_ACCESS: &str = include_str!("../../../../offers/api/access.ts");
const OFFER_RUNTIME: &str = include_str!("../../../../offers/api/runtime.ts");
const OFFER_RESULTS: &str = include_str!("../../../../offers/api/attempt-result.ts");
const OFFER_ADMISSION: &str = include_str!("../../../../offers/api/lifecycle-admission.ts");
const OFFER_AUTHORITY: &str = include_str!("../../../../offers/api/managed-authority.ts");
const OFFER_DOMAIN: &str = include_str!("../../../../offers/domain/domain.ts");
const OFFER_CONTROLS: &str = include_str!("../../../../offers/domain/offer-seller-controls.ts");
const OFFER_ABUSE: &str = include_str!("../../../../offers/domain/offer-abuse-policy.ts");
const OFFER_VERSIONS: &str = include_str!("../../../../offers/domain/versioning.ts");
const OFFER_ERRORS: &str = include_str!("../../../../offers/domain/offer-error.ts");
const HOST_ADMISSION: &str =
    include_str!("../../../../../../../deployables/platform-api/src/offer-lifecycle-admission.ts");
const WITHHELD: &str = include_str!("../../../../../../../contracts/auth-context/index.ts");
const ADDRESSES: &str =
    include_str!("../../../../../../../contracts/primitives/address-snapshot.ts");
const OFFER_POLICY_ROUTES: &str = include_str!("../../../../offer-policy/api/route.ts");
const OFFER_PAYMENT_ROUTES: &str =
    include_str!("../../../../offer-payment-authorization/api/route.ts");
const CONSENT_ROUTES: &str =
    include_str!("../../../../offer-payment-consent/api/activation-route.ts");
const ATTEMPT_ROUTES: &str = include_str!("../../../../mutation-recovery/api/route.ts");
const ATTEMPT_CLIENT: &str = include_str!("../../../../mutation-recovery/api/client.ts");
const CLIENT: &str = include_str!("../../../../../client.ts");
const DESK_ROUTES: &str = include_str!("../../../../seller-desk/api/route.ts");
const UNLISTED_ROUTES: &str = include_str!("../../../../unlisted-stock/api/route.ts");
const UNLISTED: &str = include_str!("../../../../unlisted-stock/api/runtime.ts");
const REPORT_ROUTES: &str = include_str!("../../../../reports/api/route.ts");
const SERVICES: &str = include_str!("../../../../../support/runtime-support/services.ts");
const GATE_ROUTES: &str = include_str!("../../listing-gate-policy-route.ts");
const GATE_POLICY: &str = include_str!("../../../domain/listing-gate-policy.ts");
const EVIDENCE_POLICY_ROUTES: &str =
    include_str!("../../../../listing-evidence-policy/api/route.ts");
const REVIEW_ROUTES: &str = include_str!("../../../../reviews/api/route.ts");
const REVIEW_QUERIES: &str = include_str!("../../../../reviews/read-model/queries.ts");
const REVIEW_RUNTIME: &str = include_str!("../../../../reviews/api/runtime.ts");
const REVIEW_DOMAIN: &str = include_str!("../../../../reviews/domain/domain.ts");
const REVIEW_COMMON: &str = include_str!("../../../../reviews/domain/common.ts");
const REQUEST_FIELDS: &str = include_str!("../../../../../support/request-support/json-body.ts");
const REVIEW_SCORING: &str = include_str!("../../../../reviews/domain/review-scoring.ts");
const REVIEW_FACTS: &str =
    include_str!("../../../../../../../contracts/event-core/review-scoring-facts.ts");
const REPLY_RESULTS: &str = include_str!("../../../../reviews/api/attempt-result.ts");
const SAFEGUARD: &str = include_str!("../../../../reviews/domain/authored-text-safeguard.ts");
const SAFE_WORDS: &str = include_str!("../../../../reviews/ui/authored-text-recovery.ts");
const ATTEMPT: &str = include_str!("../../../../mutation-recovery/api/attempt.ts");
const OUTCOMES: &str = include_str!("../../../../mutation-recovery/api/review-report-outcome.ts");
const RECEIPT: &str = include_str!("../../../../mutation-recovery/api/receipt.ts");
const REPORTS: &str = include_str!("../../../../reports/api/runtime.ts");
const REPORT: &str = include_str!("../../../../reports/domain/domain.ts");
const REPORT_POLICY: &str =
    include_str!("../../../../reports/domain/listing-report-auto-unlist-policy.ts");
const PACE_POLICY: &str = include_str!("../../../domain/bulk-price-update-policy.ts");
const REPORT_FACT: &str = include_str!("../../../../reports/api/attempt-result.ts");
const REPORTER: &str = include_str!("../../../../reports/api/reporter.ts");
const REVIEW_WORDS: &str =
    include_str!("../../../../../../../contracts/localization/locales/en/reputation.ts");
const METRICS_ROUTES: &str = include_str!("../../../../seller-metrics/api/route.ts");
const METRICS: &str = include_str!("../../../../seller-metrics/api/runtime.ts");
const METRICS_QUERIES: &str = include_str!("../../../../seller-metrics/read-model/queries.ts");
const METRICS_COUNTS: &str = include_str!("../../../../seller-metrics/read-model/projection.ts");
const METRICS_POLICY: &str =
    include_str!("../../../../seller-metrics/domain/behavioral-metrics-policy.ts");
const OFFER_QUERIES: &str = include_str!("../../../../offers/read-model/queries.ts");
const OFFER_FACTS: &str = include_str!("../../../../offers/domain/recovery-codec.ts");
const OFFER_EVIDENCE: &str = include_str!("../../../../offers/domain/evidence-snapshot-schema.ts");
const OFFER_POLICIES: &str = include_str!("../../../../offer-policy/api/runtime.ts");
const OFFER_POLICY: &str = include_str!("../../../../offer-policy/domain/domain.ts");
const OFFER_POLICY_CONTRACTS: &str = include_str!("../../../../offer-policy/domain/contracts.ts");
const OFFER_POLICY_RESULT: &str = include_str!("../../../../offer-policy/api/attempt-result.ts");
const MARKET_PRICES: &str =
    include_str!("../../../../../../pricing/features/offer-targets/read-model/queries.ts");
const MARKET_TARGETS: &str =
    include_str!("../../../../../../pricing/features/offer-targets/domain/evaluate.ts");
const PAYMENT: &str = include_str!("../../../../offer-payment-authorization/api/runtime.ts");
const PAYMENT_STANDING: &str =
    include_str!("../../../../offer-payment-authorization/read-model/projection.ts");
const PAYMENT_START: &str =
    include_str!("../../../../offer-payment-authorization/domain/domain.ts");
const PAYMENT_CONTRACTS: &str =
    include_str!("../../../../offer-payment-authorization/domain/contracts.ts");
const INSTRUMENTS: &str = include_str!(
    "../../../../offer-payment-authorization/integrations/payments/instrument-projection.ts"
);
const CONSENT: &str = include_str!(
    "../../../../../../../infrastructure/platform-policy/consent-activation-authority.ts"
);
const CONSENT_IN_FORCE: &str = include_str!("../../../../offer-payment-consent/api/enforcement.ts");
const CONSENT_POLICY: &str = include_str!("../../../../offer-payment-consent/domain/policy.ts");
const CONSENT_TEXT: &str = include_str!("../../../../offer-payment-consent/domain/consent-text.ts");
const HISTORY: &str = include_str!("../../../../mutation-recovery/domain/history.ts");
const LOOKUP: &str = include_str!("../../../../mutation-recovery/api/lookup.ts");
const LOADER: &str = include_str!("../../../../mutation-recovery/api/repository.ts");
const PRIMITIVE_IDS: &str = include_str!("../../../../../../../contracts/primitives/typed-ids.ts");
const MONEY: &str = include_str!("../../../../../../../contracts/primitives/money.ts");
const GRADED: &str =
    include_str!("../../../../../../../contracts/primitives/graded-card-snapshot.ts");
const SNAPSHOTS: &str = include_str!("../../listing-snapshot-parsers.ts");
const TYPED_IDS: &str = include_str!("../../../../../../../contracts/http/typed-id.ts");
const TIMES: &str = include_str!("../../../../../../../contracts/primitives/iso-utc-timestamp.ts");
const WORDS: &str =
    include_str!("../../../../../../../contracts/localization/locales/en/marketplace.ts");
const CONTEXT_JSON: &str = include_str!("../../../../../context.json");
const WORKERS: &str = include_str!("../../../../../tests/worker-graph.contract.json");

/// From the one place where a source says `from` to where it next says `to`, or to its end.
fn part(source: &str, from: &str, to: &str) -> String {
    let source = source.replace('\r', "");
    // The whole of it where no beginning is named.
    assert!(
        from.is_empty() || source.matches(from).count() == 1,
        "{from}"
    );
    let (_, rest) = source.split_once(from).unwrap();
    let length = match to {
        "" => rest.len(),
        to => rest.find(to).unwrap_or_else(|| panic!("no end of {from}")),
    };
    format!("{from}{}", &rest[..length])
}

/// FNV-1a.
fn hash(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    })
}

#[test]
fn the_typescript_is_the_one_this_follows() {
    let pins = [
        (
            CONSUMER,
            "  async function initialize(",
            "\n  }\n",
            0x20a8_af10_0fc7_ed2a,
        ),
        (
            CALLED,
            "export function readMcpStringArgument(",
            "\n}\n",
            0xe428_9087_6790_cc5f,
        ),
        (
            CALLED,
            "export function ensureMcpActorAccount(",
            "\n}\n",
            0x07f6_7b6a_0c09_1dee,
        ),
        (
            AGENTS,
            "function readRequiredString(",
            "\n}\n",
            0xcbea_4d59_7128_0e3f,
        ),
        (
            AGENTS,
            "function readOptionalPositiveIntegerArgument(",
            "function readPositiveInteger(",
            0x10ed_954d_3fbe_db4f,
        ),
        (
            AGENTS,
            "function listingUriParts(",
            "\n}\n",
            0x03f7_a90b_6a3c_335f,
        ),
        (
            DOMAIN,
            "export const LISTING_STATUSES",
            "\n",
            0xd7b8_13a9_6499_2e49,
        ),
        (
            AGENTS,
            "  const listListings: McpToolHandler",
            "  const createListing: McpToolHandler",
            0xd726_1506_1c57_e727,
        ),
        (
            AGENTS,
            "  const readListingResource: McpResourceHandler",
            "\n  };\n",
            0x9f0f_8dea_93ad_cea4,
        ),
        (
            OFFER_AGENTS,
            "function readOptionalPositiveInteger(",
            "function readVersionSelection(",
            0xccc5_2142_8f39_779f,
        ),
        (
            OFFER_AGENTS,
            "function requirePermission(",
            "function offerReceipt(",
            0xde9b_42b1_a985_fa3d,
        ),
        (
            OFFER_AGENTS,
            "  const listOffers: McpToolHandler",
            "\n  return {\n    toolHandlers: {",
            0x5eb2_8e3b_7f10_f2c4,
        ),
        (
            OFFER_SHAPE,
            "const publicOfferFields = [",
            "/** Buyer-private standing",
            0xc929_e38f_97a4_7c7c,
        ),
        (
            REVIEW_AGENTS,
            "async function resolveSubjectAccountId(",
            "",
            0xfadc_b0dd_3683_60ef,
        ),
        (
            REVIEW_QUERIES,
            "export async function getAccountIdBySlug(",
            "\n}\n",
            0x2018_63ab_01c5_4af9,
        ),
        (
            UNLISTED_AGENTS,
            "function readActor(",
            "      \"marketplace.start-unlisted-stock-review\"",
            0x3992_8e3d_a574_b333,
        ),
        (
            EVIDENCE_AGENTS,
            "  const getOverview: McpToolHandler",
            "  const createDraft: McpToolHandler",
            0x0848_de31_fcb4_a39f,
        ),
        (
            AGENTS,
            "function readListingAttempt(",
            "\n}\n",
            0x8c3e_dc12_f87a_7e66,
        ),
        (
            AGENTS,
            "function rejectDryRun(",
            "function readRequiredString(",
            0x23ca_4f5f_c163_ed8b,
        ),
        (
            AGENTS,
            "function readRequiredPriceCurrencyCode(",
            "\n}\n",
            0x8e16_75c9_dbb5_2854,
        ),
        (
            AGENTS,
            "function readOptionalPositiveInteger(value",
            "function listingUriParts(",
            0x22eb_10fb_a8ba_50b1,
        ),
        (
            AGENTS,
            "function listingReceipt(",
            "\n}\n",
            0xe832_efa2_f80c_1738,
        ),
        (
            AGENTS,
            "  const createListing: McpToolHandler",
            "  const readListingResource: McpResourceHandler",
            0x6bf0_6a17_52c1_e377,
        ),
        (
            OFFER_AGENTS,
            "function rejectDryRun(",
            "function readOptionalPositiveInteger(",
            0x57d5_8733_2485_0199,
        ),
        (
            OFFER_AGENTS,
            "function readVersionSelection(",
            "function requirePermission(",
            0xb18a_408d_0d4d_e2cc,
        ),
        (
            OFFER_AGENTS,
            "function offerReceipt(",
            "  const listOffers: McpToolHandler",
            0x68a3_e148_403a_e87a,
        ),
        (
            UNLISTED_AGENTS,
            "      \"marketplace.start-unlisted-stock-review\"",
            "\n    },\n",
            0x89a1_b8c3_8d50_6f3b,
        ),
        (
            EVIDENCE_AGENTS,
            "function requireOperatorActor(",
            "export function createListingEvidencePolicyMcpHandlers(",
            0xdc37_4b04_6616_e49a,
        ),
        (
            EVIDENCE_AGENTS,
            "  const createDraft: McpToolHandler",
            "",
            0xcc91_cc72_4900_bdab,
        ),
        (
            ROUTES,
            "async function fileToPhotoUpload(",
            "\n}\n",
            0xaf5a_c22c_3d64_5b0e,
        ),
        (
            ROUTES,
            "async function parseListingPhotoUploads(",
            "\n}\n",
            0xde43_274f_3c9a_0df5,
        ),
        (
            ROUTES,
            "\nfunction formValue(",
            "\n}\n",
            0x0d4d_26df_2060_4b2f,
        ),
        (
            ROUTES,
            "const jpegRateLimiter = ",
            "\n  });\n",
            0xf963_6f81_fce6_cf90,
        ),
        (
            ROUTES,
            "app.post(\"/listings/:id/photos\", ",
            "\n  });\n",
            0x7a1a_90a2_ef0d_76ef,
        ),
        (
            ROUTES,
            "app.post(\"/listings/:id/photos/:photoId/replace\", ",
            "\n  });\n",
            0x96c9_16b6_72b7_d7fc,
        ),
        (
            RUNTIME,
            "async function normalizePhotoUploads(",
            "\n  }\n",
            0xa29d_86cc_72ec_59b0,
        ),
        (
            RUNTIME,
            "  async function addListingPhotos(",
            "\n  }\n",
            0xbba0_360c_5ca3_9cf3,
        ),
        (
            RUNTIME,
            "    getListingPhotoJpeg: async (params) => {",
            "\n    },\n",
            0x3961_8a9f_c578_22ce,
        ),
        (
            RUNTIME,
            "    replaceListingPhoto: async (params, context) => {",
            "\n    },\n",
            0x0f43_9e13_1721_9520,
        ),
        (PHOTO_LINE, "", "", 0x6f73_9960_e114_c95b),
        (
            DOMAIN,
            "case \"AddListingPhotos\":",
            "\n    case \"",
            0xa2c9_ad6e_7d4b_3904,
        ),
        (
            DOMAIN,
            "case \"ReplaceListingPhoto\": {",
            "\n    case \"",
            0xdf2b_447b_b6f4_46c0,
        ),
        (
            DOMAIN,
            "function normalizeCaptureTime(",
            "\n}\n",
            0x49ba_b79f_4e11_77b7,
        ),
        (
            DOMAIN,
            "function normalizeListingPhotos(",
            "\n}\n",
            0xd2b2_7f19_8f3e_735f,
        ),
        (
            DOMAIN,
            "function assertSafeNewPhotoAltTexts(",
            "\n}\n",
            0xc5da_8ac8_591c_56db,
        ),
        (
            DOMAIN,
            "function mergeListingPhotos(",
            "\n}\n",
            0xbe38_2c47_395b_0ec8,
        ),
        (
            PHOTO_BUDGET,
            "export function assertEvidenceCountAndBytesWithinBudget(",
            "\n}\n",
            0x5c1b_8f92_c2dc_564b,
        ),
        (
            PRIMITIVE_IDS,
            "export function parseStrictTypedUlid<",
            "\n}\n",
            0x2f6a_782b_0c36_c850,
        ),
        (PAGES, "function parsePage(", "\n}\n", 0xff76_d7e6_3e0e_2290),
        (ROUTES, "const momentSchema", "\n}\n", 0x1ec9_4e57_370c_8632),
        (
            STORED_PHOTOS,
            "export function readStoredListingPhotos(",
            "",
            0x13e2_2a7a_6b1e_58f8,
        ),
        (
            ROUTES,
            "function requireListingAccess(",
            "\n}\n",
            0x66c4_ee2f_f7bf_0133,
        ),
        (
            ROUTES,
            "app.get(\"/listings/target-prices\", async (c) => {",
            "\n  });\n",
            0x6195_eb90_80bb_081c,
        ),
        (
            ROUTES,
            "app.get(\"/listings\", async (c) => {",
            "\n  });\n",
            0x9664_a1fd_0f5b_eb72,
        ),
        (
            ROUTES,
            "app.get(\"/listing-inventory\", async (c) => {",
            "\n  });\n",
            0x0fde_fb80_455b_85d1,
        ),
        (
            ROUTES,
            "app.get(\"/supply-locations/exists\", async (c) => {",
            "\n  });\n",
            0x80c6_0d71_a99d_de87,
        ),
        (
            ROUTES,
            "app.get(\"/listing-availability\", async (c) => {",
            "\n  });\n",
            0xdc9e_8cee_62fd_23ed,
        ),
        (
            ROUTES,
            "app.get(\"/order-capacity\", async (c) => {",
            "\n  });\n",
            0x5b9e_e040_8034_5c61,
        ),
        (
            ROUTES,
            "app.get(\"/listings/fee-lock-report\", async (c) => {",
            "\n  });\n",
            0x8394_c09f_fb77_5331,
        ),
        (
            ROUTES,
            "app.get(\"/listings/:id\", async (c) => {",
            "\n  });\n",
            0x5cf3_6401_24c7_1eb5,
        ),
        (
            ROUTES,
            "app.get(\"/listings/:id/evidence-coverage\", async (c) => {",
            "\n  });\n",
            0x2ae5_10be_bcf7_04ae,
        ),
        (
            ROUTES,
            "app.get(\"/listings/:id/fee-history\", async (c) => {",
            "\n  });\n",
            0xe817_b713_ac26_8bf5,
        ),
        (
            ROUTES,
            "app.post(\"/listings/batch\", async (c) => {",
            "\n  });\n",
            0xa74f_c22f_94d1_dc2e,
        ),
        (
            ROUTES,
            "app.post(\"/listings/batch/prepare\", async (c) => {",
            "\n  });\n",
            0x7b2f_40fe_d3bb_e884,
        ),
        (
            ROUTES,
            "app.post(\"/listings/batch/retry\", async (c) => {",
            "\n  });\n",
            0xd095_55d4_d168_e2f1,
        ),
        (
            ROUTES,
            "app.post(\"/listings/prices/bulk\", async (c) => {",
            "\n  });\n",
            0x6e7b_6e82_a674_dabe,
        ),
        (
            ROUTES,
            "function parseListingLifecycleBatch(",
            "\n}\n",
            0xd424_5fe3_a83a_f950,
        ),
        (
            ROUTES,
            "function parseBulkListingPriceUpdates(",
            "\n}\n",
            0x60c8_416a_7619_fa5f,
        ),
        (
            RECOVERY,
            "export function listingRecoveryForCommand(",
            "\n}\n",
            0x4f23_234f_09c4_8f3d,
        ),
        (
            RECOVERY,
            "export async function recoverListingBatch(",
            "\n}\n",
            0xd259_3599_43d2_ba7b,
        ),
        (
            RECOVERY,
            "export function listingRecoveryResult(",
            "\n}\n",
            0xf83a_1058_4582_b1e9,
        ),
        (
            RECOVERY,
            "    async prepareListingRecovery(",
            "\n    },\n",
            0xe44b_b39b_e4c0_26d9,
        ),
        (
            BATCHES,
            "function foldFact(",
            "\n}\n",
            0x41e7_4d94_8f17_a89b,
        ),
        (
            BATCHES,
            "export async function readListingBatchVector(",
            "\n}\n",
            0xa96a_05f3_7371_f7e8,
        ),
        (
            BATCHES,
            "async function persistVector(",
            "\n}\n",
            0x3cb6_4931_cdda_aa33,
        ),
        (
            BATCHES,
            "function entryFor(",
            "\n}\n",
            0x842a_c3ce_51ee_71ef,
        ),
        (
            BATCHES,
            "export async function runListingBatch<",
            "\n}\n",
            0xf445_bbb8_0b05_8055,
        ),
        (
            BATCHES,
            "export async function prepareListingBatch(",
            "\n}\n",
            0x45c5_72e2_2f0e_62b3,
        ),
        (
            REQUESTS,
            "export function attemptTargetId<",
            "\n}\n",
            0x5b8b_23a6_85ec_3254,
        ),
        (
            SHIPS_FROM,
            "export function normalizeShipFromAddress(",
            "\n}\n",
            0x4e37_12db_1e0f_27d7,
        ),
        (
            RUNTIME,
            "function eventStoreConflict(",
            "\n}\n",
            0x0708_9b3a_3eb5_7e8e,
        ),
        (
            RUNTIME,
            "function classifyListingFailure(",
            "\n}\n",
            0x65cd_f402_a461_4b2c,
        ),
        (
            RUNTIME,
            "  async function resolveBulkPriceUpdatePolicy(",
            "\n  }\n",
            0xa44b_f311_ac08_d36f,
        ),
        (
            RUNTIME,
            "  function assertConfirmedFeeQuote(",
            "\n  }\n",
            0xcc88_e6db_7818_4970,
        ),
        (
            RUNTIME,
            "  async function driveBulkPriceUpdates(",
            "\n  }\n",
            0xc52e_c10a_ff47_535e,
        ),
        (
            RUNTIME,
            "  function listingBatchTargets(",
            "\n  }\n",
            0x3c13_5d9f_a13f_c167,
        ),
        (
            RUNTIME,
            "    applyBulkListingPriceUpdates: async (",
            "\n    },\n",
            0xe5f5_5349_9d63_15e8,
        ),
        (
            RUNTIME,
            "    applyListingBatch: async (",
            "\n    },\n",
            0xcf5f_c9b0_769c_9a82,
        ),
        (
            CONTRACTS,
            "export const listingRecoveryFields",
            "]",
            0x7e81_0e9c_7083_f510,
        ),
        (
            CONTRACTS,
            "export const listingRecoveryPreparationSchema",
            "\n});\n",
            0x6bfe_c551_0d66_7376,
        ),
        (
            ROUTES,
            "app.get(\"/listings/batch/:batchId\", async (c) => {",
            "\n  });\n",
            0x8bc0_16d7_fcff_d49d,
        ),
        (
            ROUTES,
            "app.get(\"/products/:productId/market-summary\", async (c) => {",
            "\n  });\n",
            0xa8e1_cd50_ceed_75f4,
        ),
        (
            ROUTES,
            "app.get(\"/products/:productId/listings\", async (c) => {",
            "\n  });\n",
            0x1e2a_14b0_a394_29e1,
        ),
        (
            ERRORS,
            "export function listingErrorResponse(",
            "\n}\n",
            0x9e25_8cd3_91eb_d9d8,
        ),
        (
            QUERIES,
            "function copyGradedCard(",
            "\nexport type MarketplaceListingFeeLockReportRow",
            0x6054_5b01_dd69_ac3c,
        ),
        (
            QUERIES,
            "export const MARKETPLACE_ITEM_LISTINGS_DEFAULT_PAGE_SIZE",
            "\ntype MarketplacePublicListingQueryRow",
            0x70f9_b4d6_0ca7_225e,
        ),
        (
            QUERIES,
            "function normalizeBadgeArray(",
            "\n}\n",
            0x8e62_8f5f_f3b9_2f32,
        ),
        (
            QUERIES,
            "function mapListingRow(",
            "\n}\n",
            0x5c13_b1fe_1c5a_6e28,
        ),
        (
            QUERIES,
            "export async function listSellerInventoryItemSupply(",
            "\n}\n",
            0xeadf_64c0_62d4_53fa,
        ),
        (
            QUERIES,
            "export async function hasSellerSupplyLocationNamed(",
            "\n}\n",
            0xcf18_33e7_26ef_1aa3,
        ),
        (
            QUERIES,
            "const SELLER_LISTING_STATUSES",
            "\nexport type MarketplaceDueSellerAvailabilityRestoreRow",
            0x46de_ce7e_aa0e_dc9b,
        ),
        (
            QUERIES,
            "export async function getMarketplaceAccountRisk(",
            "\n}\n",
            0xfa65_1406_48c3_bbc1,
        ),
        (
            QUERIES,
            "export async function listSellerListingFeeLockReport(",
            "\n}\n",
            0x8554_c286_fe2c_305e,
        ),
        (
            QUERIES,
            "export async function getSellerListing(",
            "",
            0x888b_02ca_1efd_faff,
        ),
        (
            LISTS,
            "export function escapeLikePattern(",
            "\n}\n",
            0x98c7_f3e3_e71a_a15c,
        ),
        (
            RUNTIME,
            "  async function loadOwnedListingState(",
            "\n  }\n",
            0xd626_e201_fc09_b62d,
        ),
        (
            RUNTIME,
            "  async function resolveEvidenceRequirementsForListing(",
            "\n  }\n",
            0xdb81_49d5_446f_9edd,
        ),
        (
            RUNTIME,
            "  async function evaluateListingReadiness(",
            "\n  }\n",
            0x6c17_bfc3_19f8_4b77,
        ),
        (
            RUNTIME,
            "  function stringField(",
            "\n  function createListing(",
            0x05de_a449_82ca_7f78,
        ),
        (
            RUNTIME,
            "    getListingReadiness: async (",
            "\n    },\n",
            0xa190_cfe7_817f_8aef,
        ),
        (
            RUNTIME,
            "    listSellerListings: (params) =>",
            "\n    getListingEvidenceCoverage",
            0x8a05_b292_cc70_f36b,
        ),
        (
            RUNTIME,
            "    getListingEvidenceCoverage: async (",
            "\n    },\n",
            0x79ef_57d4_2239_a80a,
        ),
        (
            RUNTIME,
            "    listSellerListingFeeHistory: async (",
            "\n    },\n",
            0x7765_1dfe_d010_f03b,
        ),
        (
            RUNTIME,
            "    listItemListings: (productId, listingId) =>",
            "\n    getInventoryItemSupply:",
            0xc0fe_be8f_1d40_aec1,
        ),
        (RESOLVER, "function stringList(", "", 0xe7e4_529d_e382_4295),
        (
            TOLD,
            "function readinessLocaleKey(",
            "",
            0xdc70_8d2d_dc8c_3844,
        ),
        (
            READINESS,
            "function sellerTrustRequirementIsMet(",
            "",
            0xb995_64bb_538e_d109,
        ),
        (
            COVERAGE,
            "export function evidenceCoverageCodeLocaleKey(",
            "",
            0x333f_0a18_3afb_067c,
        ),
        (
            VALUES,
            "export function isRecord(",
            "",
            0xf214_075a_46c6_569e,
        ),
        (
            GALLERY,
            "function publicAsset(",
            "\n/**\n * Buyer-safe projection",
            0xc6b1_6a3f_adad_bffe,
        ),
        (
            DOMAIN,
            "    case \"marketplace.listing.created\":",
            "\n    case \"marketplace.listing.price-updated\"",
            0x2d6e_aeab_aaac_d932,
        ),
        (
            DOMAIN,
            "    case \"marketplace.listing.photos-added\":",
            "\n    case \"marketplace.listing.evidence-requirements-refreshed\"",
            0xdb57_17e8_cce2_f019,
        ),
        (
            TARGET_PRICE,
            "export function listingPriceTargetKey(",
            "\n}\n",
            0x4340_79e1_9e41_cb7d,
        ),
        (
            TARGETS,
            "  async function owned(",
            "\n  }\n",
            0x4fe3_f93f_c89d_0e30,
        ),
        (
            TARGETS,
            "    async readAcceptedListingTargetPrices(",
            "\n    },\n",
            0x14cb_b284_4226_ba74,
        ),
        (QUESTION, "const identity =", ";\n", 0xfe5a_64d7_e3d0_5e17),
        (
            QUESTION,
            "export const readAcceptedListingTargetPricesSchema",
            "",
            0x272d_56d3_c27a_7452,
        ),
        (
            RECOVERY,
            "function reentryFor(",
            "\nexport function createListingRecovery(",
            0x586f_df24_fcc6_c943,
        ),
        (
            BATCHES,
            "const LISTING_BATCH_FACT",
            "\nexport type ListingBatchEntry",
            0xd349_7b5d_8f14_a88f,
        ),
        (
            BATCHES,
            "function batchKeyFingerprint(",
            "\nfunction entryFor(",
            0x2d60_5ddd_bb62_d644,
        ),
        (
            BATCHES,
            "export function listingRecoveryCommandForKey(",
            "\n}\n",
            0x326e_2589_2118_c741,
        ),
        (
            BATCHES,
            "function matchesTarget(",
            "\nconst unknownDecision",
            0x9484_0a12_5470_0ec0,
        ),
        (
            BATCHES,
            "export async function lookupListingBatch(",
            "\n}\n",
            0xebec_9831_24f9_30c7,
        ),
        (
            ATTEMPTS,
            "function ownerStream(",
            "\n}\n",
            0xabdd_cd4e_577e_f040,
        ),
        (
            ATTEMPTS,
            "function terminalEventTypes(",
            "\n}\n",
            0x8243_2d6a_79a1_39d1,
        ),
        (
            ATTEMPTS,
            "function recordedAttemptMatches(",
            "\n}\n",
            0x1938_a473_266b_2796,
        ),
        (
            ATTEMPTS,
            "async function readRecordedAttempt(",
            "\n}\n",
            0xce7c_0b48_5ed7_4eb9,
        ),
        (
            ATTEMPTS,
            "export function createListingMutationLookup(",
            "\n}\n",
            0x774a_f5aa_1867_4fc9,
        ),
        (
            CONTRACTS,
            "export const listingRecoveryReferenceSchema",
            "\nexport type ListingRecoveryReference",
            0xea69_b4fc_c488_4e77,
        ),
        (
            CONTRACTS,
            "export const listingRecoveryIdentitySchema",
            "\nexport type ListingRecoveryIdentity",
            0xe818_17b9_6e8a_b62f,
        ),
        (
            ATTEMPT_CONTRACTS,
            "export const marketplaceAttemptIdSchema",
            ";\n",
            0x3395_244a_9e12_ced4,
        ),
        (
            ATTEMPT_CONTRACTS,
            "export const recoveryHashSchema",
            ";\n",
            0x5d5e_60ed_e18d_ac09,
        ),
        (
            ATTEMPT_CONTRACTS,
            "const identity =",
            ";\n",
            0xbc97_a000_fdad_9508,
        ),
        (
            ATTEMPT_CONTRACTS,
            "export function marketplaceRecoveryTargetKind(",
            "\n}\n",
            0x1322_bc82_f35e_6746,
        ),
        (
            POLICY,
            "function assert(condition",
            "",
            0x7609_d98c_e429_181f,
        ),
        (
            POLICIES,
            "function documentVersion(",
            "\n}\n",
            0xa27d_fc1f_58e2_371f,
        ),
        (
            POLICIES,
            "    async evaluate(",
            "\n    },\n",
            0xbbe7_faff_e729_39fe,
        ),
        (
            DOCUMENTS,
            "export async function listActivePolicyDocuments(",
            "\n}\n",
            0xb3fb_1f97_1f82_6e34,
        ),
        (
            RESOLVED,
            "export function pickEffectiveCandidate<",
            "",
            0x1811_7bf3_7274_a71d,
        ),
        (
            STREAM,
            "export async function readCompleteStream(",
            "",
            0xd157_9ac6_9d8f_7d4a,
        ),
        (
            OFFER_ACCESS,
            "export function requireOfferAccess(",
            "\n}\n",
            0x3a75_ff02_ddcf_da21,
        ),
        (
            OFFER_ACCESS,
            "export function refuseOfferAccess(",
            "\n}\n",
            0xb295_bd9a_ad21_7a66,
        ),
        (
            OFFER_ROUTES,
            "function requireOfferMatchReadAccess(",
            "\n}\n",
            0xd837_1681_baeb_9381,
        ),
        (
            OFFER_ROUTES,
            "app.get(\"/offers/submitted\", async (c) => {",
            "\n  });\n",
            0x21fa_91ec_0131_4b47,
        ),
        (
            OFFER_ROUTES,
            "app.get(\"/offers/submitted/:id\", async (c) => {",
            "\n  });\n",
            0xbd11_eee2_6332_eefb,
        ),
        (
            OFFER_ROUTES,
            "app.get(\"/offers/public/:id\", async (c) => {",
            "\n  });\n",
            0x7fc0_645d_c509_618d,
        ),
        (
            OFFER_ROUTES,
            "app.get(\"/offers/matches\", async (c) => {",
            "\n  });\n",
            0x3096_8dc3_d04f_9c73,
        ),
        (
            OFFER_ROUTES,
            "app.get(\"/offers/matches/:id\", async (c) => {",
            "\n  });\n",
            0x27c5_7fec_207c_70c2,
        ),
        (
            OFFER_QUERIES,
            "function sellerOfferOutcomeOrderSql(",
            "\n}\n",
            0x7f2f_377f_5501_f0f6,
        ),
        (
            OFFER_QUERIES,
            "function sellerMatchOrderSql(",
            "\n}\n",
            0xe55a_1082_950a_d3a8,
        ),
        (
            OFFER_QUERIES,
            "export const submittedOfferStatuses",
            "\nexport async function getOfferMatchForListing(",
            0x87ac_53f8_6985_23b3,
        ),
        (
            OFFER_FACTS,
            "const id =",
            "\nconst codec =",
            0x370b_68ae_4ee6_61d6,
        ),
        (OFFER_EVIDENCE, "const text =", "", 0x02c3_17f0_6467_ec45),
        (
            OFFER_POLICY_ROUTES,
            "  app.use(\"*\"",
            "\n  app.post(",
            0x4cf9_553e_af5c_d18b,
        ),
        (
            OFFER_PAYMENT_ROUTES,
            "  app.use(\"*\"",
            "\n  app.post(",
            0x4b61_d210_e3f7_cdb5,
        ),
        (
            OFFER_POLICIES,
            "function serializeBuyerOfferPolicy(",
            "\n}\n",
            0x79a1_3a74_ee0a_0961,
        ),
        (
            OFFER_POLICIES,
            "  const repository = {",
            "\n  async function execute(",
            0x1fbd_4b7a_a239_f758,
        ),
        (
            OFFER_POLICIES,
            "    async get(policyId",
            "\n    projectors: [",
            0xd057_aea0_2fb1_c5c9,
        ),
        (
            OFFER_POLICY,
            "export const initialBuyerOfferPolicyState",
            "\n};\n",
            0x7ef1_24a9_bae0_7e47,
        ),
        (
            OFFER_POLICY,
            "export function evolveBuyerOfferPolicy(",
            "\n}\n",
            0xdc3b_0697_20aa_d920,
        ),
        (
            PAYMENT,
            "  const authority = () =>",
            "\n  async function load(",
            0xbdf3_5e1d_f280_a760,
        ),
        (
            PAYMENT,
            "  async function read(",
            "\n  }\n",
            0xded6_8eed_08e5_114e,
        ),
        (
            PAYMENT_STANDING,
            "export async function readAuthorizationProjection(",
            "",
            0xa875_29dd_dfd0_9823,
        ),
        (
            PAYMENT_START,
            "export const initialAuthorization",
            "\n};\n",
            0xaf28_2210_21d3_f434,
        ),
        (
            INSTRUMENTS,
            "export async function readBuyerInstruments(",
            "",
            0x9beb_c551_8dde_6412,
        ),
        (
            CONSENT_IN_FORCE,
            "export async function resolveOfferPaymentEnforcement(",
            "",
            0xd49b_6934_3edf_8a3b,
        ),
        (
            CONSENT_ROUTES,
            "function isActivationInput(",
            "\nexport type OfferPaymentConsentActivationRouteOptions",
            0xefbf_42f2_ad0d_49b3,
        ),
        (
            CONSENT_ROUTES,
            "  const allowsPending =",
            "",
            0x6853_fafd_8e11_d9c3,
        ),
        (
            CONSENT_POLICY,
            "export const marketplaceOfferPaymentConsentPolicy =",
            "",
            0x30dc_2d7d_0424_5ec6,
        ),
        (
            CONSENT_TEXT,
            "export function isOfferPaymentConsentVersion(",
            "\n}\n",
            0x55a3_7e26_7076_25c8,
        ),
        (
            CONSENT_TEXT,
            "\nconst automaticChargeV1:",
            "",
            0xcf7b_7dab_0acf_2237,
        ),
        (
            HISTORY,
            "export const MAX_MARKETPLACE_RECOVERY_HISTORY_EVENTS",
            "",
            0xbb0d_bd54_4a89_508a,
        ),
        (
            LOADER,
            "export function isUnreadableHistory(",
            "",
            0x2102_a253_b9f1_a2c9,
        ),
        (
            TYPED_IDS,
            "export class TypedIdBoundaryDomainError",
            "\nexport function parseOptionalTypedIdBoundary<",
            0xf841_d33e_c084_a568,
        ),
        (TIMES, "const ISO_UTC_RE", "\n}\n", 0xe202_785c_d9ae_55a6),
        (
            REVIEW_ROUTES,
            "function readRoleFilter(",
            "\n}\n",
            0x6cc2_198f_4c0d_79f0,
        ),
        (
            REVIEW_ROUTES,
            "function requireReviewAccess(",
            "\n}\n",
            0x7bd8_5b7a_85b7_e891,
        ),
        (
            REVIEW_ROUTES,
            "app.get(\"/:accountId/review-summary\", async (c) => {",
            "\n  });\n",
            0xbac4_0487_9629_c495,
        ),
        (
            REVIEW_ROUTES,
            "app.get(\"/:accountId/reviews\", async (c) => {",
            "\n  });\n",
            0x4385_1d7b_fa42_d94d,
        ),
        (
            REVIEW_ROUTES,
            "app.get(\"/written\", async (c) => {",
            "\n  });\n",
            0xc7e0_6505_0195_9833,
        ),
        (
            REVIEW_ROUTES,
            "app.get(\"/received\", async (c) => {",
            "\n  });\n",
            0x761a_bdbd_5e3a_8cea,
        ),
        (
            REVIEW_ROUTES,
            "app.get(\"/opportunities/orders/:orderId\", async (c) => {",
            "\n  });\n",
            0x6222_8a24_b5a3_0348,
        ),
        (
            REVIEW_ROUTES,
            "app.get(\"/:id\", async (c) => {",
            "\n  });\n",
            0x407a_05c1_e9c3_3492,
        ),
        (
            REVIEW_QUERIES,
            "function roleToAuthorRoleFilter(",
            "\n}\n",
            0xf98d_7680_51d9_e275,
        ),
        (
            REVIEW_QUERIES,
            "const sharedReviewColumns =",
            "\nexport async function getReviewEligibility(",
            0x7dad_b7e2_075b_e392,
        ),
        (
            REVIEW_QUERIES,
            "export async function getOrderReviewOpportunity(",
            "\n}\n",
            0xc680_a5b3_03a8_da6d,
        ),
        (
            METRICS_ROUTES,
            "  app.get(\"/:accountId/behavioral-metrics-chips\", async (c) => {",
            "\n  });\n",
            0xffef_94fb_a30b_7899,
        ),
        (
            METRICS_ROUTES,
            "  app.get(\"/\", async (c) => {",
            "\n  });\n",
            0x337d_7108_5e19_b9ff,
        ),
        (
            METRICS,
            "  async function resolvedPolicyValue(",
            "",
            0x2862_e8be_6d7f_014a,
        ),
        (
            METRICS_QUERIES,
            "export async function getSellerBehavioralMetricsSummary(",
            "\n}\n",
            0xd6ad_9c01_a674_429e,
        ),
        (
            METRICS_QUERIES,
            "export async function getSellerBehavioralMetricsChips(",
            "\n}\n",
            0x2cfb_319a_16b4_a386,
        ),
        (
            METRICS_COUNTS,
            "export async function computeSellerBehavioralMetrics(",
            "\n}\n",
            0xe2ef_3218_98f4_6956,
        ),
        (
            METRICS_POLICY,
            "export const MARKETPLACE_SELLER_BEHAVIORAL_METRICS_LAUNCH_POLICY_VALUE",
            "",
            0xefdb_1457_3285_5b84,
        ),
        (
            GATE_ROUTES,
            "function requireAccess(",
            "\n}\n",
            0x653b_c064_281c_77ea,
        ),
        (
            GATE_ROUTES,
            "  app.get(\"/\", async (c) => {",
            "\n  });\n",
            0xef2e_aa8a_6a9b_86ed,
        ),
        (
            GATE_ROUTES,
            "  app.get(\"/:id\", async (c) => {",
            "\n  });\n",
            0x6a3b_90ff_706a_2848,
        ),
        (
            GATE_POLICY,
            "export const MARKETPLACE_LISTING_GATE_LAUNCH_POLICY_VALUE",
            "\nexport class",
            0x11c1_9708_5295_9c03,
        ),
        (
            GATE_POLICY,
            "function normalizePositiveInteger(",
            "",
            0xe8b9_2326_beb6_d5ad,
        ),
        (
            DOCUMENTS,
            "const policyDocumentColumns =",
            "\nfunction timestampToIso(",
            0x149a_da0a_cae7_8ddc,
        ),
        (
            DOCUMENTS,
            "export async function getPolicyDocument(",
            "\nexport async function findOverlappingActivePolicyDocument(",
            0x7ef9_05e3_0c51_80cc,
        ),
        (
            RESOLVED,
            "  async function resolvePolicy<Value>(",
            "\n  }\n",
            0xecf8_65a7_db55_cf30,
        ),
        (
            QUERIES,
            "const activeSupplyHoldQuantityJoinSql =",
            "`;\n",
            0xe2f0_4387_b128_ecce,
        ),
        (
            QUERIES,
            "const unlistedStockSql =",
            "`;\n",
            0xe81e_f8ac_2865_2a80,
        ),
        (
            QUERIES,
            "export async function countUnlistedStock(",
            "\n}\n",
            0xca32_cf0f_99d5_4edf,
        ),
        (
            UNLISTED_ROUTES,
            "export const unlistedStockPageSchema",
            "\n});\n",
            0x2023_da5f_718e_0411,
        ),
        (
            UNLISTED_ROUTES,
            "  app.use(\"*\"",
            "\n  const seller =",
            0x0ec3_ee80_518c_0d17,
        ),
        (
            UNLISTED_ROUTES,
            "  app.get(\"/\", async (c) =>",
            "\n  app.post(",
            0x30e0_e33c_c5fd_1e0d,
        ),
        (
            UNLISTED,
            "const PRICE_LIFETIME",
            ";\n",
            0x6c6d_9e25_615b_1015,
        ),
        (
            GATE_ROUTES,
            "function policyValueFromBody(",
            "\n}\n",
            0x9b3b_578a_e64f_e438,
        ),
        (
            GATE_ROUTES,
            "function documentCommandBody(",
            "\n}\n",
            0x27fe_a8c8_e55a_282f,
        ),
        (
            GATE_ROUTES,
            "  app.post(\"/\", async (c) => {",
            "\n  });\n",
            0x3236_d9f3_d130_62e1,
        ),
        (
            GATE_ROUTES,
            "  app.put(\"/:id\", async (c) => {",
            "\n  });\n",
            0xa79f_042a_4891_7388,
        ),
        (
            EVIDENCE_POLICY_ROUTES,
            "function message(",
            "\n}\n",
            0x9557_6705_1327_3519,
        ),
        (
            EVIDENCE_POLICY_ROUTES,
            "  app.post(\"/drafts\", async (c) => {",
            "\n  });\n",
            0x591a_cedc_25dd_030b,
        ),
        (
            EVIDENCE_POLICY_ROUTES,
            "  app.post(\"/documents/:id/rollback-draft\", async (c) => {",
            "\n  });\n",
            0xbc5d_7caa_ed94_f35a,
        ),
        (
            POLICIES,
            "function policyFromDocument(",
            "\n}\n",
            0xf6c0_9782_5c8e_f313,
        ),
        (
            POLICIES,
            "  async function getDocument(",
            "\n  }\n",
            0xcc7a_f21f_333b_fb21,
        ),
        (
            POLICIES,
            "  async function createDraft(",
            "\n  }\n",
            0x0120_8a5e_4241_978a,
        ),
        (
            POLICIES,
            "    async createRollbackDraft(",
            "\n    },\n",
            0x8421_1f18_9569_c227,
        ),
        (
            POLICIES,
            "function stableStringify(",
            "\n}\n",
            0x7cb7_3bae_3018_17d2,
        ),
        (
            POLICIES,
            "function contentHash(",
            "\n}\n",
            0x730c_d481_2553_0bb4,
        ),
        (
            POLICIES,
            "async function existingIds(",
            "\n}\n",
            0xe90c_4fc7_cdcc_3574,
        ),
        (
            POLICIES,
            "async function validateReferences(",
            "\n}\n",
            0x69fe_050a_a4c7_72f5,
        ),
        (
            POLICIES,
            "function semanticDiff(",
            "\n}\n",
            0x1406_2635_c1f7_b473,
        ),
        (
            POLICIES,
            "function asStringList(",
            "\n}\n",
            0x7dc6_009c_fc26_2aec,
        ),
        (
            POLICIES,
            "function factsFromRow(",
            "\n}\n",
            0xc007_d9be_883f_cb6e,
        ),
        (
            POLICIES,
            "function evaluationSignature(",
            "\n}\n",
            0x2d66_c606_17b7_8535,
        ),
        (
            POLICIES,
            "async function impactPreview(",
            "\n}\n",
            0x678d_fcde_f4fd_1ee6,
        ),
        (
            POLICIES,
            "  async function getDraft(",
            "\n  }\n",
            0x0af9_2d82_f47f_7f3a,
        ),
        (
            POLICIES,
            "  async function reviseDraft(",
            "\n  }\n",
            0x4048_a60b_17bc_2848,
        ),
        (
            POLICIES,
            "  async function validateValue(",
            "\n  }\n",
            0x4a8e_ae6b_979e_8ea9,
        ),
        (
            POLICIES,
            "    async validateDraft(",
            "\n    },\n",
            0xc703_2677_00f9_4519,
        ),
        (
            POLICIES,
            "    async rejectDraft(",
            "\n    },\n",
            0x01fb_a9e4_e9bb_1f95,
        ),
        (
            POLICIES,
            "    async activateDraft(",
            "\n    },\n",
            0xbb73_c6e3_70ab_1e34,
        ),
        (
            EVIDENCE_POLICY_ROUTES,
            "  app.post(\"/drafts/:id/validate\", async (c) => {",
            "\n  });\n",
            0x7096_a42d_36e5_ee55,
        ),
        (
            EVIDENCE_POLICY_ROUTES,
            "  app.post(\"/drafts/:id/reject\", async (c) => {",
            "\n  });\n",
            0x33bc_dba3_b60e_30e5,
        ),
        (
            EVIDENCE_POLICY_ROUTES,
            "  app.post(\"/drafts/:id/activate\", async (c) => {",
            "\n  });\n",
            0x0737_b18b_9f3a_eec8,
        ),
        (
            EVIDENCE_POLICY_ROUTES,
            "function requireAccess(",
            "\n}\n",
            0x63ea_86a8_f0ed_75cb,
        ),
        (
            EVIDENCE_POLICY_ROUTES,
            "  app.get(\"/\", async (c) => {",
            "\n  });\n",
            0xc097_aad3_a63b_30dd,
        ),
        (
            EVIDENCE_POLICY_ROUTES,
            "  app.get(\"/selectors\", async (c) => {",
            "\n  });\n",
            0x02c7_d268_99ca_df6a,
        ),
        (
            POLICIES,
            "async function listPolicyDocuments(",
            "\n}\n",
            0xa8e3_5736_9153_6971,
        ),
        (
            POLICIES,
            "const MOST_LISTED = 50;",
            "async function existingIds(",
            0xc5ad_1f9a_c398_2a81,
        ),
        (
            POLICIES,
            "    async getOverview(",
            "\n    },\n",
            0x3833_50a2_a2cb_01b3,
        ),
        (
            UNLISTED,
            "const viewSql =",
            "\nconst readySql",
            0x5cb7_6e67_1412_e628,
        ),
        (
            UNLISTED,
            "  async function read(",
            "\n  }\n",
            0x4290_0bf7_4a96_62fd,
        ),
        (
            UNLISTED,
            "  async function listReviewItems(",
            "\n  }\n",
            0xd212_1758_1214_e4cb,
        ),
        (
            REVIEW_ROUTES,
            "/** A refusal says why.",
            "\nexport function createPublicReputationRoutes(",
            0xa3e7_db14_796a_1ce9,
        ),
        (
            REVIEW_ROUTES,
            "const authoringRateLimiter =",
            "\n  app.get(",
            0x09e3_feba_8efd_0db1,
        ),
        (
            REVIEW_ROUTES,
            "app.post(\"/\", async (c) => {",
            "\n  });\n",
            0x58eb_0d0d_aa0f_bbf4,
        ),
        (
            REVIEW_ROUTES,
            "app.post(\"/:id/update\", async (c) => {",
            "\n  });\n",
            0x98f6_d928_6678_933c,
        ),
        (
            REVIEW_ROUTES,
            "app.post(\"/:id/withdraw\", async (c) => {",
            "\n  });\n",
            0xa04a_85df_0d5b_fbfb,
        ),
        (
            REVIEW_ROUTES,
            "app.post(\"/:id/reply\", async (c) => {",
            "\n  });\n",
            0xc3d0_d351_6dfe_8474,
        ),
        (
            REVIEW_RUNTIME,
            "function inferAuthorRoleFromEligibility(",
            "\nexport function createReviewRuntime(",
            0xf95c_2836_65c5_15c4,
        ),
        (
            REVIEW_RUNTIME,
            "  /** The id the next Review of this order and direction takes",
            "\n  function heldError(",
            0x734d_23a9_676e_9b24,
        ),
        (
            REVIEW_RUNTIME,
            "  async function isDirectionHeld(",
            "\n  async function recordReviewHold(",
            0x7260_1878_709d_0398,
        ),
        (
            REVIEW_RUNTIME,
            "    async submitReview(",
            "\n    },\n",
            0x2c92_fb5e_91e2_a8ea,
        ),
        (
            REVIEW_RUNTIME,
            "    async updateReview(",
            "\n    },\n",
            0x28a3_cee9_e526_d6ca,
        ),
        (
            REVIEW_RUNTIME,
            "    async withdrawReview(",
            "\n    },\n",
            0x3f07_170c_750c_ed68,
        ),
        (
            REVIEW_RUNTIME,
            "    async submitReviewReply(",
            "\n    },\n",
            0xdc81_762b_a698_dd50,
        ),
        (
            REVIEW_QUERIES,
            "export async function getReviewEligibility(",
            "\n}\n",
            0x37e9_478e_f384_4df1,
        ),
        (
            REVIEW_QUERIES,
            "export async function findPendingCounterpartReview(",
            "\n}\n",
            0xf0b6_f5c9_16ce_f6ec,
        ),
        (
            REVIEW_QUERIES,
            "export async function findActiveReviewForDirection(",
            "\n}\n",
            0x519c_b168_a6f3_6ff6,
        ),
        (
            REVIEW_QUERIES,
            "export async function getReviewModerationTarget(",
            "\n}\n",
            0xca26_896c_204f_419e,
        ),
        (
            REVIEW_DOMAIN,
            "    case \"SubmitReview\": {",
            "\n    case \"RevealReview\": {",
            0x1b2f_f1ad_e0de_1658,
        ),
        (
            REVIEW_DOMAIN,
            "    case \"SubmitReviewReply\": {",
            "\n    case \"OperatorWithdrawReviewReply\": {",
            0xf8ba_a667_ee22_35f0,
        ),
        (
            REVIEW_DOMAIN,
            "export const evolveReview:",
            "",
            0x8d83_210c_0f62_29e0,
        ),
        (
            REVIEW_COMMON,
            "export function normalizeRequiredText(",
            "\n}\n",
            0xc8e1_5324_fcd5_003d,
        ),
        (
            REVIEW_COMMON,
            "export function normalizeId(",
            "\n}\n",
            0x1b3d_74e4_4c81_0cf7,
        ),
        (
            ROUTES,
            "function commandAddressId(",
            "\n}\n",
            0x7c4d_f73d_39e0_ca6d,
        ),
        (
            REQUEST_FIELDS,
            "export class RequestBodyDomainError",
            "\n}\n",
            0x1025_7d8e_c597_678f,
        ),
        (
            REQUEST_FIELDS,
            "export async function readJsonFields(",
            "",
            0x143b_b722_10a0_c4b5,
        ),
        (
            REVIEW_COMMON,
            "export function normalizeRating(",
            "\n// Moderation actions",
            0xc266_e2c2_a0be_e5a9,
        ),
        (
            REVIEW_COMMON,
            "export function normalizeReplyFeedback(",
            "\n}\n",
            0x99b9_f419_9a5c_33de,
        ),
        (
            REVIEW_SCORING,
            "export const evolveReviewScoring:",
            "",
            0xdbfc_a779_e975_d064,
        ),
        (
            REVIEW_FACTS,
            "const contextOnlyUnknownPolicy:",
            "\n  if (record.resolutionContext",
            0xa416_403c_a987_a0d7,
        ),
        (
            SAFEGUARD,
            "const CONTROL_CHARACTER =",
            "",
            0x6133_e23c_174f_2267,
        ),
        (
            SAFE_WORDS,
            "export const authoredTextRecoveryCopy =",
            "\n/**\n * A closed rejection",
            0x5005_46b1_b12f_6036,
        ),
        (
            REPLY_RESULTS,
            "export const reviewAttemptResultSchema",
            "",
            0x9d9d_f728_5a8a_c842,
        ),
        (
            ATTEMPT,
            "export function hashMarketplaceRequest(",
            "\nexport class MarketplaceAttemptError",
            0xf537_b346_a42b_0315,
        ),
        (
            ATTEMPT,
            "export function marketplaceAttemptBinding(",
            "",
            0x210c_0bcf_123e_2c3e,
        ),
        (
            ATTEMPT_CONTRACTS,
            "export const marketplaceOwnerReceiptSchema",
            "\n  return isMarketplaceListingMutationKind(kind)",
            0x8a66_cf3e_7230_1b79,
        ),
        (
            ATTEMPT_CONTRACTS,
            "function canonicalReviewText(",
            "\n}\n",
            0x45d6_1213_6f57_40a5,
        ),
        (
            OUTCOMES,
            "export async function validateReviewReportOutcome(",
            "",
            0xf7b0_f13b_cc8b_a16c,
        ),
        // `Sales::accept`, for whom the TypeScript asks over HTTP.
        (
            CLIENT,
            "function errorField(",
            "\n}\n",
            0xb690_335d_0712_aec3,
        ),
        (
            CLIENT,
            "function isDefiniteMarketplaceCommandResponse(",
            "\n}\n",
            0xa252_c129_9231_6aa5,
        ),
        (
            ATTEMPT_CLIENT,
            "class MarketplaceCommandRecoveryError",
            "",
            0x348b_2b1f_1971_1600,
        ),
        (
            ATTEMPT_ROUTES,
            "app.get(\"/mutation-attempts/:attemptId\", async (c) => {",
            "\n  });\n",
            0x9048_7c1b_98d6_84b3,
        ),
        (
            LOOKUP,
            "export function createMarketplaceMutationLookup(",
            "",
            0xa14b_2b8b_5ad3_4d68,
        ),
        (
            ATTEMPT_CONTRACTS,
            "export const marketplaceListingMutationKinds",
            "\nexport type MarketplaceMutationKind ",
            0x4924_30ea_a22c_3785,
        ),
        (
            OFFER_ACCESS,
            "export function refuseOfferAttemptAccess(",
            "",
            0x2cee_a8b1_fce0_7c61,
        ),
        (
            ATTEMPT,
            "export function completedMarketplaceAttemptSchema<",
            "\nexport function hashMarketplaceRequest(",
            0x037f_af50_2fc9_d716,
        ),
        (
            RECEIPT,
            "export function marketplaceReceiptHeaders(",
            "\nexport function withMarketplaceAttemptReceipt<",
            0x654d_825f_6ff6_5056,
        ),
        (
            RECEIPT,
            "export function withMarketplaceAttemptReceipt<",
            "",
            0x82ec_c3b1_6be8_f028,
        ),
        (
            REPORT_ROUTES,
            "const reportListingSubmitRateLimiter =",
            "\n\n",
            0xe4b4_3e9e_3e16_d84c,
        ),
        (
            REPORT_ROUTES,
            "function reportErrorResponse(",
            "\nfunction visitorReporterKey(",
            0xe418_e728_4cea_d711,
        ),
        (
            REPORT_ROUTES,
            "const MARKETPLACE_REPORT_SYSTEM_TENANT_ID",
            "\n\n",
            0xc417_0ee7_8476_7475,
        ),
        (
            REPORT_ROUTES,
            "function visitorReporterKey(",
            "\nexport function createMarketplaceReportRoutes(",
            0x5af3_403a_906c_a938,
        ),
        (
            REPORT_ROUTES,
            "app.post(\"/listings/:id/report\", async (c) => {",
            "\n  });\n",
            0x57bb_dcdf_123c_f973,
        ),
        (
            REPORT_ROUTES,
            "app.post(\"/reviews/:id/report\", async (c) => {",
            "\n  });\n",
            0xc1d4_7014_06c3_edac,
        ),
        (
            REPORTS,
            "export function reportValidationError(",
            "\nexport function createMarketplaceReportRuntime(",
            0xdbc6_d5b2_fd74_0f9a,
        ),
        (
            REPORTS,
            "  async function readReport(",
            "\n  /**\n   * The Listing Report Auto-Unlist Policy",
            0xc2c6_015a_9b95_855f,
        ),
        (
            REPORTS,
            "  async function resolveListingReportAutoUnlistPolicy(",
            "\n  return {\n    commandHandler,",
            0x3a49_19ec_faff_f2c6,
        ),
        (
            REPORTS,
            "    async reportListing(",
            "\n    async reportReview(",
            0xb05b_b0fc_1555_4a72,
        ),
        (
            REPORT_POLICY,
            "const defaultListingReportAutoUnlistPolicyValue",
            "",
            0x0fec_adc9_d8d1_0e3e,
        ),
        (
            PACE_POLICY,
            "/** The launch values",
            "",
            0x86c9_15af_87aa_b333,
        ),
        (
            METRICS_POLICY,
            "export const MARKETPLACE_SELLER_BEHAVIORAL_METRICS_LAUNCH_POLICY_VALUE",
            "",
            0xefdb_1457_3285_5b84,
        ),
        (
            REPORT_FACT,
            "export const listingReportAttemptResultSchema",
            "",
            0xf07e_9b1d_ee06_ffc2,
        ),
        (
            REPORTS,
            "    async reportReview(",
            "",
            0x6b5a_e83a_de52_1144,
        ),
        (
            REPORT,
            "export const decideMarketplaceReport:",
            "",
            0xb8c9_c6a6_22c8_53c5,
        ),
        (
            REPORT_FACT,
            "export const reportAttemptFactSchema",
            "\nexport const listingReportAttemptResultSchema",
            0x150d_32f9_8339_7a8f,
        ),
        (
            REPORTER,
            "export function marketplaceReporterFingerprint(",
            "",
            0xbefa_c365_2459_fc6f,
        ),
        (
            ROUTES,
            "function listingAttemptInput(",
            "\n}\n",
            0xea18_4caa_c6c2_e25b,
        ),
        (
            ROUTES,
            "function parseSellerListingAvailabilityReason(",
            "\nfunction isMultipartRequest(",
            0x401b_5145_1726_f438,
        ),
        (
            ROUTES,
            "  app.post(\"/listing-availability/disable\", async (c) => {",
            "\n  });\n",
            0x1a86_177d_8065_2d37,
        ),
        (
            ROUTES,
            "  app.post(\"/listing-availability/enable\", async (c) => {",
            "\n  });\n",
            0x32c7_cccc_d3f6_e520,
        ),
        (
            ROUTES,
            "  app.post(\"/order-capacity\", async (c) => {",
            "\n  });\n",
            0x9f6c_f71d_b91f_8c25,
        ),
        (
            ROUTES,
            "  app.delete(\"/order-capacity\", async (c) => {",
            "\n  });\n",
            0xc02b_d3fd_e0c7_1456,
        ),
        (
            ROUTES,
            "  app.post(\"/listing-availability/away-window\", async (c) => {",
            "\n  });\n",
            0x4067_b851_ba77_c597,
        ),
        (
            ROUTES,
            "  app.delete(\"/listing-availability/away-window\", async (c) => {",
            "\n  });\n",
            0x2373_136d_4bc5_60c2,
        ),
        (
            ERRORS,
            "function classifyListingError(",
            "\n}\n",
            0x086a_b49d_410a_a3ba,
        ),
        (
            RUNTIME,
            "  function attemptFor(",
            "\n  }\n",
            0xf031_656d_056c_3b29,
        ),
        (
            RUNTIME,
            "  async function appendAttemptCommand<",
            "\n  }\n",
            0x10c9_6eee_cb71_9bf2,
        ),
        (
            RUNTIME,
            "    disableSellerListingAvailability: async (",
            "\n    getSellerOrderCapacity:",
            0x7828_9760_99e2_81a9,
        ),
        (
            RUNTIME,
            "    setSellerOrderCapacity: async (",
            "\n    sweepDueSellerAvailabilityRestores:",
            0xb59a_6908_605d_e17b,
        ),
        (
            RUNTIME,
            "    scheduleSellerAwayWindow: async (",
            "\n    sweepDueSellerAwayWindowStarts:",
            0xc9ef_68cc_652a_cbbe,
        ),
        (
            ATTEMPTS,
            "export function listingAttempt(",
            "\nfunction recordedAttemptMatches(",
            0x4466_606a_4e82_ecc3,
        ),
        (
            ATTEMPTS,
            "export async function readListingAttemptReceipt(",
            "\n/** Read-only owner lookup",
            0x575e_a8fe_19c6_95ed,
        ),
        (
            ATTEMPT_CONTRACTS,
            "function canonicalSellerFormText(",
            "\n}\n",
            0x8b81_5f53_5b7a_71ce,
        ),
        (
            ATTEMPT_CONTRACTS,
            "    case \"seller.availability\":\n      return {",
            "\n  }\n",
            0xb6fd_cdfb_d270_a4ae,
        ),
        (
            AWAY,
            "function normalizeIsoDate(",
            "",
            0x5c6a_f3b1_33df_d09c,
        ),
        (
            CAPACITY,
            "function normalizeMaxOpenOrders(",
            "",
            0xe6b8_ea2f_289a_1e35,
        ),
        (
            ROUTES,
            "const ANONYMOUS_RAIL_CAPTURE_RATE_LIMIT_WINDOW_MS",
            "\nconst PUBLIC_STANDARD",
            0x15a9_acbf_4364_9c4d,
        ),
        (
            ROUTES,
            "function requireAnonymousListingDraftOwnerId(",
            "\n}\n",
            0x38a5_6df6_4337_615b,
        ),
        (
            ROUTES,
            "function assertClosedObject(",
            "\n}\n",
            0x8c27_6a36_1eea_25c9,
        ),
        (
            ROUTES,
            "function assertClosedPurchaseLimits(",
            "\nconst momentSchema",
            0x9138_d333_5e2a_ca6f,
        ),
        (
            ROUTES,
            "function parseLimitValue(",
            "\nfunction parseOptionalString(",
            0x05cf_43d6_e92d_f909,
        ),
        (
            ROUTES,
            "function parseSelectedOptions(",
            "\n}\n",
            0x1a2a_6a57_2a52_8b2c,
        ),
        (
            ROUTES,
            "function parseAnonymousListingDraftBody(",
            "\n}\n",
            0x6fd0_0cea_61e1_d1ab,
        ),
        (
            ROUTES,
            "  app.post(\"/listing-draft-intents/:id/claim\", ",
            "\n  });\n",
            0xb582_b61f_be70_0957,
        ),
        (
            ROUTES,
            "  const anonymousListingDraftCaptureRateLimiter =",
            "\n  );\n",
            0xbdfe_ef3d_6da9_7257,
        ),
        (
            ROUTES,
            "  app.post(\"/guest/listing-draft-intents\", ",
            "\n  });\n",
            0x0e9e_1bb9_ec80_0fb2,
        ),
        (
            QUERIES,
            "export async function getInventoryItemSupply(",
            "\n}\n",
            0xf36a_0ee9_7369_b9ae,
        ),
        (
            ROUTES,
            "const PUBLIC_STANDARD_TERMS_PREVIEW_RATE_LIMIT_WINDOW_MS",
            "\nconst LISTING_PHOTO",
            0xa129_bbca_88a7_5ca2,
        ),
        (
            ROUTES,
            "function rateLimitedResponse(",
            "\n}\n",
            0xd95e_f50c_415c_0d1a,
        ),
        (
            ROUTES,
            "  app.post(\"/listings/preview\", ",
            "\n  });\n",
            0x48a5_1803_38f3_81a4,
        ),
        (
            ROUTES,
            "function previewedListingId(",
            "\n}\n",
            0x3347_2744_2fb7_d7ec,
        ),
        (
            ROUTES,
            "  app.post(\"/listings/evidence-readiness/preview\", ",
            "\n  });\n",
            0x705d_8f66_3b63_4ae2,
        ),
        (
            ROUTES,
            "  const publicStandardTermsPreviewRateLimiter =",
            "\n  );\n",
            0x4d4a_e63c_9bf5_9a0e,
        ),
        (
            ROUTES,
            "  app.post(\"/terms/public-standard/listing-preview\", ",
            "\n  });\n",
            0x3dec_363f_fd18_aea3,
        ),
        (
            RUNTIME,
            "  async function quoteListingTerms(",
            "\n  function assertConfirmedFeeQuote(",
            0xbafb_abb4_93c6_2a38,
        ),
        (
            RUNTIME,
            "    previewListingEvidenceReadiness: async (",
            "\n    },\n",
            0x4c15_aea4_2e66_dfcc,
        ),
        (
            RUNTIME,
            "    previewListingTerms: async (",
            "\n    createAnonymousListingDraftIntent,",
            0xdbe7_e953_82c1_0acc,
        ),
        (
            FEE_QUOTES,
            "export function previewListingUnits(",
            "\n}\n",
            0xf8af_8fc4_89e1_3c54,
        ),
        (
            FEE_QUOTES,
            "export const PUBLIC_STANDARD_SELLER_ACCOUNT_TYPE",
            "\n/**\n",
            0x371c_1b35_e05e_2b10,
        ),
        (
            FEE_QUOTES,
            "export async function quotePublicStandardMarketplaceTerms(",
            "",
            0x700f_6d37_88d7_b15f,
        ),
        (
            RUNTIME,
            "function normalizeAnonymousListingDraftRow(",
            "\nexport function createMarketplaceListingRuntime(",
            0xa25b_9a59_ce8b_3dd1,
        ),
        (
            RUNTIME,
            "  async function expireAnonymousListingDraftIntents(",
            "\n  /** No Listing records",
            0xeafc_8640_a9af_dcd1,
        ),
        (
            DOMAIN,
            "export function normalizeListingPriceCurrencyCode(",
            "\n}\n",
            0xafc6_3902_a7a4_1bb7,
        ),
        (
            UNLISTED_ROUTES,
            "const statusByCode",
            "\n};\n",
            0x60e0_5cf5_ba36_9bd3,
        ),
        (
            UNLISTED_ROUTES,
            "export const unlistedStockRevisionSchema",
            "\nexport const unlistedStockPageSchema",
            0x5153_ce6f_3990_8c96,
        ),
        (
            UNLISTED_ROUTES,
            "const startSchema",
            "\n\n",
            0xe74b_16e6_0863_98e3,
        ),
        (
            UNLISTED_ROUTES,
            "  app.post(\"/\", async (c) =>",
            "\n  return app;",
            0xeebc_97d3_b372_cd11,
        ),
        (
            UNLISTED,
            "export const UNLISTED_STOCK_PRICES_MAX",
            ";\n",
            0xfe51_af6a_125f_d2bf,
        ),
        (
            UNLISTED,
            "const MAX_PRICE_CENTS",
            ";\n",
            0x30e0_c517_93bf_7906,
        ),
        (
            UNLISTED,
            "const DEFAULT_CURRENCY",
            ";\n",
            0x5449_0813_abda_b952,
        ),
        (UNLISTED, "const readySql", ";\n", 0xfa4e_d64f_c0e8_60e3),
        (
            UNLISTED,
            "  async function start(",
            "\n  }\n",
            0x9197_ecb2_b4ac_327a,
        ),
        (
            UNLISTED,
            "  async function setPrices(",
            "\n  }\n",
            0x1331_196a_154b_60b8,
        ),
        (
            UNLISTED,
            "  async function confirm(",
            "\n  }\n\n  function changed(",
            0xf615_689f_a935_21ad,
        ),
        (
            UNLISTED,
            "  function changed(",
            "\n  }\n",
            0xb65d_4c7f_52a2_d547,
        ),
        (
            OFFER_ACCESS,
            "export function requireOfferSubmitAccess(",
            "\n}\n",
            0xb462_4546_2ab8_6325,
        ),
        (
            OFFER_ACCESS,
            "export function requireOfferLifecycleAccess(",
            "\n}\n",
            0x0e7d_57df_c8b7_b399,
        ),
        (
            OFFER_ROUTES,
            "const offerLifecycleActions",
            "\nfunction parseAcceptanceBatchOffers(",
            0x004d_6fca_c808_613f,
        ),
        (
            OFFER_ROUTES,
            "const offerRefusals = [",
            "\nfunction parseVersionSelection(",
            0x0012_511f_5f51_862b,
        ),
        (
            OFFER_ERRORS,
            "export class MarketplaceOfferDomainError",
            "",
            0xf25f_b997_938e_165b,
        ),
        (
            OFFER_DOMAIN,
            "function normalizeShippingDestination(",
            "\n}\n",
            0xb990_1998_ba68_b5d3,
        ),
        (
            OFFER_ROUTES,
            "function parseVersionSelection(",
            "\nconst offerSubmissionAccountRateLimiter",
            0x329f_e2af_0932_482c,
        ),
        (
            OFFER_ROUTES,
            "const offerSubmissionAccountRateLimiter",
            "\nconst offerAcceptanceAccountRateLimiter",
            0x38f4_c96c_c078_34cc,
        ),
        (
            OFFER_ROUTES,
            "function rateLimitAccountCommand(",
            "\n}\n",
            0x34b9_16fb_b779_7069,
        ),
        (
            OFFER_ROUTES,
            "  app.post(\"/offers/submitted/bulk\", ",
            "\n  app.get(",
            0xb601_8168_23a3_e703,
        ),
        (
            OFFER_ROUTES,
            "  app.post(\"/offers/submitted\", ",
            "\n  return app;",
            0xa88d_b7c4_0de9_9313,
        ),
        (
            OFFER_ROUTES,
            "  app.post(\"/offers/matches/:id/decline\", ",
            "\n  });\n",
            0xe70e_48c5_2fb3_17d6,
        ),
        (
            OFFER_RUNTIME,
            "export class MarketplaceOfferSubmissionAwayError",
            "\nexport class MarketplaceOfferAcceptanceReadinessError",
            0xc465_9e9c_8f4d_105f,
        ),
        (
            OFFER_RUNTIME,
            "export class MarketplaceOfferLifecycleError",
            "\nexport type MarketplaceOfferAcceptanceResult",
            0x4581_de00_1b1b_bd5f,
        ),
        (
            OFFER_RUNTIME,
            "  async function getCatalogItemSnapshot(",
            "\n  async function quoteOfferAcceptanceTerms(",
            0xbaf9_a65c_2b11_6c90,
        ),
        (
            OFFER_RUNTIME,
            "  async function assertOfferLifecycleAdmitted(",
            "\n  /** The first acceptance",
            0x022e_d47d_b117_d2d9,
        ),
        (
            OFFER_RUNTIME,
            "    submitOffer: async (",
            "\n    previewOfferAcceptanceTerms: async (",
            0x3549_aa27_8ce6_321e,
        ),
        (
            OFFER_RESULTS,
            "",
            "\nexport const offerAcceptanceResultSchema",
            0x02ef_8445_fee1_6e5e,
        ),
        (OFFER_ADMISSION, "", "", 0xc27b_ddc4_9d82_26e8),
        (
            OFFER_AUTHORITY,
            "export class ManagedOfferConflictError",
            "\nexport function createManagedOfferAuthority(",
            0xb186_d155_cd4f_8392,
        ),
        (
            OFFER_AUTHORITY,
            "  async function load(",
            "\n  }\n",
            0xaf96_9e72_b438_930f,
        ),
        (
            OFFER_AUTHORITY,
            "  function guard(",
            "\n  }\n",
            0xcb23_eb57_736a_9c9e,
        ),
        (
            OFFER_DOMAIN,
            "function assert(",
            "\nexport type MarketplaceOfferState",
            0x99be_03b4_d91b_85fc,
        ),
        (
            OFFER_DOMAIN,
            "export function decideManagedMarketplaceOffer(",
            "\nfunction decideOffer(",
            0xcf95_7090_8bf1_7157,
        ),
        (
            OFFER_DOMAIN,
            "    case \"SubmitOffer\":",
            "\n    case \"AcceptOffer\":",
            0x3c42_62f4_bfc8_a6b1,
        ),
        (
            OFFER_DOMAIN,
            "    case \"PauseOffer\":",
            "\n    default:",
            0xb14f_5df5_4467_4c42,
        ),
        (
            OFFER_CONTROLS,
            "function assert(",
            "\nexport type MarketplaceOfferSellerControlState",
            0x4596_7642_5288_3131,
        ),
        (
            OFFER_CONTROLS,
            "export const decideMarketplaceOfferSellerControl",
            "\n};\n",
            0xdb75_aa6f_9cc2_62b1,
        ),
        (
            OFFER_CONTROLS,
            "export const evolveMarketplaceOfferSellerControl",
            "\n};\n",
            0x57db_071a_3e0f_0c72,
        ),
        (
            ATTEMPT_CONTRACTS,
            "export const marketplaceAcceptanceKeySchema",
            ";\n",
            0xc329_63ea_c48c_4733,
        ),
        (
            ATTEMPT,
            "const acceptanceBindingSchema",
            "\nexport function hashMarketplaceRequest(",
            0x250a_840c_2f58_0443,
        ),
        (
            OFFER_ROUTES,
            "function parseAcceptanceBatchOffers(",
            "\n}\n",
            0x66c2_1f44_f3ae_ca12,
        ),
        (
            OFFER_ROUTES,
            "const offerAcceptanceAccountRateLimiter",
            "\nfunction rateLimitAccountCommand(",
            0x8929_7547_34a8_0834,
        ),
        (
            OFFER_ROUTES,
            "  app.get(\"/offers/matches/:id/terms-preview\", ",
            "\n  });\n",
            0xaba6_da25_eb19_76da,
        ),
        (
            OFFER_ROUTES,
            "  app.post(\"/offers/matches/:id/accept\", ",
            "\n  });\n",
            0xa67d_fb77_8bdb_9c3a,
        ),
        (
            OFFER_RESULTS,
            "\nexport const offerAcceptanceResultSchema",
            "",
            0x116c_cc10_a6ac_9253,
        ),
        (
            OFFER_AUTHORITY,
            "  async function acceptance(",
            "\n  }\n",
            0xb11b_73a2_51b4_f525,
        ),
        (
            OFFER_RUNTIME,
            "export class MarketplaceOfferFeeQuoteStaleError",
            "\nexport class MarketplaceOfferSubmissionAwayError",
            0x2155_e0ca_4f73_c7db,
        ),
        (
            OFFER_RUNTIME,
            "export class MarketplaceOfferAcceptanceReadinessError",
            "\nexport class MarketplaceOfferLifecycleError",
            0xbbdb_3bce_85db_27ee,
        ),
        (
            OFFER_RUNTIME,
            "export const MARKETPLACE_ACCEPTANCE_BATCH_OFFER_LIMIT",
            "\n",
            0x3e94_299f_c32c_2396,
        ),
        (
            OFFER_RUNTIME,
            "  async function quoteOfferAcceptanceTerms(",
            "\n  }\n",
            0x082c_592d_90d8_445e,
        ),
        (
            OFFER_RUNTIME,
            "  /** The first acceptance",
            "\n  async function applyManagedOffer(",
            0x1d4b_f020_9386_d0a3,
        ),
        (
            OFFER_RUNTIME,
            "    previewOfferAcceptanceTerms: async (",
            "\n    listSubmittedOffers:",
            0xe930_5c56_f82f_6bac,
        ),
        (
            OFFER_DOMAIN,
            "    case \"AcceptOffer\":",
            "\n    case \"PauseOffer\":",
            0x1c24_59fa_b5da_ce1b,
        ),
        (
            OFFER_QUERIES,
            "const sellerVisibilitySql = (",
            "`;\n",
            0x8fa6_87f2_dd3e_2f29,
        ),
        (
            OFFER_QUERIES,
            "function sellerExactListingJoinSql(",
            "\n}\n",
            0x73f4_cc95_abda_e21f,
        ),
        (
            OFFER_QUERIES,
            "\nexport async function getOfferMatchForListing(",
            "\n}\n",
            0xd086_8a66_b6d7_ded1,
        ),
        (SOLD, "function snapshotAssets(", "", 0x425a_d952_b7ed_0105),
        (
            SHOWN,
            "export function activeListingPhotos(",
            "",
            0xb4e4_0ef0_2159_e558,
        ),
        (
            DOMAIN,
            "    case \"RefreshListingEvidenceRequirements\":",
            "\n    case ",
            0x2415_a7d6_bde7_0149,
        ),
        (OFFER_ABUSE, "", "", 0x49f0_e977_daa5_11c0),
        (
            OFFER_VERSIONS,
            "function normalizeRequiredText(",
            "",
            0xe646_acd9_4676_b745,
        ),
        (
            OFFER_POLICY_ROUTES,
            "  app.post(",
            "\n  });\n",
            0x8093_b730_7021_a537,
        ),
        (
            OFFER_POLICIES,
            "function hash(",
            "\nconst streamId",
            0x8d2a_6d53_853b_60cb,
        ),
        (
            OFFER_POLICIES,
            "  async function execute(",
            "\n  return {\n",
            0x2991_bf2b_b597_4300,
        ),
        (
            OFFER_POLICY_CONTRACTS,
            "",
            "\nexport const buyerOfferPolicyAuditSchema",
            0xe460_d1e1_6231_a3aa,
        ),
        (OFFER_POLICY_RESULT, "", "", 0xc208_9357_0525_56cc),
        (
            OFFER_PAYMENT_ROUTES,
            "  app.post(",
            "\n  });\n",
            0x245f_4832_5ee2_c2c8,
        ),
        (
            PAYMENT,
            "function resultFrom(",
            "\nexport function",
            0x9799_6e4c_3c75_0711,
        ),
        (
            PAYMENT,
            "  async function load(",
            "\n  async function system(",
            0x191a_a739_5ded_1fb5,
        ),
        (PAYMENT_CONTRACTS, "", "", 0xe8fb_a44f_8983_6e06),
        (
            PAYMENT_START,
            "export function decideAuthorization(",
            "",
            0x123e_1270_264a_a902,
        ),
        (
            CONSENT,
            "export function consentActivationGuardAppendInput(",
            "\n}\n",
            0x6f6a_732a_fa56_1205,
        ),
        (
            OFFER_POLICY,
            "export function validateBuyerOfferPolicyTerms(",
            "\n}\n",
            0x92d6_3cd0_56a7_7c90,
        ),
        (
            OFFER_POLICY,
            "export function decideBuyerOfferPolicy(",
            "\n}\n",
            0x8935_a035_6afc_d8c2,
        ),
        (
            OFFER_DOMAIN,
            "    case \"BindOfferToBuyerPolicy\":",
            "\n    case \"SubmitOffer\":",
            0x676c_8b4f_d547_c2ed,
        ),
        (
            MARKET_PRICES,
            "export function createBuyerOfferPricing(",
            "\n}\n",
            0xedec_a4b0_8789_aefa,
        ),
        (
            MARKET_PRICES,
            "export async function loadBuyerOfferMarketPrices(",
            "\n}\n",
            0xb419_eb73_167b_457c,
        ),
        (
            MARKET_TARGETS,
            "function instant(",
            "",
            0x89ed_ce56_9581_e020,
        ),
        (
            OFFER_POLICY,
            "export function assertBuyerOfferPolicySelection(",
            "\n}\n",
            0x1600_0328_4706_c689,
        ),
        (
            OFFER_POLICY,
            "export function assertBuyerOfferPolicyAdmission(",
            "\n}\n",
            0x1301_55e2_387d_cf6c,
        ),
        (
            ATTEMPT_CONTRACTS,
            "export function marketplaceOfferCanonicalRequest(",
            "\n}\n",
            0x8e01_d370_3ad9_3535,
        ),
        (
            HOST_ADMISSION,
            "export function createOfferLifecycleAdmission(",
            "",
            0xda2b_4224_fcf9_d1ec,
        ),
        (
            WITHHELD,
            "export function permissionAwaitsEmailVerification(",
            "\n}\n",
            0x6968_c181_9229_4dc1,
        ),
        (
            ADDRESSES,
            "function normalizeRequiredText(",
            "\nfunction normalizeAddressVerification(",
            0x4f3f_c84b_f319_cfa3,
        ),
        (
            ADDRESSES,
            "export function normalizeAddressSnapshot(",
            "\n}\n",
            0x839b_8a27_ce84_bb75,
        ),
        (
            ROUTES,
            "app.post(\"/listings/:id/price\", async (c) => {",
            "\n  });\n",
            0xc2d7_57af_5c01_d805,
        ),
        (
            ROUTES,
            "app.post(\"/listings/:id/purchase-limits\", async (c) => {",
            "\n  });\n",
            0x5d02_bac2_724b_595b,
        ),
        (
            ROUTES,
            "app.post(\"/listings/:id/photos/reorder\", async (c) => {",
            "\n  });\n",
            0x47c3_a767_467c_5b37,
        ),
        (
            ROUTES,
            "app.post(\"/listings/:id/photos/:photoId/classify\", async (c) => {",
            "\n  });\n",
            0xcc16_897e_4a0b_1304,
        ),
        (
            ROUTES,
            "app.delete(\"/listings/:id/photos/:photoId\", async (c) => {",
            "\n  });\n",
            0x7ea9_2ebb_418b_444f,
        ),
        (
            ROUTES,
            "app.post(\"/listings/:id/photos/views\", async (c) => {",
            "\n  });\n",
            0x61fd_3f83_f13a_fb8a,
        ),
        (
            ROUTES,
            "function photoViews(",
            "\n}\n",
            0x13a7_8597_cd3b_7b06,
        ),
        (PHOTO_VIEWS, "", "", 0x7256_7053_ca48_53e5),
        (
            RUNTIME,
            "    classifyListingPhotos: (",
            "\n      }),\n",
            0x1b16_6572_93a5_3bc1,
        ),
        (
            ROUTES,
            "function orderedPhotoIds(",
            "\n}\n",
            0x497d_4a77_23ed_64bc,
        ),
        (
            RUNTIME,
            "    classifyListingPhoto: async (",
            "\n    },\n",
            0x25e9_5e12_a572_a270,
        ),
        (
            RUNTIME,
            "    removeListingPhoto: async (",
            "\n    },\n",
            0x8bb8_94ca_5d8f_451e,
        ),
        (
            RUNTIME,
            "    reorderListingPhotos: async (",
            "\n    },\n",
            0xc69a_0574_ae3f_04ca,
        ),
        (
            DOMAIN,
            "    case \"ClassifyListingPhoto\": {",
            "    case \"ReplaceListingPhoto\": {",
            0x79f0_4e8e_942c_ccfb,
        ),
        (
            DOMAIN,
            "    case \"RemoveListingPhoto\": {",
            "    case \"RefreshListingEvidenceRequirements\":",
            0xee32_2bc2_bc2e_8fb5,
        ),
        (
            DOMAIN,
            "const LISTING_PHOTO_SLOT_TOKEN_PATTERN =",
            "\n",
            0xe132_2172_c545_e346,
        ),
        (
            DOMAIN,
            "function normalizeSlotToken(",
            "\n}\n",
            0xbf18_3c00_ae8c_6858,
        ),
        (
            SAFEGUARD,
            "export function assertSafeAuthoredText(",
            "\n}\n",
            0x611a_0993_bea1_5537,
        ),
        (
            ROUTES,
            "app.post(\"/listings/:id/certification-number\", async (c) => {",
            "\n  });\n",
            0x9d5f_ff88_5f92_66db,
        ),
        (
            ROUTES,
            "app.post(\"/listings/:id/pause\", async (c) => {",
            "\n  });\n",
            0x344b_6b5d_85f0_f2dc,
        ),
        (
            ROUTES,
            "app.post(\"/listings/:id/withdraw\", async (c) => {",
            "\n  });\n",
            0xf63c_aa56_6299_d6cb,
        ),
        (
            ROUTES,
            "function assertPriceCurrencyInput(",
            "\n}\n",
            0x6d93_d138_ce40_a566,
        ),
        (
            ROUTES,
            "function parsePurchaseLimits(",
            "\n}\n",
            0x0f0a_1e94_e5c8_a533,
        ),
        (
            RUNTIME,
            "function normalizePriceAmount(",
            "\n}\n",
            0x86bd_081f_5390_4551,
        ),
        (
            RUNTIME,
            "  async function decidedAgainOnConflict<",
            "\n  }\n",
            0xc597_f767_2dee_ae99,
        ),
        (
            RUNTIME,
            "    updateListingPrice: async (",
            "\n    },\n",
            0x559e_f566_2131_0fbe,
        ),
        (
            RUNTIME,
            "    updateListingPurchaseLimits: async (",
            "\n    },\n",
            0x193e_ae26_e283_f862,
        ),
        (
            RUNTIME,
            "    setListingCertificationNumber: async (",
            "\n    },\n",
            0xb8dd_c2bf_2e72_992c,
        ),
        (
            RUNTIME,
            "    pauseListing: async (",
            "\n    },\n",
            0x8948_3047_c3b8_2e16,
        ),
        (
            RUNTIME,
            "    withdrawListing: async (",
            "\n    },\n",
            0xa97d_2272_d392_e92f,
        ),
        (
            DOMAIN,
            "    case \"UpdateListingPrice\": {",
            "\n    case ",
            0xe900_42ca_ce3f_3bc6,
        ),
        (
            DOMAIN,
            "    case \"UpdateListingPurchaseLimits\": {",
            "\n    case \"AddListingPhotos",
            0x25a0_bb76_d99d_030c,
        ),
        (
            DOMAIN,
            "    case \"PauseListing\": {",
            "\n    case ",
            0x24db_3396_e1a2_73f9,
        ),
        (
            DOMAIN,
            "    case \"WithdrawListing\":",
            "\n    default:",
            0x662c_ced7_1085_2fa9,
        ),
        (
            DOMAIN,
            "    case \"marketplace.listing.purchase-limits-updated\":",
            "\n    case ",
            0x3a29_2e82_a4bb_b140,
        ),
        (
            DOMAIN,
            "    case \"marketplace.listing.quantity-cap-updated\":",
            "\n    case ",
            0xed7e_a276_a1cc_5d09,
        ),
        (
            DOMAIN,
            "    case \"marketplace.listing.paused\":",
            "\n    case ",
            0xc6c1_f2f8_ea69_e65c,
        ),
        (
            DOMAIN,
            "    case \"marketplace.listing.withdrawn\":",
            "\n    case ",
            0xca42_3f89_d2ba_201a,
        ),
        (
            DOMAIN,
            "    case \"marketplace.listing.channel-activated\":",
            "\n    case ",
            0x2051_0e77_041d_73b9,
        ),
        (
            DOMAIN,
            "    case \"marketplace.listing.certification-number-set\":",
            "\n    case ",
            0x6466_54db_d90a_436c,
        ),
        (
            DOMAIN,
            "    case \"marketplace.listing.published\":",
            "\n    case ",
            0xac5d_3887_9269_2376,
        ),
        (
            DOMAIN,
            "export function assertNativeListingCommand(",
            "\n}\n",
            0xc3ca_efb4_8b77_3088,
        ),
        (
            DOMAIN,
            "function reasonKeptWhileSold(",
            "\n}\n",
            0x70ff_fec9_5a81_5312,
        ),
        (
            DOMAIN,
            "function normalizePurchaseLimitValue(",
            "\n}\n",
            0x50d1_49fe_989e_9c0f,
        ),
        (
            DOMAIN,
            "export function normalizePurchaseLimits(",
            "\n}\n",
            0x8b45_176f_7386_0955,
        ),
        (
            DOMAIN,
            "function isPurchaseLimitsUnchanged(",
            "\n}\n",
            0x917e_d935_fb3e_ac06,
        ),
        (
            DOMAIN,
            "function normalizeCertificationNumber(",
            "\n}\n",
            0xfdb6_e80b_8339_06d1,
        ),
        (
            ROUTES,
            "app.post(\"/listings/:id/quantity-cap\", async (c) => {",
            "\n  });\n",
            0x3de4_0cff_1196_e0b7,
        ),
        (
            ROUTES,
            "app.post(\"/listings/:id/publish\", async (c) => {",
            "\n  });\n",
            0xbb3e_6532_0e36_2bcf,
        ),
        (
            RUNTIME,
            "  async function commitCapacityBoundListingCommand(",
            "\n  }\n",
            0x5dac_79af_4930_2855,
        ),
        (
            RUNTIME,
            "  async function registeredInventoryListingIds(",
            "\n  }\n",
            0xbf3e_da9d_de02_59de,
        ),
        (
            RUNTIME,
            "  async function everythingInStock(",
            "\n  }\n",
            0xd24d_813d_1d3b_1172,
        ),
        (
            RUNTIME,
            "  async function loadInventoryListings(",
            "\n  }\n",
            0x1864_84ed_92b6_84b1,
        ),
        (
            RUNTIME,
            "  async function inventoryCapacityRecoveryEvents(",
            "\n  }\n",
            0xe26b_f96c_eb7b_fd43,
        ),
        (
            RUNTIME,
            "  async function discoverInventoryListingIds(",
            "\n  }\n",
            0x71ee_ce4a_ad90_10b5,
        ),
        (
            RUNTIME,
            "    updateListingQuantityCap: async (",
            "\n    },\n",
            0x1b6a_64dc_13d0_7afd,
        ),
        (
            RUNTIME,
            "    publishListing: async (",
            "\n    },\n",
            0x12de_5da3_162f_3b07,
        ),
        (
            DOMAIN,
            "export function decideMarketplaceListing(",
            "\n  switch (command.type) {",
            0x4e6f_9e2d_dc30_c6fb,
        ),
        (
            DOMAIN,
            "    case \"UpdateListingQuantityCap\": {",
            "\n    case ",
            0xc5d6_9b9f_a0c3_60bc,
        ),
        (
            DOMAIN,
            "    case \"RefreshListingEvidenceRequirements\":",
            "\n    case ",
            0x2415_a7d6_bde7_0149,
        ),
        (
            DOMAIN,
            "    case \"PublishListing\":",
            "\n    case ",
            0x2d3f_59ee_82fa_2994,
        ),
        (
            DOMAIN,
            "export function isListingQuantitySold(",
            "\n}\n",
            0x419b_8a33_f890_e327,
        ),
        (
            DOMAIN,
            "export function assertListingQuantityLeft(",
            "\n}\n",
            0xb117_2d96_17c1_299b,
        ),
        (
            DOMAIN,
            "function pausedAfterSold(",
            "\n}\n",
            0x6df8_7025_d9af_0eb3,
        ),
        (
            DOMAIN,
            "export function assertListingCertificationNumberForPublication(",
            "\n}\n",
            0x1043_6293_c3bc_32ec,
        ),
        (
            SHELF,
            "export const decideInventoryListingCapacity:",
            "\n};\n",
            0x4c9b_5048_54bc_a052,
        ),
        (
            SHELF,
            "export const evolveInventoryListingCapacity:",
            "\n});\n",
            0xf77a_5e00_af53_f4e9,
        ),
        (SHELF, "type ListedQuantity =", "", 0x70ae_80b6_52c9_371e),
        (
            FEE_LOCKS,
            "export function normalizeMarketplaceListingFeeLock(",
            "\n}\n",
            0xaa51_7a83_8302_328b,
        ),
        (
            FEE_LOCKS,
            "export function resizeMarketplaceListingFeeLocks(",
            "\n}\n",
            0x2041_e921_2bfa_2ccb,
        ),
        (
            FEE_LOCKS,
            "export function splitNewestFeeLockUnits(",
            "\n}\n",
            0x73d9_7657_5727_a4e4,
        ),
        (
            MADE,
            "export const LISTINGS_CREATED_FOR_ITEMS_SQL",
            "",
            0xffa2_cdb5_e71c_53b9,
        ),
        (
            FEE_QUOTES,
            "export function feeLockFromMarketplaceTermsQuote(",
            "\n}\n",
            0xb2b5_1967_5185_e4b3,
        ),
        (
            ATTEMPT_CONTRACTS,
            "export function canonicalMarketplaceMoneyAmount(",
            "\n}\n",
            0x856b_9191_1926_38c7,
        ),
        (
            ATTEMPT_CONTRACTS,
            "function canonicalPurchaseLimits(",
            "\n}\n",
            0x0879_09fe_9efa_9906,
        ),
        (
            ATTEMPT_CONTRACTS,
            "export function marketplaceListingCanonicalRequest(",
            "\n}\n",
            0x0e2e_1bd1_c7c6_2dad,
        ),
        (
            SERVICES,
            "const listingPredicateEvents = new Set([",
            "\n]);\n",
            0xe580_2e95_c64e_5f56,
        ),
        (
            SERVICES,
            "    ownerPredicates: {",
            "\n    },\n",
            0x0745_9c1f_7c00_2364,
        ),
        (
            ROUTES,
            "  app.post(\"/listings\", async (c) => {",
            "\n  });\n",
            0xb466_6f50_04d8_d06f,
        ),
        (
            ROUTES,
            "function isMultipartRequest(",
            "\n}\n",
            0x2793_b517_6b20_1603,
        ),
        (
            ROUTES,
            "function parseListingGradedCardSnapshot(",
            "\n}\n",
            0x9d41_f2b2_037b_d51c,
        ),
        (
            ROUTES,
            "function parseListingRequestId<",
            "\n}\n",
            0x95d3_0511_9d04_fa20,
        ),
        (
            ROUTES,
            "function parseListingIdOverride(",
            "\n}\n",
            0xa8a3_1806_bf52_2bfe,
        ),
        (
            ROUTES,
            "function parseInventorySnapshot(",
            "\n}\n",
            0x3966_c7a2_bed3_e446,
        ),
        (
            ROUTES,
            "function parseNewListingQuantity(",
            "\n}\n",
            0x1e8d_a210_1275_71f9,
        ),
        (
            ROUTES,
            "function parseJsonObject(",
            "\n}\n",
            0x3f21_1387_a9cc_5faf,
        ),
        (
            ROUTES,
            "function parseSnapshotTypedId<",
            "\n}\n",
            0x1bc5_353b_0bba_12ed,
        ),
        (
            ROUTES,
            "function parseSnapshotProductId(",
            "\n}\n",
            0x764d_9797_1a5b_047e,
        ),
        (
            ROUTES,
            "function parseSnapshotQuantity(",
            "\n}\n",
            0x66aa_63f7_aee6_e7fc,
        ),
        (
            SNAPSHOTS,
            "const requiredTextSchema",
            "\nexport { parseGradedCardSnapshot };\n",
            0x3df4_a479_5dc3_791d,
        ),
        (
            GRADED,
            "const nullableTextSchema",
            "\n/**\n",
            0x9f70_31bc_b00e_2afb,
        ),
        (
            GRADED,
            "export const gradedCardSnapshotSchema",
            "\n});\n",
            0xf0e2_f446_0fc0_4be4,
        ),
        (
            GRADED,
            "export function parseGradedCardSnapshot(",
            "\n}\n",
            0x8dea_da84_4ec8_38c3,
        ),
        (
            TYPED_IDS,
            "export function parseTypedIdBoundary<",
            "\n}\n",
            0x6848_9291_50d0_3423,
        ),
        (
            TYPED_IDS,
            "export function parseOptionalTypedIdBoundary<",
            "\n}\n",
            0x8fdc_537f_29c9_5467,
        ),
        (
            PRIMITIVE_IDS,
            "export function parseTypedId<",
            "\n}\n",
            0xa1b4_90b3_02cf_eeda,
        ),
        (
            PRIMITIVE_IDS,
            "export function parseListingId(",
            "\n}\n",
            0x7c8a_f6eb_453e_fcdd,
        ),
        (
            MONEY,
            "function parseMoneyCents(",
            "\n}\n",
            0xddbe_4904_70d7_d78f,
        ),
        (
            RUNTIME,
            "  async function commitListingCreation(",
            "\n  }\n",
            0xdfda_d5b3_c5cd_02f7,
        ),
        (
            RUNTIME,
            "  async function createListingWithSource(",
            "  async function addListingPhotos(",
            0x4229_6afd_d729_99e9,
        ),
        (
            RUNTIME,
            "  async function upsertBatchInventorySnapshot(",
            "\n  }\n",
            0x00d1_7a2d_9d43_9803,
        ),
        (
            RUNTIME,
            "  async function resolveInventoryRecordedItem(",
            "\n  }\n",
            0x68a9_8213_07b4_d796,
        ),
        (
            RUNTIME,
            "  async function resolveInventoryCurrentItem(",
            "\n  }\n",
            0x994d_8b3c_87ad_70bf,
        ),
        (
            RUNTIME,
            "    createListingFromInventorySnapshot: async (",
            "\n    },\n",
            0x1916_ff87_5da4_8d1a,
        ),
        (
            ATTEMPTS,
            "export function attemptListingId(",
            "\n}\n",
            0x883a_f84f_a5fe_dfcc,
        ),
        (
            DOMAIN,
            "    case \"CreateListing\": {",
            "    case \"AcceptListingTargetPrice\": {",
            0x4525_29e3_c03f_5e88,
        ),
        (
            DOMAIN,
            "export const initialMarketplaceListingState:",
            "\n};\n",
            0x4bf2_946e_ebf4_5519,
        ),
        (
            DOMAIN,
            "export const evolveMarketplaceListing:",
            "\n};\n",
            0x6c71_12d2_b03c_ebe3,
        ),
    ];
    let moved: Vec<String> = pins
        .iter()
        .filter_map(|&(source, from, to, pin)| {
            let now = hash(&part(source, from, to));
            (now != pin).then(|| format!("{from} {now:#018x}"))
        })
        .collect();
    assert_eq!(moved, [""; 0]);
}

/// The words of a list that is written once, between two marks.
fn listed(source: &str, from: &str, to: &str) -> Vec<String> {
    let list = part(source, from, to);
    let words = list.split('"').skip(1).step_by(2);
    words.map(str::to_owned).collect()
}

/// Every change of the runtime that has a name goes through the check of what a form prepared.
#[test]
fn a_named_change_is_held_to_what_was_prepared() {
    let imported = "  runBoundListingAttempt as runListingAttempt,\n";
    assert!(RUNTIME.contains(imported));
    assert_eq!(RUNTIME.matches("runBoundListingAttempt").count(), 1);
}

#[test]
fn a_command_is_named_in_the_same_words() {
    let families = listed(BATCHES, "const listingBatchFamilies = [", "]");
    assert_eq!(
        families,
        batches::FAMILIES.each_ref().map(|family| family.name)
    );
    let commands = part(BATCHES, "export const listingRecoveryCommands = {", "\n}");
    let commands = commands.lines().skip(1).map(|line| {
        let (intent, command) = line.trim().split_once(": ").unwrap();
        let command = command.trim_matches(['[', ']', ',']);
        let mut words = command.split(", ").map(|word| word.trim_matches('"'));
        let mut next = || words.next().unwrap();
        (intent.trim_matches('"'), next(), next(), next() == "true")
    });
    let commands: Vec<_> = commands.collect();
    assert_eq!(commands, batches::COMMANDS);
    let fields = listed(CONTRACTS, "export const listingRecoveryFields = [", "]");
    assert_eq!(fields, batch_prepare::FIELDS);
    let failed = format!(
        "\"marketplace.features.listings.api.route.request.failed\": \"{}\",",
        batch_changes::FAILED
    );
    assert_eq!(WORDS.matches(&failed).count(), 1);
}

/// The page of listings a command reads back is the row this reads for its seller.
#[test]
fn a_listing_is_read_with_the_same_columns() {
    let columns = listings::COLUMNS;
    let whole = format!("SELECT {columns} FROM marketplace_listing_pages WHERE listing_id = $1");
    assert_eq!(whole, LISTING);
}

const BASE: &str = "/api/marketplace";

/// The seller's desk, which has a crate of its own.
const LEFT: [&str; 1] = ["GET /account/seller-attention-queue"];

/// What the TypeScript still changes.
const LEFT_CHANGES: [&str; 2] = [
    "POST /account/listings/{id}/target-price",
    "POST /account/listings/{id}/activate-channel",
];

/// Each mount of the context, the function that builds it, and the file that has it.
const MOUNTS: [(&str, &str); 3] = [
    ("buildMarketplaceApi", API),
    ("buildReviewApi", REVIEW_API),
    ("buildSellerMetricsApi", METRICS_API),
];

/// The function that registers the routes of each part, and the file that has it.
const PARTS: [(&str, &str); 17] = [
    ("createMarketplaceMutationRecoveryRoutes", ATTEMPT_ROUTES),
    ("createBuyerOfferPolicyRoutes", OFFER_POLICY_ROUTES),
    (
        "createOfferPaymentAuthorizationRoutes",
        OFFER_PAYMENT_ROUTES,
    ),
    ("createAccountSubmittedOfferRoutes", OFFER_ROUTES),
    ("createAccountListingRoutes", ROUTES),
    ("createAccountOfferMatchRoutes", OFFER_ROUTES),
    ("createSellerAttentionQueueRoutes", DESK_ROUTES),
    ("createUnlistedStockRoutes", UNLISTED_ROUTES),
    ("createPublicListingRoutes", ROUTES),
    ("createMarketplaceReportRoutes", REPORT_ROUTES),
    ("createListingGatePolicyRoutes", GATE_ROUTES),
    ("createListingEvidencePolicyRoutes", EVIDENCE_POLICY_ROUTES),
    ("createOfferPaymentConsentActivationRoutes", CONSENT_ROUTES),
    ("createAccountReviewRoutes", REVIEW_ROUTES),
    ("createPublicReputationRoutes", REVIEW_ROUTES),
    ("createAccountSellerMetricsRoutes", METRICS_ROUTES),
    ("createPublicSellerMetricsRoutes", METRICS_ROUTES),
];

/// The routes a function registers, with their parameters as a rule writes them.
fn registered(under: &str, code: &str) -> Vec<String> {
    // Another way to register one would be missed below.
    for unknown in ["app.all(", "app.on(", "app.route("] {
        assert!(!code.contains(unknown), "{under}: {unknown}");
    }
    let methods = ["get", "post", "put", "patch", "delete"].into_iter();
    let routes = methods.flat_map(|method| {
        let begins = format!("app.{method}(");
        let routes = code.split(begins.as_str()).skip(1);
        routes.map(|rest| (method, rest)).collect::<Vec<_>>()
    });
    routes
        .map(|(method, rest)| {
            let path = rest.split('"').nth(1).unwrap();
            let segments = path
                .split('/')
                .map(|segment| match segment.strip_prefix(':') {
                    Some(name) => format!("{{{name}}}"),
                    None => segment.to_owned(),
                });
            let path = segments.collect::<Vec<_>>().join("/");
            let under = under.trim_end_matches('/');
            let method = method.to_uppercase();
            format!("{method} {under}{}", path.trim_end_matches('/'))
        })
        .collect()
}

/// A route the TypeScript gains must be moved here, or be left to it on purpose.
#[test]
fn every_route_is_here_or_left_on_purpose() {
    let mount = format!("mountPath: \"{BASE}\"");
    let built = INDEX.split(&mount).skip(1).map(|mount| {
        let (_, router) = mount.split_once("router: ").unwrap();
        router.split_once('(').unwrap().0
    });
    let built: Vec<&str> = built.collect();
    assert_eq!(built, MOUNTS.map(|(name, _)| name));
    let mut offered = Vec::new();
    let mut mounted = Vec::new();
    for (name, source) in MOUNTS {
        let routes = part(source, &format!("export function {name}("), "\n}\n");
        // One that registers a route itself would be missed below.
        assert!(
            !["get", "post", "put", "patch", "delete", "all", "on"]
                .iter()
                .any(|method| { routes.contains(&format!("app.{method}(")) }),
            "{name}"
        );
        let routes: String = routes.split_whitespace().collect();
        for route in routes.split("app.route(\"").skip(1) {
            let (under, rest) = route.split_once("\",").unwrap();
            let (function, _) = rest.split_once('(').unwrap();
            let mut parts = PARTS.iter();
            let (_, source) = parts
                .find(|(name, _)| *name == function)
                .unwrap_or_else(|| panic!("{function} is not known here"));
            let code = part(source, &format!("export function {function}("), "\n}\n");
            offered.extend(registered(under, &code));
            mounted.push(function.to_owned());
        }
    }
    assert_eq!(mounted, PARTS.map(|(name, _)| name));
    offered.sort_unstable();
    let rules = CONTEXT.mount.rules;
    let left = LEFT.into_iter().chain(LEFT_CHANGES);
    for left in left.clone() {
        let (method, path) = left.split_once(' ').unwrap();
        let path = format!("{BASE}{path}");
        let taken = |rule: &Rule| rule.method == *method && takes(rule.path, &path);
        assert!(!rules.iter().any(taken), "{left}");
    }
    let here = rules.iter().map(|rule| {
        let path = rule.path.strip_prefix(BASE).unwrap();
        format!("{} {path}", rule.method)
    });
    let mut here: Vec<String> = here.chain(left.map(str::to_owned)).collect();
    here.sort_unstable();
    assert_eq!(here, offered);
}

/// Whether a path is one a pattern stands for, whose parameters begin with a brace or a colon.
fn takes(pattern: &str, path: &str) -> bool {
    let (wanted, given) = (pattern.split('/'), path.split('/'));
    wanted.clone().count() == given.clone().count()
        && wanted
            .zip(given)
            .all(|(wanted, given)| wanted.starts_with(['{', ':']) || wanted == given)
}

/// Of the reads here only those of a product and of what is told of an account ask nobody who they are.
/// What a buyer allows is asked for in one place for all the routes of its part.
#[test]
fn a_read_asks_for_what_its_handler_asks_for() {
    for rule in reads() {
        let path = rule.path.strip_prefix(BASE).unwrap();
        let own = path.strip_prefix("/account");
        let path = own.filter(|own| own.starts_with('/')).unwrap_or(path);
        let path = path.replace('{', ":").replace('}', "");
        let own = [
            ("/offer-policies", OFFER_POLICY_ROUTES),
            ("/offer-payment", OFFER_PAYMENT_ROUTES),
        ];
        if let Some((_, source)) = own.iter().find(|(under, _)| path.starts_with(under)) {
            let asks = part(source, "  app.use(\"*\", ", "\n  });\n");
            assert!(
                asks.contains("if (!actor || !context) return c.json("),
                "{path}"
            );
            assert!(
                asks.contains("const refused = refuseOfferAccess(c);"),
                "{path}"
            );
            assert_eq!(rule.access, Access::Permission("offers.view"), "{path}");
            let refusals = Refusals {
                signed_out: None,
                forbidden: Some(routes::FORBIDDEN),
            };
            assert_eq!(rule.refusals, refusals, "{path}");
            continue;
        }
        if path.starts_with("/unlisted-stock") {
            let asks = part(UNLISTED_ROUTES, "  app.use(\"*\", ", "\n  });\n");
            let refusals = Refusals {
                signed_out: Some("authentication_required"),
                forbidden: Some("authorization_forbidden"),
            };
            for told in [refusals.signed_out, refusals.forbidden]
                .into_iter()
                .flatten()
            {
                let line = format!("{{ code: \"{told}\", message: \"{told}\" }}");
                assert_eq!(asks.matches(&line).count(), 1, "{path}");
            }
            assert!(asks.contains(" : \"listings.view\";"), "{path}");
            assert_eq!(rule.access, Access::Permission("listings.view"), "{path}");
            assert_eq!(rule.refusals, refusals, "{path}");
            continue;
        }
        // Where the routes of each part begin, which its own file leaves out.
        let parts = [
            ("/offers/", "/offers/", OFFER_ROUTES),
            ("/reviews/", "/", REVIEW_ROUTES),
            (
                "/accounts/:accountId/behavioral",
                "/:accountId/behavioral",
                METRICS_ROUTES,
            ),
            ("/accounts/", "/", REVIEW_ROUTES),
            ("/seller-metrics", "/", METRICS_ROUTES),
            ("/listing-gate-policy/", "/", GATE_ROUTES),
            ("/listing-gate-policy", "/", GATE_ROUTES),
            ("/listing-evidence-policy/", "/", EVIDENCE_POLICY_ROUTES),
            ("/listing-evidence-policy", "/", EVIDENCE_POLICY_ROUTES),
            ("/mutation-attempts/", "/mutation-attempts/", ATTEMPT_ROUTES),
        ];
        let mut parts = parts.iter().filter_map(|(under, own, source)| {
            let rest = path.strip_prefix(under)?;
            Some((format!("{own}{rest}"), *source))
        });
        let (registered, source) = parts.next().unwrap_or_else(|| (path.clone(), ROUTES));
        let handler = part(source, &format!("app.get(\"{registered}\", "), "\n  });\n");
        let asked = [
            (
                "requireListingAccess(c, \"listings.view\")",
                "listings.view",
            ),
            ("requireOfferAccess(c, \"offers.view\")", "offers.view"),
            // The handler here asks for the other of the two itself.
            ("requireOfferMatchReadAccess(c)", "offers.view"),
            (
                "requireReviewAccess(c, \"reputation.view\")",
                "reputation.view",
            ),
            (
                "actor.permissions.includes(\"listings.view\")",
                "listings.view",
            ),
            (
                "requireAccess(c, \"platform-policy.view\")",
                "platform-policy.view",
            ),
            (
                "requireAccess(c, \"listing-evidence-policy.view\")",
                "listing-evidence-policy.view",
            ),
        ];
        let mut asked = asked.iter().filter(|(asks, _)| handler.contains(asks));
        let wanted = match asked.next() {
            Some((_, permission)) => Access::Permission(permission),
            None if handler.contains(
                "if (!actor) return c.json({ error: { code: \"authentication_required\" } }, 401);",
            ) =>
            {
                Access::SignedIn
            }
            // It tells more to the account it is of.
            None if handler.contains("const actor = c.get(\"actor\");") => Access::Optional,
            None => Access::Open,
        };
        assert_eq!(rule.access, wanted, "{path}");
    }
}

fn reads() -> impl Iterator<Item = &'static Rule> {
    let rules = CONTEXT.mount.rules.iter();
    rules.filter(|rule| rule.method == Method::GET)
}

/// The routes that change something: who may, and that none waits for a projection.
#[test]
fn a_change_asks_for_what_its_handler_asks_for() {
    let words = CONTEXT.mount.rules[0].refusals;
    let mut rules = CONTEXT.mount.rules.iter();
    let changes = rules.by_ref().filter(|rule| rule.method != Method::GET);
    let mut count = 0;
    for rule in changes {
        count += 1;
        assert_eq!(rule.waits, Waits::None, "{}", rule.path);
        let path = rule.path.strip_prefix(BASE).unwrap();
        let path = path.replace('{', ":").replace('}', "");
        if path.contains("-policy") {
            // Its words are those of the reads beside it.
            let (own, routes, permission) = match path.strip_prefix("/listing-gate-policy") {
                Some(own) => (own, GATE_ROUTES, "platform-policy.manage"),
                None => (
                    path.strip_prefix("/listing-evidence-policy").unwrap(),
                    EVIDENCE_POLICY_ROUTES,
                    match path.rsplit('/').next() {
                        Some("validate") => "listing-evidence-policy.validate",
                        Some("activate") => "listing-evidence-policy.activate",
                        _ => "listing-evidence-policy.draft",
                    },
                ),
            };
            let own = if own.is_empty() { "/" } else { own };
            let method = rule.method.as_str().to_lowercase();
            let handler = part(routes, &format!("app.{method}(\"{own}\", "), "\n  });\n");
            let asks = format!("requireAccess(c, \"{permission}\")");
            assert_eq!(handler.matches(&asks).count(), 1, "{path}");
            assert_eq!(rule.access, Access::Permission(permission), "{path}");
            let root = format!("{BASE}/{}", path.split('/').nth(1).unwrap());
            let read = reads().find(|read| read.path == root);
            assert_eq!(rule.refusals, read.unwrap().refusals, "{path}");
            continue;
        }
        if path == "/policies/offer-payment-consent/activate" {
            // It says a code of its own to each caller it turns away, and so does `consent::activate`.
            let handler = part(
                CONSENT_ROUTES,
                &format!("app.post(\"{path}\", "),
                "\n  });\n",
            );
            let asks = "if (!hasPermission(actor, \"platform-policy.manage\"))";
            assert_eq!(handler.matches(asks).count(), 1);
            assert_eq!(rule.access, Access::SignedIn);
            let refusals = Refusals {
                signed_out: None,
                forbidden: None,
            };
            assert_eq!(rule.refusals, refusals);
            continue;
        }
        if path == "/reviews/:id/report" {
            let handler = part(
                REPORT_ROUTES,
                &format!("app.post(\"{path}\", "),
                "\n  });\n",
            );
            assert!(!handler.contains("permissions"));
            let refused = "code: \"authentication_required\",\n            message: t(\"marketplace.features.reports.api.reporter.required\"),";
            assert_eq!(handler.matches(refused).count(), 2);
            assert_eq!(rule.access, Access::SignedIn);
            let refusals = Refusals {
                signed_out: Some(reports::REPORTER_REQUIRED),
                forbidden: None,
            };
            assert_eq!(rule.refusals, refusals);
            continue;
        }
        if path == "/listings/:id/report" {
            let handler = part(
                REPORT_ROUTES,
                &format!("app.post(\"{path}\", "),
                "\n  });\n",
            );
            assert!(!handler.contains("permissions"));
            assert_eq!(handler.matches("if (!actor && !visitorKey)").count(), 1);
            assert_eq!(rule.access, Access::Optional);
            continue;
        }
        if path == "/guest/listing-draft-intents" || path.starts_with("/terms/") {
            let handler = part(ROUTES, &format!("app.post(\"{path}\", "), "\n  });\n");
            assert!(!handler.contains("Access(") && !handler.contains("actor"));
            assert_eq!(rule.access, Access::Open);
            continue;
        }
        if path.starts_with("/account/unlisted-stock") {
            // One place asks for all of them, as for the reads.
            let asks = part(UNLISTED_ROUTES, "  app.use(\"*\", ", "\n  });\n");
            let asks_for = "c.req.method === \"POST\" ? \"listings.manage\"";
            assert_eq!(asks.matches(asks_for).count(), 1, "{path}");
            assert_eq!(rule.access, Access::Permission("listings.manage"), "{path}");
            let read = reads().find(|read| read.path.ends_with("/unlisted-stock"));
            assert_eq!(rule.refusals, read.unwrap().refusals, "{path}");
            continue;
        }
        if let Some(own) = path
            .strip_prefix("/account")
            .filter(|own| own.starts_with("/offers/"))
        {
            assert_eq!(rule.refusals, words, "{path}");
            let handler = match own.strip_prefix("/offers/submitted/:id/") {
                Some(step) if step != "price" => {
                    let registered = format!("app.post(\"{own}\", changeLifecycle(\"{step}\"));");
                    assert_eq!(OFFER_ROUTES.matches(&registered).count(), 1, "{path}");
                    part(OFFER_ROUTES, "  const changeLifecycle = ", "\n  };\n")
                }
                _ => {
                    let method = rule.method.as_str().to_lowercase();
                    let from = format!("app.{method}(\"{own}\", ");
                    part(OFFER_ROUTES, &from, "\n  });\n")
                }
            };
            // The handlers here ask whether a caller may, where a permission alone does not say it.
            let (asks, access) = match own {
                "/offers/submitted" => ("requireOfferSubmitAccess(c)", Access::SignedIn),
                "/offers/matches/:id/decline" | "/offers/matches/:id/accept" => {
                    let asks = "requireOfferAccess(c, \"offers.manage\")";
                    (asks, Access::Permission("offers.manage"))
                }
                _ => ("requireOfferLifecycleAccess(c)", Access::SignedIn),
            };
            assert_eq!(handler.matches(asks).count(), 1, "{path}");
            assert_eq!(rule.access, access, "{path}");
            continue;
        }
        let standing = match path.as_str() {
            "/account/offer-policies/:id/commands" => Some(OFFER_POLICY_ROUTES),
            "/account/offer-payment/commands" => Some(OFFER_PAYMENT_ROUTES),
            _ => None,
        };
        if let Some(routes) = standing {
            // One place asks for all of them, as for the reads, and says a code alone where nobody is signed in.
            let asks = part(routes, "  app.use(\"*\", ", "\n  });\n");
            assert_eq!(asks.matches("refuseOfferAccess(c)").count(), 1, "{path}");
            let commands = "requireOfferLifecycleAccess(c)).response";
            let asks = part(OFFER_ACCESS, "export function refuseOfferAccess(", "\n}\n");
            assert_eq!(asks.matches(commands).count(), 1);
            assert_eq!(rule.access, Access::SignedIn, "{path}");
            let read = reads().find(|read| read.path.ends_with("/offer-policies"));
            assert_eq!(rule.refusals, read.unwrap().refusals, "{path}");
            continue;
        }
        if let Some(own) = path.strip_prefix("/account") {
            let method = rule.method.as_str().to_lowercase();
            let handler = part(ROUTES, &format!("app.{method}(\"{own}\", "), "\n  });\n");
            let asks = "requireListingAccess(c, \"listings.manage\")";
            assert_eq!(handler.matches(asks).count(), 1, "{path}");
            assert_eq!(rule.access, Access::Permission("listings.manage"), "{path}");
            assert_eq!(rule.refusals, words, "{path}");
            continue;
        }
        let own = match path.strip_prefix("/reviews").unwrap() {
            "" => "/",
            own => own,
        };
        let handler = part(REVIEW_ROUTES, &format!("app.post(\"{own}\", "), "\n  });\n");
        let asks = "requireReviewAccess(c, \"reputation.manage\")";
        assert_eq!(handler.matches(asks).count(), 1, "{path}");
        let is_limited = handler.contains("rateLimitedAuthoring(access.actor.accountId)");
        assert_eq!(is_limited, own != "/:id/withdraw", "{path}");
        assert_eq!(
            rule.access,
            Access::Permission("reputation.manage"),
            "{path}"
        );
        assert_eq!(rule.refusals, words, "{path}");
    }
    assert_eq!(count, 56);
}

/// What a document of each policy says of its values, and what its changes are refused with.
#[test]
fn the_policies_are_declared_in_the_same_words() {
    for (source, policy) in [
        (GATE_POLICY, gate::POLICY),
        (POLICY, evidence_policy::POLICY),
    ] {
        let declared = part(source, "= definePolicy({", "\n});");
        let summary = format!("schemaSummary:\n    \"{}\",", policy.schema);
        assert_eq!(declared.matches(&summary).count(), 1, "{}", policy.key);
        let context = format!("contextName: \"{}\",", policy.context);
        assert_eq!(declared.matches(&context).count(), 1, "{}", policy.key);
    }
    for (told, times) in [
        (evidence_policy::MISSING, 2),
        (evidence_policy::NOT_ACTIVE, 1),
        (evidence_steps::NOT_A_DRAFT, 1),
        (evidence_steps::NOT_REJECTED, 1),
        (evidence_steps::NO_BEGINNING, 1),
        (evidence_steps::NO_END, 1),
        (evidence_steps::ACTIVATED, 1),
        (evidence_steps::NOT_VALIDATED, 1),
        (evidence_steps::OUTDATED, 1),
        (evidence_steps::NOT_ACKNOWLEDGED, 1),
    ] {
        assert_eq!(
            POLICIES.matches(&format!("\"{told}\"")).count(),
            times,
            "{told}"
        );
    }
    let service =
        "createPolicyRuntime({ eventStore, db, cache, commitSourceContextName: \"marketplace\" })";
    assert_eq!(SERVICES.matches(service).count(), 2);
}
/// What is written in reviews and reported of them, by the names of the TypeScript.
#[test]
fn a_review_and_a_report_are_refused_in_the_same_words() {
    let codes = listed(
        SAFEGUARD,
        "export const authoredTextRejectionCodes = [",
        "]",
    );
    let rejections = [
        (Rejection::ControlCharacter, "controlCharacter"),
        (Rejection::DirectionOverride, "directionOverride"),
        (Rejection::UnsafeLink, "unsafeLink"),
        (Rejection::DuplicateLink, "duplicateLink"),
    ];
    assert_eq!(codes, rejections.map(|(rejection, _)| rejection.told().0));
    let words = WORDS.split_whitespace().collect::<Vec<_>>().join(" ");
    let recovery = "features.reviews.ui.authoredTextRecovery";
    let mut told = rejections
        .map(|(rejection, key)| (format!("{recovery}.{key}"), rejection.told().1))
        .to_vec();
    let reporter = "features.reports.api.reporter.required".to_owned();
    told.push((reporter, reports::REPORTER_REQUIRED));
    for (key, told) in told {
        let line = format!("\"marketplace.{key}\": \"{told}\",");
        assert_eq!(words.matches(&line).count(), 1, "{key}");
    }
    for (about, name) in [(&reports::REVIEW, "Review"), (&reports::LISTING, "Listing")] {
        let start = format!("export const marketplace{name}ReportReasons = [");
        assert_eq!(listed(REPORT, &start, "]"), about.reasons);
        assert!(REPORT_ROUTES.contains(&format!("\"{}\"", about.unreasoned)));
    }
    let key = format!("policyKey: \"{}\"", listing_reports::KEY);
    assert_eq!(REPORT_POLICY.matches(&key).count(), 1);
    let reasons = listed(
        REVIEW_FACTS,
        "export const marketplaceReviewScoringReasonCodes = [",
        "]",
    );
    assert_eq!(reasons, authoring::REASONS);
    for (surface, key) in [
        (authoring::SURFACE, authoring::LIMIT_KEY),
        (reports::SURFACE, reports::LIMIT_KEY),
        (offer_changes::BY_ACCOUNT, offer_changes::ACCOUNT_KEY),
        (offer_changes::BY_ADDRESS, offer_changes::ADDRESS_KEY),
        (offer_acceptance::BY_ACCOUNT, offer_acceptance::ACCOUNT_KEY),
        (offer_acceptance::BY_ADDRESS, offer_acceptance::ADDRESS_KEY),
    ] {
        // `rateLimitEnvKey`
        let named = surface.replace(['.', '-'], "_").to_uppercase();
        assert_eq!(named, key);
        let quoted = format!("\"{surface}\"");
        let mut sources = [REVIEW_ROUTES, REPORT_ROUTES, OFFER_ROUTES].iter();
        assert!(sources.any(|source| source.contains(&quoted)));
        for name in ["MAX", "WINDOW_MS", "DISABLED"] {
            let name = format!("CHASE_SETS_RATE_LIMIT_{key}_{name}");
            let mut settings = CONTEXT.settings.iter();
            assert!(settings.any(|setting| setting.name == name), "{name}");
        }
    }
}

/// What an acceptance is refused with where the order has no place.
#[test]
fn an_order_without_a_place_is_refused_in_the_same_words() {
    for words in offer_acceptance::tests::placeless() {
        assert_eq!(WORDS.matches(&format!("\"{words}\"")).count(), 1, "{words}");
    }
    let words = "\"We can't accept offers right now. Try again in a few minutes.\"";
    assert_eq!(WORDS.matches(words).count(), 1);
}

/// What an agent is told where there is nothing for what it asked.
#[test]
fn an_agent_is_refused_in_the_same_words() {
    for (source, words) in [
        (AGENTS, agents::NO_LISTING),
        (AGENTS, listing::NOT_FOUND),
        (OFFER_AGENTS, agents::NO_OFFER),
        (OFFER_AGENTS, agents::OFFERS_OF_NOBODY),
        (OFFER_AGENTS, offers::MISSING),
        (REVIEW_AGENTS, agents::NO_REPUTATION),
        (REVIEW_AGENTS, agents::NO_REVIEW),
        (REVIEW_AGENTS, agents::REVIEWS_OF_NOBODY),
        (REVIEW_AGENTS, reviews::MISSING),
    ] {
        let thrown = format!("throw new Error(\"{words}\");");
        assert!(source.contains(&thrown), "{words}");
    }
}

/// What is told of an offer below its fee, and of more offers under a policy than one event can say.
#[test]
fn an_offer_is_refused_in_the_same_words() {
    let words = WORDS.split_whitespace().collect::<Vec<_>>().join(" ");
    for told in [offer_acceptance::BELOW_FEE, policy_changes::TOO_MANY] {
        assert_eq!(words.matches(&format!("\"{told}\"")).count(), 1, "{told}");
    }
    let most = format!("MAX_OFFER_TEXT_LENGTH = {};", offer_changes::MOST_TEXT);
    assert_eq!(OFFER_DOMAIN.matches(&most).count(), 1);
}

/// What a seller's settings and the changes of a listing are refused with, by the names of the TypeScript.
#[test]
fn a_setting_is_refused_in_the_same_words() {
    let words = WORDS.split_whitespace().collect::<Vec<_>>().join(" ");
    let settings = seller_settings::told().into_iter();
    let refusals = settings
        .chain(commands::told())
        .chain(listing_changes::told())
        .chain(listing_photo_changes::refusals())
        .chain(listing_photo_files::refusals());
    for (refused, answer) in refusals {
        let text = |name: &str| answer.body["error"][name].as_str().unwrap();
        let (status, code, told) = (answer.status.as_u16(), text("code"), text("message"));
        let entry = part(REFUSALS, &format!("  \"{refused}\": {{"), "\n  },");
        assert!(entry.contains(&format!("status: {status},")), "{refused}");
        assert!(entry.contains(&format!("code: \"{code}\",")), "{refused}");
        let (_, copy) = entry.split_once("copy: \"").unwrap();
        let (key, _) = copy.split_once('"').unwrap();
        let line = format!("\"{key}\": \"{told}\",");
        assert_eq!(words.matches(&line).count(), 1, "{refused}");
    }
    let reasons = part(
        AWAY,
        "export type SellerListingAvailabilityReasonCategory = ",
        ";",
    );
    let reasons = reasons.split('"').skip(1).step_by(2);
    assert_eq!(reasons.collect::<Vec<_>>(), time_away::REASONS);
}

/// What keeps a guest's draft from being kept or claimed, and what a listing would come to from being told.
#[test]
fn a_draft_is_refused_in_the_same_words() {
    let words = WORDS.split_whitespace().collect::<Vec<_>>().join(" ");
    let refusals = drafts::refusals().into_iter();
    for (name, answer) in refusals.chain(previews::refusals()) {
        let text = |field: &str| answer.body["error"][field].as_str().unwrap();
        let (code, copy) = (format!("code: \"{}\"", text("code")), text("message"));
        let key = match name.contains('.') {
            true => {
                assert!(ROUTES.contains(&code), "{name}");
                format!("marketplace.features.listings.api.route.{name}")
            }
            false => {
                let entry = part(REFUSALS, &format!("  \"{name}\": {{"), "\n  },");
                assert!(entry.contains(&code), "{name}");
                let status = format!("status: {},", answer.status.as_u16());
                assert!(entry.contains(&status), "{name}");
                let (_, copy) = entry.split_once("copy: \"").unwrap();
                copy.split_once('"').unwrap().0.to_owned()
            }
        };
        let line = format!("\"{key}\": \"{copy}\",");
        assert_eq!(words.matches(&line).count(), 1, "{name}");
    }
    for surface in [drafts::SURFACE, previews::SURFACE] {
        let surface = format!("\"{surface}\"");
        assert_eq!(ROUTES.matches(&surface).count(), 1);
    }
}

/// Why a review of stock that is not on sale is not changed.
#[test]
fn a_review_of_stock_is_refused_in_the_same_words() {
    let most = "${UNLISTED_STOCK_PRICES_MAX}";
    for (status, code, told) in unlisted_changes::told() {
        let line = format!("  \"{code}\": {status},\n");
        assert_eq!(UNLISTED_ROUTES.matches(&line).count(), 1, "{code}");
        let told = told.replace("1 to 100", &format!("1 to {most}"));
        let refused: String = UNLISTED.split_whitespace().collect();
        let quote = if told.contains(most) { '`' } else { '"' };
        let line = format!("UnlistedStockError(\"{code}\",{quote}{told}{quote}");
        let line: String = line.split_whitespace().collect();
        assert_eq!(refused.matches(&line).count(), 1, "{told}");
    }
}

#[test]
fn offers_stock_and_a_consent_are_named_in_the_same_words() {
    let views = listed(UNLISTED, "export const unlistedStockViews = [", "]");
    assert_eq!(views, unlisted::VIEWS);
    let statuses = listed(
        OFFER_QUERIES,
        "export const submittedOfferStatuses = [",
        "]",
    );
    assert_eq!(statuses, offers::STATUSES);
    for (source, name, value) in [
        (
            CONSENT_TEXT,
            "OFFER_PAYMENT_CONSENT_POLICY_KEY",
            consent::KEY,
        ),
        (
            CONSENT_TEXT,
            "OFFER_AUTOMATIC_CHARGE_V1",
            consent::PUBLISHED,
        ),
    ] {
        let line = format!("export const {name} = \"{value}\";");
        assert_eq!(source.matches(&line).count(), 1, "{name}");
    }
}

/// A version is put in force by the words of it that were published.
#[test]
fn a_consent_is_published_in_these_words() {
    let words = WORDS.replace('\r', "");
    let name = "  \"marketplace.offerPaymentConsent.automaticChargeV1\":\n    ";
    let (_, words) = words.split_once(name).unwrap();
    let words = words.lines().next().unwrap().trim_end_matches(',');
    let words: String = serde_json::from_str(words).unwrap();
    assert_eq!(consent::FINGERPRINT, format!("sha256:{}", sha256(&words)));
    let policy = consent::POLICY;
    for line in [
        format!("  contextName: \"{}\",", policy.context),
        format!("  schemaSummary: \"{}\",", policy.schema),
    ] {
        assert_eq!(CONSENT_POLICY.matches(&line).count(), 1, "{line}");
    }
}

fn json(text: &str) -> Value {
    serde_json::from_str(text).unwrap()
}

fn list(value: &Value) -> &[Value] {
    value.as_array().unwrap()
}

/// What a read can wait for is what the workers run for the context, its reactions included. None of
/// it is applied inside a request, which this host could not do. Their order is the one
/// `sortProjectionGroups` gives them, by the first of the runners of each, and an answer names those
/// that are behind in it.
#[test]
fn the_projections_are_those_the_workers_run() {
    let graph = json(WORKERS);
    let mut runners: Vec<&Value> = list(&graph["runners"]).iter().collect();
    let order = |runner: &Value| runner["order"].as_i64().unwrap();
    let first = |name: &Value| {
        let runners = list(&graph["runners"]).iter();
        let own = runners.filter(|runner| runner["projectionName"] == *name);
        own.map(order).min()
    };
    runners.sort_by_key(|runner| {
        let name = |key: &str| runner[key].as_str().unwrap();
        (
            first(&runner["projectionName"]),
            name("projectionName"),
            order(runner),
            name("sourceContextName"),
        )
    });
    let run: Vec<[&str; 4]> = runners
        .into_iter()
        .map(|runner| {
            assert_eq!(runner["inlineApply"], false);
            let names = [
                "targetContextName",
                "projectionName",
                "sourceContextName",
                "checkpointKey",
            ];
            names.map(|name| runner[name].as_str().unwrap())
        })
        .collect();
    let followed: Vec<[&str; 4]> = CONTEXT
        .mount
        .projections
        .iter()
        .flat_map(|it| {
            it.subscriptions
                .iter()
                .map(|of| [it.context, it.name, of.source, of.checkpoint])
        })
        .collect();
    assert_eq!(followed, run);
}

/// A read waits for the projections that `context.json` names by a table for every pattern its path
/// fits, and for all of them where it fits none.
#[test]
fn a_read_waits_for_what_the_context_names() {
    let context = json(CONTEXT_JSON);
    let mounts = list(&context["apiMounts"]);
    assert_eq!(mounts.len(), MOUNTS.len());
    assert!(mounts.iter().all(|mount| mount["mountPath"] == BASE));
    let routes = mounts.iter();
    let routes = routes.filter_map(|mount| mount["readFreshnessRoutes"].as_array());
    let routes: Vec<&Value> = routes.flatten().collect();
    let owner = |table: &Value| {
        let mut groups = list(&context["projectionGroups"]).iter();
        let group = groups.find(|group| list(&group["ownedTables"]).contains(table));
        group.unwrap()["projectionName"].as_str().unwrap()
    };
    let mut named = 0;
    for rule in reads() {
        let path = rule.path.strip_prefix(BASE).unwrap();
        let fits = |route: &&&Value| takes(route["routePath"].as_str().unwrap(), path);
        let mut owners = Vec::new();
        for one in routes
            .iter()
            .filter(fits)
            .flat_map(|route| list(&route["dependencies"]))
        {
            assert!(one["targetContextName"].is_null(), "{path}");
            let owner = owner(&one["readModelTable"]);
            if !owners.contains(&owner) {
                owners.push(owner);
            }
        }
        match rule.waits {
            Waits::On(on) => assert_eq!(on, owners, "{path}"),
            waits => {
                assert_eq!(waits, Waits::All, "{path}");
                assert!(owners.is_empty(), "{path}");
            }
        }
        named += usize::from(!owners.is_empty());
    }
    assert_eq!(named, 15);
}

#[test]
fn a_caller_reads_the_same_words() {
    let words = WORDS.split_whitespace().collect::<Vec<_>>().join(" ");
    let rule = &CONTEXT.mount.rules[0];
    let mut rules = CONTEXT.mount.rules.iter();
    let operators = rules
        .find(|rule| rule.path.ends_with("/listing-evidence-policy"))
        .unwrap();
    for (key, told) in [
        (
            "features.listings.api.route.authentication.required",
            rule.refusals.signed_out.unwrap(),
        ),
        (
            "features.listings.api.route.forbidden",
            rule.refusals.forbidden.unwrap(),
        ),
        (
            "features.listings.api.route.listing.not.found",
            listing::NOT_FOUND,
        ),
        (
            "features.listings.api.route.error.queryInvalid",
            crate::UNREAD,
        ),
        ("listingRecovery.attemptInvalid", batches::REFUSED),
        (
            "features.offers.api.route.authentication.required",
            rule.refusals.signed_out.unwrap(),
        ),
        ("features.offers.api.route.forbidden", routes::FORBIDDEN),
        ("features.offers.api.route.forbidden.2", routes::FORBIDDEN),
        (
            "features.sellerMetrics.api.route.authentication.required",
            rule.refusals.signed_out.unwrap(),
        ),
        (
            "features.sellerMetrics.api.route.forbidden",
            routes::FORBIDDEN,
        ),
        (
            "features.listings.api.listingGatePolicyRoute.authentication.required",
            rule.refusals.signed_out.unwrap(),
        ),
        (
            "features.listings.api.listingGatePolicyRoute.forbidden",
            routes::FORBIDDEN,
        ),
        (
            "features.listings.api.listingGatePolicyRoute.error.invalid",
            gate::INVALID,
        ),
        (
            "features.listings.api.listingGatePolicyRoute.document.not.found",
            gate::MISSING,
        ),
        (
            "features.listingEvidencePolicy.api.authentication.required",
            operators.refusals.signed_out.unwrap(),
        ),
        (
            "features.listingEvidencePolicy.api.forbidden",
            operators.refusals.forbidden.unwrap(),
        ),
        (
            "features.offers.api.route.submitted.offer.not.found",
            offers::OWN_MISSING,
        ),
        ("features.offers.api.route.offer.not.found", offers::MISSING),
        (
            "features.offers.api.route.offer.match.not.found",
            offers::MATCH_MISSING,
        ),
    ] {
        let line = format!("\"marketplace.{key}\": \"{told}\",");
        assert_eq!(words.matches(&line).count(), 1, "{key}");
    }
    let words = REVIEW_WORDS
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    for (key, told) in [
        ("authentication.required", rule.refusals.signed_out.unwrap()),
        ("forbidden", routes::FORBIDDEN),
        ("review.not.found", reviews::MISSING),
        ("review.opportunity.not.found", reviews::NOTHING_TO_REVIEW),
    ] {
        let line = format!("\"reputation.features.reviews.api.route.{key}\": \"{told}\",");
        assert_eq!(words.matches(&line).count(), 1, "{key}");
    }
    let page = format!(
        "export const MARKETPLACE_ITEM_LISTINGS_DEFAULT_PAGE_SIZE = {};",
        public::PAGE
    );
    assert_eq!(QUERIES.matches(&page).count(), 1);
}
