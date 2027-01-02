//! The TypeScript this crate follows, and what the context says about itself. When one of the
//! pinned parts changes, carry the change over, or see that nothing here depends on it, and then
//! take the hash the failure names.

use crate::{
    CONTEXT, WEBHOOK, adjusting, adjustments, attention, holds, memberships, operations, payouts,
    policies::{self, Policy},
    prepaid, preview, request,
    routes::PREPAID_BALANCE,
    rules::Rules,
    support_holds::Kept,
    wallet,
};
use chase_sets_api_mounts::{Refusals, Waits};
use chase_sets_policy_documents::{Definition, reads::Policy as _};
use http::Method;
use serde_json::Value;
use std::collections::BTreeSet;

const API: &str = include_str!("../../../../../api.ts");
const WALLET_AGENTS: &str = include_str!("../../../../wallets/api/mcp.ts");
const PAYOUT_AGENTS: &str = include_str!("../../mcp.ts");
const SETUP_AGENTS: &str = include_str!("../../../../payout-readiness/api/mcp.ts");
const COMMAND_KEY: &str = include_str!("../../../../../../../contracts/primitives/command-key.ts");
const HOLD_AGENTS: &str =
    include_str!("../../../../wallets/api/support-hold-operator-release-mcp.ts");
const WALLET_ROUTES: &str = include_str!("../../../../wallets/api/route.ts");
const WALLET_RUNTIME: &str = include_str!("../../../../wallets/api/runtime.ts");
const SPEND_WAIT: &str = include_str!("../../../../wallets/api/prepaid-spend-wait.ts");
const FUNDINGS: &str = include_str!("../../../../wallets/api/prepaid-funding-candidates.ts");
const ATTENTION: &str = include_str!("../../../../wallets/api/prepaid-attention.ts");
const PREPAID_SETTING: &str = include_str!("../../../../wallets/api/prepaid-balance-setting.ts");
const REFUND_ATTENTION: &str =
    include_str!("../../../../../../payments/features/wallet-funding/api/refund-attention.ts");
const KEPT: &str = include_str!(
    "../../../../wallets/integrations/wallet-funding-source/wallet-funding-source-projection.ts"
);
const HOLD_ROUTES: &str = include_str!("../../../../wallets/api/payout-review-hold-route.ts");
const SUPPORT_HOLD_ROUTES: &str =
    include_str!("../../../../wallets/api/support-hold-operator-release-route.ts");
const SUPPORT_HOLD_RUNTIME: &str =
    include_str!("../../../../wallets/api/support-hold-operator-release-runtime.ts");
const SUPPORT_HOLD: &str =
    include_str!("../../../../wallets/domain/support-hold-operator-release.ts");
const SUPPORT_HOLD_READS: &str = include_str!("../../../../wallets/read-model/support-holds.ts");
const HOLD_RUNTIME: &str = include_str!("../../../../wallets/api/payout-review-hold-runtime.ts");
const HOLD: &str = include_str!("../../../../wallets/domain/payout-review-hold.ts");
const ADJUSTMENT_ROUTES: &str = include_str!("../../../../wallets/api/wallet-adjustment-route.ts");
const ADJUSTMENT_RUNTIME: &str =
    include_str!("../../../../wallets/api/wallet-adjustment-runtime.ts");
const ADJUSTMENT_COMMIT: &str =
    include_str!("../../../../wallets/api/wallet-adjustment-request-commit.ts");
const ADJUSTMENT_PREVIEW: &str =
    include_str!("../../../../wallets/api/wallet-adjustment-preview.ts");
const ADJUSTMENT: &str = include_str!("../../../../wallets/domain/wallet-adjustment.ts");
const ADJUSTMENT_CONTROLS: &str =
    include_str!("../../../../wallets/domain/wallet-adjustment-controls-policy.ts");
const ADJUSTMENT_LIMITS: &str =
    include_str!("../../../../wallets/domain/wallet-adjustment-limits-policy.ts");
const LINKAGE: &str = include_str!("../../../../wallets/domain/account-linkage-policy.ts");

const CREDIT_ROUTES: &str = include_str!("../../../../wallets/api/staging-proof-credit-runtime.ts");
const CLEARANCE_ROUTES: &str = include_str!("../../../../wallets/api/clearance-policy-route.ts");
const WALLET_QUERIES: &str = include_str!("../../../../wallets/read-model/queries.ts");
const CLOSED_BALANCES: &str =
    include_str!("../../../../wallets/read-model/closed-account-balances.ts");
const CLOSED_ACCOUNTS: &str =
    include_str!("../../../../../../identity/features/accounts/read-model/closed-accounts.ts");
const ADJUSTMENT_QUERIES: &str =
    include_str!("../../../../wallets/read-model/wallet-adjustment-queries.ts");
const ADJUSTMENT_REPORT: &str =
    include_str!("../../../../wallets/read-model/wallet-adjustment-reconciliation.ts");
const READINESS_ROUTES: &str = include_str!("../../../../payout-readiness/api/route.ts");
const READINESS_QUERIES: &str = include_str!("../../../../payout-readiness/read-model/queries.ts");
const SETUP_PROGRESS: &str = include_str!("../../../../payout-readiness/domain/setup-progress.ts");
const SELLER_EMAIL: &str =
    include_str!("../../../../payout-readiness/api/request-support/identity-current-actor.ts");
const READINESS_COMMIT: &str = include_str!("../../../../payout-readiness/api/readiness-commit.ts");
const READINESS_RUNTIME: &str = include_str!("../../../../payout-readiness/api/runtime.ts");
const READINESS_DOMAIN: &str = include_str!("../../../../payout-readiness/domain/domain.ts");
const RISK: &str = include_str!("../../../../seller-checkout-risk/read-model/queries.ts");
const RISK_POLICY: &str = include_str!("../../../../seller-checkout-risk/domain/policy.ts");
const PAYOUT: &str = include_str!("../../../domain/domain.ts");
const PROVIDER_ERRORS: &str = include_str!("../../../../../support/runtime-support/operations.ts");
const STRIPE: &str = include_str!("../../../../../../../infrastructure/stripe-connect/index.ts");
const MOUNTS: &str = include_str!("../../../../../index.ts");
const PROVIDER_REFUSALS: &str =
    include_str!("../../../../../../../contracts/http/provider-errors.ts");
const INBOX: &str =
    include_str!("../../../../../../../infrastructure/provider-webhook-inbox/index.ts");
const OUTBOX: &str =
    include_str!("../../../../../../../infrastructure/notification-outbox/index.ts");
const DELIVERIES: &str = include_str!("../../../../../../../contracts/outbound-messaging/index.ts");
const WIRE: &str = include_str!("../../../../../../../infrastructure/stripe-config/wire.ts");
const COUNTS: &str = include_str!("../../../../../../../infrastructure/observability/index.ts");
const PAYOUT_ROUTES: &str = include_str!("../../route.ts");
const DESTINATION: &str = include_str!("../../../../payout-readiness/domain/payout-destination.ts");
const PAYOUT_LIFECYCLE: &str = include_str!("../../payout-request-lifecycle.ts");
const PAYOUT_COMMIT: &str = include_str!("../../payout-request-commit.ts");
const PAYOUT_RUNTIME: &str = include_str!("../../runtime.ts");
const PAYOUT_PRIMITIVES: &str = include_str!("../../payout-primitives.ts");
const PAYOUT_RECONCILIATION: &str = include_str!("../../payout-reconciliation.ts");
const PROVIDER_EVENTS: &str = include_str!("../../payout-provider-events.ts");
const PAYOUT_JOBS: &str = include_str!("../../payout-reconciliation-jobs.ts");
const BOUNDS_ROUTES: &str = include_str!("../../payout-bounds-policy-route.ts");
const PAYOUT_QUERIES: &str = include_str!("../../../read-model/queries.ts");
const PAYOUT_SUMMARY: &str = include_str!("../../../read-model/payout-summary.ts");
const PAYOUT_OPERATIONS: &str = include_str!("../../../read-model/payout-operations.ts");
const SELLER_FAILURE: &str = include_str!("../../../domain/seller-failure.ts");
const PAYOUT_POLICY: &str = include_str!("../../../domain/payout-policy.ts");
const CLEARANCE_POLICY: &str = include_str!("../../../../wallets/domain/clearance-policy.ts");
const PROOF: &str = include_str!("../../../../wallets/domain/staging-proof-credit.ts");
const PROOF_GUARD: &str = include_str!("../../../../wallets/api/staging-proof-policy.ts");
const LABELS: &str =
    include_str!("../../../../wallets/integrations/fulfillment-source/label-postage-policy.ts");
