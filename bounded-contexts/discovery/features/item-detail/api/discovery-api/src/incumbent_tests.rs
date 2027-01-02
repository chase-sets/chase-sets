//! The TypeScript this crate follows, and what the context says about itself. When one of the
//! pinned parts changes, carry the change over, or see that nothing here depends on it, and then
//! take the hash the failure names.

use crate::{CONTEXT, card_sets, guest_alerts, items, printings, search, shopping, shopping_jobs};
use chase_sets_api_mounts::{Access, Refusals, Waits};
use chase_sets_discovery_category_list::detail::category_detail_response;
use http::Method;
use serde_json::Value;
use std::collections::BTreeSet;

const API: &str = include_str!("../../../../../api.ts");
const ITEM_MOUNT: &str = include_str!("../../../../../support/item-support/route.ts");
const ITEM_ROUTES: &str = include_str!("../../route.ts");
const ITEM_QUERIES: &str = include_str!("../../../read-model/queries.ts");
const ITEM_VIEWS: &str = include_str!("../../../read-model/item-page-reader-views.ts");
const ITEM_RELATIONS: &str = include_str!("item_page_relations.sql");
const ITEM_MARKET: &str = include_str!("../../../domain/item-detail-market.ts");
const ITEM_RUNTIME: &str = include_str!("../../runtime.ts");
const SEARCH_ROUTES: &str = include_str!("../../../../search/api/route.ts");
const CARD_SET_ROUTES: &str = include_str!("../../../../search/api/card-sets-route.ts");
const CARD_SETS: &str = include_str!("../../../../search/read-model/card-sets.ts");
const SEARCH_RUNTIME: &str = include_str!("../../../../search/api/runtime.ts");
const SEARCH_QUERIES: &str = include_str!("../../../../search/read-model/queries.ts");
const SEARCH_TEXT: &str = include_str!("../../../../search/domain/normalization.ts");
const SEARCH_TOKENS: &str = include_str!("../../../../search/domain/protected-search-tokens.ts");
const SEARCH_WORDS: &str = include_str!("../../../../search/domain/search-synonyms.ts");
const SEARCH_POLICY: &str = include_str!("../../../../search/domain/query-vocabulary-policy.ts");
const EMBEDDINGS: &str = include_str!("../../../../search/domain/embedding-rollout.ts");
const MEANINGS: &str = include_str!("../../../../search/domain/query-embedding-cache.ts");
const BUDGET: &str = include_str!("../../../../search/domain/query-embedding-budget.ts");
const RETRIEVAL: &str = include_str!("../../../../search/read-model/hybrid-retrieval.ts");
const COUNTS: &str = include_str!("../../../../search/read-model/search-facet-cache.ts");
const COUNT_ORDER: &str = include_str!("../../../../search/read-model/facet-ordering.ts");
const SPELLING: &str = include_str!("../../../../search/domain/spelling-correction.ts");
const INTERPRETATION: &str = include_str!("../../../../search/domain/search-interpretation.ts");
const SET_NUMBERS: &str = include_str!("../../../../search/domain/structured-natural-key-query.ts");
const SESSIONS: &str = include_str!("../../../../../support/request-support/lifecycle-events.ts");
const TELEMETRY: &str = include_str!("../../../../../../../infrastructure/observability/index.ts");
const PRINTING: &str = include_str!("../../../../search/read-model/card-variant.ts");
const SUGGESTIONS: &str = include_str!("../../../../search/read-model/suggestions.ts");
const SIMILAR: &str = include_str!("../../../../search/read-model/similar-items.ts");
const SET_ROUTES: &str = include_str!("../../../../browse/api/route.ts");
const SET_QUERIES: &str = include_str!("../../../../browse/read-model/queries.ts");
const SET_RUNTIME: &str = include_str!("../../../../browse/api/runtime.ts");
const SET_DIRECTORY: &str = include_str!("../../../../browse/read-model/set-directory.ts");
const SET_EDITIONS: &str = include_str!("../../../../browse/read-model/set-editions.ts");
const SET_SECTIONS: &str = include_str!("../../../../browse/read-model/set-sections.ts");
const SET_WORDS: &str = include_str!("../../../../browse/api/localization/locales/en.ts");
const REFERENCES: &str = include_str!("../../../../../support/item-support/reference-records.ts");
const SERVICES: &str = include_str!("../../../../../support/runtime-support/services.ts");
const SHOPPING_ROUTES: &str = include_str!("../../../../google-shopping-operations/api/route.ts");
const SHOPPING: &str = include_str!("../../../../google-shopping-operations/api/sync-job.ts");
const SHOPPING_CALLED: &str = include_str!("../../../../google-shopping-operations/api/mcp.ts");
const LIST_QUERY: &str =
    include_str!("../../../../../../../infrastructure/event-core-postgres/list-query.ts");
const JOBS: &str =
    include_str!("../../../../../../../infrastructure/platform-runtime/durable-job-store.ts");
