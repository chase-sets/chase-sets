//! The TypeScript this crate follows, and what the context says about itself. When one of the
//! pinned parts changes, carry the change over, or see that nothing here depends on it, and then
//! take the hash the failure names.

use crate::{
    CONTEXT, NOT_WHOLE, acquired, adjustments, agent_changes, agents, allocations, attempts, cards,
    certificates, channel_sku_changes, channel_skus, checkouts, collisions, for_attention,
    for_ebay, holds, import_commits, import_creates, import_rows, import_stock, imports, items,
    jobs, location_changes, mutations, offline_sales, printings, receipts, recovered,
    recovered_changes, reductions, restock, returned, slab_correction, stock, stock_intake,
};
use chase_sets_api_mounts::{Access, Rule, Waits};
use chase_sets_inventory_channel_sku_rematch_runner::links;
use chase_sets_inventory_import_batch_jobs_runner::{
    commit::EVIDENCE,
    conflicts::Conflict,
    csv::{Quote, Unread},
};
use http::Method;
use serde_json::Value;
use std::collections::BTreeSet;

const API: &str = include_str!("../../../../../api.ts");
const ROUTES: &str = include_str!("../../route.ts");
const ITEM_AGENTS: &str = include_str!("../../mcp.ts");
const INTAKE_AGENTS: &str = include_str!("../../stock-intake-mcp.ts");
const IMPORT_AGENTS: &str = include_str!("../../../../import-batches/api/mcp.ts");
const RECOVERED_AGENTS: &str = include_str!("../../../../recovered-items/api/mcp.ts");
const CALLED: &str = include_str!("../../../../../../../infrastructure/platform-runtime/mcp.ts");
const QUERIES: &str = include_str!("../../../read-model/queries.ts");
const RUNTIME: &str = include_str!("../../runtime.ts");
const RECEIPTS: &str = include_str!("../../receipt-history.ts");
const CORRECTION_ROUTES: &str = include_str!("../../slab-correction-route.ts");
const CORRECTIONS: &str = include_str!("../../slab-correction.ts");
const CORRECTED: &str = include_str!("../../../domain/slab-correction.ts");
const CORRECTED_ITEMS: &str = include_str!("../../corrected-item.ts");
const SLAB_CHOICES: &str = include_str!("../../../integrations/catalog/slab-choices.ts");
const INTAKE_ROUTES: &str = include_str!("../../stock-intake-route.ts");
const INTAKE: &str = include_str!("../../stock-intake.ts");
const INTAKE_BODIES: &str = include_str!("../../stock-intake-request.ts");
const INTAKE_COSTS: &str = include_str!("../../../domain/intake-cost.ts");
const INTAKE_QUERIES: &str = include_str!("../../../read-model/stock-intake-queries.ts");
const MARKET_PRICES: &str =
    include_str!("../../../../../../pricing/features/offer-targets/read-model/queries.ts");
const VERSIONING: &str = include_str!("../../../integrations/catalog/versioning.ts");
const GRADED: &str = include_str!("../../../integrations/catalog/graded-selection.ts");
const CARD_QUERIES: &str = include_str!("../../../integrations/catalog/queries.ts");
const CARD_SHAPE: &str = include_str!("../../graded-card-shape.ts");
const CARD_SNAPSHOT: &str =
    include_str!("../../../../../../../contracts/primitives/graded-card-snapshot.ts");
const CARD_ROUTES: &str = include_str!("../../../../../support/catalog-item-support/route.ts");
const ATTEMPT_ROUTES: &str =
    include_str!("../../../../../support/runtime-support/mutation-read-route.ts");
const ATTEMPTS: &str = include_str!("../../../../../support/runtime-support/mutation-attempt.ts");
const INTENTS: &str = include_str!("../../../../../support/runtime-support/mutation-intent.ts");
const BOUNDARY: &str = include_str!("../../../../../support/runtime-support/mutation-boundary.ts");
const RECOVERY: &str = include_str!("../../../../../support/runtime-support/recovery-services.ts");
const COMMON: &str = include_str!("../../../../../support/runtime-support/common.ts");
const PAGE_QUERY: &str = include_str!("../../../../../support/runtime-support/page-query.ts");
const ALLOCATION_ROUTES: &str = include_str!("../../../../channel-allocations/api/route.ts");
const ALLOCATIONS: &str = include_str!("../../../../channel-allocations/read-model/queries.ts");
const ALLOCATION_RUNTIME: &str = include_str!("../../../../channel-allocations/api/runtime.ts");
const ALLOCATION: &str = include_str!("../../../../channel-allocations/domain/allocation.ts");
const LOCATION_ROUTES: &str = include_str!("../../../../storage-locations/api/route.ts");
const LOCATIONS: &str = include_str!("../../../../storage-locations/read-model/queries.ts");
const LOCATION_RUNTIME: &str = include_str!("../../../../storage-locations/api/runtime.ts");
const LOCATION_DOMAIN: &str = include_str!("../../../../storage-locations/domain/domain.ts");
const LOCATION_ROWS: &str = include_str!("../../../../storage-locations/read-model/projection.ts");
const RESTOCK_ROUTES: &str = include_str!("../../../../restock-decisions/api/route.ts");
const RESTOCK: &str = include_str!("../../../../restock-decisions/read-model/queries.ts");
const RESTOCK_RUNTIME: &str = include_str!("../../../../restock-decisions/api/runtime.ts");
const RESTOCK_HISTORY: &str = include_str!("../../../../restock-decisions/api/history.ts");
const RESTOCK_DOMAIN: &str = include_str!("../../../../restock-decisions/domain/domain.ts");
const RECOVERED_ROUTES: &str = include_str!("../../../../recovered-items/api/route.ts");
const RECOVERED: &str = include_str!("../../../../recovered-items/read-model/queries.ts");
const RECOVERED_RUNTIME: &str = include_str!("../../../../recovered-items/api/runtime.ts");
const RECOVERED_DOMAIN: &str = include_str!("../../../../recovered-items/domain/recovered-item.ts");
const HOLD_ROUTES: &str = include_str!("../../../../holds/api/route.ts");
const IMPORT_ROUTES: &str = include_str!("../../../../import-batches/api/route.ts");
const IMPORT_RUNTIME: &str = include_str!("../../../../import-batches/api/runtime.ts");
const IMPORTS: &str = include_str!("../../../../import-batches/read-model/queries.ts");
const SNAPSHOTS: &str = include_str!("../../../../import-batches/api/safe-snapshot.ts");
const SHADOWS: &str = include_str!("../../../../import-batches/read-model/connector-shadows.ts");
const WAITING_IMPORTS: &str =
    include_str!("../../../../import-batches/read-model/seller-attention-source.ts");
const REVIEW: &str = include_str!("../../../../import-batches/domain/import-batch-review.ts");
const PROFILES: &str = include_str!("../../../../import-batches/domain/import-source-profiles.ts");
const IMPORT_CSV: &str = include_str!("../../../../import-batches/domain/csv.ts");
const ADAPTERS: &str = include_str!("../../../../import-batches/domain/import-source-adapters.ts");
const EBAY_CONFLICTS: &str =
    include_str!("../../../../import-batches/domain/ebay-import-conflicts.ts");
const HELD: &str = include_str!("../../../../import-batches/domain/row-held-reason.ts");
const FIXES: &str = include_str!("../../../../import-batches/domain/row-resolve-conflict.ts");
const SHADOW: &str = include_str!("../../../../import-batches/api/connector-shadow.ts");
const JOB_KINDS: &str = include_str!("../../../../import-batches/domain/job-kinds.ts");
const JOBS: &str =
    include_str!("../../../../../../../infrastructure/platform-runtime/durable-job-store.ts");
const UNITS: &str =
    include_str!("../../../../../../../infrastructure/platform-runtime/durable-job-work-units.ts");
const LEDGER_ROUTES: &str = include_str!("../../../../import-batches/api/ledger-route.ts");
const LEDGER_READS: &str = include_str!("../../../../import-batches/read-model/ledger.ts");
const LEDGER: &str = include_str!("../../../../import-batches/domain/ledger.ts");
const CUTOVER: &str = include_str!("../../../../import-batches/read-model/cutover.ts");
const CSV: &str = include_str!("../../../../import-batches/domain/csv.ts");
const SELLER_SKUS: &str =
    include_str!("../../../../import-batches/read-model/account-sku-mappings.ts");
const LIVE_EXPORT: &str =
    include_str!("../../../../../../../contracts/tcgplayer-market-observations/live-export.ts");
const SKU_ROUTES: &str = include_str!("../../../../channel-sku-links/api/route.ts");
const SKU_RUNTIME: &str = include_str!("../../../../channel-sku-links/api/runtime.ts");
const SKU_STORE: &str = include_str!("../../../../channel-sku-links/read-model/store.ts");
const SKU_KEYS: &str = include_str!("../../../../channel-sku-links/read-model/card-key.ts");
const SKU_COPY: &str = include_str!("../../../../channel-sku-links/domain/seller-copy.ts");
const SKU_RESOLUTION: &str = include_str!("../../../../channel-sku-links/domain/resolution.ts");
const SKU_LOOK: &str = include_str!("../../../../channel-sku-links/domain/review-look.ts");
const TURNAROUND_ROUTES: &str = include_str!("../../../../turnaround/api/route.ts");
const TURNAROUND_QUERIES: &str = include_str!("../../../../turnaround/read-model/queries.ts");
const COMPOSE: &str = include_str!("../../../../turnaround/domain/compose.ts");
const PUBLICATION: &str = include_str!("../../../../turnaround/domain/publication.ts");
const ATTRIBUTION: &str = include_str!("../../../../turnaround/domain/attribution.ts");
const ADDRESSES: &str =
    include_str!("../../../../../../../contracts/primitives/address-snapshot.ts");
const EPOCHS: &str =
    include_str!("../../../../../../../infrastructure/event-core-postgres/configuration-epoch.ts");
const STORE: &str =
    include_str!("../../../../../../../infrastructure/event-core-postgres/event-store.ts");
const COSTS: &str = include_str!("../../../domain/receipt-cost.ts");
const DATES: &str = include_str!("../../../domain/acquisition-date.ts");
const ITEMS: &str = include_str!("../../../domain/domain.ts");
const SLABS: &str = include_str!("../../../read-model/certified-slabs.ts");
const LISTED_SLABS: &str = include_str!("../../listed-slab-intake.ts");
const DRAFT_DELIVERY: &str =
    include_str!("../../../../import-batches/api/draft-listing-delivery.ts");
const CLAIMS: &str = include_str!("../../certificate-claim.ts");
const FENCE: &str = include_str!("../../stock-reservations.ts");
const COLLISIONS: &str = include_str!("../../../../hold-collisions/api/runtime.ts");
const COLLISION: &str = include_str!("../../../../hold-collisions/domain/domain.ts");
const HOLDS: &str = include_str!("../../../../holds/domain/domain.ts");
const BATCHES: &str = include_str!("../../../../holds/api/checkout-reservation-batch.ts");
const HOLD_RUNTIME: &str = include_str!("../../../../holds/api/runtime.ts");
const HOLD_QUERIES: &str = include_str!("../../../../holds/read-model/queries.ts");
const BUYERS: &str = include_str!(
    "../../../../../../checkout/features/sessions/api/inventory-reservation-authority.ts"
);
const SESSIONS: &str =
    include_str!("../../../../../../checkout/features/sessions/domain/domain.ts");
const PREVIEWS: &str =
    include_str!("../../../../../../checkout/features/sessions/domain/fulfillment-preview.ts");
const CLIENT: &str =
    include_str!("../../../../../../checkout/support/request-support/checkout-confirmation.ts");
const TYPED_IDS: &str = include_str!("../../../../../../../contracts/http/typed-id.ts");
const RESERVATIONS: &str = include_str!("../../../../reservations/domain/domain.ts");
const HISTORY: &str = include_str!("../../../../../support/runtime-support/stock-history.ts");
const SNAPSHOT: &str = include_str!("../../../../../support/runtime-support/stock-snapshot.ts");
const IDEMPOTENCY: &str =
    include_str!("../../../../../support/runtime-support/inventory-adjustment-idempotency.ts");
const OUTCOMES: &str = include_str!("../../../../hold-collisions/api/offline-sale-outcome.ts");
const KEYS: &str = include_str!("../../../../../../../contracts/primitives/command-key.ts");
const MONEY: &str = include_str!("../../../../../../../contracts/primitives/money.ts");
const PAYLOADS: &str =
    include_str!("../../../../../../../contracts/event-core/public-event-payloads/inventory.ts");
