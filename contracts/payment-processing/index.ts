import type { AccountId, OrderId, PaymentId, TypedUlid } from "@chase-sets/primitives/typed-ids";
import type { ProviderWriteWindow, ProviderCancelGovernance } from "@chase-sets/evidence-window-provider-write";

export type ProcessorPaymentId = PaymentId | TypedUlid<"wfp">;

export type PaymentCurrencyCode = "usd";
export type PaymentProcessorName = "stripe";
export type ProcessorPaymentKind = "checkout-session" | "payment-intent" | "balance-credit";
export type ProcessorPaymentMethodCategory = "card" | "bank-account" | "platform-credit";
export type ProcessorSavedPaymentReadiness = "ready" | "setup-required" | "removed";
export type ProcessorThreeDSecureRequest = "automatic" | "any";
export type ProcessorLiabilityShiftStatus =
  | "not-requested"
  | "requested"
  | "shifted"
  | "not-shifted"
  | "attempted"
  | "authentication-failed"
  | "unknown";

export type ProcessorLiabilityShiftOutcome = Readonly<{
  threeDSecureRequested: ProcessorThreeDSecureRequest | null;
  status: ProcessorLiabilityShiftStatus;
  authenticationResult: string | null;
  radarRiskLevel?: string | null;
}>;
export type ProcessorPaymentDisputeLifecycleState = "created" | "updated" | "won" | "lost";

export type PaymentProcessorPublicConfig = Readonly<{
  processorName: PaymentProcessorName;
  publishableKey: string | null;
  confirmationExperience: "processor-managed-form";
  dynamicPaymentMethods: boolean;
  sensitivePaymentDetailsHandledByProcessor: boolean;
  agenticPaymentHandlers?: readonly AgenticPaymentHandlerDeclaration[];
}>;

export type CreateProcessorPaymentInput = Readonly<{
  paymentId: ProcessorPaymentId;
  confirmationTokenId?: string | null;
  creationDispatch?: PaymentCreationDispatch;
  purpose?: "wallet-funding";
  evidenceWindow?: ProviderWriteWindow | null;
  buyerAccountId: AccountId;
  orderIds: readonly OrderId[];
  amount: string;
  currencyCode: PaymentCurrencyCode;
  paymentMethodCategory: ProcessorPaymentMethodCategory;
  description: string;
  returnUrl?: string | null;
  idempotencyKey?: string | null;
  providerCustomerReference?: string | null;
  clientRiskContext?: Readonly<{
    ipAddress?: string | null;
    userAgent?: string | null;
    ipCollected?: boolean;
    userAgentCollected?: boolean;
  }> | null;
  cardAuthentication?: Readonly<{
    requestThreeDSecure: ProcessorThreeDSecureRequest;
    reasonCodes: readonly string[];
  }> | null;
  marketplaceRiskMetadata?: Readonly<Record<string, string | number | boolean | null | undefined>> | null;
  savedCheckoutInstrument?: Readonly<{
    instrumentId: string;
    providerCustomerReference?: string | null;
    providerReference: string;
    confirmationExperience: "trusted-payment-step" | "off-session-token";
    displayLabel?: string | null;
    /** With it, only the types a method of this category can have are allowed for the payment. */
    paymentMethodCategory?: "card" | "bank-account" | null;
  }> | null;
  savePaymentMethod?: Readonly<{
    providerCustomerReference: string;
    consentId: string;
    consentText: string;
  }> | null;
}>;

/** Stripe Tokens are opaque, single-use inputs, not checkout or payment identities. */
export function isPaymentConfirmationTokenId(value: unknown): value is string {
  return typeof value === "string" && /^ctoken_[A-Za-z0-9_]{1,200}$/.test(value);
}

export class DeferredPaymentNotSent extends Error {}

/** Request-scoped authority; callers must not serialize this with provider inputs. */
export type PaymentCreationDispatch = Readonly<{
  claim: (wireKey: string, digest: string | null) => Promise<number>;
  pin?: PaymentCreationWirePin;
}>;

export type PaymentCreationWirePin = Readonly<{
  wireKey: string;
  digest: string;
  journalDeadline: string | null;
}>;

export type CreatedProcessorCustomer = Readonly<{
  processorName: PaymentProcessorName;
  providerCustomerReference: string;
}>;