const CATEGORY_ROUTES: &str = include_str!("../../../../categories/api/route.ts");
const CATEGORY_QUERIES: &str = include_str!("../../../../categories/read-model/queries.ts");
const ALERT_ROUTES: &str = include_str!("../../../../product-alerts/api/route.ts");
const ALERT_QUERIES: &str = include_str!("../../../../product-alerts/read-model/queries.ts");
const ALERTS: &str = include_str!("../../../../product-alerts/api/runtime.ts");
const ALERT: &str = include_str!("../../../../product-alerts/domain/domain.ts");
const ALERT_REQUESTS: &str = include_str!("../../../../product-alerts/api/contracts.ts");
const REFUSALS: &str = include_str!("../../../../../support/runtime-support/domain-error.ts");
const PRODUCTS: &str = include_str!("../../../domain/product-resolution.ts");
const SELECTION: &str = include_str!("../../../../../../../contracts/product-selection/index.ts");
const RATE_LIMITS: &str = include_str!("../../../../../../../contracts/http/rate-limit.ts");
const RECENT_ROUTES: &str = include_str!("../../../../saved-list-addition/api/route.ts");
const RECENT_QUERIES: &str = include_str!("../../../../saved-list-addition/read-model/queries.ts");
const MARKET_ROUTES: &str = include_str!("../../../../../support/market-support/route.ts");
const MARKET_QUERIES: &str = include_str!("../../../../../support/market-support/queries.ts");
const PUBLIC_LISTING: &str =
    include_str!("../../../../../support/market-support/public-listing.ts");
const VISIBILITY: &str =
    include_str!("../../../../../support/market-support/listing-visibility.ts");
const WORDS: &str =
    include_str!("../../../../../../../contracts/localization/locales/en/discovery.ts");
const LIST_WORDS: &str = include_str!("../../../../../../../contracts/localization/locales/en.ts");
const AGENTS: &str = include_str!("../../../../../support/ucp-support/catalog.ts");
const CALLED: &str = include_str!("../../../../../support/item-support/mcp.ts");
const MONEY: &str = include_str!("../../../../../../../contracts/localization/money.ts");
const PICTURES: &str = include_str!("../../../../../support/item-support/public-product-images.ts");
const ADDRESSES: &str =
    include_str!("../../../../../../../infrastructure/platform-runtime/public-product-urls.ts");
const CONTEXT_JSON: &str = include_str!("../../../../../context.json");
const WORKERS: &str = include_str!("../../../../../tests/worker-graph.contract.json");

