//! The TypeScript this crate follows, and what the context says about itself. When one of the
//! pinned parts changes, carry the change over, or see that nothing here depends on it, and then
//! take the hash the failure names.

use crate::{CONTEXT, agent_reads, cancel, checkout, cleanup, orders, postage};
use chase_sets_api_mounts::Waits;
use http::Method;
use serde_json::Value;
use std::collections::BTreeSet;

const API: &str = include_str!("../../../../../api.ts");
const ROUTES: &str = include_str!("../../route.ts");
const ORDER_AGENTS: &str = include_str!("../../mcp.ts");
const POSTAGE_AGENTS: &str = include_str!("../../../../postage-policies/api/mcp.ts");
const CALLED: &str = include_str!("../../../../../../../infrastructure/platform-runtime/mcp.ts");
const QUERIES: &str = include_str!("../../../read-model/queries.ts");
const SHIPPING_RATES: &str = include_str!("../../../domain/shipping-rates.ts");
const CLEANUP: &str = include_str!("../../cleanup-authority.ts");
const GIVEN_BACK: &str =
    include_str!("../../../../../../inventory/features/holds/api/cleanup-authority.ts");
const CAPACITY: &str = include_str!("../../order-capacity.ts");
const RUNTIME: &str = include_str!("../../runtime.ts");
const LIMITS: &str = include_str!("../../purchase-limits.ts");
const CLAIMS: &str = include_str!("../../order-source-claims.ts");
const INTERRUPTED: &str = include_str!("../../interrupted-order-release.ts");
const JOBS: &str = include_str!("../../../../../support/runtime-support/worker-jobs.ts");
const ORDERED: &str = include_str!("../../ordered-lines.ts");
const UNITS: &str = include_str!("../../listing-quantity-claims.ts");
const ORDER: &str = include_str!("../../../domain/domain.ts");
const PLANS: &str = include_str!("../../../domain/demand-plans.ts");
const COMMON: &str = include_str!("../../../domain/common.ts");
const SOURCES: &str = include_str!("../../../../../../../contracts/checkout-order-source/index.ts");
const SUPPLY: &str = include_str!("../../../integrations/supply/supply-queries.ts");
const POLICIES: &str = include_str!("../../../domain/policies.ts");
const DELIVERY: &str = include_str!("../../../domain/fulfillment-delivery-promise.ts");
const CHECK_FEE: &str = include_str!("../../../domain/authenticity-check-fee.ts");
const TAX: &str = include_str!("../../../../tax-quotes/domain/required-tax-quotes.ts");
const HOLDS: &str = include_str!(
    "../../../../../../checkout/features/sessions/api/inventory-reservation-authority.ts"
);
const MONEY: &str = include_str!("../../../../../../../contracts/primitives/money.ts");
const AGENTS: &str = include_str!("../../../../../support/ucp-support/orders.ts");
const REPUTATION: &str = include_str!("../../../integrations/reputation/reputation-queries.ts");
const POSTAGE_ROUTES: &str = include_str!("../../../../postage-policies/api/route.ts");
const POSTAGE_QUERIES: &str = include_str!("../../../../postage-policies/read-model/queries.ts");
const POSTAGE_RUNTIME: &str = include_str!("../../../../postage-policies/api/runtime.ts");
const POSTAGE: &str = include_str!("../../../../postage-policies/domain/domain.ts");
const INSTANTS: &str =
    include_str!("../../../../../../../contracts/primitives/iso-utc-timestamp.ts");
const MEASURES: &str = include_str!("../../../../../../../contracts/product-measures/index.ts");
const HOST: &str = include_str!("../../../../../../../deployables/platform-api/src/main.ts");
const HOST_CONFIG: &str =
    include_str!("../../../../../../../deployables/platform-api/src/config.ts");
const FULFILLMENT: &str = include_str!("../../../../../../fulfillment/api.ts");
const SHIPMENTS: &str =
    include_str!("../../../../../../fulfillment/features/shipments/api/route.ts");
const PACKAGES: &str =
    include_str!("../../../../../../fulfillment/features/channel-fulfillment/api/package-route.ts");
const PICKS: &str =
    include_str!("../../../../../../fulfillment/features/channel-fulfillment/api/pick-route.ts");
const CHANNEL_POSTAGE: &str =
    include_str!("../../../../../../fulfillment/features/channel-fulfillment/api/postage-route.ts");
const PREFERENCES: &str = include_str!(
    "../../../../../../fulfillment/features/channel-fulfillment/api/shipping-preferences-route.ts"
);
const WORDS: &str =
    include_str!("../../../../../../../contracts/localization/locales/en/ordering.ts");
