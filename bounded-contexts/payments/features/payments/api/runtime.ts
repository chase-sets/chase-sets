import { createHash } from "node:crypto";
import { createAggregateCommandHandler } from "@chase-sets/event-core/aggregate-command-handler";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import type { CommandHandler } from "@chase-sets/event-core/command-handler";
import type { EventStore } from "@chase-sets/event-core/event-store";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import { createProjectionHandlerSet, type ProjectionHandlerSet } from "@chase-sets/event-core/projector";
import type { ProjectionCheckpointStore } from "@chase-sets/event-core/projector";
import type { EventStoreContext, StoredEvent } from "@chase-sets/event-core/storage";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { createNoopNotificationOutbox, type NotificationOutbox } from "@chase-sets/outbound-messaging";
import { t } from "@chase-sets/localization";
import { recordRateLimitExceeded } from "@chase-sets/http/rate-limit";
import { cardDeclineSurface, type CardDeclineStore } from "./card-decline-store";
import {
  ProviderAdapterError,
  type ProviderWebhookTelemetry,
  type ProviderWebhookTelemetryEvent,
} from "@chase-sets/http/provider-errors";
import {
  decideWebhookPayment,
  PaymentWebhookInvariant,
  PaymentWebhookTargetUnknown,
  paymentWebhookErrorFromUnknown,
  paymentWebhookFailureCause,
} from "./webhook-errors";
import {
  paymentLockKey,
  withPaymentLock,
  type PaymentTransaction,
  type PaymentTransactionRunner,
  type PaymentWebhookRunner,
  type PaymentWebhookResult,
} from "./webhook-transaction";
import { createId, type AccountId, type OrderId, type PaymentId } from "@chase-sets/primitives/typed-ids";
import { centsToMoneyAmount, moneyToCents, sumMoneyAmounts } from "@chase-sets/primitives/money";
import {
  addMoney,
  assert,
  compareMoney,
  isCapturedInFull,
  isForAnotherAmount,
  normalizeCurrencyCode,
  normalizeMoneyAmount,
  normalizeOrderIds,
  normalizeOptionalText,
  normalizeRequiredText,
  PaymentsDomainError,
  subtractMoney,
  type RefundId,
} from "../../../support/runtime-support/common";
import { checkoutAffordancePayloads } from "./checkout-affordances";
import { checkoutUnavailableReasonLabel } from "./reason-codes";
import { cardAuthenticationPolicy, type CardAuthenticationPolicyValue } from "../domain/card-authentication-policy";
import { isDeferredCheckoutPayment } from "../domain/deferred-checkout-payment";
import { isPaymentConfirmationTokenId } from "@chase-sets/payment-processing";
import type {
  AgenticProcessorPaymentInput,
  CreateProcessorPaymentInput,
  PaymentProcessorGateway,
  PaymentProcessorPublicConfig,
  PaymentProcessorWebhookEvent,
  ProcessorPaymentReconciliationResult,
  ProcessorWebhookEventKind,
} from "@chase-sets/payment-processing";
import type { BalanceCreditResolver } from "./balance-credit-resolver";
import { paymentDisputeAnswer, type PaymentDisputeAnswer } from "./payment-dispute-read";
import { lookUpNamedIntent, webhookKindsNamedByIntent } from "./webhook-intent-lookup";
import { retireFailedPaymentReservation, sweepPaymentCreationReservations } from "./reservation-sweep";
import {
  attachPaymentCreation,
  createPaymentCreationRecovery,
  creationReturnUrl,
  paymentAggregate,
  paymentCreationDescription,
  paymentCreationInput,
  SAVE_PAYMENT_CONSENT_TEXT,
  syntheticCreationDigest,
} from "./creation-recovery";
import type { WalletFundingServices } from "../../wallet-funding/api/runtime";
import { listPaymentOrderInputs, type PaymentOrderInputRow } from "../integrations/order-input/order-input-queries";
import type { ListingPhotoDelivery } from "../../../support/request-support/listing-evidence";
import {
  submitPaymentDisputeEvidence,
  type PaymentDisputeEvidenceSubmissionResult,
} from "../integrations/dispute-evidence/dispute-evidence-submission";
import {
  buildPaymentTransactionalEmailProjectionHandlers,
  PAYMENTS_PAYMENT_TRANSACTIONAL_EMAIL_PROJECTION,
} from "../integrations/transactional-email/transactional-email-projector";
import { buildPaymentProjectionHandlers } from "../read-model/projection";
import {
  assignSavedCheckoutInstrumentsToSetupGrant,
  getAccountPayment,
  getPaymentById,
  findPaymentIdByProcessorReference,
  getSavedCheckoutInstrument,
  getSavedCheckoutInstrumentByProviderReference,
  getProviderCustomer,
  getRevokedAgentGrant,
  getSavedCheckoutSetupSessionByProcessorReference,
  getSavedCheckoutSetupSessionBySetupReference,
  listSavedCheckoutInstrumentsForAgentGrant,
  listPaymentIdsForOrderDeadline,
  listPaymentProviderEvents,
  listPaymentProviderIdempotencyKeys,
  listPaymentProviderOperationsNeedingReconciliation,
  listParkedRefundEffectOperations,
  listUnconfirmedRefundEffectOperations,
  markRefundEffectOperationChecked,
  listPaymentsNeedingReconciliation,
  listSavedCheckoutInstruments,
  getPaymentAccountRiskSource,
  completeSavedCheckoutSetupSession,
  markSavedCheckoutInstrumentRemoved,
  removeSavedCheckoutInstrumentForAgentGrant,
  markPaymentCreationReservationInactive,
  restorePaymentCreationReservation,
  recordSavedCheckoutInstrumentAudit,
  recordRevokedAgentGrant,
  recordSavedCheckoutSetupSession,
  recordPaymentReconciliationRun,
  recordPaymentProviderIdempotencyKey,
  recordPaymentProviderOperationFailed,
  recordPaymentProviderOperationPending,
  recordPaymentProviderOperationSucceeded,
  completeRefundEffectOperation,
  releaseProviderOperationClaims,
  enqueueWebhookProviderOperation,
  reservePaymentCreation,
  claimPaymentCreations,
  failMarkedPaymentCreationReservation,
  lockMarkedPaymentCreationReservation,
  recordRequestPaymentCreationClaim,
  recordReservationHoldIntent,
  setSavedCheckoutInstrumentDefault,
  upsertProviderCustomer,
  upsertSavedCheckoutInstrument,
  getActivePaymentByOrderSet,
  activePaymentStatuses,
  getActivePaymentCreationReservationByOrderSet,
  getActivePaymentCreationReservationBySource,
  getPaymentBySource,
  paymentCreationOrderSetKey,
  type PaymentCreationReservationRow,
  type PaymentDetailRow,
  type PaymentAccountRiskSourceRow,
  type PaymentProviderEventRow,
  type PaymentProviderOperationRow,
  type SavedCheckoutInstrumentRow,
  type ProviderCustomerRow,
  type SavedCheckoutSetupSessionRow,
} from "../read-model/queries";
import {
  amountNotReturnedByLostDisputes,
  isOrderRefundedInFull,
  decidePayment,
  evolvePayment,
  initialPaymentState,
  type PaymentCommand,
  type PaymentDisputedEvent,
  type PaymentEvent,
  type PaymentState,
  type PaymentCreationAttempt,
  type PaymentCreationRecipe,
  type PaymentCreationRecordedEvent,
  type RecordPaymentCreationCommand,
  type SellerPayoutComponent,
} from "../domain/domain";
import {
  prepareRefund,
  refundAggregate,
  refundEffectOperationKey,
  requestedRefundProcessorAmount,
  submitRefundEffectOperation,
} from "../../refunds/api/runtime";
import {
  recordRefundEffectAtProcessor,
  refundFailedAtProcessor,
  refundIdOfEffectOperation,
} from "../../refunds/integrations/refund-effect-retry";
import type { WaitingRefundEffectAttention } from "../../refunds/integrations/refund-effect-waits";
import {
  fraudRefundOperationKey,
  revokedGrantDetachOperationKey,
  submitWebhookProviderOperation,
  tryWebhookProviderOperation,
} from "./webhook-effects";
import {
  MarketplaceCheckoutFeePolicyUnavailableError,
  marketplaceCheckoutFeePaymentMethodCategories,
  marketplaceCheckoutFeePolicy,
  normalizeMarketplaceCheckoutFeePaymentMethodCategory,
  quoteMarketplaceCheckoutFee,
  type MarketplaceCheckoutFeePaymentMethodCategory,
  type MarketplaceCheckoutFeePolicy,
  type MarketplaceCheckoutFeePolicyValue,
  type MarketplaceCheckoutFeeQuote,
} from "./marketplace-checkout-fee-policy";
import type { CheckoutProcessingFeePolicyResolver } from "./checkout-processing-fee-policy-resolver";

import {
  admitGovernedSetupInput,
  admitGovernedPaymentInput,
  ProviderWriteRefused,
  requireProviderWrite,
  type ProviderWriteWindow,
} from "@chase-sets/evidence-window-provider-write";

type PaymentRuntimeDeps = Readonly<{
  cardDeclineStore: CardDeclineStore;
  runWebhookTransaction: PaymentWebhookRunner;
  runPaymentTransaction: PaymentTransactionRunner;
  walletFunding?: WalletFundingServices;
  evidenceWindowCorrelation?: import("@chase-sets/evidence-window-provider-write").ProviderWriteCorrelation;
  evidenceWindowProviderWrite?: import("@chase-sets/evidence-window-provider-write").EvidenceWindowProviderWrite;
  eventStore: EventStore;
  checkpointStore: ProjectionCheckpointStore;
  db: PgQueryable;
  processorGateway: PaymentProcessorGateway;
  balanceCreditResolver?: BalanceCreditResolver;
  checkoutProcessingFeePolicyResolver?: CheckoutProcessingFeePolicyResolver;
  resolveCardAuthenticationPolicy?: () => Promise<CardAuthenticationPolicyValue>;
  notificationOutbox?: NotificationOutbox;
  webhookTelemetry?: ProviderWebhookTelemetry;
  /** Where Listing photos are served from now; absent leaves order photo galleries empty. */
  listingPhotoDelivery?: ListingPhotoDelivery;
  /**
   * Refund decisions that wait on a read model. Each reconciliation pass lists the ones that have
   * waited too long. A scheduled job of its own decides them.
   */
  refundEffectWaits?: Readonly<{
    listOverdue: () => Promise<
      Readonly<{ listed: readonly WaitingRefundEffectAttention[]; unlisted: WaitingRefundEffectAttention | null }>
    >;
  }>;
}>;

// A refund handed to the processor is normally reported back within moments. One still unreported
// after this long is looked up at the processor, a few each pass.
const UNCONFIRMED_REFUND_LOOKUP_AFTER_MS = 60 * 60 * 1000;
const UNCONFIRMED_REFUND_LOOKUPS_PER_PASS = 10;
// A refund the processor could not be asked about is listed once it has gone unreported this long.
const UNCONFIRMED_REFUND_UNANSWERED_AFTER_MS = 24 * 60 * 60 * 1000;

/**
 * Resolves the checkout processing-fee policy in effect at quote time from
 * the wired resolver, which answers an empty policy table with the policy's
 * own default, so an empty table never breaks the checkout hot path. With no
 * resolver wired there is no sanctioned value, and this refuses to quote.
 */
async function resolveMarketplaceCheckoutFeePolicy(
  deps: Pick<PaymentRuntimeDeps, "checkoutProcessingFeePolicyResolver">,
  at?: string,
): Promise<Readonly<{ value: MarketplaceCheckoutFeePolicyValue; effectiveFrom: string | null }>> {
  if (!deps.checkoutProcessingFeePolicyResolver) {
    throw new MarketplaceCheckoutFeePolicyUnavailableError();
  }

  const resolved = await deps.checkoutProcessingFeePolicyResolver.resolveCheckoutProcessingFeePolicy(
    at ? { at } : undefined,
  );
  return { value: resolved.value, effectiveFrom: resolved.effectiveFrom };
}

export class PaymentsRateLimitExceededError extends Error {
  readonly code = "rate_limited";
  constructor(
    readonly surface: string,
    readonly retryAfterSeconds: number,
  ) {
    super("Too many payment attempts. Please retry after the rate-limit window.");
    this.name = "PaymentsRateLimitExceededError";
  }
}

export class PaymentDeclineLimitUnavailableError extends Error {
  readonly code = "payment_decline_limit_unavailable";
  constructor() {
    super("Payment attempts are temporarily unavailable. Please retry later.");
    this.name = "PaymentDeclineLimitUnavailableError";
  }
}

async function enforceCardDeclineVelocity(store: CardDeclineStore, fingerprint: string | null | undefined) {
  if (!fingerprint?.trim()) return;
  let decision;
  try {
    decision = await store.check(fingerprint);
  } catch {
    throw new PaymentDeclineLimitUnavailableError();
  }
  if (decision) {
    recordRateLimitExceeded(cardDeclineSurface);
    throw new PaymentsRateLimitExceededError(cardDeclineSurface, decision.retryAfterSeconds);
  }
}

type CheckoutStatusResult = Readonly<{
  order_ids: readonly string[];
  currency_code: string;
  amount: string;
  marketplace_checkout_fee: MarketplaceCheckoutFeeQuote;
  payment_method_quotes: readonly MarketplaceCheckoutFeeQuote[];
  wallet_credit: Readonly<{
    requested_amount: string;
    applied_amount: string;
    external_amount: string;
  }>;
  can_start_payment: boolean;
  unavailable_reasons: readonly string[];
  unavailable_reason_details: readonly Readonly<{
    code: string;
    message: string;
  }>[];
}>;

type PaymentMethodCategory = MarketplaceCheckoutFeePaymentMethodCategory;
type SavedCheckoutInstrumentReadiness = "ready" | "setup-required" | "removed";
type SavedCheckoutConfirmationExperience = "trusted-payment-step" | "off-session-token";

type PaymentReconciliationAttentionItem = Readonly<{
  kind: "payment" | "provider-operation" | "creation-reservation" | "refund-effect";
  payment_id?: string | null;
  order_id?: string | null;
  operation_key?: string | null;
  processor_payment_reference?: string | null;
  provider_status?: string | null;
  reason: string;
}>;

type PaymentReconciliationResult = Readonly<{
  checked: number;
  repaired: number;
  attention: number;
  payment_ids: readonly string[];
  provider_operations_checked: number;
  provider_operations_resolved: number;
  attention_items: readonly PaymentReconciliationAttentionItem[];
}>;

type CheckoutAffordanceInstrument = Readonly<{
  instrumentId: string;
  paymentMethodCategory: PaymentMethodCategory;
  instrumentRiskClusterKey: string | null;
  displayLabel: string;
  confirmationExperience: SavedCheckoutConfirmationExperience;
  readiness: SavedCheckoutInstrumentReadiness;
  checkoutEligible: boolean;
  isDefault: boolean;
  removedAt: string | null;
  createdAt: string;
  updatedAt: string;
}>;

function instrumentRiskClusterKey(
  provider: string,
  paymentMethodCategory: PaymentMethodCategory,
  providerFingerprint: string | null | undefined,
) {
  if (!providerFingerprint || paymentMethodCategory === "platform-credit") {
    return null;
  }

  return `instrument:${createHash("sha256")
    .update(`${provider}:${paymentMethodCategory}:${providerFingerprint}`)
    .digest("hex")}`;
}

/** Webhooks that say how a payment went whose creation the processor's answer never settled. */
const attachingWebhookOutcomes: Partial<
  Record<ProcessorWebhookEventKind, ProcessorPaymentReconciliationResult["outcome"]>
> = {
  "payment-captured": "captured",
  "payment-authorized": "authorized",
  "payment-failed": "failed",
  "payment-cancelled": "cancelled",
};

function paymentCommandFromProviderResult(result: ProcessorPaymentReconciliationResult): PaymentCommand | null {
  switch (result.outcome) {
    case "captured":
      return {
        type: "RecordPaymentCapture",
        processorStatus: result.processorStatus,
        capturedAt: result.occurredAt,
      };
    case "failed":
      return {
        type: "RecordPaymentFailure",
        processorStatus: result.processorStatus,
        failureCode: result.failureCode ?? null,
        failureMessage: result.failureMessage ?? null,
        failedAt: result.occurredAt,
      };
    case "cancelled":
      return {
        type: "CancelPayment",
        cancelledAt: result.occurredAt,
      };
    case "authorized":
      return {
        type: "RecordPaymentAuthorization",
        processorStatus: result.processorStatus,
        authorizedAt: result.occurredAt,
      };
    case "pending":
    case "unknown":
      return null;
    default:
      assert(false, "Unhandled provider payment reconciliation outcome.");
  }
}

function providerResultMismatch(
  payment: PaymentDetailRow,
  result: ProcessorPaymentReconciliationResult,
): string | null {
  if (result.processorName !== payment.processor_name) {
    return "Provider returned a different processor name for the payment.";
  }
  if (result.processorPaymentReference !== payment.processor_payment_reference) {
    return "Provider returned a different payment reference for the payment.";
  }
  if (result.internalPaymentId && result.internalPaymentId !== payment.payment_id) {
    return "Provider metadata points at a different Payments payment id.";
  }
  return null;
}

/** Why a capture or a cancellation the processor reports cannot be recorded as this payment, if anything. */
function amountMismatch(payment: PaymentDetailRow, result: ProcessorPaymentReconciliationResult): string | null {
  const asked = { amount: payment.processor_amount, currencyCode: payment.currency_code };
  if (result.outcome === "cancelled" && isForAnotherAmount(result, asked)) {
    return "Provider reports a different amount or currency for the cancelled payment.";
  }
  if (result.outcome !== "captured") return null;
  // Once a capture is recorded, a refund or dispute follows its own events.
  if (!payment.captured_at && result.returnedMoney) {
    return "Provider returned some or all of the captured money before the capture was recorded.";
  }
  return isCapturedInFull(result, asked)
    ? null
    : "Provider reports a different captured amount or currency for the payment.";
}

const checkoutRecoverySource = "checkout-recovery";

function checkoutRecoveryReference(
  params: Readonly<{
    accountId: AccountId;
    orderIds: readonly OrderId[];
    currencyCode: string;
    requestedBalanceCreditAmount: string;
    paymentMethodCategory: string;
  }>,
) {
  return [
    params.accountId,
    [...params.orderIds].sort().join(","),
    params.currencyCode,
    params.requestedBalanceCreditAmount,
    params.paymentMethodCategory,
  ].join(":");
}

function paymentPublicOrigin(value: string | null | undefined) {
  if (!value?.trim()) return null;
  const url = new URL(value);
  assert(url.protocol === "https:" || url.protocol === "http:", "Payment return origin is invalid.");
  return url.origin;
}

function paymentCreationInProgress(buyerInline: boolean) {
  return new PaymentsDomainError(
    "Payment status is not yet known.",
    buyerInline ? "payment_start_ambiguous" : "payment_creation_in_progress",
  );
}

function paymentCreationRejected() {
  return new PaymentsDomainError("Payment creation was rejected.", "payment_creation_rejected");
}

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * The authenticity-check fee (m109) is frozen once, on the sole
 * order it applies to (single-seller only in v1), so summing it across a
 * payment's orders is a plain zero-default sum -- no `seller_net_amount`
 * fallback quirk like `sumFeeAmounts` applies, since a missing/zero value
 * here means "this order did not opt in," not "data is missing."
 */
function sumAuthenticityFeeAmounts(orders: readonly Readonly<{ authenticity_fee_amount?: string | null }>[]) {
  return sumMoneyAmounts(
    orders.map((order) =>
      normalizeMoneyAmount(order.authenticity_fee_amount ?? "0.00", {
        fieldName: "Authenticity check fee amount",
        allowZero: true,
      }),
    ),
  );
}

function sumOrderAmounts(orders: readonly Readonly<{ total_amount: string }>[]) {
  return sumMoneyAmounts(
    orders.map((order) =>
      normalizeMoneyAmount(order.total_amount, {
        fieldName: "Order total",
      }),
    ),
  );
}

function sumFeeAmounts(
  orders: readonly Readonly<{
    marketplace_sales_fee_amount: string;
    marketplace_checkout_fee_amount: string;
    seller_net_amount: string;
    seller_payout_amount: string;
  }>[],
  fieldName:
    | "marketplace_sales_fee_amount"
    | "marketplace_checkout_fee_amount"
    | "seller_net_amount"
    | "seller_payout_amount",
) {
  return sumMoneyAmounts(
    orders.map((order) =>
      normalizeMoneyAmount(order[fieldName] ?? order.seller_net_amount, {
        fieldName,
        allowZero: true,
      }),
    ),
  );
}

function buildSellerPayoutComponents(
  orders: readonly Readonly<{
    order_id: string;
    seller_account_id: string;
    marketplace_sales_fee_amount: string;
    marketplace_sales_fee_lines?: PaymentOrderInputRow["marketplace_sales_fee_lines"];
    seller_net_amount: string;
    seller_item_net_amount: string;
    shipping_allowance_amount: string;
    seller_shipping_payout_amount: string;
    protection_amount?: string;
    protection_allowance_amount?: string;
    protection_overage_amount?: string;
    seller_payout_amount: string;
  }>[],
): SellerPayoutComponent[] {
  return orders.flatMap((order) => {
    if (!order.seller_account_id) {
      return [];
    }
    return [
      {
        orderId: order.order_id as OrderId,
        sellerAccountId: order.seller_account_id as AccountId,
        marketplaceSalesFeeAmount: normalizeMoneyAmount(order.marketplace_sales_fee_amount, {
          fieldName: "Marketplace sales fee amount",
          allowZero: true,
        }),
        marketplaceSalesFeeLines: order.marketplace_sales_fee_lines ?? [],
        sellerItemNetAmount: normalizeMoneyAmount(order.seller_item_net_amount ?? order.seller_net_amount, {
          fieldName: "Seller item net amount",
          allowZero: true,
        }),
        shippingAllowanceAmount: normalizeMoneyAmount(order.shipping_allowance_amount ?? "0.00", {
          fieldName: "Shipping allowance amount",
          allowZero: true,
        }),
        sellerShippingPayoutAmount: normalizeMoneyAmount(
          order.seller_shipping_payout_amount ?? order.shipping_allowance_amount ?? "0.00",
          {
            fieldName: "Seller shipping payout amount",
            allowZero: true,
          },
        ),
        protectionAmount: normalizeMoneyAmount(order.protection_amount ?? "0.00", {
          fieldName: "Order protection amount",
          allowZero: true,
        }),
        protectionAllowanceAmount: normalizeMoneyAmount(order.protection_allowance_amount ?? "0.00", {
          fieldName: "Allowance-funded Order Protection amount",
          allowZero: true,
        }),
        protectionOverageAmount: normalizeMoneyAmount(order.protection_overage_amount ?? "0.00", {
          fieldName: "Overage-funded Order Protection amount",
          allowZero: true,
        }),
        sellerPayoutAmount: normalizeMoneyAmount(order.seller_payout_amount ?? order.seller_net_amount, {
          fieldName: "Seller payout amount",
          allowZero: true,
        }),
      },
    ];
  });
}