/// From the one place where a source says `from` to where it next says `to`, or to its end.
fn part(source: &str, from: &str, to: &str) -> String {
    let source = source.replace('\r', "");
    assert_eq!(source.matches(from).count(), 1, "{from}");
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
            AGENTS,
            "export const PRICE_FILTER_IGNORED_CONTENT",
            "",
            0x6483_a892_29d3_20d1,
        ),
        (
            CALLED,
            "function readOptionalPositiveInteger(",
            "",
            0xf753_a0ae_3bba_3f44,
        ),
        (
            MONEY,
            "export function formatMoney(",
            "\n}\n",
            0x478b_b346_d745_4780,
        ),
        (
            PICTURES,
            "import type { createPublicProductUrlPolicy }",
            "",
            0x6ab3_bdb0_919e_1ea5,
        ),
        (
            ADDRESSES,
            "export function absoluteHttpsUrl(",
            "",
            0x743e_1fa8_e70a_5aad,
        ),
        (
            ITEM_ROUTES,
            "app.get(\"/:id/seller-overlay\"",
            "\n  return app;",
            0x86bf_b5cd_71e5_c357,
        ),
        (
            ITEM_QUERIES,
            "const ITEM_DETAIL_PUBLIC_MARKET_ROW_LIMIT",
            "\n/**\n * The catalog facts",
            0x7992_7bd0_7fff_e06d,
        ),
        (
            ITEM_QUERIES,
            "export async function getDiscoveryItemDetail(",
            "",
            0xa119_6e2f_f4da_762b,
        ),
        (
            ITEM_MARKET,
            "function toPriceNumber(",
            "\nexport function buildProductOptionSummaries(",
            0x23f9_787d_db99_22aa,
        ),
        (
            ITEM_ROUTES,
            "app.get(\"/:id/similar\"",
            "\n  app.get(",
            0x9e26_ad98_6b90_c2a6,
        ),
        (
            ITEM_ROUTES,
            "function readSimilarItemsLimit(",
            "",
            0x1030_2969_51f5_d30e,
        ),
        (
            ITEM_RUNTIME,
            "findSimilarItems: (itemId, queryOptions",
            "\n    projectors: [",
            0x5545_c2fa_47ce_1127,
        ),
        (
            SEARCH_ROUTES,
            "const MAX_CARD_VARIANT_ITEMS",
            "",
            0xcc87_9b56_6c97_f1f9,
        ),
        (
            CARD_SET_ROUTES,
            "const MAX_CARD_SET_ITEMS",
            "",
            0x703a_6cb1_3fea_8e4a,
        ),
        (
            CARD_SETS,
            "const REFERENCE_RECORDS_TABLE",
            "",
            0x6784_ca50_5c2f_1752,
        ),
        (
            SEARCH_RUNTIME,
            "export function createDiscoveryItemSearchRuntime(",
            "",
            0x0895_ab62_8473_7c1d,
        ),
        (
            SEARCH_QUERIES,
            "const FACET_VALUE_LIMIT = ",
            "",
            0xa057_d3d0_8192_b098,
        ),
        (
            RETRIEVAL,
            "export const DISCOVERY_RESCUE_THRESHOLD",
            "",
            0x105c_e5ac_d3a7_d931,
        ),
        (
            MEANINGS,
            "export const DEFAULT_QUERY_EMBEDDING_CACHE_MAX_ENTRIES",
            "",
            0x05cb_3def_efd2_5ca4,
        ),
        (
            BUDGET,
            "export const QUERY_EMBEDDING_RATE_LIMIT_SURFACE",
            "",
            0xb382_dc46_1aba_244d,
        ),
        (
            RATE_LIMITS,
            "export function resolveRateLimitRule(",
            "export function recordRateLimitExceeded(",
            0xda0e_b296_8d6c_69e8,
        ),
        (
            RATE_LIMITS,
            "function decideBucket(",
            "\n}\n",
            0xbdb9_4c4b_c0f3_dd9b,
        ),
        (
            RATE_LIMITS,
            "function positiveNumberEnv(",
            "",
            0x0070_4534_17d1_ae87,
        ),
        (
            COUNTS,
            "export type SearchFacetCache<V = SearchFacets> = ",
            "",
            0xb413_3b37_c599_2986,
        ),
        (
            COUNT_ORDER,
            "export function facetGroupDecisionPriority(",
            "",
            0x51de_561b_a852_bf4c,
        ),
        (
            SPELLING,
            "export type SearchCorrectionTerms",
            "",
            0x9e4a_0c10_8f6f_587c,
        ),
        (
            INTERPRETATION,
            "export type SearchInterpretationOption = ",
            "",
            0xfd93_73f9_571a_4030,
        ),
        (
            SET_NUMBERS,
            "const STRUCTURED_NATURAL_KEY_PATTERN",
            "",
            0x619a_0b06_bf3a_1958,
        ),
        (
            EMBEDDINGS,
            "const DISABLED_VALUES",
            "",
            0x5e96_2bda_c592_53cd,
        ),
        (
            SERVICES,
            "const embeddingRolloutEnabled = ",
            "\n  return {\n",
            0x058c_4b52_b238_dfa3,
        ),
        (
            TELEMETRY,
            "export function recordDiscoverySearchQuerySignal(",
            "\nexport function checkoutObservability",
            0x1817_d013_3128_76ad,
        ),
        (
            TELEMETRY,
            "export function recordDiscoverySearchRetrievalFailure(",
            "\nasync function observeOperation",
            0xdef4_33f3_b063_9204,
        ),
        (
            SESSIONS,
            "export async function appendSearchSessionStarted(",
            "",
            0x7524_b909_87ba_c29f,
        ),
        (SEARCH_TEXT, "const CJK_CLASS", "", 0xd661_7de1_bce1_45db),
        (
            SEARCH_TOKENS,
            "export function tokenizeSearchText(",
            "",
            0x9d64_23be_10cc_062d,
        ),
        (
            SEARCH_WORDS,
            "export async function buildSearchSynonymQueries(",
            "",
            0xbdee_3603_b752_b51a,
        ),
        (
            SEARCH_POLICY,
            "export const EMPTY_QUERY_VOCABULARY",
            "",
            0x104b_0bf4_67b2_e491,
        ),
        (
            PRINTING,
            "export function cardVariantValueSql(",
            "",
            0x97db_5ed8_2bff_c101,
        ),
        (
            SUGGESTIONS,
            "export async function suggestDiscoveryItems(",
            "",
            0x8e49_4ceb_968e_e18a,
        ),
        (
            SIMILAR,
            "export const DISCOVERY_SIMILAR_ITEMS_DEFAULT_LIMIT",
            "",
            0x2d11_a529_61a9_8b3a,
        ),
        (
            SET_ROUTES,
            "app.get(\"/\",",
            "app.get(\"/:slug\"",
            0x724f_7ca3_08e2_2655,
        ),
        (
            SET_RUNTIME,
            "export function createDiscoveryBrowseRuntime(",
            "",
            0x6d1c_0afc_4b84_3858,
        ),
        (
            SET_DIRECTORY,
            "export type DiscoverySetSummary",
            "",
            0xc718_048e_eccd_a629,
        ),
        (
            SET_ROUTES,
            "app.get(\"/:slug\"",
            "\n  return app;",
            0x0f72_ab45_8e47_af56,
        ),
        (
            SET_QUERIES,
            "export const BROWSE_SET_ITEM_GRID_LIMIT",
            "",
            0xafee_00d2_bca5_322f,
        ),
        (
            SET_EDITIONS,
            "export async function readSetEditions(",
            "",
            0x25b2_6540_dbc3_61a0,
        ),
        (SET_SECTIONS, "const SECTION_OF", "", 0x1661_334e_8b48_f444),
        (
            REFERENCES,
            "export const MAX_REFERENCE_EXPANSION_DEPTH",
            "\n\n",
            0xdbfd_f61f_620d_f0e0,
        ),
        (
            REFERENCES,
            "export function setCodeFromReferenceAttributes(",
            "\nexport type ReferenceRelationship",
            0x91bd_4e99_1358_0e7e,
        ),
        (
            REFERENCES,
            "export async function loadReferenceRecordMap(",
            "\nexport function flattenReferenceRecordText(",
            0x1b15_ceea_5424_4093,
        ),
        (
            REFERENCES,
            "async function loadReferenceRecordRowsByGraph(",
            "\nfunction recordValueText(",
            0xa0d4_67d8_4bc9_a066,
        ),
        (
            CATEGORY_ROUTES,
            "app.get(\"/\"",
            "\n  return app;",
            0x952e_8824_3576_a6f4,
        ),
        (
            CATEGORY_QUERIES,
            "export async function listDiscoveryCategories(",
            "",
            0x513c_bbef_1dcb_2386,
        ),
        (
            ALERT_ROUTES,
            "function requireProductAlertAccess(",
            "\n}\n",
            0xf517_4ef6_def4_6670,
        ),
        (
            ALERT_ROUTES,
            "app.get(\"/product-alerts\"",
            "\n  app.post(",
            0x421a_e0ac_11b8_7a06,
        ),
        (
            ALERT_QUERIES,
            "export async function listProductAlerts(",
            "\n}\n",
            0x6cf2_8813_3653_ab7a,
        ),
        (
            ALERT_QUERIES,
            "function rowToProductAlert(",
            "",
            0xf11b_421c_9ef8_b144,
        ),
        (
            RECENT_ROUTES,
            "app.get(\"/recent\"",
            "\n  return app;",
            0x1d1e_0b18_f798_1b19,
        ),
        (
            RECENT_QUERIES,
            "export async function listDiscoveryRecentSavedLists(",
            "",
            0xfecb_da19_3dcd_b44a,
        ),
        (
            MARKET_ROUTES,
            "function isDiscoverySitemapEntityKind(",
            "",
            0x08fd_10ae_72fb_8cdb,
        ),
        (
            MARKET_QUERIES,
            "function reviewRoleToAuthorRole(",
            "\nexport async function getDiscoveryPublicListingById(",
            0x93a9_ae7a_e5a2_f6c2,
        ),
        (
            MARKET_QUERIES,
            "export async function getDiscoveryPublicListingById(",
            "\n}\n",
            0x2589_94f9_063a_333c,
        ),
        (
            MARKET_QUERIES,
            "export const DISCOVERY_ACCOUNT_LISTING_PAGE_SIZE",
            "",
            0xc167_f11f_0463_4d82,
        ),
        (
            PUBLIC_LISTING,
            "export const DISCOVERY_PUBLIC_LISTING_FIELDS",
            "",
            0xdf0c_144e_829e_2542,
        ),
        (
            VISIBILITY,
            "export function buyerVisibleListingQuantitySql(",
            "",
            0x3a7c_d45b_02c2_a1a7,
        ),
        (
            SHOPPING_ROUTES,
            "  app.get(\"/sync-jobs/:jobId/events\", async (c) => {",
            "\n  });\n",
            0xc7c8_3b7f_7899_2f25,
        ),
        (
            SHOPPING_ROUTES,
            "app.get(\"/maintenance/preview\"",
            "\n  app.get(\"/feed-rows\"",
            0x8c6d_f96c_9bcb_e84b,
        ),
        (
            SHOPPING_ROUTES,
            "app.get(\"/feed-rows\"",
            "\n  app.post(\"/maintenance/sync-jobs\"",
            0x1f1a_459f_7793_2407,
        ),
        (
            SHOPPING_ROUTES,
            "app.get(\"/diagnostics/snapshot\"",
            "\n  app.post(",
            0xe4de_a8c7_5cae_24a1,
        ),
        (
            SHOPPING_ROUTES,
            "app.get(\"/sync-jobs/:jobId\", ",
            "\n  app.get(\"/sync-jobs/:jobId/events\"",
            0xc8a8_bdfa_29d2_719b,
        ),
        (
            SHOPPING_CALLED,
            "const GOOGLE_SHOPPING_PERMISSION",
            "\nfunction readRequiredString(",
            0x254c_88e4_9e05_161a,
        ),
        (
            SHOPPING_CALLED,
            "function readRequiredString(",
            "\nexport function createGoogleShoppingMcpHandlers(",
            0x07b8_65f3_a383_dc1d,
        ),
        (
            SHOPPING_CALLED,
            "  const enqueueDiagnosticsRefresh: McpToolHandler",
            "\n  return {\n    toolHandlers: {\n",
            0xbbdd_0d67_8426_ff35,
        ),
        (
            SHOPPING_ROUTES,
            "const FIRST_CUTOFF",
            "\nfunction requireGoogleShoppingSyncAccess(",
            0x9753_bfeb_f2f8_e4e6,
        ),
        (
            SHOPPING_ROUTES,
            "function requireGoogleShoppingSyncAccess(",
            "",
            0xba40_d309_4145_d946,
        ),
        (
            SHOPPING,
            "const DEFAULT_BATCH_SIZE = 100;",
            "\n\nconst GOOGLE_SHOPPING_SYSTEM_CONTEXT",
            0x5800_5432_6ddd_be13,
        ),
        (
            SHOPPING,
            "previewMaintenanceSync: async (params = {}) =>",
            "\n    enqueueMaintenanceSyncJob:",
            0x0ea7_94c2_685b_0363,
        ),
        (
            SHOPPING,
            "getDiagnosticsSnapshot: (input = {}) =>",
            "\n    listFullSyncJobEvents:",
            0xa855_4c4a_4ad8_cf2f,
        ),
        (
            SHOPPING,
            "export async function previewGoogleShoppingMaintenanceSync(",
            "\nasync function enqueueIncrementalSyncJob(",
            0xd4ee_dfed_a893_1345,
        ),
        (
            SHOPPING,
            "async function listGoogleShoppingCleanupCandidates(",
            "\nasync function listGoogleShoppingDiagnosticsRowsAfter(",
            0xcdda_afc0_558e_6135,
        ),
        (
            SHOPPING,
            "async function getGoogleShoppingDiagnosticsSnapshot(",
            "\nasync function listGoogleShoppingFeedRows(",
            0x3350_fa2e_b888_fc97,
        ),
        (
            SHOPPING,
            "async function listGoogleShoppingFeedRows(",
            "\nasync function countGoogleShoppingFeedRows(",
            0x6bf5_f826_c3c2_08cf,
        ),
        (
            LIST_QUERY,
            "export function escapeLikePattern(",
            "\n}\n",
            0x98c7_f3e3_e71a_a15c,
        ),
        (
            SHOPPING,
            "function toGoogleShoppingMaintenanceCandidate(",
            "\nexport function normalizeGoogleShoppingDiagnostics(",
            0xe53c_b330_4f80_f180,
        ),
        (
            SHOPPING,
            "function readGoogleShoppingDiagnosticStatus(",
            "\nfunction emptyGoogleShoppingDiagnosticsRefreshResult(",
            0x6c1b_7289_7e85_a936,
        ),
        (
            SHOPPING,
            "function diagnosticIssueSnapshots(",
            "\nfunction* diagnosticIssueSnapshotChunks(",
            0xe1b4_186a_f07d_fdee,
        ),
        (
            SHOPPING,
            "function diagnosticIssueSnapshot(",
            "\nfunction createJobId(",
            0x1562_3e4a_4c3a_b43d,
        ),
        (
            SHOPPING,
            "function readJsonValue<T>(",
            "\nfunction retentionCutoff(",
            0xf3d5_9c15_8a37_4515,
        ),
        (
            JOBS,
            "function mapJobRow<",
            "\nfunction readJobSnapshot<",
            0x96aa_9963_47ff_7fdb,
        ),
        (JOBS, "function readJson<T>(", "", 0x0089_db66_618d_81f6),
        (
            ITEM_QUERIES,
            "export async function getDiscoveryItemProductCatalog(",
            "\n}\n",
            0x8b2a_bedb_b56a_1778,
        ),
        (
            PRODUCTS,
            "export function getOptionLabel(",
            "\n}\n",
            0xcff6_70f5_5405_8d53,
        ),
        (
            PRODUCTS,
            "export function isDimensionActive(",
            "\nexport function normalizeSelectedOptionssForSchema(",
            0xdb83_fac7_990b_81af,
        ),
        (
            PRODUCTS,
            "export function summarizeSelections(",
            "",
            0x8fd0_b547_6a4e_e928,
        ),
        (
            SELECTION,
            "function applies(",
            "\n/**\n * Returns, in canonical order",
            0x34b5_adab_f53a_ee30,
        ),
        (
            ALERT_REQUESTS,
            "export const PRODUCT_ALERT_ATTEMPT_ID_PATTERN",
            "\n",
            0x0949_f611_c62e_01f8,
        ),
        (
            ALERTS,
            "const ANONYMOUS_PRODUCT_ALERT_TTL_MS",
            "\n\n",
            0x3c97_cb96_d6e7_1d3f,
        ),
        (
            ALERTS,
            "function normalizeRequiredText(",
            "\nexport type ProductAlertServices",
            0x10f9_839a_1828_999c,
        ),
        (
            ALERTS,
            "export function createProductAlertRuntime(",
            "\n  return {\n",
            0xb442_803d_ba70_5de7,
        ),
        (
            REFUSALS,
            "export class DiscoveryDomainError",
            "",
            0xf89c_a865_9fb8_7dc8,
        ),
        (
            ALERTS,
            "    createProductAlert: createAccountProductAlert,",
            "\n    projectors: [",
            0x9e2a_6e54_3228_d317,
        ),
        (
            ALERT,
            "export const initialProductAlertState",
            "\n\n",
            0x3647_6ce9_0f92_d0f6,
        ),
        (
            ALERT,
            "export const decideProductAlert",
            "",
            0xbc4f_e323_495d_b35d,
        ),
        (
            ALERT_ROUTES,
            "const ANONYMOUS_RAIL_CAPTURE_RATE_LIMIT_WINDOW_MS",
            "\n\n",
            0x4580_715f_e849_fed6,
        ),
        (
            ALERT_ROUTES,
            "function parseSelectedOptions(",
            "\nexport function createProductAlertRoutes(",
            0x5b27_3616_81fd_32ec,
        ),
        (
            ALERT_ROUTES,
            "app.post(\"/product-alerts\", ",
            "\n  app.post(",
            0x4d6e_a8f6_be02_4285,
        ),
        (
            ALERT_ROUTES,
            "app.post(\"/product-alert-intents/:id/claim\"",
            "\n  app.post(",
            0x5dab_5dea_5c7a_8012,
        ),
        (
            ALERT_ROUTES,
            "app.post(\"/product-alerts/:id/pause\"",
            "\n  return app;",
            0x7cb9_aa6f_6df7_73d0,
        ),
        (
            ALERT_ROUTES,
            "export function createGuestProductAlertRoutes(",
            "",
            0xe653_5277_2d90_563a,
        ),
        (
            RATE_LIMITS,
            "export function publicClientRequestKey(",
            "\n}\n",
            0x717d_c838_f922_b84c,
        ),
        (
            SHOPPING_ROUTES,
            "app.post(\"/sync-jobs\"",
            "\n  app.get(",
            0xb6cf_b2cb_4fb2_9d0b,
        ),
        (
            SHOPPING_ROUTES,
            "app.post(\"/maintenance/sync-jobs\"",
            "\n  app.get(",
            0xd1ed_5e7b_1139_a763,
        ),
        (
            SHOPPING_ROUTES,
            "app.post(\"/diagnostics/refresh-jobs\"",
            "\n  app.get(",
            0xf80b_6d63_5f24_43bb,
        ),
        (
            SHOPPING_ROUTES,
            "function parseSyncMode(",
            "\nfunction parseFeedRowFilter(",
            0x52e6_1e48_0672_5094,
        ),
        (
            SHOPPING_ROUTES,
            "function parseBatchSize(",
            "",
            0xadf1_2eb7_1c41_396f,
        ),
        (
            SHOPPING,
            "const FULL_SYNC_JOB_KIND",
            "\nconst DEFAULT_BATCH_SIZE",
            0xd9e3_1014_bb75_005b,
        ),
        (
            SHOPPING,
            "jobsTable: \"discovery_google_shopping_sync_jobs\"",
            "\n  });",
            0xc3f6_a9c3_f12a_b718,
        ),
        (
            SHOPPING,
            "    enqueueFullSyncJob: async ",
            "\n    previewMaintenanceSync:",
            0x29c1_9038_030f_6d2d,
        ),
        (
            SHOPPING,
            "    enqueueMaintenanceSyncJob: async ",
            "\n    getDiagnosticsSnapshot:",
            0x6035_29e9_550f_1d30,
        ),
        (
            SHOPPING,
            "async function enqueueIncrementalSyncJob(",
            "\nexport function classifyGoogleShoppingSyncRow(",
            0x056b_61cc_eb07_4daf,
        ),
        (
            SHOPPING,
            "async function countGoogleShoppingDiagnosticsCandidates(",
            "\n}\n",
            0x1e35_7b9b_f6ff_f2b5,
        ),
        (
            SHOPPING,
            "async function countGoogleShoppingFeedRows(",
            "\n}\n",
            0x4ba9_2450_77b8_7be6,
        ),
        (
            SHOPPING,
            "function googleShoppingSyncProgress(",
            "\n}\n",
            0x7a0c_e451_a079_f2bd,
        ),
        (
            SHOPPING,
            "function normalizeBatchSize(",
            "\n}\n",
            0xdd49_7d83_8fc2_0911,
        ),
        (
            JOBS,
            "  async function appendEvent(",
            "\n  return {\n",
            0xf88e_c7e7_78fc_489f,
        ),
        (
            JOBS,
            "    enqueue: async (input) => {",
            "\n    claimNext:",
            0xc2ac_a4e1_d5d2_83e5,
        ),
        (
            JOBS,
            "export function toDurableJobPublicSnapshot<",
            "\n}\n",
            0x1f55_e585_a726_27bf,
        ),
    ];
    let changed: Vec<String> = pins
        .iter()
        .filter_map(|(source, from, to, pin)| {
            let hash = hash(&part(source, from, to));
            (hash != *pin).then(|| format!("{hash:#018x} {from}"))
        })
        .collect();
    assert!(changed.is_empty(), "{changed:#?}");
}

