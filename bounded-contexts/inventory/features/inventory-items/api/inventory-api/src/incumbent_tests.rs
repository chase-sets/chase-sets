//! The TypeScript this crate follows, and what the context says about itself. When one of the
//! pinned parts changes, carry the change over, or see that nothing here depends on it, and then
//! take the hash the failure names.

use crate::{
    CONTEXT, NOT_WHOLE, acquired, adjustments, attempts, cards, certificates, channel_skus,
    collisions, imports, items, location_changes, mutations, offline_sales, receipts, recovered,
    reductions, restock, stock,
};
use chase_sets_api_mounts::{Access, Rule, Waits};
use http::Method;
use serde_json::Value;
use std::collections::BTreeSet;

const API: &str = include_str!("../../../../../api.ts");
const ROUTES: &str = include_str!("../../route.ts");
const QUERIES: &str = include_str!("../../../read-model/queries.ts");
const RUNTIME: &str = include_str!("../../runtime.ts");
const RECEIPTS: &str = include_str!("../../receipt-history.ts");
const INTAKE_ROUTES: &str = include_str!("../../stock-intake-route.ts");
const INTAKE: &str = include_str!("../../stock-intake.ts");
const VERSIONING: &str = include_str!("../../../integrations/catalog/versioning.ts");
const GRADED: &str = include_str!("../../../integrations/catalog/graded-selection.ts");
const CARD_QUERIES: &str = include_str!("../../../integrations/catalog/queries.ts");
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
const LOCATION_ROUTES: &str = include_str!("../../../../storage-locations/api/route.ts");
const LOCATIONS: &str = include_str!("../../../../storage-locations/read-model/queries.ts");
const LOCATION_RUNTIME: &str = include_str!("../../../../storage-locations/api/runtime.ts");
const LOCATION_DOMAIN: &str = include_str!("../../../../storage-locations/domain/domain.ts");
const LOCATION_ROWS: &str = include_str!("../../../../storage-locations/read-model/projection.ts");
const RESTOCK_ROUTES: &str = include_str!("../../../../restock-decisions/api/route.ts");
const RESTOCK: &str = include_str!("../../../../restock-decisions/read-model/queries.ts");
const RECOVERED_ROUTES: &str = include_str!("../../../../recovered-items/api/route.ts");
const RECOVERED: &str = include_str!("../../../../recovered-items/read-model/queries.ts");
const HOLD_ROUTES: &str = include_str!("../../../../holds/api/route.ts");
const IMPORT_ROUTES: &str = include_str!("../../../../import-batches/api/route.ts");
const IMPORT_RUNTIME: &str = include_str!("../../../../import-batches/api/runtime.ts");
const IMPORTS: &str = include_str!("../../../../import-batches/read-model/queries.ts");
const SHADOWS: &str = include_str!("../../../../import-batches/read-model/connector-shadows.ts");
const REVIEW: &str = include_str!("../../../../import-batches/domain/import-batch-review.ts");
const PROFILES: &str = include_str!("../../../../import-batches/domain/import-source-profiles.ts");
const IMPORT_CSV: &str = include_str!("../../../../import-batches/domain/csv.ts");
const HELD: &str = include_str!("../../../../import-batches/domain/row-held-reason.ts");
const JOB_KINDS: &str = include_str!("../../../../import-batches/domain/job-kinds.ts");
const LEDGER_ROUTES: &str = include_str!("../../../../import-batches/api/ledger-route.ts");
const LEDGER_READS: &str = include_str!("../../../../import-batches/read-model/ledger.ts");
const LEDGER: &str = include_str!("../../../../import-batches/domain/ledger.ts");
const SKU_ROUTES: &str = include_str!("../../../../channel-sku-links/api/route.ts");
const SKU_RUNTIME: &str = include_str!("../../../../channel-sku-links/api/runtime.ts");
const SKU_STORE: &str = include_str!("../../../../channel-sku-links/read-model/store.ts");
const SKU_KEYS: &str = include_str!("../../../../channel-sku-links/read-model/card-key.ts");
const SKU_COPY: &str = include_str!("../../../../channel-sku-links/domain/seller-copy.ts");
const SKU_RESOLUTION: &str = include_str!("../../../../channel-sku-links/domain/resolution.ts");
const TURNAROUND_ROUTES: &str = include_str!("../../../../turnaround/api/route.ts");
const TURNAROUND_QUERIES: &str = include_str!("../../../../turnaround/read-model/queries.ts");
const COMPOSE: &str = include_str!("../../../../turnaround/domain/compose.ts");
const PUBLICATION: &str = include_str!("../../../../turnaround/domain/publication.ts");
const ATTRIBUTION: &str = include_str!("../../../../turnaround/domain/attribution.ts");
const SELECTION: &str = include_str!("../../../../../../../contracts/product-selection/index.ts");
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
const CLAIMS: &str = include_str!("../../certificate-claim.ts");
const FENCE: &str = include_str!("../../stock-reservations.ts");
const COLLISIONS: &str = include_str!("../../../../hold-collisions/api/runtime.ts");
const COLLISION: &str = include_str!("../../../../hold-collisions/domain/domain.ts");
const HOLDS: &str = include_str!("../../../../holds/domain/domain.ts");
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
const SEEDS: &str = include_str!("../../../../../../../contracts/catalog-seed/ids.ts");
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
            0xc8d5_11f4_60aa_5ea0,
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
            0xe2f2_51d3_9928_8ad2,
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
            SELECTION,
            "export function getOrderedProductSelectionDimensions(",
            "\nexport type ProductSelectionFieldOption",
            0x3991_d49e_53bd_71c1,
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
            SKU_ROUTES,
            "app.get(\"/\", async (c) =>",
            "\n  /** The seller's one answer",
            0x719b_b2e5_89e4_92ff,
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
            0x474c_7943_d0ff_261f,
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
            0xc54d_c600_4fd5_3d30,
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
        (COMPOSE, "function attributable(", "", 0xac1d_920d_23d1_377d),
        (PUBLICATION, "function before(", "", 0xe025_e6a8_229e_8431),
        (ATTRIBUTION, "const DAY_MS", "", 0xe557_d1e2_09f1_218c),
        (BOUNDARY, "  location: [", "\n", 0x19e1_c19c_5161_3f5c),
        (
            BOUNDARY,
            "function validateInventoryMutationBody(",
            "\n}\n",
            0xf888_51c0_d43b_0a41,
        ),
        (
            BOUNDARY,
            "export function inventoryMutationBoundary(",
            "\n}\n",
            0x7772_e517_84c4_e33d,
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
            0x8842_f620_42b7_e62b,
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
            0x4e7f_5b90_3ec9_ad23,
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
        (HISTORY, "const pageSize = 250;", "", 0x7a69_c959_6e34_ce87),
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
            SLABS,
            "export const certificationKeySql",
            "export async function findCertifiedSlabs(",
            0xce64_4c90_8ad0_b4e6,
        ),
        (
            SLABS,
            "export async function groupByCertificate<",
            "export async function recordHeldCertificates(",
            0x05b4_ca8b_1f8b_d281,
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
    let list = part(
        QUERIES,
        "const CARD_BLUEPRINT_IDS: readonly string[] = [",
        "]",
    );
    let blueprints = list.split("blueprints.").skip(1);
    let blueprints = blueprints.map(|rest| rest.split(',').next().unwrap());
    let blueprints = blueprints.map(|name| listed(SEEDS, &format!(" {name}: "), ","));
    let blueprints: Vec<String> = blueprints.flatten().collect();
    assert_eq!(blueprints, items::CARD_BLUEPRINTS);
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
    let reasons = "inventoryCallerSelectableAdjustmentReasons = [";
    assert_eq!(listed(PAYLOADS, reasons, "]"), adjustments::REASONS);
    let channels = listed(PAYLOADS, "inventoryOfflineSaleChannels = [", "]");
    assert_eq!(channels, offline_sales::CHANNELS);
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
    ] {
        assert_eq!(source.matches(&line).count(), 1, "{line}");
    }
}