function isSameLiabilityShift(
  recorded: PaymentState["liabilityShiftOutcomes"][number],
  reported: NonNullable<ProcessorPaymentReconciliationResult["liabilityShiftOutcome"]>,
) {
  return (
    recorded.status === reported.status &&
    recorded.authenticationResult === normalizeOptionalText(reported.authenticationResult) &&
    recorded.radarRiskLevel === normalizeOptionalText(reported.radarRiskLevel) &&
    recorded.threeDSecureRequested === (reported.threeDSecureRequested ?? null)
  );
}

function fraudRefundId(providerEventId: string): RefundId {
  return `rfd_fraud_${providerEventId.replaceAll(/[^a-zA-Z0-9]+/g, "_").replaceAll(/^_+|_+$/g, "")}` as RefundId;
}

function buildOrderRefundCaps(
  orders: readonly Readonly<{
    order_id: string;
    total_amount: string;
  }>[],
  marketplaceCheckoutFeeAmount: string,
) {
  // Keep the shipped number-floor plus last-order-remainder schedule.
  // Canonical cents are at most 999999999999, so each narrowing is lossless.
  // Exact bigint proportional division would shift valid per-order caps.

  const validatedCheckoutFeeCents = moneyToCents(marketplaceCheckoutFeeAmount);
  const checkoutFeeCents = Number(validatedCheckoutFeeCents);
  const orderTotals = orders.map((order) => {
    const validatedOrderTotalCents = moneyToCents(order.total_amount);
    return {
      orderId: order.order_id as OrderId,
      totalCents: Number(validatedOrderTotalCents),
    };
  });
  const totalCents = orderTotals.reduce((sum, order) => sum + order.totalCents, 0);
  let allocatedCheckoutFeeCents = 0;

  return orderTotals.map((order, index) => {
    const checkoutFeeAllocation =
      checkoutFeeCents <= 0 || totalCents <= 0
        ? 0
        : index === orderTotals.length - 1
          ? checkoutFeeCents - allocatedCheckoutFeeCents
          : Math.floor((order.totalCents * checkoutFeeCents) / totalCents);
    allocatedCheckoutFeeCents += checkoutFeeAllocation;
    return {
      orderId: order.orderId,
      amount: centsToMoneyAmount(order.totalCents + checkoutFeeAllocation),
    };
  });
}

function buildMarketplaceRiskMetadata(
  sellerPayouts: readonly SellerPayoutComponent[],
  highSellerExposureAmount: string,
): Record<string, string | number | boolean> {
  const sellerAccountIds = [...new Set(sellerPayouts.map((payout) => payout.sellerAccountId))].sort();
  const maxSellerOrderAmount = sellerPayouts.reduce(
    (max, payout) => (compareMoney(payout.sellerPayoutAmount, max) > 0 ? payout.sellerPayoutAmount : max),
    "0.00",
  );

  return {
    seller_account_ids: sellerAccountIds.join(","),
    seller_account_count: sellerAccountIds.length,
    max_seller_order_amount: maxSellerOrderAmount,
    high_dollar_order: compareMoney(maxSellerOrderAmount, highSellerExposureAmount) >= 0,
    fulfillment_required: sellerPayouts.length > 0,
  };
}

type CardAuthenticationAssessment = Readonly<{
  requestThreeDSecure: "automatic" | "any";
  reasonCodes: readonly string[];
}>;

function buildCardAuthenticationAssessment(
  params: Readonly<{
    paymentMethodCategory: PaymentMethodCategory;
    processorAmount: string;
    highPaymentAmount: string;
    marketplaceRiskMetadata: Readonly<Record<string, string | number | boolean>>;
    accountRisk: PaymentAccountRiskSourceRow;
  }>,
): CardAuthenticationAssessment | null {
  if (params.paymentMethodCategory !== "card" || compareMoney(params.processorAmount, "0.00") <= 0) {
    return null;
  }

  const reasonCodes = [
    ...(params.accountRisk.stripe_fraud_flag ? ["stripe-fraud-flag"] : []),
    ...(params.accountRisk.stripe_review_open_count > 0 ? ["stripe-fraud-review-open"] : []),
    ...(params.accountRisk.manual_payout_review ? ["manual-payout-review"] : []),
    ...(params.accountRisk.source_incomplete ? ["account-risk-incomplete"] : []),
    ...(compareMoney(params.processorAmount, params.highPaymentAmount) >= 0 ? ["high-payment-amount"] : []),
    ...(params.marketplaceRiskMetadata.high_dollar_order === true ? ["high-dollar-seller-exposure"] : []),
  ];

  return {
    requestThreeDSecure: reasonCodes.length > 0 ? "any" : "automatic",
    reasonCodes,
  };
}

async function buildCheckoutStatusFromAmount(
  deps: Pick<PaymentRuntimeDeps, "balanceCreditResolver" | "checkoutProcessingFeePolicyResolver">,
  params: Readonly<{
    accountId: AccountId;
    buyerUserId: string;
    orderIds: readonly OrderId[];
    amount: string;
    currencyCode: string;
    requestedBalanceCreditAmount?: string | null;
    paymentMethodCategory?: string | null;
  }>,
): Promise<CheckoutStatusResult> {
  const amount = normalizeMoneyAmount(params.amount, {
    fieldName: "Checkout amount",
    allowZero: true,
  });
  const currencyCode = normalizeCurrencyCode(params.currencyCode);
  const requestedBalanceCreditAmount = normalizeMoneyAmount(params.requestedBalanceCreditAmount ?? "0.00", {
    fieldName: "Balance credit amount",
    allowZero: true,
  });
  const balanceCredit = deps.balanceCreditResolver
    ? await deps.balanceCreditResolver.resolveBalanceCredit({
        buyerAccountId: params.accountId,
        buyerUserId: params.buyerUserId,
        currencyCode,
        requestedAmount: requestedBalanceCreditAmount,
        orderTotalAmount: amount,
      })
    : {
        requestedAmount: requestedBalanceCreditAmount,
        appliedAmount: "0.00",
        remainingExternalAmount: amount,
      };
  const appliedAmount = normalizeMoneyAmount(balanceCredit.appliedAmount, {
    fieldName: "Balance credit amount",
    allowZero: true,
  });
  const externalAmount = normalizeMoneyAmount(
    balanceCredit.remainingExternalAmount || subtractMoney(amount, appliedAmount),
    {
      fieldName: "External payment amount",
      allowZero: true,
    },
  );
  const paymentMethodCategory = normalizeMarketplaceCheckoutFeePaymentMethodCategory(params.paymentMethodCategory);
  const checkoutProcessingFeePolicy = await resolveMarketplaceCheckoutFeePolicy(deps);
  const paymentMethodQuotes = marketplaceCheckoutFeePaymentMethodCategories.map((method) =>
    quoteMarketplaceCheckoutFee(
      {
        orderAmount: amount,
        externalBasisAmount: externalAmount,
        balanceCreditAmount: appliedAmount,
        paymentMethodCategory: method,
      },
      checkoutProcessingFeePolicy.value,
    ),
  );
  const marketplaceCheckoutFee =
    paymentMethodQuotes.find((quote) => quote.payment_method_category === paymentMethodCategory) ??
    paymentMethodQuotes[0]!;

  // A wallet-credit block never blocks payment outright -- the buyer can
  // still pay the full amount externally. It is only surfaced when the
  // buyer actually requested balance credit and the resolver withheld it
  // (e.g. active Terms of Service not yet accepted), so the UI can route
  // them to policy review without falsely marking checkout unpayable.
  const walletCreditUnavailableReasons =
    balanceCredit.blockedReason && compareMoney(requestedBalanceCreditAmount, "0.00") > 0
      ? [balanceCredit.blockedReason]
      : [];
  const unavailableReasons = [
    ...(compareMoney(amount, "0.00") > 0 ? [] : ["no-payable-order-balance"]),
    ...walletCreditUnavailableReasons,
  ];

  return {
    order_ids: params.orderIds,
    currency_code: currencyCode,
    amount,
    marketplace_checkout_fee: marketplaceCheckoutFee,
    payment_method_quotes: paymentMethodQuotes,
    wallet_credit: {
      requested_amount: balanceCredit.requestedAmount,
      applied_amount: appliedAmount,
      external_amount: externalAmount,
    },
    can_start_payment: compareMoney(amount, "0.00") > 0,
    unavailable_reasons: unavailableReasons,
    unavailable_reason_details: unavailableReasons.map((code) => ({
      code,
      message: checkoutUnavailableReasonLabel(code),
    })),
  };
}

async function loadAccountOrders(db: PgQueryable, orderIds: readonly OrderId[], accountId: AccountId) {
  const orders = await listPaymentOrderInputs(db, orderIds, accountId);
  const ordersById = new Map(orders.map((order) => [order.order_id, order]));

  for (const orderId of orderIds) {
    const order = ordersById.get(orderId);
    if (!order) {
      throw new PaymentsDomainError(`Order ${orderId} was not found.`, "order_input_not_ready");
    }
    if (order.status !== "pending-payment") {
      throw new PaymentsDomainError(
        `Order ${orderId} is not eligible for payment in status ${order.status}.`,
        order.status === "pending-reservation" ? "order_not_payment_ready" : "validation_failed",
      );
    }
  }

  return orders;
}

async function resolveSavedCheckoutInstrument(
  db: PgQueryable,
  params: Readonly<{
    accountId: AccountId;
    instrumentId?: string | null;
    paymentMethodCategory: PaymentMethodCategory;
  }>,
) {
  const instrumentId = params.instrumentId?.trim() || null;
  if (!instrumentId) {
    return null;
  }

  const instrument = await getSavedCheckoutInstrument(db, {
    accountId: params.accountId,
    instrumentId,
  });
  if (!instrument) {
    throw new PaymentsDomainError("Saved checkout instrument was not found for this account.");
  }
  if (instrument.readiness !== "ready") {
    throw new PaymentsDomainError("Saved checkout instrument is not ready for checkout.");
  }
  if (!instrument.provider_customer_reference?.trim() || !instrument.provider_reference?.trim()) {
    throw new PaymentsDomainError("Saved checkout instrument is not backed by a processor payment method.");
  }
  if (instrument.payment_method_category !== params.paymentMethodCategory) {
    throw new PaymentsDomainError("Saved checkout instrument does not match the selected payment method.");
  }

  return instrument;
}

/**
 * Saved Checkout Instrument Attempt: one private stream per caller attempt id. A closed `started`
 * fact is appended at `no_stream` before any processor call or write, and a closed `completed`
 * fact records the first receipt. Replays read this history and never re-send a processor write.
 */
export const SAVED_CHECKOUT_INSTRUMENT_ATTEMPT_STARTED = "payments.saved-checkout-instrument-attempt.started.v1";
export const SAVED_CHECKOUT_INSTRUMENT_ATTEMPT_COMPLETED = "payments.saved-checkout-instrument-attempt.completed.v1";
const SAVED_CHECKOUT_INSTRUMENT_ATTEMPT_MAX_EVENTS = 10;
const CANONICAL_ATTEMPT_UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

export type SavedCheckoutInstrumentAttemptKind = "setup" | "default" | "remove";
type SavedCheckoutInstrumentAttemptTarget = Readonly<{ setupReferenceId: string } | { instrumentId: string }>;
type SavedCheckoutInstrumentAttemptStarted = Readonly<{
  version: 1;
  kind: SavedCheckoutInstrumentAttemptKind;
  accountId: string;
  fingerprint: string;
}> &
  SavedCheckoutInstrumentAttemptTarget;
type SavedCheckoutInstrumentAttemptReceipt =
  | Readonly<{ setupReferenceId: string }>
  | Readonly<{ instrumentId: string; auditId: string | null }>;
type SavedCheckoutInstrumentAttemptHistory =
  | Readonly<{ state: "absent" }>
  | Readonly<{ state: "fresh" | "started"; started: SavedCheckoutInstrumentAttemptStarted }>
  | Readonly<{
      state: "completed";
      started: SavedCheckoutInstrumentAttemptStarted;
      receipt: SavedCheckoutInstrumentAttemptReceipt;
    }>;

function sha256Hex(value: string) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function savedCheckoutInstrumentAttemptUnconfirmed() {
  return new PaymentsDomainError(
    "The saved payment method request could not be confirmed. Check again with the same request.",
    "attempt_unconfirmed",
  );
}

function savedCheckoutInstrumentAttemptConflict() {
  return new PaymentsDomainError(
    "This saved payment method request id was already used for a different request.",
    "attempt_conflict",
  );
}

function requireSavedCheckoutInstrumentAttemptId(value: unknown) {
  if (typeof value !== "string" || !CANONICAL_ATTEMPT_UUID_V4.test(value)) {
    throw new PaymentsDomainError("A canonical UUIDv4 request id is required for saved payment method changes.");
  }
  return value;
}

/**
 * Effective request identity of one attempt. `returnUrl` is the normalized setup return URL (before
 * the `setupReferenceId` append); absent values are `null`.
 */
export function savedCheckoutInstrumentAttemptFingerprint(
  input: Readonly<{
    kind: SavedCheckoutInstrumentAttemptKind;
    accountId: string;
    agentGrantId?: string | null;
    instrumentId: string | null;
    uiMode: "hosted" | "embedded" | null;
    returnUrl: string | null;
  }>,
) {
  const actor = input.agentGrantId ? `grant:${input.agentGrantId}` : `account:${input.accountId}`;
  return sha256Hex(
    JSON.stringify([1, input.kind, input.accountId, actor, input.instrumentId, input.uiMode, input.returnUrl]),
  );
}

/**
 * WHATWG-normalized `origin + pathname + search` of the setup return URL: scheme and host
 * lowercased, default port and dot segments removed, empty query and fragment dropped; path case,
 * trailing slash, query order and escapes kept. The same string is the provider return URL.
 */
export function normalizeSavedCheckoutSetupReturnUrl(returnUrlBase?: string | null, returnUrlPath?: string | null) {
  const base = returnUrlBase?.trim().replace(/\/+$/, "") ?? "";
  const path = returnUrlPath?.trim() || "/account/payment-methods";
  try {
    const url = new URL(`${base}${path}`);
    if (
      !path.startsWith("/") ||
      path.startsWith("//") ||
      (url.protocol !== "https:" && url.protocol !== "http:") ||
      url.origin !== new URL(base).origin
    ) {
      throw new Error("return URL leaves its origin");
    }
    return `${url.origin}${url.pathname}${url.search}`;
  } catch {
    throw new PaymentsDomainError("Payment method setup return URL is invalid.");
  }
}

function processorAttemptFailure(error: unknown) {
  // The evidence-window journal decides these before any send (or records a definitive provider
  // refusal); every other processor failure may have reached the provider.
  return error instanceof ProviderWriteRefused &&
    !["write-unresolved", "stale-write-rejected", "storage-failed"].includes(error.code)
    ? error
    : savedCheckoutInstrumentAttemptUnconfirmed();
}

/**
 * Saved-instrument command boundary: validation, conflict and definitive refusals pass through; any
 * other (storage or transport) failure may follow a commit, so it becomes `attempt_unconfirmed` and
 * its raw text never reaches a caller, MCP result or REST response.
 */
async function closeSavedCheckoutInstrumentAttemptFailure<T>(command: () => Promise<T>): Promise<T> {
  try {
    return await command();
  } catch (error) {
    throw error instanceof PaymentsDomainError ? error : processorAttemptFailure(error);
  }
}

function hasExactKeys(value: Readonly<Record<string, unknown>>, keys: readonly string[]) {
  return Object.keys(value).sort().join() === [...keys].sort().join();
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function savedCheckoutInstrumentAttempt(
  eventStore: EventStore,
  input: Readonly<{
    accountId: AccountId;
    attemptId: string;
    kind: SavedCheckoutInstrumentAttemptKind;
    fingerprint: string;
    /** The requested instrument of a default or remove; setup mints its target, so `null`. */
    instrumentId: string | null;
    context: EventStoreContext;
  }>,
) {
  const { accountId, kind, fingerprint } = input;
  const streamId = `payments.saved-checkout-instrument-attempt-${sha256Hex(JSON.stringify([accountId, input.attemptId]))}`;
  const auditId = `audit_${kind}_${sha256Hex(JSON.stringify([streamId, fingerprint]))}`;
  const context: EventStoreContext = { ...input.context, audit: { ...input.context.audit, forAccountId: accountId } };
  const targetKey = kind === "setup" ? "setupReferenceId" : "instrumentId";
  const ownEvent = (event: StoredEvent, eventType: string, streamVersion: number) =>
    event.eventType === eventType &&
    event.streamVersion === streamVersion &&
    event.tenantId === context.tenantId &&
    event.forAccountId === accountId;

  function parseStarted(event: StoredEvent): SavedCheckoutInstrumentAttemptStarted | null {
    const payload = event.payload as Record<string, unknown>;
    if (
      !ownEvent(event, SAVED_CHECKOUT_INSTRUMENT_ATTEMPT_STARTED, 1) ||
      !["setup", "default", "remove"].includes(String(payload.kind)) ||
      !hasExactKeys(payload, [
        "version",
        "kind",
        "accountId",
        payload.kind === "setup" ? "setupReferenceId" : "instrumentId",
        "fingerprint",
      ]) ||
      payload.version !== 1 ||
      payload.accountId !== accountId ||
      !isNonEmptyString(payload.setupReferenceId ?? payload.instrumentId) ||
      typeof payload.fingerprint !== "string" ||
      !SHA256_HEX.test(payload.fingerprint)
    ) {
      return null;
    }
    return payload as SavedCheckoutInstrumentAttemptStarted;
  }

  function parseReceipt(
    event: StoredEvent,
    started: SavedCheckoutInstrumentAttemptStarted,
  ): SavedCheckoutInstrumentAttemptReceipt | null {
    const payload = event.payload as Record<string, unknown>;
    const target = (started as Record<string, unknown>)[targetKey];
    if (
      !ownEvent(event, SAVED_CHECKOUT_INSTRUMENT_ATTEMPT_COMPLETED, 2) ||
      payload.version !== 1 ||
      payload.kind !== kind ||
      payload[targetKey] !== target
    ) {
      return null;
    }
    if (kind === "setup") {
      return hasExactKeys(payload, ["version", "kind", "setupReferenceId"])
        ? { setupReferenceId: target as string }
        : null;
    }
    return hasExactKeys(payload, ["version", "kind", "instrumentId", "auditId"]) &&
      (payload.auditId === auditId || (kind === "remove" && payload.auditId === null))
      ? { instrumentId: target as string, auditId: payload.auditId as string | null }
      : null;
  }

  /** Reads the complete history; a transaction passes its own `store` so the read joins its lock. */
  async function read(store: EventStore = eventStore): Promise<SavedCheckoutInstrumentAttemptHistory> {
    let events: readonly StoredEvent[];
    try {
      events = await readCompleteStream(store, {
        streamId,
        maxEvents: SAVED_CHECKOUT_INSTRUMENT_ATTEMPT_MAX_EVENTS,
      });
    } catch {
      throw savedCheckoutInstrumentAttemptUnconfirmed();
    }
    if (events.length === 0) return { state: "absent" };
    const started = parseStarted(events[0]!);
    if (!started || events.length > 2) throw savedCheckoutInstrumentAttemptUnconfirmed();
    if (started.fingerprint !== fingerprint) throw savedCheckoutInstrumentAttemptConflict();
    // Equal fingerprints always share a kind and a requested instrument; anything else is a
    // poisoned history, refused before its retained target is used.
    if (
      started.kind !== kind ||
      (kind !== "setup" && (started as Record<string, unknown>).instrumentId !== input.instrumentId)
    ) {
      throw savedCheckoutInstrumentAttemptUnconfirmed();
    }
    if (events.length === 1) return { state: "started", started };
    const receipt = parseReceipt(events[1]!, started);
    if (!receipt) throw savedCheckoutInstrumentAttemptUnconfirmed();
    return { state: "completed", started, receipt };
  }

  return {
    auditId,
    streamId,
    read,
    /** Appends `started` at `no_stream`; a concurrent first append yields the winner's history. */
    async start(target: SavedCheckoutInstrumentAttemptTarget): Promise<SavedCheckoutInstrumentAttemptHistory> {
      const started = { version: 1, kind, accountId, ...target, fingerprint } as SavedCheckoutInstrumentAttemptStarted;
      try {
        await eventStore.appendToStream({
          streamId,
          expectedVersion: "no_stream",
          context,
          events: [{ eventType: SAVED_CHECKOUT_INSTRUMENT_ATTEMPT_STARTED, payload: started }],
        });
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "concurrency_conflict")) throw error;
        const history = await read();
        if (history.state === "absent") throw savedCheckoutInstrumentAttemptUnconfirmed();
        return history;
      }
      return { state: "fresh", started };
    },
    /** Appends the first receipt; a concurrent completion of the same attempt is accepted. */
    async complete(receipt: SavedCheckoutInstrumentAttemptReceipt, store: EventStore = eventStore) {
      try {
        await store.appendToStream({
          streamId,
          expectedVersion: 1,
          context,
          events: [
            { eventType: SAVED_CHECKOUT_INSTRUMENT_ATTEMPT_COMPLETED, payload: { version: 1, kind, ...receipt } },
          ],
        });
      } catch {
        if ((await read(store)).state !== "completed") throw savedCheckoutInstrumentAttemptUnconfirmed();
      }
    },
  };
}

function savedInstrumentIdForProviderReference(providerReference: string) {
  return `sci_${providerReference.replaceAll(/[^a-zA-Z0-9]+/g, "_").replaceAll(/^_+|_+$/g, "")}`;
}