/// The item page reads what its reader views would show, from the tables behind them.
#[test]
fn the_item_page_reads_what_the_reader_views_show() {
    let views = part(
        ITEM_VIEWS,
        "CREATE OR REPLACE VIEW public.discovery_item_page_reader_pages",
        "`;",
    );
    let shown: Vec<String> = views
        .split(";\n\n")
        .map(|view| {
            let (name, body) = view.split_once("\nWITH (").unwrap();
            let (_, body) = body.split_once(") AS\n").unwrap();
            let name = name.strip_prefix("CREATE OR REPLACE VIEW public.discovery_item_page_");
            format!("{} AS NOT MATERIALIZED (\n{body}\n)", name.unwrap())
        })
        .collect();
    let told = ITEM_RELATIONS.replace('\r', "");
    assert_eq!(told, format!("WITH {}\n", shown.join(",\n")));
}

const BASE: &str = "/api/marketplace";

/// The function that registers the routes of each feature, and the file that has it.
const FEATURES: [(&str, &str); 10] = [
    ("createProductAlertRoutes", ALERT_ROUTES),
    ("createSavedListPickerRoutes", RECENT_ROUTES),
    ("createGuestProductAlertRoutes", ALERT_ROUTES),
    ("discoveryCategoryRoutes", CATEGORY_ROUTES),
    ("discoveryBrowseRoutes", SET_ROUTES),
    ("createGoogleShoppingSyncRoutes", SHOPPING_ROUTES),
    ("discoveryMarketRoutes", MARKET_ROUTES),
    ("discoveryItemSearchRoutes", SEARCH_ROUTES),
    ("discoveryCardSetsRoutes", CARD_SET_ROUTES),
    ("discoveryItemDetailRoutes", ITEM_ROUTES),
];

