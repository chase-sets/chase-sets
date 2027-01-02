//! The TypeScript this crate follows, and what the context says about itself. When one of the
//! pinned parts changes, carry the change over, or see that nothing here depends on it, and then
//! take the hash the failure names.

use crate::{
    CONTEXT, answers, attention, closing, configuration, connections, connector, coverage,
    differences, drift, earnings, ebay, history, holds, inbound, manual, operations, publication,
    sale_changes, sales,
};
use chase_sets_api_mounts::{Access, Waits};
use http::Method;
use serde_json::Value;

const API: &str = include_str!("../../../../../api.ts");
const INDEX: &str = include_str!("../../../../../index.ts");
const ROUTES: &str = include_str!("../../route.ts");
const PROVIDERS: &str = include_str!("../../providers.ts");
const RUNTIME: &str = include_str!("../../runtime.ts");
const QUERIES: &str = include_str!("../../../read-model/queries.ts");
const VALIDATION: &str = include_str!("../../../domain/validation.ts");
const CODEC: &str = include_str!("../../../domain/codec.ts");
const DOMAIN: &str = include_str!("../../../domain/domain.ts");
const DRIFT_ROUTES: &str = include_str!("../../../../reconciliation/api/route.ts");
const DETAIL: &str = include_str!("../../../../reconciliation/read-model/detail.ts");
const DIFFERENCES: &str = include_str!("../../../../reconciliation/read-model/differences.ts");
const DIFFERENCE: &str = include_str!("../../../../reconciliation/domain/differences.ts");
const AGE: &str = include_str!("../../../../reconciliation/domain/snapshot-age.ts");
const DRIFT_RUNTIME: &str = include_str!("../../../../reconciliation/api/runtime.ts");
const DRIFT_QUERIES: &str = include_str!("../../../../reconciliation/read-model/queries.ts");
const DRIFT_SOURCE: &str = include_str!("../../../../reconciliation/read-model/source.ts");
const OUTBOUND: &str = include_str!("../../../../outbound-sync/api/store.ts");
const SYNC_ROUTES: &str = include_str!("../../../../outbound-sync/api/route.ts");
const SYNC: &str = include_str!("../../../../outbound-sync/api/runtime.ts");
const HOLDS: &str = include_str!("../../../../outbound-sync/api/staged-holds.ts");
const HOLD: &str = include_str!("../../../../outbound-sync/domain/staged-hold.ts");
const HELD: &str = include_str!("../../../../outbound-sync/domain/held-raise.ts");
const RAISE: &str = include_str!("../../../../tcgplayer-orders/read-model/raise-hold.ts");
const SYNC_CONTRACTS: &str = include_str!("../../../../outbound-sync/domain/contracts.ts");
const UNCONFIRMED: &str =
    include_str!("../../../../outbound-sync/read-model/unconfirmed-listings.ts");
const SALES_ROUTES: &str = include_str!("../../../../tcgplayer-orders/api/absorption-route.ts");
const SALES: &str = include_str!("../../../../tcgplayer-orders/read-model/absorption.ts");
const ORDERS: &str = include_str!("../../../../tcgplayer-orders/read-model/orders-to-check.ts");
const CHECK: &str = include_str!("../../../../tcgplayer-orders/domain/order-check.ts");
const PAST: &str = include_str!("../../../../tcgplayer-orders/domain/history.ts");
const ABSORBED: &str = include_str!("../../../../tcgplayer-orders/domain/absorption.ts");
const ORDER_CONTRACTS: &str = include_str!("../../../../tcgplayer-orders/domain/contracts.ts");
const HISTORY_ROUTES: &str = include_str!("../../../../tcgplayer-orders/api/history-route.ts");
const HISTORY_FILE: &str = include_str!("../../../../tcgplayer-orders/domain/history-file.ts");
const HISTORY_STORE: &str = include_str!("../../../../tcgplayer-orders/read-model/history.ts");
const SELLERS: &str = include_str!("../../../../tcgplayer-orders/read-model/seller-binding.ts");
const CSV: &str = include_str!("../../../../tcgplayer-csv/domain/csv.ts");
const COMPOSING: &str = include_str!("../../../../tcgplayer-csv/domain/composition.ts");
const HISTORY: &str = include_str!("../../../../tcgplayer-orders/read-model/history-summary.ts");
const COVERAGE_ROUTES: &str = include_str!("../../../../connector-feed/api/market-coverage.ts");
const COVERAGE: &str = include_str!("../../../../connector-feed/read-model/market-coverage.ts");
const SKUS: &str = include_str!("../../../../connector-feed/read-model/market-skus.ts");
const EVIDENCE: &str = include_str!("../../../../connector-feed/domain/seller-market-evidence.ts");
const PRODUCT_KEYS: &str = include_str!(
    "../../../../../../../contracts/tcgplayer-market-observations/option-vocabulary.ts"
);
const PUBLICATION_ROUTES: &str = include_str!("../../../../listing-composition/api/route.ts");
const PUBLICATION: &str = include_str!("../../../../listing-composition/read-model/queries.ts");
const COMPOSITION: &str = include_str!("../../../../listing-composition/api/runtime.ts");
const CONFIGURATION: &str = include_str!("../../../../listing-composition/domain/configuration.ts");
const CONFIGURED: &str = include_str!("../../../../listing-composition/domain/codecs.ts");
const COMPOSED: &str = include_str!("../../../../listing-composition/domain/contracts.ts");
const CANONICAL: &str = include_str!("../../../../listing-composition/domain/canonical-json.ts");
const INCREASE: &str = include_str!("../../../../listing-composition/domain/price-increase.ts");
const SHIPPED: &str = include_str!("../../../../listing-composition/domain/shipped-message.ts");
const MONEY: &str = include_str!("../../../../../../../contracts/primitives/money.ts");
const TCGPLAYER: &str = include_str!("../../../../tcgplayer-csv/domain/profile.ts");
const EBAY: &str = include_str!("../../../../ebay-publication/domain/profile.ts");
const CHANGES: &str = include_str!("../../../../ebay-publication/api/outside-changes.ts");
const LOOKS: &str = include_str!("../../../../ebay-publication/read-model/outside-changes.ts");
const LOOK: &str = include_str!("../../../../ebay-publication/domain/outside-changes.ts");
const STREAM: &str = include_str!("../../../../../../../contracts/event-core/complete-stream.ts");
const ATTENTION_ROUTES: &str = include_str!("../../../../connection-attention/api/route.ts");
const ATTENTION_RUNTIME: &str = include_str!("../../../../connection-attention/api/runtime.ts");
const ATTENTION: &str = include_str!("../../../../connection-attention/read-model/query.ts");
const CONTRIBUTION: &str =
    include_str!("../../../../connection-attention/read-model/connector-contribution.ts");
const CONTRIBUTIONS: &str =
    include_str!("../../../../connection-attention/read-model/order-contributions.ts");
const MANUAL_ATTENTION: &str =
    include_str!("../../../../manual-sync/read-model/attention-query.ts");
const HEALTH_STORE: &str = include_str!("../../../../connection-health/read-model/store.ts");
const HEALTH_CODECS: &str = include_str!("../../../../connection-health/domain/codecs.ts");
const HEALTH_CONTRACTS: &str = include_str!("../../../../connection-health/domain/contracts.ts");
const LIVE_EXPORT: &str = include_str!("../../../../outbound-sync/domain/live-export-codec.ts");
const ORDER_PULL: &str = include_str!("../../../../outbound-sync/domain/order-pull-codec.ts");
const CONNECTOR_ROUTES: &str = include_str!("../../../../connector-feed/api/routes.ts");
const EARNINGS_ROUTES: &str = include_str!("../../../../sale-earnings/api/route.ts");
const EARNINGS_AGENTS: &str = include_str!("../../../../sale-earnings/api/mcp.ts");
const EARNINGS: &str = include_str!("../../../../sale-earnings/api/runtime.ts");
const SOLD: &str = include_str!("../../../../sale-earnings/read-model/sales.ts");
const EARNED: &str = include_str!("../../../../sale-earnings/domain/earnings.ts");
const STAMP: &str = include_str!("../../../../sale-earnings/api/stamp-cost.ts");
const ORDER_POSTAGE: &str = include_str!(
    "../../../../../../fulfillment/features/channel-fulfillment/read-model/order-postage.ts"
);
const RECORD: &str =
    include_str!("../../../../../../fulfillment/features/channel-fulfillment/domain/record.ts");
const LABELS: &str = include_str!(
    "../../../../../../fulfillment/features/shipments/read-model/postage-operation-authority.ts"
);
const STOCK_COSTS: &str = include_str!(
    "../../../../../../inventory/features/inventory-items/read-model/sold-stock-costs.ts"
);
const STOCK_COST: &str =
    include_str!("../../../../../../inventory/features/inventory-items/domain/sold-stock-cost.ts");
const SHIPPED_STOCK: &str = include_str!(
    "../../../../../../inventory/features/inventory-items/read-model/shipped-order-stock.ts"
);
const PAID_SALES: &str =
    include_str!("../../../../../../ordering/features/orders/read-model/paid-sales.ts");
const CHARGES: &str =
    include_str!("../../../../../../settlement/features/wallets/read-model/sale-charges.ts");
const OWN_SALES: &str =
    include_str!("../../../../../../../deployables/platform-api/src/chase-sets-sales.ts");
const EPOCHS: &str = include_str!("../../owner-epochs.ts");
const POLICIES: &str = include_str!("../../policy-authority.ts");
const STAGED_IMPORT: &str = include_str!("../../../../tcgplayer-csv/domain/policy.ts");
const SETTINGS: &str =
    include_str!("../../../../../../../infrastructure/platform-runtime/config-schema.ts");
const PLACES: &str =
    include_str!("../../../../../../inventory/features/storage-locations/api/authority.ts");
const PLACE: &str =
    include_str!("../../../../../../inventory/features/storage-locations/domain/domain.ts");
const LIFECYCLE: &str = include_str!("../../../../connection-attention/api/lifecycle.ts");
const ATTENTION_CODECS: &str = include_str!("../../../../connection-attention/domain/codecs.ts");
const ATTENTION_CONTRACTS: &str =
    include_str!("../../../../connection-attention/domain/contracts.ts");
const HEALTH_RUNTIME: &str = include_str!("../../../../connection-health/api/runtime.ts");
const HEALTH_POLICY: &str = include_str!("../../../../connection-health/api/policy.ts");
const MANUAL_ROUTES: &str = include_str!("../../../../manual-sync/api/route.ts");
const MANUAL: &str = include_str!("../../../../manual-sync/api/runtime.ts");
const MANUAL_POLICY: &str = include_str!("../../../../manual-sync/domain/policy.ts");
const MANUAL_FILE: &str = include_str!("../../../../manual-sync/domain/ingest.ts");
const MANUAL_CONTRACTS: &str = include_str!("../../../../manual-sync/domain/contracts.ts");
const STAGED_STATUS: &str = include_str!("../../../../manual-sync/domain/staged-status.ts");
const INBOUND: &str = include_str!("../../../../manual-sync/domain/inbound-coverage.ts");
const EVIDENCE_STORE: &str =
    include_str!("../../../../connector-feed/read-model/seller-market-evidence.ts");