const POSTAGE_WORDS: &str =
    include_str!("../../../../postage-policies/ui/localization/locales/en.ts");
const CONTEXT_JSON: &str = include_str!("../../../../../context.json");
const SERVICES: &str = include_str!("../../../../../support/runtime-support/services.ts");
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
            SHIPPING_RATES,
            "export const defaultShippingRates",
            "",
            0x3c3b_9b87_d477_bb51,
        ),
        (
            CALLED,
            "export function readMcpStringArgument(",
            "\nfunction toMcpActor(",
            0x28e0_ca53_d460_b9bd,
        ),
        (
            ORDER_AGENTS,
            "function readRequiredString(",
            "\nfunction orderUriParts(",
            0x6276_50b4_df23_cb2b,
        ),
        (
            ORDER_AGENTS,
            "async function readOrder(",
            "",
            0xbae5_2713_a6e6_30b3,
        ),
        (
            POSTAGE_AGENTS,
            "function requiredNumber(",
            "\nfunction policyCommand(",
            0xf04e_dd86_4170_7a80,
        ),
        (
            POSTAGE_AGENTS,
            "function policyCommand(",
            "\nexport function createOrderingPostagePolicyMcpHandlers(",
            0x4cde_80bf_d032_f971,
        ),
        (
            POSTAGE_AGENTS,
            "  const createPolicy: McpToolHandler",
            "\n  return {",
            0xaafc_bd60_b044_b163,
        ),
        (
            POSTAGE_AGENTS,
            "  const listPolicies: McpToolHandler",
            "\n  const createPolicy: McpToolHandler",
            0xee9f_1faf_1009_dd1f,
        ),
        (
            ROUTES,
            "function requireOrderAccess(",
            "\n}\n",
            0x9dc8_6cff_6e52_d1e1,
        ),
        (
            ROUTES,
            "async function readOrderReviewOutcome(",
            "\n}\n",
            0x85a2_2bec_74a9_a8b4,
        ),
        (
            ROUTES,
            "function canViewReviewOpportunity(",
            "\n}\n",
            0x48e7_58cb_0ded_f85e,
        ),
        (
            ROUTES,
            "const MAX_ACCEPTED_OFFER_IDS",
            "\nexport function ",
            0xd052_ec14_402e_d609,
        ),
        (
            ROUTES,
            "app.get(\"/purchases\"",
            "\n  /**",
            0x93cd_f285_b2a9_49a6,
        ),
        (
            ROUTES,
            "app.get(\"/sales\"",
            "\n  app.post(",
            0x61cb_a894_7a26_f6e6,
        ),
        (
            QUERIES,
            "const sellerOrderFields",
            "\n]",
            0x0d81_1c77_334c_fcb1,
        ),
        (
            QUERIES,
            "const baseOrderSelect",
            "\n/**\n * Which of these recorded Offers ",
            0x91e8_ecd1_e493_696b,
        ),
        (
            CAPACITY,
            "async function countOpenClaims(",
            "\n}\n",
            0x2b7b_f41f_8ae4_8bcc,
        ),
        (
            CAPACITY,
            "export async function loadSellerOpenOrderCount(",
            "\n}\n",
            0xbc36_9c7c_f4bb_0fe9,
        ),
        (
            RUNTIME,
            "async function getPurchaseWithDeliverySummary(",
            "\n}\n",
            0x9a45_dd32_3119_3ed2,
        ),
        (
            REPUTATION,
            "export async function getOrderingOrderDeliverySummary(",
            "\n}\n",
            0x6a91_69d6_2505_9f0d,
        ),
        (
            REPUTATION,
            "export function orderReviewOutcome(",
            "",
            0xbab3_a4c2_5bf3_1210,
        ),
        (
            POSTAGE_ROUTES,
            "function requireAccess(",
            "\n}\n",
            0xdc70_550e_3bdd_59fb,
        ),
        (
            POSTAGE_ROUTES,
            "app.get(\"/\"",
            "\n  app.post(",
            0x1e01_080e_28f6_1dca,
        ),
        (
            POSTAGE_ROUTES,
            "app.get(\"/:id\"",
            "\n  app.post(",
            0x1421_2a1f_598c_74bb,
        ),
        (
            POSTAGE_QUERIES,
            "const selectPostagePolicySql",
            "",
            0xe51a_f025_5136_bdfd,
        ),
        (
            POSTAGE_RUNTIME,
            "export async function getActivePolicy(",
            "\n}\n",
            0xaa9d_6afb_7194_a4b9,
        ),
        (
            MEASURES,
            "export const defaultPackagePlanPolicy",
            "\nexport function buildPackagePlan(",
            0x268c_f7c5_a6ef_f3a6,
        ),
        (
            ROUTES,
            "function requireCheckoutAccess(",
            "\n}\n",
            0x3539_1fc6_c23f_c1fd,
        ),
        (
            ROUTES,
            "function refusalOf(",
            "\n}\n",
            0x0462_9053_8f6b_484d,
        ),
        (
            ROUTES,
            "function cancellationRefusedResponse(",
            "\n}\n",
            0x9541_e344_d60a_bd46,
        ),
        (
            ROUTES,
            "function readCheckoutRequest<",
            "\nfunction checkoutBodyInvalidResponse(",
            0x1e22_9f09_8df3_944a,
        ),
        (
            ROUTES,
            "app.get(\"/purchases/checkout/orders\"",
            "\n  });\n",
            0xd4ec_a158_878b_c2ed,
        ),
        (
            ROUTES,
            "app.post(\"/purchases/:id/cancel\"",
            "\n  });\n",
            0xc288_a5aa_164b_aaaf,
        ),
        (
            ROUTES,
            "app.post(\"/sales/:id/cancel\"",
            "\n  });\n",
            0xf0fb_0db4_db96_b168,
        ),
        (
            RUNTIME,
            "const cancelOrderAndReleaseLimits = (",
            "\n    });\n",
            0x055e_d096_ac9a_65bf,
        ),
        (
            RUNTIME,
            "const claimedOrderStreamStatus = ",
            "\n  const completedOrderSourceResult",
            0x715c_829d_4d3f_04c5,
        ),
        (
            RUNTIME,
            "findCheckoutOrders: async (",
            "\n    },\n",
            0xafc5_293b_3935_fe29,
        ),
        (
            RUNTIME,
            "cancelPurchase: async (",
            "\n    recordPaymentDeadlineStarted:",
            0xa329_d4ca_c90b_ed0b,
        ),
        (
            RUNTIME,
            "function paidOrderCancellationRefusal(",
            "",
            0xbd81_a184_264a_4578,
        ),
        (
            LIMITS,
            "export async function releasePurchaseLimitClaimsForOrder(",
            "\n}\n",
            0x7d91_7734_f5e9_55bc,
        ),
        (
            LIMITS,
            "export async function decrementPurchaseLimitUsage(",
            "\n}\n",
            0xc1a1_6719_6e8d_3984,
        ),
        (
            UNITS,
            "export async function releaseListingQuantityClaims(",
            "\n}\n",
            0x5839_be82_c2ce_9b38,
        ),
        (
            UNITS,
            "export async function claimCheckoutListingQuantities(",
            "\n}\n",
            0xaed0_c3ad_7db2_8f7f,
        ),
        (
            CLAIMS,
            "function mapOrderSourceClaim(",
            "\nexport async function claimOrderSource(",
            0x9404_02bc_2eed_2cbd,
        ),
        (
            SOURCES,
            "export function parseCheckoutOrderingSourceType(",
            "\n}\n",
            0x0c65_a22d_726d_18db,
        ),
        (
            ORDER,
            "case \"CancelOrder\":",
            "\n    case \"MarkReadyForFulfillment\":",
            0xb96b_ffac_af0d_dc8b,
        ),
        (
            COMMON,
            "export function normalizeRequiredText(",
            "\n}\n",
            0xc8e1_5324_fcd5_003d,
        ),
        (
            POSTAGE_ROUTES,
            "function readArray(",
            "\nexport function createPostagePolicyRoutes(",
            0xd690_9f9f_d402_2f21,
        ),
        (
            POSTAGE_ROUTES,
            "app.post(\"/preview\"",
            "\n  });\n",
            0x7d50_826a_7901_6da1,
        ),
        (
            POSTAGE_ROUTES,
            "app.post(\"/\", ",
            "\n  return app;",
            0x01f4_3e96_6166_f31b,
        ),
        (
            POSTAGE_RUNTIME,
            "function inForce(",
            "\nexport function createPostagePolicyRuntime(",
            0x097d_8698_04ad_7bfc,
        ),
        (
            POSTAGE_QUERIES,
            "export async function listUnretiredPostagePolicyIds(",
            "\n}\n",
            0xb124_41ae_c174_0da2,
        ),
        (
            POSTAGE_RUNTIME,
            "export function createPostagePolicyRuntime(",
            "\n    listPolicies: (params)",
            0x8c0c_7131_7ba4_7e6a,
        ),
        (
            POSTAGE,
            "const shippingOptions:",
            "\nexport function mapPostagePolicyDomainError(",
            0x51ee_93bb_ac7f_8047,
        ),
        (
            MEASURES,
            "export function buildPackagePlan(",
            "",
            0xece7_8e2e_1606_3f13,
        ),
        (
            INSTANTS,
            "const ISO_INSTANT_RE =",
            "\n}\n",
            0xaa84_3158_dd6d_2ab0,
        ),
        (
            INSTANTS,
            "export function isIsoInstant(",
            "\n}\n",
            0x1936_ec3c_c8f7_8f1d,
        ),
        (
            ROUTES,
            "function staleAuthenticityFeeQuoteResponse(",
            "\n}\n",
            0x6bfe_9ede_02fb_8847,
        ),
        (
            ROUTES,
            "function parseShippingAddress(",
            "\n}\n",
            0xa6cf_7ce7_d115_b342,
        ),
        (
            ROUTES,
            "function parseAuthenticityCheckOptIn(",
            "\n}\n",
            0x773d_a4a5_dc97_e51f,
        ),
        (
            ROUTES,
            "async function readJsonBody(",
            "\n}\n",
            0xf859_5d9c_5e55_0ee1,
        ),
        (
            ROUTES,
            "function parseCheckoutBody(",
            "\n/**\n",
            0x89e8_76e3_9938_e663,
        ),
        (
            RUNTIME,
            "const MAX_CHECKOUT_LINES =",
            "\n}\n",
            0xc53c_0afa_c1fc_712d,
        ),
        (
            ROUTES,
            "app.post(\"/purchases/checkout/preview\"",
            "\n  });\n",
            0x1ea6_db02_0b98_7b77,
        ),
        (
            ROUTES,
            "function cartTooLargeResponse(",
            "\n}\n",
            0xe2da_7714_336e_0228,
        ),
        (
            ROUTES,
            "app.post(\"/purchases/checkout\",",
            "\n  });\n",
            0x0172_b7fb_238d_036f,
        ),
        (
            RUNTIME,
            "function maxCommitPosition(",
            "\nasync function getPurchaseWithDeliverySummary(",
            0xfc9a_cac4_149d_76d4,
        ),
        (
            RUNTIME,
            "  const reconcileAndSignalSellerCapacity = async (",
            "\n  };\n",
            0x6121_efcc_d5f2_120d,
        ),
        (
            RUNTIME,
            "  const completedOrderSourceResult = async (",
            "\n  };\n",
            0xab0d_2429_0903_b538,
        ),
        (
            RUNTIME,
            "  const createOrdersFromPlan = async (",
            "\n  const buildAcceptedOfferPlan",
            0x066f_0583_5e6f_4aa0,
        ),
        (
            RUNTIME,
            "    previewCheckoutFulfillment: async (",
            "\n    findCheckoutOrders:",
            0xf14c_a16b_4f96_68ea,
        ),
        (
            RUNTIME,
            "    createOrdersFromCheckout: async (",
            "\n    createOrdersFromAcceptedOffer,",
            0xccc9_a752_fd21_df56,
        ),
        (
            CAPACITY,
            "async function recordOpenOrders(",
            "\n/**\n * Releases",
            0xd488_a919_6550_7e30,
        ),
        (
            CAPACITY,
            "export async function reconcileSellerOrderCapacity(",
            "\n}\n",
            0x0cdf_1622_a714_21d1,
        ),
        (
            LIMITS,
            "export const listingPurchaseLimitReachedReason",
            "\n/** Runs in the transaction",
            0xaf24_1a2a_d399_fcf1,
        ),
        (
            LIMITS,
            "export async function releasePurchaseLimitClaimsForFailedSource(",
            "\n}\n",
            0xf069_8c91_6d00_e046,
        ),
        (
            CLAIMS,
            "export const interruptedOrderCreationAfterSeconds",
            ";",
            0xc9ba_bf3e_55e9_29bb,
        ),
        (
            INTERRUPTED,
            "const abandonedAfterSeconds",
            "",
            0x9cbd_8cfc_88d8_63a4,
        ),
        (
            JOBS,
            "export function createOrderingInterruptedOrderRunners(",
            "\n}\n",
            0x4337_4f8f_a4bd_60a9,
        ),
        (
            ORDERED,
            "export function orderedCheckoutLines(",
            "\n}\n",
            0x6624_7adc_2fa3_a8fd,
        ),
        (
            CLAIMS,
            "export async function claimOrderSource(",
            "",
            0x8af1_9fde_12c2_8c43,
        ),
        (
            SUPPLY,
            "function normalizeOptionalText(",
            "\nexport async function hasAcceptedOfferSupplyInputs(",
            0xe19c_c68f_a3b8_445f,
        ),
        (
            SUPPLY,
            "function availableFeeLocks(",
            "\nexport async function listAcceptedOfferBatchInputs(",
            0x43e2_3016_fac1_c5b2,
        ),
        (
            ORDER,
            "function normalizeOrderLines(",
            "\nfunction normalizeCommercialTermsSnapshot(",
            0x478d_cd00_a6a1_7e02,
        ),
        (
            ORDER,
            "function assertSeparateTransactionAccounts(",
            "\n}\n",
            0xefc7_b0f2_fc37_7c91,
        ),
        (
            ORDER,
            "case \"CreateOrder\":",
            "\n    case \"",
            0x16e2_17e4_dde6_fe31,
        ),
        (
            COMMON,
            "export function normalizeMoneyAmount(",
            "\n}\n",
            0x0055_b007_5830_dff0,
        ),
        (
            COMMON,
            "export function normalizeVersionSelection(",
            "\n}\n",
            0x2690_5acc_4739_6b3b,
        ),
        (
            POLICIES,
            "export function quoteMarketplaceSalesFeeFromSnapshot(",
            "\n}\n",
            0x3c92_f5c8_fd5c_4a0f,
        ),
        (
            POLICIES,
            "export function assertSupplyAvailable(",
            "\n}\n",
            0xe15d_3bd4_a407_b680,
        ),
        (
            DELIVERY,
            "export type FulfillmentDeliveryPromiseAddress",
            "",
            0x30f6_07ab_ed25_c4f3,
        ),
        (
            CHECK_FEE,
            "import {\n  addMoneyAmounts,",
            "",
            0x654a_b48d_c851_4a03,
        ),
        (TAX, "import ", "", 0x066a_e0e3_2639_24a6),
        (
            HOLDS,
            "export function createCheckoutHoldReader(",
            "\n}\n",
            0x389d_97f7_921e_5049,
        ),
        (
            HOLDS,
            "export function createCheckoutBuyerReader(",
            "\n}\n",
            0x0194_aca5_dc01_6db4,
        ),
        (PLANS, "import type ", "", 0x8a90_55a9_2b74_8471),
        (
            AGENTS,
            "import { createUcpEnvelope",
            "",
            0x920e_aade_af30_1f7d,
        ),
        (
            MONEY,
            "export function subtractNonNegativeMoneyAmounts(",
            "\n}\n",
            0x9175_e3b4_9fce_8c98,
        ),
        (
            ROUTES,
            "app.post(\"/purchases/:id/cleanup-authority\"",
            "\n    });\n",
            0xf55b_28d1_3913_0849,
        ),
        (
            ROUTES,
            "function parseCleanupAuthorityWindow(",
            "\n}\n",
            0x0f73_4c85_5a7f_869c,
        ),
        (
            ROUTES,
            "function cleanupAuthorityValidationResponse(",
            "\n}\n",
            0xce7f_da48_a35d_5e91,
        ),
        (
            ROUTES,
            "function cleanupAuthorityResponseBody(",
            "\n}\n",
            0xa67a_54f7_55c6_5f6b,
        ),
        // Every rule of the two histories, to the end of each file.
        (
            CLEANUP,
            "export const ORDER_CLEANUP_AUTHORITY_ORDER_MAX_EVENTS",
            "",
            0x58c2_c973_0166_8413,
        ),
        (
            GIVEN_BACK,
            "export const INVENTORY_RESERVATION_AUTHORITY_MAX_EVENTS",
            "",
            0x793d_4c83_ebb1_dbbe,
        ),
        (HOST, "publicDelivery: {", "\n    },", 0xebc9_36e9_3c5c_db49),
        (
            HOST_CONFIG,
            "function loadListingPhotoStorageConfig(",
            "\n}\n",
            0x6fe9_cc81_5193_1f62,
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

#[test]
fn the_holds_of_an_order_are_looked_for_as_the_typescript_does() {
    let sql = part(GIVEN_BACK, "SELECT stream_id, MIN(", "`");
    let rows = "${INVENTORY_HOLD_SOURCE_LOOKUP_FETCH_ROWS}";
    assert_eq!(sql.replace(rows, "65"), cleanup::HOLDS);
}

#[test]
fn the_claims_of_stopped_confirms_are_listed_as_the_typescript_does() {
    use crate::interrupted::{ABANDONED_SECONDS, LIST};
    assert_eq!(
        part(INTERRUPTED, "SELECT source_type, source_reference_id", "`"),
        LIST
    );
    assert!(INTERRUPTED.contains("const abandonedAfterSeconds = 30 * 60;"));
    assert_eq!(ABANDONED_SECONDS, 30.0 * 60.0);
}

#[test]
fn only_what_the_typescript_keeps_from_a_buyer_is_kept() {
    let fields = part(QUERIES, "const sellerOrderFields = [", "\n]");
    let named: Vec<&str> = fields.split('"').skip(1).step_by(2).collect();
    assert_eq!(named, orders::SELLER_ONLY);
}

const BASE: &str = "/api/marketplace";

/// The function that registers the routes of each feature mounted under an account or for
/// operators, and the file that has it.
const FEATURES: [(&str, &str); 9] = [
    ("createAccountPurchaseOrderRoutes", ROUTES),
    ("createAccountSaleOrderRoutes", ROUTES),
    ("createPostagePolicyRoutes", POSTAGE_ROUTES),
    ("createAccountShipmentRoutes", SHIPMENTS),
    ("createAccountSaleShipmentRoutes", SHIPMENTS),
    ("createChannelPickRoutes", PICKS),
    ("createChannelPostageRoutes", CHANNEL_POSTAGE),
    ("createChannelPackageRoutes", PACKAGES),
    ("createChannelShippingPreferencesRoutes", PREFERENCES),
];

type Route = (Method, String);

/// What a function registers, with its parameters as a rule writes them.
fn routes(code: &str, mount: &str) -> Vec<Route> {
    let registered = code.split(" app.").skip(1);
    registered
        .map(|rest| {
            let (method, rest) = rest.split_once("(\"").unwrap();
            let method = Method::from_bytes(method.to_uppercase().as_bytes()).unwrap();
            let (path, _) = rest.split_once('"').unwrap();
            let segments = path
                .split('/')
                .map(|segment| match segment.strip_prefix(':') {
                    Some(name) => format!("{{{name}}}"),
                    None => segment.to_owned(),
                });
            let path = segments.collect::<Vec<_>>().join("/");
            let path = format!("{BASE}{mount}{}", path.trim_end_matches('/'));
            (method, path)
        })
        .collect()
}

fn sorted(mut routes: Vec<Route>) -> Vec<Route> {
    routes.sort_unstable_by(|(method, path), (other, than)| {
        (path, method.as_str()).cmp(&(than, other.as_str()))
    });
    routes
}

/// Every route a context mounts under one of these prefixes.
fn mounted(api: &str, build: &str, prefixes: &[&str]) -> Vec<Route> {
    let code = part(api, build, "\n}\n");
    let code: String = code.split_whitespace().collect();
    let mut offered = Vec::new();
    for route in code.split("app.route(\"").skip(1) {
        let (mount, rest) = route.split_once("\",").unwrap();
        let (function, _) = rest.split_once('(').unwrap();
        if !prefixes.iter().any(|prefix| mount.starts_with(prefix)) {
            continue;
        }
        let mut features = FEATURES.iter();
        let (_, source) = features
            .find(|(name, _)| *name == function)
            .unwrap_or_else(|| panic!("{function} is not known here"));
        let code = part(source, &format!("export function {function}("), "\n}\n");
        offered.extend(routes(&code, mount));
    }
    sorted(offered)
}

/// Whether a rule would take a request.
fn is_taken((method, path): &Route) -> bool {
    let mut rules = CONTEXT.mount.rules.iter();
    rules.any(|rule| rule.method == *method && takes(rule.path, path))
}

/// A route the TypeScript gains must be moved here.
#[test]
fn every_route_is_here() {
    let offered = mounted(API, "export function buildOrderingApi(", &[""]);
    let rules = CONTEXT.mount.rules.iter();
    let here = rules.map(|rule| (rule.method.clone(), rule.path.to_owned()));
    assert_eq!(sorted(here.collect()), offered);
}

/// Whether a path is one a pattern stands for, whose parameters begin with a brace or a colon.
fn takes(pattern: &str, path: &str) -> bool {
    let (wanted, given) = (pattern.split('/'), path.split('/'));
    wanted.clone().count() == given.clone().count()
        && wanted
            .zip(given)
            .all(|(wanted, given)| wanted.starts_with(['{', ':']) || wanted == given)
}

/// The host relays what no rule matches. A route of Fulfillment that a rule would take must be relayed
/// by name.
#[test]
fn a_shipment_is_not_answered_as_a_sale() {
    let offered = mounted(
        FULFILLMENT,
        "export function buildFulfillmentApi(",
        &["/account"],
    );
    let taken: Vec<Route> = offered.into_iter().filter(is_taken).collect();
    // A confirm may go to either host.
    let relayed = CONTEXT
        .mount
        .relayed
        .iter()
        .filter(|one| one.asked.is_none());
    let relayed = relayed.map(|one| (one.method.clone(), one.path.to_owned()));
    assert_eq!(relayed.collect::<Vec<_>>(), taken);
}

fn json(text: &str) -> Value {
    serde_json::from_str(text).unwrap()
}

fn list(value: &Value) -> &[Value] {
    value.as_array().unwrap()
}

fn texts(value: &Value) -> Vec<&str> {
    let texts = list(value).iter().map(|text| text.as_str().unwrap());
    texts.collect()
}

/// What a read can wait for is what the workers run for the context, its reactions included. None of
/// it is applied inside a request, which this host could not do.
#[test]
fn the_projections_are_those_the_workers_run() {
    let graph = json(WORKERS);
    let run: BTreeSet<[&str; 4]> = list(&graph["runners"])
        .iter()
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

/// A read that is too early names what it waited for in the order of the TypeScript API: the
/// context's own projections as its services list them, then the rest by the order they declare.
#[test]
fn the_projections_are_in_the_order_they_are_reported() {
    let own = [
        "ordering-postage-policy-projection",
        "ordering-order-projection",
        "ordering-order-transactional-email-projection",
        "platform-policy-document-projection",
    ];
    let listed = concat!(
        "projectors: [...accounts.projectors, ...postagePolicies.projectors, ",
        "...orders.projectors, ...policies.projectors],"
    );
    assert_eq!(SERVICES.matches(listed).count(), 1);
    let context = json(CONTEXT_JSON);
    let mut declared: Vec<(u64, &str)> = ["eventSubscriptions", "eventReactions"]
        .iter()
        .flat_map(|kind| list(&context[kind]))
        .map(|one| {
            let name = one["projectionName"].as_str();
            let name = name.or_else(|| one["reactionName"].as_str()).unwrap();
            (one["order"].as_u64().unwrap(), name)
        })
        .collect();
    declared.sort_unstable();
    let mut names = own.to_vec();
    for (_, name) in declared {
        if !names.contains(&name) {
            names.push(name);
        }
    }
    let followed: Vec<&str> = CONTEXT.mount.projections.iter().map(|it| it.name).collect();
    assert_eq!(followed, names);
}

/// The reactions a read waits for, with what follows each of them.
#[test]
fn a_reaction_and_its_readers_handle_what_the_workers_handle() {
    let graph = json(WORKERS);
    let runners = list(&graph["runners"]);
    let is_reaction = |name: &str| {
        let mut runners = runners.iter();
        runners.any(|one| one["projectionName"] == name && one["handlerKind"] == "reaction")
    };
    let handled = |checkpoint: &str| {
        let mut runners = runners.iter();
        let runner = runners.find(|runner| runner["checkpointKey"] == checkpoint);
        let runner = runner.unwrap();
        // Every event of the context is in a stream with its name.
        let prefixes = &runner["streamPrefixes"];
        assert!(!prefixes.is_array() || texts(prefixes) == ["ordering."]);
        let mut types = texts(&runner["eventTypes"]);
        types.sort_unstable();
        types
    };
    let mut followed = 0;
    for rule in CONTEXT.mount.rules {
        let (on, reaction) = match rule.waits {
            Waits::On(on) => (on, None),
            Waits::Through { on, reaction } => (on, Some(reaction)),
            Waits::None | Waits::All => continue,
        };
        let reactions: Vec<&str> = on
            .iter()
            .copied()
            .filter(|name| is_reaction(name))
            .collect();
        let named: Vec<&str> = reaction.iter().map(|reaction| reaction.name).collect();
        assert_eq!(reactions, named, "{}", rule.path);
        let Some(reaction) = reaction else { continue };
        followed += 1;
        assert!(CONTEXT.reads.contains(&reaction.source));
        assert_eq!(handled(reaction.checkpoint), reaction.handles);
        // Those of the projections waited for that apply the context's own events.
        let own = runners.iter().filter(|runner| {
            runner["sourceContextName"] == "ordering"
                && runner["handlerKind"] == "projection"
                && on.contains(&runner["projectionName"].as_str().unwrap())
        });
        let own = own.map(|runner| runner["checkpointKey"].as_str().unwrap());
        let readers = reaction.readers.iter().map(|reader| {
            assert_eq!(handled(reader.checkpoint), reader.handles);
            reader.checkpoint
        });
        assert_eq!(own.collect::<Vec<_>>(), readers.collect::<Vec<_>>());
    }
    assert_eq!(followed, 2);
}

/// A read waits for the projections `context.json` names for its path, by name or by table, and for
/// all of them where it names none.
#[test]
fn a_read_waits_for_what_the_context_names() {
    let context = json(CONTEXT_JSON);
    let named = |dependency: &Value| {
        if let Some(name) = dependency["projectionName"].as_str() {
            return name.to_owned();
        }
        let table = &dependency["readModelTable"];
        let mut groups = list(&context["projectionGroups"]).iter();
        let group = groups.find(|group| list(&group["ownedTables"]).contains(table));
        let name = group.unwrap()["projectionName"].as_str();
        name.unwrap().to_owned()
    };
    let [mount] = list(&context["apiMounts"]) else {
        panic!("one mount");
    };
    assert_eq!(mount["mountPath"], BASE);
    let routes = list(&mount["readFreshnessRoutes"]);
    assert_eq!(routes.len(), 6);
    for rule in CONTEXT.mount.rules {
        if rule.method != Method::GET {
            assert_eq!(rule.waits, Waits::None, "{}", rule.path);
            continue;
        }
        let path = rule.path.strip_prefix(BASE).unwrap();
        let expected: BTreeSet<String> = routes
            .iter()
            .filter(|route| takes(route["routePath"].as_str().unwrap(), path))
            .flat_map(|route| list(&route["dependencies"]))
            .map(named)
            .collect();
        if expected.is_empty() {
            assert_eq!(rule.waits, Waits::All, "{path}");
            continue;
        }
        let (Waits::On(on) | Waits::Through { on, .. }) = rule.waits else {
            panic!("{path}");
        };
        let waits: BTreeSet<String> = on.iter().map(|name| (*name).to_owned()).collect();
        assert_eq!(waits, expected, "{path}");
    }
}

/// What an agent is told of an address and a side that there is not, and which names of a policy it may send.
#[test]
fn an_agent_is_refused_in_the_same_words() {
    for words in [
        agent_reads::UNSUPPORTED,
        agent_reads::NOT_FOUND,
        agent_reads::NEITHER_SIDE,
    ] {
        let thrown = format!("throw new Error(\"{words}\");");
        assert!(ORDER_AGENTS.contains(&thrown), "{words}");
    }
    let policy = part(POSTAGE_AGENTS, "function policyPayload(", "\n}\n");
    let named = policy
        .lines()
        .filter_map(|line| line.trim().split_once(": requiredArray"));
    let named = named.map(|(name, _)| name).collect::<Vec<_>>();
    assert_eq!(named, agent_reads::NAMED);
}

#[test]
fn a_caller_reads_the_same_words() {
    let said = |words: &str, key: &str, told: &str| {
        // A long line has its words on the next one.
        let words = words.replace('\r', "").replace("\":\n    \"", "\": \"");
        let line = format!("  \"ordering.features.{key}\": \"{told}\",\n");
        assert_eq!(words.matches(&line).count(), 1, "{key}");
    };
    for rule in CONTEXT.mount.rules {
        let is_postage = rule.path.contains("/postage-policies");
        let (words, routes) = match is_postage {
            true => (POSTAGE_WORDS, "postagePolicies.api.route"),
            false => (WORDS, "orders.api.route"),
        };
        let refusals = &rule.refusals;
        let required = format!("{routes}.authentication.required");
        said(words, &required, refusals.signed_out.unwrap());
        said(
            words,
            &format!("{routes}.forbidden"),
            refusals.forbidden.unwrap(),
        );
    }
    for (key, told) in [
        (
            "orders.api.route.purchase.not.found",
            orders::PURCHASE_NOT_FOUND,
        ),
        ("orders.api.route.sale.not.found", orders::SALE_NOT_FOUND),
        (
            "orders.api.route.accepted.offers.count",
            orders::OFFERS_REFUSED,
        ),
        (
            "orders.api.route.authenticity.fee.quote.stale",
            checkout::STALE,
        ),
        ("orders.api.route.cart.too.large", checkout::TOO_LARGE),
        ("orders.api.route.changed.meanwhile", cancel::CHANGED),
        (
            "orders.api.route.checkout.body.unreadable",
            checkout::UNREADABLE,
        ),
        (
            "orders.api.route.checkout.body.invalid",
            checkout::NO_OBJECT,
        ),
        (
            "orders.api.route.cleanup.authority.invalid",
            cleanup::INVALID,
        ),
        (
            "orders.api.route.cleanup.authority.not.found",
            cleanup::NOT_FOUND,
        ),
        (
            "orders.api.route.cleanup.authority.incomplete",
            cleanup::INCOMPLETE,
        ),
    ] {
        said(WORDS, key, told);
    }
    let missing = "postagePolicies.api.route.policy.not.found";
    said(POSTAGE_WORDS, missing, postage::NOT_FOUND);
}