const BASE: &str = "/api/inventory";

/// A stream of events. `relayed` names the one list of a rule's own that is left as well.
const LEFT: [&str; 1] = ["/api/inventory/import-batches/jobs/{jobId}/events"];

/// The function that registers the routes of each part, and the file that has it.
const PARTS: [(&str, &str); 14] = [
    ("inventoryCatalogItemRoutes", CARD_ROUTES),
    ("inventoryMutationReadRoutes", ATTEMPT_ROUTES),
    ("inventoryStorageLocationRoutes", LOCATION_ROUTES),
    ("inventoryImportBatchRoutes", IMPORT_ROUTES),
    ("ledgerRoutes", LEDGER_ROUTES),
    ("inventoryItemRoutes", ROUTES),
    ("inventoryStockIntakeRoutes", INTAKE_ROUTES),
    ("inventoryChannelStockAllocationRoutes", ALLOCATION_ROUTES),
    ("inventoryChannelSkuLinkRoutes", SKU_ROUTES),
    ("inventoryRestockDecisionRoutes", RESTOCK_ROUTES),
    ("inventoryRecoveredItemRoutes", RECOVERED_ROUTES),
    ("inventoryHoldRoutes", HOLD_ROUTES),
    ("inventoryTurnaroundRoutes", TURNAROUND_ROUTES),
    ("inventoryCheckoutReservationRoutes", HOLD_ROUTES),
];