const FEED: &str = include_str!("../../../../connector-feed/api/runtime.ts");
const GRANTS: &str = include_str!("../../../../../../auth/support/ucp-support/connector-oauth.ts");
const RUNS: &str = include_str!("../../../../tcgplayer-csv/api/runtime.ts");
const RUN_CONTRACTS: &str = include_str!("../../../../tcgplayer-csv/domain/contracts.ts");
const RUN_QUERIES: &str = include_str!("../../../../tcgplayer-csv/read-model/queries.ts");
const RUN_LIFECYCLE: &str = include_str!("../../../../tcgplayer-csv/domain/lifecycle.ts");
const RUN_VALIDATION: &str = include_str!("../../../../tcgplayer-csv/domain/validation.ts");
const STOCK: &str =
    include_str!("../../../../../../../contracts/tcgplayer-market-observations/live-export.ts");
const EBAY_ROUTES: &str = include_str!("../../../../ebay-connection/api/route.ts");
const EBAY_RUNTIME: &str = include_str!("../../../../ebay-connection/api/runtime.ts");
const EBAY_SETTINGS: &str = include_str!("../../../../ebay-connection/domain/configuration.ts");
const EBAY_SETUP: &str = include_str!("../../../../ebay-connection/read-model/setup-selection.ts");
const STAFF_ROUTES: &str = include_str!("../../../../ebay-account-deletion/api/staff-route.ts");
const CONTEXT_JSON: &str = include_str!("../../../../../context.json");
const WORKERS: &str = include_str!("../../../../../tests/worker-graph.contract.json");

/// From the one place where a source says `from` to where it next says `to`, or to its end.
pub fn part(source: &str, from: &str, to: &str) -> String {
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
pub fn hash(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    })
}

