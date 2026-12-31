//! The TypeScript this crate follows, and what the context says about itself. When one of the
//! pinned parts changes, carry the change over, or see that nothing here depends on it, and then
//! take the hash the failure names.

use crate::{
    CONTEXT, actions, changes, command_center, evidence, intake,
    packing::{self, Command},
    pick_list, pick_queue, pick_session, pick_sources, preferences, recovery, returns,
    routes::{MANAGES, RECOVERS, TAKE_IN, TAKES_IN},
    shipments, taking,
};
use chase_sets_api_mounts::{Access, Rule, Waits};
use http::Method;
use serde_json::Value;
use std::collections::BTreeSet;

const API: &str = include_str!("../../../../../api.ts");
const ROUTES: &str = include_str!("../../route.ts");
const SHIPMENT_AGENTS: &str = include_str!("../../mcp.ts");
const RETURN_AGENTS: &str = include_str!("../../../../return-shipments/api/mcp.ts");
const PREFERENCE_AGENTS: &str = include_str!("../../../../channel-fulfillment/api/mcp.ts");
const RUNTIME: &str = include_str!("../../runtime.ts");
const QUERIES: &str = include_str!("../../../read-model/queries.ts");
const COMMAND_CENTER: &str = include_str!("../../../read-model/command-center.ts");
const ACTIONS: &str = include_str!("../../../domain/shipment-action.ts");
const ATTEMPT: &str = include_str!("../../../domain/mutation-attempt.ts");
const HOLD: &str = include_str!("../../../read-model/payment-hold.ts");
const SHIPMENT: &str = include_str!("../../../domain/domain.ts");
const RULES: &str = include_str!("../../../domain/common.ts");
const LABEL_WORK: &str = include_str!("../../../read-model/postage-operation-authority.ts");
const HOST: &str = include_str!("../../../../../../../deployables/platform-api/src/app.ts");
const HOST_START: &str = include_str!("../../../../../../../deployables/platform-api/src/main.ts");
const CONFIG: &str = include_str!("../../../../../../../deployables/platform-api/src/config.ts");
const PICKS: &str = include_str!("../../../../channel-fulfillment/api/pick-route.ts");
const PICK_SESSION: &str = include_str!("../../../../channel-fulfillment/api/pick-session.ts");
const PICK_CONTRACT: &str = include_str!("../../../../channel-fulfillment/api/pick-contract.ts");
const PICK_QUEUE: &str = include_str!("../../../../channel-fulfillment/read-model/pick-queue.ts");
const PICK_SUMMARY: &str =
    include_str!("../../../../channel-fulfillment/read-model/pick-projection.ts");
const PICK_ORDERS: &str = include_str!("../../../../channel-fulfillment/read-model/pick-orders.ts");
const PICK_LIST: &str = include_str!("../../../../channel-fulfillment/read-model/pick-list.ts");
const CARDS: &str = include_str!("../../../../channel-fulfillment/read-model/card-details.ts");
const SNAPSHOT: &str = include_str!("../../../../channel-fulfillment/integrations/snapshot.ts");
const PRODUCTS: &str =
    include_str!("../../../../../../catalog/features/product-measures/read-model/pick-products.ts");
const ALIASES: &str = include_str!(
    "../../../../../../catalog/features/catalog-items/read-model/display-alias-policy.ts"
);
const ALIAS_STATES: &str =
    include_str!("../../../../../../catalog/features/alias-equivalence/domain/alias.ts");
const SKU_WORDS: &str = include_str!(
    "../../../../../../../contracts/tcgplayer-market-observations/option-vocabulary.ts"
);
const SEED: &str = include_str!("../../../../../../../contracts/catalog-seed/ids.ts");
const SKU_LINKS: &str =
    include_str!("../../../../../../inventory/features/channel-sku-links/read-model/store.ts");
const LOCATIONS: &str =
    include_str!("../../../../../../inventory/features/storage-locations/read-model/queries.ts");
const POSTAGE: &str = include_str!("../../../../channel-fulfillment/api/postage-route.ts");
const PACKAGES: &str = include_str!("../../../../channel-fulfillment/api/package-route.ts");
const PACKAGE_WORK: &str = include_str!("../../../../channel-fulfillment/api/packages.ts");
const PACKAGE_RULES: &str =
    include_str!("../../../../channel-fulfillment/domain/package-shipping.ts");
const PACKAGE_EVENTS: &str =
    include_str!("../../../../channel-fulfillment/integrations/package-events.ts");
const CHANNEL_RUNTIME: &str = include_str!("../../../../channel-fulfillment/api/runtime.ts");
const BATCHES: &str = include_str!("../../../../channel-fulfillment/api/postage.ts");
const BATCH_LIMITS: &str = include_str!("../../../../channel-fulfillment/api/postage-contract.ts");
const BATCH_RULES: &str = include_str!("../../../../channel-fulfillment/domain/postage.ts");
const PREFERENCES: &str =
    include_str!("../../../../channel-fulfillment/api/shipping-preferences-route.ts");
const SAVED_PREFERENCES: &str =
    include_str!("../../../../channel-fulfillment/api/shipping-preferences.ts");
const PREFERENCE_RULES: &str =
    include_str!("../../../../channel-fulfillment/domain/shipping-preferences.ts");
const CHANNEL_WORDS: &str =
    include_str!("../../../../channel-fulfillment/ui/localization/locales/en.ts");
const MEASURES: &str = include_str!("../../../../../../../contracts/product-measures/index.ts");
const POLICIES: &str =
    include_str!("../../../../../../ordering/features/postage-policies/read-model/queries.ts");
const POLICY_RUNTIME: &str =
    include_str!("../../../../../../ordering/features/postage-policies/api/runtime.ts");
const UNSHIPPED: &str =
    include_str!("../../../../channel-fulfillment/api/unshipped-orders-route.ts");
const UNSHIPPED_ORDERS: &str =
    include_str!("../../../../channel-fulfillment/read-model/unshipped-orders.ts");
const RECORD: &str = include_str!("../../../../channel-fulfillment/domain/record.ts");
const CHANNEL_ORDERS: &str = include_str!(
    "../../../../../../channels/features/order-fulfillment-observations/read-model/pick-sales.ts"
);
const CHANNEL_ORDER_TABLES: &str = include_str!(
    "../../../../../../channels/features/order-fulfillment-observations/read-model/schema.ts"
);
const OPERATORS: &str =
    include_str!("../../../../../../identity/features/memberships/api/operator-authority.ts");
const MEMBERSHIPS: &str =
    include_str!("../../../../../../identity/features/memberships/domain/domain.ts");
const RETURNS: &str = include_str!("../../../../return-shipments/api/route.ts");
const RETURN_RUNTIME: &str = include_str!("../../../../return-shipments/api/runtime.ts");
const RETURN_QUERIES: &str = include_str!("../../../../return-shipments/read-model/queries.ts");
const RETURN_EVENTS: &str = include_str!("../../../../return-shipments/domain/domain.ts");
const INTAKE: &str = include_str!("../../../../return-shipments/domain/facility-intake.ts");
const UNNAMED: &str = include_str!("../../../../return-shipments/domain/unidentified-package.ts");
const EVIDENCE: &str = include_str!("../../../../return-shipments/api/evidence.ts");
const RETURN_RULES: &str = include_str!("../../../../return-shipments/domain/common.ts");
const COMMAND_KEY: &str = include_str!("../../../../../../../contracts/primitives/command-key.ts");
const COMMANDS: &str =
    include_str!("../../../../../../../contracts/event-core/command-handler-internal.ts");