export type CreateProcessorCustomerInput = Readonly<{
  evidenceWindow?: ProviderWriteWindow | null;
  accountId: AccountId;
  displayName?: string | null;
  email?: string | null;
  idempotencyKey?: string | null;
}>;

export type CreatedProcessorSetupSession = Readonly<{
  processorName: PaymentProcessorName;
  processorSetupKind: "checkout-setup-session" | "setup-intent";
  processorSetupReference: string;
  processorClientSecret: string | null;
  processorRedirectUrl: string | null;
  processorStatus: string;
}>;

export type CreateProcessorSetupSessionInput = Readonly<{
  evidenceWindow?: ProviderWriteWindow | null;
  setupReferenceId?: string;
  accountId: AccountId;
  providerCustomerReference: string;
  currencyCode: PaymentCurrencyCode;
  returnUrl?: string | null;
  uiMode?: "hosted" | "embedded";
  consentId: string;
  consentText: string;
  idempotencyKey?: string | null;
}>;

export type ProcessorSavedPaymentMethod = Readonly<{
  processorName: PaymentProcessorName;
  providerCustomerReference: string | null;
  providerReference: string;
  paymentMethodFingerprint?: string | null;
  paymentMethodCategory: ProcessorPaymentMethodCategory;
  displayLabel: string;
  readiness: ProcessorSavedPaymentReadiness;
  allowRedisplay: "always" | "limited" | "unspecified";
  removed: boolean;
}>;

export type ProcessorSetupSessionResult = Readonly<{
  processorName: PaymentProcessorName;
  processorSetupReference: string;
  processorStatus: string;
  setupIntentReference: string | null;
  savedPaymentMethod: ProcessorSavedPaymentMethod | null;
}>;

export type ProcessorSetupSessionCancellationResult =
  | Readonly<{ outcome: "cancelled"; processorStatus: "canceled" }>
  | Readonly<{ outcome: "already-terminal"; processorStatus: "canceled" | "succeeded" }>
  | Readonly<{ outcome: "not-found" }>
  | Readonly<{ outcome: "refused"; reason: "invalid-reference"; httpStatus: null }>
  | Readonly<{ outcome: "refused"; reason: "transport-failure"; httpStatus: null }>
  | Readonly<{ outcome: "refused"; reason: "provider-rejected"; httpStatus: number }>
  | Readonly<{ outcome: "refused"; reason: "unexpected-status"; httpStatus: 200 }>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, expectedKeys: readonly string[]) {
  const actualKeys = Object.keys(value);
  return actualKeys.length === expectedKeys.length && expectedKeys.every((key) => Object.hasOwn(value, key));
}

export function parseProcessorSetupSessionCancellationResult(
  value: unknown,
): ProcessorSetupSessionCancellationResult | null {
  if (!isRecord(value) || typeof value.outcome !== "string") {
    return null;
  }

  if (value.outcome === "cancelled") {
    return hasExactKeys(value, ["outcome", "processorStatus"]) && value.processorStatus === "canceled"
      ? { outcome: "cancelled", processorStatus: "canceled" }
      : null;
  }

  if (value.outcome === "already-terminal") {
    return hasExactKeys(value, ["outcome", "processorStatus"]) &&
      (value.processorStatus === "canceled" || value.processorStatus === "succeeded")
      ? { outcome: "already-terminal", processorStatus: value.processorStatus }
      : null;
  }

  if (value.outcome === "not-found") {
    return hasExactKeys(value, ["outcome"]) ? { outcome: "not-found" } : null;
  }

  if (value.outcome !== "refused" || !hasExactKeys(value, ["outcome", "reason", "httpStatus"])) {
    return null;
  }

  if (value.reason === "invalid-reference" || value.reason === "transport-failure") {
    return value.httpStatus === null ? { outcome: "refused", reason: value.reason, httpStatus: null } : null;
  }

  if (value.reason === "provider-rejected") {
    return typeof value.httpStatus === "number" &&
      Number.isInteger(value.httpStatus) &&
      value.httpStatus >= 100 &&
      value.httpStatus <= 599
      ? { outcome: "refused", reason: "provider-rejected", httpStatus: value.httpStatus }
      : null;
  }

  if (value.reason === "unexpected-status") {
    return value.httpStatus === 200 ? { outcome: "refused", reason: "unexpected-status", httpStatus: 200 } : null;
  }

  return null;
}

