//! The TypeScript this crate follows, and what the context says about itself. When one of the
//! pinned parts changes, carry the change over, or see that nothing here depends on it, and then
//! take the hash the failure names.

use crate::{
    CONTEXT, actions, agent_changes, agent_shipments, changes, command_center, evidence,
    evidence_upload, intake, label_words,
    packing::{self, Command},
    pick_list, pick_queue, pick_session, pick_sources, preferences, recovery, return_words,
    returns, review_words,
    routes::{MANAGES, RECOVERS, TAKE_IN, TAKES_IN},
    ship_to, shipments, taking,
};
use chase_sets_api_mounts::{Access, Waits};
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
const CARRIER_EVENTS: &str = include_str!("../../../read-model/carrier-event-retry.ts");
const EASYPOST: &str =
    include_str!("../../../../../../../infrastructure/easypost-postage/index.ts");
const LABELS: &str = include_str!("../../../../../../../contracts/postage-labels/index.ts");
const COMMAND_CENTER: &str = include_str!("../../../read-model/command-center.ts");
const ACTIONS: &str = include_str!("../../../domain/shipment-action.ts");
const ATTEMPT: &str = include_str!("../../../domain/mutation-attempt.ts");
const NEXT_STEP: &str = include_str!("../../../domain/next-step-choice.ts");
const HOLD: &str = include_str!("../../../read-model/payment-hold.ts");
const SHIPMENT: &str = include_str!("../../../domain/domain.ts");
const RULES: &str = include_str!("../../../domain/common.ts");
const FUNDING: &str =
    include_str!("../../../../../../settlement/features/wallets/api/channel-label-funding.ts");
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
const RETURN_LABELS: &str = include_str!("../../../../channel-fulfillment/api/return-label.ts");
const RETURN_LABEL_RULES: &str =
    include_str!("../../../../channel-fulfillment/domain/return-label.ts");
const RETURN_LABEL_STORE: &str =
    include_str!("../../../../channel-fulfillment/read-model/return-labels.ts");
const BATCH_LIMITS: &str = include_str!("../../../../channel-fulfillment/api/postage-contract.ts");
const BATCH_RULES: &str = include_str!("../../../../channel-fulfillment/domain/postage.ts");
const PLANNED_WITH: &str = include_str!("../../../../channel-fulfillment/api/package-rules.ts");
const SHEETS: &str = include_str!("../../../../channel-fulfillment/api/label-sheets.ts");
const IMAGES: &str = include_str!("../../../../channel-fulfillment/api/label-image.ts");
const PACKAGE_STATES: &str =
    include_str!("../../../../channel-fulfillment/read-model/package-projection.ts");
const PLANNED_FROM: &str =
    include_str!("../../../../channel-fulfillment/integrations/observations.ts");
const KNOWN_MEASURES: &str =
    include_str!("../../../../../../catalog/features/product-measures/read-model/queries.ts");