/// The routes that stay with the TypeScript API whatever the host is told.
const LEFT: [(Method, &str); 0] = [];

/// A path and its method.
type Route = (String, String);

/// The routes a function registers, with their parameters as a rule writes them.
fn registered(code: &str, mount: &str) -> Vec<Route> {
    let routes = code.split("app.").skip(1).filter_map(|rest| {
        let (method, rest) = rest.split_once("(\"")?;
        let is_one = ["get", "post", "put", "patch", "delete"].contains(&method);
        is_one.then_some((method, rest))
    });
    routes
        .map(|(method, rest)| {
            let (path, _) = rest.split_once('"').unwrap();
            let segments = path
                .split('/')
                .map(|segment| match segment.strip_prefix(':') {
                    Some(name) => format!("{{{name}}}"),
                    None => segment.to_owned(),
                });
            let path = segments.collect::<Vec<_>>().join("/");
            let path = format!("{mount}{}", path.trim_end_matches('/'));
            (path, method.to_uppercase())
        })
        .collect()
}

/// Every route of those a function mounts, with those it registers itself.
fn mounted(code: &str, base: &str) -> Vec<Route> {
    let mut offered = registered(code, base);
    for route in code.split("app.route(\"").skip(1) {
        let (mount, rest) = route.split_once("\", ").unwrap();
        let (function, _) = rest.split_once('(').unwrap();
        let mount = format!("{base}{}", mount.trim_end_matches('/'));
        let source = match function {
            "discoveryItemRoutes" => ITEM_MOUNT,
            _ => {
                let mut features = FEATURES.iter();
                features
                    .find(|(name, _)| *name == function)
                    .unwrap_or_else(|| panic!("{function} is not known here"))
                    .1
            }
        };
        let code = part(source, &format!("export function {function}("), "\n}\n");
        offered.extend(mounted(&code, &mount));
    }
    offered
}

