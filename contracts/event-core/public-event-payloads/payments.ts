// Payments-owned public event payloads.
import type { LiabilityAllocationFactV1 } from "../platform-coverage-facts";
import type { RefundTrigger } from "../../primitives/platform-coverage";
import type { AccountId, OrderId, PaymentId, TypedUlid } from "../../primitives/typed-ids";
import type { MarketplaceSalesFeeLineSnapshotPayload } from "./marketplace";

export type PaymentSellerPayoutPayload = Readonly<{
  orderId: string;
  sellerAccountId: string;
  marketplaceSalesFeeAmount?: string;
  marketplaceSalesFeeLines?: readonly MarketplaceSalesFeeLineSnapshotPayload[];
  sellerItemNetAmount: string;
  shippingAllowanceAmount: string;
  sellerShippingPayoutAmount: string;
  protectionAmount?: string;
  protectionAllowanceAmount?: string;
  protectionOverageAmount?: string;
  sellerPayoutAmount: string;
}>;

export type PaymentCapturedPayload = Readonly<{
  sourceContext?: string | null;
  paymentId: PaymentId;
  orderIds: readonly string[];
  buyerAccountId: AccountId;
  amount: string;
  balanceCreditAmount?: string;
  processorAmount?: string;
  authenticityFeeAmount?: string;
  marketplaceSalesFeeAmount?: string;
  marketplaceCheckoutFeeAmount?: string;
  marketplaceCheckoutFeePolicyVersion?: string | null;
  marketplaceCheckoutFeeQuoteFingerprint?: string | null;
  paymentMethodCategory?: string | null;
  sellerNetAmount?: string;
  sellerPayoutAmount?: string;
  sellerPayouts?: readonly PaymentSellerPayoutPayload[];
  currencyCode: string;
  processorName: string;
  processorPaymentReference: string;
  processorStatus: string;
  capturedAt: string;
}>;

export type PaymentCreatedPayload = Readonly<{
  paymentId: PaymentId;
  orderIds: readonly string[];
  buyerAccountId: AccountId;
  amount: string;
  balanceCreditAmount?: string;
  processorAmount?: string;
  marketplaceSalesFeeAmount?: string;
  marketplaceCheckoutFeeAmount?: string;
  marketplaceCheckoutFeePolicyVersion?: string | null;
  marketplaceCheckoutFeeQuoteFingerprint?: string | null;
  paymentMethodCategory?: string | null;
  sellerNetAmount?: string;
  sellerPayoutAmount?: string;
  sellerPayouts?: readonly PaymentSellerPayoutPayload[];
  currencyCode: string;
  processorName: string;
  processorPaymentKind?: "checkout-session" | "payment-intent" | "balance-credit";
  processorPaymentReference: string;
  processorClientSecret?: string | null;
  processorRedirectUrl?: string | null;
  processorStatus: string;
  sourceContext?: string | null;
  sourceReferenceId?: string | null;
  threeDSecureRequest?: string | null;
  threeDSecureReasonCodes?: readonly string[];
  createdAt: string;
}>;

export type PaymentFailedPayload = Readonly<{
  paymentId: PaymentId;
  orderIds: readonly string[];
  buyerAccountId: AccountId;
  amount: string;
  balanceCreditAmount?: string;
  processorAmount?: string;
  marketplaceSalesFeeAmount?: string;
  marketplaceCheckoutFeeAmount?: string;
  marketplaceCheckoutFeePolicyVersion?: string | null;
  marketplaceCheckoutFeeQuoteFingerprint?: string | null;
  paymentMethodCategory?: string | null;
  sellerNetAmount?: string;
  sellerPayoutAmount?: string;
  sellerPayouts?: readonly PaymentSellerPayoutPayload[];
  currencyCode: string;
  processorName: string;
  processorPaymentReference: string;
  processorStatus: string;
  failureCode: string | null;
  failureMessage: string | null;
  failedAt: string;
}>;

export type PaymentCancelledPayload = Readonly<{
  paymentId: PaymentId;
  cancelledAt: string;
}>;

export type PaymentRefundOrderAmountPayload = Readonly<{
  orderId: OrderId;
  amount: string;
}>;

export type PaymentRefundCausationPayload = Readonly<{
  remedyId: string;
  coverageId: string | null;
  allocation: LiabilityAllocationFactV1;
  reasonCode: string;
  refundTrigger: RefundTrigger;
  refundTriggerEvidenceRef: string | null;
  policyVersion: string | null;
}>;