#[test]
fn the_typescript_is_the_one_this_follows() {
    let pins = [
        (
            EARNINGS_AGENTS,
            "export function createSaleEarningsMcpHandlers(",
            "",
            0x8d0d_2891_7dc7_2340,
        ),
        (
            API,
            "app.use(\"*\", async (c, next) => {",
            "\n  });\n",
            0xa0bd_5472_eb12_2912,
        ),
        (
            ROUTES,
            "app.get(\"/\", async (c) => {",
            "\n  });\n",
            0x3595_c2c8_f6c0_9bfa,
        ),
        (
            ROUTES,
            "app.get(\"/:id\", async (c) => {",
            "\n  });\n",
            0xb618_c2d7_a3fb_b8e7,
        ),
        (
            ROUTES,
            "app.post(\"/:id/activate\", async (c) => {",
            "\n  });\n",
            0xcef6_5d21_1cac_ff96,
        ),
        (
            ROUTES,
            "app.get(\"/providers\", async (c) => {",
            "\n  });\n",
            0xccf3_ca1e_ade9_c1a2,
        ),
        (
            ROUTES,
            "app.post(\"/:id/disconnect\", async (c) => {",
            "\n  });\n",
            0xb1cd_5a9e_1e25_bc51,
        ),
        (
            PROVIDERS,
            "export async function listConnectableChannelProviders(",
            "",
            0x06b9_8711_13ee_441d,
        ),
        (
            RUNTIME,
            "activateChannelConnection: async (",
            "\n    },\n",
            0xbbf2_254a_710f_c6d7,
        ),
        (
            RUNTIME,
            "disconnectChannelConnection: async (",
            "\n    },\n",
            0xc6d5_20ef_2fd8_fc63,
        ),
        (
            FEED,
            "async function latest(",
            "\n  }\n",
            0xadcb_8e00_9ebe_ebfb,
        ),
        (
            FEED,
            "  async function disconnect(",
            "\n  }\n",
            0x7ed3_f92c_3846_47d4,
        ),
        (
            EVIDENCE_STORE,
            "export async function withdrawSellerMarketEvidence(",
            "\n}\n",
            0x4d54_3a3a_ae29_9c32,
        ),
        (
            ROUTES,
            "app.post(\"/:id/pause\", async (c) => {",
            "\n  });\n",
            0x91fc_68f2_2097_e5a7,
        ),
        (
            ROUTES,
            "async function hasEmptyBody(",
            "\n}\n",
            0x47fd_024d_da75_cc39,
        ),
        (
            RUNTIME,
            "pauseChannelConnection: async (",
            "\n    },\n",
            0x0844_f6d3_9424_8e47,
        ),
        (
            ROUTES,
            "function parseListQuery(",
            "\n}\n",
            0x14a6_9fc1_208b_b4c1,
        ),
        (ROUTES, "function routeError(", "", 0x93b5_55dd_9b72_7cd5),
        (
            RUNTIME,
            "export async function loadOwned(",
            "\n}\n",
            0x2b0c_3a7d_0037_e068,
        ),
        (
            RUNTIME,
            "getConnection: async (",
            "\n    },\n",
            0xbb55_a2ff_a6eb_0e56,
        ),
        (QUERIES, "const columns =", "", 0x908d_2b4a_d683_e7d4),
        (VALIDATION, "const LOWER_KEBAB", "", 0xf533_1f2f_fd6e_814a),
        (
            CODEC,
            "export const channelConnectionEventCodec",
            "",
            0xc5c6_1c39_9824_139a,
        ),
        (
            DOMAIN,
            "const allowedActionCommands",
            "",
            0x4392_5fcc_a529_40a7,
        ),
        (
            DRIFT_ROUTES,
            "app.get(\"/:connectionId/drift\", async (c) => {",
            "\n  });\n",
            0xdc08_54c4_19e2_e095,
        ),
        (
            DRIFT_ROUTES,
            "app.get(\"/:connectionId/listing-differences\", async (c) => {",
            "\n  });\n",
            0xc673_fa9d_fe6f_8a86,
        ),
        (
            DRIFT_ROUTES,
            "const decide =",
            "\n    };\n",
            0x1bca_323e_bf51_73cf,
        ),
        (
            DRIFT_ROUTES,
            "app.post(\"/:connectionId/listing-differences\", async (c) => {",
            "\n  });\n",
            0xc732_4c96_d4d9_4c81,
        ),
        (
            DRIFT_RUNTIME,
            "async function settleListingDifferences(",
            "\nfunction resolveObserved(",
            0x59a7_9cba_4c9a_e95e,
        ),
        (
            DRIFT_RUNTIME,
            "async function loadDecisionHistory(",
            "\nfunction validateEventCounts(",
            0xf392_fbdd_9782_9c49,
        ),
        (
            DRIFT_RUNTIME,
            "async function enqueueDecisionRepush(",
            "\nfunction incrementClassification(",
            0x6e3e_59eb_f11f_6b42,
        ),
        (
            DRIFT_RUNTIME,
            "function assertDecisionInput(",
            "\nasync function safeKillSwitch(",
            0xa94d_8fd4_c759_2f69,
        ),
        (
            DRIFT_RUNTIME,
            "function queuedOperationMatchesDesired(",
            "\n}\n",
            0xcc18_f628_5896_1169,
        ),
        (
            DRIFT_QUERIES,
            "export async function readChannelDriftDecision(",
            "\n}\n",
            0x2cbf_8f71_afd9_90aa,
        ),
        (
            DRIFT_SOURCE,
            "function mapExpectedListing(",
            "\nfunction parseBindings(",
            0x028b_5b74_4518_ca5a,
        ),
        (
            DIFFERENCE,
            "export function parseListingDifferenceKey(",
            "\n}\n",
            0x9e98_b5c4_2e76_bc64,
        ),
        (
            OUTBOUND,
            "enqueueRepush: async (",
            "\n    readOutboundOperationsByIds: ",
            0xe5a4_5a2d_7fad_82a2,
        ),
        (
            OUTBOUND,
            "function operationValues(",
            "\nfunction deriveOperationId(",
            0x5736_b233_2662_15fb,
        ),
        (
            CHANGES,
            "async function settleDifferences(",
            "\n  return {\n    enabled: ",
            0xa530_ce18_a75d_6433,
        ),
        (
            LOOKS,
            "export async function readEbayListingLook(",
            "\n}\n",
            0x3450_ce6b_9a2a_28ff,
        ),
        (
            DRIFT_ROUTES,
            "function routeError(",
            "",
            0x21f7_b6a0_956e_c29f,
        ),
        (DETAIL, "type Cursor =", "", 0x5161_5c4a_b00d_58bf),
        (
            DIFFERENCES,
            "const waitingEditSql =",
            "",
            0x7953_5346_bf78_a215,
        ),
        (
            DIFFERENCE,
            "export const LISTING_DIFFERENCES_PAGE_SIZE",
            ";",
            0xa08a_673f_3055_5203,
        ),
        (
            DIFFERENCE,
            "export function listingDifferenceKey(",
            "\n}\n",
            0x91ee_5482_15e0_a98d,
        ),
        (CHANGES, "const noValues =", "\n\n", 0xa6aa_35cc_3724_2d0c),
        (
            CHANGES,
            "async function readDifferences(",
            "\n  }\n",
            0x5c80_52b1_6689_972c,
        ),
        (
            CHANGES,
            "withEbayDifferences: (",
            "settleListingDifferences: ",
            0x52e8_439c_f371_e58b,
        ),
        (CHANGES, "function side(", "", 0x6d0e_3382_ea18_87d0),
        (
            LOOKS,
            "const managedLinkSql =",
            "\n/** Starts looking",
            0x4bc7_6bc2_f311_4462,
        ),
        (
            LOOKS,
            "const sellerConnectionSql =",
            "\ntype Connection",
            0x96ce_7a47_c8d5_2758,
        ),
        (LOOKS, "const detailSql =", "\n", 0x5343_19f1_0f60_a2e6),
        (
            LOOK,
            "export const lookDigest =",
            ";",
            0xc38e_cccb_0a16_8588,
        ),
        (
            SYNC_ROUTES,
            "export function createOutboundOperationRoutes(",
            "",
            0xa548_4eba_704f_1774,
        ),
        (
            SYNC,
            "readInventorySyncHolds: async (",
            "\n    },\n",
            0x1dce_8efe_a9fd_74fb,
        ),
        (
            SYNC,
            "async function readOperationLog(",
            "\n}\n",
            0x9faf_b637_01b0_ad8c,
        ),
        (
            SYNC,
            "async function readOperationSummary(",
            "\n}\n",
            0xcd47_2a31_66e5_c55f,
        ),
        (SYNC, "function toLogItem(", "\n}\n", 0x831a_9126_76e5_f22a),
        (SYNC, "function timestamp(", "\n}\n", 0xf9fa_ff4f_9e61_73fd),
        (SYNC, "function instant(", "\n}\n", 0x62da_7cb5_82e7_938b),
        (
            SYNC,
            "function encodeCursor(",
            "\n}\n",
            0x89a6_67af_1632_c1cf,
        ),
        (
            SYNC,
            "function decodeCursor(",
            "\n}\n",
            0xeb67_9524_8111_91a1,
        ),
        (
            SYNC,
            "function percentiles(",
            "\n}\n",
            0x73c5_c8b0_ba00_c8f3,
        ),
        (
            HOLDS,
            "export async function readStagedHolds(",
            "",
            0x6b04_cb2c_5f6d_b01a,
        ),
        (HOLD, "const holds = {", "", 0xe19a_3b10_0ecb_9606),
        (RAISE, "const overdueMs =", "", 0x3599_cc30_db07_ce04),
        (
            SYNC_CONTRACTS,
            "export const stagedHoldReasons = [",
            "]",
            0xdefa_eb36_467f_e416,
        ),
        (
            SYNC_CONTRACTS,
            "export const connectionWideStagedHolds",
            ";",
            0x0d75_85aa_a004_bd55,
        ),
        (
            UNCONFIRMED,
            "const stoppedListings =",
            "\nexport type StoppedListing",
            0x7307_cc15_69f3_56aa,
        ),
        (
            UNCONFIRMED,
            "export async function readUnconfirmedHolds(",
            "\n}\n",
            0x06e7_9e86_d8de_6e64,
        ),
        (
            SALES_ROUTES,
            "export function automaticSalesRoutes(",
            "",
            0x8083_1e6c_5c94_111c,
        ),
        (
            SALES,
            "async function readConnectionStatus(",
            "\n/** Null until the seller",
            0xe67c_1a05_388f_c991,
        ),
        (
            SALES,
            "export async function setSaleAbsorption(",
            "\n}\n",
            0x820e_d382_460b_b7cb,
        ),
        (
            ORDERS,
            "export type OrderCheckAnswer =",
            "",
            0xc633_8dda_b837_af93,
        ),
        (
            PAST,
            "export function historyReference(",
            "\n}\n",
            0xf431_84e8_14b0_ea92,
        ),
        (
            ABSORBED,
            "export const snapshotIntervalLeadMs =",
            ";",
            0x0bc3_e280_7a38_590f,
        ),
        (
            ABSORBED,
            "export function saleAbsorptionCutoff(",
            "\n}\n",
            0x63ff_a30e_193d_baa7,
        ),
        (
            SALES,
            "function instant(",
            "\nasync function readConnectionStatus(",
            0xdcd8_517b_d100_aacd,
        ),
        (
            SALES,
            "export async function readAutomaticSalesStatus(",
            "\n}\n",
            0x168d_b77b_cf64_42ae,
        ),
        (
            ORDERS,
            "const shownOrders =",
            "\n/** What the seller already",
            0x4613_822d_7e55_e21e,
        ),
        (
            CHECK,
            "export function orderCheckReason(",
            "\n}\n",
            0x2a4d_0048_b491_ebab,
        ),
        (
            HISTORY_ROUTES,
            "export function historyRoutes(",
            "\n  app.use(\"/\", bodyLimit",
            0x5145_e442_c3c4_f6f2,
        ),
        (
            HISTORY_ROUTES,
            "  app.use(\"/\", bodyLimit",
            "",
            0xa437_4351_a3ea_86f1,
        ),
        (
            HISTORY_FILE,
            "const ORDER_NUMBER =",
            "",
            0x7679_a17e_84e8_3c62,
        ),
        (
            CSV,
            "export function tokenizeLogicalRecords(",
            "\n}\n",
            0xf910_1c4f_dec1_28f1,
        ),
        (
            HISTORY_STORE,
            "export async function recordHistory(",
            "\n}\n",
            0xf390_9c04_6170_43c0,
        ),
        (
            HISTORY_STORE,
            "export async function recordHistoryFile(",
            "\n}\n",
            0xecb4_2a17_3f3a_f87b,
        ),
        (
            SELLERS,
            "export async function lockTcgplayerSellerAccount(",
            "\n}\n",
            0xca04_fa97_dcd1_84f4,
        ),
        (
            PAST,
            "export function assertHistoricalOrder(",
            "\n}\n",
            0x9fa0_1957_955d_a4a2,
        ),
        (
            ORDER_CONTRACTS,
            "export const tcgplayerOrderLimits =",
            ";",
            0xe545_7a21_4d58_c800,
        ),
        (
            ORDER_CONTRACTS,
            "export function assertTcgplayerOrderRecord(",
            "\n}\n",
            0x282e_ff58_e20c_699a,
        ),
        (HISTORY, "const pageSize =", "", 0xed47_458a_9836_fc6b),
        (
            COVERAGE_ROUTES,
            "export function marketCoverageRoutes(",
            "",
            0x0025_dea9_d200_bd64,
        ),
        (COVERAGE, "const windowHours =", "", 0x3d56_96a0_3b39_d89a),
        (
            SKUS,
            "export const marketSkusSql =",
            "",
            0xea87_5a4f_8dc6_46cf,
        ),
        (
            PUBLICATION_ROUTES,
            "app.get(\"/\", async (c) => {",
            "\n  });\n",
            0x2c95_2b2a_c68c_e1e7,
        ),
        (
            PUBLICATION_ROUTES,
            "app.get(\"/:connectionId\", async (c) => {",
            "\n  });\n",
            0x8a64_685f_c4f1_cd23,
        ),
        (
            PUBLICATION_ROUTES,
            "app.put(\"/:connectionId/settings\", async (c) => {",
            "\n  return app;",
            0x0fe8_a2c9_5929_5266,
        ),
        (
            PUBLICATION_ROUTES,
            "function parseSettingsRequest(",
            "",
            0x550e_e4b7_2ea9_01ff,
        ),
        (
            COMPOSITION,
            "async function applyConfigurationDecision(",
            "\n  }\n",
            0x6dae_428c_5da5_9f27,
        ),
        (
            COMPOSITION,
            "replaceChannelConnectionPublicationSettings: async (",
            "recordChannelMappingCandidates: async (",
            0xee66_f097_517d_8be4,
        ),
        (
            COMPOSITION,
            "decideChannelMappingReview: async (",
            "\n    },\n",
            0xa66f_80a8_235b_4325,
        ),
        (
            COMPOSITION,
            "function configurationStreamId(",
            "\n}\n",
            0x86a2_4cc4_f96d_d995,
        ),
        (
            COMPOSITION,
            "async function ownsConnection(",
            "\n}\n",
            0xd524_fbe8_ebc0_342c,
        ),
        (
            CONFIGURATION,
            "export function decideReplaceChannelPublicationSettings(",
            "export function decideRecordChannelMappingCandidates(",
            0x2109_75f8_6c9d_6d80,
        ),
        (
            CONFIGURATION,
            "export function decideChannelMappingReview(",
            "",
            0x4e51_da30_10bd_fbf9,
        ),
        (
            CONFIGURED,
            "export const channelPublicationConfigurationEventCodec",
            "\n};\n",
            0x6fe2_00a1_8c40_0eeb,
        ),
        (
            CONFIGURED,
            "export function assertChannelPublicationSettingsPayload(",
            "",
            0x56f7_97e8_9521_ba5a,
        ),
        (
            CANONICAL,
            "export function canonicalJson(",
            "",
            0x416a_5ad3_9dec_3d71,
        ),
        (
            SHIPPED,
            "export function validateShippedMessageTemplate(",
            "",
            0x14fe_a177_029d_3d53,
        ),
        (
            PUBLICATION_ROUTES,
            "function parseLimit(",
            "\n}\n",
            0xa841_ace1_b601_69ec,
        ),
        (
            PUBLICATION,
            "export async function listChannelPublicationConnections(",
            "\nexport type ListingFactRow",
            0x057b_f387_0eef_fb64,
        ),
        (
            PUBLICATION,
            "export async function readChannelMappingReviewQueue(",
            "\n}\n",
            0x0ba5_2b1e_bc49_91bf,
        ),
        (
            PUBLICATION,
            "export async function readSettings(",
            "\n}\n",
            0x0241_37ba_d1c4_95b6,
        ),
        (
            PUBLICATION,
            "function strings(",
            "\n}\n",
            0x38fd_d252_049c_aa6e,
        ),
        (
            PUBLICATION,
            "function encodeCursor(",
            "",
            0xaf31_082d_7234_0a59,
        ),
        (
            TCGPLAYER,
            "export const tcgplayerCompositionProfiles",
            "",
            0xfd13_fe2a_8664_b95e,
        ),
        (
            EBAY,
            "export const ebayCompositionProfiles",
            "\n}));\n",
            0x5bf8_e57e_d1db_80f2,
        ),
        (
            ATTENTION_ROUTES,
            "app.get(\"/:connectionId/attention\", async (c) => {",
            "\n  });\n",
            0x7f32_182f_1233_e619,
        ),
        (
            ATTENTION_ROUTES,
            "function routeError(",
            "",
            0xa3a3_9ba0_d686_eaa4,
        ),
        (
            ATTENTION_RUNTIME,
            "listOpenAttention: ",
            "\n",
            0x8f0d_c399_f21f_345a,
        ),
        (
            ATTENTION,
            "export async function readConnectionAttention(",
            "",
            0x857e_db5d_63aa_1a0d,
        ),
        (
            CONTRIBUTION,
            "const connectorContributionSql =",
            "",
            0xd49f_49db_1db3_959a,
        ),
        (
            CONTRIBUTIONS,
            "export async function readOrderAttentionBatch(",
            "\n}\n",
            0x3e2a_a29b_1a7e_6652,
        ),
        (
            MANUAL_ATTENTION,
            "export const manualAttentionQuerySql =",
            "",
            0xdefb_dd39_6291_aa8b,
        ),
        (
            HEALTH_STORE,
            "export function openHealthReasonGenerations(",
            "\n}\n",
            0x8f7e_f5a0_00ed_f458,
        ),
        (
            HEALTH_STORE,
            "export async function readAccountHealthSnapshots(",
            "\n}\n",
            0x6037_6cd9_75d6_09f5,
        ),
        (
            HEALTH_CODECS,
            "export function closed(",
            "export function decodeChannelHealthPolicy(",
            0x3e0e_0e8c_d9cf_398f,
        ),
        (
            HEALTH_CODECS,
            "export function decodeReasonGeneration(",
            "export function decodeChannelHealthRead(",
            0x5f3c_898e_1670_efef,
        ),
        (
            HEALTH_CONTRACTS,
            "export const channelHealthStates =",
            "export const channelHealthSources",
            0x9a49_fb1a_f8e3_f2bf,
        ),
        (
            LIVE_EXPORT,
            "export const liveExportUnknownReasons =",
            "] as const",
            0x442a_1b0a_1d65_85a3,
        ),
        (
            ORDER_PULL,
            "export const orderPullUnknownReasons =",
            "] as const",
            0xda8b_c1c5_fdd2_1160,
        ),
        (
            EARNINGS_ROUTES,
            "export function saleEarningsRoutes(",
            "",
            0x9be4_a9a9_f42e_47a1,
        ),
        (
            MONEY,
            "const MONEY_DECIMAL_PATTERN =",
            ";",
            0x10de_79bb_8316_2cf1,
        ),
        (
            MONEY,
            "function parseMoneyCents(",
            "\n}\n",
            0xddbe_4904_70d7_d78f,
        ),
        (
            EARNINGS,
            "export const earningsPeriods =",
            "",
            0xffe9_4905_dc81_99eb,
        ),
        (SOLD, "const shippedStatuses", "", 0x9959_7055_3fef_a862),
        (
            EARNED,
            "export const earningsParts =",
            "",
            0x40a4_75f9_46c1_d013,
        ),
        (STAMP, "const prefix =", "", 0x917f_eb52_da6a_fef0),
        (
            ORDER_CONTRACTS,
            "export function tcgplayerOrderLineIdentity(",
            "\n}\n",
            0xd79b_4d75_1cc6_ff55,
        ),
        (
            ORDER_CONTRACTS,
            "export function ambiguousLineIndexes(",
            "\n}\n",
            0x4822_35eb_d18b_08c3,
        ),
        (
            ORDER_POSTAGE,
            "export function postageShare(",
            "",
            0x80c5_090c_6e43_2cf4,
        ),
        (
            RECORD,
            "export function channelFulfillmentRecordId(",
            "\n}\n",
            0xad56_5e03_0496_c7b1,
        ),
        (
            LABELS,
            "function resolvedSubjectAuthoritySql(",
            "\n}\n",
            0x30f9_4669_3706_46a7,
        ),
        (
            LABELS,
            "export async function findPostageOperationsByDigests(",
            "\n}\n",
            0xd83c_6f98_a88e_8cb3,
        ),
        (
            LABELS,
            "export function channelLabelVoidDigest(",
            "\n}\n",
            0x45a8_a3c8_f18f_0b1c,
        ),
        (
            STOCK_COSTS,
            "const stockPrefix =",
            "",
            0x7a2b_22b9_e992_e85a,
        ),
        (STOCK_COST, "function layersOf(", "", 0x52c9_43af_1fa4_1f94),
        (
            SHIPPED_STOCK,
            "export async function readShippedOrderStock(",
            "",
            0xe8b0_afc6_cbc7_122e,
        ),
        (
            PAID_SALES,
            "export async function readPaidSales(",
            "",
            0x1a36_ba4f_c93c_f3b7,
        ),
        (
            CHARGES,
            "export async function readSaleCharges(",
            "",
            0x8eff_7959_eafe_7f14,
        ),
        (
            OWN_SALES,
            "export function createChaseSetsSalesReader(",
            "",
            0x08ce_9602_3b9c_e5d7,
        ),
        (
            STREAM,
            "export async function readCompleteStream(",
            "",
            0xd157_9ac6_9d8f_7d4a,
        ),
        (
            EPOCHS,
            "const connectionStream =",
            "\n/** Every Channels store.",
            0x72b8_fb07_c1ad_17d8,
        ),
        (
            EPOCHS,
            "export function createConnectionEpochs(",
            "\n}\n",
            0xff23_b6a7_be9a_2699,
        ),
        (
            EPOCHS,
            "export function createConnectionPersistence(",
            "\n}\n",
            0x5cea_da1c_fdc0_e0a9,
        ),
        (
            ROUTES,
            "app.post(\"/\", async (c) => {",
            "\n  });\n",
            0x4a80_8e50_5aad_693b,
        ),
        (
            ROUTES,
            "app.post(\"/:id/resume\", async (c) => {",
            "\n  });\n",
            0x0ba2_64e9_f098_13cd,
        ),
        (
            RUNTIME,
            "export function mapDeploymentEnvironment(",
            "\n}\n",
            0x9997_c5d4_5b7f_4960,
        ),
        (
            RUNTIME,
            "async function resolveSetup(",
            "\n  }\n",
            0xa44f_57c9_9cbf_4a0c,
        ),
        (
            RUNTIME,
            "async function guardSetup(",
            "\n  }\n",
            0x8559_ae39_be74_ba61,
        ),
        (
            RUNTIME,
            "connectChannel: async (",
            "\n    },\n",
            0x4df3_474b_bc64_1275,
        ),
        (
            RUNTIME,
            "resumeChannelConnection: async (",
            "\n    },\n",
            0xe217_185d_6494_4e08,
        ),
        (
            RUNTIME,
            "function storageLocationIsCurrent(",
            "\n}\n",
            0xa3ae_9189_7088_69ad,
        ),
        (
            POLICIES,
            "if (policyKey !== tcgplayerStagedImportPolicy.policyKey)",
            "\n    },\n",
            0xb2ea_ac14_a9b6_e3a7,
        ),
        (
            STAGED_IMPORT,
            "export function decodeTcgplayerStagedImportPolicyValue(",
            "",
            0xb5c4_5c89_6615_c954,
        ),
        (
            TCGPLAYER,
            "export const tcgplayerProviderDescriptors",
            "\n);\n",
            0x81d3_e7a5_668e_45ae,
        ),
        (
            SETTINGS,
            "export const DEPLOYMENT_ENVIRONMENTS",
            ";",
            0x8efc_cae4_cd7b_fc98,
        ),
        (
            SETTINGS,
            "export function getOptionalEnv(",
            "\n}\n",
            0x376d_e67e_2941_e939,
        ),
        (
            SETTINGS,
            "export function resolveEnumEnv<",
            "\n}\n",
            0x7179_1f86_0736_5972,
        ),
        (
            SETTINGS,
            "export function loadDeploymentEnvironment(",
            "\n}\n",
            0x381e_9e6b_4f37_b15a,
        ),
        (
            PLACES,
            "async function loadOwned(",
            "\n  }\n",
            0xa5eb_67f9_7e6f_7ad0,
        ),
        (
            PLACES,
            "async resolveStorageLocationAuthority(",
            "\n    },\n",
            0xccb5_a237_0263_daee,
        ),
        (
            PLACE,
            "export const evolveStorageLocation:",
            "\n};\n",
            0x3845_bbe9_9607_dc6d,
        ),
        (
            ATTENTION_ROUTES,
            "app.post(\"/:connectionId/attention/resolve\", async (c) => {",
            "\n  });\n",
            0x43c4_5bb2_bc92_8af7,
        ),
        (
            ATTENTION_RUNTIME,
            "async resolveAttention(",
            "\n    },\n",
            0x279f_56b8_1b50_2f2d,
        ),
        (
            LIFECYCLE,
            "export async function recordAttentionHealthTransition(",
            "",
            0x0f38_636b_af77_9eff,
        ),
        (
            ATTENTION_CODECS,
            "export function decodeChannelAttentionResolve(",
            "\n}\n",
            0x637b_becc_c44c_a3cd,
        ),
        (
            ATTENTION_CODECS,
            "export function decodeChannelAttentionFact(",
            "\n}\n",
            0x958f_225a_a462_096f,
        ),
        (
            HEALTH_RUNTIME,
            "async function transact<T>(",
            "\n  }\n",
            0x2d15_eb53_51c1_d4ae,
        ),
        (
            HEALTH_RUNTIME,
            "async function publish(",
            "\n  }\n",
            0x692b_d86c_ebe7_c429,
        ),
        (
            HEALTH_RUNTIME,
            "async listOpenReasonGenerations(",
            "\n    },\n",
            0xf298_bfc7_6dd9_0787,
        ),
        (
            HEALTH_POLICY,
            "export async function resolveChannelHealthPolicy(",
            "",
            0x5ad3_fefa_f28e_3fa1,
        ),
        (
            MANUAL_ROUTES,
            "app.post(\"/:connectionId/manual-sync/runs/:runId/upload-attempt\"",
            "\n  );\n",
            0xf3bb_29c4_659c_c650,
        ),
        (
            MANUAL_ROUTES,
            "app.post(\"/:connectionId/manual-sync/ingest\"",
            "\n  );\n",
            0x56ff_bca4_5176_ca68,
        ),
        (
            MANUAL_ROUTES,
            "async function execute(",
            "\n}\n",
            0xd9d5_a5e9_5ff2_4858,
        ),
        (
            MANUAL_ROUTES,
            "async function readUpload(",
            "\n}\n",
            0x0669_76a5_d407_ae64,
        ),
        (
            MANUAL_ROUTES,
            "async function readBoundedBody(",
            "\n}\n",
            0x75d1_9455_4431_8b37,
        ),
        (
            MANUAL_ROUTES,
            "async function readClosedJson(",
            "\n}\n",
            0x5f2a_2392_97f6_3d0e,
        ),
        (
            MANUAL_ROUTES,
            "function safeRevision(",
            "\n}\n",
            0x878e_0bf2_dbfe_a217,
        ),
        (
            MANUAL_ROUTES,
            "function requiredText(",
            "\n}\n",
            0x1dad_c431_9823_1191,
        ),
        (
            MANUAL_ROUTES,
            "function errorBody(",
            "\n}\n",
            0x6483_d248_7e95_b5bb,
        ),
        (
            MANUAL_ROUTES,
            "function notFound(",
            "\n}\n",
            0x5540_9e2d_23b8_0bf0,
        ),
        (
            MANUAL,
            "async function authorize(",
            "\n  }\n",
            0x3350_3e03_e851_99f7,
        ),
        (
            MANUAL,
            "async function authorizeRun(",
            "\n  }\n",
            0x6146_d427_e67f_8933,
        ),
        (
            MANUAL,
            "recordUploadAttempt: async (input, context) => {",
            "\n    },\n",
            0x4cd8_75e6_132f_ab59,
        ),
        (
            MANUAL,
            "ingest: async (input) => {",
            "\n    },\n",
            0xea96_21a1_529b_eac7,
        ),
        (
            MANUAL,
            "function assertManualRunAction(",
            "",
            0x8c60_f7f1_7df2_492e,
        ),
        (
            MANUAL_ROUTES,
            "app.post(\"/:connectionId/manual-sync/runs/:runId/release\"",
            "app.post(\"/:connectionId/manual-sync/runs/:runId/upload-attempt\"",
            0xaca9_3850_375d_e923,
        ),
        (
            MANUAL_ROUTES,
            "app.post(\"/:connectionId/manual-sync/runs/:runId/verify\"",
            "\n  );\n",
            0xae15_b153_29c7_af00,
        ),
        (
            MANUAL_ROUTES,
            "async function runFence(",
            "\n}\n",
            0xad19_7275_e1cf_e30b,
        ),
        (
            MANUAL_ROUTES,
            "function requiredRevision(",
            "\n}\n",
            0x5530_ee6b_6236_43aa,
        ),
        (
            MANUAL_ROUTES,
            "function parseImportSummary(",
            "\n}\n",
            0xdff7_932e_1402_a464,
        ),
        (
            MANUAL_ROUTES,
            "async function hasEmptyBody(",
            "\n}\n",
            0x5439_15e7_08dd_7882,
        ),
        (
            MANUAL,
            "release: async (input, context) => {",
            "\n    },\n",
            0x63ef_f2f5_9c4a_3bbb,
        ),
        (
            MANUAL,
            "recordValidationCancellation: async (input, context) => {",
            "\n    },\n",
            0xed89_d76b_8f82_38b0,
        ),
        (
            MANUAL,
            "verify: async (input, context) => {",
            "\n    },\n",
            0x540f_15c9_610a_31c5,
        ),
        (
            MANUAL,
            "async function putListingsBack(",
            "\n}\n",
            0x3507_22ab_7ad9_2b7d,
        ),
        (
            MANUAL,
            "async function offerListingsBack(",
            "\n}\n",
            0x1f3e_a9e0_f0c7_c1da,
        ),
        (
            RUNS,
            "releaseRun: (input, context) => {",
            "\n    },\n",
            0x7f88_3f5e_18fe_55ac,
        ),
        (
            RUNS,
            "recordValidationCancellation: (input, context) => {",
            "\n    },\n",
            0x422e_0cac_7fba_5540,
        ),
        (
            RUNS,
            "verifyRun: async (input, context) => {",
            "\n    },\n",
            0xcc91_999f_5b3b_8877,
        ),
        (
            RUNS,
            "async function reportTerminalRun(",
            "\n}\n",
            0x15d0_efab_0f7c_daa9,
        ),
        (
            RUNS,
            "async function readSnapshotById(",
            "\n}\n",
            0x552c_b453_f622_c0f7,
        ),
        (
            RUN_QUERIES,
            "async function readSnapshotRows(",
            "\n}\n",
            0xea93_2abe_7f23_9d43,
        ),
        (
            RUN_LIFECYCLE,
            "export function applicationMatchesSnapshot(",
            "\n}\n",
            0xe22b_2738_bfe9_8d4c,
        ),
        (
            RUN_LIFECYCLE,
            "export function applicationMatchesImportSummary(",
            "\n}\n",
            0xd0a1_c0b7_5f62_9f0f,
        ),
        (
            RUN_VALIDATION,
            "export function assertTcgplayerImportSummary(",
            "\n}\n",
            0x967c_2f01_8139_fcea,
        ),
        (
            MANUAL_FILE,
            "export function inspectTcgplayerExportBytes(",
            "",
            0x5443_486a_6c64_4181,
        ),
        (
            MANUAL_CONTRACTS,
            "export const manualSyncIngestContract =",
            "\n} as const);\n",
            0xc5de_ef15_6f83_7784,
        ),
        (
            CSV,
            "export function parseTcgplayerFullExport(",
            "export function serializeCsv(",
            0x8196_3f98_dd02_2e8e,
        ),
        (CSV, "function arraysEqual(", "", 0x796e_30ba_1aa1_4022),
        (
            RUNS,
            "const ingestTcgplayerExportSnapshot = async (",
            "\n  };\n",
            0xd7a9_fa5d_947c_6ab6,
        ),
        (
            RUNS,
            "const transition = async (",
            "\n  };\n",
            0xe737_0484_fe57_9db7,
        ),
        (
            RUNS,
            "recordUploadAttempt: (input, context) => {",
            "\n    },\n",
            0xc84e_3fa6_1dfc_d9b7,
        ),
        (
            RUNS,
            "export async function persistTcgplayerExportSnapshot(",
            "\n}\n",
            0x667e_a0a1_4a36_3d50,
        ),
        (
            RUNS,
            "function assertRunFence(",
            "\n}\n",
            0xa3e5_f2a5_2c8c_3d24,
        ),
        (
            RUNS,
            "async function readSchemaPin(",
            "\n}\n",
            0xb80b_6544_45e2_3cb7,
        ),
        (
            RUNS,
            "async function appendRunEvent(",
            "\n}\n",
            0xc221_aadd_681d_7c92,
        ),
        (RUNS, "function sameHeader(", "", 0x95fe_a020_625d_a307),
        (
            RUN_QUERIES,
            "export async function readRun(",
            "\n}\n",
            0x4719_61f1_3b7a_5ada,
        ),
        (
            RUN_QUERIES,
            "async function mapRun(",
            "",
            0x607f_05e0_9fe2_03ef,
        ),
        (
            RUN_LIFECYCLE,
            "export const channelSyncRunTransitions:",
            "export function deriveClaimedOperationOutcomes(",
            0x2778_00f3_7dbb_19dd,
        ),
        (
            RUN_VALIDATION,
            "export function assertTimezoneInstant(",
            "\n}\n",
            0x3087_cdb6_97ff_22b3,
        ),
        (
            RUN_VALIDATION,
            "export function assertBoundedText(",
            "\n}\n",
            0x876e_f295_6328_ed95,
        ),
        (
            STOCK,
            "export const tcgplayerLiveExportHeader =",
            "] as const;\n",
            0x8614_4344_2589_3414,
        ),
        (
            STOCK,
            "export function isTcgplayerCustomListingId(",
            "",
            0x862e_850b_cdfe_e8d9,
        ),
        (
            MANUAL_ROUTES,
            "app.post(\"/:connectionId/manual-sync/runs/:runId/download\"",
            "\n  });\n",
            0xa896_4d4f_c38b_f29a,
        ),
        (
            MANUAL_ROUTES,
            "app.post(\"/:connectionId/manual-sync/runs/:runId/retry-clamp\"",
            "\n",
            0xfa4a_d86f_72d0_77e8,
        ),
        (
            MANUAL,
            "claimAndDownload: async (input, context) => {",
            "\n    },\n",
            0x471c_894a_7d01_057a,
        ),
        (
            MANUAL,
            "retryClamp: async (input, context) => {",
            "\n    },\n",
            0xfb3b_b998_fab9_b864,
        ),
        (
            MANUAL,
            "async function pauseRunListings(",
            "\n}\n",
            0x25b1_27c6_fa78_e26c,
        ),
        (
            MANUAL,
            "async function reopenEndedRun(",
            "\n}\n",
            0x08cc_ab6b_051d_6e32,
        ),
        (
            MANUAL,
            "async function readRunHeader(",
            "\n}\n",
            0x5170_159a_5022_dea2,
        ),
        (
            MANUAL,
            "async function recordClampStatus(",
            "\n}\n",
            0x832c_059d_9e2d_35db,
        ),
        (
            RUNS,
            "claimRun: (input, context) => {",
            "\n    },\n",
            0xbe5f_1ef3_d433_edc5,
        ),
        (
            COMPOSING,
            "export function planStagedImportBatches(",
            "\n}\n",
            0xa6aa_3a8e_9956_a54d,
        ),
        (
            CSV,
            "export function serializeCsv(",
            "\n}\n",
            0x6c1f_5e57_5038_2ad6,
        ),
        (
            CSV,
            "function quoteCsvField(",
            "\n}\n",
            0x6972_fbcb_7de0_394c,
        ),
        (
            MANUAL_ROUTES,
            "app.get(\"/:connectionId/manual-sync\"",
            "\n  });\n",
            0x355f_64cb_364d_a4c7,
        ),
        (
            MANUAL_ROUTES,
            "app.post(\"/:connectionId/manual-sync/resume-listings\"",
            "\n  );\n",
            0x8bc5_6b6d_356d_a64c,
        ),
        (
            MANUAL,
            "async function readPanel(",
            "\n  }\n",
            0xc14b_39c2_3585_3156,
        ),
        (
            MANUAL,
            "resumeListings: async (input, context) => {",
            "\n    },\n",
            0x37d7_bc0d_3172_3de8,
        ),
        (
            MANUAL,
            "async function buildPanel(",
            "\n}\n",
            0x5c22_378e_7326_9cfa,
        ),
        (
            MANUAL,
            "async function readInboundCoverage(",
            "\n}\n",
            0x8737_0db1_a7b5_28d8,
        ),
        (
            MANUAL,
            "async function readVerificationCandidate(",
            "\n}\n",
            0xd0d4_66d0_9d78_2e5c,
        ),
        (
            MANUAL,
            "async function readAttentionReason(",
            "\n}\n",
            0xca5d_f4ae_6747_b294,
        ),
        (
            MANUAL_CONTRACTS,
            "export function resolveManualSyncActions(",
            "\n}\n",
            0x907f_8222_57e6_0270,
        ),
        (
            STAGED_STATUS,
            "export function deriveSellerStagedStatus(",
            "",
            0xfcf2_219b_6741_a5b1,
        ),
        (
            INBOUND,
            "export function resolveChannelInboundCoverage(",
            "\n}\n",
            0x17e8_c3d1_bda8_ffea,
        ),
        (
            FEED,
            "async function transact<",
            "\n  }\n",
            0x0593_c710_3cec_9632,
        ),
        (
            FEED,
            "async function close(",
            "\n  }\n",
            0x49ae_1bab_34ef_c4a6,
        ),
        (
            FEED,
            "async function readAuthorityLocked(",
            "\n  }\n",
            0x61a8_33aa_f795_6205,
        ),
        (
            FEED,
            "async function readAuthority(input: ConnectionQuery)",
            "\n  }\n",
            0xff13_5f23_52fe_4acd,
        ),
        (
            GRANTS,
            "  function grant(row: GrantRow)",
            "\n  }\n",
            0x4cff_5ae4_db03_2fa7,
        ),
        (
            GRANTS,
            "async function readGrant(",
            "\n  }\n",
            0xba55_1c07_170f_7d03,
        ),
        (
            MANUAL_ROUTES,
            "app.post(\"/:connectionId/manual-sync/compose\"",
            "\n  });\n",
            0x6e5a_e5ef_3576_58d1,
        ),
        (
            MANUAL,
            "compose: async (input, context) => {",
            "\n    },\n",
            0xe667_ecea_46a8_91bf,
        ),
        (
            MANUAL_POLICY,
            "export function decodeTcgplayerManualClaimLeasePolicyValue(",
            "",
            0x6724_3f29_6f08_1e17,
        ),
        (
            RUNS,
            "const composeTcgplayerSyncRun = async (",
            "\n  };\n",
            0x81d4_7be5_64cb_54a3,
        ),
        (
            RUNS,
            "function validateComposeInput(",
            "\n}\n",
            0xcc7f_8e84_dd61_afca,
        ),
        (
            RUNS,
            "async function assertFreshBasis(",
            "\n}\n",
            0xb526_85b3_b701_9590,
        ),
        (
            RUNS,
            "async function readEnvironment(",
            "\n}\n",
            0x6529_093b_be75_a29d,
        ),
        (
            RUNS,
            "async function readNextRunSequence(",
            "\n}\n",
            0xbb4f_a7e7_c5b1_e526,
        ),
        (
            RUN_QUERIES,
            "export async function readSnapshotRowsById(",
            "\n}\n",
            0x353e_ae0e_8183_b14f,
        ),
        (
            RUN_QUERIES,
            "export async function readTcgplayerExternalListingIds(",
            "\n}\n",
            0x016a_e176_0ec1_5ab9,
        ),
        (
            RUN_VALIDATION,
            "export function canonicalManualClaimLeasePolicySnapshotDigest(",
            "\n}\n",
            0xf00d_8e9e_cac5_6fd8,
        ),
        (
            COMPOSING,
            "export function composeTcgplayerReservation(",
            "\n}\n",
            0x46e8_a2c5_a831_8990,
        ),
        (
            COMPOSING,
            "export function linkedTcgplayerExternalKeys(",
            "",
            0x95ce_3c03_f8d1_7d3b,
        ),
        (
            CSV,
            "export function formatTcgplayerMinorUnits(",
            "\n}\n",
            0x1526_91a9_ce90_05ba,
        ),
        (
            OUTBOUND,
            "  orders: OrdersToRead = { raisesWait: false, unseenWaits: false },",
            "\n}\n",
            0xe0ec_7270_f624_aaf1,
        ),
        (
            OUTBOUND,
            "async function readConnection(",
            "\n}\n",
            0xcf7e_5d95_6042_62b1,
        ),
        (
            EBAY_RUNTIME,
            "const issuedHere =",
            "\n",
            0x35a6_4ced_6699_c427,
        ),
        (
            EBAY_RUNTIME,
            "async function revokeDisconnectedGrant(",
            "\n  }\n",
            0x9b84_794d_b21b_29d0,
        ),
        (
            EBAY_RUNTIME,
            "async function withSellerSetupCredential<",
            "\n  }\n",
            0x4dcc_35f1_c30f_3a08,
        ),
        (
            EBAY_RUNTIME,
            "credentialAuthority: {",
            "\n    },\n",
            0x9d94_01d7_2389_71f2,
        ),
        (
            EBAY_RUNTIME,
            "async disconnectEffect(",
            "\n    },\n",
            0xa421_d164_98f5_5a4b,
        ),
        (
            EBAY_SETTINGS,
            "export const ebaySetupDeclaration =",
            "\n});\n",
            0x77d3_11de_ffd3_cf42,
        ),
        (
            EBAY_SETUP,
            "export async function readSetupSelection(",
            "",
            0xdbc5_e637_4e0f_a3e5,
        ),
        (
            POLICIES,
            "if ([\"ebay.fulfillment\"",
            "\n      }\n",
            0x63c9_108c_e9ec_4a41,
        ),
        (
            INDEX,
            "        setupResolver: {",
            "\n        },\n",
            0x63a9_6107_fbd9_009b,
        ),
        (
            INDEX,
            "credentialAuthority: ports.credentialAuthority",
            ",\n",
            0x3f88_323d_39dd_45ea,
        ),
        (
            INDEX,
            "const readAdditionalOutboundHold: OutboundSyncRuntimeDependencies[",
            "\n    };\n",
            0x1cc9_38a0_b138_648a,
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

/// What a template says between the parts it fills in, from the first one at or after `from`.
fn template(source: &str, from: &str) -> Vec<String> {
    let text = part(source, from, "");
    let mut pieces = vec![String::new()];
    let mut depth = 0;
    let mut chars = text.split_once('`').unwrap().1.chars().peekable();
    while let Some(next) = chars.next() {
        match next {
            '$' if depth == 0 && chars.peek() == Some(&'{') => {
                chars.next();
                depth = 1;
                pieces.push(String::new());
            }
            '{' if depth > 0 => depth += 1,
            '}' if depth > 0 => depth -= 1,
            '`' if depth == 0 => return pieces,
            '\\' if depth == 0 => panic!("an escape in {from}"),
            _ if depth == 0 => pieces.last_mut().unwrap().push(next),
            _ => {}
        }
    }
    panic!("no end of {from}")
}

/// Each statement is the TypeScript's own. What that one fills in is pinned above.
#[test]
fn a_statement_is_the_typescript_ones() {
    let statements = [
        (
            connections::LIST,
            QUERIES,
            "const result = await db.query<ChannelConnectionRow>(\n    `SELECT ${columns}\n     FROM channel_connections\n     WHERE account_id = $1\n       AND",
        ),
        (
            connections::AFTER,
            QUERIES,
            "const result = await db.query<ChannelConnectionRow>(\n    `SELECT ${columns}\n     FROM channel_connections\n     WHERE account_id = $1\n       AND",
        ),
        (
            connections::ONE,
            QUERIES,
            "const result = await db.query<ChannelConnectionRow>(\n    `SELECT ${columns}\n     FROM channel_connections\n     WHERE account_id = $1 AND",
        ),
        (drift::DETAIL, DETAIL, "const source = await pool.query<{"),
        (
            differences::COMPARED,
            DIFFERENCES,
            "const source = await db.query<{",
        ),
        (
            differences::EDITS,
            DIFFERENCES,
            "const listings = await db.query<{",
        ),
        (
            ebay::COMPARED,
            LOOKS,
            "db.query<{ comparedAt: Date | null; incomplete: boolean }>(",
        ),
        (
            ebay::OPEN,
            LOOKS,
            "      wanted: EbayListingValues;\n    }\n  >(",
        ),
        (
            ebay::ENDED,
            LOOKS,
            "Readonly<{ listingId: string; endedAt: Date }>\n  >(",
        ),
        (
            answers::ebay::FOUND,
            LOOKS,
            "db.query<EbayListingKey & { answer: ",
        ),
        (
            answers::ebay::LISTED,
            LOOKS,
            "const { rows } = await db.query<LookRow>(",
        ),
        (
            answers::ebay::ANSWER,
            LOOKS,
            "const { rowCount } = await db.query(",
        ),
        (
            answers::sending::EXPECTED,
            DRIFT_SOURCE,
            "    `SELECT link.connection_id,listing.account_id",
        ),
        (
            holds::STAGED,
            HOLDS,
            "const result = await db.query<{ reason: string;",
        ),
        (
            holds::RAISES,
            HOLDS,
            "const waiting = await db.query<{ connection_id: string;",
        ),
        (holds::READING, RAISE, "await db.query<{ enabled: boolean;"),
        (
            holds::UNRECORDED,
            RAISE,
            "await db.query<{ sku: string | null }>(",
        ),
        (
            holds::UNCONFIRMED,
            UNCONFIRMED,
            "const { rows } = await db.query<UnconfirmedHold>(",
        ),
        (
            operations::LOG,
            SYNC,
            "db.query<OperationRow>(\n      `SELECT ${qualifiedOperationColumns()}",
        ),
        (
            operations::LOG_AFTER,
            SYNC,
            "db.query<OperationRow>(\n      `SELECT ${qualifiedOperationColumns()}",
        ),
        (
            operations::TOTAL,
            SYNC,
            "db.query<{ total: number | string }>(",
        ),
        (
            operations::SUMMARY,
            SYNC,
            "const result = await db.query<SummaryRow>(",
        ),
        (
            attention::WAITING,
            ATTENTION,
            "connectionId === null\n      ? `",
        ),
        (
            attention::ONE,
            ATTENTION,
            ": `SELECT connection_id FROM channel_connections WHERE",
        ),
        (
            attention::ANSWERED,
            ATTENTION,
            "          drift_observed_at: Date | string | null;\n        }>(",
        ),
        (
            attention::MANUAL,
            MANUAL_ATTENTION,
            "    observed_at: string | Date;\n  }>(",
        ),
        (
            attention::HEALTH,
            HEALTH_STORE,
            "db.query<{ connection_id: string; snapshot: unknown }>(",
        ),
        (
            attention::ORDERS,
            CONTRIBUTIONS,
            "items: OrderRow[]; total: number }>(",
        ),
        (
            attention::CONNECTOR,
            CONTRIBUTION,
            "const connectorContributionSql =",
        ),
        (
            earnings::CONNECTIONS,
            SOLD,
            "db.query<{ connection_id: string; provider_key: SaleChannel }>(",
        ),
        (
            earnings::HISTORY,
            SOLD,
            "db.query<{ facts: HistoricalOrder }>(",
        ),
        (earnings::LINES, SOLD, "db.query<LineRow>("),
        (earnings::EBAY, SOLD, "db.query<EbayRow>("),
        (earnings::MOVED, STOCK_COSTS, "db.query<EventRow>("),
        (earnings::LABELS, ORDER_POSTAGE, "db.query<LabelRow>("),
        (earnings::PAID, PAID_SALES, "db.query<PaidSaleRow>("),
        (
            earnings::REFUNDS,
            CHARGES,
            "db.query<{ order_id: string; cents: number }>(",
        ),
        (
            earnings::POSTAGE,
            CHARGES,
            "db.query<{ order_id: string; cents: number | null }>(",
        ),
        (
            earnings::SHIPPED,
            SHIPPED_STOCK,
            "db.query<{ order_id: string; item_id: string; event_id: string; quantity: number }>(",
        ),
        (sales::READING, SALES, "await db.query<SalesReadingRow>("),
        (sales::CUTOFF, SALES, "await db.query<AbsorptionRow>("),
        (sales::CHECK, ORDERS, "    to_check: number;\n  }>("),
        (
            sales::NAMES,
            ORDERS,
            "    inventory_item_id: string | null;\n  }>(",
        ),
        (history::SCAN, HISTORY, "await db.query<Status>("),
        (
            history::COUNT,
            HISTORY,
            "await db.query<{ count: string }>(",
        ),
        (
            history::PAGE,
            HISTORY,
            "revision: number; source: string }>(",
        ),
        (coverage::COVERAGE, COVERAGE, "latest: Date | null }>("),
        (
            publication::CONNECTIONS,
            PUBLICATION,
            "    review_count: string | number;\n  }>(",
        ),
        (
            publication::SETTINGS,
            PUBLICATION,
            "    price_increase_percent: number | null;\n  }>(",
        ),
        (
            publication::MESSAGE,
            PUBLICATION,
            "    template: string;\n  }>(",
        ),
        (
            publication::MAPPINGS,
            PUBLICATION,
            "    total: string | number;\n  }>(\n    `WITH queue",
        ),
        (
            publication::BLOCKED,
            PUBLICATION,
            "    total: string | number;\n  }>(\n    `SELECT link.listing_id",
        ),
        (
            publication::WRITTEN,
            PUBLICATION,
            "const version = await db.query<{",
        ),
    ];
    for (statement, source, from) in statements {
        // node-postgres gives the server a parameter without its type, this host as text.
        let told = match from.contains("SummaryRow") {
            true => statement.replace("::timestamptz", ""),
            false => statement
                .replace("days => $2::int)", "days => $2)")
                .replace("due_at>$2::timestamptz", "due_at>$2"),
        };
        let pieces = template(source, from);
        let (first, rest) = pieces.split_first().unwrap();
        let mut left = told.strip_prefix(first.as_str()).expect(from);
        if let Some((last, between)) = rest.split_last() {
            for piece in between {
                left = left.split_once(piece.as_str()).expect(from).1;
            }
            assert!(left.ends_with(last.as_str()), "{from}");
        } else {
            assert_eq!(left, "", "{from}");
        }
    }
}

/// What fills in the one that finds the connections of an account.
#[test]
fn what_waits_on_a_connection_is_the_typescript_ones() {
    for from in ["const openHealthSql =", "const openListingDriftSql ="] {
        let mut left = attention::WAITING;
        for piece in template(ATTENTION, from) {
            left = left.split_once(piece.as_str()).expect(from).1;
        }
    }
    let given = ["critical", "warning", "info"]
        .map(|severity| format!("          SELLER_ATTENTION_SEVERITY_RANK.{severity},\n"));
    assert!(ATTENTION.replace('\r', "").contains(&given.concat()));
}

/// Each statement of a change is the TypeScript's own too. That one gives the server no type for a time.
#[test]
fn a_change_is_the_typescript_ones() {
    use sale_changes::{AGAIN, ANSWERED, BUSY, CONSUMER, EXPORTED, LISTED, LOCK, OFF, ON, OWNED};
    use sale_changes::{RECORDED, STATUS};
    let of_sales = [LOCK, STATUS, OFF, EXPORTED, ON, AGAIN, LISTED].map(|sql| (sql, SALES));
    let of_orders = [OWNED, CONSUMER, BUSY, ANSWERED, RECORDED].map(|sql| (sql, ORDERS));
    let of_drift = {
        use answers::statements::{
            ANSWER, ANSWERED, FIRST, FOUND, KEEP, KEPT, OPEN, RESTORE, SENT, STILL_WANTED,
        };
        [
            ANSWER,
            ANSWERED,
            FIRST,
            FOUND,
            KEEP,
            KEPT,
            OPEN,
            RESTORE,
            SENT,
            STILL_WANTED,
        ]
        .map(|sql| (sql, DRIFT_RUNTIME))
    };
    let of_others = [
        (answers::statements::CONNECTION, DRIFT_SOURCE),
        (answers::statements::TOLD, DRIFT_QUERIES),
        (answers::ebay::SEEN, LOOKS),
    ];
    let of_channels = {
        use answers::sending::{CURRENT, LANE, LANE_LOCK, LATEST};
        [CURRENT, LANE, LANE_LOCK, LATEST].map(|sql| (sql, OUTBOUND))
    };
    let of_files = {
        use history::upload::{COUNTED, RECEIPT, TAKEN};
        [COUNTED, RECEIPT, TAKEN].map(|sql| (sql, HISTORY_STORE))
    };
    let of_sellers = {
        use history::upload::{CLOSED, SELLER};
        [CLOSED, SELLER].map(|sql| (sql, SELLERS))
    };
    let of_connections = [
        (closing::FIRST, EPOCHS),
        (connections::ENDED, SELLERS),
        (attention::HELD, HEALTH_STORE),
        (attention::STANDS, ATTENTION_RUNTIME),
    ];
    let of_ends = {
        use manual::{LATEST, NEEDLESS, PAUSE, PAUSED, RECORD, STATUS};
        [LATEST, NEEDLESS, PAUSE, PAUSED, RECORD, STATUS].map(|sql| (sql, MANUAL))
    };
    let of_runs = {
        use manual::{ENDED, FRESH, HELD, LOCK, NEXT, OUTSTANDING, PIN, ROWS, SEQUENCE, SNAPSHOT};
        [
            ENDED,
            FRESH,
            HELD,
            LOCK,
            NEXT,
            OUTSTANDING,
            PIN,
            ROWS,
            SEQUENCE,
            SNAPSHOT,
        ]
        .map(|sql| (sql, RUNS))
    };
    let of_drift = of_drift.into_iter().chain(of_others).chain(of_channels);
    let of_drift = of_drift.chain(of_connections);
    let of_sales = of_sales.into_iter().chain(of_orders);
    let of_sales = of_sales.chain(of_files).chain(of_sellers);
    let of_queries = [manual::LINKS, manual::RUN].map(|sql| (sql, RUN_QUERIES));
    let of_sales = of_sales.chain(of_runs).chain(of_queries);
    let of_sales = of_sales.chain(of_ends);
    for (statement, source) in of_sales.chain(of_drift) {
        let told = statement.replace("::timestamptz", "").replace("::uuid", "");
        let source = source.replace('\r', "");
        let is_there = ['`', '"'].map(|quote| source.contains(&format!("{quote}{told}{quote}")));
        assert!(is_there.contains(&true), "{told}");
    }
}

/// What is queued is told as it is stored, which nobody asks for here.
#[test]
fn what_is_queued_is_the_typescript_ones() {
    use answers::sending::{REPAIR, REPUSH};
    let source = OUTBOUND.replace('\r', "");
    for statement in [REPAIR, REPUSH] {
        let told = statement.replace("::timestamptz", "");
        let told = format!("`{told}\n           RETURNING ${{operationColumns}}`");
        assert!(source.contains(&told), "{told}");
    }
}

/// What ends a seller's grant at eBay asks the TypeScript's statements, under the same lease.
#[test]
fn a_revocation_is_the_typescript_one() {
    use chase_sets_channels_ebay::lease;
    use connections::revoking::{BOUND, ENDED};
    for statement in [BOUND, ENDED] {
        let told = statement.replace("::text::timestamptz", "");
        assert!(EBAY_RUNTIME.contains(&format!("\"{told}\"")), "{told}");
    }
    let key = lease::revocation("${bindingId}");
    assert!(EBAY_RUNTIME.contains(&format!("=> `{key}`;")));
    assert!(lease::TAKE.contains("channels_ebay_account_deletion_leases"));
}

/// The two that ask for runs that hold listings paused share what they read them from.
#[test]
fn the_runs_that_hold_listings_are_the_typescript_ones() {
    let from = template(MANUAL, "const endedRunsHoldingListingsSql =");
    let [from] = from.as_slice() else {
        panic!("it fills nothing in")
    };
    let holding = format!("SELECT held.run_id {from} ORDER BY held.run_id");
    assert_eq!(holding, manual::HOLDING);
    assert_eq!(format!("SELECT 1 {from} LIMIT 1"), manual::ANY);
    // This one gives the server a time's type.
    assert!(
        MANUAL
            .replace('\r', "")
            .contains(&format!("`{}`", manual::CANDIDATE))
    );
    let reopened = format!("`{} RETURNING run_id`", manual::REOPEN);
    assert!(MANUAL.replace('\r', "").contains(&reopened));
    for told in [
        "`SELECT held.run_id ${endedRunsHoldingListingsSql} ORDER BY held.run_id`",
        "`SELECT 1 ${endedRunsHoldingListingsSql} LIMIT 1`",
    ] {
        assert!(MANUAL.contains(told), "{told}");
    }
}

/// Who only looks at a pairing and its grant locks neither, and asks for no secret of them.
#[test]
fn a_pairing_is_read_as_the_typescript_reads_it() {
    let flat = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
    for (sql, source, after) in [
        (inbound::LAST, FEED, " FOR UPDATE`"),
        (inbound::GRANT, GRANTS, "\""),
    ] {
        let (_, from) = sql.split_once(" FROM ").unwrap();
        let told = format!("SELECT * FROM {}{after}", flat(from));
        assert!(flat(source).contains(&told), "{told}");
    }
}

/// The one before a change locks it, and is otherwise the one before a look.
#[test]
fn what_a_file_has_to_look_like_is_read_as_the_typescript_reads_it() {
    let told = template(RUNS, "async function readSchemaPin(");
    assert_eq!(told, [manual::PINNED, ""]);
    assert!(RUNS.contains("${lock ? \" FOR UPDATE\" : \"\"}`"));
}

/// The texts of a constant that is a list of them.
fn members<'a>(source: &'a str, name: &str) -> Vec<&'a str> {
    let (_, rest) = source
        .split_once(&format!("export const {name} = ["))
        .expect(name);
    let (list, _) = rest.split_once(']').unwrap();
    list.split('"').skip(1).step_by(2).collect()
}

#[test]
fn a_list_of_words_is_the_typescript_ones() {
    let states = members(HEALTH_CONTRACTS, "channelHealthStates");
    assert_eq!(states, attention::STATES);
    let (_, states) = RUN_CONTRACTS
        .split_once("export const channelSyncRunStates = [")
        .unwrap();
    let states = states.split_once(']').unwrap().0.split('"');
    let states: Vec<&str> = states.skip(1).step_by(2).collect();
    assert!(RUN_CONTRACTS.contains("channelSyncRunStates.slice(4)"));
    assert_eq!(states[4..], manual::ENDS);
    let export = members(LIVE_EXPORT, "liveExportUnknownReasons");
    assert_eq!(export, attention::EXPORT);
    let pull = members(ORDER_PULL, "orderPullUnknownReasons");
    assert_eq!(pull, attention::PULL);
    let mut resolutions = members(ATTENTION_CONTRACTS, "channelAttentionResolutions");
    // The workers alone say that something has mended itself.
    resolutions.retain(|resolution| *resolution != "recovered-automatically");
    assert_eq!(resolutions, attention::RESOLUTIONS);
    let dimensions = members(COMPOSED, "channelMappingDimensions");
    assert_eq!(dimensions, configuration::DIMENSIONS);
    let tiers = members(COMPOSED, "channelMappingConfidenceTiers");
    assert_eq!(tiers, configuration::history::TIERS);
    let statuses = members(COMPOSED, "channelMappingReviewStatuses");
    assert_eq!(statuses, configuration::history::STATUSES);
    let (_, header) = STOCK
        .split_once("export const tcgplayerLiveExportHeader = [")
        .unwrap();
    let header = header.split_once(']').unwrap().0.split('"');
    let header: Vec<&str> = header.skip(1).step_by(2).collect();
    assert_eq!(header, manual::LIVE);
    let (_, staged) = TCGPLAYER.split_once("requiredColumns: [").unwrap();
    let staged = staged.split_once(']').unwrap().0.split('"');
    let staged: Vec<&str> = staged.skip(1).step_by(2).collect();
    assert_eq!(staged, manual::STAGED);
}

/// The value of a constant that is a single text.
fn constant<'a>(source: &'a str, name: &str) -> &'a str {
    let (_, rest) = source.split_once(&format!("{name} = ")).expect(name);
    rest.trim_start().split('"').nth(1).unwrap()
}