const WORDS: &str =
    include_str!("../../../../../../../contracts/localization/locales/en/inventory.ts");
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
            CALLED,
            "export function readMcpStringArgument(",
            "\nfunction toMcpActor(",
            0x28e0_ca53_d460_b9bd,
        ),
        (
            QUERIES,
            "export async function listInventoryItems(",
            "\n}\n",
            0xc5c3_0f72_0ba8_c5a8,
        ),
        (
            ITEM_AGENTS,
            "function readRequiredString(",
            "\nfunction readQuantityDelta(",
            0xa8d9_3cd4_50f9_04ca,
        ),
        (
            ITEM_AGENTS,
            "function readAvailability(",
            "\nfunction itemUriParts(",
            0x2dd1_e81e_3660_def8,
        ),
        (
            ITEM_AGENTS,
            "  const listItems: McpToolHandler",
            "\n  const adjustItem: McpToolHandler",
            0x799e_a73b_9982_8300,
        ),
        (
            ITEM_AGENTS,
            "  const readItemResource: McpResourceHandler",
            "",
            0x14fa_2825_6f98_390f,
        ),
        (
            INTAKE_AGENTS,
            "function requiredText(",
            "    \"inventory.add-stock\":",
            0xe544_5a19_8d22_0d99,
        ),
        (
            IMPORT_AGENTS,
            "  const listImportSources: McpToolHandler",
            "\n  const createImportBatch: McpToolHandler",
            0x71e3_2dc7_5829_d167,
        ),
        (
            IMPORT_AGENTS,
            "  const getImportBatch: McpToolHandler",
            "\n  const commitImportBatch: McpToolHandler",
            0xf354_1fd0_d569_730a,
        ),
        (
            IMPORT_AGENTS,
            "  const readImportBatchResource: McpResourceHandler",
            "\n  };\n",
            0x7e87_54de_e281_d153,
        ),
        (
            RECOVERED_AGENTS,
            "  const list: McpToolHandler",
            "\n  const execute =",
            0x213b_206d_43b0_6d60,
        ),
        (
            ITEM_AGENTS,
            "function rejectDryRun(",
            "\n}\n",
            0x9b8e_2378_eec4_4a76,
        ),
        (
            ITEM_AGENTS,
            "function readQuantityDelta(",
            "\nfunction readAvailability(",
            0x9967_5390_c736_8324,
        ),
        (
            ITEM_AGENTS,
            "function itemReceipt(",
            "\n}\n",
            0x03b2_c966_57f5_8868,
        ),
        (
            ITEM_AGENTS,
            "  const adjustItem: McpToolHandler",
            "\n  const readItemResource: McpResourceHandler",
            0x83df_b4aa_b258_d393,
        ),
        (
            INTAKE_AGENTS,
            "    \"inventory.add-stock\":",
            "",
            0xe77b_41bd_3149_8194,
        ),
        (
            IMPORT_AGENTS,
            "function rejectDryRun(",
            "\n}\n",
            0xf98a_e759_f6e5_4a24,
        ),
        (
            IMPORT_AGENTS,
            "function parseQuantityMode(",
            "\nfunction rejectDryRun(",
            0xe1cb_d743_64f4_c542,
        ),
        (
            IMPORT_AGENTS,
            "async function resolveDefaultStorageLocationId(",
            "\nfunction importBatchUriParts(",
            0x9a5f_9a3e_8bb1_7639,
        ),
        (
            IMPORT_AGENTS,
            "  const createImportBatch: McpToolHandler",
            "\n  const getImportBatch: McpToolHandler",
            0xe3ef_8565_db1c_ba34,
        ),
        (
            IMPORT_AGENTS,
            "  const commitImportBatch: McpToolHandler",
            "\n  const readImportBatchResource: McpResourceHandler",
            0x4fa6_49dd_0b10_3c35,
        ),
        (
            RECOVERED_AGENTS,
            "function requiredString(",
            "\nfunction operator(",
            0xc7ce_1790_d811_ecd0,
        ),
        (
            RECOVERED_AGENTS,
            "function actionResult(",
            "\n}\n",
            0xaba4_1e87_2430_30ac,
        ),
        (
            RECOVERED_AGENTS,
            "  const execute =",
            "\n  return {\n",
            0xfb88_7476_3b2f_8201,
        ),
        (
            INTAKE_QUERIES,
            "export async function readIntakeCatalogItems(",
            "\n}\n",
            0x2cea_4aca_2f5f_5999,
        ),
        (
            INTAKE_QUERIES,
            "export async function sumStockByProduct(",
            "\n}\n",
            0xb551_3cbc_6ad3_d7d9,
        ),
        (
            API,
            "function requiredPermissionForMethod(",
            "\n}\n",
            0xe869_04e4_e54f_90ff,
        ),
        (
            API,
            "  app.use(\"*\", async (c, next) => {",
            "\n  });\n",
            0xa43a_d0c7_a592_9f7d,
        ),
        (
            ROUTES,
            "app.get(\"/\", async (c) => {",
            "\n  });\n",
            0xd03c_e5b3_d5eb_2f23,
        ),
        (
            ROUTES,
            "app.get(\"/:id\", async (c) => {",
            "\n  });\n",
            0xabf6_3b8d_8924_0b14,
        ),
        (
            QUERIES,
            "async function loadCatalogItemSummaries(",
            "\nexport async function listNativeInventoryExportItems(",
            0x7861_3c98_6a80_97fb,
        ),
        (
            QUERIES,
            "export async function getInventoryItem(",
            "\n}\n",
            0xefb0_978a_ba40_7ce4,
        ),
        (
            RUNTIME,
            "    getItem: async (itemId, accountId) => {",
            "\n    },\n",
            0x816a_e2c2_e6d1_5d3c,
        ),
        (
            RECEIPTS,
            "export async function readReceiptHistory(",
            "\n}\n",
            0xa2af_0850_d5fe_99f5,
        ),
        (
            INTAKE_ROUTES,
            "app.get(\"/cards\", async (c) => {",
            "\n  });\n",
            0x876d_09e2_74ff_d307,
        ),
        (
            INTAKE,
            "export function stockIntakeSelections(",
            "\n}\n",
            0x70b6_453f_899e_56e1,
        ),
        (
            INTAKE,
            "    readIntakeCards: async (",
            "\n    },\n",
            0xe88e_0569_d253_da9d,
        ),
        (
            CARD_ROUTES,
            "app.get(\"/:id\", async (c) => {",
            "\n  });\n",
            0x6efc_3e2c_fde7_772a,
        ),
        (
            CARD_QUERIES,
            "function toInventoryCatalogItemSnapshot(",
            "\nexport async function getInventoryExternalProductReference(",
            0xdac8_c095_7726_1cd5,
        ),
        (
            VERSIONING,
            "export function parseSelectedOptionsInput(",
            "\nexport function createInventoryProductDescriptor(",
            0xbb31_7f5d_0161_89f9,
        ),
        (
            PAGE_QUERY,
            "export function pageNumber(",
            "",
            0x74f1_3b05_c78c_068b,
        ),
        (
            VERSIONING,
            "export function createInventoryProductDescriptor(",
            "",
            0x1cd6_a6e7_9734_6232,
        ),
        (
            GRADED,
            "export function inventoryGradedSelections(",
            "\n}\n",
            0xba63_befa_0c30_d207,
        ),
        (
            ALLOCATION_ROUTES,
            "app.get(\"/:itemId/channel-stock-allocation\"",
            "\n  });\n",
            0x56f9_bd76_48ab_9f35,
        ),
        (
            ALLOCATIONS,
            "export async function readChannelStockAllocation(",
            "",
            0x3655_b97b_319a_c0bb,
        ),
        (
            LOCATION_ROUTES,
            "app.get(\"/\", async (c) => {",
            "\n  });\n",
            0x80cc_e38f_dcec_b30a,
        ),
        (
            LOCATIONS,
            "export async function countStorageLocations(",
            "\n}\n",
            0xb12f_b143_b666_ee95,
        ),
        (
            LOCATIONS,
            "export async function listStorageLocations(",
            "\n}\n",
            0x5674_9ee9_06b3_29b8,
        ),
        (
            RESTOCK_ROUTES,
            "app.get(\"/\", async (c) => {",
            "\n  });\n",
            0x16fc_7427_c26d_1b41,
        ),
        (
            RESTOCK,
            "export async function listPendingRestockDecisions(",
            "\n}\n",
            0x31ed_7500_5ca0_a0b7,
        ),
        (
            RECOVERED_ROUTES,
            "app.get(\"/\", async (c) => {",
            "\n  app.post(",
            0x0d7c_4a5c_f063_db4e,
        ),
        (
            RECOVERED,
            "export async function listRecoveredItems(",
            "",
            0xbca9_ead9_d354_2344,
        ),
        (
            ATTEMPT_ROUTES,
            "app.get(\"/:id\", async (c) => {",
            "\n  });\n",
            0xe338_3428_dca1_42ed,
        ),
        (
            ATTEMPTS,
            "function assertAttemptId(",
            "\n}\n",
            0x719a_31b9_dfa0_33ad,
        ),
        (
            ATTEMPTS,
            "function validateReceipt(",
            "\n}\n",
            0xf299_230a_dec8_c1a2,
        ),
        (
            INTENTS,
            "export function inventoryMutationFingerprint(",
            "\n}\n",
            0x2733_fe3a_d423_05b4,
        ),
        (
            IMPORT_ROUTES,
            "  app.get(\"/jobs/:jobId/events\", async (c) => {",
            "\n  });\n",
            0xba5e_1a21_b474_9d1f,
        ),
        (
            IMPORT_RUNTIME,
            "    listImportBatchJobEvents: (jobId,",
            "\n",
            0x1b43_2ee4_17a5_63dd,
        ),
        (
            IMPORT_ROUTES,
            "function canReadJob(",
            "\n}\n",
            0xd787_2e41_ab67_acd4,
        ),
        (
            IMPORT_ROUTES,
            "app.get(\"/\", async (c) => {",
            "\n  });\n",
            0x3ad4_5a8c_33b5_00dc,
        ),
        (
            IMPORT_ROUTES,
            "app.get(\"/sources\"",
            "\n  });\n",
            0x7fc3_e509_ab65_3289,
        ),
        (
            IMPORT_ROUTES,
            "app.get(\"/:id\", async (c) => {",
            "\n  });\n",
            0x6e0b_51ec_941c_cbed,
        ),
        (
            IMPORT_ROUTES,
            "app.get(\"/jobs/:jobId\", async (c) => {",
            "\n  });\n",
            0x026f_1a72_e78d_e7ae,
        ),
        (
            IMPORT_RUNTIME,
            "export function toInventoryImportBatchJobStatus(",
            "\n}\n",
            0xe5e1_83a2_5d59_b238,
        ),
        (
            IMPORTS,
            "const MARKETPLACE_FILE_SOURCE_KEYS_SQL",
            "\nconst IMPORT_COMMIT_CENSUS_PAGE_SIZE",
            0xaffd_ffb7_b214_74ce,
        ),
        (
            IMPORTS,
            "const IMPORT_BATCH_STATUS_SQL",
            "\nexport type InventoryImportStockTarget",
            0xd7b9_b215_193f_82f4,
        ),
        (
            IMPORTS,
            "export async function listImportBatches(",
            "",
            0x34ef_82c0_664d_a8d3,
        ),
        (
            SHADOWS,
            "export const isConnectorShadowSql",
            "\nexport type ConnectorShadowMarker",
            0x8c89_43f3_fa37_7c49,
        ),
        (
            JOB_KINDS,
            "export const INVENTORY_IMPORT_CREATE_JOB_KINDS",
            "\nexport function ",
            0x9d1e_7ee3_5076_de8d,
        ),
        (
            REVIEW,
            "export function importRowNeedsSeller(",
            "\n}\n",
            0xa4fe_5e91_31e6_5fac,
        ),
        (
            REVIEW,
            "export function importBatchCommitReadiness(",
            "",
            0xef42_3133_dd56_6b7c,
        ),
        (
            PROFILES,
            "const storageLocationNameHeaders",
            "\nexport function getInventoryImportSourceProfile(",
            0x34c9_a097_08b7_5ef6,
        ),
        (
            HELD,
            "export const INVENTORY_IMPORT_ROW_HELD_REASONS",
            "",
            0x9067_49d4_f76e_53a1,
        ),
        (
            IMPORT_ROUTES,
            "app.get(\"/templates/native-csv\", async (c) => {",
            "\n  });\n",
            0x94a8_370d_81e3_4af4,
        ),
        (
            IMPORT_ROUTES,
            "app.get(\"/exports/native-csv\", async (c) => {",
            "\n  });\n",
            0x8487_83bc_b866_dc88,
        ),
        (
            IMPORT_RUNTIME,
            "    getNativeCsvTemplate: async (params) => {",
            "\n    resolveAccountSkuMappingsToInventoryItems:",
            0x22ae_06f7_0f1c_7ade,
        ),
        (
            IMPORT_CSV,
            "export const nativeInventoryImportCsvTemplateHeaders = [",
            "\n/**\n",
            0x5ce8_cca1_e513_550c,
        ),
        (
            IMPORT_CSV,
            "function nativeInventoryExportOptionColumns(",
            "\nfunction parseRecords(",
            0x7a21_fded_5769_43b2,
        ),
        (
            QUERIES,
            "export async function listNativeInventoryExportItems(",
            "\n}\n",
            0x12e0_a350_a485_2fe7,
        ),
        (
            LEDGER_ROUTES,
            "  app.get(\"/template.csv\", (c) =>",
            "\n  );\n",
            0xfd3d_7eba_6660_3e85,
        ),
        (
            LEDGER,
            "export const ledgerHeader =",
            "\nconst columns",
            0xc467_e135_12d0_f31a,
        ),
        (
            IMPORT_ROUTES,
            "const RESOLVE_ROW_KEYS = [",
            "\nexport function inventoryImportBatchRoutes(",
            0x65ff_4346_ac01_adf4,
        ),
        (
            IMPORT_ROUTES,
            "app.post(\"/:id/rows/:rowId/resolve\"",
            "\n  });\n",
            0xf0bf_010a_6fd7_1fda,
        ),
        (
            IMPORT_RUNTIME,
            "function accountSkuMappingChoice(",
            "\n/** Batch states a row fix may land in",
            0x93a6_d06a_5af9_c79c,
        ),
        (
            IMPORT_RUNTIME,
            "async function refreshBatchCounts(",
            "\n}\n",
            0x2e28_1be2_7f83_9324,
        ),
        (
            IMPORT_RUNTIME,
            "  async function persistAccountSkuMapping(",
            "\n  }\n",
            0xa1c6_8b7a_d727_6d9d,
        ),
        (
            IMPORT_RUNTIME,
            "  function rowForManualResolution(",
            "\n  }\n",
            0x878c_522e_1c3b_8b15,
        ),
        (
            IMPORT_RUNTIME,
            "  async function resolveBatchRow(",
            "\n  }\n",
            0x0545_064f_ecbb_18b9,
        ),
        (
            IMPORT_ROUTES,
            "function ebayProblem(",
            "\n/** Whether the import itself was refused.",
            0x2b56_e9e8_9d16_d5f1,
        ),
        (
            IMPORT_ROUTES,
            "async function parseCreateBatchRequest(",
            "\n}\n",
            0xa86e_0530_a294_d900,
        ),
        (
            IMPORT_ROUTES,
            "app.post(\"/\", async (c) => {",
            "\n  });\n",
            0xb877_9621_5524_b44a,
        ),
        (
            IMPORT_RUNTIME,
            "  async function ensureCreateBatchHeader(",
            "\n  }\n",
            0x8eb6_dbb8_1164_8ad5,
        ),
        (
            IMPORT_RUNTIME,
            "  function enqueueCreateWorkUnits(",
            "\n  }\n",
            0xa42d_b6b7_925b_33f2,
        ),
        (
            IMPORT_RUNTIME,
            "  async function enqueueCreateBatchJob(",
            "\n  }\n",
            0x81a5_768a_7569_76ba,
        ),
        (
            SNAPSHOTS,
            "export async function stageInventoryImportSnapshot(",
            "\n}\n",
            0xf225_1cac_73d0_c338,
        ),
        (
            RECOVERY,
            "    enqueueCreateBatchJob: (params, context) => {",
            "\n    },\n",
            0xc314_2efd_83e6_1bb6,
        ),
        (
            INTENTS,
            "    case \"import-create\": {",
            "\n    }\n",
            0x485b_32e6_335a_faf6,
        ),
        (
            JOB_KINDS,
            "export const INVENTORY_IMPORT_SNAPSHOT_JOB_KIND",
            ";\n",
            0x59a2_59d5_f5eb_2a21,
        ),
        (
            IMPORT_ROUTES,
            "app.post(\"/:id/commit\"",
            "\n  });\n",
            0x1388_4ad4_ebf5_0e4f,
        ),
        (
            IMPORT_RUNTIME,
            "/** Refuses accepted rows with one plain reason each",
            "\n/** Refuses a row before it writes anything",
            0xa4c4_4131_4ca9_0eeb,
        ),
        (
            IMPORT_RUNTIME,
            "  function commitInputRow(",
            "\n  async function loadCommitInput(",
            0x1828_ecdd_cd11_bab6,
        ),
        (
            IMPORT_RUNTIME,
            "    enqueueCommitBatchJob: async (params, context) => {",
            "\n    },\n",
            0xa3bd_bc98_110a_a414,
        ),
        (
            IMPORT_RUNTIME,
            "function replaceRowsByStock(",
            "\n}\n",
            0x0bd0_a2e6_513e_d6dd,
        ),
        (
            IMPORT_RUNTIME,
            "function importBatchJobProgress(",
            "\n}\n",
            0xda96_1f3c_8801_122e,
        ),
        (
            RECOVERY,
            "    enqueueCommitBatchJob: (params, context) =>",
            "\n  };\n",
            0x53e0_b50f_e7bf_c3ed,
        ),
        (
            INTENTS,
            "    case \"import-commit\": {",
            "\n    }\n",
            0x38ba_537c_eae2_53d9,
        ),
        (
            JOB_KINDS,
            "export const INVENTORY_IMPORT_COMMIT_JOB_KIND",
            ";\n",
            0xf767_bfec_351f_c122,
        ),
        (
            JOBS,
            "  async function appendEvent(",
            "\n  }\n",
            0x6e45_a2d5_91b1_c244,
        ),
        (
            JOBS,
            "    enqueue: async (input) => {",
            "\n    },\n",
            0x22fe_8d76_d8e2_9716,
        ),
        (
            JOBS,
            "function mapJobRow<",
            "\nfunction readJobSnapshot<",
            0x96aa_9963_47ff_7fdb,
        ),
        (
            UNITS,
            "    enqueue: async (input) => {",
            "\n    },\n",
            0x98e5_1529_830d_8456,
        ),
        (FIXES, "/** Opaque row version", "", 0x90af_2f46_6f77_a325),
        (INTENTS, "function options(", "\n}\n", 0x2570_ac72_8e90_e9f5),
        (
            INTENTS,
            "    case \"import-resolve-row\": {",
            "\n    }\n",
            0xfaa3_7adf_9bf0_7fbf,
        ),
        (LEDGER_ROUTES, "const uuid =", ";\n", 0x4e66_8b44_f98f_d500),
        (
            LEDGER_ROUTES,
            "  app.use(\"*\", async (c, next) => {",
            "\n  });\n",
            0x6744_b33a_b4a9_58d6,
        ),
        (
            LEDGER_ROUTES,
            "app.get(\"/\", async (c) => {",
            "\n  });\n",
            0x08cd_0cff_ab76_a140,
        ),
        (
            LEDGER_READS,
            "export const memberRevision =",
            ") r`;\n",
            0x5a5f_e873_9c65_5646,
        ),
        (
            LEDGER_READS,
            "export async function holdings(",
            "",
            0x8bee_cb2c_f959_45d8,
        ),
        (LEDGER, "type Card =", "", 0x8181_ee7b_ac1e_01e5),
        (
            LEDGER_ROUTES,
            "  app.post(\"/activate\", async (c) => {",
            "",
            0xfbe7_7dd9_4757_aab3,
        ),
        (
            LEDGER_READS,
            "export class LedgerConflict",
            "\n// The existing import maintenance pass",
            0x2248_9225_6b5c_6ccf,
        ),
        (
            LEDGER_READS,
            "// Called inside one transaction.",
            "\nexport async function holdings(",
            0xa78e_966d_dff0_91bc,
        ),
        (
            LEDGER,
            "export const ledgerHeader =",
            "\ntype Card =",
            0x14a7_acdd_64ae_f0ea,
        ),
        (
            CSV,
            "export function parseImportCsvWithHeaders(",
            "\nfunction nativeInventoryExportOptionColumns(",
            0x0f23_c2ae_e3e5_633a,
        ),
        (CSV, "function parseRecords(", "", 0x524f_9492_abcc_57d7),
        (
            LIVE_EXPORT,
            "export const tcgplayerLiveExportHeader",
            "",
            0xa4b8_ca6c_7ebe_cf23,
        ),
        (
            CUTOVER,
            "export type CutoverBaseline",
            "\n/**\n * Releases the outbound fence",
            0x04bc_376d_eeef_d089,
        ),
        (
            SELLER_SKUS,
            "export function normalizeInventoryImportSellerSku(",
            "\n}\n",
            0x773b_0062_c792_3172,
        ),
        (
            SELLER_SKUS,
            "function normalizeMapping(",
            "\n}\n",
            0x28fc_734d_ed63_e1b7,
        ),
        (
            SELLER_SKUS,
            "function accountSkuItemTargetKey(",
            "",
            0x09ef_2396_8800_a35b,
        ),
        (
            IMPORT_ROUTES,
            "app.post(\"/account-sku-mappings/resolve-inventory-items\", async (c) => {",
            "\n  });\n",
            0xa480_4874_4d4e_bbfc,
        ),
        (
            SKU_ROUTES,
            "app.get(\"/\", async (c) =>",
            "\n  /** The seller's one answer",
            0x510e_405f_aa75_b9f6,
        ),
        (
            SKU_RUNTIME,
            "function sellerOptions(",
            "\n}\n",
            0x7185_3c73_e01b_2093,
        ),
        (
            SKU_RUNTIME,
            "  async function reviewItem(",
            "\n  return {\n",
            0x80be_3ec5_25c9_1244,
        ),
        (
            SKU_RUNTIME,
            "async readReview(",
            "\n    },\n",
            0x8385_9c9a_b28e_81ad,
        ),
        (
            SKU_STORE,
            "const maxRefusedProducts",
            "\nconst columns =",
            0x3bef_1714_97a5_4c99,
        ),
        (
            SKU_STORE,
            "const columns =",
            "\nasync function lockChannelSkuFences(",
            0x08de_cdf2_3d4c_98de,
        ),
        (
            SKU_STORE,
            "function toAssertion(",
            "\n}\n",
            0x2cbb_00ff_9910_d687,
        ),
        (
            SKU_STORE,
            "export async function readChannelSkuFormAssertion(",
            "\n}\n",
            0x2ad9_9648_c972_7e17,
        ),
        (
            SKU_STORE,
            "export async function countChannelSkuLinks(",
            "\n/**",
            0x9c9f_671d_c108_a99d,
        ),
        (SKU_ROUTES, "function body(", "\n}\n", 0x1e94_2c82_093d_84f0),
        (
            SKU_ROUTES,
            "  /** The seller's one answer for all their TCGplayer",
            "",
            0xd0b9_625a_b906_6b87,
        ),
        (
            SKU_RUNTIME,
            "const formAssertions =",
            ";\n",
            0x8d9e_19c7_31ff_1073,
        ),
        (SKU_RUNTIME, "const LOOK_ID =", ";\n", 0x481f_a0c9_5403_165f),
        (
            SKU_RUNTIME,
            "function writeFor(",
            "\n}\n",
            0x8e86_ac17_9034_994b,
        ),
        (
            SKU_RUNTIME,
            "  async function productReference(",
            "\n  async function reviewItem(",
            0x5d04_b301_7f36_af49,
        ),
        (
            SKU_RUNTIME,
            "    async answer(",
            "\n    /** Summary first",
            0xbc6b_ba1b_6c63_b86b,
        ),
        (
            SKU_RUNTIME,
            "    async setFormAssertion(",
            "\n    },\n",
            0xb4ab_fdc0_d7a6_026f,
        ),
        (
            SKU_STORE,
            "async function lockChannelSkuFences(",
            "\n}\n",
            0xb2b4_ac35_1257_cff3,
        ),
        (
            SKU_STORE,
            "export async function readChannelSkuLink(",
            "\n}\n",
            0xff09_d8bb_bdf9_f0f9,
        ),
        (
            SKU_STORE,
            "export async function writeChannelSkuResolution(",
            "\n}\n",
            0x36e9_5dd8_beab_ec13,
        ),
        (
            SKU_STORE,
            "function sameAssertion(",
            "\n}\n",
            0x67cb_24a3_7970_5259,
        ),
        (
            SKU_STORE,
            "async function lockChannelSkuFormAssertion(",
            "\nexport async function reopenChannelSkuLinksForCatalogItem(",
            0x0156_d6ff_bdad_82a1,
        ),
        (
            SKU_STORE,
            "export async function setChannelSkuLinkIgnored(",
            "\n}\n",
            0x858d_a1e5_7e18_69a4,
        ),
        (
            SKU_STORE,
            "const reviewLookColumns",
            "\nexport type ChannelSkuLinkCounts",
            0x77d8_6898_9064_9992,
        ),
        (
            SKU_LOOK,
            "export type ChannelSkuReviewLook =",
            "",
            0xfb63_eaa4_1873_5722,
        ),
        (
            SKU_RESOLUTION,
            "export function isRawDefault(",
            "\n}\n",
            0xd1a1_7837_40c2_39d6,
        ),
        (
            SKU_RESOLUTION,
            "const dimensionNames",
            "",
            0xc199_5012_f8f1_b168,
        ),
        (
            SKU_KEYS,
            "export function cardWordsSql(",
            "",
            0x3850_d214_59be_acfd,
        ),
        (
            TURNAROUND_ROUTES,
            "app.get(\"/\", async (c) => {",
            "\n  });\n",
            0xcbea_3e2d_bd5d_6609,
        ),
        (
            TURNAROUND_QUERIES,
            "function iso(value: Instant): string;",
            "",
            0x36cf_a5e9_f87f_d4a4,
        ),
        (COMPOSE, "function attributable(", "", 0x68ca_968d_f829_7a48),
        (PUBLICATION, "function before(", "", 0xe025_e6a8_229e_8431),
        (ATTRIBUTION, "const DAY_MS", "", 0xe557_d1e2_09f1_218c),
        (BOUNDARY, "  location: [", "\n", 0x19e1_c19c_5161_3f5c),
        (
            BOUNDARY,
            "function validateInventoryMutationBody(",
            "\n}\n",
            0x1f95_e520_c356_b42c,
        ),
        (
            BOUNDARY,
            "export function inventoryMutationBoundary(",
            "\n}\n",
            0xcb6c_94ba_4047_e5ae,
        ),
        (
            COMMON,
            "export function normalizeLabel(",
            "\n}\n",
            0xf359_e4e9_3b62_bf4e,
        ),
        (
            COMMON,
            "export function normalizeOptionalText(",
            "\n}\n",
            0xb69c_c5e2_00bc_4135,
        ),
        (
            COMMON,
            "const RETURN_RESTOCKED",
            "/** The request object",
            0xb119_ccdb_54e9_3e54,
        ),
        (
            COMMON,
            "export const MAX_STOCK_QUANTITY",
            "/** A change that asks",
            0x2bf0_05bf_6754_3eac,
        ),
        (
            COMMON,
            "export function ensureRecordableStock(",
            "\n}\n",
            0x4ca3_05e2_6c47_c729,
        ),
        (
            COMMON,
            "export function closedRequest(",
            "\n}\n",
            0xf77a_9e5e_62de_6e6c,
        ),
        (
            ATTEMPTS,
            "export function withInventoryMutationChildAttempt(",
            "\n}\n",
            0xf1ae_e1c6_366a_b6c2,
        ),
        (
            ATTEMPTS,
            "  async function execute<T>(",
            "\n  }\n",
            0xca10_18b9_8d2f_9cf2,
        ),
        (
            ATTEMPTS,
            "  async function child<T>(",
            "\n  }\n",
            0x6973_bebd_f64d_695b,
        ),
        (INTENTS, "function text(", "\n}\n", 0xf3f2_d070_d555_250c),
        (
            INTENTS,
            "function optionalText(",
            "\n}\n",
            0x585e_b710_2031_1c38,
        ),
        (INTENTS, "function address(", "\n}\n", 0xbf86_bac5_e2d8_3e0d),
        (
            INTENTS,
            "    case \"location-create\":",
            "\n    }\n",
            0x82c8_e166_a05b_f428,
        ),
        (
            RECOVERY,
            "export function recoverStorageLocations(",
            "\n}\n",
            0xc138_b150_1b7f_3ad0,
        ),
        (
            LOCATION_ROUTES,
            "function parseShipFromAddress(",
            "\n}\n",
            0x52cb_0cae_54d5_d4e5,
        ),
        (
            LOCATION_ROUTES,
            "app.post(\"/\", async (c) => {",
            "\n  });\n",
            0x7c3e_2bcf_9888_c585,
        ),
        (
            LOCATION_ROUTES,
            "app.patch(\"/:id\", async (c) => {",
            "\n  });\n",
            0x5b6b_8458_ea89_d7a0,
        ),
        (
            LOCATION_RUNTIME,
            "    createStorageLocation: async (",
            "\n    listStorageLocations:",
            0x4694_8b1d_7dff_a4a0,
        ),
        (
            LOCATION_DOMAIN,
            "export const decideStorageLocation:",
            "",
            0x2156_519f_07a8_0bc3,
        ),
        (
            LOCATION_ROWS,
            "export function buildStorageLocationProjectionHandlers(",
            "\n}\n",
            0x2a28_7d67_bbe4_454a,
        ),
        (
            LOCATIONS,
            "export async function getStorageLocation(",
            "\n}\n",
            0x01b2_1a92_f916_9f38,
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
            "function sellerSuppliedAcquisitionOccurrence(",
            "\n}\n",
            0xd4bc_99bb_d874_be52,
        ),
        (
            ROUTES,
            "app.post(\"/:id/adjustments\", async (c) => {",
            "\n  });\n",
            0x81f6_73bf_f27f_3362,
        ),
        (
            RUNTIME,
            "    adjustItem: async (params, context) => {",
            "\n    },\n",
            0x236f_1266_e7f5_4a56,
        ),
        (
            RECEIPTS,
            "export async function correctReceiptCost(",
            "\n}\n",
            0x8ba1_edf3_f7a1_3124,
        ),
        (
            COSTS,
            "export function parseReceiptCost(",
            "",
            0x36f3_904c_e2de_c678,
        ),
        (
            DATES,
            "export function acquisitionDateRefusal(",
            "",
            0xb3da_68e3_0ed3_d57b,
        ),
        (
            ITEMS,
            "    case \"AdjustInventoryItemQuantity\":",
            "    case \"RecordExternalChannelSaleAdjustment\":",
            0x094c_8d58_4f1d_fbdd,
        ),
        (
            ITEMS,
            "export const evolveInventoryItem:",
            "function requireCreatedInventoryItem(",
            0xa81a_394f_eb4d_e990,
        ),
        (
            ITEMS,
            "function normalizeAcquisitionOccurrence(",
            "function normalizeGradedCardDetails(",
            0xb5e2_d9be_158e_1fb7,
        ),
        (
            COLLISIONS,
            "    reduceItem: async (params, context) => {",
            "\n    },\n",
            0x4535_550b_671d_aa2c,
        ),
        (
            COLLISIONS,
            "async function loadActiveHolds(",
            "\n}\n",
            0x316b_417b_9bc5_ac1d,
        ),
        (
            COLLISION,
            "export function planInventoryHoldCollision(",
            "\nexport type InventoryHoldCollisionState",
            0xd2ca_26ba_d8e3_b015,
        ),
        (
            COLLISION,
            "export const decideInventoryHoldCollision:",
            "",
            0xaa01_0b3e_cbff_9a69,
        ),
        (
            HOLDS,
            "    case \"ReleaseInventoryHold\":",
            "\n      ];\n",
            0x139b_cc20_674c_16e1,
        ),
        (
            RESERVATIONS,
            "    case \"ReleaseInventoryReservation\":",
            "\n      ];\n",
            0x372c_67ee_d0f0_5f8d,
        ),
        (
            RESERVATIONS,
            "export const evolveInventoryReservation:",
            "",
            0xd9ff_4bb4_2fc3_88d8,
        ),
        (HISTORY, "const pageSize = 250;", "", 0x0984_ff4f_c001_9ac7),
        (
            SNAPSHOT,
            "export async function loadAuthoritativeInventoryStockSnapshot(",
            "\n}\n",
            0x06fc_a822_32ed_d0e9,
        ),
        (
            FENCE,
            "export const STOCK_OWNER_LOCK_SQL",
            "  async function recordInboundSale(",
            0x45ba_2136_9337_e25b,
        ),
        (
            FENCE,
            "  async function releaseOriginalReservations(",
            "\n  }\n",
            0xdb2d_1596_9f77_56eb,
        ),
        (CLAIMS, "const ITEM_STREAM = ", "", 0x69cc_3631_356d_e765),
        (
            CORRECTION_ROUTES,
            "const maximumText = 200;",
            "",
            0xc097_f922_b951_f61b,
        ),
        (
            CORRECTIONS,
            "const maximumAppends = 3;",
            "",
            0x0528_af2f_e532_f645,
        ),
        (
            CORRECTED,
            "/** How the one card left came in.",
            "",
            0x145f_8907_2a82_9e51,
        ),
        (
            CORRECTED_ITEMS,
            "export const maximumCorrectedItems",
            "",
            0xdafb_8a9d_303e_7e02,
        ),
        (
            SLAB_CHOICES,
            "const named = (schema",
            "",
            0x5871_5fdd_9c18_7595,
        ),
        (
            SLABS,
            "export const certificationKeySql",
            "export async function findCertifiedSlabs(",
            0xce64_4c90_8ad0_b4e6,
        ),
        (
            SLABS,
            "export async function groupByCertificate<",
            "",
            0xb233_4518_c9a0_4e1d,
        ),
        (BOUNDARY, "  adjust: [", "\n  ],\n", 0xac65_def6_bdcc_fae6),
        (
            INTENTS,
            "function integer(",
            "\nfunction options(",
            0x4919_48ab_ec3f_da85,
        ),
        (
            INTENTS,
            "    case \"item-adjust\":",
            "\n    }\n",
            0x8461_726b_a846_a04d,
        ),
        (
            INTENTS,
            "    case \"hold-release\":",
            "\n    }\n",
            0xebb0_54fd_a327_5257,
        ),
        (
            RECOVERY,
            "export function recoverInventoryReductions(",
            "\n}\n",
            0x5737_5cec_3b98_6356,
        ),
        (
            RECOVERY,
            "    adjustItem: (params, context) =>",
            "\n      ),\n",
            0xff65_9c97_9ffb_f2f1,
        ),
        (
            IDEMPOTENCY,
            "export function normalizeInventoryAdjustmentNote(",
            "\n}\n",
            0xa2b3_4aab_5746_4eba,
        ),
        (
            ROUTES,
            "app.post(\"/:id/offline-sales\", async (c) => {",
            "\n  });\n",
            0x2410_c940_a7e8_fd70,
        ),
        (
            ROUTES,
            "const offlineSaleRequestFields = new Set([",
            "\n}\n",
            0xcd35_193b_8c9e_9dc4,
        ),
        (
            ROUTES,
            "function unconfirmedOfflineSaleMessage(",
            "\n}\n",
            0x42d6_cecb_d58f_9115,
        ),
        (
            KEYS,
            "export const COMMAND_KEY_MAX_LENGTH",
            "",
            0x5f95_0a37_38a3_e36e,
        ),
        (
            OUTCOMES,
            "export const OFFLINE_SALE_RECORDING_LIMIT_MS",
            "",
            0x5601_6353_fb79_93c9,
        ),
        (
            COLLISIONS,
            "function normalizeOfflineSaleReduction(",
            "\n}\n",
            0x26ca_4241_4c5a_6f1f,
        ),
        (
            COLLISIONS,
            "function completedOfflineSaleResult(",
            "\n}\n",
            0xd364_fb33_9896_455a,
        ),
        (
            COLLISIONS,
            "function parseInventoryHoldCollisionPlan(",
            "\n}\n",
            0x2e62_2faf_da31_ff5c,
        ),
        (
            IDEMPOTENCY,
            "export function inventoryAdjustmentCommandFingerprint(",
            "\n}\n",
            0x7f24_a35b_e43a_e780,
        ),
        (
            IDEMPOTENCY,
            "export async function claimInventoryAdjustmentIdempotency<",
            "\n}\n",
            0x0d58_17bd_579d_90ed,
        ),
        (
            IDEMPOTENCY,
            "export async function completeInventoryAdjustmentIdempotency<",
            "\n}\n",
            0x9239_8d5e_bc73_004c,
        ),
        (
            ITEMS,
            "    case \"RecordOfflineSale\": {",
            "    case \"ClaimInventoryStockAuthority\":",
            0x9204_8a86_65a4_79f2,
        ),
        (
            ATTEMPTS,
            "  async function transaction<T>(",
            "\n  }\n",
            0xcf1b_f8ea_8c77_a66c,
        ),
        (
            MONEY,
            "export function isCanonicalMoneyAmount(",
            "\n}\n",
            0x5e7d_3f9e_91f7_3d92,
        ),
        (
            ROUTES,
            "app.post(\"/:id/holds\", async (c) => {",
            "\n  });\n",
            0x7051_ade4_3a72_01da,
        ),
        (
            HOLD_ROUTES,
            "app.post(\"/:id/release\", async (c) => {\n    const actor = c.get(\"actor\");\n    let result",
            "\n  });\n",
            0xb3d8_ae1a_3676_cbef,
        ),
        (
            TYPED_IDS,
            "constructor(fieldName: string, prefix: string) {",
            "\nexport function parseOptionalTypedIdBoundary<",
            0xefdc_18fd_a31b_d068,
        ),
        (
            HOLD_RUNTIME,
            "  const planCreateHold = async (",
            "  const planConvertCheckoutHold:",
            0x8c3f_f5a3_643f_d9fb,
        ),
        (
            HOLD_RUNTIME,
            "  const getHoldState: InventoryHoldServices[",
            "\n  };\n",
            0xc271_af9e_5923_eef2,
        ),
        (
            HOLD_RUNTIME,
            "    createHold: async (params, context) => {",
            "    expireDueCheckoutHolds: async (",
            0xa19d_89e6_ae3c_8c26,
        ),
        (
            HOLDS,
            "    case \"PlaceInventoryHold\":\n      assert(",
            "\n      ];\n",
            0x78f1_0cfd_8f3b_237e,
        ),
        (
            HOLDS,
            "export const evolveInventoryHold:",
            "function requireCreatedInventoryHold(",
            0x9ea5_0437_1355_78b3,
        ),
        (
            ITEMS,
            "    case \"ClaimInventoryStockAuthority\":",
            "\n      ];\n",
            0x6f11_e241_100b_6766,
        ),
        (BOUNDARY, "  hold: [", "],\n", 0x5c6d_22b4_8d97_cafb),
        (
            INTENTS,
            "    case \"hold-create\": {",
            "\n    }\n",
            0x053f_f2f6_e6d1_215c,
        ),
        (
            RECOVERY,
            "export function recoverInventoryHolds(",
            "\n}\n",
            0x1b84_c9bf_452a_08aa,
        ),
        (
            ALLOCATION_ROUTES,
            "app.put(\"/:itemId/channel-stock-allocation\"",
            "\n  });\n",
            0xf706_af79_5373_e34c,
        ),
        (
            ALLOCATION_RUNTIME,
            "  async function set(",
            "\n  return {\n",
            0x6f55_2926_e1ee_07f8,
        ),
        (
            ALLOCATION_RUNTIME,
            "async function rehydrate(",
            "",
            0xcf94_71c3_eb07_c857,
        ),
        (
            ALLOCATION,
            "export const CHANNEL_STOCK_ALLOCATION_EVENT_TYPE",
            "",
            0xbc30_eaf9_e717_2ce9,
        ),
        (
            RESTOCK_ROUTES,
            "app.post(\"/:id/decision\", async (c) => {",
            "\n  });\n",
            0xf005_878a_6659_5835,
        ),
        (
            RESTOCK_RUNTIME,
            "    recordDecision: async (params, context) => {",
            "\n    },\n",
            0x1271_60ed_f66a_d84f,
        ),
        (
            RESTOCK_HISTORY,
            "function requireHistory(",
            "",
            0x1a24_439f_d423_943d,
        ),
        (
            RESTOCK_DOMAIN,
            "    case \"RecordRestockDecision\":\n      assert(",
            "\n      ];\n",
            0x1160_a93e_462d_24d1,
        ),
        (BOUNDARY, "  restock: [", "\n", 0x502b_0835_ad88_2bb7),
        (
            INTENTS,
            "    case \"restock-record\": {",
            "\n    }\n",
            0x2db9_c479_d68f_7673,
        ),
        (
            RECOVERY,
            "export function recoverRestockDecisions(",
            "\n}\n",
            0xd666_3aa6_7064_2f65,
        ),
        (
            RECOVERED_ROUTES,
            "function text(value: unknown): string {",
            "\nexport function ",
            0x7e58_39d2_1510_f30c,
        ),
        (
            RECOVERED_ROUTES,
            "app.post(\"/:id/actions\", async (c) => {",
            "\n  });\n",
            0x72b5_c4f2_2a39_469f,
        ),
        (
            RECOVERED_RUNTIME,
            "    execute: async (recoveredItemId, command, context) => {",
            "\n    },\n",
            0xd1b9_0c72_64d4_5c7c,
        ),
        (
            RECOVERED_DOMAIN,
            "function required(value: string, message: string): string {",
            "",
            0x8182_871e_72d4_9b3a,
        ),
        (
            MONEY,
            "function parseMoneyCents(",
            "\n}\n",
            0xddbe_4904_70d7_d78f,
        ),
        (
            ROUTES,
            "app.post(\"/\", async (c) => {",
            "\n  });\n",
            0x486e_2def_c9f5_6624,
        ),
        (
            ROUTES,
            "app.post(\"/listing-stock/ensure\", async (c) => {",
            "\n  });\n",
            0x2a61_06d6_4339_cbbd,
        ),
        (
            ROUTES,
            "function parseSelectedOptions(",
            "\n}\n",
            0x6881_a4aa_aa3f_7513,
        ),
        (
            ROUTES,
            "function parseShipFromAddress(",
            "\n}\n",
            0xa304_5ef0_98fb_a750,
        ),
        (
            RUNTIME,
            "const LISTING_STOCK_LOCATION_NAME",
            "export type InventoryItemServices",
            0x739a_e5c2_e0ff_5fb6,
        ),
        (
            RUNTIME,
            "  async function findDefaultListingStockLocation(",
            "\n  const items:",
            0x4368_5a37_8221_9d16,
        ),
        (
            RUNTIME,
            "    createItem: async (params, context) => {",
            "\n    },\n",
            0x6fed_f317_54c7_68c2,
        ),
        (
            RUNTIME,
            "    ensureListingStock: async (params, context) => {",
            "\n    },\n",
            0x20f6_4dc5_0cb9_e04a,
        ),
        (
            GRADED,
            "const FORM_DIMENSION",
            "\nexport type InventoryGradedClassification",
            0x7ddb_719d_f758_f2d7,
        ),
        (
            GRADED,
            "export function classifyInventoryGradedSelection(",
            "\n}\n",
            0xf1dd_4988_314b_9707,
        ),
        (
            CARD_SHAPE,
            "export function parseGradedCardShape(",
            "",
            0x021c_daed_a376_fc8d,
        ),
        (
            CARD_SNAPSHOT,
            "const nullableTextSchema",
            "\n/**\n",
            0x9f70_31bc_b00e_2afb,
        ),
        (
            CARD_SNAPSHOT,
            "export const gradedCardSnapshotSchema",
            "",
            0xe997_e104_d4eb_53f2,
        ),
        (
            CARD_QUERIES,
            "export async function getInventoryCatalogItem(",
            "\n}\n",
            0xeafd_a25a_c9d3_4618,
        ),
        (
            QUERIES,
            "export async function getInventoryItemForListingStock(",
            "\n}\n",
            0x4056_cf55_76ef_e74c,
        ),
        (
            SLABS,
            "export async function findCertifiedSlabs(",
            "\n}\n",
            0x95f7_c0a5_9309_6aec,
        ),
        (
            LISTED_SLABS,
            "/** Whether the card can be graded, but",
            "\nexport function createListedSlabServices(",
            0x2683_acba_9a54_1a01,
        ),
        (
            LISTED_SLABS,
            "export function createListedSlabServices(",
            "",
            0x76f5_360f_8e22_9eb1,
        ),
        (
            DRAFT_DELIVERY,
            "export async function enqueueInventoryDraftListingMessage(",
            "\n}\n",
            0x026a_a365_3363_a4a2,
        ),
        (
            ITEMS,
            "    case \"CreateInventoryItem\":",
            "    case \"AdjustInventoryItemQuantity\":",
            0xdf92_0beb_ef14_9872,
        ),
        (
            ITEMS,
            "function normalizeAcquisitionCost(",
            "\n}\n",
            0x18a4_4aa5_9f47_92bf,
        ),
        (
            ITEMS,
            "function normalizeGradedCardDetails(",
            "",
            0x691c_995d_a821_a859,
        ),
        (BOUNDARY, "  create: [", "\n  ],\n", 0x9bec_b4f9_0ea4_13a1),
        (BOUNDARY, "  ensure: [", "\n  ],\n", 0xad00_7609_6646_f6e2),
        (
            BOUNDARY,
            "function validateInventoryMutationBody(",
            "\n}\n",
            0x1f95_e520_c356_b42c,
        ),
        (
            INTENTS,
            "function options(",
            "\nfunction address(",
            0x8cf6_0489_2dea_6283,
        ),
        (
            INTENTS,
            "    case \"item-create\": {",
            "\n    }\n",
            0xd4a9_dd40_b6b3_6cf1,
        ),
        (
            INTENTS,
            "    case \"listing-stock-ensure\": {",
            "\n    }\n",
            0x13eb_19bf_06f0_d927,
        ),
        (
            RECOVERY,
            "    createItem: (params, context) =>",
            "\n      ),\n",
            0xf9d2_1041_4419_9499,
        ),
        (
            RECOVERY,
            "    ensureListingStock: (params, context) =>",
            "\n      ),\n",
            0x0297_6d5d_7b35_40d5,
        ),
        (
            INTAKE_ROUTES,
            "const optionalText =",
            "app.get(\"/cards\"",
            0x7114_07a1_8451_566c,
        ),
        (
            INTAKE_ROUTES,
            "app.post(\"/cost-preview\", async (c) => {",
            "\n  return app;",
            0xf489_9874_f33a_c834,
        ),
        (
            INTAKE,
            "function stockIntakeItemId(",
            "  return {\n",
            0x8a6e_85f6_9ac4_1557,
        ),
        (
            INTAKE,
            "    previewIntakeCost: async (params) => {",
            "",
            0xd200_f179_6b12_9e9a,
        ),
        (
            INTAKE_BODIES,
            "export const stockIntakeFields = [",
            "",
            0x2db1_36eb_f69f_ec97,
        ),
        (
            INTAKE_COSTS,
            "export function parseStockIntakeCost(",
            "",
            0x9319_0a41_7c48_80be,
        ),
        (
            INTAKE_QUERIES,
            "export async function readIntakeCatalogItems(",
            "\n}\n",
            0x2cea_4aca_2f5f_5999,
        ),
        (
            INTAKE_QUERIES,
            "export async function findStockItemsByProduct(",
            "",
            0xfe5e_08ac_ea9f_1c09,
        ),
        (
            COSTS,
            "export function marketRateCents(",
            "\n}\n",
            0x2fee_a92c_d638_07e4,
        ),
        (
            MONEY,
            "export function allocateMoneyByLargestRemainder(",
            "\n}\n",
            0x7023_d46f_1089_3539,
        ),
        (
            MARKET_PRICES,
            "export async function loadCurrentMarketAmounts(",
            "",
            0xe340_00dc_9dd1_3bf0,
        ),
        (
            BOUNDARY,
            "  if (allowed === fields.intake)",
            "\n",
            0x1284_475f_fefd_af32,
        ),
        (
            INTENTS,
            "    case \"stock-intake\": {",
            "\n    }\n",
            0xb849_0a99_34bb_1d09,
        ),
        (
            RECOVERY,
            "    intakeStock: (params, context) =>",
            "\n      ),\n",
            0x118b_1d97_94b1_1544,
        ),
        (
            HOLD_ROUTES,
            "const CHECKOUT_RESERVATION_TTL_MS =",
            "type InventoryHoldReadModel",
            0x82e9_00f7_3f35_8e27,
        ),
        (
            HOLD_ROUTES,
            "function checkoutReservationHoldId(",
            "export function inventoryHoldRoutes(",
            0x1b7b_0e67_d017_ef7f,
        ),
        (
            HOLD_ROUTES,
            "export function inventoryCheckoutReservationRoutes(",
            "",
            0x8a48_5ece_ebfd_12c2,
        ),
        (
            HOLD_QUERIES,
            "export async function getInventoryHold(",
            "",
            0xb767_3a2e_a590_555e,
        ),
        (
            HOLD_RUNTIME,
            "  const lapsedCheckoutHoldOwner =",
            "  const planCreateHold = async (",
            0xd7cb_31aa_49f6_aa3e,
        ),
        (
            HOLD_RUNTIME,
            "    expireDueCheckoutHolds: async (",
            "    sweepDueCheckoutHolds: async (",
            0x0260_3413_4906_e020,
        ),
        (
            HOLD_RUNTIME,
            "    extendCheckoutHold: async (",
            "    getHold: (holdId, accountId) =>",
            0xd582_c560_eda4_abde,
        ),
        (
            HOLDS,
            "    case \"ReleaseInventoryHold\":\n      requireCreatedInventoryHold(",
            "\n      ];\n",
            0x139b_cc20_674c_16e1,
        ),
        (
            HOLDS,
            "    case \"ExpireInventoryHold\":\n      requireCreatedInventoryHold(",
            "    default:",
            0x5881_ff95_2865_a0d1,
        ),
        (
            ATTEMPTS,
            "export function withInventoryMutationTargetAccount(",
            "\n}\n",
            0x165e_83c2_b514_023a,
        ),
        (
            ATTEMPTS,
            "  async function child<T>(",
            "\n  }\n",
            0x6973_bebd_f64d_695b,
        ),
        (
            BOUNDARY,
            "  checkout: [",
            "\n  restock:",
            0x61fa_0c43_74c7_8ba3,
        ),
        (
            INTENTS,
            "    case \"hold-release\": {",
            "\n    }\n",
            0xebb0_54fd_a327_5257,
        ),
        (
            BUYERS,
            "export function createCheckoutInventoryReservationAuthority(",
            "\n}\n",
            0x3049_6247_5e0b_561f,
        ),
        (
            SESSIONS,
            "export const evolveCheckoutSession:",
            "",
            0x061a_e2c4_fb06_a5fd,
        ),
        (
            PREVIEWS,
            "export function checkoutHoldLines(",
            "\n}\n",
            0x5def_06e5_d714_906c,
        ),
        // What it makes of an answer that is no answer.
        (
            CLIENT,
            "async function recoverCheckoutInventoryWrite<",
            "\n}\n",
            0x44f4_b00f_79ea_baa6,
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

#[test]
fn a_kind_is_named_in_the_same_words() {
    let families = listed(INTENTS, "export const inventoryMutationFamilies = [", "]");
    assert_eq!(families, attempts::FAMILIES);
    let mut reasons = BTreeSet::new();
    for (source, from) in [
        (SKU_RESOLUTION, "export type ChannelSkuQuestion"),
        (SKU_RESOLUTION, "export type ChannelSkuExclusion"),
        (SKU_COPY, "export type ChannelSkuHeldReason"),
    ] {
        reasons.extend(listed(source, from, ";"));
    }
    let here = channel_skus::REASONS.map(str::to_owned);
    assert_eq!(reasons, BTreeSet::from(here));
    let held = listed(HELD, "INVENTORY_IMPORT_ROW_HELD_REASONS = [", "]");
    assert_eq!(held, [imports::HELD]);
    let codes = listed(FIXES, "importRowResolveConflictCodes = [", "]");
    assert_eq!(codes, import_rows::CONFLICTS.map(|(code, _)| code));
    for (code, message) in import_rows::CONFLICTS {
        let line = format!("\n  {code}: \"{message}\",\n");
        assert_eq!(FIXES.replace('\r', "").matches(&line).count(), 1, "{code}");
    }
    let open = listed(IMPORT_RUNTIME, "]> = new Set([", "]");
    assert_eq!(open, import_rows::OPEN);
    let reasons = "inventoryCallerSelectableAdjustmentReasons = [";
    assert_eq!(listed(PAYLOADS, reasons, "]"), adjustments::REASONS);
    let channels = listed(PAYLOADS, "inventoryOfflineSaleChannels = [", "]");
    assert_eq!(channels, offline_sales::CHANNELS);
    let modes = listed(PAYLOADS, "inventoryChannelAllocationModes = [", "]");
    assert_eq!(modes, allocations::MODES);
    let forms = listed(SKU_RUNTIME, "const formAssertions = new Set<string>([", "]");
    assert_eq!(forms, channel_sku_changes::ASSERTIONS);
    let deciders = listed(COLLISION, "inventoryHonorOfflineRoles = [", "]");
    assert_eq!(deciders, reductions::DECIDERS);
    for (source, line) in [
        (
            SKU_RESOLUTION,
            format!(
                "export const channelSkuPrintingConfirmationDimensionId = \"{}\";",
                channel_skus::PRINTING
            ),
        ),
        (
            INTAKE,
            "export const MAX_STOCK_INTAKE_LINES = 100;".to_owned(),
        ),
        (
            SKU_COPY,
            "export const channelSkuTriesBeforeHeld = 8;".to_owned(),
        ),
        (
            SKU_STORE,
            format!(
                "const unreadSql = `{}`;",
                channel_skus::UNREAD.replace('8', "${channelSkuTriesBeforeHeld}")
            ),
        ),
    ] {
        assert_eq!(source.matches(&line).count(), 1, "{line}");
    }
}

/// The files that wait for their seller are asked for in the same words.
#[test]
fn the_files_that_wait_are_the_typescript_ones() {
    let flat = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
    let text = |source, from, to| {
        let found = part(source, from, to);
        found.split_once('`').unwrap().1.to_owned()
    };
    let unready = text(
        WAITING_IMPORTS,
        "export const importResolutionRowPredicateSql = `",
        "`;",
    );
    let shadow = text(SHADOWS, "export const isConnectorShadowSql", "`;");
    let shadow = shadow.replace("${batchColumn}", "batch.batch_id");
    assert!(
        SHADOWS.contains("(batchColumn: string) => `NOT ${isConnectorShadowSql(batchColumn)}`;")
    );
    let asked = text(WAITING_IMPORTS, "        `SELECT\n", "`,\n");
    let asked = asked.replace("${importResolutionRowPredicateSql}", &unready);
    let asked = asked.replace(
        "${notConnectorShadowSql(\"batch.batch_id\")}",
        &format!("NOT {shadow}"),
    );
    assert_eq!(flat(&asked), flat(for_attention::UNRESOLVED));
}

/// So are the listings and the stock that a card's printing is held to.
#[test]
fn a_printing_is_held_to_what_the_typescript_asks_for() {
    let flat = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
    let refusal = part(SKU_STORE, "async function printingRefusal(", "\n}\n");
    assert!(refusal.contains("const confirmed = settledPrintingSql(\"link\", \"$4\", \"$5\");"));
    let confirmed = part(SKU_STORE, "const settledPrintingSql =", "`;\n");
    let (_, confirmed) = confirmed.split_once('`').unwrap();
    let confirmed = confirmed
        .replace("${link}", "link")
        .replace("${selection}", "$4")
        .replace("${dimension}", "$5");
    let key = channel_skus::card_key("item.title", "item.card_number");
    let statements = refusal.split('`').skip(1).step_by(2).map(|asked| {
        let asked = asked
            .replace("${confirmed}", &confirmed)
            .replace("$4::jsonb", "$4::text::jsonb")
            .replace("${cardKeySql(\"item.title\", \"item.card_number\")}", &key)
            .replace(
                "${candidatesSql(\"link\")}",
                &channel_skus::candidates("link"),
            );
        flat(&asked)
    });
    let here = [links::PLACED, &**printings::OPEN, printings::STOCKED];
    assert_eq!(statements.collect::<Vec<_>>(), here.map(flat));
    let lock = links::printing_lock(
        "${input.accountId}",
        "${input.catalogEvidence.catalogItemId}",
    );
    assert_eq!(SKU_STORE.matches(&format!("`{lock}`")).count(), 1);
    let most = format!("const MAX_PAGE = {};", printings::MOST);
    assert_eq!(SKU_RUNTIME.matches(&most).count(), 1);
}

/// What a returned card is, may be and becomes, and every word an operator is told about it.
#[test]
fn a_returned_card_is_spoken_of_in_the_same_words() {
    for (list, here) in [
        (
            "recoveredItemDispositions",
            &recovered_changes::DISPOSITIONS[..],
        ),
        ("recoveredValueTypes", &recovered_changes::VALUES),
        ("recoveredItemLegalOwners", &recovered_changes::OWNERS),
        (
            "recoveredItemAuthorityKinds",
            &recovered_changes::AUTHORITIES,
        ),
        (
            "recoveredItemAuthenticityOutcomes",
            &recovered_changes::OUTCOMES,
        ),
    ] {
        let list = format!("export const {list} = [");
        assert_eq!(listed(RECOVERED_DOMAIN, &list, "]"), here, "{list}");
    }
    let evolved = part(RECOVERED_DOMAIN, "export const evolveRecoveredItem:", "");
    let kinds = evolved.split("    case \"").skip(1);
    let kinds: Vec<_> = kinds.map(|rest| rest.split('"').next().unwrap()).collect();
    assert_eq!(kinds, recovered_changes::KINDS);

    /// Every whole sentence between quotes.
    fn told(code: &str) -> BTreeSet<&str> {
        let texts = code.split('"').skip(1).step_by(2);
        texts
            .filter(|text| text.ends_with('.') && text.contains(' '))
            .collect()
    }
    let (here, _) = include_str!("recovered_changes.rs")
        .split_once("#[cfg(test)]\nmod tests")
        .unwrap();
    let mut here = told(here);
    // One is the route's own.
    assert!(here.remove(recovered_changes::NO_ACTION));
    let created = part(
        RECOVERED_DOMAIN,
        "    case \"CreateRecoveredItem\": {",
        "    case \"Identify",
    );
    let domain = RECOVERED_DOMAIN.replace('\r', "").replace(&created, "");
    let mut domain = told(&domain);
    // Nothing unknown is left in what is allowed by then.
    assert!(domain.remove("Disposition authority contains an unsupported action."));
    assert_eq!(here, domain);
}

const BASE: &str = "/api/inventory";

/// The function that registers the routes of each part, and the file that has it.
const PARTS: [(&str, &str); 15] = [
    ("inventoryCatalogItemRoutes", CARD_ROUTES),
    ("inventoryMutationReadRoutes", ATTEMPT_ROUTES),
    ("inventoryStorageLocationRoutes", LOCATION_ROUTES),
    ("inventoryImportBatchRoutes", IMPORT_ROUTES),
    ("ledgerRoutes", LEDGER_ROUTES),
    ("inventoryItemRoutes", ROUTES),
    ("inventorySlabCorrectionRoutes", CORRECTION_ROUTES),
    ("inventoryStockIntakeRoutes", INTAKE_ROUTES),
    ("inventoryChannelStockAllocationRoutes", ALLOCATION_ROUTES),
    ("inventoryChannelSkuLinkRoutes", SKU_ROUTES),
    ("inventoryRestockDecisionRoutes", RESTOCK_ROUTES),
    ("inventoryRecoveredItemRoutes", RECOVERED_ROUTES),
    ("inventoryHoldRoutes", HOLD_ROUTES),
    ("inventoryTurnaroundRoutes", TURNAROUND_ROUTES),
    ("inventoryCheckoutReservationRoutes", HOLD_ROUTES),
];

/// The paths a function registers for a method, with its parameters as a rule writes them.
fn registered(method: &str, under: &str, code: &str) -> Vec<String> {
    let call = format!("app.{method}(");
    let registered = code.split(&call).skip(1);
    registered
        .map(|rest| {
            let path = rest.split('"').nth(1).unwrap();
            let segments = path
                .split('/')
                .map(|segment| match segment.strip_prefix(':') {
                    Some(name) => format!("{{{name}}}"),
                    None => segment.to_owned(),
                });
            let path = segments.collect::<Vec<_>>().join("/");
            format!("{BASE}{under}{}", path.trim_end_matches('/'))
        })
        .collect()
}

/// The routes the TypeScript answers for some methods.
fn offered(methods: &[&str]) -> Vec<String> {
    let mounts = part(API, "export function buildInventoryApi(", "\n}\n");
    let mounts: String = mounts.split_whitespace().collect();
    let mut offered = Vec::new();
    let mut mounted = Vec::new();
    for route in mounts.split("app.route(\"").skip(1) {
        let (under, rest) = route.split_once("\",").unwrap();
        let (function, _) = rest.split_once('(').unwrap();
        let mut parts = PARTS.iter();
        let (_, source) = parts
            .find(|(name, _)| *name == function)
            .unwrap_or_else(|| panic!("{function} is not known here"));
        let code = part(source, &format!("export function {function}("), "\n}\n");
        for method in methods {
            let paths = registered(method, under, &code).into_iter();
            offered.extend(paths.map(|path| format!("{} {path}", method.to_uppercase())));
        }
        mounted.push(function);
    }
    assert_eq!(mounted, PARTS.map(|(name, _)| name));
    offered.sort_unstable();
    offered
}

/// The rules for reads, or those for changes.
fn here(is_read: bool) -> impl Iterator<Item = &'static Rule> {
    let rules = CONTEXT.mount.rules.iter();
    rules.filter(move |rule| (rule.method == Method::GET) == is_read)
}