export type AgenticPaymentHandlerDeclaration = Readonly<{
  id: "stripe-shared-payment-token";
  provider: "stripe";
  type: "shared_payment_token";
  confirmationExperience: "server-confirmed-payment-intent";
}>;

export type AgenticProcessorPaymentInput = CreateProcessorPaymentInput &
  Readonly<{
    agenticPayment: Readonly<{
      kind: "stripe-shared-payment-token";
      sharedPaymentGrantedToken: string;
    }>;
  }>;

export type CreatedProcessorPayment = Readonly<{
  processorName: PaymentProcessorName;
  processorPaymentKind: ProcessorPaymentKind;
  processorPaymentReference: string;
  processorClientSecret: string | null;
  processorRedirectUrl: string | null;
  processorStatus: string;
  /** Normalized evidence from the response, not from the request. */
  outcome?: ProcessorPaymentReconciliationOutcome;
  internalPaymentId?: ProcessorPaymentId | null | undefined;
  /** What the processor says it holds, as in a reconciliation result. A capture that says neither is not believed. */
  amount?: string | null;
  currencyCode?: string | null;
}>;

export type ProcessorPaymentReconciliationOutcome =
  | "pending"
  | "authorized"
  | "captured"
  | "failed"
  | "cancelled"
  | "unknown";

/**
 * Captured money the processor no longer holds for the payment: "all" of it was refunded, or "some" was refunded or
 * the charge was disputed.
 */
export type ProcessorReturnedMoney = "some" | "all";

/**
 * The buyer typed in a bank account and has to confirm it before the processor takes the money. The bank shows two
 * small amounts (`amounts`) or one deposit with a code in its description (`descriptor-code`).
 */
export type ProcessorBankDepositConfirmation = Readonly<{
  kind: "confirm-bank-deposits";
  depositType: "amounts" | "descriptor-code";
  /** When the deposits should show at the bank, if the processor says. */
  arrivesAt: string | null;
  /** The processor's page where the buyer confirms them. */
  url: string;
}>;

export type ProcessorPaymentReconciliationResult = Readonly<{
  processorName: PaymentProcessorName;
  processorPaymentKind: ProcessorPaymentKind;
  processorPaymentReference: string;
  processorStatus: string;
  outcome: ProcessorPaymentReconciliationOutcome;
  processorRedirectUrl?: string | null;
  /** What the processor waits for the buyer to do. Only a lookup of one payment says so. */
  buyerAction?: ProcessorBankDepositConfirmation;
  occurredAt: string;
  internalPaymentId?: ProcessorPaymentId | null | undefined;
  /** What the processor holds: the amount received once captured, otherwise the amount asked for. */
  amount?: string | null;
  currencyCode?: string | null;
  failureCode?: string | null;
  failureMessage?: string | null;
  returnedMoney?: ProcessorReturnedMoney | null;
  liabilityShiftOutcome?: ProcessorLiabilityShiftOutcome | null;
  savedPaymentMethod?: ProcessorSavedPaymentMethod | null;
  savedPaymentConsentId?: string | null;
  savedPaymentConsentText?: string | null;
}>;

export type CreateProcessorRefundInput = Readonly<{
  refundId: string;
  paymentId: ProcessorPaymentId;
  purpose?: "wallet-funding";
  idempotencyKey?: string;
  processorPaymentReference: string;
  orderIds: readonly OrderId[];
  amount: string;
  currencyCode: PaymentCurrencyCode;
  reason: string;
}>;

export type CreatedProcessorRefund = Readonly<{
  processorName: PaymentProcessorName;
  processorRefundReference: string;
  /** Where the refund stands in the answer. `failed` or `canceled` means it did not reach the buyer. */
  processorStatus: string;
  /** The processor's reason for a refund it failed or cancelled at once, when it gave one. */
  failureReason?: string | null;
}>;

export type ProcessorPaymentRefundsInput = Readonly<{
  refundId: string;
  paymentId: ProcessorPaymentId;
  processorPaymentReference: string;
}>;
/**
 * Every refund the processor holds on the payment, whoever asked for it and however it was made.
 * Refunds the processor failed or cancelled are left out, because they moved no money.
 */
export type ProcessorPaymentRefunds = Readonly<{
  refunds: readonly Readonly<{
    /** The refund id the refund's request carried. Null for a refund made without one. */
    refundId: string | null;
    processorRefundReference: string;
    amount: string;
    /** Lower-case text as the processor lists it. Null when it cannot be read. */
    currencyCode: string | null;
    processorStatus: string;
  }>[];
}>;