/// A route the TypeScript gains must be moved here, or be left to it on purpose.
#[test]
fn every_route_is_here_or_is_left_to_typescript() {
    let api = part(API, "export function buildDiscoveryApi(", "\n}\n");
    let mut offered = mounted(&api, "");
    let here = CONTEXT.mount.rules.iter().map(|rule| {
        let path = rule.path.strip_prefix(BASE).unwrap();
        (path.to_owned(), rule.method.to_string())
    });
    let left = LEFT.map(|(method, path)| (path.to_owned(), method.to_string()));
    let mut told: Vec<Route> = here.chain(left).collect();
    told.sort_unstable();
    offered.sort_unstable();
    assert_eq!(told, offered);
}

/// Whether a path is one a pattern stands for, whose parameters begin with a brace or a colon.
fn takes(pattern: &str, path: &str) -> bool {
    let (wanted, given) = (pattern.split('/'), path.split('/'));
    wanted.clone().count() == given.clone().count()
        && wanted
            .zip(given)
            .all(|(wanted, given)| wanted.starts_with(['{', ':']) || wanted == given)
}

/// The host relays what no rule matches. What a rule would take must be relayed by name.
#[test]
fn a_route_left_to_typescript_is_not_answered_by_another_rule() {
    let left = LEFT.map(|(method, path)| (method, format!("{BASE}{path}")));
    let is_taken = |(method, path): &&(Method, String)| {
        let mut rules = CONTEXT.mount.rules.iter();
        rules.any(|rule| rule.method == *method && takes(rule.path, path))
    };
    let taken = left.iter().filter(is_taken);
    let taken: Vec<_> = taken
        .map(|(method, path)| (method, path.as_str()))
        .collect();
    let relayed = CONTEXT.mount.relayed.iter();
    let relayed: Vec<_> = relayed.map(|one| (&one.method, one.path)).collect();
    assert_eq!(relayed, taken);
}