async function ensureProviderCustomer(
  deps: Pick<
    PaymentRuntimeDeps,
    "db" | "processorGateway" | "evidenceWindowCorrelation" | "evidenceWindowProviderWrite"
  >,
  params: Readonly<{
    accountId: AccountId;
    displayName?: string | null;
    email?: string | null;
    evidenceWindow?: ProviderWriteWindow | null;
  }>,
): Promise<ProviderCustomerRow> {
  const window =
    params.evidenceWindow === null
      ? null
      : (params.evidenceWindow ?? (await deps.evidenceWindowCorrelation?.currentOpenWindow()));
  const providerName = deps.processorGateway.getPublicConfiguration().processorName;
  const existing = await getProviderCustomer(deps.db, {
    accountId: params.accountId,
    provider: providerName,
  });
  if (existing) {
    if (window) {
      if (!deps.evidenceWindowProviderWrite) throw new ProviderWriteRefused("window-ineligible");
      requireProviderWrite(
        await deps.evidenceWindowProviderWrite.observeCustomerReuse({
          windowId: window.windowId,
          ownerAccountId: params.accountId,
          providerReference: existing.provider_customer_reference,
          retentionSeconds: 3600,
        }),
      );
    }
    return existing;
  }

  const created = await deps.processorGateway.createCustomer({
    ...(params.evidenceWindow !== undefined || deps.evidenceWindowCorrelation
      ? { evidenceWindow: window ?? null }
      : {}),
    accountId: params.accountId,
    displayName: params.displayName ?? `Chase Sets account ${params.accountId}`,
    email: params.email ?? null,
    idempotencyKey: `payments:account:${params.accountId}:${providerName}:customer`,
  });

  return upsertProviderCustomer(deps.db, {
    accountId: params.accountId,
    provider: created.processorName,
    providerCustomerReference: created.providerCustomerReference,
    displayName: params.displayName ?? null,
    email: params.email ?? null,
  });
}

// Callers run this in a transaction that holds the account's lock, so the grant read and the stored
// method are one unit against a revocation, which records the grant under the same lock.
async function persistProcessorSavedPaymentMethod(
  deps: Pick<PaymentRuntimeDeps, "db">,
  params: Readonly<{
    accountId: AccountId;
    providerCustomerReference: string;
    savedPaymentMethod: NonNullable<Awaited<ReturnType<PaymentProcessorGateway["retrieveSavedPaymentMethod"]>>>;
    agentGrantId?: string | null;
    consentId?: string | null;
    consentText?: string | null;
    isDefault?: boolean;
    auditAction: string;
  }>,
) {
  const existingInstruments = await listSavedCheckoutInstruments(deps.db, params.accountId);
  const activeExistingInstruments = existingInstruments.filter(
    (instrument) =>
      instrument.readiness !== "removed" &&
      instrument.provider_reference !== params.savedPaymentMethod.providerReference,
  );
  const existingInstrument = existingInstruments.find(
    (instrument) => instrument.provider_reference === params.savedPaymentMethod.providerReference,
  );
  const agentGrantId = params.agentGrantId ?? existingInstrument?.agent_grant_id ?? null;
  const revokedGrant =
    agentGrantId && (await getRevokedAgentGrant(deps.db, { accountId: params.accountId, agentGrantId }));
  if (revokedGrant && agentGrantId) {
    const instrument = await upsertSavedCheckoutInstrument(deps.db, {
      instrumentId:
        existingInstrument?.instrument_id ??
        savedInstrumentIdForProviderReference(params.savedPaymentMethod.providerReference),
      accountId: params.accountId,
      agentGrantId,
      paymentMethodCategory: params.savedPaymentMethod.paymentMethodCategory,
      provider: params.savedPaymentMethod.processorName,
      providerCustomerReference:
        params.savedPaymentMethod.providerCustomerReference ?? params.providerCustomerReference,
      providerReference: params.savedPaymentMethod.providerReference,
      providerFingerprint: params.savedPaymentMethod.paymentMethodFingerprint ?? null,
      displayLabel: params.savedPaymentMethod.displayLabel,
      confirmationExperience: "off-session-token",
      readiness: "removed",
      allowRedisplay: params.savedPaymentMethod.allowRedisplay,
      consentId: params.consentId ?? null,
      consentText: params.consentText ?? null,
      isDefault: false,
      removedAt: revokedGrant.revoked_at,
      timestamp: revokedGrant.revoked_at,
    });
    await recordSavedCheckoutInstrumentAudit(deps.db, {
      auditId: `audit_agent_grant_revoked_${agentGrantId}_${instrument.instrument_id}`,
      instrumentId: instrument.instrument_id,
      accountId: params.accountId,
      action: "agent-grant-revoked",
      reason: agentGrantId,
      performedByAccountId: params.accountId,
      createdAt: revokedGrant.revoked_at,
    });
    const operationKey = await enqueueWebhookProviderOperation(deps.db, {
      key: revokedGrantDetachOperationKey(params.savedPaymentMethod.providerReference),
      kind: "revoked-grant-detach",
      providerName: params.savedPaymentMethod.processorName,
      accountId: params.accountId,
      targetReference: params.savedPaymentMethod.providerReference,
    });
    return { instrument, operationKey };
  }
  const shouldBecomeDefault =
    params.isDefault === true && (existingInstrument?.is_default === true || activeExistingInstruments.length === 0);

  const instrument = await upsertSavedCheckoutInstrument(deps.db, {
    instrumentId: savedInstrumentIdForProviderReference(params.savedPaymentMethod.providerReference),
    accountId: params.accountId,
    agentGrantId,
    paymentMethodCategory: params.savedPaymentMethod.paymentMethodCategory,
    provider: params.savedPaymentMethod.processorName,
    providerCustomerReference: params.savedPaymentMethod.providerCustomerReference ?? params.providerCustomerReference,
    providerReference: params.savedPaymentMethod.providerReference,
    providerFingerprint: params.savedPaymentMethod.paymentMethodFingerprint ?? null,
    displayLabel: params.savedPaymentMethod.displayLabel,
    confirmationExperience: "off-session-token",
    readiness: params.savedPaymentMethod.removed ? "removed" : params.savedPaymentMethod.readiness,
    allowRedisplay: params.savedPaymentMethod.allowRedisplay,
    consentId: params.consentId ?? null,
    consentText: params.consentText ?? null,
    isDefault: shouldBecomeDefault,
    removedAt: params.savedPaymentMethod.removed ? new Date().toISOString() : null,
  });
  await recordSavedCheckoutInstrumentAudit(deps.db, {
    auditId: createId("audit"),
    instrumentId: instrument.instrument_id,
    accountId: params.accountId,
    action: params.auditAction,
    reason: params.consentId ?? null,
    performedByAccountId: params.accountId,
  });
  return { instrument, operationKey: null };
}

const sellerPaymentFields = [
  "marketplace_sales_fee_amount",
  "seller_net_amount",
  "seller_payout_amount",
  "seller_payouts",
] as const satisfies readonly (keyof PaymentDetailRow)[];

const riskPaymentFields = [
  "three_d_secure_request",
  "three_d_secure_reason_codes",
  "liability_shift_status",
  "liability_shift_authentication_result",
  "liability_shift_radar_risk_level",
  "liability_shift_recorded_at",
] as const satisfies readonly (keyof PaymentDetailRow)[];

type PaymentAnswerFields = Readonly<{
  processor_publishable_key: string | null;
  provider_events: readonly PaymentProviderEventRow[];
}>;

export type StartedPaymentRow = Omit<PaymentDetailRow, (typeof riskPaymentFields)[number]> & PaymentAnswerFields;

/** What the processor waits for the buyer to do. Only in a read that asked the processor, and only while it waits. */
export type BuyerPaymentAction = Readonly<{
  kind: "confirm-bank-deposits";
  deposit_type: "amounts" | "descriptor-code";
  arrives_at: string | null;
  url: string;
}>;

export type BuyerPaymentRow = Omit<StartedPaymentRow, (typeof sellerPaymentFields)[number]> &
  Readonly<{ buyer_action?: BuyerPaymentAction }> &
  Partial<PaymentDisputeAnswer>;

function withoutFields(payment: object, fields: readonly string[]) {
  return Object.fromEntries(Object.entries(payment).filter(([field]) => !fields.includes(field)));
}

/** A payment as its buyer reads it, without the seller's money and our own risk checks. */
export function buyerPayment(payment: BuyerPaymentRow) {
  return withoutFields(payment, [...sellerPaymentFields, ...riskPaymentFields]) as BuyerPaymentRow;
}

/** A payment as its start answers it. An earlier release of Checkout still requires the seller's money here. */
export function startedPayment(payment: StartedPaymentRow) {
  return withoutFields(payment, riskPaymentFields) as StartedPaymentRow;
}

export type PaymentServices = Readonly<{
  commandHandler: CommandHandler<PaymentCommand, PaymentState, PaymentEvent>;
  createAccountPayment: (
    params: Readonly<{
      accountId: AccountId;
      isGuestCheckout?: boolean;
      orderIds: readonly OrderId[];
      currencyCode?: string;
      sourceContext?: string | null;
      sourceReferenceId?: string | null;
      requestedBalanceCreditAmount?: string | null;
      paymentMethodCategory?: string | null;
      marketplaceCheckoutFeeQuoteFingerprint?: string | null;
      confirmationTokenId?: string | null;
      savedCheckoutInstrumentId?: string | null;
      savePaymentMethodForFuture?: boolean;
      returnUrlBase?: string | null;
      returnUrlPath?: string | null;
      clientRiskContext?: Readonly<{
        ipAddress?: string | null;
        userAgent?: string | null;
      }> | null;
      agenticPayment?: AgenticProcessorPaymentInput["agenticPayment"] | null;
      /** Set by `recoverCheckoutPayment` only, never from a request. */
      declinedPaymentsClosed?: true;
    }>,
    context: EventStoreContext,
  ) => Promise<
    PaymentDetailRow &
      Readonly<{
        processor_publishable_key: string | null;
        provider_events: readonly PaymentProviderEventRow[];
      }>
  >;
  recoverCheckoutPayment: (
    params: Readonly<{
      accountId: AccountId;
      isGuestCheckout?: boolean;
      orderIds: readonly OrderId[];
      currencyCode?: string;
      requestedBalanceCreditAmount?: string | null;
      paymentMethodCategory?: string | null;
      marketplaceCheckoutFeeQuoteFingerprint?: string | null;
      savedCheckoutInstrumentId?: string | null;
      savePaymentMethodForFuture?: boolean;
      returnUrlBase?: string | null;
      returnUrlPath?: string | null;
      clientRiskContext?: Readonly<{
        ipAddress?: string | null;
        userAgent?: string | null;
      }> | null;
      agenticPayment?: AgenticProcessorPaymentInput["agenticPayment"] | null;
    }>,
    context: EventStoreContext,
  ) => Promise<
    PaymentDetailRow &
      Readonly<{
        processor_publishable_key: string | null;
        provider_events: readonly PaymentProviderEventRow[];
      }>
  >;
  getCheckoutRecoveryOptions: (
    params: Readonly<{
      accountId: AccountId;
      buyerUserId: string;
      orderIds: readonly OrderId[];
      currencyCode?: string;
      requestedBalanceCreditAmount?: string | null;
      paymentMethodCategory?: string | null;
    }>,
  ) => Promise<
    Readonly<{
      recovery_reference_id: string;
      can_recover: boolean;
      recommended_action: "start-payment" | "use-existing-payment" | "unavailable";
      checkout_status: CheckoutStatusResult;
    }>
  >;
  listSavedCheckoutInstruments: (accountId: AccountId) => Promise<SavedCheckoutInstrumentRow[]>;
  ensureProviderCustomer: (params: Readonly<{ accountId: AccountId }>) => Promise<ProviderCustomerRow>;
  /** Attempt-producing: `attemptId` is the caller's Saved Checkout Instrument Attempt id. */
  createSavedCheckoutSetupSession: (
    params: Readonly<{
      evidenceWindow?: ProviderWriteWindow | null;
      accountId: AccountId;
      attemptId: string;
      returnUrlBase?: string | null;
      returnUrlPath?: string | null;
      uiMode?: "hosted" | "embedded";
      agentGrantId?: string | null;
    }>,
    context: EventStoreContext,
  ) => Promise<SavedCheckoutSetupSessionRow>;
  reconcileSavedCheckoutSetupSession: (
    params: Readonly<{ accountId: AccountId; setupReference: string }>,
    context: EventStoreContext,
  ) => Promise<SavedCheckoutInstrumentRow | null>;
  /** Attempt-producing: `attemptId` is the caller's Saved Checkout Instrument Attempt id. */
  setSavedCheckoutInstrumentDefault: (
    params: Readonly<{ accountId: AccountId; instrumentId: string; attemptId: string; agentGrantId?: string | null }>,
    context: EventStoreContext,
  ) => Promise<SavedCheckoutInstrumentRow | null>;
  /** Attempt-producing: `attemptId` is the caller's Saved Checkout Instrument Attempt id. */
  removeSavedCheckoutInstrument: (
    params: Readonly<{ accountId: AccountId; instrumentId: string; attemptId: string; agentGrantId?: string | null }>,
    context: EventStoreContext,
  ) => Promise<SavedCheckoutInstrumentRow | null>;
  revokeSavedCheckoutInstrumentsForAgentGrant: (
    params: Readonly<{ accountId: AccountId; agentGrantId: string; revokedAt?: string; operationId?: string }>,
    context: EventStoreContext,
  ) => Promise<Readonly<{ detached: number; alreadyRemoved: number; instrumentIds: readonly string[] }>>;
  reconcileSavedCheckoutInstruments: (
    params: Readonly<{ accountId: AccountId }>,
    context: EventStoreContext,
  ) => Promise<Readonly<{ checked: number; updated: number; removed: number }>>;
  listAccountOrderInputs: (
    params: Readonly<{ accountId: AccountId; orderIds: readonly OrderId[] }>,
  ) => Promise<readonly PaymentOrderInputRow[]>;
  getAccountPayment: (
    paymentId: string,
    accountId: string,
    readProcessorStatus?: boolean,
  ) => Promise<BuyerPaymentRow | null>;
  reconcileOrderPaymentBeforeDeadline: ReconcileOrderPaymentBeforeDeadline;
  /** Whether lost disputes took an order's whole payment, balance used and earlier refunds included. */
  readLostPaymentCoverage: (
    order: Readonly<{ orderId: string; paymentId: string }>,
  ) => Promise<"whole" | "part" | "not-lost">;
  /** Whether completed refunds have returned all that this order can be refunded, its share of the checkout fee included. */
  readOrderRefundedInFull: (order: Readonly<{ orderId: string; paymentId: string }>) => Promise<boolean>;
  getCheckoutPaymentStart: (
    sessionId: string,
    accountId: AccountId,
  ) => Promise<{ state: "not-started" | "ambiguous" } | { state: "recorded"; paymentId: string }>;
  getPaymentMoneyTimeline: (params: Readonly<{ paymentId: string; accountId: string }>) => Promise<Readonly<{
    payment_id: string;
    account_id: string;
    items: readonly Readonly<{
      occurred_at: string;
      kind: string;
      label: string;
      reference: string | null;
      amount: string | null;
      currency_code: string | null;
    }>[];
  }> | null>;
  getCheckoutStatus: (
    params: Readonly<{
      accountId: AccountId;
      buyerUserId: string;
      orderIds: readonly OrderId[];
      currencyCode?: string;
      requestedBalanceCreditAmount?: string | null;
      paymentMethodCategory?: string | null;
    }>,
  ) => Promise<CheckoutStatusResult>;
  previewCheckoutStatus: (
    params: Readonly<{
      accountId: AccountId;
      buyerUserId: string;
      amount: string;
      currencyCode?: string;
      requestedBalanceCreditAmount?: string | null;
      paymentMethodCategory?: string | null;
    }>,
  ) => Promise<CheckoutStatusResult>;
  getMarketplaceCheckoutFeePolicy: () => Promise<MarketplaceCheckoutFeePolicy>;
  listPaymentsNeedingReconciliation: (
    params?: Readonly<{ limit?: number; claimOwnerId?: string; claimTtlMs?: number }>,
  ) => Promise<PaymentDetailRow[]>;
  scanPaymentsNeedingReconciliation: (
    params?: Readonly<{ limit?: number; claimOwnerId?: string; claimTtlMs?: number }>,
    context?: EventStoreContext,
  ) => Promise<PaymentReconciliationResult>;
  processWebhook: (
    /** A signed report, or one that was read from the processor itself because it never arrived. */
    params:
      | Readonly<{ rawBody: string; signatureHeader: string | null }>
      | Readonly<{ foundReport: PaymentProcessorWebhookEvent }>,
    context: EventStoreContext,
  ) => Promise<PaymentWebhookResult>;
  submitDisputeEvidence: (
    dispute: PaymentDisputedEvent["data"],
    context: EventStoreContext,
  ) => Promise<PaymentDisputeEvidenceSubmissionResult>;
  publicConfig: PaymentProcessorPublicConfig;
  projectors: readonly ProjectionHandlerSet[];
}>;