const SHIP_TO: &str = include_str!("../../../../channel-fulfillment/domain/ship-to.ts");
const CORRECTIONS: &str =
    include_str!("../../../../channel-fulfillment/read-model/ship-to-corrections.ts");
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
const KEPT_SHIP_TO: &str = include_str!(
    "../../../../../../channels/features/order-fulfillment-observations/read-model/ship-to.ts"
);
const OBSERVATIONS: &str = include_str!(
    "../../../../../../channels/features/order-fulfillment-observations/api/runtime.ts"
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
const UNNAMED_STORE: &str =
    include_str!("../../../../return-shipments/api/unidentified-package-event-store.ts");
const EVIDENCE: &str = include_str!("../../../../return-shipments/api/evidence.ts");
const RETURN_RULES: &str = include_str!("../../../../return-shipments/domain/common.ts");
const COMMAND_KEY: &str = include_str!("../../../../../../../contracts/primitives/command-key.ts");
const COMMANDS: &str =
    include_str!("../../../../../../../contracts/event-core/command-handler-internal.ts");
const EVENT_STORE: &str =
    include_str!("../../../../../../../infrastructure/event-core-postgres/event-store.ts");
const SETUP: &str = include_str!("../../../../seller-checkout-readiness/api/route.ts");
const SETUP_FACTS: &str =
    include_str!("../../../../seller-checkout-readiness/read-model/queries.ts");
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

/// What an earlier attempt is stored as, and the action it was.
#[test]
fn an_attempt_is_known_by_its_command() {
    let known = part(SHIPMENT_AGENTS, "const ACTION_BY_COMMAND:", "\n};");
    let known: Vec<&str> = known.split('"').skip(1).step_by(2).collect();
    assert_eq!(known.len(), 18);
    for pair in known.chunks(2) {
        assert_eq!(agent_shipments::action_of(pair[0]), Some(pair[1]));
        assert_eq!(actions::named(pair[1]), Some(pair[1]));
    }
    assert_eq!(agent_shipments::action_of("next-step"), None);
}

#[test]
fn the_typescript_is_the_one_this_follows() {
    let pins = [
        (
            SHIPMENT_AGENTS,
            "function rejectDryRun(",
            "\nfunction readRequiredString(",
            0xd6c0_f148_1b13_ee24,
        ),
        (
            SHIPMENT_AGENTS,
            "function readAddressValue(",
            "\nfunction shipmentUriParts(",
            0xc673_1f29_ac9b_131a,
        ),
        (
            SHIPMENT_AGENTS,
            "function shipmentReceipt(",
            "\nexport function createFulfillmentShipmentMcpHandlers(",
            0x0f59_efb2_cc2e_09ab,
        ),
        (
            SHIPMENT_AGENTS,
            "  const purchaseLabel: McpToolHandler",
            "\n  const getTracking: McpToolHandler",
            0xc29e_cec5_3027_051e,
        ),
        (
            NEXT_STEP,
            "export const SHIPMENT_NEXT_STEP_CHOSEN",
            "",
            0x535b_3d33_f61b_0671,
        ),
        (
            RUNTIME,
            "    chooseNextStep:",
            "\n    recoverShipmentMutation:",
            0x297a_1e00_69ff_57d5,
        ),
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
            RETURN_AGENTS,
            "function requiredId<",
            "\nexport function createFulfillmentReturnIntakeMcpHandlers",
            0x21a6_3b93_2b68_9d8e,
        ),
        (
            RETURN_AGENTS,
            "  const complete: McpToolHandler",
            "",
            0x782b_9305_5f7e_abfd,
        ),
        (
            PREFERENCE_AGENTS,
            "function seller(",
            "\n    \"fulfillment.update-channel-shipping-preferences\"",
            0x4c6c_b1be_6677_7132,
        ),
        (
            PREFERENCE_AGENTS,
            "    \"fulfillment.update-channel-shipping-preferences\"",
            "",
            0xcee9_4c34_2c90_d911,
        ),
        (
            RETURN_LABELS,
            "const key = (name: string)",
            "",
            0xf14a_36c8_a47e_e3d5,
        ),
        (
            RETURN_LABEL_RULES,
            "export const returnLabelKind",
            "",
            0x4c1e_7a9c_8dec_031e,
        ),
        (
            RETURN_LABEL_STORE,
            "export async function listReturnLabelPurchases(",
            "\n}\n",
            0xcd1b_ee89_3709_2a7f,
        ),
        (
            RETURN_LABEL_STORE,
            "export async function startReturnLabelVoid(",
            "",
            0xd983_390c_627d_bd3a,
        ),
        (
            POSTAGE,
            "function returnLabelOf(",
            "\n}\n",
            0xd903_c93b_9d7d_ace2,
        ),
        (
            POSTAGE,
            "const returnFailures",
            "\n/** Reviews and buys",
            0xa4a9_313e_44e4_ba41,
        ),
        (
            POSTAGE,
            "const returnLabels = postage?.returnLabels;",
            "\n  return app;",
            0x053c_127e_4696_717b,
        ),
        (
            BATCHES,
            "createReturnLabels({",
            "\n    });",
            0x485a_84e0_23b3_5824,
        ),
        (
            ROUTES,
            "function readAddress(",
            "\nfunction parseShipmentIds(",
            0xa58a_a595_f7ee_001a,
        ),
        (
            ROUTES,
            "app.post(\"/sales/shipments/:id/label/purchase\"",
            "\n  });\n",
            0x983a_89df_c178_5554,
        ),
        (
            ROUTES,
            "app.post(\"/sales/shipments/:id/label/void\"",
            "\n  });\n",
            0x86f8_320b_f509_7dee,
        ),
        (
            RUNTIME,
            "function postageAddressFromSnapshot(",
            "\nfunction normalizePackagePlanSnapshot(",
            0xa853_7bac_e8b2_4a8c,
        ),
        (
            RUNTIME,
            "function postagePackageFromShippingPlan(",
            "\nfunction postageProviderErrorCode(",
            0x6992_3744_4750_00a4,
        ),
        (
            RUNTIME,
            "function postageProviderErrorCode(",
            "\nfunction assertPostagePolicyCompliance(",
            0x8f7e_5135_8e9b_21ea,
        ),
        (
            RUNTIME,
            "function assertPostagePolicyCompliance(",
            "\n}\n",
            0xe297_7f7c_7bae_422a,
        ),
        (
            RUNTIME,
            "  async function requireStoredShipmentAcceptsLabelPurchase(",
            "\n  /",
            0xeaf7_5e10_c45f_11bc,
        ),
        (
            RUNTIME,
            "  function unfinishedPostageOperation(",
            "\n  }\n",
            0xa5fc_90e2_8216_0847,
        ),
        (
            RUNTIME,
            "  async function attachPurchasedLabelForOperation(",
            "\n  }\n",
            0xeb9b_4c65_0ac8_7457,
        ),
        (
            RUNTIME,
            "  async function closeUnboughtPurchase(",
            "\n  }\n",
            0xac49_c455_bf36_18ed,
        ),
        (
            RUNTIME,
            "  async function giveBackUninsuredLabel(",
            "\n  }\n",
            0x001c_8863_4a73_5d56,
        ),
        (
            RUNTIME,
            "    purchaseUspsLabel: async (params, context) => {",
            "\n    },\n",
            0x413f_6f63_ea40_ee63,
        ),
        (
            RUNTIME,
            "    voidLabel: async (params, context) => {",
            "\n    },\n",
            0x7f23_1c96_043d_5030,
        ),
        (
            LABEL_WORK,
            "function opaqueProviderKey(",
            "\n}\n",
            0x4cfd_7970_6f11_5375,
        ),
        (
            LABEL_WORK,
            "export async function reservePostageOperation(",
            "\n}\n",
            0x0a93_c8fa_585d_eaf4,
        ),
        (
            LABEL_WORK,
            "export async function claimReservedPostageOperation(",
            "\n}\n",
            0xa644_b035_76ec_0819,
        ),
        (
            LABEL_WORK,
            "export async function takeOverBoughtPostageOperation(",
            "\n}\n",
            0x62b3_7bb5_b747_3aa7,
        ),
        (
            LABEL_WORK,
            "export async function transitionPostageOperation(",
            "\n}\n",
            0xe05f_9924_5026_8da9,
        ),
        (
            LABEL_WORK,
            "export async function voidUnusedPurchasedLabel(",
            "\n}\n",
            0xe35c_9f74_d0d4_896b,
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
            SETUP_RUNTIME,
            "  const readReadiness:",
            "\n  };\n",
            0x8db1_ab19_3a3d_51f7,
        ),
        (
            SETUP_RUNTIME,
            "    async resolveOrigin(",
            "\n    },\n",
            0x665f_62fa_cf73_c86a,
        ),
        (
            SETUP_FACTS,
            "const labelPreferences:",
            "",
            0x3481_45e0_d110_b2a7,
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
            0xa2da_71a2_2510_03d0,
        ),
        (
            UNNAMED_STORE,
            "import type { EventStore }",
            "",
            0xaa5b_4a3e_a848_ae36,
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
            "  app.post(\"/evidence\", async",
            "\n  });\n",
            0x6185_4e6a_acaf_1b99,
        ),
        (
            RETURNS,
            "function requiredFacilityId(",
            "\nfunction isConcurrencyConflict(",
            0x054a_16c3_a801_1242,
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
            "    uploadEvidence: (input) =>",
            "\n    getEvidence: async (",
            0x4bdf_7806_f08f_d247,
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
            "function hasExpectedSignature(",
            "\nexport async function verifyStoredReturnIntakeEvidence(",
            0x55e3_14c8_e2d1_3493,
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
            SETUP_RUNTIME,
            "    async invalidateAnonymousOwner(",
            "\n    },\n",
            0x84d8_4afe_c3f7_71d3,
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
            0x1f78_f17b_25f7_927b,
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
            POSTAGE,
            "  app.post(\"/ready\"",
            "\n  });\n",
            0xbf59_6a2c_7bb2_d400,
        ),
        (
            POSTAGE,
            "  app.post(\"/batch\"",
            "\n  });\n",
            0xac3b_48cb_4362_df0f,
        ),
        (
            POSTAGE,
            "  app.post(\"/drop\"",
            "\n  });\n",
            0xd076_8469_7bbe_ebed,
        ),
        (
            POSTAGE,
            "  app.post(\"/ship-to\"",
            "\n  });\n",
            0xa61d_3b25_6107_a3e8,
        ),
        (
            POSTAGE,
            "  app.post(\"/ship-to/correct\"",
            "\n  });\n",
            0x59e9_68f2_d0c1_1f74,
        ),
        (
            POSTAGE,
            "const recordId =",
            "\nconst digestValue",
            0x0254_edb3_5b03_6f0b,
        ),
        (POSTAGE, "function body(", "\n}\n", 0x9923_540f_a21d_982b),
        (
            POSTAGE,
            "    case \"address_invalid\":",
            "    case \"not_voidable\":",
            0xd194_9e45_2d9f_8417,
        ),
        (
            BATCHES,
            "const shipToBlockText:",
            "\n};\n",
            0x559f_459e_158d_c8e1,
        ),
        (BATCHES, "function words(", "\n}\n", 0x7efb_f1dd_850b_bf41),
        (BATCHES, "function blocked(", "\n}\n", 0x6940_40d5_e71e_fd34),
        (BATCHES, "function printed(", "\n}\n", 0xf853_88f0_2023_a024),
        (
            BATCHES,
            "const shipToRenewAfterMs =",
            "\n",
            0x4d63_53f8_5876_bcc7,
        ),
        (
            BATCHES,
            "  async function holding(",
            "\n  }\n",
            0xa33d_3354_d193_f3b0,
        ),
        (
            BATCHES,
            "  async function follow(",
            "\n  }\n",
            0x78c2_4eed_e0ce_02ab,
        ),
        (
            BATCHES,
            "  async function addressed(",
            "\n  }\n",
            0x2f47_88c0_afbd_90df,
        ),
        (
            BATCHES,
            "  async function renew(",
            "\n  }\n",
            0x9ed9_2d0e_8c96_6277,
        ),
        (
            BATCHES,
            "  async function shipToOf(",
            "\n  }\n",
            0x72c1_58e0_fd16_c455,
        ),
        (
            BATCHES,
            "  async function received(",
            "\n  }\n",
            0xc242_8323_fecb_22db,
        ),
        (
            BATCHES,
            "    async shipTo(",
            "\n    },\n",
            0xc92d_3c03_5e8d_56c7,
        ),
        (
            BATCHES,
            "    async correctShipTo(",
            "\n    },\n",
            0x5ca3_5c61_e180_f4c1,
        ),
        (
            BATCH_LIMITS,
            "export type ChannelShipToView =",
            "\n}>;\n",
            0x17f1_15dd_7e93_0e8d,
        ),
        (
            BATCH_RULES,
            "export function normalized(",
            "\n}\n",
            0x4405_3717_e3a0_0d93,
        ),
        (
            BATCH_RULES,
            "export function addressKey(",
            "\n}\n",
            0x3186_c397_9f44_6d7f,
        ),
        (
            SHIP_TO,
            "export const shipToFields =",
            "",
            0xcfd4_296c_3413_53d6,
        ),
        (
            CORRECTIONS,
            "const correctionTableSql =",
            "`;",
            0x6d8d_e200_ca66_c69c,
        ),
        (
            CORRECTIONS,
            "export function shipToCorrectionStamp(",
            "\n}\n",
            0x50ba_4ccd_af97_0e87,
        ),
        (
            CORRECTIONS,
            "export const shipToCorrectionStream =",
            "\n}\n",
            0x29a4_19b4_d1eb_93e8,
        ),
        (CORRECTIONS, "const lockSql =", "\n", 0x462c_70f1_fca2_1be1),
        (
            CORRECTIONS,
            "export async function readShipToCorrections(",
            "\n}\n",
            0x4957_a163_0449_5a4c,
        ),
        (
            CORRECTIONS,
            "export async function changeShipToCorrection(",
            "\n}\n",
            0xf77c_9d66_03b4_6c2e,
        ),
        (
            CORRECTIONS,
            "export async function readLapsedShipToCorrections(",
            "\n}\n",
            0xe20e_45ce_76ce_ecf0,
        ),
        (
            CORRECTIONS,
            "export async function renewShipToCorrection(",
            "\n}\n",
            0x3b6a_bc17_fc6e_467d,
        ),
        (
            KEPT_SHIP_TO,
            "export async function readKeptShipTo(",
            "\n}\n",
            0x6d7b_3a43_d446_a329,
        ),
        (
            OBSERVATIONS,
            "    async shippingAddresses(",
            "\n    },\n",
            0x5b6b_4598_0e37_4caa,
        ),
        (
            OBSERVATIONS,
            "    async keptShippingAddress(",
            "\n    },\n",
            0x3e37_8e09_6b14_2812,
        ),
        (
            HOST,
            "            channelShipToResolver:",
            "          } satisfies ChannelPickPorts",
            0x5459_c065_170c_b1a1,
        ),
        (
            POSTAGE,
            "    default:\n",
            "\n    }\n",
            0x25cb_9eda_ae25_9d94,
        ),
        (
            BATCH_RULES,
            "export function labelVoid(",
            "\n}\n",
            0x18e7_ff33_ff8b_51ec,
        ),
        (
            BATCH_RULES,
            "export function packageState(",
            "\n}\n",
            0x0ce2_b5dd_a54d_c8fe,
        ),
        (
            BATCH_RULES,
            "export function purchaseTarget(",
            "\n}\n",
            0x3f20_b551_5511_dfad,
        ),
        (
            BATCH_RULES,
            "export function anotherPurchaseTarget(",
            "\n}\n",
            0xcafa_f1ba_7405_2ef2,
        ),
        (
            BATCH_RULES,
            "export function holdsLabelTarget(",
            "\n}\n",
            0x4595_e58c_3850_0fe8,
        ),
        (BATCHES, "const quoteFreshMs =", "\n", 0x7f59_a093_f98d_b97b),
        (
            BATCHES,
            "const unfinishedBatchLimit =",
            "\n\n",
            0xe3ad_3532_1092_d347,
        ),
        (
            BATCHES,
            "const reasonText:",
            "\n};\n",
            0x0f91_c330_d940_a023,
        ),
        (BATCHES, "const voidText:", "\n};\n", 0x43c7_81d3_da05_909a),
        (BATCHES, "function named(", "\n}\n", 0x40e5_9956_b37e_5d5c),
        (BATCHES, "function notes(", "\n}\n", 0xb7fc_7151_75a4_a76b),
        (BATCHES, "function view(", "\n}\n", 0xf66b_7055_7150_70fc),
        (
            BATCHES,
            "function neverStarted(",
            "\n}\n",
            0x917c_aee3_c22e_17b9,
        ),
        (
            BATCHES,
            "  async function confirmBatch(",
            "\n  }\n",
            0x7d96_72fc_92f4_0056,
        ),
        (
            BATCHES,
            "  async function leadOf(",
            "\n  /**\n   * The purchases that hold a label",
            0xa1fc_ac22_eedb_687c,
        ),
        (
            BATCHES,
            "  function tooOldToStart(",
            "\n  }\n",
            0x8fac_ae1a_434b_68c0,
        ),
        (
            BATCHES,
            "  async function voids(",
            "\n  }\n",
            0x1526_a45b_d86d_7314,
        ),
        (
            BATCHES,
            "  async function closeUnbought(",
            "\n  }\n",
            0x8ec2_935d_aae2_1dfd,
        ),
        (
            BATCHES,
            "  async function closeUnstarted(",
            "\n  }\n",
            0x9ebe_c7c2_6078_2ee2,
        ),
        (
            BATCHES,
            "  function reserveAnother(",
            "\n  }\n",
            0x1907_7a96_f132_981e,
        ),
        (
            BATCHES,
            "  function paidFor(",
            "\n  }\n",
            0xd628_ffaf_3936_e890,
        ),
        (
            BATCHES,
            "  async function progress(",
            "\n  }\n",
            0xee36_de61_cb13_cb01,
        ),
        (
            BATCHES,
            "  async function unfinished(",
            "\n  }\n",
            0xf50e_6922_ff90_aaab,
        ),
        (
            BATCHES,
            "    async ready(",
            "\n    },\n",
            0xd9dd_87f8_0dc2_6f2d,
        ),
        (
            BATCHES,
            "    async batch(",
            "\n    },\n",
            0x70b2_341e_f509_d189,
        ),
        (
            BATCHES,
            "    async drop(",
            "\n    },\n",
            0x8b29_2787_ecdc_d4f2,
        ),
        (
            BATCHES,
            "    async work(",
            "\n    },\n",
            0xeb16_1b02_b629_4993,
        ),
        (
            PICK_ORDERS,
            "export async function countUnshippedChannelPackages(",
            "\n}\n",
            0x8d0f_9bf3_53f8_a916,
        ),
        (
            PICK_ORDERS,
            "const unshippedLabels =",
            "\n\n",
            0x90a1_777c_a3c0_72b9,
        ),
        (
            PICK_ORDERS,
            "export async function unfinishedPostageBatches(",
            "\n}\n",
            0xbefa_5350_72a1_820a,
        ),
        (
            PICK_ORDERS,
            "export async function visibleChannelRecords(",
            "\n}\n",
            0xe222_d571_d050_8e51,
        ),
        (
            PICK_ORDERS,
            "export async function readReadyChannelRecords(",
            "\n}\n",
            0xba8f_02a7_787e_7f27,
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
        (
            BATCHES,
            "    async documents(",
            "\n    },\n",
            0xcb10_1c88_b192_1835,
        ),
        (
            BATCHES,
            "  async function labelPlan(",
            "\n  }\n",
            0x3543_c2e7_5408_54d9,
        ),
        (
            BATCHES,
            "  async function chosenPlan(",
            "\n  }\n",
            0xe33a_e8e7_eabb_745a,
        ),
        (
            BATCHES,
            "  async function reviewedPlan(",
            "\n  }\n",
            0xd0dc_1f6c_193a_6408,
        ),
        (
            BATCHES,
            "  async function labelSender(",
            "\n  }\n",
            0x3a41_b83a_9354_4ac6,
        ),
        (
            BATCHES,
            "  function refunds(",
            "\n  }\n",
            0xe64a_7a02_c0c6_82df,
        ),
        (
            BATCHES,
            "function asWeighed(",
            "\n}\n",
            0xe4cc_8f43_a171_9a76,
        ),
        (
            BATCHES,
            "async function letterLimit(",
            "\n}\n",
            0xb3e7_1d2f_82fa_2dfc,
        ),
        (
            BATCHES,
            "function printedSender(",
            "\n}\n",
            0x41c9_4cc4_96db_41d3,
        ),
        (
            BATCHES,
            "function complete(",
            "\n}\n",
            0xd011_983d_65ec_e595,
        ),
        (
            BATCHES,
            "function onChannel(",
            "\n}\n",
            0x02cb_6f2c_344a_dae9,
        ),
        (
            BATCH_RULES,
            "export const channelPostageServices =",
            "\n\n",
            0x7a1c_a99c_36a6_e567,
        ),
        (
            BATCH_RULES,
            "export function postageService(",
            "\n}\n",
            0x6bae_b15a_e1a8_f41b,
        ),
        (
            BATCH_RULES,
            "function address(",
            "\n}\n",
            0xda6d_2b57_13ab_51a1,
        ),
        (
            BATCH_RULES,
            "const letterValueLimitCents =",
            "\n",
            0x1ade_9fe8_2b5c_773e,
        ),
        (
            BATCH_RULES,
            "export function verifiedUsdCents(",
            "\n}\n",
            0xc95e_d1b0_b963_d392,
        ),
        (
            BATCH_RULES,
            "export function channelLabelPlan(",
            "\n}\n",
            0xd565_2cf6_1648_795f,
        ),
        (
            BATCH_RULES,
            "export function withoutInsurance(",
            "\n}\n",
            0x641c_0973_24b4_5036,
        ),
        (
            BATCH_RULES,
            "export function weighedPlan(",
            "\n}\n",
            0x743b_b4bf_dc33_b62f,
        ),
        (
            BATCH_RULES,
            "export function withService(",
            "\n}\n",
            0xf797_e159_24f3_e165,
        ),
        (
            BATCH_RULES,
            "export function preferredService(",
            "\n}\n",
            0xd2b2_d0f4_dc17_a0f8,
        ),
        (
            BATCH_RULES,
            "export const letterCardsReason =",
            "\n",
            0x71e9_3be4_07b9_7630,
        ),
        (
            BATCH_RULES,
            "export function serviceChoices(",
            "\n}\n",
            0x825e_df64_047e_6b53,
        ),
        (
            BATCH_RULES,
            "export function combineKey(",
            "\n}\n",
            0x5653_e86f_93ff_9f69,
        ),
        (
            BATCH_RULES,
            "export function combinedOrder(",
            "\n}\n",
            0x0aba_473a_c396_899a,
        ),
        (
            BATCH_RULES,
            "export function shipmentInputs(",
            "\n}\n",
            0x9073_8681_a9f5_fd73,
        ),
        (
            BATCH_RULES,
            "export function senderKey(",
            "\n}\n",
            0xc8a1_aab7_e985_bf07,
        ),
        (
            BATCH_RULES,
            "export function anotherReasonsFor(",
            "\n}\n",
            0x5372_67aa_6c5c_cfcc,
        ),
        (
            PLANNED_WITH,
            "export type PackageRules =",
            "",
            0x0205_98a5_9317_6710,
        ),
        (
            PLANNED_FROM,
            "export async function planChannelRecord(",
            "\n}\n",
            0x7003_132b_8fa9_7393,
        ),
        (
            PREFERENCE_RULES,
            "export function letterWeightLimit(",
            "\n}\n",
            0x6887_7f03_0c17_bf6e,
        ),
        (
            PREFERENCE_RULES,
            "export function preferredPolicy(",
            "\n}\n",
            0x3e57_4506_f0b4_0aae,
        ),
        (
            SHEETS,
            "export const labelSheetSizes",
            "\n/**",
            0x674b_14d3_1a62_bb50,
        ),
        (
            SHEETS,
            "export const labelSheetPartPackages =",
            "\n",
            0x3c24_b3a2_1e37_236a,
        ),
        (
            PACKAGE_STATES,
            "export async function readChannelPackageStates(",
            "\n}\n",
            0x78f7_8905_387c_2df5,
        ),
        (
            PACKAGE_STATES,
            "export function applyChannelPackageEvent(",
            "\n}\n",
            0x4e87_eaec_8d38_8505,
        ),
        (
            CARDS,
            "export async function readSlipLines(",
            "",
            0x3591_c8c3_b1e2_50f1,
        ),
        (
            KNOWN_MEASURES,
            "export async function listResolvedProductMeasuresByProductIds(",
            "\n}\n",
            0x4ad0_7cbe_181a_04a1,
        ),
        (
            PLANNED_FROM,
            "async function plan(",
            "\n}\n",
            0xc815_3712_5253_7194,
        ),
        (
            ROUTES,
            "const providerWebhookContext = {",
            "\n}",
            0x7b61_1f69_d31d_5ae6,
        ),
        (
            ROUTES,
            "function isPostageWebhookVerificationError(",
            "\n}\n",
            0xb891_7019_f097_83e7,
        ),
        (
            ROUTES,
            "export function createPostageProviderWebhookRoutes(",
            "\n}\n",
            0x3b3a_5539_4353_c2a2,
        ),
        (
            RUNTIME,
            "async function reservePostageProviderEvent(",
            "\n}\n",
            0x23a2_60bc_1c8c_17b7,
        ),
        (
            RUNTIME,
            "async function recordProcessedPostageProviderEvent(",
            "\n}\n",
            0xc0fd_54ef_821a_1879,
        ),
        (
            RUNTIME,
            "  async function settleReservedCarrierEvent(",
            "\n  }\n",
            0xbb20_6f6f_7431_8494,
        ),
        (
            RUNTIME,
            "    processPostageProviderWebhook: async (",
            "\n    },\n",
            0x2fa7_2bff_d20d_2e10,
        ),
        (
            CARRIER_EVENTS,
            "export function storedCarrierEvent(",
            "\n}\n",
            0xb291_bcf9_7dc4_9b9f,
        ),
        (
            EASYPOST,
            "export function createEasyPostPostageWebhookGateway(",
            "",
            0xe90b_9b70_02a1_09a4,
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

/// How the labels of a selection are reviewed before any is bought.
#[test]
fn labels_are_reviewed_as_the_incumbent_does() {
    let pins = [
        (
            POSTAGE,
            "function recordIds(",
            "\n}\n",
            0x8193_acef_1b24_f463,
        ),
        (
            POSTAGE,
            "function separateIds(",
            "\n}\n",
            0x670b_62a5_9553_b900,
        ),
        (
            POSTAGE,
            "function weightsOf(",
            "\n}\n",
            0x2528_c467_e866_d51e,
        ),
        (
            POSTAGE,
            "function anotherOf(",
            "\n}\n",
            0x5a13_e801_d770_d764,
        ),
        (
            POSTAGE,
            "function servicesOf(",
            "\n}\n",
            0x6411_2897_b8a6_ba93,
        ),
        (POSTAGE, "const choices =", "\n}\n", 0xf841_f8aa_e6bb_1c19),
        (POSTAGE, "function failure(", "\n}\n", 0x16aa_3a0f_0c80_e6fd),
        (
            POSTAGE,
            "  app.post(\"/preview\"",
            "\n  });\n",
            0xa0fe_acb0_8c14_c01f,
        ),
        (
            BATCHES,
            "const quotesPerEvent =",
            "\n",
            0x8777_632b_2728_3988,
        ),
        (BATCHES, "const quotedType =", "\n", 0xaf9b_e644_8ce6_4860),
        (BATCHES, "const keptType =", "\n", 0x4cb8_2609_fbfb_4b39),
        (
            BATCHES,
            "const exclusionText:",
            "\n};\n",
            0xd9da_a575_d2d6_e524,
        ),
        (
            BATCHES,
            "const anotherBlockText:",
            "\n};\n",
            0x2025_d39c_9cdc_a4fd,
        ),
        (
            BATCHES,
            "function anotherNotes(",
            "\n}\n",
            0xc2fc_470b_41dc_7a88,
        ),
        (
            BATCHES,
            "function exclusion(",
            "\n}\n",
            0xb618_bd81_9053_04b6,
        ),
        (
            BATCHES,
            "function addressHeld(",
            "\n}\n",
            0xd176_4280_796e_f633,
        ),
        (
            BATCHES,
            "  async function labelsOf(",
            "\n  }\n",
            0x89d1_0674_1023_08fb,
        ),
        (
            BATCHES,
            "  async function rates(",
            "\n  }\n",
            0x0b11_85cf_5c42_7b9d,
        ),
        (
            BATCHES,
            "  async function keptSelection(",
            "\n  }\n",
            0x366e_3998_3952_6fc6,
        ),
        (
            BATCHES,
            "  async function keepSelection(",
            "\n  }\n",
            0xca1e_c76b_0066_7ac9,
        ),
        (
            BATCHES,
            "  async function review(",
            "\n  }\n",
            0x7c3a_8634_2e5c_a762,
        ),
        (
            BATCHES,
            "    async preview(",
            "\n    },\n",
            0xcb77_d187_da6f_8174,
        ),
        (
            BATCHES,
            "    async resume(",
            "\n    },\n",
            0x5281_ae68_8623_e36b,
        ),
        (
            BATCH_RULES,
            "export const maxPackageWeightOunces =",
            "\n",
            0x8124_bfd6_34e6_5b1f,
        ),
        (
            BATCH_RULES,
            "export function weighedOunces(",
            "\n}\n",
            0x0482_70b7_be62_3983,
        ),
        (
            BATCH_RULES,
            "export function postageDigest(",
            "\n}\n",
            0x6d25_788a_6504_4b53,
        ),
        (
            BATCH_RULES,
            "export const anotherLabelReasons =",
            "\n",
            0x9bbc_4b41_5c47_0119,
        ),
        (
            BATCH_RULES,
            "export function standingLabelsBasis(",
            "\n}\n",
            0x5dc0_cc65_62ea_96c4,
        ),
        (
            BATCH_RULES,
            "export function anotherPackageId(",
            "\n}\n",
            0xb2c0_d70e_fd18_6649,
        ),
        (
            BATCHES,
            "  const quoteBudgetMs =",
            "\n",
            0x7842_7a7e_6ef6_2d89,
        ),
        (
            FUNDING,
            "    async source(",
            "\n    },\n",
            0x01ea_4b3c_fa34_2f17,
        ),
    ];
    let changed: Vec<String> = pins
        .iter()
        .filter_map(|(source, from, to, pin)| {
            let hash = hash(&part(source, from, to));
            (hash != *pin).then(|| format!("{hash:#018x} {from}"))
        })
        .collect();
    assert_eq!(changed, Vec::<String>::new());
}

/// How the labels of a review are bought once its seller confirmed it.
#[test]
fn labels_are_bought_as_the_incumbent_does() {
    let pins = [
        (POSTAGE, "const digestValue =", "\n", 0x59cc_69ae_e6b3_5d57),
        (
            POSTAGE,
            "  app.post(\"/buy\"",
            "\n  });\n",
            0x2329_b714_e6fd_6b56,
        ),
        (
            BATCHES,
            "function storedPackage(",
            "\n}\n",
            0x8c06_bf87_7034_b31e,
        ),
        (
            BATCHES,
            "const maxPayloadBytes =",
            "\n",
            0x4c17_a72c_4575_e040,
        ),
        (
            BATCHES,
            "const legacyConfirmationOrders =",
            "\n",
            0x990c_7350_59b3_ee40,
        ),
        (
            BATCHES,
            "const maxConfirmationParts =",
            "\n",
            0xa832_824c_6de9_46a4,
        ),
        (
            BATCHES,
            "function confirmationEvents(",
            "\n}\n",
            0x11ba_1f05_5cb4_c0e0,
        ),
        (
            BATCHES,
            "function storedRequest(",
            "\n}\n",
            0x974a_e1ca_6495_7858,
        ),
        (
            BATCHES,
            "function refusedBeforeBuying(",
            "\n}\n",
            0xabb6_98e1_9022_86c7,
        ),
        (BATCHES, "function labelOf(", "\n}\n", 0xd4c2_7b01_f83e_c014),
        (
            BATCHES,
            "function soldWithoutInsurance(",
            "\n}\n",
            0x148d_3053_2019_f6da,
        ),
        (BATCHES, "  const budgetMs =", "\n", 0xcfbe_fb43_7761_0da1),
        (
            BATCHES,
            "  const concurrency =",
            "\n",
            0x1715_3c0f_0334_ac20,
        ),
        (
            BATCHES,
            "  async function heldBeside(",
            "\n  }\n",
            0x082a_de06_b598_5e20,
        ),
        (
            BATCHES,
            "  async function readBatch(",
            "\n  }\n",
            0x0e94_9e8d_db92_783c,
        ),
        (
            BATCHES,
            "  function hold(",
            "\n  }\n",
            0x351d_990b_8dd6_4895,
        ),
        (
            BATCHES,
            "  async function finalize(",
            "\n  }\n",
            0xd411_7b30_ade2_506b,
        ),
        (
            BATCHES,
            "  async function finishBought(",
            "\n  }\n",
            0xf6e3_d8bd_5cd3_3492,
        ),
        (
            BATCHES,
            "  async function recordBought(",
            "\n  }\n",
            0xc541_2692_e683_cf35,
        ),
        (
            BATCHES,
            "  async function current(",
            "\n  }\n",
            0x3d53_c42d_5710_f823,
        ),
        (
            BATCHES,
            "  async function giveBackUninsured(",
            "\n  }\n",
            0xa211_0c29_1303_bbdc,
        ),
        (
            BATCHES,
            "  async function finishClosing(",
            "\n  }\n",
            0xecb3_bc14_27c1_9fbe,
        ),
        (
            BATCHES,
            "  async function buyOne(",
            "\n  }\n",
            0x5101_a618_0123_b5d5,
        ),
        (
            BATCHES,
            "  async function work(",
            "\n  }\n",
            0x2807_8577_cdc7_3aac,
        ),
        (
            BATCHES,
            "  async function followPackages(",
            "\n  }\n",
            0x23b5_23b0_293a_8712,
        ),
        (
            BATCHES,
            "    async buy(",
            "\n    },\n",
            0x3d41_f76c_3ced_38b6,
        ),
        (
            CORRECTIONS,
            "export async function shipToCorrectionsUnchanged(",
            "\n}\n",
            0xf7ce_b08e_72be_574f,
        ),
        (
            LABEL_WORK,
            "export async function claimPostageOperationForFinalization(",
            "\n}\n",
            0x6a80_0076_730c_d47b,
        ),
        (
            LABEL_WORK,
            "export async function releasePostageOperationClaim(",
            "\n}\n",
            0xa71c_85b2_e98d_be7f,
        ),
        (
            LABEL_WORK,
            "async function channelLabelShipped(",
            "\n}\n",
            0xa382_60e6_ed0f_ed58,
        ),
        (
            LABEL_WORK,
            "async function reserveChannelLabelVoid(",
            "\n}\n",
            0x9c56_f328_58c9_bef6,
        ),
        (
            LABEL_WORK,
            "export async function giveBackUnchargedChannelLabel(",
            "\n}\n",
            0xb917_514e_d14f_8484,
        ),
        (
            LABEL_WORK,
            "export async function lockUnshippedChannelLabel(",
            "\n}\n",
            0x5dc5_161a_83c7_ee55,
        ),
        (
            FUNDING,
            "    async reserve(",
            "\n    },\n",
            0x7fd0_66e7_fd02_3e83,
        ),
        (
            FUNDING,
            "    async settle(",
            "\n    },\n",
            0xaceb_1244_1ffc_2fb0,
        ),
        (
            FUNDING,
            "    async release(",
            "\n    },\n",
            0x4220_afa1_348e_52f5,
        ),
    ];
    let changed: Vec<String> = pins
        .iter()
        .filter_map(|(source, from, to, pin)| {
            let hash = hash(&part(source, from, to));
            (hash != *pin).then(|| format!("{hash:#018x} {from}"))
        })
        .collect();
    assert_eq!(changed, Vec::<String>::new());
}

/// Which labels a sheet has, where they are read, and how each lies on its page.
#[test]
fn labels_are_put_on_sheets_as_the_incumbent_does() {
    let pins = [
        (
            POSTAGE,
            "  app.post(\"/labels\"",
            "\n  });\n",
            0xec94_e231_168d_460f,
        ),
        (
            BATCHES,
            "    async labels(",
            "\n    },\n",
            0x72cb_3361_e732_8492,
        ),
        (
            SHEETS,
            "export const maxLabelSheetBytes =",
            "\n\n",
            0x53aa_12ab_20cb_f7d6,
        ),
        (SHEETS, "const pagePoints:", "\n};\n", 0xfd20_0886_0130_1e68),
        (SHEETS, "function place(", "\n}\n", 0xe575_89ca_2f5e_a710),
        (
            SHEETS,
            "export async function labelSheet(",
            "\n}\n",
            0x8800_0953_3ee9_b345,
        ),
        (
            IMAGES,
            "export const maxLabelImagePoints =",
            "\n",
            0x6587_cfd2_443f_493c,
        ),
        (IMAGES, "const pictureChunks =", "\n", 0xd559_e3e8_82a9_db1a),
        (IMAGES, "const pngColors:", "\n};\n", 0x7172_2f2d_e27a_df64),
        (
            IMAGES,
            "const interlacedPasses =",
            "\n] as const;\n",
            0x5c16_3851_d7b3_c9c5,
        ),
        (
            IMAGES,
            "export function wholePng(",
            "\n}\n",
            0x8970_55e3_ed01_6329,
        ),
        (
            IMAGES,
            "export function wholeJpeg(",
            "\n}\n",
            0x03af_4999_40fd_2d83,
        ),
        (
            EASYPOST,
            "const easyPostFileHost =",
            "\n",
            0x31c5_079e_23a7_015a,
        ),
        (
            EASYPOST,
            "async function readAtMost(",
            "\n}\n",
            0xaaf2_c2c2_40fe_372f,
        ),
        (
            EASYPOST,
            "export function easyPostLabelDocumentLocation(",
            "\n}\n",
            0x800b_6222_c15d_6e12,
        ),
        (
            EASYPOST,
            "    async readLabelDocument(",
            "\n    },\n",
            0x6fbf_2463_58c6_8630,
        ),
        (
            LABELS,
            "export const maxLabelDocumentBytes =",
            "\n",
            0xec0b_63bc_64c5_e9e7,
        ),
        (
            LABELS,
            "export function labelDocumentType(",
            "\n}\n",
            0x6fc4_5c66_6b19_1311,
        ),
    ];
    let changed: Vec<String> = pins
        .iter()
        .filter_map(|(source, from, to, pin)| {
            let hash = hash(&part(source, from, to));
            (hash != *pin).then(|| format!("{hash:#018x} {from}"))
        })
        .collect();
    assert_eq!(changed, Vec::<String>::new());
}

/// How a label whose purchase nobody has the answer for is settled.
#[test]
fn labels_are_checked_as_the_incumbent_does() {
    let pins = [
        (
            POSTAGE,
            "  app.post(\"/check\"",
            "\n  });\n",
            0xaae3_b396_f50f_81e4,
        ),
        (
            BATCHES,
            "const refundedBeforeCharge =",
            "\n",
            0xb0a8_608f_fad2_13ec,
        ),
        (
            BATCHES,
            "  async function labelOn(",
            "\n  }\n",
            0xdbf1_b898_1d2a_40ab,
        ),
        (
            BATCHES,
            "  async function settleFound(",
            "\n  }\n",
            0x48f5_a2f1_f9bf_dde4,
        ),
        (
            BATCHES,
            "  async function settleUnknown(",
            "\n  }\n",
            0xb7b5_23c4_dbf2_fee1,
        ),
        (
            BATCHES,
            "    async check(",
            "\n    },\n",
            0x8ed7_58f6_7423_81f6,
        ),
        (
            LABEL_WORK,
            "export async function claimAmbiguousPostageOperation(",
            "\n}\n",
            0xa655_e280_e1cd_7c45,
        ),
        (
            LABEL_WORK,
            "export async function expireInvokingPostageOperation(",
            "\n}\n",
            0xaef5_1588_a7f3_bb7d,
        ),
    ];
    let changed: Vec<String> = pins
        .iter()
        .filter_map(|(source, from, to, pin)| {
            let hash = hash(&part(source, from, to));
            (hash != *pin).then(|| format!("{hash:#018x} {from}"))
        })
        .collect();
    assert_eq!(changed, Vec::<String>::new());
}
/// How a bought label is given back to the carrier.
#[test]
fn labels_are_voided_as_the_incumbent_does() {
    let pins = [
        (
            POSTAGE,
            "  app.post(\"/void\"",
            "\n  });\n",
            0x673b_4111_2d84_d958,
        ),
        (
            POSTAGE,
            "    case \"not_voidable\":",
            "\n    default:",
            0xfc84_95e9_8f05_242c,
        ),
        (
            POSTAGE,
            "function selection(",
            "\n}\n",
            0x69e7_d8e8_d22c_c09d,
        ),
        (
            BATCHES,
            "  function refunds(",
            "\n  }\n",
            0xe64a_7a02_c0c6_82df,
        ),
        (
            BATCHES,
            "  async function settleVoid(",
            "\n  }\n",
            0x7be0_8737_d902_f7df,
        ),
        (
            BATCHES,
            "    async void(",
            "\n    },\n",
            0x02e8_fed9_a9ba_4fb3,
        ),
        (
            LABEL_WORK,
            "export function givesUpRefusedLabel(",
            "\n}\n",
            0xcdc3_d2de_00d8_8256,
        ),
        (
            LABEL_WORK,
            "async function closeGivenUpLabel(",
            "\n}\n",
            0xdd66_850e_3c0f_367d,
        ),
        (
            LABEL_WORK,
            "export async function startChannelLabelVoid(",
            "\n}\n",
            0xda1a_25ab_fe88_09d4,
        ),
        (
            LABEL_WORK,
            "export async function recordChannelLabelVoided(",
            "\n}\n",
            0xa33d_880b_28e7_d003,
        ),
        (
            FUNDING,
            "    async refund(",
            "\n    },\n",
            0x72f9_f9ce_7d5e_2074,
        ),
    ];
    let changed: Vec<String> = pins
        .iter()
        .filter_map(|(source, from, to, pin)| {
            let hash = hash(&part(source, from, to));
            (hash != *pin).then(|| format!("{hash:#018x} {from}"))
        })
        .collect();
    assert_eq!(changed, Vec::<String>::new());
}
const BASE: &str = "/api/marketplace";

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
/// A route the TypeScript gains must be moved here too.
#[test]
fn every_route_is_here() {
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
    let here = rules
        .iter()
        .filter(|rule| rule.path.starts_with(BASE))
        .map(|rule| format!("{} {}", rule.method, rule.path));
    let mut here: Vec<String> = here.collect();
    here.sort_unstable();
    assert_eq!(here, offered);
}
/// The carrier has a part of the API of its own, with one route.
#[test]
fn the_carrier_reports_to_one_route() {
    let mounts = part(
        API,
        "export function buildFulfillmentProviderWebhookApi(",
        "\n}\n",
    );
    assert_eq!(mounts.matches("app.").count(), 1);
    assert!(mounts.contains("app.route(\"/\", createPostageProviderWebhookRoutes("));
    let code = part(
        ROUTES,
        "export function createPostageProviderWebhookRoutes(",
        "\n}\n",
    );
    assert_eq!(code.matches("\n  app.").count(), 1);
    assert!(code.contains("app.post(\"/postage/webhooks\","));
    let context = json(CONTEXT_JSON).to_string();
    assert!(context.contains("\"mountPath\":\"/api/fulfillment/provider\""));
    let others = CONTEXT.mount.rules.iter();
    let others: Vec<String> = others
        .filter(|rule| !rule.path.starts_with(BASE))
        .map(|rule| format!("{} {}", rule.method, rule.path))
        .collect();
    assert_eq!(others, ["POST /api/fulfillment/provider/postage/webhooks"]);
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
    let pictures = [
        evidence_upload::OTHER_TYPE,
        evidence_upload::SIZE,
        evidence_upload::MISMATCH,
        evidence_upload::REJECTED,
        evidence_upload::NOT_NOW,
        evidence_upload::TOO_LARGE,
        evidence_upload::MANY,
        evidence_upload::UNREADABLE,
    ];
    for (source, told) in [
        (RETURNS, &[intake::NO_RETURN, intake::NO_PACKAGE][..]),
        (RETURNS, &[intake::NOT_EXPECTED, intake::POLICY]),
        (
            RETURN_AGENTS,
            &[
                agent_changes::NO_DRY_INTAKE,
                intake::NO_RETURN,
                intake::NO_PACKAGE,
                intake::NOT_EXPECTED,
            ],
        ),
        (EVIDENCE, &[agent_changes::NO_STORAGE]),
        (SHIPMENT_AGENTS, &[agent_shipments::NO_DRY_SHIPPING]),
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
        (RETURNS, &[evidence_upload::NO_PICTURE]),
        (EVIDENCE, &pictures.map(|(_, words)| words)),
        (EVIDENCE, &pictures.map(|(code, _)| code)),
        (EVIDENCE, &[evidence_upload::SCANNED]),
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
    for (key, told) in label_words::all().into_iter().chain(review_words::all()) {
        let key = format!("fulfillment.features.channelFulfillment.postage.{key}");
        let line = format!("\"{key}\": \"{told}\",");
        assert_eq!(words.matches(&line).count(), 1, "{key}");
    }
    for (key, told) in return_words::all() {
        let key = format!("fulfillment.features.channelFulfillment.returnLabel.{key}");
        let line = format!("\"{key}\": \"{told}\",");
        assert_eq!(words.matches(&line).count(), 1, "{key}");
    }
    for (key, told) in ship_to::WORDS {
        let key = format!("fulfillment.features.channelFulfillment.{key}");
        let line = format!("\"{key}\": \"{told}\",");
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
    for setting in chase_sets_support_evidence_pictures::BUCKET_SETTINGS {
        let named = format!("EnvName: \"{setting}\",");
        assert_eq!(names.matches(&named).count(), 1, "{setting}");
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

/// Both hosts have to take the same lock for a custody identifier, and to look for it in the same place.
#[test]
fn a_custody_identifier_is_asked_for_as_the_typescript_asks() {
    let words = |text: &str| text.split_whitespace().collect::<Vec<_>>().join(" ");
    for statement in [crate::taking::CUSTODY, crate::taking::HOLDER] {
        let statement = words(statement);
        assert!(words(UNNAMED_STORE).contains(&statement), "{statement}");
    }
}
