//! The TypeScript this crate follows, and what the context says about itself. When one of the
//! pinned parts changes, carry the change over, or see that nothing here depends on it, and then
//! take the hash the failure names.

use crate::{
    CONTEXT, affordances, availability, changes, checkout, fees, fold, keeping, mode, orders,
    payments, resumed, routes, setups, starts,
};
use chase_sets_api_mounts::{Access, Asked, Waits};
use chase_sets_policy_documents::reads::Policy;
use http::Method;
use serde_json::Value;
use std::collections::BTreeSet;

const API: &str = include_str!("../../../../../api.ts");
const AGENTS: &str = include_str!("../../mcp.ts");
const HTTP: &str = include_str!("../../../../../../../infrastructure/platform-runtime/http.ts");
const ROUTES: &str = include_str!("../../route.ts");
const CONTRACTS: &str = include_str!("../../contracts.ts");
const SETTINGS: &str =
    include_str!("../../../../../../../infrastructure/platform-runtime/config-schema.ts");
const RUNTIME: &str = include_str!("../../runtime.ts");
const TRANSACTION: &str = include_str!("../../webhook-transaction.ts");
const INTENTS: &str = include_str!("../../webhook-intent-lookup.ts");
const MISSED: &str = include_str!("../../missed-dispute-reports.ts");
const JOBS: &str = include_str!("../../../../../support/runtime-support/worker-jobs.ts");
const ERRORS: &str = include_str!("../../webhook-errors.ts");
const CONFIRMATION: &str = include_str!("../../setup-confirmation.ts");
const EFFECTS: &str = include_str!("../../webhook-effects.ts");
const RECOVERY: &str = include_str!("../../creation-recovery.ts");
const DECLINES: &str = include_str!("../../card-decline-store.ts");
const INBOX: &str =
    include_str!("../../../../../../../infrastructure/provider-webhook-inbox/index.ts");
const DEFERRED: &str = include_str!("../../../domain/deferred-checkout-payment.ts");
const STRIPE: &str = include_str!("../../../../../../../infrastructure/stripe-payments/index.ts");
const FEES: &str = include_str!("../../marketplace-checkout-fee-policy.ts");
const AFFORDANCES: &str = include_str!("../../checkout-affordances.ts");
const AUTHENTICATION: &str = include_str!("../../../domain/card-authentication-policy.ts");
const DISPUTES: &str = include_str!("../../payment-dispute-read.ts");
const QUERIES: &str = include_str!("../../../read-model/queries.ts");
const DOMAIN: &str = include_str!("../../../domain/domain.ts");
const ORDER_QUERIES: &str =
    include_str!("../../../integrations/order-input/order-input-queries.ts");
const RETRY: &str = include_str!("../../../../refunds/integrations/refund-effect-retry.ts");
const REFUNDS: &str = include_str!("../../../../refunds/api/runtime.ts");
const REFUND_ROUTES: &str = include_str!("../../../../refunds/api/route.ts");
const CONTRACT: &str = include_str!("../../../../../../../contracts/payment-processing/index.ts");
const FUNDING_ROUTES: &str = include_str!("../../../../wallet-funding/api/route.ts");
const FUNDING_VIEW: &str = include_str!("../../../../wallet-funding/api/account-view.ts");
const FUNDING_RUNTIME: &str = include_str!("../../../../wallet-funding/api/runtime.ts");
const FUNDING_REFUNDS: &str = include_str!("../../../../wallet-funding/domain/refund-operation.ts");
const FUNDING: &str = include_str!("../../../../wallet-funding/domain/domain.ts");
const FUNDING_QUERIES: &str = include_str!("../../../../wallet-funding/read-model/queries.ts");
const FUNDING_AUTHORITY: &str =
    include_str!("../../../../../../settlement/features/wallets/api/prepaid-refund-authority.ts");
const WALLET_RUNTIME: &str =
    include_str!("../../../../../../settlement/features/wallets/api/runtime.ts");
const SPEND_WAIT: &str =
    include_str!("../../../../../../settlement/features/wallets/api/prepaid-spend-wait.ts");
const ADJUSTMENT_QUERIES: &str = include_str!(
    "../../../../../../settlement/features/wallets/read-model/wallet-adjustment-queries.ts"
);
const FUNDING_LIMITS: &str = include_str!("../../../../wallet-funding/api/limits-policy.ts");
const FUNDING_HOLDINGS: &str = include_str!("../../../../wallet-funding/api/prepaid-holdings.ts");
const FUNDING_ACCOUNTS: &str =
    include_str!("../../../../../../identity/features/accounts/api/wallet-funding-eligibility.ts");
const PREPAID_SETTING: &str =
    include_str!("../../../../../../settlement/features/wallets/api/prepaid-balance-setting.ts");
const TERMS_ACCEPTANCE: &str =
    include_str!("../../../../../../identity/features/consents/read-model/terms-acceptance.ts");
const CONSENT_POLICIES: &str =
    include_str!("../../../../../../identity/features/consents/domain/terms-of-service-policy.ts");
const PAYMENTS_TERMS: &str = include_str!(
    "../../../../../../../contracts/public-docs/generated/payments-terms-publication.ts"
);
const COMMON: &str = include_str!("../../../../../support/runtime-support/common.ts");
const TERMS: &str = include_str!("../../../../../../commercial-terms/server.ts");
const MONEY: &str = include_str!("../../../../../../../contracts/primitives/money.ts");
const CREDIT: &str =
    include_str!("../../../../../../settlement/features/wallets/api/balance-credit-resolver.ts");
const WALLETS: &str =
    include_str!("../../../../../../settlement/features/wallets/read-model/queries.ts");
const CONSENTS: &str =
    include_str!("../../../../../../identity/features/consents/domain/consent-bundle.ts");
const TERMS_OF_SERVICE: &str = include_str!(
    "../../../../../../../contracts/public-docs/generated/terms-of-service-publication.ts"
);
const CHECKOUT_CLOSED: &str =
    include_str!("../../../../../../checkout/support/request-support/checkout-closed.ts");