/// A read the TypeScript gains must be moved here.
#[test]
fn every_read_is_here() {
    let paths = here(true).map(|rule| format!("GET {}", rule.path));
    let mut paths: Vec<String> = paths.collect();
    paths.sort_unstable();
    assert_eq!(paths, offered(&["get"]));
}

/// The same of what changes something, which needs the permission the TypeScript asks for whatever
/// is no read.
#[test]
fn every_change_is_here() {
    let named = here(false).map(|rule| {
        let needed = if rule.path.contains("/recovered-items/") {
            Access::Permission("recovered-inventory.manage")
        } else if rule.path.contains("/checkout-reservations") {
            // A buyer's, signed in or a guest.
            Access::AnyOf(&["orders.manage", "guest-checkout.manage"])
        } else {
            Access::Permission("inventory.manage")
        };
        assert_eq!(rule.access, needed);
        format!("{} {}", rule.method, rule.path)
    });
    let mut named: Vec<String> = named.collect();
    named.sort_unstable();
    assert_eq!(named, offered(&["post", "put", "patch", "delete"]));
}

#[test]
fn a_batch_has_as_many_lines_and_as_long_as_there() {
    let digits = |name: &str| {
        let line = part(BATCHES, &format!("export const {name} = "), ";");
        line.chars()
            .filter(char::is_ascii_digit)
            .collect::<String>()
    };
    let lines = digits("CHECKOUT_RESERVATIONS_PER_REQUEST");
    assert_eq!(lines, checkouts::MOST_LINES.to_string());
    let long = digits("CHECKOUT_RESERVATION_BATCH_BUDGET_MS");
    assert_eq!(long, checkouts::LONGEST.as_millis().to_string());
    for outcome in ["held", "refused", "unconfirmed", "not-tried"] {
        let told = format!("| {{ outcome: \"{outcome}\"");
        assert_eq!(BATCHES.matches(&told).count(), 1, "{outcome}");
    }
}

