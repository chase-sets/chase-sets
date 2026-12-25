import type { CheckoutOrderingSourceType } from "@chase-sets/checkout-order-source";
import type { SourceCommitPosition } from "@chase-sets/http/responses";

export type {
  AcceptedOfferOrder,
  OrderingOrderProjection,
  OrderingOrderProjectionDetail,
  OrderingOrderProjectionHold,
  OrderingOrderProjectionLine,
  OrderingOrderMoneyTimeline,
  OrderingOrderRefundTimelineItem,
  OrderingOrderSupportMoneyItem,
  OrderingOrderReviewOpportunity,
  OrderListSummary,
  PurchaseDetail,
  PurchaseListItem,
  SaleDetail,
  SaleListItem,
} from "../ui/contracts";

/**
 * N8 request body. Exactly one field: the durable instant the caller's
 * evidence window opened, captured before its first product mutation. No
 * buyer, Order, or source identity travels in the body.
 */
export type ObserveOrderCleanupAuthorityRequest = Readonly<{ windowOpenedAt: string }>;

export type OrderingCheckoutLineSnapshot = Readonly<{
  listingId: string | null;
  cartLineId: string | null;
  catalogItemId: string;
  productId: string;
  itemTitle: string;
  itemSubtitle: string | null;
  selectedOptions: readonly Readonly<{
    dimensionId: string;
    optionId: string;
  }>[];
  productSummary: string | null;
  quantity: number;
  fulfillmentMode?: "optimize" | "locked-listing";
  lockedListingId?: string | null;
  sellerPreferenceId?: string | null;
}>;

export type OrderingCheckoutReservationInput = Readonly<{
  holdId: string;
  sellerAccountId: string;
  inventoryItemId: string;
  quantity: number;
}>;

export type CreateCheckoutOrdersRequest = Readonly<{
  checkoutSessionId: string;
  sourceType: CheckoutOrderingSourceType;
  shippingOption: "standard" | "expedited" | "priority";
  shippingAddress: Readonly<{
    name: string;
    company?: string | null;
    line1: string;
    line2?: string | null;
    city: string;
    state: string;
    postalCode: string;
    country: string;
    phone?: string | null;
    email?: string | null;
  }>;
  lines: readonly OrderingCheckoutLineSnapshot[];
  optimizationGoal?: "lowest-total" | "fewest-shipments";
  fulfillmentPreviewRevision?: string | null;
  acknowledgedMaterialChanges?: boolean;
  /** Accepted because Checkout still sends it; Ordering reads the holds from Checkout's own record. */
  checkoutReservations?: readonly OrderingCheckoutReservationInput[];
  /** The buyer's authenticity-check opt-in (m109). */
  authenticityCheckOptIn?: Readonly<{ selected: true; quoteFingerprint: string }>;
}>;

export type CreateCheckoutOrdersResponse = Readonly<{
  orderIds: string[];
  commitPosition?: string;
  commitEventIds?: readonly string[];
  commitPositions?: readonly SourceCommitPosition[];
}>;

export type PreviewCheckoutFulfillmentRequest = Omit<CreateCheckoutOrdersRequest, "shippingAddress"> &
  Readonly<{
    shippingAddress?: CreateCheckoutOrdersRequest["shippingAddress"] | null;
  }>;

export type CheckoutFulfillmentPreview = Readonly<{
  revision: string;
  optimizationGoal: "lowest-total" | "fewest-shipments";
  readyLineKeys: readonly string[];
  unavailableLineKeys: readonly string[];
  sellerGroups: readonly Readonly<{
    sellerAccountId: string;
    sellerDisplayName: string | null;
    itemSubtotalAmount: string;
    shippingChargeAmount: string;
    salesTaxAmount: string;
    totalAmount: string;
    postageRequirements: Readonly<{
      policyVersion: string;
      parcelRequired: boolean;
      parcelReasons: readonly string[];
      signatureRequired: boolean;
      signatureReasons: readonly string[];
      insuranceRequired: boolean;
      insuranceReasons: readonly string[];
      insuredValueAmount: string | null;
      shippingEvidenceTier: string;
    }>;
    deliveryEstimate: Readonly<{
      earliestDate: string;
      latestDate: string;
      minimumTransitDays: number;
      maximumTransitDays: number;
      handlingDays: number;
      packageCount: number;
      shipFromRegion: string;
      serviceLevel: string;
      promiseOwner: "fulfillment";
      promiseSource: "fulfillment-promise-policy";
      promiseConfidence: "estimated";
      cutoffTimeLocal: string;
      packingStartDate: string;
      carrierHandoffDate: string;
      basis: string;
    }>;
    lines: readonly Readonly<{
      lineKey: string;
      listingId: string;
      sellerAccountId: string;
      inventoryItemId: string;
      catalogItemId: string;
      productId: string;
      itemTitle: string;
      productSummary: string | null;
      quantity: number;
      estimatedUnitPriceAmount: string;
      estimatedLineTotalAmount: string;
      priceState: "available" | "changed" | "unavailable" | "locked";
      materialChangeReasons: readonly string[];
    }>[];
  }>[];
  totals: Readonly<{
    itemSubtotalAmount: string;
    shippingAmount: string;
    salesTaxAmount: string;
    totalAmount: string;
    packageCount: number;
  }>;
  unavailableLines: readonly Readonly<{
    lineKey: string;
    catalogItemId: string;
    productId: string;
    itemTitle: string;
    productSummary: string | null;
    quantity: number;
    reason: string;
  }>[];
  materialChangeReasons: readonly string[];
  /** The authenticity-check opt-in offer (m109); null when not offered. */
  authenticityCheckOffer?: Readonly<{
    eligible: boolean;
    order_value_amount: string;
    threshold_amount: string;
    fee_amount: string;
    policy_version: string;
    quote_fingerprint: string;
    quoted_at: string;
  }> | null;
}>;
