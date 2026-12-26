// Checkout-owned public event payloads.
import type { AccountId, CheckoutSessionId, PaymentId } from "../../primitives/typed-ids";

export type CheckoutSessionPaymentStartedPayload = Readonly<{
  sessionId: CheckoutSessionId;
  paymentId: PaymentId;
  recordedAt: string;
}>;

export type CheckoutSessionCancelledPayload = Readonly<{
  sessionId: CheckoutSessionId;
  cancelledAt: string;
  releasedReservationIds: readonly string[];
}>;

/** The parts of a finished Sell List sale that other contexts read. */
export type CheckoutSellListConfirmedPayload = Readonly<{
  sellerAccountId: AccountId;
  confirmationId: string;
  confirmedAt: string;
  completedLineIds: readonly string[];
  remainingLineQuantities: readonly Readonly<{ lineId: string; quantity: number }>[];
  handoffSummary?: Readonly<{
    lineOutcomes?: readonly Readonly<{
      lineId: string;
      references?: Readonly<{
        offerIds?: readonly string[];
        listingId?: string | null;
        /** The acceptance batch these Offers belong to, when the sale ended before every Offer in it was accepted. */
        unfinishedOfferBatchId?: string;
      }>;
    }>[];
  }>;
}>;

export type CheckoutEventPayloads = Readonly<{
  "checkout.session.payment-started": CheckoutSessionPaymentStartedPayload;
  "checkout.session.cancelled": CheckoutSessionCancelledPayload;
  "checkout.sell-list.checkout-confirmed": CheckoutSellListConfirmedPayload;
}>;