const EVENT_STORE: &str =
    include_str!("../../../../../../../infrastructure/event-core-postgres/event-store.ts");
const SETUP: &str = include_str!("../../../../seller-checkout-readiness/api/route.ts");
const SETUP_RUNTIME: &str = include_str!("../../../../seller-checkout-readiness/api/runtime.ts");
const SETUP_RULES: &str =
    include_str!("../../../../seller-checkout-readiness/domain/shipping-setup.ts");
const SETUP_CONTRACT: &str =
    include_str!("../../../../seller-checkout-readiness/domain/contract.ts");
const ATTENTION: &str =
    include_str!("../../../../../../../contracts/seller-attention-queue/index.ts");
const DESK: &str = include_str!("../../../../../../../contracts/seller-desk/index.ts");
const WORDS: &str = include_str!("../../../ui/localization/locales/en.ts");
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

/// The hold of a page is asked for in the same words, and the same actions wait for its end.
#[test]
fn a_dispute_holds_what_the_typescript_says() {
    let asked = part(HOLD, "export const shipmentPaymentHoldSql = `", "`;");
    let asked = asked.split_once('`').unwrap().1.replace(
        "${orderPaymentHoldSql(\"page.order_id\")}",
        chase_sets_fulfillment_order_source_runner::order_payment_hold!("page.order_id"),
    );
    assert_eq!(
        shipments::payment_hold!(),
        format!("  {asked} AS payment_hold")
    );
    let held = part(ACTIONS, "const HELD_ACTIONS:", "]);");
    let held: Vec<&str> = held.split('"').skip(1).step_by(2).collect();
    assert_eq!(held, actions::HELD);
}