export type ProcessorRefundLookupInput = Readonly<{
  fundingId: TypedUlid<"wfp">;
  refundId: string;
  processorPaymentReference: string;
  processorRefundReference: string | null;
}>;
export type ProcessorRefundResult = Readonly<{
  fundingId: TypedUlid<"wfp">;
  refundId: string;
  processorPaymentReference: string;
  processorRefundReference: string;
  amount: string;
  currencyCode: PaymentCurrencyCode;
  status: "succeeded" | "failed" | "cancelled" | "pending" | "unknown";
  /** Why the processor says the refund failed, as its own code. Absent or null when it gave none. */
  failureReason?: string | null;
  /** The processor's record of the money coming back after a failure. Absent or null when it gave none. */
  failureBalanceTransactionReference?: string | null;
}>;
/** One refund the processor lists for a payment, with the identity its metadata carries. */
export type ProcessorListedRefund = Readonly<{
  processorRefundReference: string;
  status: string;
  refundId: string | null;
  paymentId: string | null;
  purpose: string | null;
  /** The listed amount as money and the currency as lower-case text. Null when either cannot be read. */
  amount?: string | null;
  currencyCode?: string | null;
}>;
/**
 * What the processor holds for one Wallet Funding Refund.
 *
 * - `found`: exactly one refund carries this refund's identity.
 * - `absent`: the processor listed every refund of the payment, to the last page, and none carries
 *   this refund's id. `refunds` is everything it listed and `evidenceId` names the answer that
 *   completed the list.
 * - `indeterminate`: anything else. It is never evidence that the refund does not exist.
 */
export type ProcessorRefundLookup =
  | Readonly<{ outcome: "found"; refund: ProcessorRefundResult }>
  | Readonly<{ outcome: "absent"; evidenceId: string; refunds: readonly ProcessorListedRefund[] }>
  | Readonly<{
      outcome: "indeterminate";
      reason: "error" | "page-limit" | "malformed" | "duplicate" | "non-advancing" | "identity-mismatch";
    }>;

/**
 * One refund as the processor last reported it: its own ids, its amount and where it stands. A
 * refund the processor failed or cancelled did not reach the buyer, and carries the processor's
 * reason when it gave one.
 */
export type ProcessorRefundUpdate = Readonly<{
  eventId: string;
  processorName: PaymentProcessorName;
  /** The refund id its request carried, when the processor still reports it. */
  refundId: string | null;
  processorRefundReference: string;
  processorPaymentReference: string;
  internalPaymentId: ProcessorPaymentId | null;
  amount: string | null;
  currencyCode: PaymentCurrencyCode | null;
  status: ProcessorRefundResult["status"];
  failureReason: string | null;
  occurredAt: string;
}>;

/**
 * One dispute of a payment as the processor holds it now, in the terms its own reports of it use.
 * The amount and the currency are null when they cannot be read as a payment of this kind, the fee is
 * null when the processor does not say what it took for the dispute, and the state is null when it
 * uses a status that is not known here.
 */
export type ProcessorPaymentDispute = Readonly<{
  providerDisputeId: string;
  amount: string | null;
  currencyCode: PaymentCurrencyCode | null;
  feeAmount: string | null;
  lifecycleState: ProcessorPaymentDisputeLifecycleState | null;
}>;

export type ProcessorDisputeEvidence = Readonly<{
  customerEmailAddress?: string | null;
  customerName?: string | null;
  productDescription?: string | null;
  shippingAddress?: string | null;
  shippingCarrier?: string | null;
  shippingDate?: string | null;
  shippingTrackingNumber?: string | null;
  uncategorizedText?: string | null;
}>;

export type SubmitProcessorDisputeEvidenceInput = Readonly<{
  paymentId: PaymentId;
  providerDisputeId: string;
  providerChargeReference?: string | null;
  processorPaymentReference: string;
  evidence: ProcessorDisputeEvidence;
  idempotencyKey?: string | null;
}>;

export type SubmittedProcessorDisputeEvidence = Readonly<{
  outcome: "submitted";
  processorName: PaymentProcessorName;
  providerDisputeId: string;
  processorStatus: string;
  submittedAt: string;
}>;