fn json(text: &str) -> Value {
    serde_json::from_str(text).unwrap()
}

fn list(value: &Value) -> &[Value] {
    value.as_array().unwrap()
}

/// What a read can wait for is what the workers run for the context. None of it is applied inside a
/// request, which this host could not do.
#[test]
fn the_projections_are_those_the_workers_run() {
    let graph = json(WORKERS);
    let run: BTreeSet<[&str; 4]> = list(&graph["runners"])
        .iter()
        .map(|runner| {
            assert_eq!(runner["handlerKind"], "projection");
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
    let followed: BTreeSet<[&str; 4]> = CONTEXT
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

/// A read waits for the tables `context.json` names for its path, and one it does not name waits
/// for every projection.
#[test]
fn a_read_waits_for_the_tables_the_context_names() {
    let context = json(CONTEXT_JSON);
    let filled_by = |table: &Value| {
        let mut groups = list(&context["projectionGroups"]).iter();
        let group = groups.find(|group| list(&group["ownedTables"]).contains(table));
        group.unwrap()["projectionName"].as_str().unwrap()
    };
    let [mount] = list(&context["apiMounts"]) else {
        panic!("one mount");
    };
    assert_eq!(mount["mountPath"], BASE);
    let named = list(&mount["readFreshnessRoutes"]);
    assert_eq!(named.len(), 4);
    for rule in CONTEXT.mount.rules {
        let path = rule.path.strip_prefix(BASE).unwrap();
        if rule.method != Method::GET {
            assert_eq!(rule.waits, Waits::None, "{path}");
            continue;
        }
        let projections: BTreeSet<&str> = named
            .iter()
            .filter(|route| takes(route["routePath"].as_str().unwrap(), path))
            .flat_map(|route| list(&route["dependencies"]))
            .map(|table| filled_by(&table["readModelTable"]))
            .collect();
        let waits: BTreeSet<&str> = match rule.waits {
            Waits::None => panic!("{path} waits for nothing"),
            Waits::On(projections)
            | Waits::Through {
                on: projections, ..
            } => projections.iter().copied().collect(),
            Waits::All => BTreeSet::new(),
        };
        assert_eq!(waits, projections, "{path}");
    }
}

#[test]
fn a_caller_reads_the_same_words() {
    let said = |words: &str, key: &str, told: &str| {
        // A long line has its words on the next one.
        let words = words.replace('\r', "").replace("\":\n    \"", "\": \"");
        let line = format!("  \"{key}\": \"{told}\",\n");
        assert_eq!(words.matches(&line).count(), 1, "{key}");
    };
    for rule in CONTEXT.mount.rules {
        let Refusals {
            signed_out,
            forbidden,
        } = rule.refusals;
        let (words, required, refused) = match rule.path.strip_prefix(BASE).unwrap() {
            "/account/saved-lists/recent" => (
                LIST_WORDS,
                "collections.features.savedLists.api.route.sign.in.required",
                "collections.features.savedLists.api.route.account.forbidden",
            ),
            path if path.starts_with("/account/product-alert") => (
                WORDS,
                "discovery.features.productAlerts.api.route.sign.in.to.manage.product.alerts",
                "discovery.features.productAlerts.api.route.account.cannot.manage.product.alerts",
            ),
            path if path.starts_with("/google-shopping/") => (
                WORDS,
                "discovery.googleShoppingOperations.api.authRequired",
                "discovery.googleShoppingOperations.api.accessRequired",
            ),
            path => {
                assert!(
                    matches!(rule.access, Access::Open | Access::Optional),
                    "{path}"
                );
                assert_eq!((signed_out, forbidden), (None, None), "{path}");
                continue;
            }
        };
        said(words, required, signed_out.unwrap());
        said(words, refused, forbidden.unwrap());
    }
    for (key, told) in items::WORDS {
        said(WORDS, key, told);
    }
    let guests = "discovery.features.productAlerts.api.route.anonymous";
    let limited = format!("{guests}.request.rate.limited");
    said(WORDS, &limited, guest_alerts::TOO_OFTEN);
    let needed = format!("{guests}.product.alert.required");
    said(WORDS, &needed, guest_alerts::NO_GUEST);
    for (job, told) in [
        ("fullQueued", shopping_jobs::FULL),
        ("maintenanceQueued", shopping_jobs::MAINTENANCE),
        ("diagnosticsQueued", shopping_jobs::DIAGNOSTICS),
    ] {
        let key = format!("discovery.googleShoppingOperations.sync.{job}");
        said(WORDS, &key, told);
    }
    let missing = "discovery.features.browse.api.route.set.not.found";
    said(SET_WORDS, missing, search::NO_SUCH_SET);
    let count = "discovery.features.search.api.route.card.variants.count";
    said(WORDS, count, printings::HOW_MANY);
    let count = "discovery.features.search.api.route.card.sets.count";
    said(WORDS, count, card_sets::HOW_MANY);
    let missing = "discovery.googleShoppingOperations.api.syncJob.notFound";
    said(WORDS, missing, shopping::NO_SUCH_JOB);
    let (_, missing) = category_detail_response(None).into_parts();
    said(
        WORDS,
        "discovery.features.categories.api.route.category.not.found",
        missing["error"]["message"].as_str().unwrap(),
    );
}