/// The changes the TypeScript goes on making.
const LEFT_CHANGES: [&str; 21] = [
    "POST /api/inventory/channel-skus/tcgplayer/form",
    "POST /api/inventory/channel-skus/tcgplayer/{skuId}/answer",
    "POST /api/inventory/channel-skus/tcgplayer/{skuId}/ignore",
    "POST /api/inventory/checkout-reservations",
    "POST /api/inventory/checkout-reservations/{id}/extend",
    "POST /api/inventory/checkout-reservations/{id}/release",
    "POST /api/inventory/holds/{id}/release",
    "POST /api/inventory/import-batches",
    "POST /api/inventory/import-batches/account-sku-mappings/resolve-inventory-items",
    "POST /api/inventory/import-batches/{id}/commit",
    "POST /api/inventory/import-batches/{id}/rows/{rowId}/resolve",
    "POST /api/inventory/items",
    "POST /api/inventory/items/listing-stock/ensure",
    "POST /api/inventory/items/{id}/holds",
    "POST /api/inventory/recovered-items/{id}/actions",
    "POST /api/inventory/restock-decisions/{id}/decision",
    "POST /api/inventory/stock-intake",
    "POST /api/inventory/stock-intake/cost-preview",
    "POST /api/inventory/switching-tools",
    "POST /api/inventory/switching-tools/activate",
    "PUT /api/inventory/items/{itemId}/channel-stock-allocation",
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

/// A read the TypeScript gains must be moved here, or be left to it on purpose.
#[test]
fn every_read_is_here_or_left_on_purpose() {
    for left in LEFT {
        assert!(!here(true).any(|rule| takes(rule.path, left)), "{left}");
    }
    let paths = here(true).map(|rule| rule.path).chain(LEFT);
    let mut paths: Vec<String> = paths.map(|path| format!("GET {path}")).collect();
    paths.sort_unstable();
    assert_eq!(paths, offered(&["get"]));
}

/// The same of what changes something, which needs the permission the TypeScript asks for whatever
/// is no read.
#[test]
fn every_change_is_here_or_left_on_purpose() {
    let named = here(false).map(|rule| {
        assert_eq!(rule.access, Access::Permission("inventory.manage"));
        format!("{} {}", rule.method, rule.path)
    });
    let mut named: Vec<String> = named.chain(LEFT_CHANGES.map(str::to_owned)).collect();
    named.sort_unstable();
    assert_eq!(named, offered(&["post", "put", "patch", "delete"]));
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
        (COSTS, adjustments::NO_LOT),
        (ITEMS, adjustments::NO_CHANGE),
        (COLLISIONS, reductions::TOO_FEW),
        (COLLISIONS, stock::NOT_FOUND),
        (COLLISIONS, stock::UNREADABLE),
        (COLLISION, collisions::NOT_ORDERS),
        (RESERVATIONS, reductions::NOT_CONFIRMED),
        (CLAIMS, certificates::UNREADABLE),
        (ROUTES, offline_sales::NO_OBJECT),
        (ROUTES, offline_sales::NOT_WHOLE),
        (ROUTES, offline_sales::NO_PRICE),
        (ROUTES, offline_sales::NO_CHANNEL),
        (ROUTES, offline_sales::NO_NOTE),
        (ROUTES, offline_sales::NO_MODE),
        (ROUTES, offline_sales::NOT_SURE),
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
    let most = cards::TOO_MANY.replace("100", "${MAX_STOCK_INTAKE_LINES}");
    assert!(INTAKE.contains(&most));
}