/** The dispute ended while the processor held no evidence for it, so none can be sent any more. */
export type ProcessorDisputeClosedWithoutEvidence = Readonly<{
  outcome: "closed-without-evidence";
  providerDisputeId: string;
  processorStatus: string;
}>;

export type ProcessorWebhookEventKind =
  | "payment-authorized"
  | "payment-captured"
  | "payment-failed"
  | "payment-cancelled"
  | "payment-refunded"
  | "payment-disputed"
  | "payment-early-fraud-warning"
  | "payment-fraud-review-opened"
  | "payment-fraud-review-closed"
  | "saved-payment-setup-succeeded"
  | "saved-payment-setup-failed"
  | "saved-payment-method-detached"
  | "shared-payment-token-used"
  | "shared-payment-token-deactivated";

export type PaymentProcessorWebhookEvent = Readonly<{
  eventId: string;
  kind: ProcessorWebhookEventKind;
  processorName: PaymentProcessorName;
  processorPaymentKind: ProcessorPaymentKind;
  processorPaymentReference: string;
  providerObjectReference?: string | null;
  refundId?: string | null;
  processorRefundReference?: string | null;
  orderIds?: readonly OrderId[] | null | undefined;
  /** The processor could hold only the first orders of this refund. The refund request has all of them. */
  orderIdsTruncated?: boolean;
  amount?: string | null;
  refundedAmount?: string | null;
  currencyCode?: PaymentCurrencyCode | null;
  internalPaymentId?: ProcessorPaymentId | null | undefined;
  processorStatus: string;
  failureCode: string | null;
  failureMessage: string | null;
  /**
   * The processor's record of a failed refund's money coming back. Only refund events carry it. The
   * reason a refund failed is in `failureCode`.
   */
  refundFailureBalanceTransactionReference?: string | null;
  occurredAt: string;
  providerChargeReference?: string | null;
  chargeDisputed?: boolean | null;
  disputeLifecycleState?: ProcessorPaymentDisputeLifecycleState | null;
  disputeStatus?: string | null;
  disputeReason?: string | null;
  disputeFeeAmount?: string | null;
  disputeEvidenceDueAt?: string | null;
  fraudType?: string | null;
  fraudReviewReason?: string | null;
  fraudReviewOutcome?: string | null;
  returnedMoney?: ProcessorReturnedMoney | null;
  liabilityShiftOutcome?: ProcessorLiabilityShiftOutcome | null;
  savedPaymentMethod?: ProcessorSavedPaymentMethod | null;
  savedPaymentConsentId?: string | null;
  savedPaymentConsentText?: string | null;
  processorSetupReference?: string | null;
  setupIntentReference?: string | null;
}>;

/**
 * Reads a refund update out of a processor event. Null when the event is not about a refund or
 * names no refund. A status this contract does not know reads as `unknown`, never as a success or
 * a failure.
 */
export function processorRefundUpdate(event: PaymentProcessorWebhookEvent): ProcessorRefundUpdate | null {
  if (event.kind !== "payment-refunded") return null;
  const processorRefundReference = event.processorRefundReference ?? event.providerObjectReference ?? null;
  if (!processorRefundReference) return null;
  const status = processorRefundStatus(event.processorStatus);
  return {
    eventId: event.eventId,
    processorName: event.processorName,
    refundId: event.refundId ?? null,
    processorRefundReference,
    processorPaymentReference: event.processorPaymentReference,
    internalPaymentId: event.internalPaymentId ?? null,
    amount: event.amount ?? null,
    currencyCode: event.currencyCode ?? null,
    status,
    failureReason: status === "failed" || status === "cancelled" ? event.failureCode : null,
    occurredAt: event.occurredAt,
  };
}

function processorRefundStatus(processorStatus: string): ProcessorRefundUpdate["status"] {
  switch (processorStatus) {
    case "succeeded":
    case "failed":
    case "pending":
      return processorStatus;
    case "canceled":
    case "cancelled":
      return "cancelled";
    default:
      return "unknown";
  }
}

export type ProcessorPaymentClosure = Readonly<{
  closed: boolean;
  result: ProcessorPaymentReconciliationResult;
}>;

