import type { EventStoreContext } from "@chase-sets/event-core/storage";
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
import {
  recordMissedDisputeReports,
  type MissedDisputeReports,
} from "../../features/payments/api/missed-dispute-reports";
import { createPaymentRuntime } from "../../features/payments/api/runtime";
import {
  createPaymentTransactionRunner,
  createPaymentWebhookRunner,
} from "../../features/payments/api/webhook-transaction";
import { createCardDeclineStore } from "../../features/payments/api/card-decline-store";
import { createRefundRuntime } from "../../features/refunds/api/runtime";
import { createPaymentsOrderCancellationRefundEffectDecider } from "../../features/refunds/integrations/ordering/order-cancellation-refund-effect-projection";
import { createPaymentsSupportRefundEffectDecider } from "../../features/refunds/integrations/support/support-refund-effect-projection";
import {
  listOverdueWaitingRefundEffects,
  takeUpWaitingRefundEffects,
} from "../../features/refunds/integrations/refund-effect-waits";
import type { PaymentProcessorGateway, PaymentProcessorPublicConfig } from "@chase-sets/payment-processing";
import type { BalanceCreditResolver } from "../../features/payments/api/balance-credit-resolver";
import type { CheckoutProcessingFeePolicyResolver } from "../../features/payments/api/checkout-processing-fee-policy-resolver";
import type { ProviderWebhookTelemetry } from "@chase-sets/http/provider-errors";
import type { ProviderModeObservation } from "../../features/payments/api/contracts";
import type { ListingPhotoDelivery } from "../request-support/listing-evidence";
import {
  createWalletFundingRuntime,
  type PrepaidBalanceSwitch,
  type WalletFundingEligibilityResolver,
  type WalletFundingServices,
} from "../../features/wallet-funding/api/runtime";
import type { PrepaidRefundAuthority } from "../../features/wallet-funding/api/prepaid-refund-authority";
import { createPolicyRuntime } from "@chase-sets/platform-policy/runtime";
import { walletFundingAccountLimitsPolicy } from "../../features/wallet-funding/api/account-limits-policy";
import { walletFundingLimitsPolicy } from "../../features/wallet-funding/api/limits-policy";
import type { PrepaidHoldingsReader } from "../../features/wallet-funding/api/prepaid-holdings";
import { cardAuthenticationPolicy } from "../../features/payments/domain/card-authentication-policy";
import {
  createEvidenceWindowDisposition,
  type EvidenceWindowDispositionOptions,
} from "../../features/payments/api/evidence-window-disposition";

export type PaymentsServiceOptions = Readonly<{
  prepaidRefundAuthority?: PrepaidRefundAuthority;
  prepaidBalanceSwitch?: PrepaidBalanceSwitch;
  prepaidHoldings?: PrepaidHoldingsReader;
  walletFundingEligibilityResolver?: WalletFundingEligibilityResolver;
  evidenceWindowDisposition?: Pick<
    EvidenceWindowDispositionOptions,
    "authority" | "requestCapturedRemedy" | "crossCheck"
  >;
  evidenceWindowCorrelation?: import("@chase-sets/evidence-window-provider-write").ProviderWriteCorrelation;
  evidenceWindowProviderWrite?: import("@chase-sets/evidence-window-provider-write").EvidenceWindowProviderWrite;
  processorGateway?: PaymentProcessorGateway;
  balanceCreditResolver?: BalanceCreditResolver;
  checkoutProcessingFeePolicyResolver?: CheckoutProcessingFeePolicyResolver;
  notificationOutbox?: NotificationOutbox;
  webhookTelemetry?: ProviderWebhookTelemetry;
  providerModeObservation?: ProviderModeObservation;
  /** Where Listing photos are served from now, so order photo galleries follow the public photo URL rule. */
  listingPhotoDelivery?: ListingPhotoDelivery;
}>;

export type PaymentsServices = Readonly<{
  policies: ReturnType<typeof createPolicyRuntime>;
  walletFunding: WalletFundingServices;
  disposeEvidenceWindow: ReturnType<typeof createEvidenceWindowDisposition>;
  evidenceWindowCorrelation?: import("@chase-sets/evidence-window-provider-write").ProviderWriteCorrelation;
  payments: ReturnType<typeof createPaymentRuntime>;
  refunds: ReturnType<typeof createRefundRuntime>;
  /** Decides the refunds that waited on a read model, and says how many it looked at. */
  takeUpWaitingRefundDecisions: () => Promise<number>;
  /** Records the disputes whose webhook never arrived. Asks the processor once an hour. */
  recordMissedDisputeReports: (context: EventStoreContext, now?: Date) => Promise<MissedDisputeReports>;
  publicConfig: PaymentProcessorPublicConfig;
  projectors: readonly ProjectionHandlerSet[];
  pool: PgTransactionalPool;
  db: PgQueryable;
  providerModeObservation?: ProviderModeObservation;
}>;