const REASONS: &str = include_str!("../../../../../../../contracts/http/money-status.ts");
const WORDS: &str =
    include_str!("../../../../../../../contracts/localization/locales/en/payments.ts");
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
            "const PAYMENT_METHOD_SETUP_PERMISSION",
            "\nfunction paymentUriParts(",
            0x0ef2_41c9_251e_a4e0,
        ),
        (
            AGENTS,
            "function paymentUriParts(",
            "\nimport {",
            0x551a_5db8_c112_1ae5,
        ),
        (
            AGENTS,
            "  const runPaymentMethodSetup = async (",
            "",
            0x4e2a_a946_8757_bba2,
        ),
        (
            HTTP,
            "export function resolveMarketplacePageOrigin(",
            "\n}\n",
            0xe814_1d83_fd5f_0b8a,
        ),
        (
            RUNTIME,
            "function savedCheckoutInstrumentAttemptUnconfirmed(",
            "\nfunction requireSavedCheckoutInstrumentAttemptId(",
            0x6f33_5be1_e546_8369,
        ),
        (
            ROUTES,
            "export function createPaymentProviderModeRoutes(",
            "\n}\n",
            0x7d62_4496_cbf9_7cef,
        ),
        (
            CONTRACTS,
            "export function parseProviderModeObservation(",
            "\n}\n",
            0x3f6a_ee26_81b1_5972,
        ),
        (
            SETTINGS,
            "  const paymentProcessor: PlatformPaymentProcessorConfig =",
            "\n  return {\n",
            0xd645_9e7e_75ef_ccdc,
        ),
        (
            ROUTES,
            "export function createPaymentProviderModeRoutes(",
            "\n}\n",
            0x7d62_4496_cbf9_7cef,
        ),
        (
            CONTRACTS,
            "export function parseProviderModeObservation(",
            "\n}\n",
            0x3f6a_ee26_81b1_5972,
        ),
        (
            SETTINGS,
            "  const paymentProcessor: PlatformPaymentProcessorConfig =",
            "\n  return {\n",
            0xd645_9e7e_75ef_ccdc,
        ),
        (
            ROUTES,
            "function providerWebhookFailureResponse(",
            "\n}\n",
            0xec5e_84bf_3386_b3b1,
        ),
        (
            ROUTES,
            "export function createPaymentProcessorWebhookRoutes(",
            "\n}\n",
            0x8fe6_1330_e06e_974e,
        ),
        (
            RUNTIME,
            "    async processWebhook(params, context) {",
            "\n    },\n",
            0x9ced_e23d_0bb4_fddd,
        ),
        (
            RUNTIME,
            "const attachingWebhookOutcomes",
            "\n};\n",
            0x9e09_7abc_ef46_3fc8,
        ),
        (
            INTENTS,
            "export const webhookKindsNamedByIntent",
            "\n]);\n",
            0xc1c8_49be_6be1_376d,
        ),
        (
            INTENTS,
            "export async function lookUpNamedIntent(",
            "\n}\n",
            0xbbde_4ccc_c7d9_4618,
        ),
        (
            QUERIES,
            "export async function listRecordedProviderEvents(",
            "\n}\n",
            0xb049_612e_3f06_075e,
        ),
        (
            STRIPE,
            "function methodToSave(",
            "\n}\n",
            0xe56f_6676_1bd2_8e26,
        ),
        (
            STRIPE,
            "function setupFinished(",
            "\n}\n",
            0xcda4_34da_c8e5_b8d8,
        ),
        (
            RUNTIME,
            "async function holdOrdersAgain(",
            "\n}\n",
            0x5f15_e369_b9b0_4737,
        ),
        (
            RUNTIME,
            "function savedInstrumentIdForProviderReference(",
            "\n}\n",
            0xcde7_0c6a_6163_ca4b,
        ),
        (
            RUNTIME,
            "async function persistProcessorSavedPaymentMethod(",
            "\n}\n",
            0x1131_bb6e_1809_ecdd,
        ),
        (
            TRANSACTION,
            "function transactionLock(",
            "\n}\n",
            0x2b34_29d6_8f42_d2df,
        ),
        (
            TRANSACTION,
            "export function createPaymentWebhookRunner(",
            "\n}\n",
            0x1318_724f_810d_bf42,
        ),
        (
            ERRORS,
            "export class PaymentWebhookInvariant",
            "",
            0x4afe_906c_d52d_f730,
        ),
        (
            EFFECTS,
            "export async function tryWebhookProviderOperation(",
            "\n}\n",
            0x6ae5_7d3e_695b_dafe,
        ),
        (
            RECOVERY,
            "const SAVE_PAYMENT_CONSENT_TEXT",
            "\n\n",
            0xf39e_1b9e_fd68_9cb8,
        ),
        (
            RECOVERY,
            "function correlatedOutcome(",
            "\n}\n",
            0x3a7f_e519_dd4d_706e,
        ),
        (
            RECOVERY,
            "export async function attachPaymentCreation(",
            "\n}\n",
            0xfaed_4b5f_c868_2060,
        ),
        (
            DECLINES,
            "export const cardDeclineSurface",
            "",
            0xea28_08fb_14a7_527a,
        ),
        (
            INBOX,
            "export async function recordProviderWebhookEvent(",
            "\n}\n",
            0x494b_7366_131b_df02,
        ),
        (
            RUNTIME,
            "function fraudRefundId(",
            "\n}\n",
            0xf35e_1dc0_239b_efbc,
        ),
        (
            EFFECTS,
            "export const fraudRefundOperationKey",
            "\n",
            0xb2e6_847c_ba73_20c0,
        ),
        (
            EFFECTS,
            "export async function submitWebhookProviderOperation(",
            "\n}\n",
            0x072a_c172_789e_ed62,
        ),
        (
            RETRY,
            "export async function recordRefundEffectAtProcessor(",
            "\n}\n",
            0xfd5c_7093_f54e_b8ce,
        ),
        (
            RETRY,
            "export async function parkRefundEffectFailedAtProcessor(",
            "\n}\n",
            0x2e73_27d7_6eab_d167,
        ),
        (
            RETRY,
            "export function refundFailedAtProcessorReason(",
            "\n}\n",
            0x74d0_c55f_a485_c2a6,
        ),
        (
            RETRY,
            "export async function refundFailedAtProcessor(",
            "\n}\n",
            0x42ed_1200_08fb_09a1,
        ),
        (
            REFUNDS,
            "export async function prepareRefund(",
            "\n}\n",
            0x5bc1_4c9b_e853_d737,
        ),
        (
            REFUNDS,
            "export async function requestedRefundProcessorAmount(",
            "\n}\n",
            0xbb8a_241b_891d_937e,
        ),
        (
            REFUNDS,
            "    async resumeParkedRefund(params, context) {",
            "\n    },\n",
            0xc782_783c_7b74_21d9,
        ),
        (
            REFUNDS,
            "function everyProcessorRefundIsRecorded(",
            "\n}\n",
            0x1330_73db_66f0_63a5,
        ),
        (
            REFUNDS,
            "function idempotencyKeyRecordedAt(",
            "\n}\n",
            0x5ddb_d078_77eb_806f,
        ),
        (
            REFUNDS,
            "const REFUND_RESUBMISSION_WINDOW_MS",
            "\n",
            0x73e8_19f5_38f7_099a,
        ),
        (
            REFUNDS,
            "const keyConflictParkReason",
            ";\n",
            0x81d5_c865_78c1_cca6,
        ),
        (
            REFUND_ROUTES,
            "export const RESUME_PARKED_REFUND_PERMISSION",
            "",
            0xe489_8cda_fe15_20f6,
        ),
        (
            RETRY,
            "export async function resumeParkedRefundEffect(",
            "\n}\n",
            0x24e5_2f39_7a16_bc79,
        ),
        (
            QUERIES,
            "const refundEffectOperationColumns",
            "\n}\n",
            0xd0bd_f1da_ee9d_bf13,
        ),
        (
            QUERIES,
            "export async function reopenParkedRefundEffectOperation(",
            "\n}\n",
            0x19bf_3393_17b5_44ba,
        ),
        (
            STRIPE,
            "    async retrievePaymentRefunds(",
            "\n    },\n",
            0x4f7a_78eb_6877_1dbe,
        ),
        (
            CONTRACT,
            "export function processorRefundUpdate(",
            "export type",
            0x9a95_8959_31bd_11af,
        ),
        (
            QUERIES,
            "export async function getPaymentProviderOperationStatus(",
            "\n}\n",
            0x3ee8_84c6_2056_8e84,
        ),
        (
            QUERIES,
            "export async function getRefundEffectOperation(",
            "\n}\n",
            0xb3c6_0913_0069_3a34,
        ),
        (
            QUERIES,
            "export async function parkSubmittedRefundEffectOperation(",
            "\n}\n",
            0xb3fb_a002_4f56_abad,
        ),
        (
            QUERIES,
            "export async function completeRefundEffectOperation(",
            "\n}\n",
            0xd142_064c_3a97_0b06,
        ),
        (
            QUERIES,
            "export async function recordPaymentReconciliationRun(",
            "\n}\n",
            0xd0a3_824b_4e02_c686,
        ),
        (
            DOMAIN,
            "    case \"RecordPaymentEarlyFraudWarning\": {",
            "\n    case ",
            0x5d79_606d_6879_2f82,
        ),
        (
            QUERIES,
            "export async function findPaymentIdByProcessorReference(",
            "\n}\n",
            0xdc87_5512_87f7_3c01,
        ),
        (
            QUERIES,
            "export async function listPaymentIdsForOrderDeadline(",
            "\n}\n",
            0x8e40_bb29_a206_1965,
        ),
        (
            QUERIES,
            "export async function markPaymentCreationReservationInactive(",
            "\n}\n",
            0x189c_be89_e903_2b5f,
        ),
        (
            QUERIES,
            "export async function restorePaymentCreationReservation(",
            "\n}\n",
            0x70f9_d5b7_d1d9_a3b8,
        ),
        (
            QUERIES,
            "export async function getProviderCustomer(",
            "\n}\n",
            0xcd41_d791_ce5c_3b2e,
        ),
        (
            QUERIES,
            "export async function getSavedCheckoutInstrumentByProviderReference(",
            "\n}\n",
            0x97f5_5fe1_40dd_0517,
        ),
        (
            QUERIES,
            "export async function getRevokedAgentGrant(",
            "\n}\n",
            0x30a6_ab37_7dc9_2176,
        ),
        (
            QUERIES,
            "export async function upsertSavedCheckoutInstrument(",
            "\n}\n",
            0x3e3d_cdd4_0cfc_2d2e,
        ),
        (
            QUERIES,
            "export async function markSavedCheckoutInstrumentRemoved(",
            "\n}\n",
            0x2378_cef0_100d_389c,
        ),
        (
            QUERIES,
            "export async function getSavedCheckoutSetupSessionByProcessorReference(",
            "\n}\n",
            0x37f0_1bf6_bae6_733b,
        ),
        (
            QUERIES,
            "export async function completeSavedCheckoutSetupSession(",
            "\n}\n",
            0xacb0_3055_8f73_8cd0,
        ),
        (
            QUERIES,
            "export async function recordPaymentProviderIdempotencyKey(",
            "\n}\n",
            0xa0a6_3337_5dba_27c8,
        ),
        (
            QUERIES,
            "export async function enqueueWebhookProviderOperation(",
            "\n}\n",
            0x1700_6530_c181_d3fa,
        ),
        (
            QUERIES,
            "export async function listPaymentProviderOperationsNeedingReconciliation(",
            "\n}\n",
            0x050e_6330_d1f1_60d0,
        ),
        (
            DOMAIN,
            "    case \"RecordPaymentDispute\": {",
            "\n    case \"",
            0xc628_8dd0_8332_d34d,
        ),
        (
            DOMAIN,
            "    case \"RecordPaymentFraudReviewOpened\": {",
            "\n    case \"",
            0xf2f9_ec5a_8c1d_414f,
        ),
        (
            DOMAIN,
            "    case \"RecordPaymentFraudReviewClosed\": {",
            "\n    case \"",
            0x7d46_5223_3f43_529c,
        ),
        (
            DOMAIN,
            "    case \"RecordPaymentLiabilityShiftOutcome\": {",
            "\n    default:",
            0xad0a_2669_9b6d_60ab,
        ),
        (
            DOMAIN,
            "    case \"RecordPaymentAuthorization\":",
            "\n    case \"",
            0x0abb_c8db_5e3f_5cf1,
        ),
        (
            DOMAIN,
            "    case \"RecordPaymentCapture\": {",
            "\n    case \"",
            0x6131_dbd8_6a24_ae17,
        ),
        (
            DOMAIN,
            "    case \"RecordPaymentFailure\":",
            "\n    case \"",
            0xa483_1965_fa0b_7800,
        ),
        (
            DOMAIN,
            "    case \"CancelPayment\":",
            "\n    case \"",
            0x6828_350c_28cb_d5c6,
        ),
        (MISSED, "const RUN_KIND", "", 0x599c_03a7_6a25_d411),
        (
            QUERIES,
            "export async function hasReconciliationRunSince(",
            "\n}\n",
            0xc812_b4cc_33b0_f700,
        ),
        (
            QUERIES,
            "export async function listProviderEventsLeftOut(",
            "\n}\n",
            0x195d_833a_3356_01a9,
        ),
        (
            QUERIES,
            "export async function recordPaymentReconciliationRun(",
            "\n}\n",
            0xd0a3_824b_4e02_c686,
        ),
        (
            JOBS,
            "        \"payments.reconciliation\",\n        input",
            "\n        },\n",
            0x682a_4e97_dbf7_3051,
        ),
        (
            STRIPE,
            "    async listDisputeReports(input) {",
            "\n    },\n",
            0x9a4b_251b_da48_6e5c,
        ),
        (
            FUNDING_RUNTIME,
            "function disputeCommand(",
            "\n}\n",
            0x3a1b_942f_e8a1_585a,
        ),
        (
            FUNDING_RUNTIME,
            "    async processWebhook(",
            "\n    },\n",
            0xc908_6519_4f2a_54e2,
        ),
        (
            FUNDING,
            "  if (command.type === \"RecordCreated\") {",
            "\n  if (command.type",
            0x4e85_a150_4d30_186a,
        ),
        (
            FUNDING,
            "  if (command.type === \"RecordDispute\") {",
            "\n  if (command.type",
            0xd407_05c1_9fa0_fb8e,
        ),
        (FUNDING, "function fact(", "\n}\n", 0xd5f7_9e60_b9c6_e48c),
        (
            FUNDING_QUERIES,
            "export async function fundingIdForProcessorReference(",
            "\n}\n",
            0x2b1c_9a84_b0bb_d3f5,
        ),
        (
            ROUTES,
            "function paymentAccessDecision(",
            "\n}\n",
            0x81b5_5331_0b38_1c5b,
        ),
        (
            DEFERRED,
            "export function isDeferredCheckoutPayment(",
            "",
            0xe566_607e_47ed_df16,
        ),
        (
            STRIPE,
            "    async retrievePaymentResult(",
            "\n    },\n",
            0x9bf2_5dd0_fc17_84c3,
        ),
        (
            STRIPE,
            "function bankDepositAction(",
            "\n}\n",
            0x7c29_ddf1_1053_6371,
        ),
        (
            STRIPE,
            "  async function retrieveChargeFactsForIntent(",
            "\n  }\n",
            0x613d_d4a2_38a5_64c1,
        ),
        (
            STRIPE,
            "function mapPaymentIntentReconciliationResult(",
            "\n}\n",
            0xc6f1_6509_c38c_007e,
        ),
        (
            ROUTES,
            "function statedRefusal(",
            "\n}\n",
            0x97c3_5da6_aff3_f57f,
        ),
        (
            ROUTES,
            "function accountOrderInputSnapshot(",
            "\n}\n",
            0x5e38_e0fd_d48d_eacb,
        ),
        (
            ROUTES,
            "function savedCheckoutInstrumentSnapshot(",
            "\n}\n",
            0x30b4_507a_5980_0a68,
        ),
        (
            ROUTES,
            ".get(\"/order-inputs\"",
            "\n    .get(",
            0x44b1_00a1_ebea_62a7,
        ),
        (
            ROUTES,
            ".get(\"/checkout/saved-instruments\"",
            "\n    .post(",
            0x7bd8_b41b_65c5_f9ea,
        ),
        (
            ROUTES,
            ".get(\"/marketplace-checkout-fee-policy\"",
            "\n    .post(",
            0x9bda_8e25_84e1_68bc,
        ),
        (
            ROUTES,
            ".get(\"/checkout/payment-start/:sessionId\"",
            "\n}\n",
            0xde0f_019f_6815_816b,
        ),
        (
            RUNTIME,
            "async function resolveMarketplaceCheckoutFeePolicy(",
            "\n}\n",
            0x7e56_da28_b190_0fd0,
        ),
        (
            RUNTIME,
            "const sellerPaymentFields",
            "\n/** A payment as its start",
            0x9e64_e9f2_c6a9_adfa,
        ),
        (
            RUNTIME,
            "function exposePayment(",
            "\n  /**\n",
            0x1443_4bf5_599a_19f5,
        ),
        (
            RUNTIME,
            "async listAccountOrderInputs(params) {",
            "\n    async ",
            0x5f1e_f7fd_5642_0427,
        ),
        (
            RUNTIME,
            "async getMarketplaceCheckoutFeePolicy() {",
            "\n    ensure",
            0x4aab_5f20_6240_2d88,
        ),
        (
            RUNTIME,
            "async getCheckoutPaymentStart(sessionId, accountId) {",
            "\n    },\n    async getAccountPayment",
            0x1461_3f00_2044_1fe1,
        ),
        (
            RUNTIME,
            "async getAccountPayment(paymentId, accountId, readProcessorStatus) {",
            "\n    },\n",
            0x76d3_3a59_d237_822e,
        ),
        (
            RUNTIME,
            "async getPaymentMoneyTimeline(params) {",
            "\n    },\n",
            0xef69_b482_f743_b444,
        ),
        (
            TRANSACTION,
            "export const paymentLockKey",
            "\n/**",
            0xea64_fb52_9e33_68e8,
        ),
        (
            TRANSACTION,
            "export function withPaymentLock<T>(",
            "\n}\n",
            0x1f03_1e5b_d358_8e53,
        ),
        (
            FEES,
            "export const marketplaceCheckoutFeePaymentMethodCategories",
            ";",
            0x238b_3475_2683_135f,
        ),
        (
            FEES,
            "function resolveMarketplaceCheckoutFeeMethodTerms(",
            "\n}\n",
            0x2b7c_39e7_9e22_8638,
        ),
        (
            FEES,
            "export function marketplaceCheckoutFeePolicy(",
            "\n}\n",
            0x1463_9690_66ea_70c7,
        ),
        (
            TERMS,
            "export function createCheckoutProcessingFeePolicyResolver(",
            "\n}\n",
            0x8ab8_cf15_0906_a86b,
        ),
        (
            QUERIES,
            "function mapOrderMoneyAmounts(",
            "\n}\n",
            0x2e79_9e31_faf6_1d54,
        ),
        (
            QUERIES,
            "function mapPaymentRow(",
            "\n}\n",
            0x5d2e_59f5_66e4_86c1,
        ),
        (
            QUERIES,
            "const paymentSelect",
            "\nexport async function getPaymentAccountRiskSource(",
            0x25cf_c07e_92aa_acd2,
        ),
        (
            QUERIES,
            "export async function getAccountPayment(",
            "\n}\n",
            0xbf42_c586_3c79_6d93,
        ),
        (
            QUERIES,
            "export async function getPaymentBySource(",
            "\n}\n",
            0xbecb_4a8c_3b5c_488a,
        ),
        (
            QUERIES,
            "export async function getActivePaymentCreationReservationBySource(",
            "\n}\n",
            0x13f3_39e2_4300_7bc5,
        ),
        (
            QUERIES,
            "export async function listSavedCheckoutInstruments(",
            "\n}\n",
            0xf30d_a4d1_8559_d7a5,
        ),
        (
            QUERIES,
            "export async function listPaymentProviderEvents(",
            "\n}\n",
            0x5d6c_db7b_2554_a9a4,
        ),
        (
            QUERIES,
            "export async function listPaymentProviderIdempotencyKeys(",
            "\n}\n",
            0xada1_8b06_190e_ea61,
        ),
        (
            DOMAIN,
            "function normalizeOrderMoneyAmounts(",
            "\n}\n",
            0x7eef_0487_7ed2_ee8c,
        ),
        (
            DOMAIN,
            "function mergeRefundedOrderAmounts(",
            "\n}\n",
            0xe67c_560a_5670_08fb,
        ),
        (
            DOMAIN,
            "function disputeLifecycleStateFromProviderStatus(",
            "\n}\n",
            0xbe53_2866_8708_4a23,
        ),
        (
            DOMAIN,
            "const disputeIsDecided",
            "\n/** The code of a refund that has to wait",
            0x181e_d43f_7292_a2ea,
        ),
        (
            DISPUTES,
            "export function paymentDisputeAnswer(",
            "\n}\n",
            0x2538_33d1_73cf_d0c2,
        ),
        (
            DOMAIN,
            "export const evolvePayment",
            "\n};\n",
            0x1944_e768_06c8_22d1,
        ),
        (
            ORDER_QUERIES,
            "export async function listPaymentOrderInputs(",
            "\n}\n",
            0x21a4_9d25_ef15_f7ea,
        ),
        (
            COMMON,
            "export function normalizeRequiredText(",
            "\n}\n",
            0xc8e1_5324_fcd5_003d,
        ),
        (
            COMMON,
            "export function normalizeOrderIds(",
            "\n}\n",
            0x3cd6_488c_6b02_0fb6,
        ),
        (
            FUNDING_ROUTES,
            "const requireAccess",
            "\n  app.post(\"/wallet-fundings\"",
            0x2b11_5b1e_0cca_c716,
        ),
        (
            FUNDING_VIEW,
            "export function accountRefundView(",
            "/** The funding as returned",
            0xe794_3aa5_6f40_c89e,
        ),
        (
            FUNDING_RUNTIME,
            "export function walletFundingPaymentStarted(",
            "\n}\n",
            0x33c7_0542_98b5_09bb,
        ),
        (
            FUNDING_REFUNDS,
            "export function refundAttentionRefundId(",
            "\n}\n",
            0x92b6_bd37_9294_2e99,
        ),
        (
            FUNDING_QUERIES,
            "export async function listWalletFundings(",
            "\n}\n",
            0xa2b8_9dd0_276c_a7ea,
        ),
        (
            ROUTES,
            ".get(\"/checkout/status\"",
            "\n    .get(",
            0x8ee9_ec66_35c4_5f97,
        ),
        (
            ROUTES,
            ".get(\"/checkout/preview-status\"",
            "\n    .get(",
            0x0bd2_bc02_f03a_59e6,
        ),
        (
            ROUTES,
            ".get(\"/checkout/recovery\"",
            "\n    .get(",
            0x0af1_fdfc_1770_b8f4,
        ),
        (
            RUNTIME,
            "function checkoutRecoveryReference(",
            "\n}\n",
            0x8913_fad3_0896_ba08,
        ),
        (
            RUNTIME,
            "function sumOrderAmounts(",
            "\n}\n",
            0xa11f_62c5_19f7_1f26,
        ),
        (
            RUNTIME,
            "async function buildCheckoutStatusFromAmount(",
            "\n}\n",
            0x08f5_5885_f671_0857,
        ),
        (
            RUNTIME,
            "async function loadAccountOrders(",
            "\n}\n",
            0x8a78_78da_0c41_06d8,
        ),
        (
            RUNTIME,
            "async function findCheckoutRecovery(",
            "\n  }\n",
            0xf15a_553f_21f4_09db,
        ),
        (
            RUNTIME,
            "async getCheckoutStatus(params) {",
            "\n    },\n",
            0x08e2_071c_f0a2_f569,
        ),
        (
            RUNTIME,
            "async previewCheckoutStatus(params) {",
            "\n    },\n",
            0x49a1_7d20_a4c8_a884,
        ),
        (
            RUNTIME,
            "async getCheckoutRecoveryOptions(params) {",
            "\n    },\n",
            0x59cf_409b_7678_4592,
        ),
        (
            FEES,
            "export function normalizeMarketplaceCheckoutFeePaymentMethodCategory(",
            "\n}\n",
            0xc62c_a179_84cc_e1b9,
        ),
        (
            FEES,
            "export function quoteMarketplaceCheckoutFee(",
            "\n}\n",
            0xacd7_f51b_a811_2a2c,
        ),
        (
            COMMON,
            "export function normalizeMoneyAmount(",
            "\n}\n",
            0x0055_b007_5830_dff0,
        ),
        (
            COMMON,
            "export function normalizeCurrencyCode(",
            "\n}\n",
            0x8feb_b750_919c_6b6a,
        ),
        (
            MONEY,
            "function parseMoneyCents(",
            "\n}\n",
            0xddbe_4904_70d7_d78f,
        ),
        (
            MONEY,
            "export function sumMoneyAmounts(",
            "\n}\n",
            0x387d_1755_1adf_67a5,
        ),
        (
            MONEY,
            "export function grossUpMoneyAmountByBasisPoints(",
            "\n}\n",
            0xe625_c13d_8166_5861,
        ),
        (
            CREDIT,
            "async resolveBalanceCredit(input) {",
            "\n    },\n",
            0x2ff9_68d5_5988_ad74,
        ),
        (
            WALLETS,
            "export async function getAccountActiveSpendHoldAmount(",
            "\n}\n",
            0xbc8f_aaad_c2c5_c090,
        ),
        (
            ROUTES,
            "async function readSavedCheckoutInstrumentCommand(",
            "\n}\n",
            0x834e_4731_93ae_7dde,
        ),
        (
            ROUTES,
            "function savedCheckoutInstrumentCommandFailure(",
            "\n}\n",
            0x14cd_417b_50dc_c940,
        ),
        (
            ROUTES,
            "\"/payment-methods/:instrumentId/default\",\n      jsonInput",
            "\n    .post(",
            0x6613_4344_c71c_4de7,
        ),
        (
            RUNTIME,
            "function instrumentRiskClusterKey(",
            "\n}\n",
            0xcb23_f7de_dca6_58d3,
        ),
        (
            RUNTIME,
            "export const SAVED_CHECKOUT_INSTRUMENT_ATTEMPT_STARTED",
            "\nexport type SavedCheckoutInstrumentAttemptKind",
            0xfbee_c0ca_0f6c_3441,
        ),
        (
            RUNTIME,
            "function requireSavedCheckoutInstrumentAttemptId(",
            "\n}\n",
            0xb2bb_c5ba_56bc_b4db,
        ),
        (
            RUNTIME,
            "export function savedCheckoutInstrumentAttemptFingerprint(",
            "\n}\n",
            0xaf83_4b5b_cdc5_6f55,
        ),
        (
            RUNTIME,
            "async function closeSavedCheckoutInstrumentAttemptFailure<T>(",
            "\n}\n",
            0x6d5b_a02b_a151_4064,
        ),
        (
            RUNTIME,
            "function savedCheckoutInstrumentAttempt(",
            "\n}\n",
            0xc370_feb9_0326_6a37,
        ),
        (
            RUNTIME,
            "function mapCheckoutAffordanceInstrument(",
            "\n  }\n",
            0x861a_334d_f275_6ff1,
        ),
        (
            RUNTIME,
            "const readCheckoutAffordancePayloads = ",
            "\n  /** The account's saved methods as readers",
            0xca70_25e6_3eb4_5658,
        ),
        (
            RUNTIME,
            "async function publishCheckoutAffordances(",
            "\n  }\n",
            0x169c_c2f0_775b_7863,
        ),
        (
            RUNTIME,
            "async function admitSavedCheckoutInstrumentAttempt(",
            "\n  }\n",
            0xd783_abc7_11a1_2c79,
        ),
        (
            RUNTIME,
            "    setSavedCheckoutInstrumentDefault: (params, context) =>",
            "\n    removeSavedCheckoutInstrument:",
            0xb612_889a_42b4_d6ff,
        ),
        (
            TRANSACTION,
            "function transactionLock(",
            "\n}\n",
            0x2b34_29d6_8f42_d2df,
        ),
        (
            TRANSACTION,
            "export function createPaymentTransactionRunner(",
            "\n}\n",
            0x1591_22f7_eca5_eda5,
        ),
        (
            AFFORDANCES,
            "const KEPT_METHODS_MAX_BYTES",
            "",
            0xfaca_934e_c43a_1e15,
        ),
        (
            QUERIES,
            "export async function getSavedCheckoutInstrument(",
            "\n}\n",
            0xbad9_1567_7504_7392,
        ),
        (
            QUERIES,
            "export async function setSavedCheckoutInstrumentDefault(",
            "\n}\n",
            0x1508_e17d_c9fd_d6e6,
        ),
        (
            QUERIES,
            "export async function recordSavedCheckoutInstrumentAudit(",
            "\n}\n",
            0x6ae3_7f8a_9d35_7077,
        ),
        (
            FUNDING_RUNTIME,
            "async function ownFunding(",
            "\n  }\n",
            0xd821_53e4_859b_a81f,
        ),
        (
            ROUTES,
            "function savedCheckoutSetupSessionSnapshot(",
            "\n}\n",
            0x68a1_70cd_93d6_28db,
        ),
        (
            ROUTES,
            "\"/payment-methods/setup-sessions\",\n      jsonInput",
            "\n    )\n",
            0xce75_46d6_dc5d_2fd6,
        ),
        (
            ROUTES,
            ".post(\"/payment-methods/setup-sessions/:processorSetupReference/reconcile\"",
            "\n    })\n",
            0x70bf_5b38_096b_8213,
        ),
        (
            ROUTES,
            "\"/payment-methods/:instrumentId/remove\",\n      jsonInput",
            "\n    )\n",
            0x524d_ff90_9158_7260,
        ),
        (
            ROUTES,
            ".post(\"/payment-methods/reconcile\"",
            "\n    })\n",
            0x45b3_156e_220e_6792,
        ),
        (
            RUNTIME,
            "export function normalizeSavedCheckoutSetupReturnUrl(",
            "\n}\n",
            0xc105_fcc1_f941_287f,
        ),
        (
            RUNTIME,
            "function processorAttemptFailure(",
            "\n}\n",
            0x02fc_6088_2779_8c9d,
        ),
        (
            RUNTIME,
            "async function ensureProviderCustomer(",
            "\n}\n",
            0x4dea_dd6a_f1e1_b45a,
        ),
        (
            RUNTIME,
            "    createSavedCheckoutSetupSession: (params, context) =>",
            "\n      }),\n",
            0x8978_2175_aab1_8c12,
        ),
        (
            RUNTIME,
            "    async reconcileSavedCheckoutSetupSession(params, context) {",
            "\n    },\n",
            0xf457_7e7e_da53_2d00,
        ),
        (
            RUNTIME,
            "    removeSavedCheckoutInstrument: (params, context) =>",
            "\n      }),\n",
            0x5f53_4154_00a9_9d3e,
        ),
        (
            RUNTIME,
            "    async reconcileSavedCheckoutInstruments(params, context) {",
            "\n    },\n",
            0x2bbe_2e7c_721c_067f,
        ),
        (
            RUNTIME,
            "async function lookUpSavedPaymentMethods(",
            "\n}\n",
            0x9ea7_bc47_4333_7b24,
        ),
        (
            QUERIES,
            "export async function upsertProviderCustomer(",
            "\n}\n",
            0x7576_0e52_dea5_df0e,
        ),
        (
            QUERIES,
            "export async function recordSavedCheckoutSetupSession(",
            "\n}\n",
            0xf8e1_e114_3eb7_4c3c,
        ),
        (
            QUERIES,
            "export async function getSavedCheckoutSetupSessionBySetupReference(",
            "\n}\n",
            0x32c2_7b84_49e1_f64f,
        ),
        (
            STRIPE,
            "    async createCustomer(",
            "\n    },\n",
            0xcdb2_50ce_0217_0115,
        ),
        (
            STRIPE,
            "    async createSetupSession(",
            "\n    },\n",
            0xba25_b02e_8b6a_96d8,
        ),
        (
            STRIPE,
            "const savedMethods = {",
            "\n};\n",
            0x8435_578c_e054_818d,
        ),
        (
            STRIPE,
            "    async retrieveSetupSessionResult(",
            "\n    },\n",
            0x73a6_bb00_62a3_6f28,
        ),
        (
            STRIPE,
            "    async detachSavedPaymentMethod(",
            "\n    },\n",
            0xdb68_b4f4_c9d1_1936,
        ),
        (
            STRIPE,
            "  async function retrievePaymentMethod(",
            "\n  }\n",
            0xc103_d4ed_29ae_ca83,
        ),
        (
            FUNDING_ROUTES,
            "app.get(\"/wallet-fundings/availability\"",
            "\n  );\n",
            0x4d36_709d_a510_5dbe,
        ),
        (
            FUNDING_RUNTIME,
            "  const currentLimits = async () =>",
            "\n  async function eligible(",
            0x7d80_53d6_d4cc_abcf,
        ),
        (
            FUNDING_RUNTIME,
            "    async availability(accountId: AccountId)",
            "\n    },\n",
            0x1ef7_169f_8ca6_5e8d,
        ),
        (
            FUNDING_QUERIES,
            "export async function walletFundingRemainingAmount(",
            "\n}\n",
            0xc94a_6d30_b3ed_7b78,
        ),
        (
            FUNDING_QUERIES,
            "const RESERVATION_TIMEOUT ",
            "export async function walletFundingRemainingAmount(",
            0x88da_e458_0a2e_108f,
        ),
        (
            FUNDING_QUERIES,
            "export async function walletFundingBalanceRoom(",
            "export async function walletFundingStartTimes(",
            0xb9f2_f49e_b599_6e08,
        ),
        (
            FUNDING_QUERIES,
            "export async function reserveWalletFundingCreation(",
            "const RETURNED_MONEY_CHECK_DAYS ",
            0x8175_568b_2a4d_16e9,
        ),
        (
            SPEND_WAIT,
            "export function createPrepaidHoldingsReader(",
            "\n}\n",
            0x0e36_fa8f_e81e_898c,
        ),
        (
            FUNDING_LIMITS,
            "export const defaultWalletFundingLimits:",
            "",
            0x882d_a7c4_7070_f3fb,
        ),
        (
            FUNDING_ACCOUNTS,
            "export function createIdentityWalletFundingEligibilityResolver(",
            "\n}\n",
            0x3b16_8fb6_8703_ddd1,
        ),
        (
            PREPAID_SETTING,
            "export function isPrepaidBalanceEnabled(",
            "\n}\n",
            0xfbce_6b5d_51e6_3602,
        ),
        (
            FUNDING_ROUTES,
            "function strictId<",
            "export function createWalletFundingRoutes(",
            0xe8c9_13c1_c97a_601a,
        ),
        (
            FUNDING_ROUTES,
            "  app.post(\"/wallet-fundings\",",
            "\n}\n",
            0x45cb_49d9_7f86_bd1e,
        ),
        (
            FUNDING_RUNTIME,
            "function walletFundingAggregate(",
            "\n}\n",
            0x7aa0_c7f4_f54b_1c12,
        ),
        (
            FUNDING_RUNTIME,
            "function requireSameFunding(",
            "\n}\n",
            0xc11a_ccf5_f4f1_ac36,
        ),
        (
            FUNDING_RUNTIME,
            "  async function requireFundingOpen(",
            "\n  }\n",
            0x12ab_4de5_437e_cbaf,
        ),
        (
            FUNDING_RUNTIME,
            "  async function eligible(",
            "\n  }\n",
            0xc782_a52a_289f_3051,
        ),
        (
            FUNDING_RUNTIME,
            "  async function currentPayment(",
            "\n  }\n",
            0x7343_5c86_de17_96b2,
        ),
        (
            FUNDING_RUNTIME,
            "  async function startedPayment(",
            "\n  }\n",
            0xc4fb_5d44_167e_6275,
        ),
        (
            FUNDING_RUNTIME,
            "  async function settle(",
            "\n  }\n",
            0x62c7_18df_2787_fdfc,
        ),
        (
            FUNDING_RUNTIME,
            "  async function askOutsideSettlement(",
            "\n  }\n",
            0x9c3e_9bb6_8389_fb3d,
        ),
        (
            FUNDING_RUNTIME,
            "  async function proveRefundNotMade(",
            "\n  }\n",
            0x5549_cb41_58e7_8db1,
        ),
        (
            FUNDING_RUNTIME,
            "    async acknowledgeRefundAttention(",
            "\n    },\n",
            0x0805_c6b8_f19d_77ba,
        ),
        (
            FUNDING_RUNTIME,
            "    async recheckRejectedRefund(",
            "\n    },\n",
            0xbf11_5107_f2bb_0355,
        ),
        (
            FUNDING_RUNTIME,
            "    async settleOutsideRefunds(",
            "\n    },\n",
            0x77e4_b2a0_d274_1e9e,
        ),
        (
            WALLET_RUNTIME,
            "  async function reviewDebitAdjustments(",
            "\n  }\n",
            0xe13f_2c87_aa62_a87b,
        ),
        (
            WALLET_RUNTIME,
            "    async settleOutsidePrepaidRefunds(",
            "\n    },\n",
            0xa5a0_8c02_80a9_1b48,
        ),
        (
            ADJUSTMENT_QUERIES,
            "export async function listWalletAdjustmentsByLedgerEntry(",
            "\n}\n",
            0x3b73_667a_e825_c4bf,
        ),
        (
            FUNDING_RUNTIME,
            "  async function finishObservedRefund(",
            "\n  }\n",
            0x8fea_2d09_e3fa_f620,
        ),
        (
            FUNDING_RUNTIME,
            "  async function executeRefund(",
            "\n  }\n",
            0x2d18_7990_9b39_156b,
        ),
        (
            FUNDING_RUNTIME,
            "    async check(",
            "\n    },\n",
            0x1238_d6b4_a6e7_cb9c,
        ),
        (
            FUNDING_RUNTIME,
            "    async create(",
            "\n    },\n",
            0x0c6f_a5c3_8827_f221,
        ),
        (
            FUNDING_RUNTIME,
            "const CLAIM_SEND_LIMIT_MS ",
            "\n",
            0xee13_d77c_ac25_a43b,
        ),
        (
            FUNDING_HOLDINGS,
            "const BALANCE_DEADLINE_MS ",
            "\n}\n",
            0xa7d4_e289_a6fc_6565,
        ),
        (
            FUNDING_RUNTIME,
            "    async refund(",
            "\n    },\n",
            0x013f_c861_86cc_25c1,
        ),
        (
            FUNDING,
            "  if (command.type === \"Quote\") {",
            "\n  if (command.type === \"FailUnsubmitted\"",
            0x04a8_c210_2a7c_de9f,
        ),
        (
            FUNDING,
            "  if (command.type === \"RequestRefund\") {",
            "\n  if (command.type",
            0x5f1e_17db_a33c_bca3,
        ),
        (
            FUNDING_AUTHORITY,
            "export function createPrepaidRefundAuthority(",
            "\n}\n",
            0xe3a8_dfdb_fae5_4f65,
        ),
        (
            STRIPE,
            "      if (input.purpose === \"wallet-funding\") {\n        const body",
            "\n      }\n",
            0xca5b_c8ed_3078_1882,
        ),
        (
            STRIPE,
            "    async retrieveWalletFundingConfirmation(",
            "\n    },\n",
            0xe84d_fa43_ed87_05d0,
        ),
        (
            TERMS_ACCEPTANCE,
            "export async function resolvePaymentsTermsAcceptanceStatus(",
            "\n}\n",
            0xbb5e_f4bf_112e_7639,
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
fn what_starts_a_payment_is_the_typescript_this_follows() {
    let pins = [
        (
            CHECKOUT_CLOSED,
            "const accountPrefix",
            "",
            0x0f92_242e_ace5_3531,
        ),
        (
            ROUTES,
            "export function preflightPaymentStart(",
            "\n}\n",
            0xc022_48b0_962e_8ceb,
        ),
        (
            ROUTES,
            "const paymentCreationAccountRateLimiter",
            "\n});\n\nfunction",
            0x2849_134f_3e6f_f53d,
        ),
        (
            ROUTES,
            "function enforcePaymentCreationLimit(",
            "\n}\n",
            0x31d4_43fa_4ec6_1bf3,
        ),
        (
            ROUTES,
            "function paymentStartAccess(",
            "\n}\n",
            0x6b77_0594_16d6_e651,
        ),
        (
            ROUTES,
            "function staleFeeQuoteResponse(",
            "\n}\n",
            0xa42f_d2d7_48e0_8f3b,
        ),
        (
            ROUTES,
            "function startRefusal(",
            "\n}\n",
            0x53e5_46aa_52f9_eb00,
        ),
        (
            ROUTES,
            "function paymentRateLimitResponse(",
            "\n}\n",
            0x6e3c_f6a2_3114_ee52,
        ),
        (
            ROUTES,
            "function readAgenticPayment(",
            "\n}\n",
            0x7a3d_7879_de86_a7aa,
        ),
        (
            ROUTES,
            "function canStorePaymentMethod(",
            "\n}\n",
            0x6df1_b9a4_3b66_8389,
        ),
        (
            ROUTES,
            "function errorCode(",
            "\n}\n",
            0x1ca1_1dce_5fa5_22b0,
        ),
        (
            ROUTES,
            "\n      \"/payments\",\n",
            "\n    )\n",
            0x3c4f_8f1d_dda3_9ef6,
        ),
        (
            ROUTES,
            "\n      \"/checkout/recover\",\n",
            "\n    )\n",
            0xd89e_1320_91c2_9621,
        ),
        (
            RUNTIME,
            "async function enforceCardDeclineVelocity(",
            "\n}\n",
            0x0091_8785_e66c_2bfe,
        ),
        (
            RUNTIME,
            "function paymentPublicOrigin(",
            "\n}\n",
            0x1488_bee4_9ab4_3a5a,
        ),
        (
            RUNTIME,
            "function paymentCreationInProgress(",
            "\n}\n",
            0xdfab_1c3a_3581_e72e,
        ),
        (
            RUNTIME,
            "function paymentCreationRejected(",
            "\n}\n",
            0x7232_0e6d_21ed_817e,
        ),
        (
            RUNTIME,
            "function sumAuthenticityFeeAmounts(",
            "\n}\n",
            0xa731_e980_947e_9f33,
        ),
        (
            RUNTIME,
            "function sumFeeAmounts(",
            "\n}\n",
            0xd364_0ecc_2286_3e40,
        ),
        (
            RUNTIME,
            "function buildSellerPayoutComponents(",
            "\n}\n",
            0x4e2e_7140_bcb6_dc90,
        ),
        (
            RUNTIME,
            "function buildOrderRefundCaps(",
            "\n}\n",
            0xd508_7024_7293_5846,
        ),
        (
            RUNTIME,
            "function buildMarketplaceRiskMetadata(",
            "\n}\n",
            0xd3b5_166f_e623_7067,
        ),
        (
            RUNTIME,
            "function buildCardAuthenticationAssessment(",
            "\n}\n",
            0x36cc_2407_015d_9161,
        ),
        (
            RUNTIME,
            "async function resolveSavedCheckoutInstrument(",
            "\n}\n",
            0x4994_8b43_7b1a_6691,
        ),
        (
            RUNTIME,
            "async function loadOrdersForNewPayment(",
            "\n}\n",
            0x43a3_6cc2_bec7_a6c9,
        ),
        (
            RUNTIME,
            "    async createAccountPayment(params, context) {",
            "\n    },\n",
            0x1db7_5904_2504_80cc,
        ),
        (
            RUNTIME,
            "    async recoverCheckoutPayment(params, context) {",
            "\n    },\n",
            0xc0d1_ed5b_5ca4_d6cc,
        ),
        (
            RECOVERY,
            "export function createPaymentCreationRecovery(",
            "",
            0x26ec_af7e_1dfd_d428,
        ),
        (
            RECOVERY,
            "export function creationReturnUrl(",
            "\n}\n",
            0x1088_0ee8_db6f_d957,
        ),
        (
            RECOVERY,
            "export const paymentCreationDescription",
            "\n\n",
            0x59d7_ae30_7670_3d3d,
        ),
        (
            DECLINES,
            "    async check(",
            "\n    },\n",
            0x56fe_0d8c_efe8_9813,
        ),
        (
            DOMAIN,
            "    case \"RecordPaymentCreation\":",
            "\n    case \"A",
            0x90c9_cda4_23a5_7e66,
        ),
        (
            QUERIES,
            "export async function getPaymentAccountRiskSource(",
            "\n}\n",
            0x5072_a7c7_499d_6012,
        ),
        (
            QUERIES,
            "export async function getActivePaymentByOrderSet(",
            "\n}\n",
            0xdddd_d389_8d0a_6904,
        ),
        (
            QUERIES,
            "export async function getActivePaymentCreationReservationByOrderSet(",
            "\n}\n",
            0x5d40_3a83_1d6c_fa31,
        ),
        (
            QUERIES,
            "export function paymentCreationOrderSetKey(",
            "\n}\n",
            0x4dff_e34d_fa93_cc51,
        ),
        (
            QUERIES,
            "export async function reservePaymentCreation(",
            "\n}\n",
            0xdf95_1140_a0df_8123,
        ),
        (
            QUERIES,
            "export async function lockMarkedPaymentCreationReservation(",
            "\n}\n",
            0x4c4f_faa1_7ebd_31e0,
        ),
        (
            QUERIES,
            "export async function failMarkedPaymentCreationReservation(",
            "\n}\n",
            0x30ef_cc43_fec0_70d0,
        ),
        (
            QUERIES,
            "export async function recordPaymentProviderOperationPending(",
            "\n}\n",
            0x548e_e612_b952_925e,
        ),
        (
            QUERIES,
            "export async function recordRequestPaymentCreationClaim(",
            "\n}\n",
            0x7766_8e15_2213_bf2a,
        ),
        (
            QUERIES,
            "export async function markInlinePaymentDispatched(",
            "\n}\n",
            0x4074_b203_942f_4e6c,
        ),
        (
            ORDER_QUERIES,
            "export async function listPaymentOrderInputs(",
            "\n}\n",
            0x21a4_9d25_ef15_f7ea,
        ),
        (
            AUTHENTICATION,
            "export function decodeCardAuthenticationPolicy(",
            "",
            0x91e6_2faf_c689_a28a,
        ),
        (
            STRIPE,
            "      if (input.confirmationTokenId) {\n        const returnUrl",
            "\n      }\n\n",
            0xf242_29e6_47d3_88f4,
        ),
        (
            STRIPE,
            "    async createAgenticPaymentSession(",
            "\n    },\n",
            0x8488_50da_95a9_7461,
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

/// Every event a payment can have is folded or known to change nothing a buyer reads.
#[test]
fn every_event_of_a_payment_is_known() {
    let evolver = part(DOMAIN, "export const evolvePayment", "\n};\n");
    let cases = evolver.split("case \"").skip(1);
    let mut told: Vec<&str> = cases.map(|rest| rest.split_once('"').unwrap().0).collect();
    assert!(evolver.contains("case paymentsCsatOutcomeFactEventType:"));
    let fact = part(
        DOMAIN,
        "const paymentsCsatOutcomeFactEventType = ",
        " as const",
    );
    told.push(fact.split('"').nth(1).unwrap());
    let own = include_str!("fold.rs");
    let own = own.split("#[cfg(test)]").next().unwrap();
    for kind in &told {
        assert_eq!(own.matches(&format!("\"{kind}\"")).count(), 1, "{kind}");
    }
    assert!(fold::UNSEEN.iter().all(|kind| told.contains(kind)));
}

#[test]
fn a_buyer_does_not_read_the_seller_s_money_or_our_checks() {
    let kept = part(
        RUNTIME,
        "const sellerPaymentFields",
        "\ntype PaymentAnswerFields",
    );
    let kept: Vec<&str> = kept.split('"').skip(1).step_by(2).collect();
    assert_eq!(kept.len(), 10);
    let select = part(QUERIES, "const paymentSelect = `\n  SELECT\n", "\n  FROM ");
    let offered = select
        .lines()
        .skip(2)
        .map(|line| line.trim().trim_end_matches(','));
    let offered = offered.filter(|line| {
        let name = line.rsplit(' ').next().unwrap();
        !kept.contains(&name)
    });
    let page = part(
        include_str!("payments.rs"),
        "const PAGE: &str = \"\\\nSELECT\n",
        "\nFROM ",
    );
    let page = page
        .lines()
        .skip(2)
        .map(|line| line.trim().trim_end_matches(','));
    assert_eq!(page.collect::<Vec<_>>(), offered.collect::<Vec<_>>());
}

#[test]
fn a_fee_is_what_the_typescript_publishes_without_a_policy() {
    for (name, value) in [
        (
            "MARKETPLACE_CHECKOUT_FEE_QUOTE_FORMAT_VERSION",
            fees::VERSION,
        ),
        (
            "DEFAULT_MARKETPLACE_CHECKOUT_FEE_EFFECTIVE_AT",
            fees::LAUNCHED_AT,
        ),
    ] {
        let line = format!("export const {name} = \"{value}\";");
        assert_eq!(FEES.matches(&line).count(), 1, "{name}");
    }
    let methods = part(
        FEES,
        "export const marketplaceCheckoutFeePaymentMethodCategories",
        ";",
    );
    let methods: Vec<&str> = methods.split('"').skip(1).step_by(2).collect();
    assert_eq!(methods, fees::METHODS);
}

/// `checkout.rs` never pays a part from the balance, because nobody can have agreed to the Terms of
/// Service that are published. Once they can be agreed to, read whether the buyer did, as
/// `resolveTermsAcceptanceStatus` does, or leave the three reads of `checkout.rs` to the TypeScript.
#[test]
fn nobody_can_have_agreed_to_the_terms_of_service() {
    assert_eq!(
        TERMS_OF_SERVICE
            .matches("consentActivatable: false")
            .count(),
        1
    );
    let corpus = "\"terms-of-service\": publicPolicyPublicationRecords[\"terms-of-service\"]";
    assert_eq!(CONSENTS.matches(corpus).count(), 1);
    let asked = part(CONSENTS, "async function resolveMember(", "\n}\n");
    let (before, _) = asked.split_once("authority.read(").unwrap();
    assert!(before.contains(
        "if (!isConsentActivatablePublication(publication)) {\n    return issueResolvedMember({ kind: \"publication-ineligible\""
    ));
}

/// `availability.rs` refuses every account while the Payments Terms are in force, because nobody can have agreed to
/// those that are published. Once they can be agreed to, read whether the account did, as
/// `resolvePaymentsTermsAcceptanceStatus` does.
#[test]
fn nobody_can_have_agreed_to_the_payments_terms() {
    let unpublished = "consentActivatable: false";
    assert_eq!(PAYMENTS_TERMS.matches(unpublished).count(), 1);
    let corpus = "\"payments-terms\": publicPolicyPublicationRecords[\"payments-terms\"]";
    assert_eq!(CONSENTS.matches(corpus).count(), 1);
    let policy = part(
        CONSENT_POLICIES,
        "export const identityPaymentsTermsActiveVersionPolicy",
        ";\n",
    );
    assert!(policy.contains(&format!("policyKey: \"{}\"", availability::TERMS)));
    let known = "\"payments-terms\": identityPaymentsTermsActiveVersionPolicy";
    assert_eq!(CONSENT_POLICIES.matches(known).count(), 1);
}

#[test]
fn what_opens_a_funding_has_the_same_names() {
    let policy = availability::Limits.definition();
    for line in [
        format!("  policyKey: \"{}\",\n", policy.key),
        format!("  contextName: \"{}\",\n", policy.context),
        format!("    \"{}\",\n", policy.schema),
    ] {
        assert_eq!(FUNDING_LIMITS.replace('\r', "").matches(&line).count(), 1);
    }
    let named = format!(
        "export const PREPAID_BALANCE_SETTING = \"{}\";",
        availability::PREPAID
    );
    assert!(PREPAID_SETTING.contains(&named));
    for name in [
        availability::APPROVED,
        availability::REFERENCE,
        availability::ACCOUNTS,
        availability::RUNTIME,
    ] {
        assert!(FUNDING_RUNTIME.contains(&format!("env.{name}")), "{name}");
    }
}

#[test]
fn a_checkout_is_refused_in_the_same_words() {
    for (code, message) in [checkout::NOTHING_TO_PAY, checkout::TERMS_NOT_ACCEPTED] {
        let line = format!("  \"{code}\": \"{message}\",\n");
        assert_eq!(
            REASONS.replace('\r', "").matches(&line).count(),
            1,
            "{code}"
        );
    }
    assert!(COMMON.contains(&format!("\"{}\"", checkout::NOT_DOLLARS)));
    let source = format!("const checkoutRecoverySource = \"{}\"", checkout::RECOVERY);
    assert_eq!(RUNTIME.matches(&source).count(), 1);
}

#[test]
fn a_provider_s_failure_is_told_in_the_typescript_s_words() {
    let confirmed = format!("  \"{}\";\n", setups::NOT_CONFIRMED);
    assert!(CONFIRMATION.replace('\r', "").ends_with(&confirmed));
    let started = format!(
        "  \"payments.features.payments.api.route.payment.not.started\":\n    \"{}\",\n",
        starts::NOT_STARTED
    );
    assert_eq!(WORDS.replace('\r', "").matches(&started).count(), 1);
}

const BASE: &str = "/api/marketplace";

/// The changes of these routes that are made here, and what the payment provider reports.
const CHANGES: [&str; 12] = [
    "POST /api/marketplace/account/wallet-fundings",
    "POST /api/marketplace/account/wallet-fundings/{fundingId}/check",
    "POST /api/marketplace/account/wallet-fundings/{fundingId}/refunds",
    "POST /api/marketplace/account/payment-methods/{instrumentId}/default",
    "POST /api/marketplace/account/payment-methods/{instrumentId}/remove",
    "POST /api/marketplace/account/payment-methods/reconcile",
    "POST /api/marketplace/account/payment-methods/setup-sessions",
    "POST /api/marketplace/account/payment-methods/setup-sessions/{processorSetupReference}/reconcile",
    "POST /api/marketplace/account/payments",
    "POST /api/marketplace/account/checkout/recover",
    "POST /api/marketplace/admin/refunds/{refundId}/resume",
    "POST /api/payments/provider/webhooks",
];

#[test]
fn the_changes_here_are_all_that_an_account_makes_and_refunds_set_aside() {
    let rules = CONTEXT.mount.rules.iter();
    let changes = rules.filter(|rule| rule.method != Method::GET);
    let changes: Vec<String> = changes
        .map(|rule| format!("{} {}", rule.method, rule.path))
        .collect();
    assert_eq!(changes, CHANGES);
    // All but the choice of a method have the provider asked. Its reports have a setting of their own.
    let asking = routes::ASKING_STRIPE.iter();
    let asking: Vec<String> = asking
        .map(|(method, path)| format!("{method} {path}"))
        .collect();
    assert_eq!(asking[..4], CHANGES[4..8]);
    assert_eq!(asking[4], CHANGES[10]);
    assert_eq!(asking[5..8], CHANGES[..3]);
    assert_eq!(asking[8..], CHANGES[8..10]);
    assert_eq!(
        FUNDING_ROUTES
            .matches("app.post(\"/wallet-fundings")
            .count(),
        3
    );
    let offered = part(
        ROUTES,
        "export function createAccountPaymentRoutes(",
        "\n}\n",
    );
    let offered: String = offered.split_whitespace().collect();
    assert_eq!(offered.matches(".post(\"/payment-methods/").count(), 5);
    assert_eq!(offered.matches(".post(").count(), 7);
    let operators: String = REFUND_ROUTES.split_whitespace().collect();
    assert_eq!(operators.matches(".post(").count(), 1);
    assert!(operators.contains(".post(\"/refunds/:refundId/resume\""));
}

#[test]
fn a_refund_that_stays_set_aside_is_told_in_the_typescript_s_words() {
    let words = part(REFUNDS, "const resumeRefusals:", "\n};\n");
    for (code, message) in resumed::Why::ALL.map(resumed::Why::told) {
        let told = words.split_once(&format!("  {code}:")).unwrap().1;
        assert!(
            told.trim_start().starts_with(&format!("\"{message}\"")),
            "{code}"
        );
    }
    assert_eq!(words.matches(".\",").count(), resumed::Why::ALL.len());
    assert!(REFUNDS.contains("export const RESUME_REASON_MAX_LENGTH = 500;"));
}

/// The paths a function registers a `GET` for under an account, with its parameters as a rule
/// writes them.
fn reads(code: &str) -> Vec<String> {
    let registered = code.split(".get(\"/").skip(1);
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
            format!("{BASE}/account/{path}")
        })
        .collect()
}

/// A read the TypeScript gains must be moved here, or be left to it on purpose.
#[test]
fn every_read_of_an_account_is_here_or_left_on_purpose() {
    let mounts = part(API, "export function buildPaymentsApi(", "\n}\n");
    let mounts: String = mounts.split_whitespace().collect();
    let accounts = mounts.split("route(\"/account\",").skip(1);
    let accounts: Vec<&str> = accounts
        .map(|rest| rest.split_once('(').unwrap().0)
        .collect();
    assert_eq!(
        accounts,
        ["createWalletFundingRoutes", "createAccountPaymentRoutes"]
    );
    let mut offered = reads(&part(
        ROUTES,
        "export function createAccountPaymentRoutes(",
        "\n}\n",
    ));
    offered.extend(reads(&part(
        FUNDING_ROUTES,
        "export function createWalletFundingRoutes(",
        "\n}\n",
    )));
    // What anybody may ask is of no account.
    offered.push(routes::MODE.to_owned());
    offered.sort_unstable();
    let rules = CONTEXT.mount.rules.iter();
    let here = rules.filter(|rule| rule.method == Method::GET);
    let here = here.map(|rule| rule.path);
    let mut here: Vec<&str> = here.collect();
    here.sort_unstable();
    assert_eq!(here, offered);
}

#[test]
fn how_the_provider_is_set_up_is_for_anybody() {
    let context = json(CONTEXT_JSON);
    let open = serde_json::json!([{ "routePath": routes::MODE, "methods": ["GET"] }]);
    assert_eq!(context["anonymousRoutes"], open);
    let mut rules = CONTEXT.mount.rules.iter();
    let open = rules.find(|rule| rule.access == Access::Open && rule.method == Method::GET);
    assert_eq!(open.unwrap().path, routes::MODE);
    let route = part(
        ROUTES,
        "export function createPaymentProviderModeRoutes(",
        "\n}\n",
    );
    let path = routes::MODE.strip_prefix(BASE).unwrap();
    assert!(route.contains(&format!(".get(\"{path}\"")));
    assert!(route.contains(&format!("\"{}\"", mode::UNAVAILABLE)));
    let names = part(
        SETTINGS,
        "export const DEPLOYMENT_ENVIRONMENTS",
        "\n] as const;",
    );
    let names: Vec<&str> = names.split('"').skip(1).step_by(2).collect();
    assert_eq!(names, mode::ENVIRONMENTS);
}

/// The host answers a read that asks the provider only with an account there. Without one it is left to the TypeScript.
#[test]
fn a_read_that_asks_the_provider_is_set_apart() {
    let Some(Asked::Query(name, value)) = routes::ASKED_OF_STRIPE.asked else {
        panic!("the query says so");
    };
    let asks = format!("c.req.query(\"{name}\") === \"{value}\"");
    assert_eq!(ROUTES.matches(&asks).count(), 1);
    let relayed = CONTEXT.mount.relayed.iter();
    let relayed: Vec<_> = relayed.map(|one| (one.path, one.asked)).collect();
    let payment = "/api/marketplace/account/payments/{id}";
    assert_eq!(relayed, [(payment, routes::ASKED_OF_STRIPE.asked)]);
}

fn json(text: &str) -> Value {
    serde_json::from_str(text).unwrap()
}

fn list(value: &Value) -> &[Value] {
    value.as_array().unwrap()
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

/// Whether a path is one a route stands for, whose parameters begin with a colon.
fn takes(route: &str, path: &str) -> bool {
    let (wanted, given) = (route.split('/'), path.split('/'));
    wanted.clone().count() == given.clone().count()
        && wanted
            .zip(given)
            .all(|(wanted, given)| wanted.starts_with(':') || wanted == given)
}

/// A read waits for the projections of Payments that `context.json` names for its path by a table, and
/// for all of them where it names none.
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
    let is_own = |one: &&Value| one["targetContextName"].is_null();
    let (mut named, mut elsewhere) = (0, Vec::new());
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
        let (own, others): (Vec<_>, Vec<_>) = list(&route["dependencies"]).iter().partition(is_own);
        let own = own.iter().map(|one| owner(&one["readModelTable"]));
        assert_eq!(on, own.collect::<Vec<_>>(), "{path}");
        elsewhere.extend(
            others
                .iter()
                .map(|one| (path, one["readModelTable"].clone())),
        );
    }
    assert_eq!(named, 2);
    // What buyers agreed to, which `nobody_can_have_agreed_to_the_terms_of_service` is about.
    let consents = "identity_consent_current_states".into();
    assert_eq!(elsewhere, [("/account/checkout/status", consents)]);
}

#[test]
fn a_caller_reads_the_same_words() {
    let said = |key: &str, told: &str| {
        let line = format!("  \"payments.features.payments.api.route.{key}\": \"{told}\",\n");
        assert_eq!(WORDS.replace('\r', "").matches(&line).count(), 1, "{key}");
    };
    for rule in CONTEXT.mount.rules {
        let refusals = &rule.refusals;
        if let (Some(signed_out), Some(forbidden)) = (refusals.signed_out, refusals.forbidden) {
            said("authentication.required", signed_out);
            said("forbidden", forbidden);
        }
    }
    said("payment.not.found", payments::NOT_FOUND);
    said("payment.not.found.2", payments::NOT_FOUND);
    said("saved.payment.method.not.found", changes::NOT_FOUND);
    said("saved.payment.method.not.found.2", changes::NOT_FOUND);
    said("request.failed", mode::FAILED);
    assert!(RECOVERY.contains(keeping::CONSENT));
    let words = WORDS.replace('\r', "");
    for (key, told) in [
        ("account.changed", changes::OTHER_ACCOUNT),
        ("attempt.conflict", changes::CONFLICT),
        ("attempt.unconfirmed", changes::UNCONFIRMED),
    ] {
        let line = format!(
            "  \"payments.features.payments.api.route.saved.payment.method.{key}\":\n    \"{told}\",\n"
        );
        assert_eq!(words.matches(&line).count(), 1, "{key}");
    }
    for told in [
        changes::NO_ATTEMPT,
        changes::NO_METHOD,
        setups::BAD_RETURN,
        setups::NO_SETUP,
    ] {
        assert!(RUNTIME.contains(&format!("\"{told}\"")), "{told}");
    }
    let published = format!("eventType: \"{}\",", affordances::PUBLISHED);
    // What every change of a card publishes, and what the end of an agent's grant does.
    assert_eq!(RUNTIME.matches(&published).count(), 2);
    for told in [orders::NONE_ASKED, orders::NOT_AN_ORDER] {
        assert!(COMMON.contains(&format!("\"{told}\"")), "{told}");
    }
    assert!(RUNTIME.contains("`Order ${orderId} was not found.`, \"order_input_not_ready\""));
}