const SEED: &str = include_str!("../../../../../support/runtime-support/seed.ts");
const SERVICES: &str = include_str!("../../../../../support/runtime-support/services.ts");
const DURABLE_JOBS: &str =
    include_str!("../../../../../../../infrastructure/platform-runtime/durable-job-store.ts");
const WORK_UNITS: &str =
    include_str!("../../../../../../../infrastructure/platform-runtime/durable-job-work-units.ts");
const TYPED_ID: &str = include_str!("../../../../../../../contracts/http/typed-id.ts");
const TYPED_IDS: &str = include_str!("../../../../../../../contracts/primitives/typed-ids.ts");
const MONEY_WORDS: &str = include_str!("../../../../../../../contracts/http/money-status.ts");
const WORDS: &str =
    include_str!("../../../../../../../contracts/localization/locales/en/settlement.ts");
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
        (RISK, "const absent:", "", 0xb681_8c68_0405_c309),
        (
            RISK_POLICY,
            "export function evaluateSellerCheckoutRisk(",
            "",
            0xda25_715b_bc45_86dc,
        ),
        (
            WALLET_AGENTS,
            "function readRequiredString(",
            "",
            0xf189_691f_1b08_a3c0,
        ),
        (
            PAYOUT_AGENTS,
            "function readRequiredString(",
            "\nfunction payoutResourceUri(",
            0x7adf_8408_4f60_681e,
        ),
        (
            PAYOUT_AGENTS,
            "  const listPayouts: McpToolHandler",
            "\n  const requestPayout: McpToolHandler",
            0x6cf8_a79d_ae84_c7c3,
        ),
        (
            PAYOUT_AGENTS,
            "  const readPayoutResource: McpResourceHandler",
            "",
            0x5fdf_7669_fdc1_23b2,
        ),
        (
            PAYOUT_AGENTS,
            "function rejectDryRun(",
            "\n}\n",
            0xa2a9_2b4e_5670_e45a,
        ),
        (
            PAYOUT_AGENTS,
            "function payoutResourceUri(",
            "\nexport function createSettlementPayoutMcpHandlers(",
            0x38d3_0392_269a_002b,
        ),
        (
            PAYOUT_AGENTS,
            "  const requestPayout: McpToolHandler",
            "\n  const readPayoutResource: McpResourceHandler",
            0x9058_cc7b_bd2b_d260,
        ),
        (
            SETUP_AGENTS,
            "function rejectDryRun(",
            "",
            0x2f4e_6e01_a0a3_e3a9,
        ),
        (
            COMMAND_KEY,
            "export const COMMAND_KEY_MAX_LENGTH",
            "",
            0x5f95_0a37_38a3_e36e,
        ),
        (
            READINESS_RUNTIME,
            "function hostedSetupKey(",
            "\n}\n",
            0x21fc_17ce_e961_28c7,
        ),
        (
            READINESS_RUNTIME,
            "    async createHostedPayoutSetupLink(",
            "\n    async createPayoutAccountManagementSession(",
            0x5d6a_134c_df7c_9e0a,
        ),
        (
            STRIPE,
            "    async createPayoutSetupLink(",
            "\n    },\n",
            0x3af1_25bf_9b38_3301,
        ),
        (
            HOLD_AGENTS,
            "function readRequiredString(",
            "",
            0x9c44_3f06_7dca_37a1,
        ),
        (
            SEED,
            "function createSeedContext(): EventStoreContext {",
            "\n}\n",
            0xb00c_bda4_1775_f01b,
        ),
        (
            SEED,
            "async function reconcileCriticalSettlementPolicies(",
            "\n}\n",
            0x5695_cb46_c5e3_f543,
        ),
        (
            SEED,
            "async function seedFirstSettlementPolicyDocument<Value>(",
            "\n}\n",
            0xca11_0f78_8122_dc87,
        ),
        (
            PAYOUT_POLICY,
            "export const settlementPayoutFeePolicy:",
            "\n});\n",
            0xa788_48c4_4e67_08c9,
        ),
        (
            API,
            "app.get(\"/account-status\"",
            "\n  app.route(",
            0x14c9_8597_fdf2_edd0,
        ),
        (
            WALLET_ROUTES,
            "function requireWalletAccess(",
            "\n}\n",
            0xc53c_58f8_6fa5_d38f,
        ),
        (
            WALLET_ROUTES,
            "app.get(\"/wallet\",",
            "\n  });\n",
            0xc641_6e19_17d7_ca13,
        ),
        (
            WALLET_ROUTES,
            "app.get(\"/wallet/entries\"",
            "\n  app.post(",
            0xe376_fc60_cbbe_864f,
        ),
        (
            WALLET_RUNTIME,
            "  async function getSpendableBalance(",
            "\n  }\n",
            0x7593_adf3_b9b7_dfb6,
        ),
        (
            WALLET_RUNTIME,
            "async getWalletSpendable(wallet) {",
            "\n    },\n",
            0xbd71_0251_61ac_be0c,
        ),
        (
            SPEND_WAIT,
            "export function waitingBalanceFields(",
            "\n}\n",
            0x1b89_fd93_f8f7_300c,
        ),
        (
            HOLD_ROUTES,
            "app.get(\"/accounts/:accountId/payout-review-hold\"",
            "\n  app.post(",
            0x539e_7668_4227_aa0b,
        ),
        (
            HOLD_RUNTIME,
            "    get: async (accountId) => {",
            "\n    },\n",
            0xf431_6248_bba6_89dd,
        ),
        (
            HOLD,
            "export const initialPayoutReviewHoldState",
            "\n};\n",
            0x7df0_e8af_e44b_baed,
        ),
        (
            HOLD,
            "export const evolvePayoutReviewHold",
            "",
            0xdf34_0615_4bb0_93e3,
        ),
        (
            ADJUSTMENT_ROUTES,
            "const MAX_PAGE_LIMIT",
            "\ntype AdjustmentStatus ",
            0x8c65_2d9b_67b4_a0f0,
        ),
        (
            ADJUSTMENT_ROUTES,
            "function requireAccess(",
            "\n}\n",
            0xabf9_583c_bfc9_4bc2,
        ),
        (
            ADJUSTMENT_ROUTES,
            "function parseAccountId(",
            "\n/** An approver is the person signed in",
            0x7b4b_cdb9_11cf_24d9,
        ),
        (
            ADJUSTMENT_ROUTES,
            "function parseStatusFilter(",
            "\nfunction parseOptionalString(",
            0x6ff0_1c41_54fc_e660,
        ),
        (
            ADJUSTMENT_ROUTES,
            "function handleWriteError(",
            "\n  if (error instanceof StaleWalletBalanceError",
            0xfc90_993d_f950_236b,
        ),
        (
            ADJUSTMENT_ROUTES,
            "app.get(\"/wallet-adjustments/accounts/:accountId/summary\"",
            "\n  app.post(",
            0x8e19_eb5d_93d4_a120,
        ),
        (
            ADJUSTMENT_ROUTES,
            "const MAX_ADJUSTMENT_AMOUNT",
            "\nconst MAX_PAGE_LIMIT",
            0x8054_1efa_1013_ce95,
        ),
        (
            ADJUSTMENT_ROUTES,
            "function stepUpRequiredResponse(",
            "\nfunction parseAccountId(",
            0xffbd_88a8_49d5_749e,
        ),
        (
            ADJUSTMENT_ROUTES,
            "/** An approver is the person signed in",
            "\nfunction parseStatusFilter(",
            0xb141_9419_9980_03f4,
        ),
        (
            ADJUSTMENT_ROUTES,
            "function parseOptionalString(",
            "\nfunction handleWriteError(",
            0x1f64_e9d4_6b9d_6d9f,
        ),
        (
            ADJUSTMENT_ROUTES,
            "  if (error instanceof StaleWalletBalanceError",
            "\n}\n",
            0xdccb_d0a4_8525_d444,
        ),
        (
            ADJUSTMENT_ROUTES,
            "app.post(\"/wallet-adjustments/preview\"",
            "\n  return app;",
            0x6964_0c7f_a63a_315c,
        ),
        (
            ADJUSTMENT_RUNTIME,
            "const MAX_CONCURRENCY_RETRIES",
            "\nexport type WalletAdjustmentSnapshot ",
            0x19a5_f9cd_b380_cd5e,
        ),
        (
            ADJUSTMENT_RUNTIME,
            "function snapshotFromState(",
            "\n  return {\n    deriveAdjustmentId:",
            0xd764_5ffc_4f01_0b2a,
        ),
        (
            ADJUSTMENT_COMMIT,
            "const LOCK_SQL",
            "",
            0x1a3d_8889_0bd2_99f1,
        ),
        (
            ADJUSTMENT_PREVIEW,
            "export function computeWalletBalanceRevision(",
            "\n}\n",
            0x2107_ac48_cbfd_15b9,
        ),
        (
            ADJUSTMENT_PREVIEW,
            "export function buildWalletAdjustmentPreview(",
            "\n}\n",
            0x05c1_1e04_c868_75f0,
        ),
        (
            ADJUSTMENT,
            "export const WALLET_ADJUSTMENT_REASON_CODES",
            "\n] as const",
            0x2c43_130e_a418_c7e6,
        ),
        (
            ADJUSTMENT,
            "export const WALLET_ADJUSTMENT_CONTROLS_DEFAULT:",
            "\n}\n",
            0xed1b_ea72_9b17_ae75,
        ),
        (
            ADJUSTMENT,
            "export const initialWalletAdjustmentState:",
            "\n};\n",
            0xab78_08e3_1209_28b3,
        ),
        (
            ADJUSTMENT,
            "function isHighValue(",
            "",
            0x9786_6a23_2c28_682b,
        ),
        (
            ADJUSTMENT_CONTROLS,
            "export function decodeWalletAdjustmentControlsPolicyValue(",
            "",
            0xffa8_9177_eefc_38fc,
        ),
        (LINKAGE, "const MIN_CLUSTER_SIZE", "", 0x418a_e111_5b96_073f),
        (
            ADJUSTMENT_LIMITS,
            "export const WALLET_ADJUSTMENT_LIMITS_DEFAULT:",
            "",
            0x778e_ad33_c84f_32c6,
        ),
        (
            WALLET_RUNTIME,
            "    async planAdjustmentEntry({",
            "\n    },\n",
            0x68a3_ce15_f354_53ee,
        ),
        (
            WALLET_QUERIES,
            "export function accountLedgerEntry(",
            "\n}\n",
            0x94b6_7e65_ebdb_96bb,
        ),
        (
            WALLET_QUERIES,
            "const walletSelect",
            "\nexport async function listNegativeBalanceAccounts(",
            0x6722_eb76_ae43_f3a1,
        ),
        (
            CLEARANCE_ROUTES,
            "function requireAccess(",
            "\n}\n",
            0xefa5_3aca_3381_4365,
        ),
        (
            CLEARANCE_ROUTES,
            "function policyValueFromBody(",
            "\n}\n",
            0x2d47_ae00_afd8_b0fd,
        ),
        (
            CLEARANCE_ROUTES,
            "function documentCommandBody(",
            "\n}\n",
            0x27fe_a8c8_e55a_282f,
        ),
        (
            CLEARANCE_ROUTES,
            "app.get(\"/\", async (c) => {",
            "\n  });\n",
            0x3ac7_a41a_b542_603d,
        ),
        (
            CLEARANCE_ROUTES,
            "app.get(\"/:id\", async (c) => {",
            "\n  });\n",
            0x12f2_2c50_1e40_c9c9,
        ),
        (
            CLEARANCE_ROUTES,
            "app.post(\"/\", async (c) => {",
            "\n  });\n",
            0xfb11_c2c1_cd27_4861,
        ),
        (
            CLEARANCE_ROUTES,
            "app.put(\"/:id\", async (c) => {",
            "\n  });\n",
            0xb255_1d20_804e_fc0e,
        ),
        (
            BOUNDS_ROUTES,
            "function requireAccess(",
            "\n}\n",
            0x04ea_051b_0fcf_e8c3,
        ),
        (
            BOUNDS_ROUTES,
            "function policyValueFromBody(",
            "\n}\n",
            0x1832_6fbf_2d0c_d1f8,
        ),
        (
            BOUNDS_ROUTES,
            "function documentCommandBody(",
            "\n}\n",
            0x27fe_a8c8_e55a_282f,
        ),
        (
            BOUNDS_ROUTES,
            "app.get(\"/\", async (c) => {",
            "\n  });\n",
            0x7ab5_16f1_2e47_d56d,
        ),
        (
            BOUNDS_ROUTES,
            "app.get(\"/:id\", async (c) => {",
            "\n  });\n",
            0x1fa7_fe92_f238_0446,
        ),
        (
            BOUNDS_ROUTES,
            "app.post(\"/\", async (c) => {",
            "\n  });\n",
            0x8419_b3f9_5afc_3802,
        ),
        (
            BOUNDS_ROUTES,
            "app.put(\"/:id\", async (c) => {",
            "\n  });\n",
            0xc5f9_9148_af66_0bad,
        ),
        (
            CLEARANCE_POLICY,
            "export const SETTLEMENT_CLEARANCE_LAUNCH_POLICY_VALUE:",
            "\nexport const settlementClearancePolicy:",
            0xaab0_162c_3898_aef0,
        ),
        (
            PAYOUT_POLICY,
            "export const payoutAmountPolicy:",
            "\nexport const settlementPayoutBoundsPolicy:",
            0xdaba_b266_ab75_45c2,
        ),
        (
            PROOF_GUARD,
            "    async revisePolicyDocument(definition,",
            "\n      if (!isProof(definition.policyKey))",
            0xd431_360b_a10b_26b6,
        ),
        (
            PROOF_GUARD,
            "    async createPolicyDocument(definition,",
            "\n      decodeStagingProofPolicy(",
            0xfd7c_03b4_d560_cc22,
        ),
        (
            SERVICES,
            "  const policies = guardStagingProofPolicy(",
            "\n",
            0x104f_fa79_f16a_9581,
        ),
        (
            WALLET_QUERIES,
            "export async function listWalletEntries(",
            "\n}\n",
            0xedde_d832_08c0_8b6a,
        ),
        (
            WALLET_QUERIES,
            "export async function getAccountActiveSpendHoldAmount(",
            "\n}\n",
            0xbc8f_aaad_c2c5_c090,
        ),
        (
            WALLET_QUERIES,
            "export async function getAccountActiveSupportHoldAmount(",
            "\n}\n",
            0x2e96_5163_f616_3049,
        ),
        (
            ADJUSTMENT_QUERIES,
            "const walletAdjustmentSelect =",
            "\nexport async function listIncompleteWalletAdjustments(",
            0x66e3_e98a_dd47_6a25,
        ),
        (
            ADJUSTMENT_REPORT,
            "const REMEDIATION",
            "",
            0xd33d_677b_0579_9525,
        ),
        (
            READINESS_ROUTES,
            "function requirePayoutReadinessAccess(",
            "\n}\n",
            0x18a1_b6a7_5ee4_bbc5,
        ),
        (
            READINESS_ROUTES,
            "app.get(\"/payout-readiness\"",
            "\n  app.post(",
            0x8fe4_5b97_91e3_8c8c,
        ),
        (
            READINESS_QUERIES,
            "function normalizeStatus(",
            "\nexport async function getPayoutReadinessByProviderReference(",
            0x4e80_1c13_f4ec_5a6e,
        ),
        (
            SETUP_PROGRESS,
            "export const PAYOUT_SETUP_STALE_AFTER_DAYS",
            "",
            0xa014_6aed_5cb8_38ab,
        ),
        (
            PAYOUT_ROUTES,
            "function requirePayoutAccess(",
            "\n}\n",
            0xb8da_49cb_75bf_0602,
        ),
        (
            PAYOUT_ROUTES,
            "export function createPayoutRoutes(",
            "\n  app.get(\"/payouts/platform-balance-forecast\"",
            0x3dd1_4c4f_6aa8_d8d3,
        ),
        (
            PAYOUT_ROUTES,
            "app.get(\"/payouts/platform-balance-forecast\"",
            "\n  });\n",
            0x5560_870c_420a_8643,
        ),
        (
            PAYOUT_ROUTES,
            "app.get(\"/money-health\"",
            "\n  app.post(",
            0xe2b2_8c2e_6ec0_d754,
        ),
        (
            PAYOUT_RECONCILIATION,
            "    async getPlatformBalanceForecast(params) {",
            "\n    },\n",
            0xb272_d58b_4045_dc3d,
        ),
        (
            PROVIDER_EVENTS,
            "    async getProviderHealth() {",
            "\n    },\n",
            0xca25_5e9d_5e80_4e26,
        ),
        (
            PAYOUT_PRIMITIVES,
            "    const providerName = event.providerName",
            "\n    const review =",
            0xd021_fbab_818d_d797,
        ),
        (
            PAYOUT_QUERIES,
            "export async function listSettlementReconciliationRuns(",
            "\n}\n",
            0xc716_d313_33d7_b113,
        ),
        (
            WALLET_QUERIES,
            "export async function listNegativeBalanceAccounts(",
            "\n}\n",
            0xab81_f2ff_5cdd_cbcf,
        ),
        (
            WALLET_QUERIES,
            "export async function listBalanceCreditShortfalls(",
            "\n}\n",
            0xb6d1_ef6a_d21f_da01,
        ),
        (
            CLOSED_BALANCES,
            "export const CLOSED_ACCOUNTS_PER_READ",
            "\n",
            0xdacb_34de_2dca_db97,
        ),
        (
            CLOSED_BALANCES,
            "export function createClosedAccountBalances(",
            "",
            0x2545_0365_73f5_09cd,
        ),
        (
            CLOSED_ACCOUNTS,
            "export function createIdentityClosedAccountsReader(",
            "",
            0x98e2_d293_8bf7_f8d6,
        ),
        (
            PAYOUT_ROUTES,
            "app.get(\"/payouts/reconciliation/jobs/:jobId\", ",
            "\n  });\n",
            0x6211_e71d_efa5_3fb9,
        ),
        (
            PAYOUT_ROUTES,
            "app.get(\"/payouts/reconciliation/jobs/:jobId/events\", ",
            "\n  });\n",
            0xd3b2_f137_5a7a_4c97,
        ),
        (
            PAYOUT_ROUTES,
            "app.get(\"/payouts/:id\", ",
            "\n  app.post(",
            0xb925_c83d_1851_adad,
        ),
        (
            PAYOUT_ROUTES,
            "app.post(\"/payouts/preview\", ",
            "\n  });\n",
            0xb3b6_619c_860f_4e6e,
        ),
        (
            PAYOUT_LIFECYCLE,
            "function payoutReadinessIsStale(",
            "\nasync function resolvePayoutBoundsPolicy(",
            0xdd8c_c225_f9c9_f36e,
        ),
        (
            PAYOUT_LIFECYCLE,
            "type ResolvedPayoutFeePolicy ",
            "\nexport function createPayoutRequestLifecycle(",
            0xe7e3_9763_2dd0_1279,
        ),
        (
            PAYOUT_LIFECYCLE,
            "  async function refreshPayoutReadinessWhenStalenessIsOnlyBlocker(",
            "\n  }\n",
            0x3a7a_c597_aa54_59dd,
        ),
        (
            PAYOUT_LIFECYCLE,
            "    async previewPayoutRequest(",
            "\n    async markPayoutInTransit(",
            0x7df8_d42b_0785_940e,
        ),
        (
            PAYOUT_ROUTES,
            "app.post(\"/payouts\", ",
            "\n  });\n",
            0x7287_1d58_9276_fced,
        ),
        (
            PAYOUT_LIFECYCLE,
            "const MAX_PAYOUT_IDEMPOTENCY_KEY_LENGTH ",
            "\nfunction payoutReadinessIsStale(",
            0x30cb_b5a4_cc0c_7559,
        ),
        (
            PAYOUT_LIFECYCLE,
            "  async function loadStoredPayout(",
            "\n  }\n",
            0x1a81_b102_62e2_2ef3,
        ),
        (
            PAYOUT_LIFECYCLE,
            "  async function commitPayoutRequest(",
            "\n  }\n",
            0x1e82_7824_ecf3_737a,
        ),
        (
            PAYOUT_LIFECYCLE,
            "  async function makePayout(",
            "\n  }\n",
            0xcdc1_f0b5_d02d_8e58,
        ),
        (
            PAYOUT_LIFECYCLE,
            "  const requestPayout: PayoutServices[",
            "\n  };\n",
            0x4cfb_83e9_bad7_bf28,
        ),
        (
            PAYOUT_COMMIT,
            "const LOCK_KEY_SQL =",
            "",
            0xf8ed_4486_abb9_e12d,
        ),
        (
            PAYOUT_QUERIES,
            "export async function releaseUncommittedPayoutRequestIdempotency(",
            "\n}\n",
            0xfe51_560a_22a0_0916,
        ),
        (
            PAYOUT_LIFECYCLE,
            "  async function settleUnansweredAppend(",
            "\n  }\n",
            0x6fbb_a289_46e5_2cc3,
        ),
        (
            PAYOUT_ROUTES,
            "function unconfirmedPayoutMessage(",
            "\n}\n",
            0x31e6_bb55_ee55_82dd,
        ),
        (
            PAYOUT_PRIMITIVES,
            "const PROVIDER_ATTEMPT_TTL_MS ",
            "\nexport function providerOperationByKind(",
            0xa8dd_c376_e8ce_911d,
        ),
        (
            PAYOUT_PRIMITIVES,
            "export function isTerminalProviderFailure(",
            "\n}\n",
            0xb921_3a61_e6af_d065,
        ),
        (
            PAYOUT_PRIMITIVES,
            "  async function claimProviderAttempt(",
            "\n  }\n",
            0x9e1e_1e05_70e3_4cab,
        ),
        (
            PAYOUT_PRIMITIVES,
            "  async function recordPayoutProviderReferences(",
            "\n  }\n",
            0xd0ac_4a6e_d28f_0bc9,
        ),
        (
            PAYOUT_QUERIES,
            "export type PayoutRequestIdempotencyRecord ",
            "\nexport async function recordSettlementProviderOperationPending(",
            0xb08f_44c4_88ed_29b8,
        ),
        (
            PAYOUT_POLICY,
            "export function assertPayoutAmountWithinPolicy(",
            "\n}\n",
            0x0193_1c11_9c56_489d,
        ),
        (
            PAYOUT,
            "export function planPayoutMonthRequest(",
            "\n}\n",
            0x50f2_3e4c_4043_24af,
        ),
        (
            WALLET_RUNTIME,
            "    async postEntry(params, context) {",
            "\n    },\n",
            0x0ab3_68c4_8916_b0e9,
        ),
        (
            PAYOUT_PRIMITIVES,
            "export function payoutReconciliationErrorCode(",
            "\n}\n",
            0xed91_fc61_2be2_fa1e,
        ),
        (
            PAYOUT_PRIMITIVES,
            "  async function readPlatformBalance(",
            "\n  }\n",
            0x189e_a856_2453_e2b0,
        ),
        (
            PAYOUT_QUERIES,
            "export async function listActivePayoutIdsInUtcMonth(",
            "\n}\n",
            0x4972_1adc_8b95_265c,
        ),
        (
            PAYOUT_POLICY,
            "export function quotePayoutFee(",
            "\nexport function capPayoutAmountToPolicy(",
            0x2a75_3877_7451_bce5,
        ),
        (
            PAYOUT_POLICY,
            "export function resolvePayoutAmountSelection(",
            "\n}\n",
            0x39e3_2bf5_18c0_367c,
        ),
        (
            PAYOUT,
            "export type PayoutMonthState ",
            "\nexport function planPayoutMonthRequest(",
            0x4dc4_32c9_52c3_2c98,
        ),
        (
            PAYOUT,
            "export function payoutMonthStreamId(",
            "",
            0x8d81_5675_dd45_e486,
        ),
        (
            SELLER_EMAIL,
            "export async function resolveCurrentActorPrimaryEmail(",
            "",
            0x3c05_92af_7fd2_59e7,
        ),
        (
            READINESS_ROUTES,
            "function accountManagementErrorBody(",
            "\n}\n",
            0x3dde_61ef_039b_3c6b,
        ),
        (
            READINESS_ROUTES,
            "async function contactEmailFromRequest(",
            "\n}\n",
            0x551b_67b9_af02_4c24,
        ),
        (
            READINESS_ROUTES,
            "  app.post(\"/payout-setup/embedded-session\"",
            "\n  return app;\n",
            0x2b04_160d_641f_9cdd,
        ),
        (
            READINESS_RUNTIME,
            "  function recentlyAuthenticated(",
            "\n  }\n",
            0x5586_68d1_a89a_1af4,
        ),
        (
            READINESS_RUNTIME,
            "    async createPayoutSetupSession(",
            "\n    async createHostedPayoutSetupLink(",
            0x89f8_ae8e_2d59_dec2,
        ),
        (
            READINESS_RUNTIME,
            "    async createPayoutAccountManagementSession(",
            "\n    async refreshProviderReadiness(",
            0xb49b_625f_05c3_cbb9,
        ),
        (
            STRIPE,
            "function expiresAtFromStripeTimestamp(",
            "\n}\n",
            0x649d_235b_753b_9c9e,
        ),
        (
            STRIPE,
            "  async function configureOnDemandPayouts(",
            "\n    async createPayoutSetupLink(",
            0x3e6c_9fc6_5a7c_2162,
        ),
        (
            READINESS_RUNTIME,
            "function readinessStatus(",
            "\nexport function createPayoutReadinessRuntime(",
            0x5a39_ac3c_e11c_392e,
        ),
        (
            READINESS_RUNTIME,
            "  async function ownRecordedReadiness(",
            "\n  }\n",
            0x0614_4b31_2bc3_0bd6,
        ),
        (
            DESTINATION,
            "function withoutStatus(",
            "",
            0x6735_8de5_68bb_07b2,
        ),
        (
            READINESS_RUNTIME,
            "  function payoutDestinationChange(",
            "\n  }\n",
            0xae4e_12dd_ae25_c9ce,
        ),
        (
            READINESS_RUNTIME,
            "  function askProvider(",
            "\n  return {\n    commandHandler,",
            0x4fb7_1bd7_273a_1eb9,
        ),
        (
            READINESS_COMMIT,
            "export function createPayoutReadinessCommit(",
            "",
            0xf85a_3371_142e_d757,
        ),
        (
            READINESS_RUNTIME,
            "    async refreshProviderReadiness(",
            "\n    async recordProviderReadinessFromWebhook(",
            0xba52_7e3a_8329_e15f,
        ),
        (
            READINESS_RUNTIME,
            "function setupFailureCategory(",
            "\n}\n",
            0x07ad_8a5c_452f_d003,
        ),
        (
            READINESS_DOMAIN,
            "export type PayoutReadinessRecordedEvent ",
            "",
            0x5190_5d0c_8fe4_0019,
        ),
        (
            PROVIDER_ERRORS,
            "export function classifySettlementProviderError(",
            "",
            0x1668_76de_0992_fd52,
        ),
        (
            STRIPE,
            "const OWNER_METADATA_KEY ",
            "\nfunction expiresAtFromStripeTimestamp(",
            0x5858_036d_efcf_0003,
        ),
        (
            STRIPE,
            "function providerFailureCategoryFromStripeError(",
            "\nexport function createStripeConnectMoneyMovementGateway(",
            0xa15f_b503_ec0a_19dc,
        ),
        (
            STRIPE,
            "  function createAccountsV1Strategy(",
            "\n  }\n",
            0x4667_7798_740b_b502,
        ),
        (
            STRIPE,
            "  function createAccountsV2Strategy(",
            "\n  }\n",
            0x5417_fd92_28d6_aff7,
        ),
        (
            STRIPE,
            "  async function retrieveOwnReadiness(",
            "\n  }\n",
            0xb372_7c7d_219d_852c,
        ),
        (
            STRIPE,
            "function stripeAdapterError(",
            "\n}\n",
            0x6b64_cf89_5de3_63a8,
        ),
        (
            PAYOUT_ROUTES,
            "function providerWebhookFailureResponse(",
            "\n}\n",
            0x35bb_538e_ba5a_f790,
        ),
        (
            PAYOUT_ROUTES,
            "export function createMoneyMovementWebhookRoutes(",
            "\n}\n",
            0x908a_655e_b64e_0a31,
        ),
        (
            PROVIDER_EVENTS,
            "function providerObjectReferenceFromEvent(",
            "\n}\n",
            0xcdbd_4b57_65ec_b416,
        ),
        (
            PROVIDER_EVENTS,
            "  async function getCommittedPayout(",
            "\n    async getProviderHealth() {",
            0xd18a_3023_76ca_d625,
        ),
        (
            PROVIDER_EVENTS,
            "    async processMoneyMovementWebhook(",
            "",
            0x5ee1_2980_8e40_5b4a,
        ),
        (
            PAYOUT_PRIMITIVES,
            "export function providerOperationByKind(",
            "\n}\n",
            0x45e3_677b_2c38_02a1,
        ),
        (
            PAYOUT_PRIMITIVES,
            "export function requirePayoutSnapshot(",
            "\n}\n",
            0x1d36_6b99_da83_f1a1,
        ),
        (
            PAYOUT_PRIMITIVES,
            "  async function closeAnsweredReviews(",
            "\n  async function commitPayoutFailure(",
            0xa73b_2b3d_d905_158d,
        ),
        (
            PAYOUT_PRIMITIVES,
            "  async function commitPayoutFailure(",
            "\n  }\n",
            0xd4da_35ec_435a_87c1,
        ),
        (
            PAYOUT_PRIMITIVES,
            "  async function returnPayoutTransfer(",
            "\n  }\n",
            0x9339_113a_62a6_2663,
        ),
        (
            PAYOUT_PRIMITIVES,
            "  async function failPayoutAndReverseWallet(",
            "\n  }\n",
            0xeb95_44bb_c437_4851,
        ),
        (
            PAYOUT_RECONCILIATION,
            "export function payoutRecordsDiffer(",
            "\n}\n",
            0x0049_6b42_772c_0ac3,
        ),
        (
            PAYOUT_RECONCILIATION,
            "export function reportsThisPayout(",
            "\n}\n",
            0x47db_7712_7eda_5994,
        ),
        (
            PAYOUT_QUERIES,
            "export async function getPayoutByProviderPayoutReference(",
            "\n}\n",
            0xebc1_5242_d64d_e500,
        ),
        (
            PAYOUT_QUERIES,
            "export async function getPayoutByProviderOperationReference(",
            "\n}\n",
            0x52a8_8975_8d57_e4b3,
        ),
        (
            READINESS_QUERIES,
            "export async function getPayoutReadinessByProviderReference(",
            "\n}\n",
            0x10fb_d1bd_fc5d_523d,
        ),
        (
            READINESS_RUNTIME,
            "  async function findCommittedPayoutReadinessByProviderReference(",
            "\n  }\n",
            0x31cf_59f6_4f32_ba2e,
        ),
        (
            READINESS_RUNTIME,
            "  function payoutDestinationNotice(",
            "\n  }\n",
            0x7457_1832_3474_20d3,
        ),
        (
            READINESS_RUNTIME,
            "    async recordProviderReadinessFromWebhook(",
            "\n    },\n",
            0x9c25_75b2_b63d_9b9c,
        ),
        (
            STRIPE,
            "function metadataValue(",
            "\n}\n",
            0xe2ca_d0f0_6a52_251c,
        ),
        (
            STRIPE,
            "function providerEventIdFromEvent(",
            "\nfunction providerFailureCategoryFromStripeError(",
            0xfda7_7c6a_a4e4_87b9,
        ),
        (
            STRIPE,
            "      handlesReadinessWebhook: isConnectedAccountEvent,",
            "\n",
            0x34c8_b5ca_619c_e0f9,
        ),
        (
            STRIPE,
            "      handlesReadinessWebhook: (eventType) =>\n",
            "\n    };\n",
            0x2347_4fd8_ecd2_ab58,
        ),
        (
            STRIPE,
            "    async parseMoneyMovementWebhook(",
            "\n    },\n",
            0x46e0_b69a_2812_6244,
        ),
        (STRIPE, "const HOUR_MS = ", "\n", 0xf01c_52c7_2a5b_5106),
        (
            STRIPE,
            "const CREATION_KEY_KEPT_MS",
            "\n};\n",
            0xf7f8_b5be_2e6d_53d5,
        ),
        (
            STRIPE,
            "    async ensurePayoutAccount(input) {\n      const readiness = await ensureOneAccount(",
            "\n    },\n",
            0x668c_7951_6247_e599,
        ),
        (
            STRIPE,
            "async function ensureOneAccount(",
            "\n}\n",
            0xbecc_e136_9bc0_02d7,
        ),
        (
            STRIPE,
            "async function findOwnersAccount(",
            "\n}\n",
            0x7d75_ae56_1480_606b,
        ),
        (
            STRIPE,
            "async function listOwnersAccounts(",
            "\n}\n",
            0xece7_7370_5afb_7d14,
        ),
        (
            STRIPE,
            "const ACCOUNT_LOOKUP_TIME_LIMIT_MS",
            "\n",
            0x0868_08ab_4a35_32f4,
        ),
        (
            STRIPE,
            "const ACCOUNT_LOOKUP_PAGE_LIMIT",
            "\n",
            0xab7b_d7b2_6e87_8e95,
        ),
        (
            TYPED_IDS,
            "export function typedUlidTime(",
            "\n}\n",
            0x6a47_d431_dfa7_577a,
        ),
        (
            STRIPE,
            "function reportedPayoutMoney(",
            "\n}\n",
            0xe8f9_e653_a37e_470c,
        ),
        (
            WIRE,
            "export function stripeEventOccurredAt(",
            "\n}\n",
            0xb64f_7801_ff11_bc4a,
        ),
        (
            WIRE,
            "function parseStripeWebhookEnvelope(",
            "\n}\n",
            0x6716_300b_6909_91d9,
        ),
        (
            PROVIDER_REFUSALS,
            "export class ProviderWebhookError ",
            "\nexport function providerFailureCategoryFromHttpStatus(",
            0x1e13_a611_c325_8c54,
        ),
        (
            INBOX,
            "export async function hasProcessedProviderWebhookEvent(",
            "",
            0x8fbf_bcbe_3b8b_da83,
        ),
        (
            OUTBOX,
            "    async enqueueNotification(input: EnqueueNotificationInput) {",
            "\n    },\n",
            0x030e_4eed_56ac_f110,
        ),
        (
            DELIVERIES,
            "export function createNotificationDeliveryId(",
            "\n}\n",
            0xab37_b5f3_6801_9ffb,
        ),
        (
            COUNTS,
            "export function recordProviderWebhookIngestion(",
            "\n}\n",
            0xdce2_7ef3_989d_232e,
        ),
        (
            COUNTS,
            "function boundedMetricLabel(",
            "\n}\n",
            0x52df_9c09_27c4_b53c,
        ),
        (
            PAYOUT_LIFECYCLE,
            "async function requireExistingPayout(",
            "\n}\n",
            0xf749_3fdf_8d53_5d2f,
        ),
        (
            PAYOUT_LIFECYCLE,
            "async function resolvePayoutBoundsPolicy(",
            "\ntype ResolvedPayoutFeePolicy ",
            0x185e_62a8_a1a7_803f,
        ),
        (
            PAYOUT_LIFECYCLE,
            "    listPayouts: (params) =>",
            "\n    async previewPayoutRequest(",
            0x8fa2_fc58_231f_72a2,
        ),
        (
            PAYOUT_RUNTIME,
            "export function toPayoutReconciliationJobStatus(",
            "\n}\n",
            0xea74_7af1_168a_de00,
        ),
        (
            PAYOUT_PRIMITIVES,
            "export function payoutAmounts(",
            "\n}\n",
            0xf4e2_b3b9_9e88_9362,
        ),
        (
            PAYOUT_QUERIES,
            "const payoutColumns =",
            "\nexport async function getPayoutByProviderPayoutReference(",
            0xbe2d_e465_d2b6_6d95,
        ),
        (
            PAYOUT_QUERIES,
            "const unsettledFailedPayout =",
            "\n  if (params.claimOwnerId) {",
            0xa639_aa5b_4b16_6c94,
        ),
        (
            PAYOUT_QUERIES,
            "export async function getPayout(",
            "\n}\n",
            0xdf61_0822_9e2b_887f,
        ),
        (
            PAYOUT_QUERIES,
            "export async function getAccountPayoutRiskSummary(",
            "\n}\n",
            0x52e0_e6be_c0a9_c570,
        ),
        (
            PAYOUT_QUERIES,
            "export async function listSettlementProviderIdempotencyKeys(",
            "\n}\n",
            0x4e41_982d_da55_8480,
        ),
        (
            PAYOUT_QUERIES,
            "export async function listSettlementReconciliationRuns(",
            "\n}\n",
            0xc716_d313_33d7_b113,
        ),
        (
            PAYOUT_SUMMARY,
            "export const PAYOUT_SUMMARY_HARD_CAP",
            "",
            0xb827_ad30_24a9_7565,
        ),
        (
            PAYOUT_OPERATIONS,
            "export const STALE_RECONCILIATION_AFTER_MINUTES",
            "",
            0x84c1_7caf_ed27_f87a,
        ),
        (
            SELLER_FAILURE,
            "const ownReasons",
            "",
            0x389d_38c0_dad3_966b,
        ),
        (
            PAYOUT_POLICY,
            "export function capPayoutAmountToPolicy(",
            "\n}\n",
            0xfa22_c003_42fe_24ba,
        ),
        (
            DURABLE_JOBS,
            "export function toDurableJobPublicSnapshot<",
            "\n}\n",
            0x1f55_e585_a726_27bf,
        ),
        (
            TYPED_ID,
            "export class TypedIdBoundaryDomainError",
            "\nexport function parseOptionalTypedIdBoundary<",
            0xf841_d33e_c084_a568,
        ),
        (
            WALLET_ROUTES,
            "function prepaidFundingCandidatesRequest(",
            "\n}\n",
            0x40ba_1396_0309_dc54,
        ),
        (
            WALLET_ROUTES,
            "async function operatorReason(",
            "\n/** A list of distinct ids",
            0xe666_a41c_0536_1844,
        ),
        (
            WALLET_ROUTES,
            "function requireKeptFactOperator(",
            "\nexport function createWalletRoutes(",
            0x5a18_ce17_2d7c_56a2,
        ),
        (
            WALLET_ROUTES,
            "app.get(\"/wallet/prepaid-funding-candidates\", async",
            "\n  });\n",
            0x6843_5f3e_180f_270e,
        ),
        (
            WALLET_ROUTES,
            "app.get(\"/wallet/prepaid-funding-candidates/:fundingId\"",
            "\n  });\n",
            0xdad6_6913_54ca_980c,
        ),
        (
            WALLET_ROUTES,
            "app.post(\"/wallet/prepaid/kept-facts/:eventId/set-aside\"",
            "\n  /**",
            0x6561_b74c_f4fd_5fb1,
        ),
        (
            WALLET_ROUTES,
            "app.get(\"/wallet/prepaid/accounts/:accountId\"",
            "\n  });\n",
            0xcaeb_77c2_df83_5d15,
        ),
        (
            WALLET_ROUTES,
            "app.post(\"/wallet/negative-balances/evaluate-collections\"",
            "\n  });\n",
            0x1d5f_d3ab_2a26_82ae,
        ),
        (
            WALLET_RUNTIME,
            "export const defaultNegativeBalancePolicy:",
            "\n};\n",
            0x755a_2e70_80be_b384,
        ),
        (
            WALLET_RUNTIME,
            "  async function loadPrepaidFundingLots(",
            "\n  }\n",
            0x6c7b_1af1_fcfc_ea7c,
        ),
        (
            WALLET_RUNTIME,
            "    async evaluateNegativeBalanceCollections(params, context) {",
            "\n    },\n",
            0x78c7_e3b0_9c16_4b49,
        ),
        (
            WALLET_RUNTIME,
            "    async setAsideKeptFundingFact(eventId, operator, context) {",
            "\n    getSpendableBalance,\n",
            0x07a3_f68e_6b05_3a37,
        ),
        (
            WALLET_RUNTIME,
            "    async getPrepaidBalance(accountId) {",
            "\n    projectors: [",
            0x8ab8_3519_2e10_44c9,
        ),
        (
            FUNDINGS,
            "export const PREPAID_FUNDING_CANDIDATES_PAGE_SIZE",
            "\n",
            0xb83f_0cba_40ce_282b,
        ),
        (FUNDINGS, "function candidates(", "", 0xc846_eb28_4c13_a1ca),
        (
            WALLET_ROUTES,
            "function foreignRefund(",
            "\n}\n",
            0xbe8e_710b_1dd0_eed0,
        ),
        (
            WALLET_ROUTES,
            "function operatorIds(",
            "\n}\n",
            0x4648_f5f5_79e4_0d12,
        ),
        (
            WALLET_ROUTES,
            "function fundingRefundRefusal(",
            "\n}\n",
            0x9e86_1451_fcf0_3420,
        ),
        (
            WALLET_ROUTES,
            "app.post(\"/wallet/prepaid/funding-refunds/:fundingId/:refundId/recheck\"",
            "\n  });\n",
            0xb91e_b76b_fdfe_8780,
        ),
        (
            WALLET_ROUTES,
            "app.post(\"/wallet/prepaid/funding-refunds/:fundingId/:refundId/settle-outside-refund\"",
            "\n  });\n",
            0x0161_4377_e535_8a9d,
        ),
        (
            WALLET_ROUTES,
            "app.post(\"/wallet/prepaid/funding-refund-attention/:fundingId/:index/acknowledge\"",
            "\n  });\n",
            0x4dfb_c774_fe01_abc3,
        ),
        (
            WALLET_ROUTES,
            "app.get(\"/wallet/prepaid/attention\"",
            "\n  });\n",
            0xcc7b_401b_9064_6927,
        ),
        (
            ATTENTION,
            "export async function readPrepaidAttention(",
            "",
            0xd3ee_5892_ae8d_074f,
        ),
        (
            WALLET_QUERIES,
            "export async function listOpenPrepaidItems(",
            "\n}\n",
            0xddfd_3ac8_3656_7f37,
        ),
        (
            REFUND_ATTENTION,
            "type OtherRefunds =",
            "\n/**\n * How many refund creations",
            0x7cf3_81c2_5153_757c,
        ),
        (
            PREPAID_SETTING,
            "export function isPrepaidBalanceEnabled(",
            "\n}\n",
            0xfbce_6b5d_51e6_3602,
        ),
        (
            KEPT,
            "export const KEPT_FACT_OPERATOR_HOLD_REASON",
            "\n",
            0x70f1_1c56_44de_158f,
        ),
        (
            KEPT,
            "export const KEPT_FACT_SET_ASIDE_MIN_ATTEMPTS",
            "\n",
            0x54bb_5bb5_de74_e3ba,
        ),
        (
            KEPT,
            "export function keptFactSetAsideRefusal(",
            "\n}\n",
            0xf09f_84ce_b80a_d283,
        ),
        (
            KEPT,
            "export function walletShowsFact(",
            "\n}\n",
            0x3718_e847_e497_6145,
        ),
        (
            KEPT,
            "    async find(eventId) {",
            "\n    },\n",
            0x514a_f670_ff0a_8837,
        ),
        (
            KEPT,
            "const KEPT_FACT_ACTION_COLUMNS",
            "\n\n",
            0x9a88_01e9_64e7_8bb0,
        ),
        (
            KEPT,
            "    async setAside(eventId, action) {",
            "\n    async hold(",
            0xdfe9_a21f_fcd0_d187,
        ),
        (
            WALLET_QUERIES,
            "export async function listNegativeBalanceCollectionsCandidates(",
            "\n}\n",
            0x1254_5105_c47d_6a95,
        ),
        (
            WALLET_QUERIES,
            "export async function hasLedgerEntry(",
            "\n}\n",
            0x55be_d342_8f80_a8f3,
        ),
        (
            HOLD_ROUTES,
            "app.post(\"/accounts/:accountId/payout-review-hold\"",
            "\n  return app;",
            0x0983_0887_ad45_901b,
        ),
        (
            HOLD_ROUTES,
            "function refusal(",
            "\n}\n",
            0x3ec7_8390_c2bc_e6f3,
        ),
        (
            SUPPORT_HOLD_ROUTES,
            "const refusals = {",
            "",
            0x0c9e_12d5_ef1c_8f46,
        ),
        (
            SUPPORT_HOLD_RUNTIME,
            "const MAX_COMMIT_ATTEMPTS = ",
            "",
            0x5ddd_dd79_4444_3a4c,
        ),
        (
            SUPPORT_HOLD,
            "export const SUPPORT_HOLD_RELEASE_REASON_MAX_LENGTH = ",
            "",
            0x61bb_8483_4f33_1850,
        ),
        (
            SUPPORT_HOLD_READS,
            "const ACCOUNT_HOLD_LIMIT = ",
            "",
            0x4d11_046e_7583_a8bd,
        ),
        (
            WORDS,
            "\"settlement.features.wallets.api.support.hold.changed\": ",
            " is required.\",\n",
            0xfbcd_a835_8932_3fa3,
        ),
        (
            PAYOUT_ROUTES,
            "app.post(\"/payouts/reconciliation/run\"",
            "\n  });\n",
            0xd540_ee27_ad81_7a41,
        ),
        (
            PAYOUT_PRIMITIVES,
            "export function payoutReconciliationJobProgress(",
            "\n}\n",
            0x7602_89da_03e9_e9e4,
        ),
        (
            PAYOUT_JOBS,
            "  const jobStore = createPostgresDurableJobStore<",
            "\n  async function processNextPayoutReconciliationWorkUnit(",
            0x0f8e_ca75_efcb_c698,
        ),
        (
            PAYOUT_JOBS,
            "    enqueuePayoutReconciliationJob: async (params, context) => {",
            "\n    },\n",
            0x6f49_57df_9170_1f14,
        ),
        (
            PAYOUT_QUERIES,
            "       OR ${unsettledFailedPayout}",
            "\n  );\n",
            0xb7e0_5dc4_aef6_5e0d,
        ),
        (
            DURABLE_JOBS,
            "  async function appendEvent(",
            "\n  async function updateAndAppend(",
            0x5769_cc7d_62da_3bfd,
        ),
        (
            DURABLE_JOBS,
            "    enqueue: async (input) => {",
            "\n    },\n",
            0x22fe_8d76_d8e2_9716,
        ),
        (
            WORK_UNITS,
            "    enqueue: async (input) => {",
            "\n    },\n",
            0x98e5_1529_830d_8456,
        ),
        (
            LABELS,
            "export async function activateMarketplaceLabelPostage(",
            "\n}\n",
            0x15bc_fae3_2ea0_b01b,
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

/// What is used of the limits is asked for in the same words, behind the same locks.
#[test]
fn a_request_is_counted_the_same_way() {
    let commit = ADJUSTMENT_COMMIT.replace('\r', "");
    assert!(commit.contains(&format!("const ACTIVITY_SQL = `{}`;", adjusting::ACTIVITY)));
    assert!(commit.contains(&format!("const LOCK_SQL = \"{}\";", adjusting::LOCK)));
    for (of, id) in [("account", "targetAccountId"), ("operator", "requestedBy")] {
        let lock = format!("[`{}${{{id}}}`]", adjusting::lock(of, ""));
        assert!(commit.contains(&lock), "{lock}");
    }
}

/// What waits for a person in Payments is asked for in Payments' own words.
#[test]
fn payments_is_asked_as_it_asks_itself() {
    let source = part(REFUND_ATTENTION, "const ITEMS = `", "`;\n");
    let mut asked = source.replacen("const ITEMS = `", "", 1);
    for (name, from) in [
        (
            "RETURNED_MONEY_UNKNOWN",
            "export const RETURNED_MONEY_UNKNOWN = ",
        ),
        (
            "RETURNED_MONEY_UNKNOWN_HOURS",
            "const RETURNED_MONEY_UNKNOWN_HOURS = ",
        ),
    ] {
        let value = part(REFUND_ATTENTION, from, ";\n").replacen(from, "", 1);
        asked = asked.replace(&format!("${{{name}}}"), value.trim_matches('"'));
    }
    assert_eq!(asked, attention::MATTERS);
    let named = format!("export const PREPAID_BALANCE_SETTING = \"{PREPAID_BALANCE}\";");
    assert!(PREPAID_SETTING.contains(&named));
}

const BASE: &str = "/api/settlement";

/// The function `api.ts` calls for the routes of each feature, and the file that has it.
const FEATURES: [(&str, &str); 9] = [
    ("createWalletRoutes", WALLET_ROUTES),
    ("createPayoutReviewHoldRoutes", HOLD_ROUTES),
    (
        "createSupportHoldOperatorReleaseRoutes",
        SUPPORT_HOLD_ROUTES,
    ),
    ("createWalletAdjustmentRoutes", ADJUSTMENT_ROUTES),
    ("createStagingProofCreditRoutes", CREDIT_ROUTES),
    ("createPayoutReadinessRoutes", READINESS_ROUTES),
    ("createPayoutRoutes", PAYOUT_ROUTES),
    ("createClearancePolicyRoutes", CLEARANCE_ROUTES),
    ("createPayoutBoundsPolicyRoutes", BOUNDS_ROUTES),
];

/// The routes that stay with the TypeScript API. README.md says why.
const LEFT: [&str; 2] = [
    "GET /wallet/staging-proof-credits/{accountId}",
    "POST /wallet/staging-proof-credits",
];

/// The routes a function registers, with their parameters as a rule writes them.
fn registered(code: &str, mount: &str) -> Vec<String> {
    let calls = code.split("\n  app.").skip(1);
    calls
        .filter_map(|call| {
            let (method, rest) = call.split_once("(\"")?;
            let is_method = ["get", "post", "put", "patch", "delete"].contains(&method);
            let (path, _) = is_method.then(|| rest.split_once('"').unwrap())?;
            let segments = path
                .split('/')
                .map(|segment| match segment.strip_prefix(':') {
                    Some(name) => format!("{{{name}}}"),
                    None => segment.to_owned(),
                });
            let path = segments.collect::<Vec<_>>().join("/");
            let method = method.to_uppercase();
            Some(format!("{method} {mount}{}", path.trim_end_matches('/')))
        })
        .collect()
}

/// A route the TypeScript gains must be moved here, or be left to it on purpose.
#[test]
fn every_route_is_here_or_is_left_to_typescript() {
    let api = part(API, "export function buildSettlementApi(", "\n}\n");
    let mut offered = registered(&api, "");
    for mounted in api.split("app.route(\"").skip(1) {
        let (mount, rest) = mounted.split_once("\", ").unwrap();
        let (function, _) = rest.split_once('(').unwrap();
        let mut features = FEATURES.iter();
        let (_, source) = features
            .find(|(name, _)| *name == function)
            .unwrap_or_else(|| panic!("{function} is not known here"));
        let code = part(source, &format!("export function {function}("), "\n}\n");
        offered.extend(registered(&code, mount.trim_end_matches('/')));
    }
    // Stripe's way in has a mount of its own.
    let mounts = MOUNTS.replace('\r', "");
    assert!(mounts.contains("mountPath: \"/api/settlement/provider\","));
    let webhooks = "export function createMoneyMovementWebhookRoutes(";
    let webhooks = part(PAYOUT_ROUTES, webhooks, "\n}\n");
    offered.extend(registered(&webhooks, "/provider"));
    let here = CONTEXT.mount.rules.iter().map(|rule| {
        let path = rule.path.strip_prefix(BASE).unwrap();
        format!("{} {path}", rule.method)
    });
    let mut told: Vec<String> = here.chain(LEFT.map(String::from)).collect();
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
    let rules = CONTEXT.mount.rules;
    let mut taken = Vec::new();
    for left in LEFT {
        let (method, path) = left.split_once(' ').unwrap();
        let path = format!("{BASE}{path}");
        if rules
            .iter()
            .any(|rule| rule.method == method && takes(rule.path, &path))
        {
            taken.push((method, path));
        }
    }
    let relayed = CONTEXT.mount.relayed.iter();
    let relayed = relayed.map(|one| (one.method.as_str(), one.path.to_owned()));
    assert_eq!(relayed.collect::<Vec<_>>(), taken);
}

#[test]
fn a_policy_is_declared_the_same_way() {
    for (policy, source, name) in [
        (
            Policy::Clearance.definition(),
            CLEARANCE_POLICY,
            "settlementClearancePolicy",
        ),
        (
            Policy::Bounds.definition(),
            PAYOUT_POLICY,
            "settlementPayoutBoundsPolicy",
        ),
        (
            Rules::Controls.definition(),
            ADJUSTMENT_CONTROLS,
            "walletAdjustmentControlsPolicy",
        ),
        (
            Rules::Limits.definition(),
            ADJUSTMENT_LIMITS,
            "walletAdjustmentLimitsPolicy",
        ),
    ] {
        let declared = part(source, &format!("export const {name}:"), "\n});\n");
        let Definition {
            context,
            key,
            schema,
            source,
        } = policy;
        for told in [key, context, schema] {
            assert!(declared.contains(&format!("\"{told}\",")), "{told}");
        }
        let named = format!(
            "createPolicyRuntime({{ eventStore, db, commitSourceContextName: \"{source}\" }})"
        );
        assert!(SERVICES.contains(&named), "{named}");
    }
    let proof = format!(
        "export const STAGING_PROOF_DOCUMENT = \"{}\";",
        policies::PROOF
    );
    assert!(PROOF.contains(&proof));
}

fn json(text: &str) -> Value {
    serde_json::from_str(text).unwrap()
}

fn list(value: &Value) -> &[Value] {
    value.as_array().unwrap()
}

/// What a read can wait for is what the workers run for the context, but for a projection that needs
/// a port only they have: the TypeScript API does not know it runs. None of it is applied inside a
/// request, which this host could not do.
#[test]
fn the_projections_are_those_the_workers_run() {
    let graph = json(WORKERS);
    let context = json(CONTEXT_JSON);
    let workers_only: Vec<&str> = list(&context["eventSubscriptions"])
        .iter()
        .filter(|of| !of["deferUntilHostPort"].is_null())
        .map(|of| of["projectionName"].as_str().unwrap())
        .collect();
    assert_eq!(workers_only, ["settlement-fulfillment-source-projection"]);
    let run: BTreeSet<[&str; 4]> = list(&graph["runners"])
        .iter()
        .filter(|runner| !workers_only.contains(&runner["projectionName"].as_str().unwrap()))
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
/// for every projection. A path it names with a parameter stands for the fixed ones beside it too.
#[test]
fn a_read_waits_for_the_tables_the_context_names() {
    let context = json(CONTEXT_JSON);
    let filled_by = |table: &Value| {
        let mut groups = list(&context["projectionGroups"]).iter();
        let group = groups.find(|group| list(&group["ownedTables"]).contains(table));
        group.unwrap()["projectionName"].as_str().unwrap()
    };
    let [mount, _providers] = list(&context["apiMounts"]) else {
        panic!("two mounts");
    };
    assert_eq!(mount["mountPath"], BASE);
    let named = list(&mount["readFreshnessRoutes"]);
    assert_eq!(named.len(), 2);
    for rule in CONTEXT.mount.rules {
        let path = rule.path.strip_prefix(BASE).unwrap();
        if rule.method != Method::GET {
            assert!(matches!(rule.waits, Waits::None), "{path}");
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
    // A long one is on a line of its own.
    let words = WORDS.replace('\r', "").replace(":\n    ", ": ");
    let said = |key: &str, told: &str| {
        let key = format!("\"settlement.features.{key}\": \"");
        assert_eq!(part(&words, &key, "\",\n"), format!("{key}{told}"));
    };
    for rule in CONTEXT.mount.rules {
        let Refusals {
            signed_out,
            forbidden,
        } = rule.refusals;
        let is_hold =
            rule.path.ends_with("/payout-review-hold") || rule.path.contains("/support-holds");
        if is_hold || rule.path == WEBHOOK {
            assert_eq!((signed_out, forbidden), (None, None));
            continue;
        }
        for route in [
            "payouts.api.payoutBoundsPolicyRoute",
            "payouts.api.route",
            "payoutReadiness.api.route",
            "wallets.api.clearancePolicyRoute",
            "wallets.api.route",
            "wallets.api.wallet-adjustment-route",
        ] {
            let required = format!("{route}.authentication.required");
            said(&required, signed_out.unwrap());
            said(&format!("{route}.forbidden"), forbidden.unwrap());
        }
    }
    for (key, told) in [
        ("payouts.api.route.payout.not.found", payouts::NO_PAYOUT),
        (
            "payouts.api.payoutRequest.destination.unavailable",
            request::UNCHECKED.1,
        ),
        ("payouts.api.route.job.not.found", operations::NO_JOB),
        (
            "payouts.api.payoutBoundsPolicyRoute.document.not.found",
            policies::NOT_FOUND,
        ),
        (
            "wallets.api.clearancePolicyRoute.document.not.found",
            policies::NOT_FOUND,
        ),
        (
            "wallets.api.route.wallet.adjustment.not.found",
            wallet::NO_ADJUSTMENT,
        ),
        (
            "wallets.api.route.prepaid.funding.not.found",
            prepaid::NO_FUNDING,
        ),
        (
            "wallets.api.route.prepaid.funding.candidates.changed",
            prepaid::CHANGED,
        ),
        (
            "wallets.api.route.prepaid.funding.candidates.invalid",
            prepaid::INVALID,
        ),
        (
            "wallets.api.wallet-adjustment-route.adjustment.not-found",
            wallet::NO_ADJUSTMENT,
        ),
        (
            "wallets.api.wallet-adjustment-route.account.not-found",
            adjustments::NO_ACCOUNT,
        ),
        ("wallets.api.operator.accounts.unread", memberships::UNREAD),
        (
            "wallets.api.payout.review.hold.own.account",
            holds::OWN_ACCOUNT,
        ),
    ] {
        said(key, told);
    }
    for (key, kept) in [
        ("not.found", Kept::NotFound),
        ("own.sale", Kept::OwnSale),
        ("accounts.unread", Kept::Unread),
        ("changed", Kept::Stale),
        ("ended", Kept::NotHeld),
        ("in.progress", Kept::InProgress),
    ] {
        let answer = kept.answer();
        let told = answer.body["error"]["message"].as_str().unwrap();
        said(&format!("wallets.api.support.hold.{key}"), told);
    }
    let step_up = format!(
        "\"settlement.features.wallets.api.wallet-adjustment-route.step.up.required\":\n    \"{}\",\n",
        adjusting::STEP_UP
    );
    assert!(WORDS.replace('\r', "").contains(&step_up));
    // A long one is on a line of its own.
    let words = MONEY_WORDS.replace('\r', "").replace(":\n    ", ": ");
    for (code, message) in payouts::REASONS.into_iter().chain(preview::REASONS) {
        let line = format!("\"{code}\": \"{message}\",\n");
        assert_eq!(words.matches(&line).count(), 1, "{code}");
    }
}
