import {
  createPostgresEventStore,
  createPostgresProjectionStore,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { createEventStoreWakeNotificationConfigForSourceContext } from "@chase-sets/platform-runtime/source-context-wake-registry";
import type { ProjectionHandlerSet } from "@chase-sets/event-core/projector";
import type { NotificationOutbox } from "@chase-sets/outbound-messaging";
import { createPostgresNotificationOutbox } from "@chase-sets/notification-outbox";
import { createPolicyRuntime, type PolicyRuntime } from "@chase-sets/platform-policy/runtime";
import { createWalletRuntime } from "../../features/wallets/api/runtime";
import type { NegativeBalancePolicy } from "../../features/wallets/api/runtime";
import { createWalletAdjustmentRequestCommit } from "../../features/wallets/api/wallet-adjustment-request-commit";
import { createWalletAdjustmentRuntime } from "../../features/wallets/api/wallet-adjustment-runtime";
import { createStagingProofCreditRuntime } from "../../features/wallets/api/staging-proof-credit-runtime";
import { guardStagingProofPolicy } from "../../features/wallets/api/staging-proof-policy";
import type { DeploymentEnvironment } from "@chase-sets/platform-runtime/config-schema";
import { createProtectionCoverageRuntime } from "../../features/protection-coverage/api/protection-coverage-runtime";
import { createSupportHoldLifecycleRuntime } from "../../features/wallets/integrations/support-hold-lifecycle/support-hold-lifecycle-runtime";
import { createPayoutRuntime } from "../../features/payouts/api/runtime";
import { createPayoutReadinessCommit } from "../../features/payout-readiness/api/readiness-commit";
import { createPayoutReadinessRuntime } from "../../features/payout-readiness/api/runtime";
import { createLiabilityReconciliationRuntime } from "../../features/liability-reconciliation/api/runtime";
import { createAccountLinkageRuntime } from "../../features/wallets/api/account-linkage-runtime";
import { createPayoutReviewHoldRuntime } from "../../features/wallets/api/payout-review-hold-runtime";
import type { OperatorAccountsPort } from "../../features/wallets/api/operator-accounts";
import { createSupportHoldOperatorReleaseRuntime } from "../../features/wallets/api/support-hold-operator-release-runtime";
import type { CommittedManualPayoutReviewBadgeReader } from "../../features/wallets/integrations/account-risk-source/payout-review-hold-migration";
import type { MoneyMovementGateway } from "@chase-sets/money-movement";
import { createNoopSettlementOperationsRecorder, type SettlementOperationsRecorder } from "./operations";
import type { PayoutDestinationFrictionPolicy, SensitiveActionVerifier } from "../../features/payouts/api/runtime";
import type { ProviderWebhookTelemetry } from "@chase-sets/http/provider-errors";
import type { WalletFundingRefundAttentionPort } from "../../features/wallets/api/funding-refund-attention-port";
import type { ClosedAccountsPort } from "../../features/wallets/read-model/closed-account-balances";
import {
  validateMarketplaceLabelPostageActivation,
  type MarketplaceLabelPostageActivation,
} from "../../features/wallets/integrations/fulfillment-source/label-postage-policy";

export type SettlementHostPorts = Readonly<{
  deploymentEnvironment?: DeploymentEnvironment;
  evidenceWindowCorrelation?: import("@chase-sets/evidence-window-provider-write").ProviderWriteCorrelation;
  evidenceWindowProviderWrite?: import("@chase-sets/evidence-window-provider-write").EvidenceWindowProviderWrite;
  moneyMovementGateway?: MoneyMovementGateway;
  operationsRecorder?: SettlementOperationsRecorder;
  notificationOutbox?: NotificationOutbox;
  negativeBalancePolicy?: NegativeBalancePolicy;
  payoutDestinationFrictionPolicy?: Partial<PayoutDestinationFrictionPolicy>;
  /**
   * Payout **requests** only. Unwired, the payout-destination cooling window is
   * an unconditional block -- the friction it exists to apply. The embedded
   * account-management surface deliberately takes no verifier: it evaluates
   * Auth's recent-authentication fact instead, so no action carries two
   * competing step-up contracts.
   */
  sensitiveActionVerifier?: SensitiveActionVerifier;
  webhookTelemetry?: ProviderWebhookTelemetry;
  marketplaceLabelPostageActivation?: MarketplaceLabelPostageActivation;
  readCommittedManualPayoutReviewBadge?: CommittedManualPayoutReviewBadgeReader;
  /**
   * Payments' Wallet Funding Refunds that wait for a person, for the operator view of Prepaid
   * Balance, and Payments' answer to whether a failed refund may be returned to the balance.
   * Unbound, a refund failure fact waits and credits nothing.
   */
  walletFundingRefundAttention?: WalletFundingRefundAttentionPort;
  /** Identity's closed accounts, for Money Health's list of those whose wallet is not empty. Unbound, it says so. */
  closedAccounts?: ClosedAccountsPort;
  /**
   * Identity's accounts of a person, so that no operator holds, releases or adjusts money of their own.
   * Unbound, no hold is placed or released and no Wallet Adjustment is requested or decided.
   */
  operatorAccounts?: OperatorAccountsPort;
}>;

export type SettlementServices = Readonly<{
  wallets: ReturnType<typeof createWalletRuntime>;
  walletAdjustments: ReturnType<typeof createWalletAdjustmentRuntime>;
  stagingProofCredits: ReturnType<typeof createStagingProofCreditRuntime>;
  protectionCoverage: ReturnType<typeof createProtectionCoverageRuntime>;
  supportHoldLifecycle: ReturnType<typeof createSupportHoldLifecycleRuntime>;
  payouts: ReturnType<typeof createPayoutRuntime>;
  payoutReadiness: ReturnType<typeof createPayoutReadinessRuntime>;
  liabilityReconciliation: ReturnType<typeof createLiabilityReconciliationRuntime>;
  accountLinkage: ReturnType<typeof createAccountLinkageRuntime>;
  payoutReviewHold: ReturnType<typeof createPayoutReviewHoldRuntime>;
  supportHoldOperatorRelease: ReturnType<typeof createSupportHoldOperatorReleaseRuntime>;
  /** The shared platform-policy runtime, mounted for this context's `definePolicy` documents. */
  policies: PolicyRuntime;
  marketplaceLabelPostageActivation?: MarketplaceLabelPostageActivation;
  readCommittedManualPayoutReviewBadge?: CommittedManualPayoutReviewBadgeReader;
  walletFundingRefundAttention?: WalletFundingRefundAttentionPort;
  projectors: readonly ProjectionHandlerSet[];
  pool: PgTransactionalPool;
  db: PgQueryable;
}>;

function createMissingMoneyMovementGateway(): MoneyMovementGateway {
  const fail = () => {
    throw new Error(
      "Settlement requires a money movement gateway for payout setup, payout, and provider webhook flows.",
    );
  };

  return {
    providerName: "unconfigured",
    ensurePayoutAccount: async () => fail(),
    createPayoutSetupSession: async () => fail(),
    createPayoutAccountManagementSession: async () => fail(),
    createPayoutNotificationBannerSession: async () => fail(),
    createPayoutSetupLink: async () => fail(),
    refreshPayoutReadiness: async () => fail(),
    retrievePlatformBalance: async () => fail(),
    transferPlatformBalanceToConnectedAccount: async () => fail(),
    findPlatformTransferForPayout: async () => fail(),
    reversePlatformTransfer: async () => fail(),
    createConnectedAccountPayout: async () => fail(),
    findConnectedAccountPayoutForPayout: async () => fail(),
    retrieveConnectedAccountPayout: async () => fail(),
    parseMoneyMovementWebhook: async () => fail(),
  };
}

export function createSettlementServices(
  pool: PgTransactionalPool,
  ports: SettlementHostPorts = {},
): SettlementServices {
  const activation =
    ports.marketplaceLabelPostageActivation === undefined
      ? undefined
      : validateMarketplaceLabelPostageActivation(ports.marketplaceLabelPostageActivation);
  const eventStore = createPostgresEventStore({
    pool,
    wakeNotifications: createEventStoreWakeNotificationConfigForSourceContext({ sourceContextName: "settlement" }),
  });
  const checkpointStore = createPostgresProjectionStore({ db: pool });
  const db = pool as PgQueryable;
  const notificationOutbox = ports.notificationOutbox ?? createPostgresNotificationOutbox({ db });
  const moneyMovementGateway = ports.moneyMovementGateway ?? createMissingMoneyMovementGateway();
  const operationsRecorder = ports.operationsRecorder ?? createNoopSettlementOperationsRecorder();
  const policies = guardStagingProofPolicy(
    createPolicyRuntime({ eventStore, db, commitSourceContextName: "settlement" }),
  );
  const stagingProofCredits = createStagingProofCreditRuntime({
    eventStore,
    policies,
    deploymentEnvironment: ports.deploymentEnvironment,
  });
  const wallets = createWalletRuntime({
    eventStore,
    checkpointStore,
    db,
    policies,
    notificationOutbox,
    ...(ports.negativeBalancePolicy ? { negativeBalancePolicy: ports.negativeBalancePolicy } : {}),
  });
  const walletAdjustments = createWalletAdjustmentRuntime({
    eventStore,
    db,
    wallets,
    policies,
    commitRequest: createWalletAdjustmentRequestCommit({ pool, eventStore }),
    operatorAccounts: ports.operatorAccounts,
    operationsRecorder,
  });
  const protectionCoverage = createProtectionCoverageRuntime({ eventStore, db, operationsRecorder });
  const supportHoldLifecycle = createSupportHoldLifecycleRuntime({ eventStore });
  const payoutReadiness = createPayoutReadinessRuntime({
    evidenceWindowCorrelation: ports.evidenceWindowCorrelation,
    eventStore,
    checkpointStore,
    db,
    moneyMovementGateway,
    operationsRecorder,
    commit: createPayoutReadinessCommit({
      pool,
      eventStore,
      notificationOutboxOn: (transaction) =>
        ports.notificationOutbox ?? createPostgresNotificationOutbox({ db: transaction }),
    }),
    payoutDestinationFrictionPolicy: ports.payoutDestinationFrictionPolicy,
  });
  const payouts = createPayoutRuntime({
    eventStore,
    checkpointStore,
    db,
    wallets,
    payoutReadiness,
    moneyMovementGateway,
    operationsRecorder,
    notificationOutbox,
    policies,
    payoutDestinationFrictionPolicy: ports.payoutDestinationFrictionPolicy,
    sensitiveActionVerifier: ports.sensitiveActionVerifier,
    webhookTelemetry: ports.webhookTelemetry,
    closedAccounts: ports.closedAccounts,
  });
  const liabilityReconciliation = createLiabilityReconciliationRuntime({ db, moneyMovementGateway });
  const accountLinkage = createAccountLinkageRuntime({ eventStore, db, policies });
  const payoutReviewHold = createPayoutReviewHoldRuntime({ eventStore, operatorAccounts: ports.operatorAccounts });
  const supportHoldOperatorRelease = createSupportHoldOperatorReleaseRuntime({
    eventStore,
    db,
    operatorAccounts: ports.operatorAccounts,
  });

  return {
    wallets,
    stagingProofCredits,
    walletAdjustments,
    protectionCoverage,
    supportHoldLifecycle,
    payouts,
    payoutReadiness,
    liabilityReconciliation,
    accountLinkage,
    payoutReviewHold,
    supportHoldOperatorRelease,
    readCommittedManualPayoutReviewBadge: ports.readCommittedManualPayoutReviewBadge,
    policies,
    ...(activation === undefined ? {} : { marketplaceLabelPostageActivation: activation }),
    ...(ports.walletFundingRefundAttention ? { walletFundingRefundAttention: ports.walletFundingRefundAttention } : {}),
    projectors: [
      ...wallets.projectors,
      ...protectionCoverage.projectors,
      ...payoutReadiness.projectors,
      ...payouts.projectors,
      ...policies.projectors,
    ],
    pool,
    db,
  };
}