#[test]
fn a_constant_is_the_typescript_ones() {
    let pull = constant(ORDER_CONTRACTS, "export const historyAbsorptionPullId");
    assert_eq!(pull, sales::PULL);
    let shipped = constant(SHIPPED, "export const defaultShippedMessageTemplate");
    assert_eq!(shipped, publication::SHIPPED);
    let portal = constant(HOLD, "export const tcgplayerSellerPortalUrl");
    assert_eq!(portal, sales::SITE);
    let most = configuration::history::MOST_INCREASE;
    assert!(INCREASE.contains(&format!("MAX_PRICE_INCREASE_PERCENT = {most};")));
    let longest = configuration::history::LONGEST_MESSAGE;
    assert!(SHIPPED.contains(&format!("shippedMessageMaxLength = {longest};")));
    assert!(LIVE_EXPORT.contains("\n  fetchTimeoutMs: 60_000,\n"));
    assert_eq!(sale_changes::LEAD, 6 * 60_000);
    for kind in [
        configuration::SETTINGS_SAID,
        configuration::MESSAGE_SAID,
        configuration::CANDIDATES_FOUND,
        configuration::MAPPING_DECIDED,
    ] {
        assert!(CONFIGURED.contains(&format!("case \"{kind}\": {{")));
    }
    for kind in {
        use answers::statements::{KEEP_SAID, RESTORE_SAID, SENT_SAID};
        [KEEP_SAID, RESTORE_SAID, SENT_SAID]
    } {
        assert!(DRIFT_RUNTIME.contains(&format!("event.eventType === \"{kind}\"")));
    }
    assert!(LOOK.contains("\n  againMs: 15 * minute,\n"));
    assert_eq!(answers::ebay::AGAIN, 15.0 * 60.0);
    let age = constant(AGE, "export const SNAPSHOT_AGE_FINDING_ID");
    assert!(AGE.contains("`finding:${SNAPSHOT_AGE_FINDING_ID}`"));
    for statement in [
        differences::COMPARED,
        differences::EDITS,
        attention::ANSWERED,
    ] {
        assert!(statement.contains(&format!("'finding:{age}'")));
    }
    let days = "sellerMarketEvidenceRequestRetentionSeconds = 7 * 86_400;";
    assert!(EVIDENCE.contains(days));
    assert_eq!(coverage::KEPT_DAYS, 7);
    let keys = part(PRODUCT_KEYS, "export const tcgplayerProductKeyPattern", ";");
    assert!(keys.contains("`^product:[1-9][0-9]{0,9}(:(${tcgplayerSharedPrintings"));
    let tries = part(
        UNCONFIRMED,
        "export const unconfirmedChanges = {",
        "} as const",
    );
    assert!(tries.contains(&format!("\n  tries: {},\n", holds::TRIES)));
    let held = constant(HELD, "export const heldRaiseReason");
    assert_eq!(held, holds::RAISE_HELD);
    assert!(RAISE.contains("\nconst overdueMs = 900_000;\n"));
    assert_eq!(holds::OVERDUE, 900_000);
    let minute = part(LOOK, "const minute = ", ";");
    assert_eq!(minute, "const minute = 60_000");
    assert!(LOOK.contains("\n  staleMs: 720 * minute,\n"));
    assert_eq!(ebay::STALE, 720 * 60);
    assert!(LOOK.contains("\n  endedShownMs: 30 * 24 * 60 * minute,\n"));
    let shown = format!("interval '{} seconds'", 30 * 24 * 60 * 60);
    assert!(ebay::ENDED.contains(&shown) && attention::ANSWERED.contains(&shown));
    // The routes are given the reads with eBay's in them.
    assert!(
        INDEX.contains("reconciliation: ebayOutsideChanges.withEbayDifferences(reconciliation),")
    );
    let placeholder = constant_of(TCGPLAYER, "snapshotPreservedPlaceholder");
    assert_eq!(placeholder, manual::PLACEHOLDER);
    // Both are said to be composed for, whatever the environment.
    let profiles: Vec<&str> = INDEX
        .split_once("createChannelCompositionProfileRegistry([")
        .and_then(|(_, rest)| rest.split_once("])"))
        .map(|(profiles, _)| profiles.split_whitespace().collect())
        .unwrap();
    let known = [
        "...tcgplayerCompositionProfiles,",
        "...ebayCompositionProfiles,",
    ];
    assert_eq!(profiles, known);
}