export type PaymentRefundedPayload = Readonly<{
  paymentId: PaymentId;
  refundId: TypedUlid<"rfd"> | null;
  orderIds: readonly OrderId[];
  buyerAccountId: AccountId;
  /** The whole refund: what the processor returned plus any wallet balance returned. */
  amount: string;
  /**
   * The part of `amount` that goes back to the buyer's wallet balance because the payment applied
   * wallet balance and the processor had nothing more to return. Present only when it is more than
   * zero; a fact without it was returned wholly by the processor.
   */
  balanceCreditRefundAmount?: string;
  refundedAmount: string;
  orderRefundAmounts: readonly PaymentRefundOrderAmountPayload[];
  refundedOrderAmounts: readonly PaymentRefundOrderAmountPayload[];
  orderRefundCaps: readonly PaymentRefundOrderAmountPayload[];
  currencyCode: "usd";
  processorName: "stripe";
  processorPaymentReference: string;
  sellerPayouts: readonly PaymentSellerPayoutPayload[];
  processorRefundReference: string | null;
  processorStatus: string;
  refundedAt: string;
}>;

export type PaymentRefundRequestedPayload = Readonly<{
  refundId: TypedUlid<"rfd">;
  paymentId: PaymentId;
  orderIds: readonly OrderId[];
  amount: string;
  currencyCode: "usd";
  reason: string;
  processorName: "stripe";
  causation?: PaymentRefundCausationPayload;
  requestedAt: string;
}>;

export type PaymentRefundIssuedPayload = Readonly<{
  refundId: TypedUlid<"rfd">;
  paymentId: PaymentId;
  orderIds: readonly OrderId[];
  amount: string;
  currencyCode: "usd";
  reason: string;
  processorName: "stripe";
  processorRefundReference: string;
  processorStatus: string;
  /**
   * The part of `amount` that went back to the buyer's wallet balance; the processor returned the
   * rest. Present only when it is more than zero.
   */
  balanceCreditRefundAmount?: string;
  causation?: PaymentRefundCausationPayload;
  issuedAt: string;
}>;

export type PaymentRefundFailedPayload = Readonly<{
  refundId: TypedUlid<"rfd">;
  paymentId: PaymentId;
  orderIds: readonly OrderId[];
  amount: string;
  currencyCode: "usd";
  reason: string;
  processorName: "stripe";
  processorStatus: string;
  failureCode: string | null;
  failureMessage: string | null;
  causation?: PaymentRefundCausationPayload;
  failedAt: string;
}>;

export type PaymentsCheckoutAffordanceInstrumentPayload = Readonly<{
  instrumentId: string;
  paymentMethodCategory: "card" | "bank-account" | "platform-credit";
  instrumentRiskClusterKey: string | null;
  displayLabel: string;
  confirmationExperience: "trusted-payment-step" | "off-session-token";
  readiness: "ready" | "setup-required" | "removed";
  checkoutEligible: boolean;
  isDefault: boolean;
  removedAt: string | null;
  createdAt: string;
  updatedAt: string;
}>;

export type PaymentsCheckoutAffordancesPublishedPayload = Readonly<{
  accountId: AccountId;
  savedCheckoutInstruments: readonly PaymentsCheckoutAffordanceInstrumentPayload[];
  publishedAt: string;
}>;

export type WalletFundingFactPayload = Readonly<{
  fundingId: TypedUlid<"wfp">;
  accountId: AccountId;
  requestedAmount: string;
  feeAmount: string;
  grossAmount: string;
  currencyCode: "usd";
  processorPaymentReference: string | null;
  occurredAt: string;
}>;
export type WalletFundingRefundedPayload = WalletFundingFactPayload &
  Readonly<{
    refundId: string;
    refundAmount: string;
    reservationId: string;
    processorRefundReference: string;
    factId: string;
  }>;
/** A refund that was reported paid and that the processor then failed or cancelled. */
export type WalletFundingRefundFailedPayload = WalletFundingRefundedPayload &
  Readonly<{
    failureReason: string | null;
    failureBalanceTransactionReference: string | null;
  }>;
export type WalletFundingDisputeRecordedPayload = WalletFundingFactPayload &
  Readonly<{
    disputeId: string;
    lifecycle: "opened" | "won" | "lost";
    disputeAmount: string;
    disputeFeeAmount: string;
  }>;

export type PaymentsEventPayloads = Readonly<{
  "payments.wallet-funding-captured": WalletFundingFactPayload;
  "payments.wallet-funding-failed": WalletFundingFactPayload & Readonly<{ reason: string }>;
  "payments.wallet-funding-refunded": WalletFundingRefundedPayload;
  "payments.wallet-funding-refund-failed": WalletFundingRefundFailedPayload;
  "payments.wallet-funding-dispute-recorded": WalletFundingDisputeRecordedPayload;
  "payments.payment-created": PaymentCreatedPayload;
  "payments.payment-captured": PaymentCapturedPayload;
  "payments.payment-failed": PaymentFailedPayload;
  "payments.payment-cancelled": PaymentCancelledPayload;
  "payments.payment-refunded": PaymentRefundedPayload;
  "payments.refund-requested": PaymentRefundRequestedPayload;
  "payments.refund-issued": PaymentRefundIssuedPayload;
  "payments.refund-failed": PaymentRefundFailedPayload;
  "payments.checkout-affordances-published": PaymentsCheckoutAffordancesPublishedPayload;
}>;