/// Whether a path is one a pattern stands for, whose parameters begin with a brace or a colon.
fn takes(pattern: &str, path: &str) -> bool {
    let (wanted, given) = (pattern.split('/'), path.split('/'));
    wanted.clone().count() == given.clone().count()
        && wanted
            .zip(given)
            .all(|(wanted, given)| wanted.starts_with(['{', ':']) || wanted == given)
}

fn json(text: &str) -> Value {
    serde_json::from_str(text).unwrap()
}

fn list(value: &Value) -> &[Value] {
    value.as_array().unwrap()
}

/// Every reason not to correct a card is one the page has words for.
#[test]
fn a_card_is_not_corrected_for_a_reason_there_is() {
    let reasons = part(
        CORRECTED,
        "export const slabCorrectionRefusals",
        "] as const;",
    );
    let here = include_str!("slab_correction.rs").split('"');
    let here: Vec<_> = here.collect();
    let told = here.windows(2).filter(|two| {
        let says = ["refused(", "Refused(", "Some("];
        says.iter().any(|says| two[0].ends_with(says))
    });
    let told: BTreeSet<_> = told.map(|two| two[1]).collect();
    assert_eq!(told.len(), 8);
    for reason in told {
        assert!(reasons.contains(&format!("\"{reason}\",")), "{reason}");
    }
}