/// The value of a field that is a single text.
fn constant_of<'a>(source: &'a str, name: &str) -> &'a str {
    let (_, rest) = source.split_once(&format!("{name}: \"")).expect(name);
    rest.split('"').next().unwrap()
}

/// What a run rests on where nobody set a policy, and the bounds of one that somebody set.
#[test]
fn the_policies_of_a_run_are_the_typescript_ones() {
    let flat = |source: &str| source.replace('_', "");
    let [lease, batch] = manual::dials();
    for ((key, name, [launch, least, most]), source) in
        [(lease, MANUAL_POLICY), (batch, STAGED_IMPORT)]
    {
        assert_eq!(constant_of(source, "policyKey"), key);
        let source = flat(source);
        assert!(
            source.contains(&format!("defaultValue: {{ {name}: {launch} }}")),
            "{key}"
        );
        assert!(source.contains(&format!(" < {least} || ")), "{key}");
        assert!(source.contains(&format!(" > {most}) {{")), "{key}");
    }
}

const BASE: &str = "/api/channels";

/// What tells how a connection to eBay stands, uses a credential, takes part in signing in, or
/// writes. README.md says which is which.
const LEFT: [&str; 10] = [
    "/api/channels/ebay/connections/{id}",
    "/api/channels/ebay/connections/{id}/listing-labels",
    "/api/channels/ebay/connections/{id}/listing-matches",
    "/api/channels/ebay/connections/{id}/listing-photos",
    "/api/channels/ebay/connections/{id}/listing-stock",
    "/api/channels/ebay/connections/{id}/new-listings",
    "/api/channels/ebay/connections/{id}/setup",
    "/api/channels/ebay/consent",
    "/api/channels/ebay/missing-cards",
    "/api/channels/staff/ebay-account-deletion/subject-data-count",
];

