//! The TypeScript this crate follows, and what the context says about itself. When one of the
//! pinned parts changes, carry the change over, or see that nothing here depends on it, and then
//! take the hash the failure names.

use crate::{
    CONTEXT, agents, attempts, cart, cart_attempt, cart_commands, cart_merge, cart_state,
    confirm::{self, offer, orders, payment, stock},
    list_change, list_checkout, list_claims, list_confirm, list_confirmation, list_handoff,
    list_lines, list_review, offer_match, others, payments, readiness, routes, sell_list,
    session_address, session_cancel, session_change, session_preview, session_start, session_state,
    sessions, support,
};
use chase_sets_api_mounts::Waits;
use http::Method;
use serde_json::Value;
use std::collections::BTreeSet;

const API: &str = include_str!("../../../../../api.ts");
const AGENTS: &str = include_str!("../../../../../support/ucp-support/checkout.ts");
const CONFIRMATION: &str =
    include_str!("../../../../../support/request-support/checkout-confirmation.ts");
const COMMON: &str = include_str!("../../../../../support/runtime-support/common.ts");
const GUARD: &str = include_str!("../../../../../support/request-support/checkout-route-guard.ts");
const SESSION_ROUTES: &str = include_str!("../../route.ts");
const SESSION_RUNTIME: &str = include_str!("../../runtime.ts");
const SESSION_READ: &str = include_str!("../../session-read.ts");
const SESSION_ENTRY: &str = include_str!("../../session-entry.ts");
const SESSION_ADDRESS: &str = include_str!("../../address-verification.ts");
const SESSION_DOMAIN: &str = include_str!("../../../domain/domain.ts");
const SESSION_QUERIES: &str = include_str!("../../../read-model/queries.ts");
const PREVIEW: &str = include_str!("../../../domain/fulfillment-preview.ts");
const SESSION_SIGNALS: &str = include_str!("../../checkout-session-route-observability.ts");
const FULFILLMENT: &str = include_str!("../../checkout-fulfillment-runtime.ts");
const SUPPORT_ROUTES: &str = include_str!("../../../../support-lookup/api/route.ts");
const SUPPORT_RUNTIME: &str = include_str!("../../../../support-lookup/api/runtime.ts");
const REFERENCES: &str = include_str!("../../../../sell-list/read-model/support-reference.ts");
const SUMMARIES: &str = include_str!("../../../integrations/payments/payment-summary-queries.ts");
const CONFIRMATIONS: &str =
    include_str!("../../../integrations/payments/payment-confirmation-queries.ts");
const AFFORDANCES: &str =
    include_str!("../../../integrations/payments/payment-affordance-queries.ts");
const LIST_ROUTES: &str = include_str!("../../../../sell-list/api/route.ts");
const LIST_RUNTIME: &str = include_str!("../../../../sell-list/api/runtime.ts");
const LIST_DOMAIN: &str = include_str!("../../../../sell-list/domain/domain.ts");
const LIST_SIGNALS: &str =
    include_str!("../../../../sell-list/api/sell-list-confirmation-observability.ts");
const LIST_QUERIES: &str = include_str!("../../../../sell-list/read-model/queries.ts");
const SCREEN: &str = include_str!("../../../../sell-list/read-model/screen-review.ts");
const TERMS_SOURCE: &str =
    include_str!("../../../../../../marketplace/features/offers/api/acceptance-terms-source.ts");
const OWNER_READS: &str =
    include_str!("../../../../sell-list/read-model/seller-checkout-owner-reads.ts");
const REVIEW_PLAN: &str = include_str!("../../../../sell-list/api/review-plan.ts");
const REVIEW_PLANS: &str = include_str!("../../../../sell-list/api/review-plan-store.ts");
const REVIEW_SELECTIONS: &str = include_str!("../../../../sell-list/api/review-plan-selections.ts");
const PREPARATIONS: &str = include_str!("../../../../sell-list/api/handoff-preparation.ts");
const REVIEWED_LINES: &str = include_str!("../../../../sell-list/api/reviewed-lines.ts");
const HANDOFF: &str = include_str!("../../../../sell-list/api/marketplace-handoff.ts");
const HANDOFF_CONTRACTS: &str = include_str!("../../../../sell-list/api/handoff-contracts.ts");
const SALE_CLAIMS: &str = include_str!("../../../../sell-list/api/sale-claims.ts");
const SALE: &str = include_str!("../../../../sell-list/read-model/sale-estimate.ts");
const LIST_READINESS: &str = include_str!("../../../../sell-list/domain/readiness.ts");
const CART_ROUTES: &str = include_str!("../../../../cart/api/route.ts");
const CART_AGENTS: &str = include_str!("../../../../cart/api/mcp.ts");
const CART_RUNTIME: &str = include_str!("../../../../cart/api/runtime.ts");
const CART_MERGE: &str = include_str!("../../../../cart/api/cart-merge.ts");
const CART_CONTRACTS: &str = include_str!("../../../../cart/api/contracts.ts");
const CART_DOMAIN: &str = include_str!("../../../../cart/domain/domain.ts");
const CART_QUERIES: &str = include_str!("../../../../cart/read-model/queries.ts");
const CART_SIGNALS: &str = include_str!("../../../../cart/api/cart-readiness-observability.ts");
const READINESS: &str = include_str!("../../../../cart/domain/readiness.ts");
const QUOTE: &str = include_str!("../../../../cart/api/delivered-quote.ts");
const SERVICEABILITY: &str = include_str!("../../../domain/delivery-serviceability.ts");
const DECISIONS: &str =
    include_str!("../../../../../support/request-support/readiness-decision-parser.ts");
const PROFILES: &str = include_str!("../../checkout-observability-contract.ts");
const OBSERVABILITY: &str =
    include_str!("../../../../../../../infrastructure/observability/index.ts");
const ADDRESSES: &str = include_str!("../../../../cart/integrations/identity/identity-queries.ts");
const ATTEMPT_ROUTES: &str = include_str!("../../../../command-attempts/api/route.ts");
const ATTEMPTS: &str = include_str!("../../../../command-attempts/api/contracts.ts");
const HISTORY: &str = include_str!("../../../../command-attempts/api/attempt-history.ts");
const CART_ATTEMPTS: &str = include_str!("../../../../command-attempts/api/cart-attempt.ts");
const LIST_ATTEMPTS: &str = include_str!("../../../../command-attempts/api/sell-list-attempt.ts");
const ENTRY_ATTEMPTS: &str = include_str!("../../../../command-attempts/api/entry-attempt.ts");
const ENTRY_CONTRACTS: &str =
    include_str!("../../../../command-attempts/api/entry-attempt-contracts.ts");
const BUY_NOW: &str = include_str!("../../buy-now-preparation.ts");
const CANCELLATION: &str = include_str!("../../session-cancellation.ts");
const CONFIRMING: &str =
    include_str!("../../../../../support/request-support/checkout-confirmation.ts");
const BINDING: &str = include_str!("../../confirmation-binding.ts");
const ELIGIBILITY: &str = include_str!("../../payment-start-eligibility.ts");
const SWEEPING: &str = include_str!("../../session-cleanup.ts");
const ECONOMICS: &str = include_str!("../../checkout-economics-runtime.ts");
const CREDIT: &str = include_str!("../../../../../support/request-support/balance-credit.ts");
const PROCESSING: &str = include_str!("../../../../../../../contracts/payment-processing/index.ts");
const RESPONSES: &str = include_str!("../../../../../../../contracts/http/responses.ts");
const CHECKOUT_CLOSED: &str =
    include_str!("../../../../../support/request-support/checkout-closed.ts");
const TYPED_IDS: &str = include_str!("../../../../../../../contracts/http/typed-id.ts");
const WORDS: &str =
    include_str!("../../../../../../../contracts/localization/locales/en/checkout.ts");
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

/// What an agent is told of its cart, in the words it is told them now.
#[test]
fn an_agent_is_told_of_its_cart_in_the_same_words() {
    use crate::agents::{session_tools, tools};
    for words in [
        session_tools::NO_ADDRESS,
        session_tools::NOT_OPEN,
        tools::UNSUPPORTED,
        tools::NO_DRY_RUN,
        tools::NOTHING,
        tools::CONFLICT,
        tools::CHANGED,
        tools::AMBIGUOUS,
        tools::FAILED,
    ] {
        assert!(CART_AGENTS.contains(&format!("\"{words}\"")), "{words}");
    }
}