export function createPaymentRuntime(deps: PaymentRuntimeDeps): PaymentServices {
  const notificationOutbox = deps.notificationOutbox ?? createNoopNotificationOutbox();
  const webhookTelemetry = deps.webhookTelemetry ?? { record: (_event: ProviderWebhookTelemetryEvent) => undefined };
  const recordWebhookTelemetry = (event: ProviderWebhookTelemetryEvent) => {
    try {
      webhookTelemetry.record(event);
    } catch {
      // Telemetry must never change webhook acknowledgement or retry behavior.
    }
  };
  const aggregate = paymentAggregate;
  const creationRecovery = createPaymentCreationRecovery(deps);
  const readPaymentState = (paymentId: string) =>
    withPaymentLock(deps.runPaymentTransaction, paymentId, ({ eventStore }) =>
      aggregate(eventStore).repository.load(`payments.payment-${paymentId}`),
    );
  const commandHandler: ReturnType<typeof aggregate>["commandHandler"] = (input) =>
    withPaymentLock(deps.runPaymentTransaction, input.streamId.slice("payments.payment-".length), ({ eventStore }) =>
      aggregate(eventStore).commandHandler(input),
    );

  const publicConfig = deps.processorGateway.getPublicConfiguration();

  function exposePayment(
    payment: PaymentDetailRow,
    providerEvents: readonly PaymentProviderEventRow[] = [],
  ): PaymentDetailRow &
    Readonly<{
      processor_publishable_key: string | null;
      provider_events: readonly PaymentProviderEventRow[];
    }> {
    const canConfirmWithProcessor = payment.status === "pending-confirmation";
    const canUseProcessorManagedForm = canConfirmWithProcessor && Boolean(payment.processor_client_secret);

    return {
      ...payment,
      processor_client_secret: canUseProcessorManagedForm ? payment.processor_client_secret : null,
      processor_redirect_url: canConfirmWithProcessor ? payment.processor_redirect_url : null,
      processor_publishable_key: canUseProcessorManagedForm ? publicConfig.publishableKey : null,
      provider_events: providerEvents,
    };
  }

  function paymentStateToDetailRow(state: PaymentState): PaymentDetailRow {
    assert(state.paymentId, "Payment creation is still in progress.");
    assert(state.buyerAccountId, "Payment creation is still in progress.");
    assert(state.amount, "Payment creation is still in progress.");
    assert(state.processorAmount, "Payment creation is still in progress.");
    assert(state.marketplaceSalesFeeAmount, "Payment creation is still in progress.");
    assert(state.marketplaceCheckoutFeeAmount, "Payment creation is still in progress.");
    assert(state.sellerNetAmount, "Payment creation is still in progress.");
    assert(state.sellerPayoutAmount, "Payment creation is still in progress.");
    assert(state.currencyCode, "Payment creation is still in progress.");
    assert(state.processorName, "Payment creation is still in progress.");
    assert(state.processorStatus, "Payment creation is still in progress.");
    assert(state.status, "Payment creation is still in progress.");
    assert(state.createdAt, "Payment creation is still in progress.");
    const latestLiabilityShiftOutcome = [...state.liabilityShiftOutcomes].sort((left, right) =>
      left.recordedAt.localeCompare(right.recordedAt),
    )[state.liabilityShiftOutcomes.length - 1];

    return {
      payment_id: state.paymentId,
      buyer_account_id: state.buyerAccountId,
      order_ids: state.orderIds,
      order_refund_caps: state.orderRefundCaps,
      amount: state.amount,
      balance_credit_amount: state.balanceCreditAmount,
      processor_amount: state.processorAmount,
      marketplace_sales_fee_amount: state.marketplaceSalesFeeAmount,
      marketplace_checkout_fee_amount: state.marketplaceCheckoutFeeAmount,
      marketplace_checkout_fee_policy_version: state.marketplaceCheckoutFeePolicyVersion,
      marketplace_checkout_fee_quote_fingerprint: state.marketplaceCheckoutFeeQuoteFingerprint,
      payment_method_category: state.paymentMethodCategory,
      saved_checkout_instrument_id: state.savedCheckoutInstrumentId,
      seller_net_amount: state.sellerNetAmount,
      seller_payout_amount: state.sellerPayoutAmount,
      seller_payouts: state.sellerPayouts,
      currency_code: state.currencyCode,
      processor_name: state.processorName,
      processor_payment_kind: state.processorPaymentKind,
      processor_payment_reference: state.processorPaymentReference,
      processor_client_secret: state.processorClientSecret,
      processor_redirect_url: state.processorRedirectUrl,
      processor_status: state.processorStatus,
      three_d_secure_request: state.threeDSecureRequest,
      three_d_secure_reason_codes: state.threeDSecureReasonCodes,
      liability_shift_status: latestLiabilityShiftOutcome?.status ?? null,
      liability_shift_authentication_result: latestLiabilityShiftOutcome?.authenticationResult ?? null,
      liability_shift_radar_risk_level: latestLiabilityShiftOutcome?.radarRiskLevel ?? null,
      liability_shift_recorded_at: latestLiabilityShiftOutcome?.recordedAt ?? null,
      source_context: state.sourceContext,
      source_reference_id: state.sourceReferenceId,
      status: state.status,
      failure_code: state.failureCode,
      failure_message: state.failureMessage,
      created_at: state.createdAt,
      updated_at:
        state.disputedAt ??
        state.refundedAt ??
        state.cancelledAt ??
        state.failedAt ??
        state.capturedAt ??
        state.providerAttachedAt ??
        state.createdAt,
      captured_at: state.capturedAt,
      failed_at: state.failedAt,
      cancelled_at: state.cancelledAt,
      refunded_at: state.refundedAt,
      refunded_amount: state.refundedAmount,
      order_refunded_amounts: state.refundedOrderAmounts,
      disputed_at: state.disputedAt,
    };
  }

  async function loadExistingPaymentSnapshot(
    paymentId: PaymentId,
    accountId: AccountId,
    eligible: (payment: PaymentDetailRow) => boolean = () => true,
  ): Promise<
    | (PaymentDetailRow &
        Readonly<{
          processor_publishable_key: string | null;
          provider_events: readonly PaymentProviderEventRow[];
        }>)
    | null
    | undefined
  > {
    return withPaymentLock(deps.runPaymentTransaction, paymentId, async ({ eventStore }) => {
      const { state } = await aggregate(eventStore).repository.load(`payments.payment-${paymentId}`);
      if (!state.paymentId || state.buyerAccountId !== accountId) return undefined;
      const payment = paymentStateToDetailRow(state);
      return eligible(payment) ? exposePayment(payment) : null;
    });
  }

  /**
   * The name of the payment a retry of these orders asks for, and that payment if it has started. A payment that
   * failed or was cancelled is followed by one named after it, so the buyer can try again. One that is open, paid or
   * uncertain keeps its name, so a repeated request finds it instead of starting another.
   */
  async function findCheckoutRecovery(params: Parameters<typeof checkoutRecoveryReference>[0]) {
    const firstReference = checkoutRecoveryReference(params);
    let reference = firstReference;
    for (;;) {
      const named =
        (await getPaymentBySource(deps.db, checkoutRecoverySource, reference, params.accountId)) ??
        (await getActivePaymentCreationReservationBySource(deps.db, checkoutRecoverySource, reference, true));
      const payment = named
        ? await loadExistingPaymentSnapshot(named.payment_id as PaymentId, params.accountId)
        : undefined;
      if (!payment || (payment.status !== "failed" && payment.status !== "cancelled")) {
        return { reference, payment: payment ?? null };
      }
      reference = `${firstReference}:after:${payment.payment_id}`;
    }
  }

  /**
   * The name a checkout's next payment takes. A payment that was never sent to the processor is followed by one named
   * after it, so the buyer can press Pay again in the same checkout. Any other payment keeps the checkout's name.
   */
  async function checkoutPaymentReference(sessionId: string, accountId: AccountId) {
    let reference = sessionId;
    for (;;) {
      const named =
        (await getPaymentBySource(deps.db, "checkout", reference, accountId)) ??
        (await getActivePaymentCreationReservationBySource(deps.db, "checkout", reference, true));
      const payment =
        named?.buyer_account_id === accountId
          ? await loadExistingPaymentSnapshot(named.payment_id as PaymentId, accountId)
          : null;
      if (payment?.failure_code !== "payment_creation_rejected" || payment.processor_payment_reference)
        return reference;
      reference = `${sessionId}:after:${payment.payment_id}`;
    }
  }

  /**
   * Ends the declined payments of these orders at the processor. Their pages may still be open and could take the
   * money after the next payment did. Refuses while the processor cannot say that one is over.
   */
  async function closeDeclinedPayments(
    params: Readonly<{ accountId: AccountId; orderIds: readonly OrderId[]; buyerInline: boolean }>,
    context: EventStoreContext,
  ) {
    const unknown = () => paymentCreationInProgress(params.buyerInline);
    const paymentIds = new Set<string>();
    for (const orderId of params.orderIds) {
      for (const id of await listPaymentIdsForOrderDeadline(deps.db, orderId, params.accountId, true))
        paymentIds.add(id);
    }
    for (const id of paymentIds) {
      const { state } = await readPaymentState(id);
      if (state.buyerAccountId !== params.accountId || state.status !== "failed") continue;
      // The buyer never had a page for a payment the processor refused to make.
      if (state.failureCode === "payment_creation_rejected" && !state.providerAttachedAt) continue;
      const payment = paymentStateToDetailRow(state);
      const reference = payment.processor_payment_reference;
      if (!reference || payment.processor_payment_kind === "balance-credit") continue;
      const closure = await deps.processorGateway.closePayment(reference).catch(() => null);
      const result = closure && verifiedProviderResult(payment, closure.result);
      if (!result) throw unknown();
      if (hasNothingLeftToRecord(payment, result)) continue;
      if (!closure.closed && result.outcome !== "captured") throw unknown();
      if ((await applyProviderPaymentResult(payment, result, context)).attention) throw unknown();
    }
  }

  async function waitForExistingPaymentSnapshot(
    paymentId: PaymentId,
    accountId: AccountId,
    eligible: (payment: PaymentDetailRow) => boolean,
  ) {
    for (let attempt = 0; attempt < 80; attempt += 1) {
      const payment = await loadExistingPaymentSnapshot(paymentId, accountId, eligible);
      if (payment !== undefined) {
        return payment;
      }
      await delay(25);
    }

    throw new PaymentsDomainError(
      "Payment creation is already in progress. Try again in a moment.",
      "payment_creation_in_progress",
    );
  }

  function mapCheckoutAffordanceInstrument(row: SavedCheckoutInstrumentRow): CheckoutAffordanceInstrument {
    const readiness = row.readiness as SavedCheckoutInstrumentReadiness;
    return {
      instrumentId: row.instrument_id,
      paymentMethodCategory: row.payment_method_category as PaymentMethodCategory,
      instrumentRiskClusterKey: instrumentRiskClusterKey(
        row.provider,
        row.payment_method_category as PaymentMethodCategory,
        row.provider_fingerprint,
      ),
      displayLabel: row.display_label,
      confirmationExperience: row.confirmation_experience as SavedCheckoutConfirmationExperience,
      readiness,
      checkoutEligible:
        readiness === "ready" &&
        Boolean(row.provider_customer_reference?.trim()) &&
        Boolean(row.provider_reference?.trim()),
      isDefault: row.is_default,
      removedAt: row.removed_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  /**
   * Every change to an account's saved methods, and every publication of them, holds this lock from
   * its reads to its commit. Never call the processor while holding it.
   */
  const withAccountLock = <T>(accountId: AccountId, work: (transaction: PaymentTransaction) => Promise<T>) =>
    deps.runPaymentTransaction(async (transaction) => {
      await transaction.lock(`account:${accountId}`);
      return work(transaction);
    });

  /** The payloads that publish the account's saved methods, in order. The transaction holds the account's lock. */
  const readCheckoutAffordancePayloads = async (
    db: PaymentTransaction["db"],
    accountId: AccountId,
    publishedAt: string,
  ) =>
    checkoutAffordancePayloads(
      accountId,
      (await listSavedCheckoutInstruments(db, accountId)).map(mapCheckoutAffordanceInstrument),
      publishedAt,
    );

  /** The account's saved methods as readers see them, without the times that saving one again moves. */
  const savedMethodsWithoutTimes = async (db: PaymentTransaction["db"], accountId: AccountId) =>
    JSON.stringify(
      (await listSavedCheckoutInstruments(db, accountId))
        .map((row) => ({ ...mapCheckoutAffordanceInstrument(row), removedAt: null, updatedAt: null }))
        .sort((left, right) => (left.instrumentId < right.instrumentId ? -1 : 1)),
    );

  /**
   * Publishes the account's saved methods, for that account whoever caused the change. The transaction
   * holds the account's lock.
   */
  async function publishCheckoutAffordances(
    accountId: AccountId,
    context: EventStoreContext,
    store: PaymentTransaction,
  ) {
    const publishedAt = new Date().toISOString();
    const payloads = await readCheckoutAffordancePayloads(store.db, accountId, publishedAt);
    await store.eventStore.appendToStream({
      streamId: `payments.checkout-affordances-${accountId}`,
      expectedVersion: "any",
      events: payloads.map((payload) => ({
        eventType: "payments.checkout-affordances-published",
        payload: payload as never,
        occurredAt: publishedAt as never,
      })),
      context: { ...context, audit: { ...context.audit, forAccountId: accountId } },
    });
  }

  /**
   * Reads (and, for a fresh id, starts) a default or remove attempt. Validation and a missing or
   * ineligible target refuse before `started`; a completed attempt returns its first receipt.
   */
  async function admitSavedCheckoutInstrumentAttempt(
    kind: "default" | "remove",
    params: Readonly<{ accountId: AccountId; instrumentId: string; attemptId: string; agentGrantId?: string | null }>,
    context: EventStoreContext,
  ) {
    const accountId = normalizeRequiredText(params.accountId, "Account is required.") as AccountId;
    const attemptId = requireSavedCheckoutInstrumentAttemptId(params.attemptId);
    const instrumentId = normalizeRequiredText(params.instrumentId, "Saved payment method is required.");
    const attempt = savedCheckoutInstrumentAttempt(deps.eventStore, {
      accountId,
      attemptId,
      kind,
      fingerprint: savedCheckoutInstrumentAttemptFingerprint({
        kind,
        accountId,
        agentGrantId: params.agentGrantId,
        instrumentId,
        uiMode: null,
        returnUrl: null,
      }),
      instrumentId,
      context,
    });
    const target = async () => {
      const instrument = await getSavedCheckoutInstrument(deps.db, { accountId, instrumentId });
      return !instrument || (kind === "default" && instrument.readiness === "removed") ? null : instrument;
    };
    const receipt = async () => {
      const instrument = await getSavedCheckoutInstrument(deps.db, { accountId, instrumentId });
      if (!instrument) throw savedCheckoutInstrumentAttemptUnconfirmed();
      return instrument;
    };

    let history = await attempt.read();
    if (history.state === "completed") return { attempt, history, instrument: await receipt() };
    if (!(await target())) return { attempt, history, instrument: null };
    if (history.state === "absent") history = await attempt.start({ instrumentId });
    if (history.state === "completed") return { attempt, history, instrument: await receipt() };
    // Re-read after `started` so the decision uses the state this attempt now owns.
    return { attempt, history, instrument: await target() };
  }

  async function applyProviderPaymentResult(
    candidate: PaymentDetailRow,
    result: ProcessorPaymentReconciliationResult,
    context: EventStoreContext,
  ): Promise<Readonly<{ repaired: boolean; attention: PaymentReconciliationAttentionItem | null }>> {
    try {
      return await withPaymentLock(
        deps.runPaymentTransaction,
        candidate.payment_id,
        async ({ db, eventStore, lock }) => {
          const { commandHandler, repository } = aggregate(eventStore);
          const projected = await getPaymentById(db, candidate.payment_id);
          const { state } = await repository.load(`payments.payment-${candidate.payment_id}`);
          const payment = state.paymentId ? paymentStateToDetailRow(state) : projected;
          if (!payment) throw new Error("Payment reconciliation target was not found.");
          if (hasNothingLeftToRecord(payment, result)) return { repaired: false, attention: null };
          const mismatch = providerResultMismatch(payment, result) ?? amountMismatch(payment, result);
          if (mismatch) {
            return {
              repaired: false,
              attention: {
                kind: "payment",
                payment_id: payment.payment_id,
                processor_payment_reference: payment.processor_payment_reference,
                provider_status: result.processorStatus,
                reason: mismatch,
              },
            };
          }

          const command = paymentCommandFromProviderResult(result);
          if (!command) {
            return {
              repaired: false,
              attention:
                payment.status === "pending-confirmation"
                  ? {
                      kind: "payment",
                      payment_id: payment.payment_id,
                      processor_payment_reference: payment.processor_payment_reference,
                      provider_status: result.processorStatus,
                      reason: "Provider payment is still pending after the reconciliation stale threshold.",
                    }
                  : null,
            };
          }

          await lock(`account:${payment.buyer_account_id}`);
          if (result.outcome === "captured" && payment.status === "failed") {
            await holdOrdersAgain({ db, eventStore }, payment, result.occurredAt);
          }
          const outcome = await commandHandler({
            streamId: `payments.payment-${payment.payment_id}`,
            command,
            context,
          });
          if (result.outcome === "failed" || result.outcome === "cancelled") {
            await markPaymentCreationReservationInactive(db, {
              paymentId: payment.payment_id,
              status: result.outcome === "failed" ? "failed" : "released",
              updatedAt: result.occurredAt,
            });
          }
          let repaired = outcome.newEvents.length > 0;
          const lastLiability = outcome.state.liabilityShiftOutcomes.at(-1);
          if (
            result.liabilityShiftOutcome &&
            !(lastLiability && isSameLiabilityShift(lastLiability, result.liabilityShiftOutcome))
          ) {
            const liabilityOutcome = await commandHandler({
              streamId: `payments.payment-${payment.payment_id}`,
              command: {
                type: "RecordPaymentLiabilityShiftOutcome",
                providerEventId: `${result.processorPaymentReference}:${result.processorStatus}:${result.occurredAt}`,
                threeDSecureRequested: result.liabilityShiftOutcome.threeDSecureRequested,
                status: result.liabilityShiftOutcome.status,
                authenticationResult: result.liabilityShiftOutcome.authenticationResult,
                radarRiskLevel: result.liabilityShiftOutcome.radarRiskLevel ?? null,
                recordedAt: result.occurredAt,
              },
              context,
            });
            repaired = repaired || liabilityOutcome.newEvents.length > 0;
          }
          if (result.outcome === "captured" && result.savedPaymentMethod) {
            const customer =
              result.savedPaymentMethod.providerCustomerReference ??
              (
                await getProviderCustomer(db, {
                  accountId: payment.buyer_account_id,
                  provider: result.savedPaymentMethod.processorName,
                })
              )?.provider_customer_reference;
            if (customer) {
              const accountId = payment.buyer_account_id as AccountId;
              const before = await savedMethodsWithoutTimes(db, accountId);
              await persistProcessorSavedPaymentMethod(
                { db },
                {
                  accountId,
                  providerCustomerReference: customer,
                  savedPaymentMethod: result.savedPaymentMethod,
                  consentId: result.savedPaymentConsentId ?? null,
                  consentText: result.savedPaymentConsentText ?? SAVE_PAYMENT_CONSENT_TEXT,
                  isDefault: true,
                  auditAction: "payment-reconciliation-saved",
                },
              );
              // A payment whose page is behind comes back on every pass, and saves the same method again.
              if (outcome.newEvents.length > 0 || before !== (await savedMethodsWithoutTimes(db, accountId)))
                await publishCheckoutAffordances(accountId, context, { db, eventStore, lock });
            }
          }
          return { repaired, attention: null };
        },
      );
    } catch (error) {
      return {
        repaired: false,
        attention: {
          kind: "payment",
          payment_id: candidate.payment_id,
          processor_payment_reference: candidate.processor_payment_reference,
          provider_status: result.processorStatus,
          reason: error instanceof Error ? error.message : "Payment reconciliation command failed.",
        },
      };
    }
  }

  const paymentLookupFailed = "Provider payment lookup failed.";

  async function lookupPaymentForReconciliation(
    retrieve: () => Promise<ProcessorPaymentReconciliationResult | null>,
  ): Promise<ProcessorPaymentReconciliationResult | null | undefined> {
    try {
      return await retrieve();
    } catch {
      // An unavailable lookup is not a completed lookup that found nothing.
      return undefined;
    }
  }

  /**
   * Refunds that were handed to the processor and whose completion was never recorded here. The
   * processor's report normally records it; when the report does not arrive, the processor is asked
   * and the refund is listed for an operator unless it is still under way there. Nothing is sent
   * and nothing is recorded as issued from this answer.
   */
  async function unconfirmedRefundAttention(): Promise<PaymentReconciliationAttentionItem[]> {
    const items: PaymentReconciliationAttentionItem[] = [];
    const { operations, more } = await listUnconfirmedRefundEffectOperations(deps.db, {
      olderThanMs: UNCONFIRMED_REFUND_LOOKUP_AFTER_MS,
      limit: UNCONFIRMED_REFUND_LOOKUPS_PER_PASS,
    });
    for (const operation of operations) {
      const refundId = refundIdOfEffectOperation(operation.operation_key);
      let held: Awaited<ReturnType<NonNullable<PaymentProcessorGateway["retrievePaymentRefunds"]>>> | null = null;
      if (operation.processor_payment_reference) {
        try {
          held =
            (await deps.processorGateway.retrievePaymentRefunds?.({
              refundId,
              paymentId: operation.payment_id as PaymentId,
              processorPaymentReference: operation.processor_payment_reference,
            })) ?? null;
        } catch {
          held = null;
        }
      }
      await markRefundEffectOperationChecked(deps.db, operation.operation_key);
      const refund = held?.refunds.find((entry) => entry.refundId === refundId);
      // The processor holds only its own part of a refund that also returns wallet balance.
      const processorAmount = await requestedRefundProcessorAmount(deps.eventStore, {
        paymentId: operation.payment_id as PaymentId,
        refundId,
        amount: operation.amount,
      });
      let reason: string | null = null;
      // A refund listed in another currency, or in none that can be read, does not answer for this one.
      const unclear = refund !== undefined && refund.currencyCode !== operation.currency_code;
      if (!held || unclear) {
        const unanswered =
          Date.now() - new Date(operation.completed_at).getTime() >= UNCONFIRMED_REFUND_UNANSWERED_AFTER_MS;
        const why = unclear
          ? "The processor does not list it in the currency recorded here"
          : "The processor could not be asked about it";
        reason = unanswered
          ? `Refund ${refundId} was handed to the payment processor more than a day ago and is not recorded as issued. ${why}; look it up there.`
          : null;
      } else if (!refund) {
        reason = `Refund ${refundId} was handed to the payment processor, which no longer holds it, so it did not reach the buyer. It needs manual review.`;
      } else if (compareMoney(refund.amount, processorAmount) !== 0) {
        reason = `The payment processor holds refund ${refundId} for an amount other than the one recorded here. It needs manual review.`;
      } else if (refund.processorStatus === "succeeded") {
        reason = `Refund ${refundId} is completed at the payment processor and is not recorded as issued here, because the processor's report of it has not been applied. Escalate to the Payments owner.`;
      }
      if (reason) {
        items.push({
          kind: "provider-operation",
          payment_id: operation.payment_id,
          operation_key: operation.operation_key,
          reason,
        });
      }
    }
    if (more > 0) {
      items.push({
        kind: "provider-operation",
        reason: `${more} more ${more === 1 ? "refund" : "refunds"} handed to the payment processor ${more === 1 ? "is" : "are"} not recorded as issued and ${more === 1 ? "was" : "were"} not checked in this pass.`,
      });
    }
    return items;
  }

  async function reconcileProviderOperation(
    operation: PaymentProviderOperationRow,
    context: EventStoreContext,
  ): Promise<
    Readonly<{
      resolved: boolean;
      repaired: boolean;
      attention: PaymentReconciliationAttentionItem | null;
    }>
  > {
    if (
      operation.operation_kind === "refund-effect" ||
      operation.operation_kind === "early-fraud-refund" ||
      operation.operation_kind === "revoked-grant-detach"
    ) {
      let reason: string | null;
      try {
        reason =
          operation.operation_kind === "refund-effect"
            ? await submitRefundEffectOperation(deps, operation, context)
            : await submitWebhookProviderOperation(deps, operation);
      } catch {
        return {
          resolved: false,
          repaired: false,
          attention: {
            kind: "provider-operation",
            operation_key: operation.operation_key,
            reason: "Webhook provider operation is still pending and will be retried.",
          },
        };
      }
      return {
        resolved: true,
        repaired: false,
        attention: reason ? { kind: "provider-operation", operation_key: operation.operation_key, reason } : null,
      };
    }
    const paymentId = operation.payment_id?.trim();
    if (!paymentId) {
      await recordPaymentProviderOperationFailed(deps.db, {
        operationKey: operation.operation_key,
        errorMessage: "Provider operation is missing the local payment id needed for support-safe reconciliation.",
      });
      return {
        resolved: true,
        repaired: false,
        attention: {
          kind: "provider-operation",
          operation_key: operation.operation_key,
          reason: "Provider operation is missing a local payment id.",
        },
      };
    }

    const payment = await getPaymentById(deps.db, paymentId);
    if (payment?.processor_payment_reference) {
      if (payment.processor_payment_kind === "balance-credit") {
        await recordPaymentProviderOperationSucceeded(deps.db, {
          operationKey: operation.operation_key,
          providerObjectReference: payment.processor_payment_reference,
        });
        return { resolved: true, repaired: false, attention: null };
      }

      const reference = payment.processor_payment_reference;
      const providerResult = await lookupPaymentForReconciliation(() =>
        deps.processorGateway.retrievePaymentResult(reference),
      );
      if (!providerResult) {
        return {
          resolved: false,
          repaired: false,
          attention: {
            kind: "provider-operation",
            payment_id: payment.payment_id,
            operation_key: operation.operation_key,
            processor_payment_reference: reference,
            reason:
              providerResult === undefined
                ? paymentLookupFailed
                : "Provider payment lookup returned no support-safe result for an existing local payment.",
          },
        };
      }

      await recordPaymentProviderOperationSucceeded(deps.db, {
        operationKey: operation.operation_key,
        providerObjectReference: providerResult.processorPaymentReference,
      });
      await recordPaymentProviderIdempotencyKey(deps.db, {
        operationKey: operation.operation_key,
        providerName: providerResult.processorName,
        operationKind: operation.operation_kind,
        accountId: operation.account_id,
        providerObjectReference: providerResult.processorPaymentReference,
        idempotencyKey: operation.idempotency_key,
      });
      const applied = await applyProviderPaymentResult(payment, providerResult, context);
      return { resolved: true, repaired: applied.repaired, attention: applied.attention };
    }
    if (payment) return { resolved: false, repaired: false, attention: null };

    const providerResult = await lookupPaymentForReconciliation(
      async () => (await deps.processorGateway.retrievePaymentResultByPaymentId?.(paymentId as PaymentId)) ?? null,
    );
    if (providerResult === undefined) {
      return {
        resolved: false,
        repaired: false,
        attention: {
          kind: "provider-operation",
          payment_id: paymentId,
          operation_key: operation.operation_key,
          reason: paymentLookupFailed,
        },
      };
    }
    if (!providerResult) {
      await recordPaymentProviderOperationFailed(deps.db, {
        operationKey: operation.operation_key,
        errorMessage: "Provider payment was not found by support-safe reconciliation lookup.",
      });
      return { resolved: true, repaired: false, attention: null };
    }

    if (providerResult.outcome === "failed" || providerResult.outcome === "cancelled") {
      await recordPaymentProviderOperationFailed(deps.db, {
        operationKey: operation.operation_key,
        errorMessage: `Provider payment was ${providerResult.outcome} before the local payment was recorded.`,
      });
      return { resolved: true, repaired: false, attention: null };
    }

    await recordPaymentProviderOperationSucceeded(deps.db, {
      operationKey: operation.operation_key,
      providerObjectReference: providerResult.processorPaymentReference,
    });
    await recordPaymentProviderIdempotencyKey(deps.db, {
      operationKey: operation.operation_key,
      providerName: providerResult.processorName,
      operationKind: operation.operation_kind,
      accountId: operation.account_id,
      providerObjectReference: providerResult.processorPaymentReference,
      idempotencyKey: operation.idempotency_key,
    });
    return {
      resolved: true,
      repaired: false,
      attention: {
        kind: "provider-operation",
        payment_id: paymentId,
        operation_key: operation.operation_key,
        processor_payment_reference: providerResult.processorPaymentReference,
        provider_status: providerResult.processorStatus,
        reason:
          "Provider payment exists but the local payment aggregate is missing; manual adoption is required to avoid reconstructing money facts from provider metadata.",
      },
    };
  }

  return {
    commandHandler,
    async getCheckoutStatus(params) {
      const accountId = normalizeRequiredText(params.accountId, "Account is required.") as AccountId;
      const orderIds = normalizeOrderIds(params.orderIds);
      const orders = await loadAccountOrders(deps.db, orderIds, accountId);
      const amount = sumOrderAmounts(orders);
      return buildCheckoutStatusFromAmount(deps, {
        accountId,
        buyerUserId: params.buyerUserId,
        orderIds,
        amount,
        currencyCode: params.currencyCode ?? "usd",
        requestedBalanceCreditAmount: params.requestedBalanceCreditAmount,
        paymentMethodCategory: params.paymentMethodCategory,
      });
    },
    async listAccountOrderInputs(params) {
      const accountId = normalizeRequiredText(params.accountId, "Account is required.") as AccountId;
      const orderIds = normalizeOrderIds(params.orderIds);
      const orders = await listPaymentOrderInputs(deps.db, orderIds, accountId, deps.listingPhotoDelivery);
      const ordersById = new Map(orders.map((order) => [order.order_id, order]));
      return orderIds.map((orderId) => {
        const order = ordersById.get(orderId);
        if (!order) {
          throw new PaymentsDomainError(`Order ${orderId} was not found.`, "order_input_not_ready");
        }
        return order;
      });
    },
    async previewCheckoutStatus(params) {
      const accountId = normalizeRequiredText(params.accountId, "Account is required.") as AccountId;
      return buildCheckoutStatusFromAmount(deps, {
        accountId,
        buyerUserId: params.buyerUserId,
        orderIds: [],
        amount: params.amount,
        currencyCode: params.currencyCode ?? "usd",
        requestedBalanceCreditAmount: params.requestedBalanceCreditAmount,
        paymentMethodCategory: params.paymentMethodCategory,
      });
    },
    async getMarketplaceCheckoutFeePolicy() {
      const resolved = await resolveMarketplaceCheckoutFeePolicy(deps);
      return marketplaceCheckoutFeePolicy(resolved.value, { effectiveAt: resolved.effectiveFrom });
    },
    listSavedCheckoutInstruments: (accountId) => listSavedCheckoutInstruments(deps.db, accountId),
    ensureProviderCustomer: (params) => ensureProviderCustomer(deps, params),
    createSavedCheckoutSetupSession: (params, context) =>
      closeSavedCheckoutInstrumentAttemptFailure(async () => {
        const accountId = normalizeRequiredText(params.accountId, "Account is required.") as AccountId;
        const attemptId = requireSavedCheckoutInstrumentAttemptId(params.attemptId);
        const window =
          params.evidenceWindow === null
            ? null
            : (params.evidenceWindow ?? (await deps.evidenceWindowCorrelation?.currentOpenWindow()));
        const windowInput =
          params.evidenceWindow !== undefined || deps.evidenceWindowCorrelation
            ? { evidenceWindow: window ?? null }
            : {};
        if (window && params.uiMode !== "embedded") admitGovernedSetupInput(params);
        const uiMode = params.uiMode ?? "hosted";
        const returnUrl = normalizeSavedCheckoutSetupReturnUrl(params.returnUrlBase, params.returnUrlPath);
        const attempt = savedCheckoutInstrumentAttempt(deps.eventStore, {
          accountId,
          attemptId,
          kind: "setup",
          fingerprint: savedCheckoutInstrumentAttemptFingerprint({
            kind: "setup",
            accountId,
            agentGrantId: params.agentGrantId,
            instrumentId: null,
            uiMode,
            returnUrl,
          }),
          instrumentId: null,
          context,
        });
        let history = await attempt.read();
        if (history.state === "absent") history = await attempt.start({ setupReferenceId: createId("scs") });
        if (history.state === "absent") throw savedCheckoutInstrumentAttemptUnconfirmed();
        const { setupReferenceId } = history.started as Readonly<{ setupReferenceId: string }>;
        if (history.state !== "fresh") {
          // A replay returns the stored session and never asks the processor whether a lost create committed.
          const stored = await getSavedCheckoutSetupSessionBySetupReference(deps.db, setupReferenceId);
          if (!stored || stored.account_id !== accountId) throw savedCheckoutInstrumentAttemptUnconfirmed();
          if (history.state === "started") await attempt.complete({ setupReferenceId });
          return stored;
        }

        const consentId = createId("consent");
        let customer: ProviderCustomerRow;
        let setupSession: Awaited<ReturnType<PaymentProcessorGateway["createSetupSession"]>>;
        try {
          customer = await ensureProviderCustomer(deps, { accountId, ...windowInput });
          setupSession = await deps.processorGateway.createSetupSession({
            ...windowInput,
            ...(window ? { setupReferenceId } : {}),
            accountId,
            providerCustomerReference: customer.provider_customer_reference,
            currencyCode: "usd",
            returnUrl: `${returnUrl}${returnUrl.includes("?") ? "&" : "?"}setupReferenceId=${encodeURIComponent(setupReferenceId)}`,
            uiMode,
            consentId,
            consentText: SAVE_PAYMENT_CONSENT_TEXT,
            idempotencyKey: `payments:account:${accountId}:setup:${setupReferenceId}`,
          });
        } catch (error) {
          throw processorAttemptFailure(error);
        }

        const stored = await recordSavedCheckoutSetupSession(deps.db, {
          setupReferenceId,
          accountId,
          agentGrantId: params.agentGrantId ?? null,
          provider: setupSession.processorName,
          providerCustomerReference: customer.provider_customer_reference,
          processorSetupReference: setupSession.processorSetupReference,
          processorClientSecret: setupSession.processorClientSecret,
          processorRedirectUrl: setupSession.processorRedirectUrl,
          processorStatus: setupSession.processorStatus,
          consentId,
          consentText: SAVE_PAYMENT_CONSENT_TEXT,
        });
        await attempt.complete({ setupReferenceId });
        return stored;
      }),
    async reconcileSavedCheckoutSetupSession(params, context) {
      const accountId = normalizeRequiredText(params.accountId, "Account is required.") as AccountId;
      const setupReference = normalizeRequiredText(params.setupReference, "Setup reference is required.");
      const setupSession =
        (await getSavedCheckoutSetupSessionByProcessorReference(deps.db, setupReference)) ??
        (await getSavedCheckoutSetupSessionBySetupReference(deps.db, setupReference));
      if (!setupSession || setupSession.account_id !== accountId) {
        return null;
      }
      const result = await deps.processorGateway.retrieveSetupSessionResult(setupSession.processor_setup_reference);
      const committed = await withAccountLock(accountId, async (transaction) => {
        await completeSavedCheckoutSetupSession(transaction.db, {
          processorSetupReference: setupSession.processor_setup_reference,
          processorStatus: result.processorStatus,
        });
        if (!result.savedPaymentMethod) return null;
        const saved = await persistProcessorSavedPaymentMethod(transaction, {
          accountId,
          providerCustomerReference: setupSession.provider_customer_reference,
          savedPaymentMethod: result.savedPaymentMethod,
          agentGrantId: setupSession.agent_grant_id,
          consentId: setupSession.consent_id,
          consentText: setupSession.consent_text,
          isDefault: true,
          auditAction: "setup-completed",
        });
        await publishCheckoutAffordances(accountId, context, transaction);
        return saved;
      });
      if (committed?.operationKey) await tryWebhookProviderOperation(deps, committed.operationKey);
      return committed?.instrument ?? null;
    },
    setSavedCheckoutInstrumentDefault: (params, context) =>
      closeSavedCheckoutInstrumentAttemptFailure(async () => {
        const { attempt, history, instrument } = await admitSavedCheckoutInstrumentAttempt("default", params, context);
        if (history.state === "completed" || !instrument) return instrument;
        // Started-only or fresh: no processor call. The effect commits with the receipt under the
        // attempt lock, so a duplicate admitted before completion rereads the receipt and applies
        // nothing, and an interruption commits no effect at all.
        return deps.runPaymentTransaction(async (transaction) => {
          await transaction.lock(attempt.streamId);
          await transaction.lock(`account:${instrument.account_id}`);
          const current = await attempt.read(transaction.eventStore);
          const lookup = { accountId: instrument.account_id, instrumentId: instrument.instrument_id };
          const target = await getSavedCheckoutInstrument(transaction.db, lookup);
          if (current.state === "completed") {
            if (!target) throw savedCheckoutInstrumentAttemptUnconfirmed();
            return target;
          }
          if (current.state !== "started") throw savedCheckoutInstrumentAttemptUnconfirmed();
          if (!target || target.readiness === "removed") return null;
          await setSavedCheckoutInstrumentDefault(transaction.db, lookup);
          await recordSavedCheckoutInstrumentAudit(transaction.db, {
            auditId: attempt.auditId,
            instrumentId: instrument.instrument_id,
            accountId: instrument.account_id,
            action: "set-default",
            performedByAccountId: instrument.account_id,
          });
          await publishCheckoutAffordances(instrument.account_id as AccountId, context, transaction);
          await attempt.complete(
            { instrumentId: instrument.instrument_id, auditId: attempt.auditId },
            transaction.eventStore,
          );
          return getSavedCheckoutInstrument(transaction.db, lookup);
        });
      }),
    removeSavedCheckoutInstrument: (params, context) =>
      closeSavedCheckoutInstrumentAttemptFailure(async () => {
        const { attempt, history, instrument } = await admitSavedCheckoutInstrumentAttempt("remove", params, context);
        if (history.state === "completed" || !instrument) return instrument;
        const accountId = instrument.account_id as AccountId;
        // Remove never re-sends: a locally removed instrument completes with zero detach and zero audit.
        // It publishes, because the attempt that removed it may have stopped before it did.
        if (instrument.readiness === "removed") {
          await withAccountLock(accountId, (transaction) =>
            publishCheckoutAffordances(accountId, context, transaction),
          );
          await attempt.complete({ instrumentId: instrument.instrument_id, auditId: null });
          return instrument;
        }
        if (history.state === "started") throw savedCheckoutInstrumentAttemptUnconfirmed();
        if (instrument.provider_reference) {
          try {
            await deps.processorGateway.detachSavedPaymentMethod(instrument.provider_reference);
          } catch (error) {
            throw processorAttemptFailure(error);
          }
        }
        await withAccountLock(accountId, async ({ db }) => {
          await markSavedCheckoutInstrumentRemoved(db, { accountId, instrumentId: instrument.instrument_id });
          await recordSavedCheckoutInstrumentAudit(db, {
            auditId: attempt.auditId,
            instrumentId: instrument.instrument_id,
            accountId,
            action: "removed",
            performedByAccountId: accountId,
          });
        });
        await withAccountLock(accountId, (transaction) => publishCheckoutAffordances(accountId, context, transaction));
        await attempt.complete({ instrumentId: instrument.instrument_id, auditId: attempt.auditId });
        return getSavedCheckoutInstrument(deps.db, { accountId, instrumentId: instrument.instrument_id });
      }),
    async revokeSavedCheckoutInstrumentsForAgentGrant(params, context) {
      const accountId = normalizeRequiredText(params.accountId, "Account is required.") as AccountId;
      const agentGrantId = normalizeRequiredText(params.agentGrantId, "Agent grant is required.");
      const revokedAt = params.revokedAt ?? new Date().toISOString();
      const owner = params.operationId !== undefined;
      const streamId = `payments.agent-grant-cleanup-${createHash("sha256")
        .update(JSON.stringify([accountId, agentGrantId]))
        .digest("hex")}`;
      const completionPayload = { accountId, agentGrantId, revokedAt, operationId: params.operationId };
      const completed = async () => {
        const events = await readCompleteStream(deps.eventStore, { streamId, maxEvents: 500 });
        if (!events.length) return false;
        if (
          events.length !== 1 ||
          events[0].streamVersion !== 1 ||
          events[0].eventType !== "payments.agent-grant-cleanup.completed" ||
          Object.keys(events[0].payload).sort().join() !== "accountId,agentGrantId,operationId,revokedAt" ||
          Object.entries(completionPayload).some(([key, value]) => events[0].payload[key] !== value) ||
          events[0].tenantId !== context.tenantId ||
          events[0].forAccountId !== accountId
        )
          throw new Error("agent_grant_cleanup_history_invalid");
        return true;
      };
      if (owner) {
        if (
          !params.operationId ||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(params.operationId) ||
          !params.revokedAt ||
          !Number.isFinite(Date.parse(revokedAt)) ||
          new Date(revokedAt).toISOString() !== revokedAt ||
          !context?.tenantId ||
          !context.audit?.performedByUserId ||
          context.audit.forAccountId !== accountId
        )
          throw new Error("agent_grant_cleanup_binding_invalid");
        if (!deps.eventStore.appendToStreams) throw new Error("agent_grant_cleanup_wiring_missing");
        if (await completed()) return { detached: 0, alreadyRemoved: 0, instrumentIds: [] };
      }
      // Every save holds the account's lock from its grant read to its commit. Recording under the
      // same lock orders the two: a save that committed first is swept below, and a save that starts
      // afterwards reads the grant as revoked and stores the method as removed.
      await withAccountLock(accountId, async ({ db }) => {
        await recordRevokedAgentGrant(db, { accountId, agentGrantId, revokedAt });
        await assignSavedCheckoutInstrumentsToSetupGrant(db, { accountId, agentGrantId });
      });
      const instrumentIds: string[] = [];
      let alreadyRemoved = 0;
      let detached = 0;
      if (owner) {
        for (let afterInstrumentId = ""; ; ) {
          // Each page is read and removed under the lock, so nothing can write a method back from an
          // older read. A page that does not commit is read again by the next run.
          const page = await withAccountLock(accountId, async ({ db }) => {
            const instruments = await listSavedCheckoutInstrumentsForAgentGrant(db, {
              accountId,
              agentGrantId,
              revokedAt,
              afterInstrumentId,
            });
            if (Buffer.byteLength(JSON.stringify(instruments), "utf8") > 1024 * 1024)
              throw new Error("agent_grant_cleanup_page_over_limit");
            const removed: Readonly<{ instrumentId: string; wasRemoved: boolean }>[] = [];
            for (const instrument of instruments) {
              const wasRemoved = instrument.readiness === "removed";
              if (
                await removeSavedCheckoutInstrumentForAgentGrant(db, {
                  accountId,
                  agentGrantId,
                  instrumentId: instrument.instrument_id,
                  revokedAt,
                })
              )
                removed.push({ instrumentId: instrument.instrument_id, wasRemoved });
            }
            return { instruments, removed };
          });
          instrumentIds.push(...page.removed.map((method) => method.instrumentId));
          alreadyRemoved += page.removed.filter((method) => method.wasRemoved).length;
          if (page.instruments.length < 500) break;
          const next = page.instruments.at(-1)!.instrument_id;
          if (next <= afterInstrumentId) throw new Error("agent_grant_cleanup_cursor_invalid");
          afterInstrumentId = next;
        }
        try {
          await withAccountLock(accountId, async ({ db, eventStore }) => {
            const payloads = await readCheckoutAffordancePayloads(db, accountId, revokedAt);
            await eventStore.appendToStreams!([
              {
                streamId: `payments.checkout-affordances-${accountId}`,
                expectedVersion: "any",
                context,
                events: payloads.map((payload) => ({
                  eventType: "payments.checkout-affordances-published",
                  payload,
                })),
              },
              {
                streamId,
                expectedVersion: 0,
                context,
                events: [{ eventType: "payments.agent-grant-cleanup.completed", payload: completionPayload }],
              },
            ]);
          });
        } catch (error) {
          if (!(await completed())) throw error;
        }
        return { detached, alreadyRemoved, instrumentIds };
      }

      for (const instrument of await listSavedCheckoutInstrumentsForAgentGrant(deps.db, { accountId, agentGrantId })) {
        if (instrument.provider_reference) {
          await deps.processorGateway.detachSavedPaymentMethod(instrument.provider_reference);
          detached += 1;
        }
        await withAccountLock(accountId, async ({ db }) => {
          await markSavedCheckoutInstrumentRemoved(db, {
            accountId,
            instrumentId: instrument.instrument_id,
            timestamp: revokedAt,
          });
          await recordSavedCheckoutInstrumentAudit(db, {
            auditId: `audit_agent_grant_revoked_${agentGrantId}_${instrument.instrument_id}`,
            instrumentId: instrument.instrument_id,
            accountId,
            action: "agent-grant-revoked",
            reason: agentGrantId,
            performedByAccountId: accountId,
            createdAt: revokedAt,
          });
        });
        instrumentIds.push(instrument.instrument_id);
      }
      // An earlier run may have removed methods and stopped before it published them.
      await withAccountLock(accountId, async (transaction) => {
        const saved = await listSavedCheckoutInstruments(transaction.db, accountId);
        if (saved.some((instrument) => instrument.agent_grant_id === agentGrantId))
          await publishCheckoutAffordances(accountId, context, transaction);
      });

      return {
        detached,
        alreadyRemoved,
        instrumentIds,
      };
    },
    async reconcileSavedCheckoutInstruments(params, context) {
      const accountId = normalizeRequiredText(params.accountId, "Account is required.") as AccountId;
      const instruments = await listSavedCheckoutInstruments(deps.db, accountId);
      const { answered, failure } = await lookUpSavedPaymentMethods(deps.processorGateway, instruments);
      let updated = 0;
      let removed = 0;
      for (const { instrument, providerMethod } of answered) {
        // The processor was asked without the account's lock. Read the method again under it, so
        // one that was removed meanwhile stays removed and the row keeps its agent grant.
        const change = await withAccountLock(accountId, async ({ db }) => {
          const current = await getSavedCheckoutInstrument(db, {
            accountId,
            instrumentId: instrument.instrument_id,
          });
          if (!current || current.readiness === "removed") return null;
          if (!providerMethod || providerMethod.removed) {
            await markSavedCheckoutInstrumentRemoved(db, { accountId, instrumentId: instrument.instrument_id });
            return "removed";
          }
          await upsertSavedCheckoutInstrument(db, {
            instrumentId: current.instrument_id,
            accountId,
            agentGrantId: current.agent_grant_id,
            paymentMethodCategory: providerMethod.paymentMethodCategory,
            provider: providerMethod.processorName,
            providerCustomerReference: providerMethod.providerCustomerReference ?? current.provider_customer_reference,
            providerReference: providerMethod.providerReference,
            providerFingerprint: providerMethod.paymentMethodFingerprint ?? current.provider_fingerprint ?? null,
            displayLabel: providerMethod.displayLabel,
            confirmationExperience: current.confirmation_experience,
            readiness: providerMethod.readiness,
            allowRedisplay: providerMethod.allowRedisplay,
            consentId: current.consent_id,
            consentText: current.consent_text,
            isDefault: current.is_default,
          });
          return "refreshed";
        });
        if (change) updated += 1;
        if (change === "removed") removed += 1;
      }

      if (updated > 0) {
        await withAccountLock(accountId, (transaction) => publishCheckoutAffordances(accountId, context, transaction));
      }
      // The methods that were answered are saved; the caller still learns the refresh was incomplete.
      if (failure) throw failure.reason;
      return { checked: instruments.length, updated, removed };
    },
    async createAccountPayment(params, context) {
      const accountId = normalizeRequiredText(params.accountId, "Account is required.") as AccountId;
      const sourceContext = params.sourceContext?.trim() || null;
      const requestedReferenceId = params.sourceReferenceId?.trim() || null;
      const confirmationTokenId = params.confirmationTokenId ?? null;
      if (
        confirmationTokenId !== null &&
        (!isPaymentConfirmationTokenId(confirmationTokenId) ||
          sourceContext !== "checkout" ||
          !requestedReferenceId ||
          params.savedCheckoutInstrumentId ||
          params.agenticPayment ||
          params.paymentMethodCategory !== "card")
      ) {
        throw new PaymentsDomainError("Invalid new-card confirmation.", "invalid_payment_confirmation");
      }
      const sourceReferenceId =
        sourceContext === "checkout" && requestedReferenceId
          ? await checkoutPaymentReference(requestedReferenceId, accountId)
          : requestedReferenceId;
      const orderIds = normalizeOrderIds(params.orderIds);
      const orderSetKey = paymentCreationOrderSetKey(orderIds);
      const requestedCurrencyCode = (params.currencyCode ?? "usd").trim().toLowerCase();
      const requestedBalanceCreditAmount = normalizeMoneyAmount(params.requestedBalanceCreditAmount ?? "0.00", {
        fieldName: "Balance credit amount",
        allowZero: true,
      });
      const paymentMethodCategory = normalizeMarketplaceCheckoutFeePaymentMethodCategory(params.paymentMethodCategory);
      const savedCheckoutInstrumentId = params.savedCheckoutInstrumentId?.trim() || null;
      const conflict = () =>
        new PaymentsDomainError(
          "An active payment already exists for this order set.",
          "active_payment_exists_for_order_set",
        );
      function assertRetryTarget(
        target: Pick<
          PaymentCreationReservationRow,
          "buyer_account_id" | "order_ids" | "source_context" | "source_reference_id"
        >,
      ) {
        const sourceMatches =
          (!sourceContext && !sourceReferenceId) ||
          (sourceContext &&
            sourceReferenceId &&
            sourceContext === target.source_context &&
            sourceReferenceId === target.source_reference_id);
        if (
          !sourceMatches ||
          target.buyer_account_id !== accountId ||
          paymentCreationOrderSetKey(target.order_ids) !== orderSetKey
        )
          throw conflict();
      }
      function checkRetryIntent<T extends PaymentDetailRow>(payment: T): T {
        assertRetryTarget(payment);
        if (
          payment.currency_code !== requestedCurrencyCode ||
          payment.payment_method_category !== paymentMethodCategory ||
          payment.saved_checkout_instrument_id !== savedCheckoutInstrumentId ||
          payment.marketplace_checkout_fee_quote_fingerprint !== params.marketplaceCheckoutFeeQuoteFingerprint ||
          compareMoney(requestedBalanceCreditAmount, payment.balance_credit_amount) < 0
        )
          throw conflict();
        if (payment.status === "provider-pending") throw paymentCreationInProgress(Boolean(confirmationTokenId));
        if (payment.failure_code === "payment_creation_rejected") {
          throw paymentCreationRejected();
        }
        return payment;
      }
      function eligibleRetry(payment: PaymentDetailRow) {
        return (
          activePaymentStatuses.includes(payment.status) ||
          Boolean(
            sourceContext &&
            sourceReferenceId &&
            payment.source_context === sourceContext &&
            payment.source_reference_id === sourceReferenceId,
          )
        );
      }
      async function retryReservation(reservation: PaymentCreationReservationRow) {
        assertRetryTarget(reservation);
        const id = reservation.payment_id as PaymentId;
        const payment = confirmationTokenId
          ? await loadExistingPaymentSnapshot(id, accountId, eligibleRetry)
          : await waitForExistingPaymentSnapshot(id, accountId, eligibleRetry);
        if (payment === undefined)
          throw new PaymentsDomainError("Payment status is not yet known.", "payment_start_ambiguous");
        return payment && checkRetryIntent(payment);
      }
      async function findRetry() {
        const bySource =
          sourceContext && sourceReferenceId
            ? await getPaymentBySource(deps.db, sourceContext, sourceReferenceId, accountId)
            : null;
        if (bySource) {
          const payment = await loadExistingPaymentSnapshot(bySource.payment_id as PaymentId, accountId);
          if (!payment) throw conflict();
          return checkRetryIntent(payment);
        }
        const excluded: string[] = [];
        for (;;) {
          const candidate = await getActivePaymentByOrderSet(deps.db, orderIds, accountId, excluded);
          if (!candidate) break;
          const payment = await loadExistingPaymentSnapshot(
            candidate.payment_id as PaymentId,
            accountId,
            eligibleRetry,
          );
          // Discovery may lag the locked stream. Don't let a stale candidate mask a newer one.
          if (payment) return checkRetryIntent(payment);
          excluded.push(candidate.payment_id);
        }
        const reservation =
          (sourceContext && sourceReferenceId
            ? await getActivePaymentCreationReservationBySource(deps.db, sourceContext, sourceReferenceId, true)
            : null) ?? (await getActivePaymentCreationReservationByOrderSet(deps.db, accountId, orderSetKey));
        return reservation ? retryReservation(reservation) : null;
      }
      const retry = await findRetry();
      if (retry) return retry;
      // A retried checkout payment closed them before it chose its name.
      if (!params.declinedPaymentsClosed) {
        await closeDeclinedPayments({ accountId, orderIds, buyerInline: Boolean(confirmationTokenId) }, context);
        const paidSince = await findRetry();
        if (paidSince) return paidSince;
      }

      const currencyCode = normalizeCurrencyCode(requestedCurrencyCode);
      const orders = await loadOrdersForNewPayment(deps.db, orderIds, accountId);
      const amount = sumOrderAmounts(orders);
      const balanceCredit = deps.balanceCreditResolver
        ? await deps.balanceCreditResolver.resolveBalanceCredit({
            buyerAccountId: accountId,
            buyerUserId: context.audit?.performedByUserId,
            currencyCode,
            requestedAmount: requestedBalanceCreditAmount,
            orderTotalAmount: amount,
          })
        : {
            requestedAmount: requestedBalanceCreditAmount,
            appliedAmount: "0.00",
            remainingExternalAmount: amount,
          };
      const balanceCreditAmount = normalizeMoneyAmount(balanceCredit.appliedAmount, {
        fieldName: "Balance credit amount",
        allowZero: true,
      });
      const externalBasisAmount = normalizeMoneyAmount(
        balanceCredit.remainingExternalAmount || subtractMoney(amount, balanceCreditAmount),
        {
          fieldName: "External payment amount",
          allowZero: true,
        },
      );
      if (compareMoney(balanceCreditAmount, amount) > 0) {
        throw new PaymentsDomainError("Balance credit cannot exceed the payment amount.");
      }
      // A concurrent creator can reserve its own hold after our first lookup.
      const concurrentRetry = await findRetry();
      if (concurrentRetry) return concurrentRetry;
      if (paymentMethodCategory === "platform-credit" && compareMoney(externalBasisAmount, "0.00") > 0) {
        throw new PaymentsDomainError(
          "Platform credit must cover the order balance before it can be used as the payment method.",
        );
      }
      const checkoutProcessingFeePolicy = await resolveMarketplaceCheckoutFeePolicy(deps);
      const marketplaceCheckoutFeeQuote = quoteMarketplaceCheckoutFee(
        {
          orderAmount: amount,
          externalBasisAmount,
          balanceCreditAmount,
          paymentMethodCategory,
        },
        checkoutProcessingFeePolicy.value,
      );
      if (params.marketplaceCheckoutFeeQuoteFingerprint !== marketplaceCheckoutFeeQuote.quote_fingerprint) {
        throw new PaymentsDomainError(`fee_quote_stale:${JSON.stringify(marketplaceCheckoutFeeQuote)}`);
      }
      const savedCheckoutInstrument = await resolveSavedCheckoutInstrument(deps.db, {
        accountId,
        instrumentId: params.savedCheckoutInstrumentId,
        paymentMethodCategory,
      });
      await enforceCardDeclineVelocity(deps.cardDeclineStore, savedCheckoutInstrument?.provider_fingerprint ?? null);
      const shouldSavePaymentMethod =
        Boolean(params.savePaymentMethodForFuture) &&
        !savedCheckoutInstrument &&
        !params.agenticPayment &&
        paymentMethodCategory !== "platform-credit" &&
        compareMoney(externalBasisAmount, "0.00") > 0;
      const paymentAmount = marketplaceCheckoutFeeQuote.total_amount;
      const processorAmount = marketplaceCheckoutFeeQuote.processor_amount;
      const marketplaceSalesFeeAmount = sumFeeAmounts(orders, "marketplace_sales_fee_amount");
      const authenticityFeeAmount = sumAuthenticityFeeAmounts(orders);
      const marketplaceCheckoutFeeAmount = marketplaceCheckoutFeeQuote.marketplace_checkout_fee_amount;
      const sellerNetAmount = sumFeeAmounts(orders, "seller_net_amount");
      const sellerPayoutAmount = sumFeeAmounts(orders, "seller_payout_amount");
      const sellerPayouts = buildSellerPayoutComponents(orders);
      const orderRefundCaps = buildOrderRefundCaps(orders, marketplaceCheckoutFeeAmount);
      const cardAuthenticationAmounts = deps.resolveCardAuthenticationPolicy
        ? await deps.resolveCardAuthenticationPolicy()
        : cardAuthenticationPolicy.defaultValue;
      const marketplaceRiskMetadata = buildMarketplaceRiskMetadata(
        sellerPayouts,
        cardAuthenticationAmounts.highSellerExposureAmount,
      );
      const accountRisk = await getPaymentAccountRiskSource(deps.db, accountId);
      const cardAuthentication = buildCardAuthenticationAssessment({
        paymentMethodCategory,
        processorAmount,
        highPaymentAmount: cardAuthenticationAmounts.highPaymentAmount,
        marketplaceRiskMetadata,
        accountRisk,
      });
      const paymentId = createId("pay") as PaymentId;
      const window = (await deps.evidenceWindowCorrelation?.currentOpenWindow()) ?? undefined;
      const windowInput = deps.evidenceWindowCorrelation ? { evidenceWindow: window ?? null } : {};
      if (window && compareMoney(processorAmount, "0.00") > 0) {
        if (params.agenticPayment || confirmationTokenId) throw new ProviderWriteRefused("unsafe-material");
        if (!savedCheckoutInstrument?.provider_reference) admitGovernedPaymentInput(params, paymentId);
      }
      const createdAt = new Date().toISOString();
      const createAgenticPaymentSession = deps.processorGateway.createAgenticPaymentSession?.bind(
        deps.processorGateway,
      );
      if (params.agenticPayment && !createAgenticPaymentSession) {
        throw new PaymentsDomainError("Agentic payment handoff is not supported by the configured payment processor.");
      }
      const reservation = await reservePaymentCreation(deps.db, {
        paymentId,
        buyerAccountId: accountId,
        orderIds,
        sourceContext,
        sourceReferenceId,
        createdAt,
        creationProtocol: "record-before-send",
      });
      if (reservation.outcome !== "reserved") {
        const matching = await retryReservation(reservation.reservation);
        if (matching) return matching;
        throw new PaymentsDomainError(
          "Payment creation is already in progress. Try again in a moment.",
          "payment_creation_in_progress",
        );
      }
      const branch: PaymentCreationAttempt["branch"] =
        compareMoney(processorAmount, "0.00") === 0
          ? "balance"
          : params.agenticPayment
            ? "agentic"
            : confirmationTokenId
              ? "buyer-inline"
              : savedCheckoutInstrument
                ? "saved"
                : "checkout-session";
      const hasHold = compareMoney(balanceCreditAmount, "0.00") > 0 && deps.balanceCreditResolver?.placeSpendHold;
      async function failUnsentReservation() {
        const releasePending = await withPaymentLock(
          deps.runPaymentTransaction,
          paymentId,
          async ({ db, eventStore }) => {
            const locked = await lockMarkedPaymentCreationReservation(db, paymentId);
            if (locked?.status !== "active") return false;
            const { state } = await aggregate(eventStore).repository.load(`payments.payment-${paymentId}`);
            if (state.paymentId) return false;
            return failMarkedPaymentCreationReservation(db, paymentId);
          },
        );
        if (releasePending) await retireFailedPaymentReservation(deps, paymentId, accountId, context);
      }

      if (hasHold) {
        if (!(await recordReservationHoldIntent(deps.db, { paymentId }))) {
          throw new PaymentsDomainError("Payment creation is already in progress.", "payment_creation_in_progress");
        }
        const hold = await deps.balanceCreditResolver!.placeSpendHold!(
          { paymentId, buyerAccountId: accountId, currencyCode, requestedAmount: balanceCreditAmount, expiresAt: null },
          context,
        );
        if (compareMoney(hold.heldAmount, balanceCreditAmount) < 0) {
          await failUnsentReservation();
          throw new PaymentsDomainError(
            "Wallet balance is no longer fully available; refresh checkout to continue.",
            "balance_credit_reserved_concurrently",
          );
        }
      }

      const idempotencyKey = `payments:payment:${paymentId}:create`;
      const operationKey = `payment:${paymentId}:create`;
      const ownerId = createId("claim");
      const replayable = branch === "saved" || branch === "checkout-session";
      let requestSend: Parameters<typeof creationRecovery.runRequest>[2] = null;
      let record: RecordPaymentCreationCommand;
      try {
        const customer =
          branch !== "balance" && (!params.isGuestCheckout || shouldSavePaymentMethod)
            ? await ensureProviderCustomer(deps, { accountId, ...windowInput })
            : null;
        const publicOrigin = paymentPublicOrigin(params.returnUrlBase);
        const returnTarget =
          params.isGuestCheckout ||
          (!confirmationTokenId &&
            (params.returnUrlPath === "/checkout/payments/:paymentId" ||
              params.returnUrlPath === "/checkout/payments/{paymentId}"))
            ? "guest"
            : "account";
        const saveConsentId = shouldSavePaymentMethod && customer ? createId("consent") : null;
        const recipe: PaymentCreationRecipe | null = replayable
          ? {
              returnTarget,
              publicOrigin,
              providerCustomerReference: customer?.provider_customer_reference ?? null,
              saveConsentId,
              ipCollected: Boolean(params.clientRiskContext?.ipAddress),
              userAgentCollected: Boolean(params.clientRiskContext?.userAgent),
              savedInstrument: savedCheckoutInstrument
                ? {
                    instrumentId: savedCheckoutInstrument.instrument_id,
                    providerCustomerReference: savedCheckoutInstrument.provider_customer_reference,
                    providerReference: savedCheckoutInstrument.provider_reference,
                    confirmationExperience: savedCheckoutInstrument.confirmation_experience,
                    consentId: savedCheckoutInstrument.consent_id ?? null,
                    agentGrantId: savedCheckoutInstrument.agent_grant_id ?? null,
                    paymentMethodCategory:
                      savedCheckoutInstrument.payment_method_category === "bank-account" ? "bank-account" : "card",
                  }
                : null,
              marketplaceRiskMetadata,
            }
          : null;
        record = {
          type: "RecordPaymentCreation",
          paymentId,
          buyerAccountId: accountId,
          orderIds,
          amount: paymentAmount,
          balanceCreditAmount,
          processorAmount,
          marketplaceSalesFeeAmount,
          authenticityFeeAmount,
          marketplaceCheckoutFeeAmount,
          marketplaceCheckoutFeePolicyVersion: marketplaceCheckoutFeeQuote.policy_version,
          marketplaceCheckoutFeeQuoteFingerprint: marketplaceCheckoutFeeQuote.quote_fingerprint,
          paymentMethodCategory,
          savedCheckoutInstrumentId: savedCheckoutInstrument?.instrument_id ?? null,
          sellerNetAmount,
          sellerPayoutAmount,
          sellerPayouts,
          orderRefundCaps,
          currencyCode,
          processorName: publicConfig.processorName,
          sourceContext,
          sourceReferenceId,
          threeDSecureRequest: cardAuthentication?.requestThreeDSecure ?? null,
          threeDSecureReasonCodes: cardAuthentication?.reasonCodes ?? [],
          createdAt,
          attempt: {
            branch,
            operationKey,
            idempotencyKey,
            wireKey: idempotencyKey,
            providerRequestedAt: new Date().toISOString(),
            window: window ?? null,
            journalDeadline: null,
            providerRequestDigest: null,
            recipe,
          },
        };
        if (replayable) {
          const event = decidePayment(initialPaymentState, record)[0] as PaymentCreationRecordedEvent;
          const input = paymentCreationInput(event.data);
          const prepared = await deps.processorGateway.pinPaymentCreation?.(input);
          if (window && !prepared) throw new ProviderWriteRefused("window-ineligible");
          record = {
            ...record,
            attempt: {
              ...record.attempt,
              wireKey: prepared?.pin.wireKey ?? idempotencyKey,
              journalDeadline: prepared?.pin.journalDeadline ?? null,
              providerRequestDigest: prepared?.pin.digest ?? syntheticCreationDigest(input),
            },
          };
          requestSend = prepared?.create ?? null;
        } else if (branch !== "balance") {
          const input: CreateProcessorPaymentInput = {
            paymentId,
            buyerAccountId: accountId,
            orderIds,
            amount: processorAmount,
            currencyCode,
            paymentMethodCategory,
            idempotencyKey,
            evidenceWindow: null,
            cardAuthentication,
            marketplaceRiskMetadata,
            providerCustomerReference: customer?.provider_customer_reference ?? null,
            description: paymentCreationDescription(orderIds),
            returnUrl: creationReturnUrl(publicOrigin, returnTarget, paymentId),
            savePaymentMethod:
              saveConsentId && customer
                ? {
                    providerCustomerReference: customer.provider_customer_reference,
                    consentId: saveConsentId,
                    consentText: SAVE_PAYMENT_CONSENT_TEXT,
                  }
                : null,
          };
          const agenticPayment = params.agenticPayment;
          requestSend =
            branch === "buyer-inline"
              ? (creationDispatch) =>
                  deps.processorGateway.createPaymentSession({ ...input, creationDispatch, confirmationTokenId })
              : (creationDispatch) =>
                  createAgenticPaymentSession!({ ...input, creationDispatch, agenticPayment: agenticPayment! });
        }
      } catch (error) {
        await failUnsentReservation();
        throw error;
      }
      // The reservation fence, canonical Payment, and initial claim commit together. A lost
      // acknowledgement is not permission to send or proof that wallet cleanup is safe.
      const creation = await withPaymentLock(deps.runPaymentTransaction, paymentId, async ({ db, eventStore }) => {
        const locked = await lockMarkedPaymentCreationReservation(db, paymentId);
        if (locked?.status !== "active") return null;
        const { commandHandler, repository } = aggregate(eventStore);
        const streamId = `payments.payment-${paymentId}`;
        await commandHandler({ streamId, command: record, context });
        await recordPaymentProviderOperationPending(db, {
          operationKey,
          providerName: publicConfig.processorName,
          operationKind: branch === "balance" ? "balance-credit-capture" : "payment-session-create",
          accountId,
          paymentId,
          idempotencyKey: record.attempt.wireKey,
          createdAt,
          creationProtocol: "record-before-send",
        });
        await recordRequestPaymentCreationClaim(db, operationKey, ownerId);
        return (await repository.load(streamId)).state.creation;
      }).catch(() => {
        throw paymentCreationInProgress(branch === "buyer-inline");
      });
      if (!creation) throw paymentCreationInProgress(branch === "buyer-inline");
      let result;
      try {
        result = await creationRecovery.runRequest(
          { paymentId, operationKey, ownerId, request: true },
          creation,
          requestSend,
          context,
        );
      } catch {
        // Provider replies and local commit acknowledgements can both be lost. Never
        // translate that uncertainty into a fresh create, wallet release, or confirmation.
        throw paymentCreationInProgress(branch === "buyer-inline");
      }
      if (result.kind === "attached") return exposePayment(paymentStateToDetailRow(result.state));
      if (result.kind === "rejected") throw paymentCreationRejected();
      throw paymentCreationInProgress(branch === "buyer-inline");
    },
    async recoverCheckoutPayment(params, context) {
      const orderIds = normalizeOrderIds(params.orderIds);
      const currencyCode = (params.currencyCode ?? "usd").trim().toLowerCase();
      const requestedBalanceCreditAmount = normalizeMoneyAmount(params.requestedBalanceCreditAmount ?? "0.00", {
        fieldName: "Balance credit amount",
        allowZero: true,
      });
      const paymentMethodCategory = normalizeMarketplaceCheckoutFeePaymentMethodCategory(params.paymentMethodCategory);
      const names = {
        accountId: params.accountId,
        orderIds,
        currencyCode,
        requestedBalanceCreditAmount,
        paymentMethodCategory,
      };
      let recovery = await findCheckoutRecovery(names);
      if (!recovery.payment) {
        await closeDeclinedPayments({ accountId: params.accountId, orderIds, buyerInline: false }, context);
        // One of them can turn out to be paid.
        recovery = await findCheckoutRecovery(names);
      }
      return this.createAccountPayment(
        {
          ...params,
          orderIds,
          currencyCode,
          requestedBalanceCreditAmount,
          paymentMethodCategory,
          agenticPayment: params.agenticPayment ?? null,
          sourceContext: checkoutRecoverySource,
          sourceReferenceId: recovery.reference,
          declinedPaymentsClosed: true,
        },
        context,
      );
    },
    async getCheckoutRecoveryOptions(params) {
      const accountId = normalizeRequiredText(params.accountId, "Account is required.") as AccountId;
      const orderIds = normalizeOrderIds(params.orderIds);
      const currencyCode = normalizeCurrencyCode(params.currencyCode ?? "usd");
      const requestedBalanceCreditAmount = normalizeMoneyAmount(params.requestedBalanceCreditAmount ?? "0.00", {
        fieldName: "Balance credit amount",
        allowZero: true,
      });
      const checkoutStatus = await this.getCheckoutStatus({
        accountId,
        buyerUserId: params.buyerUserId,
        orderIds,
        currencyCode,
        requestedBalanceCreditAmount,
        paymentMethodCategory: params.paymentMethodCategory,
      });
      const recovery = await findCheckoutRecovery({
        accountId,
        orderIds,
        currencyCode,
        requestedBalanceCreditAmount,
        paymentMethodCategory: normalizeMarketplaceCheckoutFeePaymentMethodCategory(params.paymentMethodCategory),
      });

      return {
        recovery_reference_id: recovery.reference,
        can_recover: checkoutStatus.can_start_payment,
        recommended_action: recovery.payment
          ? "use-existing-payment"
          : checkoutStatus.can_start_payment
            ? "start-payment"
            : "unavailable",
        checkout_status: checkoutStatus,
      };
    },
    async getCheckoutPaymentStart(sessionId, accountId) {
      const reference = await checkoutPaymentReference(sessionId, accountId);
      const recorded = await getPaymentBySource(deps.db, "checkout", reference, accountId);
      const reservation = recorded
        ? null
        : await getActivePaymentCreationReservationBySource(deps.db, "checkout", reference, true);
      const paymentId =
        recorded?.payment_id ?? (reservation?.buyer_account_id === accountId ? reservation.payment_id : null);
      if (!paymentId) return { state: "not-started" };
      const payment = await loadExistingPaymentSnapshot(paymentId as PaymentId, accountId);
      if (payment?.failure_code === "payment_creation_rejected") return { state: "not-started" };
      if (payment?.status === "provider-pending" || (!payment && (!recorded || recorded.status === "provider-pending")))
        return { state: "ambiguous" };
      if (!payment) return { state: "recorded", paymentId };
      return { state: "recorded", paymentId: payment.payment_id };
    },
    async getAccountPayment(paymentId, accountId, readProcessorStatus) {
      const payment =
        (await getAccountPayment(deps.db, paymentId, accountId)) ??
        (await loadExistingPaymentSnapshot(paymentId as PaymentId, accountId as AccountId));
      if (!payment) {
        return null;
      }
      const providerEvents = await listPaymentProviderEvents(deps.db, {
        providerName: payment.processor_name,
        providerObjectReference: payment.processor_payment_reference,
        internalPaymentId: payment.payment_id,
      });
      let shown = payment;
      let action: { buyer_action?: BuyerPaymentAction } = {};
      const deferred = isDeferredCheckoutPayment(payment);
      const openBankPayment =
        payment.payment_method_category === "bank-account" && payment.status === "pending-confirmation";
      if (readProcessorStatus && payment.processor_payment_reference && (deferred || openBankPayment)) {
        const current = await deps.processorGateway
          .retrievePaymentResult(payment.processor_payment_reference)
          .catch(() => null);
        // The recorded Payment binds the return to its actual Intent. The browser's redirect
        // parameters are not evidence of either identity or success.
        const matched =
          current?.internalPaymentId === payment.payment_id &&
          current.processorPaymentReference === payment.processor_payment_reference;
        if (deferred)
          shown = {
            ...payment,
            processor_status: matched ? current.processorStatus : payment.processor_status,
            processor_redirect_url:
              matched && current.processorStatus === "requires_action" ? (current.processorRedirectUrl ?? null) : null,
          };
        if (openBankPayment && matched && current.buyerAction) {
          const { kind, depositType, arrivesAt, url } = current.buyerAction;
          action = { buyer_action: { kind, deposit_type: depositType, arrives_at: arrivesAt, url } };
        }
      }
      const disputes = payment.disputed_at ? (await readPaymentState(payment.payment_id)).state.disputes : [];
      return {
        ...buyerPayment(exposePayment(shown, providerEvents)),
        ...paymentDisputeAnswer(disputes),
        ...action,
      };
    },
    async getPaymentMoneyTimeline(params) {
      const payment = await getAccountPayment(deps.db, params.paymentId, params.accountId);
      if (!payment) {
        return null;
      }
      const [providerEvents, idempotencyKeys] = await Promise.all([
        listPaymentProviderEvents(deps.db, {
          providerName: payment.processor_name,
          providerObjectReference: payment.processor_payment_reference,
          internalPaymentId: payment.payment_id,
        }),
        listPaymentProviderIdempotencyKeys(deps.db, {
          accountId: params.accountId,
          limit: 100,
        }),
      ]);
      const items = [
        {
          occurred_at: payment.created_at,
          kind: "payment-created",
          label: "Payment started",
          reference: payment.payment_id,
          amount: payment.amount,
          currency_code: payment.currency_code,
        },
        ...idempotencyKeys
          .filter(
            (entry) =>
              (payment.processor_payment_reference !== null &&
                entry.provider_object_reference === payment.processor_payment_reference) ||
              entry.operation_key.includes(payment.payment_id),
          )
          .map((entry) => ({
            occurred_at: entry.created_at,
            kind: entry.operation_kind,
            label: "Provider operation submitted",
            reference: entry.provider_object_reference ?? entry.operation_key,
            amount: null,
            currency_code: null,
          })),
        ...providerEvents.map((event) => ({
          occurred_at: event.received_at,
          kind: event.event_kind,
          label: "Provider event received",
          reference: event.provider_event_id,
          amount: null,
          currency_code: null,
        })),
        ...(payment.captured_at
          ? [
              {
                occurred_at: payment.captured_at,
                kind: "payment-captured",
                label: "Payment captured",
                reference: payment.processor_payment_reference,
                amount: payment.amount,
                currency_code: payment.currency_code,
              },
            ]
          : []),
        ...(payment.failed_at
          ? [
              {
                occurred_at: payment.failed_at,
                kind: "payment-failed",
                label: "Payment failed",
                reference: payment.processor_payment_reference,
                amount: payment.amount,
                currency_code: payment.currency_code,
              },
            ]
          : []),
        ...(payment.refunded_at
          ? [
              {
                occurred_at: payment.refunded_at,
                kind: "payment-refunded",
                label: "Payment refunded",
                reference: payment.processor_payment_reference,
                amount: payment.amount,
                currency_code: payment.currency_code,
              },
            ]
          : []),
        ...(payment.disputed_at
          ? [
              {
                occurred_at: payment.disputed_at,
                kind: "payment-disputed",
                label: "Payment disputed",
                reference: payment.processor_payment_reference,
                amount: payment.amount,
                currency_code: payment.currency_code,
              },
            ]
          : []),
      ]
        // PostgreSQL's driver reads these times as dates, though the row types call them text.
        .map((item) => ({ ...item, occurred_at: new Date(item.occurred_at).toISOString() }))
        .sort((left, right) => Date.parse(left.occurred_at) - Date.parse(right.occurred_at));

      return {
        payment_id: payment.payment_id,
        account_id: payment.buyer_account_id,
        items,
      };
    },
    listPaymentsNeedingReconciliation: (params) => listPaymentsNeedingReconciliation(deps.db, params),
    async scanPaymentsNeedingReconciliation(params, context) {
      const startedAt = new Date().toISOString();
      const reconciliationContext =
        context ??
        ({
          tenantId: "tnt_identity" as never,
          audit: {
            performedByUserId: "usr_identity_system" as never,
            forAccountId: "acc_identity_system" as never,
          },
        } satisfies EventStoreContext);
      const attentionItems: PaymentReconciliationAttentionItem[] = [
        ...(await sweepPaymentCreationReservations(deps, { startedAt, limit: params?.limit }, reconciliationContext)),
      ];
      const payments = await listPaymentsNeedingReconciliation(deps.db, params);
      const creationOwnerId = createId("claim");
      const creationLimit = Math.max(1, Math.min(params?.limit ?? 100, 500));
      const checkedCreations: string[] = [];
      let repaired = 0;
      let providerOperationsResolved = 0;

      // Claimed one at a time, so a claim does not run out while the ones before it are checked.
      while (checkedCreations.length < creationLimit) {
        const [creation] = await claimPaymentCreations(
          deps.db,
          creationOwnerId,
          1,
          params?.claimTtlMs,
          checkedCreations,
        );
        if (!creation) break;
        const { payment_id, operation_key } = creation;
        checkedCreations.push(operation_key);
        try {
          const outcome = await creationRecovery.reconcile(
            {
              paymentId: payment_id,
              operationKey: operation_key,
              ownerId: creationOwnerId,
              request: false,
            },
            reconciliationContext,
          );
          if (outcome?.resolved) providerOperationsResolved += 1;
          if (outcome && outcome.failures === 3)
            attentionItems.push({
              kind: "provider-operation",
              payment_id,
              operation_key,
              reason: "Payment creation or wallet acknowledgement is unresolved after three reconciliation attempts.",
            });
        } catch {
          attentionItems.push({
            kind: "provider-operation",
            payment_id,
            operation_key,
            reason: "Payment creation reconciliation did not acknowledge its local work.",
          });
        }
      }

      for (const payment of payments) {
        const reference = payment.processor_payment_reference;
        if (reference === null) continue;
        const providerResult = await lookupPaymentForReconciliation(() =>
          deps.processorGateway.retrievePaymentResult(reference),
        );
        if (!providerResult) {
          attentionItems.push({
            kind: "payment",
            payment_id: payment.payment_id,
            processor_payment_reference: reference,
            reason:
              providerResult === undefined
                ? paymentLookupFailed
                : "Provider payment lookup returned no support-safe result.",
          });
          continue;
        }

        const outcome = await applyProviderPaymentResult(payment, providerResult, reconciliationContext);
        if (outcome.repaired) {
          repaired += 1;
        }
        if (outcome.attention) {
          attentionItems.push(outcome.attention);
        }
      }

      // Provider operations are claimed only now, so the lookups above do not use up their claims.
      const claimTtlMs = params?.claimTtlMs ?? 120_000;
      const submitUntil = Date.now() + claimTtlMs - Math.min(30_000, claimTtlMs / 2);
      const providerOperations = await listPaymentProviderOperationsNeedingReconciliation(deps.db, params);
      const reportedOperationKeys = new Set<string>();
      let providerOperationsReached = 0;
      for (const operation of providerOperations) {
        // A claim that lapsed could be taken by another pass, so this one stops while its claims still hold.
        if (params?.claimOwnerId && Date.now() >= submitUntil) break;
        providerOperationsReached += 1;
        const outcome = await reconcileProviderOperation(operation, reconciliationContext);
        if (outcome.resolved) {
          providerOperationsResolved += 1;
        }
        if (outcome.repaired) {
          repaired += 1;
        }
        if (outcome.attention) {
          attentionItems.push(outcome.attention);
          reportedOperationKeys.add(operation.operation_key);
        }
      }
      if (params?.claimOwnerId) {
        await releaseProviderOperationClaims(deps.db, {
          operationKeys: providerOperations
            .slice(providerOperationsReached)
            .map((operation) => operation.operation_key),
          ownerId: params.claimOwnerId,
        });
      }

      // A parked refund stays in every pass's attention until an operator resumes it or the processor reports it.
      const parkedRefunds = await listParkedRefundEffectOperations(deps.db);
      for (const parked of parkedRefunds.listed) {
        if (parked.operation_key && reportedOperationKeys.has(parked.operation_key)) continue;
        attentionItems.push({ kind: "provider-operation", ...parked });
      }
      // The list is capped, so a pass that leaves parked refunds out says how many.
      if (parkedRefunds.unlisted) {
        attentionItems.push({ kind: "provider-operation", ...parkedRefunds.unlisted });
      }

      // A refund decision that still waits on a read model stays in every pass's attention too.
      const waitingRefunds = await deps.refundEffectWaits?.listOverdue();
      for (const waiting of waitingRefunds?.listed ?? []) {
        attentionItems.push({ kind: "refund-effect", ...waiting });
      }
      if (waitingRefunds?.unlisted) {
        attentionItems.push({ kind: "refund-effect", ...waitingRefunds.unlisted });
      }

      attentionItems.push(...(await unconfirmedRefundAttention()));

      const result = {
        checked: payments.length,
        repaired,
        attention: attentionItems.length,
        payment_ids: payments.map((payment) => payment.payment_id),
        provider_operations_checked: providerOperationsReached + checkedCreations.length,
        provider_operations_resolved: providerOperationsResolved,
        attention_items: attentionItems,
      };
      await recordPaymentReconciliationRun(deps.db, {
        reconciliationRunId: createId("rec"),
        kind: "payments",
        checked: result.checked,
        attention: result.attention,
        status: result.attention > 0 ? "attention-required" : "completed",
        summary: result,
        startedAt,
        completedAt: new Date().toISOString(),
      });
      return result;
    },
    async processWebhook(params, context) {
      // A report that was looked up is no delivery, so it counts in the job that found it.
      const recordTelemetry = "foundReport" in params ? () => undefined : recordWebhookTelemetry;
      let webhookEvent;
      try {
        webhookEvent = "foundReport" in params ? params.foundReport : await deps.processorGateway.parseWebhook(params);
      } catch (error) {
        const classified = paymentWebhookErrorFromUnknown(error);
        recordTelemetry({
          endpoint: "payments",
          failureClass: classified.failureClass,
          outcome: classified.retryable ? "failed" : "ignored",
          statusCode: classified.retryable ? 400 : 200,
          retryable: classified.retryable,
          providerEventId: classified.providerEventId,
          eventKind: classified.eventKind,
          causeCode: paymentWebhookFailureCause(classified),
        });
        throw classified;
      }
      if (!webhookEvent) {
        recordTelemetry({
          endpoint: "payments",
          failureClass: "unknown-event",
          outcome: "ignored",
          statusCode: 200,
          retryable: false,
        });
        return { received: true, ignored: true };
      }
      try {
        const inboxEntry = {
          tableName: "payments_provider_webhook_events",
          providerEventId: webhookEvent.eventId,
          providerName: webhookEvent.processorName,
          eventKind: webhookEvent.kind,
          providerObjectReference:
            webhookEvent.kind === "shared-payment-token-used" ||
            webhookEvent.kind === "shared-payment-token-deactivated"
              ? (webhookEvent.providerObjectReference ??
                webhookEvent.internalPaymentId ??
                webhookEvent.processorPaymentReference)
              : (webhookEvent.internalPaymentId ??
                webhookEvent.providerObjectReference ??
                webhookEvent.processorPaymentReference),
        };
        const namedIntent = await lookUpNamedIntent(deps, webhookEvent);
        await deps.cardDeclineStore.record(webhookEvent);
        const outerDeps = deps;
        let operationKey: string | null = null;
        let ignoredCause: ProviderWebhookTelemetryEvent["causeCode"];
        const committed = await deps.runWebhookTransaction(inboxEntry, async (transaction) => {
          const deps = { ...outerDeps, db: transaction.db, eventStore: transaction.eventStore };
          const { commandHandler } = createAggregateCommandHandler({
            eventStore: deps.eventStore,
            codec: createPassthroughDomainEventCodec<PaymentEvent>(),
            initialState: () => initialPaymentState,
            evolve: evolvePayment,
            decide: decideWebhookPayment,
          });
          const { commandHandler: refundCommandHandler, repository: refundRepository } = refundAggregate(
            deps.eventStore,
          );
          const targetReference =
            webhookEvent.processorSetupReference ??
            (webhookEvent.kind === "saved-payment-method-detached"
              ? webhookEvent.savedPaymentMethod?.providerReference
              : null) ??
            webhookEvent.processorPaymentReference;
          await transaction.lock(`target:${webhookEvent.processorName}:${targetReference}`);

          if (
            webhookEvent.kind === "shared-payment-token-used" ||
            webhookEvent.kind === "shared-payment-token-deactivated"
          ) {
            return { received: true, ignored: true };
          }

          if (webhookEvent.kind === "saved-payment-setup-succeeded") {
            const setupReference = webhookEvent.processorSetupReference ?? webhookEvent.processorPaymentReference;
            const setupSession = await getSavedCheckoutSetupSessionByProcessorReference(deps.db, setupReference);
            if (!setupSession) {
              throw new PaymentsDomainError(
                "Payment webhook setup session was not found.",
                "payment_webhook_target_not_ready",
              );
            }
            await transaction.lock(`account:${setupSession.account_id}`);
            await completeSavedCheckoutSetupSession(deps.db, {
              processorSetupReference: setupReference,
              processorStatus: webhookEvent.processorStatus,
              completedAt: webhookEvent.occurredAt,
            });
            if (webhookEvent.savedPaymentMethod) {
              const saved = await persistProcessorSavedPaymentMethod(deps, {
                accountId: setupSession.account_id as AccountId,
                providerCustomerReference: setupSession.provider_customer_reference,
                savedPaymentMethod: webhookEvent.savedPaymentMethod,
                agentGrantId: setupSession.agent_grant_id,
                consentId: setupSession.consent_id,
                consentText: setupSession.consent_text,
                isDefault: true,
                auditAction: "setup-webhook-saved",
              });
              operationKey = saved.operationKey;
              await publishCheckoutAffordances(setupSession.account_id as AccountId, context, transaction);
            }
            return { received: true, ignored: false };
          }

          if (webhookEvent.kind === "saved-payment-setup-failed") {
            const setupReference = webhookEvent.processorSetupReference ?? webhookEvent.processorPaymentReference;
            const setupSession = await getSavedCheckoutSetupSessionByProcessorReference(deps.db, setupReference);
            if (!setupSession) {
              throw new PaymentsDomainError(
                "Payment webhook setup session was not found.",
                "payment_webhook_target_not_ready",
              );
            }
            await transaction.lock(`account:${setupSession.account_id}`);
            await completeSavedCheckoutSetupSession(deps.db, {
              processorSetupReference: setupReference,
              processorStatus: webhookEvent.processorStatus,
              completedAt: webhookEvent.occurredAt,
            });
            return { received: true, ignored: false };
          }

          if (webhookEvent.kind === "saved-payment-method-detached" && webhookEvent.savedPaymentMethod) {
            const instrument = await getSavedCheckoutInstrumentByProviderReference(deps.db, {
              provider: webhookEvent.savedPaymentMethod.processorName,
              providerReference: webhookEvent.savedPaymentMethod.providerReference,
            });
            if (instrument) {
              await transaction.lock(`account:${instrument.account_id}`);
              await markSavedCheckoutInstrumentRemoved(deps.db, {
                accountId: instrument.account_id,
                instrumentId: instrument.instrument_id,
                timestamp: webhookEvent.occurredAt,
              });
              await recordSavedCheckoutInstrumentAudit(deps.db, {
                auditId: createId("audit"),
                instrumentId: instrument.instrument_id,
                accountId: instrument.account_id,
                action: "provider-detached",
                reason: webhookEvent.eventId,
                performedByAccountId: instrument.account_id,
                createdAt: webhookEvent.occurredAt,
              });
              await publishCheckoutAffordances(instrument.account_id as AccountId, context, transaction);
            }
            return { received: true, ignored: !instrument };
          }
          if (deps.walletFunding && (await deps.walletFunding.processWebhook(webhookEvent, context, transaction))) {
            return { received: true, ignored: false };
          }
          if (webhookEvent.kind === "payment-refunded" && webhookEvent.processorStatus !== "succeeded") {
            return refundFailedAtProcessor(transaction, refundAggregate(deps.eventStore), webhookEvent, context);
          }

          const namedByIntent = webhookKindsNamedByIntent.has(webhookEvent.kind);
          // What was asked about before the locks. The payment is read again here, under them.
          const paymentId =
            webhookEvent.internalPaymentId ??
            (await findPaymentIdByProcessorReference(
              deps.db,
              webhookEvent.processorName,
              webhookEvent.processorPaymentReference,
            )) ??
            namedIntent.paymentId;
          if (
            !webhookEvent.internalPaymentId &&
            paymentId?.startsWith("wfp_") &&
            deps.walletFunding &&
            (await deps.walletFunding.processWebhook(
              { ...webhookEvent, internalPaymentId: paymentId as PaymentId },
              context,
              transaction,
            ))
          ) {
            return { received: true, ignored: false };
          }

          if (!paymentId) {
            if (
              !webhookEvent.internalPaymentId &&
              webhookEvent.kind === "payment-captured" &&
              webhookEvent.processorPaymentKind === "payment-intent"
            ) {
              return { received: true, ignored: true, failure_class: "unknown-event" };
            }
            throw new PaymentWebhookTargetUnknown();
          }

          await transaction.lock(paymentLockKey(paymentId));
          const { state } = await aggregate(transaction.eventStore).repository.load(`payments.payment-${paymentId}`);
          let payment = state.creation ? paymentStateToDetailRow(state) : await getPaymentById(deps.db, paymentId);
          if (!payment) {
            throw new PaymentWebhookTargetUnknown();
          }
          const refundOrderIds = webhookEvent.orderIds ?? [];
          if (webhookEvent.kind === "payment-refunded") {
            const paymentOrders = payment.order_ids;
            if (
              webhookEvent.currencyCode !== payment.currency_code ||
              !refundOrderIds.length ||
              !refundOrderIds.every((orderId) => paymentOrders.includes(orderId))
            )
              return { received: true, ignored: true };
          }
          await transaction.lock(`account:${payment.buyer_account_id}`);
          const streamId = `payments.payment-${payment.payment_id}`;
          // Reconciliation reports a capture whose money already went back. Part of it may be in dispute, which
          // needs the capture on record, so only a payment that had failed is refused for that.
          if (
            webhookEvent.kind === "payment-captured" &&
            !payment.captured_at &&
            (webhookEvent.returnedMoney === "all" || (webhookEvent.returnedMoney && state.status === "failed"))
          ) {
            throw new PaymentWebhookInvariant("RecordPaymentCapture:validation_failed");
          }
          // Reconciliation also reports a payment that was made for other money than was asked for.
          const asked = { amount: payment.processor_amount, currencyCode: payment.currency_code };
          if (
            webhookEvent.kind === "payment-captured" &&
            !payment.captured_at &&
            webhookEvent.amount !== undefined &&
            !isCapturedInFull(webhookEvent, asked)
          ) {
            throw new PaymentWebhookInvariant("RecordPaymentCapture:validation_failed");
          }
          if (
            webhookEvent.kind === "payment-cancelled" &&
            payment.status !== "cancelled" &&
            isForAnotherAmount(webhookEvent, asked)
          ) {
            throw new PaymentWebhookInvariant("CancelPayment:validation_failed");
          }
          if (state.creation && state.status === "provider-pending") {
            // Money moved on a payment whose creation is not settled yet, so the report has to come again.
            if (namedByIntent) {
              throw new PaymentsDomainError(
                "Payment webhook target is still being created.",
                "payment_webhook_target_not_ready",
              );
            }
            const outcome = attachingWebhookOutcomes[webhookEvent.kind];
            const attached =
              outcome &&
              (await attachPaymentCreation(
                transaction,
                state,
                {
                  processorName: webhookEvent.processorName,
                  processorPaymentKind: webhookEvent.processorPaymentKind,
                  processorPaymentReference: webhookEvent.processorPaymentReference,
                  internalPaymentId: webhookEvent.internalPaymentId,
                  processorStatus: webhookEvent.processorStatus,
                  occurredAt: webhookEvent.occurredAt,
                  outcome,
                  failureCode: webhookEvent.failureCode,
                  failureMessage: webhookEvent.failureMessage,
                },
                webhookEvent.occurredAt,
                context,
              ));
            if (!attached) return { received: true, ignored: true };
            payment = paymentStateToDetailRow(attached);
          } else if (state.creation || namedByIntent) {
            let ownReference =
              (!state.creation || Boolean(state.providerAttachedAt)) &&
              payment.processor_name === webhookEvent.processorName;
            if (
              ownReference &&
              (payment.processor_payment_reference !== webhookEvent.processorPaymentReference ||
                payment.processor_payment_kind !== webhookEvent.processorPaymentKind)
            ) {
              ownReference = false;
              if (
                namedByIntent &&
                webhookEvent.processorPaymentKind === "payment-intent" &&
                payment.processor_payment_kind === "checkout-session" &&
                payment.processor_payment_reference
              ) {
                // No answer about this session says nothing about the intent, so the report has to come again. That is
                // also so when the payment got its session only after it was looked up.
                const intentReference =
                  namedIntent.session?.reference === payment.processor_payment_reference
                    ? namedIntent.session.intentReference
                    : null;
                if (!intentReference) {
                  throw new PaymentsDomainError(
                    "Payment webhook session did not name its payment intent.",
                    "payment_webhook_target_not_ready",
                  );
                }
                ownReference = intentReference === webhookEvent.processorPaymentReference;
              }
            }
            if (!ownReference) {
              if (!namedByIntent) return { received: true, ignored: true };
              ignoredCause = "payment_webhook_reference_mismatch";
              return { received: true, ignored: true, failure_class: "handler-failure" };
            }
          }

          switch (webhookEvent.kind) {
            case "payment-authorized":
              await commandHandler({
                streamId,
                command: {
                  type: "RecordPaymentAuthorization",
                  processorStatus: webhookEvent.processorStatus,
                  authorizedAt: webhookEvent.occurredAt,
                },
                context,
              });
              break;
            case "payment-captured": {
              if (state.status === "failed") {
                try {
                  await holdOrdersAgain(deps, payment, webhookEvent.occurredAt);
                } catch (error) {
                  if (!(error instanceof PaymentsDomainError)) throw error;
                  throw new PaymentWebhookInvariant("RecordPaymentCapture:validation_failed");
                }
              }
              if (webhookEvent.savedPaymentMethod) {
                const customer =
                  webhookEvent.savedPaymentMethod.providerCustomerReference ??
                  (
                    await getProviderCustomer(deps.db, {
                      accountId: payment.buyer_account_id,
                      provider: webhookEvent.savedPaymentMethod.processorName,
                    })
                  )?.provider_customer_reference;
                if (customer) {
                  await persistProcessorSavedPaymentMethod(deps, {
                    accountId: payment.buyer_account_id as AccountId,
                    providerCustomerReference: customer,
                    savedPaymentMethod: webhookEvent.savedPaymentMethod,
                    consentId: webhookEvent.savedPaymentConsentId ?? null,
                    consentText: webhookEvent.savedPaymentConsentText ?? SAVE_PAYMENT_CONSENT_TEXT,
                    isDefault: true,
                    auditAction: "payment-consent-saved",
                  });
                  await publishCheckoutAffordances(payment.buyer_account_id as AccountId, context, transaction);
                }
              }
              await commandHandler({
                streamId,
                command: {
                  type: "RecordPaymentCapture",
                  processorStatus: webhookEvent.processorStatus,
                  capturedAt: webhookEvent.occurredAt,
                },
                context,
              });
              break;
            }
            case "payment-failed":
              await commandHandler({
                streamId,
                command: {
                  type: "RecordPaymentFailure",
                  processorStatus: webhookEvent.processorStatus,
                  failureCode: webhookEvent.failureCode,
                  failureMessage: webhookEvent.failureMessage,
                  failedAt: webhookEvent.occurredAt,
                },
                context,
              });
              await markPaymentCreationReservationInactive(deps.db, {
                paymentId: payment.payment_id,
                status: "failed",
                updatedAt: webhookEvent.occurredAt,
              });
              break;
            case "payment-cancelled":
              if (
                webhookEvent.processorPaymentKind !== "payment-intent" ||
                payment.processor_payment_kind !== "payment-intent"
              ) {
                return { received: true, ignored: true };
              }
              await commandHandler({
                streamId,
                command: {
                  type: "CancelPayment",
                  cancelledAt: webhookEvent.occurredAt,
                },
                context,
              });
              await markPaymentCreationReservationInactive(deps.db, {
                paymentId: payment.payment_id,
                status: "released",
                updatedAt: webhookEvent.occurredAt,
              });
              break;
            case "payment-refunded": {
              const { amount, currencyCode, orderIdsTruncated, refundId, refundedAmount } = webhookEvent;
              const processorRefundReference =
                webhookEvent.processorRefundReference ?? webhookEvent.providerObjectReference;
              if (
                !processorRefundReference ||
                !amount ||
                // Only the request can say which orders a list that is cut short leaves out.
                (orderIdsTruncated && !refundId) ||
                state.issuedRefunds.some((issued) => issued.processorRefundReference === processorRefundReference)
              )
                return { received: true, ignored: true };

              // The processor reports only what it returned. Wallet balance applied at checkout is
              // not part of its totals, so compare against the processor's share of earlier refunds.
              const processorRefundedAmount = subtractMoney(state.refundedAmount, state.balanceCreditRefundedAmount);
              // Reject before either stream advances so corrected evidence can retry the same inbox event.
              if (refundedAmount != null) {
                assert(
                  compareMoney(refundedAmount, addMoney(processorRefundedAmount, amount)) === 0,
                  "Cumulative refunded amount must match the refund delta.",
                );
              }

              let balanceCreditRefundAmount = "0.00";
              let orderIds = refundOrderIds;
              if (refundId) {
                const request = state.refundRequests.find((entry) => entry.refundId === refundId);
                const refundStreamId = `payments.refund-${refundId}`;
                const { state: refund } = await refundRepository.load(refundStreamId);
                // The processor can report a refund before its request is recorded here.
                if (!request && refund.refundId === null) {
                  throw new PaymentsDomainError(
                    "Payment webhook refund request was not found.",
                    "payment_webhook_target_not_ready",
                  );
                }
                // The processor returned either the whole request, or the request less the part
                // that goes back to wallet balance. Any other amount is not this refund.
                if (request && compareMoney(amount, request.amount) !== 0) {
                  balanceCreditRefundAmount = request.balanceCreditRefundAmount;
                }
                const requestedAmount = addMoney(amount, balanceCreditRefundAmount);
                if (
                  request &&
                  orderIdsTruncated &&
                  refundOrderIds.every((id, index) => id === request.orderIds[index])
                ) {
                  orderIds = request.orderIds;
                }
                // Order matters: the Payment allocates the refund in the supplied order.
                if (
                  !request ||
                  refund.paymentId !== state.paymentId ||
                  refund.processorName !== webhookEvent.processorName ||
                  (refund.processorRefundReference && refund.processorRefundReference !== processorRefundReference) ||
                  refund.currencyCode !== currencyCode ||
                  refund.amount !== requestedAmount ||
                  request.amount !== requestedAmount ||
                  request.orderIds.length !== orderIds.length ||
                  refund.orderIds.length !== orderIds.length ||
                  !orderIds.every((id, index) => id === request.orderIds[index] && id === refund.orderIds[index])
                )
                  return { received: true, ignored: true };
                await refundCommandHandler({
                  streamId: refundStreamId,
                  command: {
                    type: "RecordRefundIssued",
                    processorRefundReference,
                    processorStatus: webhookEvent.processorStatus,
                    balanceCreditRefundAmount,
                    issuedAt: webhookEvent.occurredAt,
                  },
                  context,
                });
                // Nothing is left waiting on a refund the processor holds, whether it was still being
                // submitted or had been parked for an operator.
                const closedAt = new Date().toISOString();
                const effectOrderId = refund.orderIds[0];
                if (effectOrderId) {
                  await recordRefundEffectAtProcessor(transaction.db, {
                    orderId: effectOrderId,
                    refundId,
                    amount: requestedAmount,
                    now: closedAt,
                  });
                }
                await completeRefundEffectOperation(transaction.db, {
                  operationKey: refundEffectOperationKey(refundId),
                  providerObjectReference: processorRefundReference,
                  completedAt: closedAt,
                });
              }
              await commandHandler({
                streamId,
                command: {
                  type: "RecordPaymentRefund",
                  refundId: refundId ? (refundId as RefundId) : null,
                  orderIds,
                  processorStatus: webhookEvent.processorStatus,
                  processorRefundReference,
                  amount: addMoney(amount, balanceCreditRefundAmount),
                  balanceCreditRefundAmount,
                  refundedAmount:
                    refundedAmount == null
                      ? null
                      : addMoney(
                          addMoney(refundedAmount, state.balanceCreditRefundedAmount),
                          balanceCreditRefundAmount,
                        ),
                  refundedAt: webhookEvent.occurredAt,
                },
                context,
              });
              break;
            }
            case "payment-early-fraud-warning":
              await commandHandler({
                streamId,
                command: {
                  type: "RecordPaymentEarlyFraudWarning",
                  providerEventId: webhookEvent.eventId,
                  earlyFraudWarningId: webhookEvent.providerObjectReference ?? webhookEvent.eventId,
                  providerChargeReference: webhookEvent.providerChargeReference ?? null,
                  processorStatus: webhookEvent.processorStatus,
                  fraudType: webhookEvent.fraudType ?? webhookEvent.failureCode,
                  chargeDisputed: Boolean(webhookEvent.chargeDisputed),
                  receivedAt: webhookEvent.occurredAt,
                },
                context,
              });
              if (
                webhookEvent.chargeDisputed === false &&
                !payment.disputed_at &&
                (payment.status === "captured" || payment.status === "partially-refunded")
              ) {
                const refundableAmount = subtractMoney(payment.amount, payment.refunded_amount);
                if (compareMoney(refundableAmount, "0.00") > 0) {
                  const prepared = await prepareRefund(
                    transaction,
                    {
                      refundId: fraudRefundId(webhookEvent.providerObjectReference ?? webhookEvent.eventId),
                      paymentId: payment.payment_id as PaymentId,
                      orderIds: payment.order_ids,
                      amount: refundableAmount,
                      reason: `Stripe early fraud warning ${webhookEvent.providerObjectReference ?? webhookEvent.eventId}.`,
                    },
                    context,
                    { payment: commandHandler, refund: refundCommandHandler },
                  );
                  if (prepared.outcome === "prepared" && prepared.newRequest) {
                    operationKey = await enqueueWebhookProviderOperation(deps.db, {
                      key: fraudRefundOperationKey(prepared.refundId),
                      kind: "early-fraud-refund",
                      providerName: webhookEvent.processorName,
                      accountId: payment.buyer_account_id,
                      paymentId: payment.payment_id,
                      targetReference: prepared.processorPaymentReference,
                    });
                  }
                }
              }
              break;
            case "payment-fraud-review-opened":
              await commandHandler({
                streamId,
                command: {
                  type: "RecordPaymentFraudReviewOpened",
                  providerEventId: webhookEvent.eventId,
                  providerReviewId: webhookEvent.providerObjectReference ?? webhookEvent.eventId,
                  providerChargeReference: webhookEvent.providerChargeReference ?? null,
                  processorStatus: webhookEvent.processorStatus,
                  reason: webhookEvent.fraudReviewReason ?? webhookEvent.failureCode,
                  openedAt: webhookEvent.occurredAt,
                },
                context,
              });
              break;
            case "payment-fraud-review-closed":
              await commandHandler({
                streamId,
                command: {
                  type: "RecordPaymentFraudReviewClosed",
                  providerEventId: webhookEvent.eventId,
                  providerReviewId: webhookEvent.providerObjectReference ?? webhookEvent.eventId,
                  providerChargeReference: webhookEvent.providerChargeReference ?? null,
                  processorStatus: webhookEvent.processorStatus,
                  reason: webhookEvent.fraudReviewReason ?? webhookEvent.failureCode,
                  outcome: webhookEvent.fraudReviewOutcome,
                  closedAt: webhookEvent.occurredAt,
                },
                context,
              });
              break;
            case "payment-disputed":
              await commandHandler({
                streamId,
                command: {
                  type: "RecordPaymentDispute",
                  providerEventId: webhookEvent.eventId,
                  providerDisputeId: webhookEvent.providerObjectReference ?? webhookEvent.eventId,
                  providerChargeReference: webhookEvent.providerChargeReference ?? null,
                  processorStatus: webhookEvent.processorStatus,
                  disputeStatus: webhookEvent.failureCode,
                  disputeMessage: webhookEvent.disputeStatus ?? webhookEvent.failureMessage,
                  disputeLifecycleState: webhookEvent.disputeLifecycleState,
                  disputeReason: webhookEvent.disputeReason,
                  disputeEvidenceDueAt: webhookEvent.disputeEvidenceDueAt,
                  fundsWithdrawn: webhookEvent.disputeFundsWithdrawn ?? null,
                  amount: webhookEvent.amount ?? null,
                  disputedAt: webhookEvent.occurredAt,
                },
                context,
              });
              break;
            case "saved-payment-method-detached":
              break;
            default:
              assert(false, "Unhandled payment webhook kind.");
          }

          if (webhookEvent.liabilityShiftOutcome) {
            await commandHandler({
              streamId,
              command: {
                type: "RecordPaymentLiabilityShiftOutcome",
                providerEventId: webhookEvent.eventId,
                threeDSecureRequested: webhookEvent.liabilityShiftOutcome.threeDSecureRequested,
                status: webhookEvent.liabilityShiftOutcome.status,
                authenticationResult: webhookEvent.liabilityShiftOutcome.authenticationResult,
                radarRiskLevel: webhookEvent.liabilityShiftOutcome.radarRiskLevel ?? null,
                recordedAt: webhookEvent.occurredAt,
              },
              context,
            });
          }

          return { received: true, ignored: false };
        });
        if (operationKey && !committed.result.ignored) await tryWebhookProviderOperation(deps, operationKey);
        recordTelemetry({
          endpoint: "payments",
          failureClass: committed.result.failure_class ?? null,
          outcome: committed.result.ignored ? "ignored" : "processed",
          statusCode: 200,
          retryable: false,
          providerEventId: webhookEvent.eventId,
          eventKind: webhookEvent.kind,
          invariantCode: committed.invariantCode,
          ...(ignoredCause ? { causeCode: ignoredCause } : {}),
        });
        return committed.result;
      } catch (error) {
        const classified = paymentWebhookErrorFromUnknown(error, {
          providerEventId: webhookEvent.eventId,
          eventKind: webhookEvent.kind,
        });
        recordTelemetry({
          endpoint: "payments",
          failureClass: classified.failureClass,
          outcome: classified.retryable ? "failed" : "ignored",
          statusCode: classified.retryable ? 400 : 200,
          retryable: classified.retryable,
          providerEventId: webhookEvent.eventId,
          eventKind: webhookEvent.kind,
          causeCode: paymentWebhookFailureCause(classified),
        });
        throw classified;
      }
    },
    async reconcileOrderPaymentBeforeDeadline({ orderId, buyerAccountId, paymentId }, context) {
      // The reservation can precede both the Payment page and Ordering's payment-created reaction.
      let paymentIds: Set<string>;
      let unverified = false;
      let unreachable = false;
      try {
        paymentIds = new Set(await listPaymentIdsForOrderDeadline(deps.db, orderId, buyerAccountId));
      } catch {
        paymentIds = new Set();
        unverified = true;
      }
      if (paymentId) paymentIds.add(paymentId);

      // Check durable captures before an unverifiable attempt can influence the deadline decision.
      const payments: PaymentDetailRow[] = [];
      for (const id of paymentIds) {
        try {
          const { state } = await readPaymentState(id);
          if (
            !state.paymentId ||
            state.buyerAccountId !== buyerAccountId ||
            !state.orderIds.includes(orderId as OrderId)
          ) {
            unverified = true;
            continue;
          }
          if (state.capturedAt) return "captured";
          // The processor holds nothing to collect for a cancelled payment or one it never accepted.
          if (state.status === "cancelled") continue;
          if (state.failureCode === "payment_creation_rejected" && !state.providerAttachedAt) continue;
          payments.push(paymentStateToDetailRow(state));
        } catch {
          unverified = true;
        }
      }

      // A failed payment that was captured after all is recorded only when no other payment is open for its orders.
      payments.sort((left, right) => Number(left.status === "failed") - Number(right.status === "failed"));
      let open = false;
      for (const payment of payments) {
        if (unreachable) break;
        const reference = payment.processor_payment_reference;
        if (reference === null) {
          unverified = true;
          continue;
        }
        if (payment.processor_payment_kind === "balance-credit") {
          if (payment.status === "pending-confirmation") unverified = true;
          continue;
        }

        let confirmedCapture = false;
        try {
          const found = verifiedProviderResult(payment, await deps.processorGateway.retrievePaymentResult(reference));
          // A payment Ordering has not seen yet can still move the order's deadline, so it is not ended here.
          const unseen =
            payment.payment_id !== paymentId &&
            Date.now() - Date.parse(payment.created_at) < PAYMENT_UNSEEN_BY_ORDERING_MS;
          const closure =
            found && found.outcome !== "captured" && !unseen
              ? await deps.processorGateway.closePayment(reference)
              : null;
          const current = closure ? verifiedProviderResult(payment, closure.result) : found;
          if (current && hasNothingLeftToRecord(payment, current)) continue;
          if (current?.outcome === "captured") {
            confirmedCapture = true;
            const outcome = await applyProviderPaymentResult(payment, current, context);
            if (!outcome.attention) return "captured";
          } else if (!current || !closure) {
            unverified = true;
          } else if (!closure.closed) {
            open = true;
          } else if ((await applyProviderPaymentResult(payment, current, context)).attention) {
            unverified = true;
          }
        } catch (error) {
          unverified = true;
          unreachable = isProcessorUnreachable(error);
        }

        // A webhook or the background reconciler can append a capture during the lookup or command.
        try {
          if ((await readPaymentState(payment.payment_id)).state.capturedAt) return "captured";
        } catch {
          unverified = true;
        }
        if (confirmedCapture) return "capture-not-recorded";
      }

      // A payment can start, or an earlier one capture, while the others were being checked.
      try {
        for (const id of await listPaymentIdsForOrderDeadline(deps.db, orderId, buyerAccountId)) {
          if (!paymentIds.has(id)) unverified = true;
        }
        for (const payment of payments) {
          if ((await readPaymentState(payment.payment_id)).state.capturedAt) return "captured";
        }
      } catch {
        unverified = true;
      }

      if (unreachable) return "processor-unreachable";
      if (unverified) throw new Error("Payment for the order deadline is not yet verifiable.");
      return open ? "payment-open" : "not-captured";
    },
    async readLostPaymentCoverage({ orderId, paymentId }) {
      const { state } = await readPaymentState(paymentId);
      if (!state.orderIds.includes(orderId as OrderId)) return "not-lost";
      if (paymentDisputeAnswer(state.disputes).dispute_state !== "lost") return "not-lost";
      return compareMoney(amountNotReturnedByLostDisputes(state), "0.00") === 0 ? "whole" : "part";
    },
    async readOrderRefundedInFull({ orderId, paymentId }) {
      const { state } = await readPaymentState(paymentId);
      return isOrderRefundedInFull(state, orderId as OrderId);
    },
    submitDisputeEvidence: (dispute, context) =>
      submitPaymentDisputeEvidence(
        {
          db: deps.db,
          processorGateway: deps.processorGateway,
          commandHandler,
        },
        dispute,
        context,
      ),
    publicConfig,
    projectors: [
      createProjectionHandlerSet({
        projectionName: "payments-payment-projection",
        handlers: buildPaymentProjectionHandlers(deps.db),
      }),
      createProjectionHandlerSet({
        projectionName: PAYMENTS_PAYMENT_TRANSACTIONAL_EMAIL_PROJECTION,
        handlers: buildPaymentTransactionalEmailProjectionHandlers(
          deps.db,
          notificationOutbox,
          PAYMENTS_PAYMENT_TRANSACTIONAL_EMAIL_PROJECTION,
        ),
      }),
    ],
  };
}

type ReconcileOrderPaymentBeforeDeadline = (
  order: Readonly<{ orderId: string; buyerAccountId: string; paymentId?: string }>,
  context: EventStoreContext,
) => Promise<"captured" | "not-captured" | "capture-not-recorded" | "payment-open" | "processor-unreachable">;

/** How long a new payment may take to reach Ordering before the deadline decides without it. */
const PAYMENT_UNSEEN_BY_ORDERING_MS = 15 * 60 * 1000;

/** The processor did not answer or cannot serve anyone now, unlike an answer about one payment. */
function isProcessorUnreachable(error: unknown) {
  if (!(error instanceof ProviderAdapterError)) return error instanceof TypeError; // `fetch` lost its connection.
  const status = error.providerStatus;
  return status === undefined ? error.category === "provider_unavailable" : status === 429 || status >= 500;
}

/** The orders of a payment about to start. One whose payment deadline passed is about to be cancelled. */
async function loadOrdersForNewPayment(db: PgQueryable, orderIds: readonly OrderId[], accountId: AccountId) {
  const orders = await loadAccountOrders(db, orderIds, accountId);
  for (const order of orders) {
    if (!order.payment_deadline_at || Date.now() < new Date(order.payment_deadline_at).getTime()) continue;
    // An earlier payment can have moved the deadline, which only Ordering knows.
    const earlier = await listPaymentIdsForOrderDeadline(db, order.order_id, accountId, true);
    if (earlier.length === 0) throw new PaymentsDomainError("The time to pay for this order has passed.");
  }
  return orders;
}

/**
 * Lets a payment that failed be recorded as captured. An order takes one captured payment, and after the failure the
 * buyer can have started another one.
 */
async function holdOrdersAgain(
  { db, eventStore }: Pick<PaymentRuntimeDeps, "db" | "eventStore">,
  payment: PaymentDetailRow,
  updatedAt: string,
) {
  const message = "This payment was captured after it failed and its orders have another payment.";
  const { repository } = paymentAggregate(eventStore);
  for (const orderId of payment.order_ids) {
    for (const id of await listPaymentIdsForOrderDeadline(db, orderId, payment.buyer_account_id)) {
      if (id === payment.payment_id) continue;
      const { status } = (await repository.load(`payments.payment-${id}`)).state;
      assert(status === "failed" || status === "cancelled", message);
    }
  }
  // A payment that started since then has reserved the orders.
  assert(await restorePaymentCreationReservation(db, { paymentId: payment.payment_id, updatedAt }), message);
}

/** The payment failed and the processor refunded all it captured, so both sides agree that nothing was paid. */
function hasNothingLeftToRecord(payment: PaymentDetailRow, result: ProcessorPaymentReconciliationResult) {
  return (
    payment.status === "failed" &&
    result.outcome === "captured" &&
    result.returnedMoney === "all" &&
    !providerResultMismatch(payment, result)
  );
}

function verifiedProviderResult(payment: PaymentDetailRow, result: ProcessorPaymentReconciliationResult | null) {
  return result &&
    result.outcome !== "unknown" &&
    result.processorPaymentKind === payment.processor_payment_kind &&
    !providerResultMismatch(payment, result)
    ? result
    : null;
}

/** Asks for all of an account's saved methods at once, so one without an answer does not hold up the rest. */
async function lookUpSavedPaymentMethods(
  gateway: PaymentProcessorGateway,
  instruments: readonly SavedCheckoutInstrumentRow[],
) {
  const active = instruments.filter((entry) => entry.provider_reference && entry.readiness !== "removed");
  const lookups = await Promise.allSettled(
    active.map((entry) => gateway.retrieveSavedPaymentMethod(entry.provider_reference)),
  );
  return {
    answered: lookups.flatMap((lookup, index) =>
      lookup.status === "fulfilled" ? [{ instrument: active[index]!, providerMethod: lookup.value }] : [],
    ),
    failure: lookups.find((lookup) => lookup.status === "rejected"),
  };
}