/// The function that registers the routes of each part of the mount, and the file that has it.
const PARTS: [(&str, &str, &str); 12] = [
    ("/ebay", "createEbayConnectionRoutes", EBAY_ROUTES),
    ("/connections", "channelConnectionRoutes", ROUTES),
    (
        "/connections",
        "createConnectionAttentionRoutes",
        ATTENTION_ROUTES,
    ),
    ("/connections", "createChannelDriftRoutes", DRIFT_ROUTES),
    (
        "/connections",
        "createSellerConnectorRoutes",
        CONNECTOR_ROUTES,
    ),
    ("/connections", "marketCoverageRoutes", COVERAGE_ROUTES),
    ("/connections", "automaticSalesRoutes", SALES_ROUTES),
    ("/connections", "createOutboundOperationRoutes", SYNC_ROUTES),
    (
        "/publication",
        "channelListingCompositionRoutes",
        PUBLICATION_ROUTES,
    ),
    ("/order-history", "historyRoutes", HISTORY_ROUTES),
    ("/sale-earnings", "saleEarningsRoutes", EARNINGS_ROUTES),
    ("/connections", "createManualSyncRoutes", MANUAL_ROUTES),
];

/// The paths a function registers a `GET` for, with its parameters as a rule writes them.
fn reads(under: &str, code: &str) -> Vec<String> {
    let registered = code.split("app.get(").skip(1);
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

/// A read the TypeScript gains must be moved here, or be left to it on purpose.
#[test]
fn every_read_is_here_or_left_on_purpose() {
    let mount = part(INDEX, &format!("mountPath: \"{BASE}\""), "\n    },\n");
    let (_, router) = mount.split_once("router: ").unwrap();
    let staff = "createEbayReceiptStaffRoutes(services.ebayAccountDeletionReceipts)";
    let built = format!("{staff}.route(\"/\", buildChannelsApi(services)),");
    assert_eq!(router, built);
    let code = part(
        STAFF_ROUTES,
        "export function createEbayReceiptStaffRoutes(",
        "\n}\n",
    );
    let mut offered = reads("", &code);
    let routes = part(API, "export function buildChannelsApi(", "\n}\n");
    // One that registers a route itself would be missed below.
    assert!(!routes.contains("app.get("));
    let routes: String = routes.split_whitespace().collect();
    let mut mounted = Vec::new();
    for route in routes.split("app.route(\"").skip(1) {
        let (under, rest) = route.split_once("\",").unwrap();
        let (function, _) = rest.split_once('(').unwrap();
        let mut parts = PARTS.iter();
        let (_, _, source) = parts
            .find(|(_, name, _)| *name == function)
            .unwrap_or_else(|| panic!("{function} is not known here"));
        let code = part(source, &format!("export function {function}("), "\n}\n");
        offered.extend(reads(under, &code));
        mounted.push((under.to_owned(), function.to_owned()));
    }
    let known = PARTS.map(|(under, name, _)| (under.to_owned(), name.to_owned()));
    assert_eq!(mounted, known);
    offered.sort_unstable();
    let rules = CONTEXT.mount.rules;
    let relayed: Vec<&str> = CONTEXT.mount.relayed.iter().map(|it| it.path).collect();
    for left in LEFT {
        let is_taken = rules.iter().any(|rule| takes(rule.path, left));
        assert_eq!(is_taken, relayed.contains(&left), "{left}");
    }
    // Another mount of this crate answers for the seller's extension.
    let paired = connector::CONTEXT.mount.rules.iter();
    let paired = paired.filter(|rule| rule.path.starts_with(BASE));
    let read = rules.iter().chain(paired);
    let read = read.filter(|rule| rule.method == Method::GET);
    let mut here: Vec<&str> = read.map(|rule| rule.path).chain(LEFT).collect();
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

/// `app.use("*")` of `api.ts`, pinned above.
#[test]
fn every_route_asks_for_what_the_mount_asks_for() {
    for rule in CONTEXT.mount.rules {
        let needs = match rule.method == Method::GET {
            true => "channels.view",
            false => "channels.manage",
        };
        assert_eq!(rule.access, Access::Permission(needs));
        assert_eq!(rule.refusals, CONTEXT.mount.rules[0].refusals);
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
    let projections = CONTEXT.mount.projections.iter();
    let followed: Vec<[&str; 4]> = projections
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
    let mut mounts = list(&context["apiMounts"]).iter();
    let mount = mounts.find(|mount| mount["mountPath"] == BASE).unwrap();
    let routes = list(&mount["readFreshnessRoutes"]);
    let owner = |table: &Value| {
        let mut groups = list(&context["projectionGroups"]).iter();
        let group = groups.find(|group| list(&group["ownedTables"]).contains(table));
        group.unwrap()["projectionName"].as_str().unwrap()
    };
    let mut named = 0;
    for rule in CONTEXT.mount.rules {
        if rule.method != Method::GET {
            assert_eq!(rule.waits, Waits::None, "{}", rule.path);
            continue;
        }
        let path = rule.path.strip_prefix(BASE).unwrap();
        let fits = |route: &&Value| takes(route["routePath"].as_str().unwrap(), path);
        let mut owners = Vec::new();
        let fitting = routes.iter().filter(fits);
        for one in fitting.flat_map(|route| list(&route["dependencies"])) {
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
    assert_eq!(named, 4);
}