#[test]
fn the_typescript_is_the_one_this_follows() {
    let pins = [
        (
            SHIPMENT_AGENTS,
            "function readRequiredString(",
            "\nfunction requirePermission(",
            0xc629_1db2_3ade_bdd0,
        ),
        (
            SHIPMENT_AGENTS,
            "function shipmentUriParts(",
            "\nfunction shipmentReceipt(",
            0x7ac0_0fc9_bb0b_5335,
        ),
        (
            SHIPMENT_AGENTS,
            "  const listShipments: McpToolHandler",
            "\n  const purchaseLabel: McpToolHandler",
            0xbdf3_3128_43c2_bb84,
        ),
        (
            SHIPMENT_AGENTS,
            "  const getTracking: McpToolHandler",
            "",
            0xb3b9_e0e8_c62b_9061,
        ),
        (
            RETURN_AGENTS,
            "function requiredString(",
            "\nfunction requiredId<",
            0x4153_e903_5eb4_3d27,
        ),
        (
            RETURN_AGENTS,
            "  const getQueue: McpToolHandler",
            "\n  const complete: McpToolHandler",
            0x1a3e_0199_6f1a_06d1,
        ),
        (
            PREFERENCE_AGENTS,
            "function seller(",
            "\n    \"fulfillment.update-channel-shipping-preferences\"",
            0x4c6c_b1be_6677_7132,
        ),
        (
            ROUTES,
            "function requireShipmentAccess(",
            "\n}\n",
            0x05a2_1941_cdd6_c18a,
        ),
        (
            ROUTES,
            "function parseShipmentIds(",
            "\n}\n",
            0xdba9_c878_592b_4dc8,
        ),
        (
            ROUTES,
            "app.get(\"/shipments\"",
            "\n  });\n",
            0xf935_28ae_075c_d983,
        ),
        (
            ROUTES,
            "app.get(\"/shipments/:id\"",
            "\n  });\n",
            0xd4d4_05b5_d5ee_6a76,
        ),
        (
            ROUTES,
            "app.get(\"/sales/shipments\"",
            "\n  });\n",
            0x48b3_525e_fc74_89b2,
        ),
        (
            ROUTES,
            "app.get(\"/sales/shipments/command-center\"",
            "\n  });\n",
            0x95e5_b601_349b_a098,
        ),
        (
            ROUTES,
            "app.get(\"/sales/shipments/packing-slips\"",
            "\n  });\n",
            0x1e2d_85cf_409d_5ee9,
        ),
        (
            ROUTES,
            "app.get(\"/sales/shipments/:id\"",
            "\n  });\n",
            0x0eea_c959_2620_f15f,
        ),
        (
            RUNTIME,
            "    listBuyerShipments: (params) =>",
            "\n    listSellerPackingSlips",
            0x0b15_da00_dede_d266,
        ),
        (
            QUERIES,
            "const baseShipmentSelect",
            "\nexport async function getSellerShipment(",
            0xf179_6749_2336_89e1,
        ),
        (
            QUERIES,
            "export async function getSellerShipment(",
            "",
            0xe01f_877d_3737_8283,
        ),
        (
            COMMAND_CENTER,
            "const FULFILLMENT_ATTENTION_SOURCE:",
            "\nexport type ",
            0xc80b_54dd_631e_f34f,
        ),
        (
            COMMAND_CENTER,
            "function bucketForStatus(",
            "",
            0x7c43_2266_5e27_0a7a,
        ),
        (
            ACTIONS,
            "const RULES:",
            "\nexport const SHIPMENT_ACTION_RULES",
            0x7148_d17e_2f2a_22f7,
        ),
        (
            ACTIONS,
            "const TERMINAL_STATUSES:",
            "\n// Rejects an illegal transition",
            0x4ddb_87f0_a0ab_3889,
        ),
        (
            ACTIONS,
            "const PRIMARY_BY_STATUS:",
            "\n// The lifecycle command issuers",
            0x1a4c_5ee2_4817_c405,
        ),
        (
            ATTENTION,
            "const TEMPORARY_OWNER_ROUTE_FALLBACKS:",
            "\nexport type BuildSellerAttentionItemInput",
            0x5235_31c8_141a_2cfb,
        ),
        (
            ATTENTION,
            "export function buildSellerAttentionItem(",
            "\n}\n",
            0x4bb1_02ca_4c41_9a02,
        ),
        (
            DESK,
            "export const SELLER_ATTENTION_SEVERITY_RANK:",
            "\n};\n",
            0x3ee6_cbfb_ad56_100e,
        ),
        (
            DESK,
            "function toTime(",
            "\n// ------",
            0x22f4_4569_0ac7_9759,
        ),
        (
            ROUTES,
            "const toldAsWritten = [",
            "\n}\n",
            0x15c8_2bf1_24d9_5600,
        ),
        (
            ROUTES,
            "function readMutationAttemptId(",
            "\n}\n",
            0xa1af_a03a_bad1_b851,
        ),
        (
            ROUTES,
            "app.get(\"/sales/shipments/:id/mutation-recovery\"",
            "\n  });\n",
            0x376a_2ae2_731c_9478,
        ),
        (
            RUNTIME,
            "    recoverShipmentMutation: async (params, context) =>",
            "\n    listBuyerShipments:",
            0xe3ca_991e_464a_db19,
        ),
        (
            ATTEMPT,
            "export const CANONICAL_UUID_V4_PATTERN",
            "\n",
            0xb60f_da56_7b43_e3dd,
        ),
        (
            ATTEMPT,
            "export function fulfillmentMutationKeyDigest(",
            "\n}\n",
            0x734d_6ca9_d92f_98f0,
        ),
        (
            ATTEMPT,
            "export function fulfillmentMutationAttemptStreamId(",
            "\n}\n",
            0x948c_6bb8_34d8_d416,
        ),
        (
            ATTEMPT,
            "export function assertCompleteHistoryTenant(",
            "\n}\n",
            0xcf9f_4a63_70fd_07db,
        ),
        (
            ATTEMPT,
            "export async function readFulfillmentMutationAttempt(",
            "",
            0xee18_a851_3fa5_f2e5,
        ),
        (
            LABEL_WORK,
            "function resolvedSubjectAuthoritySql(",
            "\n}\n",
            0x30f9_4669_3706_46a7,
        ),
        (
            LABEL_WORK,
            "export async function findPostageOperationByDigest(",
            "\n}\n",
            0x4963_e7af_2ed4_7a0c,
        ),
        (
            LABEL_WORK,
            "export function postageOperationRecoveryStatus(",
            "",
            0x5123_20b9_ae94_a0fa,
        ),
        (
            PREFERENCES,
            "export function createChannelShippingPreferencesRoutes(",
            "\n  app.put(",
            0xc185_1207_43af_ea4f,
        ),
        (
            SAVED_PREFERENCES,
            "const prefix =",
            "\nexport type SaveShippingPreferencesResult",
            0x20ea_bb40_40cc_fb14,
        ),
        (
            SAVED_PREFERENCES,
            "  async function saved(",
            "\n    /**\n     * Saves the whole set",
            0x2419_9425_4563_8957,
        ),
        (
            PREFERENCE_RULES,
            "export const expeditedServices",
            "\n",
            0x0708_d23d_f43c_13bd,
        ),
        (
            PREFERENCE_RULES,
            "/** One ordinary trading card",
            "\n/** The first preference the limits",
            0x02c2_f969_2ce4_1c46,
        ),
        (
            MEASURES,
            "export const defaultPackagePlanPolicy",
            "\nexport function buildPackagePlan(",
            0x268c_f7c5_a6ef_f3a6,
        ),
        (
            POLICIES,
            "export async function getActivePostagePolicy(",
            "",
            0xafb2_1305_79b0_0a16,
        ),
        (
            POLICY_RUNTIME,
            "export async function getActivePolicy(",
            "\n}\n",
            0xaa9d_6afb_7194_a4b9,
        ),
        (
            SETUP,
            "  app.onError(",
            "\n  function save(",
            0x0d78_c0e4_5b5c_f16f,
        ),
        (
            SETUP_RUNTIME,
            "const eventTypes = [",
            "\ntype StateRow",
            0x9ad2_351f_bcd9_7574,
        ),
        (
            SETUP_RUNTIME,
            "function validateRecordedOperation(",
            "\nexport function createSellerShippingSetupServices(",
            0xc10b_0916_1229_a652,
        ),
        (
            SETUP_RUNTIME,
            "    async readSetup(",
            "\n    async saveSetup(",
            0xa4ad_f4f2_314e_1b34,
        ),
        (
            SETUP_RUNTIME,
            "  async function loadStarted(",
            "\n  }\n",
            0x8f7c_877f_f6fe_9a1a,
        ),
        (
            SETUP_RULES,
            "export function accountAwaitingShipping(",
            "\n}\n",
            0xffdf_e422_a289_cada,
        ),
        (
            SETUP_RULES,
            "export const sellerShippingLaunchPolicyId",
            "\n",
            0x2f80_888a_7b9b_5cad,
        ),
        (
            SETUP_RULES,
            "export function closedObject(",
            "\nexport function sameShippingOrigin(",
            0x3667_6cb3_02e9_47d5,
        ),
        (
            SETUP_CONTRACT,
            "export const sellerCheckoutLabelPreferences",
            "\n",
            0x5561_9b5c_4c13_e5b5,
        ),
        (
            RETURNS,
            "function jsonError(",
            "\n}\n",
            0xa71b_13cf_6f7d_ad45,
        ),
        (
            RETURNS,
            "function requireIntakeAccess(",
            "\n}\n",
            0x5baa_818c_bf10_d213,
        ),
        (
            RETURNS,
            "function requiredFacilityId(",
            "\n}\n",
            0x359b_05db_6a8d_a9b9,
        ),
        (
            RETURNS,
            "  app.get(\"/\"",
            "\n  });\n",
            0x104c_99a2_3da7_923f,
        ),
        (
            RETURNS,
            "  app.get(\"/resolve\"",
            "\n  });\n",
            0xc807_38cd_b76c_03cc,
        ),
        (
            RETURN_RUNTIME,
            "export function returnShipmentStreamId(",
            "\n}\n",
            0x44e9_a9e0_1417_c355,
        ),
        (
            RETURN_RUNTIME,
            "    getReturnShipmentVersion: async (",
            "\n    getUnidentifiedPackage",
            0x04a9_dd4a_0c43_9d06,
        ),
        (
            RETURN_QUERIES,
            "const operatorColumns",
            "\nexport ",
            0xdadd_5e39_fb96_4e2b,
        ),
        (
            RETURN_QUERIES,
            "export async function resolveOperatorReturnShipmentForIntake(",
            "\nexport type ",
            0x7fb4_7c92_4815_dd0f,
        ),
        (
            RETURN_QUERIES,
            "export async function listFacilityReturnIntakeQueue(",
            "\n}\n",
            0x086a_423f_5875_ff5f,
        ),
        (
            RETURN_QUERIES,
            "const unidentifiedColumns",
            "\nexport ",
            0x9b80_383b_495d_8590,
        ),
        (
            RETURN_QUERIES,
            "export async function listUnidentifiedReturnPackages(",
            "\n}\n",
            0x6dc2_26a0_ca1f_1bab,
        ),
        (
            RETURN_QUERIES,
            "export async function getReturnIntakeMetrics(",
            "",
            0xf3a1_c4a2_da6f_522a,
        ),
        (
            RETURNS,
            "function requireContext(",
            "\n}\n",
            0xc8ee_8148_8685_310a,
        ),
        (
            RETURNS,
            "function isConcurrencyConflict(",
            "\n}\n",
            0x2d80_e3a0_c21f_1631,
        ),
        (
            RETURNS,
            "function refusalResponse(",
            "\n}\n",
            0xf699_4090_7358_2601,
        ),
        (
            RETURNS,
            "  app.post(\"/:returnShipmentId/corrections\"",
            "\n  });\n",
            0x49ec_13bf_81fe_eca9,
        ),
        (
            RETURNS,
            "  app.post(\"/unidentified/:unidentifiedPackageId/reconcile\"",
            "\n  });\n",
            0x1b6a_a869_2ebc_85e8,
        ),
        (
            RETURN_RUNTIME,
            "export function unidentifiedReturnPackageStreamId(",
            "\n}\n",
            0x809e_6eab_eb82_9c88,
        ),
        (
            RETURN_RUNTIME,
            "  const { commandHandler, repository } = createAggregateCommandHandler(",
            "\n  const labelPurchase",
            0xddc2_65d6_5816_b3e0,
        ),
        (
            RETURN_QUERIES,
            "export async function getUnidentifiedReturnPackage(",
            "\n}\n",
            0x59be_7910_3a2b_8789,
        ),
        (
            RETURN_EVENTS,
            "function normalizeMetadata(",
            "\n}\n",
            0xb7c7_9550_cbb0_e95f,
        ),
        (
            RETURN_EVENTS,
            "    case \"CorrectReturnShipmentFacilityIntake\": {",
            "\n    case \"",
            0x9fda_5e1a_fbd2_b995,
        ),
        (
            RETURN_EVENTS,
            "export const evolveReturnShipment:",
            "",
            0x0d62_550d_1a76_ff40,
        ),
        (
            INTAKE,
            "export function normalizeReturnShipmentIntakeCorrection(",
            "",
            0xe261_c7cf_ecda_f120,
        ),
        (
            UNNAMED,
            "    case \"ReconcileUnidentifiedReturnPackage\":",
            "\n    default:",
            0x25cb_7717_ad08_37a4,
        ),
        (
            UNNAMED,
            "export const evolveUnidentifiedReturnPackage:",
            "",
            0x7c1f_f516_0792_8f62,
        ),
        (
            RETURN_RULES,
            "export function normalizeRequiredText(",
            "",
            0x61d2_2c62_11bb_e383,
        ),
        (
            RETURNS,
            "function readUnidentifiedPackageId(",
            "\n}\n",
            0xe785_06c0_7964_9bc4,
        ),
        (
            RETURNS,
            "  app.get(\"/evidence/:attachmentId\"",
            "\n  });\n",
            0xc20b_a4ec_9b8c_32a4,
        ),
        (
            RETURNS,
            "  app.post(\"/:returnShipmentId/complete\"",
            "\n  });\n",
            0xcf95_0f4e_55c8_8589,
        ),
        (
            RETURNS,
            "  app.post(\"/unidentified\", async",
            "\n  });\n",
            0xe7bf_b866_e717_9201,
        ),
        (
            RETURN_RUNTIME,
            "    completeFacilityIntake: async (",
            "\n    uploadEvidence",
            0x3621_f3aa_7c85_f915,
        ),
        (
            RETURN_RUNTIME,
            "    getEvidence: async (",
            "\n    processTrackingEvent",
            0x9846_9565_d19f_e4d3,
        ),
        (
            RETURN_QUERIES,
            "export async function getReturnIntakeEvidenceReference(",
            "\n}\n",
            0xb505_9765_535a_b6dc,
        ),
        (
            RETURN_EVENTS,
            "    case \"CompleteReturnShipmentFacilityIntake\": {",
            "\n    case \"",
            0x002e_cb89_2166_144c,
        ),
        (INTAKE, "function oneOf<", "\n}\n", 0x3d45_27ac_a3ef_2764),
        (
            INTAKE,
            "export function normalizeReturnIntakeEvidence(",
            "\nexport function normalizeReturnShipmentIntakeCorrection(",
            0x09b2_c699_c16a_c43c,
        ),
        (UNNAMED, "function oneOf<", "\n}\n", 0x3d45_27ac_a3ef_2764),
        (
            UNNAMED,
            "export const decideUnidentifiedReturnPackage:",
            "\n    case \"ReconcileUnidentifiedReturnPackage\":",
            0x718b_6b96_d3dc_7575,
        ),
        (
            EVIDENCE,
            "function facilityStorageSegment(",
            "\nfunction hasExpectedSignature(",
            0xa28c_27ff_b42c_d59a,
        ),
        (
            EVIDENCE,
            "export async function verifyStoredReturnIntakeEvidence(",
            "",
            0x90bc_cef4_6766_7267,
        ),
        (
            COMMAND_KEY,
            "export const COMMAND_KEY_MAX_LENGTH",
            "",
            0x5f95_0a37_38a3_e36e,
        ),
        (
            COMMANDS,
            "export function createCommandHandler<",
            "",
            0x9696_553f_aa11_7bea,
        ),
        (
            ROUTES,
            "app.post(\"/sales/shipments/:id/packing/start\"",
            "\n  });\n",
            0x7781_d43d_c17b_81b1,
        ),
        (
            ROUTES,
            "app.post(\"/sales/shipments/:id/packing/lines/:lineId\"",
            "\n  });\n",
            0x38b6_6142_6ea0_7a58,
        ),
        (
            ROUTES,
            "app.post(\"/sales/shipments/:id/pack\"",
            "\n  });\n",
            0xdefd_2d50_7e2a_db75,
        ),
        (
            ROUTES,
            "app.post(\"/sales/shipments/:id/cancel\"",
            "\n  });\n",
            0x57a9_9e4a_5aee_0539,
        ),
        (
            ROUTES,
            "app.post(\"/sales/shipments/:id/dispatch\"",
            "\n  });\n",
            0xc50b_e733_094b_e6bd,
        ),
        (
            ROUTES,
            "app.post(\"/sales/shipments/:id/deliver\"",
            "\n  });\n",
            0xaf30_4445_c04d_6d6d,
        ),
        (
            ROUTES,
            "app.post(\"/sales/shipments/:id/return\"",
            "\n  });\n",
            0xeec4_a94b_6ed1_bf54,
        ),
        (
            ROUTES,
            "app.post(\"/sales/shipments/:id/exception\"",
            "\n  });\n",
            0xf6fa_1f6c_f196_a1c6,
        ),
        (
            RUNTIME,
            "async function hasActivePaymentFraudReviewHold(",
            "\n}\n",
            0xabf5_0e91_6a4c_e6dd,
        ),
        (
            RUNTIME,
            "  async function requireSellerShipment(",
            "\n  function buildPurchaseUspsLabelOperationKey(",
            0xc52c_9764_a894_9f39,
        ),
        (
            RUNTIME,
            "    cancelShipment: async (params, context) =>",
            "\n    purchaseUspsLabel:",
            0x043d_e09a_cb78_ab3f,
        ),
        (
            RUNTIME,
            "    dispatchShipment: async (params, context) =>",
            "\n    chooseNextStep:",
            0x8020_ec84_c54f_c67d,
        ),
        (
            ACTIONS,
            "export function assertShipmentActionAllowed(",
            "\nexport type ",
            0x3dfd_f8f3_a5c4_90b5,
        ),
        (
            ATTEMPT,
            "function compareCodePointStrings(",
            "\nexport function fulfillmentMutationKeyDigest(",
            0xfc73_01d8_0cdf_1b1c,
        ),
        (
            ATTEMPT,
            "export function fulfillmentMutationRequestHash(",
            "\n}\n",
            0x1127_bcd0_7c4f_1193,
        ),
        (
            ATTEMPT,
            "function stableFailureReason(",
            "\n}\n",
            0x70c7_91b6_7b1f_e7b5,
        ),
        (
            ATTEMPT,
            "function parseAttemptReceipt(",
            "\n}\n",
            0x0640_1ee6_0402_28cf,
        ),
        (
            ATTEMPT,
            "export async function loadSellerShipment(",
            "\n}\n",
            0xf637_32aa_7c38_5614,
        ),
        (
            ATTEMPT,
            "export async function executeFulfillmentMutationAttempt(",
            "\n}\n",
            0xac84_e0a0_69a2_b5f3,
        ),
        (
            SHIPMENT,
            "function normalizeShipmentLines(",
            "\n}\n",
            0x9918_4423_d412_5d18,
        ),
        (
            SHIPMENT,
            "export const decideFulfillmentShipment:",
            "\n    case \"CreateShipment\":",
            0xf1d9_25ad_cb26_8ee0,
        ),
        (
            SHIPMENT,
            "    case \"PrepareShipmentPackage\":",
            "\n    case \"RecordShipmentLabelPurchaseFailed\":",
            0x837f_c5b4_c533_539e,
        ),
        (
            SHIPMENT,
            "    case \"CancelShipment\":",
            "\nexport const evolveFulfillmentShipment:",
            0x2017_6217_9cd5_17d3,
        ),
        (
            SHIPMENT,
            "export const evolveFulfillmentShipment:",
            "",
            0x5c5e_1770_ed95_cf21,
        ),
        (
            RULES,
            "export class ShipmentAdmissionBusyError",
            "\n}\n",
            0x2f5e_82fb_b94f_fb52,
        ),
        (
            RULES,
            "export function normalizeRequiredText(",
            "\nexport function normalizeShippingMethod(",
            0x62b8_c6d0_0bb3_4a04,
        ),
        (
            RULES,
            "export function normalizeShipmentExceptionType(",
            "",
            0x6e6e_d8cc_e6ef_1248,
        ),
        (
            PREFERENCES,
            "const refusals = {",
            "\n/** How a seller packs",
            0x8dd7_8ead_5780_d02b,
        ),
        (
            PREFERENCES,
            "  app.put(\"/\"",
            "\n  });\n",
            0x0376_e2c3_7abb_8052,
        ),
        (
            SAVED_PREFERENCES,
            "    /**\n     * Saves the whole set",
            "\nexport type ChannelShippingPreferencesService",
            0xdd71_bf2c_f848_ae7e,
        ),
        (
            PREFERENCE_RULES,
            "/** The first preference the limits",
            "\n/**\n",
            0x8974_d407_d048_5cc1,
        ),
        (
            SETUP,
            "  function save(",
            "\n  return app;",
            0xb367_c6d7_9fb1_df70,
        ),
        (
            SETUP_RUNTIME,
            "  async function platformAdmin(",
            "\n  /** Turns shipping on",
            0x105d_33dc_9617_b8cf,
        ),
        (
            SETUP_RUNTIME,
            "  async function startShipping(",
            "\n  }\n",
            0x8314_d245_2aeb_be6a,
        ),
        (
            SETUP_RUNTIME,
            "  async function mutate(",
            "\n    async readSetup(",
            0xc6f1_7006_a57e_bb5b,
        ),
        (
            SETUP_RUNTIME,
            "    async saveSetup(",
            "\n    async resolveOrigin(",
            0x3b88_056d_5a22_d2e5,
        ),
        (
            SETUP_RULES,
            "export const launchedShippingSupport",
            "\n};\n",
            0x36e5_5f1c_d7f9_7791,
        ),
        (
            SETUP_RULES,
            "export function sameShippingOrigin(",
            "",
            0x52ca_eec1_239b_9d60,
        ),
        (
            UNSHIPPED,
            "export function createUnshippedOrderRoutes(",
            "",
            0x46e4_15ce_a204_1264,
        ),
        (
            UNSHIPPED_ORDERS,
            "export async function readUnshippedOrders(",
            "",
            0xd443_613d_dec8_8c61,
        ),
        (
            RECORD,
            "export function channelFulfillmentRecordId(",
            "\n}\n",
            0xad56_5e03_0496_c7b1,
        ),
        (
            CHANNEL_ORDERS,
            "export const acceptedReadyToShipSql",
            "\n\n",
            0x7d24_c325_e3e2_b35b,
        ),
        (
            CHANNEL_ORDERS,
            "export async function listUnshippedChannelOrders(",
            "\n}\n",
            0x5e90_140f_fea0_4b27,
        ),
        (
            CHANNEL_ORDER_TABLES,
            "export const openEbayOrderSql",
            ";\n",
            0xdb1c_8338_0aaa_bbcd,
        ),
        (
            OPERATORS,
            "export function createIdentityOperatorAuthority(",
            "\n}\n",
            0xdd3e_8505_2ef6_b671,
        ),
        (
            MEMBERSHIPS,
            "export const evolveMembership:",
            "\n};\n",
            0x7674_9314_1304_b6d9,
        ),
        (PICKS, "function isSelection(", "", 0x98a3_071b_182d_3ed8),
        (PICK_SESSION, "const prefix =", "", 0x7d46_ea02_fdae_c805),
        (
            PICK_CONTRACT,
            "export const pickSorts",
            "\n",
            0x1338_20bd_723c_f358,
        ),
        (PICK_QUEUE, "const pageSize =", "", 0xf7fb_5392_fba9_d049),
        (
            PICK_SUMMARY,
            "export const pickRepairDue",
            "\n// Build only",
            0x2c68_dcd8_39f3_41aa,
        ),
        (
            PICK_ORDERS,
            "async function readRecordEntry(",
            "\n/**\n * Which of these records",
            0xa0dc_b737_4b47_38ec,
        ),
        (
            PICK_ORDERS,
            "export async function readChannelRecords(",
            "\n}\n",
            0xf023_dc89_dd95_1820,
        ),
        (
            PICK_ORDERS,
            "async function resolveOrders(",
            "",
            0xfba4_4679_0dea_3597,
        ),
        (
            PICK_LIST,
            "export function productKey(",
            "",
            0x5b26_aff4_8f1b_5cc1,
        ),
        (
            CARDS,
            "export function listedCard(",
            "\n}\n",
            0x8d89_bb0c_4840_93e1,
        ),
        (
            SNAPSHOT,
            "export function readChannelRecordSnapshot(",
            "",
            0xaeae_c506_6ed4_a7f4,
        ),
        (
            CHANNEL_ORDERS,
            "export async function listReadyChannelPickOrders(",
            "\nexport async function listUnshippedChannelOrders(",
            0xc8ed_bc1a_ba04_1b8e,
        ),
        (
            CHANNEL_ORDERS,
            "function acceptedSku(",
            "",
            0xef04_8386_52dd_88d5,
        ),
        (
            PRODUCTS,
            "const conditionCodes =",
            "",
            0x0cb1_1bd6_3e42_b9f8,
        ),
        (
            ALIASES,
            "const ENGLISH_LANGUAGE_PREFIX",
            "\nexport async function loadCatalogItemDisplayAlias(",
            0xaf00_56c0_06bd_5946,
        ),
        (
            ALIAS_STATES,
            "export const CATALOG_ALIAS_PUBLISHABLE_REVIEW_STATES",
            ";\n",
            0x5a15_eca8_fceb_822c,
        ),
        (
            SKU_WORDS,
            "export const tcgplayerConditionSynonyms",
            "];\n",
            0x115f_b5c9_de70_5442,
        ),
        (
            SKU_LINKS,
            "export async function readChannelSkuLabels(",
            "\n}\n",
            0xfd3b_bdf2_1fa7_d857,
        ),
        (
            LOCATIONS,
            "export async function getStorageLocation(",
            "\n}\n",
            0x01b2_1a92_f916_9f38,
        ),
        (PACKAGES, "function requestBody(", "", 0xe610_cd51_17d1_03d4),
        (PACKAGE_WORK, "const packageIdOf", "", 0x4998_a549_c047_3b01),
        (
            PACKAGE_RULES,
            "export class PackageShippingError",
            "",
            0x07b7_e439_bddb_a392,
        ),
        (PACKAGE_EVENTS, "function base(", "", 0xd961_7e0f_0b6b_f8b1),
        (
            CHANNEL_RUNTIME,
            "const packageShipping = createChannelPackages({",
            "\n  });\n",
            0xace9_5b4a_feed_0274,
        ),
        (
            BATCH_LIMITS,
            "export const maxPostageOrders",
            "\n",
            0x881a_5133_0b98_2d5b,
        ),
        (
            BATCH_RULES,
            "export function postageBatchId(",
            "\n}\n",
            0x387d_8955_82c4_bb01,
        ),
        (
            BATCH_RULES,
            "export function packageKeyDigest(",
            "\n}\n",
            0xd346_7a9b_a822_3f1d,
        ),
        (
            BATCH_RULES,
            "export function packageState(",
            "\n    case \"invoking\":",
            0xe3e8_f6e7_17e1_fe39,
        ),
        (
            BATCHES,
            "function normalizedBatch(",
            "\n}\n",
            0x858a_ea29_fd5a_30f5,
        ),
        (
            BATCHES,
            "const batchPrefix =",
            "\nconst maxPayloadBytes",
            0x64f6_645c_e081_8b90,
        ),
        (
            BATCHES,
            "function joinedConfirmation(",
            "\n}\n",
            0x7bb2_1894_beff_d7ff,
        ),
        (
            BATCHES,
            "  async function readConfirmation(",
            "\n  /**\n   * Whether a confirmation",
            0x7e26_b1bf_b07b_9020,
        ),
        (
            BATCHES,
            "  async function ledger(",
            "\n  }\n",
            0x760f_c64f_77a4_005e,
        ),
        (
            BATCHES,
            "  async function progress(",
            "\n    // The batch that replaces a label is named",
            0xc04f_b44d_b22e_62df,
        ),
        (
            BATCHES,
            "...(state === \"bought\" && operation && replaced.has(",
            "paidCents:",
            0x13a6_bb6e_a363_7ea0,
        ),
        (
            LABEL_WORK,
            "export async function findPostageOperationsByDigests(",
            "\n}\n",
            0xd83c_6f98_a88e_8cb3,
        ),
        (
            LABEL_WORK,
            "export async function findActivePostagePurchases(",
            "\n}\n",
            0x54ea_2fc6_cfc9_0d38,
        ),
        (
            LABEL_WORK,
            "export function channelLabelVoidDigest(",
            "\n}\n",
            0x45a8_a3c8_f18f_0b1c,
        ),
        (
            LABEL_WORK,
            "export async function lockShippableChannelLabel(",
            "\n}\n",
            0x7c19_f518_8b7c_a2d8,
        ),
        (
            HOST,
            "channelPickProductResolver:",
            "\n            },\n",
            0x7d51_5582_85b9_b2c4,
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

/// The words of a list that is written once, between two marks.
fn listed(source: &str, from: &str, to: &str) -> Vec<String> {
    let list = part(source, from, to);
    let words = list.split('"').skip(1).step_by(2);
    words.map(str::to_owned).collect()
}

#[test]
fn only_what_the_typescript_keeps_from_a_buyer_is_kept() {
    let kept = part(QUERIES, "const notForBuyer = {\n", "\n}");
    let kept: Vec<&str> = kept
        .lines()
        .skip(1)
        .map(|line| {
            let (column, value) = line.trim().split_once(": ").unwrap();
            assert_eq!(value, "null,", "{column}");
            column
        })
        .collect();
    assert_eq!(kept, shipments::SELLER_ONLY);
}

#[test]
fn what_needs_the_seller_is_named_in_the_same_words() {
    let buckets = "BUCKET_ORDER: readonly FulfillmentCommandCenterBucketId[] = [";
    let buckets = listed(COMMAND_CENTER, buckets, "]");
    assert_eq!(buckets, command_center::BUCKETS);
    let designed = listed(
        COMMAND_CENTER,
        "DESIGNED_CANCELLATION_REASONS = new Set([",
        "]",
    );
    assert_eq!(designed, command_center::DESIGNED);
    // The first source of the context is the one it asks for.
    let desk = DESK.replace('\r', "");
    let source = desk
        .split("\n  {\n    id: \"")
        .find(|source| source.contains("\n    ownerContext: \"fulfillment\","))
        .unwrap();
    let (source, about) = source.split_once('"').unwrap();
    assert_eq!(source, command_center::SOURCE);
    for (field, value) in [
        ("entity", command_center::ENTITY),
        ("target", command_center::ENTITY),
        ("peakSeverity", "critical"),
    ] {
        let line = format!("\n    {field}: \"{value}\",");
        let about = about.split("\n  },").next().unwrap();
        assert_eq!(about.matches(&line).count(), 1, "{field}");
    }
    let link = format!("\"{source}\": \"{}:id\",", command_center::LINK);
    assert_eq!(ATTENTION.matches(&link).count(), 1);
}

/// A history has a version only when everything in it is something the TypeScript knows.
#[test]
fn what_can_happen_to_a_return_is_named() {
    let known = part(
        RETURN_EVENTS,
        "export const evolveReturnShipment:",
        "assertNever(",
    );
    let known: Vec<&str> = known
        .split("case \"")
        .skip(1)
        .map(|case| case.split('"').next().unwrap())
        .collect();
    let named = returns::EVENTS.map(|(name, _)| format!("{}{name}", returns::EVENT));
    assert_eq!(known, named);
}

const BASE: &str = "/api/marketplace";

/// What the TypeScript still answers. It buys, prices and gives back postage, and keeps files.
const LEFT: [&str; 20] = [
    "POST /api/marketplace/account/sales/channel-postage/batch",
    "POST /api/marketplace/account/sales/channel-postage/buy",
    "POST /api/marketplace/account/sales/channel-postage/check",
    "POST /api/marketplace/account/sales/channel-postage/documents",
    "POST /api/marketplace/account/sales/channel-postage/drop",
    "POST /api/marketplace/account/sales/channel-postage/labels",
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
    "POST /api/marketplace/account/sales/shipments/{id}/label/purchase",
    "POST /api/marketplace/account/sales/shipments/{id}/label/void",
    "POST /api/marketplace/operations/return-intake/evidence",
];
/// The function that registers the routes of each part, and the file that has it.
const PARTS: [(&str, &str); 9] = [
    ("createAccountShipmentRoutes", ROUTES),
    ("createAccountSaleShipmentRoutes", ROUTES),
    ("createChannelPickRoutes", PICKS),
    ("createChannelPostageRoutes", POSTAGE),
    ("createChannelPackageRoutes", PACKAGES),
    ("createChannelShippingPreferencesRoutes", PREFERENCES),
    ("createReturnIntakeRoutes", RETURNS),
    ("createUnshippedOrderRoutes", UNSHIPPED),
    ("createSellerShippingSetupRoutes", SETUP),
];

/// What a function registers, each with its method, and with its parameters as a rule writes them.
fn routes(under: &str, code: &str) -> Vec<String> {
    let registered = code.split("\n  app.").skip(1);
    registered
        .filter_map(|rest| {
            let (method, rest) = rest.split_once('(').unwrap();
            if ["use", "onError"].contains(&method) {
                return None;
            }
            let path = rest.split('"').nth(1).unwrap();
            let segments = path
                .split('/')
                .map(|segment| match segment.strip_prefix(':') {
                    Some(name) => format!("{{{name}}}"),
                    None => segment.to_owned(),
                });
            let path = segments.collect::<Vec<_>>().join("/");
            let (under, path) = (under.trim_end_matches('/'), path.trim_end_matches('/'));
            Some(format!("{} {BASE}{under}{path}", method.to_uppercase()))
        })
        .collect()
}
/// A route the TypeScript gains must be moved here, or be left to it on purpose.
#[test]
fn every_route_is_here_or_left_on_purpose() {
    let mounts = part(API, "export function buildFulfillmentApi(", "\n}\n");
    let mounts: String = mounts.split_whitespace().collect();
    let (mut offered, mut mounted) = (Vec::new(), Vec::new());
    for route in mounts.split("app.route(\"").skip(1) {
        let (under, rest) = route.split_once("\",").unwrap();
        let (function, _) = rest.split_once('(').unwrap();
        let mut parts = PARTS.iter();
        let (_, source) = parts
            .find(|(name, _)| *name == function)
            .unwrap_or_else(|| panic!("{function} is not known here"));
        let code = part(source, &format!("export function {function}("), "\n}\n");
        offered.extend(routes(under, &code));
        mounted.push(function);
    }
    assert_eq!(mounted, PARTS.map(|(name, _)| name));
    offered.sort_unstable();
    let rules = CONTEXT.mount.rules;
    for left in LEFT {
        let (method, path) = left.split_once(' ').unwrap();
        let taken = |rule: &Rule| rule.method == method && takes(rule.path, path);
        assert!(!rules.iter().any(taken), "{left}");
    }
    let here = rules
        .iter()
        .map(|rule| format!("{} {}", rule.method, rule.path));
    let mut here: Vec<String> = here.chain(LEFT.map(str::to_owned)).collect();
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

/// A read waits for the projections that own the tables `context.json` names for its path, and for
/// all of them where it names none. A change waits for nothing.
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
    let mut named = Vec::new();
    for rule in CONTEXT.mount.rules {
        if rule.method != Method::GET {
            assert_eq!(rule.waits, Waits::None, "{}", rule.path);
            continue;
        }
        let path = rule.path.strip_prefix(BASE).unwrap();
        let mut routes = routes.iter();
        let route = routes.find(|route| takes(route["routePath"].as_str().unwrap(), path));
        let Some(route) = route else {
            assert_eq!(rule.waits, Waits::All, "{path}");
            continue;
        };
        named.push(route["routePath"].as_str().unwrap());
        let Waits::On(on) = rule.waits else {
            panic!("{path}");
        };
        let owners = list(&route["dependencies"]).iter().map(|one| {
            assert!(one["targetContextName"].is_null(), "{path}");
            owner(&one["readModelTable"])
        });
        let owners: BTreeSet<&str> = owners.collect();
        assert_eq!(on, owners.into_iter().collect::<Vec<_>>(), "{path}");
    }
    let mut routes = routes
        .iter()
        .map(|route| route["routePath"].as_str().unwrap());
    assert!(routes.all(|path| named.contains(&path)));
}

#[test]
fn a_caller_reads_the_same_words() {
    let words = WORDS.split_whitespace().collect::<Vec<_>>().join(" ");
    let said = |key: &str, told: &str| {
        let line = format!("\"fulfillment.features.shipments.api.route.{key}\": \"{told}\",");
        assert_eq!(words.matches(&line).count(), 1, "{key}");
    };
    let rules = CONTEXT.mount.rules.iter();
    let refused = rules.filter(|rule| matches!(rule.access, Access::Permission(_)));
    for rule in refused.chain([&RECOVERS, &MANAGES]) {
        let refusals = &rule.refusals;
        if [TAKE_IN, TAKES_IN].contains(&rule.access) {
            for told in [refusals.signed_out, refusals.forbidden] {
                let told = format!("\"{}\"", told.unwrap());
                assert!(RETURNS.contains(&told), "{told}");
            }
            continue;
        }
        said("authentication.required", rule.refusals.signed_out.unwrap());
        said("forbidden", rule.refusals.forbidden.unwrap());
    }
    for told in [returns::NO_FACILITY, returns::NO_IDENTIFIER] {
        assert!(RETURNS.contains(&format!("\"{told}\"")), "{told}");
    }
    for (source, told) in [
        (RETURNS, &[intake::NO_RETURN, intake::NO_PACKAGE][..]),
        (RETURNS, &[intake::NOT_EXPECTED, intake::POLICY]),
        (EVENT_STORE, &[intake::OVERTAKEN]),
        (
            RETURN_EVENTS,
            &[intake::NOT_ASKED_FOR, intake::NOT_TAKEN_IN],
        ),
        (RETURN_EVENTS, &[intake::TOO_EARLY, intake::ANOTHER_REMEDY]),
        (
            INTAKE,
            &[intake::NOTHING_NEW, intake::NO_REASON, intake::NO_CORRECTOR],
        ),
        (UNNAMED, &[intake::NOT_RECORDED, intake::ANOTHER_RETURN]),
        (UNNAMED, &[intake::NO_RECONCILER, intake::NO_RECONCILING]),
        (RETURNS, &[taking::NO_PACKAGE_ID]),
        (RETURNS, &[evidence::NOT_FOUND, evidence::EXPIRED]),
        (
            EVIDENCE,
            &[evidence::ELSEWHERE, evidence::MISSING, evidence::ALTERED],
        ),
        (RETURN_EVENTS, &[taking::NO_REMEDY, taking::NOT_OURS]),
        (RETURN_EVENTS, &[taking::OTHER_FACILITY, taking::NOT_ROUTED]),
        (
            INTAKE,
            &[
                taking::NOT_UPLOADED,
                taking::NOT_RETAINED,
                taking::SHORT_RETENTION,
            ],
        ),
        (
            INTAKE,
            &[
                taking::OTHER_RETENTION,
                taking::LATE_EVIDENCE,
                taking::NOT_CLEAN,
            ],
        ),
        (
            INTAKE,
            &[taking::NO_TYPE, taking::OTHER_EVIDENCE, taking::UNSHOWN],
        ),
        (
            INTAKE,
            &[taking::NO_OWNER, taking::NO_NEXT, taking::NOT_RECEIVED],
        ),
        (
            INTAKE,
            &[
                taking::NO_EVIDENCE,
                taking::EVIDENCE_TWICE,
                taking::NO_STATE,
            ],
        ),
        (
            INTAKE,
            &[taking::NO_DISPOSITION, taking::NOT_DONE, taking::NO_WEIGHT],
        ),
        (
            INTAKE,
            &[taking::NO_FACILITY, taking::NO_STATION, taking::NO_OPERATOR],
        ),
        (
            INTAKE,
            &[taking::NO_PACKAGE, taking::NO_SEAL, taking::NO_CUSTODY],
        ),
        (
            UNNAMED,
            &[
                taking::UNNAMED_REUSED,
                taking::UNNAMED_OTHER,
                taking::UNNAMED_NOT_RECEIVED,
            ],
        ),
        (
            UNNAMED,
            &[
                taking::UNNAMED_NO_EVIDENCE,
                taking::UNNAMED_EVIDENCE_TWICE,
                taking::UNNAMED_NO_WEIGHT,
            ],
        ),
        (
            UNNAMED,
            &[
                taking::UNNAMED_NO_FACILITY,
                taking::UNNAMED_NO_STATION,
                taking::UNNAMED_NO_OPERATOR,
            ],
        ),
        (
            UNNAMED,
            &[
                taking::UNNAMED_NO_PACKAGE,
                taking::UNNAMED_NO_SEAL,
                taking::UNNAMED_NO_CUSTODY,
            ],
        ),
        (
            UNNAMED,
            &[taking::UNNAMED_NO_OWNER, taking::UNNAMED_NO_NEXT],
        ),
    ] {
        for told in told {
            let is_said = source.contains(&format!("\"{told}\""));
            assert!(is_said, "{told}");
        }
    }
    said("idempotency.key.required", recovery::NO_KEY);
    said("request.failed", recovery::FAILED);
    for (source, told) in [
        (RUNTIME, changes::UNDER_REVIEW),
        (RULES, changes::DISPUTED),
        (RULES, changes::LOST),
        (ATTEMPT, shipments::NOT_FOUND),
        (RULES, packing::BUSY),
        (RUNTIME, recovery::UNAVAILABLE),
        (ATTEMPT, recovery::POISONED),
        (ATTEMPT, recovery::CONFLICTING),
    ] {
        assert_eq!(source.matches(&format!("\"{told}\"")).count(), 1, "{told}");
    }
    let words = CHANNEL_WORDS
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    for (key, (_, _, message, next)) in [
        ("invalid", preferences::INVALID),
        ("overLimit", preferences::OVER_LIMIT),
        ("changed", preferences::CHANGED),
        ("unavailable", preferences::UNAVAILABLE),
    ] {
        for (key, told) in [(key.to_owned(), message), (format!("{key}Action"), next)] {
            let key = format!("fulfillment.features.channelFulfillment.shippingPreferences.{key}");
            let line = format!("\"{key}\": \"{told}\",");
            assert_eq!(words.matches(&line).count(), 1, "{key}");
        }
    }
    let picks = [
        &pick_list::WORDS[..],
        &pick_queue::WORDS,
        &pick_session::WORDS,
    ];
    for (key, told) in picks.into_iter().flatten() {
        let line = format!("\"fulfillment.features.channelFulfillment.picks.{key}\": \"{told}\",");
        assert_eq!(words.matches(&line).count(), 1, "{key}");
    }
    said("shipment.not.found", shipments::NOT_FOUND);
    said("shipment.not.found.2", shipments::NOT_FOUND);
    said("packing.slips.require.shipments", shipments::NO_SLIPS);
    said(
        "packing.slips.too.many.shipments",
        shipments::TOO_MANY_SLIPS,
    );
}

/// The receipt of a change is found by these names, whichever host made it.
#[test]
fn a_change_is_called_the_same() {
    let runtime = RUNTIME.replace('\r', "");
    for command in [
        Command::Start,
        Command::Confirm(String::new()),
        Command::Unconfirm(String::new()),
        Command::SetQuantity(String::new(), 1.0),
        Command::Pack(1.0),
        Command::Dispatch,
        Command::Deliver,
        Command::Return(None),
        Command::Except {
            kind: String::new(),
            notes: None,
        },
        Command::Cancel,
    ] {
        let (kind, status) = command.names();
        let from = format!("commandKind: \"{kind}\",");
        let made = part(&runtime, &from, "context,");
        let status = format!("successStatus: \"{status}\",");
        assert!(made.contains(&status), "{kind}");
        let of_a_line = command.target().is_some();
        assert_eq!(made.contains("target: params.lineId,"), of_a_line, "{kind}");
        for (field, _) in command.request().as_object().unwrap() {
            let of = format!("{field}: params.{field}");
            assert!(made.contains(&of), "{kind} {field}");
        }
    }
}

/// What TCGplayer calls each condition, and the fields of a card that Catalog's own seed names.
#[test]
fn a_card_is_known_by_the_same_words() {
    let groups = part(SKU_WORDS, "export const tcgplayerConditionSynonyms", "];\n");
    let mut told = BTreeSet::new();
    for group in groups.split("optionKey: ").skip(1) {
        let mut words = group.split('"').skip(1).step_by(2);
        let code = words.next().unwrap();
        told.extend(words.map(|word| (word.to_lowercase(), code)));
    }
    let known = pick_sources::CONDITIONS.map(|(word, code)| (word.to_owned(), code));
    assert_eq!(BTreeSet::from(known), told);
    for (name, id) in [
        ("cardNumber", "fld_seed_card_number"),
        ("set", "fld_seed_set"),
        ("expansion", "fld_seed_expansion"),
        ("cardVariant", "fld_seed_card_variant"),
    ] {
        let line = format!(" {name}: \"{id}\" as SeedFieldId,");
        assert_eq!(SEED.matches(&line).count(), 1, "{name}");
    }
}

/// What a facility can find, in the words of the TypeScript, and how long a picture of it is kept.
#[test]
fn what_a_facility_finds_is_named_the_same() {
    for (list, known) in [
        ("returnIntakeDiscrepancyTypes", &taking::TYPES[..]),
        ("returnIntakePackageConditions", &taking::PACKAGES),
        ("returnIntakeSealConditions", &taking::SEALS),
        ("returnIntakeDispositions", &taking::DISPOSITIONS),
    ] {
        let list = format!("export const {list} = [");
        assert_eq!(listed(INTAKE, &list, "]"), known, "{list}");
    }
    let days = format!(
        "export const RETURN_INTAKE_EVIDENCE_RETENTION_DAYS = {};",
        taking::RETENTION_DAYS
    );
    assert_eq!(INTAKE.matches(&days).count(), 1);
    assert_eq!(evidence::MOST, 10 * 1024 * 1024);
    let most = "export const RETURN_INTAKE_EVIDENCE_MAX_BYTES = 10 * 1024 * 1024;";
    assert_eq!(EVIDENCE.matches(most).count(), 1);
    let kinds = part(EVIDENCE, "const contentTypeExtensions = {", "}");
    let kinds: Vec<&str> = kinds.split('"').skip(1).step_by(2).collect();
    let known = evidence::KINDS.map(|(kind, ending)| [kind, ending]);
    assert_eq!(kinds, known.concat());
    let [none, long, odd] = taking::KEY_WORDS;
    let name = "The idempotency key";
    assert_eq!(
        COMMAND_KEY.matches(&format!("name = \"{name}\"")).count(),
        1
    );
    for (told, words) in [
        (none, "`${name} is required.`"),
        (long, "`${name} must be ${maxLength} characters or fewer.`"),
        (odd, "`${name} contains characters that cannot be used.`"),
    ] {
        assert_eq!(COMMAND_KEY.matches(words).count(), 1, "{words}");
        let words = words
            .replace("${name}", name)
            .replace("${maxLength}", "200");
        assert_eq!(words, format!("`{told}`"));
    }
}

/// The bucket is the one that the TypeScript API is given for the pictures of a listing.
#[test]
fn a_bucket_is_named_as_the_typescript_names_it() {
    let names = part(CONFIG, "function loadListingPhotoStorageConfig(", "\n}\n");
    for setting in evidence::SETTINGS {
        let named = format!("EnvName: \"{}\",", setting.name);
        assert_eq!(names.matches(&named).count(), 1, "{}", setting.name);
    }
    let made = part(
        HOST_START,
        "function createReturnIntakeEvidenceStorage(",
        "\n  }\n",
    );
    assert!(made.contains("createS3ObjectStorage({ ...storageConfig,"));
    let given = "createReturnIntakeEvidenceStorage(config.listingPhotoStorage)";
    assert_eq!(HOST_START.matches(given).count(), 1);
}