/// What a read can wait for is what the workers run for the context, its reactions included. None of
/// it is applied inside a request, which this host could not do. Their order is the one
/// `sortSubscriptionRunners` gives them, in which an answer names those that are behind.
#[test]
fn the_projections_are_those_the_workers_run() {
    let graph = json(WORKERS);
    let mut runners: Vec<&Value> = list(&graph["runners"]).iter().collect();
    runners.sort_by_key(|runner| {
        let name = |key: &str| runner[key].as_str().unwrap();
        let order = runner["order"].as_i64().unwrap();
        (order, name("sourceContextName"), name("projectionName"))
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

/// A read waits for the projections that `context.json` names for its path by a table, and for all
/// of them where it names none.
#[test]
fn a_read_waits_for_what_the_context_names() {
    let context = json(CONTEXT_JSON);
    let [mount] = list(&context["apiMounts"]) else {
        panic!("one mount");
    };
    assert_eq!(mount["mountPath"], BASE);
    let routes = list(&mount["readFreshnessRoutes"]);
    let owner = |table: &Value| {
        let mut groups = list(&context["projectionGroups"]).iter();
        let group = groups.find(|group| list(&group["ownedTables"]).contains(table));
        group.unwrap()["projectionName"].as_str().unwrap()
    };
    assert!(here(false).all(|rule| rule.waits == Waits::None));
    let mut named = 0;
    for rule in here(true) {
        let path = rule.path.strip_prefix(BASE).unwrap();
        let mut routes = routes.iter();
        let route = routes.find(|route| takes(route["routePath"].as_str().unwrap(), path));
        let Some(route) = route else {
            assert_eq!(rule.waits, Waits::All, "{path}");
            continue;
        };
        named += 1;
        let Waits::On(on) = rule.waits else {
            panic!("{path}");
        };
        let owners = list(&route["dependencies"]).iter().map(|one| {
            assert!(one["targetContextName"].is_null(), "{path}");
            owner(&one["readModelTable"])
        });
        assert_eq!(on, owners.collect::<Vec<_>>(), "{path}");
    }
    assert_eq!(named, routes.len());
}

/// What an agent is told of what there is not, and of a change that cannot be made so.
#[test]
fn an_agent_is_refused_in_the_same_words() {
    for (source, words) in [
        (ITEM_AGENTS, agents::NO_ITEM),
        (ITEM_AGENTS, agents::NO_AVAILABILITY),
        (ITEM_AGENTS, items::NOT_FOUND),
        (ITEM_AGENTS, attempts::UNAVAILABLE),
        (IMPORT_AGENTS, agents::NO_IMPORT),
        (IMPORT_AGENTS, imports::NOT_FOUND),
        (ITEM_AGENTS, agent_changes::NO_DRY_ITEM),
        (INTAKE_AGENTS, agent_changes::NO_DRY_STOCK),
        (IMPORT_AGENTS, agent_changes::NO_DRY_IMPORT),
        (IMPORT_AGENTS, agent_changes::NO_ROW),
        (IMPORT_AGENTS, agent_changes::NO_TEXT),
        (ITEM_AGENTS, agent_changes::NO_DELTA),
        (ITEM_AGENTS, agent_changes::NOT_BOUGHT),
        (ITEM_AGENTS, agent_changes::ONLY_LESS),
        (ITEM_AGENTS, agent_changes::NOT_THEIRS),
        (ITEM_AGENTS, agent_changes::UNCONFIRMED),
        (ITEM_AGENTS, agent_changes::NOT_OFFLINE),
    ] {
        let thrown = format!("throw new Error(\"{words}\");");
        assert!(source.contains(&thrown), "{words}");
    }
}

/// What an agent is told of a file, where a seller is told more at the route.
#[test]
fn an_agent_is_told_the_same_of_a_file() {
    for (source, words) in [
        (SNAPSHOTS, agent_changes::INVALID),
        (SNAPSHOTS, agent_changes::EMPTY),
        (SNAPSHOTS, agent_changes::LIVE),
        (ADAPTERS, agent_changes::NO_SOURCE),
        (EBAY_CONFLICTS, agent_changes::CONFLICTS),
        (IMPORT_CSV, agent_changes::ENCODING),
        (IMPORT_CSV, agent_changes::LARGE),
        (IMPORT_CSV, agent_changes::HEADERS),
        (IMPORT_CSV, agent_changes::COLUMNS),
        (IMPORT_CSV, agent_changes::WITHIN),
        (IMPORT_CSV, agent_changes::BEFORE),
        (IMPORT_CSV, agent_changes::OPEN),
    ] {
        assert!(source.contains(&format!("\"{words}\"")), "{words}");
    }
}

#[test]
fn a_caller_reads_the_same_words() {
    let words = WORDS.split_whitespace().collect::<Vec<_>>().join(" ");
    for (key, told) in [
        (
            "inventoryItems.api.route.inventory.item.not.found",
            items::NOT_FOUND,
        ),
        (
            "importBatches.api.route.import.batch.not.found",
            imports::NOT_FOUND,
        ),
        (
            "importBatches.api.route.import.row.page.invalid",
            imports::PAGE_REFUSED,
        ),
        ("recoveredItems.api.route.not.found", recovered::NOT_FOUND),
        (
            "recoveredItems.api.route.unsupported.value.type",
            recovered_changes::NO_VALUE,
        ),
        (
            "recoveredItems.api.route.unsupported.action",
            recovered_changes::NO_ACTION,
        ),
        (
            "inventoryItems.api.route.request.failed",
            adjustments::FAILED,
        ),
        (
            "inventoryItems.api.route.adjustment.reason.code.invalid",
            reductions::NO_REASON,
        ),
        (
            "inventoryItems.api.route.adjustment.note.invalid",
            adjustments::NO_NOTE,
        ),
        (
            "inventoryItems.api.route.collision.mode.invalid",
            adjustments::NO_MODE,
        ),
        (
            "inventoryItems.api.route.honor.offline.reduction.required",
            adjustments::NOT_LESS,
        ),
        (
            "inventoryItems.api.route.honor.offline.reason.code.invalid",
            adjustments::NOT_SOLD,
        ),
        (
            "inventoryItems.api.route.honor.offline.authority.required",
            reductions::NOT_THEIRS,
        ),
        (
            "inventoryItems.api.route.honor.offline.confirmation.required",
            reductions::UNCONFIRMED,
        ),
        (
            "inventoryItems.api.route.offline.sale.unconfirmed",
            offline_sales::UNKNOWN,
        ),
        (
            "inventoryItems.api.route.offline.sale.stock.changing",
            offline_sales::CHANGING,
        ),
        (
            "inventoryItems.api.route.offline.sale.sent.with.other.details",
            offline_sales::OTHER_DETAILS,
        ),
        (
            "holds.api.route.only.manual.holds.can.be.released.by.sellers",
            holds::NOT_THEIRS,
        ),
        (
            "inventoryItems.api.route.protect.orders.refused",
            "{count} are set aside for orders, so they weren't removed.",
        ),
        (
            "inventoryItems.api.route.protect.orders.affected",
            "Orders that need this stock: {orders}.",
        ),
        (
            "inventoryItems.api.route.honor.offline.affected.orders",
            "{count} orders can't be filled now. They'll be cancelled and refunded.",
        ),
    ] {
        let line = format!("\"inventory.features.{key}\": \"{told}\",");
        assert_eq!(words.matches(&line).count(), 1, "{key}");
    }
    for (key, told) in [
        ("unavailable", checkouts::NOT_KEPT_TEXT),
        ("extensionUnavailable", checkouts::NO_MORE_TIME_TEXT),
        ("releaseUnavailable", checkouts::NOT_RELEASED_TEXT),
    ] {
        let line = format!("\"inventory.checkoutReservation.{key}\": \"{told}\",");
        assert_eq!(words.matches(&line).count(), 1, "{key}");
    }
    let line = format!("\"inventory.page.invalid\": \"{NOT_WHOLE}\",");
    assert_eq!(words.matches(&line).count(), 1);
    let mut said = vec![
        (CARD_ROUTES, cards::NOT_FOUND),
        (ATTEMPT_ROUTES, attempts::UNAVAILABLE),
        (RECEIPTS, receipts::UNAVAILABLE),
        (RESTOCK, restock::LIMIT_REFUSED),
        (RESTOCK, restock::OFFSET_REFUSED),
        (SKU_RUNTIME, channel_skus::CURSOR_REFUSED),
        (BOUNDARY, mutations::REFUSED),
        (ATTEMPTS, mutations::UNAUTHORIZED),
        (ATTEMPTS, mutations::ANOTHER),
        (ATTEMPTS, mutations::UNPROVED),
        (ATTEMPTS, mutations::UNCOMPLETED),
        (STORE, mutations::OVERTAKEN),
        (LOCATION_RUNTIME, location_changes::NOT_FOUND),
        (LOCATION_DOMAIN, location_changes::NOT_CREATED),
        (LOCATION_DOMAIN, location_changes::IS_ARCHIVED),
        (FENCE, mutations::PENDING),
        (INTENTS, adjustments::NOT_WHOLE),
        (INTENTS, reductions::NOT_VALID),
        (COMMON, reductions::NOT_VALID),
        (COMMON, reductions::NO_REASON),
        (COMMON, reductions::RESTOCKED),
        (COMMON, reductions::NOT_FOR_A_RETURN),
        (INTENTS, acquired::NO_INSTANT),
        (ROUTES, acquired::NO_TEXT),
        (DATES, acquired::TOO_EARLY),
        (DATES, acquired::NO_DAY),
        (DATES, acquired::NO_ZONE),
        (DATES, acquired::TOO_LATE),
        (RUNTIME, adjustments::NO_CORRECTION),
        (RUNTIME, adjustments::ONLY_RECEIPTS),
        (RECEIPTS, adjustments::NOT_CURRENT),
        (RECEIPTS, adjustments::CARD_CORRECTED),
        (COSTS, adjustments::NO_LOT),
        (ITEMS, adjustments::NO_CHANGE),
        (COLLISIONS, reductions::TOO_FEW),
        (COLLISIONS, stock::NOT_FOUND),
        (COLLISIONS, stock::UNREADABLE),
        (COLLISION, collisions::NOT_ORDERS),
        (RESERVATIONS, reductions::NOT_CONFIRMED),
        (CLAIMS, certificates::UNREADABLE),
        (WORDS, slab_correction::NO_DETAILS),
        (CORRECTION_ROUTES, slab_correction::FORBIDDEN),
        (LISTED_SLABS, for_ebay::NO_NUMBER),
        (ROUTES, offline_sales::NO_OBJECT),
        (ROUTES, offline_sales::NOT_WHOLE),
        (ROUTES, offline_sales::NO_PRICE),
        (ROUTES, offline_sales::NO_CHANNEL),
        (ROUTES, offline_sales::NO_NOTE),
        (ROUTES, offline_sales::NO_MODE),
        (ROUTES, offline_sales::NOT_SURE),
        (IMPORT_ROUTES, import_rows::NOT_A_FIX),
        (IMPORT_RUNTIME, import_rows::CUSTOM),
        (IMPORT_RUNTIME, import_rows::LEFT_OUT),
        (IMPORT_RUNTIME, imports::NOT_FOUND),
        (IMPORT_RUNTIME, import_commits::EXPIRED),
        (IMPORT_RUNTIME, import_commits::UNCHECKED),
        (IMPORT_RUNTIME, import_commits::RUNNING),
        (IMPORT_RUNTIME, import_commits::NOTHING),
        (IMPORT_RUNTIME, import_commits::QUEUED),
        (IMPORT_RUNTIME, import_commits::UNIT),
        (IMPORT_RUNTIME, import_stock::CHANGED),
        (JOB_KINDS, import_commits::KIND),
        (ATTEMPTS, import_commits::NO_NAME),
        (INTENTS, import_rows::TWICE),
        (SHADOW, EVIDENCE),
        (HOLD_RUNTIME, holds::TOO_MANY),
        (HOLD_RUNTIME, holds::NOT_FOUND),
        (HOLD_RUNTIME, holds::NOT_BY_HAND),
        (HOLDS, holds::NOT_ACTIVE),
        (HOLDS, holds::NO_REASON),
        (HOLDS, holds::NOT_A_CHECKOUTS),
        (HOLDS, checkouts::NO_LINE),
        (HOLDS, checkouts::NO_MORE),
        (HOLDS, checkouts::NOT_LATER),
        (HOLD_RUNTIME, checkouts::NOT_EXTENDABLE),
        (HOLD_RUNTIME, checkouts::TAKEN),
        (HOLD_ROUTES, checkouts::NOT_KEPT_TEXT),
        (HOLD_ROUTES, checkouts::DIFFERENT),
        (HOLD_ROUTES, checkouts::EXHAUSTED),
        (ALLOCATION, allocations::NO_MODE),
        (ALLOCATION, allocations::NO_LIST),
        (ALLOCATION, allocations::NOT_SHARED),
        (ALLOCATION, allocations::NOT_IN_ORDER),
        (ALLOCATION, allocations::NOT_NFC),
        (ALLOCATION, allocations::NOT_TRIMMED),
        (ALLOCATION, allocations::FORBIDDEN),
        (RESTOCK_RUNTIME, returned::NOT_FOUND),
        (RESTOCK_RUNTIME, returned::DECIDED),
        (RESTOCK_RUNTIME, returned::CHANGED),
        (RESTOCK_HISTORY, returned::UNREADABLE),
        (INTAKE_BODIES, stock_intake::NO_LINES),
        (INTAKE_BODIES, stock_intake::NO_LINE),
        (INTAKE_BODIES, stock_intake::NO_OPTIONS),
        (COMMON, stock_intake::NOT_CLOSED),
        (COSTS, stock_intake::NO_COST),
        (INTAKE_COSTS, stock_intake::NO_RATE),
        (INTAKE_COSTS, stock_intake::NO_TOTAL),
        (INTAKE_COSTS, stock_intake::BELOW_ZERO),
        (INTAKE_COSTS, stock_intake::NO_VALUE),
        (INTAKE, stock_intake::NOTHING),
        (INTAKE, stock_intake::GRADED),
        (INTAKE, stock_intake::TWO_COSTS),
        (INTAKE, stock_intake::ONLY_WITH_A_COST),
        (INTAKE, stock_intake::NO_BASIS),
        (INTAKE, stock_intake::TOO_DEAR),
    ];
    for rule in CONTEXT.mount.rules {
        said.push((API, rule.refusals.signed_out.unwrap()));
        said.push((API, rule.refusals.forbidden.unwrap()));
    }
    for (source, told) in said {
        assert!(source.contains(&format!("\"{told}\"")), "{told}");
    }
    let (_, late) = mutations::TIMED_OUT.split_once(": ").unwrap();
    assert!(EPOCHS.contains(&format!("\"{late}\"")));
    assert!(EPOCHS.contains("CONFIGURATION_EPOCH_STEP_TIMEOUT_MS = 5000;"));
    for told in [cards::TOO_MANY, stock_intake::TOO_MANY] {
        assert!(INTAKE.contains(&told.replace("100", "${MAX_STOCK_INTAKE_LINES}")));
    }
    let copies = stock_intake::NOT_COUNTED.replace("10000", "${MAX_STOCK_INTAKE_QUANTITY}");
    assert!(INTAKE.contains(&copies));
    assert!(INTAKE.contains("MAX_STOCK_INTAKE_QUANTITY = 10_000;"));
}

/// The statements that leave work to the import jobs are the incumbent ones, and so is what is kept
/// of a row for them.
#[test]
fn work_is_left_as_the_typescript_leaves_it() {
    let flat = |text: &str| text.split_whitespace().collect::<String>();
    let tables = |text: &str| {
        let text = text.replace("${jobsTable}", "inventory_import_batch_jobs");
        let text = text.replace("${eventsTable}", "inventory_import_batch_job_events");
        flat(&text.replace("${workUnitsTable}", "inventory_import_batch_work_units"))
    };
    let (jobs, units) = (tables(JOBS), tables(UNITS));
    let (add, columns) = jobs::ADD.split_once(" RETURNING ").unwrap();
    assert!(jobs.contains(&flat(add)));
    let listed = part(JOBS, "const DURABLE_JOB_COLUMNS =", ";\n");
    let listed = listed.split('`').nth(1).unwrap();
    assert_eq!(flat(columns), flat(listed));
    assert!(jobs.contains(&flat(jobs::SAY)));
    assert!(units.contains(&flat(jobs::SHARE)));
    // The database copies the rows itself. What is stored beside them, and where, is the same.
    let (table, _) = import_commits::KEEP.split_once(" SELECT ").unwrap();
    assert!(flat(IMPORT_RUNTIME).contains(&flat(&format!("{table} VALUES ($1, $2"))));
    let shadow = "CASE WHEN ${isConnectorShadowSql(\"$1\")} THEN '${CONNECTOR_SHADOW_STORED_STATUS}' ELSE 'uploaded' END";
    let runtime = flat(IMPORT_RUNTIME).replace(&flat(shadow), "'uploaded'");
    assert!(runtime.contains(&flat(import_creates::OPEN)));
    assert!(flat(SNAPSHOTS).contains(&flat(import_creates::KEEP)));
    // A row, its index and its proof come side by side here, and in one object there.
    let mut rows = import_creates::KEEP_ROWS.to_owned();
    for (here, there) in [
        ("kept->'row',", "row - 'rowIndex' - 'proof',"),
        ("kept->'row'", "row"),
        ("kept->>'index'", "row->>'rowIndex'"),
        ("kept->'proof'", "row->'proof'"),
        ("AS kept", "AS row"),
    ] {
        assert!(rows.contains(here), "{here}");
        rows = rows.replace(here, there);
    }
    assert!(flat(SNAPSHOTS).contains(&flat(&rows)), "{rows}");
    assert!(IMPORT_RUNTIME.contains(&format!("\"{}\"", import_creates::QUEUED)));
    assert!(JOB_KINDS.contains(&format!("\"{}\"", import_creates::KIND)));
    for table in [
        "jobsTable: \"inventory_import_batch_jobs\"",
        "eventsTable: \"inventory_import_batch_job_events\"",
        "workUnitsTable: \"inventory_import_batch_work_units\"",
    ] {
        assert!(IMPORT_RUNTIME.contains(table), "{table}");
    }
    assert!(JOBS.contains("\"durable_job_events\""));

    let kept = part(IMPORT_RUNTIME, "  function commitInputRow(", "\n  }\n");
    let kept = kept
        .lines()
        .filter_map(|line| line.trim().split_once(": row."));
    let kept = kept.map(|(name, column)| {
        assert_eq!(column, format!("{name},"));
        name.to_owned()
    });
    assert_eq!(kept.collect::<Vec<_>>(), import_commits::KEPT);
}

/// What is wrong with a file is told in the words of `contracts/localization`.
#[test]
fn a_file_is_refused_in_the_incumbent_words() {
    use Conflict::{Listing, Notation, Parent, Quantity, Slab};
    let said = |name: &str| {
        let name = format!("\"inventory.features.importBatches.api.route.{name}\":");
        let (_, text) = WORDS.split_once(&name).unwrap();
        text.split('"').nth(1).unwrap()
    };
    let unread = |why| import_creates::unread(why).into_owned();
    for (name, told) in [
        ("import.source.not.accepted", import_creates::UNREAD.into()),
        ("csv.encoding", unread(Unread::Encoding)),
        ("csv.size", unread(Unread::Large(7))),
        ("csv.headers", unread(Unread::Headers(7))),
        ("csv.columns", unread(Unread::Columns(7))),
        ("csv.quotes", unread(Unread::Quotes(7, Quote::Open))),
        ("csv.empty", import_creates::EMPTY.into()),
        ("ebay.parent", import_creates::problem(Parent(7))),
        ("ebay.notation", import_creates::problem(Notation(7))),
        ("ebay.quantity", import_creates::problem(Quantity(7))),
        ("ebay.slab", import_creates::problem(Slab(7, 9))),
        ("ebay.listing", import_creates::problem(Listing(7, 9))),
        ("ebay.more", import_creates::more(7)),
    ] {
        let text = said(name).replace("{row}", "7").replace("{count}", "7");
        let text = text.replace("{first}", "7").replace("{second}", "9");
        assert_eq!(told, text, "{name}");
    }
}