function createMissingProcessorGateway(): PaymentProcessorGateway {
  const fail = () => {
    throw new Error("Payments requires a payment processor gateway for buyer payment and refund flows.");
  };

  return {
    getPublicConfiguration: () => ({
      processorName: "stripe",
      publishableKey: null,
      confirmationExperience: "processor-managed-form",
      dynamicPaymentMethods: true,
      sensitivePaymentDetailsHandledByProcessor: true,
    }),
    createCustomer: async () => fail(),
    createSetupSession: async () => fail(),
    retrieveSetupSessionResult: async () => fail(),
    cancelSetupSession: async () => fail(),
    retrieveSavedPaymentMethod: async () => fail(),
    detachSavedPaymentMethod: async () => fail(),
    createPaymentSession: async () => fail(),
    cancelPayment: async () => fail(),
    retrievePaymentResult: async () => fail(),
    closePayment: async () => fail(),
    createRefund: async () => fail(),
    submitDisputeEvidence: async () => fail(),
    parseWebhook: async () => fail(),
  };
}

export function createPaymentsServices(
  pool: PgTransactionalPool,
  options: PaymentsServiceOptions = {},
): PaymentsServices {
  const eventStore = createPostgresEventStore({
    pool,
    wakeNotifications: createEventStoreWakeNotificationConfigForSourceContext({ sourceContextName: "payments" }),
  });
  const checkpointStore = createPostgresProjectionStore({ db: pool });
  const db = pool as PgQueryable;
  const processorGateway = options.processorGateway ?? createMissingProcessorGateway();
  const notificationOutbox = options.notificationOutbox ?? createPostgresNotificationOutbox({ db });
  const policies = createPolicyRuntime({ eventStore, db });
  const walletFunding = createWalletFundingRuntime({
    eventStore,
    pool,
    processorGateway,
    prepaidRefundAuthority: options.prepaidRefundAuthority,
    prepaidBalanceSwitch: options.prepaidBalanceSwitch,
    prepaidHoldings: options.prepaidHoldings,
    walletFundingEligibilityResolver: options.walletFundingEligibilityResolver,
    checkoutProcessingFeePolicyResolver: options.checkoutProcessingFeePolicyResolver,
    resolveLimits: async () => (await policies.resolvePolicy(walletFundingLimitsPolicy)).value,
    resolveAccountLimits: async () => (await policies.resolvePolicy(walletFundingAccountLimitsPolicy)).value,
  });

  const runPaymentTransaction = createPaymentTransactionRunner(pool, eventStore);
  const refunds = createRefundRuntime({
    eventStore,
    checkpointStore,
    db,
    processorGateway,
    notificationOutbox,
    runPaymentTransaction,
    pool,
  });
  const refundEffectDeciders = [
    createPaymentsOrderCancellationRefundEffectDecider(db, refunds),
    createPaymentsSupportRefundEffectDecider(db, refunds),
  ];
  const payments = createPaymentRuntime({
    cardDeclineStore: createCardDeclineStore(pool),
    runWebhookTransaction: createPaymentWebhookRunner(pool, eventStore),
    runPaymentTransaction,
    walletFunding,
    evidenceWindowCorrelation: options.evidenceWindowCorrelation,
    evidenceWindowProviderWrite: options.evidenceWindowProviderWrite,
    eventStore,
    checkpointStore,
    db,
    processorGateway,
    balanceCreditResolver: options.balanceCreditResolver,
    checkoutProcessingFeePolicyResolver: options.checkoutProcessingFeePolicyResolver,
    resolveCardAuthenticationPolicy: async () => (await policies.resolvePolicy(cardAuthenticationPolicy)).value,
    notificationOutbox,
    webhookTelemetry: options.webhookTelemetry,
    listingPhotoDelivery: options.listingPhotoDelivery,
    refundEffectWaits: { listOverdue: () => listOverdueWaitingRefundEffects(db) },
  });

  return {
    policies,
    walletFunding,
    disposeEvidenceWindow: createEvidenceWindowDisposition({
      ...options.evidenceWindowDisposition,
      processorGateway,
      journal: options.evidenceWindowProviderWrite,
      providerModeObservation: options.providerModeObservation,
    }),
    payments,
    refunds,
    takeUpWaitingRefundDecisions: () => takeUpWaitingRefundEffects(pool, refundEffectDeciders),
    recordMissedDisputeReports: (context, now) =>
      recordMissedDisputeReports(
        {
          db,
          processorGateway,
          processReport: (foundReport, reportContext) => payments.processWebhook({ foundReport }, reportContext),
        },
        context,
        now,
      ),
    publicConfig: processorGateway.getPublicConfiguration(),
    projectors: [...payments.projectors, ...refunds.projectors, ...walletFunding.projectors, ...policies.projectors],
    evidenceWindowCorrelation: options.evidenceWindowCorrelation,
    pool,
    db,
    ...(options.providerModeObservation ? { providerModeObservation: options.providerModeObservation } : {}),
  };
}