export interface PaymentProcessorGateway {
  getPublicConfiguration(): PaymentProcessorPublicConfig;
  createCustomer(input: CreateProcessorCustomerInput): Promise<CreatedProcessorCustomer>;
  createSetupSession(input: CreateProcessorSetupSessionInput): Promise<CreatedProcessorSetupSession>;
  retrieveSetupSessionResult(processorSetupReference: string): Promise<ProcessorSetupSessionResult>;
  cancelSetupSession(
    processorSetupReference: string,
    governance: ProviderCancelGovernance,
  ): Promise<ProcessorSetupSessionCancellationResult>;
  retrieveSavedPaymentMethod(providerReference: string): Promise<ProcessorSavedPaymentMethod | null>;
  detachSavedPaymentMethod(
    providerReference: string,
    idempotencyKey?: string,
  ): Promise<ProcessorSavedPaymentMethod | null>;
  /**
   * Creates the provider-managed payment confirmation surface.
   *
   * Implementations may use a Checkout Session, PaymentIntent, or another
   * provider-native primitive as long as sensitive payment details stay with the
   * processor and the returned reference is the stable webhook lookup key.
   */
  createPaymentSession(input: CreateProcessorPaymentInput): Promise<CreatedProcessorPayment>;
  pinPaymentCreation?(input: CreateProcessorPaymentInput): Promise<
    Readonly<{
      pin: PaymentCreationWirePin;
      create: (dispatch: PaymentCreationDispatch) => Promise<CreatedProcessorPayment>;
    }>
  >;
  retrieveWalletFundingConfirmation?(
    fundingId: TypedUlid<"wfp">,
    processorPaymentReference: string,
  ): Promise<CreatedProcessorPayment | null>;
  createAgenticPaymentSession?(input: AgenticProcessorPaymentInput): Promise<CreatedProcessorPayment>;
  cancelPayment(
    processorPaymentReference: string,
    governance: ProviderCancelGovernance,
  ): Promise<ProcessorPaymentReconciliationResult>;
  retrievePaymentResult(processorPaymentReference: string): Promise<ProcessorPaymentReconciliationResult | null>;
  /**
   * Ends a payment that still waits on the buyer and returns what the processor then holds. A payment the processor
   * is already handling is left alone. `closed` means nothing can be captured on the payment any more.
   */
  closePayment(processorPaymentReference: string): Promise<ProcessorPaymentClosure | null>;
  retrieveCheckoutSessionPaymentIntentReference?(processorPaymentReference: string): Promise<string | null>;
  /**
   * The payment the processor holds for one of our payment ids. Null only when it answers that it holds none; it throws
   * when the answer cannot be read.
   */
  retrievePaymentResultByPaymentId?(
    paymentId: ProcessorPaymentId,
  ): Promise<ProcessorPaymentReconciliationResult | null>;
  /**
   * The Checkout Session created for a payment in a time range. Null when there is none, or when it is not clear which
   * one it is.
   */
  findCheckoutSessionReferenceByPaymentId?(
    paymentId: ProcessorPaymentId,
    created: Readonly<{ from: Date; until: Date }>,
  ): Promise<string | null>;
  createRefund(input: CreateProcessorRefundInput): Promise<CreatedProcessorRefund>;
  /** Null when the processor's answer does not settle what it holds. */
  retrievePaymentRefunds?(input: ProcessorPaymentRefundsInput): Promise<ProcessorPaymentRefunds | null>;
  retrieveWalletFundingRefund?(input: ProcessorRefundLookupInput): Promise<ProcessorRefundLookup>;
  /** Every dispute the processor holds on the payment, closed ones included. Null when its answer does not say. */
  retrievePaymentDisputes?(
    input: Readonly<{ processorPaymentReference: string }>,
  ): Promise<readonly ProcessorPaymentDispute[] | null>;
  /**
   * The dispute reports the processor made in a time range, for every payment, delivered or not. Oldest first, each as
   * `parseWebhook` would return it. `complete` is false when there were more than are read at once; the oldest are then
   * missing. Null when its answer does not say.
   */
  listDisputeReports?(input: Readonly<{ from: Date; until: Date }>): Promise<Readonly<{
    reports: readonly PaymentProcessorWebhookEvent[];
    complete: boolean;
  }> | null>;
  submitDisputeEvidence?(
    input: SubmitProcessorDisputeEvidenceInput,
  ): Promise<SubmittedProcessorDisputeEvidence | ProcessorDisputeClosedWithoutEvidence>;
  parseWebhook(
    input: Readonly<{ rawBody: string; signatureHeader: string | null }>,
  ): Promise<PaymentProcessorWebhookEvent | null>;
}