#[test]
fn the_typescript_is_the_one_this_follows() {
    let pins = [
        (
            CART_AGENTS,
            "function rejectDryRun(",
            "\nfunction shippingAddressFromSavedAddress(",
            0x96f2_2dbf_d260_ec09,
        ),
        (
            CART_AGENTS,
            "function cartUriParts(",
            "\n  const selectSavedAddress: McpToolHandler",
            0x175f_f249_70e2_9d73,
        ),
        (
            CART_AGENTS,
            "const selectSavedAddressTool",
            "\nexport type CheckoutCartMcpServices",
            0xaae5_bfaf_e3bf_ef13,
        ),
        (
            CART_AGENTS,
            "function shippingAddressFromSavedAddress(",
            "\nfunction cartUriParts(",
            0xdfe4_88e7_b1e0_9a06,
        ),
        (
            CART_AGENTS,
            "  const selectSavedAddress: McpToolHandler",
            "\n  const readCartResource: McpResourceHandler",
            0x6d0c_4480_54c1_3e32,
        ),
        (
            CART_AGENTS,
            "  const readCartResource: McpResourceHandler",
            "",
            0x691c_4e5f_2176_61a0,
        ),
        (
            CART_ROUTES,
            "const requireCartAccess",
            "\n});\n",
            0x04e7_0432_6360_6935,
        ),
        (
            CART_ROUTES,
            "function countCartItems(",
            "\n}\n",
            0xeb7c_adfd_d1c5_e64a,
        ),
        (
            CART_ROUTES,
            "const readCart = async (",
            "\n  });\n\n  /** Resolves the signed-in writer",
            0x151f_4fda_f639_502d,
        ),
        (
            CART_ROUTES,
            "function requireAnonymousCartId(",
            "\n}\n",
            0x7599_19da_fc0c_c552,
        ),
        (
            CART_ROUTES,
            "app.get(\"/cart\", async (c) => {",
            "\n  });\n\n  /**\n   * Resolves the anonymous writer.",
            0x8864_0843_b0ec_5e3a,
        ),
        (
            CART_CONTRACTS,
            "export function normalizePresentedAnonymousCartId(",
            "\n}\n",
            0x9485_f5f9_2e76_e220,
        ),
        (
            CART_CONTRACTS,
            "export function classifyCheckoutCartSourceAuthority(",
            "\n}\n",
            0xaf28_f519_20da_9fc4,
        ),
        (
            CART_CONTRACTS,
            "export function toPublicCheckoutCartLine(",
            "",
            0x6998_72fd_56d6_4120,
        ),
        (
            CART_RUNTIME,
            "const resolveCartSourceAuthority:",
            "\n  };\n",
            0xc7c2_7f8c_05af_ca67,
        ),
        (
            CART_RUNTIME,
            "async function resolveAuthorizedCartSource(",
            "\n  const attempts = ",
            0x69e5_ea09_f369_ec23,
        ),
        (
            CART_RUNTIME,
            "createReadinessSnapshot: async (params) => {",
            "\n    },\n    readCart",
            0x073a_7d55_3407_1f95,
        ),
        (
            CART_RUNTIME,
            "readCart: async (params) => {",
            "\n    },\n",
            0x6f46_9f0b_4028_6f19,
        ),
        (
            CART_DOMAIN,
            "export function checkoutCartSourceStanding(",
            "\nfunction normalizeFulfillmentMode(",
            0x0b71_4795_530d_1fe2,
        ),
        (
            CART_DOMAIN,
            "function normalizeOptionalPriceAmount(",
            "\nfunction assertCartLineIsNotOwnListing(",
            0x6be1_3aee_3499_d3fb,
        ),
        (
            CART_DOMAIN,
            "export const evolveCheckoutCart:",
            "\n};\n",
            0xff90_f20e_30d8_6e2f,
        ),
        (
            CART_QUERIES,
            "function mapSellerOption(",
            "\nexport type CheckoutCartClaimPair",
            0xac22_c3fc_7668_4bd5,
        ),
        (
            CART_QUERIES,
            "export function ownerKeyCanHoldClaims(",
            "\n}\n",
            0xf570_8e07_9413_27d9,
        ),
        (
            CART_QUERIES,
            "export async function listClaimedCartOwnerKeys(",
            "\n}\n",
            0x6bfd_8028_a569_55d8,
        ),
        (
            READINESS,
            "export function parseCartReadinessDecisionInput(",
            "\nexport function applyCartReadinessToLines<",
            0x1c98_7f43_5d09_6b0b,
        ),
        (QUOTE, "type Figure = Readonly<", "", 0x7f13_da51_cd20_06f6),
        (
            SERVICEABILITY,
            "const unsupportedDeliveryRegions",
            "",
            0x3a80_4174_f0d8_543f,
        ),
        (
            CONFIRMING,
            "export function previewCartFulfillmentThroughOrdering(",
            "\nexport async function previewBuyNowCheckoutSupplyThroughOrdering(",
            0x428d_5855_61e0_f237,
        ),
        (
            DECISIONS,
            "function objectValue(",
            "",
            0xfc7e_c98b_b2db_0928,
        ),
        (
            CART_SIGNALS,
            "function cartReadinessActorMode(",
            "",
            0xf9a6_4da3_f2a3_5e2a,
        ),
        (
            PROFILES,
            "state: \"buy-readiness-unassigned-fulfillment\"",
            "\n  }),\n",
            0x2016_43e5_ff9d_d79f,
        ),
        (
            PROFILES,
            "state: \"buy-readiness-optimization\"",
            "\n  }),\n",
            0x055f_b219_d3f3_97dc,
        ),
        (
            OBSERVABILITY,
            "export function checkoutObservabilityEventAttributes(",
            "\n}\n",
            0x34e1_5ded_8ff5_7f3f,
        ),
        (
            GUARD,
            "export function createCheckoutAccessGuard(",
            "",
            0x3da1_3eaf_e914_7932,
        ),
        (
            SESSION_ROUTES,
            "function requireCheckoutAccess(",
            "\n}\n",
            0x6651_c6de_f7a4_9e01,
        ),
        (
            SESSION_ROUTES,
            "app.get(\"/checkout-payment-summaries/:paymentId\"",
            "\n  });\n",
            0x5bd5_62dc_6f0d_b7f7,
        ),
        (
            SESSION_ROUTES,
            "app.get(\"/checkout-sessions/:sessionId/payment-confirmation\"",
            "\n  });\n",
            0xae6f_c3c1_b181_f76c,
        ),
        (
            SESSION_ROUTES,
            "app.get(\"/checkout-payment-affordances\"",
            "\n  });\n",
            0x92bc_f034_7ec9_a8e3,
        ),
        (
            SESSION_RUNTIME,
            "getPaymentSummary: (paymentId, buyerAccountId) =>",
            "\n    },\n",
            0xe25d_1ea0_9d1c_fee4,
        ),
        (
            SUMMARIES,
            "export async function getCheckoutPaymentSummary(",
            "",
            0xd7b2_ed86_3c75_108e,
        ),
        (
            CONFIRMATIONS,
            "export function exposeCheckoutPaymentConfirmation(",
            "",
            0x05bc_690f_11f5_9814,
        ),
        (
            AFFORDANCES,
            "export async function listCheckoutSavedPaymentInstruments(",
            "",
            0xa8e7_3aca_ba9c_0017,
        ),
        (
            LIST_ROUTES,
            "const requireSellListAccess",
            "\n});\n",
            0x3795_29de_1508_a6ae,
        ),
        (
            LIST_ROUTES,
            "function requireAnonymousSellListId(",
            "\n}\n",
            0x3bb5_60b4_e1dd_d107,
        ),
        (
            LIST_ROUTES,
            "app.get(\"/sell-list\", async (c) => {\n    const access",
            "\n  });\n\n  app.get(\"/sell-list/composite-review\"",
            0x8380_91e4_d52f_9028,
        ),
        (
            LIST_ROUTES,
            "app.get(\"/sell-list/offer-matches/:offerId\"",
            "\n  });\n",
            0x4a26_6941_8fb9_eee0,
        ),
        (
            LIST_ROUTES,
            "app.get(\"/sell-list\", async (c) => {\n    const ownerId",
            "\n  });\n",
            0xf50d_a7ef_3bdb_7695,
        ),
        (
            LIST_QUERIES,
            "function offersNotAwaySql(",
            "\nexport type ",
            0x20e8_c3f0_5ac7_ec05,
        ),
        (
            LIST_QUERIES,
            "function streamVersion(",
            "\nfunction mapRecord(",
            0x25f6_0690_1bee_a9d8,
        ),
        (
            LIST_QUERIES,
            "function mapSellOfferRow(",
            "\nfunction mapInventoryItem(",
            0xa1ab_d2d1_2366_055e,
        ),
        (
            LIST_QUERIES,
            "function normalizePayoutReadinessStatus(",
            "\nfunction toSellListLineEvidenceReadiness(",
            0xca97_a676_4288_6817,
        ),
        (
            LIST_QUERIES,
            "export async function listSellListLines(",
            "\n}\n",
            0x3876_5f3f_91b3_d6ef,
        ),
        (
            LIST_QUERIES,
            "export async function getLatestSellListConfirmation(",
            "\nexport async function getSellListConfirmation(",
            0x26de_74c8_eb07_bac2,
        ),
        (
            LIST_QUERIES,
            "export async function getSellPayoutReadiness(",
            "\n}\n",
            0xd967_e670_dd0e_9ca7,
        ),
        (
            LIST_QUERIES,
            "const offerMatchSelectSql",
            "\nexport async function listCheckoutSellOfferMatches(",
            0x5dc4_b16f_c8cb_78a5,
        ),
        (
            OWNER_READS,
            "export function realTimestamp(",
            "\n}\n",
            0x1d67_585d_e79f_70e5,
        ),
        (
            ADDRESSES,
            "export async function listCheckoutShipFromAddresses(",
            "",
            0xeb01_6401_c17b_29ed,
        ),
        (
            ATTEMPT_ROUTES,
            "const requireLookupAccess",
            "",
            0xefab_1267_3eae_5a14,
        ),
        (
            ATTEMPTS,
            "export const CHECKOUT_COMMAND_ATTEMPT_ID_PATTERN",
            ";",
            0x499a_d5f4_ddda_58cb,
        ),
        (
            ATTEMPTS,
            "export function isCheckoutCommandAttemptId(",
            "\nfunction base64Url(",
            0x8b61_7953_3355_3e54,
        ),
        (ATTEMPTS, "const HEX_DIGEST", "", 0xde77_cb3d_4aba_282e),
        (
            HISTORY,
            "export function checkoutCommandAttemptActorBinding(",
            "\n}\n",
            0xa9b6_ffd2_ef8e_7da3,
        ),
        (
            HISTORY,
            "export function checkoutCommandAttemptFingerprint(",
            "\n}\n",
            0x55d1_ed1b_a148_7eab,
        ),
        (
            HISTORY,
            "export function checkoutOrderCartCleanupAttemptId(",
            "\n}\n",
            0xb2ed_4551_7ef4_54e5,
        ),
        (
            HISTORY,
            "export function checkoutCommandAttemptStreamId(",
            "\n}\n",
            0x9dbd_8bd0_3b5a_c950,
        ),
        (
            HISTORY,
            "export async function readCheckoutCommandAttemptHistory(",
            "\n}\n",
            0x8053_6bb8_8055_3560,
        ),
        (
            CART_ATTEMPTS,
            "function baseResult(",
            "\n  function appendAll(",
            0x1b3d_e868_d926_fb85,
        ),
        (
            CART_ATTEMPTS,
            "async function lookupCartAttempt(",
            "\n  }\n",
            0xd209_86c1_72de_d22c,
        ),
        (
            LIST_ATTEMPTS,
            "function base(",
            "\n  async function executeSellListAttempt(",
            0x4728_191b_4f5f_de73,
        ),
        (
            ENTRY_ATTEMPTS,
            "function entryFingerprint(",
            "\n/**\n",
            0x6f4a_4584_a39f_1dd3,
        ),
        (
            ENTRY_ATTEMPTS,
            "export async function lookupCheckoutEntryAttempt(",
            "\n}\n",
            0x8892_52e1_3969_c7b0,
        ),
        (
            CART_ROUTES,
            "function parseVersionSelection(",
            "\nfunction countCartItems(",
            0x5104_25f0_6b26_22d5,
        ),
        (
            CART_ROUTES,
            "function anonymousCartLimitExceededResponse(",
            "\nexport function createAccountCartRoutes(",
            0x6c25_1753_2293_9637,
        ),
        (
            CART_ROUTES,
            "/** Resolves the signed-in writer",
            "\n  return app;",
            0x73f7_2bf6_0dd2_51ba,
        ),
        (
            CART_ROUTES,
            "/**\n   * Resolves the anonymous writer.",
            "\n  app.post(\"/cart/merge-to-account\"",
            0xc409_7757_4ac2_3b96,
        ),
        (
            CART_RUNTIME,
            "async function resolveLineSourceOwnerKey(",
            "\n  }\n",
            0x0a25_8097_d5c5_436a,
        ),
        (
            CART_DOMAIN,
            "function requireCartLine(",
            "\nexport type CheckoutCartSourceStanding",
            0x1eae_dff8_e196_5a2d,
        ),
        (
            CART_DOMAIN,
            "function normalizeFulfillmentMode(",
            "\nfunction normalizeOptionalPriceAmount(",
            0xd042_4504_cb92_6528,
        ),
        (
            CART_DOMAIN,
            "function assertCartLineIsNotOwnListing(",
            "\n    case \"CheckoutCart\"",
            0x6c52_943f_700b_5622,
        ),
        (
            COMMON,
            "export function ensurePositiveInteger(",
            "\nexport function normalizeRequiredText(",
            0x596a_9d03_89ac_5b8c,
        ),
        (
            COMMON,
            "export function normalizeVersionSelection(",
            "\nexport function normalizeShippingOption(",
            0x4c5d_f79e_879d_8c21,
        ),
        (
            GUARD,
            "export function createAnonymousRailCaptureRateLimiter(",
            "\nexport function createCheckoutAccessGuard(",
            0x9760_ea7c_46e4_fffb,
        ),
        (
            ATTEMPTS,
            "function canonicalJson(",
            "\nconst HEX_DIGEST",
            0xc60c_5f7a_add6_a0ff,
        ),
        (
            CART_ATTEMPTS,
            "function assertAttemptRequest(",
            "\n  async function getCatalogItemSnapshot(",
            0xb446_450b_90a8_8bec,
        ),
        (
            CART_ATTEMPTS,
            "async function decideBatch(",
            "\n  function baseResult(",
            0xc142_1c8d_be14_2570,
        ),
        (
            CART_ATTEMPTS,
            "function appendAll(",
            "\n  /**\n   * The owner lookup",
            0x2025_eebe_b21a_83eb,
        ),
        (
            HISTORY,
            "/** The attempt event appended beside the cart events;",
            "",
            0xb835_1f2a_463d_2fa2,
        ),
        (
            CART_ROUTES,
            "app.post(\"/cart/merge-to-account\"",
            "\n  });\n",
            0x452b_0d76_73c9_6796,
        ),
        (
            CART_RUNTIME,
            "mergeCartIntoAccount: (params, context) =>",
            "\n      ),\n",
            0xe5fd_a311_4154_1f20,
        ),
        (
            CART_MERGE,
            "function isEventStoreConflict(",
            "",
            0x5e0b_f543_5c65_56f8,
        ),
        (
            CART_DOMAIN,
            "case \"CheckoutCart\":",
            "\n    case \"ClaimCart\"",
            0xce5c_6484_1717_6333,
        ),
        (
            PROFILES,
            "state: \"cart-merge-best-effort-failed\"",
            "\n  }),\n",
            0x5363_4d65_1277_09ed,
        ),
        (
            SESSION_ROUTES,
            "app.get(\"/checkout-sessions/:sessionId\", async",
            "\n  });\n",
            0x6194_5133_7362_80aa,
        ),
        (
            SESSION_ROUTES,
            "function errorBody(",
            "\nconst savedCheckoutInstrumentUnavailableCode",
            0x79b7_5d1e_b333_74a5,
        ),
        (
            SESSION_ROUTES,
            "app.post(\"/checkout-sessions/:sessionId/shipping-option\"",
            "\n  });\n",
            0xaa72_96d8_0523_8c80,
        ),
        (
            SESSION_ROUTES,
            "app.post(\"/checkout-sessions/:sessionId/authenticity-check-opt-in\"",
            "\n  });\n",
            0x6249_0703_1882_d7ba,
        ),
        (
            SESSION_ROUTES,
            "app.post(\"/checkout-sessions/:sessionId/optimization-goal\"",
            "\n  });\n",
            0xc50f_f8bb_fbbc_dafc,
        ),
        (
            SESSION_ROUTES,
            "function errorCode(",
            "\n}\n",
            0x734e_e80e_1cfc_aef8,
        ),
        (
            SESSION_RUNTIME,
            "const loadSessionStateForBuyer = async",
            "\n  };\n",
            0x3011_d403_758c_377b,
        ),
        (
            SESSION_RUNTIME,
            "const applySessionCommandForBuyer = async",
            "\n  };\n",
            0xdade_4236_f539_b49b,
        ),
        (
            SESSION_RUNTIME,
            "    selectShippingOption: async (params, context) =>",
            "\n    recordFulfillmentPreview:",
            0xe1b4_b497_2287_40d2,
        ),
        (
            SESSION_RUNTIME,
            "    selectAuthenticityCheckOptIn: (params, context) =>",
            "\n      ),\n",
            0x14a5_6a7f_150a_5c79,
        ),
        (
            SESSION_DOMAIN,
            "function sessionShippingOption(",
            "\nfunction normalizeFulfillmentPreviewSnapshot(",
            0xe2b9_eec7_eeb3_d229,
        ),
        (
            SESSION_DOMAIN,
            "function assertSessionActive(",
            "\n}\n",
            0x0519_e6d4_30ec_525a,
        ),
        (
            SESSION_DOMAIN,
            "    case \"SelectOptimizationGoal\":",
            "\n      ];\n",
            0x2198_e9bc_7844_65ef,
        ),
        (
            SESSION_DOMAIN,
            "    case \"SelectShippingOption\":",
            "\n      ];\n",
            0x3954_2bf5_12fa_42b0,
        ),
        (
            SESSION_DOMAIN,
            "    case \"SelectAuthenticityCheckOptIn\":",
            "\n      ];\n",
            0x9ac1_14b4_46b4_9547,
        ),
        (
            COMMON,
            "export function normalizeShippingOption(",
            "\n}\n",
            0xe9be_8542_04d9_7fe9,
        ),
        (
            ENTRY_CONTRACTS,
            "export function parseCheckoutEntryOptimizationGoal(",
            "\n}\n",
            0x4f77_d926_daa4_4db8,
        ),
        (
            CHECKOUT_CLOSED,
            "const accountPrefix",
            "",
            0x0f92_242e_ace5_3531,
        ),
        (
            SESSION_RUNTIME,
            "const loadSessionStateForBuyerOrNull = async",
            "\n  };\n",
            0x7cf3_d4f3_d330_766b,
        ),
        (
            SESSION_READ,
            "export function stateToCheckoutSessionRow(",
            "\nexport function assertBuyerDeliveryAddressServiceable(",
            0x5fc7_fbc6_d4ce_59d6,
        ),
        (
            SESSION_READ,
            "function normalizedFulfillmentGroups(",
            "\nexport function assertOrderableSessionFulfillmentAssigned(",
            0x4940_8a26_d417_4f1e,
        ),
        (
            SESSION_READ,
            "export async function assertCurrentCartReadinessForUncommittedSession(",
            "\n}\n",
            0x4179_6197_10ad_9a40,
        ),
        (
            SESSION_READ,
            "    getLastRecordedQuote: async (",
            "\n  };\n",
            0xd507_ec99_b45a_7f44,
        ),
        (
            CONFIRMATION,
            "export async function previewBuyNowCheckoutSupplyThroughOrdering(",
            "\n}\n",
            0xe674_2ec5_2031_98ca,
        ),
        (
            AGENTS,
            "type CheckoutUcpPurchaseLookup =",
            "\ntype CheckoutSessions =",
            0xffd1_c678_faaf_acb3,
        ),
        (
            AGENTS,
            "  const loadSession = async (",
            "\n  const expiredWrite:",
            0x2fa8_956b_2c95_ecc0,
        ),
        (
            AGENTS,
            "  const payload = async (",
            "\n  const closed = () =>",
            0xc415_56e5_041a_7a28,
        ),
        (
            AGENTS,
            "    get_checkout: handler(",
            "\n    update_checkout:",
            0x4ebd_e42b_ecba_acbc,
        ),
        (
            AGENTS,
            "function checkoutContinueUrl(",
            "\nfunction assertHandoffLive(",
            0x9c04_a392_75a7_408c,
        ),
        (
            AGENTS,
            "export function checkoutUcpState(",
            "\nfunction readObject(",
            0x4941_a74d_4f87_29e0,
        ),
        (
            AGENTS,
            "  const expiredWrite: ",
            "\n  // A lookup alone",
            0x3368_fe71_97ae_bca2,
        ),
        (
            AGENTS,
            "  const closed = () =>",
            "\n  const handlers = {",
            0x6093_6d88_d503_1e69,
        ),
        (
            AGENTS,
            "    update_checkout: handler(",
            "\n  return {\n    restHandlers",
            0xf58f_4b62_fb28_2326,
        ),
        (
            AGENTS,
            "async function normalizeLineItems(",
            "\nfunction checkoutContinueUrl(",
            0x9019_923c_9fa8_2d7f,
        ),
        (
            AGENTS,
            "function assertHandoffLive(",
            "\n}\n",
            0x57cd_4006_87c2_fc81,
        ),
        (
            AGENTS,
            "function readObject(",
            "\nfunction validationError(",
            0xf1a8_7ef1_d07f_371f,
        ),
        (
            AGENTS,
            "function validationError(",
            "",
            0xab85_d06d_c910_9d28,
        ),
        (
            SESSION_READ,
            "    getSession: async (sessionId, accountId) =>",
            "\n    getLastRecordedQuote:",
            0x62fa_51e2_3669_57c9,
        ),
        (
            SESSION_ENTRY,
            "export async function acceptedPresentedAnonymousCartId(",
            "\n}\n",
            0x3c7c_4564_ab10_71cc,
        ),
        (
            SESSION_DOMAIN,
            "export const initialCheckoutSessionState:",
            "\n};\n",
            0x5c94_4e4b_31ab_1ebb,
        ),
        (
            SESSION_DOMAIN,
            "function cleanupSourceOwnerKeys(",
            "\nfunction orderCartCleanupPlan(",
            0x3710_138f_58c3_295e,
        ),
        (
            SESSION_DOMAIN,
            "export function retainedOrderCartCleanup(",
            "\n}\n",
            0x7d6a_4211_51da_c552,
        ),
        (
            SESSION_DOMAIN,
            "export const evolveCheckoutSession:",
            "\n};\n",
            0x9e05_ac8f_51cf_ff99,
        ),
        (
            SESSION_QUERIES,
            "function mapCommitPositions(",
            "\nexport async function getCheckoutSession(",
            0x38a3_6cd9_72d5_90ba,
        ),
        (
            PREVIEW,
            "export function readCheckoutFulfillmentPreview(",
            "",
            0x41dd_8b31_2174_9a75,
        ),
        (
            READINESS,
            "export function validateCartReadinessSnapshot(",
            "",
            0x0f24_2b95_8d2d_a4d7,
        ),
        (
            SESSION_SIGNALS,
            "function checkoutActorMode(",
            "\nexport function recordAddressServiceabilityFailure(",
            0x0107_6c3a_cc03_aba2,
        ),
        (
            PROFILES,
            "state: \"guest-buy-checkout\"",
            "\n  }),\n",
            0xe780_7186_e52b_bf0a,
        ),
        (
            PROFILES,
            "state: \"signed-in-buy-checkout\"",
            "\n  }),\n",
            0xa0f5_8e5c_afff_12c7,
        ),
        (
            PROFILES,
            "state: \"split-group-summary\"",
            "\n  }),\n",
            0x057f_e753_7a3d_4384,
        ),
        (
            PROFILES,
            "state: \"active-session-stale-recovery\"",
            "\n  }),\n",
            0x518b_6f35_7c58_4d90,
        ),
        (
            SUPPORT_ROUTES,
            "function requireSupportLookupAccess(",
            "",
            0xb30f_b252_e6a0_0e48,
        ),
        (
            SUPPORT_RUNTIME,
            "export async function lookupCheckoutSupportReference(",
            "",
            0x26f7_43c5_a2d7_25a3,
        ),
        (
            REFERENCES,
            "const SELL_LIST_CONFIRMATION_SUPPORT_PREFIX",
            "",
            0x6c3c_a10b_63f9_f506,
        ),
        (
            LIST_ROUTES,
            "function writeError(",
            "\n}\n",
            0x171f_48df_d6dc_e034,
        ),
        (
            LIST_ROUTES,
            "function batchRoutes(",
            "\n}\n",
            0x0af7_5989_4c1b_c8fd,
        ),
        (
            LIST_ROUTES,
            "function parseVersionSelection(",
            "\n}\n",
            0x4003_6849_69ef_432a,
        ),
        (
            LIST_ROUTES,
            "function parseSellListLineBody(",
            "\n}\n",
            0x39d3_bbcc_234a_7d88,
        ),
        (
            LIST_ROUTES,
            "app.post(\"/sell-list\", async (c) => {\n    const access",
            "\n  });\n",
            0x60be_f39c_013a_0726,
        ),
        (
            LIST_ROUTES,
            "app.post(\"/sell-list/:lineId/remove\", async (c) => {\n    const access",
            "\n  });\n",
            0x5f4d_9b1f_0294_7063,
        ),
        (
            LIST_ROUTES,
            "app.post(\"/sell-list\", async (c) => {\n    const ownerId",
            "\n  });\n",
            0x384e_dc8b_0974_75fe,
        ),
        (
            LIST_ROUTES,
            "app.post(\"/sell-list/:lineId/remove\", async (c) => {\n    const ownerId",
            "\n  });\n",
            0x6657_d507_9bb6_87e7,
        ),
        (
            LIST_RUNTIME,
            "function commandReceiptFromStoredEvent(",
            "\n}\n",
            0x43c4_833a_9a5e_edb0,
        ),
        (
            LIST_RUNTIME,
            "  async function getCatalogItemSnapshot(",
            "\n  }\n",
            0xabf3_aa39_220e_04e0,
        ),
        (
            LIST_RUNTIME,
            "  async function selectedOfferTerms(",
            "\n  }\n",
            0xde55_d2db_d5d3_2e26,
        ),
        (
            LIST_RUNTIME,
            "  async function normalizeInput(",
            "\n  }\n",
            0x6810_f263_d780_c67a,
        ),
        (
            LIST_RUNTIME,
            "  function attemptLineResult(",
            "\n  }\n",
            0x12ab_1300_fbc8_48ac,
        ),
        (
            LIST_RUNTIME,
            "  const addLine: CheckoutSellListServices[\"addLine\"]",
            "\n  };\n",
            0x1d1c_1e66_837b_3fe8,
        ),
        (
            LIST_RUNTIME,
            "removeLine: async (params, context) => {",
            "\n    },\n",
            0xa16f_ffc0_7c8b_b201,
        ),
        (
            LIST_ATTEMPTS,
            "function sameSelectedOffer(",
            "\n}\n",
            0xe0dd_db20_cbab_fc2f,
        ),
        (
            LIST_ATTEMPTS,
            "  async function executeSellListAttempt(",
            "",
            0x4c9d_8fc5_4a0c_d59c,
        ),
        (
            LIST_DOMAIN,
            "function requireSellListLine(",
            "\nfunction normalizeCompletedLineIds(",
            0xddfc_bb03_1d37_0019,
        ),
        (
            LIST_DOMAIN,
            "case \"AddSellListLine\": {",
            "\n    case \"ConfirmSellListCheckout\":",
            0xcc14_ea41_e19c_4a70,
        ),
        (
            LIST_DOMAIN,
            "export const evolveCheckoutSellList:",
            "\n};\n",
            0x9bd2_f4b4_e216_573f,
        ),
        (
            TYPED_IDS,
            "export class TypedIdBoundaryDomainError",
            "\nexport function parseOptionalTypedIdBoundary<",
            0xf841_d33e_c084_a568,
        ),
        (
            LIST_ROUTES,
            "app.get(\"/sell-list/confirmations/:confirmationId\"",
            "\n  });\n",
            0xd807_f3b7_b72c_5eee,
        ),
        (
            LIST_RUNTIME,
            "  async function readConfirmation(",
            "\n  }\n",
            0x0a8b_37f8_1dd4_2ac7,
        ),
        (
            LIST_RUNTIME,
            "function assertSellerEvidenceReady(",
            "\n}\n",
            0x5be6_dfda_4cde_1f79,
        ),
        (
            LIST_DOMAIN,
            "function normalizeCompletedLineIds(",
            "\nexport const decideCheckoutSellList:",
            0x96f6_b00c_dc2a_889b,
        ),
        (
            LIST_DOMAIN,
            "case \"ConfirmSellListCheckout\":",
            "\n    default:",
            0xeb92_314f_8619_ec07,
        ),
        (
            LIST_SIGNALS,
            "function sellConfirmationActorMode(",
            "",
            0x35f1_e085_47ff_6e34,
        ),
        (
            PROFILES,
            "state: \"seller-confirmation-activity\"",
            "\n  }),\n",
            0xd4b2_267a_9222_9523,
        ),
        (
            SESSION_ROUTES,
            "app.post(\"/checkout-sessions\", async (c) => {",
            "\n  });\n",
            0x5e41_a71b_0db0_bd05,
        ),
        (
            SESSION_ROUTES,
            "function offerSubmissionRefusal(",
            "\n}\n",
            0xc04d_d177_742b_21a0,
        ),
        (
            SESSION_ROUTES,
            "function checkoutSessionStartedResponse(",
            "\n}\n",
            0x1b38_807d_de99_984f,
        ),
        (
            SESSION_ROUTES,
            "function maxCommitPosition(",
            "\nfunction parseShippingAddress(",
            0xc2ed_b2df_40d6_d60c,
        ),
        (
            SESSION_ROUTES,
            "function parseShippingAddress(",
            "\nfunction parseAddressVerificationDecision(",
            0xbbaa_52d6_a24c_61c6,
        ),
        (
            SESSION_ROUTES,
            "function parseAddressVerificationDecision(",
            "\nfunction normalizePreviewShippingOption(",
            0x1fe9_619f_b2e8_0fbd,
        ),
        (
            SESSION_ROUTES,
            "  app.post(\"/checkout-sessions/:sessionId/shipping-address\",",
            "\n  });\n",
            0x2f89_1b1b_d328_4287,
        ),
        (
            SESSION_RUNTIME,
            "    setShippingAddress: async (params, context) => {",
            "\n    },\n",
            0x5536_34de_7a6e_0938,
        ),
        (
            SESSION_ADDRESS,
            "export type AddressVerificationDecision =",
            "",
            0x839f_5482_9175_c14b,
        ),
        (
            SESSION_DOMAIN,
            "function normalizeShippingAddress(",
            "\n}\n\nfunction normalizeAddressVerification(",
            0x6ea5_65c9_da6f_48a5,
        ),
        (
            SESSION_DOMAIN,
            "function normalizeAddressVerification(",
            "\n}\n",
            0x34fb_5f69_4823_d57f,
        ),
        (
            SESSION_DOMAIN,
            "    case \"SetShippingAddress\":",
            "\n      ];\n",
            0x3ac0_e695_1706_7c69,
        ),
        (
            SESSION_ROUTES,
            "function normalizePreviewShippingOption(",
            "\n/** A confirm's authenticity choice",
            0xa58d_1cbe_bae2_f010,
        ),
        (
            SESSION_ROUTES,
            "function fulfillmentPreviewRevisionRequired(",
            "\nfunction buyNowPreflightSessionId(",
            0xff13_9e6d_139b_5f7c,
        ),
        (
            SESSION_ROUTES,
            "app.post(\"/checkout-sessions/:sessionId/fulfillment-preview\"",
            "\n  });\n",
            0xdd04_85fa_c7e1_984c,
        ),
        (
            SESSION_ROUTES,
            "app.post(\"/checkout-sessions/:sessionId/cancel\"",
            "\n  });\n",
            0xfd98_d774_6b96_36f7,
        ),
        (
            SESSION_ENTRY,
            "export function commitMetadataFromStoredEvents(",
            "\n/**\n * The one place",
            0x1b72_7ee5_405e_473a,
        ),
        (
            SESSION_ENTRY,
            "function assertBuyNowHandoffReady(",
            "",
            0xeded_d00d_7c33_a41d,
        ),
        (
            BUY_NOW,
            "export async function prepareBuyNowCheckout(",
            "",
            0xad00_03de_4cdb_47ad,
        ),
        (
            CANCELLATION,
            "export async function cancelCheckout(",
            "",
            0x64fb_52c3_8fdc_c5ae,
        ),
        (
            CONFIRMING,
            "async function recoverCheckoutInventoryWrite<",
            "\n}\n",
            0x44f4_b00f_79ea_baa6,
        ),
        (
            CONFIRMING,
            "export async function releaseCheckoutInventoryReservations(",
            "\n}\n",
            0x8626_8092_24ce_b464,
        ),
        (
            CONFIRMING,
            "export async function previewBuyNowCheckoutSupplyThroughOrdering(",
            "\nexport async function createCheckoutPaymentThroughPayments(",
            0x8aaf_e922_de3c_879e,
        ),
        (
            RESPONSES,
            "export function mergeCommitEventIds(",
            "\n}\n",
            0xea23_d600_985b_852d,
        ),
        (
            SESSION_RUNTIME,
            "    recordFulfillmentPreview: (params, context) =>",
            "\n      ),\n",
            0x99ac_f4a4_1c6f_4ef8,
        ),
        (
            SESSION_RUNTIME,
            "    firstPreviewShippingAddress: async (accountId) => {",
            "\n    },\n",
            0x209f_4338_cef5_b1d5,
        ),
        (
            SESSION_RUNTIME,
            "    cancelSession: (params, context) =>",
            "\n    getPaymentSummary:",
            0x39e4_fdfc_85bb_75f9,
        ),
        (
            SESSION_DOMAIN,
            "function normalizeLine(",
            "\n}\n",
            0x2d51_c5dc_ee11_40e4,
        ),
        (
            SESSION_DOMAIN,
            "function normalizeFulfillmentPreviewSnapshot(",
            "\nfunction normalizeShippingAddress(",
            0x4dd9_ef19_2a78_c263,
        ),
        (
            SESSION_DOMAIN,
            "    case \"StartCheckoutSession\": {",
            "\n    }\n",
            0x25a3_2c10_6200_f6f7,
        ),
        (
            SESSION_DOMAIN,
            "    case \"RecordFulfillmentPreview\": {",
            "\n    }\n",
            0x3e31_dfc0_81ae_aa90,
        ),
        (
            SESSION_DOMAIN,
            "    case \"CancelCheckoutSession\":",
            "\n      ];\n",
            0xf1d6_bd90_9493_7b8f,
        ),
        (
            ENTRY_ATTEMPTS,
            "function trustedRecordedEntry(",
            "\n/**\n * The owner lookup for one entry attempt",
            0x7371_cefb_5e26_4b23,
        ),
        (
            ENTRY_CONTRACTS,
            "function record(",
            "\nexport function parseCheckoutEntryOptimizationGoal(",
            0xbc3e_0a9c_64e8_0d75,
        ),
        (
            ENTRY_CONTRACTS,
            "export function checkoutEntryPayload(",
            "\nexport type CheckoutEntryAttemptQuery",
            0x823d_5554_0dbe_ef09,
        ),
        (
            READINESS,
            "export function applyCartReadinessToLines<",
            "\nexport function validateCartReadinessSnapshot(",
            0x62f5_d9fd_05ef_d187,
        ),
        (
            CART_CONTRACTS,
            "export function cartLineToSessionLine(",
            "\n}\n",
            0x9447_ac81_4746_5ad1,
        ),
        (
            ADDRESSES,
            "export function checkoutShippingAddressFromSavedAddress(",
            "\n}\n",
            0xffe2_50da_9e3a_0b15,
        ),
        (
            SESSION_SIGNALS,
            "export function recordUnassignedFulfillmentFailure(",
            "\n}\n",
            0xe1c6_ec6e_dd24_d3e4,
        ),
        (
            LIST_ROUTES,
            "app.get(\"/sell-list/composite-review\", async (c) => {\n    const access",
            "\n  });\n",
            0x4543_bec2_18c6_c4f9,
        ),
        (
            LIST_ROUTES,
            "app.get(\"/sell-list/composite-review\", async (c) => {\n    return",
            "\n  });\n",
            0xa84d_6a55_0a5a_79fd,
        ),
        (
            LIST_RUNTIME,
            "loadCompositeReview: async (",
            "\n    },\n",
            0xa1b1_c2b7_3aeb_a4bc,
        ),
        (
            LIST_RUNTIME,
            "loadGuestCompositeReview: async (",
            "\n    },\n",
            0xd42d_c9ef_7212_cfc1,
        ),
        (
            LIST_ROUTES,
            "app.post(\"/sell-list/merge-to-account\"",
            "\n  });\n",
            0x4ad8_c6eb_194b_f04b,
        ),
        (
            LIST_RUNTIME,
            "mergeSellListIntoAccount: async (",
            "\n    },\n",
            0xbb6d_ec01_9a19_7503,
        ),
        (
            LIST_RUNTIME,
            "function isIdempotentMergeReplay(",
            "\n}\n",
            0x1c7d_aaaf_ba40_3cd9,
        ),
        (
            LIST_QUERIES,
            "export async function getCheckoutListingEvidenceCoverage(",
            "\n}\n",
            0x28cd_0015_6850_6b13,
        ),
        (
            LIST_QUERIES,
            "function mapRecord(",
            "\nfunction mapSellOfferRow(",
            0x48a6_2d31_5483_b03d,
        ),
        (
            LIST_QUERIES,
            "function mapInventoryItem(",
            "\nfunction normalizePayoutReadinessStatus(",
            0x0ce9_2e9e_a657_64e6,
        ),
        (
            LIST_QUERIES,
            "async function getSellOffer(",
            "\n}\n",
            0xf465_9a10_71e8_8a7f,
        ),
        (
            LIST_QUERIES,
            "export async function listCheckoutSellOfferMatches(",
            "",
            0x903c_08a7_71c6_74d5,
        ),
        (
            SCREEN,
            "export function storedPriceCents(",
            "",
            0xbf1a_0c1c_8c64_62ef,
        ),
        (
            TERMS_SOURCE,
            "export function createMarketplaceOfferAcceptanceTermsSource(",
            "",
            0x970d_613c_a59d_b89e,
        ),
        (
            SESSION_ROUTES,
            "app.post(\"/checkout-sessions/:sessionId/confirm\", async (c) => {",
            "",
            0xe827_5f4e_4c77_f071,
        ),
        (
            SESSION_ROUTES,
            "async function recordStartedPayment(",
            "\n}\n",
            0xc558_f702_18b6_460a,
        ),
        (
            CONFIRMING,
            "export async function readCheckoutPaymentStartThroughPayments(",
            "\n}\n",
            0xa626_66d4_4e69_6d5c,
        ),
        (
            SESSION_ROUTES,
            "export function checkoutPaymentStartRefusal(",
            "\n}\n",
            0xac93_1183_2180_6470,
        ),
        (
            SESSION_ROUTES,
            "function errorMessage(",
            "\n\nfunction errorCode(",
            0x41a7_78f5_664d_cdcf,
        ),
        (
            SESSION_ROUTES,
            "const savedCheckoutInstrumentUnavailableCode",
            "\nfunction checkoutSessionStartedResponse(",
            0x2c2e_a255_4e98_9fd1,
        ),
        (
            SESSION_ROUTES,
            "type CommitMetadata = ",
            "\nfunction maxCommitPosition(",
            0x561f_95e8_ad51_7a0a,
        ),
        (
            SESSION_ROUTES,
            "function commitMetadataFromSource(",
            "\nfunction parseShippingAddress(",
            0x9de4_539f_3341_dc74,
        ),
        (
            SESSION_ROUTES,
            "function sessionHasCommittedCheckoutSideEffects(",
            "\n}\n",
            0x8484_52e9_d5b6_cf25,
        ),
        (
            SESSION_ROUTES,
            "function parseFinalAuthenticityCheckOptIn(",
            "\n}\n",
            0x9513_bed2_b4e6_80e7,
        ),
        (
            CONFIRMING,
            "const UNREADABLE_GUEST_CONTACT",
            "\nexport type GuestContactBindResult",
            0x3baa_549b_4f5b_bebe,
        ),
        (
            CONFIRMING,
            "function parseOrderIds(",
            "\nasync function recoverCheckoutInventoryWrite<",
            0xfcb0_c520_dc8a_7270,
        ),
        (
            CONFIRMING,
            "const checkoutHoldPlacementLimit",
            "\nexport async function releaseCheckoutInventoryReservations(",
            0x78af_e1e5_2ab1_6753,
        ),
        (
            CONFIRMING,
            "export async function createCheckoutPaymentThroughPayments(",
            "",
            0x63c2_1281_1fc2_2d61,
        ),
        (
            BINDING,
            "export type CheckoutConfirmationBinding",
            "",
            0x2159_b47e_2c39_8fa0,
        ),
        (
            ELIGIBILITY,
            "export type CheckoutPaymentStartRefusalCode",
            "",
            0x70b8_4198_64c9_d168,
        ),
        (
            SWEEPING,
            "export class OrderCartCleanupError",
            "",
            0x3630_51fc_b361_c185,
        ),
        (
            ECONOMICS,
            "export const unsupportedCustomerEconomicsInputKeys",
            "",
            0x99ff_02c7_263c_2507,
        ),
        (
            CREDIT,
            "export function normalizeRequestedBalanceCreditAmount(",
            "\n}\n",
            0x4885_10f7_2f87_33ab,
        ),
        (
            PROCESSING,
            "export function isPaymentConfirmationTokenId(",
            "\n}\n",
            0x445d_3481_1c10_b911,
        ),
        (
            PREVIEW,
            "export function checkoutHoldLines(",
            "\n}\n",
            0x5def_06e5_d714_906c,
        ),
        (
            FULFILLMENT,
            "export function checkoutLineHasAssignedFulfillment(",
            "\n}\n",
            0x2d64_2144_e241_29a2,
        ),
        (
            SESSION_READ,
            "export function assertOrderableSessionFulfillmentAssigned(",
            "",
            0x9774_a482_d2fc_b2ce,
        ),
        (
            SESSION_RUNTIME,
            "    recordCheckoutReservations: async (params, context) => {",
            "\n    lookupEntryAttempt: ",
            0xc722_4e93_551c_3aa1,
        ),
        (
            SESSION_RUNTIME,
            "    getConfirmationBinding: async (sessionId, accountId) => {",
            "\n    cancelSession: ",
            0x80c1_f75d_3c40_b0d4,
        ),
        (
            SESSION_DOMAIN,
            "function normalizeOrderIds(",
            "\nfunction assertSessionActive(",
            0x0946_d2d6_d962_80d5,
        ),
        (
            SESSION_DOMAIN,
            "function orderCartCleanupPlan(",
            "\nexport function retainedOrderCartCleanup(",
            0xa1fc_cd86_7b9c_7ce4,
        ),
        (
            SESSION_DOMAIN,
            "    case \"RecordOrdersCreated\": {",
            "\n    case \"CancelCheckoutSession\":",
            0x844e_0fab_f412_8917,
        ),
        (
            SESSION_SIGNALS,
            "export function recordUnsupportedCustomerEconomicsInput(",
            "",
            0xd33d_7df9_804c_19f7,
        ),
        (
            RESPONSES,
            "function isSourceCommitPosition(",
            "\n}\n",
            0x0a8d_d825_4cf0_568b,
        ),
        (
            RESPONSES,
            "export function encodeFreshWriteReceipt(",
            "\n}\n",
            0xbe1d_b7f1_bb49_6c5e,
        ),
        (
            LIST_ROUTES,
            "app.post(\"/sell-list/readiness\", async (c) => {\n    const access",
            "\n  });\n",
            0x209f_7b19_9c09_4562,
        ),
        (
            LIST_ROUTES,
            "app.post(\"/sell-list/readiness\", async (c) => {\n    const ownerId",
            "\n  });\n",
            0x7c35_a978_7933_71ab,
        ),
        (
            LIST_RUNTIME,
            "function reviewAnswer(",
            "\n}\n",
            0x7a92_4fde_2f65_953f,
        ),
        (
            LIST_RUNTIME,
            "function ownedLineFromProjection(",
            "\n}\n",
            0x0d33_e1ea_46af_46bf,
        ),
        (
            LIST_RUNTIME,
            "async function assessSeller(",
            "\n  }\n",
            0x7bfc_f0c6_b3bb_6a01,
        ),
        (
            LIST_RUNTIME,
            "createReviewReadiness: async (",
            "\n    },\n",
            0xbdbb_a2c9_30ba_f24c,
        ),
        (
            LIST_RUNTIME,
            "getReviewReadiness: async (",
            "\n    },\n",
            0xe84f_8ade_b689_21a9,
        ),
        (
            LIST_RUNTIME,
            "estimateGuestSale: async (",
            "\n    },\n",
            0x189f_e38e_aba6_054c,
        ),
        (
            LIST_RUNTIME,
            "createReadinessSnapshot: async (",
            "\n    },\n",
            0x118d_6cd9_8185_5a26,
        ),
        (
            REVIEW_PLAN,
            "const MAX_LINE_OFFERS =",
            "",
            0xe13c_b3d7_bfdf_4179,
        ),
        (
            REVIEW_PLANS,
            "export const staleSellListReview =",
            "",
            0x723a_b794_7c3a_a0be,
        ),
        (
            REVIEW_SELECTIONS,
            "export function parseSellListReviewSelections(",
            "",
            0x2d58_c011_d40f_16b7,
        ),
        (PREPARATIONS, "const changed =", "", 0x831a_6a3b_04f3_2796),
        (
            LIST_ROUTES,
            "app.post(\"/sell-list/confirm\", async (c) => {",
            "\n  });\n",
            0xbc6c_5103_40c8_95f7,
        ),
        (
            LIST_ROUTES,
            "function parseSellListConfirmationBody(",
            "\nexport function createAccountSellListRoutes(",
            0x7e2a_cbdd_9057_d221,
        ),
        (
            LIST_RUNTIME,
            "confirmSellListCheckout: async (params, context, marketplaceApi) => {",
            "\n    },\n",
            0xeac9_24bd_21ce_2a2c,
        ),
        (
            LIST_RUNTIME,
            "function buildReadinessConfirmationEvidence(",
            "\n}\n",
            0x4a03_8577_3d19_4418,
        ),
        (
            LIST_RUNTIME,
            "function buildConfirmationRow(",
            "\n}\n",
            0x2799_9fd3_fc21_3673,
        ),
        (
            REVIEWED_LINES,
            "function stableKeyPart(",
            "",
            0x9e47_a081_d929_2b8e,
        ),
        (
            HANDOFF,
            "export function marketplaceSourceReceipts(",
            "",
            0x6ca9_49f7_25f6_c283,
        ),
        (SALE_CLAIMS, "const CLAIMED = ", "", 0xa399_d01d_6efe_60bc),
        (
            HANDOFF_CONTRACTS,
            "export class SellListReviewPlanStaleError",
            "",
            0x46bc_6b0e_8e53_4d53,
        ),
        (SALE, "function estimate(", "", 0x238f_f753_12ee_607c),
        (
            LIST_READINESS,
            "export function parseSellListReadinessDecisionInput(",
            "\nexport function applySellListReadinessToLines<",
            0x37b7_1437_976d_1f53,
        ),
        (OWNER_READS, "function object(", "", 0x5644_1dfc_086a_12f2),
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

/// A statement without what is written about it, on one line.
fn squeezed(sql: &str) -> String {
    let told = sql.lines().filter(|line| !line.trim().starts_with("--"));
    let words: Vec<&str> = told.flat_map(str::split_whitespace).collect();
    words.join(" ")
}

#[test]
fn a_read_asks_the_same_of_the_database() {
    for (source, function, sql) in [
        (LIST_QUERIES, "listSellListLines(", sell_list::LINES),
        (
            LIST_QUERIES,
            "getLatestSellListConfirmation(",
            sell_list::CONFIRMATION,
        ),
        (
            LIST_QUERIES,
            "getSellPayoutReadiness(",
            sell_list::READINESS,
        ),
        (
            ADDRESSES,
            "listCheckoutShipFromAddresses(",
            sell_list::ADDRESSES,
        ),
        (SUMMARIES, "getCheckoutPaymentSummary(", payments::SUMMARY),
        (
            CONFIRMATIONS,
            "getCheckoutPaymentConfirmationProjection(",
            payments::CONFIRMATION,
        ),
        (
            AFFORDANCES,
            "listCheckoutSavedPaymentInstruments(",
            payments::SAVED,
        ),
    ] {
        let asked = part(
            source,
            &format!("export async function {function}"),
            "\n}\n",
        );
        let asked = asked.split('`').nth(1).unwrap();
        assert_eq!(squeezed(sql), squeezed(asked), "{function}");
    }
    // The statement of a cart is typed where it is asked, and the caller's function is not exported.
    for (function, sql) in [
        ("async function resolveCartLines(", cart::LINES),
        (
            "export async function listClaimedCartOwnerKeys(",
            cart::CLAIMED,
        ),
    ] {
        let asked = part(CART_QUERIES, function, "\n}\n");
        assert_eq!(
            squeezed(sql),
            squeezed(asked.split('`').nth(1).unwrap()),
            "{function}"
        );
    }
    for (source, function, sql) in [
        (
            SESSION_QUERIES,
            "export async function getCheckoutSession(",
            sessions::PAGE,
        ),
        (
            SUPPORT_RUNTIME,
            "async function lookupBuyCheckoutReference(\n",
            support::SESSION,
        ),
        (
            SUPPORT_RUNTIME,
            "async function lookupSellListConfirmationReference(\n",
            support::CONFIRMATION,
        ),
    ] {
        let asked = part(source, function, "\n}\n");
        assert_eq!(
            squeezed(sql),
            squeezed(asked.split('`').nth(1).unwrap()),
            "{function}"
        );
    }
    let asked = part(
        CART_ATTEMPTS,
        "async function getCatalogItemSnapshot(",
        "\n  }\n",
    );
    let asked = squeezed(asked.split('`').nth(1).unwrap());
    assert_eq!(squeezed(cart_attempt::ITEM), asked);
    let asked = part(
        LIST_RUNTIME,
        "async function pruneProjectedSellListLines(",
        "\n  }\n",
    );
    assert_eq!(
        squeezed(list_change::PRUNE),
        squeezed(asked.split('`').nth(1).unwrap())
    );
    let asked = squeezed(offer_match::MATCH);
    for from in [
        "const offerMatchSelectSql",
        "function offerMatchListingJoinSql(",
    ] {
        let told = part(LIST_QUERIES, from, "`;");
        let told = squeezed(told.split('`').nth(1).unwrap()).replace("${sellerAccountSql}", "$1");
        assert!(asked.contains(&told), "{from}");
    }
    // The buyers who are away are left out by a statement of its own there.
    let away = part(LIST_QUERIES, "function offersNotAwaySql(", "\n}\n");
    let away = squeezed(away.split('`').nth(1).unwrap());
    let offer = part(LIST_QUERIES, "async function getSellOffer(", "\n}\n");
    let offer = offer.replace(
        "${offersNotAwaySql(\"checkout_sell_offer_pages.buyer_account_id\")}",
        &away.replace(
            "${buyerAccountId}",
            "checkout_sell_offer_pages.buyer_account_id",
        ),
    );
    for (told, sql) in [
        (offer, list_review::OFFER),
        (
            part(
                LIST_QUERIES,
                "export async function getCheckoutListingEvidenceCoverage(",
                "\n}\n",
            ),
            list_review::EVIDENCE,
        ),
        (
            part(
                LIST_QUERIES,
                "export async function listCheckoutSellListInventoryItems(",
                "\n}\n",
            ),
            list_review::STOCK,
        ),
    ] {
        assert_eq!(squeezed(sql), squeezed(told.split('`').nth(1).unwrap()));
    }
    let told = part(
        LIST_QUERIES,
        "export async function listCheckoutSellOfferMatches(",
        "\n}\n",
    );
    let (_, told) = told
        .split_once("buyerVisibleOfferPredicateSql(\"offer\", \"buyer\")}")
        .unwrap();
    let told = squeezed(told.split('`').next().unwrap());
    let asked = squeezed(&offer_match::MATCHES);
    assert!(asked.ends_with(&told), "{told}");
}

/// The words of a list that is written once, between two marks.
fn listed(source: &str, from: &str, to: &str) -> Vec<String> {
    let list = part(source, from, to);
    let words = list.split('"').skip(1).step_by(2);
    words.map(str::to_owned).collect()
}

#[test]
fn an_attempt_is_named_in_the_same_words() {
    let mut kinds = listed(ATTEMPTS, "export type CheckoutSellListAttemptKind", ";");
    kinds.extend(listed(
        ATTEMPTS,
        "export const CHECKOUT_CART_ATTEMPT_KINDS",
        "]",
    ));
    assert_eq!(kinds, attempts::LINE_KINDS);
    assert_eq!(
        listed(ATTEMPTS, "const LINE_COMMANDS", ";"),
        attempts::COMMANDS
    );
    assert_eq!(
        listed(ATTEMPTS, "const LINE_STATUSES", ";"),
        attempts::STATUSES
    );
    for (source, name, value) in [
        (
            ATTEMPTS,
            "CHECKOUT_ENTRY_ATTEMPT_KIND",
            format!("\"{}\"", attempts::ENTRY),
        ),
        (
            ATTEMPTS,
            "CHECKOUT_ENTRY_ATTEMPT_TARGET",
            format!("\"{}\"", attempts::ENTRY_TARGET),
        ),
        (
            ATTEMPTS,
            "CHECKOUT_CART_ATTEMPT_MAX_COMMANDS",
            attempts::MOST_COMMANDS.to_string(),
        ),
        (
            HISTORY,
            "CHECKOUT_COMMAND_ATTEMPT_COMPLETED",
            format!("\"{}\"", attempts::COMPLETED),
        ),
        (
            ATTEMPTS,
            "CHECKOUT_CART_ATTEMPT_CART_TARGET",
            format!("\"{}\"", attempts::CART_TARGET),
        ),
        (
            CART_ATTEMPTS,
            "CHECKOUT_CART_ATTEMPT_MAX_REDECISIONS",
            cart_attempt::DECIDED_AGAIN.to_string(),
        ),
    ] {
        let line = format!("export const {name} = {value};");
        assert_eq!(source.matches(&line).count(), 1, "{name}");
    }
    for word in [routes::LIST_OWNER, routes::CART_OWNER, attempts::SELL_LIST] {
        assert!(ATTEMPT_ROUTES.contains(&format!("\"{word}\"")), "{word}");
    }
    assert!(HISTORY.contains(&format!("\"{}\"", attempts::ANONYMOUS)));
    assert!(GUARD.contains(&format!("\"{}\"", routes::GUEST)));
}

#[test]
fn a_cart_and_a_list_are_told_in_the_same_words() {
    for (source, line) in [
        (
            CART_QUERIES,
            format!(
                "export const CART_SELLER_OPTIONS_PER_LINE_LIMIT = {};",
                cart::MOST_LISTINGS
            ),
        ),
        (
            CART_QUERIES,
            format!("ownerKey.startsWith(\"{}\")", cart_state::ACCOUNT),
        ),
        (
            CART_RUNTIME,
            format!(
                "repository.load(`{}${{params.presentedAnonymousCartId}}`)",
                cart::STREAM
            ),
        ),
        (
            READINESS,
            format!("schemaVersion: \"{}\",\n", readiness::CONTRACT),
        ),
        (
            CART_SIGNALS,
            format!("actor?.roleKey === \"{}\"", routes::GUEST_BUYER),
        ),
        (
            CART_ROUTES,
            format!(
                "const MAX_ANONYMOUS_CART_LINES = {};",
                cart_commands::MOST_GUEST_LINES
            ),
        ),
        (
            CART_MERGE,
            format!(
                "const CART_MERGE_MAX_REDECISIONS = {};",
                cart_merge::DECIDED_AGAIN
            ),
        ),
        (
            CART_ROUTES,
            format!("performedByUserId: \"{}\"", routes::GUEST_USER),
        ),
        (
            CART_ROUTES,
            format!("forAccountId: \"{}\"", routes::GUEST_ACCOUNT),
        ),
        (
            SESSION_ENTRY,
            format!(
                "const CHECKOUT_MAX_CART_LINES = {};",
                session_start::MOST_LINES
            ),
        ),
        (
            SESSION_ENTRY,
            format!(
                "const GUEST_CHECKOUT_MAX_CART_LINES = {};",
                session_start::MOST_LINES_OF_A_GUEST
            ),
        ),
        (
            LIST_ROUTES,
            format!(
                "const MAX_ANONYMOUS_SELL_LIST_LINES = {};",
                list_change::MOST_GUEST_LINES
            ),
        ),
        (
            LIST_ROUTES,
            format!("performedByUserId: \"{}\"", routes::GUEST_SELLER),
        ),
        (
            LIST_ROUTES,
            format!("forAccountId: \"{}\"", routes::GUEST_SELLER_ACCOUNT),
        ),
        (GUARD, format!("tenantId: \"{}\"", routes::GUEST_TENANT)),
        (
            GUARD,
            format!("RATE_LIMIT_SURFACE = \"{}\";", routes::CAPTURES),
        ),
        (
            GUARD,
            format!("RATE_LIMIT_MAX = {};", routes::MOST_CAPTURES.max),
        ),
        (
            GUARD,
            format!(
                "RATE_LIMIT_WINDOW_MS = {} * 60 * 1000;",
                routes::MOST_CAPTURES.window_ms / 60_000
            ),
        ),
    ] {
        let source = source.replace('\r', "");
        assert_eq!(source.matches(&line).count(), 1, "{line}");
    }
}

const BASE: &str = "/api/marketplace";

/// The paths a function registers for a method under a mount, with its parameters as a rule writes
/// them.
fn paths(method: &str, under: &str, code: &str) -> Vec<String> {
    let begin = format!("app.{method}(\"/");
    let registered = code.split(&begin).skip(1);
    registered
        .map(|rest| {
            let (path, _) = rest.split_once('"').unwrap();
            let segments = path
                .split('/')
                .map(|segment| match segment.strip_prefix(':') {
                    Some(name) => format!("{{{name}}}"),
                    None => segment.to_owned(),
                });
            let path = segments.collect::<Vec<_>>().join("/");
            format!("{BASE}{under}/{path}")
        })
        .collect()
}

/// A read the TypeScript gains must be moved here.
#[test]
fn every_read_of_a_buyer_or_a_seller_is_here() {
    let mounts = part(API, "export function buildCheckoutApi(", "\n}\n");
    let mounts: String = mounts.split_whitespace().collect();
    let mounted: Vec<(&str, &str)> = mounts
        .split("app.route(\"")
        .skip(1)
        .map(|rest| {
            let (under, rest) = rest.split_once("\",").unwrap();
            (under, rest.split_once('(').unwrap().0)
        })
        .collect();
    let sources = [
        ("/account", "createAccountCartRoutes", CART_ROUTES),
        (
            "/account",
            "createAccountCommandAttemptRoutes",
            ATTEMPT_ROUTES,
        ),
        ("/account", "createAccountSellListRoutes", LIST_ROUTES),
        (
            "/account",
            "createAccountCheckoutSessionRoutes",
            SESSION_ROUTES,
        ),
        ("/guest", "createGuestCartRoutes", CART_ROUTES),
        ("/guest", "createGuestCommandAttemptRoutes", ATTEMPT_ROUTES),
        ("/guest", "createGuestSellListRoutes", LIST_ROUTES),
        (
            "/support",
            "createCheckoutSupportLookupRoutes",
            SUPPORT_ROUTES,
        ),
    ];
    let known: Vec<(&str, &str)> = sources.map(|(under, name, _)| (under, name)).into();
    assert_eq!(mounted, known);
    let mut offered = Vec::new();
    for (under, name, source) in sources {
        let code = part(source, &format!("export function {name}("), "\n}\n");
        offered.extend(paths("get", under, &code));
    }
    offered.sort_unstable();
    let of = |method: Method| {
        let rules = CONTEXT.mount.rules.iter();
        rules.filter_map(move |rule| (rule.method == method).then_some(rule.path))
    };
    let mut here: Vec<&str> = of(Method::GET).collect();
    here.sort_unstable();
    assert_eq!(here, offered);
    let mut offered = Vec::new();
    for (under, name, source) in &sources {
        let code = part(source, &format!("export function {name}("), "\n}\n");
        offered.extend(paths("post", under, &code));
        if *source == LIST_ROUTES {
            assert!(code.contains(".route(\"/\", batchRoutes("), "{name}");
            offered.push(format!("{BASE}{under}/sell-list/commands"));
        }
    }
    offered.sort_unstable();
    let mut here: Vec<&str> = of(Method::POST).collect();
    here.sort_unstable();
    assert_eq!(here, offered);
    let count = of(Method::GET).count() + of(Method::POST).count();
    assert_eq!(CONTEXT.mount.rules.len(), count);
}

fn json(text: &str) -> Value {
    serde_json::from_str(text).unwrap()
}

fn list(value: &Value) -> &[Value] {
    value.as_array().unwrap()
}

/// What a read can wait for is what the workers run for the context, its reactions included. The
/// cart alone may be applied inside the request that changes it, which both hosts take for read once
/// each of its events is recorded as applied. `handled-events.json` says so to this one.
#[test]
fn the_projections_are_those_the_workers_run() {
    let graph = json(WORKERS);
    let run: BTreeSet<[&str; 4]> = list(&graph["runners"])
        .iter()
        .map(|runner| {
            assert_eq!(
                runner["inlineApply"],
                runner["projectionName"] == "checkout.cart-projection"
            );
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

/// Whether a path is one a route stands for, whose parameters begin with a colon.
fn takes(route: &str, path: &str) -> bool {
    let (wanted, given) = (route.split('/'), path.split('/'));
    wanted.clone().count() == given.clone().count()
        && wanted
            .zip(given)
            .all(|(wanted, given)| wanted.starts_with(':') || wanted == given)
}

/// A read waits for the projections that `context.json` names for its path by a table, and for all
/// of them where it names none.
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
        let mut owners = Vec::new();
        for one in list(&route["dependencies"]) {
            assert!(one["targetContextName"].is_null(), "{path}");
            // A projection is named itself, or by a table it writes.
            let named = one["projectionName"].as_str();
            let owner = named.unwrap_or_else(|| owner(&one["readModelTable"]));
            if !owners.contains(&owner) {
                owners.push(owner);
            }
        }
        assert_eq!(on, owners, "{path}");
    }
    assert_eq!(named, 8);
}

/// What a seller is told of each line they confirmed.
#[test]
fn a_confirmed_line_is_told_in_the_same_words() {
    let words = squeezed(WORDS);
    let said = |key: &str, told: &str| {
        let line = format!("\"checkout.{key}\": \"{told}\",");
        assert_eq!(words.matches(&line).count(), 1, "{key}");
    };
    let of = |words: &str| format!("{{itemTitle}}: {words}");
    let route = "routes.sellCheckoutSession";
    for (key, told) in [
        (
            "validation.review.plan.required",
            list_handoff::UNREVIEWED.to_owned(),
        ),
        (
            "handoff.not.attempted",
            list_handoff::NOT_ATTEMPTED.to_owned(),
        ),
        ("handoff.interrupted", list_handoff::INTERRUPTED.to_owned()),
        ("confirmation.line.completed", of(list_handoff::SOLD)),
        ("confirmation.line.partial", of(list_handoff::SOLD_IN_PART)),
    ] {
        said(&format!("{route}.{key}"), &told);
    }
    let route = "routes.accountSellList";
    said(
        &format!("{route}.offer.terms.need.refresh.detail"),
        &of(list_handoff::REFRESH),
    );
    said(
        &format!("{route}.managed.offer.refresh.detail"),
        &of(list_handoff::MANAGED),
    );
    said(
        "features.sellList.api.route.sell.list.confirmation.evidence.required",
        list_confirm::NO_EVIDENCE,
    );
}

#[test]
fn a_caller_reads_the_same_words() {
    let words = squeezed(WORDS);
    let said = |key: &str, told: &str| {
        let line = format!("\"checkout.features.{key}\": \"{told}\",");
        assert_eq!(words.matches(&line).count(), 1, "{key}");
    };
    said("cart.api.route.authentication.required", routes::SIGNED_OUT);
    said(
        "sessions.api.route.authentication.required",
        routes::SIGNED_OUT,
    );
    said(
        "sessions.api.route.address.standardization.suggested",
        session_address::SUGGESTED,
    );
    said("cart.api.route.forbidden", routes::FORBIDDEN);
    said("cart.api.route.request.failed", attempts::INVALID);
    for (key, told) in [
        ("anonymous.cart.limit.exceeded", cart_commands::FULL),
        ("anonymous.request.rate.limited", routes::TOO_OFTEN),
        ("attempt.ambiguous", cart_commands::AMBIGUOUS),
        ("attempt.conflict", cart_commands::CONFLICT),
        ("cart.changed", cart_commands::CHANGED),
        ("request.failed", cart_commands::FAILED),
    ] {
        said(&format!("cart.api.route.{key}"), told);
    }
    said(
        "sellList.api.route.sell.list.review.requires.seller.account",
        routes::NOT_A_SELLER,
    );
    said(
        "sellList.api.route.sell.list.confirmation.not.found",
        list_confirmation::NOT_FOUND,
    );
    said(
        "sellList.api.route.anonymous.request.rate.limited",
        routes::LISTED_TOO_OFTEN,
    );
    said(
        "sellList.api.route.offer.match.not.found",
        offer_match::NOT_FOUND,
    );
    said(
        "sessions.api.route.payment.summary.not.found",
        payments::NOT_FOUND,
    );
    said(
        "sessions.api.route.register.or.sign.in.before.placing.purchase.intent",
        routes::UNREGISTERED,
    );
    said("sessions.api.route.forbidden", routes::FORBIDDEN);
    said("sessions.api.route.entry.attempt.required", routes::KEYLESS);
    said(
        "sessions.api.route.entry.attempt.conflict",
        session_start::USED,
    );
    for name in routes::KEYS {
        let asked = format!("c.req.header(\"{name}\")");
        assert_eq!(SESSION_ROUTES.matches(&asked).count(), 1, "{name}");
    }
    said(
        "sessions.api.route.checkout.session.not.found",
        session_state::NOT_FOUND,
    );
    for (key, told) in [
        (
            "sessions.api.route.payment.quote.required",
            confirm::REVIEW_QUOTE,
        ),
        (
            "sessions.api.route.payment.start.pending",
            confirm::REVIEW_AGAIN,
        ),
        ("sessions.api.route.confirmation.changed", confirm::ANOTHER),
        (
            "sessions.api.route.payment.email.verification.required",
            confirm::UNVERIFIED,
        ),
        (
            "sessions.api.route.payment.authority.required",
            confirm::MAY_NOT_PAY,
        ),
        (
            "sessions.api.route.fulfillment.preview.stale",
            confirm::PREVIEW_STALE,
        ),
        (
            "sessions.api.route.checkout.reservation.unavailable",
            confirm::RESERVED,
        ),
        (
            "sessions.ui.checkoutPage.confirmation.ambiguous.description",
            confirm::NOT_KNOWN,
        ),
        (
            "sessions.api.route.guest.contact.required",
            confirm::NO_CONTACT,
        ),
    ] {
        said(key, told);
    }
    for (key, told) in [
        ("payment.details.required", confirm::NO_DETAILS),
        ("payment.has.not.started", payment::NOT_STARTED),
    ] {
        let line = format!("\"checkout.routes.checkoutSession.{key}\": \"{told}\",");
        assert_eq!(words.matches(&line).count(), 1, "{key}");
    }
    said("sessions.api.route.request.failed", others::WORDLESS);
    said(
        "sessions.api.route.changed.meanwhile",
        session_change::CHANGED,
    );
    for (key, told) in [
        (
            "request.checkout.closed.until.public.launch",
            chase_sets_api_mounts::launch::NOT_OPEN,
        ),
        (
            "requestSupport.checkoutConfirmation.stock.unconfirmed",
            session_cancel::UNCERTAIN,
        ),
    ] {
        let line = format!("\"checkout.support.{key}\": \"{told}\",");
        assert_eq!(words.matches(&line).count(), 1, "{key}");
    }
    let (_, unwritten) = HANDOFF
        .split_once("const REFUSED_BEFORE_WRITING = new Set([")
        .unwrap();
    let (unwritten, _) = unwritten.split_once("]);").unwrap();
    let told = list_handoff::BEFORE.iter().chain(&list_handoff::UNWRITTEN);
    for word in told.clone() {
        assert!(unwritten.contains(&format!("\n  \"{word}\",")), "{word}");
    }
    assert_eq!(unwritten.matches("\n  \"").count(), told.count());
    assert!(unwritten.contains("...OFFER_ACCEPTANCE_STALE_CODES,"));
    let (_, statuses) = HANDOFF
        .split_once("function interruptedLineStatus(")
        .unwrap();
    for (source, word) in [
        (SESSION_READ, sessions::STALE),
        (SESSION_READ, sessions::REGROUPED),
        (SESSION_READ, sessions::CHANGED),
        (FULFILLMENT, sessions::UNRESOLVED),
        (FULFILLMENT, sessions::UNAVAILABLE),
        (LIST_ATTEMPTS, list_change::NO_ATTEMPT),
        (LIST_ATTEMPTS, list_change::NOT_ITS_OWN),
        (LIST_ATTEMPTS, list_change::FULL),
        (LIST_RUNTIME, list_change::UNAPPLIED),
        (LIST_RUNTIME, list_change::NO_ITEM),
        (LIST_RUNTIME, list_change::INACTIVE),
        (LIST_RUNTIME, list_change::ANOTHER_PRODUCT),
        (LIST_RUNTIME, list_change::NO_OFFER),
        (LIST_RUNTIME, list_change::OFFER_CHANGED),
        (LIST_QUERIES, list_review::GONE),
        (LIST_QUERIES, list_review::CHANGED),
        (LIST_QUERIES, list_review::OTHER_PRICE),
        (LIST_QUERIES, list_review::ACCEPTED),
        (LIST_QUERIES, list_review::TOO_FEW),
        (LIST_QUERIES, list_review::NOT_NOW),
        (LIST_QUERIES, list_review::OTHER_LISTING),
        (LIST_QUERIES, list_review::NO_LISTING),
        (LIST_QUERIES, list_review::NO_MATCH),
        (LIST_QUERIES, list_review::NO_STANDARD),
        (LIST_RUNTIME, list_confirm::NOT_READY),
        (LIST_RUNTIME, list_confirm::NOTHING),
        (LIST_RUNTIME, list_confirm::NOT_PROVEN),
        (LIST_RUNTIME, list_confirm::NOWHERE),
        (LIST_RUNTIME, list_confirm::UNPAID),
        (LIST_ROUTES, list_confirm::INTERRUPTED),
        (LIST_ROUTES, list_checkout::OPEN),
        (SALE_CLAIMS, list_confirm::UNFINISHED),
        (SALE_CLAIMS, list_claims::CLAIMED),
        (SALE_CLAIMS, list_claims::RELEASED),
        (SALE_CLAIMS, list_claims::INCOMPLETE),
        (HANDOFF, list_handoff::ELSEWHERE),
        (HANDOFF, list_handoff::UNCONFIRMED),
        (HANDOFF, list_handoff::STALE[0]),
        (HANDOFF, list_handoff::STALE[1]),
        (HANDOFF, list_handoff::STALE[2]),
        (HANDOFF, list_handoff::STALE[3]),
        (HANDOFF, list_handoff::STALE[4]),
        (statuses, list_handoff::BEFORE[0]),
        (statuses, list_handoff::BEFORE[1]),
        (statuses, list_handoff::BEFORE[2]),
        (statuses, list_handoff::BEFORE[3]),
        (LIST_DOMAIN, list_lines::NOT_YOURS),
        (LIST_DOMAIN, list_lines::NO_LINE),
        (LIST_DOMAIN, list_lines::UNNAMED),
        (LIST_DOMAIN, list_lines::INCOMPLETE),
        (SESSION_ENTRY, session_start::NOTHING),
        (SESSION_ENTRY, session_start::REPLACED),
        (SESSION_ENTRY, session_start::NO_ITEM),
        (SESSION_ENTRY, session_start::INACTIVE),
        (SESSION_ENTRY, session_start::ANOTHER_PRODUCT),
        (SESSION_ENTRY, session_change::TOO_LARGE),
        (SESSION_ENTRY, session_change::TOO_MUCH),
        (BUY_NOW, session_start::UNCOUNTED),
        (BUY_NOW, session_start::NOT_YET),
        (BUY_NOW, session_start::LOCKED_AWAY),
        (SESSION_DOMAIN, session_start::HALF_A_PRICE),
        (SESSION_DOMAIN, session_start::NO_CURRENCY),
        (SESSION_DOMAIN, session_start::NO_PRICE),
        (SESSION_DOMAIN, session_start::REGROUPED),
        (SESSION_DOMAIN, session_start::TWICE),
        (SESSION_RUNTIME, session_cancel::TOO_FAR),
        (SESSION_RUNTIME, agents::session_tools::NOT_CHOSEN),
        (SESSION_DOMAIN, session_cancel::PAID),
        (SESSION_DOMAIN, session_cancel::ORDERED),
        (SESSION_DOMAIN, session_cancel::OFFERED),
        (SESSION_DOMAIN, session_preview::ORDERED),
        (SESSION_DOMAIN, session_preview::OFFERED),
        (SESSION_DOMAIN, session_preview::MISMATCHED),
        (SESSION_ROUTES, session_preview::NO_REVISION),
        (SESSION_ADDRESS, session_address::UNDELIVERABLE),
        (SESSION_ADDRESS, session_address::NOT_DELIVERED),
        (SESSION_DOMAIN, session_address::ORDERED),
        (SESSION_DOMAIN, session_address::OFFERED),
        (SESSION_ROUTES, routes::OFFERS),
        (COMMON, session_change::NOT_OFFERED),
        (SESSION_DOMAIN, session_change::STANDARD_ALONE),
        (SESSION_DOMAIN, session_change::CANCELLED),
        (SESSION_DOMAIN, session_change::SHIPPED_AS_ORDERED),
        (SESSION_DOMAIN, session_change::SHIPPED_AS_OFFERED),
        (SESSION_DOMAIN, session_change::CHECKED_AS_ORDERED),
        (SESSION_DOMAIN, session_change::CHECKED_AS_OFFERED),
        (SESSION_DOMAIN, session_change::UNCHECKED),
        (SESSION_DOMAIN, session_change::UNQUOTED),
        (SESSION_DOMAIN, session_change::OPTIMIZED_AS_ORDERED),
        (ECONOMICS, confirm::DISCOUNTED),
        (SESSION_ROUTES, confirm::NO_INSTRUMENTS),
        (SWEEPING, confirm::UNSWEPT),
        (CONFIRMING, offer::NO_ADDRESS),
        (CONFIRMING, offer::KNOWN),
        (SESSION_DOMAIN, offer::CANCELLED),
        (SESSION_DOMAIN, offer::UNADDRESSED),
        (SESSION_DOMAIN, offer::NO_OFFER),
        (SESSION_DOMAIN, offer::ORDERED),
        (SESSION_DOMAIN, offer::PAID),
        (SESSION_DOMAIN, offer::UNNAMED),
        (SWEEPING, orders::UNSWEPT),
        (SESSION_READ, orders::CANCELLED),
        (SESSION_DOMAIN, orders::CANCELLED),
        (SESSION_READ, orders::EXPIRED),
        (SESSION_DOMAIN, orders::NO_ADDRESS),
        (SESSION_DOMAIN, orders::OFFERED),
        (SESSION_DOMAIN, orders::UNNAMED),
        (SESSION_DOMAIN, orders::NO_ORDERS),
        (CONFIRMING, payment::UNKNOWN),
        (CONFIRMING, payment::UNQUOTED),
        (SESSION_DOMAIN, payment::CANCELLED),
        (SESSION_DOMAIN, payment::NO_ORDERS),
        (SESSION_DOMAIN, payment::OFFERED),
        (SESSION_DOMAIN, stock::CANCELLED),
        (SESSION_DOMAIN, stock::ORDERED),
        (SESSION_DOMAIN, stock::OFFERED),
        (SUPPORT_ROUTES, support::SIGNED_OUT),
        (SUPPORT_ROUTES, support::FORBIDDEN),
        (SUPPORT_ROUTES, support::UNNAMED),
        (SUPPORT_ROUTES, support::NOT_FOUND),
    ] {
        assert_eq!(source.matches(&format!("\"{word}\"")).count(), 1, "{word}");
    }
}
